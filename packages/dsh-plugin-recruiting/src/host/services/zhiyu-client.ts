import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import type {
  BeisenOpenApiProxyHealthState,
  CandidatePushMode,
  CommunicationConfirmation,
  CommunicationConfirmationTopic,
  PlatformId,
  PushMaterialSourceKind,
  PushTransaction,
  ReviewCandidate,
  ReviewRoundFile,
  UploaderDeviceInfo,
  ZhiyuAuthStatus,
  ZhiyuBatchSummary,
  ZhiyuDeviceAuthPollResult,
  ZhiyuDeviceAuthStartResult,
  ZhiyuReviewer
} from '../../shared/types.js'
import {
  formatCommunicationTopicLabel,
  sanitizeCandidateHandoffProfile,
  sanitizeCommunicationConfirmations,
  sanitizeCommunicationText
} from '../../shared/communication-confirmations.js'
import { isValidIsoTimestamp } from '../../shared/push-timestamp.js'
import type { ConfigStore } from './config-store.js'
import { maskSecret, redactSecrets, type SecretStore } from './secret-store.js'

const MAX_ATTACHMENT_BYTES = 30 * 1024 * 1024 // 30MB
const DEFAULT_TIMEOUT_MS = 60_000
const BEISEN_PROXY_STATUS_TIMEOUT_MS = 15_000
const BEISEN_PROXY_CALL_TIMEOUT_MS = 35_000
const BEISEN_PROXY_IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9_.:-]{8,128}$/
export const DEFAULT_APPEND_REVISION_REASON = '同日同轮校准台补充推送候选人'
export const DEFAULT_AUTO_PUSH_APPEND_REVISION_REASON = '定稿岗位当日新收附件自动追加推送'
export const ZHILIAN_OFFICIAL_EXPORT_REASON_TAG =
  '【简历文件来源：智联官方导出 PDF（非候选人本人上传附件）】'
export const COMMUNICATION_CONFIRMATIONS_REASON_HEADER =
  '【站内沟通补充确认（非简历原文）】'
const MAX_REASON_COMM_BLOCK_CHARS = 1_200
const MAX_REASON_COMM_ITEMS = 6

export function isImmutableBatchAppendMismatchError(message: string | null | undefined): boolean {
  const text = (message ?? '').trim()
  if (!text) return false
  return (
    /补充资料不能改写原批次标题、评审背景或来源账号/.test(text) ||
    /(?:append|补充资料).*(?:标题|评审背景|来源账号|context|account)/i.test(text)
  )
}

function normalizeAccountSlotForBatch(accountId?: string | null): string | null {
  const trimmed = accountId?.trim()
  return trimmed ? trimmed : null
}

function isSameTransactionAccountScope(
  item: PushTransaction,
  currentAccount: string,
  currentAccountId: string | null
): boolean {
  if (item.account !== currentAccount) return false
  const itemAccountId = normalizeAccountSlotForBatch(item.accountId)
  if (itemAccountId && currentAccountId) {
    return itemAccountId === currentAccountId
  }
  if (currentAccountId && currentAccountId !== 'default' && !itemAccountId) {
    return false
  }
  return true
}

function isSameBatchContext(
  item: PushTransaction,
  currentContext: { key: string; title: string; recruitmentType?: string | null }
): boolean {
  const snap = item.batchContextSnapshot
  if (snap) {
    if (snap.key !== currentContext.key) return false
    if (snap.title !== currentContext.title) return false
    if ((snap.recruitmentType ?? null) !== (currentContext.recruitmentType ?? null)) return false
    return true
  }
  const legacyKey = item.effectiveJobContextKey?.trim()
  if (legacyKey && legacyKey !== currentContext.key) {
    return false
  }
  return true
}

export interface ZhiyuCandidateTimelineEntry {
  period?: string
  company?: string
  title?: string
  description?: string
}

export interface ZhiyuCandidateProfile {
  education?: string
  city?: string
  experience?: string
  headline?: string
  employment?: string
  salary?: string
  availability?: string
  contactStatus?: string
  tags?: string[]
  unknowns?: string[]
  timeline?: ZhiyuCandidateTimelineEntry[]
  communicationConfirmations?: CommunicationConfirmation[]
}

export interface ComposeReasonWithConfirmationsOptions {
  crossJobSuffix?: string
  exportTagSuffix?: string
  maxLen?: number
}

/**
 * Builds the structured, privacy-sanitized Zhiyu `candidate.profile` payload shared across
 * all 3 push channels (HTTP manual push, Bot `recruit_zhiyu_push`, and host Auto push).
 * Strictly strips all contact PII (phone/email/ID/WeChat) and never includes `chatContacts`.
 */
export function buildZhiyuCandidateProfile(
  candidate: ReviewCandidate,
  platform: PlatformId,
  fileSourceKind: PushMaterialSourceKind = 'original_attachment'
): ZhiyuCandidateProfile {
  const confirmations = sanitizeCommunicationConfirmations(candidate.communicationConfirmations, {
    defaultPlatform: platform
  }).map((item) => ({
    ...item,
    platform: item.platform ?? platform
  }))

  const handoff = sanitizeCandidateHandoffProfile(candidate.handoffProfile)

  const latestTopicConclusion = (topic: CommunicationConfirmationTopic): string => {
    for (let i = confirmations.length - 1; i >= 0; i -= 1) {
      if (confirmations[i]!.topic === topic) {
        return confirmations[i]!.conclusion
      }
    }
    return ''
  }

  const profile: ZhiyuCandidateProfile = {}

  const education = sanitizeCommunicationText(candidate.education ?? '', 200)
  if (education) profile.education = education

  const city = sanitizeCommunicationText(
    handoff?.location || candidate.city || latestTopicConclusion('location'),
    80
  )
  if (city) profile.city = city

  const experience = sanitizeCommunicationText(candidate.experienceYears ?? '', 120)
  if (experience) profile.experience = experience

  const headline = sanitizeCommunicationText(
    [candidate.currentTitle, candidate.company].filter(Boolean).join(' · '),
    200
  )
  if (headline) profile.headline = headline

  const employment = sanitizeCommunicationText(
    handoff?.employment || latestTopicConclusion('employment'),
    120
  )
  if (employment) profile.employment = employment

  const salary = sanitizeCommunicationText(
    handoff?.salary || candidate.salary || latestTopicConclusion('salary'),
    120
  )
  if (salary) profile.salary = salary

  const availability = sanitizeCommunicationText(
    handoff?.availability || latestTopicConclusion('availability'),
    120
  )
  if (availability) profile.availability = availability

  const defaultContactStatus =
    fileSourceKind === 'original_attachment'
      ? '已核验本人附件原件（以原件可视信息为准）'
      : '智联官方导出PDF（非本人上传附件）'
  const contactStatus = sanitizeCommunicationText(
    handoff?.contactStatus || defaultContactStatus,
    160
  )
  if (contactStatus) profile.contactStatus = contactStatus

  if (handoff?.tags && handoff.tags.length > 0) {
    profile.tags = handoff.tags.slice(0, 12)
  }

  const unknownsSeen = new Set<string>()
  const unknowns: string[] = []
  for (const rawGap of candidate.gaps ?? []) {
    const cleanGap = sanitizeCommunicationText(rawGap, 240)
    if (!cleanGap || unknownsSeen.has(cleanGap)) continue
    unknownsSeen.add(cleanGap)
    unknowns.push(cleanGap)
    if (unknowns.length >= 15) break
  }
  if (unknowns.length > 0) {
    profile.unknowns = unknowns
  }

  const timeline: ZhiyuCandidateTimelineEntry[] = []
  for (const block of (candidate.resumeBlocks ?? []).slice(0, 10)) {
    const period = sanitizeCommunicationText(block.period, 80)
    const orgRaw = sanitizeCommunicationText(block.org, 240)
    const sepIdx = orgRaw.indexOf(' · ')
    const company =
      sepIdx >= 0
        ? sanitizeCommunicationText(orgRaw.slice(0, sepIdx), 120)
        : sanitizeCommunicationText(orgRaw, 120)
    const title =
      sepIdx >= 0 ? sanitizeCommunicationText(orgRaw.slice(sepIdx + 3), 120) : ''
    const description = sanitizeCommunicationText(block.detail, 800)
    if (!period && !company && !title && !description) continue
    timeline.push({
      ...(period ? { period } : {}),
      ...(company ? { company } : {}),
      ...(title ? { title } : {}),
      ...(description ? { description } : {})
    })
  }
  if (timeline.length > 0) {
    profile.timeline = timeline
  }

  if (confirmations.length > 0) {
    profile.communicationConfirmations = confirmations
  }

  return profile
}

/**
 * Idempotently appends a compact `【站内沟通补充确认（非简历原文）】` block (up to 6 items,
 * <= 1200 chars) BEFORE `crossJobSuffix` and `ZHILIAN_OFFICIAL_EXPORT_REASON_TAG`.
 * Truncates ONLY `baseReason` so `finalReason.length <= maxLen` (default 10,000) while
 * guaranteeing neither confirmation block nor mandatory suffixes are ever truncated.
 */
export function composeFinalReasonWithConfirmations(
  baseReason: string,
  confirmations: readonly CommunicationConfirmation[] | null | undefined,
  options?: ComposeReasonWithConfirmationsOptions
): string {
  const maxLen = Math.max(0, Math.trunc(options?.maxLen ?? 10_000))
  const cleanBase = (baseReason || '').trim()
  const crossJobSuffix =
    options?.crossJobSuffix && !cleanBase.includes('【跨岗来源：') ? options.crossJobSuffix : ''
  const exportTagSuffix =
    options?.exportTagSuffix && !cleanBase.includes(ZHILIAN_OFFICIAL_EXPORT_REASON_TAG)
      ? options.exportTagSuffix
      : ''

  const sanitized = sanitizeCommunicationConfirmations(confirmations)
  let commBlock = ''
  if (sanitized.length > 0 && !cleanBase.includes('【站内沟通补充确认')) {
    const header = `\n\n${COMMUNICATION_CONFIRMATIONS_REASON_HEADER}`
    let buf = header
    let added = 0
    for (const item of sanitized.slice(0, MAX_REASON_COMM_ITEMS)) {
      const topicCn = formatCommunicationTopicLabel(item.topic)
      const shortConclusion =
        item.conclusion.length > 90 ? `${item.conclusion.slice(0, 89)}…` : item.conclusion
      const shortQuote =
        item.candidateQuote.length > 56
          ? `${item.candidateQuote.slice(0, 55)}…`
          : item.candidateQuote
      const line = `\n- ${topicCn}（${item.label}）：${shortConclusion}（原话：“${shortQuote}”）`
      if (buf.length + line.length <= MAX_REASON_COMM_BLOCK_CHARS) {
        buf += line
        added += 1
      } else if (added === 0) {
        const remaining = Math.max(0, MAX_REASON_COMM_BLOCK_CHARS - buf.length)
        if (remaining > 4) {
          buf += `${line.slice(0, remaining - 1)}…`
          added += 1
        }
        break
      } else {
        break
      }
    }
    if (added > 0) {
      commBlock = buf
    }
  }

  const reservedLen = commBlock.length + crossJobSuffix.length + exportTagSuffix.length
  const maxBaseLen = Math.max(0, maxLen - reservedLen)
  const trimmedBase = cleanBase.slice(0, maxBaseLen)
  const composed = `${trimmedBase}${commBlock}${crossJobSuffix}${exportTagSuffix}`
  return composed.length <= maxLen ? composed : composed.slice(composed.length - maxLen)
}

const BEIJING_ISO_DATE_FORMATTER = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Shanghai',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit'
})

export function isDirectPushRoundId(roundId: string): boolean {
  const trimmed = roundId.trim()
  return trimmed.startsWith('direct-push-') || trimmed.startsWith('mobile-direct-')
}

export function normalizeJobTitleForComparison(title: string | null | undefined): string {
  return (title ?? '').trim().replace(/\s+/g, ' ').toLowerCase()
}

export function buildCrossJobContextKey(
  platform: PlatformId,
  recommendedJobTitle: string
): string {
  const norm = normalizeJobTitleForComparison(recommendedJobTitle)
  const hash12 = createHash('sha256')
    .update(norm || recommendedJobTitle.trim())
    .digest('hex')
    .slice(0, 12)
  return `xjob-${platform}-${hash12}`
}

export function buildCrossJobDerivedSourceRunId(
  roundId: string,
  effectiveContextKey: string,
  requestId: string,
  now: Date = new Date()
): string {
  const jobHash8 = createHash('sha256').update(effectiveContextKey).digest('hex').slice(0, 8)
  const beijingYYYYMMDD = formatBeijingCompactDate(now)
  const requestIdTail8 = extractSafeRequestIdTail8(requestId)
  return `${roundId}-xjob-${jobHash8}-${beijingYYYYMMDD}-${requestIdTail8}`
}

function platformDisplayLabelCn(platform: PlatformId): string {
  switch (platform) {
    case 'liepin':
      return '猎聘'
    case 'boss':
      return 'BOSS直聘'
    case 'zhilian':
      return '智联招聘'
    case '51job':
      return '前程无忧'
  }
}

export function formatBeijingIsoDate(input: Date | string | number): string | null {
  const date = input instanceof Date ? input : new Date(input)
  if (!Number.isFinite(date.getTime())) return null
  return BEIJING_ISO_DATE_FORMATTER.format(date)
}

export function formatBeijingCompactDate(input: Date | string | number): string {
  const iso = formatBeijingIsoDate(input) ?? BEIJING_ISO_DATE_FORMATTER.format(new Date())
  return iso.replace(/-/g, '')
}

export function extractSafeRequestIdTail8(requestId: string): string {
  const cleaned = requestId.replace(/[^A-Za-z0-9]/g, '')
  if (cleaned.length >= 8) return cleaned.slice(-8)
  if (cleaned.length > 0) return cleaned
  return createHash('sha256').update(requestId).digest('hex').slice(0, 8)
}

export function buildDatedDerivedSourceRunId(
  roundId: string,
  requestId: string,
  now: Date = new Date()
): string {
  const beijingYYYYMMDD = formatBeijingCompactDate(now)
  const requestIdTail8 = extractSafeRequestIdTail8(requestId)
  return `${roundId}-${beijingYYYYMMDD}-${requestIdTail8}`
}

/**
 * Frozen allowlist of strictly read-only Zhiyu MCP skill tools callable via HR's personal OneID
 * device-auth Bearer token (`sk_screening_*`). Write tools are structurally barred here, and
 * server-wide `sk_analytics_ro_*` tokens are NEVER used on HR devices.
 */
export const ZHIYU_READONLY_SKILL_TOOLS: ReadonlySet<string> = Object.freeze(
  new Set([
    'screening_identity',
    'screening_search_reviewers',
    'screening_list_batches',
    'screening_get_batch',
    'screening_query_results',
    'screening_lookup_candidate',
    'screening_batch_feedback',
    'screening_quality_check',
    'screening_list_tasks',
    'screening_get_task',
    'screening_execution_statistics',
    'screening_hrbp_statistics'
  ])
)

export class ZhiyuClientError extends Error {
  readonly code: string
  readonly status?: number
  readonly exitCode?: number
  readonly requestId?: string
  readonly intentId?: string
  readonly healthState?: string
  readonly reason?: string
  readonly retryAllowed?: boolean
  readonly retryAfterSec?: number

  constructor(
    code: string,
    message: string,
    details: {
      status?: number
      exitCode?: number
      requestId?: string
      intentId?: string
      healthState?: string
      reason?: string
      retryAllowed?: boolean
      retryAfterSec?: number
    } = {}
  ) {
    super(message)
    this.name = 'ZhiyuClientError'
    this.code = code
    this.status = details.status
    this.exitCode = details.exitCode
    this.requestId = details.requestId
    this.intentId = details.intentId
    this.healthState = details.healthState
    this.reason = details.reason
    this.retryAllowed = details.retryAllowed
    this.retryAfterSec = details.retryAfterSec
  }
}

export interface ZhiyuBeisenProxyStatusResponse {
  ok: boolean
  ready: boolean
  healthState: BeisenOpenApiProxyHealthState
  healthCode: string | null
  healthMessage: string | null
  transport?: 'zhiyu_proxy'
  connectorEnabled?: boolean
  connectorConfigured?: boolean
  tenantId?: string | null
  registryReady?: boolean
  registrySha256?: string | null
  endpointCount?: number
  hardBlockedActions?: string[]
  user?: {
    userId: string
    userName: string
    writeEnabled: boolean
    rateLimitReadPerMin?: number
    rateLimitWritePerMin?: number
  } | null
  probe?: {
    executed: boolean
    state: 'skipped' | 'passed' | 'failed'
    checkedAt: string | null
  } | null
  checkedAt: string
}

export interface ZhiyuBeisenProxyCallPayload {
  action: string
  params?: Record<string, unknown> | unknown[]
  query?: Record<string, unknown>
  executeWrite?: boolean
  confirmedByUser?: boolean
  purpose?: string
  maxBatches?: number
}

export interface ZhiyuBeisenProxyCallResponse {
  ok: boolean
  mode: 'read' | 'preview' | 'executed' | 'hitl_blocked' | 'hard_blocked'
  action: string
  name: string
  workflow: string
  write: boolean
  hitlTier: string
  requiresUserConfirmation: boolean
  replayed?: boolean
  intentId?: string | null
  requestPreview?: {
    method: string
    pathname?: string
    url?: string
    hasBody: boolean
  }
  summary?: Record<string, unknown>
  data?: unknown
  rows?: unknown[]
  requestId?: string
  checkedAt: string
}

export interface ZhiyuBeisenProxyWriteIntentResponse {
  ok: boolean
  intentId: string
  userId?: string
  idempotencyKey: string
  action: string
  workflow: string
  state: 'in_flight' | 'succeeded' | 'failed' | 'outcome_unknown'
  retryAllowed: boolean
  upstreamHttpStatus: number | null
  upstreamBusinessCode: string | null
  errorCode: string | null
  errorMessage: string | null
  response: unknown
  createdAt: string
  updatedAt: string
  completedAt: string | null
}

export interface ZhiyuClientOptions {
  origin: string
  secretStore: SecretStore
  configStore: ConfigStore
  fetchImpl?: typeof globalThis.fetch
  timeoutMs?: number
  deviceInfoProvider?: () => Promise<UploaderDeviceInfo> | UploaderDeviceInfo
}

function sortedStringArraysEqual(
  a: readonly string[] | null | undefined,
  b: readonly string[] | null | undefined
): boolean {
  const normA = [...new Set((a ?? []).map((v) => v.trim()).filter(Boolean))].sort()
  const normB = [...new Set((b ?? []).map((v) => v.trim()).filter(Boolean))].sort()
  if (normA.length !== normB.length) return false
  return normA.every((val, idx) => val === normB[idx])
}

export interface AutoPushAuthorization {
  jobKey: string
  enabledAt: string
}

export interface PushBatchParams {
  roundId: string
  platform: PlatformId
  candidateUids: string[]
  reviewerIds: string[]
  account: string
  /** Multi-account slot identifier (`default` / `slot-2` / etc.) for strict same-day batch isolation. */
  accountId?: string | null
  title?: string
  reportMarkdown?: string
  confirmedByUser: boolean
  requestId?: string
  appendTo?: string
  revisionReason?: string
  recommendedJobTitle?: string
  recommendedJobKey?: string
  pushMode?: CandidatePushMode
  autoPushAuthorization?: AutoPushAuthorization
  /**
   * Controlled manual-push-only opt-in for Zhilian official exported PDF when no candidate-uploaded
   * original attachment exists. ALWAYS ignored/forced false when `pushMode === 'auto'` or `platform !== 'zhilian'`.
   */
  allowZhilianOfficialExport?: boolean
}

export interface PushBatchResult {
  transaction: PushTransaction
  batchUrl: string | null
}

export interface ReconcileBatchResult {
  matched: boolean
  transaction: PushTransaction
  batch: ZhiyuBatchSummary | null
}

export function normalizeZhiyuOrigin(rawOrigin: string): string {
  const trimmed = (rawOrigin || '').trim()
  if (!trimmed || trimmed.includes('\\') || trimmed.includes('?') || trimmed.includes('#')) {
    throw new ZhiyuClientError('ZHIYU_ORIGIN_INVALID', '知遇服务地址无效')
  }
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new ZhiyuClientError('ZHIYU_ORIGIN_INVALID', '知遇服务地址格式错误')
  }
  const isLocalHttp =
    parsed.protocol === 'http:' &&
    ['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname)
  if (parsed.protocol !== 'https:' && !isLocalHttp) {
    throw new ZhiyuClientError('ZHIYU_ORIGIN_INVALID', '知遇服务地址必须使用 HTTPS')
  }
  return parsed.origin
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value))
}

function unwrapSkillCallResponse(
  body: unknown,
  isWrite: boolean,
  requestId?: string
): Record<string, unknown> {
  if (!isPlainObject(body)) {
    throw new ZhiyuClientError(
      isWrite ? 'ZHIYU_WRITE_UNKNOWN' : 'ZHIYU_RESPONSE_INVALID',
      isWrite
        ? '知遇写入响应不可解析，状态未知（已锁定原请求 ID）'
        : '知遇接口返回了非 JSON 对象',
      { exitCode: isWrite ? 4 : 1, requestId }
    )
  }

  if (body.isError === true) {
    const contentArr = Array.isArray(body.content) ? body.content : []
    const textEntry = contentArr.find(
      (item): item is { type: string; text: string } =>
        isPlainObject(item) && item.type === 'text' && typeof item.text === 'string'
    )
    let parsedErr: Record<string, unknown> | null = null
    if (textEntry) {
      try {
        const candidate = JSON.parse(textEntry.text) as unknown
        if (isPlainObject(candidate)) parsedErr = candidate
      } catch {
        parsedErr = { message: textEntry.text }
      }
    }
    const status = typeof parsedErr?.error === 'number' ? parsedErr.error : 500
    if (isWrite && status >= 500) {
      throw new ZhiyuClientError(
        'ZHIYU_WRITE_UNKNOWN',
        '知遇服务端返回 5xx，写入结果未知，已锁定原请求 ID，仅允许只读对账。',
        { status, exitCode: 4, requestId }
      )
    }
    throw new ZhiyuClientError(
      typeof parsedErr?.code === 'string' ? parsedErr.code : 'ZHIYU_TOOL_ERROR',
      typeof parsedErr?.message === 'string' ? parsedErr.message : '知遇工具调用失败',
      { status, requestId }
    )
  }

  if ('structuredContent' in body) {
    if (!isPlainObject(body.structuredContent)) {
      throw new ZhiyuClientError(
        isWrite ? 'ZHIYU_WRITE_UNKNOWN' : 'ZHIYU_RESPONSE_INVALID',
        '知遇 structuredContent 格式异常',
        { exitCode: isWrite ? 4 : 1, requestId }
      )
    }
    return body.structuredContent
  }

  if (Array.isArray(body.content) && body.content.length === 1) {
    const first = body.content[0]
    if (isPlainObject(first) && first.type === 'text' && typeof first.text === 'string') {
      try {
        const parsed = JSON.parse(first.text) as unknown
        if (isPlainObject(parsed)) return parsed
      } catch {
        // Fall through
      }
    }
  }

  return body
}

/**
 * Policy 2 Hard Gate: Strict Original Attachment Mode.
 * Verifies attachment.kind === 'original_attachment', attachment.verified === true,
 * file exists and is readable, size in [1B, 30MB], and real SHA-256 matches recorded sha256.
 */
export async function validateAndReadOriginalAttachment(
  candidate: ReviewCandidate
): Promise<{ bytes: Buffer; base64: string; filename: string; sha256: string }> {
  const att = candidate.attachment
  if (!att || att.kind !== 'original_attachment' || att.verified !== true) {
    throw new ZhiyuClientError(
      'ORIGINAL_ATTACHMENT_REQUIRED',
      `候选人「${candidate.name}」缺少已核验的本人附件原件，策略 2（严格原件模式）禁止推送知遇。`
    )
  }

  if (!att.localPath || !att.filename || !att.sha256) {
    throw new ZhiyuClientError(
      'ORIGINAL_ATTACHMENT_METADATA_INCOMPLETE',
      `候选人「${candidate.name}」原件元数据不完整（缺少路径、文件名或 SHA-256），禁止推送知遇。`
    )
  }

  let stat: Awaited<ReturnType<typeof fs.stat>>
  try {
    stat = await fs.stat(att.localPath)
  } catch {
    throw new ZhiyuClientError(
      'ATTACHMENT_UNREADABLE',
      `候选人「${candidate.name}」本地原件不可读取：${att.filename}`
    )
  }

  if (!stat.isFile() || stat.size < 1 || stat.size > MAX_ATTACHMENT_BYTES) {
    throw new ZhiyuClientError(
      'ATTACHMENT_SIZE_INVALID',
      `候选人「${candidate.name}」原件大小不合法（需为 1B ~ 30MB，当前 ${stat.size} 字节）。`
    )
  }

  let bytes: Buffer
  try {
    bytes = await fs.readFile(att.localPath)
  } catch {
    throw new ZhiyuClientError(
      'ATTACHMENT_UNREADABLE',
      `候选人「${candidate.name}」读取原件失败：${att.filename}`
    )
  }

  const actualSha = createHash('sha256').update(bytes).digest('hex')
  if (actualSha.toLowerCase() !== att.sha256.toLowerCase()) {
    throw new ZhiyuClientError(
      'ATTACHMENT_SHA256_MISMATCH',
      `候选人「${candidate.name}」原件 SHA-256 校验不一致，已阻断推送以防错传或篡改。`
    )
  }

  return {
    bytes,
    base64: bytes.toString('base64'),
    filename: att.filename,
    sha256: actualSha
  }
}

export interface ValidatedPushMaterial {
  bytes: Buffer
  base64: string
  filename: string
  sha256: string
  fileSourceKind: PushMaterialSourceKind
}

/**
 * Controlled push material validator (Item #251):
 * - Priority 1 (all platforms, manual + auto): verified candidate-uploaded original attachment (`original_attachment`).
 * - Priority 2 (manual push ONLY, `platform === 'zhilian'` ONLY, `allowZhilianOfficialExport === true`):
 *   verified Zhilian official exported PDF (`onlineResumeExport` with `source === 'zhilian_official_save_local'`,
 *   `format === 'pdf'`, non-symlink, 1B..30MB, `%PDF-` magic header, real SHA-256 match).
 * - Liepin / BOSS / 51job and ALL auto-push calls strictly reject `platform_online_export`.
 */
export async function validateAndReadPushMaterial(
  candidate: ReviewCandidate,
  options: { allowZhilianOfficialExport: boolean }
): Promise<ValidatedPushMaterial> {
  if (candidate.attachment?.kind === 'original_attachment' && candidate.attachment.verified === true) {
    const orig = await validateAndReadOriginalAttachment(candidate)
    return {
      ...orig,
      fileSourceKind: 'original_attachment'
    }
  }

  const exp = candidate.onlineResumeExport
  const eligibleZhilianOfficialPdf =
    options.allowZhilianOfficialExport === true &&
    candidate.platform === 'zhilian' &&
    exp?.kind === 'platform_online_export' &&
    exp.verified === true &&
    exp.format === 'pdf' &&
    exp.source === 'zhilian_official_save_local'

  if (!eligibleZhilianOfficialPdf || !exp) {
    throw new ZhiyuClientError(
      'ORIGINAL_ATTACHMENT_REQUIRED',
      `候选人「${candidate.name}」缺少已核验的本人附件原件，策略 2（严格原件模式）禁止推送知遇。`
    )
  }

  if (!exp.localPath || !exp.filename || !exp.sha256) {
    throw new ZhiyuClientError(
      'ONLINE_EXPORT_METADATA_INCOMPLETE',
      `候选人「${candidate.name}」智联官方导出 PDF 元数据不完整（缺少路径、文件名或 SHA-256），禁止推送知遇。`
    )
  }

  let lstat: Awaited<ReturnType<typeof fs.lstat>>
  try {
    lstat = await fs.lstat(exp.localPath)
  } catch {
    throw new ZhiyuClientError(
      'ATTACHMENT_UNREADABLE',
      `候选人「${candidate.name}」智联官方导出 PDF 不可读取：${exp.filename}`
    )
  }

  if (lstat.isSymbolicLink() || !lstat.isFile() || lstat.size < 1 || lstat.size > MAX_ATTACHMENT_BYTES) {
    throw new ZhiyuClientError(
      'ATTACHMENT_SIZE_INVALID',
      `候选人「${candidate.name}」智联官方导出 PDF 大小或文件类型不合法（需为 1B ~ 30MB 普通文件）。`
    )
  }

  let bytes: Buffer
  try {
    bytes = await fs.readFile(exp.localPath)
  } catch {
    throw new ZhiyuClientError(
      'ATTACHMENT_UNREADABLE',
      `候选人「${candidate.name}」读取智联官方导出 PDF 失败：${exp.filename}`
    )
  }

  if (bytes.byteLength < 5 || bytes.subarray(0, 5).toString('latin1') !== '%PDF-') {
    throw new ZhiyuClientError(
      'ONLINE_EXPORT_FORMAT_INVALID',
      `候选人「${candidate.name}」智联官方导出文件魔数不是有效 PDF，已阻断推送。`
    )
  }

  const actualSha = createHash('sha256').update(bytes).digest('hex')
  if (actualSha.toLowerCase() !== exp.sha256.toLowerCase()) {
    throw new ZhiyuClientError(
      'ATTACHMENT_SHA256_MISMATCH',
      `候选人「${candidate.name}」智联官方导出 PDF SHA-256 校验不一致，已阻断推送以防错传或篡改。`
    )
  }

  return {
    bytes,
    base64: bytes.toString('base64'),
    filename: exp.filename,
    sha256: actualSha,
    fileSourceKind: 'platform_online_export'
  }
}

export class ZhiyuClient {
  private origin: string
  private readonly secretStore: SecretStore
  private readonly configStore: ConfigStore
  private readonly fetchImpl: typeof globalThis.fetch
  private readonly timeoutMs: number
  private readonly deviceInfoProvider?: () => Promise<UploaderDeviceInfo> | UploaderDeviceInfo

  constructor(options: ZhiyuClientOptions) {
    this.origin = normalizeZhiyuOrigin(options.origin)
    this.secretStore = options.secretStore
    this.configStore = options.configStore
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
    this.deviceInfoProvider = options.deviceInfoProvider
  }

  getOrigin(): string {
    return this.origin
  }

  setOrigin(nextOrigin: string): void {
    this.origin = normalizeZhiyuOrigin(nextOrigin)
  }

  async checkSession(): Promise<{ reachable: boolean; authenticated: boolean; raw?: unknown }> {
    try {
      const data = await this.requestJson('/api/session', { method: 'GET' })
      return {
        reachable: true,
        authenticated: Boolean(data.user || data.authenticated),
        raw: data
      }
    } catch {
      return { reachable: false, authenticated: false }
    }
  }

  async startDeviceAuth(deviceName?: string): Promise<ZhiyuDeviceAuthStartResult> {
    const config = await this.configStore.getConfig()
    const name = (deviceName || config.deviceName || os.hostname() || 'macOS DSH').slice(0, 100)
    const data = await this.requestJson('/api/skill/device/start', {
      method: 'POST',
      body: { name }
    })

    const deviceCode = String(data.deviceCode ?? '')
    const userCode = String(data.userCode ?? '')
    const expiresAt = String(data.expiresAt ?? '')
    const interval = typeof data.interval === 'number' ? data.interval : 3
    const verificationUri = String(
      data.verificationUri ?? `${this.origin}/agent/authorize?code=${encodeURIComponent(userCode)}`
    )

    if (!deviceCode || !userCode) {
      throw new ZhiyuClientError('ZHIYU_DEVICE_START_INVALID', '知遇设备码响应缺少必要字段')
    }

    return {
      deviceCode,
      userCode,
      expiresAt,
      interval,
      verificationUri
    }
  }

  async pollDeviceAuth(deviceCode: string): Promise<ZhiyuDeviceAuthPollResult> {
    const data = await this.requestJson('/api/skill/device/poll', {
      method: 'POST',
      body: { deviceCode }
    })
    const status = String(data.status ?? 'pending') as ZhiyuDeviceAuthPollResult['status']

    if (status !== 'approved') {
      return { status }
    }

    const token = String(data.token ?? '')
    const agentId = String(data.agentId ?? '')
    const expiresAt = String(data.expiresAt ?? '')
    const userObj = isPlainObject(data.user) ? data.user : {}
    const userId = String(userObj.id ?? data.userId ?? '')
    const userName = String(userObj.name ?? data.userName ?? '')
    const role: 'admin' | 'member' = data.role === 'admin' ? 'admin' : 'member'

    if (!token || !userId || !agentId) {
      throw new ZhiyuClientError('ZHIYU_DEVICE_POLL_INVALID', '知遇授权回执缺少凭据字段')
    }

    await this.secretStore.setZhiyuCredential({
      origin: this.origin,
      token,
      userId,
      userName,
      agentId,
      role,
      expiresAt
    })

    await this.requestJson('/api/skill/device/ack', {
      method: 'POST',
      body: { deviceCode }
    }).catch(() => undefined)

    return {
      status: 'approved',
      authStatus: {
        authenticated: true,
        origin: this.origin,
        userId,
        userName,
        agentId,
        role,
        expiresAt,
        tokenPreview: maskSecret(token),
        error: null
      }
    }
  }

  async getAuthStatus(verifyRemote = false): Promise<ZhiyuAuthStatus> {
    const stored = await this.secretStore.getZhiyuCredential()
    if (!stored || stored.origin !== this.origin) {
      return {
        authenticated: false,
        origin: this.origin,
        userId: null,
        userName: null,
        agentId: null,
        role: null,
        expiresAt: null,
        tokenPreview: null,
        error: null
      }
    }

    if (stored.expiresAt && Number.isFinite(Date.parse(stored.expiresAt))) {
      if (Date.parse(stored.expiresAt) <= Date.now()) {
        return {
          authenticated: false,
          origin: this.origin,
          userId: stored.userId,
          userName: stored.userName,
          agentId: stored.agentId,
          role: stored.role,
          expiresAt: stored.expiresAt,
          tokenPreview: maskSecret(stored.token),
          error: '知遇设备授权已过期，请重新授权'
        }
      }
    }

    if (!verifyRemote) {
      return {
        authenticated: true,
        origin: this.origin,
        userId: stored.userId,
        userName: stored.userName,
        agentId: stored.agentId,
        role: stored.role,
        expiresAt: stored.expiresAt,
        tokenPreview: maskSecret(stored.token),
        error: null
      }
    }

    try {
      const identity = await this.getIdentity()
      const userObj = isPlainObject(identity.user) ? identity.user : {}
      const role: 'admin' | 'member' = identity.role === 'admin' ? 'admin' : 'member'
      return {
        authenticated: true,
        origin: this.origin,
        userId: String(userObj.id ?? stored.userId),
        userName: String(userObj.name ?? stored.userName),
        agentId: String(identity.agentId ?? stored.agentId),
        role,
        expiresAt: String(identity.expiresAt ?? stored.expiresAt),
        tokenPreview: maskSecret(stored.token),
        error: null
      }
    } catch (err) {
      return {
        authenticated: false,
        origin: this.origin,
        userId: stored.userId,
        userName: stored.userName,
        agentId: stored.agentId,
        role: stored.role,
        expiresAt: stored.expiresAt,
        tokenPreview: maskSecret(stored.token),
        error: (err as Error).message
      }
    }
  }

  async logout(): Promise<{ revoked: boolean }> {
    const stored = await this.secretStore.getZhiyuCredential()
    if (stored?.token) {
      await this.requestJson('/api/skill/logout', {
        method: 'POST',
        token: stored.token,
        body: {}
      }).catch(() => undefined)
    }
    await this.secretStore.setZhiyuCredential(null)
    return { revoked: true }
  }

  async getIdentity(): Promise<Record<string, unknown>> {
    return this.callReadOnlySkillTool('screening_identity', {})
  }

  /**
   * Queries Zhiyu server-hosted Beisen OpenAPI proxy readiness & optional live upstream probe.
   * Uses the HR's own personal OneID `sk_screening_*` token with strict origin consistency check.
   */
  async getBeisenProxyStatus(
    options: { probe?: boolean } = {}
  ): Promise<ZhiyuBeisenProxyStatusResponse> {
    const stored = await this.requireBeisenProxyCredential()
    const deviceId = await this.resolveBeisenProxyDeviceId()
    const probeFlag = options.probe === true ? '1' : '0'
    const raw = await this.requestBeisenProxyJson(`/api/beisen-proxy/status?probe=${probeFlag}`, {
      method: 'GET',
      token: stored.token,
      deviceId,
      timeoutMs: BEISEN_PROXY_STATUS_TIMEOUT_MS,
      isWrite: false
    })
    return raw as unknown as ZhiyuBeisenProxyStatusResponse
  }

  /**
   * Invokes a single allowlisted Beisen OpenAPI action via Zhiyu server-hosted proxy.
   * Preserves exact server business error codes without collapsing into generic Zhiyu errors.
   * Strictly 0 automatic retries on writes; network/timeout/5xx faults surface `BEISEN_WRITE_OUTCOME_UNKNOWN`.
   */
  async callBeisenProxy(
    request: ZhiyuBeisenProxyCallPayload,
    options: { isWrite: boolean; idempotencyKey?: string }
  ): Promise<ZhiyuBeisenProxyCallResponse> {
    const stored = await this.requireBeisenProxyCredential()
    const isWrite = options.isWrite === true
    const idempotencyKey = options.idempotencyKey?.trim()
    if (isWrite && (!idempotencyKey || !BEISEN_PROXY_IDEMPOTENCY_KEY_RE.test(idempotencyKey))) {
      throw new ZhiyuClientError(
        'BEISEN_INVALID_REQUEST',
        '北森代理写操作必须携带合法的 Idempotency-Key（8-128 位字母/数字/_.:-）。',
        { status: 400 }
      )
    }
    const deviceId = await this.resolveBeisenProxyDeviceId()
    const body: Record<string, unknown> = {
      action: request.action,
      params: request.params ?? {},
      query: request.query ?? {},
      executeWrite: request.executeWrite === true,
      confirmedByUser: request.confirmedByUser === true,
      purpose: request.purpose ?? '',
      ...(request.maxBatches !== undefined ? { maxBatches: request.maxBatches } : {})
    }
    const raw = await this.requestBeisenProxyJson('/api/beisen-proxy/call', {
      method: 'POST',
      token: stored.token,
      deviceId,
      idempotencyKey: isWrite ? idempotencyKey : undefined,
      timeoutMs: BEISEN_PROXY_CALL_TIMEOUT_MS,
      isWrite,
      body
    })
    return raw as unknown as ZhiyuBeisenProxyCallResponse
  }

  /**
   * Read-only lookup of an HR's own write intent status (`GET /api/beisen-proxy/writes/:intentId`)
   * for safe reconciliation after `BEISEN_WRITE_OUTCOME_UNKNOWN`.
   */
  async getBeisenProxyWriteStatus(intentId: string): Promise<ZhiyuBeisenProxyWriteIntentResponse> {
    const cleanIntentId = String(intentId ?? '').trim()
    if (!cleanIntentId) {
      throw new ZhiyuClientError('BEISEN_INVALID_REQUEST', '写入意图 ID（intentId）不能为空。', {
        status: 400
      })
    }
    const stored = await this.requireBeisenProxyCredential()
    const deviceId = await this.resolveBeisenProxyDeviceId()
    const raw = await this.requestBeisenProxyJson(
      `/api/beisen-proxy/writes/${encodeURIComponent(cleanIntentId)}`,
      {
        method: 'GET',
        token: stored.token,
        deviceId,
        timeoutMs: BEISEN_PROXY_STATUS_TIMEOUT_MS,
        isWrite: false
      }
    )
    return raw as unknown as ZhiyuBeisenProxyWriteIntentResponse
  }

  /**
   * Read-only lookup of an HR's own write intent status by client Idempotency-Key
   * (`GET /api/beisen-proxy/writes?idempotencyKey=...`) for safe reconciliation when a timeout
   * or disconnect occurred before an `intentId` was received.
   */
  async getBeisenProxyWriteStatusByKey(
    idempotencyKey: string
  ): Promise<ZhiyuBeisenProxyWriteIntentResponse> {
    const cleanKey = String(idempotencyKey ?? '').trim()
    if (!cleanKey || !BEISEN_PROXY_IDEMPOTENCY_KEY_RE.test(cleanKey)) {
      throw new ZhiyuClientError(
        'BEISEN_INVALID_REQUEST',
        'Idempotency-Key 不合法（需 8-128 位字母/数字/_.:-）。',
        { status: 400 }
      )
    }
    const stored = await this.requireBeisenProxyCredential()
    const deviceId = await this.resolveBeisenProxyDeviceId()
    const raw = await this.requestBeisenProxyJson(
      `/api/beisen-proxy/writes?idempotencyKey=${encodeURIComponent(cleanKey)}`,
      {
        method: 'GET',
        token: stored.token,
        deviceId,
        timeoutMs: BEISEN_PROXY_STATUS_TIMEOUT_MS,
        isWrite: false
      }
    )
    return raw as unknown as ZhiyuBeisenProxyWriteIntentResponse
  }

  /**
   * Executes a strictly read-only Zhiyu skill tool under the HR's own personal OneID device-auth
   * token (`sk_screening_*`). Rejects any non-allowlisted tool BEFORE touching credentials or network.
   */
  async callReadOnlySkillTool(
    tool: string,
    args: Record<string, unknown> = {}
  ): Promise<Record<string, unknown>> {
    const cleanTool = String(tool ?? '').trim()
    if (!ZHIYU_READONLY_SKILL_TOOLS.has(cleanTool)) {
      throw new ZhiyuClientError(
        'ZHIYU_READONLY_VIOLATION',
        `安全红线：知遇只读查询通道严禁调用非白名单工具「${cleanTool || 'unknown'}」。`,
        { status: 403 }
      )
    }
    return this.callSkillTool(cleanTool, args, { isWrite: false })
  }

  async listReviewers(params: {
    query: string
    page?: number
    limit?: number
  }): Promise<ZhiyuReviewer[]> {
    const reviewers = await this.searchReviewers(params.query, params.page ?? 1)
    if (params.limit !== undefined && Number.isFinite(params.limit) && params.limit > 0) {
      return reviewers.slice(0, Math.trunc(params.limit))
    }
    return reviewers
  }

  async searchReviewers(query: string, page = 1): Promise<ZhiyuReviewer[]> {
    const trimmed = query.trim()
    if (!trimmed) return []
    const res = await this.callSkillTool('screening_search_reviewers', {
      q: trimmed,
      page
    })

    const rawItems = Array.isArray(res.reviewers)
      ? res.reviewers
      : Array.isArray(res.items)
        ? res.items
        : Array.isArray(res.users)
          ? res.users
          : []

    return rawItems
      .filter((item): item is Record<string, unknown> => isPlainObject(item))
      .map((item) => ({
        userId: String(item.userId ?? item.id ?? ''),
        name: String(item.name ?? ''),
        department: String(
          item.department ?? item.departmentName ?? item.deptName ?? item.orgPath ?? ''
        ),
        title: String(item.title ?? item.position ?? item.jobTitle ?? ''),
        employeeNo: String(item.employeeNo ?? item.jobNumber ?? item.empNo ?? ''),
        status: typeof item.status === 'string' ? item.status : undefined
      }))
      .filter((r) => Boolean(r.userId && r.name))
  }

  async listBatches(
    filters: {
      platform?: PlatformId
      q?: string
      from?: string
      to?: string
      page?: number
      pageSize?: number
    } = {}
  ): Promise<ZhiyuBatchSummary[]> {
    const res = await this.callSkillTool('screening_list_batches', filters)
    const rawBatches = Array.isArray(res.batches)
      ? res.batches
      : Array.isArray(res.items)
        ? res.items
        : []

    return rawBatches
      .filter((item): item is Record<string, unknown> => isPlainObject(item))
      .map((item) => this.toBatchSummary(item))
      .filter((b): b is ZhiyuBatchSummary => b !== null)
  }

  async getBatch(batchId: string): Promise<ZhiyuBatchSummary> {
    const res = await this.callSkillTool('screening_get_batch', { batchId })
    const raw = isPlainObject(res.batch) ? res.batch : res
    const summary = this.toBatchSummary(raw)
    if (!summary) {
      throw new ZhiyuClientError('ZHIYU_BATCH_NOT_FOUND', `未找到批次：${batchId}`)
    }
    return summary
  }

  async uploadMaterial(params: { name: string; base64: string }): Promise<{ materialId: string }> {
    const res = await this.callSkillTool('screening_upload_material', params, { isWrite: false })
    const materialId = String(res.materialId ?? res.id ?? '')
    if (!materialId) {
      throw new ZhiyuClientError('ZHIYU_MATERIAL_UPLOAD_FAILED', '知遇原件上传未返回 materialId')
    }
    return { materialId }
  }

  /**
   * Pushes confirmed candidates to Zhiyu with all 3 hard gates:
   * 1. Policy 2 strict original attachment check (verified + readable + 1B..30MB + SHA-256 match)
   * 2. `platform: "liepin"`, `visualReviewed: true`, `uploaderDevice`, `reportMarkdown`, NEVER `chatContacts`
   * 3. Persistent idempotent `requestId` transaction; exit code 4 / unknown permanently locks candidates
   */
  async pushBatch(params: PushBatchParams): Promise<PushBatchResult> {
    if (!params.confirmedByUser) {
      throw new ZhiyuClientError(
        'USER_CONFIRMATION_REQUIRED',
        '必须由 HR 在推送预览弹框中显式点击确认后，才能向知遇发起写入。'
      )
    }

    if (!params.candidateUids.length) {
      throw new ZhiyuClientError('NO_CANDIDATES_SELECTED', '请至少选择 1 位候选人')
    }

    const uniqueReviewerIds = [
      ...new Set(params.reviewerIds.map((id) => id.trim()).filter(Boolean))
    ]
    if (!uniqueReviewerIds.length) {
      throw new ZhiyuClientError('NO_REVIEWERS_SELECTED', '请至少选择 1 位有效知遇面试官')
    }

    const round = await this.configStore.readRound(params.roundId)
    const selectedCandidates = this.resolveAndGuardSelectedCandidates(round, params.candidateUids)

    const isAutoPush = params.pushMode === 'auto'
    // Layer 3 Defense: Finalized-JD auto-push NEVER allows `platform_online_export` for ANY platform.
    const effectiveAllowZhilianOfficialExport =
      !isAutoPush &&
      params.platform === 'zhilian' &&
      params.allowZhilianOfficialExport === true

    // Hard Gate 1: Validate every candidate's push material BEFORE any network write
    const verifiedMaterials = new Map<string, ValidatedPushMaterial>()
    const materialSourceKinds: Record<string, PushMaterialSourceKind> = {}
    for (const candidate of selectedCandidates) {
      const candidateWithPlatform: ReviewCandidate = {
        ...candidate,
        platform: candidate.platform ?? params.platform
      }
      const material = await validateAndReadPushMaterial(candidateWithPlatform, {
        allowZhilianOfficialExport: effectiveAllowZhilianOfficialExport
      })
      if (isAutoPush && material.fileSourceKind !== 'original_attachment') {
        throw new ZhiyuClientError(
          'ORIGINAL_ATTACHMENT_REQUIRED',
          `自动推送知遇严格仅允许候选人本人附件原件，已阻断「${candidate.name}」。`
        )
      }
      verifiedMaterials.set(candidate.uid, material)
      materialSourceKinds[candidate.uid] = material.fileSourceKind
    }

    const requestId = params.requestId?.trim() || `dsh-push-${randomUUID()}`
    const existingTx = await this.configStore.readPushTransaction(requestId)
    if (existingTx && existingTx.status === 'unknown' && existingTx.locked) {
      throw new ZhiyuClientError(
        'PUSH_TRANSACTION_LOCKED_UNKNOWN',
        `请求 ${requestId} 处于未知态并已锁定，禁止重复提交，请执行只读对账查询。`,
        { exitCode: 4, requestId }
      )
    }

    const nowDate = new Date()
    const now = nowDate.toISOString()
    const account = params.account?.trim() || `${params.platform}-account`
    const normalizedAccountId = normalizeAccountSlotForBatch(
      params.accountId ?? existingTx?.accountId ?? selectedCandidates[0]?.accountId ?? null
    )
    const isDirectPush = isDirectPushRoundId(round.roundId)
    const explicitAppendTo = params.appendTo?.trim() || null
    const explicitRevisionReason = params.revisionReason?.trim() || null
    const sourceJobTitle =
      round.jobContext.title?.trim() ||
      selectedCandidates.find((c) => c.jobTitle?.trim())?.jobTitle?.trim() ||
      '招聘筛选'
    const requestedRecommendedTitle = (
      existingTx?.recommendedJobTitle ??
      params.recommendedJobTitle ??
      ''
    ).trim()
    const isCrossJob = Boolean(
      existingTx
        ? existingTx.isCrossJob === true
        : requestedRecommendedTitle &&
            normalizeJobTitleForComparison(requestedRecommendedTitle) !==
              normalizeJobTitleForComparison(sourceJobTitle)
    )
    const effectiveJobTitle = isCrossJob ? requestedRecommendedTitle : round.jobContext.title
    const explicitRecommendedKey = params.recommendedJobKey?.trim() || ''
    const effectiveJobKey = isCrossJob
      ? existingTx?.effectiveJobContextKey?.trim() ||
        explicitRecommendedKey ||
        buildCrossJobContextKey(params.platform, effectiveJobTitle)
      : round.jobContext.key
    const effectiveJobContext = {
      key: effectiveJobKey,
      title: effectiveJobTitle,
      ...(round.jobContext.recruitmentType
        ? { recruitmentType: round.jobContext.recruitmentType }
        : {})
    }

    if (!existingTx && isCrossJob && explicitAppendTo) {
      throw new ZhiyuClientError(
        'CROSS_JOB_APPEND_FORBIDDEN',
        '跨岗推荐禁止追加至原岗位批次，请以独立新批推送。',
        { status: 400, requestId }
      )
    }

    const autoPushJobKey = isAutoPush ? params.autoPushAuthorization?.jobKey?.trim() || null : null
    if (isAutoPush && (!autoPushJobKey || !params.autoPushAuthorization?.enabledAt?.trim())) {
      throw new ZhiyuClientError(
        'AUTO_PUSH_AUTHORIZATION_REQUIRED',
        '自动推送知遇必须携带已定稿岗位的自动推授权凭证（jobKey 与 enabledAt）。'
      )
    }

    const platformCn = platformDisplayLabelCn(params.platform)
    const todayBeijingCompact = formatBeijingCompactDate(nowDate)
    const defaultTitle =
      params.title?.trim() ||
      (isAutoPush
        ? `${platformCn}-${effectiveJobTitle}-自动推-${todayBeijingCompact}`
        : `${params.platform === 'liepin' ? '猎聘' : params.platform}-${effectiveJobTitle}-${round.roundId}`)
    const requestIdTail8 = extractSafeRequestIdTail8(requestId)

    let sourceRunId: string
    let sourceBatchId: string
    let title: string
    let resolvedAppendTo: string | null = null
    let resolvedRevisionReason: string | null = null
    let effectiveSubmitRequestId = requestId

    const shouldResetPoisonedAppend = Boolean(
      existingTx &&
        existingTx.status === 'failed' &&
        !existingTx.locked &&
        existingTx.appendTo?.trim() &&
        isImmutableBatchAppendMismatchError(existingTx.lastError)
    )

    if (existingTx && !shouldResetPoisonedAppend) {
      // Exact same requestId retry: preserve persisted sourceRunId/sourceBatchId/title/appendTo for idempotency
      sourceRunId = existingTx.sourceRunId
      sourceBatchId = existingTx.sourceBatchId
      title = existingTx.title
      resolvedAppendTo = existingTx.appendTo?.trim() || null
      resolvedRevisionReason = resolvedAppendTo
        ? existingTx.revisionReason?.trim() ||
          explicitRevisionReason ||
          (isAutoPush ? DEFAULT_AUTO_PUSH_APPEND_REVISION_REASON : DEFAULT_APPEND_REVISION_REASON)
        : null
    } else if (existingTx && shouldResetPoisonedAppend) {
      // Previous failed retry was poisoned by immutable batch mismatch on appendTo:
      // clear appendTo and cleanly fork into a standalone batch while reusing uploaded materialIds.
      resolvedAppendTo = null
      resolvedRevisionReason = null
      effectiveSubmitRequestId = `${requestId}-standalone`
      sourceRunId = isCrossJob
        ? buildCrossJobDerivedSourceRunId(
            round.roundId,
            effectiveJobKey,
            effectiveSubmitRequestId,
            nowDate
          )
        : buildDatedDerivedSourceRunId(round.roundId, effectiveSubmitRequestId, nowDate)
      sourceBatchId = `${params.platform}-${sourceRunId}`
      title = defaultTitle
    } else if (isAutoPush && !explicitAppendTo) {
      // Finalized-JD Auto-Push: Beijing same-day smart auto-append when ALL 8 keys match
      // (platform, account + accountId slot, pushMode==='auto', autoPushJobKey, normalized target job title,
      //  sorted reviewerIds, exact batchContextSnapshot/effectiveJobContext, same Beijing calendar day).
      const allTransactions = await this.configStore.listPushTransactions().catch(() => [])
      const todayBeijingDate = formatBeijingIsoDate(nowDate)
      const effectiveTargetNorm = normalizeJobTitleForComparison(effectiveJobTitle)
      const sameDayAutoSucceeded = allTransactions.find((item) => {
        if (item.status !== 'succeeded' || !item.batchId?.trim()) return false
        if (item.platform !== params.platform) return false
        if (!isSameTransactionAccountScope(item, account, normalizedAccountId)) return false
        if (item.pushMode !== 'auto') return false
        if ((item.autoPushJobKey ?? null) !== autoPushJobKey) return false
        const itemTargetNorm = normalizeJobTitleForComparison(
          item.recommendedJobTitle ?? item.sourceJobTitle ?? ''
        )
        if (itemTargetNorm !== effectiveTargetNorm) return false
        if (!sortedStringArraysEqual(item.reviewerIds, uniqueReviewerIds)) return false
        if (!isSameBatchContext(item, effectiveJobContext)) return false
        return formatBeijingIsoDate(item.createdAt || item.updatedAt) === todayBeijingDate
      })
      if (sameDayAutoSucceeded?.batchId) {
        resolvedAppendTo = sameDayAutoSucceeded.batchId
        resolvedRevisionReason =
          explicitRevisionReason || DEFAULT_AUTO_PUSH_APPEND_REVISION_REASON
        sourceBatchId = sameDayAutoSucceeded.sourceBatchId
        sourceRunId = sameDayAutoSucceeded.sourceRunId
        title = sameDayAutoSucceeded.title
      } else if (isCrossJob) {
        resolvedAppendTo = null
        resolvedRevisionReason = null
        sourceRunId = buildCrossJobDerivedSourceRunId(
          round.roundId,
          effectiveJobKey,
          requestId,
          nowDate
        )
        sourceBatchId = `${params.platform}-${sourceRunId}`
        title = defaultTitle
      } else {
        resolvedAppendTo = null
        resolvedRevisionReason = null
        sourceRunId = buildDatedDerivedSourceRunId(round.roundId, requestId, nowDate)
        sourceBatchId = `${params.platform}-${sourceRunId}`
        title = defaultTitle
      }
    } else if (isCrossJob) {
      // Cross-job recommendation: NEVER append into original job's batch; derive dedicated -xjob- sourceRunId
      resolvedAppendTo = null
      resolvedRevisionReason = null
      sourceRunId = buildCrossJobDerivedSourceRunId(
        round.roundId,
        effectiveJobKey,
        requestId,
        nowDate
      )
      sourceBatchId = `${params.platform}-${sourceRunId}`
      title = defaultTitle
    } else if (explicitAppendTo) {
      const allTransactions = await this.configStore.listPushTransactions().catch(() => [])
      const parentTx = allTransactions.find(
        (item) =>
          item.status === 'succeeded' &&
          item.batchId === explicitAppendTo &&
          item.platform === params.platform
      )
      if (parentTx && !isSameTransactionAccountScope(parentTx, account, normalizedAccountId)) {
        throw new ZhiyuClientError(
          'APPEND_ACCOUNT_MISMATCH',
          `目标批次 ${explicitAppendTo} 属于来源账号「${parentTx.account}」，与当前账号「${account}」不一致，禁止跨账号追加至原批次。`,
          { status: 400, requestId }
        )
      }
      resolvedAppendTo = explicitAppendTo
      resolvedRevisionReason = explicitRevisionReason || DEFAULT_APPEND_REVISION_REASON
      sourceRunId = parentTx?.sourceRunId ?? round.roundId
      sourceBatchId =
        parentTx?.sourceBatchId ?? `${params.platform}-${round.roundId}-${requestIdTail8}`
      title = parentTx?.title ?? defaultTitle
      if (parentTx?.batchContextSnapshot) {
        effectiveJobContext.key = parentTx.batchContextSnapshot.key
        effectiveJobContext.title = parentTx.batchContextSnapshot.title
        const snapRecType = parentTx.batchContextSnapshot.recruitmentType
        if (snapRecType === 'social' || snapRecType === 'campus' || snapRecType === 'unknown') {
          effectiveJobContext.recruitmentType = snapRecType
        } else {
          delete effectiveJobContext.recruitmentType
        }
      }
    } else if (isDirectPush) {
      // Synthetic direct-push round: derive unique dated sourceRunId per new push request
      sourceRunId = buildDatedDerivedSourceRunId(round.roundId, requestId, nowDate)
      sourceBatchId = `${params.platform}-${sourceRunId}`
      title = defaultTitle
    } else {
      // Real sourcing round: auto-append within the same Beijing calendar day; auto-split across days
      // Strictly exclude cross-job, auto-push, cross-account, and mismatched batch-context transactions
      const allTransactions = await this.configStore.listPushTransactions().catch(() => [])
      const roundJobNorm = normalizeJobTitleForComparison(round.jobContext.title)
      const matchingSucceeded = allTransactions.filter(
        (item) =>
          item.status === 'succeeded' &&
          Boolean(item.batchId && item.batchId.trim()) &&
          item.platform === params.platform &&
          item.roundId === round.roundId &&
          isSameTransactionAccountScope(item, account, normalizedAccountId) &&
          item.pushMode !== 'auto' &&
          item.isCrossJob !== true &&
          isSameBatchContext(item, effectiveJobContext) &&
          (!item.recommendedJobTitle ||
            normalizeJobTitleForComparison(item.recommendedJobTitle) === roundJobNorm)
      )
      const todayBeijingDate = formatBeijingIsoDate(nowDate)
      const sameDaySucceeded = matchingSucceeded.find(
        (item) => formatBeijingIsoDate(item.createdAt || item.updatedAt) === todayBeijingDate
      )
      if (sameDaySucceeded?.batchId) {
        resolvedAppendTo = sameDaySucceeded.batchId
        resolvedRevisionReason = explicitRevisionReason || DEFAULT_APPEND_REVISION_REASON
        sourceBatchId = sameDaySucceeded.sourceBatchId
        sourceRunId = sameDaySucceeded.sourceRunId
        title = sameDaySucceeded.title
      } else if (matchingSucceeded.length > 0) {
        // Cross-day guard: never append back into a historical date batch
        sourceRunId = buildDatedDerivedSourceRunId(round.roundId, requestId, nowDate)
        sourceBatchId = `${params.platform}-${sourceRunId}`
        title = defaultTitle
      } else {
        sourceRunId = round.roundId
        sourceBatchId = `${params.platform}-${round.roundId}-${requestIdTail8}`
        title = defaultTitle
      }
    }

    const batchContextSnapshot = {
      key: effectiveJobContext.key,
      title: effectiveJobContext.title,
      recruitmentType: effectiveJobContext.recruitmentType ?? null
    }
    const effectivePushMode: CandidatePushMode = isAutoPush ? 'auto' : 'manual'
    const tx: PushTransaction = {
      requestId,
      platform: params.platform,
      roundId: round.roundId,
      sourceBatchId,
      sourceRunId,
      appendTo: resolvedAppendTo,
      ...(resolvedRevisionReason ? { revisionReason: resolvedRevisionReason } : {}),
      ...(isCrossJob
        ? {
            isCrossJob: true,
            sourceJobTitle,
            recommendedJobTitle: effectiveJobTitle,
            effectiveJobContextKey: effectiveJobKey
          }
        : isAutoPush
          ? {
              sourceJobTitle,
              recommendedJobTitle: effectiveJobTitle,
              effectiveJobContextKey: effectiveJobKey
            }
          : {}),
      pushMode: effectivePushMode,
      ...(autoPushJobKey ? { autoPushJobKey } : {}),
      title,
      account,
      ...(normalizedAccountId ? { accountId: normalizedAccountId } : {}),
      batchContextSnapshot,
      candidateUids: selectedCandidates.map((c) => c.uid),
      reviewerIds: uniqueReviewerIds,
      materialIds: existingTx?.materialIds ? { ...existingTx.materialIds } : {},
      materialSourceKinds: {
        ...(existingTx?.materialSourceKinds ?? {}),
        ...materialSourceKinds
      },
      status: 'pushing',
      batchId: null,
      locked: true,
      createdAt: existingTx?.createdAt ?? now,
      updatedAt: now,
      ...(existingTx?.pushedAt ? { pushedAt: existingTx.pushedAt } : {}),
      reconciledAt: null,
      lastError: null
    }
    await this.configStore.savePushTransaction(tx)

    for (const candidate of selectedCandidates) {
      const fileSourceKind = materialSourceKinds[candidate.uid] ?? 'original_attachment'
      await this.configStore.updateCandidate(round.roundId, candidate.uid, {
        pushState: {
          status: 'pushing',
          requestId,
          batchId: null,
          lastError: null,
          pushMode: effectivePushMode,
          fileSourceKind,
          ...(isAutoPush ? { autoPushAttemptedAt: now } : {})
        }
      })
    }

    // Step 1: Upload verified original attachments
    try {
      for (const candidate of selectedCandidates) {
        if (tx.materialIds[candidate.uid]) continue
        const mat = verifiedMaterials.get(candidate.uid)!
        const uploaded = await this.uploadMaterial({
          name: mat.filename,
          base64: mat.base64
        })
        tx.materialIds[candidate.uid] = uploaded.materialId
        tx.updatedAt = new Date().toISOString()
        await this.configStore.savePushTransaction(tx)
      }
    } catch (err) {
      const errorMsg = (err as Error).message
      const errCode = err instanceof ZhiyuClientError ? err.code : 'ZHIYU_MATERIAL_UPLOAD_FAILED'
      const failedAt = new Date().toISOString()
      tx.status = 'failed'
      tx.locked = false
      tx.lastError = errorMsg
      tx.updatedAt = failedAt
      await this.configStore.savePushTransaction(tx)
      for (const candidate of selectedCandidates) {
        await this.configStore.updateCandidate(round.roundId, candidate.uid, {
          pushState: {
            status: 'failed',
            requestId,
            batchId: null,
            lastError: errorMsg,
            pushMode: effectivePushMode,
            ...(isAutoPush
              ? {
                  autoPushAttemptedAt: failedAt,
                  autoPushError: errorMsg,
                  autoPushErrorCode: errCode
                }
              : {})
          }
        })
      }
      throw err
    }

    // Step 2: Build strict upload batch payload (Hard Gate 2: NEVER include chatContacts)
    const uploaderDevice = await this.resolveUploaderDevice()
    const rawCustomReport = params.reportMarkdown?.trim()
    const hasPlatformOnlineExport = Object.values(materialSourceKinds).some(
      (kind) => kind === 'platform_online_export'
    )
    let reportMarkdown =
      rawCustomReport ||
      this.buildDefaultReportMarkdown(round, selectedCandidates, {
        effectiveContext: effectiveJobContext,
        isCrossJob,
        sourceJobTitle,
        platformLabel: platformCn,
        materialSourceKinds
      })
    if (isCrossJob && rawCustomReport && !rawCustomReport.includes('【跨岗推荐溯源】')) {
      reportMarkdown = `${rawCustomReport}\n\n> 【跨岗推荐溯源】原平台：${platformCn}｜原筛出岗位：${sourceJobTitle} → 推荐目标岗位：${effectiveJobContext.title}`
    }
    if (
      hasPlatformOnlineExport &&
      rawCustomReport &&
      !rawCustomReport.includes('智联官方导出 PDF')
    ) {
      reportMarkdown = `${reportMarkdown}\n\n> 【附件来源说明】本批次包含智联官方导出 PDF（非候选人本人上传附件），具体来源已在各候选人推荐理由中标明。`
    }

    const batchCandidates = selectedCandidates.map((candidate) => {
      const materialId = tx.materialIds[candidate.uid]
      const fileSourceKind = materialSourceKinds[candidate.uid] ?? 'original_attachment'
      const evidenceText =
        candidate.sourceEvidence?.trim() ||
        candidate.evidence.map((e) => `${e.claim}（原文：${e.sourceQuote}）`).join('；') ||
        candidate.summary
      const baseReason = (candidate.draftReason || candidate.summary || '符合岗位要求').trim()
      const candSourceJob = candidate.jobTitle?.trim() || sourceJobTitle
      const crossJobSuffix = isCrossJob
        ? ` 【跨岗来源：原${platformCn}「${candSourceJob}」岗位筛出，跨岗推荐至「${effectiveJobContext.title}」】`
        : ''
      const exportTagSuffix =
        fileSourceKind === 'platform_online_export'
          ? ` ${ZHILIAN_OFFICIAL_EXPORT_REASON_TAG}`
          : ''
      const finalReason = composeFinalReasonWithConfirmations(
        baseReason,
        candidate.communicationConfirmations,
        {
          crossJobSuffix,
          exportTagSuffix,
          maxLen: 10_000
        }
      )
      const profile = buildZhiyuCandidateProfile(candidate, params.platform, fileSourceKind)
      const payloadCandidate = {
        uid: candidate.uid,
        name: candidate.name,
        materialId,
        visualReviewed: true as const,
        sourceEvidence: evidenceText.slice(0, 5000),
        reason: finalReason,
        ...(Object.keys(profile).length > 0 ? { profile } : {}),
        context: { ...effectiveJobContext }
      }
      if ('chatContacts' in payloadCandidate) {
        throw new ZhiyuClientError('FORBIDDEN_CHAT_CONTACTS', '禁止在猎聘批次中传递 chatContacts')
      }
      return payloadCandidate
    })

    const buildUploadBatchPayload = (opts: {
      submitRequestId: string
      appendTo: string | null
      revisionReason: string | null
      batchSourceBatchId: string
      batchSourceRunId: string
      batchTitle: string
    }) => ({
      requestId: opts.submitRequestId,
      ...(opts.appendTo ? { appendTo: opts.appendTo } : {}),
      batch: {
        sourceBatchId: opts.batchSourceBatchId,
        sourceRunId: opts.batchSourceRunId,
        title: opts.batchTitle,
        platform: params.platform,
        account: tx.account,
        deviceId: uploaderDevice.id,
        deviceName: uploaderDevice.computerName,
        uploaderDevice,
        context: { ...effectiveJobContext },
        reportMarkdown,
        ...(opts.appendTo && opts.revisionReason ? { revisionReason: opts.revisionReason } : {}),
        reviewerIds: uniqueReviewerIds,
        candidates: batchCandidates
      }
    })

    const batchPayload = buildUploadBatchPayload({
      submitRequestId: effectiveSubmitRequestId,
      appendTo: resolvedAppendTo,
      revisionReason: resolvedRevisionReason,
      batchSourceBatchId: sourceBatchId,
      batchSourceRunId: sourceRunId,
      batchTitle: title
    })

    // Step 3: Call screening_upload_batch with fixed Idempotency-Key
    // If an implicit auto-append deterministically fails with HTTP 400 immutable-batch mismatch
    // (NOT exitCode 4 / ZHIYU_WRITE_UNKNOWN!), perform a single safe downgrade to a standalone batch
    // reusing already-uploaded materialIds so candidates are never deadlocked.
    try {
      let res: Record<string, unknown>
      try {
        res = await this.callSkillTool('screening_upload_batch', batchPayload, {
          isWrite: true,
          requestId: effectiveSubmitRequestId
        })
      } catch (firstErr) {
        const canSafeDowngradeToStandalone =
          Boolean(resolvedAppendTo) &&
          !explicitAppendTo &&
          firstErr instanceof ZhiyuClientError &&
          firstErr.exitCode !== 4 &&
          firstErr.code !== 'ZHIYU_WRITE_UNKNOWN' &&
          (firstErr.status === undefined || [400, 409, 422].includes(firstErr.status)) &&
          isImmutableBatchAppendMismatchError(firstErr.message)
        if (!canSafeDowngradeToStandalone) {
          throw firstErr
        }

        const standaloneRequestId = `${requestId}-standalone`
        const standaloneSourceRunId = isCrossJob
          ? buildCrossJobDerivedSourceRunId(
              round.roundId,
              effectiveJobKey,
              standaloneRequestId,
              nowDate
            )
          : buildDatedDerivedSourceRunId(round.roundId, standaloneRequestId, nowDate)
        const standaloneSourceBatchId = `${params.platform}-${standaloneSourceRunId}`
        const standaloneTitle = defaultTitle

        tx.appendTo = null
        delete tx.revisionReason
        tx.sourceRunId = standaloneSourceRunId
        tx.sourceBatchId = standaloneSourceBatchId
        tx.title = standaloneTitle
        tx.updatedAt = new Date().toISOString()
        await this.configStore.savePushTransaction(tx)

        const standalonePayload = buildUploadBatchPayload({
          submitRequestId: standaloneRequestId,
          appendTo: null,
          revisionReason: null,
          batchSourceBatchId: standaloneSourceBatchId,
          batchSourceRunId: standaloneSourceRunId,
          batchTitle: standaloneTitle
        })
        res = await this.callSkillTool('screening_upload_batch', standalonePayload, {
          isWrite: true,
          requestId: standaloneRequestId
        })
      }
      const batchObj = isPlainObject(res.batch) ? res.batch : res
      const batchId = String(batchObj.batchId ?? batchObj.id ?? res.batchId ?? '')
      if (!batchId) {
        throw new ZhiyuClientError(
          'ZHIYU_WRITE_UNKNOWN',
          '知遇批次创建回执缺少 batchId，状态未知，已锁定原请求 ID，请执行只读对账。',
          { exitCode: 4, requestId }
        )
      }

      const completedAt = new Date().toISOString()
      const effectivePushedAt = isValidIsoTimestamp(tx.pushedAt) ? tx.pushedAt.trim() : completedAt
      tx.status = 'succeeded'
      tx.batchId = batchId
      tx.locked = false
      tx.pushedAt = effectivePushedAt
      tx.updatedAt = completedAt
      tx.lastError = null
      await this.configStore.savePushTransaction(tx)

      for (const candidate of selectedCandidates) {
        const fileSourceKind = materialSourceKinds[candidate.uid] ?? 'original_attachment'
        await this.configStore.updateCandidate(round.roundId, candidate.uid, {
          pushState: {
            status: 'succeeded',
            requestId,
            batchId,
            pushedAt: effectivePushedAt,
            reconciledAt: null,
            lastError: null,
            pushMode: effectivePushMode,
            fileSourceKind,
            autoPushedAt: isAutoPush ? effectivePushedAt : null,
            autoPushAttemptedAt: isAutoPush ? effectivePushedAt : null,
            autoPushError: null,
            autoPushErrorCode: null
          }
        })
      }

      return {
        transaction: tx,
        batchUrl: `${this.origin}/batches/${encodeURIComponent(batchId)}`
      }
    } catch (err) {
      const zhiyuErr =
        err instanceof ZhiyuClientError
          ? err
          : new ZhiyuClientError('ZHIYU_WRITE_UNKNOWN', (err as Error).message, {
              exitCode: 4,
              requestId
            })

      const isUnknown = zhiyuErr.exitCode === 4 || zhiyuErr.code === 'ZHIYU_WRITE_UNKNOWN'
      const updatedAt = new Date().toISOString()

      if (isUnknown) {
        tx.status = 'unknown'
        tx.locked = true
        tx.lastError = zhiyuErr.message
        tx.updatedAt = updatedAt
        await this.configStore.savePushTransaction(tx)

        for (const candidate of selectedCandidates) {
          const fileSourceKind = materialSourceKinds[candidate.uid] ?? 'original_attachment'
          await this.configStore.updateCandidate(round.roundId, candidate.uid, {
            pushState: {
              status: 'unknown',
              requestId,
              batchId: null,
              lastError: zhiyuErr.message,
              pushMode: effectivePushMode,
              fileSourceKind,
              ...(isAutoPush
                ? {
                    autoPushAttemptedAt: updatedAt,
                    autoPushError: zhiyuErr.message,
                    autoPushErrorCode: zhiyuErr.code
                  }
                : {})
            }
          })
        }
      } else {
        tx.status = 'failed'
        tx.locked = false
        tx.lastError = zhiyuErr.message
        tx.updatedAt = updatedAt
        await this.configStore.savePushTransaction(tx)

        for (const candidate of selectedCandidates) {
          await this.configStore.updateCandidate(round.roundId, candidate.uid, {
            pushState: {
              status: 'failed',
              requestId,
              batchId: null,
              lastError: zhiyuErr.message,
              pushMode: effectivePushMode,
              ...(isAutoPush
                ? {
                    autoPushAttemptedAt: updatedAt,
                    autoPushError: zhiyuErr.message,
                    autoPushErrorCode: zhiyuErr.code
                  }
                : {})
            }
          })
        }
      }

      throw zhiyuErr
    }
  }

  /**
   * Hard Gate 3 (Read-only reconciliation):
   * - Single empty / failed read-only reconcile MUST NEVER unlock!
   * - ONLY when an existing remote batch explicitly matches does it transition to `succeeded`.
   */
  async reconcilePushTransaction(requestId: string): Promise<ReconcileBatchResult> {
    const tx = await this.configStore.readPushTransaction(requestId)
    if (!tx) {
      throw new ZhiyuClientError('PUSH_TRANSACTION_NOT_FOUND', `未找到推送事务：${requestId}`)
    }

    if (tx.status === 'succeeded' && tx.batchId) {
      return {
        matched: true,
        transaction: tx,
        batch: {
          batchId: tx.batchId,
          sourceBatchId: tx.sourceBatchId,
          sourceRunId: tx.sourceRunId,
          requestId: tx.requestId,
          platform: tx.platform,
          title: tx.title,
          url: `${this.origin}/batches/${encodeURIComponent(tx.batchId)}`
        }
      }
    }

    const reconciledAt = new Date().toISOString()
    let matchedBatch: ZhiyuBatchSummary | null = null

    try {
      const batches = await this.listBatches({
        platform: tx.platform,
        q: tx.sourceBatchId
      })
      matchedBatch =
        batches.find(
          (b) =>
            (b.requestId && b.requestId === tx.requestId) ||
            (b.sourceBatchId === tx.sourceBatchId &&
              (!b.sourceRunId || b.sourceRunId === tx.sourceRunId))
        ) ?? null
    } catch (err) {
      tx.status = 'unknown'
      tx.locked = true
      tx.reconciledAt = reconciledAt
      tx.updatedAt = reconciledAt
      tx.lastError = `只读对账暂未确认：${(err as Error).message}`
      await this.configStore.savePushTransaction(tx)
      return {
        matched: false,
        transaction: tx,
        batch: null
      }
    }

    if (!matchedBatch || !matchedBatch.batchId) {
      tx.status = 'unknown'
      tx.locked = true
      tx.reconciledAt = reconciledAt
      tx.updatedAt = reconciledAt
      tx.lastError = '只读对账未匹配到远端批次，继续保持原请求 ID 锁定，禁止更换请求 ID 重发。'
      await this.configStore.savePushTransaction(tx)
      return {
        matched: false,
        transaction: tx,
        batch: null
      }
    }

    const effectivePushedAt =
      (isValidIsoTimestamp(tx.pushedAt) ? tx.pushedAt.trim() : null) ??
      (isValidIsoTimestamp(matchedBatch.createdAt) ? matchedBatch.createdAt.trim() : null) ??
      (isValidIsoTimestamp(tx.createdAt) ? tx.createdAt.trim() : null) ??
      reconciledAt
    tx.status = 'succeeded'
    tx.batchId = matchedBatch.batchId
    tx.locked = false
    tx.pushedAt = effectivePushedAt
    tx.reconciledAt = reconciledAt
    tx.updatedAt = reconciledAt
    tx.lastError = null
    await this.configStore.savePushTransaction(tx)

    for (const uid of tx.candidateUids) {
      await this.configStore
        .updateCandidate(tx.roundId, uid, {
          pushState: {
            status: 'succeeded',
            requestId: tx.requestId,
            batchId: matchedBatch.batchId,
            pushedAt: effectivePushedAt,
            reconciledAt,
            lastError: null,
            ...(tx.pushMode ? { pushMode: tx.pushMode } : {}),
            ...(tx.pushMode === 'auto' ? { autoPushedAt: effectivePushedAt } : {}),
            autoPushError: null,
            autoPushErrorCode: null
          }
        })
        .catch(() => undefined)
    }

    return {
      matched: true,
      transaction: tx,
      batch: {
        ...matchedBatch,
        url: `${this.origin}/batches/${encodeURIComponent(matchedBatch.batchId)}`
      }
    }
  }

  private resolveAndGuardSelectedCandidates(
    round: ReviewRoundFile,
    candidateUids: string[]
  ): ReviewCandidate[] {
    const selected: ReviewCandidate[] = []
    for (const uid of candidateUids) {
      const candidate = round.candidates.find((c) => c.uid === uid)
      if (!candidate) {
        throw new ZhiyuClientError('CANDIDATE_NOT_FOUND', `未找到候选人：${uid}`)
      }
      if (candidate.pushState.status === 'unknown') {
        throw new ZhiyuClientError(
          'CANDIDATE_PUSH_LOCKED_UNKNOWN',
          `候选人「${candidate.name}」处于推送未知态（请求 ID: ${candidate.pushState.requestId ?? '未知'}），已永久锁定禁止换 ID 重发，仅允许只读对账。`,
          { exitCode: 4, requestId: candidate.pushState.requestId ?? undefined }
        )
      }
      if (candidate.pushState.status === 'succeeded') {
        throw new ZhiyuClientError(
          'CANDIDATE_ALREADY_PUSHED',
          `候选人「${candidate.name}」已推送至知遇（批次：${candidate.pushState.batchId ?? '已记录'}），禁止重复推送。`
        )
      }
      if (candidate.pushState.status === 'pushing') {
        throw new ZhiyuClientError(
          'CANDIDATE_PUSH_IN_PROGRESS',
          `候选人「${candidate.name}」正在推送中，请勿重复提交。`
        )
      }
      selected.push(candidate)
    }
    return selected
  }

  private async resolveUploaderDevice(): Promise<UploaderDeviceInfo> {
    if (this.deviceInfoProvider) {
      return await this.deviceInfoProvider()
    }
    const config = await this.configStore.getConfig()
    const hostname = os.hostname() || 'mac-dsh-workbench'
    const username = os.userInfo().username || 'hr'
    return {
      id: config.deviceId,
      computerName: config.deviceName || hostname,
      hostname,
      username,
      os: `${process.platform}-${process.arch}`
    }
  }

  private buildDefaultReportMarkdown(
    round: ReviewRoundFile,
    candidates: ReviewCandidate[],
    options?: {
      effectiveContext?: { key: string; title: string }
      isCrossJob?: boolean
      sourceJobTitle?: string
      platformLabel?: string
      materialSourceKinds?: Record<string, PushMaterialSourceKind>
    }
  ): string {
    const targetTitle = options?.effectiveContext?.title ?? round.jobContext.title
    const targetKey = options?.effectiveContext?.key ?? round.jobContext.key
    const isCrossJob = Boolean(options?.isCrossJob)
    const sourceJobTitle = options?.sourceJobTitle ?? round.jobContext.title
    const platformLabel = options?.platformLabel ?? platformDisplayLabelCn(round.platform)
    const sourceKinds = options?.materialSourceKinds ?? {}
    const officialExportCount = candidates.filter(
      (c) => sourceKinds[c.uid] === 'platform_online_export'
    ).length
    const originalCount = candidates.length - officialExportCount
    const policyLine =
      officialExportCount === 0
        ? `- 附件策略：严格本人原件模式（已核 SHA-256）`
        : originalCount === 0
          ? `- 附件策略：智联官方导出 PDF（非候选人本人上传附件，已核 SHA-256）`
          : `- 附件策略：混合来源（本人原件 ${originalCount} 人 + 智联官方导出 PDF ${officialExportCount} 人，均已核 SHA-256 并逐人标明来源）`
    const lines = [
      `# ${round.platform.toUpperCase()} 寻聘初筛批次（${round.roundId}）`,
      '',
      isCrossJob
        ? `- 推荐目标岗位：${targetTitle}（${targetKey}）`
        : `- 岗位：${targetTitle}（${targetKey}）`,
      ...(isCrossJob
        ? [
            `- 【跨岗推荐溯源】原渠道「${platformLabel}」筛出岗位为「${sourceJobTitle}」，经 HR 评估跨岗推荐至「${targetTitle}」`
          ]
        : []),
      `- 拟推送人数：${candidates.length}`,
      policyLine,
      '',
      '## 候选人摘要',
      ...candidates.map((c, i) => {
        const sourceTag =
          sourceKinds[c.uid] === 'platform_online_export'
            ? '【文件来源：智联官方 PDF（非本人上传附件）】'
            : ''
        const commCount = sanitizeCommunicationConfirmations(c.communicationConfirmations).length
        const commTag = commCount > 0 ? `（含 ${commCount} 项站内沟通补证）` : ''
        return `${i + 1}. **${c.name}**（评分 ${c.score}）${sourceTag}${commTag}：${c.draftReason || c.summary}`
      })
    ]
    return lines.join('\n')
  }

  private toBatchSummary(raw: Record<string, unknown>): ZhiyuBatchSummary | null {
    const batchId = String(raw.batchId ?? raw.id ?? '')
    if (!batchId) return null
    const platform = String(raw.platform ?? 'liepin') as ZhiyuBatchSummary['platform']
    return {
      batchId,
      sourceBatchId: typeof raw.sourceBatchId === 'string' ? raw.sourceBatchId : undefined,
      sourceRunId: typeof raw.sourceRunId === 'string' ? raw.sourceRunId : undefined,
      requestId: typeof raw.requestId === 'string' ? raw.requestId : undefined,
      platform,
      title: String(raw.title ?? batchId),
      createdAt: typeof raw.createdAt === 'string' ? raw.createdAt : undefined,
      candidateCount: typeof raw.candidateCount === 'number' ? raw.candidateCount : undefined,
      status: typeof raw.status === 'string' ? raw.status : undefined,
      url: `${this.origin}/batches/${encodeURIComponent(batchId)}`
    }
  }

  private async callSkillTool(
    tool: string,
    args: Record<string, unknown>,
    options: { isWrite?: boolean; requestId?: string } = {}
  ): Promise<Record<string, unknown>> {
    const stored = await this.secretStore.getZhiyuCredential()
    if (!stored || !stored.token) {
      throw new ZhiyuClientError(
        'ZHIYU_AUTH_REQUIRED',
        '尚未完成知遇设备码授权，请先授权后再操作。',
        { status: 401 }
      )
    }

    const raw = await this.requestJson('/api/skill/call', {
      method: 'POST',
      token: stored.token,
      requestId: options.requestId,
      isWrite: options.isWrite,
      body: {
        tool,
        arguments: args
      }
    })

    return unwrapSkillCallResponse(raw, Boolean(options.isWrite), options.requestId)
  }

  private async requestJson(
    route: string,
    options: {
      method: 'GET' | 'POST'
      body?: Record<string, unknown>
      token?: string
      requestId?: string
      isWrite?: boolean
    }
  ): Promise<Record<string, unknown>> {
    const isWrite = Boolean(options.isWrite)
    const headers: Record<string, string> = {
      Accept: 'application/json'
    }
    if (options.body !== undefined) {
      headers['Content-Type'] = 'application/json'
    }
    if (options.token) {
      headers.Authorization = `Bearer ${options.token}`
    }
    if (options.requestId) {
      headers['Idempotency-Key'] = options.requestId
    }

    let response: Response
    try {
      response = await this.fetchImpl(`${this.origin}${route}`, {
        method: options.method,
        redirect: 'error',
        headers,
        signal: AbortSignal.timeout(this.timeoutMs),
        ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {})
      })
    } catch (err) {
      if (isWrite) {
        throw new ZhiyuClientError(
          'ZHIYU_WRITE_UNKNOWN',
          `知遇写入请求超时或网络中断（${(err as Error).message}），已锁定原请求 ID，仅允许只读对账。`,
          { exitCode: 4, requestId: options.requestId }
        )
      }
      throw new ZhiyuClientError('ZHIYU_NETWORK_ERROR', `请求知遇失败：${(err as Error).message}`)
    }

    if (response.status >= 500 || (response.status >= 300 && response.status < 400)) {
      if (isWrite) {
        throw new ZhiyuClientError(
          'ZHIYU_WRITE_UNKNOWN',
          `知遇服务端异常（HTTP ${response.status}），写入状态未知，已锁定原请求 ID，仅允许只读对账。`,
          { status: response.status, exitCode: 4, requestId: options.requestId }
        )
      }
      throw new ZhiyuClientError(
        'ZHIYU_SERVICE_UNAVAILABLE',
        `知遇服务暂不可用（HTTP ${response.status}）`,
        { status: response.status }
      )
    }

    let parsed: unknown
    try {
      const rawText = await response.text()
      parsed = JSON.parse(rawText)
    } catch {
      if (isWrite) {
        throw new ZhiyuClientError(
          'ZHIYU_WRITE_UNKNOWN',
          '知遇响应解析失败，写入状态未知，已锁定原请求 ID，仅允许只读对账。',
          { status: response.status, exitCode: 4, requestId: options.requestId }
        )
      }
      throw new ZhiyuClientError('ZHIYU_RESPONSE_INVALID', '知遇返回了无效 JSON', {
        status: response.status
      })
    }

    if (!response.ok) {
      const errObj = isPlainObject(parsed) ? parsed : {}
      const code =
        response.status === 401
          ? 'ZHIYU_AUTH_REQUIRED'
          : response.status === 403
            ? 'ZHIYU_PERMISSION_DENIED'
            : response.status === 409
              ? 'ZHIYU_CONFLICT'
              : response.status === 429
                ? 'ZHIYU_RATE_LIMITED'
                : typeof errObj.code === 'string'
                  ? errObj.code
                  : 'ZHIYU_REQUEST_REJECTED'
      const message =
        typeof errObj.message === 'string'
          ? errObj.message
          : `知遇请求被拒绝（HTTP ${response.status}）`
      throw new ZhiyuClientError(code, message, {
        status: response.status,
        requestId: options.requestId
      })
    }

    if (!isPlainObject(parsed)) {
      throw new ZhiyuClientError(
        isWrite ? 'ZHIYU_WRITE_UNKNOWN' : 'ZHIYU_RESPONSE_INVALID',
        '知遇响应格式非对象',
        { exitCode: isWrite ? 4 : 1, requestId: options.requestId }
      )
    }

    return parsed
  }

  private async requireBeisenProxyCredential(): Promise<{
    origin: string
    token: string
    userId: string
    userName: string
    agentId: string
    role: 'admin' | 'member'
    expiresAt: string
  }> {
    const stored = await this.secretStore.getZhiyuCredential()
    if (!stored || !stored.token) {
      throw new ZhiyuClientError(
        'BEISEN_PROXY_AUTH_REQUIRED',
        '尚未完成知遇登录授权或授权已过期，请先在「知遇」页完成设备授权后再使用北森官方接口。',
        { status: 401, healthState: 'auth_required' }
      )
    }
    let normalizedStoredOrigin: string | null = null
    try {
      normalizedStoredOrigin = normalizeZhiyuOrigin(stored.origin)
    } catch {
      normalizedStoredOrigin = null
    }
    if (!normalizedStoredOrigin || normalizedStoredOrigin !== this.origin) {
      throw new ZhiyuClientError(
        'BEISEN_PROXY_AUTH_REQUIRED',
        '当前知遇服务地址与本地授权域名不一致，请重新在「知遇」页完成设备授权。',
        { status: 401, healthState: 'auth_required' }
      )
    }
    if (stored.expiresAt && Number.isFinite(Date.parse(stored.expiresAt))) {
      if (Date.parse(stored.expiresAt) <= Date.now()) {
        throw new ZhiyuClientError(
          'BEISEN_PROXY_AUTH_REQUIRED',
          '知遇设备授权已过期，请先在「知遇」页重新完成设备授权。',
          { status: 401, healthState: 'auth_required' }
        )
      }
    }
    return stored
  }

  private async resolveBeisenProxyDeviceId(): Promise<string | undefined> {
    try {
      const cfg = await this.configStore.getConfig()
      const trimmed = cfg.deviceId?.trim()
      return trimmed ? trimmed.slice(0, 128) : undefined
    } catch {
      return undefined
    }
  }

  private async requestBeisenProxyJson(
    route: string,
    options: {
      method: 'GET' | 'POST'
      body?: Record<string, unknown>
      token: string
      deviceId?: string
      idempotencyKey?: string
      timeoutMs: number
      isWrite: boolean
    }
  ): Promise<Record<string, unknown>> {
    const isWrite = options.isWrite
    const headers: Record<string, string> = {
      Accept: 'application/json',
      Authorization: `Bearer ${options.token}`
    }
    if (options.body !== undefined) {
      headers['Content-Type'] = 'application/json'
    }
    if (options.deviceId) {
      headers['X-Zhiyu-Device-Id'] = options.deviceId
    }
    if (options.idempotencyKey) {
      headers['Idempotency-Key'] = options.idempotencyKey
    }

    let response: Response
    try {
      response = await this.fetchImpl(`${this.origin}${route}`, {
        method: options.method,
        redirect: 'error',
        headers,
        signal: AbortSignal.timeout(options.timeoutMs),
        ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {})
      })
    } catch (err) {
      const safeErrMsg = redactSecrets(err instanceof Error ? err.message : String(err))
      if (isWrite) {
        throw new ZhiyuClientError(
          'BEISEN_WRITE_OUTCOME_UNKNOWN',
          `北森代理写入请求超时或网络中断（${safeErrMsg}），结果未知且严禁自动重试。请先调用只读接口或查询写入意图（idempotencyKey=${options.idempotencyKey ?? 'unknown'}）核验北森真实终态。`,
          {
            exitCode: 4,
            requestId: options.idempotencyKey,
            retryAllowed: false,
            healthState: 'unreachable'
          }
        )
      }
      throw new ZhiyuClientError(
        'BEISEN_PROXY_UNREACHABLE',
        `暂时无法连接知遇服务端（${safeErrMsg}），请检查网络后重试。`,
        { healthState: 'unreachable' }
      )
    }

    if (response.status >= 300 && response.status < 400) {
      if (isWrite) {
        throw new ZhiyuClientError(
          'BEISEN_WRITE_OUTCOME_UNKNOWN',
          `知遇北森代理返回意外重定向（HTTP ${response.status}），写入状态未知，严禁自动重试（idempotencyKey=${options.idempotencyKey ?? 'unknown'}）。`,
          {
            status: response.status,
            exitCode: 4,
            requestId: options.idempotencyKey,
            retryAllowed: false,
            healthState: 'unreachable'
          }
        )
      }
      throw new ZhiyuClientError(
        'BEISEN_PROXY_UNREACHABLE',
        `知遇北森代理返回意外重定向（HTTP ${response.status}），请核对服务地址。`,
        { status: response.status, healthState: 'unreachable' }
      )
    }

    let parsed: unknown = null
    let rawText = ''
    try {
      rawText = await response.text()
      parsed = rawText ? JSON.parse(rawText) : null
    } catch {
      parsed = null
    }

    if (!response.ok) {
      const errObj = isPlainObject(parsed) ? parsed : {}
      const rawServerCode =
        typeof errObj.error === 'string' && errObj.error.trim()
          ? errObj.error.trim()
          : typeof errObj.code === 'string' && errObj.code.trim()
            ? errObj.code.trim()
            : null
      const serverMsg =
        typeof errObj.message === 'string' && errObj.message.trim()
          ? redactSecrets(errObj.message.trim())
          : null
      const intentId =
        typeof errObj.intentId === 'string' && errObj.intentId.trim()
          ? errObj.intentId.trim()
          : undefined
      const healthState =
        typeof errObj.healthState === 'string' && errObj.healthState.trim()
          ? errObj.healthState.trim()
          : undefined
      const reason =
        typeof errObj.reason === 'string' && errObj.reason.trim()
          ? errObj.reason.trim()
          : undefined
      const retryAllowed =
        typeof errObj.retryAllowed === 'boolean' ? errObj.retryAllowed : undefined
      const retryAfterHeader = response.headers.get('retry-after')
      const retryAfterSec =
        typeof errObj.retryAfterSec === 'number' && Number.isFinite(errObj.retryAfterSec)
          ? errObj.retryAfterSec
          : retryAfterHeader && Number.isFinite(Number(retryAfterHeader))
            ? Number(retryAfterHeader)
            : undefined

      // On write HTTP 5xx, preserve confirmed pre-mutation / secret-guard server codes;
      // ALL other 5xx / timeout / unparseable responses MUST surface BEISEN_WRITE_OUTCOME_UNKNOWN with 0 retries.
      const CONFIRMED_NON_UNKNOWN_WRITE_5XX = new Set([
        'BEISEN_PROXY_UNAVAILABLE',
        'BEISEN_TOKEN_REJECTED',
        'BEISEN_UPSTREAM_UNAUTHORIZED',
        'BEISEN_SECRET_GUARD_TRIPPED'
      ])
      if (
        isWrite &&
        response.status >= 500 &&
        (!rawServerCode || !CONFIRMED_NON_UNKNOWN_WRITE_5XX.has(rawServerCode))
      ) {
        throw new ZhiyuClientError(
          'BEISEN_WRITE_OUTCOME_UNKNOWN',
          serverMsg ||
            `知遇北森代理返回 HTTP ${response.status}，写入状态未知且严禁自动重试。请先调用只读接口或查询写入意图（idempotencyKey=${options.idempotencyKey ?? 'unknown'}）核验北森真实终态。`,
          {
            status: response.status,
            exitCode: 4,
            requestId: options.idempotencyKey,
            intentId,
            healthState,
            reason,
            retryAllowed: false
          }
        )
      }

      const resolvedCode =
        rawServerCode ??
        (response.status === 401
          ? 'BEISEN_PROXY_AUTH_REQUIRED'
          : response.status === 403
            ? 'BEISEN_PROXY_ACCESS_DENIED'
            : response.status === 404
              ? 'BEISEN_WRITE_INTENT_NOT_FOUND'
              : response.status === 409
                ? 'BEISEN_IDEMPOTENCY_CONFLICT'
                : response.status === 429
                  ? 'BEISEN_PROXY_RATE_LIMITED'
                  : response.status === 503
                    ? 'BEISEN_PROXY_UNAVAILABLE'
                    : response.status === 504
                      ? 'BEISEN_UPSTREAM_TIMEOUT'
                      : response.status >= 500
                        ? 'BEISEN_UPSTREAM_ERROR'
                        : 'BEISEN_PROXY_REQUEST_FAILED')

      const isUnknownOutcome = resolvedCode === 'BEISEN_WRITE_OUTCOME_UNKNOWN'
      const resolvedMessage =
        serverMsg ||
        (resolvedCode === 'BEISEN_PROXY_UNAVAILABLE'
          ? '当前知遇服务未启用北森 OpenAPI 托管能力'
          : resolvedCode === 'BEISEN_PROXY_ACCESS_DENIED'
            ? '当前账号暂未开通北森云端代理权限，请联系管理员开通'
            : resolvedCode === 'BEISEN_PROXY_AUTH_REQUIRED'
              ? '知遇设备授权缺失或已过期，请先完成知遇授权'
              : `知遇北森代理请求失败（HTTP ${response.status}）`)

      throw new ZhiyuClientError(resolvedCode, resolvedMessage, {
        status: response.status,
        exitCode: isUnknownOutcome ? 4 : undefined,
        requestId: options.idempotencyKey ?? (typeof errObj.requestId === 'string' ? errObj.requestId : undefined),
        intentId,
        healthState,
        reason,
        retryAllowed: isUnknownOutcome ? false : retryAllowed,
        retryAfterSec
      })
    }

    if (!isPlainObject(parsed)) {
      if (isWrite) {
        throw new ZhiyuClientError(
          'BEISEN_WRITE_OUTCOME_UNKNOWN',
          `知遇北森代理返回了不可解析的写入响应，结果未知且严禁自动重试（idempotencyKey=${options.idempotencyKey ?? 'unknown'}）。`,
          {
            status: response.status,
            exitCode: 4,
            requestId: options.idempotencyKey,
            retryAllowed: false
          }
        )
      }
      throw new ZhiyuClientError('BEISEN_PROXY_RESPONSE_INVALID', '知遇北森代理返回了无效 JSON 响应。', {
        status: response.status
      })
    }

    return parsed
  }
}

import { createDecipheriv, createHash } from 'node:crypto'
import type { BeisenPersonalWebErrorCode } from '../../shared/types.js'

export const EXPECTED_QUARK_RULE = [0, 1, 2, 4, 7] as const
export const MAX_QUARK_BODY_BYTES = 524_288
export const MAX_FILTER_POSTSCRIPT_CHARS = 1_000

const GUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

const ALLOWED_SCREENING_PAYLOAD_KEYS = new Set<string>([
  'FilterUserIds',
  'FilterPostscript',
  'SendContent',
  'ValidateDay',
  'SpecifyDays',
  'CustomDate',
  'MessageTemplate',
  'Subject',
  'NoticeContent',
  'SmsContent',
  'Candidates',
  'ProjectId',
  'ProcessId',
  'BeforePhaseId',
  'BeforeStatusId',
  'IsHideStandardResume',
  'CarbonCopyIds',
  'NoticeMethod',
  'TemplateIsExpend',
  'CarbonCopyNoticeTemplateId',
  'CarbonCopyNoticeSetting',
  'CarbonCopyEmailNoticeTitle',
  'CarbonCopyEmailNoticeContent',
  'CarbonCopyNoticeLanguageType',
  'CarbonCopySMSNoticeContent',
  'CarbonCopyShowNoticeDetail',
  'IsViewTest'
])

export class BeisenWebProtocolError extends Error {
  readonly code: BeisenPersonalWebErrorCode | string
  readonly remediation?: string
  readonly details?: Record<string, unknown>

  constructor(
    code: BeisenPersonalWebErrorCode | string,
    message: string,
    remediation?: string,
    details?: Record<string, unknown>
  ) {
    super(message)
    this.name = 'BeisenWebProtocolError'
    this.code = code
    this.remediation = remediation
    this.details = details
  }
}

export interface QuarkKeyResponse {
  readonly p: string
  readonly vt: string | number
  readonly tl: number
  readonly uid?: string | number
  readonly tid?: string | number
}

export interface QuarkPolicyResponse {
  readonly tp: string
}

export interface QuarkTablePatch {
  readonly t: string[]
  readonly p: number[]
  readonly l: number
}

export interface BeisenScreeningScope {
  readonly tenantId: number
  readonly operatorUserId: number
  readonly applyId: string
  readonly applicantId: string
  readonly processId: string
  readonly phaseId: string
  readonly jobCode: string
  readonly screenerUserId: number
  readonly screenerName: string
  readonly authorizationRef: string
  readonly filterPostscript?: string
}

function digestHex(algo: 'md5' | 'sha1' | 'sha256', input: string | number): string {
  return createHash(algo).update(String(input)).digest('hex')
}

export function sameBeisenGuid(a: unknown, b: unknown): boolean {
  return typeof a === 'string' && typeof b === 'string' && a.trim().toLowerCase() === b.trim().toLowerCase()
}

export function isValidQuarkRule(rule: readonly number[] | null | undefined): boolean {
  if (!rule) return true
  if (rule.length !== EXPECTED_QUARK_RULE.length) return false
  return EXPECTED_QUARK_RULE.every((expected, idx) => rule[idx] === expected)
}

export function assertQuarkRuntimeHealthy(options?: {
  rule?: readonly number[] | null
  hookOverride?: boolean
}): void {
  if (!options) return
  if (options.hookOverride === true) {
    throw new BeisenWebProtocolError(
      'BEISEN_WEB_QUARK_DRIFT',
      '检测到北森前端 Quark 运行时 hookOverride 异常，已按 fail-closed 熔断停止。',
      '请暂停私有协议写入并排查北森前端签名策略变更。'
    )
  }
  if (options.rule !== undefined && options.rule !== null && !isValidQuarkRule(options.rule)) {
    throw new BeisenWebProtocolError(
      'BEISEN_WEB_QUARK_DRIFT',
      `检测到北森前端 Quark 签名规则漂移（rule=${JSON.stringify(options.rule)}），已熔断停止。`,
      '请先重新验证北森前端签名契约后再恢复私有协议调用。'
    )
  }
}

export function canonicalizeQuarkRequest(
  search: URLSearchParams,
  body?: unknown
): { query: string; body: string } {
  const unique = new URLSearchParams()
  for (const [key] of search) {
    if (!unique.has(key)) {
      unique.append(key, search.get(key) ?? '')
    }
  }
  unique.delete('quark_s')
  unique.sort()

  const encoded: Record<string, string> = {}
  const rawQuery = unique.toString()
  if (rawQuery) {
    for (const item of rawQuery.split('&')) {
      if (!item) continue
      const eqIdx = item.indexOf('=')
      const key = eqIdx >= 0 ? item.slice(0, eqIdx) : item
      const val = eqIdx >= 0 ? item.slice(eqIdx + 1) : ''
      if (!(key in encoded)) {
        encoded[key] = val
      }
    }
  }

  let query =
    Object.keys(encoded)
      .sort()
      .filter(Boolean)
      .map((key) => `${key}=${encoded[key] ?? ''}`)
      .join('&') || '-'
  query = query.replace(/"/g, '%22').replace(/'/g, '%27')

  let serialized =
    body === undefined ? '-' : typeof body === 'string' ? body : JSON.stringify(body)
  if (
    serialized.length > MAX_QUARK_BODY_BYTES ||
    (serialized.length >= MAX_QUARK_BODY_BYTES / 3 - 1_000 &&
      Buffer.byteLength(serialized, 'utf8') > MAX_QUARK_BODY_BYTES)
  ) {
    serialized = '-'
  }
  return { query, body: serialized }
}

export function decodeQuarkPolicy(
  keyResponse: Partial<QuarkKeyResponse> | null | undefined,
  policyResponse: Partial<QuarkPolicyResponse> | null | undefined
): QuarkTablePatch {
  if (typeof keyResponse?.p !== 'string' || typeof policyResponse?.tp !== 'string') {
    throw new BeisenWebProtocolError(
      'BEISEN_WEB_QUARK_DRIFT',
      '北森 Quark 策略响应缺少 key(p) 或 ciphertext(tp)，已熔断停止。'
    )
  }
  const key = Buffer.from(keyResponse.p.slice(0, 44), 'base64')
  const iv = Buffer.from(keyResponse.p.slice(44), 'base64')
  if (key.length !== 32 || iv.length !== 16) {
    throw new BeisenWebProtocolError(
      'BEISEN_WEB_QUARK_DRIFT',
      '北森 Quark 密钥长度异常（非 32 字节 Key + 16 字节 IV），已熔断停止。'
    )
  }

  let ciphertext = Buffer.from(policyResponse.tp, 'base64')
  if (ciphertext.length >= 16 && ciphertext.subarray(0, 8).toString('utf8') === 'Salted__') {
    ciphertext = ciphertext.subarray(16)
  }

  try {
    const decipher = createDecipheriv('aes-256-cbc', key, iv)
    const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString(
      'utf8'
    )
    const parsed = JSON.parse(plaintext) as Partial<QuarkTablePatch>
    if (
      !parsed ||
      !Array.isArray(parsed.t) ||
      !Array.isArray(parsed.p) ||
      parsed.p.length < 8 ||
      !parsed.t.every((item) => typeof item === 'string') ||
      !parsed.p.every((item) => typeof item === 'number' && Number.isInteger(item))
    ) {
      throw new Error('INVALID_POLICY_SHAPE')
    }
    const ttl = Number(parsed.l)
    if (!Number.isFinite(ttl) || ttl <= 0) {
      throw new Error('INVALID_POLICY_TTL')
    }
    return {
      t: parsed.t,
      p: parsed.p,
      l: ttl
    }
  } catch (err) {
    if (err instanceof BeisenWebProtocolError) throw err
    throw new BeisenWebProtocolError(
      'BEISEN_WEB_QUARK_DRIFT',
      '北森 Quark 动态签名策略 AES-256-CBC 解密失败或结构异常，已熔断停止。'
    )
  }
}

export function computeQuarkPolicyTtlMs(
  keyResponse: Pick<QuarkKeyResponse, 'tl'>,
  policy: Pick<QuarkTablePatch, 'l'>
): number {
  const ttlSec = Math.min(Number(keyResponse.tl), Number(policy.l))
  if (!Number.isFinite(ttlSec) || ttlSec <= 0) {
    throw new BeisenWebProtocolError(
      'BEISEN_WEB_QUARK_DRIFT',
      '北森 Quark 动态策略 TTL 非法，已熔断停止。'
    )
  }
  return ttlSec * 1_000
}

export function signQuarkRequest(options: {
  userid: number
  tenantid: number
  tablePatch: QuarkTablePatch
  uri?: string
  search?: URLSearchParams
  body?: unknown
  rule?: readonly number[] | null
  hookOverride?: boolean
}): string {
  assertQuarkRuntimeHealthy({ rule: options.rule, hookOverride: options.hookOverride })

  const { userid, tenantid, tablePatch } = options
  if (
    !Number.isSafeInteger(userid) ||
    userid <= 0 ||
    !Number.isSafeInteger(tenantid) ||
    tenantid <= 0 ||
    !Array.isArray(tablePatch?.t) ||
    !Array.isArray(tablePatch?.p) ||
    tablePatch.p.length < 8
  ) {
    throw new BeisenWebProtocolError(
      'BEISEN_WEB_QUARK_DRIFT',
      '北森 Quark 签名上下文缺失或策略不完整，已熔断停止。'
    )
  }

  const uri = options.uri ?? '/'
  const search = options.search ?? new URLSearchParams()
  const canonical = canonicalizeQuarkRequest(search, options.body)
  const slots = [...tablePatch.t]
  const map = tablePatch.p
  const values = [
    digestHex('md5', tenantid),
    digestHex('md5', userid),
    digestHex('sha1', uri),
    digestHex('sha1', canonical.query),
    digestHex('md5', canonical.body)
  ]

  EXPECTED_QUARK_RULE.forEach((ruleIdx, i) => {
    const slotIndex = map[ruleIdx]
    if (slotIndex !== undefined && slotIndex > -1) {
      if (!Number.isInteger(slotIndex) || slotIndex < 0 || slotIndex >= slots.length) {
        throw new BeisenWebProtocolError(
          'BEISEN_WEB_QUARK_DRIFT',
          '北森 Quark 策略槽位索引越界，已熔断停止。'
        )
      }
      slots[slotIndex] = values[i] ?? ''
    }
  })

  return digestHex('sha256', slots.join(''))
}

export function validateBeisenScreeningScope(scope: BeisenScreeningScope): true {
  const fail = (detail: string): never => {
    throw new BeisenWebProtocolError(
      'BEISEN_WEB_PREFLIGHT_FAILED',
      `北森业务筛选范围校验失败：${detail}`
    )
  }

  if (!scope || typeof scope !== 'object') fail('scope 不能为空')
  for (const numKey of ['tenantId', 'operatorUserId', 'screenerUserId'] as const) {
    if (!Number.isSafeInteger(scope[numKey]) || scope[numKey] <= 0) {
      fail(`${numKey} 必须为正整数`)
    }
  }
  for (const guidKey of ['applyId', 'applicantId', 'processId', 'phaseId'] as const) {
    if (typeof scope[guidKey] !== 'string' || !GUID_RE.test(scope[guidKey].trim())) {
      fail(`${guidKey} 必须为合法 GUID`)
    }
  }
  for (const textKey of ['screenerName', 'authorizationRef', 'jobCode'] as const) {
    if (typeof scope[textKey] !== 'string' || !scope[textKey].trim()) {
      fail(`${textKey} 不能为空`)
    }
  }
  if (
    scope.filterPostscript !== undefined &&
    (typeof scope.filterPostscript !== 'string' ||
      scope.filterPostscript.length > MAX_FILTER_POSTSCRIPT_CHARS)
  ) {
    fail(`filterPostscript 必须为不超过 ${MAX_FILTER_POSTSCRIPT_CHARS} 字的字符串`)
  }
  return true
}

export function validateBeisenScreeningPayload(
  body: Record<string, unknown>,
  scope: BeisenScreeningScope
): true {
  validateBeisenScreeningScope(scope)
  const fail = (detail: string): never => {
    throw new BeisenWebProtocolError(
      'BEISEN_WEB_PREFLIGHT_FAILED',
      `北森业务筛选提交载荷违反安全契约：${detail}`
    )
  }

  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    fail('请求体必须为对象')
  }
  for (const key of Object.keys(body)) {
    if (!ALLOWED_SCREENING_PAYLOAD_KEYS.has(key)) {
      fail(`存在白名单外字段 ${key}`)
    }
  }

  const candidates = body.Candidates
  if (
    !Array.isArray(candidates) ||
    candidates.length !== 1 ||
    !sameBeisenGuid((candidates[0] as Record<string, unknown> | undefined)?.ApplyId, scope.applyId) ||
    !sameBeisenGuid(
      (candidates[0] as Record<string, unknown> | undefined)?.ApplicantId,
      scope.applicantId
    )
  ) {
    fail('Candidates 必须严格仅包含目标单条申请与候选人')
  }

  const filterUserIds = body.FilterUserIds
  if (
    !Array.isArray(filterUserIds) ||
    filterUserIds.length !== 1 ||
    String(filterUserIds[0]) !== String(scope.screenerUserId)
  ) {
    fail('FilterUserIds 必须严格仅包含唯一已解析筛选官 ID')
  }

  const sendContent = body.SendContent
  if (
    !Array.isArray(sendContent) ||
    sendContent.length !== 1 ||
    String(sendContent[0]) !== '2'
  ) {
    fail('SendContent 必须固定为 ["2"]（标准简历）')
  }

  if (String(body.ValidateDay) !== '1') {
    fail('ValidateDay 必须固定为 1（北森枚举 1=7 天）')
  }

  if (
    ![null, undefined, '', 0].includes(body.SpecifyDays as null | undefined | string | number) ||
    ![null, undefined, ''].includes(body.CustomDate as null | undefined | string)
  ) {
    fail('禁止使用未验证的自定义有效期分支')
  }

  if (
    (Array.isArray(body.NoticeMethod) && body.NoticeMethod.length > 0) ||
    (Array.isArray(body.CarbonCopyIds) && body.CarbonCopyIds.length > 0) ||
    (Array.isArray(body.CarbonCopyNoticeSetting) && body.CarbonCopyNoticeSetting.length > 0)
  ) {
    fail('Phase 1 固定关闭外发邮件/短信/抄送通知')
  }

  if (body.FilterPostscript !== (scope.filterPostscript ?? '')) {
    fail('FilterPostscript 与授权范围不一致')
  }

  for (const phaseKey of ['ProcessId', 'BeforePhaseId', 'BeforeStatusId'] as const) {
    const val = body[phaseKey]
    if (val !== undefined && val !== null && val !== '') {
      fail(`禁止携带阶段推进字段 ${phaseKey}`)
    }
  }

  return true
}

export function buildDefaultAgentPostscript(operatorName?: string | null): string {
  const cleanName = typeof operatorName === 'string' ? operatorName.trim() : ''
  const actorLabel = cleanName ? `${cleanName}的北森账号` : '当前已登录 HR 的北森账号'
  return `【HRBP智能体代办】本次筛选由HRBP智能体通过${actorLabel}发起，并非本人手工提交。请结合职位要求审阅简历，并在北森反馈筛选结果。`
}

export function computeScreeningDedupeKey(
  tenantId: number,
  applyId: string,
  screenerUserId: number
): string {
  return createHash('sha256')
    .update(JSON.stringify([Number(tenantId), applyId.trim().toLowerCase(), Number(screenerUserId)]))
    .digest('hex')
}

export class BeisenOneShot {
  private state: 'new' | 'in_flight' | 'response_received' | 'outcome_unknown' = 'new'
  private readonly scope: BeisenScreeningScope

  constructor(scope: BeisenScreeningScope) {
    validateBeisenScreeningScope(scope)
    this.scope = structuredClone(scope)
  }

  getState(): 'new' | 'in_flight' | 'response_received' | 'outcome_unknown' {
    return this.state
  }

  async execute<T>(body: Record<string, unknown>, operation: () => Promise<T>): Promise<T> {
    if (this.state !== 'new') {
      throw new BeisenWebProtocolError(
        'BEISEN_WEB_DUPLICATE_BLOCKED',
        '单次业务筛选执行器已消费，禁止重复提交。'
      )
    }
    validateBeisenScreeningPayload(body, this.scope)
    this.state = 'in_flight'
    try {
      const result = await operation()
      this.state = 'response_received'
      return result
    } catch (err) {
      this.state = 'outcome_unknown'
      throw err
    }
  }
}

import type { PlatformId } from './types.js'

/** Recommended minimum first-touch greeting length (Unicode code points). */
export const GREETING_RECOMMENDED_MIN_CHARS = 35 as const

/** Recommended maximum first-touch greeting length (Unicode code points). */
export const GREETING_RECOMMENDED_MAX_CHARS = 60 as const

/** Hard maximum first-touch greeting length (Unicode code points) across all 4 recruiting platforms. */
export const GREETING_MAX_CHARS = 75 as const

/** Human-readable recommended range label. */
export const GREETING_RECOMMENDED_RANGE = '35-60' as const

/** Deterministic pre-network validation error code returned when first-touch greeting exceeds hard cap. */
export const GREETING_TOO_LONG_ERROR_CODE = 'GREETING_TOO_LONG' as const

/** Recommended maximum length (Unicode code points) for automated follow-up `send` (`send-message`) payloads. */
export const MESSAGE_RECOMMENDED_MAX_CHARS = 80 as const

/** Hard maximum length (Unicode code points) for automated `send` (`send-message`) payloads across all 4 platforms. */
export const MESSAGE_MAX_CHARS = 140 as const

/** Human-readable recommended range label for `send-message`. */
export const MESSAGE_RECOMMENDED_RANGE = '<=80' as const

/** Deterministic pre-network validation error code returned when `send-message` exceeds 140-char hard cap. */
export const MESSAGE_TOO_LONG_ERROR_CODE = 'MESSAGE_TOO_LONG' as const

/** Deterministic pre-network validation error code returned when outbound greet/send contains off-platform solicitation. */
export const OFF_PLATFORM_SOLICITATION_BLOCKED_ERROR_CODE =
  'OFF_PLATFORM_SOLICITATION_BLOCKED' as const

/** Built-in BOSS recommend fallback greeting (38 chars, cleanly within 35-60 recommended range). */
export const DEFAULT_BOSS_RECOMMEND_GREETING_FALLBACK =
  '您好，看到您的工作背景与我们在招岗位非常契合，方便进一步沟通或发一份简历吗？' as const

/** Built-in Zhilian greet fallback greeting (40 chars, cleanly within 35-60 recommended range). */
export const DEFAULT_ZHILIAN_GREETING_FALLBACK =
  '您好，看到您的履历背景与我们在招岗位非常契合，不知目前是否有兴趣进一步了解沟通？' as const

/** Inspectable greeting text field keys across top-level tool args and nested `input` payloads. */
export const GREETING_TEXT_FIELD_KEYS = ['greetingText', 'message', 'template', 'text'] as const

/** Inspectable outbound message text field keys for `send` (`send-message`) payloads. */
export const SEND_MESSAGE_TEXT_FIELD_KEYS = [
  'message',
  'text',
  'content',
  'greetingText',
  'template'
] as const

export type GreetingTextFieldKey = (typeof GREETING_TEXT_FIELD_KEYS)[number]
export type SendMessageTextFieldKey = (typeof SEND_MESSAGE_TEXT_FIELD_KEYS)[number]
export type OutboundMessageAction = 'greet' | 'send'

export interface SendMessageLengthValidationResult {
  readonly ok: boolean
  readonly normalizedText: string
  readonly length: number
  readonly maxChars: typeof MESSAGE_MAX_CHARS
  readonly recommendedMaxChars: typeof MESSAGE_RECOMMENDED_MAX_CHARS
  readonly recommendedRange: typeof MESSAGE_RECOMMENDED_RANGE
  readonly code?: typeof MESSAGE_TOO_LONG_ERROR_CODE
  readonly message?: string
  readonly field?: string
}

export interface OffPlatformSolicitationValidationResult {
  readonly ok: boolean
  readonly normalizedText: string
  readonly code?: typeof OFF_PLATFORM_SOLICITATION_BLOCKED_ERROR_CODE
  readonly matchedRule?:
    | 'wechat_solicitation'
    | 'wechat_alias_solicitation'
    | 'phone_solicitation'
    | 'external_tool_solicitation'
  readonly matchedSnippet?: string
  readonly message?: string
  readonly field?: string
  readonly skippedReason?: 'boss_search_no_custom_greeting'
}

export interface OutboundMessagePolicyValidationResult {
  readonly ok: boolean
  readonly action: OutboundMessageAction
  readonly code?:
    | typeof OFF_PLATFORM_SOLICITATION_BLOCKED_ERROR_CODE
    | typeof GREETING_TOO_LONG_ERROR_CODE
    | typeof MESSAGE_TOO_LONG_ERROR_CODE
  readonly message?: string
  readonly field?: string
  readonly length?: number
  readonly maxChars?: number
  readonly recommendedRange?: string
  readonly matchedRule?: OffPlatformSolicitationValidationResult['matchedRule']
  readonly matchedSnippet?: string
  readonly skippedReason?: 'boss_search_no_custom_greeting'
}

export interface GreetingLengthValidationResult {
  readonly ok: boolean
  readonly normalizedText: string
  readonly length: number
  readonly maxChars: typeof GREETING_MAX_CHARS
  readonly recommendedMinChars: typeof GREETING_RECOMMENDED_MIN_CHARS
  readonly recommendedMaxChars: typeof GREETING_RECOMMENDED_MAX_CHARS
  readonly recommendedRange: typeof GREETING_RECOMMENDED_RANGE
  readonly code?: typeof GREETING_TOO_LONG_ERROR_CODE
  readonly message?: string
}

export interface ChannelGreetLengthValidationResult extends GreetingLengthValidationResult {
  readonly field?: string
  readonly skippedReason?: 'boss_search_no_custom_greeting'
}

/**
 * Trims leading/trailing whitespace and collapses consecutive whitespace runs cleanly
 * before measuring Unicode code-point length. Never truncates text.
 */
export function normalizeGreetingText(text: string): string {
  return String(text ?? '')
    .trim()
    .replace(/\s+/g, ' ')
}

/**
 * Counts trimmed, whitespace-collapsed Unicode code points (`Array.from(normalized).length`).
 */
export function countGreetingChars(text: string): number {
  return Array.from(normalizeGreetingText(text)).length
}

/**
 * Validates a first-touch greeting string against the 4-platform 75-character hard cap
 * (recommended 35-60 chars). Never silently truncates; returns `GREETING_TOO_LONG` so the Bot
 * rewrites cleanly into 1-2 complete conversational sentences.
 */
export function validateGreetingTextLength(text: string): GreetingLengthValidationResult {
  const normalizedText = normalizeGreetingText(text)
  const length = Array.from(normalizedText).length
  if (length > GREETING_MAX_CHARS) {
    return {
      ok: false,
      normalizedText,
      length,
      maxChars: GREETING_MAX_CHARS,
      recommendedMinChars: GREETING_RECOMMENDED_MIN_CHARS,
      recommendedMaxChars: GREETING_RECOMMENDED_MAX_CHARS,
      recommendedRange: GREETING_RECOMMENDED_RANGE,
      code: GREETING_TOO_LONG_ERROR_CODE,
      message: `首聊打招呼语过长（当前 ${length} 字，超过代码硬上限 ${GREETING_MAX_CHARS} 字）：请精简重写为 ${GREETING_RECOMMENDED_MIN_CHARS}–${GREETING_RECOMMENDED_MAX_CHARS} 字（1~2 句自然口语：点出 1 个最核心匹配亮点 + 礼貌邀聊/索要简历附件）后重试，严禁生硬截断。`
    }
  }
  return {
    ok: true,
    normalizedText,
    length,
    maxChars: GREETING_MAX_CHARS,
    recommendedMinChars: GREETING_RECOMMENDED_MIN_CHARS,
    recommendedMaxChars: GREETING_RECOMMENDED_MAX_CHARS,
    recommendedRange: GREETING_RECOMMENDED_RANGE
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function readExplicitSource(args: Record<string, unknown> | null): string {
  if (!args) return ''
  const nestedInput = asRecord(args.input)
  const rawSource =
    (typeof args.source === 'string' && args.source.trim()) ||
    (typeof nestedInput?.source === 'string' && nestedInput.source.trim()) ||
    ''
  return rawSource.toLowerCase()
}

/**
 * Validates custom first-touch greeting fields across both top-level tool arguments
 * (`greetingText` / `message` / `template` / `text`) and nested `input.*` payloads
 * (`input.greetingText` / `input.message` / `input.template` / `input.text`).
 *
 * On BOSS `source === 'search'`, the platform API does not accept or send custom greeting text
 * (`hydrateBossWriteInput` strips all custom greeting fields before CLI spawn), so validation
 * cleanly records `skippedReason: 'boss_search_no_custom_greeting'` rather than rejecting.
 * On BOSS `recommend` (or when `source` is omitted) and on `zhilian`, `liepin`, `51job`,
 * every provided custom greeting field is strictly enforced against `GREETING_MAX_CHARS` (75).
 */
export function validateChannelGreetPayloadLength(
  platform: PlatformId,
  args: Record<string, unknown> | undefined | null
): ChannelGreetLengthValidationResult {
  const rec = asRecord(args)
  if (!rec) {
    return {
      ok: true,
      normalizedText: '',
      length: 0,
      maxChars: GREETING_MAX_CHARS,
      recommendedMinChars: GREETING_RECOMMENDED_MIN_CHARS,
      recommendedMaxChars: GREETING_RECOMMENDED_MAX_CHARS,
      recommendedRange: GREETING_RECOMMENDED_RANGE
    }
  }

  if (platform === 'boss' && readExplicitSource(rec) === 'search') {
    return {
      ok: true,
      normalizedText: '',
      length: 0,
      maxChars: GREETING_MAX_CHARS,
      recommendedMinChars: GREETING_RECOMMENDED_MIN_CHARS,
      recommendedMaxChars: GREETING_RECOMMENDED_MAX_CHARS,
      recommendedRange: GREETING_RECOMMENDED_RANGE,
      skippedReason: 'boss_search_no_custom_greeting'
    }
  }

  const nestedInput = asRecord(rec.input)
  const candidates: Array<{ field: string; text: string }> = []

  for (const key of GREETING_TEXT_FIELD_KEYS) {
    const topVal = rec[key]
    if (typeof topVal === 'string' && topVal.trim().length > 0) {
      candidates.push({ field: key, text: topVal })
    }
  }
  if (nestedInput) {
    for (const key of GREETING_TEXT_FIELD_KEYS) {
      const nestedVal = nestedInput[key]
      if (typeof nestedVal === 'string' && nestedVal.trim().length > 0) {
        candidates.push({ field: `input.${key}`, text: nestedVal })
      }
    }
  }

  let longestOk: ChannelGreetLengthValidationResult = {
    ok: true,
    normalizedText: '',
    length: 0,
    maxChars: GREETING_MAX_CHARS,
    recommendedMinChars: GREETING_RECOMMENDED_MIN_CHARS,
    recommendedMaxChars: GREETING_RECOMMENDED_MAX_CHARS,
    recommendedRange: GREETING_RECOMMENDED_RANGE
  }

  for (const candidate of candidates) {
    const check = validateGreetingTextLength(candidate.text)
    if (!check.ok) {
      return {
        ...check,
        field: candidate.field
      }
    }
    if (check.length > longestOk.length) {
      longestOk = {
        ...check,
        field: candidate.field
      }
    }
  }

  return longestOk
}

/**
 * Legitimate technical / JD / business compound phrases that contain roots like `微信` / `电话` / `手机`
 * and MUST NEVER trigger false-positive off-platform solicitation blocks.
 */
const LEGITIMATE_TECH_COMPOUND_RE =
  /微信\s*(?:小程序|支付|公众号|生态|小游戏|开放平台|服务号|订阅号|视频号|搜一搜|登录|授权|开发|接口|插件|模板|机器人|sdk|api|端)|企业微信\s*(?:开发|集成|接口|应用|机器人|插件|sdk|api)|电话(?:销售|客服|回访|营销|顾问|邀约岗|销售岗|客服岗|营销岗)|手机\s*(?:端|游戏|银行|芯片|研发|测试|硬件|驱动|软件|应用|系统|壳|屏|电池|主板|拍摄|摄影|app)|(?:智能|国产|安卓|苹果|鸿蒙)手机/gi

const OFF_PLATFORM_SOLICITATION_RULES: ReadonlyArray<{
  readonly rule: NonNullable<OffPlatformSolicitationValidationResult['matchedRule']>
  readonly regex: RegExp
}> = [
  {
    rule: 'wechat_solicitation',
    regex:
      /(?:(?:先|可以|方便|麻烦|请|能|互|扫码)?(?:加|交换|换个|添)(?:个|一下|下|我|您|你)?\s*(?:企\s*业\s*)?微(?:信|信号|(?![软波型博电子积分]))|微信号|留(?:个|一下|下|您|你)?\s*(?:企\s*业\s*)?微(?:信)?|发(?:个|我|给|一下)?\s*(?:企\s*业\s*)?微(?:信)?|私(?:下|信)\s*(?:企\s*业\s*)?微(?:信)?|转(?:到)?\s*(?:企\s*业\s*)?微(?:信)?|微\s*信\s*(?:联系|沟通|聊|发我|发给|详聊|细聊|同步|对接|好友|上聊|上沟通|私聊|通过|这边)|同\s*微(?:信)?|(?<![a-z0-9])v\s*信)/i
  },
  {
    rule: 'wechat_alias_solicitation',
    regex:
      /(?:(?:加|留|发|给|联系|交换|我的|同|私|换|扫)\s*(?:v\s*x|w\s*x|wechat)(?![a-z0-9])|(?<![a-z0-9])(?:vx|wx)[_:：\s-][a-z0-9_-]{3,}|(?<![a-z0-9])(?:v\s*x|w\s*x|wechat)(?:\s*[:：号是=]|\s*(?:加|联系|聊|发|留|同号|沟通)|(?![a-z0-9])))/i
  },
  {
    rule: 'phone_solicitation',
    regex:
      /(?:留(?:个|一下|下|您|你)?\s*(?:电话|手机|号码|联系方式)|发(?:我|给|一下)?\s*(?:手机|电话|号码|联系方式)|(?:手机|电话|联系)号(?:码)?|电话(?:联系|沟通|(?:\/|或)?(?:现场)?详聊)|手机联系|(?:给您|帮您)?打(?:个|您)?电话|电联|手机上操作|直接(?:电话|手机)(?:沟通|联系|聊)|方便(?:留|发|给|告知|提供)(?:一下|个)?(?:电话|手机|号码|联系方式)|(?<!\d)(?:\+?86[-\s]?)?1[3-9]\d[\s-]?\d{4}[\s-]?\d{4}(?!\d))/i
  },
  {
    rule: 'external_tool_solicitation',
    regex:
      /(?:(?:用|使用)\s*wps|wps\s*(?:新建|保存|转|做|打开)|手机文档|转成\s*(?:word|pdf)|转为\s*(?:word|pdf)|保存成\s*(?:word|pdf)|导出成\s*word|转\s*word\s*(?:发|给)|发(?:到|至|我)?(?:个人)?邮箱|私发邮箱|邮箱发我|私下联系|(?<![参添增])加我(?![司们国])(?:好友|一下|聊|沟通|吧|哈)|(?:加|留|发)(?:个|一下|下|我)?\s*qq|qq\s*号)/i
  }
]

function collectInspectableTextCandidates(
  rec: Record<string, unknown>,
  keys: readonly string[]
): Array<{ field: string; text: string }> {
  const nestedInput = asRecord(rec.input)
  const candidates: Array<{ field: string; text: string }> = []
  for (const key of keys) {
    const topVal = rec[key]
    if (typeof topVal === 'string' && topVal.trim().length > 0) {
      candidates.push({ field: key, text: topVal })
    }
  }
  if (nestedInput) {
    for (const key of keys) {
      const nestedVal = nestedInput[key]
      if (typeof nestedVal === 'string' && nestedVal.trim().length > 0) {
        candidates.push({ field: `input.${key}`, text: nestedVal })
      }
    }
  }
  return candidates
}

/**
 * Pre-network off-platform solicitation hard guard (Item #332 P0).
 * Blocks phrases attempting to move candidates off-platform (WeChat / phone / WPS / external conversion)
 * while allowing legitimate technical / JD compounds (e.g. `微信小程序`, `微信支付`, `微信公众号`, `微信生态`, `电话销售`).
 */
export function validateOffPlatformSolicitation(
  text: string
): OffPlatformSolicitationValidationResult {
  const normalizedText = normalizeGreetingText(text)
  if (!normalizedText) {
    return { ok: true, normalizedText }
  }
  // Scrub legitimate technical/JD compound terms without breaking surrounding solicitation text
  const scrubbed = normalizedText.replace(LEGITIMATE_TECH_COMPOUND_RE, ' ')
  for (const { rule, regex } of OFF_PLATFORM_SOLICITATION_RULES) {
    const match = regex.exec(scrubbed)
    if (match) {
      const snippet = match[0].trim()
      return {
        ok: false,
        normalizedText,
        code: OFF_PLATFORM_SOLICITATION_BLOCKED_ERROR_CODE,
        matchedRule: rule,
        matchedSnippet: snippet,
        message: `防引流合规门禁拦截（${OFF_PLATFORM_SOLICITATION_BLOCKED_ERROR_CODE}）：检测到疑似站外引流或索要外部联系方式/第三方工具的表述（「${snippet}」），严禁在自动打招呼或发消息中引导候选人加微信、留电话/手机号或使用 WPS/转 Word，极易触发智联/BOSS/猎聘/51job 账号异常风控；请改用站内合规话术（直接站内沟通或点击平台原生「索要附件简历」）后重试。`
      }
    }
  }
  return { ok: true, normalizedText }
}

export function validateChannelPayloadOffPlatformSolicitation(
  platform: PlatformId,
  action: OutboundMessageAction,
  args: Record<string, unknown> | undefined | null
): OffPlatformSolicitationValidationResult {
  const rec = asRecord(args)
  if (!rec) {
    return { ok: true, normalizedText: '' }
  }
  if (action === 'greet' && platform === 'boss' && readExplicitSource(rec) === 'search') {
    return {
      ok: true,
      normalizedText: '',
      skippedReason: 'boss_search_no_custom_greeting'
    }
  }
  const keys = action === 'greet' ? GREETING_TEXT_FIELD_KEYS : SEND_MESSAGE_TEXT_FIELD_KEYS
  const candidates = collectInspectableTextCandidates(rec, keys)
  for (const candidate of candidates) {
    const check = validateOffPlatformSolicitation(candidate.text)
    if (!check.ok) {
      return {
        ...check,
        field: candidate.field
      }
    }
  }
  return { ok: true, normalizedText: candidates[0]?.text ? normalizeGreetingText(candidates[0].text) : '' }
}

/**
 * Validates an automated `send` (`send-message`) string against the 4-platform 140-character hard cap
 * (recommended <=80 chars). Never silently truncates; returns `MESSAGE_TOO_LONG`.
 */
export function validateSendMessageTextLength(text: string): SendMessageLengthValidationResult {
  const normalizedText = normalizeGreetingText(text)
  const length = Array.from(normalizedText).length
  if (length > MESSAGE_MAX_CHARS) {
    return {
      ok: false,
      normalizedText,
      length,
      maxChars: MESSAGE_MAX_CHARS,
      recommendedMaxChars: MESSAGE_RECOMMENDED_MAX_CHARS,
      recommendedRange: MESSAGE_RECOMMENDED_RANGE,
      code: MESSAGE_TOO_LONG_ERROR_CODE,
      message: `沟通消息过长（当前 ${length} 字，超过代码硬上限 ${MESSAGE_MAX_CHARS} 字）：请精简重写至 ${MESSAGE_RECOMMENDED_MAX_CHARS} 字以内（最多 1~2 句自然站内口语，严禁发送超长模板墙）后重试，严禁生硬截断。`
    }
  }
  return {
    ok: true,
    normalizedText,
    length,
    maxChars: MESSAGE_MAX_CHARS,
    recommendedMaxChars: MESSAGE_RECOMMENDED_MAX_CHARS,
    recommendedRange: MESSAGE_RECOMMENDED_RANGE
  }
}

export function validateChannelSendPayloadLength(
  _platform: PlatformId,
  args: Record<string, unknown> | undefined | null
): SendMessageLengthValidationResult {
  const rec = asRecord(args)
  if (!rec) {
    return {
      ok: true,
      normalizedText: '',
      length: 0,
      maxChars: MESSAGE_MAX_CHARS,
      recommendedMaxChars: MESSAGE_RECOMMENDED_MAX_CHARS,
      recommendedRange: MESSAGE_RECOMMENDED_RANGE
    }
  }
  const candidates = collectInspectableTextCandidates(rec, SEND_MESSAGE_TEXT_FIELD_KEYS)
  let longestOk: SendMessageLengthValidationResult = {
    ok: true,
    normalizedText: '',
    length: 0,
    maxChars: MESSAGE_MAX_CHARS,
    recommendedMaxChars: MESSAGE_RECOMMENDED_MAX_CHARS,
    recommendedRange: MESSAGE_RECOMMENDED_RANGE
  }
  for (const candidate of candidates) {
    const check = validateSendMessageTextLength(candidate.text)
    if (!check.ok) {
      return {
        ...check,
        field: candidate.field
      }
    }
    if (check.length > longestOk.length) {
      longestOk = {
        ...check,
        field: candidate.field
      }
    }
  }
  return longestOk
}

/**
 * Unified pre-network compliance gate for all 4 platforms' automated `greet` and `send` payloads:
 *  1. Off-platform solicitation hard guard (`OFF_PLATFORM_SOLICITATION_BLOCKED`)
 *  2. Length hard cap (`GREETING_TOO_LONG` >75 chars on `greet`; `MESSAGE_TOO_LONG` >140 chars on `send`)
 */
export function validateChannelOutboundMessagePolicy(
  platform: PlatformId,
  action: OutboundMessageAction,
  args: Record<string, unknown> | undefined | null
): OutboundMessagePolicyValidationResult {
  const solicitation = validateChannelPayloadOffPlatformSolicitation(platform, action, args)
  if (!solicitation.ok) {
    return {
      ok: false,
      action,
      code: OFF_PLATFORM_SOLICITATION_BLOCKED_ERROR_CODE,
      message: solicitation.message,
      field: solicitation.field,
      matchedRule: solicitation.matchedRule,
      matchedSnippet: solicitation.matchedSnippet
    }
  }
  if (action === 'greet') {
    const lenCheck = validateChannelGreetPayloadLength(platform, args)
    if (!lenCheck.ok) {
      return {
        ok: false,
        action,
        code: GREETING_TOO_LONG_ERROR_CODE,
        message: lenCheck.message,
        field: lenCheck.field,
        length: lenCheck.length,
        maxChars: lenCheck.maxChars,
        recommendedRange: lenCheck.recommendedRange
      }
    }
    return {
      ok: true,
      action,
      field: lenCheck.field,
      length: lenCheck.length,
      maxChars: lenCheck.maxChars,
      recommendedRange: lenCheck.recommendedRange,
      skippedReason: lenCheck.skippedReason
    }
  }
  const sendLenCheck = validateChannelSendPayloadLength(platform, args)
  if (!sendLenCheck.ok) {
    return {
      ok: false,
      action,
      code: MESSAGE_TOO_LONG_ERROR_CODE,
      message: sendLenCheck.message,
      field: sendLenCheck.field,
      length: sendLenCheck.length,
      maxChars: sendLenCheck.maxChars,
      recommendedRange: sendLenCheck.recommendedRange
    }
  }
  return {
    ok: true,
    action,
    field: sendLenCheck.field,
    length: sendLenCheck.length,
    maxChars: sendLenCheck.maxChars,
    recommendedRange: sendLenCheck.recommendedRange
  }
}

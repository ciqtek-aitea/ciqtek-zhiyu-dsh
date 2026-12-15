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

/** Built-in BOSS recommend fallback greeting (38 chars, cleanly within 35-60 recommended range). */
export const DEFAULT_BOSS_RECOMMEND_GREETING_FALLBACK =
  '您好，看到您的工作背景与我们在招岗位非常契合，方便进一步沟通或发一份简历吗？' as const

/** Built-in Zhilian greet fallback greeting (40 chars, cleanly within 35-60 recommended range). */
export const DEFAULT_ZHILIAN_GREETING_FALLBACK =
  '您好，看到您的履历背景与我们在招岗位非常契合，不知目前是否有兴趣进一步了解沟通？' as const

/** Inspectable greeting text field keys across top-level tool args and nested `input` payloads. */
export const GREETING_TEXT_FIELD_KEYS = ['greetingText', 'message', 'template', 'text'] as const

export type GreetingTextFieldKey = (typeof GREETING_TEXT_FIELD_KEYS)[number]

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

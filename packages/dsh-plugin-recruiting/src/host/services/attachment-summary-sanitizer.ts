import {
  extractLocalAttachmentText,
  type AttachmentTextStatus,
  type LocalAttachmentKind
} from './attachment-text-extractor.js'

export const DEFAULT_DOWNLOAD_SUMMARY_MAX_CHARS = 6_000

export interface SanitizedAttachmentSummary {
  kind: LocalAttachmentKind
  status: AttachmentTextStatus
  text: string | null
  totalChars: number
  truncated: boolean
  piiRedacted: boolean
  redactedCount: number
}

const CHINA_ID_18_RE =
  /(?<![0-9A-Za-z])[1-9]\d{5}(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dXx](?![0-9A-Za-z])/g

const MAINLAND_MOBILE_RE = /(?<!\d)(?:\+?86[\s-]?)?(1[3-9]\d)[\s-]?(\d{4})[\s-]?(\d{4})(?!\d)/g

const EMAIL_RE = /\b([A-Za-z0-9._%+-])([A-Za-z0-9._%+-]*)@([A-Za-z0-9.-]+)\.([A-Za-z]{2,12})\b/g

const WECHAT_HANDLE_RE =
  /((?:微信号?|WeChat|wechat|VX|vx|WX|wx)\s*[：:=]?\s*)([A-Za-z][A-Za-z0-9_-]{4,24})\b/g

/**
 * Deterministically redacts raw personal contact PII (mobile phone, email, 18-digit ID, WeChat ID)
 * from extracted attachment resume text before surfacing it to the LLM context.
 */
export function redactAttachmentSummaryPii(rawText: string): {
  text: string
  redactedCount: number
} {
  if (!rawText) return { text: '', redactedCount: 0 }
  let redactedCount = 0
  let out = rawText

  out = out.replace(CHINA_ID_18_RE, () => {
    redactedCount += 1
    return '[已脱敏证件号]'
  })

  out = out.replace(MAINLAND_MOBILE_RE, (_m, prefix: string, _mid: string, suffix: string) => {
    redactedCount += 1
    return `${prefix}****${suffix}`
  })

  out = out.replace(EMAIL_RE, (_m, firstChar: string, _rest: string, _dom: string, tld: string) => {
    redactedCount += 1
    return `${firstChar}***@***.${tld}`
  })

  out = out.replace(WECHAT_HANDLE_RE, (_m, label: string) => {
    redactedCount += 1
    return `${label}[已脱敏]`
  })

  return { text: out, redactedCount }
}

/**
 * Zero-network, non-throwing best-effort extractor returning a bounded, PII-redacted text summary
 * directly inside `recruit_channel_download` results (eliminates any incentive to run python3/read
 * against local PDF files while keeping the tool count at 59/59).
 */
export async function buildSanitizedAttachmentSummary(options: {
  filePath?: string | null
  filename?: string | null
  mimeType?: string | null
  maxChars?: number
}): Promise<SanitizedAttachmentSummary> {
  const maxChars = Math.min(
    12_000,
    Math.max(500, Math.trunc(options.maxChars ?? DEFAULT_DOWNLOAD_SUMMARY_MAX_CHARS))
  )
  try {
    const extracted = await extractLocalAttachmentText({
      filePath: options.filePath,
      filename: options.filename,
      mimeType: options.mimeType,
      maxChars
    })
    if (!extracted.text) {
      return {
        kind: extracted.kind,
        status: extracted.status,
        text: null,
        totalChars: extracted.totalChars,
        truncated: extracted.truncated,
        piiRedacted: true,
        redactedCount: 0
      }
    }
    const sanitized = redactAttachmentSummaryPii(extracted.text)
    return {
      kind: extracted.kind,
      status: extracted.status,
      text: sanitized.text,
      totalChars: extracted.totalChars,
      truncated: extracted.truncated,
      piiRedacted: true,
      redactedCount: sanitized.redactedCount
    }
  } catch {
    return {
      kind: 'other',
      status: 'binary_or_scanned',
      text: null,
      totalChars: 0,
      truncated: false,
      piiRedacted: true,
      redactedCount: 0
    }
  }
}

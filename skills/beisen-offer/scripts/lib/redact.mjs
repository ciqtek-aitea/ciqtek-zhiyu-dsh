/**
 * Zero-dependency PII, Cookie, Quark signature, and temporary download URL redactor
 * for Beisen personal-web Offer CLI & protocol responses.
 */

const SENSITIVE_KEY_RE =
  /^(?:mobile|mobilephone|phone|tel|telephone|backupmail|email|mail|idcard|idnumber|certificatenumber|bankcard|bankaccount|clienturl|downloadurl|dfsurl|signedurl|cookie|authorization|token|password|attachmentpassword|secret|quark_s|avatar|photo)$/i

const SAFE_KEY_RE =
  /^(?:viewName|metaObjName|fieldName|jobName|phaseName|statusName|processName|appName|departmentName|orgName|title|templateName|templateCode|dsName|cmp_name|action|code|offerType|offerStatus|approvalStatus|bindingfunc|formState|source|mode)$/i

const TEMP_URL_RE = /https?:\/\/[^\s"'<>]+(?:signature|expires|ossaccesskeyid|token|dfs|download|clienturl|quark_s=)[^\s"'<>]*/gi
const EMAIL_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g
const CN_MOBILE_RE = /(?<!\d)1[3-9]\d{9}(?!\d)/g
const CN_IDCARD_RE = /(?<!\d)\d{17}[\dXx](?!\d)/g

export function redactText(input) {
  if (typeof input !== 'string') return ''
  return input
    .replace(/(\bquark_s=)[^&\s"'<>]+/gi, '$1[REDACTED]')
    .replace(/(cookie\s*[:=]\s*)[^\r\n]+/gi, '$1[REDACTED]')
    .replace(/(set-cookie\s*[:=]\s*)[^\r\n]+/gi, '$1[REDACTED]')
    .replace(/(bearer\s+)[A-Za-z0-9._~+/=-]+/gi, '$1[REDACTED]')
    .replace(/(Tita_PC|ssn_Tita_PC)=[^;\s"']+/gi, '$1=[REDACTED]')
    .replace(TEMP_URL_RE, '[REDACTED_TEMP_URL]')
    .replace(EMAIL_RE, '[REDACTED_EMAIL]')
    .replace(CN_IDCARD_RE, '[REDACTED_ID]')
    .replace(CN_MOBILE_RE, '[REDACTED_PHONE]')
}

export function maskScalarByKey(key, value) {
  if (value === null || value === undefined) return value
  const cleanKey = String(key ?? '').trim()
  if (SAFE_KEY_RE.test(cleanKey)) return value
  if (SENSITIVE_KEY_RE.test(cleanKey)) {
    if (typeof value === 'string') {
      return value.length > 0 ? `[REDACTED:${value.length}]` : ''
    }
    return '[REDACTED]'
  }
  if (typeof value === 'string') {
    return redactText(value)
  }
  return value
}

export function redactObject(value, depth = 0) {
  if (depth > 10 || value === null || value === undefined) return value
  if (typeof value === 'string') return redactText(value)
  if (typeof value !== 'object') return value
  if (Array.isArray(value)) {
    return value.map((item) => redactObject(item, depth + 1))
  }
  const out = {}
  for (const [k, v] of Object.entries(value)) {
    if (typeof v === 'object' && v !== null) {
      if (SENSITIVE_KEY_RE.test(k)) {
        out[k] = '[REDACTED]'
      } else {
        out[k] = redactObject(v, depth + 1)
      }
    } else {
      out[k] = maskScalarByKey(k, v)
    }
  }
  return out
}

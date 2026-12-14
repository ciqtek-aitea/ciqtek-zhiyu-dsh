import { createDecipheriv, createHash } from 'node:crypto'

export const EXPECTED_QUARK_RULE = Object.freeze([0, 1, 2, 4, 7])
export const MAX_QUARK_BODY_BYTES = 524_288
export const BEISEN_WEB_ORIGIN = 'https://cloud.italent.cn'
export const BEISEN_PORTAL_HOME_URL = 'https://www.italent.cn/portal/iTalentHome/'

export class BeisenOfferError extends Error {
  constructor(code, message, options = {}) {
    super(message)
    this.name = 'BeisenOfferError'
    this.code = code
    this.exitCode = options.exitCode ?? exitCodeForError(code)
    this.remediation = options.remediation ?? null
    this.details = options.details ?? null
  }
}

export function exitCodeForError(code) {
  switch (code) {
    case 'BEISEN_WEB_AUTH_EXPIRED':
    case 'BEISEN_WEB_IDENTITY_MISMATCH':
    case 'BEISEN_WEB_QUARK_DRIFT':
      return 2
    case 'BEISEN_OFFER_TIER2_CONFIRM_REQUIRED':
    case 'BEISEN_OFFER_CONFIRM_HASH_MISMATCH':
    case 'BEISEN_OFFER_APPROVAL_NOT_PASSED':
    case 'BEISEN_OFFER_SCHOOL_FK_INVALID':
    case 'BEISEN_OFFER_DELETE_NON_DRAFT_BLOCKED':
    case 'BEISEN_WEB_PREFLIGHT_FAILED':
    case 'BEISEN_WEB_DUPLICATE_BLOCKED':
      return 3
    case 'BEISEN_WEB_OUTCOME_UNKNOWN':
      return 4
    default:
      return 1
  }
}

function digestHex(algo, input) {
  return createHash(algo).update(String(input)).digest('hex')
}

export function isValidQuarkRule(rule) {
  if (!rule) return true
  if (!Array.isArray(rule) || rule.length !== EXPECTED_QUARK_RULE.length) return false
  return EXPECTED_QUARK_RULE.every((expected, idx) => rule[idx] === expected)
}

export function assertQuarkRuntimeHealthy(options) {
  if (!options) return
  if (options.hookOverride === true) {
    throw new BeisenOfferError(
      'BEISEN_WEB_QUARK_DRIFT',
      '检测到北森前端 Quark 运行时 hookOverride 异常，已按 fail-closed 熔断停止。',
      { remediation: '请暂停私有协议写入并排查北森前端签名策略变更。' }
    )
  }
  if (options.rule !== undefined && options.rule !== null && !isValidQuarkRule(options.rule)) {
    throw new BeisenOfferError(
      'BEISEN_WEB_QUARK_DRIFT',
      `检测到北森前端 Quark 签名规则漂移（rule=${JSON.stringify(options.rule)}），已熔断停止。`,
      { remediation: '请先重新验证北森前端签名契约后再恢复私有协议调用。' }
    )
  }
}

/**
 * Case-sensitive BeisenCloudCore rule verified from main-3d7f981249a0c1ef640a.bundle.min.js:
 * URLs matching `/(M|D)Rest/` expect `application/x-www-form-urlencoded` with `dataObject=<JSON>`
 * for standard form submissions (`Offer/add`, `Offer/Update`, `Offer/sendoffer`, `Offer/transferstatus`, etc.).
 */
export function checkNewContentType(urlOrPath) {
  return /(M|D)Rest/.test(String(urlOrPath ?? ''))
}

export function encodeBeisenRequestBody(urlOrPath, payload, options = {}) {
  if (payload === undefined) {
    return { contentType: undefined, wireBody: undefined }
  }
  if (typeof payload === 'string') {
    return {
      contentType: options.contentType ?? 'application/json',
      wireBody: payload
    }
  }
  const forceJson = options.forceJson === true
  const useFormUrlEncoded = !forceJson && checkNewContentType(urlOrPath)
  if (useFormUrlEncoded) {
    return {
      contentType: 'application/x-www-form-urlencoded',
      wireBody: `dataObject=${encodeURIComponent(JSON.stringify(payload))}`
    }
  }
  return {
    contentType: 'application/json',
    wireBody: JSON.stringify(payload)
  }
}

export function canonicalizeQuarkRequest(search, body) {
  const unique = new URLSearchParams()
  for (const [key] of search) {
    if (!unique.has(key)) {
      unique.append(key, search.get(key) ?? '')
    }
  }
  unique.delete('quark_s')
  unique.sort()

  const encoded = {}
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

export function decodeQuarkPolicy(keyResponse, policyResponse) {
  if (typeof keyResponse?.p !== 'string' || typeof policyResponse?.tp !== 'string') {
    throw new BeisenOfferError(
      'BEISEN_WEB_QUARK_DRIFT',
      '北森 Quark 策略响应缺少 key(p) 或 ciphertext(tp)，已熔断停止。'
    )
  }
  const key = Buffer.from(keyResponse.p.slice(0, 44), 'base64')
  const iv = Buffer.from(keyResponse.p.slice(44), 'base64')
  if (key.length !== 32 || iv.length !== 16) {
    throw new BeisenOfferError(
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
    const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8')
    const parsed = JSON.parse(plaintext)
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
    return { t: parsed.t, p: parsed.p, l: ttl }
  } catch (err) {
    if (err instanceof BeisenOfferError) throw err
    throw new BeisenOfferError(
      'BEISEN_WEB_QUARK_DRIFT',
      '北森 Quark 动态签名策略 AES-256-CBC 解密失败或结构异常，已熔断停止。'
    )
  }
}

export function computeQuarkPolicyTtlMs(keyResponse, policy) {
  const ttlSec = Math.min(Number(keyResponse?.tl), Number(policy?.l))
  if (!Number.isFinite(ttlSec) || ttlSec <= 0) {
    throw new BeisenOfferError(
      'BEISEN_WEB_QUARK_DRIFT',
      '北森 Quark 动态策略 TTL 非法，已熔断停止。'
    )
  }
  return ttlSec * 1_000
}

export function signQuarkRequest({
  userid,
  tenantid,
  tablePatch,
  uri = '/',
  search = new URLSearchParams(),
  body,
  rule,
  hookOverride
}) {
  assertQuarkRuntimeHealthy({ rule, hookOverride })

  if (
    !Number.isSafeInteger(userid) ||
    userid <= 0 ||
    !Number.isSafeInteger(tenantid) ||
    tenantid <= 0 ||
    !Array.isArray(tablePatch?.t) ||
    !Array.isArray(tablePatch?.p) ||
    tablePatch.p.length < 8
  ) {
    throw new BeisenOfferError(
      'BEISEN_WEB_QUARK_DRIFT',
      '北森 Quark 签名上下文缺失或策略不完整，已熔断停止。'
    )
  }

  const canonical = canonicalizeQuarkRequest(search, body)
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
        throw new BeisenOfferError(
          'BEISEN_WEB_QUARK_DRIFT',
          '北森 Quark 策略槽位索引越界，已熔断停止。'
        )
      }
      slots[slotIndex] = values[i] ?? ''
    }
  })

  return digestHex('sha256', slots.join(''))
}

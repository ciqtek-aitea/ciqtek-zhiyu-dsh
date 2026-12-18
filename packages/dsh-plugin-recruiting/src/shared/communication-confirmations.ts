export const COMMUNICATION_TOPICS = [
  'experience',
  'skill',
  'certificate',
  'salary',
  'availability',
  'location',
  'employment',
  'other'
] as const

export type CommunicationConfirmationTopic = (typeof COMMUNICATION_TOPICS)[number]

export const COMMUNICATION_TOPIC_LABELS: Readonly<Record<CommunicationConfirmationTopic, string>> =
  Object.freeze({
    experience: '实操经验',
    skill: '核心技能',
    certificate: '资格证书',
    salary: '薪资期望',
    availability: '到岗时间',
    location: '工作地点',
    employment: '在职状态',
    other: '沟通补充'
  })

export const COMMUNICATION_PLATFORMS = ['boss', 'zhilian', 'liepin', '51job', 'hr'] as const

export type CommunicationConfirmationPlatform = (typeof COMMUNICATION_PLATFORMS)[number]

export const COMMUNICATION_PLATFORM_LABELS: Readonly<
  Record<CommunicationConfirmationPlatform, string>
> = Object.freeze({
  boss: 'BOSS',
  zhilian: '智联',
  liepin: '猎聘',
  '51job': '前程无忧',
  hr: 'HR'
})

export const MAX_COMMUNICATION_CONFIRMATIONS = 12

export interface CommunicationConfirmation {
  topic: CommunicationConfirmationTopic
  label: string
  conclusion: string
  candidateQuote: string
  verifiedAt?: string
  platform?: CommunicationConfirmationPlatform
}

export interface CandidateHandoffProfile {
  employment?: string
  salary?: string
  availability?: string
  location?: string
  contactStatus?: string
  tags?: string[]
}

const TOPIC_SET = new Set<string>(COMMUNICATION_TOPICS)
const PLATFORM_SET = new Set<string>(COMMUNICATION_PLATFORMS)

const UNCONFIRMED_PLACEHOLDERS = new Set<string>([
  '',
  '-',
  '—',
  '--',
  '无',
  '暂无',
  '未知',
  '未确认',
  '待确认',
  '未填写',
  'n/a',
  'none',
  'null',
  'unknown'
])

// eslint-disable-next-line no-control-regex
const CONTROL_CHARS_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g
const CN_ID_CARD_RE =
  /(?<!\d)[1-9]\d{5}(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dXx](?!\d)/g
const EMAIL_RE = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi
const CN_MOBILE_RE = /(?<!\d)(?:\+?86[\s-]?)?1[3-9]\d(?:[\s-]?\d{4}){2}(?!\d)/g
const EXPLICIT_WECHAT_RE = /(?:微信号?|vx|wx|wechat)[\s号:：为是-]*[a-zA-Z][-_a-zA-Z0-9]{5,19}/gi
const REDACTION_TOKEN_RE = /\[已脱敏(?:手机号|邮箱|证件号|微信号)\]/g

function stripControlChars(text: string): string {
  return text.replace(/\r\n?/g, '\n').replace(CONTROL_CHARS_RE, '').trim()
}

/**
 * Strips control chars and deterministically redacts Chinese 11-digit mobile numbers,
 * email addresses, 18-digit CN ID numbers, and explicit WeChat handles.
 */
export function sanitizeCommunicationText(raw: unknown, maxLen = 300): string {
  if (typeof raw !== 'string') return ''
  const cleaned = stripControlChars(raw)
    .replace(CN_ID_CARD_RE, '[已脱敏证件号]')
    .replace(EMAIL_RE, '[已脱敏邮箱]')
    .replace(CN_MOBILE_RE, '[已脱敏手机号]')
    .replace(EXPLICIT_WECHAT_RE, '[已脱敏微信号]')
    .trim()
  if (!cleaned) return ''
  return cleaned.length > maxLen ? cleaned.slice(0, maxLen).trim() : cleaned
}

export function hasMeaningfulCommunicationContent(text: unknown, minLen = 2): boolean {
  if (typeof text !== 'string' || !text.trim()) return false
  const residual = text
    .replace(REDACTION_TOKEN_RE, '')
    .replace(/[\s，。、；：！？,.;:!?'"“”‘’()（）[\]【】\-_/]+/g, '')
  return residual.length >= minLen
}

export function isConfirmedHandoffValue(value: unknown): boolean {
  if (typeof value !== 'string') return false
  const trimmed = value.trim()
  if (!trimmed) return false
  return !UNCONFIRMED_PLACEHOLDERS.has(trimmed.toLowerCase())
}

function confirmationKey(item: Pick<CommunicationConfirmation, 'topic' | 'label'>): string {
  const normLabel = item.label.toLowerCase().replace(/\s+/g, '')
  return `${item.topic}::${normLabel}`
}

export interface SanitizeCommunicationOptions {
  max?: number
  defaultPlatform?: CommunicationConfirmationPlatform
}

export interface SanitizeCommunicationConfirmationsResult {
  items: CommunicationConfirmation[]
  strippedCount: number
}

export function sanitizeCommunicationItem(
  raw: unknown,
  options?: Pick<SanitizeCommunicationOptions, 'defaultPlatform'>
): CommunicationConfirmation | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const obj = raw as Record<string, unknown>
  const rawTopic = typeof obj.topic === 'string' ? obj.topic.trim().toLowerCase() : ''
  if (!TOPIC_SET.has(rawTopic)) return null

  const label = sanitizeCommunicationText(obj.label, 40)
  const conclusion = sanitizeCommunicationText(obj.conclusion, 200)
  const candidateQuote = sanitizeCommunicationText(obj.candidateQuote, 300)

  if (
    !hasMeaningfulCommunicationContent(label, 1) ||
    !hasMeaningfulCommunicationContent(conclusion, 2) ||
    !hasMeaningfulCommunicationContent(candidateQuote, 2)
  ) {
    return null
  }

  const out: CommunicationConfirmation = {
    topic: rawTopic as CommunicationConfirmationTopic,
    label,
    conclusion,
    candidateQuote
  }

  if (typeof obj.verifiedAt === 'string') {
    const verifiedAt = stripControlChars(obj.verifiedAt).slice(0, 40)
    if (verifiedAt) out.verifiedAt = verifiedAt
  }

  const rawPlatform = typeof obj.platform === 'string' ? obj.platform.trim().toLowerCase() : ''
  if (PLATFORM_SET.has(rawPlatform)) {
    out.platform = rawPlatform as CommunicationConfirmationPlatform
  } else if (options?.defaultPlatform && PLATFORM_SET.has(options.defaultPlatform)) {
    out.platform = options.defaultPlatform
  }

  return out
}

export function sanitizeCommunicationConfirmationsDetailed(
  items: unknown,
  options?: SanitizeCommunicationOptions
): SanitizeCommunicationConfirmationsResult {
  if (!Array.isArray(items)) {
    return { items: [], strippedCount: 0 }
  }
  const max = options?.max ?? MAX_COMMUNICATION_CONFIRMATIONS
  const byKey = new Map<string, CommunicationConfirmation>()
  const order: string[] = []
  let strippedCount = 0

  for (const raw of items) {
    const item = sanitizeCommunicationItem(raw, options)
    if (!item) {
      strippedCount += 1
      continue
    }
    const key = confirmationKey(item)
    if (!byKey.has(key)) {
      if (order.length >= max) continue
      order.push(key)
    }
    byKey.set(key, item)
  }

  return {
    items: order.map((key) => byKey.get(key)!),
    strippedCount
  }
}

export function sanitizeCommunicationConfirmations(
  items: unknown,
  maxOrOptions: number | SanitizeCommunicationOptions = MAX_COMMUNICATION_CONFIRMATIONS
): CommunicationConfirmation[] {
  const options: SanitizeCommunicationOptions =
    typeof maxOrOptions === 'number' ? { max: maxOrOptions } : maxOrOptions
  return sanitizeCommunicationConfirmationsDetailed(items, options).items
}

/**
 * Monotonically merges `incoming` into `existing` by `(topic, normalizedLabel)`.
 * NEVER wipes prior confirmations when `incoming` is undefined or empty.
 */
export function mergeCommunicationConfirmations(
  existing: readonly CommunicationConfirmation[] | null | undefined,
  incoming: readonly CommunicationConfirmation[] | null | undefined,
  maxOrOptions: number | SanitizeCommunicationOptions = MAX_COMMUNICATION_CONFIRMATIONS
): CommunicationConfirmation[] {
  const options: SanitizeCommunicationOptions =
    typeof maxOrOptions === 'number' ? { max: maxOrOptions } : maxOrOptions
  const max = options.max ?? MAX_COMMUNICATION_CONFIRMATIONS
  const base = sanitizeCommunicationConfirmations(existing, options)
  const next = sanitizeCommunicationConfirmations(incoming, options)
  if (next.length === 0) return base
  if (base.length === 0) return next

  const byKey = new Map<string, CommunicationConfirmation>()
  const order: string[] = []

  for (const item of base) {
    const key = confirmationKey(item)
    order.push(key)
    byKey.set(key, item)
  }

  for (const item of next) {
    const key = confirmationKey(item)
    const prev = byKey.get(key)
    if (!prev) {
      if (order.length >= max) continue
      order.push(key)
      byKey.set(key, item)
    } else {
      byKey.set(key, {
        ...prev,
        ...item,
        ...(item.verifiedAt ?? prev.verifiedAt
          ? { verifiedAt: item.verifiedAt ?? prev.verifiedAt }
          : {}),
        ...(item.platform ?? prev.platform ? { platform: item.platform ?? prev.platform } : {})
      })
    }
  }

  return order.map((key) => byKey.get(key)!)
}

function sanitizeTags(raw: unknown): string[] {
  if (!Array.isArray(raw)) return []
  const seen = new Set<string>()
  const out: string[] = []
  for (const entry of raw) {
    const clean = sanitizeCommunicationText(entry, 40)
    if (!clean || !hasMeaningfulCommunicationContent(clean, 1) || seen.has(clean)) continue
    seen.add(clean)
    out.push(clean)
    if (out.length >= 12) break
  }
  return out
}

export function sanitizeCandidateHandoffProfile(
  raw: unknown
): CandidateHandoffProfile | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const obj = raw as Record<string, unknown>
  const out: CandidateHandoffProfile = {}

  const employment = sanitizeCommunicationText(obj.employment, 120)
  if (employment && hasMeaningfulCommunicationContent(employment, 1)) {
    out.employment = employment
  }

  const salary = sanitizeCommunicationText(obj.salary, 120)
  if (salary && hasMeaningfulCommunicationContent(salary, 1)) {
    out.salary = salary
  }

  const availability = sanitizeCommunicationText(obj.availability, 120)
  if (availability && hasMeaningfulCommunicationContent(availability, 1)) {
    out.availability = availability
  }

  const location = sanitizeCommunicationText(obj.location, 80)
  if (location && hasMeaningfulCommunicationContent(location, 1)) {
    out.location = location
  }

  const contactStatus = sanitizeCommunicationText(obj.contactStatus, 160)
  if (contactStatus && hasMeaningfulCommunicationContent(contactStatus, 1)) {
    out.contactStatus = contactStatus
  }

  const tags = sanitizeTags(obj.tags)
  if (tags.length > 0) {
    out.tags = tags
  }

  return Object.keys(out).length > 0 ? out : undefined
}

/**
 * Monotonically merges `incoming` handoff profile fields into `existing`.
 * Never clears previously confirmed values when `incoming` omits them or passes placeholders.
 */
export function mergeCandidateHandoffProfile(
  existing: CandidateHandoffProfile | null | undefined,
  incoming: CandidateHandoffProfile | null | undefined
): CandidateHandoffProfile | undefined {
  const prev = sanitizeCandidateHandoffProfile(existing)
  const next = sanitizeCandidateHandoffProfile(incoming)
  if (!prev && !next) return undefined
  if (!next) return prev
  if (!prev) return next

  const out: CandidateHandoffProfile = { ...prev }
  const scalarKeys = [
    'employment',
    'salary',
    'availability',
    'location',
    'contactStatus'
  ] as const

  for (const key of scalarKeys) {
    const nextVal = next[key]
    if (!nextVal) continue
    const prevVal = prev[key]
    if (!prevVal || isConfirmedHandoffValue(nextVal) || !isConfirmedHandoffValue(prevVal)) {
      out[key] = nextVal
    }
  }

  const mergedTags = sanitizeTags([...(prev.tags ?? []), ...(next.tags ?? [])])
  if (mergedTags.length > 0) {
    out.tags = mergedTags
  }

  return Object.keys(out).length > 0 ? out : undefined
}

export function formatCommunicationTopicLabel(topic: CommunicationConfirmationTopic): string {
  return COMMUNICATION_TOPIC_LABELS[topic] ?? COMMUNICATION_TOPIC_LABELS.other
}

export function formatCommunicationPlatformLabel(
  platform: CommunicationConfirmationPlatform | undefined
): string {
  if (!platform) return ''
  return COMMUNICATION_PLATFORM_LABELS[platform] ?? ''
}

export function formatShortVerifiedAt(value: string | undefined): string {
  if (typeof value !== 'string' || !value.trim()) return ''
  const trimmed = value.trim()
  const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed)
  if (dateOnly) return `${dateOnly[2]}-${dateOnly[3]}`
  const ts = Date.parse(trimmed)
  if (!Number.isFinite(ts)) return trimmed.slice(0, 10)
  try {
    const parts = new Intl.DateTimeFormat('zh-CN', {
      timeZone: 'Asia/Shanghai',
      month: '2-digit',
      day: '2-digit'
    }).formatToParts(new Date(ts))
    const m = parts.find((p) => p.type === 'month')?.value
    const d = parts.find((p) => p.type === 'day')?.value
    if (m && d) return `${m}-${d}`
  } catch {
    // Fallback below
  }
  return trimmed.slice(5, 10)
}

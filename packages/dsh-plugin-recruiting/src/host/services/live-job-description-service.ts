import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { DEFAULT_ACCOUNT_SLOT_ID, makeChannelSlotKey } from '../../shared/channels.js'
import type {
  AvailableJobOption,
  JobPromptPlatform,
  LiveJobDescriptionSourceSummary,
  PlatformId,
  ResolvedChannelAccountSlot
} from '../../shared/types.js'
import type { BeisenWorkflowService } from './beisen-service.js'
import {
  computeSlotAiReadiness,
  type ChannelSessionCoordinator
} from './channel-coordinator.js'
import type { ConfigStore } from './config-store.js'
import type { JobPromptStore } from './job-prompt-store.js'
import type { CliExecutionResult, NodeCliRunner } from './node-cli-runner.js'

export const BOSS_ZHILIAN_JD_CACHE_TTL_MS = 12 * 60 * 60 * 1000
export const LIEPIN_JD_CACHE_TTL_MS = 24 * 60 * 60 * 1000
export const NEGATIVE_JD_CACHE_TTL_MS = 10 * 60 * 1000
export const REFRESH_COOLDOWN_MS = 5 * 60 * 1000
export const BEISEN_JOB_LIST_CACHE_TTL_MS = 15 * 60 * 1000

export const MAX_JD_DESCRIPTION_CHARS = 2_600
export const MAX_SINGLE_JOB_TOOL_BYTES = 4_096

export const JOB_ID_REQUIRED_FOR_DESCRIPTION_CODE = 'JOB_ID_REQUIRED_FOR_DESCRIPTION' as const
export const PLATFORM_JD_TEXT_NOT_YET_SUPPORTED_CODE = 'PLATFORM_JD_TEXT_NOT_YET_SUPPORTED' as const

export const LIVE_JD_PLATFORM_PRIORITY: readonly PlatformId[] = [
  'boss',
  'zhilian',
  'liepin',
  '51job'
]

const BOSS_DEGREE_LABELS: Readonly<Record<string, string>> = {
  '201': '初中及以下',
  '202': '大专',
  '203': '本科',
  '204': '硕士',
  '205': '博士',
  '206': '高中',
  '208': '中专/中技',
  '209': '学历不限'
}

const BOSS_EXPERIENCE_LABELS: Readonly<Record<string, string>> = {
  '101': '经验不限',
  '102': '在校生',
  '103': '1年以内',
  '104': '1-3年',
  '105': '3-5年',
  '106': '5-10年',
  '107': '10年以上',
  '108': '在校/应届',
  '109': '在校/应届'
}

const ZHILIAN_EDUCATION_LABELS: Readonly<Record<string, string>> = {
  '-1': '学历不限',
  '1': '博士',
  '3': '硕士',
  '4': '本科',
  '5': '大专',
  '10': 'MBA/EMBA',
  '12': '中专/中技'
}

const ZHILIAN_WORK_AGE_LABELS: Readonly<Record<string, string>> = {
  '-1': '经验不限',
  '0': '经验不限',
  '1': '1年以下',
  '103': '1-3年',
  '305': '3-5年',
  '510': '5-10年',
  '1099': '10年以上'
}

const LIEPIN_EDUCATION_LABELS: Readonly<Record<string, string>> = {
  '000': '学历不限',
  '010': '博士',
  '020': 'MBA/EMBA',
  '030': '硕士',
  '040': '本科',
  '050': '大专',
  '060': '中专/中技'
}

const DETERMINISTIC_UNAVAILABLE_CODES = new Set<string>([
  PLATFORM_JD_TEXT_NOT_YET_SUPPORTED_CODE,
  'JOB_OWNERSHIP_UNVERIFIED',
  'LIEPIN_JOB_OWNERSHIP_UNVERIFIED',
  'LIEPIN_JOB_TYPE_UNSUPPORTED',
  'JOB_CREATE_SCOPE_UNVERIFIED',
  'LIEPIN_JOB_HUNTER_EDITOR_REQUIRED'
])

export interface NormalizedLiveJobDescription {
  platform: PlatformId | null
  accountId: string | null
  jobId: string | null
  title: string | null
  city: string | null
  salaryText: string | null
  educationText: string | null
  experienceText: string | null
  department: string | null
  tags: string[]
  descriptionText: string | null
  descriptionAvailable: boolean
  unavailableCode: string | null
  unavailableReason: string | null
  source: 'channel_live' | 'beisen_fallback'
  sourceCommand: string | null
  cached: boolean
  fetchedAt: string
  expiresAt: string | null
  contentHash: string | null
  refreshCooldownRemainingSec?: number
}

interface PersistedJdCacheEntry {
  cacheKey: string
  record: NormalizedLiveJobDescription
  fetchedAtMs: number
  expiresAtMs: number
  negative: boolean
}

interface PersistedJdCacheFile {
  version: 1
  updatedAt: string
  entries: Record<string, PersistedJdCacheEntry>
}

export interface LiveJobDescriptionServiceOptions {
  configStore: ConfigStore
  cliRunner?: NodeCliRunner
  coordinator?: ChannelSessionCoordinator
  jobPromptStore?: JobPromptStore
  beisenService?: BeisenWorkflowService
  now?: () => number
  cacheFilePath?: string
  bossZhilianTtlMs?: number
  liepinTtlMs?: number
  negativeTtlMs?: number
  refreshCooldownMs?: number
  interactiveQueueGraceMs?: number
  bossZhilianTimeoutMs?: number
  liepinTimeoutMs?: number
}

export interface GetSingleJobDescriptionParams {
  platform: PlatformId
  accountId?: string | null
  jobId: string
  jobTitle?: string | null
  fallbackCity?: string | null
  refresh?: boolean
  interactiveSoftWait?: boolean
  slot?: ResolvedChannelAccountSlot | null
}

export interface ResolveLiveJdForGenerateParams {
  jobTitle: string
  jobId?: string | null
  platform?: JobPromptPlatform | null
  accountId?: string | null
  refreshLiveJd?: boolean
}

export interface ResolveLiveJdForGenerateResult {
  jd: NormalizedLiveJobDescription | null
  jdSource: LiveJobDescriptionSourceSummary
}

export interface ExistingJobPromptSummary {
  hasPrompt: boolean
  jobKey?: string | null
  calibrationStatus?: string | null
  version?: number | null
  promptCharCount?: number
  updatedAt?: string | null
}

function asRec(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function readStr(obj: Record<string, unknown> | null | undefined, keys: readonly string[]): string | null {
  if (!obj) return null
  for (const key of keys) {
    const val = obj[key]
    if (typeof val === 'string' && val.trim()) return val.trim()
    if (typeof val === 'number' && Number.isFinite(val)) return String(val)
  }
  return null
}

function readFiniteNum(obj: Record<string, unknown> | null | undefined, keys: readonly string[]): number | null {
  if (!obj) return null
  for (const key of keys) {
    const val = obj[key]
    if (typeof val === 'number' && Number.isFinite(val)) return val
    if (typeof val === 'string' && val.trim() !== '') {
      const parsed = Number(val.trim())
      if (Number.isFinite(parsed)) return parsed
    }
  }
  return null
}

export function platformLabelZh(platform: PlatformId | null | undefined): string {
  switch (platform) {
    case 'boss':
      return 'BOSS直聘'
    case 'zhilian':
      return '智联招聘'
    case 'liepin':
      return '猎聘'
    case '51job':
      return '前程无忧'
    default:
      return '招聘渠道'
  }
}

export function normalizeJdTitleKey(title: string | null | undefined): string {
  return String(title ?? '')
    .trim()
    .replace(/\s+/g, ' ')
    .toLowerCase()
}

export function normalizeJdAccountScope(accountId?: string | null): string {
  const clean = typeof accountId === 'string' ? accountId.trim() : ''
  return clean || DEFAULT_ACCOUNT_SLOT_ID
}

export function buildJdCacheKey(platform: PlatformId, accountId: string | null | undefined, jobId: string): string {
  return `${platform}:${normalizeJdAccountScope(accountId)}:${jobId.trim()}`
}

function stripControlChars(input: string): string {
  let out = ''
  for (let i = 0; i < input.length; i += 1) {
    const code = input.charCodeAt(i)
    const isForbiddenControl =
      (code >= 0 && code <= 8) ||
      code === 11 ||
      code === 12 ||
      (code >= 14 && code <= 31) ||
      code === 127
    out += isForbiddenControl ? ' ' : input[i]
  }
  return out
}

export function sanitizeLiveJdText(raw: string | null | undefined, maxChars = MAX_JD_DESCRIPTION_CHARS): string | null {
  if (typeof raw !== 'string') return null
  let text = stripControlChars(
    raw
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<\/(?:p|div|li|tr|h[1-6])>/gi, '\n')
      .replace(/<li\b[^>]*>/gi, '- ')
      .replace(/<[^>]+>/g, '')
      .replace(/&nbsp;/gi, ' ')
      .replace(/&amp;/gi, '&')
      .replace(/&lt;/gi, '<')
      .replace(/&gt;/gi, '>')
      .replace(/&quot;/gi, '"')
      .replace(/&#39;/gi, "'")
      .replace(/\r\n?/g, '\n')
      .replace(/(?<!\d)(?:\+?86[- ]?)?1[3-9]\d{9}(?!\d)/g, '[已脱敏号码]')
      .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[已脱敏邮箱]')
      .replace(/https?:\/\/[^\s"'<>]+/gi, '[已脱敏链接]')
  )

  const lines = text
    .split('\n')
    .map((line) => line.replace(/[ \t]+/g, ' ').trim())
    .filter((line, idx, arr) => line.length > 0 || (idx > 0 && arr[idx - 1] !== ''))

  text = lines.join('\n').trim()
  if (!text) return null
  if (text.length > maxChars) {
    return `${text.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`
  }
  return text
}

export function translateBossDegreeCode(raw: unknown): string | null {
  const key = raw === null || raw === undefined ? '' : String(raw).trim()
  if (!key) return null
  return BOSS_DEGREE_LABELS[key] ?? (/[a-zA-Z\u4e00-\u9fa5]/.test(key) ? key : null)
}

export function translateBossExperienceCode(raw: unknown): string | null {
  const key = raw === null || raw === undefined ? '' : String(raw).trim()
  if (!key) return null
  return BOSS_EXPERIENCE_LABELS[key] ?? (/[a-zA-Z\u4e00-\u9fa5]/.test(key) ? key : null)
}

export function translateZhilianEducationCode(raw: unknown): string | null {
  const key = raw === null || raw === undefined ? '' : String(raw).trim()
  if (!key) return null
  return ZHILIAN_EDUCATION_LABELS[key] ?? (/[a-zA-Z\u4e00-\u9fa5]/.test(key) ? key : null)
}

export function translateZhilianWorkAgeCode(raw: unknown): string | null {
  const key = raw === null || raw === undefined ? '' : String(raw).trim()
  if (!key) return null
  return ZHILIAN_WORK_AGE_LABELS[key] ?? (/[a-zA-Z\u4e00-\u9fa5]/.test(key) ? key : null)
}

export function translateLiepinEducationCode(
  raw: unknown,
  choices?: unknown
): string | null {
  const key = raw === null || raw === undefined ? '' : String(raw).trim()
  if (!key) return null
  if (Array.isArray(choices)) {
    for (const entry of choices) {
      const rec = asRec(entry)
      if (!rec) continue
      const val = readStr(rec, ['value', 'code'])
      const label = readStr(rec, ['label', 'name'])
      if (val === key && label) return label
    }
  }
  return LIEPIN_EDUCATION_LABELS[key] ?? (/[a-zA-Z\u4e00-\u9fa5]/.test(key) ? key : null)
}

function formatMonthlySalaryRange(
  low: number | null,
  high: number | null,
  months: number | null,
  unit: 'k' | 'yuan'
): string | null {
  if (low === null && high === null) return null
  const fmt = (n: number): string => {
    if (unit === 'k') return `${Number(n.toFixed(1))}K`
    if (n >= 1000) {
      const k = n / 1000
      return Number.isInteger(k) ? `${k}K` : `${k.toFixed(1)}K`
    }
    return `${n}元`
  }
  let range = ''
  if (low !== null && high !== null && low > 0 && high > 0) {
    range = `${fmt(low)}-${fmt(high)}`
  } else if (low !== null && low > 0) {
    range = `${fmt(low)}以上`
  } else if (high !== null && high > 0) {
    range = `${fmt(high)}以下`
  } else {
    return null
  }
  if (months !== null && months > 0 && months !== 12) {
    return `${range}·${months}薪`
  }
  return range
}

function computeContentHash(text: string | null): string | null {
  if (!text) return null
  return createHash('sha256').update(text).digest('hex').slice(0, 16)
}

function extractStringTags(raw: unknown): string[] {
  if (Array.isArray(raw)) {
    return raw
      .map((item) => (typeof item === 'string' ? item.trim() : ''))
      .filter((s) => s.length > 0 && s.length <= 40)
      .slice(0, 12)
  }
  if (typeof raw === 'string' && raw.trim()) {
    return raw
      .split(/[,，、;；]/)
      .map((s) => s.trim())
      .filter((s) => s.length > 0 && s.length <= 40)
      .slice(0, 12)
  }
  return []
}

export function parseBossJobDescriptionPayload(
  rawData: unknown,
  meta: {
    accountId: string
    jobId: string
    fallbackTitle?: string | null
    fallbackCity?: string | null
    fetchedAt: string
  }
): NormalizedLiveJobDescription {
  const root = asRec(rawData)
  const innerData = asRec(root?.data) ?? root
  const descObj =
    asRec(innerData?.description) ??
    asRec(innerData?.preview) ??
    asRec(root?.description) ??
    innerData

  const title =
    readStr(descObj, ['title', 'jobName', 'positionName']) ??
    readStr(innerData, ['title', 'jobName']) ??
    meta.fallbackTitle ??
    null
  const descriptionText = sanitizeLiveJdText(
    readStr(descObj, ['description', 'postDescription', 'jobDescription', 'detail'])
  )
  const lowSalary = readFiniteNum(descObj, ['lowSalary', 'salaryLow'])
  const highSalary = readFiniteNum(descObj, ['highSalary', 'salaryHigh'])
  const salaryMonth = readFiniteNum(descObj, ['salaryMonth'])
  const salaryUnit: 'k' | 'yuan' =
    (lowSalary !== null && lowSalary >= 1000) || (highSalary !== null && highSalary >= 1000)
      ? 'yuan'
      : 'k'
  const salaryText =
    readStr(descObj, ['salaryDesc', 'salaryText']) ??
    formatMonthlySalaryRange(lowSalary, highSalary, salaryMonth, salaryUnit)
  const educationText =
    readStr(descObj, ['degreeName', 'educationName']) ??
    translateBossDegreeCode(descObj?.degree)
  const experienceText =
    readStr(descObj, ['experienceName']) ??
    translateBossExperienceCode(descObj?.experience)
  const city =
    readStr(descObj, ['city', 'cityName', 'workCity', 'locationName']) ??
    meta.fallbackCity ??
    null
  const department = readStr(descObj, ['department', 'deptName'])

  const available = Boolean(descriptionText && descriptionText.length >= 10)
  return {
    platform: 'boss',
    accountId: meta.accountId,
    jobId: meta.jobId,
    title,
    city,
    salaryText,
    educationText,
    experienceText,
    department,
    tags: extractStringTags(descObj?.tags ?? descObj?.skillTags),
    descriptionText,
    descriptionAvailable: available,
    unavailableCode: available ? null : 'JD_DESCRIPTION_EMPTY',
    unavailableReason: available ? null : 'BOSS直聘单岗详情未返回有效 JD 正文内容。',
    source: 'channel_live',
    sourceCommand: 'recruit-boss job description',
    cached: false,
    fetchedAt: meta.fetchedAt,
    expiresAt: null,
    contentHash: computeContentHash(descriptionText)
  }
}

export function parseZhilianJobDescriptionPayload(
  rawData: unknown,
  meta: {
    accountId: string
    jobId: string
    fallbackTitle?: string | null
    fallbackCity?: string | null
    fetchedAt: string
  }
): NormalizedLiveJobDescription {
  const root = asRec(rawData)
  const resp = asRec(root?.response)
  const respData = asRec(resp?.data)
  const innerData = asRec(root?.data)
  const payload = respData ?? asRec(innerData?.response)?.data ?? innerData ?? root
  const payloadObj = asRec(payload)
  const compoundJob = asRec(payloadObj?.compoundJob) ?? payloadObj

  const title =
    readStr(compoundJob, ['jobTitle', 'title', 'jobName']) ??
    meta.fallbackTitle ??
    null
  const rawDesc =
    readStr(payloadObj, ['detail', 'jobDescription', 'description']) ??
    readStr(compoundJob, ['jobDescription', 'detail', 'description'])
  const descriptionText = sanitizeLiveJdText(rawDesc)

  const minSalary = readFiniteNum(compoundJob, ['minSalary'])
  const maxSalary = readFiniteNum(compoundJob, ['maxSalary'])
  const salaryMonths = readFiniteNum(compoundJob, ['salaryMonths'])
  const salaryText =
    readStr(compoundJob, ['salaryDesc', 'salary']) ??
    formatMonthlySalaryRange(minSalary, maxSalary, salaryMonths, 'yuan')

  const educationText =
    readStr(compoundJob, ['educationName', 'educationLabel']) ??
    translateZhilianEducationCode(compoundJob?.education)
  const experienceText =
    readStr(compoundJob, ['workAgeName', 'minYearsName', 'experienceName']) ??
    translateZhilianWorkAgeCode(compoundJob?.minYears ?? compoundJob?.workAge)

  let city: string | null = null
  const addresses = payloadObj?.addressList ?? compoundJob?.addressList
  if (Array.isArray(addresses)) {
    const cityParts: string[] = []
    for (const addr of addresses) {
      const a = asRec(addr)
      const label = readStr(a, ['cityName', 'workCityName', 'allAddress', 'jobAddress', 'address'])
      if (label && !cityParts.includes(label)) cityParts.push(label)
      if (cityParts.length >= 2) break
    }
    if (cityParts.length > 0) city = cityParts.join(' / ')
  }
  city = city ?? readStr(compoundJob, ['cityName', 'workCityName']) ?? meta.fallbackCity ?? null

  const department = readStr(compoundJob, ['department', 'deptName', 'orgName'])
  const tags = extractStringTags(compoundJob?.skillTags ?? compoundJob?.welfareTags)
  const available = Boolean(descriptionText && descriptionText.length >= 10)
  return {
    platform: 'zhilian',
    accountId: meta.accountId,
    jobId: meta.jobId,
    title,
    city,
    salaryText,
    educationText,
    experienceText,
    department,
    tags,
    descriptionText,
    descriptionAvailable: available,
    unavailableCode: available ? null : 'JD_DESCRIPTION_EMPTY',
    unavailableReason: available ? null : '智联招聘单岗详情未返回有效 JD 正文内容。',
    source: 'channel_live',
    sourceCommand: 'recruit-zhilian job detail',
    cached: false,
    fetchedAt: meta.fetchedAt,
    expiresAt: null,
    contentHash: computeContentHash(descriptionText)
  }
}

export function parseLiepinJobDescriptionPayload(
  rawData: unknown,
  meta: {
    accountId: string
    jobId: string
    fallbackTitle?: string | null
    fallbackCity?: string | null
    fetchedAt: string
  }
): NormalizedLiveJobDescription {
  const root = asRec(rawData)
  const inner = asRec(root?.data) ?? root
  const sourceForm =
    asRec(inner?.sourceForm) ??
    asRec(inner?.form) ??
    asRec(root?.sourceForm) ??
    asRec(root?.form) ??
    inner
  const choices = asRec(inner?.choices) ?? asRec(root?.choices)

  const title =
    readStr(sourceForm, ['ejobTitle', 'title', 'jobTitle']) ??
    meta.fallbackTitle ??
    null
  const descriptionText = sanitizeLiveJdText(
    readStr(sourceForm, ['detailDutyQualify', 'jobDescription', 'description'])
  )

  let salaryText: string | null = null
  const monthly = sourceForm?.ejobMonthlysalary
  if (Array.isArray(monthly)) {
    const low = typeof monthly[0] === 'number' && Number.isFinite(monthly[0]) ? monthly[0] : null
    const high = typeof monthly[1] === 'number' && Number.isFinite(monthly[1]) ? monthly[1] : null
    const months = typeof monthly[2] === 'number' && Number.isFinite(monthly[2]) ? monthly[2] : null
    salaryText = formatMonthlySalaryRange(low, high, months, 'k')
  }

  let educationText = translateLiepinEducationCode(
    sourceForm?.detailEdulevel,
    choices?.educationLevels
  )
  if (educationText && sourceForm?.detailEdulevelTz === true && !educationText.includes('统招')) {
    educationText = `${educationText}（统招）`
  }

  let experienceText: string | null = null
  const yearLow = readFiniteNum(sourceForm, ['workYearLow', 'detailWorkyearlow'])
  const yearHigh = readFiniteNum(sourceForm, ['workYearHigh', 'detailWorkyearhigh'])
  if (yearLow !== null || yearHigh !== null) {
    if ((yearLow ?? 0) <= 0 && (yearHigh ?? 0) <= 0) {
      experienceText = '经验不限'
    } else if (yearLow !== null && yearHigh !== null && yearHigh > 0) {
      experienceText = `${yearLow}-${yearHigh}年`
    } else if (yearLow !== null && yearLow > 0) {
      experienceText = `${yearLow}年以上`
    } else if (yearHigh !== null && yearHigh > 0) {
      experienceText = `${yearHigh}年以内`
    }
  }

  let city: string | null = null
  if (Array.isArray(sourceForm?.jobAddresses)) {
    const places: string[] = []
    for (const addr of sourceForm.jobAddresses) {
      const a = asRec(addr)
      const dqName = readStr(a, ['dqName'])
      const detailAddr = readStr(a, ['ejobAddress'])
      const combined = dqName && detailAddr && !detailAddr.includes(dqName)
        ? `${dqName}（${detailAddr.slice(0, 30)}）`
        : dqName ?? detailAddr
      if (combined && !places.includes(combined)) places.push(combined)
      if (places.length >= 2) break
    }
    if (places.length > 0) city = places.join(' / ')
  }
  city = city ?? meta.fallbackCity ?? null

  const department = readStr(sourceForm, ['detailDept', 'department'])
  const tags = extractStringTags(sourceForm?.detailTags)
  const available = Boolean(descriptionText && descriptionText.length >= 10)
  return {
    platform: 'liepin',
    accountId: meta.accountId,
    jobId: meta.jobId,
    title,
    city,
    salaryText,
    educationText,
    experienceText,
    department,
    tags,
    descriptionText,
    descriptionAvailable: available,
    unavailableCode: available ? null : 'JD_DESCRIPTION_EMPTY',
    unavailableReason: available ? null : '猎聘单岗模板未返回有效 JD 正文内容。',
    source: 'channel_live',
    sourceCommand: 'recruit-liepin job template',
    cached: false,
    fetchedAt: meta.fetchedAt,
    expiresAt: null,
    contentHash: computeContentHash(descriptionText)
  }
}

export function formatLiveJdForPrompt(jd: NormalizedLiveJobDescription): string {
  const lines: string[] = []
  const sourceLabel =
    jd.source === 'beisen_fallback'
      ? '北森在招职位'
      : `${platformLabelZh(jd.platform)}在招岗位`
  lines.push(`来源：${sourceLabel}${jd.jobId ? `（ID: ${jd.jobId}）` : ''}`)
  if (jd.title) lines.push(`职位名称：${jd.title}`)
  const metaParts = [
    jd.city ? `工作地点：${jd.city}` : '',
    jd.salaryText ? `薪资范围：${jd.salaryText}` : '',
    jd.educationText ? `学历要求：${jd.educationText}` : '',
    jd.experienceText ? `经验要求：${jd.experienceText}` : '',
    jd.department ? `所属部门：${jd.department}` : ''
  ].filter(Boolean)
  if (metaParts.length > 0) {
    lines.push(metaParts.join(' | '))
  }
  if (jd.tags.length > 0) {
    lines.push(`岗位标签：${jd.tags.join('、')}`)
  }
  if (jd.descriptionText) {
    lines.push('岗位职责与任职要求原文：', jd.descriptionText)
  }
  return lines.join('\n')
}

export function buildCompactSingleJobDescriptionPayload(
  jd: NormalizedLiveJobDescription,
  existingPrompt?: ExistingJobPromptSummary | null,
  maxBytes = MAX_SINGLE_JOB_TOOL_BYTES
): Record<string, unknown> {
  const makePayload = (descText: string | null, truncated: boolean): Record<string, unknown> => ({
    mode: 'single_job_description',
    platform: jd.platform,
    accountId: jd.accountId,
    jobId: jd.jobId,
    title: jd.title,
    ...(jd.city ? { city: jd.city } : {}),
    ...(jd.salaryText ? { salaryText: jd.salaryText } : {}),
    ...(jd.educationText ? { educationText: jd.educationText } : {}),
    ...(jd.experienceText ? { experienceText: jd.experienceText } : {}),
    ...(jd.department ? { department: jd.department } : {}),
    ...(jd.tags.length > 0 ? { tags: jd.tags.slice(0, 8) } : {}),
    descriptionAvailable: jd.descriptionAvailable,
    ...(jd.unavailableCode ? { unavailableCode: jd.unavailableCode } : {}),
    ...(jd.unavailableReason ? { unavailableReason: jd.unavailableReason } : {}),
    source: jd.source,
    cached: jd.cached,
    fetchedAt: jd.fetchedAt,
    ...(jd.refreshCooldownRemainingSec !== undefined
      ? { refreshCooldownRemainingSec: jd.refreshCooldownRemainingSec }
      : {}),
    descriptionText: descText,
    ...(truncated ? { descriptionTruncated: true } : {}),
    ...(existingPrompt
      ? {
          calibrationPrompt: {
            hasPrompt: existingPrompt.hasPrompt,
            ...(existingPrompt.jobKey ? { jobKey: existingPrompt.jobKey } : {}),
            ...(existingPrompt.calibrationStatus
              ? { calibrationStatus: existingPrompt.calibrationStatus }
              : {}),
            ...(typeof existingPrompt.version === 'number'
              ? { version: existingPrompt.version }
              : {}),
            ...(typeof existingPrompt.promptCharCount === 'number'
              ? { promptCharCount: existingPrompt.promptCharCount }
              : {})
          }
        }
      : {})
  })

  let desc = jd.descriptionText
  let truncated = false
  let payload = makePayload(desc, truncated)
  let byteLen = Buffer.byteLength(JSON.stringify(payload), 'utf8')
  if (byteLen <= maxBytes || !desc) {
    return payload
  }

  // Dynamically trim descriptionText so the final UTF-8 JSON stays strictly <= maxBytes
  let lo = 0
  let hi = desc.length
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2)
    const candidate = `${desc.slice(0, mid).trimEnd()}…`
    const size = Buffer.byteLength(JSON.stringify(makePayload(candidate, true)), 'utf8')
    if (size <= maxBytes) {
      lo = mid
    } else {
      hi = mid - 1
    }
  }
  desc = lo > 0 ? `${desc.slice(0, lo).trimEnd()}…` : ''
  truncated = true
  payload = makePayload(desc, truncated)
  byteLen = Buffer.byteLength(JSON.stringify(payload), 'utf8')
  if (byteLen > maxBytes) {
    return makePayload('', true)
  }
  return payload
}

function classifySingleJobFailure(
  platform: PlatformId,
  res: CliExecutionResult<unknown>
): { code: string; reason: string; deterministic: boolean } {
  const code = (res.errorCode || res.signal?.code || 'LIVE_JD_FETCH_FAILED').trim().toUpperCase()
  const rawMsg = (res.errorMessage || res.signal?.chineseReason || '').trim()

  if (
    platform === 'liepin' &&
    (code === 'JOB_OWNERSHIP_UNVERIFIED' || code === 'LIEPIN_JOB_OWNERSHIP_UNVERIFIED')
  ) {
    return {
      code,
      reason: '该猎聘职位属于同事共享岗位（非当前登录账号自建），猎聘只读模板接口暂不支持读取共享岗 JD 正文；可补充核心要求后直接起草或改由原建岗账号读取。',
      deterministic: true
    }
  }
  if (
    platform === 'liepin' &&
    (code === 'LIEPIN_JOB_TYPE_UNSUPPORTED' ||
      code === 'JOB_CREATE_SCOPE_UNVERIFIED' ||
      code === 'LIEPIN_JOB_HUNTER_EDITOR_REQUIRED')
  ) {
    return {
      code,
      reason: '该猎聘职位不是普通社招岗位，猎聘只读模板接口暂不支持直接拉取其 JD 正文；可补充核心要求后直接起草。',
      deterministic: true
    }
  }
  if (res.category === 'auth_required' || res.signal?.isAuthLost) {
    return {
      code: 'AUTH_REQUIRED',
      reason: `${platformLabelZh(platform)}当前登录态已失效，暂无法在线拉取在招 JD；请重新扫码登录后重试。`,
      deterministic: false
    }
  }
  if (res.category === 'risk_blocked' || res.signal?.isRiskBlocked) {
    return {
      code: 'RISK_BLOCKED',
      reason: `${platformLabelZh(platform)}当前处于风控或验证保护状态，已跳过在线拉取 JD（未触碰账号锁）。`,
      deterministic: false
    }
  }
  if (code.includes('TIMEOUT') || /timeout|timed\s*out/i.test(rawMsg)) {
    return {
      code: 'LIVE_JD_TIMEOUT',
      reason: `拉取${platformLabelZh(platform)}单岗 JD 超时，已仅跳过该岗读取并保留账号正常运行。`,
      deterministic: false
    }
  }
  return {
    code,
    reason: rawMsg
      ? `拉取${platformLabelZh(platform)}单岗 JD 失败（${rawMsg.slice(0, 120)}），已跳过单岗读取且不影响其他岗位。`
      : `暂未能从${platformLabelZh(platform)}拉取该岗位 JD 正文，已安全跳过。`,
    deterministic: DETERMINISTIC_UNAVAILABLE_CODES.has(code)
  }
}

function extractBeisenJobRows(data: unknown): Array<Record<string, unknown>> {
  if (Array.isArray(data)) {
    return data.filter((item): item is Record<string, unknown> => asRec(item) !== null)
  }
  const obj = asRec(data)
  if (!obj) return []
  for (const key of ['data', 'items', 'list', 'jobs', 'jobList', 'records', 'rows'] as const) {
    const cand = obj[key]
    if (Array.isArray(cand)) {
      return cand.filter((item): item is Record<string, unknown> => asRec(item) !== null)
    }
    const nested = asRec(cand)
    if (nested) {
      for (const innerKey of ['data', 'items', 'list', 'jobs', 'records'] as const) {
        if (Array.isArray(nested[innerKey])) {
          return (nested[innerKey] as unknown[]).filter(
            (item): item is Record<string, unknown> => asRec(item) !== null
          )
        }
      }
    }
  }
  return []
}

function formatAsiaShanghaiDateTime(tsMs: number): string {
  const shifted = new Date(tsMs + 8 * 60 * 60 * 1000)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${shifted.getUTCFullYear()}-${pad(shifted.getUTCMonth() + 1)}-${pad(shifted.getUTCDate())}T${pad(shifted.getUTCHours())}:${pad(shifted.getUTCMinutes())}:${pad(shifted.getUTCSeconds())}`
}

async function atomicWriteJson0600(filePath: string, data: unknown): Promise<void> {
  const dir = path.dirname(filePath)
  await fs.mkdir(dir, { recursive: true, mode: 0o700 })
  if (process.platform !== 'win32') {
    await fs.chmod(dir, 0o700).catch(() => undefined)
  }
  const tmpPath = `${filePath}.tmp-${randomUUID()}`
  const body = `${JSON.stringify(data, null, 2)}\n`
  const handle = await fs.open(tmpPath, 'wx', 0o600)
  try {
    await handle.writeFile(body, 'utf8')
    await handle.sync()
  } finally {
    await handle.close()
  }
  await fs.rename(tmpPath, filePath)
  if (process.platform !== 'win32') {
    await fs.chmod(filePath, 0o600).catch(() => undefined)
  }
}

export class LiveJobDescriptionService {
  private readonly configStore: ConfigStore
  private readonly cliRunner?: NodeCliRunner
  private readonly coordinator?: ChannelSessionCoordinator
  private readonly jobPromptStore?: JobPromptStore
  private readonly beisenService?: BeisenWorkflowService
  private readonly now: () => number
  private readonly explicitCacheFilePath?: string
  private readonly bossZhilianTtlMs: number
  private readonly liepinTtlMs: number
  private readonly negativeTtlMs: number
  private readonly refreshCooldownMs: number
  private readonly interactiveQueueGraceMs: number
  private readonly bossZhilianTimeoutMs: number
  private readonly liepinTimeoutMs: number

  private cacheLoaded = false
  private readonly cacheEntries = new Map<string, PersistedJdCacheEntry>()
  private readonly inFlight = new Map<string, Promise<NormalizedLiveJobDescription>>()
  private writeQueue: Promise<void> = Promise.resolve()

  private beisenJobsMemoryCache: {
    fetchedAtMs: number
    rows: Array<Record<string, unknown>>
  } | null = null

  constructor(options: LiveJobDescriptionServiceOptions) {
    this.configStore = options.configStore
    this.cliRunner = options.cliRunner
    this.coordinator = options.coordinator
    this.jobPromptStore = options.jobPromptStore
    this.beisenService = options.beisenService
    this.now = options.now ?? (() => Date.now())
    this.explicitCacheFilePath = options.cacheFilePath
    this.bossZhilianTtlMs = options.bossZhilianTtlMs ?? BOSS_ZHILIAN_JD_CACHE_TTL_MS
    this.liepinTtlMs = options.liepinTtlMs ?? LIEPIN_JD_CACHE_TTL_MS
    this.negativeTtlMs = options.negativeTtlMs ?? NEGATIVE_JD_CACHE_TTL_MS
    this.refreshCooldownMs = options.refreshCooldownMs ?? REFRESH_COOLDOWN_MS
    this.interactiveQueueGraceMs = options.interactiveQueueGraceMs ?? 8_000
    this.bossZhilianTimeoutMs = options.bossZhilianTimeoutMs ?? 20_000
    this.liepinTimeoutMs = options.liepinTimeoutMs ?? 45_000
  }

  getCacheFilePath(): string {
    return (
      this.explicitCacheFilePath ??
      path.join(this.configStore.getWorkbenchDir(), 'cache', 'live-job-descriptions.json')
    )
  }

  private async ensureCacheLoaded(): Promise<void> {
    if (this.cacheLoaded) return
    this.cacheLoaded = true
    try {
      const raw = await fs.readFile(this.getCacheFilePath(), 'utf8')
      const parsed = JSON.parse(raw) as Partial<PersistedJdCacheFile>
      if (parsed && parsed.entries && typeof parsed.entries === 'object') {
        for (const [key, entry] of Object.entries(parsed.entries)) {
          if (
            entry &&
            typeof entry === 'object' &&
            entry.record &&
            typeof entry.fetchedAtMs === 'number' &&
            typeof entry.expiresAtMs === 'number'
          ) {
            this.cacheEntries.set(key, entry)
          }
        }
      }
    } catch {
      // Missing or corrupted cache starts empty safely
    }
  }

  private persistCache(): Promise<void> {
    const filePath = this.getCacheFilePath()
    const nowMs = this.now()
    const payload: PersistedJdCacheFile = {
      version: 1,
      updatedAt: new Date(nowMs).toISOString(),
      entries: {}
    }
    for (const [key, entry] of this.cacheEntries.entries()) {
      if (entry.expiresAtMs > nowMs) {
        payload.entries[key] = entry
      }
    }
    const next = this.writeQueue.then(
      () => atomicWriteJson0600(filePath, payload).catch(() => undefined),
      () => atomicWriteJson0600(filePath, payload).catch(() => undefined)
    )
    this.writeQueue = next
    return next
  }

  private ttlForPlatform(platform: PlatformId): number {
    return platform === 'liepin' ? this.liepinTtlMs : this.bossZhilianTtlMs
  }

  private getFreshEntrySync(cacheKey: string): PersistedJdCacheEntry | null {
    const entry = this.cacheEntries.get(cacheKey)
    if (!entry) return null
    if (this.now() >= entry.expiresAtMs) {
      return null
    }
    return entry
  }

  private isSlotHealthyForLiveRead(platform: PlatformId, accountId: string): {
    ready: boolean
    code: string | null
    reason: string | null
  } {
    const disabled = this.configStore.getDisabledPlatformsSync()
    if (disabled.includes(platform)) {
      return {
        ready: false,
        code: 'PLATFORM_DISABLED_ON_DEVICE',
        reason: `${platformLabelZh(platform)}在本机已禁用，已跳过在线拉取 JD。`
      }
    }
    if (!this.coordinator) {
      return { ready: true, code: null, reason: null }
    }
    const status = this.coordinator.getStatus(platform, accountId)
    const readiness = computeSlotAiReadiness({
      state: status.state,
      lockMode: status.lockMode,
      interventionCode: status.interventionCode,
      interventionReason: status.interventionReason,
      workspaceWarning: status.workspaceWarning
    })
    if (!readiness.aiCanExecute) {
      return {
        ready: false,
        code: readiness.blockedReason ?? 'SLOT_NOT_READY',
        reason: readiness.stateMeaning
      }
    }
    return { ready: true, code: null, reason: null }
  }

  private async resolveAccountSlot(
    platform: PlatformId,
    accountId: string,
    provided?: ResolvedChannelAccountSlot | null
  ): Promise<ResolvedChannelAccountSlot | null> {
    if (provided) return provided
    try {
      const slots = await this.configStore.listPlatformAccountSlots(platform)
      const norm = normalizeJdAccountScope(accountId)
      return slots.find((s) => normalizeJdAccountScope(s.accountId) === norm) ?? slots[0] ?? null
    } catch {
      return null
    }
  }

  async getSingleJobDescription(
    params: GetSingleJobDescriptionParams
  ): Promise<NormalizedLiveJobDescription> {
    const cleanJobId = params.jobId.trim()
    const accountId = normalizeJdAccountScope(params.accountId)
    const nowMs = this.now()
    const fetchedAtIso = new Date(nowMs).toISOString()

    if (!cleanJobId) {
      return {
        platform: params.platform,
        accountId,
        jobId: null,
        title: params.jobTitle?.trim() || null,
        city: params.fallbackCity?.trim() || null,
        salaryText: null,
        educationText: null,
        experienceText: null,
        department: null,
        tags: [],
        descriptionText: null,
        descriptionAvailable: false,
        unavailableCode: JOB_ID_REQUIRED_FOR_DESCRIPTION_CODE,
        unavailableReason: '必须提供单个在招岗位 jobId 才能拉取 JD 正文（严禁批量扫描全部在招岗）。',
        source: 'channel_live',
        sourceCommand: null,
        cached: false,
        fetchedAt: fetchedAtIso,
        expiresAt: null,
        contentHash: null
      }
    }

    await this.ensureCacheLoaded()
    const cacheKey = buildJdCacheKey(params.platform, accountId, cleanJobId)
    const existing = this.cacheEntries.get(cacheKey)

    // 51job Phase 1: deterministic structured degradation with zero network calls
    if (params.platform === '51job') {
      if (existing && nowMs < existing.expiresAtMs) {
        return { ...existing.record, cached: true }
      }
      const negativeRecord: NormalizedLiveJobDescription = {
        platform: '51job',
        accountId,
        jobId: cleanJobId,
        title: params.jobTitle?.trim() || null,
        city: params.fallbackCity?.trim() || null,
        salaryText: null,
        educationText: null,
        experienceText: null,
        department: null,
        tags: [],
        descriptionText: null,
        descriptionAvailable: false,
        unavailableCode: PLATFORM_JD_TEXT_NOT_YET_SUPPORTED_CODE,
        unavailableReason:
          '前程无忧当前只读详情接口暂未透出 JD 正文字段（Phase 2 将通过双仓联动补齐）；建议补充岗位核心要点后起草，或从其他已发布渠道读取。',
        source: 'channel_live',
        sourceCommand: null,
        cached: false,
        fetchedAt: fetchedAtIso,
        expiresAt: new Date(nowMs + this.negativeTtlMs).toISOString(),
        contentHash: null
      }
      this.cacheEntries.set(cacheKey, {
        cacheKey,
        record: negativeRecord,
        fetchedAtMs: nowMs,
        expiresAtMs: nowMs + this.negativeTtlMs,
        negative: true
      })
      await this.persistCache()
      return negativeRecord
    }

    // Cache hit & refresh cooldown protection
    if (existing && nowMs < existing.expiresAtMs) {
      if (!params.refresh) {
        return { ...existing.record, cached: true }
      }
      const elapsedSinceFetch = nowMs - existing.fetchedAtMs
      if (elapsedSinceFetch < this.refreshCooldownMs) {
        const remainingSec = Math.max(1, Math.ceil((this.refreshCooldownMs - elapsedSinceFetch) / 1000))
        return {
          ...existing.record,
          cached: true,
          refreshCooldownRemainingSec: remainingSec
        }
      }
    }

    // Single-Flight deduplication for concurrent callers on the same (platform, accountId, jobId)
    const activePromise = this.inFlight.get(cacheKey)
    if (activePromise) {
      return activePromise
    }

    const workPromise = this.fetchSingleJobDescriptionUncached({
      ...params,
      accountId,
      jobId: cleanJobId,
      cacheKey
    })
    this.inFlight.set(cacheKey, workPromise)
    try {
      return await workPromise
    } finally {
      if (this.inFlight.get(cacheKey) === workPromise) {
        this.inFlight.delete(cacheKey)
      }
    }
  }

  private async fetchSingleJobDescriptionUncached(
    params: GetSingleJobDescriptionParams & { accountId: string; jobId: string; cacheKey: string }
  ): Promise<NormalizedLiveJobDescription> {
    const { platform, accountId, jobId, cacheKey } = params
    const nowMs = this.now()
    const fetchedAtIso = new Date(nowMs).toISOString()

    const buildUnavailable = (
      code: string,
      reason: string,
      cacheNegative = false
    ): NormalizedLiveJobDescription => {
      const expiresAtIso = cacheNegative ? new Date(nowMs + this.negativeTtlMs).toISOString() : null
      const record: NormalizedLiveJobDescription = {
        platform,
        accountId,
        jobId,
        title: params.jobTitle?.trim() || null,
        city: params.fallbackCity?.trim() || null,
        salaryText: null,
        educationText: null,
        experienceText: null,
        department: null,
        tags: [],
        descriptionText: null,
        descriptionAvailable: false,
        unavailableCode: code,
        unavailableReason: reason,
        source: 'channel_live',
        sourceCommand: null,
        cached: false,
        fetchedAt: fetchedAtIso,
        expiresAt: expiresAtIso,
        contentHash: null
      }
      if (cacheNegative) {
        this.cacheEntries.set(cacheKey, {
          cacheKey,
          record,
          fetchedAtMs: nowMs,
          expiresAtMs: nowMs + this.negativeTtlMs,
          negative: true
        })
      }
      return record
    }

    // Health gate BEFORE any CLI execution
    const health = this.isSlotHealthyForLiveRead(platform, accountId)
    if (!health.ready) {
      return buildUnavailable(
        health.code ?? 'SLOT_NOT_READY',
        health.reason ?? `${platformLabelZh(platform)}当前账号未就绪，已跳过在线拉取 JD。`,
        false
      )
    }

    if (!this.cliRunner) {
      return buildUnavailable(
        'CLI_RUNNER_UNAVAILABLE',
        '当前运行环境未挂载渠道 CLI 执行器，无法在线拉取在招 JD。',
        false
      )
    }

    const slot = await this.resolveAccountSlot(platform, accountId, params.slot)
    const slotKey = makeChannelSlotKey(platform, accountId)
    const timeoutMs =
      platform === 'liepin'
        ? this.liepinTimeoutMs
        : this.bossZhilianTimeoutMs

    let cliResult: CliExecutionResult<unknown>
    try {
      const executeFetch = async (): Promise<CliExecutionResult<unknown>> => {
        const invoke = () =>
          this.cliRunner!.channelJobDescription(platform, {
            jobId,
            workspaceDir: slot?.workspaceDir,
            timeoutMs
          })
        return slot
          ? this.cliRunner!.runWithAccountSlot(slot, invoke)
          : invoke()
      }

      if (this.coordinator) {
        if (params.interactiveSoftWait) {
          // Bounded soft queue wait: if the same account slot is busy with a sourcing turn,
          // never pile on or block Calibration Studio UI past interactiveQueueGraceMs.
          let cancelledBeforeStart = false
          let started = false
          let graceTimer: ReturnType<typeof setTimeout> | undefined

          const queuedTask = this.coordinator.runWithPlatformMutex(
            slotKey,
            async () => {
              if (cancelledBeforeStart) {
                return null
              }
              started = true
              if (graceTimer !== undefined) {
                clearTimeout(graceTimer)
                graceTimer = undefined
              }
              return executeFetch()
            },
            { label: 'live_job_description', accountId }
          )

          const queueDepth = this.coordinator.getPlatformMutexQueueDepth(platform, accountId)
          if (queueDepth > 1 || this.cliRunner.getActiveCliCount(platform) > 0) {
            const raceResult = await Promise.race<CliExecutionResult<unknown> | 'QUEUE_BUSY' | null>([
              queuedTask,
              new Promise<'QUEUE_BUSY'>((resolve) => {
                graceTimer = setTimeout(() => {
                  if (!started) {
                    cancelledBeforeStart = true
                    resolve('QUEUE_BUSY')
                  }
                }, this.interactiveQueueGraceMs)
                graceTimer.unref?.()
              })
            ])
            if (graceTimer !== undefined) clearTimeout(graceTimer)
            if (raceResult === 'QUEUE_BUSY' || raceResult === null) {
              return buildUnavailable(
                'SLOT_MUTEX_BUSY',
                `${platformLabelZh(platform)}该账号当前正在执行寻聘任务，已跳过实时拉取 JD 以免排队等待，直接按岗位信息起草。`,
                false
              )
            }
            cliResult = raceResult
          } else {
            const res = await queuedTask
            if (!res) {
              return buildUnavailable(
                'SLOT_MUTEX_BUSY',
                `${platformLabelZh(platform)}账号队列取消，已跳过在线拉取 JD。`,
                false
              )
            }
            cliResult = res
          }
        } else {
          cliResult = await this.coordinator.runWithPlatformMutex(slotKey, executeFetch, {
            label: 'live_job_description',
            accountId
          })
        }
      } else {
        cliResult = await executeFetch()
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      return buildUnavailable(
        'LIVE_JD_FETCH_EXCEPTION',
        `拉取${platformLabelZh(platform)}单岗 JD 异常（${msg.slice(0, 120)}），已跳过单岗读取且未影响账号状态。`,
        false
      )
    }

    if (!cliResult.ok) {
      const failure = classifySingleJobFailure(platform, cliResult)
      const record = buildUnavailable(failure.code, failure.reason, failure.deterministic)
      if (failure.deterministic) {
        await this.persistCache()
      }
      return record
    }

    const parseMeta = {
      accountId,
      jobId,
      fallbackTitle: params.jobTitle,
      fallbackCity: params.fallbackCity,
      fetchedAt: fetchedAtIso
    }
    const parsed =
      platform === 'boss'
        ? parseBossJobDescriptionPayload(cliResult.data, parseMeta)
        : platform === 'zhilian'
          ? parseZhilianJobDescriptionPayload(cliResult.data, parseMeta)
          : parseLiepinJobDescriptionPayload(cliResult.data, parseMeta)

    if (parsed.descriptionAvailable) {
      const ttlMs = this.ttlForPlatform(platform)
      const expiresAtMs = nowMs + ttlMs
      const finalRecord: NormalizedLiveJobDescription = {
        ...parsed,
        expiresAt: new Date(expiresAtMs).toISOString()
      }
      this.cacheEntries.set(cacheKey, {
        cacheKey,
        record: finalRecord,
        fetchedAtMs: nowMs,
        expiresAtMs,
        negative: false
      })
      await this.persistCache()
      return finalRecord
    }

    return parsed
  }

  private async fetchBeisenFallbackDescription(
    jobTitle: string
  ): Promise<NormalizedLiveJobDescription | null> {
    // STRICT multi-tenant guard: external tenants NEVER invoke Beisen!
    if (!this.configStore.getEnableBeisenSync() || !this.beisenService) {
      return null
    }
    const normTarget = normalizeJdTitleKey(jobTitle)
    if (!normTarget) return null

    const nowMs = this.now()
    let rows: Array<Record<string, unknown>> = []
    if (
      this.beisenJobsMemoryCache &&
      nowMs - this.beisenJobsMemoryCache.fetchedAtMs < BEISEN_JOB_LIST_CACHE_TTL_MS
    ) {
      rows = this.beisenJobsMemoryCache.rows
    } else {
      const startTime = formatAsiaShanghaiDateTime(nowMs - 365 * 24 * 60 * 60 * 1000)
      const endTime = formatAsiaShanghaiDateTime(nowMs + 24 * 60 * 60 * 1000)
      try {
        const res = await this.beisenService.callAction({
          action: 'GetJobList',
          params: { startTime, endTime, status: 1 }
        })
        if (res.ok) {
          rows = extractBeisenJobRows(res.data)
        }
      } catch {
        rows = []
      }
      if (rows.length === 0) {
        try {
          const adRes = await this.beisenService.callAction({
            action: 'GetJobAdList',
            params: { startTime, endTime }
          })
          if (adRes.ok) {
            rows = extractBeisenJobRows(adRes.data)
          }
        } catch {
          rows = []
        }
      }
      this.beisenJobsMemoryCache = { fetchedAtMs: nowMs, rows }
    }

    if (rows.length === 0) return null

    const exactMatches = rows.filter((row) => {
      const name = readStr(row, ['jobName', 'JobName', 'jobAdName', 'JobAdName', 'title', 'name'])
      return normalizeJdTitleKey(name) === normTarget
    })
    // Strict uniqueness guard: NEVER mix or guess when >=2 Beisen jobs share the same title
    if (exactMatches.length !== 1) {
      return null
    }

    const row = exactMatches[0]!
    const duty = readStr(row, [
      'duty',
      'Duty',
      'jobDuty',
      'JobDuty',
      'responsibility',
      'workContent',
      'WorkContent'
    ])
    const require = readStr(row, [
      'require',
      'Require',
      'jobRequire',
      'JobRequire',
      'qualification',
      'Qualification',
      'requirement',
      'Requirement'
    ])
    const combinedRaw = [
      duty ? `【岗位职责】\n${duty}` : '',
      require ? `【任职要求】\n${require}` : '',
      !duty && !require
        ? readStr(row, ['description', 'Description', 'jobDescription', 'JobDescription', 'content']) ?? ''
        : ''
    ]
      .filter(Boolean)
      .join('\n\n')

    const descriptionText = sanitizeLiveJdText(combinedRaw)
    if (!descriptionText || descriptionText.length < 10) {
      return null
    }

    const fetchedAt = new Date(nowMs).toISOString()
    return {
      platform: null,
      accountId: null,
      jobId: readStr(row, ['jobId', 'JobId', 'id', 'Id', 'jobCode', 'JobCode']),
      title: readStr(row, ['jobName', 'JobName', 'jobAdName', 'JobAdName', 'title']) ?? jobTitle,
      city: readStr(row, ['workPlace', 'WorkPlace', 'cityName', 'CityName', 'location', 'workLocation']),
      salaryText: readStr(row, ['salary', 'Salary', 'salaryRange', 'SalaryRange']),
      educationText: readStr(row, ['education', 'Education', 'educationName', 'EducationName']),
      experienceText: readStr(row, ['workExperience', 'WorkExperience', 'experience', 'Experience']),
      department: readStr(row, ['departmentName', 'DepartmentName', 'orgName', 'OrgName']),
      tags: [],
      descriptionText,
      descriptionAvailable: true,
      unavailableCode: null,
      unavailableReason: null,
      source: 'beisen_fallback',
      sourceCommand: 'beisen:GetJobList',
      cached: false,
      fetchedAt,
      expiresAt: null,
      contentHash: computeContentHash(descriptionText)
    }
  }

  /**
   * Resolves at most ONE best live JD source for Calibration Studio `POST /api/recruiting/job-prompts/generate`.
   * Order: fresh local cache hit -> healthy online slot -> `boss > zhilian > liepin > 51job`.
   * For internal tenants with Beisen enabled, falls back to unique exact-title Beisen open job when
   * no channel JD body is available. External tenants strictly skip Beisen.
   */
  async resolveForJobPromptGenerate(
    params: ResolveLiveJdForGenerateParams
  ): Promise<ResolveLiveJdForGenerateResult> {
    await this.ensureCacheLoaded()
    const jobTitle = params.jobTitle.trim()
    const normTitle = normalizeJdTitleKey(jobTitle)
    const requestedPlatform = params.platform ?? 'all'
    const explicitJobId = params.jobId?.trim() || null
    const explicitAccountId = params.accountId?.trim() || null
    const disabledPlatforms = this.configStore.getDisabledPlatformsSync()

    interface CandidateSource {
      platform: PlatformId
      accountId: string
      jobId: string
      jobTitle: string
      lastSeenMs: number
      explicitJobIdMatch: boolean
    }

    const candidates: CandidateSource[] = []
    if (requestedPlatform !== 'all' && explicitJobId) {
      candidates.push({
        platform: requestedPlatform,
        accountId: normalizeJdAccountScope(explicitAccountId),
        jobId: explicitJobId,
        jobTitle,
        lastSeenMs: this.now(),
        explicitJobIdMatch: true
      })
    } else if (this.jobPromptStore) {
      const available: AvailableJobOption[] = await this.jobPromptStore
        .listAvailableJobs({
          platform: requestedPlatform === 'all' ? undefined : requestedPlatform,
          accountId: explicitAccountId ?? undefined,
          includeUnconfiguredOffline: false,
          disabledPlatforms
        })
        .catch(() => [])

      for (const opt of available) {
        if (opt.platform === 'all') continue
        if (opt.jobStatus === 'offline') continue
        const optJobId = opt.jobId?.trim() || ''
        if (!optJobId) continue
        const isExactIdMatch = Boolean(explicitJobId && optJobId === explicitJobId)
        const isExactTitleMatch = normalizeJdTitleKey(opt.jobTitle) === normTitle
        if (!isExactIdMatch && !isExactTitleMatch) continue
        candidates.push({
          platform: opt.platform,
          accountId: normalizeJdAccountScope(opt.accountId),
          jobId: optJobId,
          jobTitle: opt.jobTitle || jobTitle,
          lastSeenMs: opt.lastSeenOnlineAt ? Date.parse(opt.lastSeenOnlineAt) || 0 : 0,
          explicitJobIdMatch: isExactIdMatch
        })
      }
    }

    const priorityRank = (p: PlatformId): number => {
      const idx = LIVE_JD_PLATFORM_PRIORITY.indexOf(p)
      return idx >= 0 ? idx : 99
    }

    const scored = candidates.map((cand) => {
      const key = buildJdCacheKey(cand.platform, cand.accountId, cand.jobId)
      const fresh = this.getFreshEntrySync(key)
      const hasFreshPositiveCache = Boolean(fresh && !fresh.negative && fresh.record.descriptionAvailable)
      const health = this.isSlotHealthyForLiveRead(cand.platform, cand.accountId)
      const supportsLiveBody = cand.platform !== '51job'
      return {
        cand,
        hasFreshPositiveCache,
        healthy: health.ready,
        healthReason: health.reason,
        supportsLiveBody,
        platformRank: priorityRank(cand.platform)
      }
    })

    scored.sort((a, b) => {
      if (a.hasFreshPositiveCache !== b.hasFreshPositiveCache) {
        return a.hasFreshPositiveCache ? -1 : 1
      }
      if (a.supportsLiveBody !== b.supportsLiveBody) {
        return a.supportsLiveBody ? -1 : 1
      }
      if (a.healthy !== b.healthy) {
        return a.healthy ? -1 : 1
      }
      if (a.cand.explicitJobIdMatch !== b.cand.explicitJobIdMatch) {
        return a.cand.explicitJobIdMatch ? -1 : 1
      }
      if (a.platformRank !== b.platformRank) {
        return a.platformRank - b.platformRank
      }
      return b.cand.lastSeenMs - a.cand.lastSeenMs
    })

    // Strictly select AT MOST ONE primary channel source (never fan-out across all 4 platforms)
    const primary = scored[0] ?? null
    let fallbackReason: string | null = null

    if (primary) {
      const jd = await this.getSingleJobDescription({
        platform: primary.cand.platform,
        accountId: primary.cand.accountId,
        jobId: primary.cand.jobId,
        jobTitle: primary.cand.jobTitle,
        refresh: params.refreshLiveJd === true,
        interactiveSoftWait: true
      })
      if (jd.descriptionAvailable && jd.descriptionText) {
        const platZh = platformLabelZh(jd.platform)
        const cacheTag = jd.cached ? '（命中本地缓存）' : ''
        return {
          jd,
          jdSource: {
            applied: true,
            source: 'channel_live',
            platform: jd.platform,
            accountId: jd.accountId,
            jobId: jd.jobId,
            jobTitle: jd.title ?? primary.cand.jobTitle,
            cached: jd.cached,
            fetchedAt: jd.fetchedAt,
            summaryZh: `已自动读取 ${platZh} 在招 JD${cacheTag} 起草，请核对补充排除红线后保存。`
          }
        }
      }
      fallbackReason = jd.unavailableReason ?? `暂未从 ${platformLabelZh(primary.cand.platform)} 获取到在招 JD 正文`
    } else {
      fallbackReason = '当前校准台未匹配到已同步的在招渠道岗位 ID'
    }

    // Internal-tenant optional Beisen read-only unique fallback (external tenants strictly return null)
    const beisenJd = await this.fetchBeisenFallbackDescription(jobTitle)
    if (beisenJd && beisenJd.descriptionAvailable && beisenJd.descriptionText) {
      return {
        jd: beisenJd,
        jdSource: {
          applied: true,
          source: 'beisen_fallback',
          platform: null,
          accountId: null,
          jobId: beisenJd.jobId,
          jobTitle: beisenJd.title ?? jobTitle,
          cached: false,
          fetchedAt: beisenJd.fetchedAt,
          summaryZh: '已自动读取北森在招职位 JD 起草，请核对补充排除红线后保存。'
        }
      }
    }

    return {
      jd: null,
      jdSource: {
        applied: false,
        source: 'none',
        platform: primary?.cand.platform ?? null,
        accountId: primary?.cand.accountId ?? null,
        jobId: primary?.cand.jobId ?? explicitJobId,
        jobTitle,
        cached: false,
        fetchedAt: null,
        summaryZh: '未读取到在招 JD 原文，已按岗位名称与补充要点起草，请核对完善。',
        fallbackReason
      }
    }
  }
}

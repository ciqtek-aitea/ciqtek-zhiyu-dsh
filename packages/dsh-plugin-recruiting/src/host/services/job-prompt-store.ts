import { randomUUID } from 'node:crypto'
import fsSync from 'node:fs'
import fs from 'node:fs/promises'
import path from 'node:path'
import {
  buildJobPromptKeyShared,
  parseCalibrationJobKey
} from '../../shared/calibration-scope.js'
import { DEFAULT_ACCOUNT_SLOT_ID, normalizeDisabledPlatforms } from '../../shared/channels.js'
import { expandZhilianKeywordsForRead } from '../../shared/zhilian-keywords.js'
import {
  bindFromHistoryInputSchema,
  jobPromptFileSchema,
  upsertJobPromptInputSchema
} from '../../shared/schemas.js'
import type {
  ArchivedJobSnapshot,
  AvailableJobOption,
  BindFromHistoryInput,
  BindFromHistoryOverwritePreview,
  BindFromHistoryResult,
  HistoricalStandardEntry,
  HistoricalStandardZhiyuStats,
  JobAutoPushConfig,
  JobAutoPushReviewerSnapshot,
  JobCalibrationStatus,
  JobPromptBoundFrom,
  JobPromptLifecycleStatus,
  JobPromptPlatform,
  JobPromptRecord,
  JobPromptResolveResult,
  JobPromptRevision,
  LiveJobRecruitmentType,
  PlatformId,
  PlatformKeywordsMap
} from '../../shared/types.js'
import type { ConfigStore } from './config-store.js'
import type { TalentPoolStore } from './talent-pool-store.js'
import {
  CALIBRATED_PROMPT_INCOMPLETE_CODE,
  JOB_PROMPT_VERSION_CONFLICT_CODE,
  MIN_COMPLETE_JOB_PROMPT_CHARS,
  assessJobPromptQuality,
  checkShortOverwriteOfCompletePrompt,
  compareJobPromptCandidatesForRead,
  normalizeExcludedCompanies
} from './calibration-truth-gate.js'

export interface JobPromptStoreOptions {
  configStore: ConfigStore
}

export interface UpsertJobAutoPushConfigInput {
  enabled: boolean
  recommendedJobTitle?: string | null
  recommendedJobKey?: string | null
  reviewerIds: string[]
  reviewerProfiles?: JobAutoPushReviewerSnapshot[]
}

export interface UpsertJobPromptParams {
  jobKey?: string | null
  platform?: JobPromptPlatform
  jobId?: string | null
  jobTitle: string
  prompt: string
  platformKeywords?: PlatformKeywordsMap
  excludedCompanies?: string[]
  confirmShrink?: boolean
  expectedVersion?: number
  enforceCalibratedCompleteness?: boolean
  calibrationStatus?: JobCalibrationStatus
  revisionSummary?: string
  feedbackCount?: number
  handedOverAt?: string | null
  autoPushConfig?: UpsertJobAutoPushConfigInput | null
  accountId?: string | null
  accountLabel?: string | null
  accountName?: string | null
}

const MAX_REVISIONS_PER_JOB = 15

export function normalizePlatformKeywords(
  raw?: PlatformKeywordsMap | null
): PlatformKeywordsMap | undefined {
  if (!raw) return undefined
  const platforms: readonly PlatformId[] = ['liepin', 'boss', 'zhilian', '51job']
  const out: PlatformKeywordsMap = {}
  let hasAny = false
  for (const p of platforms) {
    const list = raw[p]
    if (!Array.isArray(list)) continue
    const deduped: string[] = []
    const seen = new Set<string>()
    for (const item of list) {
      const clean = String(item ?? '').trim()
      if (!clean) continue
      const key = clean.toLowerCase()
      if (seen.has(key)) continue
      seen.add(key)
      deduped.push(clean.slice(0, 60))
      if (deduped.length >= 30) break
    }
    if (deduped.length > 0) {
      out[p] = deduped
      hasAny = true
    }
  }
  return hasAny ? out : undefined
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

export function assembleJobPromptForPlatform(
  record: JobPromptRecord,
  targetPlatform?: JobPromptPlatform
): JobPromptRecord {
  const master = record.prompt
  const exclList = normalizeExcludedCompanies(record.excludedCompanies)
  const masterWithExclusions =
    exclList && exclList.length > 0 && !master.includes('【硬排除公司】')
      ? `${master.trimEnd()}\n\n【硬排除公司】\n${exclList.join('、')}`
      : master
  if (!targetPlatform || targetPlatform === 'all') {
    const rawZhilianKws = record.platformKeywords?.zhilian
    const zhilianExpanded =
      rawZhilianKws && rawZhilianKws.length > 0 ? expandZhilianKeywordsForRead(rawZhilianKws) : null
    return {
      ...record,
      prompt: masterWithExclusions,
      masterPrompt: master,
      assembledPrompt: masterWithExclusions,
      ...(zhilianExpanded?.expandedFromLegacyMultiWord
        ? { zhilianSearchKeywords: zhilianExpanded.keywords }
        : {})
    }
  }
  const kws = record.platformKeywords?.[targetPlatform]
  if (!kws || kws.length === 0) {
    return {
      ...record,
      prompt: masterWithExclusions,
      masterPrompt: master,
      assembledPrompt: masterWithExclusions
    }
  }
  if (targetPlatform === 'zhilian') {
    const expanded = expandZhilianKeywordsForRead(kws)
    const heading = expanded.expandedFromLegacyMultiWord
      ? '【智联招聘平台补充检索关键词（单短词队列 · 已按智联规则自动展开，建议在校准台一键清洗保存）】'
      : '【智联招聘平台补充检索关键词】'
    const assembled = `${masterWithExclusions.trimEnd()}\n\n${heading}\n${expanded.keywords.join('、')}`
    return {
      ...record,
      prompt: assembled,
      masterPrompt: master,
      assembledPrompt: assembled,
      ...(expanded.expandedFromLegacyMultiWord
        ? { zhilianSearchKeywords: expanded.keywords }
        : {})
    }
  }
  const assembled = `${masterWithExclusions.trimEnd()}\n\n【${platformDisplayLabelCn(targetPlatform)}平台补充检索关键词】\n${kws.join('、')}`
  return {
    ...record,
    prompt: assembled,
    masterPrompt: master,
    assembledPrompt: assembled
  }
}

export interface ResolveJobPromptQuery {
  platform?: JobPromptPlatform
  jobId?: string | null
  jobTitle?: string | null
  accountId?: string | null
}

export interface LiveJobDiscoveryItem {
  platform?: JobPromptPlatform
  jobId?: string | null
  encryptJobId?: string | null
  aliasJobIds?: string[]
  jobTitle: string
  accountId?: string | null
  accountLabel?: string | null
  accountName?: string | null
  recruitmentType?: LiveJobRecruitmentType
  jobTypeCode?: string | null
  roleKey?: string | null
}

export interface ReconcileLiveJobsOptions {
  accountId?: string | null
  accountLabel?: string | null
  accountName?: string | null
  /** When true (e.g. Zhilian pagination hit maxPages cap), only mark discovered jobs active and skip marking missing jobs offline. */
  skipOfflineReconcile?: boolean
}

export function normalizeJobAccountScope(accountId?: string | null): string {
  const trimmed = typeof accountId === 'string' ? accountId.trim() : ''
  return trimmed.length > 0 ? trimmed : DEFAULT_ACCOUNT_SLOT_ID
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  return value as Record<string, unknown>
}

function pickNonEmptyString(obj: Record<string, unknown>, keys: readonly string[]): string | null {
  for (const key of keys) {
    const val = obj[key]
    if (typeof val === 'string' && val.trim().length > 0) {
      return val.trim()
    }
    if (typeof val === 'number' && Number.isFinite(val)) {
      return String(val)
    }
  }
  return null
}

export interface ExtractedLiveJobMetadata {
  recruitmentType: LiveJobRecruitmentType
  jobTypeCode: string | null
  roleKey: string | null
}

function parseExplicitRecruitmentTypeValue(raw: unknown): LiveJobRecruitmentType | null {
  if (typeof raw !== 'string') return null
  const normalized = raw.trim().toLowerCase()
  if (!normalized) return null
  if (
    normalized === 'social' ||
    normalized === '社招' ||
    normalized === '社会招聘'
  ) {
    return 'social'
  }
  if (
    normalized === 'campus' ||
    normalized === 'school' ||
    normalized === 'graduate' ||
    normalized === '校招' ||
    normalized === '校园招聘' ||
    normalized === '校园' ||
    normalized === '应届' ||
    normalized === '应届生'
  ) {
    return 'campus'
  }
  if (
    normalized === 'internship' ||
    normalized === 'intern' ||
    normalized === '实习' ||
    normalized === '实习生'
  ) {
    return 'internship'
  }
  if (normalized === 'any' || normalized === 'all' || normalized === '不限') {
    return 'any'
  }
  return null
}

function classifyRecruitmentTextHint(text: string): LiveJobRecruitmentType | null {
  const clean = text.trim()
  if (!clean) return null
  if (/实习生?|intern(?:ship)?\b/i.test(clean)) return 'internship'
  if (/校招|校园招聘|应届(?:生|毕业生)?|202\d届|\bcampus\b|\bgraduate\b/i.test(clean)) {
    return 'campus'
  }
  if (/社招|社会招聘|\bsocial\b/i.test(clean)) return 'social'
  return null
}

/**
 * Dynamically derives normalized `recruitmentType`, `jobTypeCode`, and optional `roleKey`
 * directly from a live platform job object across all 4 platforms (Zhilian / Liepin / BOSS / 51job),
 * with zero reliance on stale static job registration files.
 */
export function extractLiveJobMetadata(
  platform: JobPromptPlatform | string | null | undefined,
  rawObj: Record<string, unknown>,
  titleHint?: string | null
): ExtractedLiveJobMetadata {
  const sources: Record<string, unknown>[] = [rawObj]
  for (const nestedKey of ['job', 'position', 'jobInfo', 'raw'] as const) {
    const nested = asRecord(rawObj[nestedKey])
    if (nested) sources.push(nested)
  }

  const pickAcrossSources = (keys: readonly string[]): string | null => {
    for (const src of sources) {
      const hit = pickNonEmptyString(src, keys)
      if (hit !== null) return hit
    }
    return null
  }

  const normalizedPlatform = typeof platform === 'string' ? platform.trim().toLowerCase() : ''

  const jobTypeCodeKeys: readonly string[] =
    normalizedPlatform === 'liepin'
      ? ['jobTypeCode', 'ejobType', 'jobType', 'jobKind', 'positionType']
      : normalizedPlatform === 'boss'
        ? ['jobTypeCode', 'jobTypeId', 'jobType', 'positionType']
        : normalizedPlatform === 'zhilian'
          ? ['jobTypeCode', 'jobNatureCode', 'jobNature', 'positionType', 'jobType']
          : normalizedPlatform === '51job'
            ? ['jobTypeCode', 'jobType', 'workTermCode', 'jobNature']
            : ['jobTypeCode', 'ejobType', 'jobTypeId', 'jobType', 'jobNature']

  const jobTypeCode = pickAcrossSources(jobTypeCodeKeys)
  const roleKey = pickAcrossSources(['roleKey']) ?? null

  const title =
    (typeof titleHint === 'string' && titleHint.trim() ? titleHint.trim() : null) ??
    pickAcrossSources(['jobTitle', 'jobName', 'title', 'positionName', 'name', 'cjobname']) ??
    ''

  // 1. Explicit structured recruitmentType / recruitType field from live platform payload
  let recruitmentType: LiveJobRecruitmentType | null = null
  for (const src of sources) {
    for (const key of [
      'recruitmentType',
      'recruitType',
      'recruitmentCategory',
      'recruitChannel'
    ] as const) {
      const parsed = parseExplicitRecruitmentTypeValue(src[key])
      if (parsed) {
        recruitmentType = parsed
        break
      }
    }
    if (recruitmentType) break
  }

  // 2. Explicit boolean flags
  if (!recruitmentType) {
    for (const src of sources) {
      if (src.isInternship === true || src.isIntern === true) {
        recruitmentType = 'internship'
        break
      }
      if (src.isCampus === true || src.isSchoolJob === true || src.campus === true) {
        recruitmentType = 'campus'
        break
      }
    }
  }

  // 3. Platform-specific live nature / type labels & unambiguous platform codes
  if (!recruitmentType) {
    const labelFields = [
      'jobNatureLabel',
      'jobNatureName',
      'jobNature',
      'jobTypeName',
      'jobTypeLabel',
      'ejobTypeName',
      'ejobType',
      'recruitTypeName',
      'workNature',
      'employmentType',
      'jobType',
      'jobTypeCode',
      'jobTypeId'
    ] as const
    for (const src of sources) {
      for (const key of labelFields) {
        const rawVal = pickNonEmptyString(src, [key])
        if (!rawVal) continue
        const hinted = classifyRecruitmentTextHint(rawVal)
        if (hinted) {
          recruitmentType = hinted
          break
        }
      }
      if (recruitmentType) break
    }
  }

  // 3b. Platform-specific unambiguous numeric codes (BOSS jobTypeId/jobType: 4=internship, 5=campus; Zhilian jobNature: 4=internship)
  if (!recruitmentType && jobTypeCode) {
    if (normalizedPlatform === 'boss') {
      if (jobTypeCode === '4') recruitmentType = 'internship'
      else if (jobTypeCode === '5') recruitmentType = 'campus'
    } else if (normalizedPlatform === 'zhilian') {
      if (jobTypeCode === '4') recruitmentType = 'internship'
    }
  }

  // 4. Title hints (checked BEFORE generic '全职' / BOSS '0' so campus full-time roles like '2026届xxx' classify as campus!)
  if (!recruitmentType && title) {
    recruitmentType = classifyRecruitmentTextHint(title)
  }

  // 5. Generic full-time social fallback when live jobNature/jobType indicates regular full-time without campus/intern signals
  if (!recruitmentType) {
    const natureText =
      pickAcrossSources([
        'jobNatureLabel',
        'jobNatureName',
        'jobNature',
        'jobTypeName',
        'employmentType',
        'workNature'
      ]) ?? ''
    if (/^(?:全职|full[\s-]?time)$/i.test(natureText)) {
      recruitmentType = 'social'
    } else if (normalizedPlatform === 'boss' && jobTypeCode === '0') {
      recruitmentType = 'social'
    } else if (normalizedPlatform === 'zhilian' && jobTypeCode === '2') {
      recruitmentType = 'social'
    }
  }

  return {
    recruitmentType: recruitmentType ?? 'unknown',
    jobTypeCode,
    roleKey
  }
}

const GENERIC_NON_ONLINE_STATUS_RE =
  /^(?:closed|unpublished|paused|offline|ended|draft|waiting|rejected|reviewing|withdrawn|unreleased|expired|deleted|inactive|stopped|已关闭|待开放|审核未通过|审核不通过|审核中|已下线|已下架|已暂停|暂停|草稿|未发布|已撤回|已结束|已删除|已过期|待发布|待审核)$/i

const GENERIC_ONLINE_STATUS_RE =
  /^(?:online|published|released|active|open|开放中|在招|招聘中|已发布|发布中|上线中)$/i

function collectJobStatusSources(rawObj: Record<string, unknown>): Record<string, unknown>[] {
  const sources: Record<string, unknown>[] = [rawObj]
  for (const nestedKey of ['job', 'position', 'jobInfo', 'raw'] as const) {
    const nested = asRecord(rawObj[nestedKey])
    if (nested) sources.push(nested)
  }
  return sources
}

function readFirstScalarAcross(
  sources: readonly Record<string, unknown>[],
  keys: readonly string[]
): string | number | boolean | null {
  for (const src of sources) {
    for (const key of keys) {
      const val = src[key]
      if (typeof val === 'boolean') return val
      if (typeof val === 'number' && Number.isFinite(val)) return val
      if (typeof val === 'string' && val.trim().length > 0) return val.trim()
    }
  }
  return null
}

/**
 * Second-layer Fail-Closed online-only status predicate across all 4 platforms.
 * - Rejects ANY explicit non-online status signal (paused/closed/ended/unpublished/draft/waiting/rejected/reviewing/withdrawn/offline).
 * - When an item carries zero status fields (legacy minimal fixtures), returns true unless the top-level request explicitly queried non-RELEASED states.
 */
export function isLiveOnlinePlatformJob(
  platform: JobPromptPlatform,
  rawObj: Record<string, unknown>
): boolean {
  const sources = collectJobStatusSources(rawObj)

  if (platform === 'boss') {
    const normalizedStatus = readFirstScalarAcross(sources, ['normalizedStatus'])
    const jobAuditStatus = readFirstScalarAcross(sources, ['jobAuditStatus'])
    const numericJobStatus = readFirstScalarAcross(sources, ['jobStatus', 'jobWebStatus'])
    const nativeCode = readFirstScalarAcross(sources, ['nativeStatusCode', 'status'])
    const nativeLabel = readFirstScalarAcross(sources, ['nativeStatusLabel', 'jobStatusName', 'statusName'])
    const activeFlag = readFirstScalarAcross(sources, ['active'])

    if (jobAuditStatus !== null) {
      const auditStr = String(jobAuditStatus).trim()
      if (['2', '5', '6', '7', '8', '9'].includes(auditStr)) return false
    }
    if (activeFlag === false) return false

    if (normalizedStatus !== null) {
      return String(normalizedStatus).trim().toUpperCase() === 'ONLINE'
    }

    let sawStatusSignal = false
    if (numericJobStatus !== null) {
      sawStatusSignal = true
      const str = String(numericJobStatus).trim()
      if (str === '0' || GENERIC_ONLINE_STATUS_RE.test(str)) {
        // Online unless overridden by negative label below
      } else {
        return false
      }
    }
    if (nativeCode !== null) {
      sawStatusSignal = true
      const str = String(nativeCode).trim()
      if (GENERIC_NON_ONLINE_STATUS_RE.test(str) || ['1', '3', '4'].includes(str)) {
        return false
      }
      if (str !== '0' && !GENERIC_ONLINE_STATUS_RE.test(str)) {
        return false
      }
    }
    if (nativeLabel !== null) {
      sawStatusSignal = true
      const str = String(nativeLabel).trim()
      if (GENERIC_NON_ONLINE_STATUS_RE.test(str)) return false
      if (!GENERIC_ONLINE_STATUS_RE.test(str)) return false
    }
    return sawStatusSignal ? true : true
  }

  if (platform === 'liepin') {
    const auditCode = readFirstScalarAcross(sources, ['ejobAuditCode'])
    if (auditCode !== null && String(auditCode).trim() === '12') {
      return false
    }
    const statusCode = readFirstScalarAcross(sources, ['ejobStatusCode', 'statusCode'])
    const status = readFirstScalarAcross(sources, ['status', 'ejobStatus', 'lifecycleStatus'])
    const activeFlag = readFirstScalarAcross(sources, ['active'])

    if (activeFlag === false) return false

    if (statusCode !== null) {
      const codeStr = String(statusCode).trim()
      if (codeStr !== '11') return false
    }
    if (status !== null) {
      const statusStr = String(status).trim().toLowerCase()
      if (statusStr === 'published' || statusStr === 'online' || statusStr === '在招' || statusStr === '招聘中') {
        return true
      }
      // Strictly exclude draft(10), paused(12), ended(13), waiting(14), rejected, offline, closed, unknown
      return false
    }
    if (statusCode !== null) {
      return String(statusCode).trim() === '11'
    }
    return true
  }

  if (platform === 'zhilian') {
    const stateVal = readFirstScalarAcross(sources, [
      'state',
      'jobState',
      'publishState',
      'publishStatus',
      'status',
      'normalizedStatus'
    ])
    const activeFlag = readFirstScalarAcross(sources, ['active'])
    if (activeFlag === false) return false
    if (stateVal !== null) {
      const str = String(stateVal).trim()
      if (GENERIC_NON_ONLINE_STATUS_RE.test(str)) return false
      return GENERIC_ONLINE_STATUS_RE.test(str)
    }
    return true
  }

  if (platform === '51job') {
    const sourceCollection = readFirstScalarAcross(sources, ['sourceCollection'])
    const status = readFirstScalarAcross(sources, ['status', 'normalizedStatus'])
    const activeFlag = readFirstScalarAcross(sources, ['active'])
    const rawCodes = asRecord(rawObj.rawCodes)
    const icons = asRecord(rawObj.icons)
    const auditVal = rawCodes?.audit ?? icons?.isAudit ?? icons?.is_audit

    if (activeFlag === false) return false
    if (auditVal === 2 || auditVal === '2') return false
    if (sourceCollection !== null) {
      if (String(sourceCollection).trim().toLowerCase() !== 'published') return false
    }
    if (status !== null) {
      const str = String(status).trim()
      if (GENERIC_NON_ONLINE_STATUS_RE.test(str)) return false
      return GENERIC_ONLINE_STATUS_RE.test(str)
    }
    return true
  }

  // Generic ('all') fallback: reject explicit non-online status signals
  const genericStatus = readFirstScalarAcross(sources, ['normalizedStatus', 'status', 'state'])
  const activeFlag = readFirstScalarAcross(sources, ['active'])
  if (activeFlag === false) return false
  if (genericStatus !== null && GENERIC_NON_ONLINE_STATUS_RE.test(String(genericStatus).trim())) {
    return false
  }
  return true
}

/**
 * Extracts live active job entries from arbitrary `recruit-{liepin,boss,zhilian,51job} jobs` CLI payloads,
 * enforcing two-layer Fail-Closed online-only filtering across all 4 platforms.
 */
export function extractLivePlatformJobs(
  platform: JobPromptPlatform,
  payload: unknown
): LiveJobDiscoveryItem[] {
  // Top-level Zhilian request.states guard: if a non-RELEASED query was explicitly executed, never treat its rows as live online jobs!
  const rootObj = asRecord(payload)
  if (platform === 'zhilian' && rootObj) {
    const reqObj = asRecord(rootObj.request) ?? asRecord(asRecord(rootObj.data)?.request)
    const reqStates = reqObj?.states
    if (Array.isArray(reqStates) && reqStates.length > 0) {
      const normalizedStates = reqStates.map((s) => String(s ?? '').trim().toUpperCase()).filter(Boolean)
      if (normalizedStates.length > 0 && !normalizedStates.includes('RELEASED')) {
        return []
      }
    }
  }

  const candidates: unknown[] = []
  if (Array.isArray(payload)) {
    candidates.push(...payload)
  } else {
    const root = rootObj
    if (root) {
      const nestedData = asRecord(root.data)
      const nestedResponse = asRecord(root.response)
      const nestedDataResponse = asRecord(nestedData?.response)
      const listSources = [
        root.items,
        root.jobs,
        root.activeJobs,
        root.onlineJobs,
        root.list,
        root.data,
        nestedData?.items,
        nestedData?.jobs,
        nestedData?.activeJobs,
        nestedData?.onlineJobs,
        nestedData?.list,
        nestedResponse?.data,
        nestedResponse?.items,
        nestedResponse?.list,
        nestedDataResponse?.data,
        nestedDataResponse?.items
      ]
      for (const src of listSources) {
        if (Array.isArray(src)) {
          candidates.push(...src)
        }
      }
    }
  }

  const out: LiveJobDiscoveryItem[] = []
  const seen = new Set<string>()
  for (const raw of candidates) {
    const obj = asRecord(raw)
    if (!obj) continue
    if (!isLiveOnlinePlatformJob(platform, obj)) continue
    const jobId = pickNonEmptyString(obj, [
      'jobId',
      'encryptJobId',
      'jobNumber',
      'id',
      'ejobId',
      'job_id',
      'positionId'
    ])
    const encryptJobId = pickNonEmptyString(obj, [
      'encryptJobId',
      'encryptPositionId',
      'eJobId'
    ])
    const aliasIdSet = new Set<string>()
    for (const k of [
      'jobId',
      'encryptJobId',
      'encryptPositionId',
      'eJobId',
      'jobNumber',
      'id',
      'ejobId',
      'job_id',
      'positionId'
    ]) {
      const val = obj[k]
      if (typeof val === 'string' && val.trim()) aliasIdSet.add(val.trim())
      else if (typeof val === 'number' && Number.isFinite(val)) aliasIdSet.add(String(val))
    }
    if (Array.isArray(obj.linkedPlatformJobIds)) {
      for (const linked of obj.linkedPlatformJobIds) {
        if (typeof linked === 'string' && linked.trim()) aliasIdSet.add(linked.trim())
      }
    } else if (obj.linkedPlatformJobIds && typeof obj.linkedPlatformJobIds === 'object') {
      const byPlat = (obj.linkedPlatformJobIds as Record<string, unknown>)[platform]
      if (Array.isArray(byPlat)) {
        for (const linked of byPlat) {
          if (typeof linked === 'string' && linked.trim()) aliasIdSet.add(linked.trim())
        }
      }
    }
    if (jobId) aliasIdSet.delete(jobId)
    const aliasJobIds = [...aliasIdSet]
    const jobTitle = pickNonEmptyString(obj, [
      'jobTitle',
      'jobName',
      'title',
      'name',
      'positionName'
    ])
    if (!jobTitle) continue
    const dedupKey = jobId ? `id:${jobId}` : `title:${normalizeJobTitleForMatch(jobTitle)}`
    if (seen.has(dedupKey)) continue
    seen.add(dedupKey)
    const meta = extractLiveJobMetadata(platform, obj, jobTitle)
    out.push({
      platform,
      jobId: jobId ?? null,
      ...(encryptJobId ? { encryptJobId } : {}),
      ...(aliasJobIds.length > 0 ? { aliasJobIds } : {}),
      jobTitle,
      recruitmentType: meta.recruitmentType,
      jobTypeCode: meta.jobTypeCode,
      roleKey: meta.roleKey
    })
  }
  return out
}

/**
 * Extracts live Liepin active job entries from arbitrary `recruit-liepin jobs` CLI payloads.
 */
export function extractLiveLiepinJobs(payload: unknown): LiveJobDiscoveryItem[] {
  return extractLivePlatformJobs('liepin', payload)
}

export interface SlotOnlineJobsSyncMeta {
  syncedAt: string
  complete: boolean
  activeJobCount: number
}

export interface SlotOnlineJobsSnapshot {
  hasFreshCompleteSnapshot: boolean
  activeJobIds: Set<string>
  offlineJobIds: Set<string>
  jobTitlesById: Map<string, string>
  syncedAt: string | null
}

interface JobPromptFileData {
  version: 1
  updatedAt: string
  items: JobPromptRecord[]
  archivedJobs: ArchivedJobSnapshot[]
  slotSyncMeta?: Record<string, SlotOnlineJobsSyncMeta>
}

export interface ReconcileLiveJobsResult {
  activeCount: number
  offlineCount: number
  archivedCount: number
}

export function normalizeJobTitleForMatch(title: string | null | undefined): string {
  if (!title) return ''
  return title.trim().replace(/\s+/g, ' ').toLowerCase()
}

export function buildJobPromptKey(
  platform: JobPromptPlatform,
  jobId: string | null | undefined,
  jobTitle: string,
  accountId?: string | null
): string {
  return buildJobPromptKeyShared(platform, jobId, jobTitle, accountId)
}

function sanitizeExplicitJobKey(rawKey: string): string {
  const trimmed = rawKey.trim()
  if (!trimmed || trimmed.length > 200 || trimmed.includes('\0') || trimmed.includes('..') || trimmed.includes('/') || trimmed.includes('\\')) {
    throw new Error(`INVALID_JOB_KEY: ${rawKey}`)
  }
  return trimmed
}

async function ensureDir0700(dirPath: string): Promise<void> {
  await fs.mkdir(dirPath, { recursive: true, mode: 0o700 })
  if (process.platform !== 'win32') {
    await fs.chmod(dirPath, 0o700).catch(() => undefined)
  }
}

async function atomicWriteJson0600(filePath: string, data: unknown): Promise<void> {
  await ensureDir0700(path.dirname(filePath))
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

function platformMatches(
  recordPlatform: JobPromptPlatform,
  queryPlatform?: JobPromptPlatform
): boolean {
  if (!queryPlatform || queryPlatform === 'all') return true
  return recordPlatform === queryPlatform || recordPlatform === 'all'
}

export interface CalibrationTruthJobEntry {
  jobKey: string
  platform: JobPromptPlatform
  accountId: string | null
  accountLabel: string | null
  accountName: string | null
  jobId: string | null
  jobTitle: string
  prompt: string
  version: number
  calibrationStatus: JobCalibrationStatus
  updatedAt: string
  platformKeywords?: PlatformKeywordsMap
  zhilianSearchKeywords?: string[]
  expandedFromLegacyZhilianMultiWord?: boolean
  activePlatforms: PlatformId[]
}

export interface ListResolvedActivePromptsSyncOptions {
  platform?: JobPromptPlatform
  accountId?: string | null
  disabledPlatforms?: readonly PlatformId[]
  multiAccountPlatforms?: ReadonlySet<PlatformId>
}

function mergeLifecycleStatus(
  statuses: ReadonlyArray<JobPromptLifecycleStatus | undefined | null>
): JobPromptLifecycleStatus {
  if (statuses.some((s) => s === 'active')) return 'active'
  if (statuses.some((s) => s === 'unknown')) return 'unknown'
  if (statuses.some((s) => s === 'offline')) return 'offline'
  return 'unknown'
}

function pickLatestIsoTimestamp(values: ReadonlyArray<string | null | undefined>): string | null {
  let bestIso: string | null = null
  let bestMs = Number.NEGATIVE_INFINITY
  for (const val of values) {
    if (!val) continue
    const ms = Date.parse(val)
    if (Number.isFinite(ms) && ms > bestMs) {
      bestMs = ms
      bestIso = val
    } else if (!bestIso) {
      bestIso = val
    }
  }
  return bestIso
}

function cloneAutoPushConfig(cfg: JobAutoPushConfig): JobAutoPushConfig {
  return {
    ...cfg,
    reviewerIds: [...cfg.reviewerIds],
    reviewerProfiles: cfg.reviewerProfiles.map((p) => ({ ...p }))
  }
}

export class JobPromptStore {
  private readonly configStore: ConfigStore
  private writeQueue: Promise<void> = Promise.resolve()
  private cachedFile: JobPromptFileData | null = null
  private cachedMtimeMs = -1
  private asyncFileCache: {
    filePath: string
    mtimeNs: bigint
    ctimeNs: bigint
    size: bigint
    ino: bigint
    data: JobPromptFileData
  } | null = null
  private mutationVersion = 0
  private readonly changeListeners = new Set<() => void>()

  getMutationVersion(): number {
    return this.mutationVersion
  }

  constructor(options: JobPromptStoreOptions) {
    this.configStore = options.configStore
  }

  getFilePath(): string {
    return path.join(this.configStore.getWorkbenchDir(), 'job-prompts.json')
  }

  onChange(listener: () => void): () => void {
    this.changeListeners.add(listener)
    return () => {
      this.changeListeners.delete(listener)
    }
  }

  private emitChange(): void {
    for (const listener of this.changeListeners) {
      try {
        listener()
      } catch {
        // Ignore listener errors
      }
    }
  }

  getSnapshotSync(): JobPromptFileData {
    const filePath = this.getFilePath()
    try {
      const stat = fsSync.statSync(filePath)
      if (this.cachedFile && stat.mtimeMs === this.cachedMtimeMs) {
        return this.cachedFile
      }
      const raw = fsSync.readFileSync(filePath, 'utf8')
      const parsed = jobPromptFileSchema.safeParse(JSON.parse(raw))
      if (parsed.success) {
        this.cachedFile = parsed.data
        this.cachedMtimeMs = stat.mtimeMs
        return parsed.data
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        this.cachedFile = null
        this.cachedMtimeMs = -1
      } else if (this.cachedFile) {
        return this.cachedFile
      }
    }
    return {
      version: 1,
      updatedAt: new Date(0).toISOString(),
      items: [],
      archivedJobs: [],
      slotSyncMeta: {}
    }
  }

  private isMultiAccountPlatformSync(
    platform: PlatformId,
    file: JobPromptFileData,
    extraMultiAccountPlatforms?: ReadonlySet<PlatformId>
  ): boolean {
    if (extraMultiAccountPlatforms?.has(platform)) return true
    if (
      file.items.some(
        (item) =>
          item.platform === platform &&
          normalizeJobAccountScope(item.accountId) !== DEFAULT_ACCOUNT_SLOT_ID
      )
    ) {
      return true
    }
    if (
      file.archivedJobs.some(
        (arch) =>
          arch.platform === platform &&
          normalizeJobAccountScope(arch.accountId) !== DEFAULT_ACCOUNT_SLOT_ID
      )
    ) {
      return true
    }
    return false
  }

  private async isMultiAccountPlatform(
    platform: PlatformId,
    file: JobPromptFileData
  ): Promise<boolean> {
    if (this.isMultiAccountPlatformSync(platform, file)) {
      return true
    }
    const slots = await this.configStore.listPlatformAccountSlots(platform).catch(() => [])
    return slots.length > 1
  }

  async hasDistinctRecruitmentTracksForJob(
    platform: PlatformId,
    jobTitle: string | null | undefined
  ): Promise<boolean> {
    const normTitle = normalizeJobTitleForMatch(jobTitle)
    if (!normTitle) return false
    const file = await this.readFile()
    return this.hasDistinctRecruitmentTracks(platform, normTitle, file)
  }

  private hasDistinctRecruitmentTracks(
    platform: PlatformId,
    normTitle: string,
    file: JobPromptFileData
  ): boolean {
    if (!normTitle) return false
    const tracks = new Set<LiveJobRecruitmentType>()
    for (const arch of file.archivedJobs) {
      if (arch.platform !== platform) continue
      if (normalizeJobAccountScope(arch.accountId) !== DEFAULT_ACCOUNT_SLOT_ID) continue
      if (normalizeJobTitleForMatch(arch.jobTitle) !== normTitle) continue
      if (arch.recruitmentType && arch.recruitmentType !== 'unknown') {
        tracks.add(arch.recruitmentType)
      }
    }
    return tracks.size >= 2
  }

  private async findSingleAccountShadowedLegacyItems(
    file: JobPromptFileData,
    masterJobKey: string,
    normTitle: string
  ): Promise<JobPromptRecord[]> {
    if (!normTitle) return []
    const multiCache = new Map<PlatformId, boolean>()
    const isMulti = async (plat: PlatformId): Promise<boolean> => {
      if (multiCache.has(plat)) return multiCache.get(plat)!
      const val = await this.isMultiAccountPlatform(plat, file)
      multiCache.set(plat, val)
      return val
    }

    const matches: JobPromptRecord[] = []
    for (const item of file.items) {
      if (item.jobKey === masterJobKey) continue
      if (item.platform === 'all') continue
      if (normalizeJobAccountScope(item.accountId) !== DEFAULT_ACCOUNT_SLOT_ID) continue
      if (normalizeJobTitleForMatch(item.jobTitle) !== normTitle) continue
      if (await isMulti(item.platform)) continue
      if (this.hasDistinctRecruitmentTracks(item.platform, normTitle, file)) continue
      matches.push(item)
    }
    return matches.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
  }

  private ensureLegacyArchivedSnapshots(
    archivedJobs: readonly ArchivedJobSnapshot[],
    legacyItems: readonly JobPromptRecord[],
    nowIso: string
  ): ArchivedJobSnapshot[] {
    if (legacyItems.length === 0) return [...archivedJobs]
    const nextArchived: ArchivedJobSnapshot[] = archivedJobs.map((a) => ({ ...a }))
    for (const legacy of legacyItems) {
      if (legacy.platform === 'all') continue
      const normLegacyTitle = normalizeJobTitleForMatch(legacy.jobTitle)
      const existingIdx = nextArchived.findIndex(
        (a) =>
          a.platform === legacy.platform &&
          normalizeJobAccountScope(a.accountId) === DEFAULT_ACCOUNT_SLOT_ID &&
          ((legacy.jobId && a.jobId === legacy.jobId) ||
            (!legacy.jobId && !a.jobId && normalizeJobTitleForMatch(a.jobTitle) === normLegacyTitle) ||
            a.jobKey === legacy.jobKey)
      )
      if (existingIdx >= 0) {
        const prev = nextArchived[existingIdx]!
        nextArchived[existingIdx] = {
          ...prev,
          jobId: prev.jobId ?? legacy.jobId,
          jobStatus:
            prev.jobStatus === 'active' || legacy.jobStatus === 'active'
              ? 'active'
              : prev.jobStatus,
          lastSeenOnlineAt:
            pickLatestIsoTimestamp([prev.lastSeenOnlineAt, legacy.lastSeenOnlineAt]) ??
            prev.lastSeenOnlineAt
        }
      } else {
        const seenAt = legacy.lastSeenOnlineAt ?? legacy.updatedAt ?? nowIso
        nextArchived.push({
          jobKey: legacy.jobKey,
          platform: legacy.platform,
          jobId: legacy.jobId,
          jobTitle: legacy.jobTitle,
          jobStatus: legacy.jobStatus === 'offline' ? 'offline' : 'active',
          firstSeenAt: seenAt,
          lastSeenOnlineAt: seenAt,
          accountId: DEFAULT_ACCOUNT_SLOT_ID,
          ...(legacy.accountLabel ? { accountLabel: legacy.accountLabel } : {}),
          ...(legacy.accountName ? { accountName: legacy.accountName } : {})
        })
      }
    }
    return nextArchived
  }

  private runSerialized<T>(task: () => Promise<T>): Promise<T> {
    const next = this.writeQueue.then(task, task)
    this.writeQueue = next.then(
      () => undefined,
      () => undefined
    )
    return next
  }

  private async readFile(): Promise<JobPromptFileData> {
    const filePath = this.getFilePath()
    let stBefore: fsSync.BigIntStats | null = null
    try {
      stBefore = await fs.stat(filePath, { bigint: true })
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        this.asyncFileCache = null
        this.cachedFile = null
        this.cachedMtimeMs = -1
        return {
          version: 1,
          updatedAt: new Date().toISOString(),
          items: [],
          archivedJobs: [],
          slotSyncMeta: {}
        }
      }
      stBefore = null
    }
    if (
      stBefore &&
      this.asyncFileCache &&
      this.asyncFileCache.filePath === filePath &&
      this.asyncFileCache.mtimeNs === stBefore.mtimeNs &&
      this.asyncFileCache.ctimeNs === stBefore.ctimeNs &&
      this.asyncFileCache.size === stBefore.size &&
      this.asyncFileCache.ino === stBefore.ino
    ) {
      return structuredClone(this.asyncFileCache.data)
    }

    try {
      const raw = await fs.readFile(filePath, 'utf8')
      const parsed = jobPromptFileSchema.safeParse(JSON.parse(raw))
      if (parsed.success) {
        this.cachedFile = parsed.data
        if (stBefore) {
          const stAfter = await fs.stat(filePath, { bigint: true }).catch(() => null)
          if (
            stAfter &&
            stAfter.mtimeNs === stBefore.mtimeNs &&
            stAfter.ctimeNs === stBefore.ctimeNs &&
            stAfter.size === stBefore.size &&
            stAfter.ino === stBefore.ino
          ) {
            this.asyncFileCache = {
              filePath,
              mtimeNs: stAfter.mtimeNs,
              ctimeNs: stAfter.ctimeNs,
              size: stAfter.size,
              ino: stAfter.ino,
              data: structuredClone(parsed.data)
            }
            this.cachedMtimeMs = Number(stAfter.mtimeNs / 1_000_000n)
          } else {
            this.asyncFileCache = null
          }
        }
        return parsed.data
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        // Graceful fallback on corrupted file
      }
    }
    this.asyncFileCache = null
    return {
      version: 1,
      updatedAt: new Date().toISOString(),
      items: [],
      archivedJobs: [],
      slotSyncMeta: {}
    }
  }

  private async writeFile(data: JobPromptFileData): Promise<void> {
    const payload: JobPromptFileData = {
      version: 1,
      updatedAt: new Date().toISOString(),
      items: [...data.items].sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt)),
      archivedJobs: [...data.archivedJobs].sort(
        (a, b) => Date.parse(b.lastSeenOnlineAt) - Date.parse(a.lastSeenOnlineAt)
      ),
      ...(data.slotSyncMeta && Object.keys(data.slotSyncMeta).length > 0
        ? { slotSyncMeta: data.slotSyncMeta }
        : {})
    }
    const filePath = this.getFilePath()
    this.asyncFileCache = null
    await atomicWriteJson0600(filePath, payload)
    this.mutationVersion += 1
    this.cachedFile = payload
    try {
      const st = await fs.stat(filePath, { bigint: true })
      this.asyncFileCache = {
        filePath,
        mtimeNs: st.mtimeNs,
        ctimeNs: st.ctimeNs,
        size: st.size,
        ino: st.ino,
        data: structuredClone(payload)
      }
      this.cachedMtimeMs = fsSync.statSync(filePath).mtimeMs
    } catch {
      this.cachedMtimeMs = -1
    }
    this.emitChange()
  }

  async list(platform?: JobPromptPlatform, accountId?: string): Promise<JobPromptRecord[]> {
    const data = await this.readFile()
    let items = platform
      ? data.items.filter((item) => platformMatches(item.platform, platform))
      : data.items
    if (accountId && accountId.trim()) {
      const targetScope = normalizeJobAccountScope(accountId)
      items = items.filter(
        (item) =>
          item.platform === 'all' || normalizeJobAccountScope(item.accountId) === targetScope
      )
    }
    return [...items].sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
  }

  async listArchivedJobs(platform?: JobPromptPlatform): Promise<ArchivedJobSnapshot[]> {
    const data = await this.readFile()
    const archived = platform
      ? data.archivedJobs.filter((item) => platformMatches(item.platform, platform))
      : data.archivedJobs
    return [...archived].sort(
      (a, b) => Date.parse(b.lastSeenOnlineAt) - Date.parse(a.lastSeenOnlineAt)
    )
  }

  async upsert(params: UpsertJobPromptParams): Promise<JobPromptRecord> {
    const validated = upsertJobPromptInputSchema.parse({
      platform: params.platform ?? 'liepin',
      jobId: params.jobId ?? null,
      jobTitle: params.jobTitle,
      prompt: params.prompt,
      ...(params.platformKeywords !== undefined ? { platformKeywords: params.platformKeywords } : {}),
      ...(params.excludedCompanies !== undefined ? { excludedCompanies: params.excludedCompanies } : {}),
      ...(params.confirmShrink !== undefined ? { confirmShrink: params.confirmShrink } : {}),
      ...(params.calibrationStatus !== undefined ? { calibrationStatus: params.calibrationStatus } : {}),
      ...(params.revisionSummary !== undefined ? { revisionSummary: params.revisionSummary } : {}),
      ...(params.feedbackCount !== undefined ? { feedbackCount: params.feedbackCount } : {}),
      ...(params.handedOverAt !== undefined ? { handedOverAt: params.handedOverAt } : {}),
      ...(params.autoPushConfig !== undefined ? { autoPushConfig: params.autoPushConfig } : {}),
      ...(params.accountId !== undefined ? { accountId: params.accountId } : {}),
      ...(params.accountLabel !== undefined ? { accountLabel: params.accountLabel } : {}),
      ...(params.accountName !== undefined ? { accountName: params.accountName } : {})
    })

    const effectiveAccountId =
      validated.platform === 'all' ? null : (validated.accountId ?? null)
    const effectiveAccountScope = normalizeJobAccountScope(effectiveAccountId)

    const jobKey = params.jobKey?.trim()
      ? sanitizeExplicitJobKey(params.jobKey)
      : buildJobPromptKey(validated.platform, validated.jobId, validated.jobTitle, effectiveAccountId)

    return this.runSerialized(async () => {
      const file = await this.readFile()
      const nowIso = new Date().toISOString()
      const normTitle = normalizeJobTitleForMatch(validated.jobTitle)
      let effectiveJobKey = jobKey
      let existingItem = file.items.find((item) => item.jobKey === effectiveJobKey)

      // Step 1 Canonical Deduplication within `(platform, accountId, normalizedJobTitle)`:
      // When no explicit `jobKey` override is supplied, prevent duplicate title-only + jobId records
      // for the same single-track job in the same slot (while preserving distinct concrete jobIds
      // such as multi-requisition postings or explicit jobKey templates).
      const siblingSameScopeDuplicates: JobPromptRecord[] = []
      if (!params.jobKey?.trim() && validated.platform !== 'all' && normTitle) {
        const distinctTracks = this.hasDistinctRecruitmentTracks(validated.platform, normTitle, file)
        const sameSlotTitleItems = file.items.filter(
          (item) =>
            item.jobKey !== effectiveJobKey &&
            item.platform === validated.platform &&
            normalizeJobAccountScope(item.accountId) === effectiveAccountScope &&
            normalizeJobTitleForMatch(item.jobTitle) === normTitle
        )
        for (const sib of sameSlotTitleItems) {
          // Preserve distinct concrete jobIds (e.g. separate live postings BK2 vs BK3 or social vs campus)
          if (validated.jobId && sib.jobId && sib.jobId !== validated.jobId) {
            continue
          }
          // When incoming omits jobId and an existing single-track concrete record exists, converge into that record
          if (!existingItem && !validated.jobId && sib.jobId && !distinctTracks) {
            existingItem = sib
            effectiveJobKey = sib.jobKey
            continue
          }
          // Retire redundant legacy title-only draft when binding a concrete jobId (or matching same jobId)
          if (!sib.jobId || (validated.jobId && sib.jobId === validated.jobId)) {
            siblingSameScopeDuplicates.push(sib)
          }
        }
      }

      const shadowedLegacyItems =
        validated.platform === 'all' && !validated.jobId
          ? await this.findSingleAccountShadowedLegacyItems(file, effectiveJobKey, normTitle)
          : []
      const retiredMergeSources = [...siblingSameScopeDuplicates, ...shadowedLegacyItems]
      const latestLegacy = retiredMergeSources[0] ?? null
      const bestExistingForOverwriteGuard = [existingItem, ...retiredMergeSources]
        .filter((x): x is JobPromptRecord => Boolean(x))
        .sort(compareJobPromptCandidatesForRead)[0]

      // Optimistic concurrency guard (Item #810): checked atomically inside runSerialized
      if (params.expectedVersion !== undefined) {
        const legacyMaxVersionForConflict = retiredMergeSources.reduce(
          (max, item) => Math.max(max, item.version ?? 1),
          0
        )
        const currentVersion = existingItem
          ? existingItem.prompt.trim().length > 0
            ? (existingItem.version ?? 1)
            : (existingItem.version ?? 0)
          : legacyMaxVersionForConflict
        if (currentVersion !== params.expectedVersion) {
          const conflictRef = existingItem ?? latestLegacy
          const err = new Error(
            `${JOB_PROMPT_VERSION_CONFLICT_CODE}: 当前岗位筛选条件已在其他端更新至 v${currentVersion}（期望 v${params.expectedVersion}），请刷新核对后再保存。`
          ) as Error & { code?: string; details?: Record<string, unknown> }
          err.code = JOB_PROMPT_VERSION_CONFLICT_CODE
          err.details = {
            expectedVersion: params.expectedVersion,
            currentVersion,
            currentUpdatedAt: conflictRef?.updatedAt ?? null,
            currentCalibrationStatus: conflictRef?.calibrationStatus ?? null,
            currentJobKey: conflictRef?.jobKey ?? effectiveJobKey
          }
          throw err
        }
      }

      const nextExcludedCompanies =
        params.excludedCompanies !== undefined
          ? normalizeExcludedCompanies(validated.excludedCompanies)
          : normalizeExcludedCompanies(
              existingItem?.excludedCompanies ??
                retiredMergeSources.find((x) => (x.excludedCompanies?.length ?? 0) > 0)
                  ?.excludedCompanies
            )

      // Step 1 Anti-Short-Overwrite Guard: prevent short/incomplete stub from clobbering a complete (>=200 chars) prompt
      if (bestExistingForOverwriteGuard) {
        const shrinkCheck = checkShortOverwriteOfCompletePrompt({
          existingPrompt: bestExistingForOverwriteGuard.prompt,
          existingExcludedCompanies: bestExistingForOverwriteGuard.excludedCompanies,
          incomingPrompt: validated.prompt,
          incomingExcludedCompanies: nextExcludedCompanies,
          confirmShrink: params.confirmShrink === true
        })
        if (shrinkCheck.blocked) {
          const err = new Error(shrinkCheck.reason) as Error & {
            code?: string
            details?: Record<string, unknown>
          }
          err.code = shrinkCheck.code
          err.details = {
            existingEffectiveChars: shrinkCheck.existingEffectiveChars,
            incomingEffectiveChars: shrinkCheck.incomingEffectiveChars,
            minCompleteChars: MIN_COMPLETE_JOB_PROMPT_CHARS
          }
          throw err
        }
      }

      if (
        params.enforceCalibratedCompleteness === true &&
        validated.calibrationStatus === 'calibrated'
      ) {
        const q = assessJobPromptQuality(validated.prompt, nextExcludedCompanies)
        if (!q.isComplete) {
          const err = new Error(
            `${CALIBRATED_PROMPT_INCOMPLETE_CODE}: 定稿（calibrated）岗位画像不完整（${q.missingReasons.join('；')}），请补齐完整核心要求与排除项后再定稿。`
          ) as Error & { code?: string; details?: Record<string, unknown> }
          err.code = CALIBRATED_PROMPT_INCOMPLETE_CODE
          err.details = {
            missingReasons: q.missingReasons,
            effectiveCharCount: q.effectiveCharCount,
            hasCoreRequirements: q.hasCoreRequirements,
            hasExclusionCriteria: q.hasExclusionCriteria,
            minCompleteChars: MIN_COMPLETE_JOB_PROMPT_CHARS
          }
          throw err
        }
      }

      const matchingArchived = file.archivedJobs.find(
        (arch) =>
          arch.jobKey === effectiveJobKey ||
          (arch.platform === validated.platform &&
            normalizeJobAccountScope(arch.accountId) === effectiveAccountScope &&
            ((validated.jobId && arch.jobId === validated.jobId) ||
              (!validated.jobId && normalizeJobTitleForMatch(arch.jobTitle) === normTitle)))
      )

      const inheritedStatus: JobPromptLifecycleStatus = mergeLifecycleStatus([
        existingItem?.jobStatus && existingItem.jobStatus !== 'unknown'
          ? existingItem.jobStatus
          : undefined,
        matchingArchived?.jobStatus,
        ...retiredMergeSources.map((x) => x.jobStatus)
      ])
      const inheritedLastSeen = pickLatestIsoTimestamp([
        existingItem?.lastSeenOnlineAt,
        matchingArchived?.lastSeenOnlineAt,
        ...retiredMergeSources.map((x) => x.lastSeenOnlineAt)
      ])
      const resolvedAccountId =
        validated.platform === 'all'
          ? null
          : (effectiveAccountId ?? existingItem?.accountId ?? matchingArchived?.accountId ?? null)
      const resolvedAccountLabel =
        validated.platform === 'all'
          ? null
          : (validated.accountLabel ??
            existingItem?.accountLabel ??
            matchingArchived?.accountLabel ??
            null)
      const resolvedAccountName =
        validated.platform === 'all'
          ? null
          : (validated.accountName ??
            existingItem?.accountName ??
            matchingArchived?.accountName ??
            null)

      const inheritedLegacyKeywords = (() => {
        if (retiredMergeSources.length === 0) return existingItem?.platformKeywords
        const merged: PlatformKeywordsMap = { ...(existingItem?.platformKeywords ?? {}) }
        // Older legacy items first so newer legacy items win, and existingItem stays highest priority
        for (const legacy of [...retiredMergeSources].reverse()) {
          if (!legacy.platformKeywords) continue
          for (const plat of ['liepin', 'boss', 'zhilian', '51job'] as const) {
            const kws = legacy.platformKeywords[plat]
            if (kws && kws.length > 0 && !merged[plat]) {
              merged[plat] = [...kws]
            }
          }
        }
        return normalizePlatformKeywords(merged)
      })()

      const nextKeywords =
        params.platformKeywords !== undefined
          ? normalizePlatformKeywords(validated.platformKeywords)
          : inheritedLegacyKeywords

      const legacyMaxVersion = retiredMergeSources.reduce(
        (max, item) => Math.max(max, item.version ?? 1),
        0
      )
      const prevVersion = existingItem
        ? (existingItem.version ?? 1)
        : legacyMaxVersion > 0
          ? legacyMaxVersion
          : 0
      const promptChanged = !existingItem || existingItem.prompt !== validated.prompt
      const keywordsChanged =
        JSON.stringify(existingItem?.platformKeywords ?? null) !==
        JSON.stringify(nextKeywords ?? null)
      const contentChanged = promptChanged || keywordsChanged

      const nextVersion = existingItem
        ? contentChanged
          ? prevVersion + 1
          : Math.max(1, prevVersion)
        : legacyMaxVersion > 0
          ? legacyMaxVersion + 1
          : 1

      const prevRevisions: JobPromptRevision[] = existingItem?.revisions
        ? [...existingItem.revisions]
        : existingItem && existingItem.prompt.trim().length > 0
          ? [
              {
                version: Math.max(1, prevVersion),
                prompt: existingItem.prompt,
                ...(existingItem.platformKeywords
                  ? { platformKeywords: existingItem.platformKeywords }
                  : {}),
                summary: '历史初始版本',
                feedbackCount: 0,
                createdAt: existingItem.updatedAt
              }
            ]
          : latestLegacy?.revisions && latestLegacy.revisions.length > 0
            ? latestLegacy.revisions.map((r) => ({
                ...r,
                ...(r.platformKeywords ? { platformKeywords: structuredClone(r.platformKeywords) } : {})
              }))
            : latestLegacy && latestLegacy.prompt.trim().length > 0
              ? [
                  {
                    version: Math.max(1, latestLegacy.version ?? 1),
                    prompt: latestLegacy.prompt,
                    ...(latestLegacy.platformKeywords
                      ? { platformKeywords: structuredClone(latestLegacy.platformKeywords) }
                      : {}),
                    summary: '从单平台历史记录无损升级',
                    feedbackCount: 0,
                    createdAt: latestLegacy.updatedAt
                  }
                ]
              : []

      let nextRevisions = prevRevisions
      if (contentChanged && validated.prompt.trim().length > 0) {
        const snapshot: JobPromptRevision = {
          version: nextVersion,
          prompt: validated.prompt,
          ...(nextKeywords ? { platformKeywords: nextKeywords } : {}),
          summary:
            validated.revisionSummary ||
            (existingItem || latestLegacy ? `更新主画像 v${nextVersion}` : '初始版本 v1'),
          feedbackCount: validated.feedbackCount ?? 0,
          createdAt: nowIso
        }
        nextRevisions = [snapshot, ...prevRevisions.filter((r) => r.version !== nextVersion)].slice(
          0,
          MAX_REVISIONS_PER_JOB
        )
      }

      const nextCalibrationStatus: JobCalibrationStatus =
        validated.calibrationStatus ??
        existingItem?.calibrationStatus ??
        latestLegacy?.calibrationStatus ??
        (validated.prompt.trim().length > 0 ? 'calibrating' : 'draft')

      const existingCalibratedAt =
        existingItem?.calibratedAt ??
        shadowedLegacyItems.find((x) => Boolean(x.calibratedAt))?.calibratedAt ??
        null
      const wasAlreadyCalibrated =
        existingItem?.calibrationStatus === 'calibrated' ||
        (!existingItem && latestLegacy?.calibrationStatus === 'calibrated')
      const nextCalibratedAt =
        nextCalibrationStatus === 'calibrated'
          ? wasAlreadyCalibrated && existingCalibratedAt
            ? existingCalibratedAt
            : nowIso
          : existingCalibratedAt

      const nextHandedOverAt =
        validated.handedOverAt !== undefined
          ? validated.handedOverAt
          : existingItem?.handedOverAt ??
            shadowedLegacyItems.find((x) => Boolean(x.handedOverAt))?.handedOverAt ??
            null

      const inheritedAutoPushSource =
        existingItem?.autoPushConfig !== undefined
          ? existingItem.autoPushConfig
          : (() => {
              const enabledLegacy = retiredMergeSources.find((x) => x.autoPushConfig?.enabled)
              const anyLegacy =
                enabledLegacy ?? retiredMergeSources.find((x) => x.autoPushConfig != null)
              return anyLegacy?.autoPushConfig
                ? cloneAutoPushConfig(anyLegacy.autoPushConfig)
                : undefined
            })()

      let nextAutoPushConfig: JobAutoPushConfig | null | undefined = inheritedAutoPushSource
      if (params.autoPushConfig === null) {
        nextAutoPushConfig = null
      } else if (validated.autoPushConfig) {
        const incomingCfg = validated.autoPushConfig
        const dedupReviewerIds = [
          ...new Set(incomingCfg.reviewerIds.map((id) => id.trim()).filter(Boolean))
        ].slice(0, 20)
        const profileById = new Map<string, JobAutoPushReviewerSnapshot>()
        for (const prevProfile of existingItem?.autoPushConfig?.reviewerProfiles ?? []) {
          if (prevProfile.userId.trim()) {
            profileById.set(prevProfile.userId.trim(), prevProfile)
          }
        }
        for (const incomingProfile of incomingCfg.reviewerProfiles ?? []) {
          const uid = incomingProfile.userId.trim()
          if (uid) {
            profileById.set(uid, {
              userId: uid,
              name: incomingProfile.name.trim() || uid,
              department: incomingProfile.department.trim(),
              title: incomingProfile.title.trim(),
              employeeNo: incomingProfile.employeeNo.trim()
            })
          }
        }
        const alignedProfiles: JobAutoPushReviewerSnapshot[] = dedupReviewerIds.map(
          (id) =>
            profileById.get(id) ?? {
              userId: id,
              name: id,
              department: '',
              title: '',
              employeeNo: ''
            }
        )

        if (incomingCfg.enabled) {
          if (nextCalibrationStatus !== 'calibrated') {
            const err = new Error(
              'AUTO_PUSH_REQUIRES_CALIBRATED_JOB: 仅已完成校准定稿的岗位可开启自动推知遇'
            ) as Error & { code?: string }
            err.code = 'AUTO_PUSH_REQUIRES_CALIBRATED_JOB'
            throw err
          }
          if (dedupReviewerIds.length < 1) {
            const err = new Error(
              'AUTO_PUSH_REVIEWER_REQUIRED: 开启自动推知遇至少需要绑定 1 位知遇业务面试官'
            ) as Error & { code?: string }
            err.code = 'AUTO_PUSH_REVIEWER_REQUIRED'
            throw err
          }
        }

        const wasEnabled = Boolean(
          inheritedAutoPushSource?.enabled && inheritedAutoPushSource.enabledAt
        )
        // Server-stamped watermark: NEVER allow client to backdate `enabledAt`!
        const nextEnabledAt = incomingCfg.enabled
          ? wasEnabled
            ? inheritedAutoPushSource!.enabledAt
            : nowIso
          : null

        nextAutoPushConfig = {
          enabled: incomingCfg.enabled,
          enabledAt: nextEnabledAt,
          recommendedJobTitle: incomingCfg.recommendedJobTitle ?? null,
          recommendedJobKey: incomingCfg.recommendedJobKey ?? null,
          reviewerIds: dedupReviewerIds,
          reviewerProfiles: alignedProfiles,
          updatedAt: nowIso
        }
      } else if (nextAutoPushConfig?.enabled && nextCalibrationStatus !== 'calibrated') {
        // Downgrading out of calibrated auto-disables auto-push while preserving bound reviewers/target job
        nextAutoPushConfig = {
          ...nextAutoPushConfig,
          enabled: false,
          enabledAt: null,
          updatedAt: nowIso
        }
      }

      const inheritedBoundFrom =
        existingItem?.boundFrom !== undefined
          ? existingItem.boundFrom
          : retiredMergeSources.find((x) => x.boundFrom !== undefined)?.boundFrom
      const record: JobPromptRecord = {
        jobKey: effectiveJobKey,
        platform: validated.platform,
        jobId: validated.jobId ?? existingItem?.jobId ?? null,
        jobTitle: validated.jobTitle,
        prompt: validated.prompt,
        updatedAt: nowIso,
        jobStatus: inheritedStatus,
        lastSeenOnlineAt: inheritedLastSeen,
        ...(nextKeywords ? { platformKeywords: nextKeywords } : {}),
        ...(nextExcludedCompanies ? { excludedCompanies: nextExcludedCompanies } : {}),
        calibrationStatus: nextCalibrationStatus,
        version: nextVersion,
        ...(nextRevisions.length > 0 ? { revisions: nextRevisions } : {}),
        calibratedAt: nextCalibratedAt,
        ...(nextHandedOverAt !== null ? { handedOverAt: nextHandedOverAt } : {}),
        ...(nextAutoPushConfig !== undefined ? { autoPushConfig: nextAutoPushConfig } : {}),
        ...(inheritedBoundFrom !== undefined ? { boundFrom: inheritedBoundFrom } : {}),
        ...(resolvedAccountId ? { accountId: resolvedAccountId } : {}),
        ...(resolvedAccountLabel ? { accountLabel: resolvedAccountLabel } : {}),
        ...(resolvedAccountName ? { accountName: resolvedAccountName } : {})
      }

      const retiredLegacyKeys = new Set(retiredMergeSources.map((item) => item.jobKey))
      const nextArchivedJobs =
        shadowedLegacyItems.length > 0
          ? this.ensureLegacyArchivedSnapshots(file.archivedJobs, shadowedLegacyItems, nowIso)
          : file.archivedJobs
      const nextItems = file.items.filter(
        (item) => item.jobKey !== effectiveJobKey && !retiredLegacyKeys.has(item.jobKey)
      )
      nextItems.unshift(record)
      await this.writeFile({
        version: 1,
        updatedAt: nowIso,
        items: nextItems,
        archivedJobs: nextArchivedJobs,
        slotSyncMeta: file.slotSyncMeta
      })
      return record
    })
  }

  async rollback(
    jobKey: string,
    targetVersion: number,
    options?: { expectedVersion?: number }
  ): Promise<JobPromptRecord> {
    const cleanKey = sanitizeExplicitJobKey(jobKey)
    return this.runSerialized(async () => {
      const file = await this.readFile()
      const existingItem = file.items.find((item) => item.jobKey === cleanKey)
      if (!existingItem) {
        throw new Error(`JOB_PROMPT_NOT_FOUND: ${cleanKey}`)
      }
      const currentVersion = Math.max(1, existingItem.version ?? 1)
      if (options?.expectedVersion !== undefined && options.expectedVersion !== currentVersion) {
        const err = new Error(
          `${JOB_PROMPT_VERSION_CONFLICT_CODE}: 当前岗位筛选条件已在其他端更新至 v${currentVersion}（期望 v${options.expectedVersion}），请刷新后再回滚。`
        ) as Error & { code?: string; details?: Record<string, unknown> }
        err.code = JOB_PROMPT_VERSION_CONFLICT_CODE
        err.details = {
          expectedVersion: options.expectedVersion,
          currentVersion,
          currentUpdatedAt: existingItem.updatedAt,
          currentCalibrationStatus: existingItem.calibrationStatus ?? null,
          currentJobKey: existingItem.jobKey
        }
        throw err
      }
      const targetRev = (existingItem.revisions ?? []).find((r) => r.version === targetVersion)
      if (!targetRev) {
        throw new Error(`JOB_PROMPT_REVISION_NOT_FOUND: v${targetVersion}`)
      }
      const nowIso = new Date().toISOString()
      const nextVersion = Math.max(1, existingItem.version ?? 1) + 1
      const rollbackSnap: JobPromptRevision = {
        version: nextVersion,
        prompt: targetRev.prompt,
        ...(targetRev.platformKeywords ? { platformKeywords: targetRev.platformKeywords } : {}),
        summary: `回滚至 v${targetVersion}`,
        feedbackCount: 0,
        createdAt: nowIso
      }
      const nextRevisions = [rollbackSnap, ...(existingItem.revisions ?? [])].slice(
        0,
        MAX_REVISIONS_PER_JOB
      )
      const updated: JobPromptRecord = {
        ...existingItem,
        prompt: targetRev.prompt,
        platformKeywords: targetRev.platformKeywords,
        version: nextVersion,
        revisions: nextRevisions,
        updatedAt: nowIso
      }
      const nextItems = file.items.filter((item) => item.jobKey !== cleanKey)
      nextItems.unshift(updated)
      await this.writeFile({
        version: 1,
        updatedAt: nowIso,
        items: nextItems,
        archivedJobs: file.archivedJobs,
        slotSyncMeta: file.slotSyncMeta
      })
      return updated
    })
  }

  async remove(jobKey: string): Promise<{ deleted: boolean }> {
    const cleanKey = sanitizeExplicitJobKey(jobKey)
    return this.runSerialized(async () => {
      const file = await this.readFile()
      const before = file.items.length
      const nextItems = file.items.filter((item) => item.jobKey !== cleanKey)
      if (nextItems.length === before) {
        return { deleted: false }
      }
      await this.writeFile({
        version: 1,
        updatedAt: new Date().toISOString(),
        items: nextItems,
        archivedJobs: file.archivedJobs,
        slotSyncMeta: file.slotSyncMeta
      })
      return { deleted: true }
    })
  }

  /**
   * Reconciles a freshly pulled live active job list strictly scoped by `(platform, accountId)`
   * against persisted `archivedJobs` and saved `items`.
   * - Syncing `boss:default` ONLY marks missing `boss:default` jobs offline; it NEVER marks
   *   `boss:slot-2` jobs offline!
   * - Persists `accountId`, `accountLabel`, `accountName` on every reconciled record.
   */
  async reconcileLiveJobs(
    platform: JobPromptPlatform,
    liveJobs: readonly LiveJobDiscoveryItem[],
    options: ReconcileLiveJobsOptions = {}
  ): Promise<ReconcileLiveJobsResult> {
    return this.runSerialized(async () => {
      const file = await this.readFile()
      const nowIso = new Date().toISOString()

      const hasExplicitOptionAccount =
        typeof options.accountId === 'string' && options.accountId.trim().length > 0
      const defaultTargetScope = normalizeJobAccountScope(options.accountId)

      interface ScopedLiveBucket {
        accountScope: string
        accountLabel: string | null
        accountName: string | null
        jobs: Array<{
          jobId: string | null
          encryptJobId?: string | null
          aliasJobIds?: string[]
          jobTitle: string
          normTitle: string
          accountLabel: string | null
          accountName: string | null
          recruitmentType?: LiveJobRecruitmentType
          jobTypeCode?: string | null
          roleKey?: string | null
        }>
        liveIds: Set<string>
        liveNormTitles: Set<string>
      }

      const buckets = new Map<string, ScopedLiveBucket>()
      const getOrCreateBucket = (
        scope: string,
        accountLabel?: string | null,
        accountName?: string | null
      ): ScopedLiveBucket => {
        let bucket = buckets.get(scope)
        if (!bucket) {
          bucket = {
            accountScope: scope,
            accountLabel: accountLabel ?? null,
            accountName: accountName ?? null,
            jobs: [],
            liveIds: new Set<string>(),
            liveNormTitles: new Set<string>()
          }
          buckets.set(scope, bucket)
        } else {
          if (!bucket.accountLabel && accountLabel) bucket.accountLabel = accountLabel
          if (!bucket.accountName && accountName) bucket.accountName = accountName
        }
        return bucket
      }

      if (hasExplicitOptionAccount || liveJobs.length === 0) {
        getOrCreateBucket(defaultTargetScope, options.accountLabel ?? null, options.accountName ?? null)
      }

      for (const live of liveJobs) {
        const cleanTitle = live.jobTitle.trim()
        const cleanId = (live.jobId ?? '').trim() || null
        if (!cleanTitle) continue
        const normTitle = normalizeJobTitleForMatch(cleanTitle)
        const itemScope = hasExplicitOptionAccount
          ? defaultTargetScope
          : normalizeJobAccountScope(live.accountId)
        const itemLabel = live.accountLabel ?? options.accountLabel ?? null
        const itemName = live.accountName ?? options.accountName ?? null
        const bucket = getOrCreateBucket(itemScope, itemLabel, itemName)
        const cleanEncryptId = (live.encryptJobId ?? '').trim() || null
        const cleanAliases = Array.isArray(live.aliasJobIds)
          ? [...new Set(live.aliasJobIds.map((a) => a.trim()).filter((a) => a && a !== cleanId))]
          : []
        bucket.jobs.push({
          jobId: cleanId,
          ...(cleanEncryptId ? { encryptJobId: cleanEncryptId } : {}),
          ...(cleanAliases.length > 0 ? { aliasJobIds: cleanAliases } : {}),
          jobTitle: cleanTitle,
          normTitle,
          accountLabel: itemLabel,
          accountName: itemName,
          ...(live.recruitmentType ? { recruitmentType: live.recruitmentType } : {}),
          ...(live.jobTypeCode !== undefined ? { jobTypeCode: live.jobTypeCode } : {}),
          ...(live.roleKey !== undefined ? { roleKey: live.roleKey } : {})
        })
        if (cleanId) bucket.liveIds.add(cleanId)
        if (cleanEncryptId) bucket.liveIds.add(cleanEncryptId)
        for (const al of cleanAliases) bucket.liveIds.add(al)
        if (normTitle) bucket.liveNormTitles.add(normTitle)
      }

      const nextArchived: ArchivedJobSnapshot[] = file.archivedJobs.map((entry) => ({ ...entry }))
      const nextItems: JobPromptRecord[] = file.items.map((entry) => ({ ...entry }))

      for (const bucket of buckets.values()) {
        const accScope = bucket.accountScope
        // 1. Mark all live jobs active in archivedJobs and matching saved items strictly within (platform, accScope)
        for (const live of bucket.jobs) {
          const liveKey = buildJobPromptKey(platform, live.jobId, live.jobTitle, accScope)

          const liveAllIds = new Set<string>(
            [live.jobId, live.encryptJobId, ...(live.aliasJobIds ?? [])].filter(
              (x): x is string => Boolean(x && x.trim())
            )
          )
          const archIdx = nextArchived.findIndex(
            (a) =>
              a.platform === platform &&
              normalizeJobAccountScope(a.accountId) === accScope &&
              ((live.jobId && a.jobId === live.jobId) ||
                (a.jobId && liveAllIds.has(a.jobId)) ||
                (a.encryptJobId && liveAllIds.has(a.encryptJobId)) ||
                Boolean(a.aliasJobIds?.some((al) => liveAllIds.has(al))) ||
                (!a.jobId && normalizeJobTitleForMatch(a.jobTitle) === live.normTitle) ||
                a.jobKey === liveKey)
          )
          if (archIdx >= 0) {
            const prev = nextArchived[archIdx]
            const mergedJobId = live.jobId ?? prev.jobId
            const mergedEncryptId = live.encryptJobId ?? prev.encryptJobId ?? null
            const mergedAliasSet = new Set<string>([
              ...(prev.aliasJobIds ?? []),
              ...(live.aliasJobIds ?? []),
              ...(prev.jobId && prev.jobId !== mergedJobId ? [prev.jobId] : []),
              ...(mergedEncryptId && mergedEncryptId !== mergedJobId ? [mergedEncryptId] : [])
            ])
            if (mergedJobId) mergedAliasSet.delete(mergedJobId)
            const mergedAliases = [...mergedAliasSet].slice(0, 20)
            nextArchived[archIdx] = {
              ...prev,
              jobKey: live.jobId
                ? buildJobPromptKey(platform, live.jobId, live.jobTitle, accScope)
                : prev.jobKey,
              jobId: mergedJobId,
              ...(mergedEncryptId ? { encryptJobId: mergedEncryptId } : {}),
              ...(mergedAliases.length > 0 ? { aliasJobIds: mergedAliases } : {}),
              jobTitle: live.jobTitle,
              jobStatus: 'active',
              lastSeenOnlineAt: nowIso,
              accountId: accScope,
              ...(live.accountLabel ?? prev.accountLabel
                ? { accountLabel: live.accountLabel ?? prev.accountLabel }
                : {}),
              ...(live.accountName ?? prev.accountName
                ? { accountName: live.accountName ?? prev.accountName }
                : {}),
              ...(live.recruitmentType ?? prev.recruitmentType
                ? { recruitmentType: live.recruitmentType ?? prev.recruitmentType }
                : {}),
              ...(live.jobTypeCode !== undefined
                ? { jobTypeCode: live.jobTypeCode }
                : prev.jobTypeCode !== undefined
                  ? { jobTypeCode: prev.jobTypeCode }
                  : {}),
              ...(live.roleKey !== undefined
                ? { roleKey: live.roleKey }
                : prev.roleKey !== undefined
                  ? { roleKey: prev.roleKey }
                  : {})
            }
          } else {
            const initialAliasSet = new Set<string>([
              ...(live.aliasJobIds ?? []),
              ...(live.encryptJobId && live.encryptJobId !== live.jobId ? [live.encryptJobId] : [])
            ])
            if (live.jobId) initialAliasSet.delete(live.jobId)
            const initialAliases = [...initialAliasSet].slice(0, 20)
            nextArchived.push({
              jobKey: liveKey,
              platform,
              jobId: live.jobId,
              ...(live.encryptJobId ? { encryptJobId: live.encryptJobId } : {}),
              ...(initialAliases.length > 0 ? { aliasJobIds: initialAliases } : {}),
              jobTitle: live.jobTitle,
              jobStatus: 'active',
              firstSeenAt: nowIso,
              lastSeenOnlineAt: nowIso,
              accountId: accScope,
              ...(live.accountLabel ? { accountLabel: live.accountLabel } : {}),
              ...(live.accountName ? { accountName: live.accountName } : {}),
              ...(live.recruitmentType ? { recruitmentType: live.recruitmentType } : {}),
              ...(live.jobTypeCode !== undefined ? { jobTypeCode: live.jobTypeCode } : {}),
              ...(live.roleKey !== undefined ? { roleKey: live.roleKey } : {})
            })
          }

          for (let i = 0; i < nextItems.length; i += 1) {
            const item = nextItems[i]
            if (item.platform !== platform) continue
            if (normalizeJobAccountScope(item.accountId) !== accScope) continue
            const matchedById = Boolean(live.jobId && item.jobId === live.jobId)
            const matchedByTitleOnly =
              !item.jobId && normalizeJobTitleForMatch(item.jobTitle) === live.normTitle
            if (matchedById || matchedByTitleOnly) {
              nextItems[i] = {
                ...item,
                jobId: item.jobId ?? live.jobId,
                jobTitle: live.jobTitle,
                jobStatus: 'active',
                lastSeenOnlineAt: nowIso,
                accountId: accScope,
                ...(live.accountLabel ?? item.accountLabel
                  ? { accountLabel: live.accountLabel ?? item.accountLabel }
                  : {}),
                ...(live.accountName ?? item.accountName
                  ? { accountName: live.accountName ?? item.accountName }
                  : {})
              }
            }
          }
        }

        // 2. Mark archivedJobs of THIS (platform, accScope) missing from liveJobs as 'offline' (NEVER touch other accounts!)
        if (!options.skipOfflineReconcile) {
          for (let i = 0; i < nextArchived.length; i += 1) {
            const entry = nextArchived[i]
            if (entry.platform !== platform) continue
            if (normalizeJobAccountScope(entry.accountId) !== accScope) continue
            const stillLive = entry.jobId
              ? bucket.liveIds.has(entry.jobId)
              : bucket.liveNormTitles.has(normalizeJobTitleForMatch(entry.jobTitle))
            if (!stillLive) {
              nextArchived[i] = {
                ...entry,
                jobStatus: 'offline'
              }
            }
          }

          // 3. Mark saved items of THIS (platform, accScope) missing from liveJobs as 'offline' (NEVER touch other accounts!)
          for (let i = 0; i < nextItems.length; i += 1) {
            const item = nextItems[i]
            if (item.platform !== platform) continue
            if (normalizeJobAccountScope(item.accountId) !== accScope) continue
            if (item.jobId) {
              if (!bucket.liveIds.has(item.jobId)) {
                nextItems[i] = {
                  ...item,
                  jobStatus: 'offline'
                }
              }
            } else if (item.jobStatus === 'active') {
              if (!bucket.liveNormTitles.has(normalizeJobTitleForMatch(item.jobTitle))) {
                nextItems[i] = {
                  ...item,
                  jobStatus: 'offline'
                }
              }
            }
          }
        }
      }

      const nextSlotSyncMeta: Record<string, SlotOnlineJobsSyncMeta> = {
        ...(file.slotSyncMeta ?? {})
      }
      if (platform !== 'all') {
        for (const bucket of buckets.values()) {
          const metaKey = `${platform}:${bucket.accountScope}`
          nextSlotSyncMeta[metaKey] = {
            syncedAt: nowIso,
            complete: !options.skipOfflineReconcile,
            activeJobCount: bucket.jobs.length
          }
        }
      }

      await this.writeFile({
        version: 1,
        updatedAt: nowIso,
        items: nextItems,
        archivedJobs: nextArchived,
        slotSyncMeta: nextSlotSyncMeta
      })

      const reconciledScopes = new Set(buckets.keys())
      const activeCount = nextArchived.filter(
        (a) =>
          a.platform === platform &&
          reconciledScopes.has(normalizeJobAccountScope(a.accountId)) &&
          a.jobStatus === 'active'
      ).length
      const offlineCount = nextArchived.filter(
        (a) =>
          a.platform === platform &&
          reconciledScopes.has(normalizeJobAccountScope(a.accountId)) &&
          a.jobStatus === 'offline'
      ).length

      return {
        activeCount,
        offlineCount,
        archivedCount: nextArchived.length
      }
    })
  }

  /**
   * Resolves the best matching saved job prompt with strict per-account isolation (Plan A):
   * 1. Exact `(platform, accountId, jobId)` -> fallback `('all', jobId)`
   *    (On single-account platforms, if an older legacy `platform:jobId` coexists with a strictly
   *    newer `all:title:*` master record for the same job title, the newer master wins while
   *    preserving unoverridden `autoPushConfig`.)
   * 2. Exact `(platform, accountId, normalizedJobTitle)` -> fallback `('all', normalizedJobTitle)`
   *    (With `archivedJobs` `jobId -> jobTitle` bridge for title-only master prompts when `jobTitle`
   *    was omitted after legacy retirement; NEVER cross-matches another concrete `jobId`!)
   * NEVER cross-reads another concrete account's JD on the same platform!
   */
  async resolveForJob(query: ResolveJobPromptQuery): Promise<JobPromptResolveResult> {
    const cleanId = (query.jobId ?? '').trim()
    const explicitNormTitle = normalizeJobTitleForMatch(query.jobTitle)
    if (!cleanId && !explicitNormTitle) {
      return { hasPrompt: false, matched: null }
    }

    const platform = query.platform
    const targetAccScope = normalizeJobAccountScope(query.accountId)
    const parsedCleanId = cleanId ? parseCalibrationJobKey(cleanId) : null
    // Fail-closed if a prefixed jobKey passed as `jobId` explicitly conflicts with requested platform/account
    const prefixedKeyConflictsPlatform = Boolean(
      parsedCleanId?.platform && platform && platform !== 'all' && parsedCleanId.platform !== platform
    )
    const prefixedKeyConflictsAccount = Boolean(
      parsedCleanId?.accountId &&
        query.accountId &&
        normalizeJobAccountScope(parsedCleanId.accountId) !== targetAccScope
    )
    if (prefixedKeyConflictsPlatform || prefixedKeyConflictsAccount) {
      return { hasPrompt: false, matched: null }
    }
    const comparableCleanId =
      parsedCleanId && !parsedCleanId.isUnifiedAll && !parsedCleanId.isSyntheticTitleKey
        ? (parsedCleanId.comparableRealJobId ?? cleanId)
        : cleanId
    const matchesQueryJobId = (candidateJobId: string | null | undefined, candidateJobKey: string): boolean => {
      if (!cleanId) return false
      if (candidateJobKey === cleanId) return true
      if (candidateJobId && (candidateJobId === cleanId || candidateJobId === comparableCleanId)) {
        return true
      }
      return false
    }
    const matchesArchivedJobId = (
      arch: ArchivedJobSnapshot,
      idToMatch: string,
      comparableId: string
    ): boolean => {
      if (!idToMatch) return false
      if (arch.jobKey === idToMatch) return true
      if (arch.jobId && (arch.jobId === idToMatch || arch.jobId === comparableId)) return true
      if (
        arch.encryptJobId &&
        (arch.encryptJobId === idToMatch || arch.encryptJobId === comparableId)
      ) {
        return true
      }
      if (
        Array.isArray(arch.aliasJobIds) &&
        arch.aliasJobIds.some((a) => a === idToMatch || a === comparableId)
      ) {
        return true
      }
      return false
    }
    const extractLinkedPlatformIds = (
      item: JobPromptRecord,
      targetPlatform?: JobPromptPlatform
    ): string[] => {
      const raw = item.linkedPlatformJobIds
      if (!raw) return []
      if (Array.isArray(raw)) {
        return raw.map((x) => x.trim()).filter(Boolean)
      }
      if (targetPlatform && targetPlatform !== 'all') {
        const list = raw[targetPlatform]
        return Array.isArray(list) ? list.map((x) => x.trim()).filter(Boolean) : []
      }
      const out: string[] = []
      for (const list of Object.values(raw)) {
        if (Array.isArray(list)) {
          for (const x of list) {
            if (typeof x === 'string' && x.trim()) out.push(x.trim())
          }
        }
      }
      return out
    }
    const matchesItemLinkedJobId = (
      item: JobPromptRecord,
      targetPlatform: JobPromptPlatform | undefined,
      idToMatch: string,
      comparableId: string
    ): boolean => {
      if (!idToMatch) return false
      const linked = extractLinkedPlatformIds(item, targetPlatform)
      return linked.some((id) => id === idToMatch || id === comparableId)
    }
    const isJobIdExclusivelyOwnedByOtherAccount = (
      fileData: JobPromptFileData,
      targetPlatform: JobPromptPlatform | undefined,
      accScope: string,
      idToMatch: string,
      comparableId: string
    ): boolean => {
      if (!idToMatch || !targetPlatform || targetPlatform === 'all') return false
      const samePlatMatches = fileData.archivedJobs.filter(
        (a) => a.platform === targetPlatform && matchesArchivedJobId(a, idToMatch, comparableId)
      )
      if (samePlatMatches.length === 0) return false
      return !samePlatMatches.some((a) => normalizeJobAccountScope(a.accountId) === accScope)
    }
    const file = await this.readFile()
    if (
      cleanId &&
      isJobIdExclusivelyOwnedByOtherAccount(file, platform, targetAccScope, cleanId, comparableCleanId)
    ) {
      return { hasPrompt: false, matched: null }
    }
    // Step 1 Safe Read Priority: complete (>=200 chars + requirements + exclusions) records ALWAYS
    // beat short/incomplete stubs on pre-existing duplicate stores while preserving recency within same tier.
    const items = [...file.items].sort((a, b) => {
      const qa = assessJobPromptQuality(a.prompt, a.excludedCompanies)
      const qb = assessJobPromptQuality(b.prompt, b.excludedCompanies)
      if (qa.isComplete !== qb.isComplete) return qa.isComplete ? -1 : 1
      const aAbove = qa.effectiveCharCount >= 200
      const bAbove = qb.effectiveCharCount >= 200
      if (aAbove !== bAbove) return aAbove ? -1 : 1
      return Date.parse(b.updatedAt) - Date.parse(a.updatedAt)
    })

    const pickValid = (candidate: JobPromptRecord | undefined): JobPromptResolveResult | null => {
      if (!candidate) return null
      if (candidate.prompt.trim().length === 0) {
        return { hasPrompt: false, matched: null }
      }
      return { hasPrompt: true, matched: assembleJobPromptForPlatform(candidate, platform) }
    }

    const matchesPlatformAccount = (item: JobPromptRecord): boolean =>
      item.platform === platform && normalizeJobAccountScope(item.accountId) === targetAccScope

    let platformIsMultiAccountCache: boolean | null = null
    const isCurrentPlatformMultiAccount = async (): Promise<boolean> => {
      if (!platform || platform === 'all') return true
      if (platformIsMultiAccountCache !== null) return platformIsMultiAccountCache
      platformIsMultiAccountCache = await this.isMultiAccountPlatform(platform, file)
      return platformIsMultiAccountCache
    }

    const preferNewerSingleAccountMaster = async (
      legacyCandidate: JobPromptRecord
    ): Promise<JobPromptRecord> => {
      if (!platform || platform === 'all') return legacyCandidate
      if (targetAccScope !== DEFAULT_ACCOUNT_SLOT_ID) return legacyCandidate
      if (await isCurrentPlatformMultiAccount()) return legacyCandidate
      const candidateNormTitle =
        explicitNormTitle || normalizeJobTitleForMatch(legacyCandidate.jobTitle)
      if (!candidateNormTitle) return legacyCandidate
      if (this.hasDistinctRecruitmentTracks(platform, candidateNormTitle, file)) {
        return legacyCandidate
      }
      const masterByTitle = items.find(
        (i) =>
          i.platform === 'all' &&
          !i.jobId &&
          normalizeJobTitleForMatch(i.jobTitle) === candidateNormTitle &&
          i.prompt.trim().length > 0
      )
      if (!masterByTitle) return legacyCandidate
      const masterMs = Date.parse(masterByTitle.updatedAt)
      const legacyMs = Date.parse(legacyCandidate.updatedAt)
      // Item #845 Rule A guard: never let an incomplete `all:title:*` stub shadow a complete concrete jobId prompt!
      if (
        assessJobPromptQuality(legacyCandidate.prompt, legacyCandidate.excludedCompanies).isComplete &&
        !assessJobPromptQuality(masterByTitle.prompt, masterByTitle.excludedCompanies).isComplete
      ) {
        return legacyCandidate
      }
      if (Number.isFinite(masterMs) && Number.isFinite(legacyMs) && masterMs > legacyMs) {
        if (masterByTitle.autoPushConfig === undefined && legacyCandidate.autoPushConfig != null) {
          return {
            ...masterByTitle,
            autoPushConfig: cloneAutoPushConfig(legacyCandidate.autoPushConfig)
          }
        }
        return masterByTitle
      }
      return legacyCandidate
    }

    // Priority 1: jobId exact match (platform + accountId first, then shared 'all' & linkedPlatformJobIds)
    if (cleanId) {
      if (platform && platform !== 'all') {
        const exactPlatformId = items.find(
          (i) =>
            matchesPlatformAccount(i) &&
            (matchesQueryJobId(i.jobId, i.jobKey) ||
              matchesItemLinkedJobId(i, platform, cleanId, comparableCleanId))
        )
        if (exactPlatformId) {
          const effective = await preferNewerSingleAccountMaster(exactPlatformId)
          const picked = pickValid(effective)
          if (picked) return picked
        }

        const allPlatformId = items.find(
          (i) => i.platform === 'all' && matchesQueryJobId(i.jobId, i.jobKey)
        )
        const pickedAll = pickValid(allPlatformId)
        if (pickedAll) return pickedAll

        const allLinkedMatches = items.filter(
          (i) =>
            i.platform === 'all' &&
            i.prompt.trim().length > 0 &&
            matchesItemLinkedJobId(i, platform, cleanId, comparableCleanId)
        )
        if (allLinkedMatches.length === 1) {
          const pickedLinked = pickValid(allLinkedMatches[0])
          if (pickedLinked) return pickedLinked
        }
      } else {
        const anyId = items.find(
          (i) =>
            (matchesQueryJobId(i.jobId, i.jobKey) ||
              matchesItemLinkedJobId(i, platform, cleanId, comparableCleanId)) &&
            (query.accountId ? normalizeJobAccountScope(i.accountId) === targetAccScope || i.platform === 'all' : true)
        )
        const picked = pickValid(anyId)
        if (picked) return picked
      }
    }

    const resolveArchivedTitleForCleanId = (): string => {
      if (!cleanId) return ''
      const archivedMatches = file.archivedJobs.filter(
        (a) =>
          matchesArchivedJobId(a, cleanId, comparableCleanId) &&
          (platform && platform !== 'all'
            ? a.platform === platform && normalizeJobAccountScope(a.accountId) === targetAccScope
            : query.accountId
              ? normalizeJobAccountScope(a.accountId) === targetAccScope
              : true)
      )
      const activeMatches = archivedMatches.filter((a) => a.jobStatus === 'active')
      const pool = activeMatches.length > 0 ? activeMatches : archivedMatches
      const distinctTitles = new Set(
        pool.map((a) => normalizeJobTitleForMatch(a.jobTitle)).filter(Boolean)
      )
      if (distinctTitles.size === 1) {
        return [...distinctTitles][0]!
      }
      return ''
    }

    const resolveByNormalizedTitle = async (
      candidateNormTitle: string
    ): Promise<JobPromptResolveResult | null> => {
      if (!candidateNormTitle) return null
      if (platform && platform !== 'all') {
        const exactPlatformTitleOnly = items.find(
          (i) =>
            matchesPlatformAccount(i) &&
            !i.jobId &&
            normalizeJobTitleForMatch(i.jobTitle) === candidateNormTitle
        )
        if (exactPlatformTitleOnly) {
          const effective = await preferNewerSingleAccountMaster(exactPlatformTitleOnly)
          const pickedTitleOnly = pickValid(effective)
          if (pickedTitleOnly) return pickedTitleOnly
        }

        if (!cleanId) {
          const exactPlatformTitle = items.find(
            (i) =>
              matchesPlatformAccount(i) &&
              normalizeJobTitleForMatch(i.jobTitle) === candidateNormTitle
          )
          if (exactPlatformTitle) {
            const effective = await preferNewerSingleAccountMaster(exactPlatformTitle)
            const picked = pickValid(effective)
            if (picked) return picked
          }
        }

        const allPlatformTitleOnly = items.find(
          (i) =>
            i.platform === 'all' &&
            !i.jobId &&
            normalizeJobTitleForMatch(i.jobTitle) === candidateNormTitle
        )
        const pickedAllTitleOnly = pickValid(allPlatformTitleOnly)
        if (pickedAllTitleOnly) return pickedAllTitleOnly

        if (!cleanId) {
          const allPlatformTitle = items.find(
            (i) =>
              i.platform === 'all' &&
              normalizeJobTitleForMatch(i.jobTitle) === candidateNormTitle
          )
          const pickedAll = pickValid(allPlatformTitle)
          if (pickedAll) return pickedAll
        }
      } else {
        const anyTitleOnly = items.find(
          (i) =>
            !i.jobId &&
            normalizeJobTitleForMatch(i.jobTitle) === candidateNormTitle &&
            (query.accountId
              ? normalizeJobAccountScope(i.accountId) === targetAccScope || i.platform === 'all'
              : true)
        )
        const pickedTitleOnly = pickValid(anyTitleOnly)
        if (pickedTitleOnly) return pickedTitleOnly

        if (!cleanId) {
          const anyTitle = items.find(
            (i) =>
              normalizeJobTitleForMatch(i.jobTitle) === candidateNormTitle &&
              (query.accountId
                ? normalizeJobAccountScope(i.accountId) === targetAccScope || i.platform === 'all'
                : true)
          )
          const picked = pickValid(anyTitle)
          if (picked) return picked
        }
      }
      return null
    }

    // Priority 2: normalized jobTitle exact match (platform + accountId first, then shared 'all')
    // Bridge `jobId -> jobTitle` from archivedJobs when caller omitted `jobTitle` OR passed a non-matching alias.
    // When caller provided an explicit jobId, ONLY fall back to title-only prompts (`!i.jobId`)
    // so same-title social vs campus jobs with distinct jobIds NEVER cross-match each other's prompts!
    if (explicitNormTitle) {
      const byExplicitTitle = await resolveByNormalizedTitle(explicitNormTitle)
      if (byExplicitTitle) return byExplicitTitle
    }
    const bridgedNormTitle = resolveArchivedTitleForCleanId()
    if (bridgedNormTitle && bridgedNormTitle !== explicitNormTitle) {
      const byBridgedTitle = await resolveByNormalizedTitle(bridgedNormTitle)
      if (byBridgedTitle) return byBridgedTitle
    }

    return { hasPrompt: false, matched: null }
  }

  /**
   * Zero-network, strictly `(platform, accountId)`-scoped reverse lookup from a platform `jobId`
   * (including `encryptJobId`, `aliasJobIds`, and `linkedPlatformJobIds`) to its authoritative `jobTitle`.
   */
  async resolveAuthoritativeJobTitleForId(query: {
    platform: PlatformId
    accountId?: string | null
    jobId: string
  }): Promise<{
    jobTitle: string | null
    aliasJobIds: string[]
    ambiguous: boolean
    ownedByOtherAccount: boolean
  }> {
    const cleanId = query.jobId.trim()
    if (!cleanId) {
      return { jobTitle: null, aliasJobIds: [], ambiguous: false, ownedByOtherAccount: false }
    }
    const accScope = normalizeJobAccountScope(query.accountId)
    const file = await this.readFile()

    const archMatchesId = (a: ArchivedJobSnapshot): boolean =>
      a.jobKey === cleanId ||
      a.jobId === cleanId ||
      a.encryptJobId === cleanId ||
      Boolean(a.aliasJobIds?.includes(cleanId))

    const samePlatformArchived = file.archivedJobs.filter(
      (a) => a.platform === query.platform && archMatchesId(a)
    )
    const scopedArchived = samePlatformArchived.filter(
      (a) => normalizeJobAccountScope(a.accountId) === accScope
    )
    if (samePlatformArchived.length > 0 && scopedArchived.length === 0) {
      return { jobTitle: null, aliasJobIds: [], ambiguous: false, ownedByOtherAccount: true }
    }

    const collectAliases = (list: readonly ArchivedJobSnapshot[]): string[] => {
      const set = new Set<string>()
      for (const a of list) {
        if (a.jobId) set.add(a.jobId)
        if (a.encryptJobId) set.add(a.encryptJobId)
        for (const al of a.aliasJobIds ?? []) {
          if (al.trim()) set.add(al.trim())
        }
      }
      return [...set]
    }

    if (scopedArchived.length > 0) {
      const activePool = scopedArchived.filter((a) => a.jobStatus === 'active')
      const pool = activePool.length > 0 ? activePool : scopedArchived
      const titleMap = new Map<string, string>()
      for (const a of pool) {
        const norm = normalizeJobTitleForMatch(a.jobTitle)
        if (norm && !titleMap.has(norm)) titleMap.set(norm, a.jobTitle.trim())
      }
      if (titleMap.size === 1) {
        return {
          jobTitle: [...titleMap.values()][0]!,
          aliasJobIds: collectAliases(pool),
          ambiguous: false,
          ownedByOtherAccount: false
        }
      }
      if (titleMap.size > 1) {
        return { jobTitle: null, aliasJobIds: [], ambiguous: true, ownedByOtherAccount: false }
      }
    }

    const itemLinksId = (item: JobPromptRecord): boolean => {
      if (item.jobId === cleanId || item.jobKey === cleanId) return true
      const raw = item.linkedPlatformJobIds
      if (!raw) return false
      if (Array.isArray(raw)) return raw.some((x) => x.trim() === cleanId)
      const perPlat = raw[query.platform]
      return Array.isArray(perPlat) && perPlat.some((x) => x.trim() === cleanId)
    }

    const matchingItems = file.items.filter((item) => {
      if (!itemLinksId(item)) return false
      if (item.platform === query.platform) {
        return normalizeJobAccountScope(item.accountId) === accScope
      }
      return item.platform === 'all'
    })
    if (matchingItems.length > 0) {
      const titleMap = new Map<string, string>()
      for (const item of matchingItems) {
        const norm = normalizeJobTitleForMatch(item.jobTitle)
        if (norm && !titleMap.has(norm)) titleMap.set(norm, item.jobTitle.trim())
      }
      if (titleMap.size === 1) {
        return {
          jobTitle: [...titleMap.values()][0]!,
          aliasJobIds: [cleanId],
          ambiguous: false,
          ownedByOtherAccount: false
        }
      }
      if (titleMap.size > 1) {
        return { jobTitle: null, aliasJobIds: [], ambiguous: true, ownedByOtherAccount: false }
      }
    }

    return { jobTitle: null, aliasJobIds: [], ambiguous: false, ownedByOtherAccount: false }
  }

  /**
   * Synchronous, mtime-cached projection of active calibrated/configured job prompts
   * for pre-search engine injection (`recruiting:calibration-truth`), strictly honoring
   * disabledPlatforms, multi-account slot isolation, and single-account master precedence.
   */
  listResolvedActivePromptsSync(
    options: ListResolvedActivePromptsSyncOptions = {}
  ): CalibrationTruthJobEntry[] {
    const file = this.getSnapshotSync()
    const disabledSet = new Set<PlatformId>(normalizeDisabledPlatforms(options.disabledPlatforms))
    const queryPlatform = options.platform
    if (queryPlatform && queryPlatform !== 'all' && disabledSet.has(queryPlatform)) {
      return []
    }
    const targetAccScope = normalizeJobAccountScope(options.accountId)
    const hasExplicitAccount =
      typeof options.accountId === 'string' && options.accountId.trim().length > 0

    // Track archived/synced lifecycle per (platform, accountScope, normTitle)
    const lifecycleByScopeTitle = new Map<
      string,
      { hasActive: boolean; hasOffline: boolean; activeJobId: string | null }
    >()
    const activePlatformsByTitle = new Map<string, Set<PlatformId>>()
    const offlinePlatformsByTitle = new Map<string, Set<PlatformId>>()

    const trackLifecycle = (
      plat: JobPromptPlatform,
      accId: string | null | undefined,
      title: string,
      status: JobPromptLifecycleStatus | undefined,
      jobId: string | null
    ) => {
      if (plat === 'all' || disabledSet.has(plat)) return
      const norm = normalizeJobTitleForMatch(title)
      if (!norm) return
      const acc = normalizeJobAccountScope(accId)
      const key = `${plat}@${acc}::${norm}`
      const cur = lifecycleByScopeTitle.get(key) ?? {
        hasActive: false,
        hasOffline: false,
        activeJobId: null
      }
      if (status === 'active') {
        cur.hasActive = true
        if (jobId && !cur.activeJobId) cur.activeJobId = jobId
        let set = activePlatformsByTitle.get(norm)
        if (!set) {
          set = new Set<PlatformId>()
          activePlatformsByTitle.set(norm, set)
        }
        set.add(plat)
      } else if (status === 'offline') {
        cur.hasOffline = true
        let set = offlinePlatformsByTitle.get(norm)
        if (!set) {
          set = new Set<PlatformId>()
          offlinePlatformsByTitle.set(norm, set)
        }
        set.add(plat)
      }
      lifecycleByScopeTitle.set(key, cur)
    }

    for (const arch of file.archivedJobs) {
      trackLifecycle(arch.platform, arch.accountId, arch.jobTitle, arch.jobStatus, arch.jobId)
    }
    for (const item of file.items) {
      trackLifecycle(item.platform, item.accountId, item.jobTitle, item.jobStatus, item.jobId)
    }

    const sortedItems = [...file.items]
      .filter((item) => item.prompt.trim().length > 0)
      .sort((a, b) => {
        const qa = assessJobPromptQuality(a.prompt, a.excludedCompanies)
        const qb = assessJobPromptQuality(b.prompt, b.excludedCompanies)
        if (qa.isComplete !== qb.isComplete) return qa.isComplete ? -1 : 1
        const aAbove = qa.effectiveCharCount >= 200
        const bAbove = qb.effectiveCharCount >= 200
        if (aAbove !== bAbove) return aAbove ? -1 : 1
        return Date.parse(b.updatedAt) - Date.parse(a.updatedAt)
      })

    // Index newest `all:title:*` masters by normTitle so single-account legacy records shadowed by newer masters are skipped
    const masterByNormTitle = new Map<string, JobPromptRecord>()
    for (const item of sortedItems) {
      if (item.platform !== 'all' || item.jobId) continue
      const norm = normalizeJobTitleForMatch(item.jobTitle)
      if (norm && !masterByNormTitle.has(norm)) {
        masterByNormTitle.set(norm, item)
      }
    }

    const dedupMap = new Map<string, CalibrationTruthJobEntry>()

    for (const item of sortedItems) {
      if (item.platform !== 'all' && disabledSet.has(item.platform)) continue
      if (queryPlatform && queryPlatform !== 'all') {
        if (item.platform !== queryPlatform && item.platform !== 'all') continue
        if (item.platform === queryPlatform) {
          if (normalizeJobAccountScope(item.accountId) !== targetAccScope) continue
        }
      } else if (hasExplicitAccount && item.platform !== 'all') {
        if (normalizeJobAccountScope(item.accountId) !== targetAccScope) continue
      }

      const norm = normalizeJobTitleForMatch(item.jobTitle)
      if (!norm) continue

      // Skip explicitly offline concrete platform records
      if (item.platform !== 'all' && item.jobStatus === 'offline') {
        continue
      }

      // Skip `all:title:*` when every synced platform for this title is explicitly offline
      if (item.platform === 'all') {
        if (queryPlatform && queryPlatform !== 'all') {
          const scopeState = lifecycleByScopeTitle.get(`${queryPlatform}@${targetAccScope}::${norm}`)
          if (scopeState && scopeState.hasOffline && !scopeState.hasActive) {
            continue
          }
        } else {
          const activePlats = activePlatformsByTitle.get(norm)
          const offlinePlats = offlinePlatformsByTitle.get(norm)
          if (offlinePlats && offlinePlats.size > 0 && (!activePlats || activePlats.size === 0)) {
            continue
          }
          if (item.jobStatus === 'offline' && (!activePlats || activePlats.size === 0)) {
            continue
          }
        }
      }

      // Single-account legacy record shadowed by strictly newer `all:title:*` master -> skip legacy duplicate
      if (
        item.platform !== 'all' &&
        normalizeJobAccountScope(item.accountId) === DEFAULT_ACCOUNT_SLOT_ID &&
        !this.isMultiAccountPlatformSync(item.platform, file, options.multiAccountPlatforms) &&
        !this.hasDistinctRecruitmentTracks(item.platform, norm, file)
      ) {
        const master = masterByNormTitle.get(norm)
        if (master && Date.parse(master.updatedAt) > Date.parse(item.updatedAt)) {
          continue
        }
      }

      const isScopedMulti =
        item.platform !== 'all' &&
        this.isMultiAccountPlatformSync(item.platform, file, options.multiAccountPlatforms)
      const dedupKey = isScopedMulti
        ? `${item.platform}@${normalizeJobAccountScope(item.accountId)}::${item.jobId ?? norm}`
        : item.platform !== 'all' &&
            item.jobId &&
            this.hasDistinctRecruitmentTracks(item.platform, norm, file)
          ? `${item.platform}:${item.jobId}`
          : queryPlatform && queryPlatform !== 'all'
            ? `${queryPlatform}@${targetAccScope}::${norm}`
            : item.platform === 'all'
              ? `all::${norm}`
              : `${item.platform}@${normalizeJobAccountScope(item.accountId)}::${norm}`

      // If a concrete record for the exact platform/account already won (and is >= master timestamp), don't overwrite it with older `all:title:*`
      if (dedupMap.has(dedupKey)) {
        continue
      }

      const resolvedJobId =
        item.jobId ??
        (queryPlatform && queryPlatform !== 'all'
          ? lifecycleByScopeTitle.get(`${queryPlatform}@${targetAccScope}::${norm}`)?.activeJobId ?? null
          : null)

      const rawZhilianKws = item.platformKeywords?.zhilian
      const zhilianExpanded =
        rawZhilianKws && rawZhilianKws.length > 0
          ? expandZhilianKeywordsForRead(rawZhilianKws)
          : null
      const activePlatforms = [...(activePlatformsByTitle.get(norm) ?? [])]

      dedupMap.set(dedupKey, {
        jobKey: item.jobKey,
        platform: item.platform,
        accountId: item.accountId ?? null,
        accountLabel: item.accountLabel ?? null,
        accountName: item.accountName ?? null,
        jobId: resolvedJobId,
        jobTitle: item.jobTitle,
        prompt: item.prompt,
        version: Math.max(1, item.version ?? 1),
        calibrationStatus: item.calibrationStatus ?? 'calibrating',
        updatedAt: item.updatedAt,
        ...(item.platformKeywords ? { platformKeywords: item.platformKeywords } : {}),
        ...(zhilianExpanded && zhilianExpanded.keywords.length > 0
          ? {
              zhilianSearchKeywords: zhilianExpanded.keywords,
              expandedFromLegacyZhilianMultiWord: zhilianExpanded.expandedFromLegacyMultiWord
            }
          : {}),
        activePlatforms
      })
    }

    const statusRank = (status: JobCalibrationStatus): number =>
      status === 'calibrated' ? 0 : status === 'calibrating' ? 1 : 2

    const hasCompleteSlotSync = Boolean(
      queryPlatform &&
        queryPlatform !== 'all' &&
        file.slotSyncMeta?.[`${queryPlatform}:${targetAccScope}`]?.complete
    )
    const isConfirmedActiveOnQueryPlatform = (entry: CalibrationTruthJobEntry): boolean => {
      if (!queryPlatform || queryPlatform === 'all') return false
      const norm = normalizeJobTitleForMatch(entry.jobTitle)
      if (!norm) return false
      return Boolean(lifecycleByScopeTitle.get(`${queryPlatform}@${targetAccScope}::${norm}`)?.hasActive)
    }

    return [...dedupMap.values()].sort((a, b) => {
      if (hasCompleteSlotSync) {
        const aAct = isConfirmedActiveOnQueryPlatform(a) ? 0 : 1
        const bAct = isConfirmedActiveOnQueryPlatform(b) ? 0 : 1
        if (aAct !== bAct) return aAct - bAct
      }
      const rankDiff = statusRank(a.calibrationStatus) - statusRank(b.calibrationStatus)
      if (rankDiff !== 0) return rankDiff
      return Date.parse(b.updatedAt) - Date.parse(a.updatedAt)
    })
  }

  /**
   * Lists configured offline historical standards (`jobStatus === 'offline' && prompt.trim().length > 0`)
   * with honest Zhiyu stats (`null` when no real Zhiyu outcomes exist) and `disabledPlatforms` filtering.
   */
  async listHistoricalStandards(
    options: {
      platform?: JobPromptPlatform
      accountId?: string
      disabledPlatforms?: readonly PlatformId[]
      zhiyuStatsByJob?: ReadonlyMap<string, HistoricalStandardZhiyuStats>
    } = {}
  ): Promise<HistoricalStandardEntry[]> {
    const file = await this.readFile()
    const disabledSet = new Set<PlatformId>(normalizeDisabledPlatforms(options.disabledPlatforms))
    const filterAccountScope =
      options.accountId && options.accountId.trim()
        ? normalizeJobAccountScope(options.accountId)
        : null

    const entries: HistoricalStandardEntry[] = []
    for (const item of file.items) {
      if (item.jobStatus !== 'offline') continue
      if (!item.prompt || item.prompt.trim().length === 0) continue
      if (item.platform !== 'all' && disabledSet.has(item.platform)) continue
      if (options.platform && !platformMatches(item.platform, options.platform)) continue
      if (filterAccountScope && item.platform !== 'all') {
        if (normalizeJobAccountScope(item.accountId) !== filterAccountScope) continue
      }

      const normTitle = normalizeJobTitleForMatch(item.jobTitle)
      const statsCandidate =
        options.zhiyuStatsByJob?.get(item.jobKey) ??
        options.zhiyuStatsByJob?.get(normTitle) ??
        null
      const honestStats =
        statsCandidate && statsCandidate.pushedCount > 0 ? statsCandidate : null

      entries.push({
        jobKey: item.jobKey,
        platform: item.platform,
        jobId: item.jobId,
        jobTitle: item.jobTitle,
        prompt: item.prompt,
        ...(item.platformKeywords ? { platformKeywords: structuredClone(item.platformKeywords) } : {}),
        calibrationStatus: item.calibrationStatus ?? 'calibrating',
        version: item.version ?? 1,
        updatedAt: item.updatedAt,
        lastSeenOnlineAt: item.lastSeenOnlineAt ?? null,
        ...(item.accountId ? { accountId: item.accountId } : {}),
        ...(item.accountLabel ? { accountLabel: item.accountLabel } : {}),
        ...(item.accountName ? { accountName: item.accountName } : {}),
        zhiyuStats: honestStats
      })
    }

    return entries.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
  }

  /**
   * Deep-clones a historical standard (`prompt` + `platformKeywords`) onto a target live job:
   * - Supports cross-platform reuse (e.g. BOSS -> Zhilian) without mutating the source standard.
   * - Strict `(targetPlatform, targetAccountId)` isolation.
   * - Double-confirm overwrite guard (`confirmOverwrite !== true` throws 409 preview when target already has prompt).
   * - Preserves pre-overwrite snapshot in `revisions` for 1-click rollback.
   * - Safety valve: forces `calibrationStatus: 'calibrating'` and NEVER auto-enables `autoPushConfig.enabled`.
   */
  async bindFromHistory(rawInput: BindFromHistoryInput): Promise<BindFromHistoryResult> {
    const validated = bindFromHistoryInputSchema.parse(rawInput)
    const cleanSourceKey = sanitizeExplicitJobKey(validated.sourceJobKey)
    const effectiveAccountId =
      validated.targetPlatform === 'all' ? null : (validated.targetAccountId ?? null)
    const effectiveAccountScope = normalizeJobAccountScope(effectiveAccountId)
    const targetJobKey = validated.targetJobKey
      ? sanitizeExplicitJobKey(validated.targetJobKey)
      : buildJobPromptKey(
          validated.targetPlatform,
          validated.targetJobId ?? null,
          validated.targetJobTitle,
          effectiveAccountId
        )

    return this.runSerialized(async () => {
      const file = await this.readFile()
      const source = file.items.find((item) => item.jobKey === cleanSourceKey)
      if (!source || source.prompt.trim().length === 0) {
        const err = new Error(
          `HISTORICAL_STANDARD_NOT_FOUND: 未找到可用的过往标准（${cleanSourceKey}）`
        ) as Error & { code?: string }
        err.code = 'HISTORICAL_STANDARD_NOT_FOUND'
        throw err
      }

      const existingTarget = file.items.find((item) => item.jobKey === targetJobKey)
      const hasExistingPrompt = Boolean(existingTarget && existingTarget.prompt.trim().length > 0)

      if (hasExistingPrompt && validated.confirmOverwrite !== true) {
        const preview: BindFromHistoryOverwritePreview = {
          requiresOverwriteConfirm: true,
          targetJobKey,
          existingVersion: existingTarget!.version ?? 1,
          existingUpdatedAt: existingTarget!.updatedAt,
          existingPromptPreview: existingTarget!.prompt.slice(0, 260),
          sourceJobKey: source.jobKey,
          sourceJobTitle: source.jobTitle,
          sourcePlatform: source.platform,
          sourceVersion: source.version ?? 1
        }
        const err = new Error(
          `目标在招岗位已有筛选条件（v${preview.existingVersion}），请二次确认覆盖；覆盖前将自动保存原版本快照以支持一键回滚。`
        ) as Error & { code?: string; details?: Record<string, unknown> }
        err.code = 'TARGET_PROMPT_EXISTS_CONFIRM_REQUIRED'
        err.details = preview as unknown as Record<string, unknown>
        throw err
      }

      const nowIso = new Date().toISOString()
      const normTitle = normalizeJobTitleForMatch(validated.targetJobTitle)
      const matchingArchived = file.archivedJobs.find(
        (arch) =>
          arch.jobKey === targetJobKey ||
          (arch.platform === validated.targetPlatform &&
            normalizeJobAccountScope(arch.accountId) === effectiveAccountScope &&
            ((validated.targetJobId && arch.jobId === validated.targetJobId) ||
              (!validated.targetJobId && normalizeJobTitleForMatch(arch.jobTitle) === normTitle)))
      )

      const inheritedStatus: JobPromptLifecycleStatus =
        existingTarget?.jobStatus && existingTarget.jobStatus !== 'unknown'
          ? existingTarget.jobStatus
          : matchingArchived?.jobStatus ?? 'active'
      const inheritedLastSeen =
        existingTarget?.lastSeenOnlineAt ?? matchingArchived?.lastSeenOnlineAt ?? nowIso

      // Deep clone prompt & platformKeywords so subsequent edits NEVER pollute source standard
      const copiedPrompt = String(source.prompt)
      const copiedKeywords = source.platformKeywords
        ? normalizePlatformKeywords(structuredClone(source.platformKeywords))
        : undefined

      const prevVersion = existingTarget?.version ?? (existingTarget ? 1 : 0)
      const nextVersion = existingTarget ? Math.max(1, prevVersion) + 1 : 1

      // Ensure pre-overwrite revision snapshot is preserved for 1-click rollback
      const baseRevisions: JobPromptRevision[] = existingTarget?.revisions
        ? existingTarget.revisions.map((r) => ({
            ...r,
            ...(r.platformKeywords ? { platformKeywords: structuredClone(r.platformKeywords) } : {})
          }))
        : []

      let previousRevisionVersion: number | null = null
      if (hasExistingPrompt && existingTarget) {
        const existingVer = Math.max(1, existingTarget.version ?? 1)
        previousRevisionVersion = existingVer
        const alreadySnapshotted = baseRevisions.some((r) => r.version === existingVer)
        if (!alreadySnapshotted) {
          baseRevisions.unshift({
            version: existingVer,
            prompt: existingTarget.prompt,
            ...(existingTarget.platformKeywords
              ? { platformKeywords: structuredClone(existingTarget.platformKeywords) }
              : {}),
            summary: `覆盖前自动留存快照 v${existingVer}`,
            feedbackCount: 0,
            createdAt: existingTarget.updatedAt
          })
        }
      }

      const sourceVersion = source.version ?? 1
      const boundFrom: JobPromptBoundFrom = {
        jobKey: source.jobKey,
        jobTitle: source.jobTitle,
        platform: source.platform,
        accountId: source.accountId ?? null,
        version: sourceVersion,
        boundAt: nowIso
      }

      const newRevSnapshot: JobPromptRevision = {
        version: nextVersion,
        prompt: copiedPrompt,
        ...(copiedKeywords ? { platformKeywords: structuredClone(copiedKeywords) } : {}),
        summary: `从过往标准库复用：《${source.jobTitle}》(v${sourceVersion})`,
        feedbackCount: 0,
        createdAt: nowIso
      }
      const nextRevisions = [
        newRevSnapshot,
        ...baseRevisions.filter((r) => r.version !== nextVersion)
      ].slice(0, MAX_REVISIONS_PER_JOB)

      // Auto-push hard safety valve: NEVER auto-enable autoPushConfig on bound job!
      const nextAutoPushConfig: JobAutoPushConfig | null = existingTarget?.autoPushConfig
        ? {
            ...existingTarget.autoPushConfig,
            reviewerIds: [...existingTarget.autoPushConfig.reviewerIds],
            reviewerProfiles: existingTarget.autoPushConfig.reviewerProfiles.map((p) => ({ ...p })),
            enabled: false,
            enabledAt: null,
            updatedAt: nowIso
          }
        : null

      const resolvedAccountId =
        validated.targetPlatform === 'all'
          ? null
          : (effectiveAccountId ?? existingTarget?.accountId ?? matchingArchived?.accountId ?? null)
      const resolvedAccountLabel =
        validated.targetPlatform === 'all'
          ? null
          : (validated.targetAccountLabel ??
            existingTarget?.accountLabel ??
            matchingArchived?.accountLabel ??
            null)
      const resolvedAccountName =
        validated.targetPlatform === 'all'
          ? null
          : (validated.targetAccountName ??
            existingTarget?.accountName ??
            matchingArchived?.accountName ??
            null)

      const record: JobPromptRecord = {
        jobKey: targetJobKey,
        platform: validated.targetPlatform,
        jobId: validated.targetJobId ?? existingTarget?.jobId ?? matchingArchived?.jobId ?? null,
        jobTitle: validated.targetJobTitle,
        prompt: copiedPrompt,
        updatedAt: nowIso,
        jobStatus: inheritedStatus,
        lastSeenOnlineAt: inheritedLastSeen,
        ...(copiedKeywords ? { platformKeywords: copiedKeywords } : {}),
        calibrationStatus: 'calibrating',
        version: nextVersion,
        revisions: nextRevisions,
        calibratedAt: existingTarget?.calibratedAt ?? null,
        ...(existingTarget?.handedOverAt ? { handedOverAt: existingTarget.handedOverAt } : {}),
        autoPushConfig: nextAutoPushConfig,
        boundFrom,
        ...(resolvedAccountId ? { accountId: resolvedAccountId } : {}),
        ...(resolvedAccountLabel ? { accountLabel: resolvedAccountLabel } : {}),
        ...(resolvedAccountName ? { accountName: resolvedAccountName } : {})
      }

      const shadowedLegacyItems =
        validated.targetPlatform === 'all' && !validated.targetJobId
          ? await this.findSingleAccountShadowedLegacyItems(file, targetJobKey, normTitle)
          : []
      const retiredLegacyKeys = new Set(shadowedLegacyItems.map((item) => item.jobKey))
      const nextArchivedJobs =
        shadowedLegacyItems.length > 0
          ? this.ensureLegacyArchivedSnapshots(file.archivedJobs, shadowedLegacyItems, nowIso)
          : file.archivedJobs
      const nextItems = file.items.filter(
        (item) => item.jobKey !== targetJobKey && !retiredLegacyKeys.has(item.jobKey)
      )
      nextItems.unshift(record)
      await this.writeFile({
        version: 1,
        updatedAt: nowIso,
        items: nextItems,
        archivedJobs: nextArchivedJobs,
        slotSyncMeta: file.slotSyncMeta
      })

      return {
        item: record,
        overwroteExisting: hasExistingPrompt,
        previousRevisionVersion,
        boundFrom
      }
    })
  }

  /**
   * Read-only slot-scoped snapshot of active vs offline platform jobs.
   * `hasFreshCompleteSnapshot` is true ONLY when `reconcileLiveJobs` completed a full online sync
   * (`skipOfflineReconcile !== true`) for this `(platform, accountId)` within `maxAgeMs` (default 7 days).
   */
  async getSlotOnlineJobsSnapshot(
    platform: PlatformId,
    accountId?: string | null,
    maxAgeMs = 7 * 86_400_000,
    nowMs = Date.now()
  ): Promise<SlotOnlineJobsSnapshot> {
    const file = await this.readFile()
    const accScope = normalizeJobAccountScope(accountId)
    const metaKey = `${platform}:${accScope}`
    const meta = file.slotSyncMeta?.[metaKey] ?? null
    const syncedAtMs = meta?.syncedAt ? Date.parse(meta.syncedAt) : Number.NaN
    const hasFreshCompleteSnapshot = Boolean(
      meta &&
        meta.complete === true &&
        Number.isFinite(syncedAtMs) &&
        nowMs - syncedAtMs <= maxAgeMs
    )

    const activeJobIds = new Set<string>()
    const offlineJobIds = new Set<string>()
    const jobTitlesById = new Map<string, string>()

    for (const entry of file.archivedJobs) {
      if (entry.platform !== platform) continue
      if (normalizeJobAccountScope(entry.accountId) !== accScope) continue
      const cleanId = (entry.jobId ?? '').trim()
      if (!cleanId) continue
      if (entry.jobTitle?.trim()) {
        jobTitlesById.set(cleanId, entry.jobTitle.trim())
      }
      if (entry.jobStatus === 'active') {
        activeJobIds.add(cleanId)
        offlineJobIds.delete(cleanId)
      } else if (entry.jobStatus === 'offline' && !activeJobIds.has(cleanId)) {
        offlineJobIds.add(cleanId)
      }
    }

    for (const item of file.items) {
      if (item.platform !== platform) continue
      if (normalizeJobAccountScope(item.accountId) !== accScope) continue
      const cleanId = (item.jobId ?? '').trim()
      if (!cleanId) continue
      if (item.jobTitle?.trim() && !jobTitlesById.has(cleanId)) {
        jobTitlesById.set(cleanId, item.jobTitle.trim())
      }
      if (item.jobStatus === 'active') {
        activeJobIds.add(cleanId)
        offlineJobIds.delete(cleanId)
      } else if (item.jobStatus === 'offline' && !activeJobIds.has(cleanId)) {
        offlineJobIds.add(cleanId)
      }
    }

    return {
      hasFreshCompleteSnapshot,
      activeJobIds,
      offlineJobIds,
      jobTitlesById,
      syncedAt: meta?.syncedAt ?? null
    }
  }

  /**
   * Aggregates unique discoverable jobs across saved prompts, live platform jobs, archived jobs,
   * and local TalentPoolStore jobs — preserving strict per-account separation (Plan A).
   * Pass `includeUnconfiguredOffline: false` to hide unconfigured offline shells and orphan talent-pool jobs.
   */
  async listAvailableJobs(
    options: {
      talentPoolStore?: TalentPoolStore
      liveJobs?: readonly LiveJobDiscoveryItem[]
      platform?: JobPromptPlatform
      accountId?: string
      includeUnconfiguredOffline?: boolean
      disabledPlatforms?: readonly PlatformId[]
    } = {}
  ): Promise<AvailableJobOption[]> {
    const file = await this.readFile()
    const includeUnconfiguredOffline = options.includeUnconfiguredOffline ?? true
    const disabledSet = new Set<PlatformId>(normalizeDisabledPlatforms(options.disabledPlatforms))
    const filterAccountScope =
      options.accountId && options.accountId.trim()
        ? normalizeJobAccountScope(options.accountId)
        : null
    const savedItems = file.items.filter((item) => {
      if (item.platform !== 'all' && disabledSet.has(item.platform)) return false
      if (options.platform && !platformMatches(item.platform, options.platform)) return false
      if (filterAccountScope && item.platform !== 'all') {
        return normalizeJobAccountScope(item.accountId) === filterAccountScope
      }
      return true
    })
    const archivedItems = file.archivedJobs.filter((item) => {
      if (item.platform !== 'all' && disabledSet.has(item.platform)) return false
      if (options.platform && !platformMatches(item.platform, options.platform)) return false
      if (filterAccountScope && item.platform !== 'all') {
        return normalizeJobAccountScope(item.accountId) === filterAccountScope
      }
      return true
    })

    const result: AvailableJobOption[] = []
    const byScopedId = new Map<string, AvailableJobOption>()
    const byScopedTitleOnly = new Map<string, AvailableJobOption>()
    const byScopedTitleAny = new Map<string, AvailableJobOption>()

    const scopeOf = (platform: JobPromptPlatform, accountId?: string | null): string =>
      platform === 'all' ? 'all' : `${platform}@${normalizeJobAccountScope(accountId)}`

    const registerKeys = (opt: AvailableJobOption) => {
      const sc = scopeOf(opt.platform, opt.accountId)
      if (opt.jobId) {
        byScopedId.set(`${sc}:${opt.jobId}`, opt)
      }
      const normTitle = normalizeJobTitleForMatch(opt.jobTitle)
      if (normTitle) {
        if (!opt.jobId && !byScopedTitleOnly.has(`${sc}:${normTitle}`)) {
          byScopedTitleOnly.set(`${sc}:${normTitle}`, opt)
        }
        if (!byScopedTitleAny.has(`${sc}:${normTitle}`)) {
          byScopedTitleAny.set(`${sc}:${normTitle}`, opt)
        }
      }
    }

    const findExisting = (
      platform: JobPromptPlatform,
      accountId: string | null | undefined,
      jobId: string | null,
      jobTitle: string
    ): AvailableJobOption | undefined => {
      const sc = scopeOf(platform, accountId)
      const normTitle = normalizeJobTitleForMatch(jobTitle)
      if (jobId) {
        const exact = byScopedId.get(`${sc}:${jobId}`)
        if (exact) return exact
        // Only merge into a legacy title-only entry (`!existing.jobId`), NEVER collapse two
        // same-title jobs with distinct jobIds (e.g. social vs campus on the same platform).
        if (normTitle) {
          const titleOnly = byScopedTitleOnly.get(`${sc}:${normTitle}`)
          if (titleOnly && !titleOnly.jobId) return titleOnly
        }
        return undefined
      }
      if (normTitle) {
        return byScopedTitleOnly.get(`${sc}:${normTitle}`) ?? byScopedTitleAny.get(`${sc}:${normTitle}`)
      }
      return undefined
    }

    // 1. Saved prompts first (authoritative keys & hasPrompt flags)
    for (const item of savedItems) {
      const opt: AvailableJobOption = {
        jobKey: item.jobKey,
        platform: item.platform,
        jobId: item.jobId,
        jobTitle: item.jobTitle,
        hasPrompt: item.prompt.trim().length > 0,
        source: 'saved',
        updatedAt: item.updatedAt,
        jobStatus: item.jobStatus ?? 'unknown',
        lastSeenOnlineAt: item.lastSeenOnlineAt ?? null,
        ...(item.calibrationStatus ? { calibrationStatus: item.calibrationStatus } : {}),
        ...(item.version ? { version: item.version } : {}),
        ...(item.calibrationStatus === 'calibrated' &&
        item.autoPushConfig?.enabled &&
        item.autoPushConfig.reviewerIds.length > 0
          ? { autoPushEnabled: true }
          : {}),
        ...(item.boundFrom ? { boundFrom: item.boundFrom } : {}),
        ...(item.accountId ? { accountId: item.accountId } : {}),
        ...(item.accountLabel ? { accountLabel: item.accountLabel } : {}),
        ...(item.accountName ? { accountName: item.accountName } : {})
      }
      result.push(opt)
      registerKeys(opt)
    }

    // 2. Live platform jobs (always active; merge jobId/status into same-account saved entries without overwriting prompts)
    if (options.liveJobs?.length) {
      const nowIso = new Date().toISOString()
      for (const live of options.liveJobs) {
        const platform: JobPromptPlatform = live.platform ?? 'liepin'
        if (!platformMatches(platform, options.platform)) continue
        const cleanTitle = live.jobTitle.trim()
        const cleanId = (live.jobId ?? '').trim() || null
        if (!cleanTitle) continue

        const existing = findExisting(platform, live.accountId, cleanId, cleanTitle)
        if (existing) {
          if (!existing.jobId && cleanId) {
            existing.jobId = cleanId
            byScopedId.set(`${scopeOf(existing.platform, existing.accountId)}:${cleanId}`, existing)
          }
          existing.jobStatus = 'active'
          existing.lastSeenOnlineAt = existing.lastSeenOnlineAt ?? nowIso
          if (!existing.accountId && live.accountId) existing.accountId = live.accountId
          if (!existing.accountLabel && live.accountLabel) existing.accountLabel = live.accountLabel
          if (!existing.accountName && live.accountName) existing.accountName = live.accountName
          if (live.recruitmentType && (!existing.recruitmentType || existing.recruitmentType === 'unknown')) {
            existing.recruitmentType = live.recruitmentType
          }
          if (existing.jobTypeCode === undefined && live.jobTypeCode !== undefined) {
            existing.jobTypeCode = live.jobTypeCode
          }
          if (existing.roleKey === undefined && live.roleKey !== undefined) {
            existing.roleKey = live.roleKey
          }
          continue
        }
        const opt: AvailableJobOption = {
          jobKey: buildJobPromptKey(platform, cleanId, cleanTitle, live.accountId),
          platform,
          jobId: cleanId,
          jobTitle: cleanTitle,
          hasPrompt: false,
          source: platform === 'liepin' ? 'live_liepin' : 'live_platform',
          updatedAt: null,
          jobStatus: 'active',
          lastSeenOnlineAt: nowIso,
          ...(live.accountId ? { accountId: live.accountId } : {}),
          ...(live.accountLabel ? { accountLabel: live.accountLabel } : {}),
          ...(live.accountName ? { accountName: live.accountName } : {}),
          ...(live.recruitmentType ? { recruitmentType: live.recruitmentType } : {}),
          ...(live.jobTypeCode !== undefined ? { jobTypeCode: live.jobTypeCode } : {}),
          ...(live.roleKey !== undefined ? { roleKey: live.roleKey } : {})
        }
        result.push(opt)
        registerKeys(opt)
      }
    }

    // 3. Archived historical synced jobs (retains offline jobs even when no prompt was ever saved)
    for (const arch of archivedItems) {
      const existing = findExisting(arch.platform, arch.accountId, arch.jobId, arch.jobTitle)
      if (existing) {
        if (!existing.jobId && arch.jobId) {
          existing.jobId = arch.jobId
          byScopedId.set(`${scopeOf(existing.platform, existing.accountId)}:${arch.jobId}`, existing)
        }
        if (!existing.jobStatus || existing.jobStatus === 'unknown') {
          existing.jobStatus = arch.jobStatus
        }
        if (!existing.lastSeenOnlineAt && arch.lastSeenOnlineAt) {
          existing.lastSeenOnlineAt = arch.lastSeenOnlineAt
        }
        if (!existing.accountId && arch.accountId) existing.accountId = arch.accountId
        if (!existing.accountLabel && arch.accountLabel) existing.accountLabel = arch.accountLabel
        if (!existing.accountName && arch.accountName) existing.accountName = arch.accountName
        if (arch.recruitmentType && (!existing.recruitmentType || existing.recruitmentType === 'unknown')) {
          existing.recruitmentType = arch.recruitmentType
        }
        if (existing.jobTypeCode === undefined && arch.jobTypeCode !== undefined) {
          existing.jobTypeCode = arch.jobTypeCode
        }
        if (existing.roleKey === undefined && arch.roleKey !== undefined) {
          existing.roleKey = arch.roleKey
        }
        continue
      }
      if (!includeUnconfiguredOffline && arch.jobStatus === 'offline') {
        continue
      }
      const opt: AvailableJobOption = {
        jobKey: arch.jobKey,
        platform: arch.platform,
        jobId: arch.jobId,
        jobTitle: arch.jobTitle,
        hasPrompt: false,
        source: 'archived',
        updatedAt: null,
        jobStatus: arch.jobStatus,
        lastSeenOnlineAt: arch.lastSeenOnlineAt,
        ...(arch.accountId ? { accountId: arch.accountId } : {}),
        ...(arch.accountLabel ? { accountLabel: arch.accountLabel } : {}),
        ...(arch.accountName ? { accountName: arch.accountName } : {}),
        ...(arch.recruitmentType ? { recruitmentType: arch.recruitmentType } : {}),
        ...(arch.jobTypeCode !== undefined ? { jobTypeCode: arch.jobTypeCode } : {}),
        ...(arch.roleKey !== undefined ? { roleKey: arch.roleKey } : {})
      }
      result.push(opt)
      registerKeys(opt)
    }

    // 4. Local TalentPoolStore jobs (excluded when `includeUnconfiguredOffline === false` so orphan pool jobs don't pollute drawer)
    if (options.talentPoolStore && includeUnconfiguredOffline) {
      const pool = await options.talentPoolStore.listTalentPool().catch(() => null)
      if (pool?.items.length) {
        for (const entry of pool.items) {
          const platform: JobPromptPlatform = entry.platform
          if (disabledSet.has(platform)) continue
          if (!platformMatches(platform, options.platform)) continue
          const cleanTitle = entry.latestJobTitle?.trim() || ''
          const cleanId =
            entry.latestJobKey && /^\d+$/.test(entry.latestJobKey.trim())
              ? entry.latestJobKey.trim()
              : null
          if (!cleanTitle) continue

          const existing = findExisting(platform, entry.accountId, cleanId, cleanTitle)
          if (existing) {
            if (!existing.jobId && cleanId) {
              existing.jobId = cleanId
              byScopedId.set(`${scopeOf(existing.platform, existing.accountId)}:${cleanId}`, existing)
            }
            continue
          }

          const opt: AvailableJobOption = {
            jobKey: buildJobPromptKey(platform, cleanId, cleanTitle, entry.accountId),
            platform,
            jobId: cleanId,
            jobTitle: cleanTitle,
            hasPrompt: false,
            source: 'talent_pool',
            updatedAt: null,
            jobStatus: 'unknown',
            lastSeenOnlineAt: null,
            ...(entry.accountId ? { accountId: entry.accountId } : {}),
            ...(entry.accountLabel ? { accountLabel: entry.accountLabel } : {})
          }
          result.push(opt)
          registerKeys(opt)
        }
      }
    }

    const statusRank = (status?: JobPromptLifecycleStatus): number =>
      status === 'active' ? 0 : status === 'offline' ? 2 : 1

    const sourceRank = (s: AvailableJobOption['source']): number =>
      s === 'saved' ? 0 : s === 'live_liepin' || s === 'live_platform' ? 1 : s === 'archived' ? 2 : 3

    const filteredResult = includeUnconfiguredOffline
      ? result
      : result.filter((opt) => !(opt.jobStatus === 'offline' && !opt.hasPrompt))

    return filteredResult.sort((a, b) => {
      const srDiff = statusRank(a.jobStatus) - statusRank(b.jobStatus)
      if (srDiff !== 0) return srDiff
      if (a.hasPrompt !== b.hasPrompt) return a.hasPrompt ? -1 : 1
      if (a.hasPrompt && b.hasPrompt && a.updatedAt && b.updatedAt) {
        return Date.parse(b.updatedAt) - Date.parse(a.updatedAt)
      }
      if (sourceRank(a.source) !== sourceRank(b.source)) {
        return sourceRank(a.source) - sourceRank(b.source)
      }
      return a.jobTitle.localeCompare(b.jobTitle, 'zh-CN')
    })
  }
}

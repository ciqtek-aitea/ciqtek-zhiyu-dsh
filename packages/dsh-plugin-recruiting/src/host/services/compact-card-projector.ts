import fs from 'node:fs/promises'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type {
  BossPaidSearchPolicyInfo,
  CalibrationKeywordNotice,
  CrossJobBacklogNotice,
  JobPromptRecord,
  PlatformId,
  TalentPoolArchivedAttachmentVersion
} from '../../shared/types.js'
import type {
  InboxAttachmentState,
  InboxReplyTriageState,
  InboxThreadReconcileRecord
} from './inbox-reconcile-store.js'
import type { TalentPoolStore } from './talent-pool-store.js'

export type CandidateLedgerStatus =
  | 'fresh'
  | 'already_greeted'
  | 'already_reviewed_reject'
  | 'already_in_pool'

export interface CandidateLedgerPoolEntry {
  decision?: string
  hasGreeted?: boolean
  sourcingChannel?: string
  hasOriginalAttachment?: boolean
  updatedAt?: string
}

export interface VerifiedAttachmentLedgerMeta {
  canonicalUid: string
  accountId: string
  archivedAt: string | null
  archivedAtMs: number | null
  sha256: string | null
  filename: string | null
  localPath: string | null
  sizeBytes: number | null
  mimeType: string | null
  attachmentIds: readonly string[]
  archivedVersions: readonly TalentPoolArchivedAttachmentVersion[]
  aliases: readonly string[]
}

export interface CandidateLedgerLookup {
  readonly platform: PlatformId
  readonly greetedUids: ReadonlyMap<string, string>
  readonly greetedAtMs: ReadonlyMap<string, number>
  readonly verifiedAttachmentUids: ReadonlySet<string>
  readonly verifiedAttachmentMetaByUid?: ReadonlyMap<string, VerifiedAttachmentLedgerMeta>
  readonly inboundUids: ReadonlySet<string>
  readonly rejectedUids: ReadonlyMap<string, string>
  readonly poolUids: ReadonlyMap<string, CandidateLedgerPoolEntry>
  readonly aliasToUid: ReadonlyMap<string, string>
  readonly uidToAliases: ReadonlyMap<string, ReadonlySet<string>>
  resolveCanonicalUid: (uid?: string | null, candidateRef?: string | null) => string | null
  resolveStatus: (
    uid?: string | null,
    candidateRef?: string | null
  ) => { status: CandidateLedgerStatus; skipReason?: string }
  hasConversationOrInbound: (uid?: string | null, candidateRef?: string | null) => boolean
}

export interface CompactCandidateCard {
  idx: number
  platform: PlatformId
  uid: string | null
  candidateRef: string | null
  name?: string
  age?: number | string
  expYears?: string
  edu?: string
  school?: string
  city?: string
  expectCity?: string
  salary?: string
  active?: string
  recentRole?: string
  tags?: string[]
  // Zhilian mandatory protocol fields (resume/detail, greet, export-online-resume)
  resumeNumber?: string
  resumeLanguage?: string
  resumeK?: string
  resumeT?: string
  resumeVersion?: string
  jobNumber?: string
  context?: 'search' | 'recommend'
  // BOSS mandatory protocol fields (resume expanded/v2, greet, request/accept-attachment)
  securityId?: string
  encryptGeekId?: string
  encryptJobId?: string
  expectId?: string
  lid?: string
  suid?: string
  geekSource?: number
  searchChatCardCostCount?: number
  // Liepin & 51job mandatory protocol fields (resume, greet, send, request-attachment)
  jobId?: string
  source?: string
  hasChatSession?: boolean
  ledgerStatus: CandidateLedgerStatus
  skipReason?: string
}

export interface SourcingPendingEvaluationSummary {
  fetchedTotal: number
  freshTotal: number
  visibleCount: number
  unshownFreshCount: number
  alreadyProcessedCount: number
  unshownUidsSample?: string[]
}

export interface CompactSourcingProjectionResult {
  platform: PlatformId
  mode: 'search' | 'recommend'
  totalReturned: number
  freshCount: number
  alreadyContactedOrReviewedCount: number
  inlineCount: number
  visibleCount: number
  inlineTruncatedCount: number
  unshownFreshCount: number
  pendingEvaluationSummary?: SourcingPendingEvaluationSummary
  freshCards: CompactCandidateCard[]
  items: CompactCandidateCard[]
  /** When `freshCount === 0`, up to 5 already-processed compact samples kept strictly separate from fresh `items`. */
  processedSampleItems?: CompactCandidateCard[]
  /** Opaque non-PII batch identifier bound to this immutable page snapshot for stable localOffset slicing. */
  batchToken?: string
  /** Non-enumerable full immutable ordered fresh snapshot from this page (for localOffset caching). */
  freshCardsSnapshot?: readonly CompactCandidateCard[]
  /** Zero-based offset into the current page's fresh card list (for local continuation of unshown cards). */
  localOffset?: number
  /** Next offset to pass as `localOffset` to retrieve remaining unshown fresh cards without network calls. */
  nextLocalOffset?: number | null
  /** True when additional fresh cards from this already-fetched page remain unshown locally. */
  hasMoreLocalUnshown?: boolean
  /** A06: True when a caller requested a `localOffset` beyond the immutable fresh snapshot length. */
  offsetOutOfRange?: boolean
  pagination: Record<string, unknown>
  artifactPath?: string
  jobPrompt?: unknown
  calibrationKeywordNotice?: CalibrationKeywordNotice
  searchTip?: string
  keywordOptimization?: unknown
  sortMode?: string
  complementarySort?: string
  cursor?: unknown
  exhausted?: boolean
  hardExhausted?: boolean
  hasMore?: boolean
  hit1000Cap?: boolean
  totalCount?: number | null
  foundTotal?: number | null
  pageNo?: number
  pageSize?: number
  continuation?: string | null
  bossPaidSearchPolicy?: BossPaidSearchPolicyInfo
  compactProjected: true
}

export type InboxUnreadState = 'verified' | 'partial_unread' | 'unverified_fallback'

export interface InboxOriginCounts {
  recruiterInitiated: number
  candidateInitiated: number
  unknown: number
}

export interface LedgerBackstopCandidate {
  platform: PlatformId
  uid: string
  candidateRef: string | null
  jobId?: string | null
  greetedAt: string
  lastCheckedAt: string | null
  reason: 'greeted_within_72h_no_verified_attachment'
}

export interface InboxReconcileSummary {
  pendingAttachmentCount: number
  pendingReplyCount: number
  otherJobPendingAttachmentCount: number
  backstopCount: number
  backstopSkippedReason?: string | null
  didAllTabSweep?: boolean
  recommendedHistoryChecks?: Array<{
    uid: string
    candidateRef: string | null
    origin?: string
    reason: string
  }>
}

export interface CompactInboxItem {
  platform: PlatformId
  uid: string | null
  candidateRef: string | null
  name?: string
  jobTitle?: string
  jobNumber?: string
  jobId?: string
  encryptJobId?: string
  resumeNumber?: string
  resumeLanguage?: string
  securityId?: string
  encryptUid?: string
  friendSource?: number
  oppositeImId?: string
  sessionType?: string
  hasChatSession?: boolean
  unreadCount: number | null
  hasAttachmentHint: boolean
  hasExplicitAttachmentCard?: boolean
  hasAttachmentTextHint?: boolean
  attachmentVerificationRequired?: boolean
  isConfirmedNonAttachmentMessage?: boolean
  lastMessageType?: number | null
  lastMessageFingerprint?: string | null
  attachmentIdText?: string | null
  pendingResumeAccept?: boolean
  lastMessage?: string
  lastSenderType?: 'CANDIDATE' | 'STAFF' | 'SYSTEM' | null
  lastMsgTime?: string
  origin?: string
  conversationId?: string
  candidateState?: string
  latestMessageId?: string
  isNewOrChanged?: boolean
  tsChanged?: boolean
  inTargetJobScope?: boolean
  attachmentState?: InboxAttachmentState
  replyTriageState?: InboxReplyTriageState
  /** Item #558 Round 2: Isolated per-candidate review action (`VERIFY_SESSION` / `VERIFY_ATTACHMENT` / `VERIFY_ORIGINAL_REQUEST`). */
  reviewAction?: string
  sessionConflict?: boolean
  verifyAttachment?: boolean
  pendingEvidence?: readonly Record<string, unknown>[]
  originalRequestId?: string
  ledgerStatus: CandidateLedgerStatus
  skipReason?: string
}

export interface CompactInboxProjectionResult {
  platform: PlatformId
  mode?: 'reconcile' | 'incremental' | 'full'
  totalReturned: number
  unreadTotal: number | null
  unreadState: InboxUnreadState
  unknownUnreadSessions: number
  unreadWarningZh?: string
  count: number
  inlineTruncatedCount: number
  byOriginCounts: InboxOriginCounts
  omittedByOrigin: InboxOriginCounts
  items: CompactInboxItem[]
  otherJobPendingAttachments?: CompactInboxItem[]
  crossJobBacklogNotice?: CrossJobBacklogNotice
  ledgerBackstopCandidates?: LedgerBackstopCandidate[]
  reconcileSummary?: InboxReconcileSummary
  partialUnread?: boolean
  /** Item #558 Round 2: Communication partial / isolated review metadata (NEVER treat partial as fully completed). */
  partial?: boolean
  reviewCode?: string
  reportPath?: string
  verifySessionUids?: string[]
  verifyAttachmentUids?: string[]
  /** Item #558 Round 2 Sec 3: Candidates requiring original request verification EVEN when succeeded/partial=false! */
  verifyOriginalRequestUids?: string[]
  requiresOriginalRequestReview?: boolean
  pendingEvidenceCount?: number
  pendingEvidence?: readonly Record<string, unknown>[]
  nativeUnreadFallbackReason?: string
  artifactPath?: string
  incremental?: boolean
  watermarkUsed?: boolean
  pagesFetched?: number
  newOrChangedCount?: number
  stoppedAtWatermark?: boolean
  hydratedCount?: number
  skippedUnchangedCount?: number
  totalIndexContacts?: number
  baselineRefreshed?: boolean
  fallbackReason?: string
  complete?: boolean
  hasMore?: boolean
  /** Item #766: Explicit benign pagination cap indicator (distinct from auth/network/review failures). */
  paginatedTruncation?: boolean
  truncationCategory?: string
  nonAuthFailure?: boolean
  nextPageByOrigin?: Record<string, number>
  newOrChangedSessionIds?: string[]
  resolvedFilters?: unknown
  compactProjected: true
}

export interface AttachmentsPreGuardResult {
  allowed: boolean
  code?: 'NO_CONVERSATION_WITH_CANDIDATE' | 'NO_NEW_INBOUND_SINCE_LAST_CHECK'
  message?: string
}

export const DEFAULT_MAX_INLINE_BYTES = 7_500
export const DEFAULT_ATTACHMENTS_RECHECK_WINDOW_MS = 25 * 60_000

const SHORT_DATE_RE = /^\d{4}-\d{2}-\d{2}/

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function pickStr(obj: Record<string, unknown> | null | undefined, keys: readonly string[]): string | null {
  if (!obj) return null
  for (const key of keys) {
    const v = obj[key]
    if (typeof v === 'string' && v.trim()) return v.trim()
    if (typeof v === 'number' && Number.isFinite(v)) return String(v)
  }
  return null
}

function pickNum(obj: Record<string, unknown> | null | undefined, keys: readonly string[]): number | null {
  if (!obj) return null
  for (const key of keys) {
    const v = obj[key]
    if (typeof v === 'number' && Number.isFinite(v)) return Math.trunc(v)
    if (typeof v === 'string' && v.trim() && Number.isFinite(Number(v))) {
      return Math.trunc(Number(v))
    }
  }
  return null
}

function shortDate(iso: string | null | undefined): string {
  if (!iso) return ''
  const m = SHORT_DATE_RE.exec(iso)
  return m ? m[0].slice(5) : ''
}

function clampText(text: string | null | undefined, maxLen: number): string | undefined {
  if (!text) return undefined
  const cleaned = text.replace(/\s+/g, ' ').trim()
  if (!cleaned) return undefined
  return cleaned.length <= maxLen ? cleaned : `${cleaned.slice(0, Math.max(1, maxLen - 1))}…`
}

function extractTags(rec: Record<string, unknown>, maxTags = 5): string[] | undefined {
  const out: string[] = []
  const pushTag = (v: unknown) => {
    if (out.length >= maxTags) return
    if (typeof v === 'string') {
      const clean = v.replace(/<[^>]*>/g, '').trim()
      if (clean && clean.length <= 24 && !out.includes(clean)) out.push(clean)
      return
    }
    const obj = asRecord(v)
    if (obj) {
      const label = pickStr(obj, ['name', 'label', 'tagName', 'text', 'title'])
      if (label && label.length <= 24 && !out.includes(label)) out.push(label)
    }
  }

  for (const key of ['tags', 'skillTags', 'highlights', 'keywords', 'geekTags']) {
    const arr = rec[key]
    if (Array.isArray(arr)) {
      for (const item of arr) pushTag(item)
    }
  }
  return out.length > 0 ? out : undefined
}

function extractRecentRole(rec: Record<string, unknown>): string | undefined {
  const direct = pickStr(rec, ['recentRole', 'lastWork', 'latestWork', 'recentWork', 'workSummary'])
  if (direct) return clampText(direct, 72)

  const works =
    (Array.isArray(rec.workExperiences) && rec.workExperiences) ||
    (Array.isArray(rec.works) && rec.works) ||
    (Array.isArray(rec.workExpList) && rec.workExpList) ||
    (Array.isArray(rec.geekWorks) && rec.geekWorks) ||
    null

  if (works && works.length > 0) {
    const first = asRecord(works[0])
    if (first) {
      const title = pickStr(first, ['jobTitle', 'positionName', 'position', 'title', 'role'])
      const company = pickStr(first, ['companyName', 'company', 'orgName'])
      const range = pickStr(first, ['timeRange', 'period', 'duration'])
      const parts = [title, company ? `@ ${company}` : null, range ? `(${range})` : null].filter(Boolean)
      if (parts.length > 0) return clampText(parts.join(' '), 72)
    }
  }

  const company = pickStr(rec, ['companyName', 'lastCompany', 'currentCompany'])
  const title = pickStr(rec, ['positionName', 'jobTitle', 'expectPositionName', 'lastTitle'])
  if (title || company) {
    return clampText([title, company ? `@ ${company}` : null].filter(Boolean).join(' '), 72)
  }
  return undefined
}

function extractEduAndSchool(rec: Record<string, unknown>): { edu?: string; school?: string } {
  let edu = pickStr(rec, ['edu', 'degree', 'degreeName', 'education', 'educationLabel', 'eduLevel']) ?? undefined
  let school = pickStr(rec, ['school', 'schoolName', 'university', 'college']) ?? undefined

  const edus =
    (Array.isArray(rec.educationExperiences) && rec.educationExperiences) ||
    (Array.isArray(rec.educations) && rec.educations) ||
    (Array.isArray(rec.geekEdus) && rec.geekEdus) ||
    null
  if (edus && edus.length > 0) {
    const first = asRecord(edus[0])
    if (first) {
      if (!edu) edu = pickStr(first, ['educationLabel', 'degreeName', 'degree', 'edu']) ?? undefined
      if (!school) school = pickStr(first, ['schoolName', 'school', 'college']) ?? undefined
    }
  }
  return {
    edu: clampText(edu, 16),
    school: clampText(school, 28)
  }
}

function extractCityInfo(rec: Record<string, unknown>): { city?: string; expectCity?: string } {
  const city = pickStr(rec, ['city', 'cityName', 'currentCity', 'currentCityName', 'workCity'])
  let expectCity = pickStr(rec, ['expectCity', 'expectCityName', 'desiredCity', 'desiredCityName', 'expectLocationName'])
  if (!expectCity && Array.isArray(rec.purposes) && rec.purposes.length > 0) {
    const p0 = asRecord(rec.purposes[0])
    expectCity = pickStr(p0, ['cityName', 'expectCityName', 'location'])
  }
  if (!expectCity && Array.isArray(rec.intentResults) && rec.intentResults.length > 0) {
    const i0 = asRecord(rec.intentResults[0])
    expectCity = pickStr(i0, ['cityName', 'desiredCityName'])
  }
  return {
    city: clampText(city, 16),
    expectCity: clampText(expectCity, 16)
  }
}

function buildCompactCard(
  platform: PlatformId,
  rawEntry: Record<string, unknown>,
  idx: number,
  ledgerIndex: CandidateLedgerLookup,
  mode: 'search' | 'recommend',
  fallbackJobId?: string
): CompactCandidateCard {
  const innerCard =
    asRecord(rawEntry.geekCard) ??
    asRecord(rawEntry.card) ??
    asRecord(rawEntry.cardSummary)
  const rawObj = asRecord(rawEntry.raw)
  const rawGeekCard = asRecord(rawObj?.geekCard) ?? asRecord(rawObj?.card)
  const userObj = asRecord(rawEntry.user) ?? asRecord(rawEntry.candidate)
  const resumeObj = asRecord(rawEntry.resume)

  const numericZhilianUid =
    platform === 'zhilian'
      ? [
          pickStr(rawEntry, ['userMasterId', 'userId', 'uid', 'rawUid']),
          pickStr(userObj, ['userMasterId', 'userId', 'id', 'uid'])
        ].find((v): v is string => Boolean(v && /^\d+$/.test(v)))
      : undefined

  const uid =
    numericZhilianUid ??
    pickStr(rawEntry, ['uid', 'userId', 'userMasterId', 'geekId', 'candidateId', 'rawUid', 'raw_uid', 'id']) ??
    pickStr(innerCard, ['geekId', 'uid', 'userId']) ??
    pickStr(rawGeekCard, ['geekId', 'uid', 'userId']) ??
    pickStr(userObj, ['uid', 'userId', 'userMasterId', 'id'])

  const resumeNumber =
    pickStr(rawEntry, ['resumeNumber', 'resumeId', 'resId']) ??
    pickStr(resumeObj, ['resumeNumber', 'resumeId']) ??
    pickStr(userObj, ['resumeNumber', 'resumeId'])

  const securityId =
    pickStr(rawEntry, ['securityId']) ??
    pickStr(innerCard, ['securityId']) ??
    pickStr(rawGeekCard, ['securityId']) ??
    undefined

  const encryptGeekId =
    pickStr(rawEntry, ['encryptGeekId', 'encGeekId', 'encryptUid']) ??
    pickStr(innerCard, ['encryptGeekId', 'encGeekId', 'encryptUid']) ??
    pickStr(rawGeekCard, ['encryptGeekId', 'encGeekId', 'encryptUid']) ??
    undefined

  const candidateRef =
    pickStr(rawEntry, ['candidateRef', 'securityId', 'resumeNumber', 'encryptGeekId', 'encryptUid']) ??
    securityId ??
    encryptGeekId ??
    resumeNumber ??
    uid

  const name =
    clampText(
      pickStr(rawEntry, ['name', 'candidateName', 'geekName', 'userName']) ??
        pickStr(innerCard, ['geekName', 'name']) ??
        pickStr(userObj, ['name', 'userName']),
      24
    )

  const age =
    pickNum(rawEntry, ['age']) ??
    pickNum(innerCard, ['age']) ??
    pickStr(rawEntry, ['ageDesc']) ??
    pickStr(innerCard, ['ageDesc']) ??
    undefined

  const expYears = clampText(
    pickStr(rawEntry, ['expYears', 'workYears', 'workYearDesc', 'experience', 'geekWorkYear', 'workYear']) ??
      pickStr(innerCard, ['geekWorkYear', 'workYearDesc', 'workYears', 'workYear', 'experience']),
    16
  )

  const displayRec = innerCard ?? rawEntry
  const { edu, school } = extractEduAndSchool(displayRec)
  const { city, expectCity } = extractCityInfo(displayRec)
  const salary = clampText(
    pickStr(rawEntry, ['salary', 'salaryDesc', 'expectSalary', 'desiredSalary']) ??
      pickStr(innerCard, ['salary', 'salaryDesc', 'expectSalary', 'desiredSalary']),
    20
  )
  const active = clampText(
    pickStr(rawEntry, ['active', 'activeTimeDesc', 'activeTime', 'lastActiveDesc', 'activeStatus']) ??
      pickStr(innerCard, ['activeTimeDesc', 'active', 'activeTime', 'lastActiveDesc']),
    20
  )
  const recentRole = extractRecentRole(displayRec)
  const tags = extractTags(displayRec, 5)

  const resumeLanguage =
    pickStr(rawEntry, ['resumeLanguage', 'language']) ??
    pickStr(resumeObj, ['resumeLanguage', 'language']) ??
    undefined
  const resumeK =
    pickStr(rawEntry, ['resumeK', 'k']) ??
    pickStr(resumeObj, ['resumeK', 'k']) ??
    undefined
  const resumeT =
    pickStr(rawEntry, ['resumeT', 't']) ??
    pickStr(resumeObj, ['resumeT', 't']) ??
    undefined
  const resumeVersion =
    pickStr(rawEntry, ['resumeVersion']) ??
    pickStr(resumeObj, ['resumeVersion']) ??
    undefined
  const jobNumber =
    pickStr(rawEntry, ['jobNumber']) ??
    (platform === 'zhilian' ? (pickStr(rawEntry, ['jobId']) ?? fallbackJobId) : undefined) ??
    undefined
  const encryptJobId =
    pickStr(rawEntry, ['encryptJobId', 'sourceJobId']) ??
    pickStr(innerCard, ['encryptJobId']) ??
    pickStr(rawGeekCard, ['encryptJobId']) ??
    (platform === 'boss' ? (pickStr(rawEntry, ['jobId']) ?? fallbackJobId) : undefined) ??
    undefined
  const jobId =
    platform === 'liepin' || platform === '51job'
      ? (pickStr(rawEntry, ['jobId']) ?? fallbackJobId ?? undefined)
      : undefined
  const expectId =
    pickStr(rawEntry, ['expectId']) ??
    pickStr(innerCard, ['expectId']) ??
    pickStr(rawGeekCard, ['expectId']) ??
    undefined
  const lid =
    pickStr(rawEntry, ['lid']) ??
    pickStr(innerCard, ['lid']) ??
    pickStr(rawGeekCard, ['lid']) ??
    undefined
  const suid =
    pickStr(rawEntry, ['suid']) ??
    pickStr(innerCard, ['suid']) ??
    pickStr(rawGeekCard, ['suid']) ??
    undefined
  const geekSource =
    pickNum(rawEntry, ['geekSource', 'friendSource']) ??
    pickNum(innerCard, ['geekSource']) ??
    pickNum(rawGeekCard, ['geekSource']) ??
    undefined
  const searchChatCardCostCount =
    pickNum(rawEntry, ['searchChatCardCostCount']) ??
    pickNum(rawGeekCard, ['searchChatCardCostCount']) ??
    undefined
  const source =
    platform === 'liepin' || platform === '51job'
      ? (pickStr(rawEntry, ['source']) ?? mode)
      : undefined
  const hasChatSession =
    typeof rawEntry.hasChatSession === 'boolean' ? rawEntry.hasChatSession : undefined

  const { status: ledgerStatus, skipReason } = ledgerIndex.resolveStatus(uid, candidateRef)

  const card: CompactCandidateCard = {
    idx,
    platform,
    uid,
    candidateRef,
    ledgerStatus
  }
  if (name) card.name = name
  if (age !== undefined) card.age = age
  if (expYears) card.expYears = expYears
  if (edu) card.edu = edu
  if (school) card.school = school
  if (city) card.city = city
  if (expectCity && expectCity !== city) card.expectCity = expectCity
  if (salary) card.salary = salary
  if (active) card.active = active
  if (recentRole) card.recentRole = recentRole
  if (tags) card.tags = tags
  if (resumeNumber) card.resumeNumber = resumeNumber
  if (resumeLanguage) card.resumeLanguage = resumeLanguage
  if (platform === 'zhilian') {
    if (resumeK) card.resumeK = resumeK
    if (resumeT) card.resumeT = resumeT
    if (resumeVersion) card.resumeVersion = resumeVersion
    if (jobNumber) card.jobNumber = jobNumber
    card.context = mode
  }
  if (platform === 'boss') {
    if (securityId) card.securityId = securityId
    if (encryptGeekId) card.encryptGeekId = encryptGeekId
    if (encryptJobId) card.encryptJobId = encryptJobId
    if (expectId) card.expectId = expectId
    if (lid) card.lid = lid
    if (suid) card.suid = suid
    if (geekSource !== undefined) card.geekSource = geekSource
    if (searchChatCardCostCount !== undefined) card.searchChatCardCostCount = searchChatCardCostCount
  } else {
    if (encryptJobId && platform !== 'zhilian') card.encryptJobId = encryptJobId
    if (expectId) card.expectId = expectId
    if (geekSource !== undefined) card.geekSource = geekSource
    if (searchChatCardCostCount !== undefined) card.searchChatCardCostCount = searchChatCardCostCount
  }
  if (jobId) card.jobId = jobId
  if (source) card.source = source
  if (hasChatSession !== undefined) card.hasChatSession = hasChatSession
  if (skipReason) card.skipReason = skipReason
  return card
}

function parseTimestampMs(raw: unknown): number | null {
  if (raw === undefined || raw === null || raw === '') return null
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || raw <= 0) return null
    return raw < 1e11 ? Math.trunc(raw * 1000) : Math.trunc(raw)
  }
  const s = String(raw).trim()
  if (!s) return null
  if (/^-?\d+(?:\.\d+)?$/.test(s)) {
    const n = Number(s)
    if (!Number.isFinite(n) || n <= 0) return null
    return n < 1e11 ? Math.trunc(n * 1000) : Math.trunc(n)
  }
  const parsed = Date.parse(s.includes(' ') && !s.includes('T') ? s.replace(' ', 'T') : s)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null
}

function registerAliasPair(
  aliasToUid: Map<string, string>,
  uidToAliases: Map<string, Set<string>>,
  alias: string | null | undefined,
  uid: string | null | undefined
): void {
  const cleanAlias = typeof alias === 'string' ? alias.trim() : ''
  const cleanUid = typeof uid === 'string' ? uid.trim() : ''
  if (!cleanAlias || !cleanUid || cleanAlias === cleanUid) return
  aliasToUid.set(cleanAlias, cleanUid)
  let set = uidToAliases.get(cleanUid)
  if (!set) {
    set = new Set<string>()
    uidToAliases.set(cleanUid, set)
  }
  set.add(cleanAlias)
}

function recordGreetedAtMs(map: Map<string, number>, uid: string, tsMs: number | null): void {
  if (!uid || tsMs === null) return
  const prev = map.get(uid)
  if (prev === undefined || tsMs > prev) {
    map.set(uid, tsMs)
  }
}

function getSqliteTableColumns(db: DatabaseSync, tableName: string): Set<string> {
  const cols = new Set<string>()
  try {
    const rows = db.prepare(`PRAGMA table_info("${tableName}")`).all() as Array<{ name?: string }>
    for (const r of rows) {
      if (typeof r.name === 'string' && r.name) cols.add(r.name)
    }
  } catch {
    // ignore pragma errors
  }
  return cols
}

function readSqliteLedgerSync(
  platform: PlatformId,
  ledgerPath: string,
  greetedUids: Map<string, string>,
  greetedAtMs: Map<string, number>,
  inboundUids: Set<string>,
  rejectedUids: Map<string, string>,
  aliasToUid: Map<string, string>,
  uidToAliases: Map<string, Set<string>>
): void {
  let db: DatabaseSync | null = null
  try {
    db = new DatabaseSync(ledgerPath, { readOnly: true })
    const tableRows = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all() as Array<{ name: string }>
    const tables = new Set(tableRows.map((r) => r.name))

    if (platform === 'boss') {
      if (tables.has('identity_aliases')) {
        const rows = db.prepare('SELECT encrypted_id, uid FROM identity_aliases').all() as Array<{
          encrypted_id?: string
          uid?: string
        }>
        for (const r of rows) {
          registerAliasPair(aliasToUid, uidToAliases, r.encrypted_id, r.uid)
        }
      }
      if (tables.has('greetings')) {
        const rows = db.prepare('SELECT uid, payload_json FROM greetings').all() as Array<{
          uid?: string
          payload_json?: string
        }>
        for (const r of rows) {
          if (!r.uid) continue
          const uid = String(r.uid)
          let at = ''
          let tsMs: number | null = null
          if (r.payload_json) {
            try {
              const parsed = JSON.parse(r.payload_json) as Record<string, unknown>
              const rawAt = pickStr(parsed, ['at', 'recordedAt', 'createdAt', 'fetchedAt'])
              at = shortDate(rawAt)
              tsMs = parseTimestampMs(rawAt)
            } catch {
              // ignore malformed payload
            }
          }
          greetedUids.set(uid, at ? `已于${at}打招呼` : '账本已打招呼')
          recordGreetedAtMs(greetedAtMs, uid, tsMs)
        }
      }
      if (tables.has('candidates')) {
        const rows = db
          .prepare(
            'SELECT uid, existing_relationship, greeting_receipt, our_communication, status FROM candidates'
          )
          .all() as Array<{
          uid?: string
          existing_relationship?: unknown
          greeting_receipt?: unknown
          our_communication?: unknown
          status?: string
        }>
        for (const r of rows) {
          if (!r.uid) continue
          const uid = String(r.uid)
          if (r.greeting_receipt || r.our_communication) {
            if (!greetedUids.has(uid)) greetedUids.set(uid, '账本已有沟通记录')
          }
          if (r.existing_relationship) {
            inboundUids.add(uid)
          }
          if (r.status && /reject|declin|opt_out|refus/i.test(r.status)) {
            rejectedUids.set(uid, `账本已标记(${r.status})`)
          }
        }
      }
    } else if (platform === 'zhilian') {
      if (tables.has('action_events')) {
        const rows = db
          .prepare('SELECT uid, action, status, recorded_at FROM action_events')
          .all() as Array<{
          uid?: string
          action?: string
          status?: string
          recorded_at?: string
        }>
        for (const r of rows) {
          if (!r.uid) continue
          const uid = String(r.uid)
          const act = String(r.action ?? '').toLowerCase()
          const st = String(r.status ?? '').toLowerCase()
          if (
            (act === 'greet' || act === 'send-message' || act === 'request-attachment') &&
            (st === 'confirmed' || st === 'succeeded' || st === 'success')
          ) {
            const d = shortDate(r.recorded_at)
            greetedUids.set(uid, d ? `已于${d}打招呼` : '账本已打招呼')
            recordGreetedAtMs(greetedAtMs, uid, parseTimestampMs(r.recorded_at))
          }
        }
      }
      if (tables.has('ledger_records')) {
        const rows = db
          .prepare("SELECT kind, uid, payload FROM ledger_records WHERE uid IS NOT NULL AND uid != ''")
          .all() as Array<{ kind?: string; uid?: string; payload?: string }>
        for (const r of rows) {
          if (!r.uid) continue
          const uid = String(r.uid)
          const kind = String(r.kind ?? '').toLowerCase()
          if (kind.includes('contact')) {
            if (!greetedUids.has(uid)) greetedUids.set(uid, '账本已触达')
          } else if (kind.includes('screen') && r.payload && /"decision"\s*:\s*"reject"/.test(r.payload)) {
            rejectedUids.set(uid, '往期初筛不合适')
          }
          if (r.payload && r.payload.trim().startsWith('{')) {
            try {
              const parsed = JSON.parse(r.payload) as Record<string, unknown>
              const candidateObj = asRecord(parsed.candidate)
              const sessionObj = asRecord(parsed.session)
              const rn =
                pickStr(parsed, ['resumeNumber', 'resumeId']) ??
                pickStr(candidateObj, ['resumeNumber', 'resumeId'])
              const sid =
                pickStr(parsed, ['sessionId']) ?? pickStr(sessionObj, ['sessionId'])
              registerAliasPair(aliasToUid, uidToAliases, rn, uid)
              registerAliasPair(aliasToUid, uidToAliases, sid, uid)
              const atTs = parseTimestampMs(
                pickStr(parsed, ['at', 'recordedAt', 'createdAt', 'greetedAt'])
              )
              if (kind.includes('contact')) {
                recordGreetedAtMs(greetedAtMs, uid, atTs)
              }
            } catch {
              // ignore non-JSON payload
            }
          }
        }
      }
    } else {
      // liepin / 51job real RecruitingStore schema (plus legacy test-fixture column fallback)
      if (tables.has('candidate_sources')) {
        const cols = getSqliteTableColumns(db, 'candidate_sources')
        if (cols.has('ref')) {
          const selectCols = cols.has('record') ? 'ref, uid, record' : 'ref, uid'
          const rows = db.prepare(`SELECT ${selectCols} FROM candidate_sources`).all() as Array<{
            ref?: string
            uid?: string
            record?: string
          }>
          for (const r of rows) {
            const uid = r.uid ? String(r.uid).trim() : ''
            const ref = r.ref ? String(r.ref).trim() : ''
            if (ref && uid) {
              registerAliasPair(aliasToUid, uidToAliases, ref, uid)
            }
            if (r.record && r.record.trim().startsWith('{')) {
              try {
                const parsed = JSON.parse(r.record) as Record<string, unknown>
                const resolvedUid =
                  uid ||
                  pickStr(parsed, ['uid', 'candidateId', 'resumeId', 'id']) ||
                  ref
                if (resolvedUid) {
                  for (const aliasKey of [
                    ref,
                    pickStr(parsed, ['resumeId', 'resumeNumber', 'candidateId', 'oppositeImId', 'id'])
                  ]) {
                    registerAliasPair(aliasToUid, uidToAliases, aliasKey, resolvedUid)
                  }
                  if (parsed.hasChatSession === true || parsed.source === 'conversations') {
                    inboundUids.add(resolvedUid)
                  }
                }
              } catch {
                // ignore malformed record JSON
              }
            }
          }
        } else if (cols.has('candidate_ref')) {
          const rows = db
            .prepare('SELECT candidate_ref, uid FROM candidate_sources')
            .all() as Array<{ candidate_ref?: string; uid?: string }>
          for (const r of rows) {
            registerAliasPair(aliasToUid, uidToAliases, r.candidate_ref, r.uid)
          }
        }
      }
      if (tables.has('actions')) {
        const cols = getSqliteTableColumns(db, 'actions')
        if (cols.has('input') && cols.has('status')) {
          const timeCol = cols.has('created_at')
            ? 'created_at'
            : cols.has('updated_at')
              ? 'updated_at'
              : cols.has('recorded_at')
                ? 'recorded_at'
                : null
          const reqCol = cols.has('request_id') ? 'request_id, ' : ''
          const sql = `SELECT ${reqCol}input, status${timeCol ? `, ${timeCol} AS action_time` : ''} FROM actions`
          const rows = db.prepare(sql).all() as Array<{
            request_id?: string
            input?: string
            status?: string
            action_time?: string
          }>
          for (const r of rows) {
            const st = String(r.status ?? '').toLowerCase()
            if (st !== 'confirmed' && st !== 'succeeded' && st !== 'success') continue
            let parsed: Record<string, unknown> | null = null
            if (typeof r.input === 'string' && r.input.trim().startsWith('{')) {
              try {
                parsed = JSON.parse(r.input) as Record<string, unknown>
              } catch {
                parsed = null
              }
            }
            if (!parsed) continue
            const actRaw =
              pickStr(parsed, ['action', 'kind', 'operation', 'command'])?.toLowerCase() ?? ''
            const reqLower = String(r.request_id ?? '').toLowerCase()
            const looksLikeOutreach =
              actRaw === 'greet' ||
              actRaw === 'send' ||
              actRaw === 'send-message' ||
              actRaw === 'request-attachment' ||
              (!actRaw &&
                (typeof parsed.greetingText === 'string' ||
                  typeof parsed.message === 'string' ||
                  /greet|send|req/.test(reqLower)))
            if (!looksLikeOutreach) continue
            const rawUid = pickStr(parsed, ['uid', 'candidateId', 'userId'])
            const rawRef = pickStr(parsed, ['candidateRef', 'ref', 'resumeId'])
            const canonical =
              (rawUid && (aliasToUid.get(rawUid) ?? rawUid)) ||
              (rawRef && (aliasToUid.get(rawRef) ?? rawRef)) ||
              null
            if (!canonical) continue
            if (rawRef) registerAliasPair(aliasToUid, uidToAliases, rawRef, canonical)
            const d = shortDate(r.action_time)
            greetedUids.set(canonical, d ? `已于${d}打招呼` : '账本已打招呼')
            recordGreetedAtMs(greetedAtMs, canonical, parseTimestampMs(r.action_time))
          }
        } else if (cols.has('uid') && cols.has('action')) {
          const rows = db
            .prepare('SELECT uid, action, status, recorded_at FROM actions')
            .all() as Array<{
            uid?: string
            action?: string
            status?: string
            recorded_at?: string
          }>
          for (const r of rows) {
            if (!r.uid) continue
            const uid = String(r.uid)
            const act = String(r.action ?? '').toLowerCase()
            const st = String(r.status ?? '').toLowerCase()
            if (
              (act === 'greet' || act === 'send' || act === 'request-attachment') &&
              (st === 'confirmed' || st === 'succeeded' || st === 'success')
            ) {
              const d = shortDate(r.recorded_at)
              greetedUids.set(uid, d ? `已于${d}打招呼` : '账本已打招呼')
              recordGreetedAtMs(greetedAtMs, uid, parseTimestampMs(r.recorded_at))
            }
          }
        }
      }
    }
  } catch {
    // Missing, unreadable, or non-standard SQLite file -> gracefully fall back to TalentPoolStore
  } finally {
    try {
      db?.close()
    } catch {
      // ignore close errors
    }
  }
}

/**
 * 0ms local read-only candidate ledger lookup across TalentPoolStore + platform SQLite ledger.
 * Never performs network I/O and never mutates SQLite files.
 */
export async function inspectLocalCandidateLedger(
  platform: PlatformId,
  workspaceDir: string,
  talentPoolStore?: TalentPoolStore,
  accountId?: string | null,
  extraAliases?: ReadonlyMap<string, string>
): Promise<CandidateLedgerLookup> {
  const greetedUids = new Map<string, string>()
  const greetedAtMs = new Map<string, number>()
  const verifiedAttachmentUids = new Set<string>()
  const verifiedAttachmentMetaByUid = new Map<string, VerifiedAttachmentLedgerMeta>()
  const verifiedRecordsForExpansion: Array<{ keys: string[]; meta: VerifiedAttachmentLedgerMeta }> = []
  const inboundUids = new Set<string>()
  const rejectedUids = new Map<string, string>()
  const poolUids = new Map<string, CandidateLedgerPoolEntry>()
  const aliasToUid = new Map<string, string>()
  const uidToAliases = new Map<string, Set<string>>()

  const extractKnownAttachmentIds = (rec: Record<string, unknown>, filename: string | null): string[] => {
    const ids = new Set<string>()
    if (Array.isArray(rec.attachmentIds)) {
      for (const raw of rec.attachmentIds) {
        if (typeof raw === 'string' && raw.trim()) ids.add(raw.trim())
      }
    }
    const singleId = pickStr(rec, ['attachmentId', 'attachmentMessageId'])
    if (singleId) ids.add(singleId)
    const nestedAtt = asRecord(rec.attachment)
    if (Array.isArray(nestedAtt?.attachmentIds)) {
      for (const raw of nestedAtt.attachmentIds) {
        if (typeof raw === 'string' && raw.trim()) ids.add(raw.trim())
      }
    }
    const nestedId = pickStr(nestedAtt, ['attachmentId', 'attachmentMessageId'])
    if (nestedId) ids.add(nestedId)
    const rawVersions = Array.isArray(rec.archivedVersions)
      ? rec.archivedVersions
      : Array.isArray(nestedAtt?.archivedVersions)
        ? nestedAtt.archivedVersions
        : []
    for (const rawVer of rawVersions) {
      const ver = asRecord(rawVer)
      if (!ver) continue
      const vAtt = pickStr(ver, ['attachmentId'])
      const vMsg = pickStr(ver, ['messageId'])
      if (vAtt) ids.add(vAtt)
      if (vMsg) ids.add(vMsg)
    }
    if (filename) {
      const zhilianPrefix = /^(\d{10,24})[-_.]/.exec(filename)
      if (zhilianPrefix?.[1]) ids.add(zhilianPrefix[1])
      const job51Match = /(51job-attachment:[a-f0-9]{64})/i.exec(filename)
      if (job51Match?.[1]) ids.add(job51Match[1])
    }
    return [...ids]
  }

  if (extraAliases) {
    for (const [alias, uid] of extraAliases.entries()) {
      registerAliasPair(aliasToUid, uidToAliases, alias, uid)
    }
  }

  const cleanAccount = accountId?.trim() || 'default'

  if (talentPoolStore) {
    try {
      const listed = await talentPoolStore.listTalentPool({
        platform,
        accountId: cleanAccount
      })
      for (const item of listed.items ?? []) {
        const uid = String(item.uid ?? '').trim()
        if (!uid) continue
        const rec = item as unknown as Record<string, unknown>
        const entryAcc = (typeof rec.accountId === 'string' && rec.accountId.trim()) || 'default'
        if (entryAcc !== cleanAccount) continue
        const candidateRef = pickStr(rec, ['candidateRef', 'securityId', 'resumeNumber'])
        const candidateId = pickStr(rec, ['candidateId'])
        registerAliasPair(aliasToUid, uidToAliases, candidateRef, uid)
        registerAliasPair(aliasToUid, uidToAliases, candidateId, uid)
        const itemAliasList: string[] = [uid]
        if (candidateRef && !itemAliasList.includes(candidateRef)) itemAliasList.push(candidateRef)
        if (candidateId && !itemAliasList.includes(candidateId)) itemAliasList.push(candidateId)
        if (Array.isArray(rec.aliases)) {
          for (const a of rec.aliases) {
            if (typeof a === 'string') {
              registerAliasPair(aliasToUid, uidToAliases, a, uid)
              const cleanA = a.trim()
              if (cleanA && !itemAliasList.includes(cleanA)) itemAliasList.push(cleanA)
            }
          }
        }
        const decision =
          typeof rec.latestDecision === 'string'
            ? rec.latestDecision
            : typeof rec.decision === 'string'
              ? rec.decision
              : undefined
        const sourcingChannel = typeof rec.sourcingChannel === 'string' ? rec.sourcingChannel : undefined
        const hasGreeted =
          rec.hasGreeted === true ||
          rec.greeted === true ||
          rec.foregroundVisible === true ||
          (decision === 'recommend' && sourcingChannel !== 'im')
        const hasOriginalAttachment = Boolean(
          rec.hasOriginalAttachment === true ||
            rec.attachmentVerified === true ||
            (asRecord(rec.attachment)?.verified === true)
        )
        const updatedAt = typeof item.updatedAt === 'string' ? item.updatedAt : undefined
        const greetedAtRaw = typeof rec.greetedAt === 'string' ? rec.greetedAt : updatedAt
        poolUids.set(uid, {
          decision,
          hasGreeted,
          sourcingChannel,
          hasOriginalAttachment,
          updatedAt
        })
        if (hasOriginalAttachment) {
          const attArchivedAt =
            pickStr(rec, ['attachmentArchivedAt']) ??
            pickStr(asRecord(rec.attachment), ['archivedAt']) ??
            null
          const attFilename =
            pickStr(rec, ['attachmentFilename']) ??
            pickStr(asRecord(rec.attachment), ['filename']) ??
            null
          const attSha256 =
            pickStr(rec, ['attachmentSha256']) ??
            pickStr(asRecord(rec.attachment), ['sha256']) ??
            null
          const attLocalPath =
            pickStr(rec, ['attachmentLocalPath']) ??
            pickStr(asRecord(rec.attachment), ['archivedPath', 'localPath']) ??
            null
          const rawSize = rec.attachmentSizeBytes ?? asRecord(rec.attachment)?.sizeBytes
          const attSizeBytes =
            typeof rawSize === 'number' && Number.isFinite(rawSize) && rawSize > 0 ? rawSize : null
          const attMimeType =
            pickStr(asRecord(rec.attachment), ['mimeType']) ?? null
          const rawArchivedVersions = Array.isArray(rec.archivedVersions)
            ? rec.archivedVersions
            : Array.isArray(asRecord(rec.attachment)?.archivedVersions)
              ? (asRecord(rec.attachment)!.archivedVersions as unknown[])
              : []
          const parsedArchivedVersions: TalentPoolArchivedAttachmentVersion[] = []
          for (const rv of rawArchivedVersions) {
            const vo = asRecord(rv)
            if (!vo) continue
            const vPath = pickStr(vo, ['archivedPath'])
            const vSha = pickStr(vo, ['sha256'])
            const vFilename = pickStr(vo, ['filename'])
            const vArchivedAt = pickStr(vo, ['archivedAt']) ?? attArchivedAt ?? ''
            if (!vPath || !vSha || !vFilename) continue
            const vSize =
              typeof vo.sizeBytes === 'number' && Number.isFinite(vo.sizeBytes) ? vo.sizeBytes : 0
            const vIdx =
              typeof vo.attachmentIndex === 'number' &&
              Number.isSafeInteger(vo.attachmentIndex) &&
              vo.attachmentIndex >= 0
                ? vo.attachmentIndex
                : null
            parsedArchivedVersions.push({
              attachmentId: pickStr(vo, ['attachmentId']) ?? null,
              messageId: pickStr(vo, ['messageId']) ?? null,
              attachmentIndex: vIdx,
              filename: vFilename,
              archivedPath: vPath,
              sha256: vSha,
              sizeBytes: vSize,
              mimeType: pickStr(vo, ['mimeType']) ?? 'application/octet-stream',
              sentAt: pickStr(vo, ['sentAt']) ?? null,
              archivedAt: vArchivedAt
            })
          }
          const meta: VerifiedAttachmentLedgerMeta = {
            canonicalUid: uid,
            accountId: cleanAccount,
            archivedAt: attArchivedAt,
            archivedAtMs: parseTimestampMs(attArchivedAt),
            sha256: attSha256,
            filename: attFilename,
            localPath: attLocalPath,
            sizeBytes: attSizeBytes,
            mimeType: attMimeType,
            attachmentIds: extractKnownAttachmentIds(rec, attFilename),
            archivedVersions: parsedArchivedVersions,
            aliases: itemAliasList
          }
          verifiedRecordsForExpansion.push({ keys: itemAliasList, meta })
        }
        if (sourcingChannel === 'im' || rec.inbound === true) {
          inboundUids.add(uid)
        }
        if (hasGreeted) {
          const d = shortDate(greetedAtRaw)
          greetedUids.set(uid, d ? `已于${d}打招呼` : '审阅台已打招呼')
          recordGreetedAtMs(greetedAtMs, uid, parseTimestampMs(greetedAtRaw))
        } else if (decision === 'reject') {
          const d = shortDate(updatedAt)
          rejectedUids.set(uid, d ? `${d}初筛不合适` : '初筛不合适')
        }
      }
    } catch {
      // Non-fatal: continue with SQLite ledger check
    }
  }

  const ledgerPath = path.join(workspaceDir, '招聘档案', platform, `${platform}-ledger.sqlite`)
  try {
    await fs.access(ledgerPath)
    readSqliteLedgerSync(
      platform,
      ledgerPath,
      greetedUids,
      greetedAtMs,
      inboundUids,
      rejectedUids,
      aliasToUid,
      uidToAliases
    )
  } catch {
    // Ledger sqlite does not exist in this workspace yet
  }

  const resolveCanonicalUid = (uid?: string | null, candidateRef?: string | null): string | null => {
    const cleanUid = typeof uid === 'string' ? uid.trim() : ''
    const cleanRef = typeof candidateRef === 'string' ? candidateRef.trim() : ''
    if (cleanUid) {
      return aliasToUid.get(cleanUid) ?? cleanUid
    }
    if (cleanRef) {
      return aliasToUid.get(cleanRef) ?? cleanRef
    }
    return null
  }

  const keysFor = (uid?: string | null, candidateRef?: string | null): string[] => {
    const out: string[] = []
    const add = (v?: string | null) => {
      const s = typeof v === 'string' ? v.trim() : ''
      if (!s) return
      if (!out.includes(s)) out.push(s)
      const mapped = aliasToUid.get(s)
      if (mapped && !out.includes(mapped)) out.push(mapped)
      const canonical = mapped ?? s
      const revAliases = uidToAliases.get(canonical)
      if (revAliases) {
        for (const a of revAliases) {
          if (!out.includes(a)) out.push(a)
        }
      }
    }
    add(uid)
    add(candidateRef)
    return out
  }

  const resolveStatus = (
    uid?: string | null,
    candidateRef?: string | null
  ): { status: CandidateLedgerStatus; skipReason?: string } => {
    const keys = keysFor(uid, candidateRef)
    for (const k of keys) {
      const greetReason = greetedUids.get(k)
      if (greetReason) return { status: 'already_greeted', skipReason: greetReason }
    }
    for (const k of keys) {
      const rejectReason = rejectedUids.get(k)
      if (rejectReason) return { status: 'already_reviewed_reject', skipReason: rejectReason }
    }
    for (const k of keys) {
      const pool = poolUids.get(k)
      if (pool) {
        const d = shortDate(pool.updatedAt)
        return {
          status: 'already_in_pool',
          skipReason: d ? `已在人才库(${d})` : '已在人才库'
        }
      }
    }
    return { status: 'fresh' }
  }

  const hasConversationOrInbound = (uid?: string | null, candidateRef?: string | null): boolean => {
    const keys = keysFor(uid, candidateRef)
    for (const k of keys) {
      if (greetedUids.has(k) || inboundUids.has(k)) return true
      const pool = poolUids.get(k)
      if (pool?.hasGreeted || pool?.sourcingChannel === 'im' || pool?.hasOriginalAttachment) {
        return true
      }
    }
    return false
  }

  // Propagate verified attachment status & metadata across ALL aliases (talent-pool + SQLite + extraAliases)
  for (const { keys, meta } of verifiedRecordsForExpansion) {
    const expanded = new Set<string>(keys)
    for (const k of [...expanded]) {
      const mapped = aliasToUid.get(k)
      if (mapped) expanded.add(mapped)
      const revDirect = uidToAliases.get(k)
      if (revDirect) {
        for (const a of revDirect) expanded.add(a)
      }
      if (mapped) {
        const revMapped = uidToAliases.get(mapped)
        if (revMapped) {
          for (const a of revMapped) expanded.add(a)
        }
      }
    }
    const expandedMeta: VerifiedAttachmentLedgerMeta = {
      ...meta,
      aliases: [...expanded]
    }
    for (const k of expanded) {
      verifiedAttachmentUids.add(k)
      const prevMeta = verifiedAttachmentMetaByUid.get(k)
      if (!prevMeta || (expandedMeta.archivedAtMs ?? 0) >= (prevMeta.archivedAtMs ?? 0)) {
        verifiedAttachmentMetaByUid.set(k, expandedMeta)
      }
    }
  }

  return {
    platform,
    greetedUids,
    greetedAtMs,
    verifiedAttachmentUids,
    verifiedAttachmentMetaByUid,
    inboundUids,
    rejectedUids,
    poolUids,
    aliasToUid,
    uidToAliases,
    resolveCanonicalUid,
    resolveStatus,
    hasConversationOrInbound
  }
}

async function loadSavedArtifactListIfNeeded(
  rawData: Record<string, unknown>,
  workspaceDir?: string
): Promise<{ list: unknown[] | null; artifactPath?: string; artifactJobId?: string }> {
  const respData = asRecord(asRecord(rawData.response)?.data)
  const dataInner = asRecord(rawData.data)
  const inlineList =
    (Array.isArray(rawData.cards) && rawData.cards) ||
    (Array.isArray(rawData.items) && rawData.items) ||
    (Array.isArray(rawData.candidates) && rawData.candidates) ||
    (Array.isArray(rawData.list) && rawData.list) ||
    (Array.isArray(respData?.list) && respData.list) ||
    (Array.isArray(respData?.items) && respData.items) ||
    (Array.isArray(dataInner?.list) && dataInner.list) ||
    (Array.isArray(dataInner?.items) && dataInner.items) ||
    null

  const artifactPath =
    pickStr(rawData, ['saved', 'artifactPath', 'out', 'file', 'snapshotPath']) ?? undefined

  if (inlineList && inlineList.length > 0) {
    return { list: inlineList, artifactPath }
  }

  if (artifactPath) {
    const resolved = path.isAbsolute(artifactPath)
      ? artifactPath
      : workspaceDir
        ? path.resolve(workspaceDir, artifactPath)
        : artifactPath
    try {
      const parsed = JSON.parse(await fs.readFile(resolved, 'utf8')) as unknown
      const doc = asRecord(parsed)
      if (doc) {
        const docRespData = asRecord(asRecord(doc.response)?.data)
        const docScope = asRecord(asRecord(doc.request)?.scope)
        const artifactJobId =
          pickStr(doc, ['jobNumber', 'jobId', 'encryptJobId']) ??
          pickStr(docScope, ['jobNumber', 'jobId']) ??
          undefined
        const docList =
          (Array.isArray(doc.cards) && doc.cards) ||
          (Array.isArray(doc.items) && doc.items) ||
          (Array.isArray(doc.conversations) && doc.conversations) ||
          (Array.isArray(doc.rows) && doc.rows) ||
          (Array.isArray(doc.list) && doc.list) ||
          (Array.isArray(docRespData?.list) && docRespData.list) ||
          (Array.isArray(docRespData?.items) && docRespData.items) ||
          null
        if (docList) {
          return { list: docList, artifactPath, artifactJobId }
        }
      }
    } catch {
      // Artifact unreadable or test mock path -> keep empty inline list
    }
  }

  return { list: inlineList, artifactPath }
}

/**
 * Projects `recruit_channel_search` and `recruit_channel_recommend` payloads across all 4 platforms
 * into compact, ledger-pre-deduped inline candidate cards (≤ 7.5 KB) to prevent `/tmp` spills and `bash` loops.
 */
export async function projectCompactSourcingOutput(params: {
  platform: PlatformId
  mode: 'search' | 'recommend'
  rawData: Record<string, unknown>
  workspaceDir?: string
  ledgerIndex: CandidateLedgerLookup
  maxInlineBytes?: number
  jobId?: string
  /** Optional zero-based offset into fresh cards to continue evaluating locally unshown cards. */
  localOffset?: number
  /** A06: Immutable ordered fresh card snapshot captured on initial fetch (never shrinks when cards are archived mid-batch!). */
  frozenFreshSnapshot?: readonly CompactCandidateCard[]
  frozenTotalReturned?: number
  frozenAlreadyProcessedCount?: number
  /** A06: Set of snapshot indices already delivered to the model so remaining undelivered count is exact. */
  deliveredIndices?: ReadonlySet<number>
  batchToken?: string
}): Promise<CompactSourcingProjectionResult> {
  const { platform, mode, rawData, workspaceDir, ledgerIndex } = params
  const maxInlineBytes = params.maxInlineBytes ?? DEFAULT_MAX_INLINE_BYTES
  const startOffset =
    typeof params.localOffset === 'number' && Number.isFinite(params.localOffset) && params.localOffset > 0
      ? Math.trunc(params.localOffset)
      : 0

  const { list, artifactPath, artifactJobId } = params.frozenFreshSnapshot
    ? { list: [], artifactPath: undefined, artifactJobId: undefined }
    : await loadSavedArtifactListIfNeeded(rawData, workspaceDir)
  const rawEntries = Array.isArray(list) ? list : []

  const reqScope = asRecord(asRecord(rawData.request)?.scope)
  const fallbackJobId =
    params.jobId?.trim() ||
    pickStr(rawData, ['jobNumber', 'jobId', 'encryptJobId']) ||
    pickStr(reqScope, ['jobNumber', 'jobId']) ||
    artifactJobId ||
    undefined

  const allCompact: CompactCandidateCard[] = []
  let freshAll: CompactCandidateCard[] = []
  let alreadyCount = 0
  let totalReturnedCount = 0

  if (params.frozenFreshSnapshot) {
    // A06: Slice the immutable ordered snapshot captured when this page was fetched so
    // archiving earlier windows into TalentPoolStore NEVER shifts indices or skips candidates!
    freshAll = [...params.frozenFreshSnapshot]
    totalReturnedCount = params.frozenTotalReturned ?? freshAll.length
    alreadyCount = params.frozenAlreadyProcessedCount ?? 0
  } else {
    for (let i = 0; i < rawEntries.length; i += 1) {
      const entry = asRecord(rawEntries[i])
      if (!entry) continue
      const card = buildCompactCard(platform, entry, i, ledgerIndex, mode, fallbackJobId)
      allCompact.push(card)
      if (card.ledgerStatus === 'fresh') {
        freshAll.push(card)
      } else {
        alreadyCount += 1
      }
    }
    totalReturnedCount = allCompact.length
  }

  // Fit fresh cards inside single-copy wire byte budget (LLM wire strips duplicate `freshCards` and transmits `items` once).
  // Supports `localOffset` pagination over unshown fresh cards so large pages (e.g. 147 fresh cards) can be fully evaluated locally.
  // A06: Out-of-range offsets MUST NOT clamp and silently zero out remaining unshown fresh cards!
  const isOffsetOutOfRange = startOffset > 0 && freshAll.length > 0 && startOffset >= freshAll.length
  const clampedStartOffset = isOffsetOutOfRange ? startOffset : Math.min(startOffset, freshAll.length)
  const freshWindow = isOffsetOutOfRange
    ? []
    : clampedStartOffset > 0
      ? freshAll.slice(clampedStartOffset)
      : freshAll
  const inlineFresh: CompactCandidateCard[] = []
  let byteBudget = Math.max(2_000, maxInlineBytes - 1_500)
  for (const card of freshWindow) {
    const serializedLen = Buffer.byteLength(JSON.stringify(card), 'utf8') + 2
    if (inlineFresh.length > 0 && byteBudget - serializedLen < 0) {
      break
    }
    inlineFresh.push(card)
    byteBudget -= serializedLen
  }

  let remainingFreshCards: CompactCandidateCard[]
  if (params.deliveredIndices) {
    const deliveredAfter = new Set<number>(params.deliveredIndices)
    if (!isOffsetOutOfRange) {
      for (let idx = clampedStartOffset; idx < clampedStartOffset + inlineFresh.length; idx += 1) {
        if (idx >= 0 && idx < freshAll.length) deliveredAfter.add(idx)
      }
    }
    remainingFreshCards = []
    for (let idx = 0; idx < freshAll.length; idx += 1) {
      if (!deliveredAfter.has(idx)) remainingFreshCards.push(freshAll[idx]!)
    }
  } else if (isOffsetOutOfRange) {
    remainingFreshCards = [...freshAll]
  } else {
    remainingFreshCards = freshWindow.slice(inlineFresh.length)
  }
  const inlineTruncatedCount = remainingFreshCards.length
  const nextLocalOffset = isOffsetOutOfRange
    ? null
    : clampedStartOffset + inlineFresh.length < freshAll.length
      ? clampedStartOffset + inlineFresh.length
      : null
  // P2-02: Only sample short UIDs (never long opaque candidateRef tokens!)
  const unshownSample =
    inlineTruncatedCount > 0
      ? remainingFreshCards
          .slice(0, 12)
          .map((c) => (typeof c.uid === 'string' && c.uid.trim().length > 0 && c.uid.trim().length <= 32 ? c.uid.trim() : ''))
          .filter(Boolean)
      : []
  const pendingEvaluationSummary: SourcingPendingEvaluationSummary = {
    fetchedTotal: totalReturnedCount,
    freshTotal: freshAll.length,
    visibleCount: inlineFresh.length,
    unshownFreshCount: inlineTruncatedCount,
    alreadyProcessedCount: alreadyCount,
    ...(unshownSample.length > 0 ? { unshownUidsSample: unshownSample } : {})
  }

  const paginationRaw = asRecord(rawData.pagination) ?? {}
  const pageNo = pickNum(rawData, ['pageNo', 'page']) ?? pickNum(paginationRaw, ['endPage', 'startPage', 'pageNo']) ?? undefined
  const pageSize = pickNum(rawData, ['pageSize', 'limit']) ?? pickNum(paginationRaw, ['pageSize']) ?? undefined
  const totalCount = pickNum(rawData, ['totalCount', 'total'])
  const foundTotal = pickNum(rawData, ['foundTotal'])
  const hardExhausted =
    rawData.hardExhausted === true ||
    rawData.exhausted === true ||
    paginationRaw.exhausted === true
  const hasMore =
    rawData.hasMore !== undefined
      ? Boolean(rawData.hasMore)
      : paginationRaw.hasMore !== undefined
        ? Boolean(paginationRaw.hasMore)
        : !hardExhausted
  const hit1000Cap = rawData.hit1000Cap === true

  const pagination: Record<string, unknown> = {
    ...paginationRaw,
    ...(pageNo !== undefined ? { pageNo } : {}),
    ...(pageSize !== undefined ? { pageSize } : {}),
    ...(totalCount !== null ? { totalCount } : {}),
    ...(foundTotal !== null ? { foundTotal } : {}),
    hasMore,
    hardExhausted,
    ...(hit1000Cap ? { hit1000Cap: true } : {})
  }

  const projected = {
    platform,
    mode,
    totalReturned: totalReturnedCount,
    freshCount: freshAll.length,
    alreadyContactedOrReviewedCount: alreadyCount,
    inlineCount: inlineFresh.length,
    visibleCount: inlineFresh.length,
    inlineTruncatedCount,
    unshownFreshCount: inlineTruncatedCount,
    pendingEvaluationSummary,
    ...(params.batchToken ? { batchToken: params.batchToken } : {}),
    // P0-08: Strictly separate fresh `items` from already-processed preview samples so freshCount === 0 ALWAYS yields items.length === 0!
    // `freshCards` is attached below as a non-enumerable compatibility alias so JSON serialization emits ONLY ONE copy (`items`).
    items: inlineFresh,
    ...(freshAll.length === 0 && allCompact.length > 0
      ? { processedSampleItems: allCompact.slice(0, 5) }
      : {}),
    ...(clampedStartOffset > 0 ? { localOffset: clampedStartOffset } : {}),
    nextLocalOffset,
    hasMoreLocalUnshown: inlineTruncatedCount > 0,
    ...(isOffsetOutOfRange ? { offsetOutOfRange: true } : {}),
    pagination,
    hasMore,
    hardExhausted,
    exhausted: hardExhausted,
    ...(hit1000Cap ? { hit1000Cap: true } : {}),
    ...(pageNo !== undefined ? { pageNo } : {}),
    ...(pageSize !== undefined ? { pageSize } : {}),
    ...(totalCount !== null ? { totalCount } : {}),
    ...(foundTotal !== null ? { foundTotal } : {}),
    ...(artifactPath ? { artifactPath } : {}),
    ...(rawData.jobPrompt !== undefined ? { jobPrompt: rawData.jobPrompt } : {}),
    ...(rawData.calibrationKeywordNotice !== undefined
      ? {
          calibrationKeywordNotice:
            rawData.calibrationKeywordNotice as CalibrationKeywordNotice
        }
      : {}),
    ...(typeof rawData.searchTip === 'string' ? { searchTip: rawData.searchTip } : {}),
    ...(rawData.keywordOptimization !== undefined
      ? { keywordOptimization: rawData.keywordOptimization }
      : {}),
    ...(typeof rawData.sortMode === 'string' ? { sortMode: rawData.sortMode } : {}),
    ...(typeof rawData.complementarySort === 'string'
      ? { complementarySort: rawData.complementarySort }
      : {}),
    ...(rawData.cursor !== undefined ? { cursor: rawData.cursor } : {}),
    ...(rawData.continuation !== undefined
      ? { continuation: rawData.continuation as string | null }
      : {}),
    compactProjected: true as const
  } as CompactSourcingProjectionResult
  Object.defineProperty(projected, 'freshCards', {
    value: inlineFresh,
    enumerable: false,
    configurable: true,
    writable: true
  })
  Object.defineProperty(projected, 'freshCardsSnapshot', {
    value: freshAll,
    enumerable: false,
    configurable: true,
    writable: false
  })

  return projected
}

/**
 * Projects `recruit_channel_inbox` payloads into compact inline unread conversation summaries
 * (automatically reading saved snapshot files when CLIs emit bare `{ saved }` summaries).
 */
function classifyInboxOrigin(origin?: string | null): keyof InboxOriginCounts {
  if (origin === 'recruiterInitiated') return 'recruiterInitiated'
  if (origin === 'candidateInitiated') return 'candidateInitiated'
  return 'unknown'
}

const STAFF_OR_SYSTEM_ATTACHMENT_REQUEST_RE =
  /(?:已向对方|向对方|已向候选人|向候选人).{0,8}(?:索要|要|请求|申请).{0,6}(?:附件|简历)|(?:能否|可以|方便|麻烦|可否).{0,6}(?:发|发份|发一份|发一下|投|传|提供).{0,8}(?:附件|简历)|请(?:发|发份|发一份|发一下|传|提供)(?:您的?|一份)?(?:附件|简历)|求简历|索要(?:附件)?简历|等待对方(?:同意|回复|发送)(?:附件)?简历|对方尚未同意|已发送(?:索要|请求)(?:附件)?简历/i

const CANDIDATE_ATTACHMENT_TEXT_HINT_RE = /附件|简历|pdf|docx|resume/i
/**
 * Item #558 P1-3: Strict candidate claim regex for Zhilian plain text (aligned 1:1 with upstream
 * `im-messages.mjs`). Ordinary self-introductions or online-resume mentions ("在线简历", "投递简历前",
 * "看看简历") MUST NOT trigger `pending_download`.
 */
const ZHILIAN_EXPLICIT_TEXT_ATTACHMENT_CLAIM_RE =
  /(?:已发(?:送)?了?.{0,8}附件简历|附件简历.{0,6}(?:已发送|请查收)|这是我的附件简历)/
const ZHILIAN_ONLINE_RESUME_NON_ATTACHMENT_RE =
  /(?:在线简历|投递简历前|向您投递了在线简历|查看在线简历|打了个招呼)/

const ZHILIAN_SYSTEM_CARD_TYPES = new Set([100, 169, 343])
const ZHILIAN_NON_ATTACHMENT_CARD_TYPES = new Set([11, 99, 104, 131, 313])
const ZHILIAN_CURRENT_JOB_PREFIX_RE = /^当前沟通职位[：:]/
const ZHILIAN_UNSUPPORTED_FALLBACK_TEXT = '当前版本不支持显示该内容'

function isRealPlatformAccountId(accountId?: string | null): boolean {
  if (!accountId) return false
  const clean = accountId.trim()
  if (!clean) return false
  if (clean === 'default' || /^slot-\d+$/i.test(clean)) return false
  return true
}

function tryParseJsonRecord(value: unknown): Record<string, unknown> | null {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>
  }
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (trimmed.startsWith('{')) {
      try {
        const parsed = JSON.parse(trimmed) as unknown
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          return parsed as Record<string, unknown>
        }
      } catch {
        return null
      }
    }
  }
  return null
}

/**
 * Classifies Zhilian custom/system cards (e.g. type 169 / "当前沟通职位" / 100 / 343 / type 11 request /
 * 104 job card / 313 online resume card) so they NEVER masquerade as candidate attachment resumes,
 * while 100% preserving real candidate type 177 attachment cards and genuine candidate text replies.
 */
export function classifyZhilianCardPayload(rawObj: Record<string, unknown> | null): {
  isSystemCard: boolean
  isStaffRequestCard: boolean
  isNonAttachmentCard: boolean
  isOnlineResumeExport: boolean
  isExplicitType177Attachment: boolean
  attachmentVerificationRequired: boolean
  attachmentIdText: string | null
  messageType: number | null
  visibleText: string
} {
  if (!rawObj) {
    return {
      isSystemCard: false,
      isStaffRequestCard: false,
      isNonAttachmentCard: false,
      isOnlineResumeExport: false,
      isExplicitType177Attachment: false,
      attachmentVerificationRequired: false,
      attachmentIdText: null,
      messageType: null,
      visibleText: ''
    }
  }
  const nestedFromContent = tryParseJsonRecord(rawObj.content)
  const effectiveObj =
    rawObj.type === 'custom' && nestedFromContent ? nestedFromContent : rawObj
  const innerContent =
    tryParseJsonRecord(effectiveObj.content) ??
    (nestedFromContent && nestedFromContent !== effectiveObj ? nestedFromContent : null)
  const fallbackObj =
    tryParseJsonRecord(effectiveObj.fallbackText) ?? tryParseJsonRecord(rawObj.fallbackText)

  // Text messages carrying copied JSON MUST NOT turn into type 177 attachment cards!
  const rawOuterType = rawObj.type
  const numericType =
    rawOuterType === 'text'
      ? Number.NaN
      : Number(effectiveObj.type ?? rawObj.type)
  const hasNumericType = Number.isFinite(numericType)
  const title = pickStr(innerContent, ['title']) ?? pickStr(effectiveObj, ['title']) ?? ''
  const receiverText = pickStr(fallbackObj, ['receiverText', 'senderText']) ?? ''
  const plainText =
    pickStr(rawObj, ['text', 'message']) ??
    pickStr(effectiveObj, ['text', 'message']) ??
    pickStr(innerContent, ['text', 'tips']) ??
    ''
  const visibleText = (plainText || receiverText || title).trim()

  const isOnlineResumeExport =
    rawObj.materialType === 'platform-online-resume-export' ||
    effectiveObj.materialType === 'platform-online-resume-export' ||
    innerContent?.materialType === 'platform-online-resume-export'

  const isCurrentJobSeparator =
    title === '当前沟通' ||
    ZHILIAN_CURRENT_JOB_PREFIX_RE.test(receiverText) ||
    ZHILIAN_CURRENT_JOB_PREFIX_RE.test(plainText)
  const isType177Raw =
    !isOnlineResumeExport && !isCurrentJobSeparator && hasNumericType && numericType === 177
  const isUnsupportedPlaceholder =
    !isType177Raw &&
    (visibleText.includes(ZHILIAN_UNSUPPORTED_FALLBACK_TEXT) ||
      receiverText.includes(ZHILIAN_UNSUPPORTED_FALLBACK_TEXT))
  const isSystemCard =
    (hasNumericType && ZHILIAN_SYSTEM_CARD_TYPES.has(numericType)) ||
    isCurrentJobSeparator ||
    isUnsupportedPlaceholder
  const isStaffRequestCard = hasNumericType && numericType === 11
  const isNonAttachmentCard =
    isSystemCard ||
    isStaffRequestCard ||
    isOnlineResumeExport ||
    (hasNumericType && ZHILIAN_NON_ATTACHMENT_CARD_TYPES.has(numericType))

  const rawAttId = pickStr(innerContent, ['attachmentIdText', 'attachmentId', 'resumeAttachmentId'])
  const validAttId =
    rawAttId &&
    /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(rawAttId) &&
    !/^(?:null|undefined|0+)$/i.test(rawAttId)
      ? rawAttId
      : null
  const rawAttName = pickStr(innerContent, ['attachmentName', 'fileName', 'name', 'title'])
  const rawAttUrl = pickStr(innerContent, ['attachmentUrl', 'downloadUrl', 'url', 'fileUrl'])
  const isType177 = !isNonAttachmentCard && hasNumericType && numericType === 177
  const hasFailedStatus = String(rawObj.status ?? effectiveObj.status ?? '').toLowerCase() === 'failed'
  const hasRealAttachmentMetadata = Boolean(validAttId || rawAttName || rawAttUrl)
  const isExplicitType177Attachment = isType177 && !hasFailedStatus && hasRealAttachmentMetadata
  const attachmentVerificationRequired = isType177 && (!isExplicitType177Attachment || hasFailedStatus)

  return {
    isSystemCard,
    isStaffRequestCard,
    isNonAttachmentCard,
    isOnlineResumeExport,
    isExplicitType177Attachment,
    attachmentVerificationRequired,
    attachmentIdText: validAttId,
    messageType: hasNumericType ? numericType : null,
    visibleText
  }
}

export interface ExtractedRawInboxIdentity {
  uid: string | null
  resumeNumber: string | null
  securityId: string | null
  candidateRef: string | null
  allSecondaryRefs: string[]
}

/**
 * Item #720 R6-P1-3: Single shared candidate identity & reference extractor covering BOTH top-level
 * and nested `user` / `candidate` objects (e.g. `user.resumeNumber`), reused identically across
 * `projectCompactInboxOutputDetailed` and `inbox-reconciler` sanitization/reconciliation.
 */
export function extractRawInboxRowIdentity(
  rec: Record<string, unknown>
): ExtractedRawInboxIdentity {
  const rawUserObj = asRecord(rec.user)
  const rawCandObj = asRecord(rec.candidate)
  const userObj = rawUserObj ?? rawCandObj
  const uid =
    pickStr(rec, ['uid', 'userId', 'userMasterId', 'friendId', 'geekId', 'candidateId', 'id']) ??
    pickStr(rawUserObj, ['uid', 'userId', 'userMasterId', 'geekId', 'candidateId', 'id']) ??
    pickStr(rawCandObj, ['uid', 'userId', 'userMasterId', 'geekId', 'candidateId', 'id'])
  const resumeNumber =
    pickStr(rec, ['resumeNumber', 'resumeId', 'resId']) ??
    pickStr(rawUserObj, ['resumeNumber', 'resumeId', 'resId']) ??
    pickStr(rawCandObj, ['resumeNumber', 'resumeId', 'resId'])
  const securityId =
    pickStr(rec, ['securityId']) ??
    pickStr(rawUserObj, ['securityId']) ??
    pickStr(rawCandObj, ['securityId'])
  const candidateRef =
    pickStr(rec, ['candidateRef', 'securityId', 'resumeNumber']) ??
    pickStr(userObj, ['candidateRef', 'securityId', 'resumeNumber']) ??
    pickStr(rawCandObj, ['candidateRef', 'securityId', 'resumeNumber']) ??
    securityId ??
    resumeNumber ??
    uid
  const allSecondaryRefs = [
    ...new Set(
      [
        pickStr(rec, ['candidateRef']),
        pickStr(rec, ['resumeNumber']),
        pickStr(rec, ['resumeId']),
        pickStr(rec, ['resId']),
        pickStr(rec, ['securityId']),
        pickStr(rawUserObj, ['candidateRef']),
        pickStr(rawUserObj, ['resumeNumber']),
        pickStr(rawUserObj, ['resumeId']),
        pickStr(rawUserObj, ['resId']),
        pickStr(rawUserObj, ['securityId']),
        pickStr(rawCandObj, ['candidateRef']),
        pickStr(rawCandObj, ['resumeNumber']),
        pickStr(rawCandObj, ['resumeId']),
        pickStr(rawCandObj, ['resId']),
        pickStr(rawCandObj, ['securityId'])
      ].filter((v): v is string => Boolean(v && v !== uid))
    )
  ]
  return { uid, resumeNumber, securityId, candidateRef, allSecondaryRefs }
}

export function stripConflictingRefsFromRawInboxRow(
  rawRow: unknown,
  shouldStripRef: (rowUid: string, refToken: string) => boolean
): unknown {
  const row = asRecord(rawRow)
  if (!row) return rawRow
  const { uid } = extractRawInboxRowIdentity(row)
  if (!uid) return rawRow
  let cloned: Record<string, unknown> | null = null
  const REF_FIELDS = ['candidateRef', 'resumeNumber', 'resumeId', 'resId', 'securityId'] as const
  for (const field of REF_FIELDS) {
    const val = pickStr(row, [field])
    if (val && val !== uid && shouldStripRef(uid, val)) {
      if (!cloned) cloned = { ...row }
      delete cloned[field]
    }
  }
  for (const nestedKey of ['user', 'candidate'] as const) {
    const nested = asRecord(row[nestedKey])
    if (!nested) continue
    let nestedCloned: Record<string, unknown> | null = null
    for (const field of REF_FIELDS) {
      const val = pickStr(nested, [field])
      if (val && val !== uid && shouldStripRef(uid, val)) {
        if (!nestedCloned) nestedCloned = { ...nested }
        delete nestedCloned[field]
      }
    }
    if (nestedCloned) {
      if (!cloned) cloned = { ...row }
      cloned[nestedKey] = nestedCloned
    }
  }
  return cloned ?? rawRow
}

function isPendingInboxAttachment(item: CompactInboxItem): boolean {
  if (
    item.attachmentState === 'downloaded_verified' ||
    item.attachmentState === 'stale_unrecoverable'
  ) {
    return false
  }
  return Boolean(
    item.hasAttachmentHint ||
      item.pendingResumeAccept ||
      item.attachmentState === 'pending_download' ||
      item.attachmentState === 'pending_accept'
  )
}

function parseZhilianLastSentencePreview(
  raw: unknown,
  ownAccountId?: string | null
): {
  text: string | null
  sendTime: string | null
  senderType: 'CANDIDATE' | 'STAFF' | 'SYSTEM' | null
  hasAttachmentCard: boolean
  hasExplicitAttachmentCard: boolean
  hasAttachmentTextHint: boolean
  attachmentVerificationRequired: boolean
  attachmentIdText: string | null
  messageType: number | null
  isNonAttachmentCard: boolean
  isOnlineResumeExport: boolean
} {
  const obj = tryParseJsonRecord(raw)
  if (!obj) {
    const plain = typeof raw === 'string' ? raw.trim() : ''
    if (!plain || plain.startsWith('{')) {
      return {
        text: null,
        sendTime: null,
        senderType: null,
        hasAttachmentCard: false,
        hasExplicitAttachmentCard: false,
        hasAttachmentTextHint: false,
        attachmentVerificationRequired: false,
        attachmentIdText: null,
        messageType: null,
        isNonAttachmentCard: false,
        isOnlineResumeExport: false
      }
    }
    if (
      ZHILIAN_CURRENT_JOB_PREFIX_RE.test(plain) ||
      plain.includes(ZHILIAN_UNSUPPORTED_FALLBACK_TEXT)
    ) {
      return {
        text: plain,
        sendTime: null,
        senderType: 'SYSTEM',
        hasAttachmentCard: false,
        hasExplicitAttachmentCard: false,
        hasAttachmentTextHint: false,
        attachmentVerificationRequired: false,
        attachmentIdText: null,
        messageType: null,
        isNonAttachmentCard: true,
        isOnlineResumeExport: false
      }
    }
    const isStaffOrSysRequest = STAFF_OR_SYSTEM_ATTACHMENT_REQUEST_RE.test(plain)
    const hasExplicitClaim =
      !isStaffOrSysRequest && ZHILIAN_EXPLICIT_TEXT_ATTACHMENT_CLAIM_RE.test(plain)
    return {
      text: plain,
      sendTime: null,
      senderType: null,
      hasAttachmentCard: false,
      hasExplicitAttachmentCard: false,
      hasAttachmentTextHint: hasExplicitClaim,
      attachmentVerificationRequired: false,
      attachmentIdText: null,
      messageType: null,
      isNonAttachmentCard: false,
      isOnlineResumeExport: false
    }
  }

  const card = classifyZhilianCardPayload(obj)
  const rawContentStr =
    typeof obj.content === 'string' && !obj.content.trim().startsWith('{') ? obj.content.trim() : ''
  const text = card.visibleText || pickStr(obj, ['text', 'message']) || rawContentStr
  const sendTime = pickStr(obj, ['sendTime', 'time', 'msgTime'])
  const rawSenderType = pickStr(obj, ['senderType', 'lastSenderType', 'fromRole'])?.toUpperCase()
  const senderId = pickStr(obj, ['senderId', 'from'])

  let senderType: 'CANDIDATE' | 'STAFF' | 'SYSTEM' | null = null
  // System/HR structural cards ALWAYS take precedence over raw senderId (Zhilian sets senderId=candidate_uid on type 169!)
  if (card.isSystemCard) {
    senderType = 'SYSTEM'
  } else if (card.isStaffRequestCard) {
    senderType = 'STAFF'
  } else if (rawSenderType === 'STAFF' || rawSenderType === 'HR' || rawSenderType === 'RECRUITER') {
    senderType = 'STAFF'
  } else if (rawSenderType === 'CANDIDATE' || rawSenderType === 'TALENT' || rawSenderType === 'USER') {
    senderType = 'CANDIDATE'
  } else if (rawSenderType === 'SYSTEM' || rawSenderType === 'SYS') {
    senderType = 'SYSTEM'
  } else if (senderId === '0' || senderId?.toLowerCase() === 'system') {
    senderType = 'SYSTEM'
  } else if (isRealPlatformAccountId(ownAccountId) && senderId) {
    senderType = senderId === ownAccountId!.trim() ? 'STAFF' : 'CANDIDATE'
  }

  const isStaffOrSystem = senderType === 'STAFF' || senderType === 'SYSTEM'
  const isStaffOrSysRequest = STAFF_OR_SYSTEM_ATTACHMENT_REQUEST_RE.test(text)
  const hasExplicitAttachmentCard = !isStaffOrSystem && card.isExplicitType177Attachment
  const hasAttachmentTextHint =
    !isStaffOrSystem &&
    !card.isNonAttachmentCard &&
    !hasExplicitAttachmentCard &&
    !isStaffOrSysRequest &&
    !text.trim().startsWith('{') &&
    ZHILIAN_EXPLICIT_TEXT_ATTACHMENT_CLAIM_RE.test(text)
  return {
    text: text || null,
    sendTime,
    senderType,
    hasAttachmentCard: hasExplicitAttachmentCard,
    hasExplicitAttachmentCard,
    hasAttachmentTextHint,
    attachmentVerificationRequired: !isStaffOrSystem && card.attachmentVerificationRequired,
    attachmentIdText: hasExplicitAttachmentCard ? card.attachmentIdText : null,
    messageType: card.messageType,
    isNonAttachmentCard: card.isNonAttachmentCard,
    isOnlineResumeExport: card.isOnlineResumeExport
  }
}

export interface ProjectCompactInboxParams {
  platform: PlatformId
  rawData: Record<string, unknown>
  workspaceDir?: string
  ledgerIndex: CandidateLedgerLookup
  maxInlineBytes?: number
  accountId?: string | null
  mode?: 'reconcile' | 'incremental' | 'full'
  targetJobIds?: readonly string[]
  threadStates?: ReadonlyMap<string, InboxThreadReconcileRecord>
}

export interface CompactInboxDetailedProjectionResult {
  projected: CompactInboxProjectionResult
  allItems: CompactInboxItem[]
}

/**
 * Projects `recruit_channel_inbox` payloads into compact inline unread conversation summaries
 * AND returns the full un-truncated `allItems` list for host-side caches (`recentInboxActivityBySlot`
 * and `InboxReconcileStore`), preventing silent starvation of `recruiterInitiated` / pending attachments
 * and never coercing unknown `null` unread counts to `unreadTotal: 0`.
 */
export async function projectCompactInboxOutputDetailed(
  params: ProjectCompactInboxParams
): Promise<CompactInboxDetailedProjectionResult> {
  const { platform, rawData, workspaceDir, ledgerIndex, accountId, mode, threadStates } = params
  const maxInlineBytes = params.maxInlineBytes ?? DEFAULT_MAX_INLINE_BYTES
  const targetJobSet =
    params.targetJobIds && params.targetJobIds.length > 0
      ? new Set(params.targetJobIds.map((id) => id.trim()).filter(Boolean))
      : null

  const { list, artifactPath } = await loadSavedArtifactListIfNeeded(rawData, workspaceDir)
  const rawEntries =
    list ??
    (Array.isArray(rawData.conversationSummaries) ? rawData.conversationSummaries : null) ??
    (Array.isArray(rawData.conversations) ? rawData.conversations : null) ??
    (Array.isArray(rawData.rows) ? rawData.rows : null) ??
    []

  const newOrChangedSet = new Set<string>(
    Array.isArray(rawData.newOrChangedSessionIds)
      ? rawData.newOrChangedSessionIds.map((s) => String(s).trim()).filter(Boolean)
      : []
  )

  const allItems: CompactInboxItem[] = []
  let observedUnreadTotal = 0
  let nullUnreadItemsCount = 0

  for (const rawEntry of rawEntries) {
    const rec = asRecord(rawEntry)
    if (!rec) continue
    const userObj = asRecord(rec.user) ?? asRecord(rec.candidate)
    const jobObj = asRecord(rec.job)
    const convSummary = asRecord(rec.conversationSummary)
    const extractedIdentity = extractRawInboxRowIdentity(rec)
    const uid = extractedIdentity.uid
    const resumeNumber = extractedIdentity.resumeNumber
    const resumeLanguage =
      pickStr(rec, ['resumeLanguage', 'language']) ??
      pickStr(userObj, ['resumeLanguage', 'language'])
    const securityId = extractedIdentity.securityId
    const encryptUid = pickStr(rec, ['encryptUid', 'encryptFriendId', 'encryptGeekId'])
    const friendSource = pickNum(rec, ['friendSource', 'geekSource'])
    const oppositeImId =
      pickStr(rec, ['oppositeImId']) ?? pickStr(convSummary, ['oppositeImId'])
    const sessionType = pickStr(rec, ['sessionType'])
    const hasChatSession =
      typeof rec.hasChatSession === 'boolean'
        ? rec.hasChatSession
        : typeof convSummary?.hasChatSession === 'boolean'
          ? convSummary.hasChatSession
          : undefined
    const candidateRef = extractedIdentity.candidateRef
    const name = clampText(
      pickStr(rec, ['name', 'candidateName', 'userName', 'geekName']) ??
        pickStr(userObj, ['name', 'userName']),
      24
    )
    const jobTitle = clampText(
      pickStr(rec, ['jobTitle', 'jobName', 'positionName']) ??
        pickStr(convSummary, ['jobTitle', 'jobName']) ??
        pickStr(jobObj, ['jobTitle', 'title', 'name']),
      36
    )
    const jobNumber =
      pickStr(rec, ['jobNumber', 'jobId', 'encryptJobId', 'platformJobId']) ??
      pickStr(jobObj, ['jobNumber', 'jobId', 'id'])
    const jobId =
      platform === 'liepin' || platform === '51job'
        ? (pickStr(rec, ['jobId']) ?? pickStr(jobObj, ['jobId', 'id']))
        : null
    const encryptJobId =
      platform === 'boss'
        ? (pickStr(rec, ['encryptJobId', 'platformJobId', 'encJobId', 'jobId']) ??
            pickStr(jobObj, ['encryptJobId', 'jobId']))
        : null
    const rawUnreadCount =
      pickNum(rec, ['unreadCount', 'unread', 'unreadNum', 'unReadCount']) ??
      pickNum(convSummary, ['unreadCount', 'unread', 'unreadNum'])
    const unreadBool =
      typeof rec.unread === 'boolean'
        ? rec.unread
        : typeof convSummary?.unread === 'boolean'
          ? convSummary.unread
          : null
    const unreadCount = rawUnreadCount ?? (unreadBool !== null ? (unreadBool ? 1 : 0) : null)
    if (unreadCount === null) {
      nullUnreadItemsCount += 1
    } else if (unreadCount > 0) {
      observedUnreadTotal += unreadCount
    }

    const parsedSentence = rec.lastSentence
      ? parseZhilianLastSentencePreview(rec.lastSentence, accountId)
      : null
    const directCard =
      platform === 'zhilian' && (rec.type === 'custom' || typeof rec.content === 'string')
        ? classifyZhilianCardPayload(rec)
        : null
    const lastMsgTime =
      pickStr(rec, [
        'lastMsgTime',
        'lastSendTime',
        'communicateTime',
        'sortTime',
        'lastMessageTime',
        'lastChatTime',
        'updatedAt',
        'modifiedTime',
        'sendTime'
      ]) ??
      pickStr(convSummary, ['latestMsgTime', 'lastSendTime', 'lastMsgTime']) ??
      parsedSentence?.sendTime ??
      null
    const origin = pickStr(rec, ['origin', 'conversationOrigin', 'source', 'channel'])
    const conversationId = pickStr(rec, ['conversationId', 'sessionId', 'chatId'])
    const candidateState = pickStr(rec, ['candidateState'])
    const latestMessageId =
      pickStr(rec, ['latestMessageId', 'latestMsgId']) ??
      pickStr(convSummary, ['latestMsgId']) ??
      pickStr(tryParseJsonRecord(rec.lastSentence), ['idServer', 'id', 'mid', 'msgId', 'messageId'])
    const lastMessageFingerprint =
      pickStr(rec, ['lastMessageFingerprint']) ?? pickStr(convSummary, ['lastMessageFingerprint']) ?? null
    const rawLastMsgType = rec.lastMessageType ?? convSummary?.lastMessageType
    const lastMessageType =
      typeof rawLastMsgType === 'number' && Number.isFinite(rawLastMsgType)
        ? rawLastMsgType
        : directCard?.messageType ?? parsedSentence?.messageType ?? null
    const isUpstreamZhilianNonAttachmentType =
      platform === 'zhilian' &&
      lastMessageType !== null &&
      (ZHILIAN_SYSTEM_CARD_TYPES.has(lastMessageType) ||
        ZHILIAN_NON_ATTACHMENT_CARD_TYPES.has(lastMessageType))
    const isZhilianOnlineResumeExport =
      platform === 'zhilian' &&
      (rec.materialType === 'platform-online-resume-export' ||
        directCard?.isOnlineResumeExport === true ||
        parsedSentence?.isOnlineResumeExport === true)
    const lastTextRaw =
      pickStr(rec, ['lastMessage', 'latestMsgText', 'lastText', 'lastMsg']) ??
      pickStr(convSummary, ['latestMsgText', 'lastMessage']) ??
      parsedSentence?.text ??
      directCard?.visibleText ??
      ''
    const lastMessage = clampText(lastTextRaw, 120)

    const isExplicitOrIncompleteType177 =
      platform === 'zhilian' &&
      !isZhilianOnlineResumeExport &&
      (lastMessageType === 177 ||
        directCard?.isExplicitType177Attachment === true ||
        directCard?.attachmentVerificationRequired === true ||
        parsedSentence?.hasExplicitAttachmentCard === true ||
        parsedSentence?.attachmentVerificationRequired === true)
    const isZhilianSystemText =
      platform === 'zhilian' &&
      !isExplicitOrIncompleteType177 &&
      (ZHILIAN_CURRENT_JOB_PREFIX_RE.test(lastTextRaw.trim()) ||
        lastTextRaw.includes(ZHILIAN_UNSUPPORTED_FALLBACK_TEXT) ||
        directCard?.isSystemCard === true ||
        parsedSentence?.senderType === 'SYSTEM')
    const isZhilianNonAttachmentCard =
      platform === 'zhilian' &&
      (isZhilianSystemText ||
        isUpstreamZhilianNonAttachmentType ||
        isZhilianOnlineResumeExport ||
        directCard?.isNonAttachmentCard === true ||
        parsedSentence?.isNonAttachmentCard === true)

    const rawSenderType =
      pickStr(rec, ['lastSenderType'])?.toUpperCase() ??
      pickStr(convSummary, ['lastDirection'])?.toUpperCase() ??
      null
    let lastSenderType: 'CANDIDATE' | 'STAFF' | 'SYSTEM' | null =
      parsedSentence?.senderType ?? null
    if (isZhilianSystemText) {
      lastSenderType = 'SYSTEM'
    } else if (directCard?.isStaffRequestCard) {
      lastSenderType = 'STAFF'
    } else if (rawSenderType === 'STAFF' || rawSenderType === 'HR' || rawSenderType === 'RECRUITER' || rawSenderType === 'OUTBOUND') {
      lastSenderType = 'STAFF'
    } else if (
      rawSenderType === 'CANDIDATE' ||
      rawSenderType === 'TALENT' ||
      rawSenderType === 'USER' ||
      rawSenderType === 'INBOUND'
    ) {
      lastSenderType = 'CANDIDATE'
    } else if (rawSenderType === 'SYSTEM' || rawSenderType === 'SYS') {
      lastSenderType = 'SYSTEM'
    } else if (isRealPlatformAccountId(accountId) && pickStr(rec, ['lastSenderId'])) {
      lastSenderType = pickStr(rec, ['lastSenderId']) === accountId!.trim() ? 'STAFF' : 'CANDIDATE'
    }

    const isStaffOrSystem = lastSenderType === 'STAFF' || lastSenderType === 'SYSTEM'
    const isBossExchangeWechatOrContactText =
      platform === 'boss' &&
      /交换微信|交换联系方式|加微信|换微信/.test(lastTextRaw) &&
      !/附件简历|发送.*简历|简历附件/.test(lastTextRaw)
    const pendingResumeAccept = Boolean(
      !isBossExchangeWechatOrContactText &&
        (rec.pendingResumeAccept === true ||
          rec.pendingResumeAcceptHint === true ||
          (platform === 'boss' &&
            !isStaffOrSystem &&
            /发送了.*附件简历|请求发送.*简历|附件简历.*接收|向您发送了简历/.test(lastTextRaw)))
    )
    const attachmentVerificationRequired = Boolean(
      !isStaffOrSystem &&
        (rec.attachmentVerificationRequired === true ||
          convSummary?.attachmentVerificationRequired === true ||
          directCard?.attachmentVerificationRequired === true ||
          parsedSentence?.attachmentVerificationRequired === true)
    )
    const attachmentIdText =
      pickStr(rec, ['attachmentIdText']) ??
      directCard?.attachmentIdText ??
      parsedSentence?.attachmentIdText ??
      null
    const hasExplicitAttachmentCard = Boolean(
      pendingResumeAccept ||
        (!isStaffOrSystem &&
          !isZhilianNonAttachmentCard &&
          !isZhilianOnlineResumeExport &&
          (rec.hasExplicitAttachmentCard === true ||
            rec.hasAttachment === true ||
            (rec.hasAttachmentCard === true &&
              !STAFF_OR_SYSTEM_ATTACHMENT_REQUEST_RE.test(lastTextRaw) &&
              !(platform === 'zhilian' && ZHILIAN_ONLINE_RESUME_NON_ATTACHMENT_RE.test(lastTextRaw))) ||
            convSummary?.hasAttachmentCard === true ||
            parsedSentence?.hasExplicitAttachmentCard === true ||
            directCard?.isExplicitType177Attachment === true))
    )
    const hasAttachmentTextHint = Boolean(
      !isStaffOrSystem &&
        !isZhilianNonAttachmentCard &&
        !isZhilianOnlineResumeExport &&
        !hasExplicitAttachmentCard &&
        !lastTextRaw.trim().startsWith('{') &&
        !STAFF_OR_SYSTEM_ATTACHMENT_REQUEST_RE.test(lastTextRaw) &&
        (platform === 'zhilian'
          ? rec.hasAttachmentTextHint === true ||
            parsedSentence?.hasAttachmentTextHint === true ||
            ZHILIAN_EXPLICIT_TEXT_ATTACHMENT_CLAIM_RE.test(lastTextRaw)
          : parsedSentence?.hasAttachmentCard === true ||
            CANDIDATE_ATTACHMENT_TEXT_HINT_RE.test(lastTextRaw))
    )
    const hasAttachmentHint = Boolean(
      hasExplicitAttachmentCard ||
        attachmentVerificationRequired ||
        (!isStaffOrSystem && !isZhilianNonAttachmentCard && rec.hasAttachmentHint === true) ||
        hasAttachmentTextHint
    )
    const rawReviewAction = pickStr(rec, ['reviewAction', 'nextAction', 'actionRequired', 'statusCode'])
    const isVerifySessionItem =
      rawReviewAction === 'VERIFY_SESSION' ||
      rec.verifySession === true ||
      rec.sessionConflict === true
    const isVerifyAttachmentItem =
      rawReviewAction === 'VERIFY_ATTACHMENT' || rec.verifyAttachment === true
    const itemPendingEvidence = Array.isArray(rec.pendingEvidence)
      ? (rec.pendingEvidence.filter((e): e is Record<string, unknown> => Boolean(asRecord(e))) as Record<string, unknown>[])
      : []
    const itemOriginalRequestId = pickStr(rec, ['originalRequestId', 'requestId'])
    const isAnomalousReviewItem =
      isVerifySessionItem || isVerifyAttachmentItem || itemPendingEvidence.length > 0

    const isConfirmedNonAttachmentMessage = Boolean(
      platform === 'zhilian' &&
        !isAnomalousReviewItem &&
        !hasExplicitAttachmentCard &&
        !hasAttachmentTextHint &&
        !attachmentVerificationRequired &&
        !pendingResumeAccept &&
        lastSenderType !== null &&
        (isZhilianNonAttachmentCard ||
          isZhilianOnlineResumeExport ||
          isStaffOrSystem ||
          Boolean(lastMessageFingerprint) ||
          (lastTextRaw.trim().length > 0 && !lastTextRaw.trim().startsWith('{')))
    )

    const canonicalUid = ledgerIndex.resolveCanonicalUid(uid, candidateRef)
    const threadState =
      (canonicalUid ? threadStates?.get(canonicalUid) : undefined) ??
      (uid ? threadStates?.get(uid) : undefined) ??
      (candidateRef ? threadStates?.get(candidateRef) : undefined)

    const msgTimeMs = parseTimestampMs(lastMsgTime)
    const verifiedNoAttIds = new Set<string>([
      ...(threadState?.historyVerifiedNoAttachmentMsgId
        ? [threadState.historyVerifiedNoAttachmentMsgId]
        : []),
      ...(threadState?.historyVerifiedNoAttachmentMsgIds ?? [])
    ])
    const fingerprintMismatch = Boolean(
      lastMessageFingerprint &&
        threadState?.verifiedNoAttachmentFingerprint &&
        lastMessageFingerprint !== threadState.verifiedNoAttachmentFingerprint
    )
    // P0-03 & Item #558 P1-3: Never suppress a new item that lacks a timestamp, carries a new latestMessageId
    // at the same timestamp, OR carries a DIFFERENT lastMessageFingerprint (same-ID updated content)!
    const isHistoryVerifiedNoAttachment = Boolean(
      !fingerprintMismatch &&
        threadState?.historyVerifiedNoAttachmentMsgTimeMs != null &&
        msgTimeMs !== null &&
        (msgTimeMs < threadState.historyVerifiedNoAttachmentMsgTimeMs ||
          (msgTimeMs === threadState.historyVerifiedNoAttachmentMsgTimeMs &&
            (!latestMessageId || verifiedNoAttIds.size === 0 || verifiedNoAttIds.has(latestMessageId))))
    )

    const verifiedMeta =
      (canonicalUid ? ledgerIndex.verifiedAttachmentMetaByUid?.get(canonicalUid) : undefined) ??
      (uid ? ledgerIndex.verifiedAttachmentMetaByUid?.get(uid) : undefined) ??
      (candidateRef ? ledgerIndex.verifiedAttachmentMetaByUid?.get(candidateRef) : undefined)
    const knownDownloadedIds = [
      ...new Set([
        ...(threadState?.downloadedAttachmentIds ?? []),
        ...(verifiedMeta?.attachmentIds ?? [])
      ])
    ]
    const knownDownloadedFps = threadState?.downloadedAttachmentFingerprints ?? []
    const attachmentIdAlreadyDownloaded = Boolean(
      attachmentIdText && knownDownloadedIds.length > 0 && knownDownloadedIds.includes(attachmentIdText)
    )
    const threadPendingIds = threadState?.pendingAttachmentIds ?? []
    const threadHasUnarchivedPendingId = threadPendingIds.some(
      (id) => !knownDownloadedIds.includes(id)
    )
    const threadOwnPendingTimeMs =
      threadState?.pendingAttachmentMsgTimeMs ?? threadState?.lastSeenMsgTimeMs ?? null
    const effectivePendingTimeMs = threadOwnPendingTimeMs ?? msgTimeMs
    const threadHasStrongPendingEvidence = Boolean(
      threadHasUnarchivedPendingId ||
        threadState?.attachmentVerificationRequired === true ||
        threadState?.attachmentEvidence === 'card' ||
        threadState?.attachmentEvidence === 'history' ||
        threadState?.attachmentEvidence === 'accept'
    )
    // Item #720 R2-P1-4: A thread's own newer/distinct strong pending attachment B MUST NEVER be hidden
    // or zeroed out merely because an inbox row carries an older archived attachmentId A (while still
    // letting weak/legacy STAFF false-positive pending_download records self-heal via shouldHealLegacyFalsePending).
    const threadHasDistinctNewerPending = Boolean(
      threadState?.attachmentState === 'pending_accept' ||
        (threadState?.attachmentState === 'pending_download' &&
          threadHasStrongPendingEvidence &&
          (threadHasUnarchivedPendingId ||
            threadState.attachmentVerificationRequired === true ||
            threadState.attachmentEvidence === 'accept' ||
            (threadPendingIds.length === 0 &&
              (threadOwnPendingTimeMs === null ||
                verifiedMeta?.archivedAtMs == null ||
                threadOwnPendingTimeMs > verifiedMeta.archivedAtMs))))
    )
    const threadHasUnverifiedPendingAttachment = Boolean(
      threadHasDistinctNewerPending ||
        (!attachmentIdAlreadyDownloaded &&
          threadState?.attachmentState === 'pending_download' &&
          (threadState.attachmentEvidence === 'card' ||
            threadState.attachmentEvidence === 'history' ||
            threadState.attachmentEvidence === 'accept') &&
          !(
            effectivePendingTimeMs !== null &&
            verifiedMeta?.archivedAtMs != null &&
            effectivePendingTimeMs <= verifiedMeta.archivedAtMs &&
            threadPendingIds.length === 0
          ))
    )
    const hasNewUnverifiedAttachmentAfterDownload = Boolean(
      threadHasUnverifiedPendingAttachment ||
        (!attachmentIdAlreadyDownloaded &&
          ((hasExplicitAttachmentCard &&
            attachmentIdText &&
            knownDownloadedIds.length > 0 &&
            !knownDownloadedIds.includes(attachmentIdText)) ||
            (threadState?.attachmentState === 'downloaded_verified' &&
              hasExplicitAttachmentCard &&
              lastMessageFingerprint &&
              knownDownloadedFps.length > 0 &&
              !knownDownloadedFps.includes(lastMessageFingerprint)) ||
            ((hasExplicitAttachmentCard ||
              pendingResumeAccept ||
              (hasAttachmentHint && !isHistoryVerifiedNoAttachment)) &&
              msgTimeMs !== null &&
              verifiedMeta?.archivedAtMs != null &&
              msgTimeMs > verifiedMeta.archivedAtMs + 60_000 &&
              !(lastMessageFingerprint && knownDownloadedFps.includes(lastMessageFingerprint)))))
    )

    const isVerifiedInLedger = Boolean(
      !hasNewUnverifiedAttachmentAfterDownload &&
        (attachmentIdAlreadyDownloaded ||
          (canonicalUid && ledgerIndex.verifiedAttachmentUids.has(canonicalUid)) ||
          (uid && ledgerIndex.verifiedAttachmentUids.has(uid)) ||
          (candidateRef && ledgerIndex.verifiedAttachmentUids.has(candidateRef)) ||
          threadState?.attachmentState === 'downloaded_verified')
    )
    const isPartialResponse = Boolean(
      rawData.partial === true ||
        rawData.partialInbox === true ||
        rawData.complete === false ||
        (Array.isArray(rawData.pendingEvidence) && rawData.pendingEvidence.length > 0)
    )
    const shouldHealLegacyFalsePending = Boolean(
      !isAnomalousReviewItem &&
        !isPartialResponse &&
        !hasExplicitAttachmentCard &&
        !attachmentVerificationRequired &&
        ((threadState?.attachmentState === 'pending_download' &&
          (isHistoryVerifiedNoAttachment ||
            ((lastSenderType === 'STAFF' || lastSenderType === 'SYSTEM' || isConfirmedNonAttachmentMessage) &&
              !hasAttachmentHint &&
              !pendingResumeAccept &&
              threadState.attachmentEvidence !== 'card' &&
              threadState.attachmentEvidence !== 'history' &&
              threadState.attachmentEvidence !== 'accept'))) ||
          (threadState?.attachmentState === 'pending_accept' && isHistoryVerifiedNoAttachment))
    )
    const effectiveHasExplicitAttachmentCard = hasExplicitAttachmentCard
    const effectiveHasAttachmentHint = isVerifiedInLedger
      ? false
      : hasExplicitAttachmentCard ||
          attachmentVerificationRequired ||
          (threadHasDistinctNewerPending && !shouldHealLegacyFalsePending)
        ? true
        : isHistoryVerifiedNoAttachment
          ? false
          : hasAttachmentHint
    const isStaleUnrecoverableGhost = threadState?.attachmentState === 'stale_unrecoverable'
    const effectivePendingResumeAccept =
      isVerifiedInLedger || isHistoryVerifiedNoAttachment || isStaleUnrecoverableGhost
        ? false
        : pendingResumeAccept
    const attachmentState: InboxAttachmentState | undefined = isVerifiedInLedger
      ? 'downloaded_verified'
      : isStaleUnrecoverableGhost
        ? 'stale_unrecoverable'
        : effectivePendingResumeAccept
          ? 'pending_accept'
          : effectiveHasAttachmentHint
            ? 'pending_download'
            : shouldHealLegacyFalsePending
              ? 'none'
              : threadState?.attachmentState

    const hasNewerThanHandled = Boolean(
      threadState &&
        threadState.lastHandledMsgTimeMs !== null &&
        msgTimeMs !== null &&
        msgTimeMs > threadState.lastHandledMsgTimeMs
    )
    const tsChanged = rec.tsChanged === true
    const isNewOrChanged = Boolean(
      rec.isNewOrChanged === true ||
        tsChanged ||
        (conversationId && newOrChangedSet.has(conversationId)) ||
        hasNewerThanHandled ||
        (attachmentState === 'pending_accept' || attachmentState === 'pending_download')
    )

    const itemJobKeys = [jobNumber, jobId, encryptJobId].filter((v): v is string => Boolean(v))
    const inTargetJobScope =
      targetJobSet === null
        ? true
        : itemJobKeys.length > 0 && itemJobKeys.some((k) => targetJobSet.has(k))

    const { status: ledgerStatus, skipReason } = ledgerIndex.resolveStatus(uid, candidateRef)
    // 0ms local SQLite/TalentPool origin enrichment: when platform list omits `origin` (e.g. Zhilian conversations),
    // any candidate already recorded as greeted by us is deterministically `recruiterInitiated`.
    const resolvedOrigin =
      origin ??
      (ledgerStatus === 'already_greeted' ||
      Boolean(canonicalUid && ledgerIndex.greetedUids.has(canonicalUid)) ||
      Boolean(uid && ledgerIndex.greetedUids.has(uid))
        ? 'recruiterInitiated'
        : null)
    const item: CompactInboxItem = {
      platform,
      uid,
      candidateRef,
      unreadCount,
      hasAttachmentHint: effectiveHasAttachmentHint,
      ledgerStatus
    }
    if (name) item.name = name
    if (jobTitle) item.jobTitle = jobTitle
    if (jobNumber) item.jobNumber = jobNumber
    if (jobId) item.jobId = jobId
    if (encryptJobId) item.encryptJobId = encryptJobId
    if (resumeNumber) item.resumeNumber = resumeNumber
    if (resumeLanguage) item.resumeLanguage = resumeLanguage
    if (securityId) item.securityId = securityId
    if (encryptUid) item.encryptUid = encryptUid
    if (friendSource !== null) item.friendSource = friendSource
    if (oppositeImId) item.oppositeImId = oppositeImId
    if (sessionType) item.sessionType = sessionType
    if (hasChatSession !== undefined) item.hasChatSession = hasChatSession
    if (effectiveHasExplicitAttachmentCard) item.hasExplicitAttachmentCard = true
    if (hasAttachmentTextHint && !isHistoryVerifiedNoAttachment) item.hasAttachmentTextHint = true
    if (attachmentVerificationRequired) item.attachmentVerificationRequired = true
    if (isConfirmedNonAttachmentMessage) item.isConfirmedNonAttachmentMessage = true
    if (lastMessageType !== null) item.lastMessageType = lastMessageType
    if (lastMessageFingerprint) item.lastMessageFingerprint = lastMessageFingerprint
    if (attachmentIdText) item.attachmentIdText = attachmentIdText
    if (effectivePendingResumeAccept) item.pendingResumeAccept = true
    if (lastMessage) item.lastMessage = lastMessage
    if (lastSenderType) item.lastSenderType = lastSenderType
    if (lastMsgTime) item.lastMsgTime = lastMsgTime
    if (resolvedOrigin) item.origin = resolvedOrigin
    if (conversationId) item.conversationId = conversationId
    if (candidateState) item.candidateState = candidateState
    if (latestMessageId) item.latestMessageId = latestMessageId
    if (isNewOrChanged) item.isNewOrChanged = true
    if (tsChanged) item.tsChanged = true
    if (targetJobSet !== null) item.inTargetJobScope = inTargetJobScope
    if (attachmentState) item.attachmentState = attachmentState
    const effectiveReplyTriageState =
      isVerifiedInLedger && threadState?.replyTriageState === 'needs_download'
        ? 'handled'
        : shouldHealLegacyFalsePending && threadState?.replyTriageState === 'needs_download'
          ? 'none'
          : threadState?.replyTriageState
    if (effectiveReplyTriageState) item.replyTriageState = effectiveReplyTriageState
    if (rawReviewAction) item.reviewAction = rawReviewAction
    if (isVerifySessionItem) item.sessionConflict = true
    if (isVerifyAttachmentItem) item.verifyAttachment = true
    if (itemPendingEvidence.length > 0) item.pendingEvidence = itemPendingEvidence.slice(0, 10)
    if (itemOriginalRequestId) item.originalRequestId = itemOriginalRequestId
    if (skipReason) item.skipReason = skipReason
    allItems.push(item)
  }

  // Deterministic 4-tier priority sort:
  // (1) pendingAttachments -> (2) verified unread -> (3) isNewOrChanged / tsChanged -> (4) recruiterInitiated (candidate replied) -> (5) lastMsgTime DESC
  allItems.sort((a, b) => {
    const attDelta = Number(isPendingInboxAttachment(b)) - Number(isPendingInboxAttachment(a))
    if (attDelta !== 0) return attDelta
    const aHasUnread = (a.unreadCount ?? 0) > 0 ? 1 : 0
    const bHasUnread = (b.unreadCount ?? 0) > 0 ? 1 : 0
    if (bHasUnread !== aHasUnread) return bHasUnread - aHasUnread
    const changedDelta =
      Number(b.isNewOrChanged === true || b.tsChanged === true) -
      Number(a.isNewOrChanged === true || a.tsChanged === true)
    if (changedDelta !== 0) return changedDelta
    const aRecReply = a.origin === 'recruiterInitiated' && a.lastSenderType !== 'STAFF' ? 1 : 0
    const bRecReply = b.origin === 'recruiterInitiated' && b.lastSenderType !== 'STAFF' ? 1 : 0
    if (bRecReply !== aRecReply) return bRecReply - aRecReply
    const aTs = parseTimestampMs(a.lastMsgTime) ?? 0
    const bTs = parseTimestampMs(b.lastMsgTime) ?? 0
    return bTs - aTs
  })

  const byOriginCounts: InboxOriginCounts = {
    recruiterInitiated: 0,
    candidateInitiated: 0,
    unknown: 0
  }
  for (const item of allItems) {
    byOriginCounts[classifyInboxOrigin(item.origin)] += 1
  }

  // 4-phase deterministic inline budget allocation (Item #501):
  // Phase 1: Always admit pending undownloaded attachments first (never squeezed out by old backlog)
  // Phase 2: Interleave verified-unread / tsChanged / isNewOrChanged items 1:1 across recruiter & candidate origins
  // Phase 3: Guarantee floors: >=50% remaining budget for recruiterInitiated AND >=30% (and >=3 items) for candidateInitiated
  // Phase 4: Fill leftover budget 1:1 interleaved across deferredRecruiter & deferredCandidate, then unknown
  const totalBudget = Math.max(2_400, maxInlineBytes - 1_200)
  const pendingItems: CompactInboxItem[] = []
  const priorityRecruiter: CompactInboxItem[] = []
  const priorityCandidate: CompactInboxItem[] = []
  const regularRecruiter: CompactInboxItem[] = []
  const regularCandidate: CompactInboxItem[] = []
  const unknownItems: CompactInboxItem[] = []

  const isPrioritySignal = (item: CompactInboxItem): boolean =>
    (item.unreadCount ?? 0) > 0 || item.tsChanged === true || item.isNewOrChanged === true

  for (const item of allItems) {
    if (isPendingInboxAttachment(item)) {
      pendingItems.push(item)
    } else if (item.origin === 'recruiterInitiated') {
      if (isPrioritySignal(item)) priorityRecruiter.push(item)
      else regularRecruiter.push(item)
    } else if (item.origin === 'candidateInitiated') {
      if (isPrioritySignal(item)) priorityCandidate.push(item)
      else regularCandidate.push(item)
    } else {
      unknownItems.push(item)
    }
  }

  const inlineItems: CompactInboxItem[] = []
  const includedSet = new Set<CompactInboxItem>()
  let remainingBudget = totalBudget
  const byteSizeOf = (item: CompactInboxItem): number =>
    Buffer.byteLength(JSON.stringify(item), 'utf8') + 2

  const tryPush = (item: CompactInboxItem, capRemaining: number): boolean => {
    if (includedSet.has(item)) return false
    const serializedLen = byteSizeOf(item)
    if (inlineItems.length > 0 && serializedLen > capRemaining) return false
    inlineItems.push(item)
    includedSet.add(item)
    remainingBudget -= serializedLen
    return true
  }

  // Phase 1: Pending attachments always win top slots
  for (const item of pendingItems) {
    if (!tryPush(item, Math.max(0, remainingBudget))) break
  }

  const budgetAfterPending = Math.max(0, remainingBudget)
  const allCandidatePool = [...priorityCandidate, ...regularCandidate]
  const allRecruiterPool = [...priorityRecruiter, ...regularRecruiter]
  const candidateFloorMinItems = Math.min(3, allCandidatePool.length)
  const candidateFloorTargetBytes =
    allCandidatePool.length > 0 ? Math.floor(budgetAfterPending * 0.3) : 0
  const recruiterFloorTargetBytes =
    allRecruiterPool.length > 0 ? Math.floor(budgetAfterPending * 0.5) : 0

  let candidateBytesAdmitted = 0
  let candidateCountAdmitted = 0
  let recruiterBytesAdmitted = 0

  const estimateCandidateReserveBytes = (): number => {
    if (allCandidatePool.length === 0) return 0
    const remainingMinItems = Math.max(0, candidateFloorMinItems - candidateCountAdmitted)
    let minItemBytes = 0
    if (remainingMinItems > 0) {
      let counted = 0
      for (const c of allCandidatePool) {
        if (includedSet.has(c)) continue
        minItemBytes += byteSizeOf(c)
        counted += 1
        if (counted >= remainingMinItems) break
      }
    }
    const floorBytesLeft = Math.max(0, candidateFloorTargetBytes - candidateBytesAdmitted)
    return Math.max(minItemBytes, floorBytesLeft)
  }

  // Phase 2: Interleave priority items (verified unread / tsChanged / isNewOrChanged) 1:1 across origins
  let pRecIdx = 0
  let pCandIdx = 0
  while (
    remainingBudget > 0 &&
    (pRecIdx < priorityRecruiter.length || pCandIdx < priorityCandidate.length)
  ) {
    let pushedAny = false
    if (pRecIdx < priorityRecruiter.length) {
      const item = priorityRecruiter[pRecIdx++]!
      const len = byteSizeOf(item)
      const candReserve = estimateCandidateReserveBytes()
      const capForRec = Math.max(0, remainingBudget - candReserve)
      if (tryPush(item, capForRec)) {
        recruiterBytesAdmitted += len
        pushedAny = true
      }
    }
    if (pCandIdx < priorityCandidate.length && remainingBudget > 0) {
      const item = priorityCandidate[pCandIdx++]!
      const len = byteSizeOf(item)
      const recReserve =
        allRecruiterPool.length > 0
          ? Math.max(0, recruiterFloorTargetBytes - recruiterBytesAdmitted)
          : 0
      const needCandFloor =
        candidateCountAdmitted < candidateFloorMinItems ||
        candidateBytesAdmitted < candidateFloorTargetBytes
      const capForCand = needCandFloor
        ? Math.max(0, remainingBudget)
        : Math.max(0, remainingBudget - recReserve)
      if (tryPush(item, capForCand)) {
        candidateBytesAdmitted += len
        candidateCountAdmitted += 1
        pushedAny = true
      }
    }
    if (!pushedAny) break
  }

  // Phase 3a: Satisfy guaranteed recruiterInitiated floor (>= 50% of post-pending budget) while preserving candidate floor
  for (const item of allRecruiterPool) {
    if (includedSet.has(item)) continue
    if (recruiterBytesAdmitted >= recruiterFloorTargetBytes && allCandidatePool.length > 0) break
    const len = byteSizeOf(item)
    const candReserve = estimateCandidateReserveBytes()
    const capForRec = Math.max(0, remainingBudget - candReserve)
    if (tryPush(item, capForRec)) {
      recruiterBytesAdmitted += len
    } else {
      break
    }
  }

  // Phase 3b: Satisfy guaranteed candidateInitiated floor (>= 30% of post-pending budget AND >= 3 items when available)
  for (const item of allCandidatePool) {
    if (includedSet.has(item)) continue
    if (
      candidateCountAdmitted >= candidateFloorMinItems &&
      candidateBytesAdmitted >= candidateFloorTargetBytes
    ) {
      break
    }
    const len = byteSizeOf(item)
    if (tryPush(item, Math.max(0, remainingBudget))) {
      candidateBytesAdmitted += len
      candidateCountAdmitted += 1
    } else {
      break
    }
  }

  // Phase 4: Fill leftover budget interleaved 1:1 across remaining recruiterInitiated & candidateInitiated, then unknown
  const deferredRecruiter = allRecruiterPool.filter((item) => !includedSet.has(item))
  const deferredCandidate = allCandidatePool.filter((item) => !includedSet.has(item))
  let dRecIdx = 0
  let dCandIdx = 0
  while (
    remainingBudget > 0 &&
    (dRecIdx < deferredRecruiter.length || dCandIdx < deferredCandidate.length)
  ) {
    let pushed = false
    if (dRecIdx < deferredRecruiter.length) {
      if (tryPush(deferredRecruiter[dRecIdx++]!, remainingBudget)) pushed = true
    }
    if (dCandIdx < deferredCandidate.length && remainingBudget > 0) {
      if (tryPush(deferredCandidate[dCandIdx++]!, remainingBudget)) pushed = true
    }
    if (!pushed) break
  }
  for (const item of unknownItems) {
    if (remainingBudget <= 0) break
    if (!tryPush(item, remainingBudget)) continue
  }

  const omittedByOrigin: InboxOriginCounts = {
    recruiterInitiated: 0,
    candidateInitiated: 0,
    unknown: 0
  }
  for (const item of allItems) {
    if (!includedSet.has(item)) {
      omittedByOrigin[classifyInboxOrigin(item.origin)] += 1
    }
  }

  const otherJobPendingAttachments =
    targetJobSet !== null
      ? allItems.filter((item) => item.inTargetJobScope === false && isPendingInboxAttachment(item))
      : []

  const rawUnknownSessions = pickNum(rawData, ['unknownUnreadSessions']) ?? 0
  const unknownUnreadSessions = Math.max(rawUnknownSessions, nullUnreadItemsCount)
  const rawObservedUnread = pickNum(rawData, ['observedUnreadSessions']) ?? 0
  const isPartialUnread =
    rawData.partialUnread === true ||
    (unknownUnreadSessions > 0 && (observedUnreadTotal > 0 || rawObservedUnread > 0))
  const unreadState: InboxUnreadState =
    unknownUnreadSessions > 0
      ? isPartialUnread
        ? 'partial_unread'
        : 'unverified_fallback'
      : rawData.partialUnread === true
        ? 'partial_unread'
        : 'verified'
  const rawExplicitUnread = pickNum(rawData, ['unreadTotal', 'unreadConversationCount', 'totalUnread'])
  const reportedUnreadTotal: number | null =
    unknownUnreadSessions > 0 ? null : (rawExplicitUnread ?? observedUnreadTotal)

  const fallbackReason =
    typeof rawData.nativeUnreadFallbackReason === 'string' &&
    rawData.nativeUnreadFallbackReason.trim()
      ? rawData.nativeUnreadFallbackReason.trim()
      : null
  const unreadWarningZh =
    unreadState === 'partial_unread'
      ? `当前为部分未读核验快照（已确认 ${observedUnreadTotal} 条未读，仍有 ${unknownUnreadSessions} 条未核验未读计数会话${fallbackReason ? `；原因：${fallbackReason}` : ''}），严禁误判为 0 未读或收件已清；请优先核查已确认未读与 recommendedHistoryChecks 置顶候选人。`
      : unreadState === 'unverified_fallback'
        ? `当前为联系人降级回退快照，存在 ${unknownUnreadSessions} 条未核验未读计数会话${fallbackReason ? `（原因：${fallbackReason}）` : ''}，严禁误判为 0 未读或收件已清；请优先对 recommendedHistoryChecks 及顶部我发起/候选人主动会话逐个调用 recruit_channel_history 核查。`
        : undefined

  const rawTruncationCat =
    typeof rawData.truncationCategory === 'string' && rawData.truncationCategory.trim()
      ? rawData.truncationCategory.trim().toLowerCase()
      : typeof rawData.category === 'string' && rawData.category.trim()
        ? rawData.category.trim().toLowerCase()
        : ''
  const hasVerifySessionItems = allItems.some(
    (it) => it.sessionConflict === true || it.reviewAction === 'VERIFY_SESSION'
  )
  const hasVerifyAttachmentItems = allItems.some((it) => it.reviewAction === 'VERIFY_ATTACHMENT')
  const hasVerifyOriginalRequest =
    allItems.some((it) => it.reviewAction === 'VERIFY_ORIGINAL_REQUEST') ||
    rawData.reviewAction === 'VERIFY_ORIGINAL_REQUEST' ||
    rawData.nextAction === 'VERIFY_ORIGINAL_REQUEST'
  const hasPendingEvidence = Array.isArray(rawData.pendingEvidence) && rawData.pendingEvidence.length > 0
  const resolvedReviewCode =
    typeof rawData.code === 'string' && rawData.code.trim()
      ? rawData.code.trim()
      : typeof rawData.reviewCode === 'string' && rawData.reviewCode.trim()
        ? rawData.reviewCode.trim()
        : ''
  const hasExplicitFailureOrReview = Boolean(
    rawData.ok === false ||
      rawData.nonAuthFailure === true ||
      rawTruncationCat === 'partial_read_incomplete' ||
      resolvedReviewCode === 'COMMUNICATION_REVIEW_REQUIRED' ||
      resolvedReviewCode === 'READ_INCOMPLETE' ||
      hasVerifySessionItems ||
      hasVerifyAttachmentItems ||
      hasVerifyOriginalRequest ||
      hasPendingEvidence
  )
  const isBenignPaginatedTruncation = Boolean(
    !hasExplicitFailureOrReview &&
      unreadState === 'verified' &&
      (rawData.paginatedTruncation === true || rawTruncationCat === 'paginated_truncation')
  )

  const projected: CompactInboxProjectionResult = {
    platform,
    ...(mode ? { mode } : {}),
    totalReturned: allItems.length,
    unreadTotal: reportedUnreadTotal,
    unreadState,
    unknownUnreadSessions,
    ...(isPartialUnread ? { partialUnread: true } : {}),
    ...(unreadWarningZh ? { unreadWarningZh } : {}),
    count: inlineItems.length,
    inlineTruncatedCount: Math.max(0, allItems.length - inlineItems.length),
    byOriginCounts,
    omittedByOrigin,
    items: inlineItems,
    ...(otherJobPendingAttachments.length > 0 ? { otherJobPendingAttachments } : {}),
    ...(typeof rawData.nativeUnreadFallbackReason === 'string' && rawData.nativeUnreadFallbackReason
      ? { nativeUnreadFallbackReason: rawData.nativeUnreadFallbackReason }
      : {}),
    ...(artifactPath ? { artifactPath } : {}),
    ...(rawData.incremental !== undefined ? { incremental: Boolean(rawData.incremental) } : {}),
    ...(rawData.watermarkUsed !== undefined ? { watermarkUsed: Boolean(rawData.watermarkUsed) } : {}),
    ...(typeof rawData.pagesFetched === 'number' ? { pagesFetched: rawData.pagesFetched } : {}),
    ...(typeof rawData.newOrChangedCount === 'number'
      ? { newOrChangedCount: rawData.newOrChangedCount }
      : {}),
    ...(rawData.stoppedAtWatermark !== undefined
      ? { stoppedAtWatermark: Boolean(rawData.stoppedAtWatermark) }
      : {}),
    ...(typeof rawData.hydratedCount === 'number' ? { hydratedCount: rawData.hydratedCount } : {}),
    ...(typeof rawData.skippedUnchangedCount === 'number'
      ? { skippedUnchangedCount: rawData.skippedUnchangedCount }
      : {}),
    ...(typeof rawData.totalIndexContacts === 'number'
      ? { totalIndexContacts: rawData.totalIndexContacts }
      : {}),
    ...(rawData.baselineRefreshed !== undefined
      ? { baselineRefreshed: Boolean(rawData.baselineRefreshed) }
      : {}),
    ...(typeof rawData.fallbackReason === 'string'
      ? { fallbackReason: rawData.fallbackReason }
      : {}),
    ...(rawData.complete !== undefined ? { complete: Boolean(rawData.complete) } : {}),
    ...(rawData.partial === true || rawData.partialInbox === true || rawData.complete === false
      ? { partial: true }
      : {}),
    ...(isBenignPaginatedTruncation ? { paginatedTruncation: true } : {}),
    ...(rawTruncationCat ? { truncationCategory: rawTruncationCat } : {}),
    ...(rawData.nonAuthFailure === true ? { nonAuthFailure: true } : {}),
    ...(resolvedReviewCode ? { reviewCode: resolvedReviewCode } : {}),
    ...(typeof rawData.report === 'string' && rawData.report.trim()
      ? { reportPath: rawData.report.trim() }
      : {}),
    ...(hasVerifySessionItems
      ? {
          verifySessionUids: allItems
            .filter((it) => it.sessionConflict === true || it.reviewAction === 'VERIFY_SESSION')
            .map((it) => it.uid ?? it.candidateRef)
            .filter((x): x is string => Boolean(x))
            .slice(0, 50)
        }
      : {}),
    ...(hasVerifyAttachmentItems
      ? {
          verifyAttachmentUids: allItems
            .filter((it) => it.reviewAction === 'VERIFY_ATTACHMENT')
            .map((it) => it.uid ?? it.candidateRef)
            .filter((x): x is string => Boolean(x))
            .slice(0, 50)
        }
      : {}),
    ...(hasVerifyOriginalRequest
      ? {
          requiresOriginalRequestReview: true,
          verifyOriginalRequestUids: allItems
            .filter((it) => it.reviewAction === 'VERIFY_ORIGINAL_REQUEST')
            .map((it) => it.uid ?? it.candidateRef)
            .filter((x): x is string => Boolean(x))
            .slice(0, 50)
        }
      : {}),
    ...(hasPendingEvidence
      ? {
          pendingEvidenceCount: (rawData.pendingEvidence as unknown[]).length,
          pendingEvidence: (rawData.pendingEvidence as Record<string, unknown>[]).slice(0, 20)
        }
      : {}),
    ...(rawData.hasMore !== undefined ? { hasMore: Boolean(rawData.hasMore) } : {}),
    ...(asRecord(rawData.nextPageByOrigin) && Object.keys(asRecord(rawData.nextPageByOrigin)!).length > 0
      ? { nextPageByOrigin: asRecord(rawData.nextPageByOrigin) as Record<string, number> }
      : {}),
    ...(Array.isArray(rawData.newOrChangedSessionIds)
      ? {
          newOrChangedSessionIds: rawData.newOrChangedSessionIds
            .map((v) => String(v ?? '').trim())
            .filter(Boolean)
            .slice(0, 200)
        }
      : {}),
    ...(rawData.resolvedFilters !== undefined ? { resolvedFilters: rawData.resolvedFilters } : {}),
    compactProjected: true
  }

  return { projected, allItems }
}

export async function projectCompactInboxOutput(
  params: ProjectCompactInboxParams
): Promise<CompactInboxProjectionResult> {
  const { projected } = await projectCompactInboxOutputDetailed(params)
  return projected
}

/**
 * Zero-HTTP pre-guard for `recruit_channel_attachments` (when `mode !== 'conversations'`).
 * Blocks blind attachment polling on un-greeted candidates or recently-checked chats with no new inbound activity.
 */
export function evaluateAttachmentsPreGuard(params: {
  platform: PlatformId
  uid?: string | null
  candidateRef?: string | null
  ledgerIndex: CandidateLedgerLookup
  recentInboxActivity?: ReadonlyMap<string, { unreadCount: number; lastMsgTime?: string; observedAt: number }>
  lastCheckedAtMs?: number | null
  nowMs?: number
  recheckWindowMs?: number
  force?: boolean
}): AttachmentsPreGuardResult {
  if (params.force === true) {
    return { allowed: true }
  }
  const now = params.nowMs ?? Date.now()
  const recheckWindowMs = params.recheckWindowMs ?? DEFAULT_ATTACHMENTS_RECHECK_WINDOW_MS
  const canonicalUid = params.ledgerIndex.resolveCanonicalUid(params.uid, params.candidateRef)
  const lookupKeysSet = new Set<string>()
  for (const rawKey of [canonicalUid, params.uid?.trim(), params.candidateRef?.trim()]) {
    if (!rawKey) continue
    lookupKeysSet.add(rawKey)
    const mapped = params.ledgerIndex.aliasToUid.get(rawKey)
    if (mapped) lookupKeysSet.add(mapped)
    const rev = params.ledgerIndex.uidToAliases.get(mapped ?? rawKey)
    if (rev) {
      for (const a of rev) lookupKeysSet.add(a)
    }
  }
  const lookupKeys = [...lookupKeysSet]

  let inboxHit: { unreadCount: number; lastMsgTime?: string; observedAt: number } | undefined
  if (params.recentInboxActivity) {
    for (const key of lookupKeys) {
      const hit = params.recentInboxActivity.get(key)
      if (hit) {
        inboxHit = hit
        break
      }
    }
  }

  const hasConversation =
    Boolean(inboxHit) || params.ledgerIndex.hasConversationOrInbound(params.uid, params.candidateRef)

  if (!hasConversation) {
    return {
      allowed: false,
      code: 'NO_CONVERSATION_WITH_CANDIDATE',
      message:
        '零网络门禁拦截：该候选人在本地账本与最近收件箱中无打招呼或来信会话记录，严禁对未建会话的陌生人查询附件（如确需人工强制复查，可显式传 force: true）。'
    }
  }

  if (
    typeof params.lastCheckedAtMs === 'number' &&
    now - params.lastCheckedAtMs < recheckWindowMs
  ) {
    const hasNewInbound =
      Boolean(inboxHit && inboxHit.unreadCount > 0 && inboxHit.observedAt > params.lastCheckedAtMs)
    if (!hasNewInbound) {
      const minsAgo = Math.max(0, Math.round((now - params.lastCheckedAtMs) / 60_000))
      return {
        allowed: false,
        code: 'NO_NEW_INBOUND_SINCE_LAST_CHECK',
        message: `零网络门禁跳过：该会话约 ${minsAgo} 分钟前刚核验过附件且期间无新未读来信，无需重复轮询（如需强查可传 force: true）。`
      }
    }
  }

  return { allowed: true }
}

/**
 * Knife 1: Projects a job-prompt entry into a compact directory row (<= 250 bytes/item, stripping
 * assembled/raw/base prompt bodies) so listing all jobs without `jobId`/`jobTitle` stays <= 3KB.
 */
export function projectCompactJobPromptDirectoryItem(item: JobPromptRecord): JobPromptRecord {
  const snippet =
    item.prompt.length > 80
      ? `${item.prompt.slice(0, 72).replace(/\s+/g, ' ')}…[传 jobTitle 读全文]`
      : item.prompt
  return {
    jobKey: item.jobKey,
    platform: item.platform,
    jobId: item.jobId,
    jobTitle: item.jobTitle,
    ...(item.accountId ? { accountId: item.accountId } : {}),
    ...(item.calibrationStatus ? { calibrationStatus: item.calibrationStatus } : {}),
    ...(typeof item.version === 'number' ? { version: item.version } : {}),
    updatedAt: item.updatedAt,
    prompt: snippet
  }
}

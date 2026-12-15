import fs from 'node:fs/promises'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { PlatformId } from '../../shared/types.js'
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

export interface CandidateLedgerLookup {
  readonly platform: PlatformId
  readonly greetedUids: ReadonlyMap<string, string>
  readonly inboundUids: ReadonlySet<string>
  readonly rejectedUids: ReadonlyMap<string, string>
  readonly poolUids: ReadonlyMap<string, CandidateLedgerPoolEntry>
  readonly aliasToUid: ReadonlyMap<string, string>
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

export interface CompactSourcingProjectionResult {
  platform: PlatformId
  mode: 'search' | 'recommend'
  totalReturned: number
  freshCount: number
  alreadyContactedOrReviewedCount: number
  inlineCount: number
  inlineTruncatedCount: number
  freshCards: CompactCandidateCard[]
  items: CompactCandidateCard[]
  pagination: Record<string, unknown>
  artifactPath?: string
  jobPrompt?: unknown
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
  compactProjected: true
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
  lastMsgTime?: string
  origin?: string
  conversationId?: string
  ledgerStatus: CandidateLedgerStatus
  skipReason?: string
}

export interface CompactInboxProjectionResult {
  platform: PlatformId
  totalReturned: number
  unreadTotal: number
  count: number
  inlineTruncatedCount: number
  items: CompactInboxItem[]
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

  const uid =
    pickStr(rawEntry, ['uid', 'userId', 'userMasterId', 'geekId', 'candidateId', 'rawUid', 'raw_uid', 'id']) ??
    pickStr(innerCard, ['geekId', 'uid', 'userId']) ??
    pickStr(rawGeekCard, ['geekId', 'uid', 'userId']) ??
    pickStr(userObj, ['uid', 'userId', 'id'])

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

function readSqliteLedgerSync(
  platform: PlatformId,
  ledgerPath: string,
  greetedUids: Map<string, string>,
  inboundUids: Set<string>,
  rejectedUids: Map<string, string>,
  aliasToUid: Map<string, string>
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
          if (r.encrypted_id && r.uid) aliasToUid.set(String(r.encrypted_id), String(r.uid))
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
          if (r.payload_json) {
            try {
              const parsed = JSON.parse(r.payload_json) as Record<string, unknown>
              at = shortDate(pickStr(parsed, ['at', 'recordedAt', 'createdAt', 'fetchedAt']))
            } catch {
              // ignore malformed payload
            }
          }
          greetedUids.set(uid, at ? `已于${at}打招呼` : '账本已打招呼')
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
        }
      }
    } else {
      // liepin / 51job generic ledger table scan
      if (tables.has('candidate_sources')) {
        const rows = db
          .prepare('SELECT candidate_ref, uid FROM candidate_sources')
          .all() as Array<{ candidate_ref?: string; uid?: string }>
        for (const r of rows) {
          if (r.candidate_ref && r.uid) aliasToUid.set(String(r.candidate_ref), String(r.uid))
        }
      }
      if (tables.has('actions')) {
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
  accountId?: string | null
): Promise<CandidateLedgerLookup> {
  const greetedUids = new Map<string, string>()
  const inboundUids = new Set<string>()
  const rejectedUids = new Map<string, string>()
  const poolUids = new Map<string, CandidateLedgerPoolEntry>()
  const aliasToUid = new Map<string, string>()

  if (talentPoolStore) {
    try {
      const listed = await talentPoolStore.listTalentPool({
        platform,
        ...(accountId && accountId !== 'default' ? { accountId } : {})
      })
      for (const item of listed.items ?? []) {
        const uid = String(item.uid ?? '').trim()
        if (!uid) continue
        const rec = item as unknown as Record<string, unknown>
        const candidateRef = pickStr(rec, ['candidateRef', 'securityId', 'resumeNumber'])
        if (candidateRef && candidateRef !== uid) {
          aliasToUid.set(candidateRef, uid)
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
            (asRecord(rec.attachment)?.verified === true)
        )
        const updatedAt = typeof item.updatedAt === 'string' ? item.updatedAt : undefined
        poolUids.set(uid, {
          decision,
          hasGreeted,
          sourcingChannel,
          hasOriginalAttachment,
          updatedAt
        })
        if (sourcingChannel === 'im' || rec.inbound === true) {
          inboundUids.add(uid)
        }
        if (hasGreeted) {
          const d = shortDate(updatedAt)
          greetedUids.set(uid, d ? `已于${d}打招呼` : '审阅台已打招呼')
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
    readSqliteLedgerSync(platform, ledgerPath, greetedUids, inboundUids, rejectedUids, aliasToUid)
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

  return {
    platform,
    greetedUids,
    inboundUids,
    rejectedUids,
    poolUids,
    aliasToUid,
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
}): Promise<CompactSourcingProjectionResult> {
  const { platform, mode, rawData, workspaceDir, ledgerIndex } = params
  const maxInlineBytes = params.maxInlineBytes ?? DEFAULT_MAX_INLINE_BYTES

  const { list, artifactPath, artifactJobId } = await loadSavedArtifactListIfNeeded(
    rawData,
    workspaceDir
  )
  const rawEntries = Array.isArray(list) ? list : []

  const reqScope = asRecord(asRecord(rawData.request)?.scope)
  const fallbackJobId =
    params.jobId?.trim() ||
    pickStr(rawData, ['jobNumber', 'jobId', 'encryptJobId']) ||
    pickStr(reqScope, ['jobNumber', 'jobId']) ||
    artifactJobId ||
    undefined

  const allCompact: CompactCandidateCard[] = []
  const freshAll: CompactCandidateCard[] = []
  let alreadyCount = 0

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

  // Fit fresh cards strictly inside byte budget so DSH never spills to /tmp/oacp
  // Both `freshCards` and backward-compatible alias `items` are serialized, so charge 2x per card.
  const inlineFresh: CompactCandidateCard[] = []
  let byteBudget = Math.max(2_000, maxInlineBytes - 1_500)
  for (const card of freshAll) {
    const serializedLen = (Buffer.byteLength(JSON.stringify(card), 'utf8') + 2) * 2
    if (inlineFresh.length > 0 && byteBudget - serializedLen < 0) {
      break
    }
    inlineFresh.push(card)
    byteBudget -= serializedLen
  }

  const inlineTruncatedCount = Math.max(0, freshAll.length - inlineFresh.length)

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

  const projected: CompactSourcingProjectionResult = {
    platform,
    mode,
    totalReturned: allCompact.length,
    freshCount: freshAll.length,
    alreadyContactedOrReviewedCount: alreadyCount,
    inlineCount: inlineFresh.length,
    inlineTruncatedCount,
    freshCards: inlineFresh,
    // Keep `items` aligned with compact cards (fresh first; if all deduped, include up to 5 compact skipped cards for visibility)
    items: inlineFresh.length > 0 ? inlineFresh : allCompact.slice(0, 5),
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
    compactProjected: true
  }

  return projected
}

/**
 * Projects `recruit_channel_inbox` payloads into compact inline unread conversation summaries
 * (automatically reading saved snapshot files when CLIs emit bare `{ saved }` summaries).
 */
export async function projectCompactInboxOutput(params: {
  platform: PlatformId
  rawData: Record<string, unknown>
  workspaceDir?: string
  ledgerIndex: CandidateLedgerLookup
  maxInlineBytes?: number
}): Promise<CompactInboxProjectionResult> {
  const { platform, rawData, workspaceDir, ledgerIndex } = params
  const maxInlineBytes = params.maxInlineBytes ?? DEFAULT_MAX_INLINE_BYTES

  const { list, artifactPath } = await loadSavedArtifactListIfNeeded(rawData, workspaceDir)
  // Also check `conversations` or `rows` directly if loadSavedArtifactListIfNeeded only checked cards/items
  const rawEntries =
    list ??
    (Array.isArray(rawData.conversations) ? rawData.conversations : null) ??
    (Array.isArray(rawData.rows) ? rawData.rows : null) ??
    []

  const allItems: CompactInboxItem[] = []
  let unreadTotal = 0

  for (const rawEntry of rawEntries) {
    const rec = asRecord(rawEntry)
    if (!rec) continue
    const userObj = asRecord(rec.user) ?? asRecord(rec.candidate)
    const jobObj = asRecord(rec.job)
    const convSummary = asRecord(rec.conversationSummary)
    const uid =
      pickStr(rec, ['uid', 'userId', 'friendId', 'geekId', 'candidateId', 'id']) ??
      pickStr(userObj, ['uid', 'userId', 'id'])
    const resumeNumber =
      pickStr(rec, ['resumeNumber', 'resumeId', 'resId']) ??
      pickStr(userObj, ['resumeNumber', 'resumeId'])
    const resumeLanguage =
      pickStr(rec, ['resumeLanguage', 'language']) ??
      pickStr(userObj, ['resumeLanguage', 'language'])
    const securityId = pickStr(rec, ['securityId'])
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
    const candidateRef =
      pickStr(rec, ['candidateRef', 'securityId', 'resumeNumber']) ??
      securityId ??
      resumeNumber ??
      uid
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
    if (unreadCount && unreadCount > 0) unreadTotal += unreadCount
    const lastMsgTime = pickStr(rec, [
      'lastMsgTime',
      'lastSendTime',
      'lastMessageTime',
      'lastChatTime',
      'updatedAt',
      'sendTime'
    ])
    const origin = pickStr(rec, ['origin', 'conversationOrigin', 'source', 'channel'])
    const conversationId = pickStr(rec, ['conversationId', 'sessionId', 'chatId'])
    const lastText =
      pickStr(rec, ['lastMessage', 'lastSentence', 'lastText']) ??
      pickStr(convSummary, ['latestMsgText', 'lastMessage']) ??
      ''
    const hasAttachmentHint =
      rec.hasAttachment === true ||
      rec.hasAttachmentHint === true ||
      rec.pendingResumeAccept === true ||
      convSummary?.hasAttachmentCard === true ||
      /附件|简历|pdf|docx|177|resume/i.test(lastText)

    const { status: ledgerStatus, skipReason } = ledgerIndex.resolveStatus(uid, candidateRef)
    const item: CompactInboxItem = {
      platform,
      uid,
      candidateRef,
      unreadCount,
      hasAttachmentHint,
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
    if (lastMsgTime) item.lastMsgTime = lastMsgTime
    if (origin) item.origin = origin
    if (conversationId) item.conversationId = conversationId
    if (skipReason) item.skipReason = skipReason
    allItems.push(item)
  }

  // Prioritize actionable items (attachment hint first, then unread vs read) while preserving platform chronological order
  allItems.sort((a, b) => {
    const attDelta = Number(b.hasAttachmentHint) - Number(a.hasAttachmentHint)
    if (attDelta !== 0) return attDelta
    const aHasUnread = (a.unreadCount ?? 0) > 0 ? 1 : 0
    const bHasUnread = (b.unreadCount ?? 0) > 0 ? 1 : 0
    return bHasUnread - aHasUnread
  })

  const inlineItems: CompactInboxItem[] = []
  let byteBudget = Math.max(2_000, maxInlineBytes - 1_200)
  for (const item of allItems) {
    const serializedLen = Buffer.byteLength(JSON.stringify(item), 'utf8') + 2
    if (inlineItems.length > 0 && byteBudget - serializedLen < 0) break
    inlineItems.push(item)
    byteBudget -= serializedLen
  }

  const reportedUnreadTotal =
    pickNum(rawData, ['unreadTotal', 'unreadConversationCount', 'totalUnread']) ?? unreadTotal

  return {
    platform,
    totalReturned: allItems.length,
    unreadTotal: reportedUnreadTotal,
    count: inlineItems.length,
    inlineTruncatedCount: Math.max(0, allItems.length - inlineItems.length),
    items: inlineItems,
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
    ...(rawData.hasMore !== undefined ? { hasMore: Boolean(rawData.hasMore) } : {}),
    ...(rawData.resolvedFilters !== undefined ? { resolvedFilters: rawData.resolvedFilters } : {}),
    compactProjected: true
  }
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
  const lookupKeys = [canonicalUid, params.uid?.trim(), params.candidateRef?.trim()].filter(
    (v): v is string => Boolean(v)
  )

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

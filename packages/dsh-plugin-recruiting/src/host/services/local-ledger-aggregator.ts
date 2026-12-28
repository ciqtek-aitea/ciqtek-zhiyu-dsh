import fsSync from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import {
  classifyHumanJudgment,
  isVisibleInCalibrationWorkbench
} from '../../shared/calibration-semantics.js'
import { evaluateCrossPlatformPair } from '../../shared/dedup-semantics.js'
import { makeChannelSlotKey } from '../../shared/channels.js'
import {
  buildSucceededPushTransactionIndex,
  extractGenuinePushStateTimestamp,
  isValidIsoTimestamp,
  matchSucceededPushTransaction
} from '../../shared/push-timestamp.js'
import {
  DEFAULT_ACCOUNT_SLOT_ID,
  type CrossJobBacklogNotice,
  type NeverReconciledSlotSummary,
  type PlatformId
} from '../../shared/types.js'
import { computeSlotAiReadiness, type ChannelSessionCoordinator } from './channel-coordinator.js'
import type { ConfigStore } from './config-store.js'
import type { InboxReconcileStore } from './inbox-reconcile-store.js'
import { computeCrossJobBacklogNotice } from './inbox-reconciler.js'
import type { JobPromptStore } from './job-prompt-store.js'
import type { TalentPoolStore } from './talent-pool-store.js'
import {
  ZhilianExportQuotaStore,
  formatZhilianBeijingDay,
  resolveZhilianAutoExportDailyCap
} from './zhilian-export-quota.js'

export const ZHILIAN_DAILY_GREET_SAFE_CAP = 35
const ALL_PLATFORMS_ORDER: readonly PlatformId[] = ['boss', 'zhilian', 'liepin', '51job']
const PLATFORM_CN_LABEL: Readonly<Record<PlatformId, string>> = Object.freeze({
  boss: 'BOSS直聘',
  zhilian: '智联招聘',
  liepin: '猎聘',
  '51job': '前程无忧'
})

export type LedgerSummaryRange = 'today' | 'yesterday' | 'last_7_days' | 'custom'

export interface LocalLedgerSummaryInput {
  range?: LedgerSummaryRange
  from?: string
  to?: string
  platform?: PlatformId
  account?: string
  jobTitle?: string
  includeShiftReport?: boolean
  detailLevel?: 'compact' | 'full'
}

export interface PlatformAccountLedgerStats {
  platform: PlatformId
  platformLabel: string
  accountId: string
  accountLabel: string
  accountName: string | null
  sqlitePresent: boolean
  greetsConfirmed: number
  resumesRead: number
  messagesSent: number
  attachmentsRequested: number
  calibrationNewEntries: number
  verifiedOriginalsReceived: number
  zhiyuPushedTotal: number
  zhiyuPushedAuto: number
  zhiyuPushedManual: number
  zhiyuPushedCumulative?: number
  zhiyuPushFailed: number
  zhiyuPushUnknown: number
  pendingAttachmentFollowups: number
  dailyCaps?: {
    greetUsedToday: number
    greetSafeCap: number
    exportUsedToday: number
    exportDailyCap: number
  } | null
  slotHealth: {
    aiCanExecute: boolean
    hasHold: boolean
    state: string
  }
}

export interface JobLedgerStats {
  jobTitle: string
  platforms: PlatformId[]
  greetsConfirmed: number
  calibrationNewEntries: number
  verifiedOriginalsReceived: number
  zhiyuPushedTotal: number
  pendingAttachmentFollowups: number
}

export interface LocalLedgerSummaryResult {
  ok: true
  period: {
    range: LedgerSummaryRange
    fromDate: string
    toDate: string
    timezone: 'Asia/Shanghai'
    generatedAt: string
  }
  totals: {
    greetsConfirmed: number
    resumesRead: number
    messagesSent: number
    attachmentsRequested: number
    calibrationNewEntries: number
    verifiedOriginalsReceived: number
    zhiyuPushedTotal: number
    zhiyuPushedAuto: number
    zhiyuPushedManual: number
    zhiyuPushedCumulative?: number
    zhiyuPushFailed: number
    zhiyuPushUnknown: number
    pendingAttachmentFollowups: number
  }
  jobsOverview: {
    configuredJobs: number
    calibratedJobs: number
    autoPushEnabledJobs: number
  }
  byPlatformAccount: PlatformAccountLedgerStats[]
  byJob: JobLedgerStats[]
  crossJobBacklogNotices?: CrossJobBacklogNotice[]
  neverReconciledSlots?: NeverReconciledSlotSummary[]
  shiftReportMarkdown?: string
  performanceMs: number
}

export interface LocalCandidateLookupInput {
  query?: string
  uid?: string
  platform?: PlatformId
  account?: string
  limit?: number
}

export interface LocalCandidateHistoryItem {
  platform: PlatformId
  platformLabel: string
  accountId: string
  accountLabel: string
  uid: string
  name: string
  company: string | null
  jobTitle: string | null
  greeted: boolean
  greetedAt: string | null
  contactEventCount: number
  hasVerifiedAttachment: boolean
  attachmentArchivedAt: string | null
  humanJudgment: 'suitable' | 'unsuitable' | 'unreviewed'
  calibrationNote: string | null
  zhiyuPushStatus: string
  zhiyuBatchId: string | null
  source: 'calibration_pool' | 'sqlite_ledger_only' | 'merged'
  linkedCrossPlatformPeers: Array<{ platform: PlatformId; uid: string; matchBy: string }>
}

export interface LocalCandidateLookupResult {
  ok: true
  query: string | null
  uid: string | null
  totalMatched: number
  returnedCount: number
  ambiguousNameMatch: boolean
  ambiguousNotice: string | null
  items: LocalCandidateHistoryItem[]
  performanceMs: number
}

export interface LocalLedgerAggregatorOptions {
  configStore: ConfigStore
  coordinator: ChannelSessionCoordinator
  talentPoolStore: TalentPoolStore
  jobPromptStore: JobPromptStore
  inboxReconcileStore?: InboxReconcileStore
  zhilianExportQuotaStore?: ZhilianExportQuotaStore
  now?: () => number
}

const BEIJING_OFFSET_MS = 8 * 3_600_000

function formatBeijingYmd(epochMs: number): string {
  const shifted = new Date(epochMs + BEIJING_OFFSET_MS)
  const y = shifted.getUTCFullYear()
  const m = String(shifted.getUTCMonth() + 1).padStart(2, '0')
  const d = String(shifted.getUTCDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}

function parseBeijingDayBounds(fromYmd: string, toYmd: string): { startMs: number; endMs: number } {
  const startMs = Date.parse(`${fromYmd}T00:00:00.000+08:00`)
  const endMs = Date.parse(`${toYmd}T23:59:59.999+08:00`)
  return {
    startMs: Number.isFinite(startMs) ? startMs : 0,
    endMs: Number.isFinite(endMs) ? endMs : Date.now()
  }
}

function resolveDateRange(
  input: LocalLedgerSummaryInput,
  nowMs: number
): { range: LedgerSummaryRange; fromDate: string; toDate: string; startMs: number; endMs: number } {
  const todayYmd = formatBeijingYmd(nowMs)
  const range: LedgerSummaryRange = input.range ?? (input.from ? 'custom' : 'today')
  let fromDate = todayYmd
  let toDate = todayYmd
  if (range === 'yesterday') {
    fromDate = formatBeijingYmd(nowMs - 86_400_000)
    toDate = fromDate
  } else if (range === 'last_7_days') {
    fromDate = formatBeijingYmd(nowMs - 6 * 86_400_000)
    toDate = todayYmd
  } else if (range === 'custom') {
    const cleanFrom = (input.from ?? '').trim()
    const cleanTo = (input.to ?? cleanFrom).trim()
    if (/^\d{4}-\d{2}-\d{2}$/.test(cleanFrom)) {
      fromDate = cleanFrom
      toDate = /^\d{4}-\d{2}-\d{2}$/.test(cleanTo) && cleanTo >= cleanFrom ? cleanTo : cleanFrom
    }
  }
  const { startMs, endMs } = parseBeijingDayBounds(fromDate, toDate)
  return { range, fromDate, toDate, startMs, endMs }
}

function isTimestampInRange(ts: string | null | undefined, startMs: number, endMs: number): boolean {
  if (!ts || typeof ts !== 'string') return false
  const ms = Date.parse(ts)
  return Number.isFinite(ms) && ms >= startMs && ms <= endMs
}

function parseJsonSafe(raw: string | null | undefined): Record<string, unknown> | null {
  if (!raw || typeof raw !== 'string') return null
  try {
    const parsed = JSON.parse(raw) as unknown
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null
  } catch {
    return null
  }
}

function pickStr(obj: Record<string, unknown> | null, keys: readonly string[]): string | null {
  if (!obj) return null
  for (const k of keys) {
    const v = obj[k]
    if (typeof v === 'string' && v.trim()) return v.trim()
  }
  return null
}

interface SqliteSlotMetrics {
  sqlitePresent: boolean
  greetsConfirmed: number
  greetsTodayConfirmed: number
  resumesRead: number
  messagesSent: number
  attachmentsRequested: number
  greetedByJobTitle: Map<string, number>
}

function emptySqliteMetrics(): SqliteSlotMetrics {
  return {
    sqlitePresent: false,
    greetsConfirmed: 0,
    greetsTodayConfirmed: 0,
    resumesRead: 0,
    messagesSent: 0,
    attachmentsRequested: 0,
    greetedByJobTitle: new Map()
  }
}

function readSlotSqliteMetricsSync(
  platform: PlatformId,
  ledgerPath: string,
  startMs: number,
  endMs: number,
  todayStartMs: number,
  todayEndMs: number,
  jobNeedle: string
): SqliteSlotMetrics {
  if (!fsSync.existsSync(ledgerPath)) {
    return emptySqliteMetrics()
  }
  let db: DatabaseSync | null = null
  const out = emptySqliteMetrics()
  out.sqlitePresent = true
  try {
    db = new DatabaseSync(ledgerPath, { readOnly: true })
    const tables = new Set(
      (
        db
          .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
          .all() as Array<{ name: string }>
      ).map((r) => r.name)
    )

    if (platform === 'boss') {
      if (tables.has('ledger_events')) {
        const rows = db
          .prepare(
            'SELECT event_key, event_kind, uid, recorded_at, payload_json FROM ledger_events'
          )
          .all() as Array<{
          event_key?: string
          event_kind?: string
          uid?: string
          recorded_at?: string
          payload_json?: string
        }>
        const seenGreetKeys = new Set<string>()
        const seenTodayGreetKeys = new Set<string>()
        const seenResumeKeys = new Set<string>()
        const seenReqAttKeys = new Set<string>()
        for (const r of rows) {
          const kind = String(r.event_kind ?? '').toLowerCase()
          const key = String(r.event_key ?? '')
          const inRange = isTimestampInRange(r.recorded_at, startMs, endMs)
          const inToday = isTimestampInRange(r.recorded_at, todayStartMs, todayEndMs)
          if (!inRange && !inToday) continue

          const payload = parseJsonSafe(r.payload_json)
          const rowJob =
            pickStr(payload, ['jobTitle', 'jobName', 'roleTitle', 'roleName', 'role_key', 'roleKey']) ??
            null
          if (jobNeedle && (!rowJob || !rowJob.toLowerCase().includes(jobNeedle))) {
            continue
          }

          if (
            kind === 'greet-success' ||
            kind === 'greet-accepted' ||
            kind === 'greet-reconciled'
          ) {
            if (inRange && key && !seenGreetKeys.has(key)) {
              seenGreetKeys.add(key)
              if (rowJob) {
                out.greetedByJobTitle.set(rowJob, (out.greetedByJobTitle.get(rowJob) ?? 0) + 1)
              }
            }
            if (inToday && key) seenTodayGreetKeys.add(key)
          } else if (
            inRange &&
            (kind === 'sourcing-screening' || kind === 'assessment' || kind === 'online-screening')
          ) {
            if (key) seenResumeKeys.add(key)
          } else if (inRange && kind === 'request-attachment') {
            if (key) seenReqAttKeys.add(key)
          } else if (inRange && kind === 'normal-client-text-confirmed') {
            out.messagesSent += 1
          }
        }
        out.greetsConfirmed = seenGreetKeys.size
        out.greetsTodayConfirmed = seenTodayGreetKeys.size
        out.resumesRead = seenResumeKeys.size
        out.attachmentsRequested = seenReqAttKeys.size
      }
    } else if (platform === 'zhilian') {
      if (tables.has('action_events')) {
        // CRITICAL: action_events has PRIMARY KEY(account_id, request_id, status), storing BOTH
        // `submitted_or_unknown` and `confirmed` rows. Dedupe by DISTINCT request_id WHERE status='confirmed'!
        const rows = db
          .prepare(
            "SELECT request_id, action, status, job_number, recorded_at FROM action_events WHERE status = 'confirmed'"
          )
          .all() as Array<{
          request_id?: string
          action?: string
          status?: string
          job_number?: string
          recorded_at?: string
        }>
        const seenGreets = new Set<string>()
        const seenTodayGreets = new Set<string>()
        const seenMsgs = new Set<string>()
        const seenReqAtt = new Set<string>()
        for (const r of rows) {
          const reqId = String(r.request_id ?? '').trim()
          if (!reqId) continue
          const act = String(r.action ?? '').toLowerCase()
          const inRange = isTimestampInRange(r.recorded_at, startMs, endMs)
          const inToday = isTimestampInRange(r.recorded_at, todayStartMs, todayEndMs)
          if (!inRange && !inToday) continue
          if (jobNeedle) {
            const jn = String(r.job_number ?? '').toLowerCase()
            if (!jn.includes(jobNeedle)) continue
          }
          if (act === 'greet') {
            if (inRange) seenGreets.add(reqId)
            if (inToday) seenTodayGreets.add(reqId)
          } else if (inRange && act === 'send-message') {
            seenMsgs.add(reqId)
          } else if (inRange && act === 'request-attachment') {
            seenReqAtt.add(reqId)
          }
        }
        out.greetsConfirmed = seenGreets.size
        out.greetsTodayConfirmed = seenTodayGreets.size
        out.messagesSent = seenMsgs.size
        out.attachmentsRequested = seenReqAtt.size
      }
    } else {
      // liepin & 51job share @ciqtek/recruiting-core RecruitingStore DDL:
      // actions(request_id, account, input_hash, input, budget, status, result, created_at, updated_at)
      if (tables.has('actions')) {
        const rows = db
          .prepare(
            "SELECT request_id, budget, status, input, created_at, updated_at FROM actions WHERE status = 'confirmed'"
          )
          .all() as Array<{
          request_id?: string
          budget?: string
          status?: string
          input?: string
          created_at?: string
          updated_at?: string
        }>
        const seenGreets = new Set<string>()
        const seenTodayGreets = new Set<string>()
        const seenViews = new Set<string>()
        const seenMsgs = new Set<string>()
        const seenReqs = new Set<string>()
        for (const r of rows) {
          const reqId = String(r.request_id ?? '').trim()
          if (!reqId) continue
          const ts = r.updated_at || r.created_at
          const inRange = isTimestampInRange(ts, startMs, endMs)
          const inToday = isTimestampInRange(ts, todayStartMs, todayEndMs)
          if (!inRange && !inToday) continue
          const parsedInput = parseJsonSafe(r.input)
          const rowJob = pickStr(parsedInput, ['jobTitle', 'jobName', 'job_title', 'jobId', 'job_id'])
          if (jobNeedle && (!rowJob || !rowJob.toLowerCase().includes(jobNeedle))) {
            continue
          }
          const budget = String(r.budget ?? '').toLowerCase()
          if (budget === 'greet') {
            if (inRange) {
              seenGreets.add(reqId)
              if (rowJob) {
                out.greetedByJobTitle.set(rowJob, (out.greetedByJobTitle.get(rowJob) ?? 0) + 1)
              }
            }
            if (inToday) seenTodayGreets.add(reqId)
          } else if (inRange && budget === 'view') {
            seenViews.add(reqId)
          } else if (inRange && budget === 'send') {
            seenMsgs.add(reqId)
          } else if (inRange && budget === 'request') {
            seenReqs.add(reqId)
          }
        }
        out.greetsConfirmed = seenGreets.size
        out.greetsTodayConfirmed = seenTodayGreets.size
        out.resumesRead = seenViews.size
        out.messagesSent = seenMsgs.size
        out.attachmentsRequested = seenReqs.size
      }
    }
  } catch {
    // Non-fatal: corrupted or incompatible sqlite file gracefully degrades to TalentPoolStore
  } finally {
    try {
      db?.close()
    } catch {
      // ignore close errors
    }
  }
  return out
}

interface SqliteCandidateRow {
  uid: string
  name: string
  company: string | null
  jobTitle: string | null
  greeted: boolean
  greetedAt: string | null
  contactEventCount: number
  hasAttachment: boolean
}

function searchSlotSqliteCandidatesSync(
  platform: PlatformId,
  ledgerPath: string,
  queryLower: string,
  uidExact: string
): SqliteCandidateRow[] {
  if (!fsSync.existsSync(ledgerPath)) return []
  let db: DatabaseSync | null = null
  const results: SqliteCandidateRow[] = []
  try {
    db = new DatabaseSync(ledgerPath, { readOnly: true })
    const tables = new Set(
      (
        db
          .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
          .all() as Array<{ name: string }>
      ).map((r) => r.name)
    )

    if (platform === 'boss') {
      let resolvedUid = uidExact
      if (uidExact && tables.has('identity_aliases')) {
        const aliasRow = db
          .prepare('SELECT uid FROM identity_aliases WHERE encrypted_id = ? OR uid = ? LIMIT 1')
          .get(uidExact, uidExact) as { uid?: string } | undefined
        if (aliasRow?.uid) resolvedUid = String(aliasRow.uid)
      }
      if (tables.has('candidates')) {
        const rows = resolvedUid
          ? (db
              .prepare(
                'SELECT uid, name, status, greeting_receipt, our_communication, local_original, payload_json FROM candidates WHERE uid = ? LIMIT 30'
              )
              .all(resolvedUid) as Array<Record<string, unknown>>)
          : (db
              .prepare(
                'SELECT uid, name, status, greeting_receipt, our_communication, local_original, payload_json FROM candidates WHERE lower(name) LIKE ? OR lower(payload_json) LIKE ? LIMIT 50'
              )
              .all(`%${queryLower}%`, `%${queryLower}%`) as Array<Record<string, unknown>>)
        for (const r of rows) {
          const uid = String(r.uid ?? '').trim()
          const name = String(r.name ?? '').trim()
          if (!uid) continue
          const payload = parseJsonSafe(typeof r.payload_json === 'string' ? r.payload_json : null)
          const company = pickStr(payload, ['company', 'currentCompany', 'lastCompany'])
          const jobTitle = pickStr(payload, ['jobTitle', 'jobName', 'roleTitle'])
          if (
            !resolvedUid &&
            queryLower &&
            !`${name} ${company ?? ''} ${jobTitle ?? ''}`.toLowerCase().includes(queryLower)
          ) {
            continue
          }
          let greetedAt: string | null = null
          let contactCount = 0
          if (tables.has('ledger_events')) {
            const ev = db
              .prepare(
                "SELECT COUNT(*) AS cnt, MAX(recorded_at) AS last_at FROM ledger_events WHERE uid = ? AND event_kind IN ('greet-success','greet-accepted','greet-reconciled','request-attachment','normal-client-text-confirmed')"
              )
              .get(uid) as { cnt?: number; last_at?: string } | undefined
            contactCount = Number(ev?.cnt ?? 0)
            greetedAt = ev?.last_at ? String(ev.last_at) : null
          }
          results.push({
            uid,
            name: name || uid,
            company,
            jobTitle,
            greeted: Boolean(r.greeting_receipt || r.our_communication || contactCount > 0),
            greetedAt,
            contactEventCount: contactCount,
            hasAttachment: Boolean(r.local_original)
          })
        }
      }
    } else if (platform === 'zhilian') {
      const byUid = new Map<string, SqliteCandidateRow>()
      if (tables.has('ledger_records')) {
        const rows = uidExact
          ? (db
              .prepare(
                'SELECT uid, role_key, kind, payload FROM ledger_records WHERE uid = ? LIMIT 30'
              )
              .all(uidExact) as Array<Record<string, unknown>>)
          : (db
              .prepare(
                'SELECT uid, role_key, kind, payload FROM ledger_records WHERE lower(payload) LIKE ? LIMIT 60'
              )
              .all(`%${queryLower}%`) as Array<Record<string, unknown>>)
        for (const r of rows) {
          const uid = String(r.uid ?? '').trim()
          if (!uid) continue
          const payload = parseJsonSafe(typeof r.payload === 'string' ? r.payload : null)
          const name = pickStr(payload, ['name', 'candidateName', 'userName']) ?? uid
          const company = pickStr(payload, ['company', 'lastCompany', 'currentCompany'])
          const jobTitle =
            pickStr(payload, ['jobTitle', 'roleTitle', 'jobName']) ??
            (typeof r.role_key === 'string' && r.role_key.trim() ? r.role_key.trim() : null)
          if (
            !uidExact &&
            queryLower &&
            !`${name} ${company ?? ''} ${jobTitle ?? ''}`.toLowerCase().includes(queryLower)
          ) {
            continue
          }
          const existing = byUid.get(uid)
          if (!existing) {
            byUid.set(uid, {
              uid,
              name,
              company,
              jobTitle,
              greeted: String(r.kind ?? '').toLowerCase().includes('contact'),
              greetedAt: pickStr(payload, ['greetedAt', 'recordedAt', 'updatedAt', 'createdAt']),
              contactEventCount: 1,
              hasAttachment: Boolean(payload?.hasAttachment || payload?.attachmentSha256)
            })
          }
        }
      }
      if (tables.has('action_events')) {
        const uids = uidExact ? [uidExact] : [...byUid.keys()]
        for (const uid of uids) {
          const ev = db
            .prepare(
              "SELECT COUNT(DISTINCT request_id) AS cnt, MAX(recorded_at) AS last_at FROM action_events WHERE uid = ? AND status = 'confirmed' AND action IN ('greet','send-message','request-attachment')"
            )
            .get(uid) as { cnt?: number; last_at?: string } | undefined
          const cnt = Number(ev?.cnt ?? 0)
          const row = byUid.get(uid)
          if (row) {
            row.contactEventCount = Math.max(row.contactEventCount, cnt)
            if (cnt > 0) row.greeted = true
            if (ev?.last_at && !row.greetedAt) row.greetedAt = String(ev.last_at)
          } else if (cnt > 0) {
            byUid.set(uid, {
              uid,
              name: uid,
              company: null,
              jobTitle: null,
              greeted: true,
              greetedAt: ev?.last_at ? String(ev.last_at) : null,
              contactEventCount: cnt,
              hasAttachment: false
            })
          }
        }
      }
      results.push(...byUid.values())
    } else {
      // liepin / 51job RecruitingStore DDL
      if (tables.has('people')) {
        let targetUid = uidExact
        if (uidExact && tables.has('candidate_sources')) {
          const refRow = db
            .prepare('SELECT uid FROM candidate_sources WHERE ref = ? OR uid = ? LIMIT 1')
            .get(uidExact, uidExact) as { uid?: string } | undefined
          if (refRow?.uid) targetUid = String(refRow.uid)
        }
        const rows = targetUid
          ? (db
              .prepare('SELECT uid, name, record, updated_at FROM people WHERE uid = ? LIMIT 30')
              .all(targetUid) as Array<Record<string, unknown>>)
          : (db
              .prepare(
                'SELECT uid, name, record, updated_at FROM people WHERE lower(name) LIKE ? OR lower(record) LIKE ? LIMIT 50'
              )
              .all(`%${queryLower}%`, `%${queryLower}%`) as Array<Record<string, unknown>>)
        for (const r of rows) {
          const uid = String(r.uid ?? '').trim()
          const name = String(r.name ?? '').trim() || uid
          if (!uid) continue
          const rec = parseJsonSafe(typeof r.record === 'string' ? r.record : null)
          const company = pickStr(rec, ['company', 'currentCompany', 'lastCompany'])
          const jobTitle = pickStr(rec, ['jobTitle', 'jobName', 'title'])
          if (
            !targetUid &&
            queryLower &&
            !`${name} ${company ?? ''} ${jobTitle ?? ''}`.toLowerCase().includes(queryLower)
          ) {
            continue
          }
          let contactCount = 0
          let greetedAt: string | null = null
          if (tables.has('actions')) {
            const actRows = db
              .prepare(
                "SELECT budget, input, updated_at FROM actions WHERE status = 'confirmed' AND budget IN ('greet','send','request') AND input LIKE ?"
              )
              .all(`%${uid}%`) as Array<{ budget?: string; updated_at?: string }>
            contactCount = actRows.length
            if (actRows.length > 0) {
              greetedAt = actRows[actRows.length - 1]?.updated_at ?? null
            }
          }
          results.push({
            uid,
            name,
            company,
            jobTitle,
            greeted: contactCount > 0,
            greetedAt,
            contactEventCount: contactCount,
            hasAttachment: false
          })
        }
      }
    }
  } catch {
    // Non-fatal fallback
  } finally {
    try {
      db?.close()
    } catch {
      // ignore close
    }
  }
  return results
}

function buildDeterministicShiftReportMarkdown(result: Omit<LocalLedgerSummaryResult, 'shiftReportMarkdown'>): string {
  const { period, totals, byPlatformAccount, byJob } = result
  const rangeLabel =
    period.range === 'today'
      ? `今日（${period.fromDate}）`
      : period.range === 'yesterday'
        ? `昨日（${period.fromDate}）`
        : `${period.fromDate} ~ ${period.toDate}`

  const lines: string[] = []
  const cumulativePushSuffix =
    typeof totals.zhiyuPushedCumulative === 'number' &&
    totals.zhiyuPushedCumulative > totals.zhiyuPushedTotal
      ? `；历史累计 ${totals.zhiyuPushedCumulative} 人`
      : ''
  lines.push(
    `**${rangeLabel}招聘总账**：已确认打招呼 **${totals.greetsConfirmed}** 次 · 读简历 **${totals.resumesRead}** 份 · 审阅台新增 **${totals.calibrationNewEntries}** 人 · 收到本人原件 **${totals.verifiedOriginalsReceived}** 份 · 推知遇 **${totals.zhiyuPushedTotal}** 人（自动 ${totals.zhiyuPushedAuto} / 手动 ${totals.zhiyuPushedManual}${cumulativePushSuffix}）。`
  )

  const activeSlots = byPlatformAccount.filter(
    (s) =>
      s.greetsConfirmed > 0 ||
      s.resumesRead > 0 ||
      s.verifiedOriginalsReceived > 0 ||
      s.zhiyuPushedTotal > 0 ||
      s.dailyCaps
  )
  if (activeSlots.length > 0) {
    const slotParts = activeSlots.map((s) => {
      const acc = s.accountLabel && s.accountLabel !== '默认账号' ? `(${s.accountLabel})` : ''
      const cap = s.dailyCaps
        ? ` [日招呼 ${s.dailyCaps.greetUsedToday}/${s.dailyCaps.greetSafeCap} · 导出 ${s.dailyCaps.exportUsedToday}/${s.dailyCaps.exportDailyCap}]`
        : ''
      const hold = s.slotHealth.hasHold ? ' ⚠风控暂停' : ''
      return `${s.platformLabel}${acc}：招呼 ${s.greetsConfirmed} / 原件 ${s.verifiedOriginalsReceived} / 推知遇 ${s.zhiyuPushedTotal}${cap}${hold}`
    })
    lines.push(`**分平台明细**：${slotParts.join('；')}。`)
  }

  if (byJob.length > 0) {
    const topJobs = byJob
      .slice(0, 5)
      .map((j) => `${j.jobTitle}(招呼${j.greetsConfirmed}/原件${j.verifiedOriginalsReceived}/推${j.zhiyuPushedTotal})`)
      .join('、')
    lines.push(`**重点岗位**：${topJobs}。`)
  }

  const alerts: string[] = []
  if (totals.pendingAttachmentFollowups > 0) {
    alerts.push(`待跟进附件 ${totals.pendingAttachmentFollowups} 人`)
  }
  if (totals.zhiyuPushFailed > 0) {
    alerts.push(`自动推知遇失败待重试 ${totals.zhiyuPushFailed} 人`)
  }
  if (totals.zhiyuPushUnknown > 0) {
    alerts.push(`推知遇未知态待对账 ${totals.zhiyuPushUnknown} 人`)
  }
  const backlogNotices = result.crossJobBacklogNotices ?? []
  if (backlogNotices.length > 0) {
    const activeAtt = backlogNotices.reduce(
      (sum, n) => sum + n.activeLiveJobsBacklog.pendingDownloadCount + n.activeLiveJobsBacklog.pendingAcceptCount,
      0
    )
    const activeRep = backlogNotices.reduce(
      (sum, n) => sum + n.activeLiveJobsBacklog.pendingReplyCount,
      0
    )
    const unaskedOffline = backlogNotices.reduce(
      (sum, n) => sum + n.offlineJobsBacklog.totalUnaskedJobs,
      0
    )
    const parts: string[] = []
    if (activeAtt > 0) parts.push(`跨岗在招待收附件 ${activeAtt} 份`)
    if (activeRep > 0) parts.push(`跨岗在招待回复 ${activeRep} 条`)
    if (unaskedOffline > 0) parts.push(`已下线老岗待确认归档 ${unaskedOffline} 个`)
    if (parts.length > 0) {
      alerts.push(parts.join('、'))
    }
  }
  const neverReconciled = result.neverReconciledSlots ?? []
  if (neverReconciled.length > 0) {
    const labels = neverReconciled
      .slice(0, 4)
      .map((s) => `${PLATFORM_CN_LABEL[s.platform]}(${s.accountLabel})`)
      .join('、')
    alerts.push(`尚未对账收件箱：${labels}`)
  }
  if (alerts.length > 0) {
    lines.push(`**待办提醒**：${alerts.join('；')}。`)
  }
  return lines.join('\n')
}

export class LocalLedgerAggregator {
  private readonly configStore: ConfigStore
  private readonly coordinator: ChannelSessionCoordinator
  private readonly talentPoolStore: TalentPoolStore
  private readonly jobPromptStore: JobPromptStore
  private readonly inboxReconcileStore?: InboxReconcileStore
  private readonly zhilianExportQuotaStore: ZhilianExportQuotaStore
  private readonly now: () => number

  constructor(options: LocalLedgerAggregatorOptions) {
    this.configStore = options.configStore
    this.coordinator = options.coordinator
    this.talentPoolStore = options.talentPoolStore
    this.jobPromptStore = options.jobPromptStore
    this.inboxReconcileStore = options.inboxReconcileStore
    this.zhilianExportQuotaStore =
      options.zhilianExportQuotaStore ??
      new ZhilianExportQuotaStore({ workbenchDir: options.configStore.getWorkbenchDir() })
    this.now = options.now ?? (() => Date.now())
  }

  async summarizeLedger(input: LocalLedgerSummaryInput = {}): Promise<LocalLedgerSummaryResult> {
    const startedAt = Date.now()
    const nowMs = this.now()
    const period = resolveDateRange(input, nowMs)
    const nowDate = new Date(nowMs)
    const todayYmd = formatZhilianBeijingDay(nowDate)
    const { startMs: todayStartMs, endMs: todayEndMs } = parseBeijingDayBounds(todayYmd, todayYmd)

    const disabledSet = new Set(this.configStore.getDisabledPlatformsSync())
    const targetPlatforms: PlatformId[] = input.platform
      ? disabledSet.has(input.platform)
        ? []
        : [input.platform]
      : ALL_PLATFORMS_ORDER.filter((p) => !disabledSet.has(p))

    const accountNeedle = (input.account ?? '').trim().toLowerCase()
    const jobNeedle = (input.jobTitle ?? '').trim().toLowerCase()

    const [poolRes, jobPrompts, pushTransactions] = await Promise.all([
      this.talentPoolStore.listTalentPool({ foregroundOnly: false }).catch(() => ({ items: [] })),
      this.jobPromptStore.list().catch(() => []),
      typeof this.configStore.listPushTransactions === 'function'
        ? this.configStore.listPushTransactions().catch(() => [])
        : Promise.resolve([])
    ])
    const succeededPushTxIndex = buildSucceededPushTransactionIndex(pushTransactions)

    const byPlatformAccount: PlatformAccountLedgerStats[] = []
    const jobAgg = new Map<string, JobLedgerStats>()
    const getOrCreateJob = (rawTitle: string | null | undefined, plat: PlatformId): JobLedgerStats | null => {
      const title = (rawTitle ?? '').trim()
      if (!title) return null
      if (jobNeedle && !title.toLowerCase().includes(jobNeedle)) return null
      let entry = jobAgg.get(title)
      if (!entry) {
        entry = {
          jobTitle: title,
          platforms: [plat],
          greetsConfirmed: 0,
          calibrationNewEntries: 0,
          verifiedOriginalsReceived: 0,
          zhiyuPushedTotal: 0,
          pendingAttachmentFollowups: 0
        }
        jobAgg.set(title, entry)
      } else if (!entry.platforms.includes(plat)) {
        entry.platforms.push(plat)
      }
      return entry
    }

    for (const plat of targetPlatforms) {
      const slots = this.coordinator.getPlatformAccountSlots(plat)
      const effectiveSlots =
        slots.length > 0
          ? slots
          : [
              {
                platform: plat,
                accountId: DEFAULT_ACCOUNT_SLOT_ID,
                slotKey: makeChannelSlotKey(plat, DEFAULT_ACCOUNT_SLOT_ID),
                label: '默认账号',
                workspaceDir: this.configStore.getHrWorkspace(),
                isDefault: true
              }
            ]

      for (const slot of effectiveSlots) {
        const status = this.coordinator.getStatus(slot.slotKey)
        const accLabel = slot.label || '默认账号'
        const accName = status.accountName ?? null
        if (accountNeedle) {
          const hitId = slot.accountId.toLowerCase() === accountNeedle
          const hitLabel = accLabel.toLowerCase().includes(accountNeedle)
          const hitName = accName ? accName.toLowerCase().includes(accountNeedle) : false
          if (!hitId && !hitLabel && !hitName) continue
        }

        const ledgerPath = path.join(slot.workspaceDir, '招聘档案', plat, `${plat}-ledger.sqlite`)
        const sqliteStats = readSlotSqliteMetricsSync(
          plat,
          ledgerPath,
          period.startMs,
          period.endMs,
          todayStartMs,
          todayEndMs,
          jobNeedle
        )

        const slotPoolItems = (poolRes.items ?? []).filter((item) => {
          if (item.platform !== plat) return false
          const itemAcc = (item.accountId ?? DEFAULT_ACCOUNT_SLOT_ID).trim() || DEFAULT_ACCOUNT_SLOT_ID
          if (itemAcc !== slot.accountId) return false
          if (jobNeedle) {
            const jt = (item.latestJobTitle ?? '').toLowerCase()
            if (!jt.includes(jobNeedle)) return false
          }
          return true
        })

        let poolGreetsInRange = 0
        let poolResumesInRange = 0
        let calibrationNewEntries = 0
        let verifiedOriginalsReceived = 0
        let zhiyuPushedAuto = 0
        let zhiyuPushedManual = 0
        let zhiyuPushedCumulative = 0
        let zhiyuPushFailed = 0
        let zhiyuPushUnknown = 0
        let pendingAttachmentFollowups = 0

        for (const item of slotPoolItems) {
          const jobEntry = getOrCreateJob(item.latestJobTitle, plat)
          const greetedInRange = isTimestampInRange(item.greetedAt, period.startMs, period.endMs)
          if (greetedInRange) {
            poolGreetsInRange += 1
            if (jobEntry && !sqliteStats.sqlitePresent) {
              jobEntry.greetsConfirmed += 1
            }
          }
          if (isTimestampInRange(item.originalResumeArchivedAt, period.startMs, period.endMs)) {
            poolResumesInRange += 1
          }
          const calibrationEntryTs = isValidIsoTimestamp(item.firstSeenAt)
            ? item.firstSeenAt
            : (item.originalResumeArchivedAt ?? item.greetedAt ?? null)
          if (
            isVisibleInCalibrationWorkbench(item) &&
            isTimestampInRange(calibrationEntryTs, period.startMs, period.endMs)
          ) {
            calibrationNewEntries += 1
            if (jobEntry) jobEntry.calibrationNewEntries += 1
          }

          const hasVerifiedOriginal = Boolean(
            item.attachmentVerified === true && item.attachmentSha256
          )
          if (
            hasVerifiedOriginal &&
            isTimestampInRange(item.attachmentArchivedAt, period.startMs, period.endMs)
          ) {
            verifiedOriginalsReceived += 1
            if (jobEntry) jobEntry.verifiedOriginalsReceived += 1
          }

          const pushState = item.latestPushState
          const pushStatus = pushState?.status ?? item.latestPushStatus ?? 'not_pushed'
          if (pushStatus === 'succeeded') {
            zhiyuPushedCumulative += 1
            const directPushTs = extractGenuinePushStateTimestamp(pushState)
            const matchedTx = directPushTs
              ? null
              : matchSucceededPushTransaction(item, succeededPushTxIndex)
            const pushTs = directPushTs ?? matchedTx?.pushedAt ?? null
            if (isTimestampInRange(pushTs, period.startMs, period.endMs)) {
              const effectivePushMode = pushState?.pushMode ?? matchedTx?.transaction.pushMode ?? null
              if (effectivePushMode === 'auto') zhiyuPushedAuto += 1
              else zhiyuPushedManual += 1
              if (jobEntry) jobEntry.zhiyuPushedTotal += 1
            }
          } else if (pushStatus === 'failed') {
            zhiyuPushFailed += 1
          } else if (pushStatus === 'unknown') {
            zhiyuPushUnknown += 1
          }

          const humanJudgment = classifyHumanJudgment(item)
          const isContactedOrInbound = Boolean(
            item.greeted || item.greetedAt || item.sourcingChannel === 'im'
          )
          if (
            isContactedOrInbound &&
            !hasVerifiedOriginal &&
            humanJudgment !== 'unsuitable' &&
            pushStatus !== 'succeeded'
          ) {
            pendingAttachmentFollowups += 1
            if (jobEntry) jobEntry.pendingAttachmentFollowups += 1
          }
        }

        if (sqliteStats.sqlitePresent) {
          for (const [jobTitle, count] of sqliteStats.greetedByJobTitle.entries()) {
            const je = getOrCreateJob(jobTitle, plat)
            if (je) je.greetsConfirmed += count
          }
        }

        const greetsConfirmed = sqliteStats.sqlitePresent
          ? sqliteStats.greetsConfirmed
          : poolGreetsInRange
        const resumesRead = Math.max(sqliteStats.resumesRead, poolResumesInRange)
        const zhiyuPushedTotal = zhiyuPushedAuto + zhiyuPushedManual

        const readiness = computeSlotAiReadiness({
          state: status.state,
          lockMode: status.lockMode,
          hasHold: status.state === 'intervention_required' && Boolean(status.interventionCode),
          platformDisabled: false,
          interventionCode: status.interventionCode,
          interventionReason: status.interventionReason,
          workspaceWarning: status.workspaceWarning
        })

        const dailyCaps =
          plat === 'zhilian'
            ? {
                greetUsedToday: sqliteStats.sqlitePresent
                  ? sqliteStats.greetsTodayConfirmed
                  : poolGreetsInRange,
                greetSafeCap: ZHILIAN_DAILY_GREET_SAFE_CAP,
                exportUsedToday: await this.zhilianExportQuotaStore
                  .getCount(slot.slotKey, nowDate)
                  .catch(() => 0),
                exportDailyCap: resolveZhilianAutoExportDailyCap()
              }
            : null

        byPlatformAccount.push({
          platform: plat,
          platformLabel: PLATFORM_CN_LABEL[plat],
          accountId: slot.accountId,
          accountLabel: accLabel,
          accountName: accName,
          sqlitePresent: sqliteStats.sqlitePresent,
          greetsConfirmed,
          resumesRead,
          messagesSent: sqliteStats.messagesSent,
          attachmentsRequested: sqliteStats.attachmentsRequested,
          calibrationNewEntries,
          verifiedOriginalsReceived,
          zhiyuPushedTotal,
          zhiyuPushedAuto,
          zhiyuPushedManual,
          zhiyuPushedCumulative,
          zhiyuPushFailed,
          zhiyuPushUnknown,
          pendingAttachmentFollowups,
          dailyCaps,
          slotHealth: {
            aiCanExecute: readiness.aiCanExecute,
            hasHold: Boolean(
              status.state === 'intervention_required' && status.interventionCode
            ),
            state: status.state
          }
        })
      }
    }

    const totals = {
      greetsConfirmed: 0,
      resumesRead: 0,
      messagesSent: 0,
      attachmentsRequested: 0,
      calibrationNewEntries: 0,
      verifiedOriginalsReceived: 0,
      zhiyuPushedTotal: 0,
      zhiyuPushedAuto: 0,
      zhiyuPushedManual: 0,
      zhiyuPushedCumulative: 0,
      zhiyuPushFailed: 0,
      zhiyuPushUnknown: 0,
      pendingAttachmentFollowups: 0
    }
    for (const s of byPlatformAccount) {
      totals.greetsConfirmed += s.greetsConfirmed
      totals.resumesRead += s.resumesRead
      totals.messagesSent += s.messagesSent
      totals.attachmentsRequested += s.attachmentsRequested
      totals.calibrationNewEntries += s.calibrationNewEntries
      totals.verifiedOriginalsReceived += s.verifiedOriginalsReceived
      totals.zhiyuPushedTotal += s.zhiyuPushedTotal
      totals.zhiyuPushedAuto += s.zhiyuPushedAuto
      totals.zhiyuPushedManual += s.zhiyuPushedManual
      totals.zhiyuPushedCumulative += s.zhiyuPushedCumulative ?? 0
      totals.zhiyuPushFailed += s.zhiyuPushFailed
      totals.zhiyuPushUnknown += s.zhiyuPushUnknown
      totals.pendingAttachmentFollowups += s.pendingAttachmentFollowups
    }

    const detailLevel = input.detailLevel === 'full' ? 'full' : 'compact'
    const isSlotActiveOrHeld = (s: PlatformAccountLedgerStats): boolean =>
      s.greetsConfirmed > 0 ||
      s.resumesRead > 0 ||
      s.messagesSent > 0 ||
      s.calibrationNewEntries > 0 ||
      s.verifiedOriginalsReceived > 0 ||
      s.zhiyuPushedTotal > 0 ||
      s.pendingAttachmentFollowups > 0 ||
      s.slotHealth.hasHold ||
      s.slotHealth.state === 'intervention_required'
    const compactPlatforms =
      detailLevel === 'compact' && byPlatformAccount.length > 1
        ? byPlatformAccount.filter(isSlotActiveOrHeld)
        : byPlatformAccount
    const byJob = [...jobAgg.values()]
      .sort(
        (a, b) =>
          b.greetsConfirmed +
          b.verifiedOriginalsReceived * 3 -
          (a.greetsConfirmed + a.verifiedOriginalsReceived * 3) ||
          a.jobTitle.localeCompare(b.jobTitle, 'zh-CN')
      )
      .slice(0, detailLevel === 'compact' ? 8 : 20)

    const configuredJobs = jobPrompts.filter((j) => j.prompt.trim().length > 0).length
    const calibratedJobs = jobPrompts.filter((j) => j.calibrationStatus === 'calibrated').length
    const autoPushEnabledJobs = jobPrompts.filter(
      (j) => j.calibrationStatus === 'calibrated' && j.autoPushConfig?.enabled === true
    ).length

    const crossJobBacklogNotices: CrossJobBacklogNotice[] = []
    const neverReconciledSlots: NeverReconciledSlotSummary[] = []
    if (this.inboxReconcileStore) {
      for (const slotRow of byPlatformAccount) {
        if (slotRow.platform !== 'boss' && slotRow.platform !== 'zhilian') continue
        const [slotMeta, slotThreads, offlineJobStates, onlineSnapshot] = await Promise.all([
          this.inboxReconcileStore.getSlotMeta(slotRow.platform, slotRow.accountId).catch(() => null),
          this.inboxReconcileStore
            .listThreadsForSlot(slotRow.platform, slotRow.accountId)
            .catch(() => []),
          this.inboxReconcileStore
            .listOfflineJobStatesForSlot(slotRow.platform, slotRow.accountId)
            .catch(() => new Map()),
          this.jobPromptStore
            .getSlotOnlineJobsSnapshot(slotRow.platform, slotRow.accountId, undefined, nowMs)
            .catch(() => null)
        ])
        if (!slotMeta || slotMeta.lastReconcileAtMs === null) {
          neverReconciledSlots.push({
            platform: slotRow.platform,
            accountId: slotRow.accountId,
            accountLabel: slotRow.accountLabel
          })
        }
        const notice = computeCrossJobBacklogNotice({
          platform: slotRow.platform,
          accountId: slotRow.accountId,
          accountLabel: slotRow.accountLabel,
          threads: slotThreads,
          onlineSnapshot,
          offlineJobStates,
          nowMs
        })
        if (notice?.hasNotice) {
          crossJobBacklogNotices.push(notice)
        }
      }
    }

    const baseResult: Omit<LocalLedgerSummaryResult, 'shiftReportMarkdown'> = {
      ok: true,
      period: {
        range: period.range,
        fromDate: period.fromDate,
        toDate: period.toDate,
        timezone: 'Asia/Shanghai',
        generatedAt: new Date(nowMs).toISOString()
      },
      totals,
      jobsOverview: {
        configuredJobs,
        calibratedJobs,
        autoPushEnabledJobs
      },
      byPlatformAccount: compactPlatforms,
      byJob,
      crossJobBacklogNotices,
      neverReconciledSlots,
      performanceMs: Math.max(0, Date.now() - startedAt)
    }

    return {
      ...baseResult,
      ...(input.includeShiftReport !== false
        ? { shiftReportMarkdown: buildDeterministicShiftReportMarkdown(baseResult) }
        : {})
    }
  }

  async lookupCandidate(input: LocalCandidateLookupInput): Promise<LocalCandidateLookupResult> {
    const startedAt = Date.now()
    const cleanQuery = (input.query ?? '').trim()
    const cleanUid = (input.uid ?? '').trim()
    const queryLower = cleanQuery.toLowerCase()
    const accountNeedle = (input.account ?? '').trim().toLowerCase()
    const limit = Math.min(30, Math.max(1, input.limit ?? 10))

    const disabledSet = new Set(this.configStore.getDisabledPlatformsSync())
    const targetPlatforms: PlatformId[] = input.platform
      ? disabledSet.has(input.platform)
        ? []
        : [input.platform]
      : ALL_PLATFORMS_ORDER.filter((p) => !disabledSet.has(p))

    const poolRes = await this.talentPoolStore
      .listTalentPool({ foregroundOnly: false })
      .catch(() => ({ items: [] }))

    const mergedByKey = new Map<
      string,
      LocalCandidateHistoryItem & {
        phoneHash?: string | null
        emailHash?: string | null
        attachmentSha256?: string | null
      }
    >()

    const slotLabelMap = new Map<string, string>()
    for (const plat of targetPlatforms) {
      for (const s of this.coordinator.getPlatformAccountSlots(plat)) {
        slotLabelMap.set(`${plat}:${s.accountId}`, s.label || '默认账号')
      }
    }

    // 1. Scan TalentPoolStore (covers both foreground & background archived profiles)
    for (const item of poolRes.items ?? []) {
      if (!targetPlatforms.includes(item.platform)) continue
      const accId = (item.accountId ?? DEFAULT_ACCOUNT_SLOT_ID).trim() || DEFAULT_ACCOUNT_SLOT_ID
      const accLabel =
        item.accountLabel?.trim() || slotLabelMap.get(`${item.platform}:${accId}`) || '默认账号'
      if (accountNeedle) {
        if (
          accId.toLowerCase() !== accountNeedle &&
          !accLabel.toLowerCase().includes(accountNeedle)
        ) {
          continue
        }
      }
      if (cleanUid) {
        const uidMatches =
          item.uid === cleanUid ||
          item.candidateRef === cleanUid ||
          item.candidateId === cleanUid ||
          item.resumeId === cleanUid
        if (!uidMatches) continue
      } else if (queryLower) {
        const hay = [
          item.name,
          item.company,
          item.currentTitle,
          item.latestJobTitle,
          item.education,
          item.uid
        ]
          .filter(Boolean)
          .join(' ')
          .toLowerCase()
        if (!hay.includes(queryLower)) continue
      } else {
        continue
      }

      const key = `${item.platform}:${accId}:${item.uid}`
      const hasVerifiedAtt = Boolean(
        item.attachmentVerified === true && item.attachmentSha256
      )
      mergedByKey.set(key, {
        platform: item.platform,
        platformLabel: PLATFORM_CN_LABEL[item.platform],
        accountId: accId,
        accountLabel: accLabel,
        uid: item.uid,
        name: item.name || item.uid,
        company: item.company ?? null,
        jobTitle: item.latestJobTitle ?? null,
        greeted: Boolean(item.greeted || item.greetedAt),
        greetedAt: item.greetedAt ?? null,
        contactEventCount: item.greeted || item.greetedAt ? 1 : 0,
        hasVerifiedAttachment: hasVerifiedAtt,
        attachmentArchivedAt: hasVerifiedAtt ? item.attachmentArchivedAt ?? null : null,
        humanJudgment: classifyHumanJudgment(item),
        calibrationNote: item.latestCalibrationNote?.trim() || null,
        zhiyuPushStatus: item.latestPushState?.status ?? item.latestPushStatus ?? 'not_pushed',
        zhiyuBatchId: item.latestPushState?.batchId ?? null,
        source: 'calibration_pool',
        linkedCrossPlatformPeers: [],
        phoneHash: item.phoneHash ?? null,
        emailHash: item.emailHash ?? null,
        attachmentSha256: hasVerifiedAtt ? item.attachmentSha256 ?? null : null
      })
    }

    // 2. Scan all 4 platform SQLite ledgers (catches historical pre-workbench contacts!)
    if (cleanUid || queryLower) {
      for (const plat of targetPlatforms) {
        const slots = this.coordinator.getPlatformAccountSlots(plat)
        const effectiveSlots =
          slots.length > 0
            ? slots
            : [
                {
                  platform: plat,
                  accountId: DEFAULT_ACCOUNT_SLOT_ID,
                  slotKey: makeChannelSlotKey(plat, DEFAULT_ACCOUNT_SLOT_ID),
                  label: '默认账号',
                  workspaceDir: this.configStore.getHrWorkspace(),
                  isDefault: true
                }
              ]
        for (const slot of effectiveSlots) {
          const accLabel = slot.label || '默认账号'
          if (accountNeedle) {
            if (
              slot.accountId.toLowerCase() !== accountNeedle &&
              !accLabel.toLowerCase().includes(accountNeedle)
            ) {
              continue
            }
          }
          const ledgerPath = path.join(slot.workspaceDir, '招聘档案', plat, `${plat}-ledger.sqlite`)
          const rows = searchSlotSqliteCandidatesSync(plat, ledgerPath, queryLower, cleanUid)
          for (const r of rows) {
            const key = `${plat}:${slot.accountId}:${r.uid}`
            const existing = mergedByKey.get(key)
            if (existing) {
              existing.source = 'merged'
              existing.greeted = existing.greeted || r.greeted
              existing.greetedAt = existing.greetedAt ?? r.greetedAt
              existing.contactEventCount = Math.max(existing.contactEventCount, r.contactEventCount)
              if (!existing.company && r.company) existing.company = r.company
              if (!existing.jobTitle && r.jobTitle) existing.jobTitle = r.jobTitle
            } else {
              mergedByKey.set(key, {
                platform: plat,
                platformLabel: PLATFORM_CN_LABEL[plat],
                accountId: slot.accountId,
                accountLabel: accLabel,
                uid: r.uid,
                name: r.name,
                company: r.company,
                jobTitle: r.jobTitle,
                greeted: r.greeted,
                greetedAt: r.greetedAt,
                contactEventCount: r.contactEventCount,
                hasVerifiedAttachment: false,
                attachmentArchivedAt: null,
                humanJudgment: 'unreviewed',
                calibrationNote: null,
                zhiyuPushStatus: 'not_pushed',
                zhiyuBatchId: null,
                source: 'sqlite_ledger_only',
                linkedCrossPlatformPeers: []
              })
            }
          }
        }
      }
    }

    // 3. Cross-platform confirmed identity linking & homonym ambiguity detection
    const allItems = [...mergedByKey.values()]
    const confirmedPairKeys = new Set<string>()
    for (let i = 0; i < allItems.length; i += 1) {
      for (let j = i + 1; j < allItems.length; j += 1) {
        const a = allItems[i]!
        const b = allItems[j]!
        if (a.platform === b.platform) continue
        const pair = evaluateCrossPlatformPair(
          {
            platform: a.platform,
            uid: a.uid,
            name: a.name,
            phoneHash: a.phoneHash ?? null,
            emailHash: a.emailHash ?? null,
            attachmentSha256: a.attachmentSha256 ?? null
          },
          {
            platform: b.platform,
            uid: b.uid,
            name: b.name,
            phoneHash: b.phoneHash ?? null,
            emailHash: b.emailHash ?? null,
            attachmentSha256: b.attachmentSha256 ?? null
          }
        )
        if (pair?.confidence === 'confirmed') {
          const matchByLabel = pair.matchBy.join(',')
          a.linkedCrossPlatformPeers.push({
            platform: b.platform,
            uid: b.uid,
            matchBy: matchByLabel
          })
          b.linkedCrossPlatformPeers.push({
            platform: a.platform,
            uid: a.uid,
            matchBy: matchByLabel
          })
          confirmedPairKeys.add(`${i}:${j}`)
        }
      }
    }

    // Homonym detection: >=2 matched items share the exact same normalized name without a confirmed identity link
    let ambiguousNameMatch = false
    for (let i = 0; i < allItems.length && !ambiguousNameMatch; i += 1) {
      for (let j = i + 1; j < allItems.length; j += 1) {
        const a = allItems[i]!
        const b = allItems[j]!
        const na = a.name.trim().toLowerCase()
        const nb = b.name.trim().toLowerCase()
        if (na && na === nb && !confirmedPairKeys.has(`${i}:${j}`)) {
          ambiguousNameMatch = true
          break
        }
      }
    }

    // Strip internal hashes before returning
    const cleanItems: LocalCandidateHistoryItem[] = allItems
      .sort((a, b) => {
        const tsA = Date.parse(a.attachmentArchivedAt ?? a.greetedAt ?? '') || 0
        const tsB = Date.parse(b.attachmentArchivedAt ?? b.greetedAt ?? '') || 0
        return tsB - tsA
      })
      .slice(0, limit)
      .map(({ phoneHash: _p, emailHash: _e, attachmentSha256: _s, ...rest }) => rest)

    return {
      ok: true,
      query: cleanQuery || null,
      uid: cleanUid || null,
      totalMatched: allItems.length,
      returnedCount: cleanItems.length,
      ambiguousNameMatch,
      ambiguousNotice: ambiguousNameMatch
        ? '存在同名但未确认同一身份的多条记录，已分列展示（严禁自动合并，请结合公司/岗位/平台账号确认）。'
        : null,
      items: cleanItems,
      performanceMs: Math.max(0, Date.now() - startedAt)
    }
  }
}

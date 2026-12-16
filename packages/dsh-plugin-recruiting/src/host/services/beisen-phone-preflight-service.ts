import fs from 'node:fs/promises'
import path from 'node:path'
import type {
  BeisenPhoneApplicantPreflightItem,
  BeisenPhoneApplicantsPreflightResponse,
  BeisenPhoneInterviewersPreflightResponse,
  BeisenPhonePreflightSlotOption,
  BeisenPhoneSlotsPreflightResponse,
  BeisenPhoneTemplateOption,
  BeisenPhoneTemplatesPreflightResponse
} from '../../shared/types.js'
import {
  getAsiaShanghaiClock,
  maskBeisenPhoneNumber,
  sanitizeBeisenPhoneText,
  type BeisenMavensPhoneService
} from './beisen-mavens-phone-service.js'
import type { BeisenWorkflowService } from './beisen-service.js'
import { BeisenWebProtocolError } from './beisen-web-quark.js'
import { writeJsonFileAtomically0600 } from './beisen-web-session-bridge.js'

const BARE_CN_MOBILE_RE = /^1[3-9]\d{9}$/
const CANDIDATE_CODE_RE = /^C\d{4,}$/i
const GUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const TEMPLATE_CACHE_TTL_MS = 24 * 60 * 60 * 1_000
const MAX_SLOT_OPTIONS = 15

const APPLY_TABLE_LIST_ROUTE = '/api/v2/UI/TableList'
const APPLY_DETAIL_HEADER_ROUTE =
  '/mrest/Recruitment/RecruitmentV6/100000/ApplyDetail/GetApplyDetailHeaderById'

interface CachedTemplatesFile {
  readonly schemaVersion: 1
  readonly tenantId: number | null
  readonly syncedAt: string
  readonly templates: BeisenPhoneTemplateOption[]
}

export interface BeisenPhonePreflightServiceOptions {
  readonly beisenService: BeisenWorkflowService
  readonly phoneService: BeisenMavensPhoneService
  readonly nowFn?: () => number
  readonly templatesCachePath?: string
}

function formatCstDateParts(ms: number): {
  year: number
  month: number
  day: number
  hour: number
  minute: number
  weekday: number
  dateStr: string
  dayLabel: string
} {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    weekday: 'short',
    hour12: false
  }).formatToParts(new Date(ms))
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? ''
  const year = Number(get('year'))
  const month = Number(get('month'))
  const day = Number(get('day'))
  const rawHour = Number(get('hour'))
  const hour = rawHour === 24 ? 0 : rawHour
  const minute = Number(get('minute'))
  const wdMap: Record<string, { num: number; zh: string }> = {
    Sun: { num: 0, zh: '周日' },
    Mon: { num: 1, zh: '周一' },
    Tue: { num: 2, zh: '周二' },
    Wed: { num: 3, zh: '周三' },
    Thu: { num: 4, zh: '周四' },
    Fri: { num: 5, zh: '周五' },
    Sat: { num: 6, zh: '周六' }
  }
  const wd = wdMap[get('weekday')] ?? { num: 1, zh: '周一' }
  const mm = String(month).padStart(2, '0')
  const dd = String(day).padStart(2, '0')
  return {
    year,
    month,
    day,
    hour,
    minute,
    weekday: wd.num,
    dateStr: `${year}-${mm}-${dd}`,
    dayLabel: `${mm}/${dd}(${wd.zh})`
  }
}

function parseCstMs(bareDateTime: string): number {
  const normalized = bareDateTime.trim().replace(' ', 'T')
  const withSec = normalized.length === 16 ? `${normalized}:00` : normalized
  return Date.parse(`${withSec}+08:00`)
}

function extractBusyIntervals(raw: unknown): Array<{ startMs: number; endMs: number }> {
  const rows: unknown[] = Array.isArray(raw)
    ? raw
    : raw && typeof raw === 'object' && Array.isArray((raw as Record<string, unknown>).items)
      ? ((raw as Record<string, unknown>).items as unknown[])
      : []
  const intervals: Array<{ startMs: number; endMs: number }> = []
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue
    const obj = row as Record<string, unknown>
    const rawStart = String(obj.startTime ?? obj.StartTime ?? obj.start ?? obj.beginTime ?? '').trim()
    const rawEnd = String(obj.endTime ?? obj.EndTime ?? obj.end ?? obj.finishTime ?? '').trim()
    if (!rawStart || !rawEnd) continue
    const startMs = rawStart.includes('Z') || /[+-]\d{2}:\d{2}$/.test(rawStart)
      ? Date.parse(rawStart)
      : parseCstMs(rawStart)
    const endMs = rawEnd.includes('Z') || /[+-]\d{2}:\d{2}$/.test(rawEnd)
      ? Date.parse(rawEnd)
      : parseCstMs(rawEnd)
    if (Number.isFinite(startMs) && Number.isFinite(endMs) && endMs > startMs) {
      intervals.push({ startMs, endMs })
    }
  }
  return intervals
}

function buildWorkdayCandidateSlots(params: {
  nowMs: number
  durationMinutes: number
  daysAhead: number
  busyIntervals: readonly { startMs: number; endMs: number }[]
}): BeisenPhonePreflightSlotOption[] {
  const { nowMs, durationMinutes, daysAhead, busyIntervals } = params
  const minStartMs = nowMs + 15 * 60_000
  const durMs = durationMinutes * 60_000
  const slots: BeisenPhonePreflightSlotOption[] = []

  // Standard HR interview windows (Asia/Shanghai): 09:30-11:30 & 14:00-17:30
  const windows: Array<{ startMin: number; endMin: number }> = [
    { startMin: 9 * 60 + 30, endMin: 11 * 60 + 30 },
    { startMin: 14 * 60, endMin: 17 * 60 + 30 }
  ]
  const stepMin = durationMinutes >= 60 ? 60 : Math.max(30, durationMinutes)

  for (let dayOffset = 0; dayOffset <= daysAhead && slots.length < MAX_SLOT_OPTIONS; dayOffset += 1) {
    const dayProbeMs = nowMs + dayOffset * 24 * 60 * 60 * 1_000
    const info = formatCstDateParts(dayProbeMs)
    if (info.weekday === 0 || info.weekday === 6) continue

    for (const win of windows) {
      for (
        let curMin = win.startMin;
        curMin + durationMinutes <= win.endMin && slots.length < MAX_SLOT_OPTIONS;
        curMin += stepMin
      ) {
        const sh = String(Math.floor(curMin / 60)).padStart(2, '0')
        const sm = String(curMin % 60).padStart(2, '0')
        const endTotal = curMin + durationMinutes
        const eh = String(Math.floor(endTotal / 60)).padStart(2, '0')
        const em = String(endTotal % 60).padStart(2, '0')
        const startTime = `${info.dateStr} ${sh}:${sm}:00`
        const endTime = `${info.dateStr} ${eh}:${em}:00`
        const sMs = parseCstMs(startTime)
        const eMs = sMs + durMs
        if (!Number.isFinite(sMs) || sMs < minStartMs) continue

        const overlaps = busyIntervals.some((b) => sMs < b.endMs && eMs > b.startMs)
        if (overlaps) continue

        slots.push({
          startTime,
          endTime,
          displayLabel: `${info.dayLabel} ${sh}:${sm}–${eh}:${em}`,
          dayLabel: info.dayLabel
        })
      }
    }
  }
  return slots
}

function readCellText(row: Record<string, unknown>, keys: readonly string[]): string | null {
  for (const key of keys) {
    const cell = row[key]
    if (cell && typeof cell === 'object') {
      const obj = cell as Record<string, unknown>
      const val = obj.text ?? obj.value ?? obj.Text ?? obj.Value
      if (typeof val === 'string' && val.trim()) return val.trim()
      if (typeof val === 'number' && Number.isFinite(val)) return String(val)
    } else if (typeof cell === 'string' && cell.trim()) {
      return cell.trim()
    }
  }
  return null
}

function readCellValue(row: Record<string, unknown>, keys: readonly string[]): string | null {
  for (const key of keys) {
    const cell = row[key]
    if (cell && typeof cell === 'object') {
      const obj = cell as Record<string, unknown>
      const val = obj.value ?? obj.Value ?? obj.text ?? obj.Text
      if (typeof val === 'string' && val.trim()) return val.trim()
      if (typeof val === 'number' && Number.isFinite(val)) return String(val)
    } else if (typeof cell === 'string' && cell.trim()) {
      return cell.trim()
    }
  }
  return null
}

/**
 * Deterministic read-only preflight adapter for Beisen AI Phone UI Drawer:
 * - Applicant search (hard-blocks bare 11-digit mobile numbers; annotates active calls)
 * - Interviewer search (reuses live-verified GetUsersByKeywordWithoutAuth with ambiguity guard)
 * - Future interview slot lookup (OpenAPI Calendar/GetByOwnerAndTime + honest workday fallback)
 * - Enabled intention-call templates (0600 24h cache + history cache + explicit zero-dial probe)
 */
export class BeisenPhonePreflightService {
  private readonly beisenService: BeisenWorkflowService
  private readonly phoneService: BeisenMavensPhoneService
  private readonly nowFn: () => number
  private readonly templatesCachePath: string

  constructor(options: BeisenPhonePreflightServiceOptions) {
    this.beisenService = options.beisenService
    this.phoneService = options.phoneService
    this.nowFn = options.nowFn ?? (() => options.phoneService.getNowMs())
    this.templatesCachePath =
      options.templatesCachePath ??
      path.join(options.phoneService.getStateDir(), 'phone-templates-cache.json')
  }

  getTemplatesCachePath(): string {
    return this.templatesCachePath
  }

  async searchApplicants(
    rawQuery: string,
    limit = 15
  ): Promise<BeisenPhoneApplicantsPreflightResponse> {
    const q = rawQuery.trim()
    const compact = q.replace(/[\s-]/g, '')
    if (BARE_CN_MOBILE_RE.test(compact)) {
      throw new BeisenWebProtocolError(
        'BEISEN_PHONE_BARE_PHONE_SEARCH_BLOCKED',
        '安全红线：北森 AI 外呼禁止直接输入或拨打裸手机号，请按候选人姓名、职位或北森应聘者编号（如 C00264426）检索在档申请单。',
        '请改用候选人姓名或北森应聘者编号检索。'
      )
    }

    const maxItems = Math.max(1, Math.min(30, limit))
    const items: BeisenPhoneApplicantPreflightItem[] = []
    const seenApplyIds = new Set<string>()
    let source: 'beisen_web_apply_list' | 'local_fallback' = 'beisen_web_apply_list'
    let partialFieldNote: string | null = null

    if (q) {
      try {
        const rows = await this.queryApplyListPersonalWeb(q, maxItems)
        for (const r of rows) {
          if (seenApplyIds.has(r.applyId)) continue
          seenApplyIds.add(r.applyId)
          const activeCall = await this.phoneService.findActiveCallForApplyId(r.applyId)
          items.push({ ...r, activeCall })
        }
        if (items.length > 0 && items.some((i) => !i.phoneMasked)) {
          partialFieldNote = '北森列表视图未返回脱敏手机号，外呼时将按已锁定 applyId 由北森服务端自动关联档案号码。'
        }
      } catch (err) {
        if (
          err instanceof BeisenWebProtocolError &&
          (err.code === 'BEISEN_WEB_AUTH_EXPIRED' || err.code === 'BEISEN_WEB_QUARK_DRIFT')
        ) {
          throw err
        }
        source = 'local_fallback'
        partialFieldNote =
          '北森个人网页实时搜索暂不可用，已优先展示本地历史已核验 applyId；也可直接输入北森应聘者编号（如 C00264426）重试。'
      }
    }

    // Supplement with verified local ledger applyIds matching keyword (never fabricates GUIDs)
    const ledgerEntries = await this.phoneService.listLedgerEntries()
    const qLower = q.toLowerCase()
    for (const entry of ledgerEntries) {
      if (items.length >= maxItems) break
      if (!entry.applyId || !GUID_RE.test(entry.applyId)) continue
      const aid = entry.applyId.toLowerCase()
      if (seenApplyIds.has(aid)) continue
      const hay = `${entry.candidateName ?? ''} ${entry.jobTitle ?? ''} ${aid}`.toLowerCase()
      if (qLower && !hay.includes(qLower)) continue
      seenApplyIds.add(aid)
      const activeCall = await this.phoneService.findActiveCallForApplyId(aid)
      items.push({
        applyId: aid,
        applicantId: null,
        candidateCode: null,
        candidateName: sanitizeBeisenPhoneText(entry.candidateName || `候选人 ${aid.slice(0, 8)}`),
        phoneMasked: maskBeisenPhoneNumber(entry.phoneMasked),
        jobId: entry.jobId ?? null,
        jobCode: null,
        jobTitle: entry.jobTitle ? sanitizeBeisenPhoneText(entry.jobTitle) : null,
        stageName: null,
        activeCall
      })
    }

    if (items.length === 0 && q && !partialFieldNote) {
      partialFieldNote =
        '未匹配到北森在档申请单；可尝试输入完整候选人姓名或北森应聘者编号（如 C00264426）。'
    }

    return {
      items: items.slice(0, maxItems),
      source,
      partialFieldNote
    }
  }

  private async queryApplyListPersonalWeb(
    keyword: string,
    capacity: number
  ): Promise<Array<Omit<BeisenPhoneApplicantPreflightItem, 'activeCall'>>> {
    const isCode = CANDIDATE_CODE_RE.test(keyword)
    const searchItem = isCode
      ? {
          name: 'Recruitment.PersonProfile.RecruitV6SearchSpecialFiledCandidateId',
          text: keyword.toUpperCase(),
          value: keyword.toUpperCase(),
          num: '1'
        }
      : {
          name: 'Recruitment.PersonProfile.Name',
          text: keyword,
          value: keyword,
          num: '1'
        }

    const body = {
      table_data: {
        viewName: 'Recruitment.SingleObjectListView.ApplyList',
        metaObjName: 'Recruitment.Apply',
        paging: { page: 0, capacity },
        sort: []
      },
      search_data: {
        metaObjName: 'Recruitment.Apply',
        searchView: 'Recruitment.ApplySearch',
        items: [searchItem]
      }
    }

    return this.beisenService.webProtocol.withControlledSerialLock(
      async ({ signedCall }) => {
        const res = await signedCall({
          routePath: APPLY_TABLE_LIST_ROUTE,
          method: 'POST',
          app: 'Recruitment',
          query: {
            app: 'Recruitment',
            metaObjName: 'Recruitment.Apply',
            viewName: 'Recruitment.SingleObjectListView.ApplyList'
          },
          wireBody: JSON.stringify(body),
          contentType: 'application/json'
        })
        const rawObj = (res.raw && typeof res.raw === 'object'
          ? res.raw
          : {}) as Record<string, unknown>
        const bizData = Array.isArray(rawObj.biz_data)
          ? (rawObj.biz_data as Array<Record<string, unknown>>)
          : []
        const out: Array<Omit<BeisenPhoneApplicantPreflightItem, 'activeCall'>> = []

        for (const row of bizData) {
          const applyId = readCellValue(row, ['_id', 'ApplyId', 'applyId'])?.toLowerCase() ?? ''
          if (!GUID_RE.test(applyId)) continue
          const applicantId = readCellValue(row, ['ApplicantId', 'applicantId'])
          const candidateCode = readCellText(row, [
            'CandidateId',
            'CandidateCode',
            'ApplicantCode',
            'RecruitV6SearchSpecialFiledCandidateId'
          ])
          const candidateName =
            readCellText(row, ['Name', 'ApplicantName', 'CandidateName', 'PersonName']) ||
            (candidateCode ? `应聘者 ${candidateCode}` : `候选人 ${applyId.slice(0, 8)}`)
          const phoneRaw = readCellText(row, ['Mobile', 'MobilePhone', 'Phone', 'Telephone'])
          let jobId = readCellValue(row, ['JobId', 'jobId'])
          let jobCode = readCellText(row, ['JobCode', 'jobCode'])
          let jobTitle = readCellText(row, ['JobName', 'JobTitle', 'ApplyJobName'])
          let stageName = readCellText(row, [
            'PhaseName',
            'CurrentProcessPhaseName',
            'ProcessStatusName',
            'StatusName'
          ])

          // Enrich single exact match or missing job title via GetApplyDetailHeaderById (read-only)
          if ((!jobTitle || !stageName) && applicantId && GUID_RE.test(applicantId) && out.length < 3) {
            try {
              const hdr = await signedCall({
                routePath: APPLY_DETAIL_HEADER_ROUTE,
                method: 'GET',
                app: 'Recruitment',
                query: { applyId, applicantId }
              })
              const d = ((hdr.raw as Record<string, unknown>)?.Data ??
                (hdr.raw as Record<string, unknown>)?.data ??
                {}) as Record<string, unknown>
              if (!jobTitle && typeof d.JobName === 'string' && d.JobName.trim()) {
                jobTitle = d.JobName.trim()
              }
              if (!jobCode && typeof d.JobCode === 'string' && d.JobCode.trim()) {
                jobCode = d.JobCode.trim()
              }
              if (!jobId && typeof d.JobId === 'string' && d.JobId.trim()) {
                jobId = d.JobId.trim()
              }
              if (!stageName && typeof d.CurrentProcessPhaseName === 'string') {
                const statusPart =
                  typeof d.CurrentProcessStatusName === 'string' && d.CurrentProcessStatusName.trim()
                    ? ` · ${d.CurrentProcessStatusName.trim()}`
                    : ''
                stageName = `${d.CurrentProcessPhaseName.trim()}${statusPart}`
              }
            } catch {
              // Non-fatal enrichment
            }
          }

          out.push({
            applyId,
            applicantId: applicantId && GUID_RE.test(applicantId) ? applicantId.toLowerCase() : null,
            candidateCode,
            candidateName: sanitizeBeisenPhoneText(candidateName),
            phoneMasked: maskBeisenPhoneNumber(phoneRaw),
            jobId,
            jobCode,
            jobTitle: jobTitle ? sanitizeBeisenPhoneText(jobTitle) : null,
            stageName: stageName ? sanitizeBeisenPhoneText(stageName) : null
          })
        }
        return out
      },
      { broadcastBusy: false }
    )
  }

  async searchInterviewers(keyword: string): Promise<BeisenPhoneInterviewersPreflightResponse> {
    const res = await this.beisenService.webProtocol.searchScreener(keyword)
    return {
      ok: res.ok,
      ambiguous: res.ambiguous,
      candidates: res.candidates,
      exactMatches: res.exactMatches,
      uniqueInterviewer: res.uniqueScreener,
      remediation: res.remediation
    }
  }

  async listReservableSlots(input: {
    interviewerUserId: number
    durationMinutes?: number
    daysAhead?: number
  }): Promise<BeisenPhoneSlotsPreflightResponse> {
    const durationMinutes = Math.max(15, Math.min(240, Math.round(input.durationMinutes ?? 60)))
    const daysAhead = Math.max(1, Math.min(14, Math.round(input.daysAhead ?? 7)))
    const nowMs = this.nowFn()
    const startInfo = formatCstDateParts(nowMs)
    const endInfo = formatCstDateParts(nowMs + daysAhead * 24 * 60 * 60 * 1_000)
    const startTime = `${startInfo.dateStr}T00:00:00`
    const endTime = `${endInfo.dateStr}T23:59:59`

    let busyIntervals: Array<{ startMs: number; endMs: number }> = []
    let source: 'beisen_calendar' | 'workday_template_fallback' = 'beisen_calendar'
    let fallbackNotice: string | null = null

    try {
      const calRes = await this.beisenService.callAction({
        action: 'GetByOwnerAndTime',
        params: {
          ownerIds: [input.interviewerUserId],
          startTime,
          endTime
        }
      })
      if (calRes.ok) {
        busyIntervals = extractBusyIntervals(calRes.rows ?? calRes.data)
      } else {
        source = 'workday_template_fallback'
        fallbackNotice =
          '未能读取北森面试官日历忙闲，以下为常规工作日建议时段，请核对面试官日程后勾选（最多 15 个）。'
      }
    } catch {
      source = 'workday_template_fallback'
      fallbackNotice =
        '未配置北森 OpenAPI 日历凭据或日历查询暂不可用，以下为常规工作日建议时段，请核对面试官日程后勾选（最多 15 个）。'
    }

    const slots = buildWorkdayCandidateSlots({
      nowMs,
      durationMinutes,
      daysAhead,
      busyIntervals
    })

    return {
      slots,
      source,
      maxSelectable: MAX_SLOT_OPTIONS,
      fallbackNotice
    }
  }

  private async readTemplatesCache(expectedTenantId: number | null): Promise<CachedTemplatesFile | null> {
    try {
      const raw = await fs.readFile(this.templatesCachePath, 'utf8')
      const parsed = JSON.parse(raw) as Partial<CachedTemplatesFile>
      if (
        !parsed ||
        parsed.schemaVersion !== 1 ||
        !Array.isArray(parsed.templates) ||
        typeof parsed.syncedAt !== 'string'
      ) {
        return null
      }
      if (
        expectedTenantId !== null &&
        parsed.tenantId !== null &&
        parsed.tenantId !== expectedTenantId
      ) {
        return null
      }
      const ageMs = this.nowFn() - Date.parse(parsed.syncedAt)
      if (!Number.isFinite(ageMs) || ageMs < 0 || ageMs > TEMPLATE_CACHE_TTL_MS) {
        return null
      }
      return {
        schemaVersion: 1,
        tenantId: typeof parsed.tenantId === 'number' ? parsed.tenantId : null,
        syncedAt: parsed.syncedAt,
        templates: parsed.templates
      }
    } catch {
      return null
    }
  }

  private async saveTemplatesCache(
    tenantId: number | null,
    templates: BeisenPhoneTemplateOption[]
  ): Promise<string> {
    const syncedAt = new Date(this.nowFn()).toISOString()
    const payload: CachedTemplatesFile = {
      schemaVersion: 1,
      tenantId,
      syncedAt,
      templates
    }
    await writeJsonFileAtomically0600(this.templatesCachePath, payload)
    return syncedAt
  }

  async listIntentionTemplates(options?: {
    refresh?: boolean
  }): Promise<BeisenPhoneTemplatesPreflightResponse> {
    const refresh = Boolean(options?.refresh)
    const webStatus = this.beisenService.webProtocol.getStatus()
    const currentTenantId = webStatus.tenantId ?? null
    const nowIso = new Date(this.nowFn()).toISOString()

    // Tier 1a: 0600 local cache (0 network calls)
    if (!refresh) {
      const cached = await this.readTemplatesCache(currentTenantId)
      if (cached) {
        return {
          templates: cached.templates,
          source: 'local_cache',
          syncedAt: cached.syncedAt,
          emptyReason:
            cached.templates.length === 0
              ? '当前租户尚未在北森后台「智能外呼 / 外呼管理」启用信息收集外呼模板。'
              : null
        }
      }

      // Tier 1b: Read-only scan of recent Mavens history (0 writes)
      try {
        const fromHistory = await this.phoneService.extractTemplatesFromRecentHistory()
        if (fromHistory.templates.length > 0) {
          const syncedAt = await this.saveTemplatesCache(
            fromHistory.tenantId ?? currentTenantId,
            fromHistory.templates
          )
          return {
            templates: fromHistory.templates,
            source: 'history_cache',
            syncedAt,
            emptyReason: null
          }
        }
      } catch (err) {
        if (
          err instanceof BeisenWebProtocolError &&
          (err.code === 'BEISEN_WEB_AUTH_EXPIRED' || err.code === 'BEISEN_WEB_QUARK_DRIFT')
        ) {
          throw err
        }
      }
    }

    // Tier 2: Explicit zero-dial read-only GetIntentionCallTemplates probe
    const live = await this.phoneService.probeIntentionCallTemplatesReadOnly()
    const syncedAt = await this.saveTemplatesCache(
      live.tenantId ?? currentTenantId,
      live.templates
    )
    return {
      templates: live.templates,
      source: 'live_probe',
      syncedAt: syncedAt || nowIso,
      emptyReason:
        live.templates.length === 0
          ? '当前租户尚未在北森后台「智能外呼 / 外呼管理」启用信息收集外呼模板，请先在北森后台配置启用后再发起。'
          : null
    }
  }

  getCallingWindowSummary(): { withinCallingWindow: boolean; currentAsiaShanghaiTime: string } {
    const clock = getAsiaShanghaiClock(this.nowFn())
    return {
      withinCallingWindow: clock.withinCallingWindow,
      currentAsiaShanghaiTime: clock.formatted
    }
  }
}

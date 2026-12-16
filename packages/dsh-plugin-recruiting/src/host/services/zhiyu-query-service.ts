import type { PlatformId } from '../../shared/types.js'
import { ZhiyuClientError, type ZhiyuClient } from './zhiyu-client.js'

export type ZhiyuQueryMode =
  | 'overview'
  | 'batches'
  | 'batch_detail'
  | 'results'
  | 'reviewer_backlog'
  | 'candidate_status'
  | 'my_tasks'
  | 'execution_stats'
  | 'hrbp_stats'

export interface ZhiyuQueryInput {
  mode: ZhiyuQueryMode
  batchId?: string
  reviewerId?: string
  reviewerQuery?: string
  candidateName?: string
  uid?: string
  platform?: PlatformId
  account?: string
  role?: string
  department?: string
  status?: 'pending' | 'hold' | 'interview' | 'reject' | 'open' | 'all'
  range?: 'this-week' | 'last-week' | 'this-month' | 'last-month' | 'custom' | 'all'
  from?: string
  to?: string
  q?: string
  page?: number
  pageSize?: number
}

const IDENTITY_CACHE_TTL_MS = 5 * 60_000
const MAX_COMPACT_PAYLOAD_CHARS = 7_600

function asRecord(v: unknown): Record<string, unknown> | null {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null
}

function asArray(v: unknown): unknown[] {
  return Array.isArray(v) ? v : []
}

function clipText(val: unknown, maxLen: number): string | null {
  if (typeof val !== 'string') return null
  const clean = val.replace(/\s+/g, ' ').trim()
  if (!clean) return null
  return clean.length > maxLen ? `${clean.slice(0, maxLen)}…` : clean
}

function clampCompactPayload(payload: Record<string, unknown>): Record<string, unknown> {
  try {
    const serialized = JSON.stringify(payload)
    if (serialized.length <= MAX_COMPACT_PAYLOAD_CHARS) return payload
    const copy: Record<string, unknown> = { ...payload, truncatedForContextBudget: true }
    for (const key of ['items', 'rows', 'pendingSamples', 'candidates', 'batches'] as const) {
      if (Array.isArray(copy[key]) && (copy[key] as unknown[]).length > 10) {
        copy[key] = (copy[key] as unknown[]).slice(0, 10)
      }
    }
    return copy
  } catch {
    return payload
  }
}

export class ZhiyuQueryService {
  private readonly zhiyuClient: ZhiyuClient
  private readonly now: () => number
  private cachedIdentity: {
    at: number
    userId: string | null
    userName: string | null
    role: 'admin' | 'member'
  } | null = null

  constructor(options: { zhiyuClient: ZhiyuClient; now?: () => number }) {
    this.zhiyuClient = options.zhiyuClient
    this.now = options.now ?? (() => Date.now())
  }

  clearIdentityCache(): void {
    this.cachedIdentity = null
  }

  async query(input: ZhiyuQueryInput): Promise<Record<string, unknown>> {
    try {
      const result = await this.dispatchQuery(input)
      return clampCompactPayload(result)
    } catch (err) {
      if (err instanceof ZhiyuClientError) {
        if (err.code === 'ZHIYU_AUTH_REQUIRED' || err.status === 401) {
          this.cachedIdentity = null
          return {
            ok: false,
            mode: input.mode,
            code: 'ZHIYU_AUTH_REQUIRED',
            message:
              '电脑端尚未完成知遇 OneID 设备码授权（或登录态已过期），请先前往左侧「知遇」页完成一次扫码授权后再查询。'
          }
        }
        if (err.code === 'ZHIYU_PERMISSION_DENIED' || err.status === 403) {
          return {
            ok: false,
            mode: input.mode,
            code: 'ZHIYU_PERMISSION_DENIED',
            message: err.message || '当前知遇账号无权查看该范围数据（如需查看全公司汇总需管理员权限）。'
          }
        }
        return {
          ok: false,
          mode: input.mode,
          code: err.code,
          message: err.message
        }
      }
      return {
        ok: false,
        mode: input.mode,
        code: 'ZHIYU_QUERY_FAILED',
        message: err instanceof Error ? err.message : String(err)
      }
    }
  }

  private async getCachedIdentity(): Promise<{
    userId: string | null
    userName: string | null
    role: 'admin' | 'member'
  }> {
    const nowMs = this.now()
    if (this.cachedIdentity && nowMs - this.cachedIdentity.at < IDENTITY_CACHE_TTL_MS) {
      return {
        userId: this.cachedIdentity.userId,
        userName: this.cachedIdentity.userName,
        role: this.cachedIdentity.role
      }
    }
    const raw = await this.zhiyuClient.callReadOnlySkillTool('screening_identity', {})
    const userObj = asRecord(raw.user)
    const role: 'admin' | 'member' = raw.role === 'admin' ? 'admin' : 'member'
    const resolved = {
      at: nowMs,
      userId: typeof userObj?.id === 'string' ? userObj.id : null,
      userName: typeof userObj?.name === 'string' ? userObj.name : null,
      role
    }
    this.cachedIdentity = resolved
    return {
      userId: resolved.userId,
      userName: resolved.userName,
      role: resolved.role
    }
  }

  private async resolveReviewerQuery(
    reviewerId?: string,
    reviewerQuery?: string
  ): Promise<
    | { ok: true; reviewerId: string; reviewerName: string | null; employeeNo: string | null }
    | { ok: false; code: string; message: string; candidates?: Array<Record<string, unknown>> }
  > {
    if (reviewerId?.trim()) {
      return { ok: true, reviewerId: reviewerId.trim(), reviewerName: null, employeeNo: null }
    }
    const cleanQ = (reviewerQuery ?? '').trim()
    if (!cleanQ) {
      return {
        ok: false,
        code: 'REVIEWER_REQUIRED',
        message: '请提供面试官姓名/工号（reviewerQuery）或 userId（reviewerId）。'
      }
    }
    const raw = await this.zhiyuClient.callReadOnlySkillTool('screening_search_reviewers', {
      q: cleanQ,
      page: 1
    })
    const items = asArray(raw.items)
      .map((item) => asRecord(item))
      .filter((x): x is Record<string, unknown> => Boolean(x && typeof x.userId === 'string'))

    if (items.length === 0) {
      return {
        ok: false,
        code: 'REVIEWER_NOT_FOUND',
        message: `知遇通讯录中未找到匹配「${cleanQ}」的面试官，请核对姓名或工号。`
      }
    }
    const exact = items.filter(
      (i) => typeof i.name === 'string' && i.name.trim() === cleanQ
    )
    const narrowed = exact.length === 1 ? exact : items
    if (narrowed.length > 1) {
      return {
        ok: false,
        code: 'REVIEWER_DISAMBIGUATION_REQUIRED',
        message: `知遇通讯录中「${cleanQ}」命中 ${narrowed.length} 位重名人员，请 HR 明确具体哪一位后再查询。`,
        candidates: narrowed.slice(0, 10).map((r) => ({
          userId: String(r.userId),
          name: typeof r.name === 'string' ? r.name : String(r.userId),
          employeeNo: typeof r.employeeNo === 'string' ? r.employeeNo : null,
          department: typeof r.department === 'string' ? r.department : null
        }))
      }
    }
    const hit = narrowed[0]!
    return {
      ok: true,
      reviewerId: String(hit.userId),
      reviewerName: typeof hit.name === 'string' ? hit.name : null,
      employeeNo: typeof hit.employeeNo === 'string' ? hit.employeeNo : null
    }
  }

  private async dispatchQuery(input: ZhiyuQueryInput): Promise<Record<string, unknown>> {
    const page = Math.max(1, input.page ?? 1)
    const pageSize = Math.min(50, Math.max(1, input.pageSize ?? 20))

    switch (input.mode) {
      case 'overview':
        return this.handleOverview(input)
      case 'batches':
        return this.handleBatches(input, page, pageSize)
      case 'batch_detail':
        return this.handleBatchDetail(input)
      case 'results':
        return this.handleResults(input, page, pageSize)
      case 'reviewer_backlog':
        return this.handleReviewerBacklog(input, pageSize)
      case 'candidate_status':
        return this.handleCandidateStatus(input, page, pageSize)
      case 'my_tasks':
        return this.handleMyTasks(input, page, pageSize)
      case 'execution_stats':
        return this.handleExecutionStats(input)
      case 'hrbp_stats':
        return this.handleHrbpStats(input)
    }
  }

  private async handleOverview(input: ZhiyuQueryInput): Promise<Record<string, unknown>> {
    const identity = await this.getCachedIdentity()
    const [batchesRaw, tasksRaw] = await Promise.all([
      this.zhiyuClient.callReadOnlySkillTool('screening_list_batches', {
        brief: true,
        page: 1,
        pageSize: 15,
        ...(input.platform ? { platform: input.platform } : {}),
        ...(input.from ? { from: input.from } : {}),
        ...(input.to ? { to: input.to } : {})
      }),
      this.zhiyuClient
        .callReadOnlySkillTool('screening_list_tasks', { status: 'open', page: 1, pageSize: 10 })
        .catch(() => ({ items: [], total: 0 }))
    ])

    const batchItems = asArray(batchesRaw.items)
      .map((x) => asRecord(x))
      .filter((x): x is Record<string, unknown> => Boolean(x))
      .map((b) => ({
        id: String(b.id ?? ''),
        title: clipText(b.title, 80) ?? '',
        platform: b.platform ?? null,
        businessDate: b.businessDate ?? null,
        candidates: Number(b.candidates ?? 0),
        routes: Number(b.routes ?? 0),
        pending: Number(b.pending ?? 0)
      }))

    let adminExecutionTotals: Record<string, unknown> | null = null
    if (identity.role === 'admin') {
      try {
        const execRaw = await this.zhiyuClient.callReadOnlySkillTool(
          'screening_execution_statistics',
          {
            range: input.range ?? 'this-week',
            ...(input.platform ? { platform: input.platform } : {})
          }
        )
        const screening = asRecord(execRaw.screening)
        adminExecutionTotals = asRecord(screening?.totals)
      } catch {
        // Non-fatal fallback
      }
    }

    return {
      ok: true,
      mode: 'overview',
      identity,
      scope: identity.role === 'admin' ? 'company_wide' : 'my_visible_batches_only',
      totalVisibleBatches: Number(batchesRaw.total ?? batchItems.length),
      myOpenTaskCount: Number(tasksRaw.total ?? asArray(tasksRaw.items).length),
      recentBatches: batchItems.slice(0, 10),
      ...(adminExecutionTotals ? { executionTotals: adminExecutionTotals } : {})
    }
  }

  private async handleBatches(
    input: ZhiyuQueryInput,
    page: number,
    pageSize: number
  ): Promise<Record<string, unknown>> {
    const raw = await this.zhiyuClient.callReadOnlySkillTool('screening_list_batches', {
      brief: true,
      page,
      pageSize: Math.min(30, pageSize),
      ...(input.platform ? { platform: input.platform } : {}),
      ...(input.from ? { from: input.from } : {}),
      ...(input.to ? { to: input.to } : {}),
      ...(input.q?.trim() ? { q: input.q.trim() } : {})
    })
    return {
      ok: true,
      mode: 'batches',
      total: Number(raw.total ?? 0),
      page: Number(raw.page ?? page),
      pages: Number(raw.pages ?? 0),
      items: asArray(raw.items)
        .map((x) => asRecord(x))
        .filter((x): x is Record<string, unknown> => Boolean(x))
        .map((b) => ({
          id: String(b.id ?? ''),
          title: clipText(b.title, 80),
          platform: b.platform ?? null,
          businessDate: b.businessDate ?? null,
          createdAt: b.createdAt ?? null,
          candidates: Number(b.candidates ?? 0),
          routes: Number(b.routes ?? 0),
          pending: Number(b.pending ?? 0)
        }))
    }
  }

  private async handleBatchDetail(input: ZhiyuQueryInput): Promise<Record<string, unknown>> {
    const batchId = (input.batchId ?? '').trim()
    if (!batchId) {
      return {
        ok: false,
        mode: 'batch_detail',
        code: 'BATCH_ID_REQUIRED',
        message: '查询批次详情需要提供 batchId。'
      }
    }
    const [detailRaw, fbRaw] = await Promise.all([
      this.zhiyuClient.callReadOnlySkillTool('screening_get_batch', { batchId }),
      this.zhiyuClient
        .callReadOnlySkillTool('screening_batch_feedback', { batchId })
        .catch(() => ({ feedback: [], guidance: [], hasFeedback: false }))
    ])
    const batch = asRecord(detailRaw.batch)
    const candidates = asArray(detailRaw.candidates)
      .slice(0, 25)
      .map((cRaw) => {
        const c = asRecord(cRaw)
        if (!c) return null
        return {
          candidateId: c.id ?? null,
          name: c.name ?? null,
          reviews: asArray(c.reviews)
            .map((rRaw) => {
              const r = asRecord(rRaw)
              if (!r) return null
              return {
                reviewId: r.id ?? null,
                reviewerName: r.reviewerName ?? null,
                status: r.status ?? null,
                role: asRecord(r.context)?.title ?? null,
                note: clipText(r.note, 120),
                updatedAt: r.updatedAt ?? null
              }
            })
            .filter(Boolean)
        }
      })
      .filter(Boolean)

    return {
      ok: true,
      mode: 'batch_detail',
      batch: batch
        ? {
            id: batch.id ?? batchId,
            title: clipText(batch.title, 100),
            platform: asRecord(batch.source)?.platform ?? null,
            businessDate: batch.businessDate ?? null,
            createdAt: batch.createdAt ?? null,
            overall: batch.overall ?? null,
            withdrawal: batch.withdrawal ?? null
          }
        : { id: batchId },
      candidateCount: asArray(detailRaw.candidates).length,
      candidates,
      hasFeedback: Boolean(fbRaw.hasFeedback),
      feedback: asArray(fbRaw.feedback).slice(0, 10),
      guidance: asArray(fbRaw.guidance).slice(0, 5)
    }
  }

  private async handleResults(
    input: ZhiyuQueryInput,
    page: number,
    pageSize: number
  ): Promise<Record<string, unknown>> {
    let resolvedReviewerId = input.reviewerId?.trim() || undefined
    if (!resolvedReviewerId && input.reviewerQuery?.trim()) {
      const rev = await this.resolveReviewerQuery(undefined, input.reviewerQuery)
      if (!rev.ok) {
        return { ...rev, mode: 'results' }
      }
      resolvedReviewerId = rev.reviewerId
    }
    const statusParam =
      input.status && ['pending', 'hold', 'interview', 'reject'].includes(input.status)
        ? input.status
        : undefined
    const raw = await this.zhiyuClient.callReadOnlySkillTool('screening_query_results', {
      page,
      pageSize: Math.min(30, pageSize),
      ...(input.batchId?.trim() ? { batchId: input.batchId.trim() } : {}),
      ...(statusParam ? { status: statusParam } : {}),
      ...(input.role?.trim() ? { role: input.role.trim() } : {}),
      ...(resolvedReviewerId ? { reviewerId: resolvedReviewerId } : {}),
      ...(input.platform ? { platform: input.platform } : {}),
      ...(input.from ? { from: input.from } : {}),
      ...(input.to ? { to: input.to } : {}),
      ...(input.q?.trim() ? { q: input.q.trim() } : {})
    })
    return {
      ok: true,
      mode: 'results',
      total: Number(raw.total ?? 0),
      totalReal: Number(raw.totalReal ?? raw.total ?? 0),
      totalActive: Number(raw.totalActive ?? 0),
      page: Number(raw.page ?? page),
      pages: Number(raw.pages ?? 0),
      items: asArray(raw.items)
        .map((x) => asRecord(x))
        .filter((x): x is Record<string, unknown> => Boolean(x))
        .map((r) => ({
          batchId: r.batchId ?? null,
          batchTitle: clipText(r.batchTitle, 70),
          platform: r.platform ?? null,
          candidateName: r.name ?? null,
          role: asRecord(r.context)?.title ?? null,
          reviewerName: r.reviewerName ?? null,
          status: r.status ?? null,
          note: clipText(r.note, 120),
          updatedAt: r.updatedAt ?? null
        }))
    }
  }

  private async handleReviewerBacklog(
    input: ZhiyuQueryInput,
    pageSize: number
  ): Promise<Record<string, unknown>> {
    const rev = await this.resolveReviewerQuery(input.reviewerId, input.reviewerQuery)
    if (!rev.ok) {
      return { ...rev, mode: 'reviewer_backlog' }
    }

    const identity = await this.getCachedIdentity()
    let adminStatsRow: Record<string, unknown> | null = null
    let degradedFromAdmin = false

    if (identity.role === 'admin') {
      try {
        const statsRaw = await this.zhiyuClient.callReadOnlySkillTool(
          'screening_execution_statistics',
          {
            reviewerId: rev.reviewerId,
            range: input.range ?? 'all',
            ...(input.platform ? { platform: input.platform } : {}),
            ...(input.from ? { from: input.from } : {}),
            ...(input.to ? { to: input.to } : {})
          }
        )
        const rows = asArray(asRecord(statsRaw.screening)?.rows)
          .map((x) => asRecord(x))
          .filter((x): x is Record<string, unknown> => Boolean(x))
        adminStatsRow =
          rows.find((r) => r.userId === rev.reviewerId) ?? rows[0] ?? null
      } catch (err) {
        if (
          err instanceof ZhiyuClientError &&
          (err.status === 403 || err.code === 'ZHIYU_PERMISSION_DENIED')
        ) {
          degradedFromAdmin = true
        } else {
          throw err
        }
      }
    } else {
      degradedFromAdmin = true
    }

    const commonFilters = {
      reviewerId: rev.reviewerId,
      ...(input.platform ? { platform: input.platform } : {}),
      ...(input.from ? { from: input.from } : {}),
      ...(input.to ? { to: input.to } : {}),
      ...(input.role?.trim() ? { role: input.role.trim() } : {})
    }

    const [pendingRaw, holdRaw] = await Promise.all([
      this.zhiyuClient.callReadOnlySkillTool('screening_query_results', {
        ...commonFilters,
        status: 'pending',
        page: 1,
        pageSize: Math.min(20, pageSize)
      }),
      this.zhiyuClient
        .callReadOnlySkillTool('screening_query_results', {
          ...commonFilters,
          status: 'hold',
          page: 1,
          pageSize: 10
        })
        .catch(() => ({ total: 0, items: [] }))
    ])

    const pendingCount = adminStatsRow
      ? Number(adminStatsRow.pending ?? pendingRaw.total ?? 0)
      : Number(pendingRaw.total ?? 0)
    const holdCount = adminStatsRow
      ? Number(adminStatsRow.hold ?? holdRaw.total ?? 0)
      : Number(holdRaw.total ?? 0)

    const pendingSamples = asArray(pendingRaw.items)
      .slice(0, 15)
      .map((x) => asRecord(x))
      .filter((x): x is Record<string, unknown> => Boolean(x))
      .map((r) => ({
        batchId: r.batchId ?? null,
        batchTitle: clipText(r.batchTitle, 70),
        candidateName: r.name ?? null,
        role: asRecord(r.context)?.title ?? null,
        platform: r.platform ?? null
      }))

    const reviewerName =
      (typeof adminStatsRow?.name === 'string' && adminStatsRow.name) ||
      rev.reviewerName ||
      rev.reviewerId

    return {
      ok: true,
      mode: 'reviewer_backlog',
      scope: degradedFromAdmin ? 'my_visible_batches_only' : 'company_wide',
      degradedFromAdmin,
      reviewer: {
        userId: rev.reviewerId,
        name: reviewerName,
        employeeNo: rev.employeeNo,
        department: typeof adminStatsRow?.department === 'string' ? adminStatsRow.department : null
      },
      summary: {
        pending: pendingCount,
        hold: holdCount,
        ...(adminStatsRow
          ? {
              total: Number(adminStatsRow.total ?? 0),
              processed: Number(adminStatsRow.processed ?? 0),
              interview: Number(adminStatsRow.interview ?? 0),
              reject: Number(adminStatsRow.reject ?? 0),
              completionRate: adminStatsRow.completionRate ?? null
            }
          : {})
      },
      ...(Array.isArray(adminStatsRow?.roles) ? { byRole: adminStatsRow.roles } : {}),
      pendingSamples,
      note: degradedFromAdmin
        ? `以下为您本人提交及参与的可见批次中，${reviewerName} 当前待筛 ${pendingCount} 份（待定 ${holdCount} 份）；如需查看全公司所有 HR 派给 TA 的总盘，需知遇管理员权限。`
        : `${reviewerName} 当前全公司范围待筛 ${pendingCount} 份（待定 ${holdCount} 份）。`
    }
  }

  private async handleCandidateStatus(
    input: ZhiyuQueryInput,
    page: number,
    pageSize: number
  ): Promise<Record<string, unknown>> {
    const cleanName = (input.candidateName ?? input.q ?? '').trim()
    const cleanUid = (input.uid ?? '').trim()
    if (!cleanName && !cleanUid) {
      return {
        ok: false,
        mode: 'candidate_status',
        code: 'CANDIDATE_QUERY_REQUIRED',
        message: '查询知遇候选人状态需提供姓名（candidateName）或平台+账号+UID。'
      }
    }
    const raw = await this.zhiyuClient.callReadOnlySkillTool('screening_lookup_candidate', {
      page,
      pageSize: Math.min(20, pageSize),
      ...(cleanName ? { name: cleanName } : {}),
      ...(cleanUid ? { uid: cleanUid } : {}),
      ...(input.platform ? { platform: input.platform } : {}),
      ...(input.account?.trim() ? { account: input.account.trim() } : {})
    })
    return {
      ok: true,
      mode: 'candidate_status',
      scope: raw.scope ?? 'visible-records-only',
      identityMatch: raw.identityMatch ?? null,
      total: Number(raw.total ?? 0),
      items: asArray(raw.items)
        .slice(0, 15)
        .map((pRaw) => {
          const p = asRecord(pRaw)
          if (!p) return null
          return {
            candidateId: p.candidateId ?? null,
            name: p.name ?? null,
            roundCount: Number(p.roundCount ?? 0),
            latestDecisions: asArray(p.latestDecisions)
              .slice(0, 10)
              .map((dRaw) => {
                const d = asRecord(dRaw)
                if (!d) return null
                return {
                  batchId: d.batchId ?? null,
                  reviewerName: d.reviewerName ?? null,
                  role: d.role ?? null,
                  status: d.status ?? null,
                  note: clipText(d.note, 120),
                  updatedAt: d.updatedAt ?? null
                }
              })
              .filter(Boolean)
          }
        })
        .filter(Boolean)
    }
  }

  private async handleMyTasks(
    input: ZhiyuQueryInput,
    page: number,
    pageSize: number
  ): Promise<Record<string, unknown>> {
    const raw = await this.zhiyuClient.callReadOnlySkillTool('screening_list_tasks', {
      status: input.status ?? 'open',
      page,
      pageSize: Math.min(25, pageSize),
      ...(input.batchId?.trim() ? { batchId: input.batchId.trim() } : {}),
      ...(input.role?.trim() ? { role: input.role.trim() } : {})
    })
    return {
      ok: true,
      mode: 'my_tasks',
      total: Number(raw.total ?? 0),
      page: Number(raw.page ?? page),
      pages: Number(raw.pages ?? 0),
      items: asArray(raw.items)
        .slice(0, 20)
        .map((tRaw) => {
          const t = asRecord(tRaw)
          if (!t) return null
          return {
            reviewId: t.reviewId ?? null,
            batchId: t.batchId ?? null,
            status: t.status ?? null,
            candidateName: asRecord(t.candidate)?.name ?? null,
            role: asRecord(t.context)?.title ?? null,
            batchTitle: clipText(asRecord(t.batch)?.title, 70),
            updatedAt: t.updatedAt ?? null
          }
        })
        .filter(Boolean)
    }
  }

  private async handleExecutionStats(input: ZhiyuQueryInput): Promise<Record<string, unknown>> {
    let resolvedReviewerId = input.reviewerId?.trim() || undefined
    if (!resolvedReviewerId && input.reviewerQuery?.trim()) {
      const rev = await this.resolveReviewerQuery(undefined, input.reviewerQuery)
      if (!rev.ok) return { ...rev, mode: 'execution_stats' }
      resolvedReviewerId = rev.reviewerId
    }
    try {
      const raw = await this.zhiyuClient.callReadOnlySkillTool('screening_execution_statistics', {
        ...(input.range ? { range: input.range } : {}),
        ...(input.from ? { from: input.from } : {}),
        ...(input.to ? { to: input.to } : {}),
        ...(input.platform ? { platform: input.platform } : {}),
        ...(input.department?.trim() ? { department: input.department.trim() } : {}),
        ...(resolvedReviewerId ? { reviewerId: resolvedReviewerId } : {})
      })
      const screening = asRecord(raw.screening)
      return {
        ok: true,
        mode: 'execution_stats',
        scope: 'company_wide',
        degradedFromAdmin: false,
        period: raw.period ?? null,
        totals: screening?.totals ?? null,
        departments: asArray(raw.departments).slice(0, 20),
        rows: asArray(screening?.rows).slice(0, 25)
      }
    } catch (err) {
      if (
        err instanceof ZhiyuClientError &&
        (err.status === 403 || err.code === 'ZHIYU_PERMISSION_DENIED')
      ) {
        // Graceful degradation for non-admin HR: aggregate personal visible batches instead of crashing
        const fallbackRaw = await this.zhiyuClient.callReadOnlySkillTool('screening_query_results', {
          page: 1,
          pageSize: 50,
          ...(input.platform ? { platform: input.platform } : {}),
          ...(input.from ? { from: input.from } : {}),
          ...(input.to ? { to: input.to } : {}),
          ...(resolvedReviewerId ? { reviewerId: resolvedReviewerId } : {})
        })
        const rows = asArray(fallbackRaw.items)
          .map((x) => asRecord(x))
          .filter((x): x is Record<string, unknown> => Boolean(x))
        const counts = { total: 0, pending: 0, hold: 0, interview: 0, reject: 0 }
        for (const r of rows) {
          const st = String(r.status ?? '')
          if (st === 'pending' || st === 'hold' || st === 'interview' || st === 'reject') {
            counts.total += 1
            counts[st] += 1
          }
        }
        return {
          ok: true,
          mode: 'execution_stats',
          scope: 'my_visible_batches_only',
          degradedFromAdmin: true,
          totals: {
            ...counts,
            processed: counts.hold + counts.interview + counts.reject,
            unprocessed: counts.pending,
            completionRate:
              counts.total > 0
                ? (counts.hold + counts.interview + counts.reject) / counts.total
                : null
          },
          totalRealMatched: Number(fallbackRaw.totalReal ?? counts.total),
          note: '全公司维度面试官统计需知遇管理员权限；已自动降级为您本人可见批次的筛选进度汇总。'
        }
      }
      throw err
    }
  }

  private async handleHrbpStats(input: ZhiyuQueryInput): Promise<Record<string, unknown>> {
    try {
      const raw = await this.zhiyuClient.callReadOnlySkillTool('screening_hrbp_statistics', {
        ...(input.range ? { range: input.range } : {}),
        ...(input.from ? { from: input.from } : {}),
        ...(input.to ? { to: input.to } : {}),
        ...(input.department?.trim() ? { department: input.department.trim() } : {}),
        ...(input.role?.trim() ? { role: input.role.trim() } : {}),
        ...(input.platform ? { platform: input.platform } : {})
      })
      return {
        ok: true,
        mode: 'hrbp_stats',
        scope: 'company_wide',
        degradedFromAdmin: false,
        period: raw.period ?? null,
        totals: raw.totals ?? null,
        departments: asArray(raw.departments).slice(0, 20),
        rows: asArray(raw.rows).slice(0, 25)
      }
    } catch (err) {
      if (
        err instanceof ZhiyuClientError &&
        (err.status === 403 || err.code === 'ZHIYU_PERMISSION_DENIED')
      ) {
        return {
          ok: true,
          mode: 'hrbp_stats',
          scope: 'admin_required',
          degradedFromAdmin: true,
          totals: null,
          rows: [],
          note: '全公司 HRBP 跟进确认统计需知遇管理员权限；您仍可通过批次/结果查询查看本人负责批次的候选人进展。'
        }
      }
      throw err
    }
  }
}

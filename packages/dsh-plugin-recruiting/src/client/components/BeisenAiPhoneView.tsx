import { useCallback, useEffect, useMemo, useState } from 'react'
import {
  AlertTriangle,
  CalendarCheck2,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  ExternalLink,
  Loader2,
  Lock,
  PhoneCall,
  PhoneMissed,
  PhoneOutgoing,
  Plus,
  RefreshCw,
  Search,
  ShieldAlert,
  ShieldCheck
} from 'lucide-react'
import type {
  BeisenPersonalWebStatus,
  BeisenPhoneAuditTrace,
  BeisenPhoneCallListItem,
  BeisenPhoneCounts,
  BeisenPhoneUiStatus,
  BeisenPhoneUpdateSsePayload
} from '../../shared/types.js'
import type { RecruitingApiClient } from '../types.js'
import { BeisenAiPhoneDrawer } from './BeisenAiPhoneDrawer.js'

export type BeisenPhoneStatusFilter = 'all' | 'calling' | 'connected' | 'unreached'

export function uiStatusLabel(status: BeisenPhoneUiStatus): string {
  switch (status) {
    case 'calling':
      return '拨打中'
    case 'connected':
      return '已接通'
    case 'unreached':
      return '未接通'
    case 'unknown':
      return '待核实'
    case 'failed':
      return '异常'
  }
}

export function uiStatusBadgeClass(status: BeisenPhoneUiStatus): string {
  switch (status) {
    case 'calling':
      return 'bg-accent-ai-soft text-accent-ai border border-accent-ai-border'
    case 'connected':
      return 'bg-status-success-bg text-status-success border border-status-success-border'
    case 'unreached':
      return 'bg-status-warning-bg text-status-warning border border-status-warning-border'
    case 'unknown':
      return 'bg-status-warning-bg text-status-warning border border-status-warning-border'
    case 'failed':
      return 'bg-status-danger-bg text-status-danger border border-status-danger-border'
  }
}

export function formatCallShortTime(iso: string | null | undefined): string {
  if (!iso) return ''
  const ms = Date.parse(iso)
  if (!Number.isFinite(ms)) return iso
  try {
    return new Intl.DateTimeFormat('zh-CN', {
      timeZone: 'Asia/Shanghai',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false
    }).format(new Date(ms))
  } catch {
    return iso.slice(5, 16).replace('T', ' ')
  }
}

export function buildLedgerRowExcerpt(item: BeisenPhoneCallListItem): string {
  if (item.uiStatus === 'calling') {
    return '后台只读轮询中 · 12s'
  }
  if (item.uiStatus === 'unknown') {
    return '提交中断 · 已锁死防重拨'
  }
  if (item.uiStatus === 'failed') {
    return '外呼异常 · 0 自动重试'
  }
  if (item.uiStatus === 'unreached') {
    return '未接通 · 0 自动重拨待跟进'
  }
  if (item.slotMismatch && item.selectedSlot) {
    return `⚠️ 时段待核实 · ${item.selectedSlot}`
  }
  if (item.selectedSlot) {
    return `已选 ${item.selectedSlot}`
  }
  if (item.shortConclusion) {
    return item.shortConclusion
  }
  return '已接通 · 点击刷新回读详情'
}

export function filterCallsByStatusAndQuery(
  items: readonly BeisenPhoneCallListItem[],
  statusFilter: BeisenPhoneStatusFilter,
  query: string
): BeisenPhoneCallListItem[] {
  const q = query.trim().toLowerCase()
  return items.filter((item) => {
    if (statusFilter === 'calling' && item.uiStatus !== 'calling') return false
    if (statusFilter === 'connected' && item.uiStatus !== 'connected') return false
    if (
      statusFilter === 'unreached' &&
      item.uiStatus !== 'unreached' &&
      item.uiStatus !== 'unknown' &&
      item.uiStatus !== 'failed'
    ) {
      return false
    }
    if (!q) return true
    const hay = [
      item.candidateName,
      item.jobTitle ?? '',
      item.applyId ?? '',
      item.selectedSlot ?? '',
      item.shortConclusion ?? ''
    ]
      .join(' ')
      .toLowerCase()
    return hay.includes(q)
  })
}

function shortApplyId(id: string | null | undefined): string {
  if (!id) return ''
  return id.length > 12 ? `${id.slice(0, 8)}…${id.slice(-4)}` : id
}

function readbackSourceLabel(source: string | null | undefined): string {
  if (source === 'history_cache') return '命中 GetTaskHistoryV2 历史缓存（0 写入）'
  if (source === 'view_result_prompt') return '单次幂等拉取回执（viewResultPrompt）'
  if (source === 'async_status_only') return 'AsyncTask 只读状态对账'
  return '尚未拉取回执'
}

export interface BeisenAiPhoneViewProps {
  apiClient: RecruitingApiClient
  personalWeb: BeisenPersonalWebStatus | null
  isActive: boolean
  latestPhoneEvent?: BeisenPhoneUpdateSsePayload | null
  onCountsChanged?: (counts: BeisenPhoneCounts) => void
  onOpenInBeisenWeb: (target: {
    candidateName: string
    applyId: string | null
    jobTitle: string | null
  }) => void
  /** Optional deterministic initial state for SSR/unit tests */
  initialCalls?: BeisenPhoneCallListItem[]
  initialCounts?: BeisenPhoneCounts
  initialWithinCallingWindow?: boolean
  initialCurrentAsiaShanghaiTime?: string
  initialSelectedCallId?: string | null
  initialDrawerOpen?: boolean
}

const EMPTY_COUNTS: BeisenPhoneCounts = {
  all: 0,
  calling: 0,
  connected: 0,
  unreached: 0,
  unknown: 0
}

export function BeisenAiPhoneView({
  apiClient,
  personalWeb,
  isActive,
  latestPhoneEvent = null,
  onCountsChanged,
  onOpenInBeisenWeb,
  initialCalls,
  initialCounts,
  initialWithinCallingWindow = true,
  initialCurrentAsiaShanghaiTime = '',
  initialSelectedCallId = null,
  initialDrawerOpen = false
}: BeisenAiPhoneViewProps) {
  const [calls, setCalls] = useState<BeisenPhoneCallListItem[]>(() => initialCalls ?? [])
  const [counts, setCounts] = useState<BeisenPhoneCounts>(() => initialCounts ?? EMPTY_COUNTS)
  const [withinCallingWindow, setWithinCallingWindow] = useState<boolean>(
    initialWithinCallingWindow
  )
  const [currentAsiaShanghaiTime, setCurrentAsiaShanghaiTime] = useState<string>(
    initialCurrentAsiaShanghaiTime
  )
  const [degradedReason, setDegradedReason] = useState<string | null>(null)
  const [loadingList, setLoadingList] = useState(false)
  const [listError, setListError] = useState<string | null>(null)

  const [statusFilter, setStatusFilter] = useState<BeisenPhoneStatusFilter>('all')
  const [searchQuery, setSearchQuery] = useState('')
  const [selectedId, setSelectedId] = useState<string | null>(
    () => initialSelectedCallId ?? initialCalls?.[0]?.id ?? null
  )

  const [detailAuditTrace, setDetailAuditTrace] = useState<BeisenPhoneAuditTrace | null>(null)
  const [auditExpanded, setAuditExpanded] = useState(false)
  const [expandedCitationIdx, setExpandedCitationIdx] = useState<number | null>(null)
  const [readbackLoading, setReadbackLoading] = useState(false)
  const [readbackNotice, setReadbackNotice] = useState<{
    kind: 'info' | 'warning' | 'error'
    text: string
  } | null>(null)
  const [drawerOpen, setDrawerOpen] = useState(initialDrawerOpen)

  const beisenOnline = personalWeb?.state === 'online' && personalWeb.verified === true

  const refreshCalls = useCallback(
    async (sync = true) => {
      if (!apiClient.listBeisenPhoneCalls) return
      setLoadingList(true)
      setListError(null)
      try {
        const res = await apiClient.listBeisenPhoneCalls({ sync, limit: 60 })
        setCalls(res.items)
        setCounts(res.counts)
        setWithinCallingWindow(res.withinCallingWindow)
        setCurrentAsiaShanghaiTime(res.currentAsiaShanghaiTime)
        setDegradedReason(res.degradedReason)
        onCountsChanged?.(res.counts)
        setSelectedId((prev) => {
          if (prev && res.items.some((i) => i.id === prev)) return prev
          return res.items[0]?.id ?? null
        })
      } catch (err) {
        setListError((err as Error)?.message || '加载北森 AI 电话台账失败')
      } finally {
        setLoadingList(false)
      }
    },
    [apiClient, onCountsChanged]
  )

  // Fetch ledger when AI Phone sub-view becomes active
  useEffect(() => {
    if (!isActive || initialCalls) return
    void refreshCalls(true)
  }, [isActive, initialCalls, refreshCalls])

  // Apply real-time SSE `beisen_phone_update` without flickering
  useEffect(() => {
    if (!latestPhoneEvent) return
    setCounts(latestPhoneEvent.counts)
    onCountsChanged?.(latestPhoneEvent.counts)
    setCalls((prev) => {
      const idx = prev.findIndex(
        (c) =>
          c.id === latestPhoneEvent.call.id ||
          (c.taskId && latestPhoneEvent.call.taskId && c.taskId === latestPhoneEvent.call.taskId)
      )
      if (idx === -1) {
        return [latestPhoneEvent.call, ...prev]
      }
      const next = [...prev]
      next[idx] = latestPhoneEvent.call
      return next
    })
  }, [latestPhoneEvent, onCountsChanged])

  const filteredCalls = useMemo(
    () => filterCallsByStatusAndQuery(calls, statusFilter, searchQuery),
    [calls, statusFilter, searchQuery]
  )

  const selectedCall = useMemo(() => {
    if (!selectedId) return filteredCalls[0] ?? calls[0] ?? null
    return calls.find((c) => c.id === selectedId) ?? filteredCalls[0] ?? null
  }, [calls, filteredCalls, selectedId])

  const selectedCallId = selectedCall?.id ?? null

  // Fetch detail audit trace when selectedCallId changes
  useEffect(() => {
    setExpandedCitationIdx(null)
    setReadbackNotice(null)
    if (!selectedCallId || !apiClient.getBeisenPhoneCallDetail) {
      setDetailAuditTrace(null)
      return
    }
    let cancelled = false
    void apiClient
      .getBeisenPhoneCallDetail(selectedCallId)
      .then((res) => {
        if (cancelled) return
        setDetailAuditTrace(res.auditTrace)
        setCalls((prev) => prev.map((c) => (c.id === res.item.id ? res.item : c)))
      })
      .catch(() => {
        if (!cancelled) setDetailAuditTrace(null)
      })
    return () => {
      cancelled = true
    }
  }, [selectedCallId, apiClient])

  const handleManualReadback = async () => {
    if (!selectedCall || !apiClient.readbackBeisenPhoneCall || readbackLoading) return
    setReadbackLoading(true)
    setReadbackNotice(null)
    try {
      const res = await apiClient.readbackBeisenPhoneCall(selectedCall.id, {
        allowFetchResult: true
      })
      setCalls((prev) => prev.map((c) => (c.id === res.item.id ? res.item : c)))
      if (res.slotMismatch) {
        setReadbackNotice({
          kind: 'warning',
          text: '回读完成：候选人选定时段与预检提供时段不一致，请 HR 核实后再确认面试！'
        })
      } else if (res.source === 'history_cache') {
        setReadbackNotice({
          kind: 'info',
          text: '命中 GetTaskHistoryV2 历史缓存 · 0 写入（0 重拨）'
        })
      } else {
        setReadbackNotice({
          kind: 'info',
          text: '已完成最新通话回执拉取并写入本地 0600 账本（0 重拨）'
        })
      }
      // Refresh audit trace
      const detail = await apiClient.getBeisenPhoneCallDetail?.(res.item.id).catch(() => null)
      if (detail) setDetailAuditTrace(detail.auditTrace)
    } catch (err) {
      setReadbackNotice({
        kind: 'error',
        text: (err as Error)?.message || '刷新回读失败'
      })
    } finally {
      setReadbackLoading(false)
    }
  }

  const unreachedAndUnknownCount = counts.unreached + counts.unknown
  const newCallDisabled = !withinCallingWindow || !beisenOnline
  const newCallDisabledReason = !withinCallingWindow
    ? '当前非外呼合规时段（仅 09:00–21:00 允许发起 AI 外呼）'
    : !beisenOnline
      ? '请先在北森网页完成登录并点击右上角「同步并校验登录态」'
      : '发起单人北森 AI 电话外呼（两段式 HITL 人工确认）'

  return (
    <div
      data-testid="beisen-ai-phone-view"
      className="flex h-full min-h-0 flex-col bg-bg-canvas text-text-primary"
    >
      {/* 44px Minimalist Compliance & KPI Status Bar */}
      <div
        data-testid="beisen-phone-status-bar"
        className="flex min-h-[44px] shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border-default bg-bg-subtle px-3.5 py-1.5"
      >
        <div className="flex flex-wrap items-center gap-2">
          {/* Calling Window Pill */}
          <span
            data-testid="beisen-phone-window-pill"
            className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-[11.5px] font-medium ${
              withinCallingWindow
                ? 'border border-status-success-border bg-status-success-bg text-status-success'
                : 'border border-status-warning-border bg-status-warning-bg text-status-warning'
            }`}
          >
            {withinCallingWindow ? (
              <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-status-success" />
            ) : (
              <Lock className="h-3 w-3" />
            )}
            <span>
              {withinCallingWindow ? '外呼时段内 · 09:00–21:00' : '非外呼时段 · 21:00–09:00 禁拨'}
            </span>
          </span>

          <span className="h-3.5 w-[1px] bg-border-default" />

          {/* Clickable KPI Filters */}
          <button
            type="button"
            data-testid="beisen-phone-kpi-calling"
            onClick={() => setStatusFilter((prev) => (prev === 'calling' ? 'all' : 'calling'))}
            className={`inline-flex items-center gap-1 rounded-md px-2 py-1 text-[11.5px] transition tabular-nums ${
              statusFilter === 'calling'
                ? 'bg-accent-ai-soft font-semibold text-accent-ai'
                : 'text-text-secondary hover:bg-bg-hover hover:text-text-primary'
            }`}
          >
            <span>进行中</span>
            <span className="font-semibold">{counts.calling}</span>
          </button>

          <button
            type="button"
            data-testid="beisen-phone-kpi-connected"
            onClick={() => setStatusFilter((prev) => (prev === 'connected' ? 'all' : 'connected'))}
            className={`inline-flex items-center gap-1 rounded-md px-2 py-1 text-[11.5px] transition tabular-nums ${
              statusFilter === 'connected'
                ? 'bg-status-success-bg font-semibold text-status-success'
                : 'text-text-secondary hover:bg-bg-hover hover:text-text-primary'
            }`}
          >
            <span>已接通</span>
            <span className="font-semibold">{counts.connected}</span>
          </button>

          <button
            type="button"
            data-testid="beisen-phone-kpi-unreached"
            onClick={() => setStatusFilter((prev) => (prev === 'unreached' ? 'all' : 'unreached'))}
            className={`inline-flex items-center gap-1 rounded-md px-2 py-1 text-[11.5px] transition tabular-nums ${
              statusFilter === 'unreached'
                ? 'bg-status-warning-bg font-semibold text-status-warning'
                : 'text-text-secondary hover:bg-bg-hover hover:text-text-primary'
            }`}
          >
            <span>未接通/待核实</span>
            <span className="font-semibold">{unreachedAndUnknownCount}</span>
          </button>
        </div>

        {/* Right Actions: Read-only Refresh + Primary CTA */}
        <div className="flex items-center gap-2">
          <button
            type="button"
            data-testid="beisen-phone-refresh-list-btn"
            disabled={loadingList}
            onClick={() => void refreshCalls(true)}
            title="纯只读刷新本地台账与北森 Mavens 历史状态（绝不重拨）"
            className="inline-flex h-[28px] items-center gap-1.5 rounded-md border border-border-default bg-bg-canvas px-2.5 text-[12px] font-medium text-text-secondary hover:bg-bg-hover hover:text-text-primary disabled:opacity-50"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loadingList ? 'animate-spin' : ''}`} />
            <span>刷新台账</span>
          </button>

          <button
            type="button"
            data-testid="beisen-phone-new-call-btn"
            disabled={newCallDisabled}
            title={newCallDisabledReason}
            onClick={() => setDrawerOpen(true)}
            className="inline-flex h-[28px] items-center gap-1 rounded-md bg-action-primary-bg px-3 text-[12px] font-medium text-action-primary-text hover:bg-action-primary-hover disabled:cursor-not-allowed disabled:opacity-45"
          >
            <Plus className="h-3.5 w-3.5" />
            <span>发起 AI 外呼</span>
          </button>
        </div>
      </div>

      {/* Degraded / Error Notice */}
      {(degradedReason || listError) && (
        <div
          data-testid="beisen-phone-degraded-banner"
          className="flex shrink-0 items-center justify-between gap-2 border-b border-status-warning-border bg-status-warning-bg px-3.5 py-1.5 text-[11.5px] text-status-warning"
        >
          <span className="flex items-center gap-1.5">
            <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
            <span>{listError || degradedReason}（当前已展示本地 0600 缓存台账）</span>
          </span>
        </div>
      )}

      {/* Main Split: 328px Left Ledger Rail + flex-1 Editorial Reading Stage */}
      <div className="flex min-h-0 flex-1 overflow-hidden">
        {/* Left 328px Ledger Rail */}
        <aside
          data-testid="beisen-phone-ledger-rail"
          className="flex w-[328px] shrink-0 flex-col border-r border-border-default bg-bg-subtle"
        >
          {/* Search + Single-Row 4-Status Filter */}
          <div className="space-y-2 border-b border-border-subtle p-3">
            <div className="relative">
              <Search className="pointer-events-none absolute top-2 left-2.5 h-3.5 w-3.5 text-text-muted" />
              <input
                type="text"
                data-testid="beisen-phone-ledger-search"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="筛选候选人姓名 / 职位"
                className="w-full rounded-md border border-border-default bg-bg-canvas py-1 pr-2.5 pl-8 text-[12px] text-text-primary placeholder:text-text-muted focus:border-accent-ai focus:outline-none"
              />
            </div>

            <div className="grid grid-cols-4 gap-1 rounded-md bg-bg-inset p-0.5 text-[11px]">
              {(
                [
                  { id: 'all', label: '全部' },
                  { id: 'calling', label: '进行中' },
                  { id: 'connected', label: '已接通' },
                  { id: 'unreached', label: '未接通' }
                ] as const
              ).map((tab) => (
                <button
                  key={tab.id}
                  type="button"
                  data-testid={`beisen-phone-filter-${tab.id}`}
                  onClick={() => setStatusFilter(tab.id)}
                  className={`rounded py-1 font-medium transition ${
                    statusFilter === tab.id
                      ? 'bg-bg-elevated text-text-primary shadow-2xs'
                      : 'text-text-secondary hover:text-text-primary'
                  }`}
                >
                  {tab.label}
                </button>
              ))}
            </div>
          </div>

          {/* 3-Line Scannable Ledger List */}
          <div className="min-h-0 flex-1 overflow-y-auto divide-y divide-border-subtle">
            {loadingList && calls.length === 0 ? (
              <div className="flex items-center justify-center gap-2 py-12 text-[12px] text-text-muted">
                <Loader2 className="h-4 w-4 animate-spin" />
                <span>正在同步外呼台账…</span>
              </div>
            ) : filteredCalls.length === 0 ? (
              <div
                data-testid="beisen-phone-ledger-empty"
                className="px-5 py-12 text-center text-[12px] text-text-muted"
              >
                <PhoneCall className="mx-auto mb-2 h-6 w-6 opacity-40" />
                <div>暂无符合条件的 AI 外呼记录</div>
                <div className="mt-1 text-[11px] opacity-80">
                  可点击右上角「+ 发起 AI 外呼」或由 @beisen 发起后自动入账
                </div>
              </div>
            ) : (
              filteredCalls.map((item) => {
                const isSelected = selectedCall?.id === item.id
                return (
                  <button
                    key={item.id}
                    type="button"
                    data-testid={`beisen-phone-call-row-${item.id}`}
                    onClick={() => setSelectedId(item.id)}
                    className={`w-full px-3.5 py-3 text-left transition ${
                      isSelected
                        ? 'bg-bg-row-selected'
                        : 'bg-transparent hover:bg-bg-hover'
                    }`}
                  >
                    {/* Line 1: Name + Masked Phone + Semantic Status Pill */}
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex min-w-0 items-baseline gap-1.5">
                        <span className="truncate text-[13.5px] font-semibold text-text-primary">
                          {item.candidateName}
                        </span>
                        {item.phoneMasked && (
                          <span className="shrink-0 font-mono text-[11px] text-text-muted tabular-nums">
                            {item.phoneMasked}
                          </span>
                        )}
                      </div>
                      <span
                        className={`inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-[10.5px] font-medium ${uiStatusBadgeClass(
                          item.uiStatus
                        )}`}
                      >
                        {item.uiStatus === 'calling' && (
                          <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-accent-ai" />
                        )}
                        {uiStatusLabel(item.uiStatus)}
                      </span>
                    </div>

                    {/* Line 2: Job Title + Scenario Badge */}
                    <div className="mt-1 flex items-center justify-between gap-2 text-[11.5px] text-text-secondary">
                      <span className="truncate">{item.jobTitle || '北森在档申请'}</span>
                      <span className="shrink-0 rounded bg-bg-inset px-1.5 py-0.5 text-[10px] text-text-muted">
                        {item.scenarioLabel}
                      </span>
                    </div>

                    {/* Line 3: 1-Line Conclusion Excerpt + Call Time */}
                    <div className="mt-1.5 flex items-center justify-between gap-3 text-[11.5px]">
                      <span
                        className={`truncate ${
                          item.slotMismatch
                            ? 'font-medium text-status-warning'
                            : item.uiStatus === 'connected'
                              ? 'text-text-primary'
                              : 'text-text-muted'
                        }`}
                      >
                        {buildLedgerRowExcerpt(item)}
                      </span>
                      <span className="shrink-0 text-[10.5px] text-text-muted tabular-nums">
                        {formatCallShortTime(item.calledAt)}
                      </span>
                    </div>
                  </button>
                )
              })
            )}
          </div>
        </aside>

        {/* Right flex-1 Editorial Reading Stage */}
        <main
          data-testid="beisen-phone-detail-stage"
          className="min-w-0 flex-1 overflow-y-auto bg-bg-canvas"
        >
          {!selectedCall ? (
            <div className="flex h-full flex-col items-center justify-center p-8 text-center text-text-muted">
              <PhoneOutgoing className="mb-3 h-8 w-8 opacity-35" />
              <div className="text-[14px] font-medium text-text-secondary">
                选择左侧外呼记录查看完整 AI 通话摘要
              </div>
              <p className="mt-1.5 max-w-md text-[12px] leading-relaxed">
                每通 AI 电话发起后宿主机每 12 秒纯只读轮询（绝不重拨），挂断后自动回读结构化摘要并推送到 @beisen 对话。
              </p>
            </div>
          ) : (
            <div className="mx-auto max-w-[780px] space-y-5 px-7 py-6">
              {/* Identity Header + ONLY 2 High-Frequency Actions */}
              <header
                data-testid="beisen-phone-detail-header"
                className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2.5 border-b border-border-subtle pb-4"
              >
                <div className="min-w-0 flex-1 space-y-1.5">
                  <div className="flex flex-wrap items-center gap-2.5">
                    <h2 className="text-[20px] font-semibold tracking-tight text-text-primary">
                      {selectedCall.candidateName}
                    </h2>
                    {selectedCall.phoneMasked && (
                      <span className="font-mono text-[12.5px] text-text-muted tabular-nums">
                        {selectedCall.phoneMasked}
                      </span>
                    )}
                    <span
                      className={`inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-[11px] font-medium ${uiStatusBadgeClass(
                        selectedCall.uiStatus
                      )}`}
                    >
                      {selectedCall.uiStatus === 'calling' && (
                        <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-accent-ai" />
                      )}
                      {uiStatusLabel(selectedCall.uiStatus)}
                    </span>
                  </div>

                  <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[12px] text-text-secondary">
                    <span className="font-medium text-text-secondary">
                      {selectedCall.jobTitle || '北森在档申请'}
                    </span>
                    <span className="rounded bg-bg-inset px-1.5 py-0.5 text-[11px]">
                      {selectedCall.scenarioLabel}
                    </span>
                    {selectedCall.applyId && (
                      <span className="font-mono text-[11px] text-text-muted">
                        applyId {shortApplyId(selectedCall.applyId)}
                      </span>
                    )}
                    <span className="inline-flex items-center gap-1 text-text-muted tabular-nums">
                      <Clock className="h-3 w-3" />
                      {formatCallShortTime(selectedCall.calledAt)}
                      {selectedCall.uiStatus !== 'calling' && selectedCall.durationLabel
                        ? ` · 时长 ${selectedCall.durationLabel}`
                        : ''}
                    </span>
                  </div>
                </div>

                {/* STRICTLY 2 Buttons in Detail Header */}
                <div className="flex shrink-0 items-center gap-2">
                  <button
                    type="button"
                    data-testid="beisen-phone-readback-btn"
                    disabled={readbackLoading}
                    onClick={() => void handleManualReadback()}
                    title="纯只读刷新回读北森通话结果（优先命中 GetTaskHistoryV2 缓存，0 重拨）"
                    className="inline-flex h-[32px] items-center gap-1.5 rounded-md border border-border-default bg-bg-elevated px-3 text-[12px] font-medium text-text-primary hover:bg-bg-hover disabled:opacity-50"
                  >
                    <RefreshCw className={`h-3.5 w-3.5 ${readbackLoading ? 'animate-spin' : ''}`} />
                    <span>刷新回读</span>
                  </button>

                  <button
                    type="button"
                    data-testid="beisen-phone-open-beisen-btn"
                    onClick={() =>
                      onOpenInBeisenWeb({
                        candidateName: selectedCall.candidateName,
                        applyId: selectedCall.applyId,
                        jobTitle: selectedCall.jobTitle
                      })
                    }
                    className="inline-flex h-[32px] items-center gap-1.5 rounded-md border border-border-default bg-bg-elevated px-3 text-[12px] font-medium text-text-secondary hover:bg-bg-hover hover:text-text-primary"
                  >
                    <ExternalLink className="h-3.5 w-3.5" />
                    <span>去北森看档案</span>
                  </button>
                </div>
              </header>

              {/* Readback Toast Feedback */}
              {readbackNotice && (
                <div
                  data-testid="beisen-phone-readback-notice"
                  className={`flex items-center justify-between gap-2 rounded-lg border px-3.5 py-2 text-[12px] ${
                    readbackNotice.kind === 'error'
                      ? 'border-status-danger-border bg-status-danger-bg text-status-danger'
                      : readbackNotice.kind === 'warning'
                        ? 'border-status-warning-border bg-status-warning-bg text-status-warning'
                        : 'border-accent-ai-border bg-accent-ai-soft text-accent-ai'
                  }`}
                >
                  <span>{readbackNotice.text}</span>
                  <button
                    type="button"
                    onClick={() => setReadbackNotice(null)}
                    className="text-[11px] underline"
                  >
                    收起
                  </button>
                </div>
              )}

              {/* State-Tailored Core Conclusion Card */}
              <section data-testid="beisen-phone-conclusion-card">
                {selectedCall.uiStatus === 'calling' && (
                  <div className="flex items-start gap-3 rounded-xl border border-accent-ai-border bg-accent-ai-soft p-4">
                    <span className="mt-1 h-2.5 w-2.5 shrink-0 animate-pulse rounded-full bg-accent-ai" />
                    <div className="space-y-1">
                      <div className="text-[13.5px] font-semibold text-accent-ai">
                        AIRecruiter 外呼进行中 · 后台每 12 秒纯只读轮询 AsyncTask（绝不重拨）
                      </div>
                      <p className="text-[12.5px] leading-relaxed text-text-secondary">
                        通话结束后宿主机将自动回读结构化摘要并推送到 @beisen 对话；通话完成前不展示虚构时长或摘要。
                      </p>
                    </div>
                  </div>
                )}

                {selectedCall.uiStatus === 'unknown' && (
                  <div className="flex items-start gap-3 rounded-xl border border-status-warning-border bg-status-warning-bg p-4 text-status-warning">
                    <ShieldAlert className="mt-0.5 h-5 w-5 shrink-0" />
                    <div className="space-y-1">
                      <div className="text-[13.5px] font-semibold">
                        状态待核实（outcome_unknown）· 已锁死防重拨
                      </div>
                      <p className="text-[12.5px] leading-relaxed opacity-95">
                        写入 0600 幂等账本后遭遇网络或 SSE 中断，系统已禁止针对该候选人再次发起外呼。请点击右上角「刷新回读」执行纯只读对账。
                      </p>
                    </div>
                  </div>
                )}

                {selectedCall.uiStatus === 'unreached' && (
                  <div className="flex items-start gap-3 rounded-xl border border-status-warning-border bg-status-warning-bg p-4 text-status-warning">
                    <PhoneMissed className="mt-0.5 h-5 w-5 shrink-0" />
                    <div className="space-y-1">
                      <div className="text-[13.5px] font-semibold">
                        候选人未接通 · 0 自动重拨保障
                      </div>
                      <p className="text-[12.5px] leading-relaxed opacity-95">
                        系统严格遵守单次外呼红线，绝不自动重拨。如需换时段再次联系，请由 HR 人工确认后再重新发起。
                      </p>
                    </div>
                  </div>
                )}

                {selectedCall.uiStatus === 'failed' && (
                  <div className="flex items-start gap-3 rounded-xl border border-status-danger-border bg-status-danger-bg p-4 text-status-danger">
                    <AlertTriangle className="mt-0.5 h-5 w-5 shrink-0" />
                    <div className="space-y-1">
                      <div className="text-[13.5px] font-semibold">外呼异常结束（0 自动重试）</div>
                      <p className="text-[12.5px] leading-relaxed opacity-95">
                        请展开下方审计轨迹核查回执状态，或前往北森确认候选人档案与模板状态。
                      </p>
                    </div>
                  </div>
                )}

                {selectedCall.uiStatus === 'connected' && (
                  <div
                    className={`rounded-xl border p-4 ${
                      selectedCall.slotMismatch
                        ? 'border-status-warning-border bg-status-warning-bg'
                        : 'border-status-success-border bg-status-success-bg'
                    }`}
                  >
                    <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
                      <div
                        className={`flex items-center gap-2 text-[13.5px] font-semibold ${
                          selectedCall.slotMismatch ? 'text-status-warning' : 'text-status-success'
                        }`}
                      >
                        {selectedCall.slotMismatch ? (
                          <AlertTriangle className="h-4 w-4 shrink-0" />
                        ) : (
                          <CalendarCheck2 className="h-4 w-4 shrink-0" />
                        )}
                        <span>
                          {selectedCall.slotMismatch
                            ? '回读面试时段与预检提供时段不一致 · 请 HR 核实'
                            : selectedCall.scenario === 'self_reservation_call'
                              ? '已接通 · 面试预约结果'
                              : '已接通 · 人才激活意向结果'}
                        </span>
                      </div>

                      {selectedCall.pushedToBeisenAt && (
                        <span
                          data-testid="beisen-phone-notified-badge"
                          className="inline-flex shrink-0 items-center gap-1 rounded-full bg-bg-canvas/80 px-2.5 py-0.5 text-[11px] font-medium text-status-success"
                        >
                          <CheckCircle2 className="h-3 w-3" />
                          已自动回读并推送至 @beisen
                        </span>
                      )}
                    </div>

                    <div
                      className={`mt-3.5 grid grid-cols-1 gap-3 ${
                        selectedCall.scenario === 'self_reservation_call'
                          ? 'sm:grid-cols-[1.5fr_0.8fr_1.1fr]'
                          : 'sm:grid-cols-3'
                      }`}
                    >
                      {selectedCall.scenario === 'self_reservation_call' ? (
                        <>
                          <div>
                            <div className="text-[11px] text-text-muted">候选人选定时段</div>
                            <div className="mt-1 whitespace-nowrap text-[13px] font-semibold text-text-primary tabular-nums">
                              {selectedCall.selectedSlot || '详见下方 AI 通话摘要'}
                            </div>
                          </div>
                          <div>
                            <div className="text-[11px] text-text-muted">面试官</div>
                            <div className="mt-0.5 text-[13px] font-medium text-text-primary">
                              {selectedCall.interviewerName || '北森默认面试官'}
                            </div>
                          </div>
                          <div>
                            <div className="text-[11px] text-text-muted">时段一致性核验</div>
                            <div
                              data-testid="beisen-phone-slot-verification"
                              className={`mt-0.5 text-[12.5px] font-medium ${
                                selectedCall.slotMismatch
                                  ? 'text-status-warning'
                                  : 'text-status-success'
                              }`}
                            >
                              {selectedCall.slotMismatch
                                ? '⚠️ 待 HR 核实（未匹配预检选项）'
                                : selectedCall.slotVerification?.status === 'matched'
                                  ? '已核对与预检时段一致'
                                  : '以回读原文为准'}
                            </div>
                          </div>
                        </>
                      ) : (
                        <>
                          <div>
                            <div className="text-[11px] text-text-muted">外呼模板</div>
                            <div className="mt-0.5 text-[13px] font-semibold text-text-primary">
                              {selectedCall.templateName || '租户意向收集模板'}
                            </div>
                          </div>
                          <div>
                            <div className="text-[11px] text-text-muted">通话时长</div>
                            <div className="mt-0.5 text-[13px] font-medium text-text-primary tabular-nums">
                              {selectedCall.durationLabel || '已记录'}
                            </div>
                          </div>
                          <div>
                            <div className="text-[11px] text-text-muted">自动回读状态</div>
                            <div className="mt-0.5 text-[12.5px] font-medium text-status-success">
                              {selectedCall.readbackSource
                                ? '已完成回读留痕'
                                : '可点击右上角刷新回读'}
                            </div>
                          </div>
                        </>
                      )}
                    </div>

                    {selectedCall.slotMismatch &&
                      selectedCall.slotVerification?.offeredSlots &&
                      selectedCall.slotVerification.offeredSlots.length > 0 && (
                        <div className="mt-2.5 rounded-md border border-status-warning-border/60 bg-bg-canvas/70 px-3 py-2 text-[11.5px] text-text-secondary">
                          预检提供时段：
                          <span className="font-mono tabular-nums">
                            {selectedCall.slotVerification.offeredSlots
                              .map((s) => `${s.startTime} ~ ${s.endTime.slice(11)}`)
                              .join('、')}
                          </span>
                        </div>
                      )}
                  </div>
                )}
              </section>

              {/* Main Editorial Reading Stage: Full AI Call Summary */}
              <section
                data-testid="beisen-phone-summary-section"
                className="space-y-3 rounded-xl border border-border-default bg-bg-elevated p-5"
              >
                <div className="flex items-center justify-between border-b border-border-subtle pb-2.5">
                  <h3 className="text-[13.5px] font-semibold text-text-primary">
                    AI 通话结构化摘要
                  </h3>
                  {selectedCall.readbackSource && (
                    <span className="text-[11px] text-text-muted">
                      {readbackSourceLabel(selectedCall.readbackSource)}
                    </span>
                  )}
                </div>

                {selectedCall.summaryText ? (
                  <div
                    data-testid="beisen-phone-summary-body"
                    className="space-y-3 text-[14.5px] leading-[1.78] text-text-primary whitespace-pre-wrap"
                  >
                    {selectedCall.summaryText}
                  </div>
                ) : (
                  <div className="py-6 text-center text-[13px] text-text-muted">
                    {selectedCall.uiStatus === 'calling'
                      ? '外呼尚在进行中，挂断后将自动回读完整 AI 通话摘要。'
                      : '暂未拉取到通话摘要正文，可点击右上角「刷新回读」纯只读拉取北森回执。'}
                  </div>
                )}

                {/* Conditional Citations: ONLY rendered when real citations exist (ZERO fabricated [1]) */}
                {selectedCall.citations.length > 0 && (
                  <div
                    data-testid="beisen-phone-citations-block"
                    className="mt-3 space-y-2 border-t border-border-subtle pt-3"
                  >
                    <div className="flex flex-wrap items-center gap-1.5 text-[11.5px] text-text-secondary">
                      <span>对话溯源引文：</span>
                      {selectedCall.citations.map((c) => {
                        const expanded = expandedCitationIdx === c.id
                        return (
                          <button
                            key={c.id}
                            type="button"
                            data-testid={`beisen-phone-citation-btn-${c.id}`}
                            onClick={() =>
                              setExpandedCitationIdx((prev) => (prev === c.id ? null : c.id))
                            }
                            className={`rounded px-1.5 py-0.5 font-mono text-[11px] transition ${
                              expanded
                                ? 'bg-accent-ai text-white'
                                : 'bg-accent-ai-soft text-accent-ai hover:bg-accent-ai-border'
                            }`}
                          >
                            [{c.id}]
                          </button>
                        )
                      })}
                    </div>

                    {expandedCitationIdx !== null && (
                      <div
                        data-testid="beisen-phone-citation-excerpt"
                        className="rounded-lg border border-accent-ai-border bg-accent-ai-soft px-3.5 py-2.5 text-[12.5px] leading-relaxed text-text-primary"
                      >
                        {
                          selectedCall.citations.find((c) => c.id === expandedCitationIdx)
                            ?.quote
                        }
                      </div>
                    )}
                  </div>
                )}
              </section>

              {/* Collapsible Read-Only Audit Trace (Collapsed by Default) */}
              <section
                data-testid="beisen-phone-audit-trace"
                className="rounded-xl border border-border-subtle bg-bg-subtle"
              >
                <button
                  type="button"
                  data-testid="beisen-phone-audit-toggle"
                  onClick={() => setAuditExpanded((prev) => !prev)}
                  className="flex w-full items-center justify-between px-4 py-2.5 text-[12px] font-medium text-text-secondary hover:text-text-primary"
                >
                  <span className="flex items-center gap-1.5">
                    <ShieldCheck className="h-3.5 w-3.5 text-text-muted" />
                    <span>只读审计与防重轨迹（累计拨打：严格 1 次 · 0 重试）</span>
                  </span>
                  {auditExpanded ? (
                    <ChevronDown className="h-4 w-4 text-text-muted" />
                  ) : (
                    <ChevronRight className="h-4 w-4 text-text-muted" />
                  )}
                </button>

                {auditExpanded && (
                  <dl
                    data-testid="beisen-phone-audit-body"
                    className="grid grid-cols-1 gap-x-6 gap-y-2 border-t border-border-subtle px-4 py-3 text-[11.5px] sm:grid-cols-2"
                  >
                    <div>
                      <dt className="text-text-muted">operationId（0600 幂等锁）</dt>
                      <dd className="mt-0.5 font-mono text-text-primary">
                        {detailAuditTrace?.operationId || selectedCall.operationId || '历史外呼记录'}
                      </dd>
                    </div>
                    <div>
                      <dt className="text-text-muted">Mavens TaskId</dt>
                      <dd className="mt-0.5 font-mono text-text-primary">
                        {detailAuditTrace?.taskId || selectedCall.taskId || '—'}
                      </dd>
                    </div>
                    <div>
                      <dt className="text-text-muted">AsyncTaskId</dt>
                      <dd className="mt-0.5 font-mono text-text-primary">
                        {detailAuditTrace?.asyncTaskId || selectedCall.asyncTaskId || '—'}
                      </dd>
                    </div>
                    <div>
                      <dt className="text-text-muted">回读来源</dt>
                      <dd className="mt-0.5 text-text-primary">
                        {readbackSourceLabel(selectedCall.readbackSource)}
                      </dd>
                    </div>
                    <div>
                      <dt className="text-text-muted">@beisen 自动推送回执</dt>
                      <dd className="mt-0.5 text-text-primary tabular-nums">
                        {detailAuditTrace?.notifiedAt || selectedCall.pushedToBeisenAt
                          ? `${formatCallShortTime(
                              detailAuditTrace?.notifiedAt ?? selectedCall.pushedToBeisenAt
                            )}（${detailAuditTrace?.notifiedChannel || 'beisen'}）`
                          : '尚未推送'}
                      </dd>
                    </div>
                    <div>
                      <dt className="text-text-muted">累计拨打次数与重拨护栏</dt>
                      <dd className="mt-0.5 font-medium text-status-success">
                        严格 {selectedCall.totalDials} 次（0 自动重试 / 0 重拨）
                      </dd>
                    </div>
                  </dl>
                )}
              </section>
            </div>
          )}
        </main>
      </div>

      {/* 480px Two-Stage HITL Slide-Over Drawer */}
      <BeisenAiPhoneDrawer
        open={drawerOpen}
        apiClient={apiClient}
        withinCallingWindow={withinCallingWindow}
        currentAsiaShanghaiTime={currentAsiaShanghaiTime}
        beisenOnline={beisenOnline}
        onClose={() => setDrawerOpen(false)}
        onCallInitiated={(res) => {
          void refreshCalls(true)
          if (res.operationId) {
            setSelectedId(res.operationId)
          } else if (res.taskId) {
            setSelectedId(`mavens:${res.taskId}`)
          }
        }}
        onJumpToExistingCall={(existing) => {
          setStatusFilter('all')
          setSearchQuery('')
          setSelectedId(existing.id || existing.operationId || (existing.taskId ? `mavens:${existing.taskId}` : null))
          void refreshCalls(true)
        }}
      />
    </div>
  )
}

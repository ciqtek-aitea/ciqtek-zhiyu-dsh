import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import {
  BeisenAiPhoneDrawer,
  formatCountdownMmSs,
  isBareCnMobileInput
} from '../src/client/components/BeisenAiPhoneDrawer.js'
import {
  BeisenAiPhoneView,
  buildLedgerRowExcerpt,
  filterCallsByStatusAndQuery,
  uiStatusLabel
} from '../src/client/components/BeisenAiPhoneView.js'
import { BeisenBrowserTab } from '../src/client/components/BeisenBrowserTab.js'
import type { RecruitingApiClient } from '../src/client/types.js'
import type {
  BeisenPersonalWebStatus,
  BeisenPhoneCallActionResponse,
  BeisenPhoneCallListItem
} from '../src/shared/types.js'

const DUMMY_API = {
  getHealth: async () => ({ checkedAt: '', allPassed: true, items: [] }),
  getChannels: async () => ({ descriptors: [], statuses: [] }),
  syncChannelSnapshot: async () => ({}) as never,
  switchChannelMode: async () => ({}) as never,
  getZhiyuAuth: async () => ({}) as never,
  startZhiyuDeviceAuth: async () => ({}) as never,
  pollZhiyuDeviceAuth: async () => ({}) as never,
  logoutZhiyu: async () => ({ revoked: true }),
  searchZhiyuReviewers: async () => [],
  listRounds: async () => [],
  getRound: async () => ({}) as never,
  updateCandidate: async () => ({}) as never,
  pushZhiyuBatch: async () => ({}) as never,
  reconcileZhiyuTransaction: async () => ({}) as never
} satisfies RecruitingApiClient

const ONLINE_STATUS: BeisenPersonalWebStatus = {
  state: 'online',
  verified: true,
  busy: false,
  tenantId: 616719,
  operatorUserId: 642161230,
  operatorName: '朱鹏',
  cookieCount: 8,
  lastSyncedAt: '2026-12-16T06:00:00.000Z',
  lastVerifiedAt: '2026-12-16T06:00:00.000Z',
  errorCode: null,
  remediation: null
}

function makeCallItem(overrides: Partial<BeisenPhoneCallListItem> = {}): BeisenPhoneCallListItem {
  return {
    id: 'op_ui_test_1',
    operationId: 'op_ui_test_1',
    taskId: '33333333-aaaa-4bbb-8ccc-333333333333',
    conversationId: '44444444-aaaa-4bbb-8ccc-444444444444',
    asyncTaskId: '55555555-aaaa-4bbb-8ccc-555555555555',
    applyId: '11111111-aaaa-4bbb-8ccc-111111111111',
    candidateName: '张静怡',
    phoneMasked: '157****2171',
    jobId: 'job-001',
    jobTitle: '高级前端工程师',
    scenario: 'self_reservation_call',
    scenarioLabel: '自助约面',
    templateId: null,
    templateName: null,
    interviewerName: '朱鹏',
    interviewerUserId: 642161230,
    interviewWayLabel: '视频面试',
    uiStatus: 'connected',
    logicalStatus: 'CompletedUnread',
    ledgerStatus: 'initiated',
    pollerState: 'settled',
    calledAt: '2026-12-16T06:30:00.000Z',
    endedAt: '2026-12-16T06:32:00.000Z',
    durationLabel: '1分42秒',
    shortConclusion: '已选 12/18(周五) 14:30',
    selectedSlot: '2026年12月18日（周五）14:30-15:30',
    slotMismatch: false,
    slotVerification: {
      status: 'matched',
      selectedSlotRaw: '2026年12月18日（周五）14:30-15:30',
      matchedSlot: { startTime: '2026-12-18 14:30', endTime: '2026-12-18 15:30' },
      offeredSlots: [{ startTime: '2026-12-18 14:30', endTime: '2026-12-18 15:30' }],
      reason: null
    },
    intentionLevel: null,
    summaryText: '候选人明确表示对岗位很感兴趣，已确认周五下午两点半参加视频面试。',
    rawAssistantText: null,
    citations: [],
    readbackSource: 'history_cache',
    cacheHit: true,
    pushedToBeisenAt: '2026-12-16T06:32:05.000Z',
    retryAllowed: false,
    totalDials: 1,
    errorCode: null,
    errorMessage: null,
    ...overrides
  }
}

describe('Item #347: Desktop React Dual-View UI (BeisenBrowserTab + BeisenAiPhoneView + BeisenAiPhoneDrawer)', () => {
  it('renders BeisenBrowserTab dual-view switch with Electron-safe keep-alive and dynamic nav hiding', () => {
    const webHtml = renderToStaticMarkup(
      createElement(BeisenBrowserTab, {
        apiClient: DUMMY_API,
        initialStatus: ONLINE_STATUS,
        initialSubView: 'web',
        initialPhoneCallingCount: 2,
        initialWebCandidateHint: {
          candidateName: '张静怡',
          applyId: '11111111-aaaa-4bbb-8ccc-111111111111',
          jobTitle: '高级前端工程师（量子测控）'
        }
      })
    )
    expect(webHtml).toContain('data-testid="beisen-subview-switch"')
    expect(webHtml).toContain('data-testid="beisen-phone-calling-badge"')
    expect(webHtml).toContain('data-testid="beisen-home-btn"')
    expect(webHtml).toContain('max-w-[160px]')
    expect(webHtml).toContain('data-testid="beisen-web-candidate-banner"')
    expect(webHtml).toContain('张静怡 · 高级前端工程师（量子测控）')
    expect(webHtml).toContain('data-testid="beisen-web-copy-applyid-btn"')
    expect(webHtml).toContain('data-testid="beisen-web-back-phone-btn"')
    expect(webHtml).toContain('返回 AI 电话')
    expect(webHtml).toContain('visibility:visible')
    expect(webHtml).not.toContain('data-testid="beisen-phone-pane-layer"')

    const phoneHtml = renderToStaticMarkup(
      createElement(BeisenBrowserTab, {
        apiClient: DUMMY_API,
        initialStatus: ONLINE_STATUS,
        initialSubView: 'phone',
        initialPhoneCallingCount: 2
      })
    )
    // Webview stays mounted via visibility:hidden (NEVER display:none)
    expect(phoneHtml).toContain('data-testid="beisen-webview-keepalive-layer"')
    expect(phoneHtml).toContain('visibility:hidden')
    expect(phoneHtml).not.toContain('display:none')
    expect(phoneHtml).toContain('data-testid="beisen-phone-pane-layer"')
    // Webview-only nav hidden; sync & relogin stay visible
    expect(phoneHtml).not.toContain('data-testid="beisen-home-btn"')
    expect(phoneHtml).toContain('data-testid="beisen-sync-status"')
    expect(phoneHtml).toContain('data-testid="beisen-sync-verify-btn"')
    expect(phoneHtml).toContain('data-testid="beisen-relogin-btn"')
  })

  it('renders BeisenAiPhoneView Quiet Voice Ledger states: connected, slotMismatch, calling, unknown, conditional citations & 09-21 lock', () => {
    const connectedWithCitations = makeCallItem({
      id: 'op_c1',
      citations: [{ id: 1, source: '通话记录', quote: '我周五下午两点半比较方便参加视频面试。' }]
    })
    const mismatchCall = makeCallItem({
      id: 'op_c2',
      candidateName: '李明哲',
      slotMismatch: true,
      selectedSlot: '2026年12月20日（周日）10:00-11:00',
      slotVerification: {
        status: 'mismatch',
        selectedSlotRaw: '2026年12月20日（周日）10:00-11:00',
        matchedSlot: null,
        offeredSlots: [{ startTime: '2026-12-18 14:30', endTime: '2026-12-18 15:30' }],
        reason: '时段不在预检列表中'
      },
      citations: []
    })
    const callingItem = makeCallItem({
      id: 'op_c3',
      candidateName: '赵雨晴',
      uiStatus: 'calling',
      durationLabel: null,
      selectedSlot: null,
      summaryText: null,
      pushedToBeisenAt: null
    })
    const unknownItem = makeCallItem({
      id: 'op_c4',
      candidateName: '陈思远',
      uiStatus: 'unknown',
      summaryText: null,
      pushedToBeisenAt: null
    })

    // 1. Connected with real citation -> renders [1], 2 header buttons, notified badge
    const html1 = renderToStaticMarkup(
      createElement(BeisenAiPhoneView, {
        apiClient: DUMMY_API,
        personalWeb: ONLINE_STATUS,
        isActive: true,
        onOpenInBeisenWeb: () => undefined,
        initialCalls: [connectedWithCitations, callingItem],
        initialCounts: { all: 2, calling: 1, connected: 1, unreached: 0, unknown: 0 },
        initialWithinCallingWindow: true,
        initialSelectedCallId: 'op_c1'
      })
    )
    expect(html1).toContain('外呼时段内 · 09:00–21:00')
    expect(html1).toContain('data-testid="beisen-phone-readback-btn"')
    expect(html1).toContain('data-testid="beisen-phone-open-beisen-btn"')
    expect(html1).toContain('data-testid="beisen-phone-notified-badge"')
    expect(html1).toContain('data-testid="beisen-phone-citations-block"')
    expect(html1).toContain('[1]')
    expect(html1).toContain('157****2171')
    expect(html1).toContain('sm:grid-cols-[1.5fr_0.8fr_1.1fr]')
    expect(html1).toContain('whitespace-nowrap')

    // 2. slotMismatch + empty citations + outside calling window -> amber warning, NO [1], disabled CTA
    const html2 = renderToStaticMarkup(
      createElement(BeisenAiPhoneView, {
        apiClient: DUMMY_API,
        personalWeb: ONLINE_STATUS,
        isActive: true,
        onOpenInBeisenWeb: () => undefined,
        initialCalls: [mismatchCall],
        initialCounts: { all: 1, calling: 0, connected: 1, unreached: 0, unknown: 0 },
        initialWithinCallingWindow: false,
        initialSelectedCallId: 'op_c2'
      })
    )
    expect(html2).toContain('非外呼时段 · 21:00–09:00 禁拨')
    expect(html2).toContain('回读面试时段与预检提供时段不一致')
    expect(html2).not.toContain('data-testid="beisen-phone-citations-block"')

    // 3. calling state -> pulsing 12s poll banner, zero fake duration
    const html3 = renderToStaticMarkup(
      createElement(BeisenAiPhoneView, {
        apiClient: DUMMY_API,
        personalWeb: ONLINE_STATUS,
        isActive: true,
        onOpenInBeisenWeb: () => undefined,
        initialCalls: [callingItem],
        initialCounts: { all: 1, calling: 1, connected: 0, unreached: 0, unknown: 0 },
        initialSelectedCallId: 'op_c3'
      })
    )
    expect(html3).toContain('后台每 12 秒纯只读轮询')

    // 4. outcome_unknown state -> lock warning
    const html4 = renderToStaticMarkup(
      createElement(BeisenAiPhoneView, {
        apiClient: DUMMY_API,
        personalWeb: ONLINE_STATUS,
        isActive: true,
        onOpenInBeisenWeb: () => undefined,
        initialCalls: [unknownItem],
        initialCounts: { all: 1, calling: 0, connected: 0, unreached: 0, unknown: 1 },
        initialSelectedCallId: 'op_c4'
      })
    )
    expect(html4).toContain('outcome_unknown')
    expect(html4).toContain('已锁死防重拨')

    // Pure filter & helper assertions
    expect(uiStatusLabel('calling')).toBe('拨打中')
    expect(buildLedgerRowExcerpt(callingItem)).toContain('12s')
    expect(filterCallsByStatusAndQuery([connectedWithCitations, callingItem, unknownItem], 'unreached', '')).toHaveLength(1)
  })

  it('renders BeisenAiPhoneDrawer Step 1 active-call lock & Step 2 confirmation card + Mavens ask_user_question amber passthrough', () => {
    expect(isBareCnMobileInput('15712342171')).toBe(true)
    expect(isBareCnMobileInput('157-1234-2171')).toBe(true)
    expect(isBareCnMobileInput('张静怡')).toBe(false)
    expect(formatCountdownMmSs(300_000)).toBe('05:00')
    expect(formatCountdownMmSs(0)).toBe('00:00')

    // Step 1 with selected applicant having an active call -> blocks & offers jump button
    const step1Html = renderToStaticMarkup(
      createElement(BeisenAiPhoneDrawer, {
        open: true,
        apiClient: DUMMY_API,
        withinCallingWindow: true,
        beisenOnline: true,
        onClose: () => undefined,
        onCallInitiated: () => undefined,
        onJumpToExistingCall: () => undefined,
        initialStep: 1,
        initialApplicant: {
          applyId: '11111111-aaaa-4bbb-8ccc-111111111111',
          applicantId: 'app-1',
          candidateCode: 'C00264426',
          candidateName: '张静怡',
          phoneMasked: '157****2171',
          jobId: 'job-1',
          jobCode: null,
          jobTitle: '高级前端工程师',
          stageName: '初筛通过',
          activeCall: {
            id: 'op_active_1',
            operationId: 'op_active_1',
            taskId: '33333333-aaaa-4bbb-8ccc-333333333333',
            asyncTaskId: null,
            status: 'initiated',
            calledAt: '2026-12-16T06:00:00.000Z'
          }
        }
      })
    )
    expect(step1Html).toContain('单次严格 1 人 · 仅限北森在档 applyId')
    expect(step1Html).toContain('data-testid="beisen-phone-active-call-block"')
    expect(step1Html).toContain('data-testid="beisen-phone-jump-active-call"')

    // Step 2 with confirmation card + Mavens ask_user_question amber passthrough
    const preview: BeisenPhoneCallActionResponse = {
      ok: true,
      action: 'preview',
      status: 'preview_ready',
      retryAllowed: false,
      operationId: null,
      suggestedOperationId: 'ui_op_test1234',
      confirmToken: 'tok_test_123',
      confirmExpiresAt: new Date(Date.now() + 240_000).toISOString(),
      continueToken: null,
      confirmationMode: null,
      confirmationCard: '【外呼确认卡】候选人：张静怡（157****2171）',
      questions: null,
      taskId: null,
      conversationId: null,
      asyncTaskId: null,
      asyncTaskStatus: null,
      assistantMessage: null,
      preflightSummary: null,
      blockedCode: null,
      blockedReason: null
    }
    const mavensPrompt: BeisenPhoneCallActionResponse = {
      ...preview,
      action: 'execute',
      status: 'needs_confirmation',
      continueToken: 'cont_tok_123',
      confirmationMode: 'ask_user_question',
      assistantMessage: '请确认是否通过外呼通知候选人。',
      questions: [
        {
          header: '预约通知方式',
          question: '请选择通知方式',
          options: [{ label: 'AI 外呼' }, { label: '取消' }]
        }
      ]
    }
    const step2Html = renderToStaticMarkup(
      createElement(BeisenAiPhoneDrawer, {
        open: true,
        apiClient: DUMMY_API,
        withinCallingWindow: true,
        beisenOnline: true,
        onClose: () => undefined,
        onCallInitiated: () => undefined,
        onJumpToExistingCall: () => undefined,
        initialStep: 2,
        initialPreview: preview,
        initialMavensPrompt: mavensPrompt
      })
    )
    expect(step2Html).toContain('data-testid="beisen-phone-confirm-card"')
    expect(step2Html).toContain('data-testid="beisen-phone-confirm-raw-toggle"')
    expect(step2Html).not.toContain('<pre ')
    expect(step2Html).toContain('data-testid="beisen-phone-confirm-countdown"')
    expect(step2Html).toContain('data-testid="beisen-phone-mavens-passthrough"')
    expect(step2Html).toContain('来自北森 Mavens 服务端追问 · 系统严禁自动代答')
    expect(step2Html).toContain('data-testid="beisen-phone-continue-btn"')
    expect(step2Html).toContain('data-testid="beisen-phone-cancel-task-btn"')
  })
})

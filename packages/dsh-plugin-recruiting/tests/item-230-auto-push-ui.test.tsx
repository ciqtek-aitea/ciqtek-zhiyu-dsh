import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import {
  FinalizationHandoverModal,
  PushPreviewModal
} from '../src/client/components/Modals.js'
import { ReviewWorkbench } from '../src/client/components/ReviewWorkbench.js'
import { buildBotHandoffCommand } from '../src/client/lib/calibration-utils.js'
import type {
  CaptureBatchView,
  JobPromptRecord,
  ReviewCandidate
} from '../src/shared/types.js'

const sampleFinalizedRecord: JobPromptRecord = {
  jobKey: 'all:title:opt-1',
  platform: 'all',
  jobId: null,
  jobTitle: '光学工程师',
  prompt: '精通激光光学系统装调与仿真。',
  updatedAt: '2026-12-11T10:00:00.000Z',
  calibrationStatus: 'calibrated',
  version: 3,
  handedOverAt: '2026-12-11T10:00:00.000Z',
  autoPushConfig: {
    enabled: true,
    enabledAt: '2026-12-11T10:00:00.000Z',
    recommendedJobTitle: '精密光学专家',
    recommendedJobKey: 'liepin:opt-99',
    reviewerIds: ['rev-1', 'rev-2'],
    reviewerProfiles: [
      { userId: 'rev-1', name: '王磊', department: '光学部', title: '总监', employeeNo: 'CQ001' },
      { userId: 'rev-2', name: '李敏', department: '光学部', title: '架构师', employeeNo: 'CQ002' }
    ],
    updatedAt: '2026-12-11T10:00:00.000Z'
  }
}

function makeCandidate(overrides: Partial<ReviewCandidate>): ReviewCandidate {
  return {
    uid: 'cand-1',
    name: '陆光学',
    platform: 'boss',
    decision: 'recommend',
    aiDecision: 'recommend',
    score: 90,
    summary: '光学系统研发背景扎实',
    evidence: [{ claim: '光学装调', sourceQuote: '主导激光系统装调' }],
    gaps: [],
    draftReason: '匹配度高',
    attachment: {
      kind: 'original_attachment',
      verified: true,
      localPath: '/tmp/opt.pdf',
      sha256: 'abc123',
      filename: '陆光学.pdf'
    },
    pushState: { status: 'not_pushed', requestId: null, batchId: null },
    roundId: 'round-opt-1',
    jobTitle: '光学工程师',
    sourcingChannel: 'im',
    ...overrides
  }
}

describe('Item #230 Desktop UI: FinalizationHandoverModal, Auto-Push Badges, and Retry Prefill', () => {
  it('renders FinalizationHandoverModal with auto-push toggle, bound reviewers, cross-job hint, and 1-click revoke button', () => {
    const html = renderToStaticMarkup(
      createElement(FinalizationHandoverModal, {
        open: true,
        isDemoMode: false,
        jobTitle: '光学工程师',
        record: sampleFinalizedRecord,
        availableJobOptions: [
          {
            jobKey: 'liepin:opt-99',
            platform: 'liepin',
            jobId: 'opt-99',
            jobTitle: '精密光学专家',
            hasPrompt: true,
            source: 'saved',
            updatedAt: '2026-12-11T10:00:00.000Z',
            jobStatus: 'active'
          }
        ],
        zhiyuAuthenticated: true,
        onSearchReviewers: async () => [],
        onConfirmHandover: async () => undefined,
        onClose: () => undefined
      })
    )

    expect(html).toContain('data-testid="finalization-handover-modal"')
    expect(html).toContain('收到已验证附件原件自动发起知遇业务筛选')
    expect(html).toContain('data-testid="handover-quick-revoke-btn"')
    expect(html).toContain('一键退回人工审阅')
    expect(html).toContain('data-testid="selected-reviewer-chip-rev-1"')
    expect(html).toContain('王磊')
    expect(html).toContain('data-testid="selected-reviewer-chip-rev-2"')
    expect(html).toContain('李敏')
    expect(html).toContain('精密光学专家')
    expect(html).toContain('跨岗推荐')
    expect(html).toContain('data-testid="handover-save-only-btn"')
  })

  it('shows reviewer-required warning when auto-push is enabled with 0 reviewers and ZHIYU_AUTH_REQUIRED banner when unauthorized', () => {
    const emptyAutoRecord: JobPromptRecord = {
      ...sampleFinalizedRecord,
      autoPushConfig: {
        enabled: true,
        enabledAt: '2026-12-11T10:00:00.000Z',
        recommendedJobTitle: null,
        recommendedJobKey: null,
        reviewerIds: [],
        reviewerProfiles: [],
        updatedAt: '2026-12-11T10:00:00.000Z'
      }
    }
    const html = renderToStaticMarkup(
      createElement(FinalizationHandoverModal, {
        open: true,
        isDemoMode: false,
        jobTitle: '光学工程师',
        record: emptyAutoRecord,
        zhiyuAuthenticated: false,
        onSearchReviewers: async () => [],
        onConfirmHandover: async () => undefined,
        onClose: () => undefined
      })
    )
    expect(html).toContain('data-testid="handover-reviewer-required-warning"')
    expect(html).toContain('data-testid="zhiyu-auth-required-banner"')
  })

  it('includes auto-push mode and default reviewer names in buildBotHandoffCommand', () => {
    const cmd = buildBotHandoffCommand({
      jobTitle: '光学工程师',
      record: sampleFinalizedRecord
    })
    expect(cmd).toContain('收到已验证附件原件自动发起知遇业务筛选')
    expect(cmd).toContain('王磊、李敏')
    expect(cmd).toContain('精密光学专家')
    expect(cmd).toContain('无需重复调用推知遇')
  })

  it('renders ReviewWorkbench badges for 已自动推知遇, 自动推失败, 1-click retry banner, and clickable topbar 已定稿 · 自动推知遇 pill', () => {
    const failedCand = makeCandidate({
      uid: 'cand-auto-fail',
      name: '自动推失败甲',
      pushState: {
        status: 'failed',
        requestId: 'dsh-auto-push-boss-1',
        batchId: null,
        pushMode: 'auto',
        autoPushAttemptedAt: '2026-12-11T11:00:00.000Z',
        autoPushError: '电脑端尚未完成知遇 OneID 设备码授权',
        autoPushErrorCode: 'ZHIYU_AUTH_REQUIRED',
        lastError: '电脑端尚未完成知遇 OneID 设备码授权'
      }
    })
    const autoPushedCand = makeCandidate({
      uid: 'cand-auto-ok',
      name: '自动推成功乙',
      pushState: {
        status: 'succeeded',
        requestId: 'dsh-auto-push-boss-2',
        batchId: 'zy-batch-99',
        pushMode: 'auto',
        autoPushedAt: '2026-12-11T10:30:00.000Z'
      }
    })
    const batch: CaptureBatchView = {
      batchId: 'b-230',
      batchNumber: 5,
      platform: 'boss',
      jobTitle: '光学工程师',
      roundId: 'round-opt-1',
      source: 'ai_turn',
      createdAt: '2026-12-11T10:00:00.000Z',
      updatedAt: '2026-12-11T11:00:00.000Z',
      candidateCount: 2,
      isLatest: true,
      candidates: [failedCand, autoPushedCand]
    }

    const html = renderToStaticMarkup(
      createElement(ReviewWorkbench, {
        candidates: [failedCand, autoPushedCand],
        batches: [batch],
        activeBatchScope: 'all',
        onChangeBatchScope: () => undefined,
        isDemoMode: false,
        loading: false,
        selectedUids: new Set(),
        onToggleSelect: () => undefined,
        onToggleSelectAllVisible: () => undefined,
        onClearSelection: () => undefined,
        inspectorOpen: false,
        activeCandidateUid: 'cand-auto-fail',
        inspectorTab: 'attachment',
        highlightedCitation: null,
        talentDetail: null,
        talentDetailLoading: false,
        talentDetailError: null,
        onOpenInspector: () => undefined,
        onCloseInspector: () => undefined,
        onChangeInspectorTab: () => undefined,
        onHighlightCitation: () => undefined,
        onUpdateCandidate: () => undefined,
        onOpenPushPreview: () => undefined,
        onOpenUnknownReconcile: () => undefined,
        onOpenAttachmentPreview: () => undefined,
        onOpenZhiyuBatch: () => undefined,
        jobPromptItems: [sampleFinalizedRecord],
        onHandoffToBot: () => undefined
      })
    )

    expect(html).toContain('已定稿 · 自动推知遇 (2)')
    expect(html).toContain('data-testid="cand-auto-pushed-badge"')
    expect(html).toContain('✓ 已自动推知遇')
    expect(html).toContain('data-testid="cand-auto-push-failed-badge"')
    expect(html).toContain('⚠ 自动推失败')
    expect(html).toContain('data-testid="stage-auto-push-failed-banner"')
    expect(html).toContain('data-testid="stage-auto-push-auth-btn"')
    expect(html).toContain('自动推失败 · 一键重试')
  })

  it('prefills PushPreviewModal with bound default recommendedJobTitle and reviewers on 1-click auto-push retry', () => {
    const failedCand = makeCandidate({
      uid: 'cand-retry',
      name: '重试人选',
      pushState: {
        status: 'failed',
        requestId: 'dsh-auto-push-boss-1',
        batchId: null,
        pushMode: 'auto',
        autoPushError: '网络超时'
      }
    })
    const html = renderToStaticMarkup(
      createElement(PushPreviewModal, {
        open: true,
        isDemoMode: false,
        platform: 'boss',
        roundId: 'round-opt-1',
        jobTitle: '光学工程师',
        candidates: [failedCand],
        initialRecommendedJobTitle: '精密光学专家',
        initialRecommendedJobKey: 'liepin:opt-99',
        initialReviewers: sampleFinalizedRecord.autoPushConfig!.reviewerProfiles,
        zhiyuAuthenticated: true,
        onSearchReviewers: async () => [],
        onConfirmPush: async () => undefined,
        onClose: () => undefined
      })
    )
    expect(html).toContain('精密光学专家')
    expect(html).toContain('data-testid="selected-reviewer-chip-rev-1"')
    expect(html).toContain('data-testid="selected-reviewer-chip-rev-2"')
    expect(html).toContain('确认推送至知遇（1 人 · 2 位面试官）')
  })
})

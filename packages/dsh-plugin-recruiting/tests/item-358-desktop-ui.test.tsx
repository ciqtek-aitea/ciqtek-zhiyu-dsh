import fs from 'node:fs/promises'
import path from 'node:path'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { CalibrationDiffDrawer } from '../src/client/components/CalibrationDiffDrawer.js'
import { JobPromptsModal } from '../src/client/components/JobPromptsModal.js'
import { ReviewWorkbench } from '../src/client/components/ReviewWorkbench.js'
import { ZhiyuAccuracyStrip } from '../src/client/components/ZhiyuAccuracyStrip.js'
import { ZhiyuCompareCard } from '../src/client/components/ZhiyuCompareCard.js'
import {
  aggregateUnifiedJobs,
  computeJobZhiyuMetrics,
  extractZhiyuRejectFeedbackItems
} from '../src/client/lib/calibration-utils.js'
import {
  computeZhiyuFilterCounts,
  filterCaptureBatches,
  type ReviewFilterState
} from '../src/client/lib/review-utils.js'
import type {
  AvailableJobOption,
  CaptureBatchView,
  HistoricalStandardEntry,
  JobPromptRecord,
  JobZhiyuConversionSummary,
  ReviewCandidate
} from '../src/shared/types.js'

function makeCandidate(overrides: Partial<ReviewCandidate> = {}): ReviewCandidate {
  return {
    uid: overrides.uid ?? 'boss:c-1',
    name: overrides.name ?? '张工',
    decision: overrides.decision ?? 'recommend',
    score: overrides.score ?? 88,
    summary: overrides.summary ?? '8年嵌入式与FPGA硬件量产研发经验',
    evidence: overrides.evidence ?? [
      { claim: '具备仪器级嵌入式Linux驱动与量产交付经验', sourceQuote: '主导3款量产仪器' }
    ],
    gaps: overrides.gaps ?? [],
    draftReason: overrides.draftReason ?? '',
    attachment: overrides.attachment ?? {
      kind: 'original_attachment',
      verified: true,
      localPath: '/tmp/resume.pdf',
      filename: 'resume.pdf'
    },
    pushState: overrides.pushState ?? {
      status: 'succeeded',
      requestId: 'req-1',
      batchId: 'batch-zy-1'
    },
    jobTitle: overrides.jobTitle ?? '嵌入式软件工程师',
    platform: overrides.platform ?? 'boss',
    currentTitle: overrides.currentTitle ?? '高级嵌入式工程师',
    company: overrides.company ?? '某精密仪器公司',
    experienceYears: overrides.experienceYears ?? '8年',
    ...overrides
  }
}

function makeBatch(overrides: Partial<CaptureBatchView> = {}): CaptureBatchView {
  const candidates = overrides.candidates ?? [makeCandidate()]
  return {
    batchId: overrides.batchId ?? 'b-1',
    batchNumber: overrides.batchNumber ?? 1,
    platform: overrides.platform ?? 'boss',
    jobTitle: overrides.jobTitle ?? candidates[0]?.jobTitle ?? '嵌入式软件工程师',
    createdAt: overrides.createdAt ?? '2026-12-17T06:00:00.000Z',
    updatedAt: overrides.updatedAt ?? '2026-12-17T06:05:00.000Z',
    candidateCount: candidates.length,
    isLatest: overrides.isLatest ?? true,
    candidates,
    ...overrides
  }
}

function baseWorkbenchProps(overrides: Partial<Parameters<typeof ReviewWorkbench>[0]> = {}) {
  return {
    selectedUids: new Set<string>(),
    onToggleSelect: () => undefined,
    onToggleSelectAllVisible: () => undefined,
    onClearSelection: () => undefined,
    inspectorOpen: false,
    activeCandidateUid: null,
    inspectorTab: 'resume' as const,
    highlightedCitation: null,
    onOpenInspector: () => undefined,
    onCloseInspector: () => undefined,
    onChangeInspectorTab: () => undefined,
    onHighlightCitation: () => undefined,
    onUpdateCandidate: () => undefined,
    onOpenPushPreview: () => undefined,
    onOpenUnknownReconcile: () => undefined,
    onOpenAttachmentPreview: () => undefined,
    onOpenZhiyuBatch: () => undefined,
    onStartQuickSourcing: () => undefined,
    ...overrides
  }
}

describe('Item #358 E-358-07: Desktop Calibration Studio UI & Zhiyu Feedback Loop', () => {
  it('collapses offline job candidates into bottom bucket by default and penetrates on search with offline badge', () => {
    const activeCand = makeCandidate({
      uid: 'boss:live-1',
      name: '李在招',
      jobTitle: '嵌入式软件工程师'
    })
    const offlineCand = makeCandidate({
      uid: 'boss:old-1',
      name: '王历史',
      jobTitle: '旧版光电测试工程师'
    })
    const batches = [
      makeBatch({ batchId: 'b-live', batchNumber: 2, jobTitle: '嵌入式软件工程师', candidates: [activeCand] }),
      makeBatch({ batchId: 'b-old', batchNumber: 1, jobTitle: '旧版光电测试工程师', isLatest: false, candidates: [offlineCand] })
    ]
    const offlineSet = new Set(['旧版光电测试工程师'])
    const activeSet = new Set(['嵌入式软件工程师'])

    // Default active-focused mode: offline candidate is collapsed into bottom bucket, topbar dropdown has optgroups
    const defaultHtml = renderToStaticMarkup(
      createElement(
        ReviewWorkbench,
        baseWorkbenchProps({
          batches,
          candidates: [activeCand, offlineCand],
          activeJobTitles: activeSet,
          offlineJobTitles: offlineSet,
          activeCandidateUid: activeCand.uid
        })
      )
    )
    expect(defaultHtml).toContain('当前在招岗位 (1)')
    expect(defaultHtml).toContain('已下架岗位历史 (1)')
    expect(defaultHtml).toContain('[已下架] 旧版光电测试工程师')
    expect(defaultHtml).toContain('data-testid="toggle-include-offline-jobs"')
    expect(defaultHtml).toContain('data-testid="offline-history-bucket"')
    expect(defaultHtml).toContain('已下架岗位历史（1 岗 · 1 人）')
    // Collapsed by default: offline candidate card is not rendered in primary stream
    expect(defaultHtml).toContain('李在招')
    expect(defaultHtml).not.toContain('王历史')

    // Full-text search penetrates offline history automatically and tags hit with「已下架岗位」
    const searchHtml = renderToStaticMarkup(
      createElement(
        ReviewWorkbench,
        baseWorkbenchProps({
          batches,
          candidates: [activeCand, offlineCand],
          activeJobTitles: activeSet,
          offlineJobTitles: offlineSet,
          activeCandidateUid: offlineCand.uid,
          initialFilters: { searchQuery: '王历史' }
        })
      )
    )
    expect(searchHtml).toContain('王历史')
    expect(searchHtml).toContain('data-testid="offline-job-hit-badge"')
    expect(searchHtml).toContain('已下架岗位')
  })

  it('renders 4-state semantic Zhiyu badges, quick filter row, and filters accurately by Zhiyu status', () => {
    const cInt = makeCandidate({
      uid: 'boss:z-int',
      name: '陈约面',
      zhiyuScreening: {
        batchId: 'zy-1',
        aggregatedStatus: 'interview',
        reviewerCount: 1,
        primaryReviewerName: '刘经理',
        primaryNote: '背景扎实建议一面',
        latestUpdatedAt: '2026-12-17T07:00:00.000Z',
        reviewers: [
          {
            reviewerName: '刘经理',
            status: 'interview',
            note: '背景扎实建议一面',
            updatedAt: '2026-12-17T07:00:00.000Z'
          }
        ],
        syncedAt: '2026-12-17T07:10:00.000Z',
        matchMethod: 'uid_exact'
      }
    })
    const cRej = makeCandidate({
      uid: 'boss:z-rej',
      name: '赵拒筛',
      zhiyuScreening: {
        batchId: 'zy-1',
        aggregatedStatus: 'reject',
        reviewerCount: 1,
        primaryReviewerName: '陈明',
        primaryNote: '偏高校科研，缺量产驱动经验',
        latestUpdatedAt: '2026-12-17T07:01:00.000Z',
        reviewers: [
          {
            reviewerName: '陈明',
            status: 'reject',
            note: '偏高校科研，缺量产驱动经验',
            updatedAt: '2026-12-17T07:01:00.000Z'
          }
        ],
        syncedAt: '2026-12-17T07:10:00.000Z',
        matchMethod: 'uid_exact'
      }
    })
    const cHold = makeCandidate({
      uid: 'boss:z-hold',
      name: '周待定',
      zhiyuScreening: {
        batchId: 'zy-1',
        aggregatedStatus: 'hold',
        reviewerCount: 1,
        primaryReviewerName: '孙工',
        primaryNote: '再看看其他候选人',
        latestUpdatedAt: '2026-12-17T07:02:00.000Z',
        reviewers: [
          {
            reviewerName: '孙工',
            status: 'hold',
            note: '再看看其他候选人',
            updatedAt: '2026-12-17T07:02:00.000Z'
          }
        ],
        syncedAt: '2026-12-17T07:10:00.000Z',
        matchMethod: 'uid_exact'
      }
    })
    const cPend = makeCandidate({
      uid: 'boss:z-pend',
      name: '吴待筛',
      zhiyuScreening: null
    })

    const allCands = [cInt, cRej, cHold, cPend]
    const counts = computeZhiyuFilterCounts(allCands)
    expect(counts).toEqual({ all: 4, interview: 1, reject: 1, hold: 1, pending: 1 })

    const batch = makeBatch({ candidates: allCands })
    const filterBase: ReviewFilterState = {
      platform: 'all',
      decision: 'all',
      onlyWithAttachment: false,
      searchQuery: ''
    }
    expect(
      filterCaptureBatches([batch], { ...filterBase, zhiyuStatusFilter: 'reject' })[0]?.candidates.map(
        (c) => c.uid
      )
    ).toEqual(['boss:z-rej'])
    expect(
      filterCaptureBatches([batch], { ...filterBase, zhiyuStatusFilter: 'pending' })[0]?.candidates.map(
        (c) => c.uid
      )
    ).toEqual(['boss:z-pend'])

    const html = renderToStaticMarkup(
      createElement(
        ReviewWorkbench,
        baseWorkbenchProps({
          batches: [batch],
          candidates: allCands,
          activeCandidateUid: cInt.uid
        })
      )
    )
    expect(html).toContain('data-testid="zhiyu-filter-row"')
    expect(html).toContain('data-testid="cand-zhiyu-badge-interview"')
    expect(html).toContain('data-testid="cand-zhiyu-badge-reject"')
    expect(html).toContain('data-testid="cand-zhiyu-badge-hold"')
    expect(html).toContain('data-testid="cand-zhiyu-badge-pending"')
    expect(html).toContain('知遇·约面')
    expect(html).toContain('知遇·不合适')
    expect(html).toContain('知遇·待定')
    expect(html).toContain('知遇·待筛')
  })

  it('renders ZhiyuCompareCard ONLY for pushed candidates with multi-reviewer toggle and ZhiyuAccuracyStrip with degraded banner', () => {
    const unpushedCand = makeCandidate({
      uid: 'boss:unpushed',
      pushState: { status: 'not_pushed', requestId: null, batchId: null },
      zhiyuScreening: null
    })
    expect(
      renderToStaticMarkup(createElement(ZhiyuCompareCard, { candidate: unpushedCand }))
    ).toBe('')

    const multiRevCand = makeCandidate({
      uid: 'boss:multi-rev',
      zhiyuScreening: {
        batchId: 'zy-batch-9',
        aggregatedStatus: 'interview',
        reviewerCount: 2,
        primaryReviewerName: '张总监',
        primaryNote: '系统架构扎实，建议推进一面',
        latestUpdatedAt: '2026-12-17T07:12:00.000Z',
        reviewers: [
          {
            reviewerName: '张总监',
            status: 'interview',
            note: '系统架构扎实，建议推进一面',
            updatedAt: '2026-12-17T07:12:00.000Z'
          },
          {
            reviewerName: '陈明',
            status: 'reject',
            note: '偏高校科研，缺量产驱动经验',
            updatedAt: '2026-12-17T07:05:00.000Z'
          }
        ],
        syncedAt: '2026-12-17T07:15:00.000Z',
        matchMethod: 'uid_exact'
      }
    })
    const cardHtml = renderToStaticMarkup(
      createElement(ZhiyuCompareCard, {
        candidate: multiRevCand,
        onOpenZhiyuBatch: () => undefined,
        onRefreshBatch: () => undefined
      })
    )
    expect(cardHtml).toContain('data-testid="zhiyu-compare-card"')
    expect(cardHtml).toContain('AI 初筛')
    expect(cardHtml).toContain('88 分')
    expect(cardHtml).toContain('知遇·约面')
    expect(cardHtml).toContain('张总监')
    expect(cardHtml).toContain('系统架构扎实，建议推进一面')
    expect(cardHtml).toContain('data-testid="zhiyu-expand-reviewers-btn"')
    expect(cardHtml).toContain('2 位面试官')
    expect(cardHtml).toContain('data-testid="zhiyu-compare-open-batch-btn"')

    // Accuracy strip with conversion KPIs, top reject reasons, 401 degraded banner & business reject CTA
    const summary: JobZhiyuConversionSummary = {
      jobTitle: '嵌入式软件工程师',
      normJobTitle: '嵌入式软件工程师',
      pushedCount: 7,
      interviewCount: 3,
      rejectCount: 2,
      holdCount: 1,
      pendingCount: 1,
      interviewRate: 43,
      topRejectReasons: [{ reason: '缺量产驱动经验', count: 2 }],
      rejectFeedbackSamples: [
        {
          uid: 'boss:r1',
          platform: 'boss',
          name: '赵拒筛',
          aiDecision: 'recommend',
          reviewerName: '陈明',
          note: '偏高校科研，缺量产驱动经验',
          batchId: 'zy-1',
          updatedAt: '2026-12-17T07:01:00.000Z'
        }
      ]
    }
    const stripHtml = renderToStaticMarkup(
      createElement(ZhiyuAccuracyStrip, {
        jobTitle: '嵌入式软件工程师',
        summary,
        lastSyncAt: '2026-12-17T07:15:00.000Z',
        degradedError: {
          code: 'ZHIYU_AUTH_REQUIRED',
          status: 401,
          message: '知遇登录态已过期',
          remediation: '请前往知遇页扫码',
          at: '2026-12-17T07:20:00.000Z'
        },
        onSyncNow: () => undefined,
        onOpenZhiyuAuth: () => undefined,
        onOptimizeWithBusinessRejects: () => undefined
      })
    )
    expect(stripHtml).toContain('data-testid="zhiyu-accuracy-strip"')
    expect(stripHtml).toContain('约面 3（约面率 43%）')
    expect(stripHtml).toContain('缺量产驱动经验 ×2')
    expect(stripHtml).toContain('data-testid="zhiyu-degraded-banner"')
    expect(stripHtml).toContain('data-testid="zhiyu-degraded-goto-auth-btn"')
    expect(stripHtml).toContain('data-testid="zhiyu-optimize-jd-btn"')
    expect(stripHtml).toContain('将业务不合适反馈带入优化画像 (2)')

    // Local fallback conversion metrics calculation (0 Token)
    const localMetrics = computeJobZhiyuMetrics([multiRevCand], '嵌入式软件工程师')
    expect(localMetrics?.pushedCount).toBe(1)
    expect(localMetrics?.interviewCount).toBe(1)
    expect(localMetrics?.interviewRate).toBe(100)
  })

  it('pre-loads Zhiyu business reject feedback into CalibrationDiffDrawer Diff tab with strict HITL (0 auto-PUT before confirm)', () => {
    const rejectCand = makeCandidate({
      uid: 'boss:rej-hitl',
      name: '刘科研',
      zhiyuScreening: {
        batchId: 'zy-batch-2',
        aggregatedStatus: 'reject',
        reviewerCount: 1,
        primaryReviewerName: '陈明',
        primaryNote: '候选人偏高校科研，缺少工业级 Linux 驱动量产经验',
        latestUpdatedAt: '2026-12-17T07:05:00.000Z',
        reviewers: [
          {
            reviewerName: '陈明',
            status: 'reject',
            note: '候选人偏高校科研，缺少工业级 Linux 驱动量产经验',
            updatedAt: '2026-12-17T07:05:00.000Z'
          }
        ],
        syncedAt: '2026-12-17T07:10:00.000Z',
        matchMethod: 'uid_exact'
      }
    })
    const mergedFeedback = extractZhiyuRejectFeedbackItems({
      candidates: [rejectCand],
      jobTitle: '嵌入式软件工程师'
    })
    expect(mergedFeedback).toHaveLength(1)
    expect(mergedFeedback[0]?.source).toBe('zhiyu_business_reject')
    expect(mergedFeedback[0]?.reviewerName).toBe('陈明')

    const onSavePrompt = vi.fn()
    const drawerHtml = renderToStaticMarkup(
      createElement(CalibrationDiffDrawer, {
        open: true,
        initialTab: 'diff',
        isDemoMode: false,
        items: [
          {
            jobKey: 'all:title:emb',
            platform: 'all',
            jobId: null,
            jobTitle: '嵌入式软件工程师',
            prompt: '要求熟悉嵌入式 Linux 驱动开发',
            updatedAt: '2026-12-17T06:00:00.000Z',
            jobStatus: 'active',
            calibrationStatus: 'calibrating',
            version: 1
          }
        ],
        availableJobs: [
          {
            jobKey: 'boss:101',
            platform: 'boss',
            jobId: '101',
            jobTitle: '嵌入式软件工程师',
            hasPrompt: true,
            source: 'live_platform',
            updatedAt: '2026-12-17T06:00:00.000Z',
            jobStatus: 'active'
          }
        ],
        initialJobTitle: '嵌入式软件工程师',
        feedbackItems: [],
        initialFeedbackOverride: mergedFeedback,
        metrics: {
          total: 1,
          calibratedCount: 0,
          alignedCount: 0,
          falsePositiveCount: 1,
          falseNegativeCount: 0,
          mismatchCount: 1,
          agreementRate: 0
        },
        syncingLive: false,
        liveSyncError: null,
        onSyncLiveJobs: async () => undefined,
        onSavePrompt,
        onDeletePrompt: async () => undefined,
        onClose: () => undefined
      })
    )
    expect(drawerHtml).toContain('data-testid="diff-feedback-samples"')
    expect(drawerHtml).toContain('data-testid="diff-feedback-zhiyu-badge"')
    expect(drawerHtml).toContain('[知遇业务筛选·陈明]')
    expect(drawerHtml).toContain('候选人偏高校科研，缺少工业级 Linux 驱动量产经验')
    // Strict HITL: 0 PUT / save calls before explicit HR confirm
    expect(onSavePrompt).not.toHaveBeenCalled()
  })

  it('renders CalibrationDiffDrawer & JobPromptsModal dual partition, hides unconfigured offline shells, shows Top 3 with honest null Zhiyu stats, and enforces disabledPlatforms', async () => {
    const items: JobPromptRecord[] = [
      {
        jobKey: 'boss:hist-1',
        platform: 'boss',
        jobId: 'hist-1',
        jobTitle: '高级嵌入式软件工程师',
        prompt: '资深嵌入式 Linux 驱动开发与量产',
        platformKeywords: { boss: ['嵌入式Linux', '驱动量产'] },
        updatedAt: '2026-11-28T06:00:00.000Z',
        jobStatus: 'offline',
        calibrationStatus: 'calibrated',
        version: 3
      },
      {
        jobKey: 'liepin:hist-disabled',
        platform: 'liepin',
        jobId: 'hist-lp',
        jobTitle: '嵌入式架构师（猎聘旧岗）',
        prompt: '猎聘历史标准',
        updatedAt: '2026-11-20T06:00:00.000Z',
        jobStatus: 'offline',
        calibrationStatus: 'calibrated',
        version: 2
      }
    ]
    const availableJobs: AvailableJobOption[] = [
      {
        jobKey: 'zhilian:live-1',
        platform: 'zhilian',
        jobId: 'live-1',
        jobTitle: '嵌入式软件工程师（合肥急聘）',
        hasPrompt: false,
        source: 'live_platform',
        updatedAt: null,
        jobStatus: 'active'
      },
      {
        // Unconfigured offline shell: MUST be hidden from both Active and Historical Library
        jobKey: 'boss:shell-offline',
        platform: 'boss',
        jobId: 'shell-offline',
        jobTitle: '空壳已下架测试岗',
        hasPrompt: false,
        source: 'archived',
        updatedAt: null,
        jobStatus: 'offline'
      }
    ]
    const historicalStandards: HistoricalStandardEntry[] = [
      {
        jobKey: 'boss:hist-1',
        platform: 'boss',
        jobId: 'hist-1',
        jobTitle: '高级嵌入式软件工程师',
        prompt: '资深嵌入式 Linux 驱动开发与量产',
        platformKeywords: { boss: ['嵌入式Linux', '驱动量产'] },
        calibrationStatus: 'calibrated',
        version: 3,
        updatedAt: '2026-11-28T06:00:00.000Z',
        lastSeenOnlineAt: '2026-11-28T06:00:00.000Z',
        zhiyuStats: null
      },
      {
        jobKey: 'liepin:hist-disabled',
        platform: 'liepin',
        jobId: 'hist-lp',
        jobTitle: '嵌入式架构师（猎聘旧岗）',
        prompt: '猎聘历史标准',
        calibrationStatus: 'calibrated',
        version: 2,
        updatedAt: '2026-11-20T06:00:00.000Z',
        lastSeenOnlineAt: '2026-11-20T06:00:00.000Z',
        zhiyuStats: null
      }
    ]

    const unified = aggregateUnifiedJobs(items, availableJobs)
    expect(unified.find((u) => u.jobTitle === '空壳已下架测试岗')?.isOfflineOnly).toBe(true)

    const drawerHtml = renderToStaticMarkup(
      createElement(CalibrationDiffDrawer, {
        open: true,
        disabledPlatforms: ['liepin', '51job'],
        initialTab: 'master',
        isDemoMode: false,
        items,
        availableJobs,
        historicalStandards,
        initialJobTitle: '嵌入式软件工程师（合肥急聘）',
        feedbackItems: [],
        metrics: {
          total: 0,
          calibratedCount: 0,
          alignedCount: 0,
          falsePositiveCount: 0,
          falseNegativeCount: 0,
          mismatchCount: 0,
          agreementRate: null
        },
        syncingLive: false,
        liveSyncError: null,
        onSyncLiveJobs: async () => undefined,
        onSavePrompt: async () => items[0]!,
        onDeletePrompt: async () => undefined,
        onClose: () => undefined
      })
    )
    expect(drawerHtml).toContain('data-testid="drawer-section-active"')
    expect(drawerHtml).toContain('在招岗位 (1)')
    expect(drawerHtml).toContain('data-testid="drawer-section-historical"')
    expect(drawerHtml).toContain('过往标准库 (1)')
    // Unconfigured offline shell is hidden
    expect(drawerHtml).not.toContain('空壳已下架测试岗')
    // Disabled platform (liepin) historical standard is filtered out
    expect(drawerHtml).not.toContain('嵌入式架构师（猎聘旧岗）')
    // Top 3 recommendation banner shown on unconfigured active job with honest null Zhiyu stats
    expect(drawerHtml).toContain('data-testid="historical-recommend-banner"')
    expect(drawerHtml).toContain('高级嵌入式软件工程师')
    expect(drawerHtml).toContain('知遇暂无数据')
    expect(drawerHtml).toContain('data-testid="bind-history-rec-btn-boss:hist-1"')

    // JobPromptsModal also renders dual partition & recommendation respecting disabledPlatforms
    const modalHtml = renderToStaticMarkup(
      createElement(JobPromptsModal, {
        open: true,
        disabledPlatforms: ['liepin', '51job'],
        isDemoMode: false,
        items,
        availableJobs,
        historicalStandards,
        initialJobTitle: '嵌入式软件工程师（合肥急聘）',
        initialPlatform: 'zhilian',
        syncingLive: false,
        liveSyncError: null,
        onSyncLiveJobs: async () => undefined,
        onSavePrompt: async () => items[0]!,
        onDeletePrompt: async () => undefined,
        onClose: () => undefined
      })
    )
    expect(modalHtml).toContain('data-testid="modal-section-active"')
    expect(modalHtml).toContain('data-testid="modal-section-historical"')
    expect(modalHtml).toContain('data-testid="modal-historical-recommend"')
    expect(modalHtml).not.toContain('嵌入式架构师（猎聘旧岗）')

    // Verify 3-theme semantic CSS tokens exist in both tokens.css and recruiting.css
    const tokensCss = await fs.readFile(
      path.resolve(process.cwd(), 'src/client/styles/tokens.css'),
      'utf8'
    )
    const recruitingCss = await fs.readFile(
      path.resolve(process.cwd(), 'src/client/styles/recruiting.css'),
      'utf8'
    )
    for (const token of ['--zy-int-fg', '--zy-rej-fg', '--zy-hold-fg', '--zy-pend-fg']) {
      expect(tokensCss).toContain(token)
      expect(recruitingCss).toContain(token)
    }
  })

  it('verifies Gemini Visual QA P1-1..P1-5 & P2-1..P2-4 polish (history platform counts, sticky Diff HITL footer, feedback breakdown sum, offline badge top-row placement, dark scrollbars)', async () => {
    const activeItems: JobPromptRecord[] = [
      {
        jobKey: 'all:title:emb',
        platform: 'all',
        jobId: null,
        jobTitle: '嵌入式软件工程师',
        prompt: '要求 5 年以上嵌入式 Linux 驱动研发经验',
        updatedAt: '2026-12-17T06:00:00.000Z',
        jobStatus: 'active',
        calibrationStatus: 'calibrating',
        version: 2,
        revisions: [
          {
            version: 2,
            prompt: 'v2 嵌入式 Linux 驱动',
            summary: 'v2 修订',
            feedbackCount: 2,
            createdAt: '2026-12-17T06:00:00.000Z'
          }
        ]
      }
    ]
    const activeJobs: AvailableJobOption[] = [
      {
        jobKey: 'boss:live-1',
        platform: 'boss',
        jobId: 'live-1',
        jobTitle: '嵌入式软件工程师',
        hasPrompt: true,
        source: 'live_platform',
        updatedAt: '2026-12-17T06:00:00.000Z',
        jobStatus: 'active'
      }
    ]
    const historicalStandards: HistoricalStandardEntry[] = [
      {
        jobKey: 'boss:hist-1',
        platform: 'boss',
        jobId: 'hist-1',
        jobTitle: '高级嵌入式软件工程师',
        prompt: 'BOSS 历史标准 1',
        calibrationStatus: 'calibrated',
        version: 3,
        updatedAt: '2026-11-28T06:00:00.000Z',
        lastSeenOnlineAt: '2026-11-28T06:00:00.000Z',
        zhiyuStats: null
      },
      {
        jobKey: 'boss:hist-2',
        platform: 'boss',
        jobId: 'hist-2',
        jobTitle: '精密光电测试工程师',
        prompt: 'BOSS 历史标准 2',
        calibrationStatus: 'calibrated',
        version: 1,
        updatedAt: '2026-11-18T06:00:00.000Z',
        lastSeenOnlineAt: '2026-11-18T06:00:00.000Z',
        zhiyuStats: null
      },
      {
        jobKey: 'zhilian:hist-3',
        platform: 'zhilian',
        jobId: 'hist-3',
        jobTitle: '高速数字硬件研发工程师',
        prompt: '智联历史标准 1',
        calibrationStatus: 'calibrated',
        version: 2,
        updatedAt: '2026-11-10T06:00:00.000Z',
        lastSeenOnlineAt: '2026-11-10T06:00:00.000Z',
        zhiyuStats: null
      }
    ]

    // P1-1 & P2-3: Historical rail section computes platform filter counts from historicalStandards (all=3, boss=2, zhilian=1) and hides editor save buttons in footer
    const historyHtml = renderToStaticMarkup(
      createElement(CalibrationDiffDrawer, {
        open: true,
        initialRailSection: 'historical',
        isDemoMode: false,
        items: activeItems,
        availableJobs: activeJobs,
        historicalStandards,
        feedbackItems: [],
        metrics: {
          total: 0,
          calibratedCount: 0,
          alignedCount: 0,
          falsePositiveCount: 0,
          falseNegativeCount: 0,
          mismatchCount: 0,
          agreementRate: null
        },
        syncingLive: false,
        liveSyncError: null,
        onSyncLiveJobs: async () => undefined,
        onSavePrompt: async () => activeItems[0]!,
        onDeletePrompt: async () => undefined,
        onHandoffToBot: async () => undefined,
        onClose: () => undefined
      })
    )
    expect(historyHtml).toMatch(/data-testid="calibration-platform-filter-all"[^>]*><span>全部<\/span><span class="er-cal-filter-count">3<\/span>/)
    expect(historyHtml).toMatch(/data-testid="calibration-platform-filter-boss"[^>]*><span>BOSS<\/span><span class="er-cal-filter-count">2<\/span>/)
    expect(historyHtml).toMatch(/data-testid="calibration-platform-filter-zhilian"[^>]*><span>智联<\/span><span class="er-cal-filter-count">1<\/span>/)
    // P2-3: Read-only historical preview footer hides Save/Handoff buttons
    expect(historyHtml).not.toContain('data-testid="save-master-prompt-btn"')
    expect(historyHtml).not.toContain('data-testid="handoff-bot-btn"')
    expect(historyHtml).toContain('data-testid="footer-close-calibration-drawer-btn"')

    // P1-2 & P1-3: Diff tab with generated diffResult moves HITL confirm/discard to sticky footer (hiding save-master-prompt-btn) and includes '知遇不合适 2' in breakdown summing to 4
    const diffHtml = renderToStaticMarkup(
      createElement(CalibrationDiffDrawer, {
        open: true,
        initialTab: 'diff',
        initialDiffPreview: {
          revisedPrompt: '要求 5 年以上嵌入式 Linux 驱动量产研发经验',
          changeSummary: ['强化工业级量产要求'],
          usedFeedbackCount: 4,
          provider: 'test',
          model: 'deepseek-chat'
        },
        isDemoMode: false,
        items: activeItems,
        availableJobs: activeJobs,
        historicalStandards,
        initialJobTitle: '嵌入式软件工程师',
        feedbackItems: [],
        initialFeedbackOverride: [
          {
            uid: 'boss:r1',
            name: '刘科研',
            jobTitle: '嵌入式软件工程师',
            aiDecision: 'recommend',
            humanVerdict: 'false_positive',
            calibrationNote: '缺少工业级量产经验',
            source: 'zhiyu_business_reject',
            reviewerName: '陈明'
          },
          {
            uid: 'boss:r2',
            name: '周原型',
            jobTitle: '嵌入式软件工程师',
            aiDecision: 'recommend',
            humanVerdict: 'false_positive',
            calibrationNote: '缺少工业级量产经验',
            source: 'zhiyu_business_reject',
            reviewerName: '张总监'
          },
          {
            uid: 'boss:a1',
            name: '陈量产',
            jobTitle: '嵌入式软件工程师',
            aiDecision: 'recommend',
            humanVerdict: 'aligned',
            calibrationNote: '量产吻合'
          },
          {
            uid: 'boss:a2',
            name: '赵驱动',
            jobTitle: '嵌入式软件工程师',
            aiDecision: 'recommend',
            humanVerdict: 'aligned',
            calibrationNote: '架构扎实'
          }
        ],
        metrics: {
          total: 4,
          calibratedCount: 2,
          alignedCount: 2,
          falsePositiveCount: 0,
          falseNegativeCount: 0,
          mismatchCount: 0,
          agreementRate: 100
        },
        syncingLive: false,
        liveSyncError: null,
        onSyncLiveJobs: async () => undefined,
        onSavePrompt: async () => activeItems[0]!,
        onDeletePrompt: async () => undefined,
        onHandoffToBot: async () => undefined,
        onClose: () => undefined
      })
    )
    // P1-3: 4 total = 2 (知遇不合适) + 0 (误报) + 0 (漏报) + 2 (认同)
    expect(diffHtml).toContain('data-testid="diff-feedback-summary"')
    expect(diffHtml).toContain('知遇不合适')
    expect(diffHtml).toMatch(/本轮待反哺样本：<strong[^>]*>4<\/strong> 条（知遇不合适 <strong[^>]*>2<\/strong> · 误报 <strong[^>]*>0<\/strong> · 漏报 <strong[^>]*>0<\/strong> · 认同 <strong[^>]*>2<\/strong>）/)
    // P1-2: Sticky footer switches to Diff HITL confirm/discard and hides conflicting save/handoff buttons
    expect(diffHtml).toContain('data-testid="confirm-apply-diff-btn"')
    expect(diffHtml).toContain('data-testid="discard-diff-draft-btn"')
    expect(diffHtml).not.toContain('data-testid="save-master-prompt-btn"')
    expect(diffHtml).not.toContain('data-testid="handoff-bot-btn"')

    // P1-4: Search-penetrated offline candidate places offline-job-hit-badge on Line 1 (before er-cand-line3) so job title keeps generous width
    const offlineCand = makeCandidate({
      uid: 'boss:off-p14',
      name: '王历史',
      jobTitle: '精密光电测试工程师',
      pushState: { status: 'not_pushed', requestId: null, batchId: null },
      zhiyuScreening: null
    })
    const offlineBatch: CaptureBatchSummary = {
      batchId: 'b-off-p14',
      batchNumber: 1,
      platform: 'boss',
      jobTitle: '精密光电测试工程师',
      createdAt: '2026-11-01T06:00:00.000Z',
      updatedAt: '2026-11-01T06:00:00.000Z',
      status: 'completed',
      candidateCount: 1,
      candidates: [offlineCand]
    }
    const wbHtml = renderToStaticMarkup(
      createElement(
        ReviewWorkbench,
        baseWorkbenchProps({
          batches: [offlineBatch],
          candidates: [offlineCand],
          activeJobTitles: new Set(['嵌入式软件工程师']),
          offlineJobTitles: new Set(['精密光电测试工程师']),
          activeCandidateUid: offlineCand.uid,
          initialFilters: { searchQuery: '王历史' }
        })
      )
    )
    const badgeIdx = wbHtml.indexOf('data-testid="offline-job-hit-badge"')
    const line3Idx = wbHtml.indexOf('class="er-cand-line3"')
    expect(badgeIdx).toBeGreaterThan(-1)
    expect(line3Idx).toBeGreaterThan(badgeIdx)
    // P2-2: Topbar 含已下架 toggle renders bordered button + indicator dot
    expect(wbHtml).toContain('er-offline-toggle-dot')

    // P1-5, P2-1, P2-4: CSS polish checks
    const recruitingCss = await fs.readFile(
      path.resolve(process.cwd(), 'src/client/styles/recruiting.css'),
      'utf8'
    )
    expect(recruitingCss).toContain('color-scheme: dark;')
    expect(recruitingCss).toContain('scrollbar-width: thin;')
    expect(recruitingCss).toContain('--text-muted: #5f6675;')
    expect(recruitingCss).toContain('--text-muted: #9098a8;')
    expect(recruitingCss).toContain('padding: 2px 5px;')
  })
})

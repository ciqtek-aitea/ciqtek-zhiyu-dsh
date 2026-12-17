import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { AccountAttributionBadge } from '../src/client/components/AccountAttributionBadge.js'
import { CalibrationDiffDrawer } from '../src/client/components/CalibrationDiffDrawer.js'
import { JobPromptsModal } from '../src/client/components/JobPromptsModal.js'
import { ReviewWorkbench } from '../src/client/components/ReviewWorkbench.js'
import { filterHistoricalStandardsByAccount } from '../src/client/lib/calibration-utils.js'
import { ALL_RECRUITING_TOOL_NAMES } from '../src/host/services/commission-isolation.js'
import { ConfigStore } from '../src/host/services/config-store.js'
import { JobPromptStore } from '../src/host/services/job-prompt-store.js'
import type {
  AvailableJobOption,
  CaptureBatchView,
  ConfiguredAccountsByPlatform,
  HistoricalStandardEntry,
  JobPromptRecord,
  ReviewCandidate
} from '../src/shared/types.js'

function makeMultiConfiguredAccounts(): ConfiguredAccountsByPlatform {
  return {
    boss: [
      {
        platform: 'boss',
        accountId: 'default',
        accountLabel: '主号',
        accountName: '陈帆',
        displayName: '陈帆',
        isDefault: true,
        state: 'ready',
        isLoggedOut: false
      },
      {
        platform: 'boss',
        accountId: 'slot2',
        accountLabel: '副号2',
        accountName: null,
        displayName: '副号2',
        isDefault: false,
        state: 'ready',
        isLoggedOut: false
      },
      {
        platform: 'boss',
        accountId: 'slot3',
        accountLabel: '副号3',
        accountName: null,
        displayName: '副号3',
        isDefault: false,
        state: 'logged_out',
        isLoggedOut: true
      }
    ],
    zhilian: [
      {
        platform: 'zhilian',
        accountId: 'default',
        accountLabel: '主账号',
        accountName: '张敏',
        displayName: '张敏',
        isDefault: true,
        state: 'ready',
        isLoggedOut: false
      },
      {
        platform: 'zhilian',
        accountId: 'east',
        accountLabel: '华东副号',
        accountName: null,
        displayName: '华东副号',
        isDefault: false,
        state: 'ready',
        isLoggedOut: false
      }
    ],
    liepin: [
      {
        platform: 'liepin',
        accountId: 'default',
        accountLabel: '主账号',
        accountName: '王芳',
        displayName: '王芳',
        isDefault: true,
        state: 'ready',
        isLoggedOut: false
      }
    ]
  }
}

function makeSingleConfiguredAccounts(): ConfiguredAccountsByPlatform {
  return {
    boss: [
      {
        platform: 'boss',
        accountId: 'default',
        accountLabel: '主账号',
        accountName: '陈帆',
        displayName: '陈帆',
        isDefault: true,
        state: 'ready',
        isLoggedOut: false
      }
    ],
    liepin: [
      {
        platform: 'liepin',
        accountId: 'default',
        accountLabel: '主账号',
        accountName: '王芳',
        displayName: '王芳',
        isDefault: true,
        state: 'ready',
        isLoggedOut: false
      }
    ]
  }
}

function makeCandidate(overrides: Partial<ReviewCandidate> = {}): ReviewCandidate {
  return {
    uid: overrides.uid ?? 'cand_lin',
    name: overrides.name ?? '林工程师',
    decision: overrides.decision ?? 'recommend',
    score: overrides.score ?? 89,
    summary: overrides.summary ?? '9年精密仪器硬件研发与量产经验',
    evidence: overrides.evidence ?? [{ claim: '主导高精度模拟前端设计', sourceQuote: '8层高速PCB' }],
    gaps: overrides.gaps ?? [],
    draftReason: overrides.draftReason ?? '核心硬件背景高度契合',
    attachment: overrides.attachment ?? {
      kind: 'original_attachment',
      verified: true,
      localPath: '/tmp/synthetic-resume.pdf',
      filename: 'synthetic-resume.pdf'
    },
    pushState: overrides.pushState ?? { status: 'not_pushed' },
    jobTitle: overrides.jobTitle ?? '硬件工程师',
    platform: overrides.platform ?? 'boss',
    accountId: overrides.accountId ?? 'default',
    accountLabel: overrides.accountLabel ?? '主号',
    accountName: overrides.accountName ?? '陈帆',
    accountDisplayName: overrides.accountDisplayName ?? '陈帆',
    currentTitle: overrides.currentTitle ?? '资深硬件工程师',
    company: overrides.company ?? '精密仪器科技',
    experienceYears: overrides.experienceYears ?? '9年',
    ...overrides
  }
}

function makeBatch(overrides: Partial<CaptureBatchView> = {}): CaptureBatchView {
  const candidates = overrides.candidates ?? [makeCandidate()]
  return {
    batchId: overrides.batchId ?? 'b-boss-default',
    batchNumber: overrides.batchNumber ?? 1,
    platform: overrides.platform ?? 'boss',
    accountId: overrides.accountId ?? 'default',
    accountLabel: overrides.accountLabel ?? '主号',
    accountName: overrides.accountName ?? '陈帆',
    accountDisplayName: overrides.accountDisplayName ?? '陈帆',
    jobTitle: overrides.jobTitle ?? candidates[0]?.jobTitle ?? '硬件工程师',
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

describe('Item #369 Desktop Multi-Account Calibration Studio UI (E-369-04 & E-369-05)', () => {
  it('renders AccountAttributionBadge with distinct primary (● solid), secondary (○ dashed), logged-out (amber), and single-account clean states', () => {
    const configured = makeMultiConfiguredAccounts()

    const primaryHtml = renderToStaticMarkup(
      createElement(AccountAttributionBadge, {
        platform: 'boss',
        accountId: 'default',
        accountName: '陈帆',
        configuredAccounts: configured,
        multiAccount: true,
        testId: 'badge-primary'
      })
    )
    expect(primaryHtml).toContain('data-account-role="primary"')
    expect(primaryHtml).toContain('plat-boss')
    expect(primaryHtml).toContain('BOSS·陈帆')
    expect(primaryHtml).not.toContain('is-secondary')

    const secondaryHtml = renderToStaticMarkup(
      createElement(AccountAttributionBadge, {
        platform: 'boss',
        accountId: 'slot2',
        accountLabel: '副号2',
        configuredAccounts: configured,
        multiAccount: true,
        testId: 'badge-secondary'
      })
    )
    expect(secondaryHtml).toContain('data-account-role="secondary"')
    expect(secondaryHtml).toContain('is-secondary')
    expect(secondaryHtml).toContain('BOSS·副号2')

    const loggedOutHtml = renderToStaticMarkup(
      createElement(AccountAttributionBadge, {
        platform: 'boss',
        accountId: 'slot3',
        accountLabel: '副号3',
        configuredAccounts: configured,
        multiAccount: true,
        testId: 'badge-unlogged'
      })
    )
    expect(loggedOutHtml).toContain('data-account-role="secondary"')
    expect(loggedOutHtml).toContain('is-offline')
    expect(loggedOutHtml).toContain('BOSS·副号3')
    expect(loggedOutHtml).toContain('未登录')

    const singleHtml = renderToStaticMarkup(
      createElement(AccountAttributionBadge, {
        platform: 'liepin',
        accountId: 'default',
        accountName: '王芳',
        configuredAccounts: makeSingleConfiguredAccounts(),
        multiAccount: false,
        testId: 'badge-single'
      })
    )
    expect(singleHtml).toContain('data-account-role="single"')
    expect(singleHtml).toContain('猎聘')
    expect(singleHtml).not.toContain('王芳')
  })

  it('E-369-04: renders all 4 ReviewWorkbench multi-account touchpoints including same-name job split, batch prefix, config-driven 0-item/logged-out account strip, and isolated same-uid cards', () => {
    const configured = makeMultiConfiguredAccounts()
    const primaryCand = makeCandidate({
      uid: 'cand_lin',
      name: '林主号',
      platform: 'boss',
      accountId: 'default',
      accountName: '陈帆',
      accountDisplayName: '陈帆',
      jobTitle: '硬件工程师'
    })
    const secondaryCand = makeCandidate({
      uid: 'cand_lin',
      name: '林副号',
      platform: 'boss',
      accountId: 'slot2',
      accountLabel: '副号2',
      accountName: null,
      accountDisplayName: '副号2',
      jobTitle: '硬件工程师'
    })
    const liepinCand = makeCandidate({
      uid: 'lp_001',
      name: '周猎聘',
      platform: 'liepin',
      accountId: 'default',
      accountName: '王芳',
      accountDisplayName: '王芳',
      jobTitle: '算法工程师'
    })
    const batches = [
      makeBatch({
        batchId: 'b-boss-default',
        batchNumber: 3,
        platform: 'boss',
        accountId: 'default',
        accountName: '陈帆',
        accountDisplayName: '陈帆',
        jobTitle: '硬件工程师',
        candidates: [primaryCand]
      }),
      makeBatch({
        batchId: 'b-boss-slot2',
        batchNumber: 2,
        platform: 'boss',
        accountId: 'slot2',
        accountLabel: '副号2',
        accountName: null,
        accountDisplayName: '副号2',
        jobTitle: '硬件工程师',
        isLatest: false,
        candidates: [secondaryCand]
      }),
      makeBatch({
        batchId: 'b-lp-default',
        batchNumber: 1,
        platform: 'liepin',
        accountId: 'default',
        accountName: '王芳',
        accountDisplayName: '王芳',
        jobTitle: '算法工程师',
        isLatest: false,
        candidates: [liepinCand]
      })
    ]

    const html = renderToStaticMarkup(
      createElement(
        ReviewWorkbench,
        baseWorkbenchProps({
          batches,
          configuredAccounts: configured,
          activeCandidateBatchId: 'b-boss-slot2',
          activeCandidateUid: 'cand_lin',
          inspectorOpen: true
        })
      )
    )

    // Touchpoint 1: Top job dropdown splits same-name "硬件工程师" by BOSS·陈帆 vs BOSS·副号2, while single-account 猎聘 stays clean
    expect(html).toContain('value="__scoped__:boss|default|硬件工程师"')
    expect(html).toContain('value="__scoped__:boss|slot2|硬件工程师"')
    expect(html).toContain('[BOSS·陈帆] 硬件工程师')
    expect(html).toContain('[BOSS·副号2] 硬件工程师')
    expect(html).toContain('value="算法工程师"')
    expect(html).not.toContain('[猎聘·王芳] 算法工程师')

    // Touchpoint 2: Top batch dropdown includes platform·account in multi-account mode
    expect(html).toContain('BOSS·陈帆')
    expect(html).toContain('BOSS·副号2')

    // Touchpoint 3: Left rail config-driven account filter renders on "all" view with 0-candidate and logged_out slots
    expect(html).toContain('data-testid="review-account-filter"')
    expect(html).toContain('data-testid="review-account-filter-boss:default"')
    expect(html).toContain('data-testid="review-account-filter-boss:slot2"')
    expect(html).toContain('data-testid="review-account-filter-boss:slot3"')
    expect(html).toContain('data-testid="review-account-filter-zhilian:east"')
    expect(html).toContain('智联·华东副号')
    expect(html).toContain('BOSS·副号3')
    expect(html).toContain('未登录')
    expect(html).toContain('er-seg-multi-dot')

    // Touchpoint 4: Same-uid candidates from two accounts BOTH render (zero swallowing) + stage header badge
    expect(html).toContain('林主号')
    expect(html).toContain('林副号')
    expect(html).toContain('data-testid="cand-platform-account-badge"')
    expect(html).toContain('data-testid="stage-platform-account-badge"')
    expect(html).toContain('data-account-role="primary"')
    expect(html).toContain('data-account-role="secondary"')
  })

  it('suppresses left-rail account filter (0px) and redundant prefixes completely in single-account mode', () => {
    const singleConfigured = makeSingleConfiguredAccounts()
    const cand = makeCandidate({
      uid: 'boss_only_1',
      name: '单账号候选人',
      platform: 'boss',
      accountId: 'default',
      accountName: '陈帆',
      accountDisplayName: '陈帆',
      jobTitle: '硬件工程师'
    })
    const batches = [
      makeBatch({
        batchId: 'b-single',
        platform: 'boss',
        accountId: 'default',
        accountName: '陈帆',
        accountDisplayName: '陈帆',
        candidates: [cand]
      })
    ]

    const html = renderToStaticMarkup(
      createElement(
        ReviewWorkbench,
        baseWorkbenchProps({
          batches,
          configuredAccounts: singleConfigured,
          activeCandidateBatchId: 'b-single',
          activeCandidateUid: 'boss_only_1',
          inspectorOpen: true
        })
      )
    )

    expect(html).not.toContain('data-testid="review-account-filter"')
    expect(html).not.toContain('[BOSS·陈帆] 硬件工程师')
    expect(html).not.toContain('er-seg-multi-dot')
    expect(html).toContain('data-account-role="single"')
  })

  it('E-369-05 (Drawer): renders config-driven account strip, card badges, and header badges on BOTH Active and Historical sections of CalibrationDiffDrawer, and preserves autoPush=false safety valve', async () => {
    const configured = makeMultiConfiguredAccounts()
    const items: JobPromptRecord[] = [
      {
        jobKey: 'boss:default:title:硬件工程师',
        platform: 'boss',
        accountId: 'default',
        accountLabel: '主号',
        accountName: '陈帆',
        accountDisplayName: '陈帆',
        jobId: 'j-1',
        jobTitle: '硬件工程师',
        prompt: '主号筛选标准',
        calibrationStatus: 'calibrated',
        version: 2,
        updatedAt: '2026-12-17T06:00:00.000Z'
      },
      {
        jobKey: 'boss:slot2:title:硬件工程师',
        platform: 'boss',
        accountId: 'slot2',
        accountLabel: '副号2',
        accountName: null,
        accountDisplayName: '副号2',
        jobId: 'j-2',
        jobTitle: '硬件工程师',
        prompt: '副号筛选标准',
        calibrationStatus: 'calibrating',
        version: 1,
        updatedAt: '2026-12-17T06:10:00.000Z'
      }
    ]
    const availableJobs: AvailableJobOption[] = [
      {
        jobKey: 'boss:default:title:硬件工程师',
        platform: 'boss',
        accountId: 'default',
        accountLabel: '主号',
        accountName: '陈帆',
        accountDisplayName: '陈帆',
        jobId: 'j-1',
        jobTitle: '硬件工程师',
        hasPrompt: true,
        source: 'live',
        updatedAt: '2026-12-17T06:00:00.000Z',
        jobStatus: 'online'
      },
      {
        jobKey: 'boss:slot2:title:硬件工程师',
        platform: 'boss',
        accountId: 'slot2',
        accountLabel: '副号2',
        accountName: null,
        accountDisplayName: '副号2',
        jobId: 'j-2',
        jobTitle: '硬件工程师',
        hasPrompt: true,
        source: 'live',
        updatedAt: '2026-12-17T06:10:00.000Z',
        jobStatus: 'online'
      }
    ]
    const historicalStandards: HistoricalStandardEntry[] = [
      {
        jobKey: 'boss:slot2:title:旧硬件专家',
        platform: 'boss',
        accountId: 'slot2',
        accountLabel: '副号2',
        accountName: null,
        accountDisplayName: '副号2',
        jobId: 'hist-1',
        jobTitle: '旧硬件专家',
        prompt: '历史硬核硬件标准',
        calibrationStatus: 'calibrated',
        version: 4,
        updatedAt: '2026-11-20T06:00:00.000Z',
        lastSeenOnlineAt: '2026-11-18T06:00:00.000Z',
        zhiyuStats: null
      }
    ]

    const baseDrawerProps = {
      open: true,
      isDemoMode: false,
      feedbackItems: [],
      metrics: {
        totalRated: 0,
        alignedCount: 0,
        falsePositiveCount: 0,
        falseNegativeCount: 0,
        agreementRate: null
      },
      syncingLive: false,
      liveSyncError: null,
      onClose: vi.fn(),
      onSavePrompt: vi.fn(),
      onDeletePrompt: vi.fn(),
      onSyncLiveJobs: vi.fn()
    }

    // Active section
    const activeDrawerHtml = renderToStaticMarkup(
      createElement(CalibrationDiffDrawer, {
        ...baseDrawerProps,
        items,
        availableJobs,
        historicalStandards,
        configuredAccounts: configured,
        initialRailSection: 'active'
      })
    )
    expect(activeDrawerHtml).toContain('data-testid="calibration-account-filter-strip"')
    expect(activeDrawerHtml).toContain('data-testid="calibration-account-filter-boss:default"')
    expect(activeDrawerHtml).toContain('data-testid="calibration-account-filter-boss:slot2"')
    expect(activeDrawerHtml).toContain('data-testid="calibration-account-filter-boss:slot3"')
    expect(activeDrawerHtml).toContain('data-testid="calibration-account-filter-zhilian:east"')
    expect(activeDrawerHtml).toContain('BOSS·陈帆')
    expect(activeDrawerHtml).toContain('BOSS·副号2')
    expect(activeDrawerHtml).toContain('BOSS·副号3')
    expect(activeDrawerHtml).toContain('data-testid="drawer-active-header-account-badge-boss"')

    // Historical section ALSO shows account strip, card badge, and right header badge
    const historicalDrawerHtml = renderToStaticMarkup(
      createElement(CalibrationDiffDrawer, {
        ...baseDrawerProps,
        items,
        availableJobs,
        historicalStandards,
        configuredAccounts: configured,
        initialRailSection: 'historical'
      })
    )
    expect(historicalDrawerHtml).toContain('data-testid="calibration-account-filter-strip"')
    expect(historicalDrawerHtml).toContain(
      'data-testid="history-card-account-badge-boss:slot2:title:旧硬件专家"'
    )
    expect(historicalDrawerHtml).toContain('data-testid="drawer-history-header-account-badge"')
    expect(historicalDrawerHtml).toContain('BOSS·副号2')
    // P1-1: Historical bind-target dropdown disambiguates same-name active target jobs by platform·account
    expect(historicalDrawerHtml).toContain('[BOSS·陈帆] 硬件工程师（已有条件）')
    expect(historicalDrawerHtml).toContain('[BOSS·副号2] 硬件工程师（已有条件）')

    // Single-account mode hides account filter strip completely (0px)
    const singleDrawerHtml = renderToStaticMarkup(
      createElement(CalibrationDiffDrawer, {
        ...baseDrawerProps,
        items: [items[0]],
        availableJobs: [availableJobs[0]],
        historicalStandards: [],
        configuredAccounts: makeSingleConfiguredAccounts(),
        initialRailSection: 'active'
      })
    )
    expect(singleDrawerHtml).not.toContain('data-testid="calibration-account-filter-strip"')

    // Historical account filtering & real JobPromptStore.bindFromHistory autoPushConfig.enabled=false safety valve
    const filteredHist = filterHistoricalStandardsByAccount(historicalStandards, 'boss:slot2')
    expect(filteredHist.map((h) => h.jobKey)).toEqual(['boss:slot2:title:旧硬件专家'])
    expect(
      filterHistoricalStandardsByAccount(historicalStandards, 'slot2').map((h) => h.jobKey)
    ).toEqual(['boss:slot2:title:旧硬件专家'])
    expect(filterHistoricalStandardsByAccount(historicalStandards, 'boss:default')).toEqual([])

    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'item-369-bind-valve-'))
    try {
      const cfg = new ConfigStore({ hrWorkspace: tmpDir })
      const store = new JobPromptStore({ configStore: cfg })
      const srcSaved = await store.upsert({
        platform: 'boss',
        accountId: 'slot2',
        accountLabel: '副号2',
        jobId: 'hist-1',
        jobTitle: '旧硬件专家',
        prompt: '历史硬核硬件标准（带自动推送配置源）',
        calibrationStatus: 'calibrated',
        autoPushConfig: {
          enabled: true,
          thresholdScore: 85,
          reviewerIds: ['rev-1']
        }
      })
      const bound = await store.bindFromHistory({
        sourceJobKey: srcSaved.jobKey,
        targetPlatform: 'boss',
        targetAccountId: 'default',
        targetAccountLabel: '主号',
        targetJobId: 'j-1',
        targetJobTitle: '硬件工程师'
      })
      expect(bound.item.calibrationStatus).toBe('calibrating')
      expect(bound.item.autoPushConfig?.enabled ?? false).toBe(false)
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined)
    }
  })

  it('E-369-05 (Modal): renders JobPromptsModal config-driven account strip, card/header badges, and suppresses strip in single-account mode', () => {
    const configured = makeMultiConfiguredAccounts()
    const items: JobPromptRecord[] = [
      {
        jobKey: 'boss:default:title:硬件工程师',
        platform: 'boss',
        accountId: 'default',
        accountLabel: '主号',
        accountName: '陈帆',
        accountDisplayName: '陈帆',
        jobId: 'j-1',
        jobTitle: '硬件工程师',
        prompt: 'BOSS主号岗位提示词',
        updatedAt: '2026-12-17T06:00:00.000Z'
      },
      {
        jobKey: 'boss:slot2:title:硬件工程师',
        platform: 'boss',
        accountId: 'slot2',
        accountLabel: '副号2',
        accountName: null,
        accountDisplayName: '副号2',
        jobId: 'j-2',
        jobTitle: '硬件工程师',
        prompt: 'BOSS副号岗位提示词',
        updatedAt: '2026-12-17T06:05:00.000Z'
      }
    ]
    const availableJobs: AvailableJobOption[] = items.map((item) => ({
      jobKey: item.jobKey,
      platform: item.platform,
      accountId: item.accountId,
      accountLabel: item.accountLabel,
      accountName: item.accountName,
      accountDisplayName: item.accountDisplayName,
      jobId: item.jobId,
      jobTitle: item.jobTitle,
      hasPrompt: true,
      source: 'live',
      updatedAt: item.updatedAt,
      jobStatus: 'online'
    }))

    const multiModalHtml = renderToStaticMarkup(
      createElement(JobPromptsModal, {
        open: true,
        onClose: vi.fn(),
        items,
        availableJobs,
        configuredAccounts: configured,
        initialPlatform: 'boss',
        syncingLive: false,
        onSyncLiveJobs: vi.fn(),
        onSave: vi.fn(),
        onDelete: vi.fn()
      })
    )
    expect(multiModalHtml).toContain('data-testid="modal-account-filter-strip"')
    expect(multiModalHtml).toContain('data-testid="modal-account-filter-default"')
    expect(multiModalHtml).toContain('data-testid="modal-account-filter-slot2"')
    expect(multiModalHtml).toContain('data-testid="modal-account-filter-slot3"')
    expect(multiModalHtml).toContain('未登录')
    expect(multiModalHtml).toContain(
      'data-testid="modal-job-card-account-badge-boss:default:title:硬件工程师"'
    )
    expect(multiModalHtml).toContain(
      'data-testid="modal-job-card-account-badge-boss:slot2:title:硬件工程师"'
    )
    expect(multiModalHtml).toContain('data-testid="modal-header-account-badge"')
    // P2-2: Active section tab renders symmetric count badge
    expect(multiModalHtml).toContain('在招岗位 (2)')

    const singleModalHtml = renderToStaticMarkup(
      createElement(JobPromptsModal, {
        open: true,
        onClose: vi.fn(),
        items: [items[0]],
        availableJobs: [availableJobs[0]],
        configuredAccounts: makeSingleConfiguredAccounts(),
        initialPlatform: 'boss',
        syncingLive: false,
        onSyncLiveJobs: vi.fn(),
        onSave: vi.fn(),
        onDelete: vi.fn()
      })
    )
    expect(singleModalHtml).not.toContain('data-testid="modal-account-filter-strip"')
  })

  it('CSS contract: recruiting.css defines Gemini primary/secondary/logged-out tokens reusing platform semantic vars without touching tokens.css', async () => {
    const cssPath = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      '../src/client/styles/recruiting.css'
    )
    const css = await fs.readFile(cssPath, 'utf8')
    expect(css).toContain('.er-acc-badge')
    expect(css).toContain('.er-acc-badge.is-secondary')
    expect(css).toContain('border-style: dashed')
    expect(css).toContain('.er-acc-badge.is-offline')
    expect(css).toContain('.er-acc-pill.is-unlogged')
    expect(css).toContain('var(--plat-boss-fg)')
    expect(css).toContain('var(--plat-zhilian-fg)')
    expect(css).toContain('var(--plat-liepin-fg)')
    expect(css).toContain('var(--plat-51job-fg)')
    expect(css).toContain('.er-account-filter-row')
    // P1-2: Left-rail account filter uses clean flex-wrap instead of hidden horizontal clip
    expect(css).toMatch(/\.er-account-filter-row\s*\{[^}]*flex-wrap:\s*wrap/)
    // P0-1: Batch scope button reveals cleanly on hover/focus-within so 320px rail header never truncates (N)
    expect(css).toContain('.er-batch-group-header:focus-within .er-batch-scope-btn')
    expect(css).toContain('.er-acc-empty-card')
  })

  it('Redline guard: keeps @xs Bot tool registry strictly at 59 tools (58 + recruit_account_bot_provision)', () => {
    expect(ALL_RECRUITING_TOOL_NAMES).toHaveLength(59)
  })
})

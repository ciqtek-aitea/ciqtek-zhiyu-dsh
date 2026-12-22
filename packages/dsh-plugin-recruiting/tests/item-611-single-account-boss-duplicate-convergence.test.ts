import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it } from 'vitest'
import { CalibrationDiffDrawer } from '../src/client/components/CalibrationDiffDrawer.js'
import { ReviewWorkbench } from '../src/client/components/ReviewWorkbench.js'
import {
  aggregateUnifiedJobs,
  collectCalibrationFeedbackSummary,
  computeCalibrationMetrics,
  computePlatformFilterCounts,
  filterCandidatesForCalibrationScope,
  resolveUnifiedJobEntryTarget
} from '../src/client/lib/calibration-utils.js'
import { createDemoDiagnostics } from '../src/client/lib/demo-data.js'
import {
  buildCalibrationTruthSection,
  createFallbackDshToolsModule,
  createRecruitingDshTools
} from '../src/host/dsh-plugin.js'
import { createRecruitingHttpRouter } from '../src/host/http-api.js'
import { createRecruitingHostPlugin } from '../src/host/index.js'
import { ChannelSessionCoordinator } from '../src/host/services/channel-coordinator.js'
import { ConfigStore } from '../src/host/services/config-store.js'
import { JobPromptGenerator } from '../src/host/services/job-prompt-generator.js'
import { JobPromptStore } from '../src/host/services/job-prompt-store.js'
import { SecretStore } from '../src/host/services/secret-store.js'
import { ZhiyuClient } from '../src/host/services/zhiyu-client.js'
import type {
  ArchivedJobSnapshot,
  AvailableJobOption,
  CaptureBatchView,
  ConfiguredAccountsByPlatform,
  JobPromptRecord,
  ReviewCandidate
} from '../src/shared/types.js'

const ACTIVE_BOSS_KM_ID = '1c8e31248215b4910n1939W6ElRW'
const ACTIVE_BOSS_KM_KEY = `boss:${ACTIVE_BOSS_KM_ID}`
const UNIFIED_KM_KEY = 'all:title:客户经理-2b27e8ac'
const BOSS_KM_KEYWORDS = ['科学仪器', '高校资源', '药企', '磁共振', '核磁', '质谱', '流式']

const V5_PROMPT_TEXT = [
  '目标岗位：客户经理（科学仪器销售方向）',
  '【岗位核心画像】',
  '1、具备华东区域高校/科研院所客户资源，客户群以高校、科研院所、检测机构等科研单位为主。',
  '2、能独立负责项目全流程（客户开发、方案沟通、招投标、回款等）。',
  '3、有磁共振（MRI/核磁）、质谱、流式细胞仪或高端分析仪器直销经验者优先。',
  '【明确排除项】',
  '1、年龄不超过35岁，超龄者直接排除。',
  '2、政企、安防、医疗AI软硬件、电力设备、职教、纯IVD耗材等非科研仪器品类不满足门槛。'
].join('\n')

const tempDirs: string[] = []

async function makeTempDir(prefix = 'item-611-'): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await fs.rm(dir, { recursive: true, force: true })
  }
})

function buildSanitizedChuanganFixture() {
  const configuredAccounts: ConfiguredAccountsByPlatform = {
    boss: [
      {
        platform: 'boss',
        accountId: 'default',
        accountLabel: '主账号',
        accountName: 'HR甲',
        displayName: 'HR甲',
        isDefault: true,
        state: 'human_gui'
      }
    ],
    liepin: [
      {
        platform: 'liepin',
        accountId: 'default',
        accountLabel: '主账号',
        accountName: 'HR乙',
        displayName: 'HR乙',
        isDefault: true,
        state: 'human_gui'
      }
    ],
    zhilian: [
      {
        platform: 'zhilian',
        accountId: 'default',
        accountLabel: '主账号',
        accountName: 'HR丙',
        displayName: 'HR丙',
        isDefault: true,
        state: 'human_gui'
      }
    ]
  }

  const unifiedKmRecord: JobPromptRecord = {
    jobKey: UNIFIED_KM_KEY,
    platform: 'all',
    jobId: null,
    jobTitle: '客户经理',
    prompt: V5_PROMPT_TEXT,
    updatedAt: '2026-12-22T11:06:10.092Z',
    jobStatus: 'unknown',
    lastSeenOnlineAt: null,
    platformKeywords: {
      boss: [...BOSS_KM_KEYWORDS]
    },
    calibrationStatus: 'calibrating',
    version: 5,
    revisions: [5, 4, 3, 2, 1].map((v) => ({
      version: v,
      prompt: v === 5 ? V5_PROMPT_TEXT : `历史版本 v${v} 主画像`,
      platformKeywords: { boss: [...BOSS_KM_KEYWORDS] },
      summary: `版本 v${v}`,
      feedbackCount: v === 5 ? 15 : 0,
      createdAt: `2026-12-22T0${v}:00:00.000Z`
    })),
    calibratedAt: null
  }

  const otherBossTitles = [
    'pmo经理',
    '系统工程师-离子阱',
    '结构工程师-真空',
    '应用工程师',
    '电磁设计工程师',
    '低温系统工程师',
    '结构工程师(J10012)',
    '系统工程师',
    '方案经理',
    '系统工程师-互感器'
  ]

  const otherUnifiedItems: JobPromptRecord[] = otherBossTitles.map((title, idx) => ({
    jobKey: `all:title:boss-other-${idx + 1}`,
    platform: 'all',
    jobId: null,
    jobTitle: title,
    prompt: `${title} 核心画像`,
    updatedAt: `2026-12-22T02:0${idx % 9}:00.000Z`,
    jobStatus: 'unknown',
    lastSeenOnlineAt: null,
    calibrationStatus: 'calibrating',
    version: 1
  }))

  const activeBossAvailable: AvailableJobOption[] = [
    {
      jobKey: ACTIVE_BOSS_KM_KEY,
      platform: 'boss',
      jobId: ACTIVE_BOSS_KM_ID,
      jobTitle: '客户经理',
      hasPrompt: false,
      source: 'archived',
      updatedAt: null,
      jobStatus: 'active',
      lastSeenOnlineAt: '2026-12-22T11:43:42.938Z',
      accountId: 'default',
      accountLabel: '主账号',
      accountName: 'HR甲'
    },
    ...otherBossTitles.map((title, idx) => ({
      jobKey: `boss:boss-active-${idx + 1}`,
      platform: 'boss' as const,
      jobId: `boss-active-${idx + 1}`,
      jobTitle: title,
      hasPrompt: false,
      source: 'archived' as const,
      updatedAt: null,
      jobStatus: 'active' as const,
      lastSeenOnlineAt: '2026-12-22T11:43:42.938Z',
      accountId: 'default',
      accountLabel: '主账号',
      accountName: 'HR甲'
    }))
  ]

  const offlineBossKmAvailable: AvailableJobOption[] = Array.from({ length: 6 }, (_, idx) => ({
    jobKey: `boss:offline-km-id-${idx + 1}`,
    platform: 'boss',
    jobId: `offline-km-id-${idx + 1}`,
    jobTitle: '客户经理',
    hasPrompt: false,
    source: 'archived',
    updatedAt: null,
    jobStatus: 'offline',
    lastSeenOnlineAt: '2026-12-17T01:32:08.442Z',
    accountId: 'default',
    accountLabel: '主账号',
    accountName: 'HR甲'
  }))

  const makeCand = (
    uid: string,
    overrides: Partial<ReviewCandidate> = {}
  ): ReviewCandidate => ({
    uid,
    name: `合成候选人_${uid}`,
    platform: 'boss',
    accountId: 'default',
    accountLabel: '主账号',
    accountName: 'HR甲',
    jobTitle: '客户经理',
    jobTitleSource: 'candidate',
    jobKey: ACTIVE_BOSS_KM_ID,
    decision: 'reject',
    aiDecision: 'recommend',
    score: 75,
    summary: '合成摘要',
    evidence: [],
    gaps: [],
    draftReason: 'AI初筛摘要',
    humanVerdict: 'false_positive',
    calibrationNote: '非科研仪器背景，排除',
    calibrationNoteSource: 'hr_manual',
    attachment: { kind: 'none', verified: false },
    pushState: { status: 'idle', requestId: null, batchId: null },
    capturedAt: '2026-12-22T10:00:00.000Z',
    ...overrides
  })

  // 16 calibrated BOSS 客户经理 candidates (1 aligned + 15 false_positive -> 6% agreement, 15 disagreements)
  // + 2 系统工程师-互感器 candidates in the same batch to verify cross-job isolation redline
  const candidates: ReviewCandidate[] = [
    makeCand('km-aligned-1', {
      decision: 'recommend',
      aiDecision: 'recommend',
      humanVerdict: 'aligned',
      calibrationNote: ''
    }),
    ...Array.from({ length: 15 }, (_, idx) =>
      makeCand(`km-fp-${idx + 1}`, {
        calibrationNote: `误报样本${idx + 1}：非高端科研仪器背景`
      })
    ),
    makeCand('hgq-1', {
      jobTitle: '系统工程师-互感器',
      jobKey: '6715715226f62f4c0n1939S-ElRS',
      humanVerdict: 'false_positive',
      calibrationNote: '互感器岗位专属排除理由，绝不可串入客户经理'
    }),
    makeCand('hgq-2', {
      jobTitle: '系统工程师-互感器',
      jobKey: '6715715226f62f4c0n1939S-ElRS',
      humanVerdict: 'aligned',
      calibrationNote: ''
    })
  ]

  const batches: CaptureBatchView[] = [
    {
      batchId: 'batch_boss_sanitized_1',
      batchNumber: 1,
      platform: 'boss',
      accountId: 'default',
      accountLabel: '主账号',
      accountName: 'HR甲',
      jobKey: ACTIVE_BOSS_KM_ID,
      jobTitle: '客户经理',
      roundId: 'boss-khjl-20261222',
      source: 'ai_turn',
      createdAt: '2026-12-22T09:41:16.174Z',
      updatedAt: '2026-12-22T11:11:59.853Z',
      candidateCount: candidates.length,
      isLatest: true,
      candidates
    }
  ]

  return {
    configuredAccounts,
    items: [unifiedKmRecord, ...otherUnifiedItems],
    activeBossAvailable,
    offlineBossKmAvailable,
    candidates,
    batches,
    unifiedKmRecord
  }
}

describe('Item #611: Single-Account BOSS Duplicate Job Convergence & Bot Prompt Truth', () => {
  it('T-611-01: converges 1 active + 6 offline boss 客户经理 + unified all:title v5 into a single unified entry (never splitting ghost blank rows)', () => {
    const fx = buildSanitizedChuanganFixture()

    // Case A: default GET /api/recruiting/job-prompts (includeUnconfiguredOffline=false)
    const unifiedDefault = aggregateUnifiedJobs(
      fx.items,
      fx.activeBossAvailable,
      fx.configuredAccounts
    ).filter((j) => !j.isOfflineOnly)
    const countsDefault = computePlatformFilterCounts(unifiedDefault)
    expect(countsDefault.boss).toBe(11)
    const kmEntriesDefault = unifiedDefault.filter((j) => j.normTitle === '客户经理')
    expect(kmEntriesDefault).toHaveLength(1)
    expect(kmEntriesDefault[0]!.entryKey).toBe('客户经理')
    expect(kmEntriesDefault[0]!.scopedPlatform).toBeUndefined()
    expect(kmEntriesDefault[0]!.version).toBe(5)
    expect(kmEntriesDefault[0]!.hasPrompt).toBe(true)
    expect(kmEntriesDefault[0]!.masterRecord?.jobKey).toBe(UNIFIED_KM_KEY)
    expect(kmEntriesDefault[0]!.linkedPlatformJobIds?.boss).toEqual([ACTIVE_BOSS_KM_ID])

    // Case B: even when all 6 offline boss:* 客户经理 options AND an old offline saved boss prompt coexist
    const offlineSavedLegacyPrompt: JobPromptRecord = {
      jobKey: 'boss:offline-legacy-saved-km',
      platform: 'boss',
      accountId: 'default',
      accountName: 'HR甲',
      jobId: 'offline-legacy-saved-km',
      jobTitle: '客户经理',
      prompt: '历史已下架旧标准',
      updatedAt: '2026-12-12T00:00:00.000Z',
      jobStatus: 'offline',
      calibrationStatus: 'calibrated',
      version: 2
    }
    const allWithOffline = aggregateUnifiedJobs(
      [...fx.items, offlineSavedLegacyPrompt],
      [...fx.activeBossAvailable, ...fx.offlineBossKmAvailable],
      fx.configuredAccounts
    )
    const activeWithOffline = allWithOffline.filter((j) => !j.isOfflineOnly)
    expect(computePlatformFilterCounts(activeWithOffline).boss).toBe(11)
    const kmActive = activeWithOffline.filter((j) => j.normTitle === '客户经理')
    expect(kmActive).toHaveLength(1)
    expect(kmActive[0]!.entryKey).toBe('客户经理')
    expect(kmActive[0]!.masterRecord?.jobKey).toBe(UNIFIED_KM_KEY)
    expect(kmActive[0]!.version).toBe(5)
    // Historical offline saved prompt stays isolated as offline-only (Historical Standard Library)
    const kmOfflineSaved = allWithOffline.find(
      (j) => j.masterRecord?.jobKey === 'boss:offline-legacy-saved-km'
    )
    expect(kmOfflineSaved?.isOfflineOnly).toBe(true)

    // Target resolution with (platform='boss', accountId='default', jobKey='boss:<activeId>')
    // MUST resolve directly to the single unified entry (both with availableJobs loaded and before availableJobs loads)
    const resolvedWithLive = resolveUnifiedJobEntryTarget(
      unifiedDefault,
      {
        jobTitle: '客户经理',
        platform: 'boss',
        accountId: 'default',
        jobKey: ACTIVE_BOSS_KM_KEY
      },
      { configuredAccounts: fx.configuredAccounts }
    )
    expect(resolvedWithLive.ambiguous).toEqual([])
    expect(resolvedWithLive.entry?.entryKey).toBe('客户经理')
    expect(resolvedWithLive.entry?.masterRecord?.jobKey).toBe(UNIFIED_KM_KEY)

    const unifiedBeforeAvailableLoads = aggregateUnifiedJobs(
      fx.items,
      [],
      fx.configuredAccounts
    ).filter((j) => !j.isOfflineOnly)
    const resolvedBeforeLive = resolveUnifiedJobEntryTarget(
      unifiedBeforeAvailableLoads,
      {
        jobTitle: '客户经理',
        platform: 'boss',
        accountId: 'default',
        jobKey: ACTIVE_BOSS_KM_KEY
      },
      { configuredAccounts: fx.configuredAccounts }
    )
    expect(resolvedBeforeLive.ambiguous).toEqual([])
    expect(resolvedBeforeLive.entry?.entryKey).toBe('客户经理')
    expect(resolvedBeforeLive.entry?.masterRecord?.jobKey).toBe(UNIFIED_KM_KEY)
  })

  it('T-611-02: CalibrationDiffDrawer, ReviewWorkbench & HTTP /calibrate converge onto unique v5 客户经理 with all 16 feedback samples and zero cross-job leakage', async () => {
    const fx = buildSanitizedChuanganFixture()

    // 1. CalibrationDiffDrawer opened with explicit BOSS default slot + active real jobKey:
    //    MUST NOT materialize a blank `boss@default::客户经理` ghost card!
    const drawerHtml = renderToStaticMarkup(
      createElement(CalibrationDiffDrawer, {
        open: true,
        configuredAccounts: fx.configuredAccounts,
        initialTab: 'master',
        initialPlatformFilter: 'boss',
        initialAccountId: 'default',
        initialJobKey: ACTIVE_BOSS_KM_KEY,
        initialJobTitle: '客户经理',
        isDemoMode: false,
        items: fx.items,
        availableJobs: [...fx.activeBossAvailable, ...fx.offlineBossKmAvailable],
        candidates: fx.candidates,
        syncingLive: false,
        liveSyncError: null,
        onSyncLiveJobs: async () => undefined,
        onSavePrompt: async () => fx.unifiedKmRecord,
        onDeletePrompt: async () => undefined,
        onClose: () => undefined
      })
    )

    // Exactly 1 客户经理 card (unified), ZERO ghost boss@default card
    expect(drawerHtml).toContain('data-testid="calibration-job-card-客户经理"')
    expect(drawerHtml).not.toContain('calibration-job-card-boss@default::客户经理')
    // BOSS count is 11 (NOT 12!)
    expect(drawerHtml).toContain('BOSS')
    expect(drawerHtml).toContain('>11<')
    expect(drawerHtml).not.toContain('>12<')
    // Right workspace binds v5 master record: v5 badge, 5 revisions, 16 feedback samples (6% agreement, 15 mismatches)
    expect(drawerHtml).toContain('v5')
    expect(drawerHtml).toContain('版本历史 (5)')
    expect(drawerHtml).toContain('纠偏反哺 Diff (16)')
    expect(drawerHtml).toContain('一致率 6%')
    // Zero cross-job leakage from 系统工程师-互感器
    expect(drawerHtml).not.toContain('互感器岗位专属排除理由')

    // 2. ReviewWorkbench viewing BOSS 客户经理 candidate recognizes unified v5 master (NOT draft!)
    const workbenchHtml = renderToStaticMarkup(
      createElement(ReviewWorkbench, {
        candidates: fx.candidates,
        batches: fx.batches,
        configuredAccounts: fx.configuredAccounts,
        jobPromptItems: fx.items,
        availableJobs: [...fx.activeBossAvailable, ...fx.offlineBossKmAvailable],
        activeCandidateUid: 'km-aligned-1',
        activeCandidateBatchId: 'batch_boss_sanitized_1',
        isDemoMode: false,
        loading: false,
        loadError: null,
        selectedUids: new Set(),
        onToggleSelect: () => undefined,
        onToggleSelectAllVisible: () => undefined,
        onClearSelection: () => undefined,
        inspectorOpen: true,
        inspectorTab: 'resume',
        onOpenInspector: () => undefined,
        onCloseInspector: () => undefined,
        onChangeInspectorTab: () => undefined,
        onUpdateCandidate: () => undefined,
        onOpenPushPreview: () => undefined,
        onOpenCalibrationDiff: () => undefined,
        onHandoffToBot: () => undefined,
        diagnostics: createDemoDiagnostics(),
        diagOpen: false,
        diagLoading: false,
        onToggleDiag: () => undefined,
        onRefreshDiag: () => undefined
      })
    )
    expect(workbenchHtml).toContain('校准中 · 6%')
    expect(workbenchHtml).not.toContain('待校准 · 6%')

    // 3. Feedback scope & real HTTP POST /calibrate + PUT /job-prompts/:jobKey keep single unified record (v5 -> v6)
    const scopedCandidates = filterCandidatesForCalibrationScope(fx.candidates, '客户经理', {
      platform: 'boss',
      accountId: null,
      jobKey: UNIFIED_KM_KEY
    })
    const metrics = computeCalibrationMetrics(scopedCandidates)
    expect(metrics.calibratedCount).toBe(16)
    expect(metrics.alignedCount).toBe(1)
    expect(metrics.falsePositiveCount).toBe(15)
    expect(metrics.agreementRate).toBe(6)

    const feedbackSummary = collectCalibrationFeedbackSummary(fx.candidates, '客户经理', {
      platform: 'boss',
      accountId: null,
      jobKey: UNIFIED_KM_KEY
    })
    expect(feedbackSummary.totalCount).toBe(16)
    expect(feedbackSummary.items.every((f) => f.jobTitle === '客户经理')).toBe(true)

    const dir = await makeTempDir('t611-02-http-')
    const configStore = new ConfigStore({ hrWorkspace: dir })
    const jobPromptStore = new JobPromptStore({ configStore })
    const coordinator = new ChannelSessionCoordinator({
      sleep: async () => undefined,
      liepinSessionPath: path.join(dir, 'sessions', 'liepin.json'),
      hrWorkspace: dir
    })
    await jobPromptStore.upsert({
      jobKey: UNIFIED_KM_KEY,
      platform: 'all',
      jobId: null,
      jobTitle: '客户经理',
      prompt: V5_PROMPT_TEXT,
      platformKeywords: { boss: [...BOSS_KM_KEYWORDS] }
    })

    const router = createRecruitingHttpRouter({
      configStore,
      jobPromptStore,
      jobPromptGenerator: new JobPromptGenerator({
        customCalibrator: async () => ({
          provider: 'mock',
          model: 'offline',
          rawText: JSON.stringify({
            revisedPrompt: `${V5_PROMPT_TEXT}\n3、进一步明确仅看科学仪器直销。`,
            changeSummary: ['基于 16 条 BOSS 纠偏收紧科研仪器边界']
          })
        })
      }),
      coordinator,
      zhiyuClient: new ZhiyuClient({
        configStore,
        secretStore: new SecretStore({ filePath: path.join(dir, 'secrets.json') }),
        origin: 'https://zhiyu.example.com'
      })
    })

    const calResp = await router.handleRequest({
      method: 'POST',
      path: '/api/recruiting/job-prompts/calibrate',
      body: {
        jobKey: UNIFIED_KM_KEY,
        jobTitle: '客户经理',
        platform: 'boss',
        currentPrompt: V5_PROMPT_TEXT,
        feedbackItems: feedbackSummary.items
      }
    })
    expect(calResp.status).toBe(200)

    const putResp = await router.handleRequest({
      method: 'PUT',
      path: `/api/recruiting/job-prompts/${encodeURIComponent(UNIFIED_KM_KEY)}`,
      body: {
        platform: 'all',
        jobId: null,
        jobTitle: '客户经理',
        prompt: `${V5_PROMPT_TEXT}\n3、进一步明确仅看科学仪器直销。`,
        platformKeywords: { boss: [...BOSS_KM_KEYWORDS] }
      }
    })
    expect(putResp.status).toBe(200)
    const savedItems = await jobPromptStore.list()
    expect(savedItems.filter((i) => i.jobTitle === '客户经理')).toHaveLength(1)
    expect(savedItems[0]!.jobKey).toBe(UNIFIED_KM_KEY)
    expect(savedItems[0]!.version).toBe(2)
  })

  it('T-611-03: strictly preserves Item #573 isolation for multi-account platforms and simultaneously active distinct real IDs', () => {
    const fx = buildSanitizedChuanganFixture()

    // 3a. Multi-account platform (`default` + `slot-2`): `slot-2` MUST NEVER hijack `all:title:客户经理`
    const multiAccounts: ConfiguredAccountsByPlatform = {
      boss: [
        {
          platform: 'boss',
          accountId: 'default',
          accountName: 'HR甲',
          displayName: 'HR甲',
          isDefault: true,
          state: 'human_gui'
        },
        {
          platform: 'boss',
          accountId: 'slot-2',
          accountName: 'HR副号',
          displayName: 'HR副号',
          isDefault: false,
          state: 'human_gui'
        }
      ]
    }
    const unifiedMulti = aggregateUnifiedJobs([fx.unifiedKmRecord], [], multiAccounts)
    const slot2Res = resolveUnifiedJobEntryTarget(
      unifiedMulti,
      {
        jobTitle: '客户经理',
        platform: 'boss',
        accountId: 'slot-2',
        jobKey: 'boss@slot-2:BK-SLOT2'
      },
      { configuredAccounts: multiAccounts }
    )
    expect(slot2Res.entry).toBeNull()

    const defaultOnMultiRes = resolveUnifiedJobEntryTarget(
      unifiedMulti,
      {
        jobTitle: '客户经理',
        platform: 'boss',
        accountId: 'default',
        jobKey: 'boss:BK-MAIN'
      },
      { configuredAccounts: multiAccounts }
    )
    expect(defaultOnMultiRes.entry).toBeNull()

    // 3b. Single-account platform with TWO simultaneously ACTIVE distinct real IDs stays separated
    const twoActiveBoss: AvailableJobOption[] = [
      {
        jobKey: 'boss:ACT-1',
        platform: 'boss',
        jobId: 'ACT-1',
        jobTitle: '客户经理',
        hasPrompt: false,
        source: 'live_platform',
        updatedAt: null,
        jobStatus: 'active',
        accountId: 'default',
        accountName: 'HR甲'
      },
      {
        jobKey: 'boss:ACT-2',
        platform: 'boss',
        jobId: 'ACT-2',
        jobTitle: '客户经理',
        hasPrompt: false,
        source: 'live_platform',
        updatedAt: null,
        jobStatus: 'active',
        accountId: 'default',
        accountName: 'HR甲'
      }
    ]
    const splitActive = aggregateUnifiedJobs([], twoActiveBoss, fx.configuredAccounts).filter(
      (j) => !j.isOfflineOnly
    )
    expect(splitActive).toHaveLength(2)
    expect(splitActive.map((j) => j.jobId).sort()).toEqual(['ACT-1', 'ACT-2'])
  })

  it('T-611-04: Bot-side JobPromptStore.resolveForJob, recruit_job_prompt_get, and listResolvedActivePromptsSync resolve unified all:title v5 + boss keywords cleanly and prioritize active BOSS jobs', async () => {
    const dir = await makeTempDir('t611-04-bot-')
    const configStore = new ConfigStore({ hrWorkspace: dir })
    const store = new JobPromptStore({ configStore })

    // Seed sanitized Chuangan Neo job-prompts.json on disk:
    // - 1 unified v5 客户经理 (calibrating) with platformKeywords.boss
    // - 5 calibrated Liepin/Zhilian-only all:title:* jobs (NOT active on BOSS)
    // - 1 active BOSS 客户经理 + 6 offline BOSS 客户经理 in archivedJobs
    // - slotSyncMeta["boss:default"].complete = true
    const fx = buildSanitizedChuanganFixture()
    const nonBossCalibratedItems: JobPromptRecord[] = Array.from({ length: 5 }, (_, idx) => ({
      jobKey: `all:title:liepin-only-${idx + 1}`,
      platform: 'all',
      jobId: null,
      jobTitle: `仅猎聘在招定稿岗-${idx + 1}`,
      prompt: `仅猎聘在招岗画像-${idx + 1}`,
      updatedAt: `2026-12-22T09:0${idx}:00.000Z`,
      jobStatus: 'unknown',
      calibrationStatus: 'calibrated',
      version: 3
    }))

    const archivedJobs: ArchivedJobSnapshot[] = [
      {
        jobKey: ACTIVE_BOSS_KM_KEY,
        platform: 'boss',
        jobId: ACTIVE_BOSS_KM_ID,
        jobTitle: '客户经理',
        jobStatus: 'active',
        firstSeenAt: '2026-12-20T01:00:00.000Z',
        lastSeenOnlineAt: '2026-12-22T11:43:42.938Z',
        accountId: 'default',
        accountLabel: '主账号',
        accountName: 'HR甲'
      },
      ...Array.from({ length: 6 }, (_, idx) => ({
        jobKey: `boss:offline-km-id-${idx + 1}`,
        platform: 'boss' as const,
        jobId: `offline-km-id-${idx + 1}`,
        jobTitle: '客户经理',
        jobStatus: 'offline' as const,
        firstSeenAt: '2026-12-12T13:34:38.493Z',
        lastSeenOnlineAt: '2026-12-17T01:32:08.442Z',
        accountId: 'default',
        accountLabel: '主账号',
        accountName: 'HR甲'
      }))
    ]

    await fs.mkdir(configStore.getWorkbenchDir(), { recursive: true, mode: 0o700 })
    await fs.writeFile(
      store.getFilePath(),
      JSON.stringify(
        {
          version: 1,
          updatedAt: '2026-12-22T11:44:53.975Z',
          items: [fx.unifiedKmRecord, ...nonBossCalibratedItems],
          archivedJobs,
          slotSyncMeta: {
            'boss:default': {
              syncedAt: '2026-12-22T11:43:42.938Z',
              complete: true,
              activeJobCount: 1
            }
          }
        },
        null,
        2
      ),
      'utf8'
    )

    // 1. Standard Bot lookup: (platform="boss", accountId="default", jobId=ACTIVE_BOSS_KM_ID, jobTitle="客户经理")
    const rFull = await store.resolveForJob({
      platform: 'boss',
      accountId: 'default',
      jobId: ACTIVE_BOSS_KM_ID,
      jobTitle: '客户经理'
    })
    expect(rFull.hasPrompt).toBe(true)
    expect(rFull.matched?.jobKey).toBe(UNIFIED_KM_KEY)
    expect(rFull.matched?.version).toBe(5)
    expect(rFull.matched?.platformKeywords?.boss).toEqual(BOSS_KM_KEYWORDS)
    expect(rFull.matched?.prompt).toContain('年龄不超过35岁')
    expect(rFull.matched?.prompt).toContain('科学仪器、高校资源、药企、磁共振、核磁、质谱、流式')

    // 2. Raw jobId only (omitting jobTitle) -> bridges active archivedJobs to all:title:客户经理
    const rIdOnly = await store.resolveForJob({
      platform: 'boss',
      accountId: 'default',
      jobId: ACTIVE_BOSS_KM_ID
    })
    expect(rIdOnly.hasPrompt).toBe(true)
    expect(rIdOnly.matched?.jobKey).toBe(UNIFIED_KM_KEY)
    expect(rIdOnly.matched?.platformKeywords?.boss).toEqual(BOSS_KM_KEYWORDS)

    // 3. Prefixed jobKey passed as jobId (`boss:<id>`, omitting jobTitle) -> bridges cleanly too!
    const rPrefixedId = await store.resolveForJob({
      platform: 'boss',
      accountId: 'default',
      jobId: ACTIVE_BOSS_KM_KEY
    })
    expect(rPrefixedId.hasPrompt).toBe(true)
    expect(rPrefixedId.matched?.jobKey).toBe(UNIFIED_KM_KEY)
    expect(rPrefixedId.matched?.platformKeywords?.boss).toEqual(BOSS_KM_KEYWORDS)

    // 4. Fail-closed on cross-platform prefixed jobKey
    const rCrossPlat = await store.resolveForJob({
      platform: 'zhilian',
      accountId: 'default',
      jobId: ACTIVE_BOSS_KM_KEY
    })
    expect(rCrossPlat.hasPrompt).toBe(false)
    expect(rCrossPlat.matched).toBeNull()

    // 5. listResolvedActivePromptsSync({ platform: 'boss', accountId: 'default' }) MUST rank
    //    confirmed-active BOSS 客户经理 BEFORE calibrated non-BOSS all:title:* jobs
    const bossTruthEntries = store.listResolvedActivePromptsSync({
      platform: 'boss',
      accountId: 'default',
      disabledPlatforms: []
    })
    expect(bossTruthEntries[0]?.jobTitle).toBe('客户经理')
    expect(bossTruthEntries[0]?.jobKey).toBe(UNIFIED_KM_KEY)
    expect(bossTruthEntries[0]?.jobId).toBe(ACTIVE_BOSS_KM_ID)
    expect(bossTruthEntries[0]?.platformKeywords?.boss).toEqual(BOSS_KM_KEYWORDS)

    const truthSection = buildCalibrationTruthSection({
      entries: bossTruthEntries,
      targetPlatform: 'boss',
      disabledPlatforms: []
    })
    expect(truthSection).toContain('客户经理')
    expect(truthSection).toContain(ACTIVE_BOSS_KM_ID)
    expect(truthSection).toContain('科学仪器、高校资源、药企、磁共振、核磁、质谱、流式')

    // 6. Real `recruit_job_prompt_get` DSH tool returns unified v5 + BOSS keywords
    const host = createRecruitingHostPlugin({
      hrWorkspace: dir,
      sleep: async () => undefined,
      cliExecutor: async () => ({ exitCode: 0, stdout: '{}', stderr: '' })
    })
    try {
      const tools = createRecruitingDshTools(host, createFallbackDshToolsModule())
      const promptTool = tools.find((t) => t.name === 'recruit_job_prompt_get')!
      const toolRes = (await promptTool.execute(
        {
          platform: 'boss',
          account: 'default',
          jobId: ACTIVE_BOSS_KM_ID,
          jobTitle: '客户经理'
        },
        {
          callId: 'c-611-1',
          name: 'recruit_job_prompt_get',
          arguments: {},
          signal: new AbortController().signal
        }
      )) as {
        hasPrompt: boolean
        matched: {
          jobKey: string
          version: number
          prompt: string
          platformKeywords?: Record<string, string[]>
        } | null
      }
      expect(toolRes.hasPrompt).toBe(true)
      expect(toolRes.matched?.jobKey).toBe(UNIFIED_KM_KEY)
      expect(toolRes.matched?.version).toBe(5)
      expect(toolRes.matched?.platformKeywords?.boss).toEqual(BOSS_KM_KEYWORDS)
      expect(toolRes.matched?.prompt).toContain('年龄不超过35岁')
    } finally {
      host.dispose()
    }
  })
})

import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it } from 'vitest'
import { WebviewNavControls } from '../src/client/components/MultiPageWebviewStack.js'
import {
  ReviewWorkbench,
  toggleOriginalAttachmentFilter
} from '../src/client/components/ReviewWorkbench.js'
import {
  filterCaptureBatches,
  type ReviewFilterState
} from '../src/client/lib/review-utils.js'
import {
  BOTS_PANEL_FULLWIDTH_ATTR,
  BOTS_RAIL_COLLAPSED_ATTR
} from '../src/client/lib/bots-panel-bridge.js'
import {
  getBrowserTabUrlStorageKey,
  isEphemeralAuthCallbackUrl,
  loadRememberedBrowserUrl,
  saveRememberedBrowserUrl,
  type BrowserTabMemoryChannel,
  type StorageLike
} from '../src/client/lib/browser-tab-url-memory.js'
import {
  applyEmbeddedFullWidthToPanel,
  cycleWebviewZoomFactor,
  formatWebviewZoomLabel,
  getEmbeddedFullWidth,
  getWebviewZoomStorageKey,
  loadWebviewZoomFactor,
  registerEmbeddedFullWidthConsumer,
  resetEmbeddedFullWidthForTests,
  saveWebviewZoomFactor,
  subscribeEmbeddedFullWidth,
  toggleEmbeddedFullWidth,
  WEBVIEW_ZOOM_STEPS
} from '../src/client/lib/embedded-viewport-controls.js'
import {
  apply as applyRecruitingPlugin,
  buildRecruitingSystemPrompt,
  createFallbackDshToolsModule,
  DINGTALK_HM_SESSION_MARKER,
  ZP_PRODUCT_CAPABILITY_GUIDE,
  type DshCordisContext,
  type DshSystemPromptSection,
  type DshSystemPromptServiceLike
} from '../src/host/dsh-plugin.js'
import { ALL_RECRUITING_TOOL_NAMES } from '../src/host/services/commission-isolation.js'
import type { CaptureBatchView, ReviewCandidate } from '../src/shared/types.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(__dirname, '..', '..', '..')

function createMemoryStorage(): StorageLike & { store: Map<string, string> } {
  const store = new Map<string, string>()
  return {
    store,
    getItem: (key) => store.get(key) ?? null,
    setItem: (key, value) => {
      store.set(key, value)
    },
    removeItem: (key) => {
      store.delete(key)
    }
  }
}

function makeSampleCandidate(): ReviewCandidate {
  return {
    uid: 'cand-238-1',
    name: '陈明远',
    platform: 'liepin',
    decision: 'recommend',
    aiDecision: 'recommend',
    score: 88,
    summary: '资深光学工程研发背景',
    evidence: [{ claim: '光学研发', sourceQuote: '负责激光光学系统设计' }],
    gaps: [],
    draftReason: '高度匹配',
    attachment: {
      kind: 'original_attachment',
      verified: true,
      localPath: '/tmp/chen.pdf',
      sha256: 'deadbeef',
      filename: '陈明远.pdf'
    },
    pushState: { status: 'not_pushed', requestId: null, batchId: null },
    roundId: 'round-238',
    jobTitle: '光学工程师',
    sourcingChannel: 'recommend'
  }
}

// ---------------------------------------------------------------------------
// 1. Calibration Workbench Left Sidebar Filter Layout
// ---------------------------------------------------------------------------
describe('Item #238-1: Calibration sidebar 4-row filter layout (Search + 有原件 on Row 1, AI decision row removed)', () => {
  it('places 📎 有原件 beside the search bar on Row 1, deletes the AI decision filter row, keeps 平台/来源/人工 rows visible with whitespace-nowrap shrink-0, and preserves card AI badges', async () => {
    const sampleCandidate = makeSampleCandidate()
    const sampleBatch: CaptureBatchView = {
      batchId: 'batch-238',
      batchNumber: 1,
      platform: 'liepin',
      jobTitle: '光学工程师',
      roundId: 'round-238',
      source: 'ai_turn',
      createdAt: '2026-12-11T10:00:00.000Z',
      updatedAt: '2026-12-11T10:00:00.000Z',
      candidateCount: 1,
      isLatest: true,
      candidates: [sampleCandidate]
    }

    const html = renderToStaticMarkup(
      createElement(ReviewWorkbench, {
        candidates: [sampleCandidate],
        batches: [sampleBatch],
        activeBatchScope: 'all',
        onChangeBatchScope: () => undefined,
        isDemoMode: false,
        loading: false,
        selectedUids: new Set(),
        onToggleSelect: () => undefined,
        onToggleSelectAllVisible: () => undefined,
        onClearSelection: () => undefined,
        inspectorOpen: false,
        activeCandidateUid: sampleCandidate.uid,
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
        onOpenZhiyuBatch: () => undefined
      })
    )

    // Row 1 holds Search input (flex-1 min-w-0) + single compact 📎 有原件 toggle side-by-side
    const row1Match = html.match(
      /<div[^>]*data-testid="search-and-att-row"[^>]*>([\s\S]*?)<\/div>\s*<div[^>]*class="er-platform-strip"/
    )
    expect(row1Match).not.toBeNull()
    expect(row1Match![0]).toContain('flex items-center gap-1.5')
    const row1Html = row1Match![1] ?? ''
    expect(row1Html).toContain('er-search-box flex-1 min-w-0')
    expect(row1Html).toContain('aria-label="搜索候选人"')

    const attToggleMatch = row1Html.match(
      /<button[^>]*data-testid="att-filter-has"[^>]*>([\s\S]*?)<\/button>/
    )
    expect(attToggleMatch).not.toBeNull()
    expect(attToggleMatch![0]).toContain('er-att-toggle')
    expect(attToggleMatch![0]).toContain('shrink-0')
    expect(attToggleMatch![0]).toContain('whitespace-nowrap')
    expect(attToggleMatch![0]).toContain('aria-pressed="false"')
    expect(attToggleMatch![1]).toContain('<svg')
    expect(attToggleMatch![1]).toContain('>有原件<')

    // AI decision filter row (全部 | 推荐 | 待核 | 排除) and extra 原件 row are completely removed
    expect(html).not.toContain('data-testid="decision-filter-row"')
    expect(html).not.toContain('data-testid="subfilter-row"')
    expect(html).not.toContain('data-testid="decision-filter-recommend"')
    expect(html).not.toContain('data-testid="decision-filter-review"')
    expect(html).not.toContain('data-testid="decision-filter-reject"')
    expect(html).not.toContain('aria-label="按 AI 结论筛选"')
    expect(html).not.toContain('data-testid="attachment-filter-row"')
    expect(html).not.toContain('data-testid="att-filter-all"')
    expect(html).not.toContain('data-testid="att-filter-online"')

    // All 4 rows remain directly visible in exact order: Search+有原件 -> 平台 -> 来源 -> 人工
    const row1Idx = html.indexOf('data-testid="search-and-att-row"')
    const attIdx = html.indexOf('data-testid="att-filter-has"')
    const platIdx = html.indexOf('aria-label="按渠道筛选"')
    const srcIdx = html.indexOf('data-testid="source-channel-filter"')
    const humIdx = html.indexOf('data-testid="human-filter-row"')
    expect(row1Idx).toBeGreaterThan(-1)
    expect(attIdx).toBeGreaterThan(row1Idx)
    expect(platIdx).toBeGreaterThan(attIdx)
    expect(srcIdx).toBeGreaterThan(platIdx)
    expect(humIdx).toBeGreaterThan(srcIdx)

    // Filter controls section contains no 推荐/待核/排除 decision pills and no 仅在线
    const metaIdx = html.indexOf('er-rail-meta')
    expect(metaIdx).toBeGreaterThan(humIdx)
    const filterSection = html.slice(row1Idx, metaIdx)
    expect(filterSection).not.toContain('待核')
    expect(filterSection).not.toContain('排除')
    expect(filterSection).not.toContain('仅在线')
    expect(filterSection).toContain('猎聘')
    expect(filterSection).toContain('BOSS')
    expect(filterSection).toContain('智联')
    expect(filterSection).toContain('51job')
    expect(filterSection).toContain('推荐池')
    expect(filterSection).toContain('搜索')
    expect(filterSection).toContain('主动沟通')
    expect(filterSection).toContain('认同')
    expect(filterSection).toContain('不合适')
    expect(filterSection).toContain('未审')

    // Every filter label & button across all 4 rows has whitespace-nowrap shrink-0
    const buttonTags = filterSection.match(/<button[^>]*>/g) ?? []
    expect(buttonTags.length).toBe(14)
    for (const tag of buttonTags) {
      if (
        tag.includes('er-seg-btn') ||
        tag.includes('er-att-toggle') ||
        tag.includes('er-source-filter-btn')
      ) {
        expect(tag).toContain('whitespace-nowrap')
        expect(tag).toContain('shrink-0')
      }
    }
    const labelSpans = filterSection.match(/<span[^>]*er-source-filter-label[^>]*>/g) ?? []
    expect(labelSpans.length).toBe(2)
    for (const spanTag of labelSpans) {
      expect(spanTag).toContain('whitespace-nowrap')
      expect(spanTag).toContain('shrink-0')
    }

    // Candidate card AI score/decision badge remains intact
    const candidateSection = html.slice(metaIdx)
    expect(candidateSection).toContain('陈明远')
    expect(candidateSection).toContain('88')

    // CSS aligns .er-att-toggle height & border-radius identically with .er-search-input
    const css = await fs.readFile(
      path.join(REPO_ROOT, 'packages', 'dsh-plugin-recruiting', 'src', 'client', 'styles', 'recruiting.css'),
      'utf8'
    )
    const searchInputRule = css.match(/\.dsh-recruiting-root \.er-search-input \{([\s\S]*?)\}/)?.[1] ?? ''
    const attToggleRule = css.match(/\.dsh-recruiting-root \.er-att-toggle \{([\s\S]*?)\}/)?.[1] ?? ''
    expect(searchInputRule).toContain('height: 30px;')
    expect(searchInputRule).toContain('border-radius: var(--radius-sm);')
    expect(attToggleRule).toContain('height: 30px;')
    expect(attToggleRule).toContain('border-radius: var(--radius-sm);')
  })

  it('toggles 📎 有原件 cleanly between all and verified original attachments only', () => {
    const withOriginal = makeSampleCandidate()
    const onlineOnly: ReviewCandidate = {
      ...makeSampleCandidate(),
      uid: 'cand-238-online',
      name: '林致远',
      attachment: {
        kind: 'online_card',
        verified: false,
        localPath: null,
        sha256: null,
        filename: null
      }
    }
    const batch: CaptureBatchView = {
      batchId: 'batch-238-toggle',
      batchNumber: 1,
      platform: 'liepin',
      jobTitle: '光学工程师',
      roundId: 'round-238',
      source: 'ai_turn',
      createdAt: '2026-12-11T10:00:00.000Z',
      updatedAt: '2026-12-11T10:00:00.000Z',
      candidateCount: 2,
      isLatest: true,
      candidates: [withOriginal, onlineOnly]
    }

    const initialFilters: ReviewFilterState = {
      platform: 'all',
      sourcingChannel: 'all',
      jobTitle: 'all',
      decision: 'all',
      humanFilter: 'all',
      attachmentFilter: 'all',
      onlyWithAttachment: false,
      onlyWithOriginalResume: false,
      searchQuery: ''
    }

    // Default: both candidates visible
    expect(filterCaptureBatches([batch], initialFilters)[0]?.candidates.map((c) => c.uid)).toEqual([
      'cand-238-1',
      'cand-238-online'
    ])

    // 1st click: only verified original attachments
    const onlyFilters = toggleOriginalAttachmentFilter(initialFilters)
    expect(onlyFilters.attachmentFilter).toBe('has_attachment')
    expect(onlyFilters.onlyWithAttachment).toBe(true)
    expect(filterCaptureBatches([batch], onlyFilters)[0]?.candidates.map((c) => c.uid)).toEqual([
      'cand-238-1'
    ])

    // 2nd click: toggles back to all
    const restoredFilters = toggleOriginalAttachmentFilter(onlyFilters)
    expect(restoredFilters.attachmentFilter).toBe('all')
    expect(restoredFilters.onlyWithAttachment).toBe(false)
    expect(filterCaptureBatches([batch], restoredFilters)[0]?.candidates.map((c) => c.uid)).toEqual([
      'cand-238-1',
      'cand-238-online'
    ])
  })
})

// ---------------------------------------------------------------------------
// 2. MacBook Neo Small-Screen Adaptation: Zoom Control & Full-Width Focus Mode
// ---------------------------------------------------------------------------
describe('Item #238-2: Webview zoom control & full-width focus mode', () => {
  afterEach(() => {
    resetEmbeddedFullWidthForTests()
  })

  it('cycles zoom factors 100% -> 90% -> 85% -> 75% -> 100% and persists per-platform in localStorage', () => {
    expect(WEBVIEW_ZOOM_STEPS).toEqual([1, 0.9, 0.85, 0.75])
    expect(cycleWebviewZoomFactor(1)).toBe(0.9)
    expect(cycleWebviewZoomFactor(0.9)).toBe(0.85)
    expect(cycleWebviewZoomFactor(0.85)).toBe(0.75)
    expect(cycleWebviewZoomFactor(0.75)).toBe(1)
    expect(formatWebviewZoomLabel(0.85)).toBe('85%')
    expect(formatWebviewZoomLabel(1)).toBe('100%')

    const storage = createMemoryStorage()
    expect(loadWebviewZoomFactor('liepin', storage)).toBe(1)
    saveWebviewZoomFactor('liepin', 0.85, storage)
    saveWebviewZoomFactor('boss', 0.75, storage)

    expect(storage.store.get(getWebviewZoomStorageKey('liepin'))).toBe('0.85')
    expect(storage.store.get(getWebviewZoomStorageKey('boss'))).toBe('0.75')
    expect(loadWebviewZoomFactor('liepin', storage)).toBe(0.85)
    expect(loadWebviewZoomFactor('boss', storage)).toBe(0.75)
    expect(loadWebviewZoomFactor('zhilian', storage)).toBe(1)

    storage.store.set(getWebviewZoomStorageKey('beisen'), 'not-a-number')
    expect(loadWebviewZoomFactor('beisen', storage)).toBe(1)
  })

  it('renders compact zoom and full-width toggle buttons in WebviewNavControls', () => {
    const htmlDefault = renderToStaticMarkup(
      createElement(WebviewNavControls, {
        testIdPrefix: 'liepin',
        navState: {
          canGoBack: false,
          canGoForward: false,
          isLoading: false,
          subTabCount: 0,
          activeTabId: 'primary'
        },
        onGoBack: () => undefined,
        onGoForward: () => undefined,
        onReload: () => undefined,
        zoomFactor: 0.85,
        onCycleZoom: () => undefined,
        fullWidth: false,
        onToggleFullWidth: () => undefined
      })
    )
    expect(htmlDefault).toContain('data-testid="liepin-zoom-btn"')
    expect(htmlDefault).toContain('85%')
    expect(htmlDefault).toContain('切换页面缩放（小屏适配：100%/90%/85%/75%）')
    expect(htmlDefault).toContain('data-testid="liepin-fullwidth-btn"')
    expect(htmlDefault).toContain('>全宽<')
    expect(htmlDefault).toContain('whitespace-nowrap')

    const htmlFullWidth = renderToStaticMarkup(
      createElement(WebviewNavControls, {
        testIdPrefix: 'liepin',
        navState: {
          canGoBack: false,
          canGoForward: false,
          isLoading: false,
          subTabCount: 0,
          activeTabId: 'primary'
        },
        onGoBack: () => undefined,
        onGoForward: () => undefined,
        onReload: () => undefined,
        zoomFactor: 1,
        onCycleZoom: () => undefined,
        fullWidth: true,
        onToggleFullWidth: () => undefined
      })
    )
    expect(htmlFullWidth).toContain('>恢复侧栏<')
  })

  it('toggles left rail collapse reversibly and auto-restores when last embedded tab unmounts', () => {
    const observed: boolean[] = []
    const unsub = subscribeEmbeddedFullWidth((v) => observed.push(v))

    const panelAttrs = new Map<string, string>()
    const railAttrs = new Map<string, string>()
    const fakePanel = {
      setAttribute: (k: string, v: string) => panelAttrs.set(k, v),
      removeAttribute: (k: string) => panelAttrs.delete(k),
      getAttribute: (k: string) => panelAttrs.get(k) ?? null
    } as unknown as HTMLElement
    const fakeRail = {
      style: { display: 'flex' },
      setAttribute: (k: string, v: string) => railAttrs.set(k, v),
      removeAttribute: (k: string) => railAttrs.delete(k),
      getAttribute: (k: string) => railAttrs.get(k) ?? null,
      hasAttribute: (k: string) => railAttrs.has(k)
    } as unknown as HTMLElement

    const releaseTab1 = registerEmbeddedFullWidthConsumer()
    const releaseTab2 = registerEmbeddedFullWidthConsumer()

    expect(getEmbeddedFullWidth()).toBe(false)
    expect(toggleEmbeddedFullWidth()).toBe(true)
    applyEmbeddedFullWidthToPanel(fakePanel, fakeRail, true)
    expect(panelAttrs.get(BOTS_PANEL_FULLWIDTH_ATTR)).toBe('true')
    expect(railAttrs.get(BOTS_RAIL_COLLAPSED_ATTR)).toBe('true')
    expect(fakeRail.style.display).toBe('none')

    // Unmounting 1 of 2 embedded tabs keeps full-width while another tab remains mounted
    releaseTab1()
    expect(getEmbeddedFullWidth()).toBe(true)

    // Unmounting the final embedded tab MUST auto-restore fullWidth -> false
    releaseTab2()
    expect(getEmbeddedFullWidth()).toBe(false)
    applyEmbeddedFullWidthToPanel(fakePanel, fakeRail, false)
    expect(panelAttrs.has(BOTS_PANEL_FULLWIDTH_ATTR)).toBe(false)
    expect(railAttrs.has(BOTS_RAIL_COLLAPSED_ATTR)).toBe(false)
    expect(fakeRail.style.display).toBe('flex')
    expect(observed).toEqual([true, false])

    unsub()
  })

  it('verifies bots-panel-bridge auto-restores rail when switching back to Bots chat or unmounting', async () => {
    const bridgeSrc = await fs.readFile(
      path.join(REPO_ROOT, 'packages', 'dsh-plugin-recruiting', 'src', 'client', 'lib', 'bots-panel-bridge.ts'),
      'utf8'
    )
    expect(bridgeSrc).toContain('subscribeEmbeddedFullWidth')
    expect(bridgeSrc).toContain("if (nextView === 'none' || nextView === 'calibration')")
    expect(bridgeSrc).toContain('applyEmbeddedFullWidthToPanel(mountedPanel, mountedRail, false)')
  })
})

// ---------------------------------------------------------------------------
// 3. URL Memory Ephemeral SSO / Ticket Filter (Write + Read Self-Heal)
// ---------------------------------------------------------------------------
describe('Item #238-3: Filter ephemeral/one-time SSO ticket URLs on save and cold-start read', () => {
  it('detects all ephemeral SSO/OAuth/CAS query params, hash params, and callback paths', () => {
    const ephemeralUrls = [
      'https://lpt.liepin.com/?ticket=ST-expired-liepin-123',
      'https://lpt.liepin.com/recommend?TICKET=UPPER_CASE_TICKET',
      'https://lpt.liepin.com/recommend?st=ST-cas-999',
      'https://lpt.liepin.com/recommend?code=oauth-123',
      'https://lpt.liepin.com/recommend?token=tok-123',
      'https://lpt.liepin.com/recommend?access_token=at-123',
      'https://lpt.liepin.com/recommend?id_token=id-123',
      'https://lpt.liepin.com/recommend?auth_token=au-123',
      'https://lpt.liepin.com/recommend?sso_token=sso-123',
      'https://lpt.liepin.com/recommend?nonce=n-123',
      'https://lpt.liepin.com/recommend?state=csrf-123',
      'https://lpt.liepin.com/recommend?sig=abc',
      'https://lpt.liepin.com/recommend?signature=def',
      'https://lpt.liepin.com/recommend?lt=LT-login-ticket',
      'https://lpt.liepin.com/recommend?cas_ticket=CT-789',
      'https://lpt.liepin.com/#ticket=ST-hash-only',
      'https://lpt.liepin.com/#/home?ticket=ST-hash-query',
      'https://lpt.liepin.com/sso',
      'https://lpt.liepin.com/oauth/authorize',
      'https://lpt.liepin.com/callback',
      'https://lpt.liepin.com/auth/callback',
      'https://lpt.liepin.com/login/callback',
      'https://lpt.liepin.com/passport/login',
      'https://lpt.liepin.com/cas/login',
      'https://lpt.liepin.com/ticket'
    ]
    for (const u of ephemeralUrls) {
      expect(isEphemeralAuthCallbackUrl(u), `expected ephemeral: ${u}`).toBe(true)
    }

    const cleanUrls = [
      'https://lpt.liepin.com/',
      'https://lpt.liepin.com/recommend?tab=new&page=2',
      'https://www.zhipin.com/web/chat/recommend?ka=header',
      'https://rd6.zhaopin.com/app/position?tab=online',
      'https://ehire.51job.com/Candidate/SearchResume.aspx?page=2',
      'https://cloud.italent.cn/Recruitment/CandidateList?jobId=42',
      'https://zhiyu.ciqtek.com/batches/batch_01',
      'https://commission.ciqtek.com/reviews?month=2026-12'
    ]
    for (const u of cleanUrls) {
      expect(isEphemeralAuthCallbackUrl(u), `expected clean: ${u}`).toBe(false)
    }
  })

  it('rejects ephemeral SSO URLs on save (preserving previous valid URL) and self-heals stale localStorage on read across all 7 channels', () => {
    const channelFixtures: ReadonlyArray<{
      readonly channel: BrowserTabMemoryChannel
      readonly cleanUrl: string
      readonly poisonedUrl: string
    }> = [
      {
        channel: 'liepin',
        cleanUrl: 'https://lpt.liepin.com/recommend?tab=new',
        poisonedUrl: 'https://lpt.liepin.com/?ticket=ST-expired-hr-chuangan'
      },
      {
        channel: 'boss',
        cleanUrl: 'https://www.zhipin.com/web/chat/recommend',
        poisonedUrl: 'https://www.zhipin.com/web/chat/recommend?sso_token=expired'
      },
      {
        channel: 'zhilian',
        cleanUrl: 'https://rd6.zhaopin.com/app/position',
        poisonedUrl: 'https://rd6.zhaopin.com/auth/callback?code=expired&state=xyz'
      },
      {
        channel: '51job',
        cleanUrl: 'https://ehire.51job.com/Candidate/SearchResume.aspx',
        poisonedUrl: 'https://ehire.51job.com/cas/login?lt=LT-123'
      },
      {
        channel: 'beisen',
        cleanUrl: 'https://cloud.italent.cn/Recruitment/CandidateList',
        poisonedUrl: 'https://cloud.italent.cn/Recruitment/Index?cas_ticket=CT-999'
      },
      {
        channel: 'zhiyu',
        cleanUrl: 'https://zhiyu.ciqtek.com/batches/b-1',
        poisonedUrl: 'https://zhiyu.ciqtek.com/login/callback?id_token=expired'
      },
      {
        channel: 'commission',
        cleanUrl: 'https://commission.ciqtek.com/dashboard',
        poisonedUrl: 'https://commission.ciqtek.com/oauth/callback?access_token=expired'
      }
    ]

    for (const fx of channelFixtures) {
      const storage = createMemoryStorage()
      const key = getBrowserTabUrlStorageKey(fx.channel)

      // 1. Save clean URL, then attempt to overwrite with poisoned URL -> rejected, clean URL kept
      expect(saveRememberedBrowserUrl(fx.channel, fx.cleanUrl, { storage })).toBe(fx.cleanUrl)
      expect(saveRememberedBrowserUrl(fx.channel, fx.poisonedUrl, { storage })).toBeNull()
      expect(loadRememberedBrowserUrl(fx.channel, { storage })).toBe(fx.cleanUrl)

      // 2. Simulate pre-existing poisoned URL already in localStorage on cold start -> auto-deleted & returns null
      storage.store.set(key, fx.poisonedUrl)
      expect(loadRememberedBrowserUrl(fx.channel, { storage })).toBeNull()
      expect(storage.store.has(key)).toBe(false)
    }
  })
})

// ---------------------------------------------------------------------------
// 4. @zp Product-Capability Soul & Runtime Prompt Upgrade (Strict Isolation)
// ---------------------------------------------------------------------------
describe('Item #238-4: @zp product-capability runtime prompt & soul isolation', () => {
  const FORBIDDEN_INTERNAL_CODE_TERMS = [
    'TalentPoolStore',
    'CaptureBatchStore',
    'SHA-256',
    'enabledAt',
    'sourceRunId',
    'dsh-plugin'
  ] as const

  it('includes all 7 business blocks in pure business Chinese with zero internal code terms', () => {
    for (const forbidden of FORBIDDEN_INTERNAL_CODE_TERMS) {
      expect(ZP_PRODUCT_CAPABILITY_GUIDE).not.toContain(forbidden)
    }
    expect(ZP_PRODUCT_CAPABILITY_GUIDE).toContain('审阅台准入铁律')
    expect(ZP_PRODUCT_CAPABILITY_GUIDE).toContain('有原件/仅在线')
    expect(ZP_PRODUCT_CAPABILITY_GUIDE).toContain('全部批次 + 有原件')
    expect(ZP_PRODUCT_CAPABILITY_GUIDE).toContain('最多 5 人横向对比')
    expect(ZP_PRODUCT_CAPABILITY_GUIDE).toContain('定稿移交 @zp')
    expect(ZP_PRODUCT_CAPABILITY_GUIDE).toContain('收到已验证附件原件自动发起知遇业务筛选')
    expect(ZP_PRODUCT_CAPABILITY_GUIDE).toContain('小屏缩放（100%/90%/85%/75%）')
    expect(ZP_PRODUCT_CAPABILITY_GUIDE).toContain('一键全宽专注')
    expect(ZP_PRODUCT_CAPABILITY_GUIDE).toContain('销售提成专员 @xs 完全隔离')
    expect(ZP_PRODUCT_CAPABILITY_GUIDE).toContain('外部钉钉用人部门面试官会话严禁透露')
  })

  it('injects ZP_PRODUCT_CAPABILITY_GUIDE ONLY for @zp dispatcher, never for specialists, @xs, or [DINGTALK_HM_SESSION]', () => {
    const zpPrompt = buildRecruitingSystemPrompt(true, { isDispatcher: true })
    expect(zpPrompt).toContain(ZP_PRODUCT_CAPABILITY_GUIDE)

    const specialistPrompt = buildRecruitingSystemPrompt(true, { isDispatcher: false })
    expect(specialistPrompt).not.toContain(ZP_PRODUCT_CAPABILITY_GUIDE)

    const commissionPrompt = buildRecruitingSystemPrompt(true, {
      isDispatcher: true,
      isCommissionSession: true
    })
    expect(commissionPrompt).not.toContain(ZP_PRODUCT_CAPABILITY_GUIDE)

    const hmPrompt = buildRecruitingSystemPrompt(true, {
      isDispatcher: true,
      isDingTalkHmSession: true
    })
    expect(hmPrompt).not.toContain(ZP_PRODUCT_CAPABILITY_GUIDE)
  })

  it('scopes runtime systemPrompt per agent via ctx.agents and strips guide live on [DINGTALK_HM_SESSION] turn', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'item-238-prompt-'))
    const dshHome = path.join(tmpRoot, '.dsh')
    const botsCacheDir = path.join(dshHome, 'cache', 'bots')
    await fs.mkdir(botsCacheDir, { recursive: true })
    await fs.writeFile(
      path.join(botsCacheDir, 'bots.json'),
      JSON.stringify({
        bots: [
          { id: 'bot-zp', handle: 'zp', name: '招聘总控', role: 'primary', sessionId: 'sess-zp' },
          { id: 'bot-boss', handle: 'boss', name: 'BOSS直聘寻聘专员', role: 'bot', sessionId: 'sess-boss' },
          {
            id: 'bot-xs',
            handle: 'xs',
            name: '销售提成专员',
            role: 'bot',
            sessionId: 'sess-xs',
            tools: { deny: [...ALL_RECRUITING_TOOL_NAMES] }
          }
        ]
      }),
      'utf8'
    )

    const disposers: Array<() => void> = []
    const eventHandlers = new Map<string, Array<(...args: unknown[]) => unknown>>()
    const makePromptStore = () => {
      const active: Array<DshSystemPromptSection & { disposed: boolean }> = []
      const svc: DshSystemPromptServiceLike = {
        section: (sec) => {
          const entry = { ...sec, disposed: false }
          active.push(entry)
          return () => {
            entry.disposed = true
          }
        }
      }
      return {
        svc,
        latestActive: (name?: string) =>
          [...active]
            .reverse()
            .find((s) => !s.disposed && (name === undefined || s.name === name)),
        activeNames: () => active.filter((s) => !s.disposed).map((s) => s.name)
      }
    }

    const zpPromptStore = makePromptStore()
    const bossPromptStore = makePromptStore()
    const xsPromptStore = makePromptStore()

    const mockAgents = [
      { id: 'sess-zp', session: { id: 'sess-zp' }, ctx: { systemPrompt: zpPromptStore.svc } },
      { id: 'sess-boss', session: { id: 'sess-boss' }, ctx: { systemPrompt: bossPromptStore.svc } },
      { id: 'sess-xs', session: { id: 'sess-xs' }, ctx: { systemPrompt: xsPromptStore.svc } }
    ]

    const ctx: DshCordisContext = {
      tools: {
        register: () => () => undefined,
        guard: () => () => undefined
      },
      agents: {
        list: () => mockAgents
      } as unknown as DshCordisContext['agents'],
      on: (event, listener) => {
        const list = eventHandlers.get(event) ?? []
        list.push(listener)
        eventHandlers.set(event, list)
        return () => {
          const cur = eventHandlers.get(event) ?? []
          eventHandlers.set(
            event,
            cur.filter((fn) => fn !== listener)
          )
        }
      },
      effect: (cb) => {
        const cleanup = cb()
        if (typeof cleanup === 'function') disposers.push(cleanup)
        return () => cleanup?.()
      },
      inject: (deps, cb) => {
        if (deps.includes('agents')) {
          cb(ctx)
        }
      }
    }

    try {
      await applyRecruitingPlugin(ctx, {
        hrWorkspace: path.join(tmpRoot, 'wb'),
        skipStartupHydration: true,
        dshToolsModule: createFallbackDshToolsModule(),
        commissionOptions: { homeDir: tmpRoot, dshHome }
      })

      // 1. @zp gets product-capability guide + dynamic scheduled SOP V3 section
      expect(zpPromptStore.latestActive('recruiting:policy')?.name).toBe('recruiting:policy')
      expect(zpPromptStore.latestActive('recruiting:policy')?.text).toContain(
        ZP_PRODUCT_CAPABILITY_GUIDE
      )
      expect(zpPromptStore.latestActive('recruiting:scheduled-sop-v3')?.order).toBe(110)

      // 2. @boss specialist does NOT get @zp product-capability guide, DOES get dynamic scheduled SOP V3
      expect(bossPromptStore.latestActive('recruiting:policy')?.name).toBe('recruiting:policy')
      expect(bossPromptStore.latestActive('recruiting:policy')?.text).not.toContain(
        ZP_PRODUCT_CAPABILITY_GUIDE
      )
      expect(bossPromptStore.latestActive('recruiting:scheduled-sop-v3')?.order).toBe(110)

      // 3. @xs commission bot gets commission:isolation ONLY (never recruiting prompt, @zp guide, or SOP V3)
      expect(xsPromptStore.activeNames()).toEqual(['commission:isolation'])
      expect(xsPromptStore.latestActive('commission:isolation')?.text).not.toContain(
        ZP_PRODUCT_CAPABILITY_GUIDE
      )
      expect(xsPromptStore.latestActive('commission:isolation')?.text).not.toContain('审阅台准入铁律')
      expect(xsPromptStore.latestActive('commission:isolation')?.text).not.toContain('SOP V3')

      // 4. External [DINGTALK_HM_SESSION] event on @zp immediately strips BOTH ZP_PRODUCT_CAPABILITY_GUIDE and scheduled SOP V3
      for (const fn of eventHandlers.get('session/event') ?? []) {
        fn('sess-zp', {
          type: 'turn/start',
          sessionId: 'sess-zp',
          text: `${DINGTALK_HM_SESSION_MARKER}\n来源：钉钉单聊\n帮我确认一下高级算法岗位需求`
        })
      }
      expect(zpPromptStore.latestActive('recruiting:policy')?.text).not.toContain(
        ZP_PRODUCT_CAPABILITY_GUIDE
      )
      expect(zpPromptStore.latestActive('recruiting:scheduled-sop-v3')).toBeUndefined()

      // 5. Once HM turn ends, @zp restores normal HR product-capability guide and scheduled SOP V3
      for (const fn of eventHandlers.get('session/event') ?? []) {
        fn('sess-zp', { type: 'turn/end', sessionId: 'sess-zp' })
      }
      expect(zpPromptStore.latestActive('recruiting:policy')?.text).toContain(
        ZP_PRODUCT_CAPABILITY_GUIDE
      )
      expect(zpPromptStore.latestActive('recruiting:scheduled-sop-v3')?.order).toBe(110)
    } finally {
      for (const d of disposers) d()
      await fs.rm(tmpRoot, { recursive: true, force: true })
    }
  })

  it('aligns presets/bots-team.json, zp-dispatch-playbook/SKILL.md, and AGENTS.md without internal code jargon in the product section', async () => {
    const botsTeamRaw = await fs.readFile(path.join(REPO_ROOT, 'presets', 'bots-team.json'), 'utf8')
    const botsTeam = JSON.parse(botsTeamRaw) as { primary: { persona: string } }
    const zpPersona = botsTeam.primary.persona
    const productSectionStart = zpPersona.indexOf('【产品功能与审阅台规则认知')
    expect(productSectionStart).toBeGreaterThan(-1)
    const productSection = zpPersona.slice(productSectionStart)
    for (const forbidden of FORBIDDEN_INTERNAL_CODE_TERMS) {
      expect(productSection).not.toContain(forbidden)
    }
    expect(productSection).toContain('审阅台准入铁律')
    expect(productSection).toContain('全部批次 + 有原件')
    expect(productSection).toContain('定稿移交 @zp')
    expect(productSection).toContain('小屏缩放（100%/90%/85%/75%）')
    expect(productSection).toContain('一键全宽专注')
    expect(productSection).toContain('外部钉钉用人部门面试官会话严禁透露')

    const playbook = await fs.readFile(
      path.join(REPO_ROOT, 'presets', 'skills', 'zp-dispatch-playbook', 'SKILL.md'),
      'utf8'
    )
    expect(playbook).toContain('产品功能与审阅台规则认知')
    expect(playbook).toContain('小屏缩放（100%/90%/85%/75%）')
    expect(playbook).toContain('一键全宽专注')

    const agentsMd = await fs.readFile(
      path.join(REPO_ROOT, 'presets', 'zhiyu-recruiting', 'AGENTS.md'),
      'utf8'
    )
    expect(agentsMd).toContain('共 59 个')
    expect(agentsMd).toContain('全面禁止四平台岗位写操作')
    expect(agentsMd).toContain('小屏缩放（100%/90%/85%/75%）')
    expect(agentsMd).toContain('一键全宽专注')
  })
})

import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import {
  BeisenBrowserTab,
  formatBeisenSyncStatus,
  isAutoSyncEligibleBeisenUrl,
  isSilentBeisenAutoSyncError
} from '../src/client/components/BeisenBrowserTab.js'
import { BeisenConnectionsPanel } from '../src/client/components/BeisenConnectionsPanel.js'
import { ChannelBrowserTab } from '../src/client/components/ChannelBrowserTab.js'
import { ZhiyuPlatformTab } from '../src/client/components/ZhiyuPlatformTab.js'
import {
  apply as applyClientPlugin,
  RECRUITING_CHANNEL_BEISEN_PANEL_ID,
  RECRUITING_COMMISSION_PANEL_ID,
  type DshClientContext,
  type DshSlotDescriptor
} from '../src/client/dsh-client-plugin.js'
import {
  applyBotsPanelWindowDrag,
  applyCollapsibleBotsNavLayout,
  applyOverlayHostVisibility,
  BOTS_BEISEN_CONNECTIONS_ATTR,
  BOTS_BEISEN_HEADER_ATTR,
  BOTS_FOLDED_NATIVE_ATTRS,
  BOTS_NAV_SELECTOR,
  BOTS_PANEL_SELECTOR,
  BOTS_PRIMARY_NATIVE_ATTRS,
  BOTS_RAIL_HEAD_SELECTOR,
  BOTS_RAIL_SELECTOR,
  BOTS_SUMMARY_SETTING_ATTR,
  BOTS_SUMMARY_TOGGLE_ATTR,
  countUncalibratedCandidates,
  findBotsPanelMountTargets,
  findPrimaryBotRow,
  formatCommissionStatusTooltip,
  isBeisenBotDetail,
  resolveBeisenDotTone,
  resolveBeisenHeaderDotTones,
  resolveCommissionHorizonDotTone,
  resolveCommissionPlatformDotTone,
  resolvePlatformDotTone,
  restoreBotsPanelWindowDrag,
  restoreCollapsibleBotsNavLayout
} from '../src/client/lib/bots-panel-bridge.js'
import {
  createFetchRecruitingApiClient,
  parseBeisenStatusSsePayload
} from '../src/client/types.js'
import { BEISEN_CHANNEL_DESCRIPTOR } from '../src/shared/channels.js'
import type {
  BeisenDualStatusResponse,
  BeisenPersonalWebStatus,
  CaptureBatchView,
  ReviewCandidate
} from '../src/shared/types.js'

function makeCand(uid: string, humanVerdict?: ReviewCandidate['humanVerdict']): ReviewCandidate {
  return {
    uid,
    name: uid,
    decision: 'recommend',
    score: 85,
    summary: 'summary',
    evidence: [],
    gaps: [],
    draftReason: '',
    ...(humanVerdict ? { humanVerdict } : {}),
    attachment: { kind: 'none', verified: false, localPath: null, sha256: null, filename: null },
    pushState: { status: 'not_pushed', requestId: null, batchId: null }
  }
}

describe('BotsPanel non-invasive Calibration Studio bridge (Plan A)', () => {
  it('counts deduplicated uncalibrated candidates accurately across batches', () => {
    const batches: CaptureBatchView[] = [
      {
        batchId: 'b2',
        batchNumber: 2,
        platform: 'liepin',
        jobTitle: '高级硬件工程师',
        roundId: 'r2',
        source: 'ai_turn',
        createdAt: '2026-12-08T12:00:00Z',
        updatedAt: '2026-12-08T12:00:00Z',
        candidateCount: 2,
        isLatest: true,
        candidates: [
          makeCand('u1', 'aligned'),
          makeCand('u2', 'unreviewed')
        ]
      },
      {
        batchId: 'b1',
        batchNumber: 1,
        platform: 'boss',
        jobTitle: '高级硬件工程师',
        roundId: 'r1',
        source: 'ai_turn',
        createdAt: '2026-12-08T10:00:00Z',
        updatedAt: '2026-12-08T10:00:00Z',
        candidateCount: 2,
        isLatest: false,
        candidates: [
          makeCand('u1'), // duplicate uid already counted as aligned in latest batch
          makeCand('u3') // uncalibrated
        ]
      }
    ]
    expect(countUncalibratedCandidates(batches)).toEqual({ total: 3, uncalibrated: 2 })
  })

  it('detects absent, ready, and incompatible BotsPanel DOM structures for automatic fallback', () => {
    expect(findBotsPanelMountTargets(null)).toEqual({ status: 'absent' })

    // Ready mock DOM matching @kadaliao/dsh-bots BotsPanel structure
    const mockNav = { tagName: 'DIV' } as unknown as HTMLElement
    const mockContentPane = { tagName: 'DIV' } as unknown as HTMLElement
    const mockRail = {
      tagName: 'ASIDE',
      nextElementSibling: mockContentPane,
      querySelector: (sel: string) => (sel === BOTS_NAV_SELECTOR ? mockNav : null)
    } as unknown as HTMLElement
    const mockPanel = {
      tagName: 'DIV',
      querySelector: (sel: string) => (sel === BOTS_RAIL_SELECTOR ? mockRail : null)
    } as unknown as HTMLElement
    const mockRoot = {
      querySelector: (sel: string) => (sel === BOTS_PANEL_SELECTOR ? mockPanel : null)
    } as unknown as ParentNode

    const ready = findBotsPanelMountTargets(mockRoot)
    expect(ready.status).toBe('ready')
    if (ready.status === 'ready') {
      expect(ready.nav).toBe(mockNav)
      expect(ready.contentPane).toBe(mockContentPane)
    }

    // Incompatible mock DOM (upstream changed nav attribute -> must trigger automatic fallback!)
    const brokenRail = {
      tagName: 'ASIDE',
      nextElementSibling: mockContentPane,
      querySelector: () => null
    } as unknown as HTMLElement
    const brokenPanel = {
      tagName: 'DIV',
      querySelector: (sel: string) => (sel === BOTS_RAIL_SELECTOR ? brokenRail : null)
    } as unknown as HTMLElement
    const brokenRoot = {
      querySelector: (sel: string) => (sel === BOTS_PANEL_SELECTOR ? brokenPanel : null)
    } as unknown as ParentNode

    expect(findBotsPanelMountTargets(brokenRoot)).toEqual({
      status: 'incompatible',
      panel: brokenPanel
    })
  })

  it('prefers @zp dispatcher row when returning from Calibration Studio to Bot chat', () => {
    const liepinBtn = {
      textContent: '猎聘专员 @liepin',
      querySelector: () => null
    } as unknown as HTMLButtonElement
    const zpBtn = {
      textContent: '招聘总控 @zp',
      querySelector: () => null
    } as unknown as HTMLButtonElement
    const mockRail = {
      querySelectorAll: () => [liepinBtn, zpBtn]
    } as unknown as ParentNode

    expect(findPrimaryBotRow(mockRail)).toBe(zpBtn)
  })

  it('folds low-frequency native nav tiles cleanly via CSS without detaching DOM nodes and restores on teardown', () => {
    const mockNodes = new Map<
      string,
      { style: { order: string; display: string }; getAttribute: (k: string) => string | null; active: boolean }
    >()
    for (const attr of [...BOTS_PRIMARY_NATIVE_ATTRS, ...BOTS_FOLDED_NATIVE_ATTRS]) {
      mockNodes.set(`[${attr}]`, {
        style: { order: '', display: '' },
        active: false,
        getAttribute(k: string) {
          return k === 'data-active' ? (this.active ? 'true' : 'false') : null
        }
      })
    }
    const mockNav = {
      querySelector: (sel: string) => (mockNodes.get(sel) as unknown as HTMLElement) ?? null
    } as unknown as ParentNode

    // Default collapsed: 需求/任务 ordered 1..2; 5 admin tiles ordered 12..16 (after 10th commission tile & order=11 更多管理) and hidden
    expect(applyCollapsibleBotsNavLayout(mockNav, false)).toBe(5)
    expect(mockNodes.get('[data-dsh-bots-needs-entry]')?.style.order).toBe('1')
    expect(mockNodes.get('[data-dsh-bots-tasks-entry]')?.style.order).toBe('2')
    expect(mockNodes.get('[data-dsh-bots-activity]')?.style.display).toBe('none')
    expect(mockNodes.get('[data-dsh-bots-usage-entry]')?.style.display).toBe('none')
    expect(mockNodes.get('[data-dsh-bots-memory-entry]')?.style.display).toBe('none')
    expect(mockNodes.get('[data-dsh-bots-apps-entry]')?.style.display).toBe('none')
    expect(mockNodes.get('[data-dsh-bots-teams-entry]')?.style.display).toBe('none')

    // If an admin tile is currently active, keep it visible even while collapsed
    mockNodes.get('[data-dsh-bots-usage-entry]')!.active = true
    applyCollapsibleBotsNavLayout(mockNav, false)
    expect(mockNodes.get('[data-dsh-bots-usage-entry]')?.style.display).toBe('')
    expect(mockNodes.get('[data-dsh-bots-activity]')?.style.display).toBe('none')

    // Expanded: all 5 admin tiles visible in order 12..16
    applyCollapsibleBotsNavLayout(mockNav, true)
    expect(mockNodes.get('[data-dsh-bots-activity]')?.style.display).toBe('')
    expect(mockNodes.get('[data-dsh-bots-teams-entry]')?.style.order).toBe('16')

    // Teardown restores all inline styles cleanly
    restoreCollapsibleBotsNavLayout(mockNav)
    for (const node of mockNodes.values()) {
      expect(node.style.order).toBe('')
      expect(node.style.display).toBe('')
    }
  })

  it('maps channel statuses to strict green/red/blue platform dot tones without false greens for unverified disk hydration', () => {
    expect(resolvePlatformDotTone(null)).toBe('offline')
    expect(resolvePlatformDotTone({ state: 'ai_running', lastSyncedAt: '2026-12-08T00:00:00Z', protocolAllowed: true })).toBe('running')
    expect(resolvePlatformDotTone({ state: 'intervention_required', lastSyncedAt: null, protocolAllowed: false })).toBe('offline')
    expect(resolvePlatformDotTone({ state: 'logged_out', lastSyncedAt: null, protocolAllowed: false })).toBe('offline')
    // Disk-hydrated human_gui without verified accountId/accountName must NOT falsely light green
    expect(
      resolvePlatformDotTone({
        state: 'human_gui',
        lastSyncedAt: '2026-12-07T00:00:00Z',
        protocolAllowed: false,
        accountId: null,
        accountName: null
      })
    ).toBe('offline')
    // Live-verified human_gui with account identity lights green
    expect(
      resolvePlatformDotTone({
        state: 'human_gui',
        lastSyncedAt: '2026-12-09T00:00:00Z',
        protocolAllowed: false,
        accountId: 'acc-1',
        accountName: '朱鹏'
      })
    ).toBe('online')
    expect(resolvePlatformDotTone({ state: 'human_gui', lastSyncedAt: '2026-12-08T00:00:00Z', protocolAllowed: true })).toBe('online')
  })

  it('adds and cleanly restores data-window-drag on BotsPanel rail head without modifying upstream code', () => {
    const attrs = new Map<string, string>()
    const railHead = {
      hasAttribute: (k: string) => attrs.has(k),
      getAttribute: (k: string) => attrs.get(k) ?? null,
      setAttribute: (k: string, v: string) => {
        attrs.set(k, v)
      },
      removeAttribute: (k: string) => {
        attrs.delete(k)
      }
    }
    const mockRail = {
      querySelector: (sel: string) => (sel === BOTS_RAIL_HEAD_SELECTOR ? railHead : null)
    } as unknown as HTMLElement

    applyBotsPanelWindowDrag(null, mockRail)
    expect(attrs.get('data-window-drag')).toBe('true')

    restoreBotsPanelWindowDrag(null, mockRail)
    expect(attrs.has('data-window-drag')).toBe(false)
  })

  it('exports summary toggle attributes and avoids replaceChildren() feedback loops in renderAllSummaryToggles', async () => {
    expect(BOTS_SUMMARY_TOGGLE_ATTR).toBe('data-dsh-bots-recruiting-summary-toggle')
    expect(BOTS_SUMMARY_SETTING_ATTR).toBe('data-dsh-bots-recruiting-summary-setting')
    const { readFile } = await import('node:fs/promises')
    const { fileURLToPath } = await import('node:url')
    const srcPath = fileURLToPath(new URL('../src/client/lib/bots-panel-bridge.ts', import.meta.url))
    const src = await readFile(srcPath, 'utf8')
    const startIdx = src.indexOf('const renderAllSummaryToggles =')
    const endIdx = src.indexOf('const refreshSummaryPref =', startIdx)
    expect(startIdx).toBeGreaterThan(-1)
    expect(endIdx).toBeGreaterThan(startIdx)
    const renderBody = src.slice(startIdx, endIdx)
    // Regression guard: calling replaceChildren() on every MutationObserver scan causes
    // a 60fps DOM thrash loop that detaches mousedown targets before mouseup and breaks clicks.
    expect(renderBody).not.toContain('replaceChildren(')
  })

  it('maps Beisen personal web statuses to strict 3-state nav dot tones without false greens for unverified sessions', () => {
    expect(resolveBeisenDotTone(null)).toBe('offline')
    expect(resolveBeisenDotTone(undefined)).toBe('offline')
    expect(
      resolveBeisenDotTone({ state: 'online', verified: false, busy: false })
    ).toBe('offline')
    expect(
      resolveBeisenDotTone({ state: 'online', verified: true, busy: false })
    ).toBe('online')
    expect(
      resolveBeisenDotTone({ state: 'online', verified: true, busy: true })
    ).toBe('running')
    expect(
      resolveBeisenDotTone({ state: 'logged_out', verified: false, busy: true })
    ).toBe('running')
    expect(
      resolveBeisenDotTone({ state: 'expired', verified: false, busy: false })
    ).toBe('offline')
    expect(
      resolveBeisenDotTone({ state: 'quark_drift', verified: false, busy: false })
    ).toBe('offline')
  })

  it('detects @beisen detail containers and resolves dual header status-dot tones accurately', () => {
    expect(BOTS_BEISEN_HEADER_ATTR).toBe('data-dsh-bots-beisen-header-status')
    expect(BOTS_BEISEN_CONNECTIONS_ATTR).toBe('data-dsh-bots-beisen-connections')

    const makeDetail = (monos: string[], text: string) =>
      ({
        textContent: text,
        querySelector: () => null,
        querySelectorAll: (sel: string) =>
          sel === '.dshb-mono' ? monos.map((m) => ({ textContent: m })) : []
      }) as unknown as HTMLElement

    expect(isBeisenBotDetail(null)).toBe(false)
    expect(isBeisenBotDetail(makeDetail(['@beisen'], '北森'))).toBe(true)
    expect(isBeisenBotDetail(makeDetail(['@BEISEN'], 'Beisen'))).toBe(true)
    expect(isBeisenBotDetail(makeDetail(['@bs'], '北森流程专员'))).toBe(true)
    expect(isBeisenBotDetail(makeDetail(['@zp'], '招聘总控'))).toBe(false)
    expect(isBeisenBotDetail(makeDetail(['@commission'], '销售提成专员'))).toBe(false)

    expect(resolveBeisenHeaderDotTones(null)).toEqual({ openApi: 'red', personalWeb: 'red' })
    expect(
      resolveBeisenHeaderDotTones({
        configured: true,
        registryReady: true,
        personalWeb: { state: 'online', verified: true, busy: false }
      })
    ).toEqual({ openApi: 'green', personalWeb: 'green' })
    expect(
      resolveBeisenHeaderDotTones({
        configured: true,
        registryReady: false,
        personalWeb: { state: 'online', verified: false, busy: false }
      })
    ).toEqual({ openApi: 'amber', personalWeb: 'red' })
    expect(
      resolveBeisenHeaderDotTones({
        configured: false,
        registryReady: false,
        personalWeb: { state: 'quark_drift', verified: false, busy: false }
      })
    ).toEqual({ openApi: 'red', personalWeb: 'amber' })
    expect(
      resolveBeisenHeaderDotTones({
        configured: true,
        registryReady: true,
        personalWeb: { state: 'online', verified: true, busy: true }
      })
    ).toEqual({ openApi: 'green', personalWeb: 'amber' })
  })

  it('invokes Beisen HTTP API routes and parses beisen_status SSE payloads cleanly', async () => {
    const calls: Array<{ url: string; method?: string; body?: string }> = []
    const mockPersonalWeb: BeisenPersonalWebStatus = {
      state: 'online',
      verified: true,
      busy: false,
      tenantId: 999001,
      operatorUserId: 123456,
      operatorName: '测试HR',
      cookieCount: 8,
      lastSyncedAt: '2026-12-10T02:00:00Z',
      lastVerifiedAt: '2026-12-10T02:00:05Z',
      errorCode: null,
      remediation: null
    }
    const mockDual: BeisenDualStatusResponse = {
      configured: true,
      registryReady: true,
      envFilePath: '~/.local/state/beisen/.env',
      baseUrl: 'https://openapi.italent.cn',
      endpointCount: 42,
      workflows: { interview: 12 },
      hitlProtectedActions: ['ArrangeSingleInterview'],
      hardBlockedActions: ['CreateOfferInfo', 'UpdateOfferInfo', 'SendOffer'],
      tenantHints: {
        timezone: 'Asia/Shanghai',
        dateTimeFormat: 'YYYY-MM-DDTHH:mm:ss',
        defaultApplicantInterviewTemplateCode: 'TPL_DEFAULT'
      },
      personalWeb: mockPersonalWeb
    }

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      calls.push({ url, method: init?.method, body: typeof init?.body === 'string' ? init.body : undefined })
      if (url.includes('/api/recruiting/beisen/status')) {
        return new Response(JSON.stringify({ ok: true, data: mockDual }), { status: 200 })
      }
      if (url.includes('/api/recruiting/beisen/web/sync')) {
        return new Response(
          JSON.stringify({ ok: true, data: { ok: true, synced: true, cookieCount: 8, personalWeb: mockPersonalWeb } }),
          { status: 200 }
        )
      }
      return new Response(
        JSON.stringify({ ok: true, data: { ok: true, personalWeb: mockPersonalWeb } }),
        { status: 200 }
      )
    })

    const client = createFetchRecruitingApiClient('http://127.0.0.1:4100', fetchMock as unknown as typeof fetch)
    const st1 = await client.getBeisenStatus!(false)
    expect(st1.configured).toBe(true)
    expect(st1.personalWeb.operatorName).toBe('测试HR')

    await client.getBeisenStatus!(true)
    const syncRes = await client.syncBeisenWebSession!({
      snapshot: {
        cookies: [{ name: 'sid', value: 'v', domain: '.italent.cn' }],
        userAgent: 'Chrome/134.0.0.0',
        url: 'https://cloud.italent.cn/'
      },
      beisenIdentity: {
        tenantId: 999001,
        operatorUserId: 123456,
        operatorName: '测试HR',
        rule: [0, 1, 2, 4, 7],
        hookOverride: false
      },
      verifyLive: true
    })
    expect(syncRes.synced).toBe(true)

    const verifyRes = await client.verifyBeisenWebSession!()
    expect(verifyRes.ok).toBe(true)

    expect(calls[0]?.url).toBe('http://127.0.0.1:4100/api/recruiting/beisen/status')
    expect(calls[1]?.url).toBe('http://127.0.0.1:4100/api/recruiting/beisen/status?verify=1')
    expect(calls[2]?.url).toBe('http://127.0.0.1:4100/api/recruiting/beisen/web/sync')
    expect(calls[2]?.method).toBe('POST')
    expect(calls[3]?.url).toBe('http://127.0.0.1:4100/api/recruiting/beisen/web/verify')
    expect(calls[3]?.method).toBe('POST')

    const parsed = parseBeisenStatusSsePayload(
      JSON.stringify({
        personalWeb: mockPersonalWeb,
        openApiConfigured: true,
        updatedAt: '2026-12-10T02:01:00Z'
      })
    )
    expect(parsed?.openApiConfigured).toBe(true)
    expect(parsed?.personalWeb.state).toBe('online')
    expect(parsed?.personalWeb.verified).toBe(true)
    expect(parseBeisenStatusSsePayload('not-json')).toBeNull()
    expect(parseBeisenStatusSsePayload(JSON.stringify({ personalWeb: { state: 'invalid' } }))).toBeNull()
  })

  it('validates BeisenBrowserTab helpers, SSR markup, busy lock overlay, and zero 4-platform controls', () => {
    expect(BEISEN_CHANNEL_DESCRIPTOR.partition).toBe('persist:dsh-recruit-beisen')
    expect(isAutoSyncEligibleBeisenUrl('https://cloud.italent.cn/Recruitment/Index')).toBe(true)
    expect(isAutoSyncEligibleBeisenUrl('https://cloud.italent.cn/')).toBe(true)
    expect(isAutoSyncEligibleBeisenUrl('https://login.italent.cn/sso')).toBe(false)
    expect(isAutoSyncEligibleBeisenUrl('https://cloud.italent.cn/login')).toBe(false)
    expect(isAutoSyncEligibleBeisenUrl('https://evil.example.com/')).toBe(false)
    expect(isSilentBeisenAutoSyncError({ code: 'BEISEN_WEB_AUTH_EXPIRED' })).toBe(true)
    expect(isSilentBeisenAutoSyncError({ code: 'INTERNAL_ERROR', message: 'unexpected crash' })).toBe(false)

    const verifiedStatus: BeisenPersonalWebStatus = {
      state: 'online',
      verified: true,
      busy: false,
      tenantId: 999001,
      operatorUserId: 123456,
      operatorName: '王小北',
      cookieCount: 5,
      lastSyncedAt: '2026-12-10T02:00:00Z',
      lastVerifiedAt: '2026-12-10T02:00:02Z',
      errorCode: null,
      remediation: null
    }
    expect(formatBeisenSyncStatus(verifiedStatus, false).synced).toBe(true)
    expect(formatBeisenSyncStatus(verifiedStatus, false).text).toContain('王小北')

    const dummyClient = createFetchRecruitingApiClient('http://127.0.0.1:4100')
    const html = renderToStaticMarkup(
      createElement(BeisenBrowserTab, {
        apiClient: dummyClient,
        initialStatus: verifiedStatus
      })
    )
    expect(html).toContain('channel-single-header-beisen')
    expect(html).toContain('beisen-home-btn')
    expect(html).toContain('回首页')
    expect(html).toContain('同步并校验登录态')
    expect(html).toContain('重新登录北森')
    expect(html).toContain('王小北')
    expect(html).not.toContain('交由 AI 托管')
    expect(html).not.toContain('立即人工接管')
    expect(html).not.toContain('beisen-busy-lock-overlay')

    const busyHtml = renderToStaticMarkup(
      createElement(BeisenBrowserTab, {
        apiClient: dummyClient,
        initialStatus: { ...verifiedStatus, busy: true }
      })
    )
    expect(busyHtml).toContain('beisen-busy-lock-overlay')
    expect(busyHtml).toContain('北森私有协议执行中')
    expect(busyHtml).toMatch(/data-testid="beisen-home-btn"[^>]*disabled/)
  })

  it('renders uniform Home buttons on Zhiyu and ChannelBrowserTab and keeps overlay host non-collapsing when hidden', () => {
    const dummyClient = createFetchRecruitingApiClient('http://127.0.0.1:4100')

    const zhiyuHtml = renderToStaticMarkup(
      createElement(ZhiyuPlatformTab, { apiClient: dummyClient })
    )
    expect(zhiyuHtml).toContain('zhiyu-home-btn')
    expect(zhiyuHtml).toContain('回首页')

    const liepinHtml = renderToStaticMarkup(
      createElement(ChannelBrowserTab, { apiClient: dummyClient, singlePlatform: 'liepin' })
    )
    expect(liepinHtml).toContain('liepin-home-btn')
    expect(liepinHtml).toContain('回首页')

    const attrs = new Map<string, string>()
    const mockOverlay = {
      style: { display: '', visibility: '', pointerEvents: '', zIndex: '' },
      setAttribute: (k: string, v: string) => attrs.set(k, v),
      removeAttribute: (k: string) => attrs.delete(k)
    } as unknown as HTMLElement

    applyOverlayHostVisibility(mockOverlay, false)
    expect(mockOverlay.style.display).toBe('flex')
    expect(mockOverlay.style.visibility).toBe('hidden')
    expect(mockOverlay.style.pointerEvents).toBe('none')
    expect(mockOverlay.style.zIndex).toBe('-1')
    expect(attrs.get('aria-hidden')).toBe('true')
    expect(attrs.has('inert')).toBe(true)

    applyOverlayHostVisibility(mockOverlay, true)
    expect(mockOverlay.style.display).toBe('flex')
    expect(mockOverlay.style.visibility).toBe('visible')
    expect(mockOverlay.style.pointerEvents).toBe('auto')
    expect(mockOverlay.style.zIndex).toBe('30')
    expect(attrs.get('aria-hidden')).toBe('false')
    expect(attrs.has('inert')).toBe(false)
  })

  it('renders BeisenConnectionsPanel dual-engine cards with Offer hard-block shield badge and zero cookie leaks', () => {
    const dummyClient = createFetchRecruitingApiClient('http://127.0.0.1:4100')
    const status: BeisenDualStatusResponse = {
      configured: true,
      registryReady: true,
      envFilePath: '~/.local/state/beisen/.env',
      baseUrl: 'https://openapi.italent.cn',
      endpointCount: 38,
      workflows: { interview: 10 },
      hitlProtectedActions: ['ArrangeSingleInterview'],
      hardBlockedActions: ['CreateOfferInfo', 'UpdateOfferInfo', 'SendOffer'],
      tenantHints: {
        timezone: 'Asia/Shanghai',
        dateTimeFormat: 'YYYY-MM-DDTHH:mm:ss',
        defaultApplicantInterviewTemplateCode: 'TPL_DEFAULT'
      },
      personalWeb: {
        state: 'online',
        verified: true,
        busy: false,
        tenantId: 999001,
        operatorUserId: 123456,
        operatorName: '李青云',
        cookieCount: 6,
        lastSyncedAt: '2026-12-10T02:00:00Z',
        lastVerifiedAt: '2026-12-10T02:01:00Z',
        errorCode: null,
        remediation: null
      }
    }

    const html = renderToStaticMarkup(
      createElement(BeisenConnectionsPanel, {
        apiClient: dummyClient,
        initialStatus: status
      })
    )
    expect(html).toContain('北森官方 OpenAPI')
    expect(html).toContain('Offer 写入已代码级硬封禁（仅只读追踪）')
    expect(html).toContain('北森个人登录态（业务筛选私有通道）')
    expect(html).toContain('李青云')
    expect(html).toContain('前往北森登录/重登')
    expect(html).toContain('立即校验会话')
    expect(html).not.toContain('cookies.set')
  })

  it('registers recruiting-channel-beisen in standalone left-sidebar fallback and keeps Electron patch strictly read-only', async () => {
    const registeredSlots: DshSlotDescriptor[] = []
    const ctx: DshClientContext = {
      slots: {
        inject: (_slotName, factory) => factory(),
        register: (desc) => {
          registeredSlots.push(desc)
          return () => undefined
        }
      },
      effect: (cb) => {
        const d = cb()
        return () => d?.()
      },
      inject: () => undefined
    }
    applyClientPlugin(ctx)

    expect(
      registeredSlots.some(
        (s) => s.name === 'sidebar.panellist' && s.id === RECRUITING_CHANNEL_BEISEN_PANEL_ID && s.label === '北森'
      )
    ).toBe(true)
    expect(
      registeredSlots.some((s) => s.name === 'main' && s.key === RECRUITING_CHANNEL_BEISEN_PANEL_ID)
    ).toBe(true)

    const { readFile } = await import('node:fs/promises')
    const { fileURLToPath } = await import('node:url')
    const patchPath = fileURLToPath(
      new URL('../../../patches/dsh-desktop-recruiting-bridge.patch', import.meta.url)
    )
    const patchContent = await readFile(patchPath, 'utf8')
    expect(patchContent).toContain(
      '/^persist:dsh-recruit-(zhiyu|beisen|(?:liepin|boss|zhilian|51job)(?:-[a-z0-9][a-z0-9-]{0,23})?)$/'
    )
    expect(patchContent).toContain(
      '/^persist:dsh-recruit-(liepin|boss|zhilian|51job)-[a-z0-9][a-z0-9-]{0,23}$/'
    )
    expect(patchContent).toContain("const COMMISSION_PERSISTENT_PARTITION = 'persist:dsh-commission'")
    expect(patchContent).toContain('isCommissionDownloadAllowed')
    expect(patchContent).toContain('resolveRecruitSnapshotDomain')
    expect(patchContent).toContain('clearPartition')
    expect(patchContent).not.toContain("'persist:dsh-commission':")
    expect(patchContent).toContain("beisen: 'italent.cn'")
    expect(patchContent).toContain("const BEISEN_CLOUD_ORIGIN = 'https://cloud.italent.cn'")
    expect(patchContent).toContain('beisenIdentity?: DesktopBrowserBeisenIdentity')
    expect(patchContent).not.toMatch(/\bcookies\s*\.\s*set\b/)
    expect(patchContent).not.toContain('tablePatch')
    expect(patchContent).not.toContain('__ux_q_s__')

    expect(
      registeredSlots.some(
        (s) => s.name === 'sidebar.panellist' && s.id === RECRUITING_COMMISSION_PANEL_ID && s.label === '提成中台'
      )
    ).toBe(true)
    expect(
      registeredSlots.some((s) => s.name === 'main' && s.key === RECRUITING_COMMISSION_PANEL_ID)
    ).toBe(true)
  })

  it('uses neutral loading dot before first commission status, shows departments in tooltip, and wires polling + focus refresh', async () => {
    expect(resolveCommissionPlatformDotTone(null, false)).toBe('loading')
    expect(resolveCommissionHorizonDotTone(null, false)).toBe('loading')
    expect(resolveCommissionPlatformDotTone(null, true)).toBe('red')
    expect(resolveCommissionHorizonDotTone(null, true)).toBe('red')

    const mockStatus = {
      checkedAt: '2026-12-10T07:00:00Z',
      runtime: { available: true, mode: 'uv', command: 'uv', pythonVersion: '3.12.13', hasKeyring: true, detail: '' },
      workspace: {
        workspaceDir: '/tmp/sales-commission',
        recruitingWorkspaceDir: '/tmp/zhiyu-recruiting',
        workspaceExists: true,
        agentsMdExists: true,
        cordisWorkdirConfigured: true,
        activeSessionWorkspaceDir: '/tmp/sales-commission',
        sessionStillInRecruitingWorkspace: false,
        restartRequired: false,
        botFound: true,
        botId: 'bot-1',
        botHandle: 'xs',
        botName: '销售提成专员',
        botTeam: null,
        recruitingToolsDenied: true,
        deniedRecruitingToolCount: 40,
        totalRecruitingToolCount: 40,
        skillLinked: true
      },
      platform: {
        origin: 'https://commission.ciqtek.com',
        state: 'connected',
        tone: 'green',
        connected: true,
        ownerName: '朱鹏',
        userId: 'u1',
        role: 'hr',
        deviceId: 'd1',
        departments: ['电镜', '传感', '物性'],
        expiresAt: '2027-03-10T14:50:34+08:00',
        daysRemaining: 90,
        authorizedAt: '2026-12-10T14:50:34',
        remoteVerified: true,
        remoteError: null,
        message: '已连接（朱鹏 · 剩余 90 天）',
        activeAuthFlow: null
      },
      horizon: {
        origin: 'https://horizon.ciqtek.com',
        clientId: 'horizon-skill-codex',
        state: 'disconnected',
        tone: 'red',
        connected: false,
        scriptInstalled: true,
        absoluteExpiresAt: null,
        accessExpiresAt: null,
        daysRemaining: null,
        persistent: false,
        message: '尚未连接 Horizon',
        activeLoginFlow: null
      },
      skill: {
        skillName: 'sales-commission-ai-rules',
        installDir: '/tmp/skill',
        installed: true,
        localVersion: '1.3.0',
        localSha256: null,
        localFileCount: null,
        installedAt: null,
        remoteAvailable: true,
        remoteVersion: '1.3.0',
        remoteSha256: 'a'.repeat(64),
        remoteSizeBytes: 1000,
        remoteFileCount: 49,
        updateAvailable: false,
        updating: false,
        checkError: null
      }
    } as const

    expect(resolveCommissionPlatformDotTone(mockStatus as never, true)).toBe('green')
    expect(resolveCommissionHorizonDotTone(mockStatus as never, true)).toBe('red')

    const tileTooltip = formatCommissionStatusTooltip(mockStatus as never, { forHeader: false })
    expect(tileTooltip).toContain('朱鹏')
    expect(tileTooltip).toContain('电镜/传感/物性')
    expect(tileTooltip).toContain('剩余 90 天')
    expect(tileTooltip).toContain('persist:dsh-commission')

    const headerTooltip = formatCommissionStatusTooltip(mockStatus as never, { forHeader: true })
    expect(headerTooltip).toContain('电镜/传感/物性')
    expect(headerTooltip).toContain('Horizon')

    const { readFile } = await import('node:fs/promises')
    const { fileURLToPath } = await import('node:url')
    const bridgeSrc = await readFile(
      fileURLToPath(new URL('../src/client/lib/bots-panel-bridge.ts', import.meta.url)),
      'utf8'
    )
    expect(bridgeSrc).toContain("view: 'commission'")
    expect(bridgeSrc).toContain('order: 10')
    expect(bridgeSrc).toContain("moreBtn.style.order = '11'")
    expect(bridgeSrc).toContain('refreshCommissionStatus(true)')
    expect(bridgeSrc).toContain("window.addEventListener('focus', handleWindowFocusOrVisible)")
    expect(bridgeSrc).toContain("document.addEventListener('visibilitychange', handleWindowFocusOrVisible)")
  })
})

import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { CalibrationDiffDrawer } from '../src/client/components/CalibrationDiffDrawer.js'
import { ChannelBrowserTab } from '../src/client/components/ChannelBrowserTab.js'
import { JobPromptsModal } from '../src/client/components/JobPromptsModal.js'
import { ReviewWorkbench } from '../src/client/components/ReviewWorkbench.js'
import {
  BOTS_SUITE_TILE_ATTR,
  installBotsPanelCalibrationBridge
} from '../src/client/lib/bots-panel-bridge.js'
import {
  DSH_BOTS_PANEL_ID,
  installColdStartAutoOpenBots,
  type DshLayoutWithPanelInfoLike,
  type DshPanelInfoSnapshotLike
} from '../src/client/lib/cold-start-bots-panel.js'
import type { RecruitingApiClient } from '../src/client/types.js'
import { DEFAULT_CHANNEL_REGISTRY } from '../src/shared/channels.js'
import type { ReviewCandidate } from '../src/shared/types.js'

afterEach(() => {
  vi.useRealTimers()
})

function makeMockLayout(initialActive: string | null = null) {
  let activePanelId: string | null = initialActive
  const listeners = new Set<(v?: DshPanelInfoSnapshotLike | null) => void>()
  const selectPanel = vi.fn((panelId: string | null) => {
    activePanelId = panelId
    for (const fn of listeners) fn({ activePanelId })
  })
  const layout: DshLayoutWithPanelInfoLike = {
    selectPanel,
    panelInfo: {
      getSnapshot: () => ({ activePanelId }),
      subscribe: (fn) => {
        listeners.add(fn)
        return () => listeners.delete(fn)
      }
    }
  }
  return {
    layout,
    selectPanel,
    emitActive: (next: string | null) => {
      activePanelId = next
      for (const fn of listeners) fn({ activePanelId })
    },
    getActive: () => activePanelId
  }
}

describe('Item #294: Cold-Start Auto-Open Bots Panel (installColdStartAutoOpenBots)', () => {
  it('opens Bots panel exactly once on cold start after delayed readiness and never fights user returning to null', async () => {
    vi.useFakeTimers()
    const { layout, selectPanel, emitActive } = makeMockLayout(null)
    let probeCount = 0
    let mounted = false
    const fetchImpl = vi.fn(async () => {
      probeCount += 1
      if (probeCount < 2) {
        return new Response('starting', { status: 503 })
      }
      return new Response(JSON.stringify({ ok: true, bots: [] }), { status: 200 })
    }) as unknown as typeof globalThis.fetch

    selectPanel.mockImplementation((panelId: string | null) => {
      mounted = panelId === DSH_BOTS_PANEL_ID
      emitActive(panelId)
    })

    const dispose = installColdStartAutoOpenBots({
      layout,
      getPreferences: async () => ({ autoOpenBotsOnStartup: true }),
      fetchImpl,
      rootNode: {
        querySelector: (sel: string) =>
          sel === '[data-dsh-bots-panel]' && mounted ? ({} as Element) : null
      } as unknown as ParentNode,
      pollIntervalMs: 100,
      maxWaitMs: 3000,
      postSelectVerifyMs: 200,
      postSelectRollbackMs: 500,
      guardKey: null
    })

    // First probe returns 503 -> not opened yet
    await vi.advanceTimersByTimeAsync(20)
    expect(selectPanel).not.toHaveBeenCalled()

    // Second probe returns 200 -> opens Bots panel ONCE
    await vi.advanceTimersByTimeAsync(120)
    expect(selectPanel).toHaveBeenCalledTimes(1)
    expect(selectPanel).toHaveBeenCalledWith(DSH_BOTS_PANEL_ID)

    // User switches back to conversation (`null`) -> NEVER re-opens!
    mounted = false
    emitActive(null)
    await vi.advanceTimersByTimeAsync(2000)
    expect(selectPanel).toHaveBeenCalledTimes(1)

    dispose()
  })

  it('skips when autoOpenBotsOnStartup=false, initial activePanelId!==null, user navigates mid-boot, or dsh-bots returns 404', async () => {
    vi.useFakeTimers()
    const emptyRoot = { querySelector: () => null } as unknown as ParentNode

    // Case 1: autoOpenBotsOnStartup=false
    const m1 = makeMockLayout(null)
    const d1 = installColdStartAutoOpenBots({
      layout: m1.layout,
      getPreferences: async () => ({ autoOpenBotsOnStartup: false }),
      fetchImpl: vi.fn(async () => new Response('{}', { status: 200 })) as unknown as typeof fetch,
      rootNode: emptyRoot,
      guardKey: null
    })
    await vi.advanceTimersByTimeAsync(500)
    expect(m1.selectPanel).not.toHaveBeenCalled()
    d1()

    // Case 2: initial activePanelId !== null
    const m2 = makeMockLayout('recruiting-review')
    const d2 = installColdStartAutoOpenBots({
      layout: m2.layout,
      getPreferences: async () => ({ autoOpenBotsOnStartup: true }),
      fetchImpl: vi.fn(async () => new Response('{}', { status: 200 })) as unknown as typeof fetch,
      rootNode: emptyRoot,
      guardKey: null
    })
    await vi.advanceTimersByTimeAsync(500)
    expect(m2.selectPanel).not.toHaveBeenCalled()
    d2()

    // Case 3: user switches panel mid-boot while bots is still warming up
    const m3 = makeMockLayout(null)
    let call3 = 0
    const d3 = installColdStartAutoOpenBots({
      layout: m3.layout,
      getPreferences: async () => ({ autoOpenBotsOnStartup: true }),
      fetchImpl: vi.fn(async () => {
        call3 += 1
        return new Response('{}', { status: call3 === 1 ? 503 : 200 })
      }) as unknown as typeof fetch,
      rootNode: emptyRoot,
      pollIntervalMs: 100,
      guardKey: null
    })
    await vi.advanceTimersByTimeAsync(20)
    m3.emitActive('recruiting-zhiyu')
    await vi.advanceTimersByTimeAsync(300)
    expect(m3.selectPanel).not.toHaveBeenCalled()
    d3()

    // Case 4: @kadaliao/dsh-bots absent (HTTP 404)
    const m4 = makeMockLayout(null)
    const fetch4 = vi.fn(async () => new Response('not found', { status: 404 }))
    const d4 = installColdStartAutoOpenBots({
      layout: m4.layout,
      getPreferences: async () => ({ autoOpenBotsOnStartup: true }),
      fetchImpl: fetch4 as unknown as typeof fetch,
      rootNode: emptyRoot,
      pollIntervalMs: 100,
      guardKey: null
    })
    await vi.advanceTimersByTimeAsync(500)
    expect(m4.selectPanel).not.toHaveBeenCalled()
    expect(fetch4).toHaveBeenCalledTimes(1)
    d4()
  })

  it('rolls back via layout.selectPanel(null) if [data-dsh-bots-panel] never mounts after opening', async () => {
    vi.useFakeTimers()
    const m = makeMockLayout(null)
    const dispose = installColdStartAutoOpenBots({
      layout: m.layout,
      getPreferences: async () => ({ autoOpenBotsOnStartup: true }),
      fetchImpl: vi.fn(async () => new Response('{}', { status: 200 })) as unknown as typeof fetch,
      rootNode: { querySelector: () => null } as unknown as ParentNode,
      postSelectVerifyMs: 100,
      postSelectRollbackMs: 250,
      guardKey: null
    })

    await vi.advanceTimersByTimeAsync(30)
    expect(m.selectPanel).toHaveBeenCalledWith(DSH_BOTS_PANEL_ID)

    // Never mount [data-dsh-bots-panel] -> rollback triggers
    await vi.advanceTimersByTimeAsync(450)
    expect(m.selectPanel).toHaveBeenCalledWith(null)
    expect(m.getActive()).toBeNull()
    dispose()
  })
})

describe('Item #294: Client UI platform visibility (bots-panel-bridge, ChannelBrowserTab, ReviewWorkbench, JobPromptsModal, CalibrationDiffDrawer)', () => {
  it('hides disabled platform tiles in bots-panel-bridge and keeps enabled tiles visible (pure Node DOM)', async () => {
    class MiniNode {
      nodeType = 1
      ownerDocument: unknown = null
      parentElement: MiniElement | null = null
      childNodes: MiniNode[] = []
      constructor() {
        this.ownerDocument = doc
      }
      get isConnected(): boolean {
        const walk = (node: MiniNode | null): boolean => {
          let cur = node
          while (cur) {
            if (cur === doc.body) return true
            cur = cur.parentElement
          }
          return false
        }
        return walk(this)
      }
      get textContent(): string {
        return this.childNodes.map((c) => c.textContent).join('')
      }
      set textContent(v: string) {
        this.childNodes = v ? [new MiniText(v)] : []
      }
      append(...nodes: Array<MiniNode | string>): void {
        for (const n of nodes) {
          const node = typeof n === 'string' ? new MiniText(n) : n
          node.remove()
          node.parentElement = this as unknown as MiniElement
          this.childNodes.push(node)
        }
      }
      appendChild(node: MiniNode): MiniNode {
        this.append(node)
        return node
      }
      replaceChildren(...nodes: Array<MiniNode | string>): void {
        for (const child of [...this.childNodes]) {
          child.parentElement = null
        }
        this.childNodes = []
        this.append(...nodes)
      }
      insertBefore(node: MiniNode, ref: MiniNode | null): MiniNode {
        node.remove()
        node.parentElement = this as unknown as MiniElement
        const idx = ref ? this.childNodes.indexOf(ref) : -1
        if (idx >= 0) this.childNodes.splice(idx, 0, node)
        else this.childNodes.push(node)
        return node
      }
      remove(): void {
        if (!this.parentElement) return
        const idx = this.parentElement.childNodes.indexOf(this)
        if (idx >= 0) this.parentElement.childNodes.splice(idx, 1)
        this.parentElement = null
      }
      removeChild(node: MiniNode): MiniNode {
        const idx = this.childNodes.indexOf(node)
        if (idx >= 0) {
          this.childNodes.splice(idx, 1)
          node.parentElement = null
        }
        return node
      }
      contains(other: MiniNode | null): boolean {
        let cur = other
        while (cur) {
          if (cur === this) return true
          cur = cur.parentElement
        }
        return false
      }
    }

    class MiniText extends MiniNode {
      private value: string
      constructor(v: string) {
        super()
        this.nodeType = 3
        this.value = v
      }
      override get textContent(): string {
        return this.value
      }
      override set textContent(v: string) {
        this.value = v
      }
    }

    class MiniElement extends MiniNode {
      readonly tagName: string
      readonly nodeName: string
      readonly attrs = new Map<string, string>()
      readonly style: Record<string, unknown> = {
        display: '',
        setProperty(k: string, v: string) {
          this[k] = v
        },
        removeProperty(k: string) {
          delete this[k]
        }
      }
      readonly listeners = new Map<string, Array<(ev: unknown) => void>>()
      type = ''
      disabled = false
      title = ''
      className = ''
      innerHTML = ''
      constructor(tag: string) {
        super()
        this.tagName = tag.toUpperCase()
        this.nodeName = this.tagName
      }
      get children(): MiniElement[] {
        return this.childNodes.filter((c): c is MiniElement => c instanceof MiniElement)
      }
      get firstElementChild(): MiniElement | null {
        return this.children[0] ?? null
      }
      get nextElementSibling(): MiniElement | null {
        if (!this.parentElement) return null
        const siblings = this.parentElement.children
        const idx = siblings.indexOf(this)
        return idx >= 0 ? (siblings[idx + 1] ?? null) : null
      }
      setAttribute(k: string, v: string): void {
        this.attrs.set(k, String(v))
      }
      getAttribute(k: string): string | null {
        return this.attrs.has(k) ? this.attrs.get(k)! : null
      }
      removeAttribute(k: string): void {
        this.attrs.delete(k)
      }
      hasAttribute(k: string): boolean {
        return this.attrs.has(k)
      }
      addEventListener(type: string, fn: (ev: unknown) => void): void {
        const list = this.listeners.get(type) ?? []
        list.push(fn)
        this.listeners.set(type, list)
      }
      removeEventListener(type: string, fn: (ev: unknown) => void): void {
        const list = this.listeners.get(type)
        if (!list) return
        const idx = list.indexOf(fn)
        if (idx >= 0) list.splice(idx, 1)
      }
      matches(selector: string): boolean {
        for (const part of selector.split(',').map((s) => s.trim())) {
          if (!part) continue
          const attrMatch = /^\[([a-zA-Z0-9_-]+)(?:="([^"]*)")?\]$/.exec(part)
          if (attrMatch) {
            const val = this.getAttribute(attrMatch[1])
            if (val !== null && (attrMatch[2] === undefined || val === attrMatch[2])) return true
            continue
          }
          if (part.startsWith('.')) {
            if (this.className.split(/\s+/).includes(part.slice(1))) return true
          }
        }
        return false
      }
      querySelector(selector: string): MiniElement | null {
        return this.querySelectorAll(selector)[0] ?? null
      }
      querySelectorAll(selector: string): MiniElement[] {
        const out: MiniElement[] = []
        const walk = (el: MiniElement) => {
          for (const child of el.children) {
            if (child.matches(selector)) out.push(child)
            walk(child)
          }
        }
        walk(this)
        return out
      }
      closest(selector: string): MiniElement | null {
        const find = (start: MiniElement | null): MiniElement | null => {
          let cur = start
          while (cur) {
            if (cur.matches(selector)) return cur
            cur = cur.parentElement
          }
          return null
        }
        return find(this)
      }
    }

    const doc: {
      nodeType: number
      body: MiniElement
      head: MiniElement
      activeElement: MiniElement | null
      visibilityState: string
      defaultView: unknown
      hasFocus: () => boolean
      createElement: (tag: string) => MiniElement
      createElementNS: (_ns: string, tag: string) => MiniElement
      createTextNode: (text: string) => MiniText
      createComment: (text: string) => MiniNode
      querySelector: (s: string) => MiniElement | null
      querySelectorAll: (s: string) => MiniElement[]
      addEventListener: () => void
      removeEventListener: () => void
    } = {
      nodeType: 9,
      body: null as unknown as MiniElement,
      head: null as unknown as MiniElement,
      activeElement: null,
      visibilityState: 'visible',
      defaultView: null as unknown,
      hasFocus: () => true,
      createElement: (tag: string) => new MiniElement(tag),
      createElementNS: (_ns: string, tag: string) => new MiniElement(tag),
      createTextNode: (text: string) => new MiniText(text),
      createComment: (text: string) => new MiniText(text),
      querySelector: (s: string) => doc.body.querySelector(s),
      querySelectorAll: (s: string) => doc.body.querySelectorAll(s),
      addEventListener: () => undefined,
      removeEventListener: () => undefined
    }
    doc.body = new MiniElement('body')
    doc.head = new MiniElement('head')

    const fakeWindow = {
      document: doc,
      HTMLIFrameElement: class {},
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
      setInterval: globalThis.setInterval.bind(globalThis),
      clearInterval: globalThis.clearInterval.bind(globalThis),
      requestAnimationFrame: (cb: FrameRequestCallback) => {
        cb(0)
        return 1
      },
      getComputedStyle: () => ({ position: 'relative' }),
      localStorage: { getItem: () => null, setItem: () => undefined }
    }
    doc.defaultView = fakeWindow

    class FakeMutationObserver {
      observe(): void {}
      disconnect(): void {}
    }

    const savedGlobals = {
      window: globalThis.window,
      document: globalThis.document,
      Node: globalThis.Node,
      Element: globalThis.Element,
      HTMLElement: globalThis.HTMLElement,
      HTMLIFrameElement: globalThis.HTMLIFrameElement,
      MutationObserver: globalThis.MutationObserver
    }

    Object.assign(globalThis, {
      window: fakeWindow,
      document: doc,
      Node: MiniNode,
      Element: MiniElement,
      HTMLElement: MiniElement,
      HTMLIFrameElement: class {},
      MutationObserver: FakeMutationObserver
    })

    try {
      const panel = new MiniElement('div')
      panel.setAttribute('data-dsh-bots-panel', 'true')
      const rail = new MiniElement('div')
      rail.setAttribute('data-dsh-bots-rail', 'true')
      const nav = new MiniElement('div')
      nav.setAttribute('data-dsh-bots-nav', 'true')
      const content = new MiniElement('div')
      rail.append(nav)
      panel.append(rail, content)
      doc.body.append(panel)

      const apiClient = {
        getChannelEventsUrl: () => '/api/recruiting/channels/events',
        getPreferences: vi.fn(async () => ({
          dispatcherSummaryOnly: true,
          blockerDesktopNotify: true,
          disabledPlatforms: ['liepin', '51job'] as const,
          enabledPlatforms: ['boss', 'zhilian'] as const,
          autoOpenBotsOnStartup: true
        })),
        getChannels: vi.fn(async () => ({
          descriptors: DEFAULT_CHANNEL_REGISTRY.filter(
            (d) => d.platform === 'boss' || d.platform === 'zhilian'
          ),
          statuses: [],
          disabledPlatforms: ['liepin', '51job'] as const,
          enabledPlatforms: ['boss', 'zhilian'] as const
        })),
        getBeisenStatus: vi.fn(async () => ({
          personalWeb: { loggedIn: false },
          openApi: { configured: false }
        })),
        getActiveBlockers: vi.fn(async () => ({ items: [] })),
        getCaptureBatches: vi.fn(async () => ({ batches: [] }))
      } as unknown as RecruitingApiClient

      const dispose = installBotsPanelCalibrationBridge({
        apiClient,
        onOpenZhiyuBatch: () => undefined,
        onEmbeddedAvailabilityChange: () => undefined,
        mountRoot: doc.body as unknown as ParentNode
      })

      // Flush async preferences/channels hydration
      await new Promise((r) => setTimeout(r, 20))

      const liepinTile = nav.querySelector(`[${BOTS_SUITE_TILE_ATTR}="liepin"]`)
      const job51Tile = nav.querySelector(`[${BOTS_SUITE_TILE_ATTR}="51job"]`)
      const bossTile = nav.querySelector(`[${BOTS_SUITE_TILE_ATTR}="boss"]`)
      const zhilianTile = nav.querySelector(`[${BOTS_SUITE_TILE_ATTR}="zhilian"]`)
      expect(liepinTile).not.toBeNull()
      expect(job51Tile).not.toBeNull()
      expect(liepinTile?.style.display).toBe('none')
      expect(liepinTile?.getAttribute('aria-hidden')).toBe('true')
      expect(job51Tile?.style.display).toBe('none')
      expect(job51Tile?.getAttribute('aria-hidden')).toBe('true')
      expect(bossTile?.style.display).toBe('')
      expect(zhilianTile?.style.display).toBe('')

      dispose()
      // Let React 19 root unmount flush cleanly before restoring globals
      await new Promise((r) => setTimeout(r, 25))
    } finally {
      Object.assign(globalThis, savedGlobals)
    }
  })

  it('mounts 0 <webview> elements in ChannelBrowserTab when singlePlatform is disabled', () => {
    const apiClient = {
      getChannels: vi.fn(async () => ({
        descriptors: DEFAULT_CHANNEL_REGISTRY.filter(
          (d) => d.platform === 'boss' || d.platform === 'zhilian'
        ),
        statuses: [],
        disabledPlatforms: ['liepin', '51job'] as const,
        enabledPlatforms: ['boss', 'zhilian'] as const
      })),
      syncChannelSnapshot: vi.fn(),
      switchChannelMode: vi.fn()
    } as unknown as RecruitingApiClient

    const html = renderToStaticMarkup(
      createElement(ChannelBrowserTab, {
        apiClient,
        browserBridge: null,
        singlePlatform: 'liepin',
        initialDisabledPlatforms: ['liepin', '51job']
      })
    )
    expect(html).toContain('channel-disabled-notice-liepin')
    expect(html).not.toContain('<webview')
  })

  it('hides disabled platform chips/tabs in ReviewWorkbench, JobPromptsModal, and CalibrationDiffDrawer while keeping historical candidates readable', () => {
    const historicalCandidate: ReviewCandidate = {
      uid: 'lp_hist_01',
      name: '合成历史候选人',
      platform: 'liepin',
      decision: 'recommend',
      score: 88,
      summary: '来自历史批次的合成候选人',
      evidence: [],
      gaps: [],
      draftReason: '',
      attachment: {
        kind: 'none',
        verified: false,
        localPath: null,
        sha256: null,
        filename: null
      },
      pushState: { status: 'not_pushed', requestId: null, batchId: null }
    }

    const baseReviewProps = {
      batches: [],
      defaultPlatform: 'boss' as const,
      disabledPlatforms: ['liepin', '51job'] as const,
      isDemoMode: false,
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
      onOpenZhiyuBatch: () => undefined
    }

    const bossCandidate: ReviewCandidate = {
      ...historicalCandidate,
      uid: 'boss_active_01',
      name: '合成BOSS候选人',
      platform: 'boss'
    }

    // (a) Only enabled-platform candidates -> filter strip hides both 猎聘 and 51job
    const enabledOnlyHtml = renderToStaticMarkup(
      createElement(ReviewWorkbench, {
        ...baseReviewProps,
        candidates: [bossCandidate]
      })
    )
    const enabledStripMatch = /role="group" aria-label="按渠道筛选"[\s\S]*?<\/div>/.exec(
      enabledOnlyHtml
    )
    expect(enabledStripMatch?.[0]).toContain('BOSS')
    expect(enabledStripMatch?.[0]).toContain('智联')
    expect(enabledStripMatch?.[0]).not.toContain('猎聘')
    expect(enabledStripMatch?.[0]).not.toContain('51job')

    // (b) Historical liepin candidate stays readable while 51job (no data) remains hidden
    const reviewHtml = renderToStaticMarkup(
      createElement(ReviewWorkbench, {
        ...baseReviewProps,
        candidates: [historicalCandidate]
      })
    )
    expect(reviewHtml).toContain('BOSS')
    expect(reviewHtml).toContain('智联')
    expect(reviewHtml).toContain('合成历史候选人')
    const filterStripMatch = /role="group" aria-label="按渠道筛选"[\s\S]*?<\/div>/.exec(reviewHtml)
    expect(filterStripMatch?.[0]).toContain('BOSS')
    expect(filterStripMatch?.[0]).toContain('智联')
    expect(filterStripMatch?.[0]).not.toContain('51job')

    const promptsHtml = renderToStaticMarkup(
      createElement(JobPromptsModal, {
        open: true,
        disabledPlatforms: ['liepin', '51job'],
        isDemoMode: false,
        items: [],
        availableJobs: [],
        syncingLive: false,
        liveSyncError: null,
        onSyncLiveJobs: async () => undefined,
        onSavePrompt: async () => ({
          jobKey: 'boss:1',
          jobTitle: '合成岗位',
          platform: 'boss',
          promptText: '',
          updatedAt: '2026-12-15T00:00:00Z'
        }),
        onPolishPrompt: async () => ({ polishedText: '', source: 'local' }),
        onDeletePrompt: async () => undefined,
        onClose: () => undefined
      })
    )
    expect(promptsHtml).toContain('BOSS')
    expect(promptsHtml).toContain('智联')
    expect(promptsHtml).not.toContain('猎聘')
    expect(promptsHtml).not.toContain('前程无忧')

    const diffHtml = renderToStaticMarkup(
      createElement(CalibrationDiffDrawer, {
        open: true,
        disabledPlatforms: ['liepin', '51job'],
        isDemoMode: false,
        items: [],
        availableJobs: [],
        feedbackItems: [],
        metrics: {
          totalCandidates: 0,
          calibratedCount: 0,
          alignedCount: 0,
          disputedCount: 0,
          hitRate: null
        },
        syncingLive: false,
        liveSyncError: null,
        onSyncLiveJobs: async () => undefined,
        onSavePrompt: async () => ({
          jobKey: 'boss:1',
          jobTitle: '合成岗位',
          platform: 'boss',
          prompt: '',
          updatedAt: '2026-12-15T00:00:00Z'
        }),
        onDeletePrompt: async () => undefined,
        onClose: () => undefined
      })
    )
    expect(diffHtml).toContain('BOSS')
    expect(diffHtml).toContain('智联')
    expect(diffHtml).not.toContain('猎聘')
    expect(diffHtml).not.toContain('前程无忧')
  })
})

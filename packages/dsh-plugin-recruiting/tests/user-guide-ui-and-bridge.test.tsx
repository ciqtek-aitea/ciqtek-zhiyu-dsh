import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { BeisenBrowserTab } from '../src/client/components/BeisenBrowserTab.js'
import { RecruitingUserGuideView } from '../src/client/components/RecruitingUserGuideView.js'
import {
  BOTS_CALIBRATION_PANE_ATTR,
  BOTS_FOOTER_SPLIT_ATTR,
  BOTS_INCIDENT_MODAL_ATTR,
  BOTS_INCIDENT_REPORT_ATTR,
  BOTS_USER_GUIDE_ATTR,
  BOTS_USER_GUIDE_DOT_ATTR,
  installBotsPanelCalibrationBridge
} from '../src/client/lib/bots-panel-bridge.js'
import {
  createFallbackGuideReadiness,
  FORBIDDEN_JARGON_RE,
  FORBIDDEN_SECRET_OR_PATH_RE,
  GROUP_B_FORBIDDEN_RE,
  USER_GUIDE_SEEN_STORAGE_KEY,
  type GuideChapterId
} from '../src/client/lib/user-guide-content.js'
import type { RecruitingApiClient } from '../src/client/types.js'
import type { RecruitingGuideReadinessResponse } from '../src/shared/types.js'

class MiniNode {
  parentElement: MiniElement | null = null
  childNodes: MiniNode[] = []
  nodeType = 1
  ownerDocument: MiniDocument | null = null

  get isConnected(): boolean {
    if (this instanceof MiniDocument) return true
    if (this instanceof MiniElement && this.tagName === 'BODY') return true
    let cur: MiniNode | null = this.parentElement
    while (cur) {
      if (cur instanceof MiniDocument) return true
      if (cur instanceof MiniElement && cur.tagName === 'BODY') return true
      cur = cur.parentElement
    }
    return false
  }

  get parentNode(): MiniNode | null {
    return this.parentElement
  }

  get children(): MiniElement[] {
    return this.childNodes.filter((n): n is MiniElement => n instanceof MiniElement)
  }

  get firstElementChild(): MiniElement | null {
    return this.children[0] ?? null
  }

  get nextElementSibling(): MiniElement | null {
    if (!this.parentElement) return null
    const siblings = this.parentElement.children
    const idx = siblings.indexOf(this as unknown as MiniElement)
    return idx >= 0 ? (siblings[idx + 1] ?? null) : null
  }

  contains(other: unknown): boolean {
    if (other === this) return true
    for (const c of this.childNodes) {
      if (c === other || c.contains(other)) return true
    }
    return false
  }
}

class MiniTextNode extends MiniNode {
  nodeValue: string
  constructor(text: string) {
    super()
    this.nodeType = 3
    this.nodeValue = text
  }
}

class MiniElement extends MiniNode {
  readonly tagName: string
  readonly attrs = new Map<string, string>()
  readonly style: Record<string, string> & {
    setProperty: (k: string, v: string) => void
    removeProperty: (k: string) => void
  }
  readonly listeners = new Map<string, Array<(ev: unknown) => void>>()
  className = ''
  title = ''
  type = ''
  disabled = false
  hidden = false
  private _text = ''

  constructor(tag: string) {
    super()
    this.tagName = tag.toUpperCase()
    const bag: Record<string, string> = {}
    this.style = Object.assign(bag, {
      setProperty: (k: string, v: string) => {
        bag[k] = v
      },
      removeProperty: (k: string) => {
        delete bag[k]
      }
    })
  }

  get textContent(): string {
    if (this.childNodes.length === 0) return this._text
    return (
      this._text +
      this.childNodes
        .map((c) => (c instanceof MiniTextNode ? c.nodeValue : c instanceof MiniElement ? c.textContent : ''))
        .join('')
    )
  }

  set textContent(v: string) {
    this._text = v
    this.childNodes = []
  }

  setAttribute(name: string, value: string): void {
    this.attrs.set(name, String(value))
    if (name === 'class') this.className = String(value)
    if (name === 'title') this.title = String(value)
  }

  getAttribute(name: string): string | null {
    return this.attrs.has(name) ? (this.attrs.get(name) ?? null) : null
  }

  hasAttribute(name: string): boolean {
    return this.attrs.has(name)
  }

  removeAttribute(name: string): void {
    this.attrs.delete(name)
  }

  append(...nodes: Array<MiniNode | string>): void {
    for (const n of nodes) {
      const child = typeof n === 'string' ? new MiniTextNode(n) : n
      if (child.parentElement) {
        child.parentElement.removeChild(child)
      }
      child.parentElement = this
      if (this.ownerDocument && !child.ownerDocument) {
        child.ownerDocument = this.ownerDocument
      }
      this.childNodes.push(child)
    }
  }

  appendChild<T extends MiniNode>(node: T): T {
    this.append(node)
    return node
  }

  removeChild<T extends MiniNode>(node: T): T {
    const idx = this.childNodes.indexOf(node)
    if (idx >= 0) {
      this.childNodes.splice(idx, 1)
      node.parentElement = null
    }
    return node
  }

  replaceChildren(...nodes: Array<MiniNode | string>): void {
    for (const c of this.childNodes) c.parentElement = null
    this.childNodes = []
    this._text = ''
    this.append(...nodes)
  }

  remove(): void {
    this.parentElement?.removeChild(this)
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

  click(): void {
    const ev = {
      target: this,
      stopPropagation: () => undefined,
      preventDefault: () => undefined
    }
    for (const fn of this.listeners.get('click') ?? []) {
      fn(ev)
    }
  }

  matches(selector: string): boolean {
    return selector
      .split(',')
      .map((s) => s.trim())
      .some((part) => {
        if (!part) return false
        const attrEq = part.match(/^([a-zA-Z0-9_-]*)\[([a-zA-Z0-9_-]+)="([^"]*)"\]$/)
        if (attrEq) {
          const [, tag, attr, val] = attrEq
          if (tag && tag.toUpperCase() !== this.tagName) return false
          return this.getAttribute(attr) === val
        }
        const attrOnly = part.match(/^([a-zA-Z0-9_-]*)\[([a-zA-Z0-9_-]+)\]$/)
        if (attrOnly) {
          const [, tag, attr] = attrOnly
          if (tag && tag.toUpperCase() !== this.tagName) return false
          return this.hasAttribute(attr)
        }
        const tagClass = part.match(/^([a-zA-Z0-9_-]+)\.([a-zA-Z0-9_-]+)$/)
        if (tagClass) {
          const [, tag, cls] = tagClass
          return this.tagName === tag.toUpperCase() && this.className.split(/\s+/).includes(cls)
        }
        return part.toUpperCase() === this.tagName
      })
  }

  closest(selector: string): MiniElement | null {
    if (this.matches(selector)) return this
    let cur: MiniElement | null = this.parentElement
    while (cur) {
      if (cur.matches(selector)) return cur
      cur = cur.parentElement
    }
    return null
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

  querySelector(selector: string): MiniElement | null {
    return this.querySelectorAll(selector)[0] ?? null
  }
}

class MiniDocument extends MiniNode {
  readonly body = new MiniElement('body')
  readonly documentElement = new MiniElement('html')
  activeElement: MiniElement | null = null
  defaultView: unknown = null
  visibilityState = 'visible'
  constructor() {
    super()
    this.nodeType = 9
    this.ownerDocument = this
    this.body.ownerDocument = this
    this.documentElement.ownerDocument = this
  }
  createElement(tag: string): MiniElement {
    const el = new MiniElement(tag)
    el.ownerDocument = this
    return el
  }
  createElementNS(_ns: string, tag: string): MiniElement {
    const el = new MiniElement(tag)
    el.ownerDocument = this
    return el
  }
  createTextNode(text: string): MiniTextNode {
    const node = new MiniTextNode(text)
    node.ownerDocument = this
    return node
  }
  addEventListener(): void {
    // noop
  }
  removeEventListener(): void {
    // noop
  }
  querySelector(selector: string): MiniElement | null {
    return this.body.querySelector(selector)
  }
  querySelectorAll(selector: string): MiniElement[] {
    return this.body.querySelectorAll(selector)
  }
}

function makeReadiness(
  overrides: Partial<RecruitingGuideReadinessResponse> = {}
): RecruitingGuideReadinessResponse {
  const base = createFallbackGuideReadiness(
    overrides.disabledPlatforms ?? [],
    overrides.commissionVisible ?? false
  )
  return {
    ...base,
    degradedSubsystems: [],
    ...overrides
  }
}

function stripHtmlTags(html: string): string {
  return html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()
}

describe('RecruitingUserGuideView & BotsPanel zero-height bridge (Item #387 M2)', () => {
  it('E-387-04 & E-387-05: Group A renders all 4 platforms, conditional commission card, and 0 engineering jargon', () => {
    const readinessA = makeReadiness({
      disabledPlatforms: [],
      commissionVisible: true,
      platforms: {
        ready: true,
        loggedInPlatformCount: 4,
        enabledPlatformCount: 4,
        totalOnlineAccounts: 5,
        totalConfiguredAccounts: 5,
        items: [
          { platform: 'boss', label: 'BOSS', totalSlots: 2, onlineSlots: 2, loggedIn: true, needsAttention: false },
          { platform: 'zhilian', label: '智联', totalSlots: 1, onlineSlots: 1, loggedIn: true, needsAttention: false },
          { platform: 'liepin', label: '猎聘', totalSlots: 1, onlineSlots: 1, loggedIn: true, needsAttention: false },
          { platform: '51job', label: '51job', totalSlots: 1, onlineSlots: 1, loggedIn: true, needsAttention: false }
        ]
      },
      zhiyu: { ready: true, expired: false },
      beisen: { ready: true, personalWebReady: true, personalWebState: 'online', openApiReady: true },
      mobile: { ready: true, pairedDeviceCount: 1, relayConfigured: true }
    })

    const chapters: GuideChapterId[] = ['start', 'sourcing', 'multi', 'beisen', 'faq']
    for (const ch of chapters) {
      const html = renderToStaticMarkup(
        createElement(RecruitingUserGuideView, {
          apiClient: {} as RecruitingApiClient,
          initialReadiness: readinessA,
          initialChapter: ch,
          onNavigate: () => true,
          onClose: () => undefined
        })
      )
      const visibleText = stripHtmlTags(html)
      expect(visibleText).not.toMatch(FORBIDDEN_JARGON_RE)
      expect(visibleText).not.toMatch(FORBIDDEN_SECRET_OR_PATH_RE)

      if (ch === 'start') {
        expect(html).toContain('已按本机自动适配：4 平台全开放')
        expect(html).toContain('4/4 项全部就绪，可以直接开跑')
        expect(html).toContain('已连接 1 台手机')
      }
      if (ch === 'beisen') {
        expect(html).toContain('data-testid="commission-quick-card"')
        expect(html).toContain('打开 AI 电话 →')
      }
      if (ch === 'faq') {
        expect(html).toContain('纯净模式')
        expect(html).toContain('关闭增强防护')
        expect(html).toContain('data-testid="guide-open-incident-btn"')
      }
    }
  })

  it('E-387-04 & E-387-06: Group B renders ZERO mentions of Liepin/51job/Commission across all 5 chapters, search empty state, and DingTalk preview', () => {
    const readinessB = makeReadiness({
      disabledPlatforms: ['liepin', '51job'],
      commissionVisible: false
    })

    const chapters: GuideChapterId[] = ['start', 'sourcing', 'multi', 'beisen', 'faq']
    for (const ch of chapters) {
      const html = renderToStaticMarkup(
        createElement(RecruitingUserGuideView, {
          apiClient: {} as RecruitingApiClient,
          initialReadiness: readinessB,
          initialChapter: ch,
          initialDingTalkOpen: ch === 'start',
          onNavigate: () => true,
          onClose: () => undefined
        })
      )
      const visibleText = stripHtmlTags(html)
      expect(visibleText, `Group B leaked on chapter ${ch}`).not.toMatch(GROUP_B_FORBIDDEN_RE)
      expect(visibleText).not.toContain('提成中台')
      expect(visibleText).not.toMatch(FORBIDDEN_JARGON_RE)
      expect(visibleText).not.toMatch(FORBIDDEN_SECRET_OR_PATH_RE)

      if (ch === 'start') {
        expect(html).toContain('已按本机自动适配：BOSS · 智联')
        expect(html).toContain('data-testid="dingtalk-popover"')
        expect(html).toContain('BOSS、智联（本机精简版）')
      }
    }

    // Group B searching disabled platform renders clean empty state
    const emptySearchHtml = renderToStaticMarkup(
      createElement(RecruitingUserGuideView, {
        apiClient: {} as RecruitingApiClient,
        initialReadiness: readinessB,
        initialSearchQuery: '猎聘',
        onNavigate: () => true,
        onClose: () => undefined
      })
    )
    expect(emptySearchHtml).toContain('data-testid="guide-search-empty"')
    expect(emptySearchHtml).toContain('直接去问 @zp')

    // Live cross-chapter search matches Huawei card cleanly & mutes all 5 chapter tabs uniformly
    const hitSearchHtml = renderToStaticMarkup(
      createElement(RecruitingUserGuideView, {
        apiClient: {} as RecruitingApiClient,
        initialReadiness: readinessB,
        initialSearchQuery: '华为',
        onNavigate: () => true,
        onClose: () => undefined
      })
    )
    expect(hitSearchHtml).not.toContain('data-testid="guide-search-empty"')
    expect(hitSearchHtml).toContain('纯净模式')
    expect(hitSearchHtml).toContain('placeholder="搜功能、话术或排障（如：副号 / 华为）"')
    expect(hitSearchHtml).toContain('data-testid="guide-tabs-bar" data-searching="true"')
    expect(hitSearchHtml).not.toContain('ug-tab-btn is-active')
  })

  it('E-387-03: BeisenBrowserTab honors initialSubView="phone" without breaking WebView keep-alive', () => {
    const html = renderToStaticMarkup(
      createElement(BeisenBrowserTab, {
        apiClient: {} as RecruitingApiClient,
        initialSubView: 'phone',
        targetSubView: 'phone',
        targetSubViewNonce: 1
      })
    )
    expect(html).toContain('aria-selected="true"')
    expect(html).toContain('AI 电话')
  })

  it('E-387-01 & E-387-02: bots-panel-bridge mounts <=26px split footer, shows blue dot ONLY on new unread device, clears permanently on open, and preserves keep-alive overlay', async () => {
    const doc = new MiniDocument()
    const storageMap = new Map<string, string>()
    class FakeIframe extends MiniElement {}
    const fakeWindow = {
      document: doc,
      HTMLIFrameElement: FakeIframe,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
      requestAnimationFrame: (cb: FrameRequestCallback) => {
        cb(0)
        return 1
      },
      getComputedStyle: () => ({ position: 'relative', backgroundColor: 'rgb(20, 23, 29)' }),
      localStorage: {
        getItem: (k: string) => storageMap.get(k) ?? null,
        setItem: (k: string, v: string) => {
          storageMap.set(k, v)
        },
        removeItem: (k: string) => {
          storageMap.delete(k)
        }
      }
    }
    doc.defaultView = fakeWindow

    const prevGlobals = {
      window: globalThis.window,
      document: globalThis.document,
      Node: globalThis.Node,
      Element: globalThis.Element,
      HTMLElement: globalThis.HTMLElement,
      HTMLIFrameElement: (globalThis as Record<string, unknown>).HTMLIFrameElement,
      MutationObserver: globalThis.MutationObserver
    }

    class FakeMutationObserver {
      observe(): void {
        // noop
      }
      disconnect(): void {
        // noop
      }
    }

    Object.assign(globalThis, {
      window: fakeWindow,
      document: doc,
      Node: MiniNode,
      Element: MiniElement,
      HTMLElement: MiniElement,
      HTMLIFrameElement: FakeIframe,
      MutationObserver: FakeMutationObserver
    })

    const panel = new MiniElement('div')
    panel.setAttribute('data-dsh-bots-panel', 'true')
    const rail = new MiniElement('div')
    rail.setAttribute('data-dsh-bots-rail', 'true')
    const nav = new MiniElement('div')
    nav.setAttribute('data-dsh-bots-nav', 'true')
    rail.append(nav)
    const contentPane = new MiniElement('div')
    panel.append(rail, contentPane)
    doc.body.append(panel)

    const newDeviceReadiness = makeReadiness({
      disabledPlatforms: ['liepin', '51job'],
      commissionVisible: false
    })
    const getGuideReadinessSpy = vi.fn(async () => newDeviceReadiness)
    const apiClient = {
      getGuideReadiness: getGuideReadinessSpy,
      getPreferences: async () => ({
        dispatcherSummaryOnly: true,
        blockerDesktopNotify: true,
        disabledPlatforms: ['liepin', '51job'] as const,
        enabledPlatforms: ['boss', 'zhilian'] as const,
        autoOpenBotsOnStartup: true
      }),
      getChannels: async () => ({
        descriptors: [],
        statuses: [],
        slotStatuses: [],
        disabledPlatforms: ['liepin', '51job'] as const
      })
    } as unknown as RecruitingApiClient

    const uninstall = installBotsPanelCalibrationBridge({
      apiClient,
      onOpenZhiyuBatch: () => undefined,
      onEmbeddedAvailabilityChange: () => undefined,
      mountRoot: doc.body as unknown as ParentNode
    })

    try {
      // Wait for initial async readiness hydration
      await new Promise((resolve) => setTimeout(resolve, 30))

      const split = nav.querySelector(`[${BOTS_FOOTER_SPLIT_ATTR}]`)
      expect(split).not.toBeNull()
      expect(split?.style.order).toBe('18')
      expect(split?.style.height).toBe('26px')
      expect(split?.style.minHeight).toBe('26px')
      expect(split?.style.gridColumn).toBe('1 / -1')

      const guideBtn = split?.querySelector(`[${BOTS_USER_GUIDE_ATTR}]`)
      const incidentBtn = split?.querySelector(`[${BOTS_INCIDENT_REPORT_ATTR}]`)
      const dot = guideBtn?.querySelector(`[${BOTS_USER_GUIDE_DOT_ATTR}]`)
      expect(guideBtn).not.toBeNull()
      expect(incidentBtn).not.toBeNull()
      expect(dot).not.toBeNull()

      // New device (0 logged in & unread) -> blue dot visible!
      expect(dot?.getAttribute('data-visible')).toBe('true')
      expect(dot?.style.display).toBe('block')

      // Click 📖 使用指南 -> opens overlay with visibility: visible (never display: none) & clears blue dot permanently
      guideBtn?.click()
      const overlay = contentPane.querySelector(`[${BOTS_CALIBRATION_PANE_ATTR}]`)
      expect(overlay?.style.display).toBe('flex')
      expect(overlay?.style.visibility).toBe('visible')
      expect(guideBtn?.getAttribute('data-active')).toBe('true')
      expect(dot?.getAttribute('data-visible')).toBe('false')
      expect(dot?.style.display).toBe('none')
      expect(storageMap.get(USER_GUIDE_SEEN_STORAGE_KEY)).toBe('1')

      // Clicking 📖 使用指南 again closes overlay via visibility: hidden (preserving WebViews)
      guideBtn?.click()
      expect(overlay?.style.display).toBe('flex')
      expect(overlay?.style.visibility).toBe('hidden')
      expect(guideBtn?.getAttribute('data-active')).toBe('false')

      // Clicking 🐞 报障反馈 still opens IncidentReportModal unchanged
      incidentBtn?.click()
      expect(panel.querySelector(`[${BOTS_INCIDENT_MODAL_ATTR}]`)).not.toBeNull()
    } finally {
      await new Promise((resolve) => setImmediate(resolve))
      uninstall()
      await new Promise((resolve) => setImmediate(resolve))
      Object.assign(globalThis, prevGlobals)
    }
  })

  it('E-387-02: existing device with >=1 logged-in platform NEVER shows unread blue dot', async () => {
    const doc = new MiniDocument()
    const storageMap = new Map<string, string>()
    class FakeIframe extends MiniElement {}
    const fakeWindow = {
      document: doc,
      HTMLIFrameElement: FakeIframe,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
      requestAnimationFrame: (cb: FrameRequestCallback) => {
        cb(0)
        return 1
      },
      getComputedStyle: () => ({ position: 'relative', backgroundColor: 'rgb(20, 23, 29)' }),
      localStorage: {
        getItem: (k: string) => storageMap.get(k) ?? null,
        setItem: (k: string, v: string) => {
          storageMap.set(k, v)
        },
        removeItem: (k: string) => {
          storageMap.delete(k)
        }
      }
    }
    doc.defaultView = fakeWindow

    const prevGlobals = {
      window: globalThis.window,
      document: globalThis.document,
      Node: globalThis.Node,
      Element: globalThis.Element,
      HTMLElement: globalThis.HTMLElement,
      HTMLIFrameElement: (globalThis as Record<string, unknown>).HTMLIFrameElement,
      MutationObserver: globalThis.MutationObserver
    }

    class FakeMutationObserver {
      observe(): void {
        // noop
      }
      disconnect(): void {
        // noop
      }
    }

    Object.assign(globalThis, {
      window: fakeWindow,
      document: doc,
      Node: MiniNode,
      Element: MiniElement,
      HTMLElement: MiniElement,
      HTMLIFrameElement: FakeIframe,
      MutationObserver: FakeMutationObserver
    })

    const panel = new MiniElement('div')
    panel.setAttribute('data-dsh-bots-panel', 'true')
    const rail = new MiniElement('div')
    rail.setAttribute('data-dsh-bots-rail', 'true')
    const nav = new MiniElement('div')
    nav.setAttribute('data-dsh-bots-nav', 'true')
    rail.append(nav)
    const contentPane = new MiniElement('div')
    panel.append(rail, contentPane)
    doc.body.append(panel)

    const apiClient = {
      getChannels: async () => ({
        descriptors: [],
        statuses: [
          {
            platform: 'boss',
            slotId: 'default',
            state: 'human_gui',
            accountId: 'boss-1',
            accountName: '陈帆',
            companyName: null,
            quotaSummary: null,
            interventionReason: null,
            interventionCode: null,
            aiStartedAt: null,
            lastSyncedAt: null,
            officialViewLocked: false,
            protocolAllowed: true,
            sessionTurnActive: false,
            updatedAt: new Date().toISOString()
          }
        ],
        disabledPlatforms: [] as const
      })
    } as unknown as RecruitingApiClient

    const uninstall = installBotsPanelCalibrationBridge({
      apiClient,
      onOpenZhiyuBatch: () => undefined,
      onEmbeddedAvailabilityChange: () => undefined,
      mountRoot: doc.body as unknown as ParentNode
    })

    try {
      await new Promise((resolve) => setTimeout(resolve, 30))
      const dot = nav.querySelector(`[${BOTS_USER_GUIDE_DOT_ATTR}]`)
      expect(dot).not.toBeNull()
      expect(dot?.getAttribute('data-visible')).toBe('false')
      expect(dot?.style.display).toBe('none')
    } finally {
      await new Promise((resolve) => setImmediate(resolve))
      uninstall()
      await new Promise((resolve) => setImmediate(resolve))
      Object.assign(globalThis, prevGlobals)
    }
  })
})

import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { BeisenBrowserTab } from '../src/client/components/BeisenBrowserTab.js'
import {
  ANTI_RISK_DEVICE_HYGIENE_NOTICE,
  ChannelBrowserTab
} from '../src/client/components/ChannelBrowserTab.js'
import { ZhiyuPlatformTab } from '../src/client/components/ZhiyuPlatformTab.js'
import {
  applyOverlayHostVisibility,
  EmbeddedRecruitingSuiteOverlay,
  type OverlayViewState
} from '../src/client/lib/bots-panel-bridge.js'
import {
  getBrowserTabUrlStorageKey,
  loadRememberedBrowserUrl,
  saveRememberedBrowserUrl
} from '../src/client/lib/browser-tab-url-memory.js'
import type { DesktopBrowserBridge, RecruitingApiClient } from '../src/client/types.js'
import { BEISEN_CHANNEL_DESCRIPTOR, DEFAULT_CHANNEL_REGISTRY } from '../src/shared/channels.js'
import type {
  BeisenDualStatusResponse,
  BeisenPersonalWebStatus,
  ChannelSessionStatus,
  PlatformId
} from '../src/shared/types.js'

// ---------------------------------------------------------------------------
// Minimal standards-compliant in-memory DOM shim for React 19 `createRoot`
// under Vitest `environment: 'node'` (zero extra npm dependencies).
// ---------------------------------------------------------------------------

type EventListenerEntry = {
  listener: (event: FakeEvent) => void
  capture: boolean
  once: boolean
}

class FakeEvent {
  readonly type: string
  readonly bubbles: boolean
  readonly cancelable: boolean
  target: FakeNode | null = null
  currentTarget: FakeNode | null = null
  defaultPrevented = false
  propagationStopped = false
  isMainFrame?: boolean
  url?: string
  data?: string

  constructor(type: string, init: Record<string, unknown> = {}) {
    this.type = type
    this.bubbles = Boolean(init.bubbles)
    this.cancelable = Boolean(init.cancelable)
    Object.assign(this, init)
  }

  preventDefault(): void {
    this.defaultPrevented = true
  }

  stopPropagation(): void {
    this.propagationStopped = true
  }

  stopImmediatePropagation(): void {
    this.propagationStopped = true
  }
}

class FakeNode {
  nodeType: number
  nodeName: string
  ownerDocument: FakeDocument | null = null
  parentNode: FakeNode | null = null
  readonly childNodes: FakeNode[] = []
  readonly listeners = new Map<string, EventListenerEntry[]>()
  private _nodeValue: string | null = null

  constructor(nodeType: number, nodeName: string, ownerDocument: FakeDocument | null) {
    this.nodeType = nodeType
    this.nodeName = nodeName
    this.ownerDocument = ownerDocument
  }

  get parentElement(): FakeElement | null {
    return this.parentNode instanceof FakeElement ? this.parentNode : null
  }

  get firstChild(): FakeNode | null {
    return this.childNodes[0] ?? null
  }

  get lastChild(): FakeNode | null {
    return this.childNodes[this.childNodes.length - 1] ?? null
  }

  get nextSibling(): FakeNode | null {
    if (!this.parentNode) return null
    const idx = this.parentNode.childNodes.indexOf(this)
    return idx >= 0 ? (this.parentNode.childNodes[idx + 1] ?? null) : null
  }

  get previousSibling(): FakeNode | null {
    if (!this.parentNode) return null
    const idx = this.parentNode.childNodes.indexOf(this)
    return idx > 0 ? (this.parentNode.childNodes[idx - 1] ?? null) : null
  }

  get isConnected(): boolean {
    if (this === this.ownerDocument || this === this.ownerDocument?.body) return true
    let cur: FakeNode | null = this.parentNode
    while (cur) {
      if (cur === this.ownerDocument || cur === this.ownerDocument?.body) return true
      cur = cur.parentNode
    }
    return false
  }

  get nodeValue(): string | null {
    return this._nodeValue
  }

  set nodeValue(val: string | null) {
    this._nodeValue = val
  }

  get textContent(): string {
    if (this.nodeType === 3 || this.nodeType === 8) return this._nodeValue ?? ''
    return this.childNodes.map((c) => c.textContent).join('')
  }

  set textContent(val: string) {
    if (this.nodeType === 3 || this.nodeType === 8) {
      this._nodeValue = String(val)
      return
    }
    for (const child of [...this.childNodes]) {
      child.parentNode = null
    }
    this.childNodes.length = 0
    if (val !== '') {
      const txt = new FakeNode(3, '#text', this.ownerDocument)
      txt.nodeValue = String(val)
      this.appendChild(txt)
    }
  }

  appendChild<T extends FakeNode>(child: T): T {
    if (child.parentNode) {
      child.parentNode.removeChild(child)
    }
    child.parentNode = this
    this.childNodes.push(child)
    return child
  }

  insertBefore<T extends FakeNode>(newChild: T, refChild: FakeNode | null): T {
    if (!refChild) return this.appendChild(newChild)
    if (newChild.parentNode) {
      newChild.parentNode.removeChild(newChild)
    }
    const idx = this.childNodes.indexOf(refChild)
    if (idx < 0) {
      return this.appendChild(newChild)
    }
    newChild.parentNode = this
    this.childNodes.splice(idx, 0, newChild)
    return newChild
  }

  removeChild<T extends FakeNode>(child: T): T {
    const idx = this.childNodes.indexOf(child)
    if (idx >= 0) {
      this.childNodes.splice(idx, 1)
      child.parentNode = null
    }
    return child
  }

  remove(): void {
    this.parentNode?.removeChild(this)
  }

  replaceChildren(...nodes: FakeNode[]): void {
    for (const child of [...this.childNodes]) {
      child.parentNode = null
    }
    this.childNodes.length = 0
    for (const n of nodes) {
      this.appendChild(n)
    }
  }

  contains(other: FakeNode | null): boolean {
    let cur: FakeNode | null = other
    while (cur) {
      if (cur === this) return true
      cur = cur.parentNode
    }
    return false
  }

  addEventListener(
    type: string,
    listener: ((event: FakeEvent) => void) | { handleEvent: (event: FakeEvent) => void },
    options?: boolean | { capture?: boolean; once?: boolean }
  ): void {
    const fn = typeof listener === 'function' ? listener : (ev: FakeEvent) => listener.handleEvent(ev)
    const capture = typeof options === 'boolean' ? options : Boolean(options?.capture)
    const once = typeof options === 'object' && options !== null ? Boolean(options.once) : false
    let bucket = this.listeners.get(type)
    if (!bucket) {
      bucket = []
      this.listeners.set(type, bucket)
    }
    if (!bucket.some((e) => e.listener === fn && e.capture === capture)) {
      bucket.push({ listener: fn, capture, once })
    }
  }

  removeEventListener(
    type: string,
    listener: (event: FakeEvent) => void,
    options?: boolean | { capture?: boolean }
  ): void {
    const capture = typeof options === 'boolean' ? options : Boolean(options?.capture)
    const bucket = this.listeners.get(type)
    if (!bucket) return
    const idx = bucket.findIndex((e) => e.listener === listener && e.capture === capture)
    if (idx >= 0) bucket.splice(idx, 1)
  }

  dispatchEvent(event: FakeEvent): boolean {
    event.target = this
    const chain: FakeNode[] = [this]
    let cur: FakeNode | null = this.parentNode
    while (cur) {
      chain.push(cur)
      cur = cur.parentNode
    }

    // Capture phase (top -> down)
    for (let i = chain.length - 1; i >= 1; i -= 1) {
      const node = chain[i]
      if (event.propagationStopped) break
      node.invokeListeners(event, true)
    }

    // Target + bubble phase (bottom -> up)
    for (let i = 0; i < chain.length; i += 1) {
      const node = chain[i]
      if (i > 0 && !event.bubbles) break
      if (event.propagationStopped) break
      node.invokeListeners(event, false)
    }
    return !event.defaultPrevented
  }

  private invokeListeners(event: FakeEvent, capture: boolean): void {
    const bucket = this.listeners.get(event.type)
    if (!bucket || bucket.length === 0) return
    event.currentTarget = this
    for (const entry of [...bucket]) {
      if (entry.capture !== capture) continue
      if (entry.once) {
        this.removeEventListener(event.type, entry.listener, capture)
      }
      entry.listener(event)
    }
  }
}

class FakeElement extends FakeNode {
  readonly tagName: string
  readonly namespaceURI: string
  readonly attributes = new Map<string, string>()
  readonly style: Record<string, string> & {
    setProperty: (k: string, v: string) => void
    removeProperty: (k: string) => void
  }
  readonly dataset: Record<string, string>
  disabled = false
  tabIndex = 0
  src = ''
  currentUrl = ''
  loadURL?: ReturnType<typeof vi.fn>
  reload?: ReturnType<typeof vi.fn>
  getURL?: () => string

  constructor(tagName: string, ownerDocument: FakeDocument, namespaceURI = 'http://www.w3.org/1999/xhtml') {
    super(1, tagName.toUpperCase(), ownerDocument)
    this.tagName = tagName.toUpperCase()
    this.namespaceURI = namespaceURI

    const styleStore: Record<string, string> = {}
    this.style = Object.assign(styleStore, {
      setProperty(k: string, v: string) {
        styleStore[k] = v
      },
      removeProperty(k: string) {
        delete styleStore[k]
      }
    })

    this.dataset = new Proxy<Record<string, string>>(
      {},
      {
        get: (_t, prop: string) => {
          const attr = `data-${prop.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`)}`
          return this.attributes.get(attr)
        },
        set: (_t, prop: string, val: string) => {
          const attr = `data-${prop.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`)}`
          this.attributes.set(attr, String(val))
          return true
        }
      }
    )

    if (tagName.toLowerCase() === 'webview') {
      this.currentUrl = 'about:blank'
      this.loadURL = vi.fn((url: string) => {
        this.currentUrl = url
        return Promise.resolve()
      })
      this.reload = vi.fn()
      this.getURL = () => this.currentUrl
    }
  }

  get className(): string {
    return this.attributes.get('class') ?? ''
  }

  set className(val: string) {
    this.attributes.set('class', val)
  }

  get id(): string {
    return this.attributes.get('id') ?? ''
  }

  set id(val: string) {
    this.attributes.set('id', val)
  }

  get title(): string {
    return this.attributes.get('title') ?? ''
  }

  set title(val: string) {
    this.attributes.set('title', val)
  }

  get inert(): boolean {
    return this.attributes.has('inert')
  }

  set inert(val: boolean) {
    if (val) {
      this.attributes.set('inert', '')
    } else {
      this.attributes.delete('inert')
    }
  }

  setAttribute(name: string, value: string): void {
    const key = name.toLowerCase()
    this.attributes.set(key, String(value))
    if (key === 'disabled') this.disabled = true
    if (key === 'src') this.src = String(value)
  }

  setAttributeNS(_ns: string | null, name: string, value: string): void {
    this.setAttribute(name, value)
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name.toLowerCase()) ?? null
  }

  removeAttribute(name: string): void {
    const key = name.toLowerCase()
    this.attributes.delete(key)
    if (key === 'disabled') this.disabled = false
  }

  hasAttribute(name: string): boolean {
    return this.attributes.has(name.toLowerCase())
  }

  getAttributeNames(): string[] {
    return [...this.attributes.keys()]
  }

  click(): void {
    if (this.disabled) return
    this.dispatchEvent(new FakeEvent('click', { bubbles: true, cancelable: true }))
  }

  focus(): void {
    if (this.ownerDocument) {
      this.ownerDocument.activeElement = this
    }
  }

  querySelectorAll(selector: string): FakeElement[] {
    const results: FakeElement[] = []
    const visit = (node: FakeNode) => {
      for (const child of node.childNodes) {
        if (child instanceof FakeElement) {
          if (matchesSimpleSelector(child, selector)) {
            results.push(child)
          }
          visit(child)
        }
      }
    }
    visit(this)
    return results
  }

  querySelector(selector: string): FakeElement | null {
    return this.querySelectorAll(selector)[0] ?? null
  }
}

function matchesSimpleSelector(el: FakeElement, selector: string): boolean {
  const attrEq = selector.match(/^\[([a-zA-Z0-9_-]+)="([^"]+)"\]$/)
  if (attrEq) {
    return el.getAttribute(attrEq[1]) === attrEq[2]
  }
  const attrOnly = selector.match(/^\[([a-zA-Z0-9_-]+)\]$/)
  if (attrOnly) {
    return el.hasAttribute(attrOnly[1])
  }
  if (/^[a-zA-Z0-9_-]+$/.test(selector)) {
    return el.tagName === selector.toUpperCase()
  }
  return false
}

class FakeDocument extends FakeNode {
  readonly body: FakeElement
  readonly documentElement: FakeElement
  readonly defaultView: FakeWindow
  activeElement: FakeElement | null = null
  visibilityState: 'visible' | 'hidden' = 'visible'
  readonly createdWebviews: FakeElement[] = []

  constructor(win: FakeWindow) {
    super(9, '#document', null)
    this.ownerDocument = this
    this.defaultView = win
    this.documentElement = new FakeElement('html', this)
    this.body = new FakeElement('body', this)
    this.appendChild(this.documentElement)
    this.documentElement.appendChild(this.body)
  }

  createElement(tagName: string): FakeElement {
    const el = new FakeElement(tagName, this)
    if (tagName.toLowerCase() === 'webview') {
      this.createdWebviews.push(el)
    }
    return el
  }

  createElementNS(ns: string, tagName: string): FakeElement {
    return new FakeElement(tagName, this, ns)
  }

  createTextNode(text: string): FakeNode {
    const node = new FakeNode(3, '#text', this)
    node.nodeValue = String(text)
    return node
  }

  createComment(text: string): FakeNode {
    const node = new FakeNode(8, '#comment', this)
    node.nodeValue = String(text)
    return node
  }

  createDocumentFragment(): FakeNode {
    return new FakeNode(11, '#document-fragment', this)
  }

  querySelector(selector: string): FakeElement | null {
    return this.body.querySelector(selector)
  }

  querySelectorAll(selector: string): FakeElement[] {
    return this.body.querySelectorAll(selector)
  }
}

class FakeStorage {
  readonly store = new Map<string, string>()

  getItem(key: string): string | null {
    return this.store.get(key) ?? null
  }

  setItem(key: string, value: string): void {
    this.store.set(key, String(value))
  }

  removeItem(key: string): void {
    this.store.delete(key)
  }

  clear(): void {
    this.store.clear()
  }
}

class FakeWindow {
  readonly document: FakeDocument
  readonly localStorage = new FakeStorage()
  readonly location = { protocol: 'dsh-app:', href: 'dsh-app://localhost/' }
  readonly listeners = new Map<string, Set<(ev: FakeEvent) => void>>()
  readonly Node = FakeNode
  readonly Element = FakeElement
  readonly HTMLElement = FakeElement
  readonly HTMLIFrameElement = class FakeHTMLIFrameElement extends FakeElement {}
  readonly Event = FakeEvent

  constructor() {
    this.document = new FakeDocument(this)
  }

  addEventListener(type: string, fn: (ev: FakeEvent) => void): void {
    let bucket = this.listeners.get(type)
    if (!bucket) {
      bucket = new Set()
      this.listeners.set(type, bucket)
    }
    bucket.add(fn)
  }

  removeEventListener(type: string, fn: (ev: FakeEvent) => void): void {
    this.listeners.get(type)?.delete(fn)
  }

  setTimeout = globalThis.setTimeout.bind(globalThis)
  clearTimeout = globalThis.clearTimeout.bind(globalThis)
  setInterval = globalThis.setInterval.bind(globalThis)
  clearInterval = globalThis.clearInterval.bind(globalThis)
}

class FakeEventSource {
  static instances: FakeEventSource[] = []
  readonly url: string
  readonly listeners = new Map<string, Set<(ev: MessageEvent) => void>>()
  onopen: (() => void) | null = null
  onerror: (() => void) | null = null
  closed = false

  constructor(url: string) {
    this.url = url
    FakeEventSource.instances.push(this)
  }

  addEventListener(type: string, fn: (ev: MessageEvent) => void): void {
    let bucket = this.listeners.get(type)
    if (!bucket) {
      bucket = new Set()
      this.listeners.set(type, bucket)
    }
    bucket.add(fn)
  }

  removeEventListener(type: string, fn: (ev: MessageEvent) => void): void {
    this.listeners.get(type)?.delete(fn)
  }

  emit(type: string, data: unknown): void {
    if (this.closed) return
    const bucket = this.listeners.get(type)
    if (!bucket) return
    const ev = { data: typeof data === 'string' ? data : JSON.stringify(data) } as MessageEvent
    for (const fn of [...bucket]) fn(ev)
  }

  close(): void {
    this.closed = true
  }
}

// ---------------------------------------------------------------------------
// Test fixture helpers
// ---------------------------------------------------------------------------

function makeChannelStatus(
  platform: PlatformId,
  overrides: Partial<ChannelSessionStatus> = {}
): ChannelSessionStatus {
  return {
    platform,
    state: 'human_gui',
    accountName: `${platform}-hr`,
    accountId: `${platform}-uid-1`,
    companyName: 'CIQTEK',
    quotaSummary: null,
    interventionReason: null,
    interventionCode: null,
    aiStartedAt: null,
    lastSyncedAt: '2026-12-10T03:00:00Z',
    officialViewLocked: false,
    protocolAllowed: true,
    sessionTurnActive: false,
    updatedAt: '2026-12-10T03:00:00Z',
    ...overrides
  }
}

function makeBeisenPersonalWeb(
  overrides: Partial<BeisenPersonalWebStatus> = {}
): BeisenPersonalWebStatus {
  return {
    state: 'online',
    verified: true,
    busy: false,
    tenantId: 999001,
    operatorUserId: 123456,
    operatorName: '测试北森HR',
    cookieCount: 6,
    lastSyncedAt: '2026-12-10T03:00:00Z',
    lastVerifiedAt: '2026-12-10T03:00:05Z',
    errorCode: null,
    remediation: null,
    ...overrides
  }
}

function createMockApiClient(options: {
  channelStatuses?: Partial<Record<PlatformId, ChannelSessionStatus>>
  beisenWeb?: BeisenPersonalWebStatus
} = {}) {
  const statusByPlatform: Record<PlatformId, ChannelSessionStatus> = {
    liepin: makeChannelStatus('liepin', options.channelStatuses?.liepin),
    boss: makeChannelStatus('boss', options.channelStatuses?.boss),
    zhilian: makeChannelStatus('zhilian', options.channelStatuses?.zhilian),
    '51job': makeChannelStatus('51job', options.channelStatuses?.['51job'])
  }
  const beisenDual: BeisenDualStatusResponse = {
    configured: true,
    registryReady: true,
    envFilePath: '~/.local/state/beisen/.env',
    baseUrl: 'https://openapi.italent.cn',
    endpointCount: 40,
    workflows: { interview: 10 },
    hitlProtectedActions: ['ArrangeSingleInterview'],
    hardBlockedActions: ['CreateOfferInfo', 'UpdateOfferInfo', 'SendOffer'],
    tenantHints: {
      timezone: 'Asia/Shanghai',
      dateTimeFormat: 'YYYY-MM-DDTHH:mm:ss',
      defaultApplicantInterviewTemplateCode: 'TPL_DEFAULT'
    },
    personalWeb: options.beisenWeb ?? makeBeisenPersonalWeb()
  }

  const getChannels = vi.fn(async () => ({
    descriptors: DEFAULT_CHANNEL_REGISTRY.map((d) => ({
      ...d,
      allowedDomains: [...d.allowedDomains]
    })),
    statuses: Object.values(statusByPlatform)
  }))

  const getBeisenStatus = vi.fn(async () => ({
    ...beisenDual,
    personalWeb: { ...beisenDual.personalWeb }
  }))

  const getZhiyuAuth = vi.fn(async () => ({
    authenticated: true,
    userId: 'u-1',
    userName: '知遇HR',
    tokenPreview: 'sk_scr…abcd'
  }))

  const apiClient = {
    getChannels,
    getChannelEventsUrl: () => '/api/recruiting/channels/events',
    getBeisenStatus,
    getZhiyuAuth,
    listBatches: vi.fn(async () => ({ batches: [] })),
    listRounds: vi.fn(async () => ({ rounds: [] })),
    listTalentPool: vi.fn(async () => ({ items: [] })),
    listJobPrompts: vi.fn(async () => ({ prompts: [] })),
    listZhiyuReviewers: vi.fn(async () => ({ reviewers: [] })),
    switchChannelMode: vi.fn(async (platform: PlatformId) => statusByPlatform[platform]),
    syncChannelSnapshot: vi.fn(async (platform: PlatformId) => statusByPlatform[platform]),
    startZhiyuDeviceAuth: vi.fn(),
    pollZhiyuDeviceAuth: vi.fn(),
    logoutZhiyu: vi.fn(async () => undefined)
  } as unknown as RecruitingApiClient

  return { apiClient, getChannels, getBeisenStatus, getZhiyuAuth, statusByPlatform }
}

function createMockBrowserBridge() {
  let seq = 0
  const acquiredPartitions: string[] = []
  const releasedLeases: string[] = []
  const activeLeases = new Map<string, string>()

  const acquire = vi.fn(async (workspace: string) => {
    seq += 1
    const lease = `lease-${seq}`
    acquiredPartitions.push(workspace)
    activeLeases.set(lease, workspace)
    return { lease, partition: workspace }
  })

  const release = vi.fn(async (lease: string) => {
    releasedLeases.push(lease)
    activeLeases.delete(lease)
  })

  const bridge: DesktopBrowserBridge = {
    acquire,
    release,
    readSessionSnapshot: vi.fn(async () => ({
      cookies: [],
      userAgent: 'Chrome/134.0.0.0',
      url: ''
    })),
    onOpenRequested: vi.fn(() => () => undefined)
  }

  return { bridge, acquire, release, acquiredPartitions, releasedLeases, activeLeases }
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve()
  await Promise.resolve()
  await Promise.resolve()
}

describe('EmbeddedRecruitingSuiteOverlay & 6-tab keep-alive / URL memory / Home reset', () => {
  let fakeWin: FakeWindow
  let root: Root | null = null
  let mountContainer: FakeElement | null = null
  const savedGlobals: Record<string, PropertyDescriptor | undefined> = {}

  const setGlobal = (key: string, value: unknown) => {
    if (!(key in savedGlobals)) {
      savedGlobals[key] = Object.getOwnPropertyDescriptor(globalThis, key)
    }
    Object.defineProperty(globalThis, key, {
      configurable: true,
      writable: true,
      value
    })
  }

  beforeEach(() => {
    FakeEventSource.instances = []
    fakeWin = new FakeWindow()
    setGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    setGlobal('window', fakeWin)
    setGlobal('document', fakeWin.document)
    setGlobal('localStorage', fakeWin.localStorage)
    setGlobal('navigator', { userAgent: 'Mozilla/5.0 Electron/35.0.0 Chrome/134.0.0.0 Safari/537.36' })
    setGlobal('Node', FakeNode)
    setGlobal('Element', FakeElement)
    setGlobal('HTMLElement', FakeElement)
    setGlobal('Event', FakeEvent)
    setGlobal('EventSource', FakeEventSource)
    mountContainer = fakeWin.document.createElement('div')
    fakeWin.document.body.appendChild(mountContainer)
  })

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root!.unmount()
      })
      root = null
    }
    mountContainer = null
    for (const [key, desc] of Object.entries(savedGlobals)) {
      if (desc) {
        Object.defineProperty(globalThis, key, desc)
      } else {
        delete (globalThis as Record<string, unknown>)[key]
      }
      delete savedGlobals[key]
    }
    vi.useRealTimers()
  })

  function createOverlayController() {
    let state: OverlayViewState = { activeView: 'none', zhiyuBatchId: null, zhiyuBatchNonce: 0 }
    let nonce = 0
    const listeners = new Set<(s: OverlayViewState) => void>()

    return {
      subscribe(listener: (s: OverlayViewState) => void) {
        listeners.add(listener)
        listener(state)
        return () => listeners.delete(listener)
      },
      async setView(activeView: OverlayViewState['activeView'], zhiyuBatchId: string | null = null) {
        const normalized = activeView === 'zhiyu' && zhiyuBatchId?.trim() ? zhiyuBatchId.trim() : null
        if (normalized) nonce += 1
        state = { activeView, zhiyuBatchId: normalized, zhiyuBatchNonce: nonce }
        await act(async () => {
          for (const l of listeners) l(state)
          await flushMicrotasks()
        })
      }
    }
  }

  it('lazy-mounts zero tabs initially, keeps all 6 browser tabs mounted across Bot chat & cross-tab switches without re-acquiring or reloading homeUrl, and preserves non-collapsing host visibility', async () => {
    const { apiClient } = createMockApiClient()
    const { bridge, acquire, release, activeLeases } = createMockBrowserBridge()
    const ctrl = createOverlayController()

    // Verify outer host container visibility helper NEVER collapses to display: none
    const hostDiv = fakeWin.document.createElement('div')
    applyOverlayHostVisibility(hostDiv as unknown as HTMLElement, false)
    expect(hostDiv.style.display).toBe('flex')
    expect(hostDiv.style.visibility).toBe('hidden')
    expect(hostDiv.style.pointerEvents).toBe('none')
    expect(hostDiv.style.zIndex).toBe('-1')
    expect(hostDiv.getAttribute('aria-hidden')).toBe('true')
    expect(hostDiv.hasAttribute('inert')).toBe(true)

    applyOverlayHostVisibility(hostDiv as unknown as HTMLElement, true)
    expect(hostDiv.style.display).toBe('flex')
    expect(hostDiv.style.visibility).toBe('visible')
    expect(hostDiv.style.pointerEvents).toBe('auto')
    expect(hostDiv.style.zIndex).toBe('30')
    expect(hostDiv.getAttribute('aria-hidden')).toBe('false')
    expect(hostDiv.hasAttribute('inert')).toBe(false)

    await act(async () => {
      root = createRoot(mountContainer as unknown as Element)
      root.render(
        createElement(EmbeddedRecruitingSuiteOverlay, {
          apiClient,
          browserBridge: bridge,
          subscribe: ctrl.subscribe,
          onOpenZhiyuBatch: vi.fn(),
          onFocusAiChat: vi.fn(),
          onZhiyuAuthChanged: vi.fn(),
          onChannelStatusChanged: vi.fn(),
          onBeisenStatusChanged: vi.fn()
        })
      )
      await flushMicrotasks()
    })

    // 1. Unopened tabs MUST have zero mounts and zero acquire() calls
    expect(mountContainer!.querySelectorAll('[data-keepalive-view]')).toHaveLength(0)
    expect(acquire).toHaveBeenCalledTimes(0)
    expect(fakeWin.document.createdWebviews).toHaveLength(0)

    // 2. Open all 6 browser tabs one by one, emit dom-ready + deep navigation
    const sixTabs: ReadonlyArray<{
      view: 'beisen' | 'zhiyu' | 'liepin' | 'boss' | 'zhilian' | '51job'
      partition: string
      expectedInitialUrl: string
      deepUrl: string
    }> = [
      {
        view: 'beisen',
        partition: 'persist:dsh-recruit-beisen',
        expectedInitialUrl: BEISEN_CHANNEL_DESCRIPTOR.homeUrl,
        deepUrl: 'https://cloud.italent.cn/Recruitment/CandidateList?page=2'
      },
      {
        view: 'zhiyu',
        partition: 'persist:dsh-recruit-zhiyu',
        expectedInitialUrl: 'https://zhiyu.ciqtek.com',
        deepUrl: 'https://zhiyu.ciqtek.com/jobs?status=open'
      },
      {
        view: 'liepin',
        partition: 'persist:dsh-recruit-liepin',
        expectedInitialUrl: 'https://lpt.liepin.com/recommend',
        deepUrl: 'https://lpt.liepin.com/resume/list?tab=unread'
      },
      {
        view: 'boss',
        partition: 'persist:dsh-recruit-boss',
        expectedInitialUrl: 'https://www.zhipin.com/web/chat/recommend',
        deepUrl: 'https://www.zhipin.com/web/chat/index'
      },
      {
        view: 'zhilian',
        partition: 'persist:dsh-recruit-zhilian',
        expectedInitialUrl: 'https://rd6.zhaopin.com/',
        deepUrl: 'https://rd6.zhaopin.com/app/position?tab=online'
      },
      {
        view: '51job',
        partition: 'persist:dsh-recruit-51job',
        expectedInitialUrl: 'https://ehire.51job.com/',
        deepUrl: 'https://ehire.51job.com/Candidate/SearchResume.aspx?page=3'
      }
    ]

    const webviewByView = new Map<string, FakeElement>()

    for (const tab of sixTabs) {
      await ctrl.setView(tab.view)
      const layer = mountContainer!.querySelector(`[data-keepalive-view="${tab.view}"]`)
      expect(layer).not.toBeNull()
      expect(layer!.style.position).toBe('absolute')
      expect(layer!.style.display).toBe('flex')
      expect(layer!.style.visibility).toBe('visible')
      expect(layer!.style.pointerEvents).toBe('auto')
      expect(layer!.getAttribute('aria-hidden')).toBe('false')
      expect(layer!.hasAttribute('inert')).toBe(false)

      const wv = layer!.querySelector('webview')
      expect(wv).not.toBeNull()
      expect(wv!.getAttribute('partition')).toBe(tab.partition)
      webviewByView.set(tab.view, wv!)

      await act(async () => {
        wv!.dispatchEvent(new FakeEvent('dom-ready'))
        await flushMicrotasks()
      })
      expect(wv!.loadURL).toHaveBeenCalledTimes(1)
      expect(wv!.loadURL).toHaveBeenLastCalledWith(tab.expectedInitialUrl)

      // Navigate inside the tab to a deep business URL -> persisted in localStorage
      wv!.currentUrl = tab.deepUrl
      await act(async () => {
        wv!.dispatchEvent(new FakeEvent('did-navigate', { url: tab.deepUrl, isMainFrame: true }))
        await flushMicrotasks()
      })
      expect(fakeWin.localStorage.getItem(getBrowserTabUrlStorageKey(tab.view))).toBe(tab.deepUrl)
    }

    // All 6 leases are concurrently active, zero released!
    expect(acquire).toHaveBeenCalledTimes(6)
    expect(release).toHaveBeenCalledTimes(0)
    expect(activeLeases.size).toBe(6)

    // 3. Switch back to Bot chat ('none'): ALL 6 layers remain mounted (visibility: hidden, NEVER display: none, zero release)
    await ctrl.setView('none')
    expect(mountContainer!.querySelectorAll('[data-keepalive-view]')).toHaveLength(6)
    expect(release).toHaveBeenCalledTimes(0)
    for (const tab of sixTabs) {
      const layer = mountContainer!.querySelector(`[data-keepalive-view="${tab.view}"]`)!
      expect(layer.style.display).toBe('flex')
      expect(layer.style.visibility).toBe('hidden')
      expect(layer.style.pointerEvents).toBe('none')
      expect(layer.getAttribute('aria-hidden')).toBe('true')
      expect(layer.hasAttribute('inert')).toBe(true)
    }

    // 4. Switch back to Beisen, then Liepin, then Zhiyu -> SAME webview DOM nodes, ZERO extra acquire/loadURL!
    for (const view of ['beisen', 'liepin', 'zhiyu', 'boss', 'zhilian', '51job'] as const) {
      await ctrl.setView(view)
      const layer = mountContainer!.querySelector(`[data-keepalive-view="${view}"]`)!
      expect(layer.style.visibility).toBe('visible')
      expect(layer.style.pointerEvents).toBe('auto')
      expect(layer.querySelector('webview')).toBe(webviewByView.get(view))
      expect(webviewByView.get(view)!.loadURL).toHaveBeenCalledTimes(1)
    }
    expect(acquire).toHaveBeenCalledTimes(6)
    expect(release).toHaveBeenCalledTimes(0)
  })

  it('restores remembered valid URL on cold mount and navigates Zhiyu targetBatchId on both first mount and kept-alive second jump', async () => {
    // Pre-seed remembered URLs simulating a cold restart of DSH
    saveRememberedBrowserUrl('beisen', 'https://cloud.italent.cn/Recruitment/Interview?tab=today')
    saveRememberedBrowserUrl('zhiyu', 'https://zhiyu.ciqtek.com/jobs/old-page')
    saveRememberedBrowserUrl('liepin', 'https://lpt.liepin.com/resume/detail?page=4')

    const { apiClient } = createMockApiClient()
    const { bridge, acquire } = createMockBrowserBridge()
    const ctrl = createOverlayController()

    await act(async () => {
      root = createRoot(mountContainer as unknown as Element)
      root.render(
        createElement(EmbeddedRecruitingSuiteOverlay, {
          apiClient,
          browserBridge: bridge,
          subscribe: ctrl.subscribe,
          onOpenZhiyuBatch: vi.fn(),
          onFocusAiChat: vi.fn(),
          onZhiyuAuthChanged: vi.fn(),
          onChannelStatusChanged: vi.fn(),
          onBeisenStatusChanged: vi.fn()
        })
      )
      await flushMicrotasks()
    })

    // Cold-start Beisen loads remembered URL instead of homeUrl
    await ctrl.setView('beisen')
    const beisenWv = mountContainer!.querySelector('[data-keepalive-view="beisen"]')?.querySelector('webview')
    expect(beisenWv).not.toBeNull()
    await act(async () => {
      beisenWv!.dispatchEvent(new FakeEvent('dom-ready'))
      await flushMicrotasks()
    })
    expect(beisenWv!.loadURL).toHaveBeenCalledWith(
      'https://cloud.italent.cn/Recruitment/Interview?tab=today'
    )

    // Cold-start Liepin loads remembered URL instead of homeUrl
    await ctrl.setView('liepin')
    const liepinWv = mountContainer!.querySelector('[data-keepalive-view="liepin"]')?.querySelector('webview')
    expect(liepinWv).not.toBeNull()
    await act(async () => {
      liepinWv!.dispatchEvent(new FakeEvent('dom-ready'))
      await flushMicrotasks()
    })
    expect(liepinWv!.loadURL).toHaveBeenCalledWith('https://lpt.liepin.com/resume/detail?page=4')

    // Cold-start Zhiyu jumped from Calibration with explicit targetBatchId MUST prioritize targetBatchId over remembered URL!
    await ctrl.setView('zhiyu', 'batch_001')
    const zhiyuWv = mountContainer!.querySelector('[data-keepalive-view="zhiyu"]')?.querySelector('webview')
    expect(zhiyuWv).not.toBeNull()
    await act(async () => {
      zhiyuWv!.dispatchEvent(new FakeEvent('dom-ready'))
      await flushMicrotasks()
    })
    expect(zhiyuWv!.loadURL).toHaveBeenCalledTimes(1)
    expect(zhiyuWv!.loadURL).toHaveBeenLastCalledWith('https://zhiyu.ciqtek.com/batches/batch_001')

    // Switch away to Bot chat, then jump from Calibration to a second batch while Zhiyu is kept alive!
    await ctrl.setView('none')
    await ctrl.setView('zhiyu', 'batch_002')
    expect(zhiyuWv!.loadURL).toHaveBeenCalledTimes(2)
    expect(zhiyuWv!.loadURL).toHaveBeenLastCalledWith('https://zhiyu.ciqtek.com/batches/batch_002')
    // Must NOT have re-acquired the Zhiyu lease (3 total: beisen, liepin, zhiyu)
    expect(acquire).toHaveBeenCalledTimes(3)

    // Even re-jumping to the SAME batch_002 after navigating elsewhere still responds via zhiyuBatchNonce
    await ctrl.setView('zhiyu', 'batch_002')
    expect(zhiyuWv!.loadURL).toHaveBeenCalledTimes(3)
    expect(zhiyuWv!.loadURL).toHaveBeenLastCalledWith('https://zhiyu.ciqtek.com/batches/batch_002')
  })

  it('resets to default homeUrl and clears remembered URL when clicking Home button on Beisen, Zhiyu, and Channel tabs, and disables Home button while AI locked / busy', async () => {
    saveRememberedBrowserUrl('beisen', 'https://cloud.italent.cn/Recruitment/Index')
    saveRememberedBrowserUrl('zhiyu', 'https://zhiyu.ciqtek.com/batches/b99')
    saveRememberedBrowserUrl('boss', 'https://www.zhipin.com/web/chat/index')

    const { apiClient } = createMockApiClient()
    const { bridge } = createMockBrowserBridge()

    // 1. Beisen Home button (unlocked -> clears memory + loads homeUrl)
    await act(async () => {
      root = createRoot(mountContainer as unknown as Element)
      root.render(
        createElement(BeisenBrowserTab, {
          apiClient,
          browserBridge: bridge,
          isActive: true
        })
      )
      await flushMicrotasks()
    })
    const beisenWv = mountContainer!.querySelector('webview')!
    await act(async () => {
      beisenWv.dispatchEvent(new FakeEvent('dom-ready'))
      await flushMicrotasks()
    })
    expect(beisenWv.loadURL).toHaveBeenLastCalledWith('https://cloud.italent.cn/Recruitment/Index')

    const beisenHomeBtn = mountContainer!.querySelector('[data-testid="beisen-home-btn"]')!
    expect(beisenHomeBtn.disabled).toBe(false)
    await act(async () => {
      beisenHomeBtn.click()
      await flushMicrotasks()
    })
    expect(loadRememberedBrowserUrl('beisen')).toBeNull()
    expect(beisenWv.loadURL).toHaveBeenLastCalledWith(BEISEN_CHANNEL_DESCRIPTOR.homeUrl)

    // When Beisen enters busy state via SSE, Home button disables and webview gets pointer-events: none + inert
    const beisenSse = FakeEventSource.instances[FakeEventSource.instances.length - 1]
    await act(async () => {
      beisenSse.emit('beisen_status', {
        personalWeb: makeBeisenPersonalWeb({ busy: true }),
        openApiConfigured: true,
        updatedAt: '2026-12-10T04:00:00Z'
      })
      await flushMicrotasks()
    })
    expect(mountContainer!.querySelector('[data-testid="beisen-home-btn"]')!.disabled).toBe(true)
    expect(beisenWv.style.pointerEvents).toBe('none')
    expect(beisenWv.hasAttribute('inert')).toBe(true)

    await act(async () => {
      root!.unmount()
    })

    // 2. Zhiyu Home button clears memory + loads default origin
    await act(async () => {
      root = createRoot(mountContainer as unknown as Element)
      root.render(
        createElement(ZhiyuPlatformTab, {
          apiClient,
          browserBridge: bridge,
          isActive: true
        })
      )
      await flushMicrotasks()
    })
    const zhiyuWv = mountContainer!.querySelector('webview')!
    await act(async () => {
      zhiyuWv.dispatchEvent(new FakeEvent('dom-ready'))
      await flushMicrotasks()
    })
    expect(zhiyuWv.loadURL).toHaveBeenLastCalledWith('https://zhiyu.ciqtek.com/batches/b99')
    const zhiyuHomeBtn = mountContainer!.querySelector('[data-testid="zhiyu-home-btn"]')!
    await act(async () => {
      zhiyuHomeBtn.click()
      await flushMicrotasks()
    })
    expect(loadRememberedBrowserUrl('zhiyu')).toBeNull()
    expect(zhiyuWv.loadURL).toHaveBeenLastCalledWith('https://zhiyu.ciqtek.com')

    await act(async () => {
      root!.unmount()
    })

    // 3. ChannelBrowserTab (BOSS) Home button clears memory + loads default homeUrl, and disables on AI lock
    await act(async () => {
      root = createRoot(mountContainer as unknown as Element)
      root.render(
        createElement(ChannelBrowserTab, {
          apiClient,
          browserBridge: bridge,
          singlePlatform: 'boss',
          isActive: true
        })
      )
      await flushMicrotasks()
    })
    const bossWv = mountContainer!.querySelector('webview')!
    await act(async () => {
      bossWv.dispatchEvent(new FakeEvent('dom-ready'))
      await flushMicrotasks()
    })
    expect(bossWv.loadURL).toHaveBeenLastCalledWith('https://www.zhipin.com/web/chat/index')

    const bossHomeBtn = mountContainer!.querySelector('[data-testid="boss-home-btn"]')!
    expect(bossHomeBtn.disabled).toBe(false)
    await act(async () => {
      bossHomeBtn.click()
      await flushMicrotasks()
    })
    expect(loadRememberedBrowserUrl('boss')).toBeNull()
    expect(bossWv.loadURL).toHaveBeenLastCalledWith('https://www.zhipin.com/web/chat/recommend')

    // Emit SSE ai_running -> Home button disables AND <webview> is PHYSICALLY unmounted (Item #290 P0-2)!
    const bossSse = FakeEventSource.instances[FakeEventSource.instances.length - 1]
    await act(async () => {
      bossSse.emit('status', makeChannelStatus('boss', { state: 'ai_running', officialViewLocked: true }))
      await flushMicrotasks()
    })
    expect(mountContainer!.querySelector('[data-testid="boss-home-btn"]')!.disabled).toBe(true)
    expect(mountContainer!.querySelector('webview')).toBeNull()
    expect(mountContainer!.querySelector('[data-testid="boss-locked-unmounted-card"]')).not.toBeNull()
  })

  it('pauses non-essential polling when isActive=false while keeping SSE AI mutex lock & status dot callbacks live', async () => {
    vi.useFakeTimers()
    const { apiClient, getChannels } = createMockApiClient()
    const { bridge } = createMockBrowserBridge()
    const onChannelStatusChanged = vi.fn()

    await act(async () => {
      root = createRoot(mountContainer as unknown as Element)
      root.render(
        createElement(ChannelBrowserTab, {
          apiClient,
          browserBridge: bridge,
          singlePlatform: 'liepin',
          isActive: true,
          onChannelStatusChanged
        })
      )
      await flushMicrotasks()
    })

    const wv = mountContainer!.querySelector('webview')!
    await act(async () => {
      wv.dispatchEvent(new FakeEvent('dom-ready'))
      await flushMicrotasks()
    })

    // While active in Electron, 1s insurance polling runs
    const callsBeforeActiveTick = getChannels.mock.calls.length
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_100)
    })
    expect(getChannels.mock.calls.length).toBeGreaterThan(callsBeforeActiveTick)

    // Switch to inactive (isActive=false) -> 1s insurance polling MUST stop!
    await act(async () => {
      root!.render(
        createElement(ChannelBrowserTab, {
          apiClient,
          browserBridge: bridge,
          singlePlatform: 'liepin',
          isActive: false,
          onChannelStatusChanged
        })
      )
      await flushMicrotasks()
    })
    const callsWhileInactiveStart = getChannels.mock.calls.length
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000)
    })
    expect(getChannels.mock.calls.length).toBe(callsWhileInactiveStart)

    // Even while inactive, SSE AI lock event MUST physically unmount the hidden webview & update status callback!
    const sse = FakeEventSource.instances[FakeEventSource.instances.length - 1]
    await act(async () => {
      sse.emit(
        'status',
        makeChannelStatus('liepin', { state: 'ai_running', officialViewLocked: true })
      )
      await flushMicrotasks()
    })
    expect(mountContainer!.querySelector('webview')).toBeNull()
    expect(onChannelStatusChanged).toHaveBeenCalledWith(
      expect.objectContaining({ platform: 'liepin', state: 'ai_running' })
    )
  })

  it('pauses Beisen fallback polling when isActive=false while keeping SSE busy lock & status callbacks active', async () => {
    vi.useFakeTimers()
    const { apiClient, getBeisenStatus } = createMockApiClient()
    const { bridge } = createMockBrowserBridge()
    const onBeisenStatusChanged = vi.fn()

    await act(async () => {
      root = createRoot(mountContainer as unknown as Element)
      root.render(
        createElement(BeisenBrowserTab, {
          apiClient,
          browserBridge: bridge,
          isActive: true,
          onBeisenStatusChanged
        })
      )
      await flushMicrotasks()
    })

    const wv = mountContainer!.querySelector('webview')!
    await act(async () => {
      wv.dispatchEvent(new FakeEvent('dom-ready'))
      await flushMicrotasks()
    })

    // Simulate SSE error -> fallback polling starts while active (every 3s)
    const sse = FakeEventSource.instances[FakeEventSource.instances.length - 1]
    await act(async () => {
      sse.onerror?.()
      await flushMicrotasks()
    })
    const callsBeforeActiveTick = getBeisenStatus.mock.calls.length
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_100)
    })
    expect(getBeisenStatus.mock.calls.length).toBeGreaterThan(callsBeforeActiveTick)

    // Switch to inactive -> fallback polling MUST stop!
    await act(async () => {
      root!.render(
        createElement(BeisenBrowserTab, {
          apiClient,
          browserBridge: bridge,
          isActive: false,
          onBeisenStatusChanged
        })
      )
      await flushMicrotasks()
    })
    const callsWhileInactiveStart = getBeisenStatus.mock.calls.length
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000)
    })
    expect(getBeisenStatus.mock.calls.length).toBe(callsWhileInactiveStart)

    // Even while inactive, SSE beisen_status busy=true MUST still lock webview & fire callback!
    await act(async () => {
      sse.emit('beisen_status', {
        personalWeb: makeBeisenPersonalWeb({ busy: true }),
        openApiConfigured: true,
        updatedAt: '2026-12-10T05:00:00Z'
      })
      await flushMicrotasks()
    })
    expect(wv.style.pointerEvents).toBe('none')
    expect(wv.hasAttribute('inert')).toBe(true)
    expect(onBeisenStatusChanged).toHaveBeenCalledWith(
      expect.objectContaining({
        personalWeb: expect.objectContaining({ busy: true })
      })
    )
  })

  it('never flashes busy lock overlay, expired banner, login redirect, or syncing spinner when navigating inside Beisen or switching tabs while AI is idle', async () => {
    vi.useFakeTimers()
    let resolveSync!: () => void
    const syncBeisenWebSession = vi.fn(
      () =>
        new Promise<{ ok: boolean; synced: boolean; cookieCount: number; personalWeb: BeisenPersonalWebStatus }>(
          (resolve) => {
            resolveSync = () =>
              resolve({
                ok: true,
                synced: true,
                cookieCount: 6,
                personalWeb: makeBeisenPersonalWeb({
                  lastSyncedAt: '2026-12-10T06:00:00Z',
                  lastVerifiedAt: '2026-12-10T06:00:01Z'
                })
              })
          }
        )
    )

    const { apiClient } = createMockApiClient()
    apiClient.syncBeisenWebSession = syncBeisenWebSession
    const { bridge } = createMockBrowserBridge()
    const ctrl = createOverlayController()

    await act(async () => {
      root = createRoot(mountContainer as unknown as Element)
      root.render(
        createElement(EmbeddedRecruitingSuiteOverlay, {
          apiClient,
          browserBridge: bridge,
          subscribe: ctrl.subscribe,
          onOpenZhiyuBatch: vi.fn(),
          onFocusAiChat: vi.fn(),
          onZhiyuAuthChanged: vi.fn(),
          onChannelStatusChanged: vi.fn(),
          onBeisenStatusChanged: vi.fn()
        })
      )
      await flushMicrotasks()
    })

    // 1. Open Beisen tab while AI is idle (online & verified)
    await ctrl.setView('beisen')
    const beisenLayer = mountContainer!.querySelector('[data-keepalive-view="beisen"]')!
    const beisenWv = beisenLayer.querySelector('webview')!
    await act(async () => {
      beisenWv.dispatchEvent(new FakeEvent('dom-ready'))
      await flushMicrotasks()
    })
    expect(beisenLayer.querySelector('[data-testid="beisen-busy-lock-overlay"]')).toBeNull()
    expect(beisenLayer.querySelector('[data-testid="beisen-remediation-banner"]')).toBeNull()

    // 2. User navigates to another subpage inside Beisen -> triggers debounced passive auto-sync
    beisenWv.currentUrl = 'https://cloud.italent.cn/Recruitment/CandidateList?page=2'
    await act(async () => {
      beisenWv.dispatchEvent(
        new FakeEvent('did-navigate', {
          url: 'https://cloud.italent.cn/Recruitment/CandidateList?page=2',
          isMainFrame: true
        })
      )
      await vi.advanceTimersByTimeAsync(900)
      await flushMicrotasks()
    })
    expect(syncBeisenWebSession).toHaveBeenCalledTimes(1)

    // While passive auto-sync is STILL in flight: ZERO lock overlay, ZERO expired banner, ZERO syncing flash!
    expect(beisenLayer.querySelector('[data-testid="beisen-busy-lock-overlay"]')).toBeNull()
    expect(beisenLayer.querySelector('[data-testid="beisen-remediation-banner"]')).toBeNull()
    expect(beisenLayer.querySelector('[data-testid="beisen-sync-status"]')?.textContent).not.toContain(
      '同步并校验中'
    )
    expect(beisenLayer.querySelector('[data-testid="beisen-sync-status"]')?.textContent).not.toContain(
      '私有协议执行中'
    )
    expect(beisenLayer.querySelector('[data-testid="beisen-home-btn"]')?.disabled).toBe(false)
    expect(beisenWv.style.pointerEvents).toBe('auto')
    expect(beisenWv.hasAttribute('inert')).toBe(false)

    // Resolve passive auto-sync -> still zero lock overlay, zero login redirect
    await act(async () => {
      resolveSync()
      await flushMicrotasks()
    })
    expect(beisenLayer.querySelector('[data-testid="beisen-busy-lock-overlay"]')).toBeNull()
    expect(beisenLayer.querySelector('[data-testid="beisen-remediation-banner"]')).toBeNull()
    expect(beisenWv.loadURL).not.toHaveBeenCalledWith(BEISEN_CHANNEL_DESCRIPTOR.loginUrl)

    // 3. Switch from Beisen to Liepin -> Zhiyu -> Bot chat ('none') -> back to Beisen: NEVER flashes any AI lock overlay!
    for (const nextView of ['liepin', 'zhiyu', 'none', 'beisen'] as const) {
      await ctrl.setView(nextView)
      expect(mountContainer!.querySelector('[data-testid="beisen-busy-lock-overlay"]')).toBeNull()
      expect(mountContainer!.querySelector('[data-testid="liepin-ai-lock-overlay"]')).toBeNull()
      expect(mountContainer!.querySelector('[data-testid="liepin-locked-unmounted-card"]')).toBeNull()
    }
  })

  it('renders ZERO anti-risk tips, warning badges, stop-pause banners, or intervention banners in ChannelBrowserTab (zero-problem platform UI subtraction)', async () => {
    const { apiClient } = createMockApiClient()
    const { bridge } = createMockBrowserBridge()

    await act(async () => {
      root = createRoot(mountContainer as unknown as Element)
      root.render(
        createElement(ChannelBrowserTab, {
          apiClient,
          browserBridge: bridge,
          isActive: true,
          singlePlatform: 'liepin'
        })
      )
      await flushMicrotasks()
    })

    const es = FakeEventSource.instances[FakeEventSource.instances.length - 1]
    expect(es).toBeDefined()

    // 1. Normal connected status -> ZERO anti-risk status tip, ZERO sync-status pill, ZERO mode buttons
    expect(mountContainer!.querySelector('[data-testid="liepin-anti-risk-status-tip"]')).toBeNull()
    expect(mountContainer!.querySelector('[data-testid="liepin-sync-status"]')).toBeNull()
    expect(mountContainer!.textContent).not.toContain('防风控提示')
    expect(mountContainer!.textContent).not.toContain(ANTI_RISK_DEVICE_HYGIENE_NOTICE)
    expect(mountContainer!.textContent).not.toContain('人工模式')
    expect(mountContainer!.textContent).not.toContain('交由 AI 托管')
    expect(mountContainer!.querySelectorAll('webview')).toHaveLength(1)

    // 2. Platform-stop / ACCOUNT_ON_HOLD -> ZERO banners or clear-stop buttons on platform page
    await act(async () => {
      es!.emit(
        'status',
        makeChannelStatus('liepin', {
          state: 'human_gui',
          workspaceWarning: {
            code: 'ACCOUNT_ON_HOLD',
            message: '账号已进入安全暂停保护',
            remediation: '请确认官网正常后在对话中告诉 @zp 核验恢复',
            canClearStop: true
          }
        })
      )
      await flushMicrotasks()
    })
    expect(mountContainer!.querySelector('[data-testid="liepin-anti-risk-status-tip"]')).toBeNull()
    expect(mountContainer!.querySelector('[data-testid="liepin-stop-pause-banner"]')).toBeNull()
    expect(mountContainer!.querySelector('[data-testid="liepin-clear-stop-btn"]')).toBeNull()
    expect(mountContainer!.textContent).not.toContain('配置待处理')
    expect(mountContainer!.textContent).not.toContain('安全暂停')

    // 3. Risk intervention -> ZERO intervention notice, ZERO warning pills, ZERO recovery buttons
    await act(async () => {
      es!.emit(
        'status',
        makeChannelStatus('liepin', {
          state: 'intervention_required',
          interventionKind: 'risk_or_auth',
          interventionCode: 'LIEPIN_RISK_BLOCKED',
          interventionReason: '触发猎聘 24 小时安全限制'
        })
      )
      await flushMicrotasks()
    })
    expect(mountContainer!.querySelector('[data-testid="liepin-anti-risk-status-tip"]')).toBeNull()
    expect(mountContainer!.querySelector('[data-testid="liepin-intervention-notice"]')).toBeNull()
    expect(mountContainer!.querySelector('[data-testid="liepin-intervention-resume-btn"]')).toBeNull()
    expect(mountContainer!.textContent).not.toContain('风控暂停')
    expect(mountContainer!.textContent).not.toContain('待人工介入')
  })

  it('supports multi-account slot switching with keepalive webviews, auto real-name display, independent AI lock, and confirmed partition cleanup', async () => {
    const slot1Status = makeChannelStatus('boss', {
      accountSlotId: 'default',
      accountSlotLabel: '主账号',
      slotKey: 'boss:default',
      accountName: '陈锦',
      accountId: 'boss-real-chenjin'
    })
    const slot2Status = makeChannelStatus('boss', {
      accountSlotId: 'slot-2',
      accountSlotLabel: '陈帆（招聘组）',
      slotKey: 'boss:slot-2',
      accountName: '陈帆',
      accountId: 'boss-real-chenfan'
    })

    let slotsState = [
      {
        platform: 'boss' as const,
        accountId: 'default',
        slotKey: 'boss:default' as const,
        label: '主账号',
        labelCustomized: false,
        isDefault: true,
        createdAt: '2026-12-10T03:00:00Z',
        partition: 'persist:dsh-recruit-boss',
        state: 'human_gui' as const,
        accountName: '陈锦',
        remoteAccountId: 'boss-real-chenjin',
        companyName: 'CIQTEK',
        isAiRunning: false,
        hasHold: false,
        syncedJobCount: 2,
        status: slot1Status
      },
      {
        platform: 'boss' as const,
        accountId: 'slot-2',
        slotKey: 'boss:slot-2' as const,
        label: '陈帆（招聘组）',
        labelCustomized: true,
        isDefault: false,
        createdAt: '2026-12-10T03:01:00Z',
        partition: 'persist:dsh-recruit-boss-slot-2',
        state: 'human_gui' as const,
        accountName: '陈帆',
        remoteAccountId: 'boss-real-chenfan',
        companyName: 'CIQTEK',
        isAiRunning: false,
        hasHold: false,
        syncedJobCount: 1,
        status: slot2Status
      }
    ]

    const deleteChannelAccount = vi.fn(async (_platform: PlatformId, accountId: string) => {
      slotsState = slotsState.filter((s) => s.accountId !== accountId)
      return {
        removed: {
          platform: 'boss' as const,
          accountId,
          slotKey: `boss:${accountId}` as const,
          label: '陈帆（招聘组）',
          isDefault: false,
          createdAt: '2026-12-10T03:01:00Z',
          partition: `persist:dsh-recruit-boss-${accountId}`,
          workspaceDir: '/tmp/boss/slot-2',
          sessionPath: '/tmp/boss/slot-2/session.json'
        },
        partition: `persist:dsh-recruit-boss-${accountId}`,
        remainingCount: slotsState.length
      }
    })

    const { apiClient } = createMockApiClient({
      channelStatuses: { boss: slot1Status }
    })
    ;(apiClient as unknown as Record<string, unknown>).listChannelAccounts = vi.fn(async () => ({
      byPlatform: {
        liepin: [],
        boss: slotsState,
        zhilian: [],
        '51job': []
      },
      slots: slotsState
    }))
    ;(apiClient as unknown as Record<string, unknown>).createChannelAccount = vi.fn()
    ;(apiClient as unknown as Record<string, unknown>).updateChannelAccount = vi.fn()
    ;(apiClient as unknown as Record<string, unknown>).deleteChannelAccount = deleteChannelAccount

    const { bridge } = createMockBrowserBridge()
    const clearPartition = vi.fn(async () => ({ ok: true }))
    bridge.clearPartition = clearPartition

    await act(async () => {
      root = createRoot(mountContainer as unknown as Element)
      root.render(
        createElement(ChannelBrowserTab, {
          apiClient,
          browserBridge: bridge,
          isActive: true,
          singlePlatform: 'boss'
        })
      )
      await flushMicrotasks()
      await flushMicrotasks()
    })

    // 1. Auto real-name display (Polish #4): default slot has labelCustomized=false -> renders real accountName "陈锦"
    const pill1 = mountContainer!.querySelector('[data-testid="channel-account-pill-boss:default"]')
    const pill2 = mountContainer!.querySelector('[data-testid="channel-account-pill-boss:slot-2"]')
    expect(pill1?.textContent).toContain('陈锦')
    expect(pill2?.textContent).toContain('陈帆（招聘组）')
    expect(fakeWin.document.createdWebviews).toHaveLength(1)
    expect(fakeWin.document.createdWebviews[0]?.getAttribute('partition')).toBe(
      'persist:dsh-recruit-boss'
    )

    // 2. Switch to slot-2 -> mounts second webview with slot-2 partition while keeping slot-1 webview alive
    await act(async () => {
      pill2!.dispatchEvent(new FakeEvent('click', { bubbles: true }))
      await flushMicrotasks()
      await flushMicrotasks()
    })
    expect(fakeWin.document.createdWebviews).toHaveLength(2)
    expect(fakeWin.document.createdWebviews[1]?.getAttribute('partition')).toBe(
      'persist:dsh-recruit-boss-slot-2'
    )

    // 3. Emit SSE locking ONLY boss:default -> slot-2 remains completely unlocked!
    const es = FakeEventSource.instances[FakeEventSource.instances.length - 1]
    expect(es).toBeDefined()
    await act(async () => {
      es!.emit(
        'status',
        makeChannelStatus('boss', {
          accountSlotId: 'default',
          accountSlotLabel: '主账号',
          slotKey: 'boss:default',
          accountName: '陈锦',
          state: 'ai_running',
          officialViewLocked: true,
          sessionTurnActive: true,
          aiStartedAt: '2026-12-10T03:05:00Z'
        })
      )
      await flushMicrotasks()
    })

    // Active pane is slot-2 -> slot-2 stays mounted & unlocked, while locked boss:default is physically unmounted!
    expect(mountContainer!.querySelector('[data-testid="boss:slot-2-locked-unmounted-card"]')).toBeNull()
    const liveWebviews = mountContainer!.querySelectorAll('webview')
    expect(liveWebviews).toHaveLength(1)
    expect(liveWebviews[0]?.getAttribute('partition')).toBe('persist:dsh-recruit-boss-slot-2')

    // Switch back to default -> default pane displays unmounted lock card while unlocked slot-2 stays mounted in background
    await act(async () => {
      pill1!.dispatchEvent(new FakeEvent('click', { bubbles: true }))
      await flushMicrotasks()
    })
    expect(mountContainer!.querySelector('[data-testid="boss-locked-unmounted-card"]')).not.toBeNull()
    expect(mountContainer!.querySelectorAll('webview')).toHaveLength(1)

    // 4. Switch to unlocked slot-2, click remove -> confirmation modal -> confirm removes slot & calls clearPartition
    await act(async () => {
      pill2!.dispatchEvent(new FakeEvent('click', { bubbles: true }))
      await flushMicrotasks()
    })
    const removeBtn = mountContainer!.querySelector('[data-testid="remove-account-btn-boss:slot-2"]')
    expect(removeBtn).not.toBeNull()
    await act(async () => {
      removeBtn!.dispatchEvent(new FakeEvent('click', { bubbles: true }))
      await flushMicrotasks()
    })
    const confirmModal = mountContainer!.querySelector('[data-testid="remove-account-confirm-modal"]')
    expect(confirmModal).not.toBeNull()
    const confirmBtn = mountContainer!.querySelector('[data-testid="confirm-remove-account-btn"]')
    expect(confirmBtn).not.toBeNull()
    await act(async () => {
      confirmBtn!.dispatchEvent(new FakeEvent('click', { bubbles: true }))
      await flushMicrotasks()
      await flushMicrotasks()
      await new Promise((resolve) => setTimeout(resolve, 160))
    })
    expect(deleteChannelAccount).toHaveBeenCalledWith('boss', 'slot-2', { botAction: 'park' })
    expect(clearPartition).toHaveBeenCalledWith('persist:dsh-recruit-boss-slot-2')
  })

  it('Item #290: physically unmounts <webview> (0 mounted) and calls disconnectChannelWebview + setPartitionLocked on lock across ALL 4 platforms, surfaces upstream risk details & requires explicit checkbox confirmation before unlocking', async () => {
    const platforms: PlatformId[] = ['boss', 'liepin', 'zhilian', '51job']
    for (const platform of platforms) {
      const disconnectChannelWebview = vi.fn(async () => ({
        partition: `persist:dsh-recruit-${platform}`,
        disconnected: true
      }))
      const clearChannelStop = vi.fn(async () => ({
        status: makeChannelStatus(platform, {
          state: 'human_gui',
          postClearCooldownUntil: '2099-01-01T00:00:30.000Z'
        }),
        archived: true,
        archivedPath: '/tmp/archived.json',
        postClearCooldownUntil: '2099-01-01T00:00:30.000Z'
      }))
      const { apiClient } = createMockApiClient()
      apiClient.disconnectChannelWebview = disconnectChannelWebview
      apiClient.clearChannelStop = clearChannelStop
      const { bridge } = createMockBrowserBridge()
      const setPartitionLocked = vi.fn(async () => undefined)
      bridge.setPartitionLocked = setPartitionLocked

      if (root) {
        await act(async () => {
          root!.unmount()
        })
        root = null
      }
      await act(async () => {
        root = createRoot(mountContainer as unknown as Element)
        root.render(
          createElement(ChannelBrowserTab, {
            apiClient,
            browserBridge: bridge,
            isActive: true,
            singlePlatform: platform
          })
        )
        await flushMicrotasks()
      })

      // 1. Unlocked -> exactly 1 <webview> mounted
      expect(mountContainer!.querySelectorAll('webview')).toHaveLength(1)

      // 2. Emit SSE ai_running -> IMMEDIATELY 0 <webview> elements in DOM + disconnectChannelWebview + setPartitionLocked(true)!
      const es = FakeEventSource.instances[FakeEventSource.instances.length - 1]!
      await act(async () => {
        es.emit(
          'status',
          makeChannelStatus(platform, { state: 'ai_running', officialViewLocked: true })
        )
        await flushMicrotasks()
      })
      expect(mountContainer!.querySelectorAll('webview')).toHaveLength(0)
      expect(
        mountContainer!.querySelector(`[data-testid="${platform}-locked-unmounted-card"]`)
      ).not.toBeNull()
      expect(disconnectChannelWebview).toHaveBeenCalledWith(platform, 'default')
      expect(setPartitionLocked).toHaveBeenCalledWith(`persist:dsh-recruit-${platform}`, true)

      // 3. Emit SSE human_gui unlock -> re-mounts <webview> and releases partition lock
      await act(async () => {
        es.emit(
          'status',
          makeChannelStatus(platform, { state: 'human_gui', officialViewLocked: false })
        )
        await flushMicrotasks()
      })
      expect(mountContainer!.querySelectorAll('webview')).toHaveLength(1)
      expect(setPartitionLocked).toHaveBeenCalledWith(`persist:dsh-recruit-${platform}`, false)

      // 4. For Liepin, verify zero-problem UI: LIEPIN_REJECTED and LIEPIN_SAFETY_BUDGET_REACHED render ZERO banners/badges/buttons on platform page
      if (platform === 'liepin') {
        await act(async () => {
          es.emit(
            'status',
            makeChannelStatus('liepin', {
              state: 'intervention_required',
              interventionKind: 'risk_or_auth',
              interventionCode: 'LIEPIN_REJECTED',
              interventionReason: '检测到猎聘疑似风控/安全拒绝（LIEPIN_REJECTED）',
              interventionDetails: {
                httpStatus: 403,
                endpoint: 'api/com.liepin.rpo.resume',
                businessCode: 'SEC_40301',
                businessMsgSnippet: '访问受限请验证',
                hasSecInterceptHeader: true
              }
            })
          )
          await flushMicrotasks()
        })
        expect(mountContainer!.querySelector('[data-testid="liepin-intervention-notice"]')).toBeNull()
        expect(mountContainer!.querySelector('[data-testid="liepin-intervention-resume-btn"]')).toBeNull()
        expect(mountContainer!.querySelector('[data-testid="liepin-risk-unlock-confirm-checkbox"]')).toBeNull()
        expect(mountContainer!.textContent).not.toContain('LIEPIN_REJECTED')
        expect(mountContainer!.textContent).not.toContain('风控暂停')

        await act(async () => {
          es.emit(
            'status',
            makeChannelStatus('liepin', {
              state: 'human_gui',
              workspaceWarning: {
                code: 'LIEPIN_SAFETY_BUDGET_REACHED',
                message: '已触发防封安全限流保护，自动暂停至 2026-12-14T20:00:00+08:00',
                isProtectiveCooldown: true,
                cooldownUntil: '2026-12-14T20:00:00+08:00'
              }
            })
          )
          await flushMicrotasks()
        })
        expect(
          mountContainer!.querySelector('[data-testid="liepin-protective-cooldown-banner"]')
        ).toBeNull()
        expect(mountContainer!.querySelector('[data-testid="liepin-clear-stop-btn"]')).toBeNull()
        expect(mountContainer!.textContent).not.toContain('防封冷静保护中')
      }
    }
  })

  it('Item #332: keeps post-auto_turn idle slot in lightweight standby with 1-click Open Official Page button, reports webview-activity on open, opens immediately on intervention/logged_out, and surfaces Zhilian multi-device 401 & error-circuit banners', async () => {
    const recordChannelWebviewActivity = vi.fn(async (platform: PlatformId, accountId?: string) => ({
      platform,
      accountId: accountId ?? 'default',
      lastWebviewActivityAt: Date.now()
    }))
    const { apiClient } = createMockApiClient()
    apiClient.recordChannelWebviewActivity = recordChannelWebviewActivity
    const { bridge } = createMockBrowserBridge()

    await act(async () => {
      root = createRoot(mountContainer as unknown as Element)
      root.render(
        createElement(ChannelBrowserTab, {
          apiClient,
          browserBridge: bridge,
          isActive: true,
          singlePlatform: 'zhilian'
        })
      )
      await flushMicrotasks()
    })

    // Initial mount mounts <webview> and reports webview-activity
    expect(mountContainer!.querySelectorAll('webview')).toHaveLength(1)
    expect(recordChannelWebviewActivity).toHaveBeenCalledWith('zhilian', 'default')

    const es = FakeEventSource.instances[FakeEventSource.instances.length - 1]!

    // 1. Automated auto_turn locks slot -> 0 <webview> mounted
    await act(async () => {
      es.emit(
        'status',
        makeChannelStatus('zhilian', {
          state: 'ai_running',
          lockMode: 'auto_turn',
          officialViewLocked: true
        })
      )
      await flushMicrotasks()
    })
    expect(mountContainer!.querySelectorAll('webview')).toHaveLength(0)

    // 2. auto_turn releases to idle human_gui -> stays in lightweight standby (0 <webview> auto-remounted)
    await act(async () => {
      es.emit(
        'status',
        makeChannelStatus('zhilian', {
          state: 'human_gui',
          lockMode: 'idle',
          officialViewLocked: false
        })
      )
      await flushMicrotasks()
    })
    expect(mountContainer!.querySelectorAll('webview')).toHaveLength(0)
    expect(mountContainer!.querySelector('[data-testid="zhilian-auto-turn-standby-card"]')).not.toBeNull()

    // 3. 1-click "进入人工页面 / 打开官方页" button mounts <webview> and reports webview-activity
    const openBtn = mountContainer!.querySelector('[data-testid="zhilian-open-official-page-btn"]') as FakeElement | null
    expect(openBtn).not.toBeNull()
    recordChannelWebviewActivity.mockClear()
    await act(async () => {
      openBtn!.click()
      await flushMicrotasks()
    })
    expect(mountContainer!.querySelectorAll('webview')).toHaveLength(1)
    expect(mountContainer!.querySelector('[data-testid="zhilian-auto-turn-standby-card"]')).toBeNull()
    expect(recordChannelWebviewActivity).toHaveBeenCalledWith('zhilian', 'default')

    // 4. Standby exits immediately on intervention_required (zero friction for QR/CAPTCHA)
    await act(async () => {
      es.emit('status', makeChannelStatus('zhilian', { state: 'ai_running', lockMode: 'auto_turn', officialViewLocked: true }))
      await flushMicrotasks()
    })
    await act(async () => {
      es.emit('status', makeChannelStatus('zhilian', { state: 'human_gui', lockMode: 'idle', officialViewLocked: false }))
      await flushMicrotasks()
    })
    expect(mountContainer!.querySelectorAll('webview')).toHaveLength(0)
    await act(async () => {
      es.emit(
        'status',
        makeChannelStatus('zhilian', {
          state: 'intervention_required',
          interventionKind: 'risk_or_auth',
          interventionCode: 'ZHILIAN_RISK_BLOCKED',
          interventionReason: '需人工完成认证',
          officialViewLocked: false
        })
      )
      await flushMicrotasks()
    })
    expect(mountContainer!.querySelectorAll('webview')).toHaveLength(1)

    // 5. MULTI_DEVICE_COLLISION_SUSPECTED & ZHILIAN_ERROR_CIRCUIT_OPEN render ZERO banners/buttons on platform page (unified in Bot chat)
    await act(async () => {
      es.emit(
        'status',
        makeChannelStatus('zhilian', {
          state: 'human_gui',
          workspaceWarning: {
            code: 'MULTI_DEVICE_COLLISION_SUSPECTED',
            message: '近 24 小时内检测到 3 次智联 401 强制踢线',
            canClearStop: false
          }
        })
      )
      await flushMicrotasks()
    })
    expect(
      mountContainer!.querySelector('[data-testid="zhilian-multi-device-collision-banner"]')
    ).toBeNull()
    expect(
      mountContainer!.querySelector('[data-testid="zhilian-acknowledge-collision-btn"]')
    ).toBeNull()
    expect(mountContainer!.textContent).not.toContain('碰撞预警')

    await act(async () => {
      es.emit(
        'status',
        makeChannelStatus('zhilian', {
          state: 'human_gui',
          workspaceWarning: {
            code: 'ZHILIAN_ERROR_CIRCUIT_OPEN',
            message: '智联连续错误保护熔断已开启',
            isProtectiveCooldown: true,
            canClearStop: false
          }
        })
      )
      await flushMicrotasks()
    })
    expect(
      mountContainer!.querySelector('[data-testid="zhilian-protective-cooldown-banner"]')
    ).toBeNull()
    expect(mountContainer!.querySelector('[data-testid="zhilian-clear-stop-btn"]')).toBeNull()
    expect(mountContainer!.textContent).not.toContain('配置待处理')
  })

  it('Item #558 e6457: real ChannelBrowserTab BOSS button click enforces single-click single-whoami, missing-snapshot fail-closed, double-click dedup, refreshChannels consistency & stale SSE immunity', async () => {
    const fsMod = await import('node:fs/promises')
    const osMod = await import('node:os')
    const pathMod = await import('node:path')
    const cryptoMod = await import('node:crypto')
    const { createRecruitingHostPlugin } = await import('../src/host/index.js')

    const tmpRoot = await fsMod.mkdtemp(pathMod.join(osMod.tmpdir(), 'e6457-dom-'))
    const stateRoot = pathMod.join(tmpRoot, 'state')
    const bossDir = pathMod.join(stateRoot, 'boss-operations')
    const sessionPath = pathMod.join(bossDir, 'session.json')
    const stopPath = pathMod.join(bossDir, 'platform-stop.json')
    const observedAt = '2026-12-22T01:00:00.000Z'

    await fsMod.mkdir(pathMod.join(tmpRoot, '招聘配置', 'boss'), { recursive: true })
    await fsMod.mkdir(bossDir, { recursive: true })
    await fsMod.writeFile(
      pathMod.join(tmpRoot, '招聘配置', 'boss', '当前配置.json'),
      JSON.stringify({ workspaceId: 'ws-e6457', account: { expectedUserId: '777771' }, runtime: { sessionCache: sessionPath } })
    )
    await fsMod.writeFile(
      sessionPath,
      JSON.stringify({ source: 'dsh-browser-oneway-sync', updatedAt: '2026-12-21T23:00:00.000Z', cookie: 'wt2=old; zp_stoken=old', userAgent: 'Mozilla/5.0' }),
      { mode: 0o600 }
    )
    const stopRaw = `${JSON.stringify({ signal: 'BOSS_SESSION_INVALID', source: 'api', observedAt, reviewAfter: null, automaticResume: false, recoveryAction: 'relogin-qr-required' })}\n`
    await fsMod.writeFile(stopPath, stopRaw, { mode: 0o600 })
    const stopHash = cryptoMod.createHash('sha256').update(stopRaw).digest('hex')

    let whoamiCount = 0
    let switchModeCount = 0
    let releaseProbe: (() => void) | null = null
    const host = createRecruitingHostPlugin({
      hrWorkspace: tmpRoot,
      platformStateRoot: stateRoot,
      platformSessionPaths: { boss: sessionPath },
      recruitingSkillsPath: pathMod.join(tmpRoot, 'skills'),
      secretStoreOptions: { mode: 'memory' },
      skipMobileBridge: true,
      handoverCooldownRangeMs: [0, 0],
      isPidAlive: () => false,
      commissionOptions: { homeDir: tmpRoot },
      cliExecutor: async ({ args, env }) => {
        if (args[1] === 'whoami') {
          whoamiCount += 1
          await new Promise<void>((resolve) => {
            releaseProbe = resolve
          })
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              ok: true,
              data: {
                identity: { userId: '777771', userName: '朱鹏测试' },
                accountName: '朱鹏测试',
                probedSessionStop: true,
                platformStopPreserved: true,
                stopCategory: 'session_expired',
                observedStopHash: stopHash,
                stopFileFingerprint: stopHash,
                observedRecordedAt: observedAt,
                slotKey: 'boss:default',
                stateRoot: env.RECRUITING_STATE_ROOT
              }
            }),
            stderr: ''
          }
        }
        return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: {} }), stderr: '' }
      }
    })

    try {
      await host.coordinator.hydrateFromExistingSession('boss')
      const staleHydratedStatus = { ...host.coordinator.getStatus('boss') }

      const wiredApiClient: RecruitingApiClient = {
        getChannels: async () => {
          const r = await host.httpRouter.handleRequest({ method: 'GET', path: '/api/recruiting/channels' })
          return (r.body as { data: ReturnType<RecruitingApiClient['getChannels']> extends Promise<infer T> ? T : never }).data
        },
        listChannelAccounts: async () => {
          const r = await host.httpRouter.handleRequest({ method: 'GET', path: '/api/recruiting/channels/accounts' })
          return (r.body as { data: NonNullable<RecruitingApiClient['listChannelAccounts']> extends (...a: never[]) => Promise<infer T> ? T : never }).data
        },
        syncChannelSnapshot: async (platform, snapshot, accountId, opts) => {
          const r = await host.httpRouter.handleRequest({
            method: 'POST',
            path: `/api/recruiting/channels/${platform}/sync-snapshot`,
            query: opts?.mode ? { mode: opts.mode } : undefined,
            body: { ...snapshot, ...(accountId ? { accountId } : {}) }
          })
          if (r.status >= 400) {
            throw new Error((r.body as { error?: { message?: string } })?.error?.message || `HTTP ${r.status}`)
          }
          return (r.body as { data: ChannelSessionStatus }).data
        },
        switchChannelMode: async (platform, mode, reason, accountId) => {
          switchModeCount += 1
          const r = await host.httpRouter.handleRequest({
            method: 'POST',
            path: `/api/recruiting/channels/${platform}/mode`,
            body: { mode, reason, ...(accountId ? { accountId } : {}) }
          })
          return (r.body as { data: ChannelSessionStatus }).data
        },
        getChannelEventsUrl: () => '/api/recruiting/channels/events'
      } as unknown as RecruitingApiClient

      let provideSnapshot = false
      const { bridge } = createMockBrowserBridge()
      bridge.readSessionSnapshot = vi.fn(async () => {
        if (!provideSnapshot) throw new Error('snapshot unavailable')
        return {
          url: 'https://www.zhipin.com/web/chat/index',
          userAgent: 'Mozilla/5.0 Chrome/134',
          cookies: [
            { name: 'wt2', value: 'fresh-wt2', domain: '.zhipin.com', path: '/' },
            { name: 'zp_stoken', value: 'fresh-stoken', domain: '.zhipin.com', path: '/' }
          ]
        }
      })

      await act(async () => {
        root = createRoot(mountContainer as unknown as Element)
        root.render(
          createElement(ChannelBrowserTab, {
            apiClient: wiredApiClient,
            browserBridge: bridge,
            isActive: true,
            singlePlatform: 'boss'
          })
        )
        await flushMicrotasks()
      })
      const mountDeadline = Date.now() + 1000
      while (!mountContainer!.querySelector('webview') && Date.now() < mountDeadline) {
        await act(async () => {
          await new Promise((r) => setTimeout(r, 15))
          await flushMicrotasks()
        })
      }

      const es = FakeEventSource.instances[FakeEventSource.instances.length - 1]!
      // Owner zero-problem UI subtraction: ZERO error banners, ZERO status badges, ZERO recovery buttons on platform page!
      expect(host.coordinator.getStatus('boss').state).toBe('intervention_required')
      expect(mountContainer!.querySelector('[data-testid="boss-intervention-notice"]')).toBeNull()
      expect(mountContainer!.querySelector('[data-testid="boss-intervention-resume-btn"]')).toBeNull()
      expect(mountContainer!.querySelector('[data-testid="boss-clear-stop-btn"]')).toBeNull()
      expect(mountContainer!.textContent).not.toContain('处理完成，继续 AI')
      expect(mountContainer!.textContent).not.toContain('已登录，重新核验')
      expect(mountContainer!.textContent).not.toContain('登录失效')
      expect(mountContainer!.textContent).not.toContain('风控暂停')
      expect(mountContainer!.textContent).not.toContain('recruit-boss')
      expect(mountContainer!.textContent).not.toContain('配置待处理')

      // Recovery happens via Bot chat (`verify_and_recover`) without any page click; UI updates via SSE!
      provideSnapshot = true
      const recoverPromise = host.toolRegistry.invokeTool(
        'recruit_channel_handover_control',
        {
          action: 'verify_and_recover',
          platform: 'boss',
          confirmedByUser: true,
          userCommandQuote: '恢复 BOSS',
          reason: 'HR 在对话中明确指令恢复 BOSS'
        },
        { callerBotHandle: 'zp', sessionId: 'hr-main', isAutomatedTurn: false }
      )
      const probeDeadline = Date.now() + 1000
      while (whoamiCount === 0 && Date.now() < probeDeadline) {
        await new Promise((r) => setTimeout(r, 15))
      }
      expect(whoamiCount).toBe(1)
      expect(switchModeCount).toBe(0)

      releaseProbe?.()
      const recoverRes = (await recoverPromise) as { ok?: boolean; recovered?: boolean }
      expect(recoverRes.ok).toBe(true)
      expect(recoverRes.recovered).toBe(true)
      await act(async () => {
        es.emit('status', host.coordinator.getStatus('boss'))
        await flushMicrotasks()
      })
      expect(whoamiCount).toBe(1)
      expect(switchModeCount).toBe(0)
      expect(host.coordinator.getStatus('boss').state).toBe('human_gui')
      expect(mountContainer!.querySelector('[data-testid="boss-intervention-notice"]')).toBeNull()
      expect(mountContainer!.textContent).not.toContain('登录失效')

      // Delayed stale SSE event (older statusVersion) MUST NOT roll back host/UI state or render any banner!
      await act(async () => {
        es.emit('status', staleHydratedStatus)
        await flushMicrotasks()
      })
      expect(mountContainer!.querySelector('[data-testid="boss-intervention-notice"]')).toBeNull()
      expect(mountContainer!.textContent).not.toContain('登录失效')
    } finally {
      host.dispose()
      await fsMod.rm(tmpRoot, { recursive: true, force: true }).catch(() => undefined)
    }
  })

  it('Item #558 BOSS coexistence UI entry: hydrates BOSS_SLOT_COEXISTENCE_MISMATCH visibly, refuses under lock without overwriting receipt, and recovers cleanly on single click with double-click dedup', async () => {
    const fsMod = await import('node:fs/promises')
    const osMod = await import('node:os')
    const pathMod = await import('node:path')
    const { createRecruitingHostPlugin } = await import('../src/host/index.js')
    const { VERIFIED_BOSS_CHAT_MQTT_SHA256_ALLOWLIST, computeBossChatMqttProtocolHash } =
      await import('../src/host/services/boss-coexistence-receipt.js')

    const tmpRoot = await fsMod.mkdtemp(pathMod.join(osMod.tmpdir(), 'item558-coex-ui-'))
    const skillsDir = pathMod.join(tmpRoot, 'skills')
    const mqttPath = pathMod.join(skillsDir, 'packages', 'boss', 'protocol', 'scripts', 'boss', 'lib', 'chat-mqtt.mjs')
    const bridgePath = pathMod.join(skillsDir, 'packages', 'boss', 'scripts', 'bridge.mjs')
    await fsMod.mkdir(pathMod.dirname(mqttPath), { recursive: true })
    await fsMod.mkdir(pathMod.dirname(bridgePath), { recursive: true })
    await fsMod.writeFile(mqttPath, '// synthetic-coex-ui-protocol\n', 'utf8')
    await fsMod.writeFile(bridgePath, '// dsh_protocol_baseline_allowlist\n', 'utf8')
    const { sha256: protoSha } = await computeBossChatMqttProtocolHash(skillsDir)
    const allowlistMut = VERIFIED_BOSS_CHAT_MQTT_SHA256_ALLOWLIST as Set<string>
    const hadProto = allowlistMut.has(protoSha!)
    allowlistMut.add(protoSha!)

    const seenCli: string[] = []
    let reverifyCalls = 0
    const host = createRecruitingHostPlugin({
      hrWorkspace: tmpRoot,
      platformStateRoot: pathMod.join(tmpRoot, 'state'),
      recruitingSkillsPath: skillsDir,
      secretStoreOptions: { mode: 'memory' },
      skipMobileBridge: true,
      isPidAlive: (pid) => pid === process.pid,
      sleep: async () => {},
      cliExecutor: async ({ args, env }) => {
        seenCli.push(args[1] ?? '')
        const isDefaultSlot = env?.RECRUITING_SLOT_KEY === 'boss:default'
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            ok: true,
            data: isDefaultSlot
              ? { accountId: '100001', accountName: '主号HR' }
              : { accountId: '200002', accountName: '副号HR' }
          }),
          stderr: ''
        }
      }
    })
    try {
      const slot2 = await host.configStore.addChannelAccountSlot('boss', {
        accountId: 'slot-2',
        label: '副号'
      })
      host.coordinator.registerAccountSlot(slot2)

      // Seed boss:default with legacy receipt MISSING slotKey (matches Supplychain primary slot)
      const ws1 = host.coordinator.getSlotWorkspaceDir('boss:default')
      const sd1 = host.coordinator.getSlotStateDir('boss:default')
      const sess1 = host.coordinator.getPlatformSessionPath('boss:default')
      await fsMod.mkdir(pathMod.join(ws1, '招聘配置', 'boss'), { recursive: true })
      await fsMod.mkdir(sd1, { recursive: true })
      await fsMod.writeFile(
        pathMod.join(ws1, '招聘配置', 'boss', '当前配置.json'),
        JSON.stringify({
          workspaceId: 'ws-default',
          account: { expectedUserId: '100001' },
          runtime: { sessionCache: sess1 }
        }),
        'utf8'
      )
      await fsMod.writeFile(
        sess1,
        JSON.stringify({ source: 'dsh-browser-oneway-sync', updatedAt: new Date().toISOString(), cookie: 'wt2=a1; zp_stoken=b1', userAgent: 'Mozilla/5.0' }),
        'utf8'
      )
      const receipt1Path = pathMod.join(sd1, 'chat-coexistence-verification.json')
      const badReceipt1Bytes = JSON.stringify({
        schemaVersion: 1,
        userId: '100001',
        protocolSha256: protoSha
      })
      await fsMod.writeFile(receipt1Path, badReceipt1Bytes, 'utf8')

      // Seed boss:slot-2 with legacy receipt WRONGLY tagged slotKey='boss:default' (matches Supplychain secondary slot)
      const ws2 = host.coordinator.getSlotWorkspaceDir('boss:slot-2')
      const sd2 = host.coordinator.getSlotStateDir('boss:slot-2')
      const sess2 = host.coordinator.getPlatformSessionPath('boss:slot-2')
      await fsMod.mkdir(pathMod.join(ws2, '招聘配置', 'boss'), { recursive: true })
      await fsMod.mkdir(sd2, { recursive: true })
      await fsMod.writeFile(
        pathMod.join(ws2, '招聘配置', 'boss', '当前配置.json'),
        JSON.stringify({
          workspaceId: 'ws-slot-2',
          account: { expectedUserId: '200002' },
          runtime: { sessionCache: sess2 }
        }),
        'utf8'
      )
      await fsMod.writeFile(
        sess2,
        JSON.stringify({ source: 'dsh-browser-oneway-sync', updatedAt: new Date().toISOString(), cookie: 'wt2=a; zp_stoken=b', userAgent: 'Mozilla/5.0' }),
        'utf8'
      )
      const receiptPath = pathMod.join(sd2, 'chat-coexistence-verification.json')
      const badReceiptBytes = JSON.stringify({
        schemaVersion: 1,
        slotKey: 'boss:default',
        userId: '200002',
        protocolSha256: protoSha
      })
      await fsMod.writeFile(receiptPath, badReceiptBytes, 'utf8')

      // Hydrate must detect mismatch read-only on BOTH slots and leave both receipts untouched
      await host.coordinator.hydrateFromExistingSession('boss:default')
      await host.coordinator.hydrateFromExistingSession('boss:slot-2')
      expect(host.coordinator.getStatus('boss:default').workspaceWarning?.code).toBe(
        'BOSS_SLOT_COEXISTENCE_MISMATCH'
      )
      expect(host.coordinator.getStatus('boss:slot-2').workspaceWarning?.code).toBe(
        'BOSS_SLOT_COEXISTENCE_MISMATCH'
      )
      expect(await fsMod.readFile(receipt1Path, 'utf8')).toBe(badReceipt1Bytes)
      expect(await fsMod.readFile(receiptPath, 'utf8')).toBe(badReceiptBytes)

      const lockPath = pathMod.join(sd2, 'account.lock')

      const wiredApiClient = {
        getChannels: async () => {
          const r = await host.httpRouter.handleRequest({ method: 'GET', path: '/api/recruiting/channels' })
          return (r.body as { data: ChannelListResponse }).data
        },
        listChannelAccounts: async () => {
          const r = await host.httpRouter.handleRequest({
            method: 'GET',
            path: '/api/recruiting/channels/accounts'
          })
          return (r.body as { data: unknown }).data
        },
        reverifyBossCoexistence: async (options = {}) => {
          reverifyCalls += 1
          const r = await host.httpRouter.handleRequest({
            method: 'POST',
            path: '/api/recruiting/channels/boss/reverify-coexistence',
            body: options
          })
          if (r.status >= 400) {
            throw new Error(
              (r.body as { error?: { message?: string } })?.error?.message || `HTTP ${r.status}`
            )
          }
          return (r.body as { data: { ok: boolean } }).data
        },
        getChannelEventsUrl: () => '/api/recruiting/channels/events'
      } as unknown as RecruitingApiClient

      const { bridge } = createMockBrowserBridge()
      await act(async () => {
        root = createRoot(mountContainer as unknown as Element)
        root.render(
          createElement(ChannelBrowserTab, {
            apiClient: wiredApiClient,
            browserBridge: bridge,
            isActive: true,
            singlePlatform: 'boss'
          })
        )
        await flushMicrotasks()
      })
      const slotDeadline = Date.now() + 1000
      while (
        !mountContainer!.querySelector('[data-testid="channel-account-pill-boss:slot-2"]') &&
        Date.now() < slotDeadline
      ) {
        await act(async () => {
          await new Promise((r) => setTimeout(r, 15))
          await flushMicrotasks()
        })
      }

      // Owner zero-problem UI subtraction: backend preserves full coexistence protection & receipt untouched,
      // while platform page renders ZERO coexistence banners or recovery buttons; recovery runs via `@zp` chat!
      expect(mountContainer!.querySelector('[data-testid="boss-coexistence-mismatch-banner"]')).toBeNull()
      expect(mountContainer!.querySelector('[data-testid="boss-reverify-coexistence-btn"]')).toBeNull()
      expect(mountContainer!.textContent).not.toContain('BOSS_SLOT_COEXISTENCE_MISMATCH')
      expect(mountContainer!.textContent).not.toContain('配置待处理')

      const defaultRecover = (await host.toolRegistry.invokeTool(
        'recruit_channel_handover_control',
        {
          action: 'verify_and_recover',
          platform: 'boss',
          account: 'default',
          confirmedByUser: true,
          userCommandQuote: '恢复 BOSS 主账号',
          reason: 'HR 明确要求恢复 BOSS 主账号共存状态'
        },
        { callerBotHandle: 'zp', sessionId: 'hr-main', isAutomatedTurn: false }
      )) as { ok?: boolean; recovered?: boolean }
      expect(defaultRecover.ok, JSON.stringify(defaultRecover)).toBe(true)
      expect(defaultRecover.recovered).toBe(true)
      const updatedReceipt1 = JSON.parse(await fsMod.readFile(receipt1Path, 'utf8')) as Record<string, unknown>
      expect(updatedReceipt1.slotKey).toBe('boss:default')
      expect(updatedReceipt1.userId).toBe('100001')
      expect(await fsMod.readFile(receiptPath, 'utf8')).toBe(badReceiptBytes)

      const slot2Pill = mountContainer!.querySelector(
        '[data-testid="channel-account-pill-boss:slot-2"]'
      ) as FakeElement | null
      expect(Boolean(slot2Pill)).toBe(true)
      await act(async () => {
        slot2Pill!.dispatchEvent(new FakeEvent('click', { bubbles: true }))
        await flushMicrotasks()
      })

      expect(mountContainer!.querySelector('[data-testid="boss-coexistence-mismatch-banner"]')).toBeNull()
      expect(mountContainer!.querySelector('[data-testid="boss-reverify-coexistence-btn"]')).toBeNull()

      // 1. Concurrent active account.lock arrives -> chat recovery refuses, receipt untouched, 0 business sends
      await fsMod.writeFile(lockPath, JSON.stringify({ pid: process.pid, phase: 'write' }), 'utf8')
      const lockBlocked = (await host.toolRegistry.invokeTool(
        'recruit_channel_handover_control',
        {
          action: 'verify_and_recover',
          platform: 'boss',
          account: 'slot-2',
          confirmedByUser: true,
          userCommandQuote: '恢复 BOSS 副号',
          reason: 'HR 明确要求恢复 BOSS 副号'
        },
        { callerBotHandle: 'zp', sessionId: 'hr-main', isAutomatedTurn: false }
      )) as { ok?: boolean; code?: string }
      expect(lockBlocked.ok).toBe(false)
      expect(lockBlocked.code).toBe('ACCOUNT_LOCK_ACTIVE_PID')
      expect(await fsMod.readFile(receiptPath, 'utf8')).toBe(badReceiptBytes)

      // 2. Remove lock -> chat recovery succeeds for slot-2, writes boss:slot-2 receipt, 0 business sends!
      await fsMod.unlink(lockPath)
      const slot2Recover = (await host.toolRegistry.invokeTool(
        'recruit_channel_handover_control',
        {
          action: 'verify_and_recover',
          platform: 'boss',
          account: 'slot-2',
          confirmedByUser: true,
          userCommandQuote: '恢复 BOSS 副号',
          reason: 'HR 明确要求恢复 BOSS 副号'
        },
        { callerBotHandle: 'zp', sessionId: 'hr-main', isAutomatedTurn: false }
      )) as { ok?: boolean; recovered?: boolean }
      expect(slot2Recover.ok).toBe(true)
      expect(slot2Recover.recovered).toBe(true)
      expect(reverifyCalls).toBe(0)
      await act(async () => {
        await wiredApiClient.getChannels()
        await flushMicrotasks()
      })
      const updatedReceipt = JSON.parse(await fsMod.readFile(receiptPath, 'utf8')) as Record<string, unknown>
      expect(updatedReceipt.slotKey).toBe('boss:slot-2')
      expect(updatedReceipt.userId).toBe('200002')
      expect(seenCli).toEqual(['whoami', 'whoami'])
      expect(seenCli.filter((c) => c === 'send' || c === 'greet')).toEqual([])
    } finally {
      if (!hadProto && protoSha) allowlistMut.delete(protoSha)
      host.dispose()
      await fsMod.rm(tmpRoot, { recursive: true, force: true }).catch(() => undefined)
    }
  })

  it('zero-problem channel UI subtraction: renders 0 alert banners, 0 recovery/clear-lock buttons, 0 pending-config badges, 0 anti-risk tips, and 0 requestId text under UNRESOLVED_REQUESTS, deadLock, intervention_required, workspaceWarning, and coexistence mismatch across all 4 platforms', async () => {
    const platforms: readonly PlatformId[] = ['zhilian', 'boss', 'liepin', '51job']
    const forbiddenTestIds = (p: PlatformId) => [
      `${p}-sync-status`,
      'liepin-sync-status',
      `${p}-intervention-notice`,
      `${p}-post-clear-cooldown-banner`,
      `${p}-protective-cooldown-banner`,
      `${p}-multi-device-collision-banner`,
      'boss-coexistence-mismatch-banner',
      `${p}-stop-pause-banner`,
      `${p}-stale-lock-banner`,
      `${p}-reconcile-lock-hint`,
      `${p}-reconcile-unresolved-list`,
      `${p}-anti-risk-status-tip`,
      `${p}-auto-sync-hint`,
      'bot-provision-error-banner',
      `${p}-reconcile-stale-lock-btn`,
      `${p}-one-click-recovery-confirm`,
      `${p}-confirm-one-click-recovery-btn`,
      `${p}-acknowledge-collision-btn`,
      `${p}-clear-stop-btn`,
      `${p}-intervention-resume-btn`,
      'boss-reverify-coexistence-btn',
      `${p}-confirm-settle-not-sent-btn`,
      `${p}-confirm-settle-sent-btn`,
      `${p}-confirm-settle-abandoned-btn`
    ]
    const forbiddenTextSnippets = [
      '配置待处理',
      'UNRESOLVED_REQUESTS',
      'STALE_WRITE_LOCK_DEAD_PID',
      'BOSS_SLOT_COEXISTENCE_MISMATCH',
      '一键安全恢复',
      '确认恢复（不重发）',
      '待处理未决记录清单',
      'requestId',
      'req-zhilian-unresolved-001',
      'req-deadlock-002',
      'hasSubmission',
      '防风控提示',
      '建议一机一号专用',
      '风控暂停',
      '登录失效',
      '安全暂停',
      '碰撞预警',
      '待人工介入',
      '待人工处理',
      '人工模式',
      '人工接管中',
      '交由 AI 托管',
      '恢复 AI 可用',
      '勾选核验并解除暂停',
      '核对并安全清理残留锁',
      '核对历史未决记录'
    ]

    for (const platform of platforms) {
      const { apiClient } = createMockApiClient()
      apiClient.reconcileStaleLock = vi.fn() as unknown as RecruitingApiClient['reconcileStaleLock']
      apiClient.acknowledgeChannelCollision = vi.fn() as unknown as RecruitingApiClient['acknowledgeChannelCollision']
      apiClient.clearChannelStop = vi.fn() as unknown as RecruitingApiClient['clearChannelStop']
      const { bridge } = createMockBrowserBridge()

      if (root) {
        await act(async () => {
          root!.unmount()
        })
        root = null
      }

      await act(async () => {
        root = createRoot(mountContainer as unknown as Element)
        root.render(
          createElement(ChannelBrowserTab, {
            apiClient,
            browserBridge: bridge,
            isActive: true,
            singlePlatform: platform
          })
        )
        await flushMicrotasks()
      })

      const es = FakeEventSource.instances[FakeEventSource.instances.length - 1]!
      expect(es).toBeDefined()

      const faultScenarios: readonly Partial<ChannelSessionStatus>[] = [
        // 1. UNRESOLVED_REQUESTS + unresolvedSummary with requestId / hasSubmission
        {
          state: 'human_gui',
          workspaceWarning: {
            code: 'UNRESOLVED_REQUESTS',
            message: '存在 2 条未决写入记录（requestId=req-zhilian-unresolved-001）',
            remediation: '已暂停后续写入',
            canReconcileStaleLock: true,
            lockOperation: 'greet',
            lockRequestId: 'req-zhilian-unresolved-001',
            lockPidAlive: false,
            lockHasSubmission: false,
            unresolvedCount: 2,
            hasActiveLockFile: false,
            unresolvedSummary: [
              {
                requestId: 'req-zhilian-unresolved-001',
                operation: 'greet',
                startedAt: '2026-12-22T01:00:00Z',
                hasSubmission: false,
                status: 'prepared'
              }
            ]
          }
        },
        // 2. deadLock (STALE_WRITE_LOCK_DEAD_PID)
        {
          state: 'human_gui',
          workspaceWarning: {
            code: 'STALE_WRITE_LOCK_DEAD_PID',
            message: '检测到已退出进程残留写锁（requestId=req-deadlock-002）',
            canReconcileStaleLock: true,
            lockOperation: 'send',
            lockRequestId: 'req-deadlock-002',
            lockPidAlive: false,
            lockHasSubmission: false,
            hasActiveLockFile: true
          }
        },
        // 3. intervention_required (risk hold + lock code + auth expiry)
        {
          state: 'intervention_required',
          interventionKind: 'risk_or_auth',
          interventionCode: 'UNRESOLVED_REQUESTS',
          interventionReason: '存在未决写入或安全验证暂停，请核查'
        },
        {
          state: 'intervention_required',
          interventionKind: 'risk_or_auth',
          interventionCode: 'BOSS_SESSION_INVALID',
          interventionReason: '登录态已失效，请重新扫码'
        },
        // 4. workspaceWarning (platform stop + multi-device collision + protective cooldown + postClearCooldown)
        {
          state: 'human_gui',
          postClearCooldownUntil: '2099-01-01T00:00:30.000Z',
          workspaceWarning: {
            code: 'ACCOUNT_ON_HOLD',
            message: '触发风控安全暂停',
            canClearStop: true,
            isRiskHold: true
          }
        },
        {
          state: 'human_gui',
          workspaceWarning: {
            code: 'MULTI_DEVICE_COLLISION_SUSPECTED',
            message: '检测到多设备同号登录冲突',
            canClearStop: false
          }
        },
        // 5. BOSS coexistence mismatch + manual_human_takeover
        {
          state: 'human_gui',
          lockMode: 'manual_human_takeover',
          workspaceWarning: {
            code: 'BOSS_SLOT_COEXISTENCE_MISMATCH',
            message: 'BOSS 共存收据与当前槽位不匹配',
            canClearStop: false
          }
        }
      ]

      let ver = 10
      for (const scenario of faultScenarios) {
        ver += 1
        await act(async () => {
          es.emit('status', makeChannelStatus(platform, { ...scenario, statusVersion: ver }))
          await flushMicrotasks()
        })

        // 0 alert banners, 0 recovery/clear-lock buttons, 0 pending-config badges, 0 anti-risk tips
        for (const testId of forbiddenTestIds(platform)) {
          expect(
            mountContainer!.querySelector(`[data-testid="${testId}"]`),
            `${platform} scenario v${ver} must NOT render [data-testid="${testId}"]`
          ).toBeNull()
        }

        // 0 warning/danger styled banners inside the page
        const allDivs = mountContainer!.querySelectorAll('div')
        const alertStyledBanners = allDivs.filter((el) => {
          const cls = el.className
          return cls.includes('bg-status-warning') || cls.includes('bg-status-danger')
        })
        expect(
          alertStyledBanners,
          `${platform} scenario v${ver} must render 0 yellow/red banners`
        ).toHaveLength(0)

        // 0 forbidden text (配置待处理 / 一键安全恢复 / requestId / hasSubmission / 防风控提示 / 人工模式 / 交由 AI 托管 ...)
        const text = mountContainer!.textContent
        for (const forbidden of forbiddenTextSnippets) {
          expect(
            text,
            `${platform} scenario v${ver} must NOT contain "${forbidden}"`
          ).not.toContain(forbidden)
        }

        // Clean top bar + nav controls + home + one-way sync + multi-account switcher + live webview MUST remain!
        expect(mountContainer!.querySelector(`[data-testid="channel-single-header-${platform}"]`)).not.toBeNull()
        expect(mountContainer!.querySelector(`[data-testid="${platform}-back-btn"]`)).not.toBeNull()
        expect(mountContainer!.querySelector(`[data-testid="${platform}-forward-btn"]`)).not.toBeNull()
        expect(mountContainer!.querySelector(`[data-testid="${platform}-reload-btn"]`)).not.toBeNull()
        expect(mountContainer!.querySelector(`[data-testid="${platform}-zoom-btn"]`)).not.toBeNull()
        expect(mountContainer!.querySelector(`[data-testid="${platform}-fullwidth-btn"]`)).not.toBeNull()
        expect(mountContainer!.querySelector(`[data-testid="${platform}-home-btn"]`)).not.toBeNull()
        expect(mountContainer!.querySelector(`[data-testid="${platform}-account-switcher"]`)).not.toBeNull()
        expect(text).toContain('单向同步登录态')
        expect(mountContainer!.querySelectorAll('webview')).toHaveLength(1)
      }

      // Only when AI is actively running -> minimal manual takeover remains & webview physically unmounts
      ver += 1
      await act(async () => {
        es.emit(
          'status',
          makeChannelStatus(platform, {
            state: 'ai_running',
            officialViewLocked: true,
            sessionTurnActive: false,
            statusVersion: ver
          })
        )
        await flushMicrotasks()
      })
      expect(mountContainer!.querySelectorAll('webview')).toHaveLength(0)
      expect(mountContainer!.textContent).toContain('立即人工接管')
      expect(mountContainer!.textContent).not.toContain('交由 AI 托管')
      expect(mountContainer!.textContent).not.toContain('人工模式')
    }

    // Also verify multi-platform mode (non-singlePlatform) renders 0 error/mode badges & 0 banners
    if (root) {
      await act(async () => {
        root!.unmount()
      })
      root = null
    }
    const { apiClient: multiApi } = createMockApiClient({
      channelStatuses: {
        zhilian: makeChannelStatus('zhilian', {
          state: 'human_gui',
          workspaceWarning: {
            code: 'UNRESOLVED_REQUESTS',
            message: '存在未决写入（requestId=req-multi-001）',
            canReconcileStaleLock: true,
            lockRequestId: 'req-multi-001',
            lockHasSubmission: false
          }
        }),
        boss: makeChannelStatus('boss', {
          state: 'intervention_required',
          interventionCode: 'BOSS_RISK_BLOCKED',
          interventionReason: '触发风控暂停'
        })
      }
    })
    const { bridge: multiBridge } = createMockBrowserBridge()
    await act(async () => {
      root = createRoot(mountContainer as unknown as Element)
      root.render(
        createElement(ChannelBrowserTab, {
          apiClient: multiApi,
          browserBridge: multiBridge,
          isActive: true,
          initialPlatform: 'zhilian'
        })
      )
      await flushMicrotasks()
    })
    expect(mountContainer!.textContent).not.toContain('配置待处理')
    expect(mountContainer!.textContent).not.toContain('UNRESOLVED_REQUESTS')
    expect(mountContainer!.textContent).not.toContain('req-multi-001')
    expect(mountContainer!.textContent).not.toContain('人工模式')
    expect(mountContainer!.textContent).not.toContain('待人工介入')
    expect(mountContainer!.textContent).not.toContain('交由 AI 托管')
    expect(mountContainer!.textContent).not.toContain('一键安全恢复')
    expect(mountContainer!.textContent).not.toContain('防风控提示')

    // Verify real host risk-hold & lock remediation copy no longer instructs clicking platform-page buttons/checkboxes
    const fsMod = await import('node:fs/promises')
    const osMod = await import('node:os')
    const pathMod = await import('node:path')
    const { createRecruitingHostPlugin } = await import('../src/host/index.js')
    const tmpRoot = await fsMod.mkdtemp(pathMod.join(osMod.tmpdir(), 'zero-ui-copy-'))
    const stateRoot = pathMod.join(tmpRoot, 'state')
    const bossDir = pathMod.join(stateRoot, 'boss-operations')
    const bossSession = pathMod.join(bossDir, 'session.json')
    try {
      await fsMod.mkdir(pathMod.join(tmpRoot, '招聘配置', 'boss'), { recursive: true })
      await fsMod.mkdir(bossDir, { recursive: true })
      await fsMod.writeFile(
        pathMod.join(tmpRoot, '招聘配置', 'boss', '当前配置.json'),
        JSON.stringify({ workspaceId: 'ws-zero-ui', runtime: { sessionCache: bossSession } }),
        'utf8'
      )
      await fsMod.writeFile(
        bossSession,
        JSON.stringify({
          source: 'dsh-browser-oneway-sync',
          updatedAt: new Date().toISOString(),
          cookie: 'wt2=abc; zp_stoken=def',
          userAgent: 'Mozilla/5.0'
        }),
        'utf8'
      )
      await fsMod.writeFile(
        pathMod.join(bossDir, 'platform-stop.json'),
        JSON.stringify({
          signal: 'BOSS_RISK_BLOCKED',
          source: 'api',
          observedAt: '2026-12-22T02:00:00.000Z',
          automaticResume: false
        }),
        'utf8'
      )
      const host = createRecruitingHostPlugin({
        hrWorkspace: tmpRoot,
        platformStateRoot: stateRoot,
        platformSessionPaths: { boss: bossSession },
        recruitingSkillsPath: pathMod.join(tmpRoot, 'skills'),
        secretStoreOptions: { mode: 'memory' },
        skipMobileBridge: true,
        isPidAlive: () => false,
        commissionOptions: { homeDir: tmpRoot }
      })
      try {
        await host.coordinator.hydrateFromExistingSession('boss')
        const st = host.coordinator.getStatus('boss')
        expect(st.state).toBe('intervention_required')
        expect(st.workspaceWarning?.isRiskHold).toBe(true)
        const combinedCopy = `${st.interventionReason ?? ''} ${st.workspaceWarning?.message ?? ''} ${st.workspaceWarning?.remediation ?? ''}`
        expect(combinedCopy).not.toContain('勾选核验并解除暂停')
        expect(combinedCopy).not.toContain('一键安全恢复')
        expect(combinedCopy).not.toContain('核对并安全清理残留锁')
        expect(combinedCopy).toContain('@zp')
      } finally {
        host.dispose()
      }
    } finally {
      await fsMod.rm(tmpRoot, { recursive: true, force: true }).catch(() => undefined)
    }
  })
})

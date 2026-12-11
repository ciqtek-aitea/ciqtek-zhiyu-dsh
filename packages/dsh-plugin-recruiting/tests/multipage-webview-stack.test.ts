import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { BeisenBrowserTab } from '../src/client/components/BeisenBrowserTab.js'
import { ChannelBrowserTab } from '../src/client/components/ChannelBrowserTab.js'
import {
  CommissionPlatformTab,
  isCommissionInPlaceDownloadUrl
} from '../src/client/components/CommissionPlatformTab.js'
import {
  MAX_SUB_TABS,
  MultiPageWebviewStack,
  type MultiPageNavState,
  type MultiPageWebviewHandle
} from '../src/client/components/MultiPageWebviewStack.js'
import { ZhiyuPlatformTab } from '../src/client/components/ZhiyuPlatformTab.js'
import type {
  DesktopBrowserBridge,
  DesktopBrowserDownloadDonePayload,
  DesktopBrowserDownloadStartedPayload,
  DesktopBrowserOpenRequestedPayload,
  RecruitingApiClient
} from '../src/client/types.js'
import { DEFAULT_CHANNEL_REGISTRY } from '../src/shared/channels.js'
import type { ChannelSessionStatus, PlatformId } from '../src/shared/types.js'

// ---------------------------------------------------------------------------
// Minimal standards-compliant in-memory DOM shim for React 19 `createRoot`
// under Vitest `environment: 'node'` with full Electron `<webview>` nav APIs.
// ---------------------------------------------------------------------------

type ListenerEntry = {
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
  title?: string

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
  readonly listeners = new Map<string, ListenerEntry[]>()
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
    for (const child of [...this.childNodes]) child.parentNode = null
    this.childNodes.length = 0
    if (val !== '') {
      const txt = new FakeNode(3, '#text', this.ownerDocument)
      txt.nodeValue = String(val)
      this.appendChild(txt)
    }
  }

  appendChild<T extends FakeNode>(child: T): T {
    if (child.parentNode) child.parentNode.removeChild(child)
    child.parentNode = this
    this.childNodes.push(child)
    return child
  }

  insertBefore<T extends FakeNode>(newChild: T, refChild: FakeNode | null): T {
    if (!refChild) return this.appendChild(newChild)
    if (newChild.parentNode) newChild.parentNode.removeChild(newChild)
    const idx = this.childNodes.indexOf(refChild)
    if (idx < 0) return this.appendChild(newChild)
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
    for (const child of [...this.childNodes]) child.parentNode = null
    this.childNodes.length = 0
    for (const n of nodes) this.appendChild(n)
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
    for (let i = chain.length - 1; i >= 1; i -= 1) {
      if (event.propagationStopped) break
      chain[i]!.invokeListeners(event, true)
    }
    for (let i = 0; i < chain.length; i += 1) {
      if (i > 0 && !event.bubbles) break
      if (event.propagationStopped) break
      chain[i]!.invokeListeners(event, false)
    }
    return !event.defaultPrevented
  }

  private invokeListeners(event: FakeEvent, capture: boolean): void {
    const bucket = this.listeners.get(event.type)
    if (!bucket || bucket.length === 0) return
    event.currentTarget = this
    for (const entry of [...bucket]) {
      if (entry.capture !== capture) continue
      if (entry.once) this.removeEventListener(event.type, entry.listener, capture)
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
  currentTitle = ''
  loadingFlag = false
  history: string[] = []
  historyIndex = -1
  loadURL?: ReturnType<typeof vi.fn>
  reload?: ReturnType<typeof vi.fn>
  getURL?: () => string
  getTitle?: () => string
  canGoBack?: () => boolean
  canGoForward?: () => boolean
  goBack?: ReturnType<typeof vi.fn>
  goForward?: ReturnType<typeof vi.fn>
  clearHistory?: ReturnType<typeof vi.fn>
  setZoomFactor?: ReturnType<typeof vi.fn>
  isLoading?: () => boolean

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
      this.history = ['about:blank']
      this.historyIndex = 0
      this.loadURL = vi.fn((url: string) => {
        this.currentUrl = url
        this.history = this.history.slice(0, this.historyIndex + 1)
        this.history.push(url)
        this.historyIndex = this.history.length - 1
        return Promise.resolve()
      })
      this.reload = vi.fn()
      this.setZoomFactor = vi.fn()
      this.getURL = () => this.currentUrl
      this.getTitle = () => this.currentTitle
      this.canGoBack = () => this.historyIndex > 0
      this.canGoForward = () => this.historyIndex >= 0 && this.historyIndex < this.history.length - 1
      this.goBack = vi.fn(() => {
        if (this.historyIndex > 0) {
          this.historyIndex -= 1
          this.currentUrl = this.history[this.historyIndex] ?? ''
          this.dispatchEvent(new FakeEvent('did-navigate', { url: this.currentUrl, isMainFrame: true }))
        }
      })
      this.goForward = vi.fn(() => {
        if (this.historyIndex < this.history.length - 1) {
          this.historyIndex += 1
          this.currentUrl = this.history[this.historyIndex] ?? ''
          this.dispatchEvent(new FakeEvent('did-navigate', { url: this.currentUrl, isMainFrame: true }))
        }
      })
      this.clearHistory = vi.fn(() => {
        this.history = [this.currentUrl]
        this.historyIndex = 0
      })
      this.isLoading = () => this.loadingFlag
    }
  }

  get className(): string {
    return this.attributes.get('class') ?? ''
  }

  set className(val: string) {
    this.attributes.set('class', val)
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
    if (val) this.attributes.set('inert', '')
    else this.attributes.delete('inert')
  }

  setAttribute(name: string, value: string): void {
    const key = name.toLowerCase()
    this.attributes.set(key, String(value))
    if (key === 'disabled') this.disabled = true
    if (key === 'src') {
      this.src = String(value)
      if (this.tagName === 'WEBVIEW' && this.currentUrl === 'about:blank') {
        this.currentUrl = String(value)
        this.history = [String(value)]
        this.historyIndex = 0
      }
    }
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

  click(): void {
    if (this.disabled) return
    this.dispatchEvent(new FakeEvent('click', { bubbles: true, cancelable: true }))
  }

  querySelectorAll(selector: string): FakeElement[] {
    const results: FakeElement[] = []
    const visit = (node: FakeNode) => {
      for (const child of node.childNodes) {
        if (child instanceof FakeElement) {
          if (matchesSelector(child, selector)) results.push(child)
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

function matchesSelector(el: FakeElement, selector: string): boolean {
  const attrEq = selector.match(/^\[([a-zA-Z0-9_-]+)="([^"]+)"\]$/)
  if (attrEq) return el.getAttribute(attrEq[1]!) === attrEq[2]
  const attrOnly = selector.match(/^\[([a-zA-Z0-9_-]+)\]$/)
  if (attrOnly) return el.hasAttribute(attrOnly[1]!)
  if (/^[a-zA-Z0-9_-]+$/.test(selector)) return el.tagName === selector.toUpperCase()
  return false
}

class FakeDocument extends FakeNode {
  readonly body: FakeElement
  readonly documentElement: FakeElement
  readonly defaultView: FakeWindow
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
    if (tagName.toLowerCase() === 'webview') this.createdWebviews.push(el)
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
}

class FakeStorage {
  readonly store = new Map<string, string>()
  getItem(k: string): string | null {
    return this.store.get(k) ?? null
  }
  setItem(k: string, v: string): void {
    this.store.set(k, String(v))
  }
  removeItem(k: string): void {
    this.store.delete(k)
  }
}

class FakeWindow {
  readonly document: FakeDocument
  readonly localStorage = new FakeStorage()
  readonly location = { protocol: 'dsh-app:', href: 'dsh-app://app/' }
  readonly Node = FakeNode
  readonly Element = FakeElement
  readonly HTMLElement = FakeElement
  readonly HTMLIFrameElement = class FakeHTMLIFrameElement extends FakeElement {}
  readonly Event = FakeEvent

  constructor() {
    this.document = new FakeDocument(this)
  }

  addEventListener(): void {}
  removeEventListener(): void {}
  setTimeout = globalThis.setTimeout.bind(globalThis)
  clearTimeout = globalThis.clearTimeout.bind(globalThis)
  setInterval = globalThis.setInterval.bind(globalThis)
  clearInterval = globalThis.clearInterval.bind(globalThis)
}

class FakeEventSource {
  static instances: FakeEventSource[] = []
  readonly listeners = new Map<string, Set<(ev: MessageEvent) => void>>()
  onopen: (() => void) | null = null
  onerror: (() => void) | null = null
  closed = false

  constructor(readonly url: string) {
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

function createInteractiveBrowserBridge(options: { includeSetPartitionLocked?: boolean } = {}) {
  let seq = 0
  const activeLeases = new Map<string, string>()
  const releasedLeases: string[] = []
  const openListeners = new Map<string, Set<(payload: DesktopBrowserOpenRequestedPayload) => void>>()
  const downloadStartListeners = new Map<
    string,
    Set<(payload: DesktopBrowserDownloadStartedPayload) => void>
  >()
  const downloadDoneListeners = new Map<
    string,
    Set<(payload: DesktopBrowserDownloadDonePayload) => void>
  >()
  const setPartitionLocked = vi.fn(async () => undefined)

  const acquire = vi.fn(async (workspace: string) => {
    seq += 1
    const lease = `lease-${seq}`
    activeLeases.set(lease, workspace)
    return { lease, partition: workspace }
  })

  const release = vi.fn(async (lease: string) => {
    releasedLeases.push(lease)
    activeLeases.delete(lease)
    openListeners.delete(lease)
    downloadStartListeners.delete(lease)
    downloadDoneListeners.delete(lease)
  })

  const onOpenRequested = vi.fn(
    (lease: string, listener: (payload: DesktopBrowserOpenRequestedPayload) => void) => {
      let bucket = openListeners.get(lease)
      if (!bucket) {
        bucket = new Set()
        openListeners.set(lease, bucket)
      }
      bucket.add(listener)
      return () => {
        bucket?.delete(listener)
        if (bucket && bucket.size === 0) openListeners.delete(lease)
      }
    }
  )

  const emitOpenRequested = (lease: string, payload: DesktopBrowserOpenRequestedPayload) => {
    const bucket = openListeners.get(lease)
    if (!bucket) return
    for (const fn of [...bucket]) fn(payload)
  }

  const onDownloadStarted = vi.fn(
    (lease: string, listener: (payload: DesktopBrowserDownloadStartedPayload) => void) => {
      let bucket = downloadStartListeners.get(lease)
      if (!bucket) {
        bucket = new Set()
        downloadStartListeners.set(lease, bucket)
      }
      bucket.add(listener)
      return () => {
        bucket?.delete(listener)
        if (bucket && bucket.size === 0) downloadStartListeners.delete(lease)
      }
    }
  )

  const onDownloadDone = vi.fn(
    (lease: string, listener: (payload: DesktopBrowserDownloadDonePayload) => void) => {
      let bucket = downloadDoneListeners.get(lease)
      if (!bucket) {
        bucket = new Set()
        downloadDoneListeners.set(lease, bucket)
      }
      bucket.add(listener)
      return () => {
        bucket?.delete(listener)
        if (bucket && bucket.size === 0) downloadDoneListeners.delete(lease)
      }
    }
  )

  const emitDownloadStarted = (payload: DesktopBrowserDownloadStartedPayload) => {
    const bucket = downloadStartListeners.get(payload.lease)
    if (!bucket) return
    for (const fn of [...bucket]) fn(payload)
  }

  const emitDownloadDone = (payload: DesktopBrowserDownloadDonePayload) => {
    const bucket = downloadDoneListeners.get(payload.lease)
    if (!bucket) return
    for (const fn of [...bucket]) fn(payload)
  }

  const bridge: DesktopBrowserBridge = {
    acquire,
    release,
    readSessionSnapshot: vi.fn(async () => ({
      cookies: [],
      userAgent: 'Chrome/142.0.0.0',
      url: ''
    })),
    onOpenRequested,
    onDownloadStarted,
    onDownloadDone,
    ...(options.includeSetPartitionLocked !== false ? { setPartitionLocked } : {})
  }

  return {
    bridge,
    acquire,
    release,
    emitDownloadStarted,
    emitDownloadDone,
    activeLeases,
    releasedLeases,
    setPartitionLocked,
    emitOpenRequested
  }
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve()
  await Promise.resolve()
  await Promise.resolve()
}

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

describe('MultiPageWebviewStack & 7-platform multi-page navigation', () => {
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
    setGlobal('navigator', {
      userAgent: 'Mozilla/5.0 Electron/44.11.5 Chrome/142.0.0.0 Safari/537.36'
    })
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
      if (desc) Object.defineProperty(globalThis, key, desc)
      else delete (globalThis as Record<string, unknown>)[key]
      delete savedGlobals[key]
    }
  })

  it('hides sub-tab strip at 1 tab, opens/dedupes/caps(6)/closes sub-tabs on same partition, keeps inactive tabs alive via visibility:hidden+inert, and releases all leases on unmount', async () => {
    const { bridge, acquire, release, activeLeases, emitOpenRequested } =
      createInteractiveBrowserBridge()
    let latestNav: MultiPageNavState | null = null
    let latestHandle: MultiPageWebviewHandle | null = null

    await act(async () => {
      root = createRoot(mountContainer as unknown as Element)
      root.render(
        createElement(MultiPageWebviewStack, {
          partition: 'persist:dsh-recruit-liepin',
          primaryTabLabel: '猎聘主页面',
          browserBridge: bridge,
          resolveInitialUrl: () => 'https://lpt.liepin.com/recommend',
          onNavStateChange: (s) => {
            latestNav = s
          },
          onHandleReady: (h) => {
            latestHandle = h
          },
          testIdPrefix: 'liepin'
        })
      )
      await flushMicrotasks()
    })

    // 1. Sub-tab strip is completely hidden (0px) when only primary tab exists
    expect(mountContainer!.querySelector('[data-testid="liepin-subtab-strip"]')).toBeNull()
    expect(acquire).toHaveBeenCalledTimes(1)
    expect(latestNav?.subTabCount).toBe(0)

    const primaryWv = fakeWin.document.createdWebviews[0]!
    expect(primaryWv.getAttribute('partition')).toBe('persist:dsh-recruit-liepin')
    await act(async () => {
      primaryWv.dispatchEvent(new FakeEvent('dom-ready'))
      await flushMicrotasks()
    })
    expect(primaryWv.loadURL).toHaveBeenCalledWith('https://lpt.liepin.com/recommend')

    // 2. Open sub-tab via string payload (real preload-browser.ts format)
    await act(async () => {
      emitOpenRequested('lease-1', 'https://lpt.liepin.com/resume/101')
      await flushMicrotasks()
    })
    expect(mountContainer!.querySelector('[data-testid="liepin-subtab-strip"]')).not.toBeNull()
    expect(acquire).toHaveBeenCalledTimes(2)
    expect(latestNav?.subTabCount).toBe(1)

    const sub1Wv = fakeWin.document.createdWebviews[1]!
    expect(sub1Wv.getAttribute('partition')).toBe('persist:dsh-recruit-liepin')
    await act(async () => {
      sub1Wv.dispatchEvent(new FakeEvent('dom-ready'))
      sub1Wv.dispatchEvent(new FakeEvent('page-title-updated', { title: '候选人张三 - 猎聘' }))
      await flushMicrotasks()
    })
    expect(sub1Wv.loadURL).toHaveBeenCalledWith('https://lpt.liepin.com/resume/101')
    expect(mountContainer!.querySelector('[data-testid="liepin-subtab-sub-1"]')?.textContent).toContain(
      '候选人张三 - 猎聘'
    )

    // Inactive primary pane uses visibility:hidden + inert (NEVER display:none)
    const primaryPane = mountContainer!.querySelector('[data-webview-tab-pane="primary"]')!
    expect(primaryPane.style.display).toBe('flex')
    expect(primaryPane.style.visibility).toBe('hidden')
    expect(primaryPane.hasAttribute('inert')).toBe(true)

    // 3. Chained open from sub-tab #1 via object payload `{ lease, url }` -> opens sub-tab #2
    await act(async () => {
      emitOpenRequested('lease-2', { lease: 'lease-2', url: 'https://lpt.liepin.com/resume/102' })
      await flushMicrotasks()
    })
    expect(acquire).toHaveBeenCalledTimes(3)
    expect(latestNav?.subTabCount).toBe(2)
    expect(latestNav?.activeTabId).toBe('sub-2')

    // 4. Dedupe: requesting already-open URL focuses existing tab without extra acquire()
    await act(async () => {
      emitOpenRequested('lease-1', 'https://lpt.liepin.com/resume/101')
      await flushMicrotasks()
    })
    expect(acquire).toHaveBeenCalledTimes(3)
    expect(latestNav?.activeTabId).toBe('sub-1')

    // 5. Max cap = 6: open 5 more distinct URLs (total 7 opens) -> strictly <= 6 sub-tabs, oldest evicted & released
    for (let i = 3; i <= MAX_SUB_TABS + 1; i += 1) {
      await act(async () => {
        emitOpenRequested('lease-1', `https://lpt.liepin.com/resume/10${i}`)
        await flushMicrotasks()
      })
    }
    expect(latestNav?.subTabCount).toBe(MAX_SUB_TABS)
    expect(mountContainer!.querySelector('[data-testid="liepin-subtab-sub-1"]')).toBeNull()
    expect(release).toHaveBeenCalledWith('lease-2')
    // Primary lease stays pinned!
    expect(latestHandle?.getPrimaryLease()).toBe('lease-1')

    // 6. Close active sub-tab -> focuses previous sub-tab and releases its lease
    const closeActiveBtn = mountContainer!.querySelector(
      `[data-testid="liepin-subtab-close-${latestNav!.activeTabId}"]`
    )!
    await act(async () => {
      closeActiveBtn.click()
      await flushMicrotasks()
    })
    expect(latestNav?.subTabCount).toBe(MAX_SUB_TABS - 1)

    // 7. Unmount releases ALL remaining leases (primary + all open sub-tabs) cleanly
    expect(activeLeases.size).toBe(1 + (MAX_SUB_TABS - 1))
    await act(async () => {
      root!.unmount()
      await flushMicrotasks()
    })
    root = null
    expect(activeLeases.size).toBe(0)
  })

  it('calls clearHistory() once after first real commit so Back never lands on about:blank#<lease>, and wires Back/Forward/Reload', async () => {
    const { bridge } = createInteractiveBrowserBridge()
    let latestNav: MultiPageNavState | null = null
    let handle: MultiPageWebviewHandle | null = null

    await act(async () => {
      root = createRoot(mountContainer as unknown as Element)
      root.render(
        createElement(MultiPageWebviewStack, {
          partition: 'persist:dsh-recruit-boss',
          primaryTabLabel: 'BOSS主页面',
          browserBridge: bridge,
          resolveInitialUrl: () => 'https://www.zhipin.com/web/chat/recommend',
          onNavStateChange: (s) => {
            latestNav = s
          },
          onHandleReady: (h) => {
            handle = h
          },
          testIdPrefix: 'boss'
        })
      )
      await flushMicrotasks()
    })

    const wv = fakeWin.document.createdWebviews[0]!
    // Before real navigation, about:blank#<lease> must NOT clearHistory
    await act(async () => {
      wv.dispatchEvent(new FakeEvent('did-finish-load'))
      await flushMicrotasks()
    })
    expect(wv.clearHistory).toHaveBeenCalledTimes(0)

    // dom-ready loads first real URL -> commit clears bootstrap history once so canGoBack is false
    await act(async () => {
      wv.dispatchEvent(new FakeEvent('dom-ready'))
      wv.dispatchEvent(
        new FakeEvent('did-navigate', { url: 'https://www.zhipin.com/web/chat/recommend', isMainFrame: true })
      )
      await flushMicrotasks()
    })
    expect(wv.clearHistory).toHaveBeenCalledTimes(1)
    expect(latestNav?.canGoBack).toBe(false)
    expect(latestNav?.canGoForward).toBe(false)

    // Second navigation -> clearHistory NOT called again, canGoBack becomes true
    await act(async () => {
      await wv.loadURL!('https://www.zhipin.com/web/chat/index')
      wv.dispatchEvent(
        new FakeEvent('did-navigate', { url: 'https://www.zhipin.com/web/chat/index', isMainFrame: true })
      )
      await flushMicrotasks()
    })
    expect(wv.clearHistory).toHaveBeenCalledTimes(1)
    expect(latestNav?.canGoBack).toBe(true)
    expect(latestNav?.canGoForward).toBe(false)

    // Go Back -> lands on first real URL (NOT about:blank!), canGoForward becomes true
    await act(async () => {
      handle!.goBack()
      await flushMicrotasks()
    })
    expect(wv.goBack).toHaveBeenCalledTimes(1)
    expect(wv.getURL!()).toBe('https://www.zhipin.com/web/chat/recommend')
    expect(latestNav?.canGoBack).toBe(false)
    expect(latestNav?.canGoForward).toBe(true)

    // Go Forward + Reload
    await act(async () => {
      handle!.goForward()
      handle!.reload()
      await flushMicrotasks()
    })
    expect(wv.goForward).toHaveBeenCalledTimes(1)
    expect(wv.getURL!()).toBe('https://www.zhipin.com/web/chat/index')
    expect(wv.reload).toHaveBeenCalledTimes(1)
  })

  it('enforces AI lock across all sub-tabs, calls setPartitionLocked(true/false), ignores onOpenRequested while locked, and stays crash-free without setPartitionLocked', async () => {
    const { bridge, setPartitionLocked, emitOpenRequested } = createInteractiveBrowserBridge({
      includeSetPartitionLocked: true
    })

    const renderStack = async (isLocked: boolean, customBridge: DesktopBrowserBridge = bridge) => {
      await act(async () => {
        root!.render(
          createElement(MultiPageWebviewStack, {
            partition: 'persist:dsh-recruit-zhilian',
            primaryTabLabel: '智联主页面',
            browserBridge: customBridge,
            resolveInitialUrl: () => 'https://rd6.zhaopin.com/',
            isLocked,
            testIdPrefix: 'zhilian'
          })
        )
        await flushMicrotasks()
      })
    }

    root = createRoot(mountContainer as unknown as Element)
    await renderStack(false)

    // Open 1 sub-tab while unlocked
    await act(async () => {
      emitOpenRequested('lease-1', 'https://rd6.zhaopin.com/resume/detail?id=9')
      await flushMicrotasks()
    })
    expect(fakeWin.document.createdWebviews).toHaveLength(2)

    // Lock partition -> BOTH webviews get pointerEvents=none + inert, sub-tab controls disabled, setPartitionLocked(true) called, onOpenRequested ignored!
    await renderStack(true)
    expect(setPartitionLocked).toHaveBeenCalledWith('persist:dsh-recruit-zhilian', true)
    for (const wv of fakeWin.document.createdWebviews) {
      expect(wv.style.pointerEvents).toBe('none')
      expect(wv.hasAttribute('inert')).toBe(true)
    }
    expect(mountContainer!.querySelector('[data-testid="zhilian-subtab-btn-primary"]')?.disabled).toBe(true)
    expect(mountContainer!.querySelector('[data-testid="zhilian-subtab-close-sub-1"]')?.disabled).toBe(true)

    await act(async () => {
      emitOpenRequested('lease-1', 'https://rd6.zhaopin.com/resume/detail?id=99')
      await flushMicrotasks()
    })
    expect(fakeWin.document.createdWebviews).toHaveLength(2)

    // Unlock -> setPartitionLocked(false) called, webviews unlocked
    await renderStack(false)
    expect(setPartitionLocked).toHaveBeenCalledWith('persist:dsh-recruit-zhilian', false)
    for (const wv of fakeWin.document.createdWebviews) {
      expect(wv.style.pointerEvents).toBe('auto')
      expect(wv.hasAttribute('inert')).toBe(false)
    }

    // Re-lock and unmount -> unmount must emit setPartitionLocked(false)
    await renderStack(true)
    setPartitionLocked.mockClear()
    await act(async () => {
      root!.unmount()
      await flushMicrotasks()
    })
    root = null
    expect(setPartitionLocked).toHaveBeenCalledWith('persist:dsh-recruit-zhilian', false)

    // Backward-compatibility check: older .app bridge WITHOUT setPartitionLocked must never throw
    const legacy = createInteractiveBrowserBridge({ includeSetPartitionLocked: false })
    expect(legacy.bridge.setPartitionLocked).toBeUndefined()
    root = createRoot(mountContainer as unknown as Element)
    await renderStack(true, legacy.bridge)
    await renderStack(false, legacy.bridge)
  })

  it('routes Commission export/download URLs in-place (preserving commission.ciqtek.com pageUrl) while opening normal pages in sub-tabs, and renders Back/Forward/Reload across all 4 tab components', async () => {
    expect(isCommissionInPlaceDownloadUrl('https://commission.ciqtek.com/api/batches/1/export')).toBe(true)
    expect(isCommissionInPlaceDownloadUrl('https://commission.ciqtek.com/download/report.xlsx')).toBe(true)
    expect(isCommissionInPlaceDownloadUrl('https://commission.ciqtek.com/#batch/123')).toBe(false)
    expect(isCommissionInPlaceDownloadUrl('https://evil.example.com/api/export')).toBe(false)

    const { bridge, acquire, emitOpenRequested } = createInteractiveBrowserBridge()
    const apiClient = {
      getChannels: vi.fn(async () => ({
        descriptors: DEFAULT_CHANNEL_REGISTRY,
        statuses: [makeChannelStatus('liepin')]
      })),
      getChannelEventsUrl: () => '/api/recruiting/channels/events',
      getBeisenStatus: vi.fn(async () => ({
        configured: true,
        registryReady: true,
        personalWeb: {
          state: 'online',
          verified: true,
          busy: false,
          tenantId: 1,
          operatorUserId: 2,
          operatorName: '北森HR',
          cookieCount: 3,
          lastSyncedAt: '2026-12-10T03:00:00Z',
          lastVerifiedAt: '2026-12-10T03:00:00Z',
          errorCode: null,
          remediation: null
        }
      })),
      getZhiyuAuth: vi.fn(async () => ({
        authenticated: true,
        userId: 'u-1',
        userName: '知遇HR',
        tokenPreview: 'sk_scr…1234'
      })),
      getCommissionStatus: vi.fn(async () => ({
        platform: {
          connected: true,
          state: 'connected',
          tone: 'green',
          ownerName: 'HR',
          departments: ['招聘组'],
          daysRemaining: 80,
          remoteVerified: true,
          remoteError: null,
          message: 'OK',
          activeAuthFlow: null
        },
        horizon: { connected: true, tone: 'green', message: 'OK' }
      })),
      syncChannelSnapshot: vi.fn(async () => makeChannelStatus('liepin')),
      switchChannelMode: vi.fn(async () => makeChannelStatus('liepin'))
    } as unknown as RecruitingApiClient

    // 1. CommissionPlatformTab: export URL loads in-place (zero new webview), normal page opens sub-tab
    await act(async () => {
      root = createRoot(mountContainer as unknown as Element)
      root.render(
        createElement(CommissionPlatformTab, {
          apiClient,
          browserBridge: bridge,
          isActive: true
        })
      )
      await flushMicrotasks()
    })
    expect(mountContainer!.querySelector('[data-testid="commission-back-btn"]')).not.toBeNull()
    expect(mountContainer!.querySelector('[data-testid="commission-forward-btn"]')).not.toBeNull()
    expect(mountContainer!.querySelector('[data-testid="commission-reload-btn"]')).not.toBeNull()

    const commWv = fakeWin.document.createdWebviews[0]!
    await act(async () => {
      commWv.dispatchEvent(new FakeEvent('dom-ready'))
      await flushMicrotasks()
    })
    expect(acquire).toHaveBeenCalledTimes(1)

    // Export link -> routed IN-PLACE on active tab (NOT a fresh about:blank sub-tab!)
    await act(async () => {
      emitOpenRequested('lease-1', 'https://commission.ciqtek.com/api/batches/42/export')
      await flushMicrotasks()
    })
    expect(acquire).toHaveBeenCalledTimes(1)
    expect(commWv.loadURL).toHaveBeenLastCalledWith('https://commission.ciqtek.com/api/batches/42/export')
    expect(mountContainer!.querySelector('[data-testid="commission-subtab-strip"]')).toBeNull()

    // Normal Commission route -> opens sub-tab cleanly
    await act(async () => {
      emitOpenRequested('lease-1', 'https://commission.ciqtek.com/batches/42')
      await flushMicrotasks()
    })
    expect(acquire).toHaveBeenCalledTimes(2)
    expect(mountContainer!.querySelector('[data-testid="commission-subtab-strip"]')).not.toBeNull()

    await act(async () => {
      root!.unmount()
      await flushMicrotasks()
    })

    // 2. Verify Back/Forward/Reload controls exist on ChannelBrowserTab, BeisenBrowserTab, ZhiyuPlatformTab
    for (const [el, prefix] of [
      [createElement(ChannelBrowserTab, { apiClient, browserBridge: bridge, singlePlatform: 'liepin' }), 'liepin'],
      [createElement(BeisenBrowserTab, { apiClient, browserBridge: bridge }), 'beisen'],
      [createElement(ZhiyuPlatformTab, { apiClient, browserBridge: bridge }), 'zhiyu']
    ] as const) {
      await act(async () => {
        root = createRoot(mountContainer as unknown as Element)
        root.render(el)
        await flushMicrotasks()
      })
      expect(mountContainer!.querySelector(`[data-testid="${prefix}-back-btn"]`)).not.toBeNull()
      expect(mountContainer!.querySelector(`[data-testid="${prefix}-forward-btn"]`)).not.toBeNull()
      expect(mountContainer!.querySelector(`[data-testid="${prefix}-reload-btn"]`)).not.toBeNull()
      expect(mountContainer!.querySelector(`[data-testid="${prefix}-zoom-btn"]`)).not.toBeNull()
      expect(mountContainer!.querySelector(`[data-testid="${prefix}-fullwidth-btn"]`)).not.toBeNull()
      await act(async () => {
        root!.unmount()
        await flushMicrotasks()
      })
      root = null
    }
  })

  it('applies setZoomFactor on mount, dom-ready, did-finish-load, and zoomFactor change across primary and sub-tabs', async () => {
    const { bridge, emitOpenRequested } = createInteractiveBrowserBridge()
    await act(async () => {
      root = createRoot(mountContainer as unknown as Element)
      root.render(
        createElement(MultiPageWebviewStack, {
          partition: 'persist:dsh-recruit-liepin',
          primaryTabLabel: '猎聘主页面',
          browserBridge: bridge,
          resolveInitialUrl: () => 'https://lpt.liepin.com/recommend',
          zoomFactor: 0.85,
          testIdPrefix: 'liepin'
        })
      )
      await flushMicrotasks()
    })

    const primaryWv = fakeWin.document.createdWebviews[0]!
    expect(primaryWv.setZoomFactor).toHaveBeenCalledWith(0.85)

    primaryWv.setZoomFactor!.mockClear()
    await act(async () => {
      primaryWv.dispatchEvent(new FakeEvent('dom-ready'))
      await flushMicrotasks()
    })
    expect(primaryWv.setZoomFactor).toHaveBeenCalledWith(0.85)

    primaryWv.setZoomFactor!.mockClear()
    await act(async () => {
      primaryWv.dispatchEvent(new FakeEvent('did-finish-load'))
      await flushMicrotasks()
    })
    expect(primaryWv.setZoomFactor).toHaveBeenCalledWith(0.85)

    // Open a sub-tab -> zoom applies to sub-tab as well
    await act(async () => {
      emitOpenRequested('lease-1', 'https://lpt.liepin.com/resume/238')
      await flushMicrotasks()
    })
    expect(fakeWin.document.createdWebviews).toHaveLength(2)
    const subWv = fakeWin.document.createdWebviews[1]!
    expect(subWv.setZoomFactor).toHaveBeenCalledWith(0.85)

    // Update zoomFactor prop -> BOTH primary and sub-tab update immediately
    primaryWv.setZoomFactor!.mockClear()
    subWv.setZoomFactor!.mockClear()
    await act(async () => {
      root!.render(
        createElement(MultiPageWebviewStack, {
          partition: 'persist:dsh-recruit-liepin',
          primaryTabLabel: '猎聘主页面',
          browserBridge: bridge,
          resolveInitialUrl: () => 'https://lpt.liepin.com/recommend',
          zoomFactor: 0.75,
          testIdPrefix: 'liepin'
        })
      )
      await flushMicrotasks()
    })
    expect(primaryWv.setZoomFactor).toHaveBeenCalledWith(0.75)
    expect(subWv.setZoomFactor).toHaveBeenCalledWith(0.75)
  })

  it('auto-returns focus and closes blank download sub-tabs on done, while preserving sub-tabs that committed a real HTML page', async () => {
    const { bridge, release, emitOpenRequested, emitDownloadStarted, emitDownloadDone } =
      createInteractiveBrowserBridge()
    await act(async () => {
      root = createRoot(mountContainer as unknown as Element)
      root.render(
        createElement(MultiPageWebviewStack, {
          partition: 'persist:dsh-recruit-liepin',
          primaryTabLabel: '猎聘主页面',
          browserBridge: bridge,
          resolveInitialUrl: () => 'https://lpt.liepin.com/recommend',
          testIdPrefix: 'liepin'
        })
      )
      await flushMicrotasks()
    })

    // 1. Open a real resume detail sub-tab (lease-2) and commit a real HTML document
    await act(async () => {
      emitOpenRequested('lease-1', 'https://lpt.liepin.com/resume/showresumedetail?resIdEncode=r1')
      await flushMicrotasks()
    })
    const resumeSubWv = fakeWin.document.createdWebviews[1]!
    await act(async () => {
      resumeSubWv.dispatchEvent(new FakeEvent('dom-ready'))
      resumeSubWv.dispatchEvent(
        new FakeEvent('did-navigate', {
          isMainFrame: true,
          url: 'https://lpt.liepin.com/resume/showresumedetail?resIdEncode=r1'
        })
      )
      await flushMicrotasks()
    })
    expect(mountContainer!.querySelector('[data-testid="liepin-subtab-sub-1"]')).not.toBeNull()

    // 2. From that resume sub-tab, Liepin clicks "保存" -> opens blank tdoss.liepin.com download sub-tab (lease-3)
    await act(async () => {
      emitOpenRequested('lease-2', 'https://tdoss.liepin.com/o/8QovBu123?sign=abc&download=1')
      await flushMicrotasks()
    })
    expect(mountContainer!.querySelector('[data-testid="liepin-subtab-sub-2"]')).not.toBeNull()

    // 3. Download starts on blank sub-2 (lease-3) -> hides sub-2 pill and immediately returns focus to sub-1 WITHOUT destroying webview yet
    await act(async () => {
      emitDownloadStarted({
        lease: 'lease-3',
        url: 'https://tdoss.liepin.com/o/8QovBu123?sign=abc&download=1',
        filename: '在线简历.pdf',
        isBlankGuest: true
      })
      await flushMicrotasks()
    })
    expect(mountContainer!.querySelector('[data-testid="liepin-subtab-sub-2"]')).toBeNull()
    expect(
      mountContainer!.querySelector('[data-testid="liepin-subtab-sub-1"]')?.getAttribute('data-active')
    ).toBe('true')
    expect(release).not.toHaveBeenCalledWith('lease-3')

    // 4. Download finishes -> sub-2 is cleanly unmounted and lease-3 is released
    await act(async () => {
      emitDownloadDone({
        lease: 'lease-3',
        state: 'completed',
        isBlankGuest: true
      })
      await flushMicrotasks()
    })
    expect(release).toHaveBeenCalledWith('lease-3')
    expect(mountContainer!.querySelector('[data-testid="liepin-subtab-sub-1"]')).not.toBeNull()

    // 5. Download initiated directly inside the already-committed real HTML sub-tab (lease-2) MUST NOT close sub-1
    await act(async () => {
      emitDownloadStarted({
        lease: 'lease-2',
        url: 'https://tdoss.liepin.com/o/direct.pdf',
        filename: 'direct.pdf',
        isBlankGuest: false
      })
      emitDownloadDone({
        lease: 'lease-2',
        state: 'completed',
        isBlankGuest: false
      })
      await flushMicrotasks()
    })
    expect(release).not.toHaveBeenCalledWith('lease-2')
    expect(mountContainer!.querySelector('[data-testid="liepin-subtab-sub-1"]')).not.toBeNull()
  })
})

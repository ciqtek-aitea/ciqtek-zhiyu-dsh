import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const hoistedDocBootstrap = vi.hoisted(() => {
  const hadWindow = 'window' in globalThis
  const hadDocument = 'document' in globalThis
  const prevWindow = (globalThis as Record<string, unknown>).window
  const prevDocument = (globalThis as Record<string, unknown>).document
  if (!hadDocument || !prevDocument) {
    const docStub = {
      oninput: null,
      createElement: () => ({ oninput: null, style: {} })
    }
    ;(globalThis as Record<string, unknown>).window = { document: docStub }
    ;(globalThis as Record<string, unknown>).document = docStub
  }
  return { hadWindow, hadDocument, prevWindow, prevDocument }
})

import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { ChannelBrowserTab } from '../src/client/components/ChannelBrowserTab.js'
import { findBotRowByHandle } from '../src/client/lib/bots-panel-bridge.js'
import type { RecruitingApiClient } from '../src/client/types.js'
import type {
  ChannelAccountSlotStatusView,
  ChannelSessionStatus,
  PlatformId
} from '../src/shared/types.js'

// ---------------------------------------------------------------------------
// Minimal zero-dependency in-memory DOM shim for React 19 `createRoot`
// under Vitest `environment: 'node'`.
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
  key?: string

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
    const fn =
      typeof listener === 'function' ? listener : (ev: FakeEvent) => listener.handleEvent(ev)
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
  private _value = ''
  checked = false
  type = ''
  oninput: ((ev: FakeEvent) => void) | null = null
  onchange: ((ev: FakeEvent) => void) | null = null
  src = ''
  currentUrl = ''
  loadURL?: ReturnType<typeof vi.fn>
  reload?: ReturnType<typeof vi.fn>
  getURL?: () => string

  get value(): string {
    return this._value
  }

  set value(val: string) {
    this._value = String(val)
  }

  setNativeValue(val: string): void {
    this._value = String(val)
  }

  constructor(
    tagName: string,
    ownerDocument: FakeDocument,
    namespaceURI = 'http://www.w3.org/1999/xhtml'
  ) {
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
          return this.attributes.get(attr) as string
        },
        set: (_t, prop: string, val: string) => {
          const attr = `data-${prop.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`)}`
          this.attributes.set(attr, String(val))
          return true
        }
      }
    )
    if (tagName.toLowerCase() === 'input') {
      this.type = 'text'
    }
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

  setAttribute(name: string, value: string): void {
    const key = name.toLowerCase()
    this.attributes.set(key, String(value))
    if (key === 'disabled') this.disabled = true
    if (key === 'value') this.value = String(value)
    if (key === 'type') this.type = String(value)
    if (key === 'checked') this.checked = value !== 'false'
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
    if (key === 'checked') this.checked = false
  }

  hasAttribute(name: string): boolean {
    return this.attributes.has(name.toLowerCase())
  }

  click(): void {
    if (this.disabled) return
    const isCheckbox =
      this.tagName === 'INPUT' && (this.type || this.getAttribute('type') || '').toLowerCase() === 'checkbox'
    if (isCheckbox) {
      this.checked = !this.checked
    }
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
  const trimmed = selector.trim()
  const attrEq = trimmed.match(/^\[([a-zA-Z0-9_-]+)="([^"]+)"\]$/)
  if (attrEq) {
    return el.getAttribute(attrEq[1]!) === attrEq[2]
  }
  const attrOnly = trimmed.match(/^\[([a-zA-Z0-9_-]+)\]$/)
  if (attrOnly) {
    return el.hasAttribute(attrOnly[1]!)
  }
  // Support compound selector like `button.dshb-row:not(.dshb-navtile)` or `.dshb-mono`
  let rest = trimmed
  const notClasses: string[] = []
  rest = rest.replace(/:not\(\.([a-zA-Z0-9_-]+)\)/g, (_m, cls: string) => {
    notClasses.push(cls)
    return ''
  })
  const parts = rest.split('.')
  const tagPart = parts[0] ?? ''
  const reqClasses = parts.slice(1).filter(Boolean)
  if (tagPart && el.tagName !== tagPart.toUpperCase()) {
    return false
  }
  const elClasses = el.className.split(/\s+/).filter(Boolean)
  for (const cls of reqClasses) {
    if (!elClasses.includes(cls)) return false
  }
  for (const cls of notClasses) {
    if (elClasses.includes(cls)) return false
  }
  return Boolean(tagPart || reqClasses.length > 0 || notClasses.length > 0)
}

class FakeDocument extends FakeNode {
  readonly body: FakeElement
  readonly documentElement: FakeElement
  readonly defaultView: FakeWindow
  activeElement: FakeElement | null = null
  visibilityState: 'visible' | 'hidden' = 'visible'
  oninput: ((ev: FakeEvent) => void) | null = null
  onchange: ((ev: FakeEvent) => void) | null = null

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
    return new FakeElement(tagName, this)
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

function makeSlotStatus(
  platform: PlatformId,
  accountId: string,
  overrides: Partial<ChannelSessionStatus> = {}
): ChannelSessionStatus {
  return {
    platform,
    slotId: accountId,
    slotKey: `${platform}:${accountId}`,
    accountLabel: accountId === 'default' ? '主账号' : accountId,
    partition:
      accountId === 'default'
        ? `persist:dsh-recruit-${platform}`
        : `persist:dsh-recruit-${platform}-${accountId}`,
    isDefault: accountId === 'default',
    state: 'human_gui',
    accountName: accountId === 'default' ? '陈帆' : null,
    accountId: null,
    companyName: '国仪量子',
    quotaSummary: null,
    interventionReason: null,
    interventionCode: null,
    aiStartedAt: null,
    lastSyncedAt: new Date().toISOString(),
    officialViewLocked: false,
    protocolAllowed: true,
    sessionTurnActive: false,
    updatedAt: new Date().toISOString(),
    ...overrides
  }
}

function makeSlotView(
  platform: PlatformId,
  accountId: string,
  overrides: Partial<ChannelAccountSlotStatusView> = {}
): ChannelAccountSlotStatusView {
  const status = overrides.status ?? makeSlotStatus(platform, accountId)
  return {
    platform,
    accountId,
    slotKey: `${platform}:${accountId}`,
    label: accountId === 'default' ? '主账号' : accountId,
    isDefault: accountId === 'default',
    createdAt: new Date().toISOString(),
    partition: status.partition,
    state: status.state,
    accountName: status.accountName,
    remoteAccountId: status.accountId,
    companyName: status.companyName,
    isAiRunning: false,
    hasHold: status.state === 'intervention_required',
    bot: null,
    status,
    ...overrides
  }
}

function createMockApiClient(
  initialSlots: ChannelAccountSlotStatusView[],
  overrides: Partial<RecruitingApiClient> = {}
): {
  apiClient: RecruitingApiClient
  setSlots: (next: ChannelAccountSlotStatusView[]) => void
} {
  let slots = [...initialSlots]
  const setSlots = (next: ChannelAccountSlotStatusView[]) => {
    slots = [...next]
  }

  const apiClient = {
    getHealth: vi.fn(async () => ({ ok: true }) as never),
    getChannels: vi.fn(async () => ({
      channels: [
        {
          platform: 'boss' as const,
          label: 'BOSS直聘',
          shortLabel: 'BOSS',
          partition: 'persist:dsh-recruit-boss',
          allowedDomains: ['zhipin.com'],
          availability: 'enabled' as const,
          homeUrl: 'https://www.zhipin.com/web/chat/recommend',
          loginUrl: 'https://www.zhipin.com/web/user/',
          description: 'BOSS'
        }
      ],
      statuses: slots.map((s) => s.status),
      disabledPlatforms: [],
      enabledPlatforms: ['boss', 'zhilian', 'liepin', '51job']
    })),
    listChannelAccounts: vi.fn(async () => ({
      byPlatform: {
        boss: slots,
        zhilian: [],
        liepin: [],
        '51job': []
      },
      slots
    })),
    createChannelAccount: vi.fn(async (platform: PlatformId, payload?: { label?: string; autoCreateBot?: boolean }) => {
      const nextId = `slot-${slots.length + 1}`
      const created = makeSlotView(platform, nextId, {
        label: payload?.label || `副号${slots.length + 1}`,
        accountName: payload?.label || null,
        bot: payload?.autoCreateBot
          ? {
              botId: `bot-${nextId}`,
              handle: `${platform}-limin`,
              name: `BOSS·${payload?.label || `副号${slots.length + 1}`}`,
              status: 'bound',
              customNameLocked: false,
              scopeMode: 'strict'
            }
          : null
      })
      slots = [...slots, created]
      return created
    }),
    updateChannelAccount: vi.fn(async (_platform: PlatformId, accountId: string, payload: { label?: string }) => {
      slots = slots.map((s) =>
        s.accountId === accountId ? { ...s, label: payload.label ?? s.label } : s
      )
      return slots.find((s) => s.accountId === accountId)!
    }),
    deleteChannelAccount: vi.fn(
      async (_platform: PlatformId, accountId: string) => {
        const removed = slots.find((s) => s.accountId === accountId)!
        slots = slots.filter((s) => s.accountId !== accountId)
        return {
          removed: {
            platform: 'boss' as const,
            accountId,
            slotKey: `boss:${accountId}` as const,
            label: removed.label,
            isDefault: false,
            createdAt: removed.createdAt,
            partition: removed.partition,
            workspaceDir: '',
            sessionPath: ''
          },
          partition: removed.partition,
          remainingCount: slots.length
        }
      }
    ),
    provisionChannelAccountBot: vi.fn(async (platform: PlatformId, accountId: string) => {
      const target = slots.find((s) => s.accountId === accountId)!
      const bot = {
        botId: `bot-${accountId}`,
        handle: `${platform}-${accountId === 'slot-2' ? 'limin' : 'wangqiang'}`,
        name: `BOSS·${target.accountName || target.label}`,
        status: 'bound' as const,
        customNameLocked: false,
        scopeMode: 'strict' as const
      }
      slots = slots.map((s) => (s.accountId === accountId ? { ...s, bot } : s))
      return { action: 'created' as const, bot }
    }),
    provisionAllChannelAccountBots: vi.fn(async (platform: PlatformId) => {
      const created: Array<{
        slotKey: `boss:${string}`
        bot: NonNullable<ChannelAccountSlotStatusView['bot']>
      }> = []
      slots = slots.map((s) => {
        if (s.accountId === 'default' || s.bot?.status === 'bound') return s
        const bot = {
          botId: `bot-${s.accountId}`,
          handle: `${platform}-${s.accountId}`,
          name: `BOSS·${s.accountName || s.label}`,
          status: 'bound' as const,
          customNameLocked: false,
          scopeMode: 'strict' as const
        }
        created.push({ slotKey: s.slotKey as `boss:${string}`, bot })
        return { ...s, bot }
      })
      return { ok: true, platform, created, restored: [], existing: [], failed: [], slots }
    }),
    syncChannelSnapshot: vi.fn(async () => makeSlotStatus('boss', 'default')),
    switchChannelMode: vi.fn(async () => makeSlotStatus('boss', 'default')),
    ...overrides
  } as unknown as RecruitingApiClient

  return { apiClient, setSlots }
}

async function flushUi(rounds = 4): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await act(async () => {
      await Promise.resolve()
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
  }
}

async function setInputValue(input: FakeElement, nextValue: string): Promise<void> {
  await act(async () => {
    input.setNativeValue(nextValue)
    input.dispatchEvent(new FakeEvent('input', { bubbles: true, cancelable: true }))
    input.dispatchEvent(new FakeEvent('change', { bubbles: true, cancelable: true }))
  })
}

async function clickEl(el: FakeElement): Promise<void> {
  await act(async () => {
    el.click()
  })
}

describe('Item #380 M2 Desktop UI (1:1 Gemini Spec + Zero-Patch Click-to-Chat)', () => {
  let win: FakeWindow
  let container: FakeElement
  let root: Root | null = null
  let prevGlobals: Record<string, unknown>

  beforeEach(() => {
    win = new FakeWindow()
    container = win.document.createElement('div')
    win.document.body.appendChild(container)
    prevGlobals = {
      window: globalThis.window,
      document: globalThis.document,
      Node: globalThis.Node,
      Element: globalThis.Element,
      HTMLElement: globalThis.HTMLElement,
      HTMLIFrameElement: globalThis.HTMLIFrameElement,
      Event: globalThis.Event,
      localStorage: globalThis.localStorage,
      IS_REACT_ACT_ENVIRONMENT: (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT
    }
    Object.assign(globalThis, {
      window: win,
      document: win.document,
      Node: FakeNode,
      Element: FakeElement,
      HTMLElement: FakeElement,
      HTMLIFrameElement: win.HTMLIFrameElement,
      Event: FakeEvent,
      localStorage: win.localStorage,
      IS_REACT_ACT_ENVIRONMENT: true
    })
  })

  afterAll(() => {
    if (!hoistedDocBootstrap.hadWindow) {
      delete (globalThis as Record<string, unknown>).window
    } else {
      ;(globalThis as Record<string, unknown>).window = hoistedDocBootstrap.prevWindow
    }
    if (!hoistedDocBootstrap.hadDocument) {
      delete (globalThis as Record<string, unknown>).document
    } else {
      ;(globalThis as Record<string, unknown>).document = hoistedDocBootstrap.prevDocument
    }
  })

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root?.unmount()
      })
      root = null
    }
    Object.assign(globalThis, prevGlobals)
  })

  const byTestId = (id: string): FakeElement | null =>
    win.document.querySelector(`[data-testid="${id}"]`)

  const mustTestId = (id: string): FakeElement => {
    const el = byTestId(id)
    if (!el) throw new Error(`Expected element with data-testid="${id}" to exist`)
    return el
  }

  async function mountTab(props: {
    apiClient: RecruitingApiClient
    onOpenBotChat?: (handle: string, prefillText?: string) => void
  }): Promise<void> {
    root = createRoot(container as unknown as Element)
    await act(async () => {
      root!.render(
        createElement(ChannelBrowserTab, {
          apiClient: props.apiClient,
          singlePlatform: 'boss',
          onOpenBotChat: props.onOpenBotChat
        })
      )
    })
    await flushUi()
  }

  it('E-380-09a: single-account mode has zero noise (no batch button / no redundant count) while keeping @boss jump chip', async () => {
    const primary = makeSlotView('boss', 'default', {
      accountName: '陈帆',
      bot: {
        botId: 'bot-boss',
        handle: 'boss',
        name: 'BOSS直聘寻聘专员',
        status: 'bound',
        customNameLocked: false,
        scopeMode: 'primary_compat'
      }
    })
    const { apiClient } = createMockApiClient([primary])
    const onOpenBotChat = vi.fn()

    await mountTab({ apiClient, onOpenBotChat })

    expect(mustTestId('channel-account-pill-boss:default')).toBeTruthy()
    // Zero noise in single-account mode
    expect(byTestId('provision-all-secondary-bots-btn')).toBeNull()
    expect(byTestId('boss-account-count-meta')).toBeNull()

    // Clicking @boss jump chip invokes onOpenBotChat('boss')
    await clickEl(mustTestId('channel-account-bot-jump-boss:default'))
    expect(onOpenBotChat).toHaveBeenCalledWith('boss')
  })

  it('E-380-09b: anchored + 添加账号 popover defaults to autoCreateBot=true with live preview and switches CTA when unchecked', async () => {
    const primary = makeSlotView('boss', 'default', { accountName: '陈帆' })
    const { apiClient } = createMockApiClient([primary])

    await mountTab({ apiClient })

    await clickEl(mustTestId('boss-add-account-btn'))
    const popover = mustTestId('boss-add-account-popover')
    expect(popover.style.position).toBe('absolute')

    const checkbox = mustTestId('add-account-auto-create-bot-checkbox')
    expect(checkbox.checked).toBe(true)

    const input = mustTestId('boss-new-account-input')
    await setInputValue(input, '李敏')
    expect(mustTestId('add-account-bot-preview').textContent).toContain('BOSS·李敏 (@boss-limin)')
    expect(mustTestId('boss-confirm-add-account-btn').textContent).toContain('创建账号并生成 Bot')

    // Unchecking toggles CTA to 仅创建账号 & hides preview
    await clickEl(checkbox)
    expect(checkbox.checked).toBe(false)
    expect(byTestId('add-account-bot-preview')).toBeNull()
    expect(mustTestId('boss-confirm-add-account-btn').textContent).toBe('仅创建账号')

    // Re-check and submit -> sends autoCreateBot: true
    await clickEl(checkbox)
    expect(checkbox.checked).toBe(true)
    await clickEl(mustTestId('boss-confirm-add-account-btn'))
    await flushUi()

    expect(apiClient.createChannelAccount).toHaveBeenCalledWith('boss', {
      label: '李敏',
      autoCreateBot: true
    })
  })

  it('E-380-09c: single + batch provision transforms unbound secondary pills into @handle jump chips and hides batch button at 0 unbound', async () => {
    const primary = makeSlotView('boss', 'default', {
      accountName: '陈帆',
      bot: {
        botId: 'bot-boss',
        handle: 'boss',
        name: 'BOSS·陈帆',
        status: 'bound',
        customNameLocked: false,
        scopeMode: 'primary_compat'
      }
    })
    const slot2 = makeSlotView('boss', 'slot-2', { label: '李敏', accountName: '李敏', bot: null })
    const slot3 = makeSlotView('boss', 'slot-3', { label: '王强', accountName: '王强', bot: null })
    const { apiClient } = createMockApiClient([primary, slot2, slot3])
    const onOpenBotChat = vi.fn()

    await mountTab({ apiClient, onOpenBotChat })

    expect(mustTestId('provision-all-secondary-bots-btn').textContent).toContain('(2)')

    // Single provision on slot-2
    await clickEl(mustTestId('channel-account-create-bot-btn-boss:slot-2'))
    await flushUi()
    expect(mustTestId('channel-account-bot-jump-boss:slot-2').textContent).toContain('@boss-limin')
    expect(mustTestId('provision-all-secondary-bots-btn').textContent).toContain('(1)')

    // Click @boss-limin jump chip -> opens that bot's chat directly
    await clickEl(mustTestId('channel-account-bot-jump-boss:slot-2'))
    expect(onOpenBotChat).toHaveBeenCalledWith('boss-limin')

    // Batch provision remaining unbound slot-3 -> batch button disappears completely!
    await clickEl(mustTestId('provision-all-secondary-bots-btn'))
    await flushUi()
    expect(byTestId('provision-all-secondary-bots-btn')).toBeNull()
  })

  it('E-380-09d: remove confirm defaults to soft-park and upgrades CTA + sends botAction=delete when hard-delete checkbox is checked', async () => {
    const primary = makeSlotView('boss', 'default', { accountName: '陈帆' })
    const slot2 = makeSlotView('boss', 'slot-2', {
      label: '李敏',
      accountName: '李敏',
      bot: {
        botId: 'bot-limin',
        handle: 'boss-limin',
        name: 'BOSS·李敏',
        status: 'bound',
        customNameLocked: false,
        scopeMode: 'strict'
      }
    })
    const slot3 = makeSlotView('boss', 'slot-3', {
      label: '王强',
      accountName: '王强',
      bot: {
        botId: 'bot-wangqiang',
        handle: 'boss-wangqiang',
        name: 'BOSS·王强',
        status: 'bound',
        customNameLocked: false,
        scopeMode: 'strict'
      }
    })
    const { apiClient } = createMockApiClient([primary, slot2, slot3])

    await mountTab({ apiClient })

    // 1. Default soft-park flow on slot-3
    await clickEl(mustTestId('channel-account-pill-boss:slot-3'))
    await clickEl(mustTestId('remove-account-btn-boss:slot-3'))
    const modal1 = mustTestId('remove-account-confirm-modal')
    expect(modal1.textContent).toContain('默认归档停放')
    expect(mustTestId('confirm-remove-account-btn').textContent).toContain('确认移除并软停放 Bot')
    await clickEl(mustTestId('confirm-remove-account-btn'))
    await flushUi()
    expect(apiClient.deleteChannelAccount).toHaveBeenCalledWith('boss', 'slot-3', {
      botAction: 'park'
    })

    // 2. Hard-delete flow on slot-2 (non-default checkbox upgrades CTA, switches line 1 copy, uses high-contrast #dc2626 & sends botAction=delete)
    await clickEl(mustTestId('channel-account-pill-boss:slot-2'))
    await clickEl(mustTestId('remove-account-btn-boss:slot-2'))
    const confirmBtn = mustTestId('confirm-remove-account-btn')
    expect(confirmBtn.className).toContain('bg-[#dc2626]')
    expect(confirmBtn.className).toContain('hover:bg-[#b91c1c]')
    const hardDeleteBox = mustTestId('remove-account-hard-delete-bot-checkbox')
    expect(hardDeleteBox.checked).toBe(false)
    await clickEl(hardDeleteBox)
    expect(hardDeleteBox.checked).toBe(true)
    const modal2Text = mustTestId('remove-account-confirm-modal').textContent
    expect(modal2Text).toContain('将被永久删除 Bot 定义（从 bots.json 移除且句柄不复用，仍保留校准台历史简历）')
    expect(modal2Text).not.toContain('将默认归档停放')
    expect(mustTestId('confirm-remove-account-btn').textContent).toContain('确认移除并彻底删除 Bot')

    await clickEl(mustTestId('confirm-remove-account-btn'))
    await flushUi()
    expect(apiClient.deleteChannelAccount).toHaveBeenCalledWith('boss', 'slot-2', {
      botAction: 'delete'
    })
  })

  it('E-380-09e: provision error shows retry banner without corrupting slot, 5-slot cap disables add button, and paused_risk states sibling isolation', async () => {
    const slots = [
      makeSlotView('boss', 'default', {
        accountName: '陈帆',
        status: makeSlotStatus('boss', 'default', {
          state: 'intervention_required',
          interventionCode: 'BOSS_RISK_BLOCKED',
          interventionReason: '触发滑块验证'
        }),
        bot: {
          botId: 'bot-boss',
          handle: 'boss',
          name: 'BOSS·陈帆',
          status: 'bound',
          customNameLocked: false,
          scopeMode: 'primary_compat'
        }
      }),
      makeSlotView('boss', 'slot-2', { label: '李敏', accountName: '李敏', bot: null }),
      makeSlotView('boss', 'slot-3', { label: '王强', accountName: '王强', bot: null }),
      makeSlotView('boss', 'slot-4', { label: '赵敏', accountName: '赵敏', bot: null }),
      makeSlotView('boss', 'slot-5', { label: '孙磊', accountName: '孙磊', bot: null })
    ]

    let attempt = 0
    const { apiClient, setSlots } = createMockApiClient(slots, {
      provisionChannelAccountBot: vi.fn(async (_platform: PlatformId, accountId: string) => {
        attempt += 1
        if (attempt === 1) {
          throw new Error('Loopback 保存超时（账号登录态未受影响，请重试）')
        }
        const bot = {
          botId: `bot-${accountId}`,
          handle: 'boss-limin',
          name: 'BOSS·李敏',
          status: 'bound' as const,
          customNameLocked: false,
          scopeMode: 'strict' as const
        }
        setSlots(slots.map((s) => (s.accountId === accountId ? { ...s, bot } : s)))
        return { action: 'created' as const, bot }
      })
    })

    await mountTab({ apiClient })

    // 5-slot cap disables + 添加账号
    const addBtn = mustTestId('boss-add-account-btn')
    expect(addBtn.disabled).toBe(true)
    expect(mustTestId('boss-account-count-meta').textContent).toContain('5/5 账号（已达上限）')

    // Risk intervention banner on boss:default explicitly states sibling bots are unaffected
    expect(win.document.body.textContent).toContain('同平台兄弟专属 Bot 保持独立并行运行、不受连坐')

    // First click fails -> shows error banner & retry button (deduplicating login-state suffix + high-contrast hover); second click succeeds!
    await clickEl(mustTestId('channel-account-create-bot-btn-boss:slot-2'))
    await flushUi()
    const errorBannerText = mustTestId('bot-provision-error-banner').textContent
    expect(errorBannerText).toContain('Loopback 保存超时')
    expect(errorBannerText).not.toContain('已有账号登录态不受影响')
    expect(mustTestId('channel-account-create-bot-btn-boss:slot-2').className).toContain(
      'hover:bg-[#dc2626]'
    )

    await clickEl(mustTestId('bot-provision-error-retry-btn'))
    await flushUi()
    expect(mustTestId('channel-account-bot-jump-boss:slot-2').textContent).toContain('@boss-limin')
    expect(byTestId('bot-provision-error-banner')).toBeNull()
  })

  it('E-380-09f: findBotRowByHandle matches exact handle without substring collision (@boss vs @boss-limin)', () => {
    const rail = win.document.createElement('div')
    const makeRow = (id: string, name: string, handle: string) => {
      const btn = win.document.createElement('button')
      btn.className = 'dshb-row'
      btn.setAttribute('data-id', id)
      const nameSpan = win.document.createElement('span')
      nameSpan.textContent = name
      const monoSpan = win.document.createElement('span')
      monoSpan.className = 'dshb-mono'
      monoSpan.textContent = handle
      btn.appendChild(nameSpan)
      btn.appendChild(monoSpan)
      return btn
    }
    rail.appendChild(makeRow('b1', '招聘总控', '@zp'))
    rail.appendChild(makeRow('b2', 'BOSS·李敏', '@boss-limin'))
    rail.appendChild(makeRow('b3', 'BOSS·陈帆', '@boss'))

    const bossBtn = findBotRowByHandle(rail as unknown as ParentNode, 'boss')
    expect(bossBtn?.getAttribute('data-id')).toBe('b3')

    const liminBtn = findBotRowByHandle(rail as unknown as ParentNode, '@boss-limin')
    expect(liminBtn?.getAttribute('data-id')).toBe('b2')

    expect(findBotRowByHandle(rail as unknown as ParentNode, 'boss-nonexistent')).toBeNull()
  })
})

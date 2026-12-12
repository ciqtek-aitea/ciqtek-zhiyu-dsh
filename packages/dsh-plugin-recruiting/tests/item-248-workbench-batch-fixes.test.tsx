import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ReviewWorkbench } from '../src/client/components/ReviewWorkbench.js'
import { CaptureBatchStore } from '../src/host/services/capture-batch-store.js'
import { ConfigStore } from '../src/host/services/config-store.js'
import { TalentPoolStore } from '../src/host/services/talent-pool-store.js'
import type { CaptureBatchView, ReviewCandidate } from '../src/shared/types.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const tempDirs: string[] = []

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-item248-'))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (tempDirs.length) {
    const dir = tempDirs.pop()!
    await fs.rm(dir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// Minimal in-memory DOM shim for React 19 `createRoot` under Vitest node env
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
  disabled = false
  tabIndex = 0
  value = ''
  checked = false
  selected = false
  defaultSelected = false
  multiple = false
  scrollTop = 0

  get options(): FakeElement[] {
    return this.querySelectorAll('option')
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

  focus(): void {
    if (this.ownerDocument) {
      this.ownerDocument.activeElement = this
    }
  }

  scrollIntoView(): void {
    // no-op in test shim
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
    return el.getAttribute(attrEq[1]!) === attrEq[2]
  }
  const classMatch = selector.match(/^\.([a-zA-Z0-9_-]+)$/)
  if (classMatch) {
    return el.className.split(/\s+/).includes(classMatch[1]!)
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

  matchMedia(): { matches: boolean; addEventListener: () => void; removeEventListener: () => void } {
    return { matches: false, addEventListener: () => undefined, removeEventListener: () => undefined }
  }

  requestAnimationFrame(cb: () => void): number {
    cb()
    return 1
  }

  cancelAnimationFrame(): void {
    // no-op
  }

  setTimeout = globalThis.setTimeout.bind(globalThis)
  clearTimeout = globalThis.clearTimeout.bind(globalThis)
  setInterval = globalThis.setInterval.bind(globalThis)
  clearInterval = globalThis.clearInterval.bind(globalThis)
}

function installFakeDom(): { win: FakeWindow; container: FakeElement; teardown: () => void } {
  const win = new FakeWindow()
  const container = win.document.createElement('div')
  win.document.body.appendChild(container)
  const prev = {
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
  return {
    win,
    container,
    teardown: () => {
      Object.assign(globalThis, prev)
    }
  }
}

function makeCandidate(overrides: Partial<ReviewCandidate> & { uid: string; name: string }): ReviewCandidate {
  const { uid, name, ...rest } = overrides
  return {
    uid,
    name,
    platform: 'zhilian',
    decision: 'recommend',
    aiDecision: 'recommend',
    score: 86,
    summary: `${name} 背景匹配`,
    evidence: [{ claim: '相关经验', sourceQuote: `${name} 核心研发经历` }],
    gaps: [],
    draftReason: `${name} 推荐`,
    attachment: {
      kind: 'original_attachment',
      verified: true,
      localPath: `/tmp/${uid}.pdf`,
      sha256: createHash('sha256').update(uid).digest('hex'),
      filename: `${name}.pdf`
    },
    pushState: { status: 'not_pushed', requestId: null, batchId: null },
    roundId: 'round-248',
    jobTitle: '光学工程师',
    sourcingChannel: 'recommend',
    ...rest
  }
}

// ---------------------------------------------------------------------------
// Bug A: CaptureBatchStore unique batchId allocation + non-destructive self-heal
// ---------------------------------------------------------------------------

describe('Item #248 Bug A: CaptureBatchStore unique batchId allocation and disk self-heal', () => {
  it('allocates distinct batchIds when same-turn multi-job captures share an active live batch', async () => {
    const rootDir = await makeTempDir()
    const configStore = new ConfigStore({ hrWorkspace: rootDir })
    const talentPoolStore = new TalentPoolStore({ rootDir, configStore })
    const batchStore = new CaptureBatchStore({ rootDir, talentPoolStore, configStore })

    const sessionId = 'ticket-item248-multi-job'

    const liveHandle = batchStore.beginSourcingActivity({
      platform: 'zhilian',
      sessionId,
      jobTitle: '光学工程师',
      activityStage: 'fetching_resume',
      activityLabel: '正在抓取智联简历'
    })

    const b1 = await batchStore.recordResumeCapture({
      platform: 'zhilian',
      uid: 'zl-cand-1',
      capturedAt: '2026-12-12T10:00:00.000Z',
      jobTitle: '光学工程师',
      roundId: 'round-opt-248',
      sessionId,
      sourcingChannel: 'recommend',
      hasArchivedOriginalResume: true,
      attachmentVerified: true
    })

    // Same ticket session, same platform, DIFFERENT jobTitle while activeLive still points at b1.batchId
    const b2 = await batchStore.recordResumeCapture({
      platform: 'zhilian',
      uid: 'zl-cand-2',
      capturedAt: '2026-12-12T10:01:00.000Z',
      jobTitle: '机械工程师',
      roundId: 'round-mech-248',
      sessionId,
      sourcingChannel: 'recommend',
      hasArchivedOriginalResume: true,
      attachmentVerified: true
    })

    // Also verify recordReviewBatch with a 3rd distinct round/job while activeLive is active
    const b3 = await batchStore.recordReviewBatch({
      platform: 'zhilian',
      jobKey: 'zhilian:job-algo',
      jobTitle: '算法工程师',
      roundId: 'round-algo-248',
      capturedAt: '2026-12-12T10:02:00.000Z',
      sessionId,
      candidates: [
        makeCandidate({
          uid: 'zl-cand-3',
          name: '赵算法',
          jobTitle: '算法工程师',
          roundId: 'round-algo-248'
        })
      ]
    })

    liveHandle.finishIfEphemeral()

    expect(b1.batchId).toBeTruthy()
    expect(b2.batchId).toBeTruthy()
    expect(b3.batchId).toBeTruthy()
    expect(new Set([b1.batchId, b2.batchId, b3.batchId]).size).toBe(3)

    const indexOnDisk = JSON.parse(await fs.readFile(batchStore.getIndexPath(), 'utf8')) as {
      batches: Array<{ batchId: string; jobTitle: string | null; members: Array<{ uid: string }> }>
    }
    expect(indexOnDisk.batches).toHaveLength(3)
    expect(new Set(indexOnDisk.batches.map((b) => b.batchId)).size).toBe(3)
    expect(indexOnDisk.batches.map((b) => b.jobTitle)).toEqual([
      '光学工程师',
      '机械工程师',
      '算法工程师'
    ])

    const listed = await batchStore.listCaptureBatches()
    expect(listed.batches).toHaveLength(3)
    expect(new Set(listed.batches.map((b) => b.batchId)).size).toBe(3)
  })

  it('non-destructively self-heals pre-corrupted index.json with duplicate batchIds and persists repaired file', async () => {
    const rootDir = await makeTempDir()
    const configStore = new ConfigStore({ hrWorkspace: rootDir })
    const talentPoolStore = new TalentPoolStore({ rootDir, configStore })
    const batchStore = new CaptureBatchStore({ rootDir, talentPoolStore, configStore })

    const duplicateBatchId = 'batch_zhilian_1796886996321_fd39f72b'
    const corruptedIndex = {
      schemaVersion: 1,
      updatedAt: '2026-12-12T08:00:00.000Z',
      batches: [
        {
          batchId: duplicateBatchId,
          platform: 'zhilian',
          accountId: 'acc-1',
          accountLabel: '主账号',
          jobKey: 'zhilian:opt',
          jobTitle: '光学工程师',
          roundId: 'round-opt',
          sessionId: 'sess-corrupt',
          turnId: 'turn-corrupt',
          source: 'ai_turn',
          createdAt: '2026-12-12T07:00:00.000Z',
          updatedAt: '2026-12-12T07:10:00.000Z',
          members: [
            {
              uid: 'dup-cand-a1',
              capturedAt: '2026-12-12T07:05:00.000Z',
              roundId: 'round-opt',
              jobKey: 'zhilian:opt',
              jobTitle: '光学工程师',
              decision: 'recommend',
              score: 90,
              summary: '光学候选人A1',
              evidence: [{ claim: '光学设计', sourceQuote: '光学设计5年' }],
              gaps: [],
              draftReason: '推荐',
              sourcingChannel: 'recommend',
              hasArchivedOriginalResume: true,
              attachmentVerified: true
            },
            {
              uid: 'dup-cand-a2',
              capturedAt: '2026-12-12T07:08:00.000Z',
              roundId: 'round-opt',
              jobKey: 'zhilian:opt',
              jobTitle: '光学工程师',
              decision: 'review',
              score: 76,
              summary: '光学候选人A2',
              evidence: [],
              gaps: [],
              draftReason: '待定',
              sourcingChannel: 'recommend',
              hasArchivedOriginalResume: true,
              attachmentVerified: false
            }
          ]
        },
        {
          batchId: duplicateBatchId,
          platform: 'zhilian',
          accountId: 'acc-2',
          accountLabel: '副账号',
          jobKey: 'zhilian:mech',
          jobTitle: '机械结构工程师',
          roundId: 'round-mech',
          sessionId: 'sess-corrupt',
          turnId: 'turn-corrupt',
          source: 'ai_turn',
          createdAt: '2026-12-12T07:20:00.000Z',
          updatedAt: '2026-12-12T07:30:00.000Z',
          members: [
            {
              uid: 'dup-cand-b1',
              capturedAt: '2026-12-12T07:22:00.000Z',
              roundId: 'round-mech',
              jobKey: 'zhilian:mech',
              jobTitle: '机械结构工程师',
              decision: 'recommend',
              score: 88,
              summary: '机械候选人B1',
              evidence: [{ claim: '结构设计', sourceQuote: '精密结构件设计' }],
              gaps: [],
              draftReason: '推荐',
              sourcingChannel: 'im',
              hasArchivedOriginalResume: true,
              attachmentVerified: true
            },
            {
              uid: 'dup-cand-b2',
              capturedAt: '2026-12-12T07:25:00.000Z',
              roundId: 'round-mech',
              jobKey: 'zhilian:mech',
              jobTitle: '机械结构工程师',
              decision: 'review',
              score: 74,
              summary: '机械候选人B2',
              evidence: [],
              gaps: [],
              draftReason: '待定',
              sourcingChannel: 'im',
              hasArchivedOriginalResume: true,
              attachmentVerified: true
            }
          ]
        }
      ]
    }

    await fs.mkdir(path.dirname(batchStore.getIndexPath()), { recursive: true })
    await fs.writeFile(batchStore.getIndexPath(), JSON.stringify(corruptedIndex, null, 2), 'utf8')

    const listed = await batchStore.listCaptureBatches()
    expect(listed.batches).toHaveLength(2)
    expect(new Set(listed.batches.map((b) => b.batchId)).size).toBe(2)

    const byJob = new Map(listed.batches.map((b) => [b.jobTitle, b]))
    const optBatch = byJob.get('光学工程师')
    const mechBatch = byJob.get('机械结构工程师')
    expect(optBatch?.batchId).toBe(duplicateBatchId)
    expect(optBatch?.accountId).toBe('acc-1')
    expect(optBatch?.candidates.map((c) => c.uid).sort()).toEqual(['dup-cand-a1', 'dup-cand-a2'])

    expect(mechBatch?.batchId).toBe(`${duplicateBatchId}__dup_2`)
    expect(mechBatch?.accountId).toBe('acc-2')
    expect(mechBatch?.candidates.map((c) => c.uid).sort()).toEqual(['dup-cand-b1', 'dup-cand-b2'])

    // Verify repaired index.json was atomically persisted back to disk
    const persisted = JSON.parse(await fs.readFile(batchStore.getIndexPath(), 'utf8')) as {
      batches: Array<{ batchId: string; jobTitle: string | null; members: Array<{ uid: string }> }>
    }
    expect(persisted.batches).toHaveLength(2)
    expect(persisted.batches.map((b) => b.batchId)).toEqual([
      duplicateBatchId,
      `${duplicateBatchId}__dup_2`
    ])
    expect(persisted.batches.flatMap((b) => b.members.map((m) => m.uid)).sort()).toEqual([
      'dup-cand-a1',
      'dup-cand-a2',
      'dup-cand-b1',
      'dup-cand-b2'
    ])
  })
})

// ---------------------------------------------------------------------------
// Bug B: ReviewWorkbench batch collapse/expand under NO filters & active filters
// ---------------------------------------------------------------------------

describe('Item #248 Bug B: ReviewWorkbench batch collapse works on 1st click with and without filters', () => {
  const buildFixtures = () => {
    const c3 = makeCandidate({
      uid: 'cand-3',
      name: '张智联',
      platform: 'zhilian',
      jobTitle: '光学工程师',
      attachment: {
        kind: 'original_attachment',
        verified: true,
        localPath: '/tmp/c3.pdf',
        sha256: 'sha3',
        filename: '张智联.pdf'
      }
    })
    const c2 = makeCandidate({
      uid: 'cand-2',
      name: '李猎聘',
      platform: 'liepin',
      jobTitle: '射频工程师',
      attachment: {
        kind: 'none',
        verified: false,
        localPath: null,
        sha256: null,
        filename: null
      }
    })
    const c1 = makeCandidate({
      uid: 'cand-1',
      name: '王旧批',
      platform: 'zhilian',
      jobTitle: '光学工程师',
      attachment: {
        kind: 'original_attachment',
        verified: true,
        localPath: '/tmp/c1.pdf',
        sha256: 'sha1',
        filename: '王旧批.pdf'
      },
      pushState: { status: 'succeeded', requestId: 'req-1', batchId: 'zy-1' }
    })

    const batches: CaptureBatchView[] = [
      {
        batchId: 'batch-3',
        batchNumber: 3,
        platform: 'zhilian',
        jobTitle: '光学工程师',
        roundId: 'round-3',
        source: 'ai_turn',
        createdAt: '2026-12-12T10:00:00.000Z',
        updatedAt: '2026-12-12T10:00:00.000Z',
        candidateCount: 1,
        isLatest: true,
        candidates: [c3]
      },
      {
        batchId: 'batch-2',
        batchNumber: 2,
        platform: 'liepin',
        jobTitle: '射频工程师',
        roundId: 'round-2',
        source: 'ai_turn',
        createdAt: '2026-12-12T09:00:00.000Z',
        updatedAt: '2026-12-12T09:00:00.000Z',
        candidateCount: 1,
        isLatest: false,
        candidates: [c2]
      },
      {
        batchId: 'batch-1',
        batchNumber: 1,
        platform: 'zhilian',
        jobTitle: '光学工程师',
        roundId: 'round-1',
        source: 'ai_turn',
        createdAt: '2026-12-12T08:00:00.000Z',
        updatedAt: '2026-12-12T08:00:00.000Z',
        candidateCount: 1,
        isLatest: false,
        candidates: [c1]
      }
    ]
    return { batches, candidates: [c3, c2, c1] }
  }

  const baseProps = (
    batches: CaptureBatchView[],
    candidates: ReviewCandidate[],
    extra: Partial<Parameters<typeof ReviewWorkbench>[0]> = {}
  ): Parameters<typeof ReviewWorkbench>[0] => ({
    candidates,
    batches,
    activeBatchScope: 'all',
    onChangeBatchScope: () => undefined,
    isDemoMode: false,
    loading: false,
    selectedUids: new Set(),
    onToggleSelect: () => undefined,
    onToggleSelectAllVisible: () => undefined,
    onClearSelection: () => undefined,
    inspectorOpen: false,
    activeCandidateUid: candidates[0]?.uid ?? null,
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
    onOpenZhiyuBatch: () => undefined,
    ...extra
  })

  it('toggles batch collapse/expand on 1st click with NO filters, preserving #N headers and 只看此批', async () => {
    const { container, teardown } = installFakeDom()
    const { batches, candidates } = buildFixtures()
    let root: Root | null = null
    try {
      await act(async () => {
        root = createRoot(container as unknown as Element)
        root.render(createElement(ReviewWorkbench, baseProps(batches, candidates)))
      })

      const group3 = container.querySelector('[data-testid="batch-group-3"]')!
      const group1 = container.querySelector('[data-testid="batch-group-1"]')!
      expect(group3).not.toBeNull()
      expect(group1).not.toBeNull()
      expect(group3.textContent).toContain('#3')
      expect(group3.textContent).toContain('只看此批')

      const toggle3 = group3.querySelector('.er-batch-header-toggle')!
      const toggle1 = group1.querySelector('.er-batch-header-toggle')!

      // Default: top 2 (#3, #2) expanded, #1 collapsed
      expect(toggle3.getAttribute('aria-expanded')).toBe('true')
      expect(group3.querySelectorAll('.er-cand-item')).toHaveLength(1)
      expect(toggle1.getAttribute('aria-expanded')).toBe('false')
      expect(group1.querySelectorAll('.er-cand-item')).toHaveLength(0)

      // 1st click on #3 -> collapses immediately
      await act(async () => {
        toggle3.click()
      })
      expect(toggle3.getAttribute('aria-expanded')).toBe('false')
      expect(group3.querySelectorAll('.er-cand-item')).toHaveLength(0)

      // 2nd click on #3 -> re-expands immediately
      await act(async () => {
        toggle3.click()
      })
      expect(toggle3.getAttribute('aria-expanded')).toBe('true')
      expect(group3.querySelectorAll('.er-cand-item')).toHaveLength(1)

      // 1st click on #1 -> expands immediately
      await act(async () => {
        toggle1.click()
      })
      expect(toggle1.getAttribute('aria-expanded')).toBe('true')
      expect(group1.querySelectorAll('.er-cand-item')).toHaveLength(1)
    } finally {
      if (root) {
        await act(async () => {
          root!.unmount()
        })
      }
      teardown()
    }
  })

  it('collapses on 1st click and re-expands on 2nd click under platform, onlyWithAttachment, searchQuery, and activeBatchScope filters, persists across SSE refresh, and resets when filter signature changes', async () => {
    const { container, teardown } = installFakeDom()
    const { batches, candidates } = buildFixtures()
    let root: Root | null = null
    try {
      // 1) Active platform='zhilian' filter (matches #3 and #1)
      await act(async () => {
        root = createRoot(container as unknown as Element)
        root.render(
          createElement(
            ReviewWorkbench,
            baseProps(batches, candidates, {
              initialFilters: { platform: 'zhilian' }
            })
          )
        )
      })

      const group1 = container.querySelector('[data-testid="batch-group-1"]')!
      const toggle1 = group1.querySelector('.er-batch-header-toggle')!
      // Filtered batches auto-expand by default (even #1 which is 3rd chronologically)
      expect(toggle1.getAttribute('aria-expanded')).toBe('true')
      expect(group1.querySelectorAll('.er-cand-item')).toHaveLength(1)

      // 1st click collapses #1 even while platform='zhilian' filter is active!
      await act(async () => {
        toggle1.click()
      })
      expect(toggle1.getAttribute('aria-expanded')).toBe('false')
      expect(group1.querySelectorAll('.er-cand-item')).toHaveLength(0)

      // SSE / data refresh (new array reference, same filters) MUST NOT reset manual collapse
      const refreshedBatches = batches.map((b) => ({
        ...b,
        candidates: b.candidates.map((c) => ({ ...c }))
      }))
      await act(async () => {
        root!.render(
          createElement(
            ReviewWorkbench,
            baseProps(refreshedBatches, candidates, {
              initialFilters: { platform: 'zhilian' }
            })
          )
        )
      })
      expect(
        container
          .querySelector('[data-testid="batch-group-1"]')!
          .querySelector('.er-batch-header-toggle')!
          .getAttribute('aria-expanded')
      ).toBe('false')

      // 2nd click re-expands #1
      await act(async () => {
        container
          .querySelector('[data-testid="batch-group-1"]')!
          .querySelector('.er-batch-header-toggle')!
          .click()
      })
      expect(
        container
          .querySelector('[data-testid="batch-group-1"]')!
          .querySelector('.er-batch-header-toggle')!
          .getAttribute('aria-expanded')
      ).toBe('true')
      expect(
        container.querySelector('[data-testid="batch-group-1"]')!.querySelectorAll('.er-cand-item')
      ).toHaveLength(1)

      // Collapse #1 again, then change activeBatchScope -> filter signature changes -> overrides reset!
      await act(async () => {
        container
          .querySelector('[data-testid="batch-group-1"]')!
          .querySelector('.er-batch-header-toggle')!
          .click()
      })
      expect(
        container
          .querySelector('[data-testid="batch-group-1"]')!
          .querySelector('.er-batch-header-toggle')!
          .getAttribute('aria-expanded')
      ).toBe('false')

      await act(async () => {
        root!.render(
          createElement(
            ReviewWorkbench,
            baseProps(refreshedBatches, candidates, {
              activeBatchScope: 'batch-1',
              initialFilters: { platform: 'zhilian' }
            })
          )
        )
      })
      // Changing effectiveBatchScope resets overrides so scoped batch auto-expands
      const scopedToggle = container
        .querySelector('[data-testid="batch-group-1"]')!
        .querySelector('.er-batch-header-toggle')!
      expect(scopedToggle.getAttribute('aria-expanded')).toBe('true')

      // And even under activeBatchScope='batch-1', 1st click collapses & 2nd click re-expands!
      await act(async () => {
        scopedToggle.click()
      })
      expect(scopedToggle.getAttribute('aria-expanded')).toBe('false')
      await act(async () => {
        scopedToggle.click()
      })
      expect(scopedToggle.getAttribute('aria-expanded')).toBe('true')

      // 2) Test onlyWithAttachment=true + searchQuery filters in fresh mounts
      await act(async () => {
        root!.unmount()
      })
      await act(async () => {
        root = createRoot(container as unknown as Element)
        root.render(
          createElement(
            ReviewWorkbench,
            baseProps(batches, candidates, {
              initialFilters: { onlyWithAttachment: true, searchQuery: '王旧批' }
            })
          )
        )
      })
      const searchedGroup1 = container.querySelector('[data-testid="batch-group-1"]')!
      const searchedToggle1 = searchedGroup1.querySelector('.er-batch-header-toggle')!
      expect(searchedToggle1.getAttribute('aria-expanded')).toBe('true')
      expect(searchedGroup1.querySelectorAll('.er-cand-item')).toHaveLength(1)

      await act(async () => {
        searchedToggle1.click()
      })
      expect(searchedToggle1.getAttribute('aria-expanded')).toBe('false')
      expect(searchedGroup1.querySelectorAll('.er-cand-item')).toHaveLength(0)

      await act(async () => {
        searchedToggle1.click()
      })
      expect(searchedToggle1.getAttribute('aria-expanded')).toBe('true')
      expect(searchedGroup1.querySelectorAll('.er-cand-item')).toHaveLength(1)
    } finally {
      if (root) {
        await act(async () => {
          root!.unmount()
        })
      }
      teardown()
    }
  })

  it('defends against mock batches with duplicate batchIds without React duplicate-key warnings', async () => {
    const { container, teardown } = installFakeDom()
    const { batches, candidates } = buildFixtures()
    const dupBatches: CaptureBatchView[] = [
      { ...batches[0]!, batchId: 'dup-mock-id', batchNumber: 2 },
      { ...batches[2]!, batchId: 'dup-mock-id', batchNumber: 1 }
    ]
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    let root: Root | null = null
    try {
      await act(async () => {
        root = createRoot(container as unknown as Element)
        root.render(createElement(ReviewWorkbench, baseProps(dupBatches, candidates)))
      })
      const dupKeyWarnings = errorSpy.mock.calls.filter((args) =>
        args.some((arg) => typeof arg === 'string' && arg.includes('two children with the same key'))
      )
      expect(dupKeyWarnings).toHaveLength(0)
      expect(container.querySelectorAll('.er-batch-group')).toHaveLength(2)
    } finally {
      if (root) {
        await act(async () => {
          root!.unmount()
        })
      }
      errorSpy.mockRestore()
      teardown()
    }
  })
})

// ---------------------------------------------------------------------------
// Bug C: Idle checkbox collapses to 0px so all candidate names align flush-left
// ---------------------------------------------------------------------------

describe('Item #248 Bug C: .er-cand-check collapses cleanly when idle and reveals on hover/focus/checked/batch-active', () => {
  it('collapses .er-cand-check width/border/margin-right when idle and restores on interactive states', async () => {
    const cssPath = path.resolve(__dirname, '../src/client/styles/recruiting.css')
    const css = await fs.readFile(cssPath, 'utf8')

    const idleRule = css.match(/\.dsh-recruiting-root\s+\.er-cand-check\s*\{([^}]+)\}/)
    expect(idleRule).not.toBeNull()
    const idleBody = idleRule![1]!
    expect(idleBody).toContain('width: 0;')
    expect(idleBody).toContain('min-width: 0;')
    expect(idleBody).toContain('padding: 0;')
    expect(idleBody).toContain('margin-right: -6px;')
    expect(idleBody).toContain('opacity: 0;')
    expect(idleBody).toContain('overflow: hidden;')
    expect(idleBody).toContain('pointer-events: none;')

    const activeRule = css.match(
      /\.dsh-recruiting-root\s+\.er-cand-item:hover\s+\.er-cand-check,\s*\.dsh-recruiting-root\s+\.er-cand-item:focus-within\s+\.er-cand-check,\s*\.dsh-recruiting-root\s+\.er-cand-check\.is-checked,\s*\.dsh-recruiting-root\s+\.er-candidate-list\.is-batch-active\s+\.er-cand-check\s*\{([^}]+)\}/
    )
    expect(activeRule).not.toBeNull()
    const activeBody = activeRule![1]!
    expect(activeBody).toContain('width: 14px;')
    expect(activeBody).toContain('border-width: 1px;')
    expect(activeBody).toContain('margin-right: 0;')
    expect(activeBody).toContain('opacity: 1;')
    expect(activeBody).toContain('pointer-events: auto;')
  })
})

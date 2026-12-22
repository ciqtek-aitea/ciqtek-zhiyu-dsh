import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CandidateCalibrationBar } from '../src/client/components/CalibrationBar.js'
import { CalibrationDiffDrawer } from '../src/client/components/CalibrationDiffDrawer.js'
import { RecruitingReviewTab } from '../src/client/components/RecruitingReviewTab.js'
import { ReviewWorkbench } from '../src/client/components/ReviewWorkbench.js'
import {
  collectCalibrationFeedbackItems,
  collectCalibrationFeedbackSummary,
  computeCalibrationMetrics,
  extractZhiyuRejectFeedbackItems,
  extractZhiyuRejectFeedbackSummary,
  filterCandidatesForCalibrationScope,
  isCalibrationFeedbackItemMatchingScope
} from '../src/client/lib/calibration-utils.js'
import { createDemoDiagnostics, createDemoRound } from '../src/client/lib/demo-data.js'
import { buildFallbackCaptureBatches } from '../src/client/lib/review-utils.js'
import type { RecruitingApiClient } from '../src/client/types.js'
import { createRecruitingHttpRouter } from '../src/host/http-api.js'
import { CaptureBatchStore } from '../src/host/services/capture-batch-store.js'
import { ChannelSessionCoordinator } from '../src/host/services/channel-coordinator.js'
import { ConfigStore } from '../src/host/services/config-store.js'
import { JobPromptGenerator } from '../src/host/services/job-prompt-generator.js'
import { JobPromptStore } from '../src/host/services/job-prompt-store.js'
import { SecretStore } from '../src/host/services/secret-store.js'
import type { TalentPoolStore } from '../src/host/services/talent-pool-store.js'
import { ZhiyuClient } from '../src/host/services/zhiyu-client.js'
import { ZhiyuFeedbackSyncService } from '../src/host/services/zhiyu-feedback-sync-service.js'
import type {
  AvailableJobOption,
  CalibrationFeedbackItem,
  CaptureBatchView,
  ConfiguredAccountsByPlatform,
  JobPromptCalibrateRequest,
  JobPromptCalibrateResponse,
  JobPromptGenerateResponse,
  JobPromptRecord,
  JobZhiyuConversionSummary,
  PlatformId,
  ReviewCandidate,
  TalentPoolIndexEntry
} from '../src/shared/types.js'

// ---------------------------------------------------------------------------
// Minimal in-memory DOM shim for React 19 `createRoot` under Vitest `node`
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
    let cur: FakeNode | null = this.parentNode
    if (!cur) return this.nodeType === 9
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
  disabled = false
  tabIndex = 0
  private _value = ''
  private _defaultValue = ''
  checked = false
  selected = false
  multiple = false
  type = ''

  get value(): string {
    return this._value
  }

  set value(v: string) {
    this._value = String(v ?? '')
  }

  get defaultValue(): string {
    return this._defaultValue
  }

  set defaultValue(v: string) {
    const str = String(v ?? '')
    this._defaultValue = str
    if (this.tagName === 'TEXTAREA' || this.tagName === 'INPUT') {
      this._value = str
    }
  }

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

  setAttribute(name: string, value: string): void {
    const key = name.toLowerCase()
    this.attributes.set(key, String(value))
    if (key === 'disabled') this.disabled = true
    if (key === 'value') this.value = String(value)
    if (key === 'type') this.type = String(value)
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
    if (this.ownerDocument) this.ownerDocument.activeElement = this
  }

  scrollTo(): void {
    // noop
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
  const idMatch = selector.match(/^#([a-zA-Z0-9_-]+)$/)
  if (idMatch) return el.id === idMatch[1]
  const tagAttrEq = selector.match(/^([a-zA-Z0-9_-]+)\[([a-zA-Z0-9_-]+)="([^"]+)"\]$/)
  if (tagAttrEq) {
    return el.tagName === tagAttrEq[1]!.toUpperCase() && el.getAttribute(tagAttrEq[2]!) === tagAttrEq[3]
  }
  const attrEq = selector.match(/^\[([a-zA-Z0-9_-]+)="([^"]+)"\]$/)
  if (attrEq) return el.getAttribute(attrEq[1]!) === attrEq[2]
  const attrPrefix = selector.match(/^\[([a-zA-Z0-9_-]+)\^="([^"]+)"\]$/)
  if (attrPrefix) return (el.getAttribute(attrPrefix[1]!) ?? '').startsWith(attrPrefix[2]!)
  if (/^[a-zA-Z0-9_-]+$/.test(selector)) return el.tagName === selector.toUpperCase()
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

  querySelector(selector: string): FakeElement | null {
    return this.body.querySelector(selector)
  }

  querySelectorAll(selector: string): FakeElement[] {
    return this.body.querySelectorAll(selector)
  }
}

class FakeWindow {
  readonly document: FakeDocument
  readonly listeners = new Map<string, Set<(ev: FakeEvent) => void>>()
  readonly Node = FakeNode
  readonly Element = FakeElement
  readonly HTMLElement = FakeElement
  readonly HTMLIFrameElement = class FakeHTMLIFrameElement extends FakeElement {}
  readonly Event = FakeEvent
  setTimeout = globalThis.setTimeout.bind(globalThis)
  clearTimeout = globalThis.clearTimeout.bind(globalThis)
  matchMedia = () => ({
    matches: false,
    addEventListener: () => undefined,
    removeEventListener: () => undefined
  })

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

  dispatchEvent(ev: FakeEvent): boolean {
    const bucket = this.listeners.get(ev.type)
    if (bucket) {
      for (const fn of [...bucket]) {
        fn(ev)
      }
    }
    return !ev.defaultPrevented
  }

  removeEventListener(type: string, fn: (ev: FakeEvent) => void): void {
    this.listeners.get(type)?.delete(fn)
  }
}

// ---------------------------------------------------------------------------
// Fixture Builders
// ---------------------------------------------------------------------------

function makeCandidate(overrides: Partial<ReviewCandidate> = {}): ReviewCandidate {
  return {
    uid: overrides.uid ?? 'cand-1',
    name: overrides.name ?? '张工',
    decision: overrides.decision ?? 'recommend',
    score: overrides.score ?? 85,
    summary: overrides.summary ?? '候选人原始摘要',
    evidence: overrides.evidence ?? [],
    gaps: overrides.gaps ?? [],
    draftReason: overrides.draftReason ?? 'AI初筛原始备注：学历与方向匹配，待核细节',
    attachment: overrides.attachment ?? {
      kind: 'none',
      verified: false,
      localPath: null,
      sha256: null,
      filename: null
    },
    pushState: overrides.pushState ?? {
      status: 'not_pushed',
      requestId: null,
      batchId: null
    },
    jobTitle: overrides.jobTitle ?? '系统工程师-互感器',
    jobKey: overrides.jobKey ?? 'zhilian:CC-HGQ',
    platform: overrides.platform ?? 'zhilian',
    ...overrides
  }
}

function makePromptItem(overrides: Partial<JobPromptRecord> & { jobTitle: string }): JobPromptRecord {
  const { jobTitle, ...rest } = overrides
  return {
    jobKey: rest.jobKey ?? `all:title:${jobTitle}`,
    platform: rest.platform ?? 'all',
    jobId: rest.jobId ?? null,
    jobTitle,
    prompt: rest.prompt ?? `${jobTitle} 通用主画像`,
    updatedAt: rest.updatedAt ?? '2026-12-22T03:41:00.000Z',
    jobStatus: rest.jobStatus ?? 'active',
    calibrationStatus: rest.calibrationStatus ?? 'calibrating',
    version: rest.version ?? 1,
    ...rest
  }
}

function makeAvailableJob(
  overrides: Partial<AvailableJobOption> & { jobTitle: string; platform: PlatformId }
): AvailableJobOption {
  const { jobTitle, platform, ...rest } = overrides
  return {
    jobKey: rest.jobKey ?? `${platform}:id-${jobTitle}`,
    platform,
    jobId: rest.jobId ?? `id-${jobTitle}`,
    jobTitle,
    hasPrompt: rest.hasPrompt ?? true,
    source: rest.source ?? 'live_platform',
    updatedAt: rest.updatedAt ?? '2026-12-22T03:41:00.000Z',
    jobStatus: rest.jobStatus ?? 'active',
    ...rest
  }
}

describe('Item #573: CalibrationDiffDrawer Cross-Job Isolation, Backend Guard & Note Fidelity', () => {
  const prevGlobals: Record<string, unknown> = {}
  const tmpDirs: string[] = []
  let fakeWin: FakeWindow
  let mountContainer: FakeElement
  let root: Root | null = null

  const installGlobal = (key: string, val: unknown) => {
    const g = globalThis as Record<string, unknown>
    if (!(key in prevGlobals)) {
      prevGlobals[key] = g[key]
    }
    g[key] = val
  }

  const restoreGlobals = () => {
    const g = globalThis as Record<string, unknown>
    for (const [k, v] of Object.entries(prevGlobals)) {
      if (v === undefined) delete g[k]
      else g[k] = v
    }
    for (const k of Object.keys(prevGlobals)) delete prevGlobals[k]
  }

  beforeEach(() => {
    fakeWin = new FakeWindow()
    mountContainer = fakeWin.document.createElement('div')
    fakeWin.document.body.appendChild(mountContainer)
    installGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    installGlobal('window', fakeWin)
    installGlobal('document', fakeWin.document)
    installGlobal('Node', FakeNode)
    installGlobal('Element', FakeElement)
    installGlobal('HTMLElement', FakeElement)
    installGlobal('HTMLIFrameElement', fakeWin.HTMLIFrameElement)
    installGlobal('Event', FakeEvent)
    root = null
  })

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root!.unmount()
      })
      root = null
    }
    restoreGlobals()
    while (tmpDirs.length > 0) {
      const dir = tmpDirs.pop()!
      await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined)
    }
  })

  it('T1: switching jobs in CalibrationDiffDrawer dynamically recomputes metrics & feedback, clears stale Diff preview, and never falls back to global pool for 0-calibrated jobs', async () => {
    // Reproduces Chen Daoqi exact production scenario:
    // Job A (系统工程师-互感器): 44 calibrated (3 aligned + 41 false_positive -> 7%, truncated 20/44)
    // Job B (客户经理): 10 calibrated (10 false_positive with real HR notes -> 0%)
    // Job C (方案经理): 0 calibrated (2 unreviewed -> 0人 / 0条, NEVER global fallback)
    const jobACands: ReviewCandidate[] = [
      ...Array.from({ length: 41 }, (_, i) =>
        makeCandidate({
          uid: `hgq-fp-${i + 1}`,
          name: i === 0 ? '丁继坤' : i === 1 ? '许先生' : `互感器候选人${i + 1}`,
          jobTitle: '系统工程师-互感器',
          jobKey: 'CC836842350J40905122310',
          platform: 'zhilian',
          aiDecision: 'review',
          decision: 'reject',
          humanVerdict: 'false_positive',
          calibrationNote:
            i === 1
              ? 'NV色心磁成像/电磁仿真/精密测量全链路经历与电磁测量方向强契合，27届硕士、意向含安徽；已打招呼索附件，待核互感器整机迁移意愿。'
              : `互感器不合适理由-${i + 1}`
        })
      ),
      ...Array.from({ length: 3 }, (_, i) =>
        makeCandidate({
          uid: `hgq-ok-${i + 1}`,
          name: `互感器认同${i + 1}`,
          jobTitle: '系统工程师-互感器',
          jobKey: 'CC836842350J40905122310',
          platform: 'zhilian',
          aiDecision: 'recommend',
          decision: 'recommend',
          humanVerdict: 'aligned',
          calibrationNote: '方向完全吻合'
        })
      )
    ]

    const jobBCands: ReviewCandidate[] = Array.from({ length: 10 }, (_, i) =>
      makeCandidate({
        uid: `km-fp-${i + 1}`,
        name: i === 0 ? '孔巧玲' : `客户经理候选人${i + 1}`,
        jobTitle: '客户经理',
        jobKey: '1c8e31248215b4910n1939W6ElRW',
        platform: 'boss',
        aiDecision: 'recommend',
        decision: 'reject',
        humanVerdict: 'false_positive',
        calibrationNote: i % 2 === 0 ? '年龄超过35岁' : '无科研仪器销售经验'
      })
    )

    const jobCCands: ReviewCandidate[] = [
      makeCandidate({
        uid: 'pm-unrev-1',
        name: '未校准方案候选人',
        jobTitle: '方案经理',
        jobKey: 'boss:pm-1',
        platform: 'boss',
        humanVerdict: undefined
      })
    ]

    const allCandidates = [...jobACands, ...jobBCands, ...jobCCands]
    const items: JobPromptRecord[] = [
      makePromptItem({ jobTitle: '系统工程师-互感器', version: 4 }),
      makePromptItem({ jobTitle: '客户经理', version: 4, prompt: '华东区域科研仪器销售经验' }),
      makePromptItem({ jobTitle: '方案经理', version: 1 })
    ]
    const availableJobs: AvailableJobOption[] = [
      makeAvailableJob({ jobTitle: '系统工程师-互感器', platform: 'zhilian' }),
      makeAvailableJob({ jobTitle: '客户经理', platform: 'boss' }),
      makeAvailableJob({ jobTitle: '方案经理', platform: 'boss' })
    ]

    const calibrateCalls: JobPromptCalibrateRequest[] = []
    const onCalibratePrompt = vi.fn(
      async (payload: JobPromptCalibrateRequest): Promise<JobPromptCalibrateResponse> => {
        calibrateCalls.push(payload)
        return {
          revisedPrompt: `${payload.currentPrompt}\n【AI基于${payload.jobTitle}生成的新增规则】`,
          changeSummary: [`基于 ${payload.jobTitle} 样本更新规则`],
          usedFeedbackCount: payload.feedbackItems.length,
          provider: 'mock',
          model: 'mock-cal'
        }
      }
    )

    await act(async () => {
      root = createRoot(mountContainer as unknown as Element)
      root.render(
        createElement(CalibrationDiffDrawer, {
          open: true,
          initialTab: 'diff',
          initialJobTitle: '系统工程师-互感器',
          initialDiffPreview: {
            revisedPrompt: '互感器旧版未生效Diff预览内容',
            changeSummary: ['互感器待确认改动'],
            usedFeedbackCount: 20,
            provider: 'mock',
            model: 'mock-old'
          },
          isDemoMode: false,
          items,
          availableJobs,
          candidates: allCandidates,
          // Deliberately pass stale parent props pinned to Job A to prove drawer ignores stale parent metrics/feedback
          feedbackItems: collectCalibrationFeedbackItems(allCandidates, '系统工程师-互感器'),
          metrics: {
            total: 44,
            calibratedCount: 44,
            alignedCount: 3,
            falsePositiveCount: 41,
            falseNegativeCount: 0,
            mismatchCount: 41,
            agreementRate: 7
          },
          syncingLive: false,
          liveSyncError: null,
          onSyncLiveJobs: async () => undefined,
          onSavePrompt: async () => items[0]!,
          onDeletePrompt: async () => undefined,
          onCalibratePrompt,
          onClose: () => undefined
        })
      )
    })

    // Step 1: Initially on Job A (系统工程师-互感器) -> 44 calibrated, 7%, truncated 20 / 44, Diff preview visible
    expect(mountContainer.querySelector('[data-testid="calibration-drawer-metrics"]')?.textContent).toContain(
      '本轮已校准 44 人 · 一致率 7%'
    )
    expect(mountContainer.querySelector('[data-testid="diff-feedback-summary"]')?.textContent).toContain(
      '共 44 条'
    )
    expect(mountContainer.querySelector('[data-testid="diff-feedback-summary"]')?.textContent).toContain(
      '本次送审前 20 条'
    )
    expect(mountContainer.querySelector('[data-testid="calibration-diff-view"]')).not.toBeNull()
    expect(mountContainer.querySelector('[data-testid="diff-feedback-samples"]')?.textContent).toContain(
      '丁继坤'
    )

    // Step 2: Click Job B (客户经理) on the left rail
    const jobBCard = mountContainer.querySelector('[data-testid="calibration-job-card-客户经理"]')
    expect(jobBCard).not.toBeNull()
    await act(async () => {
      jobBCard!.click()
    })

    // Metrics & Diff tab immediately switch to 客户经理's 10 items, zero 互感器 leakage, stale Diff preview cleared!
    expect(mountContainer.querySelector('[data-testid="calibration-drawer-metrics"]')?.textContent).toContain(
      '本轮已校准 10 人 · 一致率 0%'
    )
    expect(mountContainer.querySelector('[data-testid="calibration-tab-diff"]')?.textContent).toContain(
      '纠偏反哺 Diff (10)'
    )
    const jobBSamplesText =
      mountContainer.querySelector('[data-testid="diff-feedback-samples"]')?.textContent ?? ''
    expect(jobBSamplesText).toContain('孔巧玲')
    expect(jobBSamplesText).toContain('年龄超过35岁')
    expect(jobBSamplesText).toContain('BOSS · 误报')
    expect(jobBSamplesText).not.toContain('丁继坤')
    expect(jobBSamplesText).not.toContain('许先生')
    // Stale Diff preview from Job A MUST be cleared so HR can never apply Job A's Diff to Job B
    expect(mountContainer.querySelector('[data-testid="calibration-diff-view"]')).toBeNull()

    // Triggering calibrate on Job B sends ONLY Job B's 10 items with jobTitle='客户经理'
    const runBtn = mountContainer.querySelectorAll('button').find((b) =>
      b.textContent.includes('立即生成修订建议与 Diff')
    )
    expect(runBtn).toBeTruthy()
    await act(async () => {
      runBtn!.click()
    })
    expect(calibrateCalls).toHaveLength(1)
    expect(calibrateCalls[0]!.jobTitle).toBe('客户经理')
    expect(calibrateCalls[0]!.feedbackItems).toHaveLength(10)
    expect(calibrateCalls[0]!.feedbackItems.every((f) => f.jobTitle === '客户经理')).toBe(true)

    // Step 3: Click Job C (方案经理, 0 calibrated) -> MUST show 0人 / 0条, NEVER fallback to global pool!
    const jobCCard = mountContainer.querySelector('[data-testid="calibration-job-card-方案经理"]')
    expect(jobCCard).not.toBeNull()
    await act(async () => {
      jobCCard!.click()
    })
    expect(mountContainer.querySelector('[data-testid="calibration-drawer-metrics"]')?.textContent).toContain(
      '本轮已校准 0 人'
    )
    expect(mountContainer.querySelector('[data-testid="calibration-tab-diff"]')?.textContent).toContain(
      '纠偏反哺 Diff (0)'
    )
    expect(mountContainer.querySelector('[data-testid="diff-feedback-samples"]')).toBeNull()
    expect(mountContainer.querySelector('[data-testid="calibration-diff-view"]')).toBeNull()

    // Step 4: Click "+ 新增手动岗位" -> MUST also return 0 items (never global fallback)
    const addManualBtn = mountContainer.querySelector('[data-testid="add-manual-job-btn"]')
    expect(addManualBtn).not.toBeNull()
    await act(async () => {
      addManualBtn!.click()
    })
    expect(mountContainer.querySelector('[data-testid="calibration-tab-diff"]')?.textContent).toContain(
      '纠偏反哺 Diff (0)'
    )
  })

  it('T2: initialFeedbackOverride from Job A Zhiyu business rejects is strictly invalidated after switching to Job B', async () => {
    const jobAOvr: CalibrationFeedbackItem[] = [
      {
        uid: 'zy-hgq-1',
        name: '知遇驳回互感器人选',
        jobTitle: '系统工程师-互感器',
        platform: 'zhilian',
        aiDecision: 'recommend',
        humanVerdict: 'false_positive',
        calibrationNote: '缺少互感器整机设计经验',
        source: 'zhiyu_business_reject',
        reviewerName: '张总监'
      }
    ]
    const candidates: ReviewCandidate[] = [
      makeCandidate({
        uid: 'km-1',
        name: '客户经理真样本',
        jobTitle: '客户经理',
        platform: 'boss',
        humanVerdict: 'false_positive',
        calibrationNote: '无高校仪器销售渠道'
      })
    ]
    const items = [
      makePromptItem({ jobTitle: '系统工程师-互感器' }),
      makePromptItem({ jobTitle: '客户经理' })
    ]
    const availableJobs = [
      makeAvailableJob({ jobTitle: '系统工程师-互感器', platform: 'zhilian' }),
      makeAvailableJob({ jobTitle: '客户经理', platform: 'boss' })
    ]

    await act(async () => {
      root = createRoot(mountContainer as unknown as Element)
      root.render(
        createElement(CalibrationDiffDrawer, {
          open: true,
          initialTab: 'diff',
          initialJobTitle: '系统工程师-互感器',
          initialFeedbackOverride: jobAOvr,
          isDemoMode: false,
          items,
          availableJobs,
          candidates,
          syncingLive: false,
          liveSyncError: null,
          onSyncLiveJobs: async () => undefined,
          onSavePrompt: async () => items[0]!,
          onDeletePrompt: async () => undefined,
          onClose: () => undefined
        })
      )
    })

    // On Job A, Zhiyu override is active
    expect(mountContainer.querySelector('[data-testid="diff-feedback-zhiyu-badge"]')).not.toBeNull()
    expect(mountContainer.querySelector('[data-testid="diff-feedback-samples"]')?.textContent).toContain(
      '知遇驳回互感器人选'
    )

    // Switch to Job B -> Job A's initialFeedbackOverride MUST immediately expire!
    const jobBCard = mountContainer.querySelector('[data-testid="calibration-job-card-客户经理"]')
    await act(async () => {
      jobBCard!.click()
    })

    expect(mountContainer.querySelector('[data-testid="diff-feedback-zhiyu-badge"]')).toBeNull()
    const samplesText =
      mountContainer.querySelector('[data-testid="diff-feedback-samples"]')?.textContent ?? ''
    expect(samplesText).toContain('客户经理真样本')
    expect(samplesText).toContain('无高校仪器销售渠道')
    expect(samplesText).not.toContain('知遇驳回互感器人选')
  })

  it('T3: blocks empty jobTitle leakage, isolates multi-account same-title jobs, and enforces backend HTTP 400 FEEDBACK_JOB_MISMATCH', async () => {
    // 3a. Empty/null jobTitle MUST NEVER leak into any job's metrics or feedback (both HR and Zhiyu extractors)
    const mixedCandidates: ReviewCandidate[] = [
      makeCandidate({
        uid: 'empty-title-1',
        name: '空岗位候选人',
        jobTitle: '',
        platform: 'boss',
        humanVerdict: 'false_positive',
        calibrationNote: '空岗位误报',
        zhiyuScreening: {
          batchId: 'b-empty',
          batchUrl: 'https://zhiyu.example.com/batch/b-empty',
          aggregatedStatus: 'reject',
          reviewerCount: 1,
          primaryReviewerName: '面试官甲',
          primaryNote: '空岗位知遇驳回',
          latestUpdatedAt: '2026-12-22T01:00:00.000Z',
          reviewers: [
            {
              reviewerName: '面试官甲',
              status: 'reject',
              note: '空岗位知遇驳回',
              updatedAt: '2026-12-22T01:00:00.000Z'
            }
          ],
          syncedAt: '2026-12-22T01:05:00.000Z',
          matchMethod: 'uid_exact'
        }
      }),
      makeCandidate({
        uid: 'null-title-2',
        name: 'Null岗位候选人',
        jobTitle: null,
        platform: 'boss',
        humanVerdict: 'false_positive',
        calibrationNote: 'null岗位误报'
      }),
      makeCandidate({
        uid: 'hw-boss-default',
        name: '主号硬件人选',
        jobTitle: '硬件工程师',
        jobKey: 'boss:hw-1',
        platform: 'boss',
        accountId: 'default',
        humanVerdict: 'false_positive',
        calibrationNote: '主号误报原因'
      }),
      makeCandidate({
        uid: 'hw-boss-slot2',
        name: '副号硬件人选',
        jobTitle: '硬件工程师',
        jobKey: 'boss@slot_2:hw-2',
        platform: 'boss',
        accountId: 'slot_2',
        humanVerdict: 'false_positive',
        calibrationNote: '副号误报原因'
      }),
      makeCandidate({
        uid: 'hw-zhilian-default',
        name: '智联硬件人选',
        jobTitle: '硬件工程师',
        platform: 'zhilian',
        accountId: 'default',
        humanVerdict: 'false_positive',
        calibrationNote: '智联误报原因'
      })
    ]

    // Strict empty-title exclusion
    expect(filterCandidatesForCalibrationScope(mixedCandidates, '')).toEqual([])
    expect(collectCalibrationFeedbackItems(mixedCandidates, '')).toEqual([])
    const scopedAllHw = collectCalibrationFeedbackItems(mixedCandidates, '硬件工程师')
    expect(scopedAllHw.map((i) => i.name)).toEqual(['主号硬件人选', '副号硬件人选', '智联硬件人选'])
    expect(scopedAllHw.every((i) => i.jobTitle === '硬件工程师')).toBe(true)

    const zhiyuItems = extractZhiyuRejectFeedbackItems({
      candidates: mixedCandidates,
      jobTitle: '硬件工程师'
    })
    expect(zhiyuItems).toEqual([])

    // Strict multi-account & platform isolation
    const bossDefaultOnly = collectCalibrationFeedbackItems(mixedCandidates, '硬件工程师', {
      platform: 'boss',
      accountId: 'default'
    })
    expect(bossDefaultOnly.map((i) => i.name)).toEqual(['主号硬件人选'])
    expect(bossDefaultOnly[0]).toMatchObject({
      jobTitle: '硬件工程师',
      platform: 'boss',
      accountId: 'default'
    })

    const bossSlot2Only = collectCalibrationFeedbackItems(mixedCandidates, '硬件工程师', {
      platform: 'boss',
      accountId: 'slot_2'
    })
    expect(bossSlot2Only.map((i) => i.name)).toEqual(['副号硬件人选'])

    // Verify CalibrationDiffDrawer renders isolated multi-account samples when switching between boss default & slot_2
    const multiAccounts: ConfiguredAccountsByPlatform = {
      boss: [
        {
          platform: 'boss',
          accountId: 'default',
          accountLabel: '主号',
          displayName: '主号',
          isDefault: true,
          state: 'human_gui',
          accountName: '主号HR'
        },
        {
          platform: 'boss',
          accountId: 'slot_2',
          accountLabel: '副号2',
          displayName: '副号2',
          isDefault: false,
          state: 'human_gui',
          accountName: '副号HR'
        }
      ]
    }
    const multiItems = [
      makePromptItem({
        jobKey: 'boss:hw-1',
        platform: 'boss',
        accountId: 'default',
        accountLabel: '主号',
        jobTitle: '硬件工程师'
      }),
      makePromptItem({
        jobKey: 'boss@slot_2:hw-2',
        platform: 'boss',
        accountId: 'slot_2',
        accountLabel: '副号2',
        jobTitle: '硬件工程师'
      })
    ]
    const multiJobs = [
      makeAvailableJob({
        jobKey: 'boss:hw-1',
        platform: 'boss',
        accountId: 'default',
        accountLabel: '主号',
        jobId: 'hw-1',
        jobTitle: '硬件工程师'
      }),
      makeAvailableJob({
        jobKey: 'boss@slot_2:hw-2',
        platform: 'boss',
        accountId: 'slot_2',
        accountLabel: '副号2',
        jobId: 'hw-2',
        jobTitle: '硬件工程师'
      })
    ]
    const slot2Html = renderToStaticMarkup(
      createElement(CalibrationDiffDrawer, {
        open: true,
        initialTab: 'diff',
        initialJobTitle: '硬件工程师',
        initialPlatformFilter: 'boss',
        initialAccountId: 'slot_2',
        configuredAccounts: multiAccounts,
        isDemoMode: false,
        items: multiItems,
        availableJobs: multiJobs,
        candidates: mixedCandidates,
        syncingLive: false,
        liveSyncError: null,
        onSyncLiveJobs: async () => undefined,
        onSavePrompt: async () => multiItems[1]!,
        onDeletePrompt: async () => undefined,
        onClose: () => undefined
      })
    )
    expect(slot2Html).toContain('副号硬件人选')
    expect(slot2Html).not.toContain('主号硬件人选')
    expect(slot2Html).not.toContain('智联硬件人选')
    expect(slot2Html).not.toContain('空岗位候选人')

    // 3b. Backend HTTP API hard guard: POST /api/recruiting/job-prompts/calibrate returns 400 FEEDBACK_JOB_MISMATCH
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-item-573-'))
    tmpDirs.push(dir)
    const configStore = new ConfigStore({ hrWorkspace: dir })
    const jobPromptStore = new JobPromptStore({ configStore })
    const coordinator = new ChannelSessionCoordinator({
      liepinSessionPath: path.join(dir, 'liepin-session.json'),
      hrWorkspace: dir
    })
    const secretStore = new SecretStore({ filePath: path.join(dir, 'secrets.json') })
    const zhiyuClient = new ZhiyuClient({ configStore, secretStore, origin: 'https://zhiyu.example.com' })
    const llmCalibrator = vi.fn(async () => ({
      provider: 'mock',
      model: 'mock-cal',
      rawText: JSON.stringify({
        revisedPrompt: '修订后的客户经理主画像',
        changeSummary: ['仅结合客户经理自身样本修订']
      })
    }))
    const router = createRecruitingHttpRouter({
      configStore,
      jobPromptStore,
      jobPromptGenerator: new JobPromptGenerator({ customCalibrator: llmCalibrator }),
      coordinator,
      zhiyuClient
    })

    // Cross-job contamination attempt -> MUST return 400 FEEDBACK_JOB_MISMATCH and NEVER invoke LLM
    const crossJobRes = await router.handleRequest({
      method: 'POST',
      path: '/api/recruiting/job-prompts/calibrate',
      body: {
        jobKey: 'all:title:客户经理-2b27e8ac',
        jobTitle: '客户经理',
        currentPrompt: '华东科研仪器销售',
        feedbackItems: [
          {
            uid: 'hgq-1',
            name: '丁继坤',
            jobTitle: '系统工程师-互感器',
            platform: 'zhilian',
            aiDecision: 'review',
            humanVerdict: 'false_positive',
            calibrationNote: '方向不符'
          }
        ]
      }
    })
    expect(crossJobRes.status).toBe(400)
    expect(
      (crossJobRes.body as { error?: { code?: string } }).error?.code
    ).toBe('FEEDBACK_JOB_MISMATCH')
    expect(llmCalibrator).not.toHaveBeenCalled()

    // Single-platform conflict attempt (target is boss single-platform, sample is zhilian) -> 400 FEEDBACK_JOB_MISMATCH
    const crossPlatformRes = await router.handleRequest({
      method: 'POST',
      path: '/api/recruiting/job-prompts/calibrate',
      body: {
        jobKey: 'boss:1c8e31248215b4910n1939W6ElRW',
        jobTitle: '客户经理',
        platform: 'boss',
        currentPrompt: '华东科研仪器销售',
        feedbackItems: [
          {
            uid: 'km-zl-1',
            name: '智联客户经理候选人',
            jobTitle: '客户经理',
            platform: 'zhilian',
            aiDecision: 'recommend',
            humanVerdict: 'false_positive',
            calibrationNote: '无科研仪器经验'
          }
        ]
      }
    })
    expect(crossPlatformRes.status).toBe(400)
    expect(
      (crossPlatformRes.body as { error?: { code?: string } }).error?.code
    ).toBe('FEEDBACK_JOB_MISMATCH')
    expect(llmCalibrator).not.toHaveBeenCalled()

    // Valid same-job request -> succeeds with 200
    const okRes = await router.handleRequest({
      method: 'POST',
      path: '/api/recruiting/job-prompts/calibrate',
      body: {
        jobKey: 'all:title:客户经理-2b27e8ac',
        jobTitle: '客户经理',
        currentPrompt: '华东科研仪器销售',
        feedbackItems: [
          {
            uid: 'km-1',
            name: '孔巧玲',
            jobTitle: '客户经理',
            platform: 'boss',
            aiDecision: 'recommend',
            humanVerdict: 'false_positive',
            calibrationNote: '年龄超过35岁'
          }
        ]
      }
    })
    expect(okRes.status).toBe(200)
    expect(llmCalibrator).toHaveBeenCalledTimes(1)
  })

  it('T4: preserves AI draftReason fidelity, displays honest empty-note placeholders, shows 20/N truncation copy, and prevents long notes from wrapping as a new flex block', async () => {
    // 4a. Clicking "不合适" in CandidateCalibrationBar MUST NOT copy draftReason into calibrationNote or overwrite draftReason
    const aiDraftText = 'AI原筛查备注：电气工程硕士对口，待核项目细节'
    const candWithOnlyAiDraft = makeCandidate({
      uid: 'u-note-check',
      name: '丁继坤',
      jobTitle: '系统工程师-互感器',
      platform: 'zhilian',
      decision: 'review',
      draftReason: aiDraftText,
      calibrationNote: undefined,
      humanVerdict: undefined
    })

    const barPatches: Array<Record<string, unknown>> = []
    await act(async () => {
      root = createRoot(mountContainer as unknown as Element)
      root.render(
        createElement(CandidateCalibrationBar, {
          candidate: candWithOnlyAiDraft,
          readOnly: false,
          onCalibrate: (patch) => {
            barPatches.push(patch as Record<string, unknown>)
          }
        })
      )
    })

    // Input MUST start empty (NOT prefilled with AI draftReason)
    const barInput = mountContainer.querySelector('input')
    expect(barInput?.value ?? '').toBe('')

    const fpBtn = mountContainer.querySelector('[data-testid="verdict-fp-btn"]')
    expect(fpBtn).not.toBeNull()
    await act(async () => {
      fpBtn!.click()
    })

    expect(barPatches).toHaveLength(1)
    expect(barPatches[0]!.humanVerdict).toBe('false_positive')
    expect(barPatches[0]!.calibrationNote).toBe('')
    expect(barPatches[0]!.draftReason).toBeUndefined()

    // 4b. Clicking quick mismatch button in ReviewWorkbench MUST NOT copy draftReason into calibrationNote or overwrite draftReason
    const wbPatches: Array<Record<string, unknown>> = []
    const batch: CaptureBatchView = {
      batchId: 'batch-note-check',
      batchNumber: 1,
      platform: 'zhilian',
      jobTitle: '系统工程师-互感器',
      roundId: 'round-note-check',
      source: 'review_round',
      createdAt: '2026-12-22T03:00:00.000Z',
      updatedAt: '2026-12-22T03:05:00.000Z',
      status: 'completed',
      candidateCount: 1,
      isLatest: true,
      candidates: [candWithOnlyAiDraft]
    }
    await act(async () => {
      root!.render(
        createElement(ReviewWorkbench, {
          candidates: [candWithOnlyAiDraft],
          batches: [batch],
          defaultPlatform: 'zhilian',
          activeCandidateUid: candWithOnlyAiDraft.uid,
          activeCandidateBatchId: batch.batchId,
          inspectorOpen: true,
          inspectorTab: 'resume',
          highlightedCitation: null,
          isDemoMode: false,
          loading: false,
          loadError: null,
          onRetryLoad: () => undefined,
          selectedUids: new Set<string>(),
          onToggleSelect: () => undefined,
          onToggleSelectAllVisible: () => undefined,
          onClearSelection: () => undefined,
          onOpenInspector: () => undefined,
          onCloseInspector: () => undefined,
          onChangeInspectorTab: () => undefined,
          onHighlightCitation: () => undefined,
          onUpdateCandidate: (_uid, patch) => {
            wbPatches.push(patch as Record<string, unknown>)
          },
          onOpenPushPreview: () => undefined,
          onOpenUnknownReconcile: () => undefined,
          onOpenAttachmentPreview: () => undefined,
          onOpenZhiyuBatch: () => undefined,
          onStartQuickSourcing: () => undefined,
          onLoadDemoRound: () => undefined,
          onSyncTalentPool: () => undefined,
          rounds: [],
          activeRoundScope: 'all',
          onChangeRoundScope: () => undefined,
          configuredPromptCount: 0,
          syncing: false,
          syncMessage: null,
          onDismissSyncMessage: () => undefined,
          diagnostics: null,
          diagOpen: false,
          diagLoading: false,
          onToggleDiag: () => undefined,
          onRefreshDiag: () => undefined
        })
      )
    })

    const quickMismatchBtn = mountContainer.querySelector('[data-testid="quick-cal-mismatch-btn"]')
    expect(quickMismatchBtn).not.toBeNull()
    await act(async () => {
      quickMismatchBtn!.click()
    })
    expect(wbPatches).toHaveLength(1)
    expect(wbPatches[0]!.humanVerdict).toBe('false_positive')
    expect(wbPatches[0]!.calibrationNote).toBe('')
    expect(wbPatches[0]!.draftReason).toBeUndefined()

    // 4c. collectCalibrationFeedbackSummary keeps calibrationNote empty (NEVER falls back to draftReason) & preserves aiReason separately
    const emptyNoteCandidates: ReviewCandidate[] = [
      makeCandidate({
        uid: 'empty-note-fp',
        name: '丁继坤',
        jobTitle: '系统工程师-互感器',
        platform: 'zhilian',
        humanVerdict: 'false_positive',
        calibrationNote: '',
        draftReason: aiDraftText
      }),
      makeCandidate({
        uid: 'long-note-fp',
        name: '许先生',
        jobTitle: '系统工程师-互感器',
        platform: 'zhilian',
        humanVerdict: 'false_positive',
        calibrationNote:
          'NV色心磁成像/电磁仿真/精密测量全链路经历与电磁测量方向强契合，27届硕士、意向含安徽；已打招呼索附件，待核互感器整机迁移意愿。'
      }),
      ...Array.from({ length: 23 }, (_, i) =>
        makeCandidate({
          uid: `extra-fp-${i}`,
          name: `候选人${i}`,
          jobTitle: '系统工程师-互感器',
          platform: 'zhilian',
          humanVerdict: 'false_positive',
          calibrationNote: `明确排除理由${i}`
        })
      )
    ]

    const summary = collectCalibrationFeedbackSummary(emptyNoteCandidates, '系统工程师-互感器')
    expect(summary.totalCount).toBe(25)
    expect(summary.selectedCount).toBe(20)
    expect(summary.truncated).toBe(true)
    expect(summary.items[0]!.calibrationNote).toBe('')
    expect(summary.items[0]!.aiReason).toBe(aiDraftText)

    // 4d. UI renders honest placeholder, 20 / 25 truncation banner, attribution badge, and P2 no-wrap-drop flex layout
    const html = renderToStaticMarkup(
      createElement(CalibrationDiffDrawer, {
        open: true,
        initialTab: 'diff',
        initialJobTitle: '系统工程师-互感器',
        isDemoMode: false,
        items: [makePromptItem({ jobTitle: '系统工程师-互感器' })],
        availableJobs: [makeAvailableJob({ jobTitle: '系统工程师-互感器', platform: 'zhilian' })],
        candidates: emptyNoteCandidates,
        syncingLive: false,
        liveSyncError: null,
        onSyncLiveJobs: async () => undefined,
        onSavePrompt: async () => makePromptItem({ jobTitle: '系统工程师-互感器' }),
        onDeletePrompt: async () => undefined,
        onClose: () => undefined
      })
    )

    // Honest full disagreement + top-20 slice copy (P1-3)
    expect(html).toMatch(
      /本轮待反哺样本：共 <strong[^>]*>25<\/strong> 条（共 <strong[^>]*>25<\/strong> 条分歧：误报 <strong[^>]*>25<\/strong> · 漏报 <strong[^>]*>0<\/strong>），本次送审前 <strong[^>]*>20<\/strong> 条/
    )
    // Honest empty-note placeholder + separate muted AI initial screening basis (P1-2)
    expect(html).toContain('HR 仅标不合适（未填手写理由）')
    expect(html).toContain('data-testid="diff-feedback-ai-reason"')
    expect(html).toContain(`AI 初筛依据：${aiDraftText}`)
    // Platform & verdict attribution badge
    expect(html).toContain('data-testid="diff-feedback-attribution-badge"')
    expect(html).toContain('智联 · 误报')
    // P2-1 responsive layout: stacks on <640px & preserves single-line baseline flex on >=640px, with collapsible left rail
    expect(html).toContain('data-testid="calibration-narrow-job-bar"')
    expect(html).toMatch(
      /data-testid="diff-feedback-sample-row" class="flex flex-col gap-1 text-\[11\.5px\] sm:flex-row sm:items-baseline sm:gap-1\.5"/
    )
    expect(html).toMatch(
      /class="min-w-0 w-full flex-1 break-words text-text-secondary sm:w-auto" data-testid="diff-feedback-sample-note"/
    )
  })

  it('T5: discards stale in-flight calibrateFromFeedback response when user switches jobs mid-request', async () => {
    let resolveSlowJobA!: (res: JobPromptCalibrateResponse) => void
    const slowCalibrate = vi.fn(
      () =>
        new Promise<JobPromptCalibrateResponse>((resolve) => {
          resolveSlowJobA = resolve
        })
    )
    const items = [
      makePromptItem({ jobTitle: '系统工程师-互感器', prompt: '互感器画像' }),
      makePromptItem({ jobTitle: '客户经理', prompt: '客户经理画像' })
    ]
    const availableJobs = [
      makeAvailableJob({ jobTitle: '系统工程师-互感器', platform: 'zhilian' }),
      makeAvailableJob({ jobTitle: '客户经理', platform: 'boss' })
    ]
    const candidates = [
      makeCandidate({
        uid: 'hgq-race-1',
        name: '互感器样本',
        jobTitle: '系统工程师-互感器',
        platform: 'zhilian',
        humanVerdict: 'false_positive',
        calibrationNote: '非整机方向'
      }),
      makeCandidate({
        uid: 'km-race-1',
        name: '客户经理样本',
        jobTitle: '客户经理',
        platform: 'boss',
        humanVerdict: 'false_positive',
        calibrationNote: '年龄超过35岁'
      })
    ]

    await act(async () => {
      root = createRoot(mountContainer as unknown as Element)
      root.render(
        createElement(CalibrationDiffDrawer, {
          open: true,
          initialTab: 'diff',
          initialJobTitle: '系统工程师-互感器',
          isDemoMode: false,
          items,
          availableJobs,
          candidates,
          syncingLive: false,
          liveSyncError: null,
          onSyncLiveJobs: async () => undefined,
          onSavePrompt: async () => items[1]!,
          onDeletePrompt: async () => undefined,
          onCalibratePrompt: slowCalibrate,
          onClose: () => undefined
        })
      )
    })

    // Start calibrating Job A
    const runBtn = mountContainer.querySelectorAll('button').find((b) =>
      b.textContent.includes('立即生成修订建议与 Diff')
    )
    expect(runBtn).toBeTruthy()
    await act(async () => {
      runBtn!.click()
    })
    expect(slowCalibrate).toHaveBeenCalledTimes(1)

    // Switch to Job B BEFORE Job A's LLM request resolves
    const jobBCard = mountContainer.querySelector('[data-testid="calibration-job-card-客户经理"]')
    await act(async () => {
      jobBCard!.click()
    })

    // Now resolve Job A's stale LLM response -> MUST be silently discarded (NEVER rendered on Job B!)
    await act(async () => {
      resolveSlowJobA({
        revisedPrompt: '互感器污染文本',
        changeSummary: ['来自互感器的过期建议'],
        usedFeedbackCount: 1,
        provider: 'mock',
        model: 'mock-slow'
      })
      await Promise.resolve()
    })

    expect(mountContainer.querySelector('[data-testid="calibration-diff-view"]')).toBeNull()
    expect(mountContainer.textContent).not.toContain('互感器污染文本')
    expect(mountContainer.textContent).not.toContain('来自互感器的过期建议')
  })

  // Helper to update controlled <input>/<textarea> value in React 19 FakeDOM
  const setControlledValue = async (el: FakeElement, nextValue: string) => {
    await act(async () => {
      el.value = nextValue
      const propsKey = Object.keys(el).find((k) => k.startsWith('__reactProps$'))
      const reactProps = propsKey
        ? (el as unknown as Record<string, Record<string, unknown>>)[propsKey]
        : undefined
      if (typeof reactProps?.onChange === 'function') {
        ;(reactProps.onChange as (e: unknown) => void)({
          target: el,
          currentTarget: el,
          preventDefault: () => undefined,
          stopPropagation: () => undefined
        })
      } else {
        el.dispatchEvent(new FakeEvent('input', { bubbles: true }))
        el.dispatchEvent(new FakeEvent('change', { bubbles: true }))
      }
      await Promise.resolve()
    })
  }

  it('T6 (P0-1): manual create derives fresh all:title key, invalidates Diff on rename, warns on overwrite collision, and blocks foreign initialDiffPreview', async () => {
    const calibratePayloads: JobPromptCalibrateRequest[] = []
    const saveCalls: Array<{ jobKey: string; prompt: string; jobTitle: string }> = []
    const items: JobPromptRecord[] = [
      makePromptItem({
        jobKey: 'zhilian:CC836842350J40905122310',
        platform: 'zhilian',
        jobId: 'CC836842350J40905122310',
        jobTitle: '系统工程师-互感器',
        prompt: '互感器旧标准',
        version: 1
      }),
      makePromptItem({
        jobKey: 'all:title:客户经理-2b27e8ac',
        platform: 'all',
        jobId: null,
        jobTitle: '客户经理',
        prompt: '客户经理v4标准',
        version: 4
      })
    ]

    await act(async () => {
      root = createRoot(mountContainer as unknown as Element)
      root.render(
        createElement(CalibrationDiffDrawer, {
          open: true,
          initialTab: 'master',
          initialJobTitle: '系统工程师-互感器',
          isDemoMode: false,
          items,
          availableJobs: [],
          candidates: [
            makeCandidate({
              uid: 'a1',
              jobTitle: '系统工程师-互感器',
              jobKey: 'zhilian:CC836842350J40905122310',
              platform: 'zhilian',
              humanVerdict: 'false_positive',
              calibrationNote: '非互感器方向'
            })
          ],
          syncingLive: false,
          liveSyncError: null,
          onSyncLiveJobs: async () => undefined,
          onCalibratePrompt: async (payload) => {
            calibratePayloads.push(payload)
            return {
              revisedPrompt: `新版${payload.jobTitle}`,
              changeSummary: [`改动${payload.jobTitle}`],
              usedFeedbackCount: payload.feedbackItems.length,
              provider: 'mock',
              model: 'offline'
            }
          },
          onSavePrompt: async (jobKey, payload) => {
            saveCalls.push({ jobKey, prompt: payload.prompt, jobTitle: payload.jobTitle })
            return makePromptItem({ jobKey, jobTitle: payload.jobTitle, prompt: payload.prompt, version: 5 })
          },
          onDeletePrompt: async () => undefined,
          onClose: () => undefined
        })
      )
    })

    // Click "+ 新建岗位" from Job A -> enter "临时岗甲" + hint "甲要求" -> run Diff
    await act(async () => {
      mountContainer.querySelector('[data-testid="add-manual-job-btn"]')!.click()
    })
    const titleInput = mountContainer
      .querySelectorAll('input')
      .find((i) => (i.getAttribute('placeholder') ?? '').includes('高级嵌入式'))!
    const hintInput = mountContainer
      .querySelectorAll('input')
      .find((i) => (i.getAttribute('placeholder') ?? '').includes('可选补充要求'))!
    await setControlledValue(titleInput, '临时岗甲')
    await setControlledValue(hintInput, '甲要求')
    await act(async () => {
      mountContainer.querySelector('[data-testid="run-calibration-diff-btn"]')!.click()
      await Promise.resolve()
    })

    expect(calibratePayloads).toHaveLength(1)
    expect(calibratePayloads[0]!.jobTitle).toBe('临时岗甲')
    // Must derive fresh all:title:... key and NEVER reuse Job A's zhilian key or Job A's samples
    expect(calibratePayloads[0]!.jobKey).toMatch(/^all:title:/)
    expect(calibratePayloads[0]!.jobKey).not.toBe('zhilian:CC836842350J40905122310')
    expect(calibratePayloads[0]!.feedbackItems).toEqual([])
    expect(mountContainer.querySelector('[data-testid="confirm-apply-diff-btn"]')).not.toBeNull()

    // Switch back to master tab and rename manualTitle from "临时岗甲" -> "客户经理"
    await act(async () => {
      mountContainer.querySelector('[data-testid="calibration-tab-master"]')!.click()
    })
    const titleInputAgain = mountContainer
      .querySelectorAll('input')
      .find((i) => (i.getAttribute('placeholder') ?? '').includes('高级嵌入式'))!
    await setControlledValue(titleInputAgain, '客户经理')

    // Explicit overwrite collision warning MUST name existing "客户经理" & v4
    const overwriteWarn = mountContainer.querySelector('[data-testid="manual-overwrite-warning"]')
    expect(overwriteWarn).not.toBeNull()
    expect(overwriteWarn!.textContent).toContain('客户经理')
    expect(overwriteWarn!.textContent).toContain('v4')

    // Switch back to Diff tab -> old Diff for "临时岗甲" MUST be invalidated and confirm button gone!
    await act(async () => {
      mountContainer.querySelector('[data-testid="calibration-tab-diff"]')!.click()
    })
    expect(mountContainer.querySelector('[data-testid="calibration-diff-view"]')).toBeNull()
    expect(mountContainer.querySelector('[data-testid="confirm-apply-diff-btn"]')).toBeNull()
    expect(saveCalls).toHaveLength(0)

    // Foreign initialDiffPreview carrying Job A's jobKey while opened on Job B MUST be blocked
    await act(async () => {
      root?.unmount()
      root = createRoot(mountContainer as unknown as Element)
      root.render(
        createElement(CalibrationDiffDrawer, {
          open: true,
          initialTab: 'diff',
          initialJobTitle: '客户经理',
          initialDiffPreview: {
            revisedPrompt: '非法A岗预览',
            changeSummary: ['来自A岗'],
            usedFeedbackCount: 20,
            provider: 'mock',
            model: 'offline',
            jobKey: 'zhilian:CC836842350J40905122310'
          },
          isDemoMode: false,
          items,
          availableJobs: [],
          candidates: [],
          syncingLive: false,
          liveSyncError: null,
          onSyncLiveJobs: async () => undefined,
          onSavePrompt: async (jobKey, payload) => {
            saveCalls.push({ jobKey, prompt: payload.prompt, jobTitle: payload.jobTitle })
            return makePromptItem({ jobKey, jobTitle: payload.jobTitle, prompt: payload.prompt })
          },
          onDeletePrompt: async () => undefined,
          onClose: () => undefined
        })
      )
    })
    expect(mountContainer.querySelector('[data-testid="confirm-apply-diff-btn"]')).toBeNull()
    expect(mountContainer.querySelector('[data-testid="calibration-error"]')?.textContent).toContain(
      '不匹配'
    )
  })

  it('T7 (P0-2 & P2-2): clears extraHint & resets keywords panel on switch/reopen, and discards late AI polish and rollback across jobs', async () => {
    let resolvePolish!: (res: {
      prompt: string
      mode: 'polish'
      provider: string
      model: string
      usedCandidateContextCount: number
    }) => void
    let resolveRollback!: (rec: JobPromptRecord) => void
    const calibratePayloads: JobPromptCalibrateRequest[] = []

    const recA = makePromptItem({
      jobKey: 'zhilian:CC836842350J40905122310',
      platform: 'zhilian',
      jobTitle: '系统工程师-互感器',
      prompt: '原稿互感器',
      version: 2,
      revisions: [
        {
          version: 1,
          prompt: 'A旧稿v1',
          summary: '初始版本',
          feedbackCount: 0,
          createdAt: '2026-12-01T00:00:00.000Z'
        }
      ]
    })
    const recB = makePromptItem({
      jobKey: 'all:title:客户经理-2b27e8ac',
      platform: 'all',
      jobTitle: '客户经理',
      prompt: '原稿客户经理',
      version: 4
    })
    const recC = makePromptItem({
      jobKey: 'all:title:空岗位-00000000',
      platform: 'all',
      jobTitle: '空岗位',
      prompt: '原稿空岗位',
      version: 1
    })
    const items = [recA, recB, recC]
    const candidates = [
      makeCandidate({
        uid: 'b1',
        jobTitle: '客户经理',
        platform: 'boss',
        accountId: 'boss_acc_1',
        humanVerdict: 'false_positive',
        calibrationNote: 'B岗真实纠偏'
      })
    ]

    const renderDrawer = async (open: boolean, initialJobTitle: string | null) => {
      await act(async () => {
        if (!root) root = createRoot(mountContainer as unknown as Element)
        root.render(
          createElement(CalibrationDiffDrawer, {
            open,
            initialTab: 'master',
            initialJobTitle,
            isDemoMode: false,
            items,
            availableJobs: [
              makeAvailableJob({ jobTitle: '系统工程师-互感器', platform: 'zhilian' }),
              makeAvailableJob({ jobTitle: '客户经理', platform: 'boss' })
            ],
            candidates,
            syncingLive: false,
            liveSyncError: null,
            onSyncLiveJobs: async () => undefined,
            onGeneratePrompt: () =>
              new Promise<JobPromptGenerateResponse>((resolve) => {
                resolvePolish = resolve
              }),
            onRollbackPrompt: () =>
              new Promise<JobPromptRecord>((resolve) => {
                resolveRollback = resolve
              }),
            onCalibratePrompt: async (payload) => {
              calibratePayloads.push(payload)
              return {
                revisedPrompt: '修订',
                changeSummary: ['ok'],
                usedFeedbackCount: payload.feedbackItems.length,
                provider: 'mock',
                model: 'offline'
              }
            },
            onSavePrompt: async () => recB,
            onDeletePrompt: async () => undefined,
            onClose: () => undefined
          })
        )
      })
    }

    await renderDrawer(true, '系统工程师-互感器')

    // Fill extraHint on Job A & collapse keyword panel
    const hintInputA = mountContainer
      .querySelectorAll('input')
      .find((i) => (i.getAttribute('placeholder') ?? '').includes('可选补充要求'))!
    await setControlledValue(hintInputA, 'A岗必须掌握互感器')
    const kwToggle = mountContainer
      .querySelectorAll('button')
      .find((b) => b.textContent.includes('极简检索关键词覆盖'))!
    await act(async () => {
      kwToggle.click()
    })
    expect(mountContainer.querySelector('#calibration-kw-boss')).toBeNull()

    // Switch to Job B -> extraHint cleared & keyword panel reset to expanded (P0-2 + P2-2)
    await act(async () => {
      mountContainer.querySelector('[data-testid="calibration-job-card-客户经理"]')!.click()
    })
    const hintInputB = mountContainer
      .querySelectorAll('input')
      .find((i) => (i.getAttribute('placeholder') ?? '').includes('可选补充要求'))!
    expect(hintInputB.value).toBe('')
    expect(mountContainer.querySelector('#calibration-kw-boss')).not.toBeNull()

    // Trigger Diff on B -> extraHint must NOT leak from A
    await act(async () => {
      mountContainer.querySelector('[data-testid="run-calibration-diff-btn"]')!.click()
      await Promise.resolve()
    })
    expect(calibratePayloads).toHaveLength(1)
    expect(calibratePayloads[0]!.extraHint).toBeUndefined()

    // Switch to 0-sample Job C -> trying to run Diff MUST NOT fire request with A's stale extraHint
    await act(async () => {
      mountContainer.querySelector('[data-testid="calibration-job-card-空岗位"]')!.click()
    })
    await act(async () => {
      mountContainer.querySelector('[data-testid="calibration-tab-diff"]')!.click()
    })
    const diffRunBtnC = mountContainer
      .querySelectorAll('button')
      .find((b) => b.textContent.includes('立即生成修订建议与 Diff'))!
    await act(async () => {
      diffRunBtnC.click()
      await Promise.resolve()
    })
    expect(calibratePayloads).toHaveLength(1)

    // Late AI polish on A MUST be discarded after switching to B
    await act(async () => {
      mountContainer.querySelector('[data-testid="calibration-job-card-系统工程师-互感器"]')!.click()
    })
    await act(async () => {
      mountContainer.querySelector('[data-testid="calibration-tab-master"]')!.click()
    })
    const polishBtn = mountContainer
      .querySelectorAll('button')
      .find((b) => b.textContent.includes('AI 润色'))!
    await act(async () => {
      polishBtn.click()
    })
    await act(async () => {
      mountContainer.querySelector('[data-testid="calibration-job-card-客户经理"]')!.click()
    })
    await act(async () => {
      resolvePolish({
        prompt: 'A专用润色正文',
        mode: 'polish',
        provider: 'mock',
        model: 'offline',
        usedCandidateContextCount: 0
      })
      await Promise.resolve()
    })
    const textareaAfterPolish = mountContainer.querySelector('textarea')!
    expect(textareaAfterPolish.value).toBe('原稿客户经理')

    // Late Rollback on A MUST be discarded after switching to B
    await act(async () => {
      mountContainer.querySelector('[data-testid="calibration-job-card-系统工程师-互感器"]')!.click()
    })
    await act(async () => {
      mountContainer.querySelector('[data-testid="calibration-tab-history"]')!.click()
    })
    const rollbackBtn = mountContainer
      .querySelectorAll('button')
      .find((b) => b.textContent.includes('回滚至此版'))!
    await act(async () => {
      rollbackBtn.click()
    })
    await act(async () => {
      mountContainer.querySelector('[data-testid="calibration-job-card-客户经理"]')!.click()
    })
    await act(async () => {
      mountContainer.querySelector('[data-testid="calibration-tab-master"]')!.click()
    })
    await act(async () => {
      resolveRollback({ ...recA, version: 3, prompt: 'A旧稿v1' })
      await Promise.resolve()
    })
    expect(mountContainer.querySelector('textarea')!.value).toBe('原稿客户经理')

    // Close & reopen clears extraHint
    await setControlledValue(
      mountContainer
        .querySelectorAll('input')
        .find((i) => (i.getAttribute('placeholder') ?? '').includes('可选补充要求'))!,
      '关闭前填写的提示'
    )
    await renderDrawer(false, null)
    await renderDrawer(true, '客户经理')
    const hintAfterReopen = mountContainer
      .querySelectorAll('input')
      .find((i) => (i.getAttribute('placeholder') ?? '').includes('可选补充要求'))!
    expect(hintAfterReopen.value).toBe('')
  })

  it('T8 (P0-3): disables job-switching controls during in-flight save and discards late save resolve/reject after reopen', async () => {
    let resolveSave!: (rec: JobPromptRecord) => void
    let rejectSave!: (err: Error) => void
    let saveMode: 'resolve' | 'reject' = 'resolve'

    const recA = makePromptItem({
      jobKey: 'zhilian:CC836842350J40905122310',
      platform: 'zhilian',
      jobTitle: '系统工程师-互感器',
      prompt: '原稿A',
      version: 1
    })
    const recB = makePromptItem({
      jobKey: 'all:title:客户经理-2b27e8ac',
      platform: 'all',
      jobTitle: '客户经理',
      prompt: '原稿B',
      version: 4
    })
    const items = [recA, recB]
    const cands = [
      makeCandidate({
        uid: 'a1',
        jobTitle: '系统工程师-互感器',
        jobKey: 'zhilian:CC836842350J40905122310',
        platform: 'zhilian',
        humanVerdict: 'false_positive',
        calibrationNote: '误报A'
      }),
      makeCandidate({
        uid: 'b1',
        jobTitle: '客户经理',
        platform: 'boss',
        accountId: 'boss_acc_1',
        humanVerdict: 'false_positive',
        calibrationNote: '误报B'
      })
    ]

    const renderWith = async (open: boolean, initialJobTitle: string | null) => {
      await act(async () => {
        if (!root) root = createRoot(mountContainer as unknown as Element)
        root.render(
          createElement(CalibrationDiffDrawer, {
            open,
            initialTab: 'diff',
            initialJobTitle,
            isDemoMode: false,
            items,
            availableJobs: [],
            candidates: cands,
            syncingLive: false,
            liveSyncError: null,
            onSyncLiveJobs: async () => undefined,
            onCalibratePrompt: async (p) => ({
              revisedPrompt: `新版${p.jobTitle}`,
              changeSummary: [`改${p.jobTitle}`],
              usedFeedbackCount: p.feedbackItems.length,
              provider: 'mock',
              model: 'offline'
            }),
            onSavePrompt: () =>
              new Promise<JobPromptRecord>((resolve, reject) => {
                if (saveMode === 'resolve') resolveSave = resolve
                else rejectSave = reject
              }),
            onDeletePrompt: async () => undefined,
            onClose: () => undefined
          })
        )
      })
    }

    await renderWith(true, '系统工程师-互感器')
    // Generate Diff on A and click confirm-apply -> save is in-flight
    await act(async () => {
      mountContainer
        .querySelectorAll('button')
        .find((b) => b.textContent.includes('立即生成修订建议与 Diff'))!
        .click()
      await Promise.resolve()
    })
    await act(async () => {
      mountContainer.querySelector('[data-testid="confirm-apply-diff-btn"]')!.click()
    })

    // While saving: Job B card, manual-add button, and filter buttons MUST be disabled!
    expect(mountContainer.querySelector('[data-testid="calibration-job-card-客户经理"]')!.disabled).toBe(true)
    expect(mountContainer.querySelector('[data-testid="add-manual-job-btn"]')!.disabled).toBe(true)
    expect(mountContainer.querySelector('[data-testid="calibration-platform-filter-boss"]')!.disabled).toBe(true)

    // Close & reopen directly onto Job B while Job A's save is still pending, then generate Diff on B
    await renderWith(false, null)
    await renderWith(true, '客户经理')
    await act(async () => {
      mountContainer
        .querySelectorAll('button')
        .find((b) => b.textContent.includes('立即生成修订建议与 Diff'))!
        .click()
      await Promise.resolve()
    })
    expect(mountContainer.querySelector('[data-testid="calibration-diff-view"]')?.textContent).toContain(
      '新版客户经理'
    )

    // Now resolve Job A's stale save -> MUST NOT jump back to A or wipe B's Diff!
    await act(async () => {
      resolveSave({ ...recA, prompt: '新版系统工程师-互感器', version: 2 })
      await Promise.resolve()
    })
    expect(mountContainer.querySelector('[data-testid="calibration-diff-view"]')?.textContent).toContain(
      '新版客户经理'
    )

    // Also test stale save REJECTION does not display Job A's error on Job B
    saveMode = 'reject'
    await renderWith(false, null)
    await renderWith(true, '系统工程师-互感器')
    await act(async () => {
      mountContainer
        .querySelectorAll('button')
        .find((b) => b.textContent.includes('立即生成修订建议与 Diff'))!
        .click()
      await Promise.resolve()
    })
    await act(async () => {
      mountContainer.querySelector('[data-testid="confirm-apply-diff-btn"]')!.click()
    })
    await renderWith(false, null)
    await renderWith(true, '客户经理')
    await act(async () => {
      rejectSave(new Error('保存A出错'))
      await Promise.resolve()
    })
    expect(mountContainer.querySelector('[data-testid="calibration-error"]')).toBeNull()
  })

  it('T9 (P0-4): all RecruitingReviewTab entries preserve account 2 identity, unified row is never hijacked by account 1, and bare ambiguous title prompts disambiguation', async () => {
    const recAcc1 = makePromptItem({
      jobKey: 'boss@boss_acc_1:BK1',
      platform: 'boss',
      accountId: 'boss_acc_1',
      accountLabel: '账号1',
      jobId: 'BK1',
      jobTitle: '客户经理',
      prompt: '账号1原稿',
      calibrationStatus: 'calibrating',
      version: 5
    })
    const recAcc2 = makePromptItem({
      jobKey: 'boss@boss_acc_2:BK2',
      platform: 'boss',
      accountId: 'boss_acc_2',
      accountLabel: '账号2',
      jobId: 'BK2',
      jobTitle: '客户经理',
      prompt: '账号2原稿',
      calibrationStatus: 'calibrating',
      version: 2
    })
    const recUnified = makePromptItem({
      jobKey: 'all:title:客户经理-2b27e8ac',
      platform: 'all',
      jobId: null,
      jobTitle: '客户经理',
      prompt: '统一主画像原稿',
      calibrationStatus: 'calibrated',
      version: 4
    })

    const candX = makeCandidate({
      uid: 'X',
      name: 'X先生',
      jobTitle: '客户经理',
      jobKey: 'boss@boss_acc_1:BK1',
      platform: 'boss',
      accountId: 'boss_acc_1',
      humanVerdict: 'false_positive',
      calibrationNote: 'HR理由X'
    })
    const candY = makeCandidate({
      uid: 'Y',
      name: 'Y先生',
      jobTitle: '客户经理',
      jobKey: 'boss@boss_acc_2:BK2',
      platform: 'boss',
      accountId: 'boss_acc_2',
      humanVerdict: 'false_positive',
      calibrationNote: 'HR理由Y'
    })

    // 9a. Coexisting account 1 (calibrating, sorts FIRST) + unified all (calibrated, sorts SECOND):
    // clicking unified row MUST select unified row (NEVER hijacked by account 1)
    const sentPayloads: JobPromptCalibrateRequest[] = []
    await act(async () => {
      root = createRoot(mountContainer as unknown as Element)
      root.render(
        createElement(CalibrationDiffDrawer, {
          open: true,
          initialTab: 'diff',
          initialJobTitle: '客户经理',
          isDemoMode: false,
          items: [recAcc1, recUnified],
          availableJobs: [],
          candidates: [candX, candY],
          syncingLive: false,
          liveSyncError: null,
          onSyncLiveJobs: async () => undefined,
          onCalibratePrompt: async (p) => {
            sentPayloads.push(p)
            return {
              revisedPrompt: 'ok',
              changeSummary: ['ok'],
              usedFeedbackCount: p.feedbackItems.length,
              provider: 'mock',
              model: 'offline'
            }
          },
          onSavePrompt: async () => recUnified,
          onDeletePrompt: async () => undefined,
          onClose: () => undefined
        })
      )
    })

    // Bare initialJobTitle with 2 coexisting same-name rows -> disambiguation banner shown (not silent Account 1)
    expect(
      mountContainer.querySelector('[data-testid="calibration-ambiguous-target-banner"]')
    ).not.toBeNull()

    // Click unified row card `calibration-job-card-客户经理` -> MUST select unified `all:title:客户经理-...`
    await act(async () => {
      mountContainer.querySelector('[data-testid="calibration-job-card-客户经理"]')!.click()
    })
    await act(async () => {
      mountContainer
        .querySelectorAll('button')
        .find((b) => b.textContent.includes('立即生成修订建议与 Diff'))!
        .click()
      await Promise.resolve()
    })
    expect(sentPayloads).toHaveLength(1)
    expect(sentPayloads[0]!.jobKey).toBe('all:title:客户经理-2b27e8ac')
    expect(sentPayloads[0]!.feedbackItems.map((i) => i.uid).sort()).toEqual(['X', 'Y'])

    // 9b. Real RecruitingReviewTab filtered to account 2 -> topbar / bottom bar / quick popover / shortcut P ALL target boss_acc_2 & send ONLY Y
    const tabPayloads: JobPromptCalibrateRequest[] = []
    const batches = buildFallbackCaptureBatches([candX, candY])
    const mockApiClient = {
      listJobPrompts: async () => ({
        items: [recAcc1, recAcc2],
        availableJobs: [],
        historicalStandards: [],
        archivedJobs: []
      }),
      listRounds: async () => [],
      getRound: async () => createDemoRound(),
      listTalentPool: async () => ({ items: [] }),
      listBatches: async () => ({ batches, totalBatchEntries: 2, runningCount: 0 }),
      getHealth: async () => createDemoDiagnostics(),
      getZhiyuResultsSummary: async () => ({ lastSyncAt: null, jobs: [] }),
      calibrateJobPrompt: async (p: JobPromptCalibrateRequest) => {
        tabPayloads.push(p)
        return {
          revisedPrompt: 'ok',
          changeSummary: ['ok'],
          usedFeedbackCount: p.feedbackItems.length,
          provider: 'mock',
          model: 'offline'
        }
      },
      updateCandidate: async () => createDemoRound(),
      calibrateTalentCandidate: async () => ({}) as TalentPoolIndexEntry,
      pushZhiyuBatch: async () => ({}) as never,
      reconcileZhiyuTransaction: async () => ({}) as never
    } as unknown as RecruitingApiClient

    await act(async () => {
      root?.unmount()
      root = createRoot(mountContainer as unknown as Element)
      root.render(createElement(RecruitingReviewTab, { apiClient: mockApiClient, isActive: false }))
      await Promise.resolve()
      await Promise.resolve()
    })

    // Filter to account 2
    const acc2FilterBtn = mountContainer.querySelector(
      '[data-testid="review-account-filter-boss:boss_acc_2"]'
    )
    expect(acc2FilterBtn).not.toBeNull()
    await act(async () => {
      acc2FilterBtn!.click()
      await Promise.resolve()
    })

    const verifyEntryOpensAccount2 = async (trigger: () => Promise<void>) => {
      const before = tabPayloads.length
      await trigger()
      const diffTab = mountContainer.querySelector('[data-testid="calibration-tab-diff"]')
      if (diffTab) {
        await act(async () => {
          diffTab.click()
          await Promise.resolve()
        })
      }
      const runBtn = mountContainer
        .querySelectorAll('button')
        .find((b) => b.textContent.includes('立即生成修订建议与 Diff'))
      expect(runBtn).toBeTruthy()
      await act(async () => {
        runBtn!.click()
        await Promise.resolve()
      })
      expect(tabPayloads.length).toBe(before + 1)
      expect(tabPayloads.at(-1)!.jobKey).toBe('boss@boss_acc_2:BK2')
      expect(tabPayloads.at(-1)!.accountId).toBe('boss_acc_2')
      expect(tabPayloads.at(-1)!.feedbackItems.map((f) => f.uid)).toEqual(['Y'])
      await act(async () => {
        mountContainer.querySelector('[data-testid="close-calibration-drawer-btn"]')!.click()
        await Promise.resolve()
      })
    }

    // Entry 1: Topbar "优化画像"
    await verifyEntryOpensAccount2(async () => {
      await act(async () => {
        mountContainer.querySelector('[data-testid="strip-open-diff-btn"]')!.click()
        await Promise.resolve()
      })
    })
    // Entry 2: Bottom CalibrationBar "去优化画像"
    await verifyEntryOpensAccount2(async () => {
      await act(async () => {
        mountContainer.querySelector('[data-testid="cal-bar-optimize-btn"]')!.click()
        await Promise.resolve()
      })
    })
    // Entry 3: Quick calibration popover "去优化"
    await verifyEntryOpensAccount2(async () => {
      await act(async () => {
        mountContainer.querySelector('[data-testid="quick-cal-mismatch-btn"]')!.click()
        await Promise.resolve()
      })
      await act(async () => {
        mountContainer.querySelector('[data-testid="quick-cal-open-diff-btn"]')!.click()
        await Promise.resolve()
      })
    })
    // Entry 4: Keyboard shortcut P
    await verifyEntryOpensAccount2(async () => {
      await act(async () => {
        globalThis.window.dispatchEvent(new FakeEvent('keydown', { key: 'p', bubbles: true }) as unknown as Event)
        await Promise.resolve()
      })
    })
  })

  it('T10 (P0-5 & P1-1): Zhiyu business feedback preserves accountId/jobKey, isolates across accounts, preserves override on reopen, and reloads prompt when exiting manual mode', async () => {
    // 10a. Real ZhiyuFeedbackSyncService emits jobTitle, jobKey, accountId on rejectFeedbackSamples & composite dedupes
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-item-573-zhiyu-'))
    tmpDirs.push(dir)
    const cache = {
      version: 1,
      updatedAt: '2026-12-22T00:00:00.000Z',
      lastSyncAt: '2026-12-22T00:00:00.000Z',
      lastAttemptAt: '2026-12-22T00:00:00.000Z',
      lastError: null,
      batches: {},
      byCandidateKey: {
        'boss:Y': {
          batchId: 'Z2',
          batchUrl: null,
          aggregatedStatus: 'reject',
          reviewerCount: 1,
          primaryReviewerName: '模拟面试官',
          primaryNote: '仅属账号2的业务评语',
          latestUpdatedAt: '2026-12-22T00:00:00.000Z',
          reviewers: [
            {
              status: 'reject',
              note: '仅属账号2的业务评语',
              reviewerName: '模拟面试官',
              updatedAt: '2026-12-22T00:00:00.000Z'
            }
          ],
          syncedAt: '2026-12-22T00:00:00.000Z',
          matchMethod: 'uid_exact'
        }
      }
    }
    await fs.writeFile(path.join(dir, 'zhiyu-screening-cache.json'), JSON.stringify(cache), 'utf8')
    const svc = new ZhiyuFeedbackSyncService({
      configStore: { getWorkbenchDir: () => dir } as unknown as ConfigStore,
      talentPoolStore: {
        listTalentPool: async () => ({
          items: [
            {
              uid: 'Y',
              platform: 'boss',
              name: 'Y先生',
              accountId: 'boss_acc_2',
              latestJobKey: 'boss@boss_acc_2:BK2',
              latestJobTitle: '客户经理',
              latestDecision: 'recommend'
            }
          ]
        })
      } as unknown as TalentPoolStore,
      zhiyuClient: {} as unknown as ZhiyuClient
    })

    const globalSummaries: JobZhiyuConversionSummary[] = await svc.buildJobConversionSummaries({})
    expect(globalSummaries).toHaveLength(1)
    expect(globalSummaries[0]!.rejectFeedbackSamples[0]).toMatchObject({
      uid: 'Y',
      platform: 'boss',
      accountId: 'boss_acc_2',
      jobKey: 'boss@boss_acc_2:BK2',
      jobTitle: '客户经理'
    })

    const candX = makeCandidate({
      uid: 'X',
      name: 'X先生',
      jobTitle: '客户经理',
      jobKey: 'boss@boss_acc_1:BK1',
      platform: 'boss',
      accountId: 'boss_acc_1',
      humanVerdict: 'false_positive',
      calibrationNote: '账号1理由'
    })
    const candY = makeCandidate({
      uid: 'Y',
      name: 'Y先生',
      jobTitle: '客户经理',
      jobKey: 'boss@boss_acc_2:BK2',
      platform: 'boss',
      accountId: 'boss_acc_2',
      humanVerdict: 'false_positive',
      calibrationNote: '账号2理由'
    })

    // Extracting business feedback for Account 1 MUST strictly exclude Account 2's Y (even if sample lacks accountId and recovers via local Y!)
    const acc1Summary = extractZhiyuRejectFeedbackSummary({
      candidates: [candX, candY],
      jobTitle: '客户经理',
      platform: 'boss',
      accountId: 'boss_acc_1',
      jobKey: 'boss@boss_acc_1:BK1',
      summarySamples: [
        globalSummaries[0]!.rejectFeedbackSamples[0]!,
        {
          ...globalSummaries[0]!.rejectFeedbackSamples[0]!,
          uid: 'ORPHAN_NO_ACC',
          accountId: undefined,
          jobKey: undefined
        }
      ],
      existingHrFeedback: collectCalibrationFeedbackItems([candX, candY], '客户经理', {
        platform: 'boss',
        accountId: 'boss_acc_1'
      })
    })
    expect(acc1Summary.items.map((i) => i.uid)).toEqual(['X'])
    expect(acc1Summary.excludedUnattributedCount).toBe(1)

    // 10b. P1-1: Reopening drawer with initialFeedbackOverride after switching away and closing MUST preserve business feedback
    const items = [
      makePromptItem({ jobKey: 'zhilian:CC1', platform: 'zhilian', jobTitle: '系统工程师-互感器', prompt: '原稿A' }),
      makePromptItem({ jobKey: 'all:title:客户经理-2b27e8ac', platform: 'all', jobTitle: '客户经理', prompt: '原稿B' })
    ]
    const overrideItem: CalibrationFeedbackItem = {
      uid: 'Y',
      name: '业务Y',
      jobTitle: '客户经理',
      platform: 'boss',
      accountId: 'boss_acc_2',
      aiDecision: 'recommend',
      humanVerdict: 'false_positive',
      calibrationNote: '业务驳回理由',
      source: 'zhiyu_business_reject',
      reviewerName: '张总监'
    }

    const renderReopen = async (
      open: boolean,
      initialJobTitle: string | null,
      override: CalibrationFeedbackItem[] | null,
      initialTab: 'master' | 'diff' = 'diff'
    ) => {
      await act(async () => {
        if (!root) root = createRoot(mountContainer as unknown as Element)
        root.render(
          createElement(CalibrationDiffDrawer, {
            open,
            initialTab,
            initialJobTitle,
            initialFeedbackOverride: override,
            isDemoMode: false,
            items,
            availableJobs: [],
            candidates: [candX],
            syncingLive: false,
            liveSyncError: null,
            onSyncLiveJobs: async () => undefined,
            onSavePrompt: async () => items[1]!,
            onDeletePrompt: async () => undefined,
            onClose: () => undefined
          })
        )
      })
    }

    await renderReopen(true, '客户经理', [overrideItem])
    expect(mountContainer.textContent).toContain('业务Y')
    // Switch to Job A, close, and reopen on Job B with business override
    await act(async () => {
      mountContainer.querySelector('[data-testid="calibration-job-card-系统工程师-互感器"]')!.click()
    })
    await renderReopen(false, null, null)
    await renderReopen(true, '客户经理', [overrideItem])
    expect(mountContainer.textContent).toContain('业务Y')
    expect(mountContainer.querySelector('[data-testid="diff-feedback-zhiyu-badge"]')).not.toBeNull()

    // 10c. P1-1: Exiting manual mode back to original Job A MUST reload Job A's prompt (not leave textarea empty)
    await renderReopen(false, null, null, 'master')
    await renderReopen(true, '系统工程师-互感器', null, 'master')
    expect(mountContainer.querySelector('textarea')!.value).toBe('原稿A')
    await act(async () => {
      mountContainer.querySelector('[data-testid="add-manual-job-btn"]')!.click()
    })
    expect(mountContainer.querySelector('textarea')!.value).toBe('')
    await act(async () => {
      mountContainer.querySelector('[data-testid="calibration-job-card-系统工程师-互感器"]')!.click()
    })
    expect(mountContainer.querySelector('textarea')!.value).toBe('原稿A')
  })

  it('T11 (P0-6 & P0-7): CaptureBatchStore never backfills majority jobTitle onto empty-title records, legacy single-platform locks platform & real jobId, and dirty override is rejected', async () => {
    // 11a. Real CaptureBatchStore.listCaptureBatches() with 1 valid + 4 empty/null/undefined/spaces records at identical timestamp
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-item-573-batch-'))
    tmpDirs.push(dir)
    const ts = '2026-12-22T01:00:00.000Z'
    const poolItems = ['客户经理', null, undefined, '', '   '].map((job, i) => ({
      uid: `batch${i}`,
      dirName: `dir-${i}`,
      platform: 'boss' as const,
      accountId: 'boss_acc_1',
      name: `测试${i}`,
      candidateRef: null,
      candidateId: null,
      resumeId: null,
      city: null,
      education: null,
      experienceYears: null,
      currentTitle: null,
      company: null,
      latestJobTitle: (job ?? null) as string | null,
      latestJobKey: i === 0 ? 'boss@boss_acc_1:BK1' : null,
      latestRoundId: null,
      latestHumanVerdict: 'false_positive' as const,
      latestDecision: 'reject' as const,
      latestAiDecision: 'recommend' as const,
      latestScore: 95,
      latestSummary: '摘要',
      latestDraftReason: `初筛${i}`,
      latestCalibrationNote: `校准${i}`,
      evaluationCount: 1,
      hasOriginalResume: false,
      originalResumeSha256: null,
      originalResumeCharCount: null,
      originalResumeArchivedAt: null,
      attachmentVerified: false,
      attachmentFilename: null,
      attachmentSha256: null,
      firstSeenAt: ts,
      updatedAt: ts
    })) as TalentPoolIndexEntry[]

    const batchStore = new CaptureBatchStore({
      configStore: {
        getWorkbenchDir: () => dir,
        listRounds: async () => [],
        listPushTransactions: async () => []
      } as unknown as ConfigStore,
      talentPoolStore: {
        ensureHydratedOnce: async () => undefined,
        listTalentPool: async () => ({ items: poolItems })
      } as unknown as TalentPoolStore
    })

    const listed = await batchStore.listCaptureBatches()
    const batchCandidates = listed.batches.flatMap((b) => b.candidates)
    expect(filterCandidatesForCalibrationScope(batchCandidates, '客户经理').map((c) => c.uid)).toEqual([
      'batch0'
    ])
    expect(collectCalibrationFeedbackSummary(batchCandidates, '客户经理').items.map((c) => c.uid)).toEqual([
      'batch0'
    ])

    // 11b. Dirty empty/null/missing jobTitle feedback items MUST fail-closed in isCalibrationFeedbackItemMatchingScope
    for (const badTitle of [undefined, '', '   ']) {
      expect(
        isCalibrationFeedbackItemMatchingScope(
          {
            uid: 'dirty-1',
            jobTitle: badTitle,
            platform: 'boss',
            accountId: 'boss_acc_1',
            aiDecision: 'recommend',
            humanVerdict: 'false_positive',
            calibrationNote: '脏数据'
          },
          '客户经理'
        )
      ).toBe(false)
    }

    // 11c. P0-6: Legacy single-platform record (`zhilian:CC836842350J40905122310`) locks platform & real jobId even under "all" filter
    const legacyRec = makePromptItem({
      jobKey: 'zhilian:CC836842350J40905122310',
      platform: 'zhilian',
      jobId: 'CC836842350J40905122310',
      jobTitle: '系统工程师-互感器',
      prompt: '智联旧口径'
    })
    const legacyScenarios: ReviewCandidate[] = [
      makeCandidate({
        uid: 'A1',
        name: '智联本岗',
        jobTitle: '系统工程师-互感器',
        jobKey: 'zhilian:CC836842350J40905122310',
        platform: 'zhilian',
        accountId: 'default',
        humanVerdict: 'false_positive',
        calibrationNote: '合法智联样本'
      }),
      makeCandidate({
        uid: 'opposite',
        name: 'BOSS同名',
        jobTitle: '系统工程师-互感器',
        jobKey: 'boss@boss_acc_1:AK2',
        platform: 'boss',
        accountId: 'boss_acc_1',
        humanVerdict: 'false_positive',
        calibrationNote: '跨平台样本'
      }),
      makeCandidate({
        uid: 'secondary',
        name: '智联副号',
        jobTitle: '系统工程师-互感器',
        jobKey: 'zhilian@acc2:123',
        platform: 'zhilian',
        accountId: 'acc2',
        humanVerdict: 'false_positive',
        calibrationNote: '跨账号跨ID样本'
      }),
      makeCandidate({
        uid: 'differentId',
        name: '智联另一职位ID',
        jobTitle: '系统工程师-互感器',
        jobKey: 'zhilian:OTHER',
        platform: 'zhilian',
        accountId: 'default',
        humanVerdict: 'false_positive',
        calibrationNote: '不同职位ID样本'
      })
    ]

    const legacyPayloads: JobPromptCalibrateRequest[] = []
    await act(async () => {
      root = createRoot(mountContainer as unknown as Element)
      root.render(
        createElement(CalibrationDiffDrawer, {
          open: true,
          initialTab: 'diff',
          initialJobTitle: '系统工程师-互感器',
          initialPlatformFilter: 'all',
          isDemoMode: false,
          items: [legacyRec],
          availableJobs: [],
          candidates: legacyScenarios,
          syncingLive: false,
          liveSyncError: null,
          onSyncLiveJobs: async () => undefined,
          onCalibratePrompt: async (p) => {
            legacyPayloads.push(p)
            return {
              revisedPrompt: 'ok',
              changeSummary: ['ok'],
              usedFeedbackCount: p.feedbackItems.length,
              provider: 'mock',
              model: 'offline'
            }
          },
          onSavePrompt: async () => legacyRec,
          onDeletePrompt: async () => undefined,
          onClose: () => undefined
        })
      )
    })

    await act(async () => {
      mountContainer
        .querySelectorAll('button')
        .find((b) => b.textContent.includes('立即生成修订建议与 Diff'))!
        .click()
      await Promise.resolve()
    })
    expect(legacyPayloads).toHaveLength(1)
    expect(legacyPayloads[0]!.platform).toBe('zhilian')
    expect(legacyPayloads[0]!.feedbackItems.map((i) => i.uid)).toEqual(['A1'])

    // 11d. P0-6: Scoped `boss@boss_acc_1:BK1` excludes same-account different real jobId `boss@boss_acc_1:NOTBK1`
    const scopedOnly = filterCandidatesForCalibrationScope(
      [
        makeCandidate({
          uid: 'X',
          jobTitle: '客户经理',
          jobKey: 'boss@boss_acc_1:BK1',
          platform: 'boss',
          accountId: 'boss_acc_1',
          humanVerdict: 'false_positive'
        }),
        makeCandidate({
          uid: 'NOTBK1_CAND',
          jobTitle: '客户经理',
          jobKey: 'boss@boss_acc_1:NOTBK1',
          platform: 'boss',
          accountId: 'boss_acc_1',
          humanVerdict: 'false_positive'
        })
      ],
      '客户经理',
      { platform: 'boss', accountId: 'boss_acc_1', jobKey: 'boss@boss_acc_1:BK1' }
    )
    expect(scopedOnly.map((c) => c.uid)).toEqual(['X'])

    // 11e. P0-7: Legacy round fallback in RecruitingReviewTab NEVER backfills round.jobContext.title onto null/undefined/empty/blank jobTitle records
    const legacyRoundPayloads: JobPromptCalibrateRequest[] = []
    const dirtyRoundCandidates: ReviewCandidate[] = [
      { ...makeCandidate({ uid: 'dirty0', humanVerdict: 'false_positive', calibrationNote: '脏0', platform: 'boss', accountId: 'boss_acc_1' }), jobTitle: null },
      { ...makeCandidate({ uid: 'dirty1', humanVerdict: 'false_positive', calibrationNote: '脏1', platform: 'boss', accountId: 'boss_acc_1' }), jobTitle: undefined },
      { ...makeCandidate({ uid: 'dirty2', humanVerdict: 'false_positive', calibrationNote: '脏2', platform: 'boss', accountId: 'boss_acc_1' }), jobTitle: '' },
      { ...makeCandidate({ uid: 'dirty3', humanVerdict: 'false_positive', calibrationNote: '脏3', platform: 'boss', accountId: 'boss_acc_1' }), jobTitle: '   ' },
      makeCandidate({
        uid: 'B1',
        name: '真实B1',
        jobTitle: '客户经理',
        jobKey: 'boss@boss_acc_1:BK1',
        platform: 'boss',
        accountId: 'boss_acc_1',
        humanVerdict: 'false_positive',
        calibrationNote: '真实理由B1'
      })
    ]
    const legacyRoundClient = {
      listJobPrompts: async () => ({
        items: [
          makePromptItem({
            jobKey: 'all:title:客户经理-2b27e8ac',
            platform: 'all',
            jobTitle: '客户经理',
            prompt: '原稿B'
          })
        ],
        availableJobs: [],
        historicalStandards: [],
        archivedJobs: []
      }),
      listRounds: async () => [
        { roundId: 'r-legacy-1', jobTitle: '客户经理', platform: 'boss', updatedAt: ts }
      ],
      getRound: async () => ({
        ...createDemoRound(),
        roundId: 'r-legacy-1',
        platform: 'boss' as const,
        jobContext: { key: 'all:title:客户经理-2b27e8ac', title: '客户经理' },
        candidates: dirtyRoundCandidates
      }),
      getHealth: async () => createDemoDiagnostics(),
      getZhiyuResultsSummary: async () => ({ lastSyncAt: null, jobs: [] }),
      calibrateJobPrompt: async (p: JobPromptCalibrateRequest) => {
        legacyRoundPayloads.push(p)
        return {
          revisedPrompt: 'ok',
          changeSummary: ['ok'],
          usedFeedbackCount: p.feedbackItems.length,
          provider: 'mock',
          model: 'offline'
        }
      },
      updateCandidate: async () => createDemoRound(),
      pushZhiyuBatch: async () => ({}) as never,
      reconcileZhiyuTransaction: async () => ({}) as never
    } as unknown as RecruitingApiClient

    await act(async () => {
      root?.unmount()
      root = createRoot(mountContainer as unknown as Element)
      root.render(createElement(RecruitingReviewTab, { apiClient: legacyRoundClient, isActive: false }))
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
    })
    const openDiffBtn = mountContainer.querySelector('[data-testid="strip-open-diff-btn"]')
    expect(openDiffBtn).not.toBeNull()
    await act(async () => {
      openDiffBtn!.click()
      await Promise.resolve()
    })
    const diffTabBtn = mountContainer.querySelector('[data-testid="calibration-tab-diff"]')
    if (diffTabBtn) {
      await act(async () => {
        diffTabBtn.click()
        await Promise.resolve()
      })
    }
    const runLegacyRoundDiff = mountContainer
      .querySelectorAll('button')
      .find((b) => b.textContent.includes('立即生成修订建议与 Diff'))
    expect(runLegacyRoundDiff).toBeTruthy()
    await act(async () => {
      runLegacyRoundDiff!.click()
      await Promise.resolve()
    })
    expect(legacyRoundPayloads).toHaveLength(1)
    expect(legacyRoundPayloads[0]!.feedbackItems.map((i) => i.uid)).toEqual(['B1'])
  })

  it('T12 (P0-8): real HTTP POST /api/recruiting/job-prompts/calibrate enforces full fail-closed validation (including legacy base-payload replay) with 0 LLM calls', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-item-573-http-'))
    tmpDirs.push(dir)
    const configStore = new ConfigStore({ hrWorkspace: dir })
    const jobPromptStore = new JobPromptStore({ configStore })
    const coordinator = new ChannelSessionCoordinator({
      liepinSessionPath: path.join(dir, 'liepin-session.json'),
      hrWorkspace: dir
    })
    const secretStore = new SecretStore({ filePath: path.join(dir, 'secrets.json') })
    const zhiyuClient = new ZhiyuClient({ configStore, secretStore, origin: 'https://zhiyu.example.com' })
    const llmCalls: string[] = []
    const router = createRecruitingHttpRouter({
      configStore,
      jobPromptStore,
      jobPromptGenerator: new JobPromptGenerator({
        customCalibrator: async (ctx) => {
          llmCalls.push(ctx.userPrompt)
          return {
            provider: 'mock',
            model: 'offline',
            rawText: JSON.stringify({
              revisedPrompt: '修订后画像',
              changeSummary: ['测试修订']
            })
          }
        }
      }),
      coordinator,
      zhiyuClient
    })

    const sendCal = (body: Record<string, unknown>) =>
      router.handleRequest({
        method: 'POST',
        path: '/api/recruiting/job-prompts/calibrate',
        body
      })

    const scopedTarget = {
      jobKey: 'boss@boss_acc_1:BK1',
      jobTitle: '客户经理',
      platform: 'boss',
      accountId: 'boss_acc_1',
      currentPrompt: '客户经理原稿'
    }
    const validItem = {
      uid: 'ok-1',
      jobTitle: '客户经理',
      jobKey: 'boss@boss_acc_1:BK1',
      platform: 'boss',
      accountId: 'boss_acc_1',
      aiDecision: 'recommend',
      humanVerdict: 'false_positive',
      calibrationNote: '正常手写'
    }

    // 1. Replay exact baseline 1dfa122 base-payload.json shape (20 unattributed cross-job samples sent to 客户经理)
    const legacyBasePayload = {
      jobKey: 'all:title:客户经理-2b27e8ac',
      jobTitle: '客户经理',
      currentPrompt: '原稿客户经理',
      feedbackItems: Array.from({ length: 20 }, (_, i) => ({
        uid: `A${i}`,
        name: i === 0 ? '许先生' : `A${i}先生`,
        aiDecision: 'recommend',
        humanVerdict: 'false_positive',
        calibrationNote: '缺乏互感器交流电流采样',
        source: 'hr_calibration'
      }))
    }
    const baseReplayRes = await sendCal(legacyBasePayload)
    expect(baseReplayRes.status).toBe(400)
    expect((baseReplayRes.body as { error: { code: string; message: string } }).error.code).toBe(
      'FEEDBACK_JOB_MISMATCH'
    )
    expect((baseReplayRes.body as { error: { message: string } }).error.message).toContain(
      '旧版校准样本'
    )
    expect(llmCalls).toHaveLength(0)

    // 2. All fail-closed negative variants MUST return 400 and invoke LLM 0 times
    const rejectCases: Array<[string, Record<string, unknown>]> = [
      ['wrongAccount', { ...scopedTarget, feedbackItems: [{ ...validItem, accountId: 'boss_acc_2' }] }],
      [
        'wrongAccountAndKey',
        {
          ...scopedTarget,
          feedbackItems: [{ ...validItem, accountId: 'boss_acc_2', jobKey: 'boss@boss_acc_2:BK2' }]
        }
      ],
      [
        'wrongKeySameAccount',
        { ...scopedTarget, feedbackItems: [{ ...validItem, jobKey: 'boss@boss_acc_1:BK2' }] }
      ],
      [
        'wrongKeyOnly',
        {
          ...scopedTarget,
          feedbackItems: [
            {
              uid: 'k-only',
              jobKey: 'zhilian:CC836842350J40905122310',
              aiDecision: 'recommend',
              humanVerdict: 'false_positive',
              calibrationNote: '冲突键'
            }
          ]
        }
      ],
      ['blankTitle', { ...scopedTarget, feedbackItems: [{ ...validItem, jobTitle: '' }] }],
      ['spacesTitle', { ...scopedTarget, feedbackItems: [{ ...validItem, jobTitle: '   ' }] }],
      ['nullTitle', { ...scopedTarget, feedbackItems: [{ ...validItem, jobTitle: null }] }],
      ['missingTitle', { ...scopedTarget, feedbackItems: [{ ...validItem, jobTitle: undefined }] }],
      ['missingAccountId', { ...scopedTarget, feedbackItems: [{ ...validItem, accountId: undefined }] }],
      [
        'conflictingPlatformAndKey',
        {
          jobTitle: '客户经理',
          jobKey: 'zhilian:CC836842350J40905122310',
          platform: 'boss',
          currentPrompt: '',
          feedbackItems: [validItem]
        }
      ],
      [
        'conflictingAccountAndKey',
        {
          jobTitle: '客户经理',
          jobKey: 'boss@boss_acc_1:BK1',
          platform: 'boss',
          accountId: 'boss_acc_2',
          currentPrompt: '',
          feedbackItems: [validItem]
        }
      ],
      [
        'multiAccountMixedOnLegacySinglePlatform',
        {
          jobTitle: '客户经理',
          jobKey: 'zhilian:CC1',
          platform: 'zhilian',
          currentPrompt: '',
          feedbackItems: [
            { ...validItem, uid: 'z1', platform: 'zhilian', accountId: 'default', jobKey: 'zhilian:CC1' },
            { ...validItem, uid: 'z2', platform: 'zhilian', accountId: 'acc2', jobKey: 'zhilian:CC1' }
          ]
        }
      ]
    ]

    for (const [label, payload] of rejectCases) {
      const res = await sendCal(payload)
      expect(res.status, `Expected HTTP 400 for case ${label}`).toBe(400)
      expect(llmCalls, `Expected 0 LLM calls for case ${label}`).toHaveLength(0)
    }

    // 3. Valid unified all:title:... with cross-platform same-title samples MUST return HTTP 200
    const unifiedRes = await sendCal({
      jobKey: 'all:title:客户经理-2b27e8ac',
      jobTitle: '客户经理',
      platform: 'all',
      currentPrompt: '客户经理原稿',
      feedbackItems: [
        validItem,
        {
          ...validItem,
          uid: 'z-ok',
          platform: 'zhilian',
          accountId: 'z_1',
          jobKey: 'zhilian@z_1:ZK'
        }
      ]
    })
    expect(unifiedRes.status).toBe(200)
    expect(llmCalls).toHaveLength(1)

    // 4. Valid legacy single-platform without accountId matching single-account sample with same real jobId BK1 -> HTTP 200
    const legacyOkRes = await sendCal({
      jobKey: 'boss:BK1',
      jobTitle: '客户经理',
      platform: 'boss',
      currentPrompt: '客户经理原稿',
      feedbackItems: [validItem]
    })
    expect(legacyOkRes.status).toBe(200)
    expect(llmCalls).toHaveLength(2)
  })

  it('T13 (P1-2 & P1-3): classifies historical calibrationNote===draftReason honestly without prefill/LLM misattribution, discloses full disagreements + slice, and shares dedup snapshot', async () => {
    const aiText = '只在AI中出现的初筛依据'
    const histCand = makeCandidate({
      uid: 'HIST',
      name: '历史样本',
      jobTitle: '客户经理',
      jobKey: 'boss@boss_acc_1:BK1',
      platform: 'boss',
      accountId: 'boss_acc_1',
      humanVerdict: 'false_positive',
      draftReason: aiText,
      calibrationNote: aiText
    })
    const noHrCand = makeCandidate({
      uid: 'NOHR',
      name: '空备注样本',
      jobTitle: '客户经理',
      jobKey: 'boss@boss_acc_1:BK1',
      platform: 'boss',
      accountId: 'boss_acc_1',
      humanVerdict: 'false_positive',
      draftReason: aiText,
      calibrationNote: ''
    })
    const handCand = makeCandidate({
      uid: 'HAND',
      name: '手写样本',
      jobTitle: '客户经理',
      jobKey: 'boss@boss_acc_1:BK1',
      platform: 'boss',
      accountId: 'boss_acc_1',
      humanVerdict: 'false_positive',
      draftReason: aiText,
      calibrationNote: 'HR独立评语',
      calibrationNoteSource: 'hr_manual'
    })

    // 13a. Read-only projection preserves input untouched & classifies noteOrigin honestly
    const rows = [histCand, noHrCand, handCand]
    const beforeJson = JSON.stringify(rows)
    const collected = collectCalibrationFeedbackSummary(rows, '客户经理')
    expect(JSON.stringify(rows)).toBe(beforeJson)
    expect(collected.items[0]).toMatchObject({
      uid: 'HIST',
      noteOrigin: 'legacy_copied_ai',
      calibrationNote: '',
      aiReason: aiText
    })
    expect(collected.items[1]).toMatchObject({
      uid: 'NOHR',
      noteOrigin: 'none',
      calibrationNote: '',
      aiReason: aiText
    })
    expect(collected.items[2]).toMatchObject({
      uid: 'HAND',
      noteOrigin: 'hr_manual',
      calibrationNote: 'HR独立评语',
      aiReason: aiText
    })

    // 13b. CandidateCalibrationBar does NOT prefill legacy_copied_ai & clicking quick reason chip does NOT prepend AI text
    const barPatches: Array<{ calibrationNote?: string; calibrationNoteSource?: string | null }> = []
    await act(async () => {
      root = createRoot(mountContainer as unknown as Element)
      root.render(
        createElement(CandidateCalibrationBar, {
          candidate: histCand,
          onCalibrate: (p) => barPatches.push(p)
        })
      )
    })
    const barInput = mountContainer.querySelector('input[aria-label="一句话纠偏理由"]')!
    expect(barInput.value).toBe('')
    await act(async () => {
      mountContainer
        .querySelectorAll('button')
        .find((b) => b.textContent.includes('常用理由'))!
        .click()
    })
    await act(async () => {
      mountContainer
        .querySelectorAll('button')
        .find((b) => b.textContent.includes('缺核心硬件/仪器背景'))!
        .click()
    })
    expect(barPatches).toHaveLength(1)
    expect(barPatches[0]!.calibrationNote).toBe('缺核心硬件/仪器背景')
    expect(barPatches[0]!.calibrationNoteSource).toBe('hr_manual')

    // 13b-2. ReviewWorkbench quick-cal popover also does NOT prefill legacy_copied_ai & chip click never prepends AI text
    const wbQuickPatches: Array<{ calibrationNote?: string; calibrationNoteSource?: string | null }> = []
    await act(async () => {
      root?.unmount()
      root = createRoot(mountContainer as unknown as Element)
      root.render(
        createElement(ReviewWorkbench, {
          batches: [
            {
              batchId: 'b-legacy-note',
              batchNumber: 1,
              platform: 'boss',
              accountId: 'boss_acc_1',
              jobTitle: '客户经理',
              roundId: null,
              source: 'review_round',
              createdAt: '2026-12-22T01:00:00.000Z',
              updatedAt: '2026-12-22T01:00:00.000Z',
              status: 'completed',
              candidateCount: 1,
              isLatest: true,
              candidates: [histCand]
            }
          ],
          candidates: [histCand],
          defaultPlatform: 'boss',
          isDemoMode: false,
          loading: false,
          loadError: null,
          onRetryLoad: () => undefined,
          selectedUids: new Set<string>(),
          onToggleSelect: () => undefined,
          onToggleSelectAllVisible: () => undefined,
          onClearSelection: () => undefined,
          inspectorOpen: true,
          activeCandidateUid: histCand.uid,
          activeCandidateBatchId: 'b-legacy-note',
          inspectorTab: 'resume',
          highlightedCitation: null,
          onOpenInspector: () => undefined,
          onCloseInspector: () => undefined,
          onChangeInspectorTab: () => undefined,
          onHighlightCitation: () => undefined,
          onUpdateCandidate: (_uid, patch) => wbQuickPatches.push(patch),
          onOpenPushPreview: () => undefined,
          onOpenUnknownReconcile: () => undefined,
          onOpenAttachmentPreview: () => undefined,
          onOpenZhiyuBatch: () => undefined,
          onStartQuickSourcing: () => undefined,
          onRefreshDiag: () => undefined
        })
      )
    })
    await act(async () => {
      mountContainer.querySelector('[data-testid="quick-cal-mismatch-btn"]')!.click()
    })
    const quickChipBtn = mountContainer
      .querySelectorAll('button')
      .find((b) => b.textContent.includes('缺核心硬件/仪器背景'))!
    await act(async () => {
      quickChipBtn.click()
    })
    expect(wbQuickPatches.at(-1)!.calibrationNote).toBe('缺核心硬件/仪器背景')
    expect(wbQuickPatches.at(-1)!.calibrationNote).not.toContain(aiText)
    expect(wbQuickPatches.at(-1)!.calibrationNoteSource).toBe('hr_manual')

    // 13c. Backend LLM prompt NEVER mislabels legacy_copied_ai or raw { calibrationNote===aiReason } as "HR纠偏理由"
    const capturedPrompts: string[] = []
    const gen = new JobPromptGenerator({
      customCalibrator: async (ctx) => {
        capturedPrompts.push(ctx.userPrompt)
        return {
          provider: 'mock',
          model: 'offline',
          rawText: JSON.stringify({ revisedPrompt: 'ok', changeSummary: ['ok'] })
        }
      }
    })
    await gen.calibrateFromFeedback({
      jobKey: 'all:title:客户经理-2b27e8ac',
      jobTitle: '客户经理',
      currentPrompt: '',
      feedbackItems: collected.items
    })
    const prompt1 = capturedPrompts[0]!
    expect(prompt1).toContain('1. [AI误报（AI推荐但HR不要） | AI原判:recommend] | HR判定不合适（未填写独立手写理由） | AI原初筛依据：只在AI中出现的初筛依据')
    expect(prompt1).toContain('2. [AI误报（AI推荐但HR不要） | AI原判:recommend] | HR判定不合适（未填写独立手写理由） | AI原初筛依据：只在AI中出现的初筛依据')
    expect(prompt1).toContain('3. [AI误报（AI推荐但HR不要） | AI原判:recommend] | HR纠偏理由：HR独立评语 | AI原初筛依据：只在AI中出现的初筛依据')

    // Direct raw call with calibrationNote === aiReason and no noteOrigin MUST ALSO be classified as legacy_copied_ai!
    await gen.calibrateFromFeedback({
      jobKey: 'all:title:客户经理-2b27e8ac',
      jobTitle: '客户经理',
      currentPrompt: '',
      feedbackItems: [
        {
          uid: 'RAW',
          jobTitle: '客户经理',
          platform: 'boss',
          accountId: 'boss_acc_1',
          aiDecision: 'recommend',
          humanVerdict: 'false_positive',
          calibrationNote: aiText,
          aiReason: aiText
        }
      ]
    })
    expect(capturedPrompts[1]).not.toContain('HR纠偏理由：')
    expect(capturedPrompts[1]).toContain('HR判定不合适（未填写独立手写理由）')
    expect(capturedPrompts[1]).toContain(`AI原初筛依据：${aiText}`)

    // 13d. UI renders legacy_copied_ai notice + separate AI basis, and P1-3 full disagreement + slice disclosure for 25 FP + 10 FN
    const mix35: ReviewCandidate[] = Array.from({ length: 35 }, (_, i) =>
      makeCandidate({
        uid: `M${i}`,
        name: `人选${i}`,
        jobTitle: '客户经理',
        jobKey: 'boss@boss_acc_1:BK1',
        platform: 'boss',
        accountId: 'boss_acc_1',
        humanVerdict: i < 25 ? 'false_positive' : 'false_negative',
        draftReason: aiText,
        calibrationNote: aiText
      })
    )
    const mixSummary = collectCalibrationFeedbackSummary(mix35, '客户经理')
    expect(mixSummary.totalCount).toBe(35)
    expect(mixSummary.totalDisagreements).toBe(35)
    expect(mixSummary.totalFalsePositive).toBe(25)
    expect(mixSummary.totalFalseNegative).toBe(10)
    expect(mixSummary.selectedCount).toBe(20)
    expect(mixSummary.selectedFalsePositive).toBe(20)
    expect(mixSummary.selectedFalseNegative).toBe(0)

    const mixHtml = renderToStaticMarkup(
      createElement(CalibrationDiffDrawer, {
        open: true,
        initialTab: 'diff',
        initialJobTitle: '客户经理',
        isDemoMode: false,
        items: [makePromptItem({ jobTitle: '客户经理' })],
        availableJobs: [],
        candidates: mix35,
        syncingLive: false,
        liveSyncError: null,
        onSyncLiveJobs: async () => undefined,
        onSavePrompt: async () => makePromptItem({ jobTitle: '客户经理' }),
        onDeletePrompt: async () => undefined,
        onClose: () => undefined
      })
    )
    expect(mixHtml).toContain('与 AI 初筛相同（旧版快捷操作，未确认独立 HR 理由）')
    expect(mixHtml).toContain(`AI 初筛依据：${aiText}`)
    expect(mixHtml).toMatch(
      /共 <strong[^>]*>35<\/strong> 条（共 <strong[^>]*>35<\/strong> 条分歧：误报 <strong[^>]*>25<\/strong> · 漏报 <strong[^>]*>10<\/strong>），本次送审前 <strong[^>]*>20<\/strong> 条（误报 <strong[^>]*>20<\/strong> · 漏报 <strong[^>]*>0<\/strong>/
    )

    // 13e. P1-3: Duplicate UID ("unreviewed" first, "calibrated" second) MUST NOT split metrics (0) vs feedback (1)
    const dupOrder: ReviewCandidate[] = [
      makeCandidate({
        uid: 'dup-only',
        jobTitle: '客户经理',
        jobKey: 'boss@boss_acc_1:BK1',
        platform: 'boss',
        accountId: 'boss_acc_1',
        humanVerdict: 'unreviewed',
        calibrationNote: ''
      }),
      makeCandidate({
        uid: 'dup-only',
        jobTitle: '客户经理',
        jobKey: 'boss@boss_acc_1:BK1',
        platform: 'boss',
        accountId: 'boss_acc_1',
        humanVerdict: 'false_positive',
        calibrationNote: '已校准'
      })
    ]
    const dupScoped = filterCandidatesForCalibrationScope(dupOrder, '客户经理')
    const dupMetrics = computeCalibrationMetrics(dupScoped)
    const dupFb = collectCalibrationFeedbackSummary(dupOrder, '客户经理')
    expect(dupMetrics.calibratedCount).toBe(1)
    expect(dupFb.totalCount).toBe(1)
  })
})

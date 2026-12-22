import { createHash } from 'node:crypto'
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
  aggregateUnifiedJobs,
  buildJobPromptKeyShared,
  collectCalibrationFeedbackItems,
  collectCalibrationFeedbackSummary,
  computeCalibrationMetrics,
  computeJobZhiyuMetrics,
  extractZhiyuRejectFeedbackItems,
  extractZhiyuRejectFeedbackSummary,
  filterCandidatesForCalibrationScope,
  isCalibrationFeedbackItemMatchingScope,
  scopeJobZhiyuConversionSummary
} from '../src/client/lib/calibration-utils.js'
import { createDemoDiagnostics, createDemoRound } from '../src/client/lib/demo-data.js'
import { buildFallbackCaptureBatches, dedupeCandidatesByUid } from '../src/client/lib/review-utils.js'
import type { RecruitingApiClient } from '../src/client/types.js'
import { createRecruitingHttpRouter } from '../src/host/http-api.js'
import { createRecruitingToolRegistry } from '../src/host/tools.js'
import { NodeCliRunner } from '../src/host/services/node-cli-runner.js'
import { CaptureBatchStore } from '../src/host/services/capture-batch-store.js'
import { ChannelSessionCoordinator } from '../src/host/services/channel-coordinator.js'
import { ConfigStore } from '../src/host/services/config-store.js'
import { JobPromptGenerator } from '../src/host/services/job-prompt-generator.js'
import { buildJobPromptKey, JobPromptStore } from '../src/host/services/job-prompt-store.js'
import { SecretStore } from '../src/host/services/secret-store.js'
import { TalentPoolStore } from '../src/host/services/talent-pool-store.js'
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
  PushTransaction,
  ReviewCandidate,
  ReviewRoundFile,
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
  const platform = overrides.platform ?? 'zhilian'
  const jobTitle = 'jobTitle' in overrides ? overrides.jobTitle : '系统工程师-互感器'
  const defaultJobKey =
    platform === 'zhilian' && jobTitle === '系统工程师-互感器'
      ? 'zhilian:CC-HGQ'
      : jobTitle && jobTitle.trim()
        ? `${platform}:id-${jobTitle.trim()}`
        : null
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
    jobTitle,
    jobKey: 'jobKey' in overrides ? overrides.jobKey : defaultJobKey,
    platform,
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

  it('T14 (R3 P0-1: E330/E305/E307): isolates identical UID across accounts & same-account job switches in real ZhiyuFeedbackSyncService and refuses ambiguous legacy bare cache', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'item573-r3-p0-1-'))
    tmpDirs.push(dir)
    const ts = '2026-12-22T02:00:00.000Z'
    const configStore = new ConfigStore({ hrWorkspace: dir })
    const talentPoolStore = new TalentPoolStore({ configStore })
    const captureBatchStore = new CaptureBatchStore({ configStore, talentPoolStore })

    // E330: Account 1 (Job A, NOT pushed) vs Account 2 (Job B, pushed to on2) with identical UID
    const roundAcc1: ReviewRoundFile = {
      schemaVersion: 1,
      platform: 'boss',
      roundId: 'r3-round-1',
      updatedAt: ts,
      jobContext: { title: '系统工程师-互感器', key: 'boss@boss_acc_1:BK1' },
      candidates: [
        makeCandidate({
          uid: 'identical',
          name: '合成identical',
          platform: 'boss',
          accountId: 'boss_acc_1',
          jobTitle: '系统工程师-互感器',
          jobKey: 'boss@boss_acc_1:BK1',
          humanVerdict: 'aligned',
          calibrationNote: '',
          pushState: { status: 'not_pushed', requestId: null, batchId: null }
        })
      ]
    }
    const roundAcc2: ReviewRoundFile = {
      schemaVersion: 1,
      platform: 'boss',
      roundId: 'r3-round-2',
      updatedAt: ts,
      jobContext: { title: '客户经理', key: 'boss@boss_acc_2:BK2' },
      candidates: [
        makeCandidate({
          uid: 'identical',
          name: '合成identical',
          platform: 'boss',
          accountId: 'boss_acc_2',
          jobTitle: '客户经理',
          jobKey: 'boss@boss_acc_2:BK2',
          humanVerdict: 'aligned',
          calibrationNote: '',
          pushState: { status: 'succeeded', requestId: 'req-on2', batchId: 'on2', pushedAt: ts }
        })
      ]
    }
    await configStore.writeRound(roundAcc1)
    await talentPoolStore.recordRoundEvaluations(roundAcc1)
    await configStore.writeRound(roundAcc2)
    await talentPoolStore.recordRoundEvaluations(roundAcc2)

    const fakeZhiyuClient = {
      getOrigin: () => 'http://127.0.0.1',
      callReadOnlySkillTool: async (method: string) =>
        method === 'screening_get_batch'
          ? {
              batch: { title: '仅账号2提交' },
              candidates: [
                {
                  uid: 'identical',
                  name: '合成identical',
                  reviews: [
                    {
                      reviewerName: '离线面试官',
                      status: 'reject',
                      note: '账号2的客户经理驳回',
                      role: '客户经理',
                      updatedAt: ts
                    }
                  ]
                }
              ]
            }
          : { hasFeedback: true }
    } as unknown as ZhiyuClient

    const syncSvc = new ZhiyuFeedbackSyncService({
      configStore,
      talentPoolStore,
      zhiyuClient: fakeZhiyuClient
    })

    const syncRes = await syncSvc.syncResults({ force: true })
    expect(syncRes.updatedCandidates).toBe(1)

    // Cache key MUST be scoped by (platform, accountId, uid, batchId), NEVER bare `boss:identical`
    const rawCache = JSON.parse(await fs.readFile(syncSvc.getCachePath(), 'utf8')) as {
      byCandidateKey: Record<string, unknown>
    }
    expect(Object.keys(rawCache.byCandidateKey)).toEqual(['boss@boss_acc_2:identical#on2'])

    // Account 1 MUST NOT receive Account 2's on2 feedback in talent pool, capture batches, or summaries
    const poolEnriched = await syncSvc.enrichTalentPoolList(
      await talentPoolStore.listTalentPool({ foregroundOnly: false })
    )
    const poolAcc1 = poolEnriched.items.find((x) => x.accountId === 'boss_acc_1')!
    const poolAcc2 = poolEnriched.items.find((x) => x.accountId === 'boss_acc_2')!
    expect(poolAcc1.zhiyuScreening).toBeUndefined()
    expect(poolAcc2.zhiyuScreening?.primaryNote).toBe('账号2的客户经理驳回')

    const batchesEnriched = await syncSvc.enrichCaptureBatches(
      await captureBatchStore.listCaptureBatches()
    )
    const flatEnriched = batchesEnriched.batches.flatMap((b) => b.candidates)
    const candAcc1 = flatEnriched.find((c) => c.accountId === 'boss_acc_1')!
    const candAcc2 = flatEnriched.find((c) => c.accountId === 'boss_acc_2')!
    expect(candAcc1.zhiyuScreening).toBeUndefined()
    expect(candAcc2.zhiyuScreening?.primaryNote).toBe('账号2的客户经理驳回')

    const allSummaries = await syncSvc.buildJobConversionSummaries({})
    expect(allSummaries.map((s) => s.jobTitle)).toEqual(['客户经理'])
    expect(allSummaries[0]!.rejectFeedbackSamples).toHaveLength(1)
    expect(allSummaries[0]!.rejectFeedbackSamples[0]!.accountId).toBe('boss_acc_2')
    const acc1Summaries = await syncSvc.buildJobConversionSummaries({
      platform: 'boss',
      accountId: 'boss_acc_1'
    })
    expect(acc1Summaries).toEqual([])

    // Legacy bare cache entry (`boss:identical`) with multi-account ambiguity MUST be refused
    const legacyDir = await fs.mkdtemp(path.join(os.tmpdir(), 'item573-r3-p0-1-legacy-'))
    tmpDirs.push(legacyDir)
    const legacyConfig = new ConfigStore({ hrWorkspace: legacyDir })
    const legacyPoolItems: TalentPoolIndexEntry[] = [
      {
        uid: 'identical',
        name: '合成identical',
        platform: 'boss',
        accountId: 'boss_acc_1',
        latestJobKey: 'boss@boss_acc_1:BK1',
        latestJobTitle: '系统工程师-互感器',
        latestAiDecision: 'recommend',
        updatedAt: ts,
        latestPushState: { status: 'not_pushed', requestId: null, batchId: null }
      } as TalentPoolIndexEntry,
      {
        uid: 'identical',
        name: '合成identical',
        platform: 'boss',
        accountId: 'boss_acc_2',
        latestJobKey: 'boss@boss_acc_2:BK2',
        latestJobTitle: '客户经理',
        latestAiDecision: 'recommend',
        updatedAt: ts,
        latestPushState: { status: 'not_pushed', requestId: null, batchId: null }
      } as TalentPoolIndexEntry
    ]
    const legacySvc = new ZhiyuFeedbackSyncService({
      configStore: legacyConfig,
      talentPoolStore: {
        listTalentPool: async () => ({ items: legacyPoolItems, total: 2, hasMore: false })
      } as unknown as TalentPoolStore,
      zhiyuClient: fakeZhiyuClient
    })
    await fs.mkdir(path.dirname(legacySvc.getCachePath()), { recursive: true })
    await fs.writeFile(
      legacySvc.getCachePath(),
      JSON.stringify({
        version: 1,
        updatedAt: ts,
        lastSyncAt: ts,
        lastAttemptAt: ts,
        lastError: null,
        batches: {},
        byCandidateKey: {
          'boss:identical': {
            batchId: 'legacy-ambig',
            batchUrl: 'http://127.0.0.1/b/legacy-ambig',
            aggregatedStatus: 'reject',
            reviewerCount: 1,
            primaryReviewerName: '面试官',
            primaryNote: '不可自动归属的旧缓存',
            latestUpdatedAt: ts,
            reviewers: [{ reviewerName: '面试官', status: 'reject', note: '不可自动归属的旧缓存', updatedAt: ts }],
            syncedAt: ts,
            matchMethod: 'uid_exact'
          }
        }
      }),
      'utf8'
    )
    const legacyEnriched = await legacySvc.enrichTalentPoolList({
      items: legacyPoolItems,
      total: 2,
      hasMore: false
    } as unknown as Awaited<ReturnType<TalentPoolStore['listTalentPool']>>)
    expect(legacyEnriched.items.every((x) => x.zhiyuScreening === undefined)).toBe(true)
    expect(await legacySvc.buildJobConversionSummaries({})).toEqual([])

    // E307: Same-account job switch — pushed for Job B via PushTransaction, later evaluated for Job A
    const switchDir = await fs.mkdtemp(path.join(os.tmpdir(), 'item573-r3-p0-1-switch-'))
    tmpDirs.push(switchDir)
    const switchTxs: PushTransaction[] = [
      {
        requestId: 'req-switch',
        platform: 'boss',
        accountId: 'boss_acc_1',
        roundId: 'round-b-old',
        sourceBatchId: 'src-b',
        sourceRunId: 'run-b',
        sourceJobTitle: '客户经理',
        title: '客户经理批次',
        account: 'boss_acc_1',
        candidateUids: ['S'],
        reviewerIds: [],
        materialIds: {},
        status: 'succeeded',
        batchId: 'ONLY-2',
        locked: false,
        createdAt: ts,
        updatedAt: ts,
        pushedAt: ts,
        reconciledAt: ts,
        lastError: null
      }
    ]
    const switchPoolItems: TalentPoolIndexEntry[] = [
      {
        uid: 'S',
        name: '同名S',
        platform: 'boss',
        accountId: 'boss_acc_1',
        latestJobKey: 'boss@boss_acc_1:AK1',
        latestJobTitle: '系统工程师-互感器',
        latestAiDecision: 'recommend',
        updatedAt: ts,
        latestPushState: { status: 'not_pushed', requestId: null, batchId: null }
      } as TalentPoolIndexEntry
    ]
    const switchSvc = new ZhiyuFeedbackSyncService({
      configStore: {
        getWorkbenchDir: () => switchDir,
        listPushTransactions: async () => switchTxs
      } as unknown as ConfigStore,
      talentPoolStore: {
        listTalentPool: async () => ({ items: switchPoolItems, total: 1, hasMore: false })
      } as unknown as TalentPoolStore,
      zhiyuClient: {
        getOrigin: () => 'http://127.0.0.1',
        callReadOnlySkillTool: async (method: string) =>
          method === 'screening_get_batch'
            ? {
                batch: { title: 'ONLY-2' },
                candidates: [
                  {
                    uid: 'S',
                    name: '同名S',
                    reviews: [
                      {
                        reviewerName: '业务2',
                        status: 'reject',
                        note: '仅属于客户经理的驳回',
                        role: '客户经理',
                        updatedAt: ts
                      }
                    ]
                  }
                ]
              }
            : { hasFeedback: true }
      } as unknown as ZhiyuClient
    })
    await switchSvc.syncResults({ force: true })
    const switchPoolAfter = await switchSvc.enrichTalentPoolList({
      items: switchPoolItems,
      total: 1,
      hasMore: false
    } as unknown as Awaited<ReturnType<TalentPoolStore['listTalentPool']>>)
    // Candidate now on Job A MUST NOT inherit old push feedback from Job B
    expect(switchPoolAfter.items[0]!.zhiyuScreening).toBeUndefined()
    const switchSummaries = await switchSvc.buildJobConversionSummaries({})
    expect(switchSummaries.map((s) => s.jobTitle)).toEqual(['客户经理'])
    expect(switchSummaries.find((s) => s.jobTitle === '系统工程师-互感器')).toBeUndefined()
  })

  it('T15 (R3 P0-2: E370/E309-312): Account 2 with live option (hasPrompt=false) or without saved prompt NEVER hijacks or overwrites Account 1 prompt', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'item573-r3-p0-2-'))
    tmpDirs.push(dir)
    const configStore = new ConfigStore({ hrWorkspace: dir })
    const jobPromptStore = new JobPromptStore({ configStore })
    const acc1Prompt = await jobPromptStore.upsert({
      jobKey: 'boss@boss_acc_1:BK1',
      platform: 'boss',
      accountId: 'boss_acc_1',
      jobId: 'BK1',
      jobTitle: '客户经理',
      prompt: '原账号1'
    })
    expect(acc1Prompt.version).toBe(1)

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
    const liveAcc2Opt: AvailableJobOption = {
      jobKey: 'boss@boss_acc_2:BK2',
      jobId: 'BK2',
      jobTitle: '客户经理',
      platform: 'boss',
      accountId: 'boss_acc_2',
      source: 'live_platform',
      hasPrompt: false,
      jobStatus: 'active',
      updatedAt: '2026-12-22T02:00:00.000Z'
    }

    const calibratedPayloads: JobPromptCalibrateRequest[] = []
    const makeBatchList = (cands: ReviewCandidate[]) => ({
      batches: [
        {
          batchId: 'b-p02',
          batchNumber: 1,
          platform: 'boss' as const,
          accountId: 'boss_acc_2',
          jobTitle: '客户经理',
          roundId: 'r-p02',
          source: 'review_round' as const,
          createdAt: '2026-12-22T02:00:00.000Z',
          updatedAt: '2026-12-22T02:00:00.000Z',
          candidateCount: cands.length,
          isLatest: true,
          candidates: cands
        }
      ],
      totalUniqueCandidates: cands.length,
      totalBatchEntries: cands.length
    })

    const runScenario = async (availableJobs: AvailableJobOption[]) => {
      calibratedPayloads.length = 0
      let notifySaveDone: (() => void) | null = null
      const saveDonePromise = () =>
        new Promise<void>((resolve) => {
          notifySaveDone = resolve
        })
      const fakeClient = {
        listBatches: async () => makeBatchList([candX, candY]),
        listRounds: async () => [],
        getRound: async () => createDemoRound(),
        listTalentPool: async () => ({ items: [] }),
        getHealth: async () => createDemoDiagnostics(),
        listJobPrompts: async () => ({
          items: await jobPromptStore.list(),
          availableJobs,
          historicalStandards: [],
          archivedJobs: [],
          matched: null,
          hasPrompt: true
        }),
        getZhiyuResultsSummary: async () => ({
          lastSyncAt: null,
          degradedError: null,
          totals: { pushed: 0, interview: 0, reject: 0, hold: 0, pending: 0, interviewRate: null },
          jobs: []
        }),
        calibrateJobPrompt: async (payload: JobPromptCalibrateRequest) => {
          calibratedPayloads.push(payload)
          return {
            jobKey: payload.jobKey,
            jobTitle: payload.jobTitle,
            revisedPrompt: '账号2独立新版画像',
            changeSummary: ['基于账号2样本修订'],
            usedFeedbackCount: payload.feedbackItems.length,
            provider: 'mock',
            model: 'offline'
          }
        },
        saveJobPrompt: async (
          jobKey: string,
          payload: Parameters<NonNullable<RecruitingApiClient['saveJobPrompt']>>[1]
        ) => {
          const item = await jobPromptStore.upsert({
            jobKey,
            platform: payload.platform,
            accountId: payload.accountId,
            jobId: payload.jobId ?? null,
            jobTitle: payload.jobTitle,
            prompt: payload.prompt,
            platformKeywords: payload.platformKeywords,
            calibrationStatus: payload.calibrationStatus,
            revisionSummary: payload.revisionSummary,
            feedbackCount: payload.feedbackCount
          })
          notifySaveDone?.()
          return { item }
        },
        deleteJobPrompt: async () => undefined
      } as unknown as RecruitingApiClient

      if (root) {
        await act(async () => {
          root!.unmount()
        })
        root = null
      }
      await act(async () => {
        root = createRoot(mountContainer as unknown as Element)
        root.render(
          createElement(RecruitingReviewTab, {
            apiClient: fakeClient,
            isActive: false
          })
        )
        await new Promise((r) => setTimeout(r, 25))
      })

      // Filter explicitly to Account 2
      const acc2Btn = mountContainer.querySelector('[data-testid="review-account-filter-boss:boss_acc_2"]')
      expect(acc2Btn).not.toBeNull()
      await act(async () => {
        acc2Btn!.click()
        await Promise.resolve()
      })

      // Open Calibration Diff Drawer from top strip
      await act(async () => {
        mountContainer.querySelector('[data-testid="strip-open-diff-btn"]')!.click()
        await Promise.resolve()
      })

      // Trigger Diff generation
      const runBtn =
        mountContainer.querySelector('[data-testid="run-calibration-diff-btn"]') ??
        mountContainer
          .querySelectorAll('button')
          .find((b) => b.textContent.includes('立即生成修订建议与 Diff'))!
      await act(async () => {
        runBtn.click()
        await new Promise((r) => setTimeout(r, 20))
      })
      expect(calibratedPayloads).toHaveLength(1)
      expect(calibratedPayloads[0]!.jobKey).toBe('boss@boss_acc_2:BK2')
      expect(calibratedPayloads[0]!.accountId).toBe('boss_acc_2')
      expect(calibratedPayloads[0]!.feedbackItems.map((f) => f.uid)).toEqual(['Y'])

      // Confirm & apply -> MUST write BK2, NEVER touch BK1!
      const waitSave = saveDonePromise()
      await act(async () => {
        mountContainer.querySelector('[data-testid="confirm-apply-diff-btn"]')!.click()
        await waitSave
        await new Promise((r) => setTimeout(r, 30))
      })
    }

    // Case A: Account 2 has live_platform option (hasPrompt=false)
    await runScenario([liveAcc2Opt])
    let storedItems = await jobPromptStore.list()
    const afterAcc1A = storedItems.find((i) => i.jobKey === 'boss@boss_acc_1:BK1')!
    const afterAcc2A = storedItems.find((i) => i.jobKey === 'boss@boss_acc_2:BK2')!
    expect(afterAcc1A.version).toBe(1)
    expect(afterAcc1A.prompt).toBe('原账号1')
    expect(afterAcc2A.version).toBe(1)
    expect(afterAcc2A.accountId).toBe('boss_acc_2')
    expect(afterAcc2A.prompt).toBe('账号2独立新版画像')

    // Case B: Delete Account 2 prompt and open with availableJobs = [] (no prompt AND no live option)
    await jobPromptStore.remove('boss@boss_acc_2:BK2')
    await runScenario([])
    storedItems = await jobPromptStore.list()
    const afterAcc1B = storedItems.find((i) => i.jobKey === 'boss@boss_acc_1:BK1')!
    const afterAcc2B = storedItems.find((i) => i.jobKey === 'boss@boss_acc_2:BK2')!
    expect(afterAcc1B.version).toBe(1)
    expect(afterAcc1B.prompt).toBe('原账号1')
    expect(afterAcc2B.accountId).toBe('boss_acc_2')
    expect(afterAcc2B.prompt).toBe('账号2独立新版画像')
  })

  it('T16 (R3 P0-3 & P1-6: E333/E324-328): enforces atomic same-record attribution, treats undefined/null/empty/blank identically, and keeps writeRound/TalentPool/CaptureBatch/HTTP filter 100% consistent', async () => {
    const ts = '2026-12-22T02:00:00.000Z'

    // 16a. E333: Old batch member with null jobTitle + old note MUST NOT inherit newer round's jobTitle
    const dirOld = await fs.mkdtemp(path.join(os.tmpdir(), 'item573-r3-p0-3-old-'))
    tmpDirs.push(dirOld)
    const cfgOld = new ConfigStore({ hrWorkspace: dirOld })
    const poolOld = new TalentPoolStore({ configStore: cfgOld })
    const batchOld = new CaptureBatchStore({ configStore: cfgOld, talentPoolStore: poolOld })
    const coordOld = new ChannelSessionCoordinator({
      liepinSessionPath: path.join(dirOld, 'lp.json'),
      hrWorkspace: dirOld
    })
    const routerOld = createRecruitingHttpRouter({
      configStore: cfgOld,
      talentPoolStore: poolOld,
      captureBatchStore: batchOld,
      jobPromptStore: new JobPromptStore({ configStore: cfgOld }),
      coordinator: coordOld,
      zhiyuClient: new ZhiyuClient({
        configStore: cfgOld,
        secretStore: new SecretStore({ filePath: path.join(dirOld, 'secrets.json') }),
        origin: 'https://zhiyu.example.com'
      })
    })

    await batchOld.recordReviewBatch({
      platform: 'boss',
      roundId: 'old-job',
      jobTitle: '系统工程师-互感器',
      jobKey: 'boss@boss_acc_1:AK',
      capturedAt: '2026-12-22T01:00:00.000Z',
      candidates: [
        makeCandidate({
          uid: 'a1',
          platform: 'boss',
          accountId: null,
          jobTitle: null,
          jobKey: null,
          humanVerdict: 'false_positive',
          calibrationNote: '旧批次原始备注A'
        })
      ]
    })
    const newRoundB: ReviewRoundFile = {
      schemaVersion: 1,
      platform: 'boss',
      roundId: 'new-job',
      updatedAt: ts,
      jobContext: { title: '客户经理', key: 'boss:BK1' },
      candidates: [
        makeCandidate({
          uid: 'a1',
          platform: 'boss',
          accountId: null,
          jobTitle: '客户经理',
          jobKey: 'boss:BK1',
          humanVerdict: 'unreviewed',
          calibrationNote: ''
        })
      ]
    }
    await cfgOld.writeRound(newRoundB)
    await poolOld.recordRoundEvaluations(newRoundB)

    const listedOld = await batchOld.listCaptureBatches()
    const oldMemberView = listedOld.batches.flatMap((b) => b.candidates).find((c) => c.uid === 'a1')!
    expect(oldMemberView.jobTitle).toBeNull()
    expect(oldMemberView.jobTitleSource).toBe('unattributed')
    expect(oldMemberView.calibrationNote).toBe('旧批次原始备注A')

    const httpFilteredOld = await routerOld.handleRequest({
      method: 'GET',
      path: '/api/recruiting/batches',
      query: { jobTitle: '客户经理' }
    })
    expect(httpFilteredOld.status).toBe(200)
    const filteredOldCands = (
      httpFilteredOld.body as { data: { batches: CaptureBatchView[] } }
    ).data.batches.flatMap((b) => b.candidates)
    expect(filteredOldCands.map((c) => c.uid)).toEqual([])

    // 16b. E324-325: recordReviewBatch treats undefined (omitted), null, '', '  ' identically as unattributed
    const dirRaw = await fs.mkdtemp(path.join(os.tmpdir(), 'item573-r3-p0-3-raw-'))
    tmpDirs.push(dirRaw)
    const cfgRaw = new ConfigStore({ hrWorkspace: dirRaw })
    const poolRaw = new TalentPoolStore({ configStore: cfgRaw })
    const batchRaw = new CaptureBatchStore({ configStore: cfgRaw, talentPoolStore: poolRaw })
    const routerRaw = createRecruitingHttpRouter({
      configStore: cfgRaw,
      talentPoolStore: poolRaw,
      captureBatchStore: batchRaw,
      jobPromptStore: new JobPromptStore({ configStore: cfgRaw }),
      coordinator: new ChannelSessionCoordinator({
        liepinSessionPath: path.join(dirRaw, 'lp.json'),
        hrWorkspace: dirRaw
      }),
      zhiyuClient: new ZhiyuClient({
        configStore: cfgRaw,
        secretStore: new SecretStore({ filePath: path.join(dirRaw, 'secrets.json') }),
        origin: 'https://zhiyu.example.com'
      })
    })
    const mixedTitles: Array<string | null | undefined> = ['客户经理', null, undefined, '', '  ']
    const mixedCands: ReviewCandidate[] = mixedTitles.map((t, i) => {
      const base = makeCandidate({
        uid: `d${i}`,
        platform: 'boss',
        accountId: 'boss_acc_1',
        humanVerdict: 'false_positive',
        calibrationNote: `手写d${i}`,
        jobKey: i === 0 ? 'boss@boss_acc_1:BK1' : null,
        jobTitle: t ?? null
      })
      if (i === 2) {
        delete base.jobTitle
      }
      return base
    })
    await batchRaw.recordReviewBatch({
      platform: 'boss',
      accountId: 'boss_acc_1',
      roundId: 'mixed',
      jobTitle: '客户经理',
      jobKey: 'boss@boss_acc_1:BK1',
      capturedAt: ts,
      candidates: mixedCands
    })
    const rawList = await batchRaw.listCaptureBatches()
    const rawFlat = rawList.batches.flatMap((b) => b.candidates)
    expect(rawFlat.find((c) => c.uid === 'd0')?.jobTitle).toBe('客户经理')
    expect(rawFlat.find((c) => c.uid === 'd0')?.jobTitleSource).toBe('candidate')
    for (const badUid of ['d1', 'd2', 'd3', 'd4']) {
      const item = rawFlat.find((c) => c.uid === badUid)!
      expect(item.jobTitle).toBeNull()
      expect(item.jobTitleSource).toBe('unattributed')
    }
    expect(collectCalibrationFeedbackItems(rawFlat, '客户经理').map((x) => x.uid)).toEqual(['d0'])

    const httpFilteredRaw = await routerRaw.handleRequest({
      method: 'GET',
      path: '/api/recruiting/batches',
      query: { jobTitle: '客户经理' }
    })
    expect(httpFilteredRaw.status).toBe(200)
    expect(
      (httpFilteredRaw.body as { data: { batches: CaptureBatchView[] } }).data.batches
        .flatMap((b) => b.candidates)
        .map((c) => c.uid)
    ).toEqual(['d0'])

    // 16c. E327-328 (P1-6): ConfigStore.writeRound + GET /rounds/mixed + TalentPoolStore + CaptureBatchStore all agree on 1 valid (d0) + 4 unattributed (d1..d4)
    const dirRound = await fs.mkdtemp(path.join(os.tmpdir(), 'item573-r3-p1-6-round-'))
    tmpDirs.push(dirRound)
    const cfgRound = new ConfigStore({ hrWorkspace: dirRound })
    const poolRound = new TalentPoolStore({ configStore: cfgRound })
    const batchRound = new CaptureBatchStore({ configStore: cfgRound, talentPoolStore: poolRound })
    const routerRound = createRecruitingHttpRouter({
      configStore: cfgRound,
      talentPoolStore: poolRound,
      captureBatchStore: batchRound,
      jobPromptStore: new JobPromptStore({ configStore: cfgRound }),
      coordinator: new ChannelSessionCoordinator({
        liepinSessionPath: path.join(dirRound, 'lp.json'),
        hrWorkspace: dirRound
      }),
      zhiyuClient: new ZhiyuClient({
        configStore: cfgRound,
        secretStore: new SecretStore({ filePath: path.join(dirRound, 'secrets.json') }),
        origin: 'https://zhiyu.example.com'
      })
    })
    await cfgRound.writeRound({
      schemaVersion: 1,
      platform: 'boss',
      roundId: 'mixed',
      updatedAt: ts,
      jobContext: { title: '客户经理', key: 'boss@boss_acc_1:BK1' },
      candidates: mixedCands
    })
    const roundRes = await routerRound.handleRequest({
      method: 'GET',
      path: '/api/recruiting/rounds/mixed'
    })
    expect(roundRes.status).toBe(200)
    const roundCands = (roundRes.body as { data: ReviewRoundFile }).data.candidates
    expect(roundCands.find((c) => c.uid === 'd0')?.jobTitle).toBe('客户经理')
    expect(roundCands.find((c) => c.uid === 'd0')?.jobKey).toBe('boss@boss_acc_1:BK1')
    for (const badUid of ['d1', 'd2', 'd3', 'd4']) {
      expect((roundCands.find((c) => c.uid === badUid)?.jobTitle ?? '').trim()).toBe('')
    }

    const roundPool = (await poolRound.listTalentPool({ foregroundOnly: false })).items
    expect(roundPool.find((p) => p.uid === 'd0')?.latestJobTitle).toBe('客户经理')
    for (const badUid of ['d1', 'd2', 'd3', 'd4']) {
      const p = roundPool.find((x) => x.uid === badUid)!
      expect(p.latestJobTitle).toBeNull()
      expect(p.latestJobTitleSource).toBe('unattributed')
    }
    const roundBatches = await batchRound.listCaptureBatches()
    const roundFlat = roundBatches.batches.flatMap((b) => b.candidates)
    expect(collectCalibrationFeedbackItems(roundFlat, '客户经理').map((x) => x.uid)).toEqual(['d0'])
  })

  it('T17 (R3 P0-4: E565/E567/E568/E570): real HTTP /job-prompts/calibrate returns 400 FEEDBACK_JOB_MISMATCH (0 LLM calls) on incomplete/contradictory scopes while allowing valid unified & raw-ID matches', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'item573-r3-p0-4-'))
    tmpDirs.push(dir)
    const configStore = new ConfigStore({ hrWorkspace: dir })
    const jobPromptStore = new JobPromptStore({ configStore })
    const coordinator = new ChannelSessionCoordinator({
      liepinSessionPath: path.join(dir, 'lp.json'),
      hrWorkspace: dir
    })
    let llmCalls = 0
    const router = createRecruitingHttpRouter({
      configStore,
      jobPromptStore,
      jobPromptGenerator: new JobPromptGenerator({
        customCalibrator: async () => {
          llmCalls += 1
          return {
            provider: 'mock',
            model: 'offline',
            rawText: JSON.stringify({ revisedPrompt: '新版画像', changeSummary: ['ok'] })
          }
        }
      }),
      coordinator,
      zhiyuClient: new ZhiyuClient({
        configStore,
        secretStore: new SecretStore({ filePath: path.join(dir, 'secrets.json') }),
        origin: 'https://zhiyu.example.com'
      })
    })

    const postCalibrate = (body: Record<string, unknown>) =>
      router.handleRequest({
        method: 'POST',
        path: '/api/recruiting/job-prompts/calibrate',
        body
      })

    // E565: Legacy single-platform `boss:BK1` mixing unattributed accountId + explicit boss_acc_2 -> 400
    const r565 = await postCalibrate({
      jobKey: 'boss:BK1',
      jobTitle: '客户经理',
      platform: 'boss',
      currentPrompt: '原稿',
      feedbackItems: [
        {
          uid: 'u1',
          jobTitle: '客户经理',
          jobKey: 'boss:BK1',
          platform: 'boss',
          aiDecision: 'recommend',
          humanVerdict: 'false_positive',
          calibrationNote: '缺账号样本'
        },
        {
          uid: 'u2',
          jobTitle: '客户经理',
          jobKey: 'boss:BK1',
          platform: 'boss',
          accountId: 'boss_acc_2',
          aiDecision: 'recommend',
          humanVerdict: 'false_positive',
          calibrationNote: '账号2样本'
        }
      ]
    })
    expect(r565.status).toBe(400)
    expect((r565.body as { error?: { code?: string } }).error?.code).toBe('FEEDBACK_JOB_MISMATCH')

    // E567: Target synthetic unified key for 客户经理 paired with contradictory jobTitle 系统工程师-互感器 -> 400
    const r567 = await postCalibrate({
      jobKey: buildJobPromptKey('all', null, '客户经理'),
      jobTitle: '系统工程师-互感器',
      platform: 'all',
      currentPrompt: '原稿',
      feedbackItems: [
        {
          uid: 'u3',
          jobTitle: '系统工程师-互感器',
          platform: 'zhilian',
          aiDecision: 'recommend',
          humanVerdict: 'false_positive',
          calibrationNote: '互感器样本'
        }
      ]
    })
    expect(r567.status).toBe(400)
    expect((r567.body as { error?: { code?: string } }).error?.code).toBe('FEEDBACK_JOB_MISMATCH')

    // E568: Sample claims 客户经理 but carries synthetic unified key for 系统工程师-互感器 -> 400
    const r568 = await postCalibrate({
      jobKey: buildJobPromptKey('all', null, '客户经理'),
      jobTitle: '客户经理',
      platform: 'all',
      currentPrompt: '原稿',
      feedbackItems: [
        {
          uid: 'u4',
          jobTitle: '客户经理',
          jobKey: buildJobPromptKey('all', null, '系统工程师-互感器'),
          platform: 'boss',
          aiDecision: 'recommend',
          humanVerdict: 'false_positive',
          calibrationNote: '矛盾合成键样本'
        }
      ]
    })
    expect(r568.status).toBe(400)
    expect((r568.body as { error?: { code?: string } }).error?.code).toBe('FEEDBACK_JOB_MISMATCH')

    // E570: Raw real platform jobId `BK1` paired with `platform: 'all'` and sample `boss:NOTBK1` -> 400
    const r570 = await postCalibrate({
      jobKey: 'BK1',
      jobTitle: '客户经理',
      platform: 'all',
      currentPrompt: '原稿',
      feedbackItems: [
        {
          uid: 'u5',
          jobTitle: '客户经理',
          jobKey: 'boss:NOTBK1',
          platform: 'boss',
          aiDecision: 'recommend',
          humanVerdict: 'false_positive',
          calibrationNote: '跨真实ID样本'
        }
      ]
    })
    expect(r570.status).toBe(400)
    expect((r570.body as { error?: { code?: string } }).error?.code).toBe('FEEDBACK_JOB_MISMATCH')
    expect(llmCalls).toBe(0)

    // Positive control 1: Legitimate unified `all:title:...` mixing BOSS + Zhilian same-title samples -> 200
    const rOkUnified = await postCalibrate({
      jobKey: buildJobPromptKey('all', null, '客户经理'),
      jobTitle: '客户经理',
      platform: 'all',
      currentPrompt: '原稿',
      feedbackItems: [
        {
          uid: 'ok1',
          jobTitle: '客户经理',
          jobKey: 'boss@boss_acc_1:BK1',
          platform: 'boss',
          accountId: 'boss_acc_1',
          aiDecision: 'recommend',
          humanVerdict: 'false_positive',
          calibrationNote: 'BOSS同岗'
        },
        {
          uid: 'ok2',
          jobTitle: '客户经理',
          jobKey: 'zhilian:ZL1',
          platform: 'zhilian',
          accountId: 'default',
          aiDecision: 'recommend',
          humanVerdict: 'false_positive',
          calibrationNote: '智联同岗'
        }
      ]
    })
    expect(rOkUnified.status).toBe(200)
    expect(llmCalls).toBe(1)

    // Positive control 2: Raw target ID `BK1` matching prefixed `boss@boss_acc_1:BK1` -> 200
    const rOkRawId = await postCalibrate({
      jobKey: 'BK1',
      jobTitle: '客户经理',
      platform: 'boss',
      currentPrompt: '原稿',
      feedbackItems: [
        {
          uid: 'ok3',
          jobTitle: '客户经理',
          jobKey: 'boss@boss_acc_1:BK1',
          platform: 'boss',
          accountId: 'boss_acc_1',
          aiDecision: 'recommend',
          humanVerdict: 'false_positive',
          calibrationNote: '真实ID等价匹配'
        }
      ]
    })
    expect(rOkRawId.status).toBe(200)
    expect(llmCalls).toBe(2)
  })

  it('T18 (R3 P1-1 & P1-2: E366-367/E401-403): aborts stale handoff receipt, disables manual title during save, and clears stale extraHint after manual rename post-work', async () => {
    const recA = makePromptItem({
      jobKey: 'zhilian:CC836842350J40905122310',
      platform: 'zhilian',
      jobId: 'CC836842350J40905122310',
      jobTitle: '系统工程师-互感器',
      prompt: '原稿A',
      version: 1
    })
    const recB = makePromptItem({
      jobKey: buildJobPromptKey('all', null, '客户经理'),
      platform: 'all',
      jobTitle: '客户经理',
      prompt: '原稿B',
      version: 4
    })
    const cands = [
      makeCandidate({
        uid: 'a1',
        jobTitle: '系统工程师-互感器',
        jobKey: recA.jobKey,
        platform: 'zhilian',
        accountId: 'default',
        humanVerdict: 'false_positive',
        calibrationNote: '误报A'
      }),
      makeCandidate({
        uid: 'b1',
        jobTitle: '客户经理',
        jobKey: 'boss@boss_acc_1:BK1',
        platform: 'boss',
        accountId: 'boss_acc_1',
        humanVerdict: 'false_positive',
        calibrationNote: '误报B'
      })
    ]

    let resolveSave!: (rec: JobPromptRecord) => void
    const handoffCalls: string[] = []
    const closeCalls: number[] = []
    const calPayloads: JobPromptCalibrateRequest[] = []

    const renderDrawer = async (open: boolean, initialJobTitle: string | null, initialTab: 'master' | 'diff') => {
      await act(async () => {
        if (!root) root = createRoot(mountContainer as unknown as Element)
        root.render(
          createElement(CalibrationDiffDrawer, {
            open,
            initialTab,
            initialJobTitle,
            isDemoMode: false,
            items: [recA, recB],
            availableJobs: [],
            candidates: cands,
            syncingLive: false,
            liveSyncError: null,
            onSyncLiveJobs: async () => undefined,
            onCalibratePrompt: async (p) => {
              calPayloads.push(p)
              return {
                jobKey: p.jobKey,
                jobTitle: p.jobTitle,
                revisedPrompt: `新版${p.jobTitle}`,
                changeSummary: [`改${p.jobTitle}`],
                usedFeedbackCount: p.feedbackItems.length,
                provider: 'mock',
                model: 'offline'
              }
            },
            onSavePrompt: () =>
              new Promise<JobPromptRecord>((resolve) => {
                resolveSave = resolve
              }),
            onHandoffToBot: async (jobTitle) => {
              handoffCalls.push(jobTitle)
            },
            onDeletePrompt: async () => undefined,
            onClose: () => {
              closeCalls.push(Date.now())
            }
          })
        )
      })
    }

    // P1-1a (E366-367, E403): Click handoff on A, close, reopen on B & generate Diff, then resolve A's stale save
    await renderDrawer(true, '系统工程师-互感器', 'master')
    await act(async () => {
      mountContainer.querySelector('[data-testid="handoff-bot-btn"]')!.click()
    })
    await renderDrawer(false, null, 'diff')
    await renderDrawer(true, '客户经理', 'diff')
    await act(async () => {
      mountContainer
        .querySelectorAll('button')
        .find((b) => b.textContent.includes('立即生成修订建议与 Diff'))!
        .click()
      await Promise.resolve()
    })
    expect(mountContainer.querySelector('[data-testid="calibration-diff-view"]')?.textContent).toContain('新版客户经理')

    await act(async () => {
      resolveSave({ ...recA, prompt: 'A定稿回执', version: 2, calibrationStatus: 'calibrated' })
      await Promise.resolve()
      await Promise.resolve()
    })
    // Stale A handoff MUST NOT trigger onHandoffToBot, MUST NOT call onClose, MUST keep B's Diff intact!
    expect(handoffCalls).toEqual([])
    expect(closeCalls).toEqual([])
    expect(mountContainer.querySelector('[data-testid="calibration-diff-view"]')?.textContent).toContain('新版客户经理')

    // P1-1b (E402) & P1-2 (E401): Manual title disabled during save + extraHint cleared on rename after Diff generation
    await renderDrawer(false, null, 'master')
    await renderDrawer(true, '系统工程师-互感器', 'master')
    await act(async () => {
      mountContainer.querySelector('[data-testid="add-manual-job-btn"]')!.click()
    })
    const titleInput = () =>
      mountContainer
        .querySelectorAll('input')
        .find((i) => (i.getAttribute('placeholder') ?? '').includes('高级嵌入式软件工程师'))!
    const hintInput = () =>
      mountContainer
        .querySelectorAll('input')
        .find((i) => (i.getAttribute('placeholder') ?? '').includes('可选补充要求'))!

    // Before generation, typing title preserves extraHint
    await setControlledValue(titleInput(), '临时岗')
    await setControlledValue(hintInput(), '甲专用补充')
    await setControlledValue(titleInput(), '临时岗甲')
    expect(hintInput().value).toBe('甲专用补充')

    // Generate Diff on 临时岗甲 -> carries extraHint
    calPayloads.length = 0
    await act(async () => {
      mountContainer.querySelector('[data-testid="calibration-tab-diff"]')!.click()
    })
    await act(async () => {
      mountContainer
        .querySelectorAll('button')
        .find((b) => b.textContent.includes('立即生成修订建议与 Diff'))!
        .click()
      await Promise.resolve()
    })
    expect(calPayloads).toHaveLength(1)
    expect(calPayloads[0]!.extraHint).toBe('甲专用补充')

    // Rename 临时岗甲 -> 客户经理 after generation -> MUST clear stale extraHint!
    await act(async () => {
      mountContainer.querySelector('[data-testid="calibration-tab-master"]')!.click()
    })
    await setControlledValue(titleInput(), '客户经理')
    expect(hintInput().value).toBe('')

    // Save manual prompt in-flight -> manual title input MUST be disabled!
    const promptTextarea = mountContainer.querySelector('textarea')!
    await setControlledValue(promptTextarea, '临时手写画像')
    await act(async () => {
      mountContainer.querySelector('[data-testid="save-master-prompt-btn"]')!.click()
    })
    expect(titleInput().disabled).toBe(true)
    await act(async () => {
      resolveSave({ ...recB, prompt: '临时手写画像', version: 5 })
      await Promise.resolve()
    })
  })

  it('T19 (R3 P1-3 & P1-4: E336-337/E363/E248/E347): matches JobPromptStore SHA-256 keys byte-for-byte, updates colliding unified prompt v1->v2 without duplication, and rejects mismatched model response identity', async () => {
    // P1-3a: Byte-identical SHA-256 key generation between pure-TS shared helper, JobPromptStore, and node:crypto
    for (const title of ['客户经理', '系统工程师-互感器', 'Quantum Control FPGA Engineer (Senior)']) {
      const expectedHash = createHash('sha256')
        .update(title.trim().replace(/\s+/g, ' ').toLowerCase(), 'utf8')
        .digest('hex')
        .slice(0, 8)
      const sharedKey = buildJobPromptKeyShared('all', null, title)
      const storeKey = buildJobPromptKey('all', null, title)
      expect(sharedKey).toBe(storeKey)
      expect(sharedKey.endsWith(`-${expectedHash}`)).toBe(true)
    }
    expect(buildJobPromptKeyShared('all', null, '客户经理')).toBe('all:title:客户经理-c1c4d7fd')

    // P1-3b: Real JobPromptStore collision updates v1 -> v2 (NO duplicate v1!)
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'item573-r3-p1-3-'))
    tmpDirs.push(dir)
    const configStore = new ConfigStore({ hrWorkspace: dir })
    const jobPromptStore = new JobPromptStore({ configStore })
    const existing = await jobPromptStore.upsert({
      platform: 'all',
      jobTitle: '客户经理',
      prompt: '生成器已有统一画像'
    })
    expect(existing.jobKey).toBe('all:title:客户经理-c1c4d7fd')
    expect(existing.version).toBe(1)

    await act(async () => {
      root = createRoot(mountContainer as unknown as Element)
      root.render(
        createElement(CalibrationDiffDrawer, {
          open: true,
          initialTab: 'master',
          isDemoMode: false,
          items: [existing],
          availableJobs: [],
          candidates: [],
          syncingLive: false,
          liveSyncError: null,
          onSyncLiveJobs: async () => undefined,
          onSavePrompt: async (jobKey, payload) =>
            jobPromptStore.upsert({
              jobKey,
              platform: payload.platform,
              jobId: payload.jobId ?? null,
              jobTitle: payload.jobTitle,
              prompt: payload.prompt,
              platformKeywords: payload.platformKeywords
            }),
          onDeletePrompt: async () => undefined,
          onClose: () => undefined
        })
      )
    })
    await act(async () => {
      mountContainer.querySelector('[data-testid="add-manual-job-btn"]')!.click()
    })
    const titleInput = mountContainer
      .querySelectorAll('input')
      .find((i) => (i.getAttribute('placeholder') ?? '').includes('高级嵌入式软件工程师'))!
    await setControlledValue(titleInput, '客户经理')
    expect(mountContainer.querySelector('[data-testid="manual-overwrite-warning"]')?.textContent).toContain('v2')
    await setControlledValue(mountContainer.querySelector('textarea')!, '手工新版本')
    await act(async () => {
      mountContainer.querySelector('[data-testid="save-master-prompt-btn"]')!.click()
      await new Promise((r) => setTimeout(r, 40))
    })
    const allStored = await jobPromptStore.list()
    expect(allStored).toHaveLength(1)
    expect(allStored[0]!.jobKey).toBe('all:title:客户经理-c1c4d7fd')
    expect(allStored[0]!.version).toBe(2)
    expect(allStored[0]!.prompt).toBe('手工新版本')

    // P1-4 (E248, E347): Injecting mismatched { jobKey: A, jobTitle: A } into B's calibrate response is rejected immediately
    const saveSpy = vi.fn(async () => allStored[0]!)
    await act(async () => {
      root!.unmount()
    })
    root = null
    await act(async () => {
      root = createRoot(mountContainer as unknown as Element)
      root.render(
        createElement(CalibrationDiffDrawer, {
          open: true,
          initialTab: 'diff',
          initialJobTitle: '客户经理',
          isDemoMode: false,
          items: [allStored[0]!],
          availableJobs: [],
          candidates: [
            makeCandidate({
              uid: 'b1',
              jobTitle: '客户经理',
              jobKey: 'boss@boss_acc_1:BK1',
              platform: 'boss',
              accountId: 'boss_acc_1',
              humanVerdict: 'false_positive',
              calibrationNote: 'B岗纠偏'
            })
          ],
          syncingLive: false,
          liveSyncError: null,
          onSyncLiveJobs: async () => undefined,
          onCalibratePrompt: async () => ({
            jobKey: 'zhilian:CC836842350J40905122310',
            jobTitle: '系统工程师-互感器',
            revisedPrompt: '新版A',
            changeSummary: ['改动A'],
            usedFeedbackCount: 1,
            provider: 'mock',
            model: 'offline'
          }),
          onSavePrompt: saveSpy,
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
      await new Promise((r) => setTimeout(r, 20))
    })
    expect(mountContainer.querySelector('[data-testid="calibration-diff-view"]')).toBeNull()
    expect(mountContainer.querySelector('[data-testid="confirm-apply-diff-btn"]')).toBeNull()
    expect(mountContainer.textContent).toContain('模型返回的岗位标识与当前目标岗位不一致')
    expect(saveSpy).toHaveBeenCalledTimes(0)
  })

  it('T20 (R3 P1-5: E338-339/E406/E678): never inherits hr_manual calibrationNoteSource across rounds and persists consistent accountId on recordReviewBatch members', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'item573-r3-p1-5-'))
    tmpDirs.push(dir)
    const configStore = new ConfigStore({ hrWorkspace: dir })
    const talentPoolStore = new TalentPoolStore({ configStore })
    const captureBatchStore = new CaptureBatchStore({ configStore, talentPoolStore })

    // Round 1: explicit hr_manual
    const r1: ReviewRoundFile = {
      schemaVersion: 1,
      platform: 'boss',
      roundId: 'noteorigin1',
      updatedAt: '2026-12-22T01:00:00.000Z',
      jobContext: { title: '客户经理', key: 'boss@boss_acc_1:BK1' },
      candidates: [
        makeCandidate({
          uid: 'only',
          name: '合成only',
          platform: 'boss',
          accountId: 'boss_acc_1',
          jobTitle: '客户经理',
          jobKey: 'boss@boss_acc_1:BK1',
          draftReason: 'AI1',
          humanVerdict: 'false_positive',
          calibrationNote: '明确手写',
          calibrationNoteSource: 'hr_manual'
        })
      ]
    }
    await configStore.writeRound(r1)
    await talentPoolStore.recordRoundEvaluations(r1)

    // Round 2: same UID with calibrationNote === draftReason ('AI2') and NO calibrationNoteSource
    const r2: ReviewRoundFile = {
      schemaVersion: 1,
      platform: 'boss',
      roundId: 'noteorigin2',
      updatedAt: '2026-12-22T02:00:00.000Z',
      jobContext: { title: '客户经理', key: 'boss@boss_acc_1:BK1' },
      candidates: [
        makeCandidate({
          uid: 'only',
          name: '合成only',
          platform: 'boss',
          accountId: 'boss_acc_1',
          jobTitle: '客户经理',
          jobKey: 'boss@boss_acc_1:BK1',
          draftReason: 'AI2',
          humanVerdict: 'false_positive',
          calibrationNote: 'AI2'
        })
      ]
    }
    await configStore.writeRound(r2)
    await talentPoolStore.recordRoundEvaluations(r2)

    const poolAfterR2 = (await talentPoolStore.listTalentPool({ foregroundOnly: false })).items
    expect(poolAfterR2).toHaveLength(1)
    expect(poolAfterR2[0]!.latestRoundId).toBe('noteorigin2')
    expect(poolAfterR2[0]!.latestCalibrationNote).toBe('AI2')
    expect(poolAfterR2[0]!.latestCalibrationNoteSource).toBeNull()

    const batchesAfterR2 = await captureBatchStore.listCaptureBatches()
    const flatR2 = batchesAfterR2.batches.flatMap((b) => b.candidates)
    expect(flatR2[0]!.calibrationNoteSource ?? null).toBeNull()
    const fbR2 = collectCalibrationFeedbackItems(flatR2, '客户经理')
    expect(fbR2).toHaveLength(1)
    expect(fbR2[0]!.noteOrigin).toBe('legacy_copied_ai')
    expect(fbR2[0]!.calibrationNote).toBe('')
    expect(fbR2[0]!.aiReason).toBe('AI2')

    // recordReviewBatch persists accountId consistently on member -> NO split two rows!
    const dirSplit = await fs.mkdtemp(path.join(os.tmpdir(), 'item573-r3-p1-5-split-'))
    tmpDirs.push(dirSplit)
    const cfgSplit = new ConfigStore({ hrWorkspace: dirSplit })
    const poolSplit = new TalentPoolStore({ configStore: cfgSplit })
    const batchSplit = new CaptureBatchStore({ configStore: cfgSplit, talentPoolStore: poolSplit })
    const rSrc: ReviewRoundFile = {
      schemaVersion: 1,
      platform: 'boss',
      roundId: 'source',
      updatedAt: '2026-12-22T02:00:00.000Z',
      jobContext: { title: '客户经理', key: 'boss@boss_acc_1:BK1' },
      candidates: [
        makeCandidate({
          uid: 'Q',
          platform: 'boss',
          accountId: 'boss_acc_1',
          jobTitle: '客户经理',
          jobKey: 'boss@boss_acc_1:BK1',
          humanVerdict: 'unreviewed',
          calibrationNote: ''
        })
      ]
    }
    await cfgSplit.writeRound(rSrc)
    await poolSplit.recordRoundEvaluations(rSrc)
    await batchSplit.recordReviewBatch({
      platform: 'boss',
      accountId: 'boss_acc_1',
      roundId: 'source',
      jobTitle: '客户经理',
      jobKey: 'boss@boss_acc_1:BK1',
      candidates: rSrc.candidates
    })
    const splitBatches = await batchSplit.listCaptureBatches()
    const qRows = splitBatches.batches.flatMap((b) => b.candidates).filter((c) => c.uid === 'Q')
    expect(qRows).toHaveLength(1)
    expect(qRows[0]!.accountId).toBe('boss_acc_1')
  })

  it('T21 (R3 P1-7: E308/E319/E360/E394-395): isolates Zhiyu accuracy overview strip per account and accurately counts >20 business rejects (25+1=26) and >500 merged sets (502+5-1=506)', async () => {
    // 21a. E360: ReviewWorkbench accuracy strip hides Account 2 reject reasons when filtered to Account 1
    const summaryWithScoped: JobZhiyuConversionSummary = {
      jobTitle: '客户经理',
      normJobTitle: '客户经理',
      pushedCount: 2,
      interviewCount: 0,
      rejectCount: 2,
      holdCount: 0,
      pendingCount: 0,
      interviewRate: 0,
      topRejectReasons: [
        { reason: '仅属账号1的业务评语', count: 1 },
        { reason: '仅属账号2的业务评语', count: 1 }
      ],
      rejectFeedbackSamples: [
        {
          platform: 'boss',
          accountId: 'boss_acc_1',
          uid: 'X',
          name: 'X先生',
          jobTitle: '客户经理',
          jobKey: 'boss@boss_acc_1:BK1',
          aiDecision: 'recommend',
          reviewerName: '业务1',
          note: '仅属账号1的业务评语',
          batchId: 'b1',
          updatedAt: '2026-12-22T02:00:00.000Z'
        },
        {
          platform: 'boss',
          accountId: 'boss_acc_2',
          uid: 'Y',
          name: 'Y先生',
          jobTitle: '客户经理',
          jobKey: 'boss@boss_acc_2:BK2',
          aiDecision: 'recommend',
          reviewerName: '业务2',
          note: '仅属账号2的业务评语',
          batchId: 'b2',
          updatedAt: '2026-12-22T02:00:00.000Z'
        }
      ],
      scopedBreakdowns: [
        {
          platform: 'boss',
          accountId: 'boss_acc_1',
          pushedCount: 1,
          interviewCount: 0,
          rejectCount: 1,
          holdCount: 0,
          pendingCount: 0,
          interviewRate: 0,
          topRejectReasons: [{ reason: '仅属账号1的业务评语', count: 1 }]
        },
        {
          platform: 'boss',
          accountId: 'boss_acc_2',
          pushedCount: 1,
          interviewCount: 0,
          rejectCount: 1,
          holdCount: 0,
          pendingCount: 0,
          interviewRate: 0,
          topRejectReasons: [{ reason: '仅属账号2的业务评语', count: 1 }]
        }
      ]
    }
    const candX = makeCandidate({
      uid: 'X',
      name: 'X先生',
      platform: 'boss',
      accountId: 'boss_acc_1',
      jobTitle: '客户经理',
      jobKey: 'boss@boss_acc_1:BK1',
      humanVerdict: 'false_positive',
      calibrationNote: 'HR1'
    })
    const candY = makeCandidate({
      uid: 'Y',
      name: 'Y先生',
      platform: 'boss',
      accountId: 'boss_acc_2',
      jobTitle: '客户经理',
      jobKey: 'boss@boss_acc_2:BK2',
      humanVerdict: 'false_positive',
      calibrationNote: 'HR2'
    })
    await act(async () => {
      root = createRoot(mountContainer as unknown as Element)
      root.render(
        createElement(ReviewWorkbench, {
          round: null,
          batches: [
            {
              batchId: 'b-wb',
              batchNumber: 1,
              platform: 'boss',
              jobTitle: '客户经理',
              roundId: 'r-wb',
              source: 'review_round',
              createdAt: '2026-12-22T02:00:00.000Z',
              updatedAt: '2026-12-22T02:00:00.000Z',
              candidateCount: 2,
              isLatest: true,
              candidates: [candX, candY]
            }
          ],
          isDemoMode: false,
          loading: false,
          selectedUids: new Set<string>(),
          onToggleSelect: () => undefined,
          onToggleSelectAllVisible: () => undefined,
          onClearSelection: () => undefined,
          inspectorOpen: false,
          activeCandidateUid: null,
          inspectorTab: 'ai',
          highlightedCitation: null,
          onOpenInspector: () => undefined,
          onCloseInspector: () => undefined,
          onChangeInspectorTab: () => undefined,
          onHighlightCitation: () => undefined,
          onUpdateCandidate: () => undefined,
          onOpenPushPreview: () => undefined,
          onOpenUnknownReconcile: () => undefined,
          onOpenAttachmentPreview: () => undefined,
          onOpenZhiyuBatch: () => undefined,
          onStartQuickSourcing: () => undefined,
          zhiyuJobSummaries: [summaryWithScoped],
          jobPromptItems: [
            makePromptItem({
              jobKey: 'boss@boss_acc_1:BK1',
              platform: 'boss',
              accountId: 'boss_acc_1',
              jobId: 'BK1',
              jobTitle: '客户经理'
            }),
            makePromptItem({
              jobKey: 'boss@boss_acc_2:BK2',
              platform: 'boss',
              accountId: 'boss_acc_2',
              jobId: 'BK2',
              jobTitle: '客户经理'
            })
          ]
        })
      )
    })
    await act(async () => {
      mountContainer.querySelector('[data-testid="review-account-filter-boss:boss_acc_1"]')!.click()
    })
    const stripTextAcc1 = mountContainer.querySelector('[data-testid="zhiyu-accuracy-strip"]')?.textContent ?? ''
    expect(stripTextAcc1).toContain('仅属账号1的业务评语')
    expect(stripTextAcc1).not.toContain('仅属账号2的业务评语')

    // 21b. E308/E319: Real ZhiyuFeedbackSyncService with 25 business rejects returns ALL 25 (uncapped)
    const dir25 = await fs.mkdtemp(path.join(os.tmpdir(), 'item573-r3-p1-7-25-'))
    tmpDirs.push(dir25)
    const ts = '2026-12-22T02:00:00.000Z'
    const many25: TalentPoolIndexEntry[] = Array.from({ length: 25 }, (_, i) => ({
      uid: `D${i}`,
      name: `业务拒${i}`,
      platform: 'boss',
      accountId: 'boss_acc_2',
      latestJobKey: 'boss@boss_acc_2:BK2',
      latestJobTitle: '客户经理',
      latestAiDecision: 'recommend',
      updatedAt: ts,
      latestPushState: { status: 'succeeded', requestId: `r${i}`, batchId: 'BATCH-25', pushedAt: ts }
    })) as TalentPoolIndexEntry[]
    const svc25 = new ZhiyuFeedbackSyncService({
      configStore: {
        getWorkbenchDir: () => dir25,
        listPushTransactions: async () => []
      } as unknown as ConfigStore,
      talentPoolStore: {
        listTalentPool: async () => ({ items: many25, total: 25, hasMore: false })
      } as unknown as TalentPoolStore,
      zhiyuClient: {
        getOrigin: () => 'http://127.0.0.1',
        callReadOnlySkillTool: async (method: string) =>
          method === 'screening_get_batch'
            ? {
                batch: { title: 'BATCH-25' },
                candidates: many25.map((m) => ({
                  uid: m.uid,
                  name: m.name,
                  reviews: [{ reviewerName: '业务官', status: 'reject', note: `驳回${m.uid}`, role: '客户经理', updatedAt: ts }]
                }))
              }
            : { hasFeedback: true }
      } as unknown as ZhiyuClient
    })
    await svc25.syncResults({ force: true })
    const sum25 = await svc25.buildJobConversionSummaries({})
    expect(sum25[0]!.rejectCount).toBe(25)
    expect(sum25[0]!.rejectFeedbackSamples).toHaveLength(25)

    // 25 business rejects + 1 distinct HR -> total 26, sliced to 20
    const biz25Items: CalibrationFeedbackItem[] = sum25[0]!.rejectFeedbackSamples.map((s) => ({
      uid: s.uid,
      name: s.name,
      jobTitle: s.jobTitle,
      jobKey: s.jobKey,
      platform: s.platform,
      accountId: s.accountId,
      aiDecision: s.aiDecision,
      humanVerdict: 'false_positive',
      calibrationNote: s.note,
      source: 'zhiyu_business_reject',
      reviewerName: s.reviewerName
    }))
    const html26 = renderToStaticMarkup(
      createElement(CalibrationDiffDrawer, {
        open: true,
        initialTab: 'diff',
        initialJobTitle: '客户经理',
        initialJobKey: 'boss@boss_acc_2:BK2',
        initialPlatformFilter: 'boss',
        initialAccountId: 'boss_acc_2',
        initialFeedbackOverride: biz25Items,
        isDemoMode: false,
        items: [
          makePromptItem({
            jobKey: 'boss@boss_acc_2:BK2',
            platform: 'boss',
            accountId: 'boss_acc_2',
            jobId: 'BK2',
            jobTitle: '客户经理'
          })
        ],
        availableJobs: [],
        candidates: [
          makeCandidate({
            uid: 'HR_ONLY_1',
            name: '独立HR1',
            platform: 'boss',
            accountId: 'boss_acc_2',
            jobTitle: '客户经理',
            jobKey: 'boss@boss_acc_2:BK2',
            humanVerdict: 'false_positive',
            calibrationNote: 'HR独立理由'
          })
        ],
        syncingLive: false,
        liveSyncError: null,
        onSyncLiveJobs: async () => undefined,
        onSavePrompt: async () => makePromptItem({ jobTitle: '客户经理' }),
        onDeletePrompt: async () => undefined,
        onClose: () => undefined
      })
    )
    expect(html26).toMatch(/共 <strong[^>]*>26<\/strong> 条.*本次送审前 <strong[^>]*>20<\/strong> 条/)

    // 21c. E395: 502 HR + 5 business rejects (1 overlap) -> total 506 (NOT truncated to 504!), sliced to 20
    const hr502: ReviewCandidate[] = Array.from({ length: 502 }, (_, i) =>
      makeCandidate({
        uid: `H${i}`,
        name: `H${i}先生`,
        platform: 'boss',
        accountId: 'boss_acc_1',
        jobTitle: '客户经理',
        jobKey: 'boss@boss_acc_1:BK1',
        humanVerdict: 'false_positive',
        calibrationNote: `HR理由${i}`
      })
    )
    const biz5: CalibrationFeedbackItem[] = [
      {
        uid: 'H0',
        name: 'H0先生',
        jobTitle: '客户经理',
        jobKey: 'boss@boss_acc_1:BK1',
        platform: 'boss',
        accountId: 'boss_acc_1',
        aiDecision: 'recommend',
        humanVerdict: 'false_positive',
        calibrationNote: '重叠业务驳回H0',
        source: 'zhiyu_business_reject',
        reviewerName: '业务官'
      },
      ...Array.from({ length: 4 }, (_, i) => ({
        uid: `BIZ_EXTRA_${i}`,
        name: `业务${i}`,
        jobTitle: '客户经理',
        jobKey: 'boss@boss_acc_1:BK1',
        platform: 'boss' as const,
        accountId: 'boss_acc_1',
        aiDecision: 'recommend' as const,
        humanVerdict: 'false_positive' as const,
        calibrationNote: `业务驳回${i}`,
        source: 'zhiyu_business_reject' as const,
        reviewerName: '业务官'
      }))
    ]
    const html506 = renderToStaticMarkup(
      createElement(CalibrationDiffDrawer, {
        open: true,
        initialTab: 'diff',
        initialJobTitle: '客户经理',
        initialFeedbackOverride: biz5,
        isDemoMode: false,
        items: [makePromptItem({ jobTitle: '客户经理' })],
        availableJobs: [],
        candidates: hr502,
        syncingLive: false,
        liveSyncError: null,
        onSyncLiveJobs: async () => undefined,
        onSavePrompt: async () => makePromptItem({ jobTitle: '客户经理' }),
        onDeletePrompt: async () => undefined,
        onClose: () => undefined
      })
    )
    expect(html506).toMatch(
      /共 <strong[^>]*>506<\/strong> 条（共 <strong[^>]*>506<\/strong> 条分歧：知遇不合适 <strong[^>]*>5<\/strong> · 误报 <strong[^>]*>501<\/strong>.*本次送审前 <strong[^>]*>20<\/strong> 条/
    )
  })

  it('T22 (R3 P1-8: E287/E373/E396-400/E408): aligns legacy multi-account ambiguity between metrics & feedback, prefers calibrated in parent dedupe, and rejects missing accountId & conflicting jobKey account on frontend', () => {
    // E397: Legacy zhilian with 1 calibrated primary + 1 unreviewed secondary -> BOTH metrics & feedback agree (1)
    const legacyUnreviewedSec: ReviewCandidate[] = [
      makeCandidate({
        uid: 'A1',
        platform: 'zhilian',
        accountId: 'default',
        jobTitle: '系统工程师-互感器',
        jobKey: 'zhilian:CC-HGQ',
        humanVerdict: 'false_positive',
        calibrationNote: '主号纠偏'
      }),
      makeCandidate({
        uid: 'A2',
        platform: 'zhilian',
        accountId: 'zl_acc_2',
        jobTitle: '系统工程师-互感器',
        jobKey: 'zhilian:CC-HGQ',
        humanVerdict: 'unreviewed',
        calibrationNote: ''
      })
    ]
    const scopeOptLegacy = {
      platform: 'zhilian' as const,
      accountId: null,
      jobKey: 'zhilian:CC-HGQ',
      disallowMultiAccountMerge: true
    }
    const m397 = computeCalibrationMetrics(
      filterCandidatesForCalibrationScope(legacyUnreviewedSec, '系统工程师-互感器', scopeOptLegacy)
    )
    const fb397 = collectCalibrationFeedbackSummary(legacyUnreviewedSec, '系统工程师-互感器', scopeOptLegacy)
    expect(m397.calibratedCount).toBe(1)
    expect(fb397.totalCount).toBe(1)
    expect(fb397.ambiguousMultiAccountBlocked).toBeUndefined()

    // E398: Both accounts calibrated -> BOTH metrics (0) & feedback (0 + ambiguousMultiAccountBlocked) block!
    const legacyTwoCalibrated: ReviewCandidate[] = [
      legacyUnreviewedSec[0]!,
      { ...legacyUnreviewedSec[1]!, humanVerdict: 'false_positive', calibrationNote: '副号纠偏' }
    ]
    const m398 = computeCalibrationMetrics(
      filterCandidatesForCalibrationScope(legacyTwoCalibrated, '系统工程师-互感器', scopeOptLegacy)
    )
    const fb398 = collectCalibrationFeedbackSummary(legacyTwoCalibrated, '系统工程师-互感器', scopeOptLegacy)
    expect(m398.calibratedCount).toBe(0)
    expect(fb398.totalCount).toBe(0)
    expect(fb398.ambiguousMultiAccountBlocked).toBe(true)

    // E408: Legacy `boss:BK1` mixing missing accountId + explicit boss_acc_2 -> BOTH metrics (0) & feedback (0 + blocked)
    const legacyMixed = [
      makeCandidate({
        uid: 'M1',
        platform: 'boss',
        accountId: undefined,
        jobTitle: '客户经理',
        jobKey: 'boss:BK1',
        humanVerdict: 'false_positive',
        calibrationNote: '缺账号'
      }),
      makeCandidate({
        uid: 'M2',
        platform: 'boss',
        accountId: 'boss_acc_2',
        jobTitle: '客户经理',
        jobKey: 'boss:BK1',
        humanVerdict: 'false_positive',
        calibrationNote: '账号2'
      })
    ]
    const scopeBossLegacy = {
      platform: 'boss' as const,
      accountId: null,
      jobKey: 'boss:BK1',
      disallowMultiAccountMerge: true
    }
    expect(
      computeCalibrationMetrics(filterCandidatesForCalibrationScope(legacyMixed, '客户经理', scopeBossLegacy))
        .calibratedCount
    ).toBe(0)
    const fb408 = collectCalibrationFeedbackSummary(legacyMixed, '客户经理', scopeBossLegacy)
    expect(fb408.totalCount).toBe(0)
    expect(fb408.ambiguousMultiAccountBlocked).toBe(true)

    // E400: Parent `dedupeCandidatesByUid` prefers calibrated entry over earlier unreviewed entry
    const parentDeduped = dedupeCandidatesByUid([
      makeCandidate({
        uid: 'dup-parent',
        platform: 'boss',
        accountId: 'boss_acc_1',
        jobTitle: '客户经理',
        jobKey: 'boss@boss_acc_1:BK1',
        humanVerdict: 'unreviewed',
        calibrationNote: ''
      }),
      makeCandidate({
        uid: 'dup-parent',
        platform: 'boss',
        accountId: 'boss_acc_1',
        jobTitle: '客户经理',
        jobKey: 'boss@boss_acc_1:BK1',
        humanVerdict: 'false_positive',
        calibrationNote: '后出现的已校准',
        calibrationNoteSource: 'hr_manual'
      })
    ])
    expect(parentDeduped).toHaveLength(1)
    expect(parentDeduped[0]!.humanVerdict).toBe('false_positive')
    expect(parentDeduped[0]!.calibrationNote).toBe('后出现的已校准')

    // E399: Missing accountId is NOT silently treated as 'default' for scoped `boss@default:BK1`
    const missingAccCand = makeCandidate({
      uid: 'without',
      platform: 'boss',
      accountId: undefined,
      jobTitle: '客户经理',
      jobKey: 'boss:BK1',
      humanVerdict: 'false_positive',
      calibrationNote: '无账号'
    })
    const scopeDefault = { platform: 'boss' as const, accountId: 'default', jobKey: 'boss@default:BK1' }
    expect(filterCandidatesForCalibrationScope([missingAccCand], '客户经理', scopeDefault)).toEqual([])
    expect(collectCalibrationFeedbackSummary([missingAccCand], '客户经理', scopeDefault).totalCount).toBe(0)

    // E396/E373/E684: Sample with conflicting account inside jobKey (`boss@boss_acc_2:BK1`) excluded on frontend
    const conflictedKeyCand = makeCandidate({
      uid: 'bad',
      platform: 'boss',
      accountId: 'boss_acc_1',
      jobTitle: '客户经理',
      jobKey: 'boss@boss_acc_2:BK1',
      humanVerdict: 'false_positive',
      calibrationNote: '账号与键冲突'
    })
    const scopeAcc1 = { platform: 'boss' as const, accountId: 'boss_acc_1', jobKey: 'boss@boss_acc_1:BK1' }
    expect(filterCandidatesForCalibrationScope([conflictedKeyCand], '客户经理', scopeAcc1)).toEqual([])
    expect(collectCalibrationFeedbackSummary([conflictedKeyCand], '客户经理', scopeAcc1).totalCount).toBe(0)
  })

  it('T23 (R4 P0-1 & P1-6: E33-37/E52-61): preserves push-origin job on same-account job switch without resync, blocks resync overwrite, refuses version:1 bare cache & incomplete tx on multi-job history, and clears false overview counts', async () => {
    const ts1 = '2026-12-22T01:00:00.000Z'
    const ts2 = '2026-12-22T02:00:00.000Z'

    const makeFakeZhiyuClient = (noteText: string) =>
      ({
        getOrigin: () => 'https://zhiyu.example.com',
        callReadOnlySkillTool: async (tool: string, params: Record<string, unknown>) => {
          if (tool === 'screening_get_batch') {
            return {
              batch: { id: String(params.batchId), title: '客户经理批次', businessDate: '2026-12-22' },
              candidates: [
                {
                  uid: 'identical',
                  name: '合成identical',
                  reviews: [
                    {
                      reviewerId: 'r-1',
                      reviewerName: '离线面试官',
                      status: 'reject',
                      note: noteText,
                      updatedAt: ts1
                    }
                  ]
                }
              ]
            }
          }
          return { hasFeedback: true }
        }
      }) as unknown as ZhiyuClient

    const makeRoundCand = (overrides: Partial<ReviewCandidate>): ReviewCandidate =>
      makeCandidate({
        uid: 'identical',
        name: '合成identical',
        platform: 'boss',
        accountId: 'boss_acc_1',
        decision: 'recommend',
        score: 88,
        summary: '离线',
        draftReason: 'AI依据',
        humanVerdict: 'unreviewed',
        calibrationNote: undefined,
        pushState: { status: 'not_pushed', requestId: null, batchId: null },
        ...overrides
      })

    // --- Path 1 (E34/E54/E55): Sync once on B/BK1 -> switch to unpushed A/AK1 -> NO resync -> B keeps on2, A has 0, overview null, AND resync does NOT overwrite cache ---
    {
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'item573-r4-p0-1-precached-'))
      tmpDirs.push(dir)
      const configStore = new ConfigStore({ hrWorkspace: dir })
      const talentPoolStore = new TalentPoolStore({ configStore })
      const captureBatchStore = new CaptureBatchStore({ configStore, talentPoolStore })
      const syncSvc = new ZhiyuFeedbackSyncService({
        configStore,
        talentPoolStore,
        zhiyuClient: makeFakeZhiyuClient('旧B岗客户经理驳回on2')
      })

      const roundB: ReviewRoundFile = {
        schemaVersion: 1,
        platform: 'boss',
        roundId: 'round-b-orig',
        jobContext: { key: 'boss@boss_acc_1:BK1', title: '客户经理', requirements: '' },
        updatedAt: ts1,
        candidates: [
          makeRoundCand({
            roundId: 'round-b-orig',
            jobKey: 'boss@boss_acc_1:BK1',
            jobTitle: '客户经理',
            jobTitleSource: 'candidate',
            pushState: { status: 'succeeded', requestId: 'req-b', batchId: 'on2', pushedAt: ts1 }
          })
        ]
      }
      await configStore.writeRound(roundB)
      await talentPoolStore.recordRoundEvaluations(roundB)

      const firstSync = await syncSvc.syncResults({ force: true })
      expect(firstSync.summariesByJob).toHaveLength(1)
      expect(firstSync.summariesByJob[0]!.jobTitle).toBe('客户经理')
      expect(firstSync.summariesByJob[0]!.rejectCount).toBe(1)

      // Now candidate switches to A/AK1 (unpushed, unreviewed) — DO NOT RE-SYNC!
      const roundA: ReviewRoundFile = {
        schemaVersion: 1,
        platform: 'boss',
        roundId: 'round-a-new',
        jobContext: { key: 'boss@boss_acc_1:AK1', title: '系统工程师-互感器', requirements: '' },
        updatedAt: ts2,
        candidates: [
          makeRoundCand({
            roundId: 'round-a-new',
            jobKey: 'boss@boss_acc_1:AK1',
            jobTitle: '系统工程师-互感器',
            jobTitleSource: 'candidate',
            pushState: { status: 'not_pushed', requestId: null, batchId: null }
          })
        ]
      }
      await configStore.writeRound(roundA)
      const enrichedA = await talentPoolStore.recordRoundEvaluations(roundA)
      await captureBatchStore.recordReviewBatch({
        platform: 'boss',
        roundId: 'round-a-new',
        accountId: 'boss_acc_1',
        jobKey: 'boss@boss_acc_1:AK1',
        jobTitle: '系统工程师-互感器',
        candidates: enrichedA,
        capturedAt: ts2
      })

      // Without resync: HTTP summaries keep on2 strictly on B, 0 on A!
      const summariesNoResync = await syncSvc.buildJobConversionSummaries({})
      expect(summariesNoResync.find((s) => s.jobTitle === '系统工程师-互感器')).toBeUndefined()
      const bSum = summariesNoResync.find((s) => s.jobTitle === '客户经理')
      expect(bSum?.rejectCount).toBe(1)
      expect(bSum?.rejectFeedbackSamples[0]?.jobKey).toBe('boss@boss_acc_1:BK1')

      // CaptureBatch for A has pushState=not_pushed & zhiyuScreening=undefined; overview for A is null!
      const batchesA = await syncSvc.enrichCaptureBatches(
        await captureBatchStore.listCaptureBatches({ dedupeMode: 'latest_wins' })
      )
      const candA = batchesA.batches.flatMap((b) => b.candidates).find((c) => c.uid === 'identical')!
      expect(candA.jobTitle).toBe('系统工程师-互感器')
      expect(candA.pushState.status).toBe('not_pushed')
      expect(candA.zhiyuScreening).toBeUndefined()
      expect(
        scopeJobZhiyuConversionSummary(null, {
          jobTitle: '系统工程师-互感器',
          platform: 'boss',
          accountId: 'boss_acc_1',
          jobKey: 'boss@boss_acc_1:AK1',
          candidates: [candA]
        })
      ).toBeNull()

      // Re-sync after switch (E55): cache MUST still preserve sourceJobTitle='客户经理', NEVER overwrite to A!
      await syncSvc.syncResults({ force: true })
      const rawCache = JSON.parse(await fs.readFile(syncSvc.getCachePath(), 'utf8')) as {
        byCandidateKey: Record<string, { sourceJobTitle?: string | null; sourceJobKey?: string | null }>
      }
      expect(rawCache.byCandidateKey['boss@boss_acc_1:identical#on2']?.sourceJobTitle).toBe('客户经理')
      expect(rawCache.byCandidateKey['boss@boss_acc_1:identical#on2']?.sourceJobKey).toBe(
        'boss@boss_acc_1:BK1'
      )
      const summariesAfterResync = await syncSvc.buildJobConversionSummaries({})
      expect(summariesAfterResync.find((s) => s.jobTitle === '系统工程师-互感器')).toBeUndefined()
    }

    // --- Path 2 (E35/E53): Switch B -> A BEFORE first sync -> sync -> on2 stays on B, 0 on A ---
    {
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'item573-r4-p0-1-fresh-'))
      tmpDirs.push(dir)
      const configStore = new ConfigStore({ hrWorkspace: dir })
      const talentPoolStore = new TalentPoolStore({ configStore })
      const captureBatchStore = new CaptureBatchStore({ configStore, talentPoolStore })
      const syncSvc = new ZhiyuFeedbackSyncService({
        configStore,
        talentPoolStore,
        zhiyuClient: makeFakeZhiyuClient('旧B岗客户经理驳回on2')
      })

      const roundB: ReviewRoundFile = {
        schemaVersion: 1,
        platform: 'boss',
        roundId: 'round-b-orig',
        jobContext: { key: 'boss@boss_acc_1:BK1', title: '客户经理', requirements: '' },
        updatedAt: ts1,
        candidates: [
          makeRoundCand({
            roundId: 'round-b-orig',
            jobKey: 'boss@boss_acc_1:BK1',
            jobTitle: '客户经理',
            jobTitleSource: 'candidate',
            pushState: { status: 'succeeded', requestId: 'req-b', batchId: 'on2', pushedAt: ts1 }
          })
        ]
      }
      await configStore.writeRound(roundB)
      await talentPoolStore.recordRoundEvaluations(roundB)

      const roundA: ReviewRoundFile = {
        schemaVersion: 1,
        platform: 'boss',
        roundId: 'round-a-new',
        jobContext: { key: 'boss@boss_acc_1:AK1', title: '系统工程师-互感器', requirements: '' },
        updatedAt: ts2,
        candidates: [
          makeRoundCand({
            roundId: 'round-a-new',
            jobKey: 'boss@boss_acc_1:AK1',
            jobTitle: '系统工程师-互感器',
            jobTitleSource: 'candidate',
            pushState: { status: 'not_pushed', requestId: null, batchId: null }
          })
        ]
      }
      await configStore.writeRound(roundA)
      const enrichedA = await talentPoolStore.recordRoundEvaluations(roundA)
      await captureBatchStore.recordReviewBatch({
        platform: 'boss',
        roundId: 'round-a-new',
        accountId: 'boss_acc_1',
        jobKey: 'boss@boss_acc_1:AK1',
        jobTitle: '系统工程师-互感器',
        candidates: enrichedA,
        capturedAt: ts2
      })

      const res = await syncSvc.syncResults({ force: true })
      expect(res.summariesByJob.find((s) => s.jobTitle === '系统工程师-互感器')).toBeUndefined()
      expect(res.summariesByJob.find((s) => s.jobTitle === '客户经理')?.rejectCount).toBe(1)
    }

    // --- Path 3 (E36/E58-60): Real `version: 1` legacy bare cache `boss:identical` ---
    {
      // 3a. Multi-job history (B + A) -> REFUSE auto-attribution!
      const dirMulti = await fs.mkdtemp(path.join(os.tmpdir(), 'item573-r4-p0-1-legacy-multi-'))
      tmpDirs.push(dirMulti)
      const cfgMulti = new ConfigStore({ hrWorkspace: dirMulti })
      const poolMulti = new TalentPoolStore({ configStore: cfgMulti })
      await poolMulti.recordRoundEvaluations({
        schemaVersion: 1,
        platform: 'boss',
        roundId: 'orig-b',
        jobContext: { key: 'boss@boss_acc_1:BK1', title: '客户经理', requirements: '' },
        updatedAt: ts1,
        candidates: [
          makeRoundCand({
            roundId: 'orig-b',
            jobKey: 'boss@boss_acc_1:BK1',
            jobTitle: '客户经理',
            jobTitleSource: 'candidate',
            pushState: { status: 'not_pushed', requestId: null, batchId: null }
          })
        ]
      })
      await poolMulti.recordRoundEvaluations({
        schemaVersion: 1,
        platform: 'boss',
        roundId: 'new-a',
        jobContext: { key: 'boss@boss_acc_1:AK1', title: '系统工程师-互感器', requirements: '' },
        updatedAt: ts2,
        candidates: [
          makeRoundCand({
            roundId: 'new-a',
            jobKey: 'boss@boss_acc_1:AK1',
            jobTitle: '系统工程师-互感器',
            jobTitleSource: 'candidate',
            pushState: { status: 'not_pushed', requestId: null, batchId: null }
          })
        ]
      })
      const legacyMultiSvc = new ZhiyuFeedbackSyncService({
        configStore: cfgMulti,
        talentPoolStore: poolMulti,
        zhiyuClient: makeFakeZhiyuClient('仅原B岗旧缓存评语')
      })
      await fs.mkdir(path.dirname(legacyMultiSvc.getCachePath()), { recursive: true })
      await fs.writeFile(
        legacyMultiSvc.getCachePath(),
        JSON.stringify({
          version: 1,
          updatedAt: ts1,
          lastSyncAt: ts1,
          lastAttemptAt: ts1,
          lastError: null,
          batches: {},
          byCandidateKey: {
            'boss:identical': {
              batchId: 'on2',
              batchUrl: 'https://zhiyu.example.com/batches/on2',
              aggregatedStatus: 'reject',
              reviewerCount: 1,
              primaryReviewerName: '业务',
              primaryNote: '仅原B岗旧缓存评语',
              latestUpdatedAt: ts1,
              reviewers: [{ reviewerName: '业务', status: 'reject', note: '仅原B岗旧缓存评语', updatedAt: ts1 }],
              syncedAt: ts1,
              matchMethod: 'uid_exact'
            }
          }
        }),
        'utf8'
      )
      expect(await legacyMultiSvc.buildJobConversionSummaries({})).toEqual([])
      const poolListMulti = await legacyMultiSvc.enrichTalentPoolList(
        await poolMulti.listTalentPool({ foregroundOnly: false })
      )
      expect(poolListMulti.items.every((it) => it.zhiyuScreening === undefined)).toBe(true)

      // 3b. Positive control (E58): Single-job history with real `version: 1` bare cache -> STILL readable!
      const dirSingle = await fs.mkdtemp(path.join(os.tmpdir(), 'item573-r4-p0-1-legacy-single-'))
      tmpDirs.push(dirSingle)
      const cfgSingle = new ConfigStore({ hrWorkspace: dirSingle })
      const poolSingle = new TalentPoolStore({ configStore: cfgSingle })
      await poolSingle.recordRoundEvaluations({
        schemaVersion: 1,
        platform: 'boss',
        roundId: 'orig-b',
        jobContext: { key: 'boss@boss_acc_1:BK1', title: '客户经理', requirements: '' },
        updatedAt: ts1,
        candidates: [
          makeRoundCand({
            roundId: 'orig-b',
            jobKey: 'boss@boss_acc_1:BK1',
            jobTitle: '客户经理',
            jobTitleSource: 'candidate',
            pushState: { status: 'succeeded', requestId: 'req-b', batchId: 'on2', pushedAt: ts1 }
          })
        ]
      })
      const legacySingleSvc = new ZhiyuFeedbackSyncService({
        configStore: cfgSingle,
        talentPoolStore: poolSingle,
        zhiyuClient: makeFakeZhiyuClient('仅原B岗旧缓存评语')
      })
      await fs.mkdir(path.dirname(legacySingleSvc.getCachePath()), { recursive: true })
      await fs.writeFile(
        legacySingleSvc.getCachePath(),
        JSON.stringify({
          version: 1,
          updatedAt: ts1,
          lastSyncAt: ts1,
          lastAttemptAt: ts1,
          lastError: null,
          batches: {},
          byCandidateKey: {
            'boss:identical': {
              batchId: 'on2',
              batchUrl: 'https://zhiyu.example.com/batches/on2',
              aggregatedStatus: 'reject',
              reviewerCount: 1,
              primaryReviewerName: '业务',
              primaryNote: '仅原B岗旧缓存评语',
              latestUpdatedAt: ts1,
              reviewers: [{ reviewerName: '业务', status: 'reject', note: '仅原B岗旧缓存评语', updatedAt: ts1 }],
              syncedAt: ts1,
              matchMethod: 'uid_exact'
            }
          }
        }),
        'utf8'
      )
      const singleSummaries = await legacySingleSvc.buildJobConversionSummaries({})
      expect(singleSummaries).toHaveLength(1)
      expect(singleSummaries[0]!.jobTitle).toBe('客户经理')
      expect(singleSummaries[0]!.rejectCount).toBe(1)
    }

    // --- Path 4 (E37/E61): PushTransaction WITH accountId but WITHOUT jobTitle on multi-job history -> REFUSE auto-attribution to A! ---
    {
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'item573-r4-p0-1-incomp-tx-'))
      tmpDirs.push(dir)
      const configStore = new ConfigStore({ hrWorkspace: dir })
      const talentPoolStore = new TalentPoolStore({ configStore })
      const captureBatchStore = new CaptureBatchStore({ configStore, talentPoolStore })
      await talentPoolStore.recordRoundEvaluations({
        schemaVersion: 1,
        platform: 'boss',
        roundId: 'orig-b',
        jobContext: { key: 'boss@boss_acc_1:BK1', title: '客户经理', requirements: '' },
        updatedAt: ts1,
        candidates: [
          makeRoundCand({
            roundId: 'orig-b',
            jobKey: 'boss@boss_acc_1:BK1',
            jobTitle: '客户经理',
            jobTitleSource: 'candidate'
          })
        ]
      })
      const enrichedA = await talentPoolStore.recordRoundEvaluations({
        schemaVersion: 1,
        platform: 'boss',
        roundId: 'new-a',
        jobContext: { key: 'boss@boss_acc_1:AK1', title: '系统工程师-互感器', requirements: '' },
        updatedAt: ts2,
        candidates: [
          makeRoundCand({
            roundId: 'new-a',
            jobKey: 'boss@boss_acc_1:AK1',
            jobTitle: '系统工程师-互感器',
            jobTitleSource: 'candidate'
          })
        ]
      })
      await captureBatchStore.recordReviewBatch({
        platform: 'boss',
        roundId: 'new-a',
        accountId: 'boss_acc_1',
        jobKey: 'boss@boss_acc_1:AK1',
        jobTitle: '系统工程师-互感器',
        candidates: enrichedA,
        capturedAt: ts2
      })
      await configStore.savePushTransaction({
        requestId: 'req-incomplete',
        platform: 'boss',
        accountId: 'boss_acc_1',
        roundId: 'orig-b',
        sourceBatchId: 'src-incomp',
        sourceRunId: 'run-incomp',
        sourceJobTitle: null,
        title: '无岗批次',
        account: 'boss_acc_1',
        candidateUids: ['identical'],
        reviewerIds: ['r-1'],
        materialIds: {},
        status: 'succeeded',
        batchId: 'on2',
        locked: false,
        createdAt: ts1,
        updatedAt: ts1,
        pushedAt: ts1,
        reconciledAt: ts1,
        lastError: null
      })
      const syncSvc = new ZhiyuFeedbackSyncService({
        configStore,
        talentPoolStore,
        zhiyuClient: makeFakeZhiyuClient('旧B岗客户经理驳回on2')
      })
      await syncSvc.syncResults({ force: true })
      const sums = await syncSvc.buildJobConversionSummaries({})
      expect(sums.find((s) => s.jobTitle === '系统工程师-互感器')).toBeUndefined()
      const batchesA = await syncSvc.enrichCaptureBatches(
        await captureBatchStore.listCaptureBatches({ dedupeMode: 'latest_wins' })
      )
      const candA = batchesA.batches.flatMap((b) => b.candidates).find((c) => c.uid === 'identical')!
      expect(candA.pushState.status).toBe('not_pushed')
      expect(candA.zhiyuScreening).toBeUndefined()
    }

    // --- Path 5 (P1-6: E33/E52): Authoritative PushTransaction for B/BK1 -> A overview MUST NOT count pushed=1/pending=1 ---
    {
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'item573-r4-p1-6-overview-'))
      tmpDirs.push(dir)
      const configStore = new ConfigStore({ hrWorkspace: dir })
      const talentPoolStore = new TalentPoolStore({ configStore })
      const captureBatchStore = new CaptureBatchStore({ configStore, talentPoolStore })
      await configStore.savePushTransaction({
        requestId: 'req-auth-b',
        platform: 'boss',
        accountId: 'boss_acc_1',
        roundId: 'orig-b',
        sourceBatchId: 'src-b',
        sourceRunId: 'run-b',
        sourceJobTitle: '客户经理',
        effectiveJobContextKey: 'boss@boss_acc_1:BK1',
        title: '客户经理批次',
        account: 'boss_acc_1',
        candidateUids: ['identical'],
        reviewerIds: ['r-1'],
        materialIds: {},
        status: 'succeeded',
        batchId: 'on2',
        locked: false,
        createdAt: ts1,
        updatedAt: ts1,
        pushedAt: ts1,
        reconciledAt: ts1,
        lastError: null
      })
      await talentPoolStore.recordRoundEvaluations({
        schemaVersion: 1,
        platform: 'boss',
        roundId: 'orig-b',
        jobContext: { key: 'boss@boss_acc_1:BK1', title: '客户经理', requirements: '' },
        updatedAt: ts1,
        candidates: [
          makeRoundCand({
            roundId: 'orig-b',
            jobKey: 'boss@boss_acc_1:BK1',
            jobTitle: '客户经理',
            jobTitleSource: 'candidate',
            pushState: { status: 'succeeded', requestId: 'req-auth-b', batchId: 'on2', pushedAt: ts1 }
          })
        ]
      })
      const enrichedA = await talentPoolStore.recordRoundEvaluations({
        schemaVersion: 1,
        platform: 'boss',
        roundId: 'new-a',
        jobContext: { key: 'boss@boss_acc_1:AK1', title: '系统工程师-互感器', requirements: '' },
        updatedAt: ts2,
        candidates: [
          makeRoundCand({
            roundId: 'new-a',
            jobKey: 'boss@boss_acc_1:AK1',
            jobTitle: '系统工程师-互感器',
            jobTitleSource: 'candidate',
            pushState: { status: 'not_pushed', requestId: null, batchId: null }
          })
        ]
      })
      await captureBatchStore.recordReviewBatch({
        platform: 'boss',
        roundId: 'new-a',
        accountId: 'boss_acc_1',
        jobKey: 'boss@boss_acc_1:AK1',
        jobTitle: '系统工程师-互感器',
        candidates: enrichedA,
        capturedAt: ts2
      })
      const batchList = await captureBatchStore.listCaptureBatches({
        dedupeMode: 'latest_wins'
      })
      const candA = batchList.batches.flatMap((b) => b.candidates).find((c) => c.uid === 'identical')!
      expect(candA.pushState.status).toBe('not_pushed')
      expect(
        computeJobZhiyuMetrics([candA], '系统工程师-互感器', {
          platform: 'boss',
          accountId: 'boss_acc_1',
          jobKey: 'boss@boss_acc_1:AK1'
        })
      ).toBeNull()
      // Even if a synthetic stale candidate carried B's pushedJobTitle on A, client-side guard STILL returns null!
      const staleLocalCand: ReviewCandidate = {
        ...candA,
        pushState: {
          status: 'succeeded',
          requestId: 'req-auth-b',
          batchId: 'on2',
          pushedJobTitle: '客户经理',
          pushedJobKey: 'boss@boss_acc_1:BK1'
        }
      }
      expect(
        scopeJobZhiyuConversionSummary(null, {
          jobTitle: '系统工程师-互感器',
          platform: 'boss',
          accountId: 'boss_acc_1',
          jobKey: 'boss@boss_acc_1:AK1',
          candidates: [staleLocalCand]
        })
      ).toBeNull()
    }
  })

  it('T24 (R4 P0-2: E41-43): keeps same-account same-title distinct real IDs (BK2 vs BK3) separate across aggregateUnifiedJobs, ReviewWorkbench, CalibrationDiffDrawer, POST/PUT so selecting BK2 NEVER reads Z or writes BK3', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'item573-r4-p0-2-same-acc-split-'))
    tmpDirs.push(dir)
    const configStore = new ConfigStore({ hrWorkspace: dir })
    const jobPromptStore = new JobPromptStore({ configStore })
    const coordinator = new ChannelSessionCoordinator({
      sleep: async () => undefined,
      liepinSessionPath: path.join(dir, 'sessions', 'liepin.json'),
      hrWorkspace: dir
    })

    // Seed boss_acc_1:BK1 (v1) and boss_acc_2:BK3 (v1) — BK2 has NO saved prompt!
    await jobPromptStore.upsert({
      jobKey: 'boss@boss_acc_1:BK1',
      platform: 'boss',
      accountId: 'boss_acc_1',
      jobId: 'BK1',
      jobTitle: '客户经理',
      prompt: '原画像boss@boss_acc_1:BK1'
    })
    await jobPromptStore.upsert({
      jobKey: 'boss@boss_acc_2:BK3',
      platform: 'boss',
      accountId: 'boss_acc_2',
      jobId: 'BK3',
      jobTitle: '客户经理',
      prompt: '原画像boss@boss_acc_2:BK3'
    })

    const liveBK2: AvailableJobOption = {
      jobKey: 'boss@boss_acc_2:BK2',
      jobId: 'BK2',
      jobTitle: '客户经理',
      platform: 'boss',
      accountId: 'boss_acc_2',
      source: 'live_platform',
      hasPrompt: false,
      jobStatus: 'active',
      updatedAt: '2026-12-22T02:00:00Z'
    }

    // Unit check: aggregateUnifiedJobs MUST split BK2 and BK3 into separate rows!
    const storedBefore = await jobPromptStore.list()
    const unified = aggregateUnifiedJobs(storedBefore, [liveBK2], null)
    const acc2Rows = unified.filter(
      (u) => u.scopedPlatform === 'boss' && u.accountId === 'boss_acc_2' && u.jobTitle === '客户经理'
    )
    expect(acc2Rows).toHaveLength(2)
    expect(acc2Rows.map((r) => r.jobId).sort()).toEqual(['BK2', 'BK3'])
    expect(acc2Rows.find((r) => r.jobId === 'BK2')?.masterRecord).toBeNull()
    expect(acc2Rows.find((r) => r.jobId === 'BK3')?.masterRecord?.jobKey).toBe('boss@boss_acc_2:BK3')

    // End-to-end UI + real HTTP router check (E41: Y on BK2 + Z on BK3)
    const recordedPost: Array<{ jobKey?: string | null; accountId?: string | null; uids: string[]; extraHint?: string }> = []
    const recordedPut: Array<{ jobKey: string; jobId?: string | null; accountId?: string | null }> = []

    const router = createRecruitingHttpRouter({
      configStore,
      jobPromptStore,
      jobPromptGenerator: new JobPromptGenerator({
        customCalibrator: async () => ({
          provider: 'mock',
          model: 'offline',
          rawText: JSON.stringify({ revisedPrompt: '新版BK2客户经理', changeSummary: ['仅针对BK2修订'] })
        })
      }),
      coordinator,
      zhiyuClient: new ZhiyuClient({
        configStore,
        secretStore: new SecretStore({ filePath: path.join(dir, 'secrets.json') }),
        origin: 'https://zhiyu.example.com'
      })
    })

    const candY = makeCandidate({
      uid: 'Y',
      name: '合成Y',
      platform: 'boss',
      accountId: 'boss_acc_2',
      jobTitle: '客户经理',
      jobKey: 'boss@boss_acc_2:BK2',
      humanVerdict: 'false_positive',
      calibrationNote: '评语Yboss@boss_acc_2:BK2',
      calibrationNoteSource: 'hr_manual'
    })
    const candZ = makeCandidate({
      uid: 'Z',
      name: '合成Z',
      platform: 'boss',
      accountId: 'boss_acc_2',
      jobTitle: '客户经理',
      jobKey: 'boss@boss_acc_2:BK3',
      humanVerdict: 'false_positive',
      calibrationNote: '评语Zboss@boss_acc_2:BK3',
      calibrationNoteSource: 'hr_manual'
    })
    const candX = makeCandidate({
      uid: 'X',
      name: '合成X',
      platform: 'boss',
      accountId: 'boss_acc_1',
      jobTitle: '客户经理',
      jobKey: 'boss@boss_acc_1:BK1',
      humanVerdict: 'false_positive',
      calibrationNote: '评语Xboss@boss_acc_1:BK1',
      calibrationNoteSource: 'hr_manual'
    })

    const batches: CaptureBatchView[] = [
      {
        batchId: 'b-bk2',
        batchNumber: 1,
        platform: 'boss',
        accountId: 'boss_acc_2',
        jobTitle: '客户经理',
        roundId: 'r-bk2',
        source: 'review_round',
        createdAt: '2026-12-22T02:00:00Z',
        updatedAt: '2026-12-22T02:00:00Z',
        candidateCount: 1,
        isLatest: true,
        candidates: [candY]
      },
      {
        batchId: 'b-bk3',
        batchNumber: 2,
        platform: 'boss',
        accountId: 'boss_acc_2',
        jobTitle: '客户经理',
        roundId: 'r-bk3',
        source: 'review_round',
        createdAt: '2026-12-22T01:30:00Z',
        updatedAt: '2026-12-22T01:30:00Z',
        candidateCount: 1,
        isLatest: false,
        candidates: [candZ]
      },
      {
        batchId: 'b-bk1',
        batchNumber: 3,
        platform: 'boss',
        accountId: 'boss_acc_1',
        jobTitle: '客户经理',
        roundId: 'r-bk1',
        source: 'review_round',
        createdAt: '2026-12-22T01:00:00Z',
        updatedAt: '2026-12-22T01:00:00Z',
        candidateCount: 1,
        isLatest: false,
        candidates: [candX]
      }
    ]

    let currentAvailableJobs: AvailableJobOption[] = [liveBK2]
    let currentBatches: CaptureBatchView[] = batches
    const apiClient: RecruitingApiClient = {
      listBatches: async () => ({
        batches: currentBatches,
        totalUniqueCandidates: currentBatches.flatMap((b) => b.candidates).length,
        totalBatchEntries: currentBatches.flatMap((b) => b.candidates).length
      }),
      listJobPrompts: async () => {
        const items = await jobPromptStore.list()
        return {
          items,
          availableJobs: currentAvailableJobs,
          historicalStandards: [],
          archivedJobs: [],
          activeJobCount: items.length + currentAvailableJobs.length,
          historicalStandardCount: 0,
          matched: null,
          hasPrompt: items.length > 0
        }
      },
      listRounds: async () => [],
      getRound: async () => createDemoRound(),
      listTalentPool: async () => ({ items: [] }),
      getHealth: async () => createDemoDiagnostics(),
      listChannelAccounts: async () => ({
        accounts: [],
        configuredAccounts: {
          boss: [
            { platform: 'boss', accountId: 'boss_acc_1', displayName: 'boss_acc_1', state: 'connected' },
            { platform: 'boss', accountId: 'boss_acc_2', displayName: 'boss_acc_2', state: 'connected' }
          ]
        }
      }),
      calibrateJobPrompt: async (payload: JobPromptCalibrateRequest) => {
        recordedPost.push({
          jobKey: payload.jobKey,
          accountId: payload.accountId,
          uids: (payload.feedbackItems ?? []).map((f: CalibrationFeedbackItem) => f.uid),
          extraHint: payload.extraHint
        })
        const resp = await router.handleRequest({
          method: 'POST',
          path: '/api/recruiting/job-prompts/calibrate',
          body: payload
        })
        expect(resp.status).toBe(200)
        return (resp.body as { data: JobPromptCalibrateResponse }).data
      },
      saveJobPrompt: async (
        jobKey: string,
        payload: Parameters<NonNullable<RecruitingApiClient['saveJobPrompt']>>[1]
      ) => {
        recordedPut.push({ jobKey, jobId: payload.jobId, accountId: payload.accountId })
        const resp = await router.handleRequest({
          method: 'PUT',
          path: `/api/recruiting/job-prompts/${encodeURIComponent(jobKey)}`,
          body: payload
        })
        expect(resp.status).toBe(200)
        return { item: (resp.body as { item: JobPromptRecord }).item }
      },
      deleteJobPrompt: async () => undefined,
      getZhiyuResultsSummary: async () => ({
        lastSyncAt: null,
        degradedError: null,
        totals: { pushed: 0, interview: 0, reject: 0, hold: 0, pending: 0, interviewRate: null },
        jobs: []
      }),
      getZhiyuAuth: async () => ({ authenticated: false })
    } as unknown as RecruitingApiClient

    await act(async () => {
      root = createRoot(mountContainer as unknown as Element)
      root.render(createElement(RecruitingReviewTab, { apiClient, isActive: false }))
      await new Promise((r) => setTimeout(r, 25))
    })

    // Filter explicitly to Account 2 -> Y (BK2) is active candidate!
    const acc2FilterBtn = mountContainer.querySelector('[data-testid="review-account-filter-boss:boss_acc_2"]')
    expect(acc2FilterBtn).not.toBeNull()
    await act(async () => {
      acc2FilterBtn!.click()
      await Promise.resolve()
    })

    // Open CalibrationDiffDrawer -> generate & confirm save
    const openBtn = mountContainer.querySelector('[data-testid="strip-open-diff-btn"]')!
    expect(openBtn).not.toBeNull()
    await act(async () => {
      openBtn.click()
      await Promise.resolve()
      await Promise.resolve()
    })

    // Verify ONLY Y (BK2) is shown in feedback — Z (BK3) MUST NOT appear!
    const cardsDebug = mountContainer
      .querySelectorAll('button')
      .filter((b) => (b.getAttribute('data-testid') ?? '').startsWith('calibration-job-card-'))
      .map((b) => `${b.getAttribute('data-testid')}|selected=${(b.getAttribute('class') ?? '').includes('border-accent-ai-border')}`)
    expect(cardsDebug).toContain('calibration-job-card-boss@boss_acc_2::客户经理#BK2|selected=true')
    const drawerText = mountContainer.textContent
    expect(drawerText).toContain('评语Yboss@boss_acc_2:BK2')
    expect(drawerText).not.toContain('评语Zboss@boss_acc_2:BK3')

    const findRunDiffBtn = () =>
      mountContainer.querySelector('[data-testid="run-calibration-diff-btn"]') ??
      mountContainer
        .querySelectorAll('button')
        .find((b) => b.textContent.includes('立即生成修订建议与 Diff'))!

    await act(async () => {
      findRunDiffBtn().click()
      await new Promise((r) => setTimeout(r, 20))
    })
    await act(async () => {
      mountContainer.querySelector('[data-testid="confirm-apply-diff-btn"]')!.click()
      await new Promise((r) => setTimeout(r, 25))
    })

    expect(recordedPost).toHaveLength(1)
    expect(recordedPost[0]!.jobKey).toBe('boss@boss_acc_2:BK2')
    expect(recordedPost[0]!.accountId).toBe('boss_acc_2')
    expect(recordedPost[0]!.uids).toEqual(['Y'])

    expect(recordedPut).toHaveLength(1)
    expect(recordedPut[0]!.jobKey).toBe('boss@boss_acc_2:BK2')
    expect(recordedPut[0]!.jobId).toBe('BK2')

    const afterItems = await jobPromptStore.list()
    const bk3After = afterItems.find((i) => i.jobKey === 'boss@boss_acc_2:BK3')!
    const bk2After = afterItems.find((i) => i.jobKey === 'boss@boss_acc_2:BK2')!
    expect(bk3After.version).toBe(1)
    expect(bk3After.prompt).toBe('原画像boss@boss_acc_2:BK3')
    expect(bk2After.version).toBe(1)
    expect(bk2After.prompt).toBe('新版BK2客户经理')

    // E42 variant (without availableJobs AND without Z, using extraHint only for a fresh BK4 on boss_acc_2):
    currentAvailableJobs = []
    currentBatches = [
      {
        batchId: 'b-bk4',
        batchNumber: 1,
        platform: 'boss',
        accountId: 'boss_acc_2',
        jobTitle: '客户经理',
        roundId: 'r-bk4',
        source: 'review_round',
        createdAt: '2026-12-22T03:00:00Z',
        updatedAt: '2026-12-22T03:00:00Z',
        candidateCount: 1,
        isLatest: true,
        candidates: [
          makeCandidate({
            uid: 'Y4',
            name: '合成Y4',
            platform: 'boss',
            accountId: 'boss_acc_2',
            jobTitle: '客户经理',
            jobKey: 'boss@boss_acc_2:BK4',
            humanVerdict: 'unreviewed',
            calibrationNote: ''
          })
        ]
      }
    ]
    await act(async () => {
      root!.unmount()
      root = createRoot(mountContainer as unknown as Element)
      root.render(createElement(RecruitingReviewTab, { apiClient, isActive: false }))
      await new Promise((r) => setTimeout(r, 25))
    })
    await act(async () => {
      mountContainer.querySelector('[data-testid="strip-open-diff-btn"]')!.click()
      await Promise.resolve()
      await Promise.resolve()
    })
    const hintInput = mountContainer
      .querySelectorAll('input')
      .find((i) => (i.getAttribute('placeholder') ?? '').includes('可选补充要求'))!
    await setControlledValue(hintInput, '仅BK4在招岗要求')
    await act(async () => {
      findRunDiffBtn().click()
      await new Promise((r) => setTimeout(r, 20))
    })
    await act(async () => {
      mountContainer.querySelector('[data-testid="confirm-apply-diff-btn"]')!.click()
      await new Promise((r) => setTimeout(r, 25))
    })
    expect(recordedPost[1]!.jobKey).toBe('boss@boss_acc_2:BK4')
    expect(recordedPut[1]!.jobKey).toBe('boss@boss_acc_2:BK4')
    const bk3Final = (await jobPromptStore.list()).find((i) => i.jobKey === 'boss@boss_acc_2:BK3')!
    expect(bk3Final.version).toBe(1)
    expect(bk3Final.prompt).toBe('原画像boss@boss_acc_2:BK3')
  })

  it('T25 (R4 P0-3: E44-47/E109-113): recruit_round_save_review marks omitted jobTitle in mixed batches and foreign-key candidates as unattributed while preserving pure legacy single-job rounds', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'item573-r4-p0-3-tool-'))
    tmpDirs.push(dir)
    const configStore = new ConfigStore({ hrWorkspace: dir })
    const talentPoolStore = new TalentPoolStore({ configStore })
    const captureBatchStore = new CaptureBatchStore({ configStore, talentPoolStore })
    const cliRunner = new NodeCliRunner({
      recruitingSkillsPath: '/tmp/mock-skills',
      hrWorkspace: dir,
      executor: async () => ({ exitCode: 0, stdout: JSON.stringify({ ok: true, data: {} }), stderr: '' })
    })
    const coordinator = new ChannelSessionCoordinator({
      sleep: async () => undefined,
      liepinSessionPath: path.join(dir, 'sessions', 'liepin.json'),
      hrWorkspace: dir,
      protocolClients: { boss: cliRunner }
    })
    const registry = createRecruitingToolRegistry({
      cliRunner,
      coordinator,
      configStore,
      talentPoolStore,
      captureBatchStore
    })

    const baseToolCand = (uid: string, note: string, extra: Record<string, unknown> = {}) => ({
      uid,
      name: `合成${uid}`,
      accountId: 'boss_acc_1',
      decision: 'recommend' as const,
      score: 85,
      summary: '离线',
      evidence: [],
      gaps: [],
      draftReason: 'AI依据',
      aiDecision: 'recommend' as const,
      humanVerdict: 'false_positive' as const,
      calibrationNote: note,
      calibrationNoteSource: 'hr_manual' as const,
      attachment: { kind: 'none' as const, verified: false, localPath: null, sha256: null, filename: null },
      pushState: { status: 'not_pushed' as const, requestId: null, batchId: null },
      ...extra
    })

    // 1. E45/E109 (mixed 5 candidates): d0 valid B, d1 null, d2 omitted, d3 "", d4 "  " -> ONLY d0 attributed!
    const mixedRes = (await registry.invokeTool('recruit_round_save_review', {
      roundId: 'round-mixed-tool',
      platform: 'boss',
      jobContext: { key: 'boss@boss_acc_1:BK1', title: '客户经理', requirements: '' },
      candidates: [
        baseToolCand('d0', '备注d0', { jobTitle: '客户经理', jobKey: 'boss@boss_acc_1:BK1' }),
        baseToolCand('d1', '备注d1', { jobTitle: null }),
        baseToolCand('d2', '备注d2'), // OMITTED jobTitle in mixed batch!
        baseToolCand('d3', '备注d3', { jobTitle: '' }),
        baseToolCand('d4', '备注d4', { jobTitle: '   ' })
      ]
    })) as { ok: boolean; round: ReviewRoundFile }
    expect(mixedRes.ok).toBe(true)
    const byUidMixed = new Map(mixedRes.round.candidates.map((c) => [c.uid, c]))
    expect(byUidMixed.get('d0')?.jobTitle).toBe('客户经理')
    expect(byUidMixed.get('d0')?.jobTitleSource).toBe('candidate')
    for (const badUid of ['d1', 'd2', 'd3', 'd4']) {
      expect(byUidMixed.get(badUid)?.jobTitle).toBeNull()
      expect(byUidMixed.get(badUid)?.jobKey).toBeNull()
      expect(byUidMixed.get(badUid)?.jobTitleSource).toBe('unattributed')
    }
    const mixedFeedback = collectCalibrationFeedbackItems(mixedRes.round.candidates, '客户经理', {
      platform: 'boss',
      accountId: 'boss_acc_1',
      jobKey: 'boss@boss_acc_1:BK1'
    })
    expect(mixedFeedback.map((f) => f.uid)).toEqual(['d0'])

    // 2. E47/E111 (foreignKeyUnified): single candidate in B round carrying foreign jobKey AK1 & omitted jobTitle -> unattributed & 0 samples for unified B!
    const foreignKeyRes = (await registry.invokeTool('recruit_round_save_review', {
      roundId: 'round-foreign-key',
      platform: 'boss',
      jobContext: { key: 'boss@boss_acc_1:BK1', title: '客户经理', requirements: '' },
      candidates: [
        baseToolCand('wrong', '仅属于A的评语', { jobKey: 'boss@boss_acc_1:AK1' })
      ]
    })) as { ok: boolean; round: ReviewRoundFile }
    expect(foreignKeyRes.ok).toBe(true)
    expect(foreignKeyRes.round.candidates[0]!.jobTitle).toBeNull()
    expect(foreignKeyRes.round.candidates[0]!.jobKey).toBeNull()
    expect(foreignKeyRes.round.candidates[0]!.jobTitleSource).toBe('unattributed')
    expect(
      collectCalibrationFeedbackItems(foreignKeyRes.round.candidates, '客户经理', {
        platform: 'all',
        jobKey: buildJobPromptKeyShared('all', null, '客户经理')
      })
    ).toEqual([])

    // 3. E112 (tool-crossJob): candidate with explicit foreign jobTitle A & omitted jobKey in B round -> NEVER inherits BK1!
    const crossJobRes = (await registry.invokeTool('recruit_round_save_review', {
      roundId: 'round-cross-job',
      platform: 'boss',
      jobContext: { key: 'boss@boss_acc_1:BK1', title: '客户经理', requirements: '' },
      candidates: [
        baseToolCand('foreignTitle', '备注foreignTitle', { jobTitle: '系统工程师-互感器' })
      ]
    })) as { ok: boolean; round: ReviewRoundFile }
    expect(crossJobRes.ok).toBe(true)
    expect(crossJobRes.round.candidates[0]!.jobTitle).toBe('系统工程师-互感器')
    expect(crossJobRes.round.candidates[0]!.jobKey).toBeNull()
    expect(crossJobRes.round.candidates[0]!.jobTitleSource).toBe('candidate')

    // 4. E110 (pure legacy whole-round single-job call): ALL candidates omit both jobTitle and jobKey -> inherits round B/BK1!
    const legacySingleRes = (await registry.invokeTool('recruit_round_save_review', {
      roundId: 'round-legacy-single',
      platform: 'boss',
      jobContext: { key: 'boss@boss_acc_1:BK1', title: '客户经理', requirements: '' },
      candidates: [baseToolCand('legacy1', '旧版整轮单岗评语')]
    })) as { ok: boolean; round: ReviewRoundFile }
    expect(legacySingleRes.ok).toBe(true)
    expect(legacySingleRes.round.candidates[0]!.jobTitle).toBe('客户经理')
    expect(legacySingleRes.round.candidates[0]!.jobKey).toBe('boss@boss_acc_1:BK1')
    expect(legacySingleRes.round.candidates[0]!.jobTitleSource).toBe('candidate')
  })

  it('T26 (R4 P0-4: E68-74/E83-96): HTTP /job-prompts/calibrate inherits authoritative (platform, accountId) from JobPromptStore when omitted and fails closed on store read error or ambiguity', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'item573-r4-p0-4-bound-'))
    tmpDirs.push(dir)
    const configStore = new ConfigStore({ hrWorkspace: dir })
    const jobPromptStore = new JobPromptStore({ configStore })
    const coordinator = new ChannelSessionCoordinator({
      sleep: async () => undefined,
      liepinSessionPath: path.join(dir, 'sessions', 'liepin.json'),
      hrWorkspace: dir
    })

    let llmCalls = 0
    const router = createRecruitingHttpRouter({
      configStore,
      jobPromptStore,
      jobPromptGenerator: new JobPromptGenerator({
        customCalibrator: async () => {
          llmCalls += 1
          return {
            provider: 'mock',
            model: 'offline',
            rawText: JSON.stringify({ revisedPrompt: '新版画像', changeSummary: ['ok'] })
          }
        }
      }),
      coordinator,
      zhiyuClient: new ZhiyuClient({
        configStore,
        secretStore: new SecretStore({ filePath: path.join(dir, 'secrets.json') }),
        origin: 'https://zhiyu.example.com'
      })
    })

    // Store `boss:BK1` bound to `boss_acc_1` via real HTTP PUT
    const put1 = await router.handleRequest({
      method: 'PUT',
      path: `/api/recruiting/job-prompts/${encodeURIComponent('boss:BK1')}`,
      body: {
        platform: 'boss',
        accountId: 'boss_acc_1',
        jobId: 'BK1',
        jobTitle: '客户经理',
        prompt: '主账号专用画像'
      }
    })
    expect(put1.status).toBe(200)

    // E73 (`omitted-target-account.json` exact replay): omits target accountId, injects boss_acc_2 sample -> 400 / 0 LLM calls!
    const rOmittedAcc = await router.handleRequest({
      method: 'POST',
      path: '/api/recruiting/job-prompts/calibrate',
      body: {
        jobKey: 'boss:BK1',
        jobTitle: '客户经理',
        platform: 'boss',
        currentPrompt: '主账号专用画像',
        feedbackItems: [
          {
            uid: 'u2',
            jobTitle: '客户经理',
            jobKey: 'boss@boss_acc_2:BK1',
            platform: 'boss',
            accountId: 'boss_acc_2',
            aiDecision: 'recommend',
            humanVerdict: 'false_positive',
            calibrationNote: '账号2专用反馈'
          }
        ]
      }
    })
    expect(rOmittedAcc.status).toBe(400)
    expect((rOmittedAcc.body as { error?: { code?: string } }).error?.code).toBe('FEEDBACK_JOB_MISMATCH')
    expect(llmCalls).toBe(0)

    // E82/E85/E88: Raw `BK1` omitting BOTH platform and accountId still inherits boss + boss_acc_1 -> 400 / 0 LLM calls!
    const rRawOmitted = await router.handleRequest({
      method: 'POST',
      path: '/api/recruiting/job-prompts/calibrate',
      body: {
        jobKey: 'BK1',
        jobTitle: '客户经理',
        currentPrompt: '主账号专用画像',
        feedbackItems: [
          {
            uid: 'u2',
            jobTitle: '客户经理',
            jobKey: 'boss@boss_acc_2:BK1',
            platform: 'boss',
            accountId: 'boss_acc_2',
            aiDecision: 'recommend',
            humanVerdict: 'false_positive',
            calibrationNote: '只属账号2业务理由'
          }
        ]
      }
    })
    expect(rRawOmitted.status).toBe(400)
    expect((rRawOmitted.body as { error?: { code?: string } }).error?.code).toBe('FEEDBACK_JOB_MISMATCH')
    expect(llmCalls).toBe(0)

    // Positive control E74: omitting target accountId with matching boss_acc_1 sample -> 200 / 1 LLM call!
    const rOwnerOk = await router.handleRequest({
      method: 'POST',
      path: '/api/recruiting/job-prompts/calibrate',
      body: {
        jobKey: 'boss:BK1',
        jobTitle: '客户经理',
        platform: 'boss',
        currentPrompt: '主账号专用画像',
        feedbackItems: [
          {
            uid: 'u1',
            jobTitle: '客户经理',
            jobKey: 'boss@boss_acc_1:BK1',
            platform: 'boss',
            accountId: 'boss_acc_1',
            aiDecision: 'recommend',
            humanVerdict: 'false_positive',
            calibrationNote: '主账号反馈'
          }
        ]
      }
    })
    expect(rOwnerOk.status).toBe(200)
    expect(llmCalls).toBe(1)

    // Ambiguous raw `BK1` when two different accounts hold BK1 and request omits accountId -> 400 / 0 extra calls!
    await jobPromptStore.upsert({
      jobKey: 'boss@boss_acc_2:BK1',
      platform: 'boss',
      accountId: 'boss_acc_2',
      jobId: 'BK1',
      jobTitle: '客户经理',
      prompt: '账号2画像'
    })
    const rAmbigRaw = await router.handleRequest({
      method: 'POST',
      path: '/api/recruiting/job-prompts/calibrate',
      body: {
        jobKey: 'BK1',
        jobTitle: '客户经理',
        platform: 'boss',
        currentPrompt: '原稿',
        feedbackItems: [
          {
            uid: 'u1',
            jobTitle: '客户经理',
            jobKey: 'boss@boss_acc_1:BK1',
            platform: 'boss',
            accountId: 'boss_acc_1',
            aiDecision: 'recommend',
            humanVerdict: 'false_positive',
            calibrationNote: '主账号反馈'
          }
        ]
      }
    })
    expect(rAmbigRaw.status).toBe(400)
    expect((rAmbigRaw.body as { error?: { code?: string } }).error?.code).toBe('FEEDBACK_JOB_MISMATCH')
    expect(llmCalls).toBe(1)

    // Fail-Closed: store read error MUST return 500 JOB_PROMPT_STORE_ERROR (NEVER fall through to LLM!)
    const failingStoreRouter = createRecruitingHttpRouter({
      configStore,
      jobPromptStore: {
        list: async () => {
          throw new Error('EACCES disk error')
        }
      } as unknown as JobPromptStore,
      jobPromptGenerator: new JobPromptGenerator({
        customCalibrator: async () => {
          llmCalls += 1
          return {
            provider: 'mock',
            model: 'offline',
            rawText: JSON.stringify({ revisedPrompt: '不应触发', changeSummary: [] })
          }
        }
      }),
      coordinator,
      zhiyuClient: new ZhiyuClient({
        configStore,
        secretStore: new SecretStore({ filePath: path.join(dir, 'secrets.json') }),
        origin: 'https://zhiyu.example.com'
      })
    })
    const rStoreErr = await failingStoreRouter.handleRequest({
      method: 'POST',
      path: '/api/recruiting/job-prompts/calibrate',
      body: {
        jobKey: 'boss:BK1',
        jobTitle: '客户经理',
        platform: 'boss',
        currentPrompt: '主账号专用画像',
        feedbackItems: [
          {
            uid: 'u2',
            jobTitle: '客户经理',
            jobKey: 'boss@boss_acc_2:BK1',
            platform: 'boss',
            accountId: 'boss_acc_2',
            aiDecision: 'recommend',
            humanVerdict: 'false_positive',
            calibrationNote: '账号2反馈'
          }
        ]
      }
    })
    expect(rStoreErr.status).toBe(500)
    expect((rStoreErr.body as { error?: { code?: string } }).error?.code).toBe('JOB_PROMPT_STORE_ERROR')
    expect(llmCalls).toBe(1)
  })

  it('T27 (R4 P0-5: E97-105): raw real jobId BK1 paired with platform="all" rejects cross-account, cross-platform, and mixed unattributed batches while preserving valid single-source & unified controls', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'item573-r4-p0-5-raw-all-'))
    tmpDirs.push(dir)
    const configStore = new ConfigStore({ hrWorkspace: dir })
    const jobPromptStore = new JobPromptStore({ configStore })
    const coordinator = new ChannelSessionCoordinator({
      sleep: async () => undefined,
      liepinSessionPath: path.join(dir, 'sessions', 'liepin.json'),
      hrWorkspace: dir
    })

    let llmCalls = 0
    const router = createRecruitingHttpRouter({
      configStore,
      jobPromptStore,
      jobPromptGenerator: new JobPromptGenerator({
        customCalibrator: async () => {
          llmCalls += 1
          return {
            provider: 'mock',
            model: 'offline',
            rawText: JSON.stringify({ revisedPrompt: '新版画像', changeSummary: ['ok'] })
          }
        }
      }),
      coordinator,
      zhiyuClient: new ZhiyuClient({
        configStore,
        secretStore: new SecretStore({ filePath: path.join(dir, 'secrets.json') }),
        origin: 'https://zhiyu.example.com'
      })
    })
    const postCalibrate = (body: Record<string, unknown>) =>
      router.handleRequest({ method: 'POST', path: '/api/recruiting/job-prompts/calibrate', body })

    // E97: raw BK1 + platform='all' mixing boss_acc_1 + boss_acc_2 -> 400 / 0
    const r97 = await postCalibrate({
      jobTitle: '客户经理',
      platform: 'all',
      jobKey: 'BK1',
      feedbackItems: [
        {
          uid: 'u1',
          jobKey: 'boss@boss_acc_1:BK1',
          jobTitle: '客户经理',
          platform: 'boss',
          accountId: 'boss_acc_1',
          aiDecision: 'recommend',
          humanVerdict: 'false_positive',
          calibrationNote: '来自boss_acc_1'
        },
        {
          uid: 'u2',
          jobKey: 'boss@boss_acc_2:BK1',
          jobTitle: '客户经理',
          platform: 'boss',
          accountId: 'boss_acc_2',
          aiDecision: 'recommend',
          humanVerdict: 'false_positive',
          calibrationNote: '来自boss_acc_2'
        }
      ]
    })
    expect(r97.status).toBe(400)
    expect((r97.body as { error?: { code?: string } }).error?.code).toBe('FEEDBACK_JOB_MISMATCH')

    // E98: raw BK1 + platform='all' mixing boss + zhilian -> 400 / 0
    const r98 = await postCalibrate({
      jobTitle: '客户经理',
      platform: 'all',
      jobKey: 'BK1',
      feedbackItems: [
        {
          uid: 'u1',
          jobKey: 'boss@boss_acc_1:BK1',
          jobTitle: '客户经理',
          platform: 'boss',
          accountId: 'boss_acc_1',
          aiDecision: 'recommend',
          humanVerdict: 'false_positive',
          calibrationNote: '来自boss'
        },
        {
          uid: 'u2',
          jobKey: 'zhilian@boss_acc_2:BK1',
          jobTitle: '客户经理',
          platform: 'zhilian',
          accountId: 'boss_acc_2',
          aiDecision: 'recommend',
          humanVerdict: 'false_positive',
          calibrationNote: '来自zhilian'
        }
      ]
    })
    expect(r98.status).toBe(400)
    expect((r98.body as { error?: { code?: string } }).error?.code).toBe('FEEDBACK_JOB_MISMATCH')

    // Mixed attributed + missing account on raw BK1 + platform='all' -> 400 / 0
    const rMixedAcc = await postCalibrate({
      jobTitle: '客户经理',
      platform: 'all',
      jobKey: 'BK1',
      feedbackItems: [
        {
          uid: 'u1',
          jobKey: 'boss@boss_acc_1:BK1',
          jobTitle: '客户经理',
          platform: 'boss',
          accountId: 'boss_acc_1',
          aiDecision: 'recommend',
          humanVerdict: 'false_positive',
          calibrationNote: '有账号'
        },
        {
          uid: 'u2',
          jobKey: 'boss:BK1',
          jobTitle: '客户经理',
          platform: 'boss',
          aiDecision: 'recommend',
          humanVerdict: 'false_positive',
          calibrationNote: '缺账号'
        }
      ]
    })
    expect(rMixedAcc.status).toBe(400)
    expect((rMixedAcc.body as { error?: { code?: string } }).error?.code).toBe('FEEDBACK_JOB_MISMATCH')

    // Missing platform on raw BK1 + platform='all' -> 400 / 0
    const rMissingPlat = await postCalibrate({
      jobTitle: '客户经理',
      platform: 'all',
      jobKey: 'BK1',
      feedbackItems: [
        {
          uid: 'u1',
          jobKey: 'BK1',
          jobTitle: '客户经理',
          accountId: 'boss_acc_1',
          aiDecision: 'recommend',
          humanVerdict: 'false_positive',
          calibrationNote: '无平台'
        }
      ]
    })
    expect(rMissingPlat.status).toBe(400)
    expect((rMissingPlat.body as { error?: { code?: string } }).error?.code).toBe('FEEDBACK_JOB_MISMATCH')
    expect(llmCalls).toBe(0)

    // Positive control 1: single-platform single-account raw BK1 -> 200 / 1
    const rOkSingleSource = await postCalibrate({
      jobTitle: '客户经理',
      platform: 'all',
      jobKey: 'BK1',
      feedbackItems: [
        {
          uid: 'u1',
          jobKey: 'boss@boss_acc_1:BK1',
          jobTitle: '客户经理',
          platform: 'boss',
          accountId: 'boss_acc_1',
          aiDecision: 'recommend',
          humanVerdict: 'false_positive',
          calibrationNote: '合法单平台单账号原始ID'
        }
      ]
    })
    expect(rOkSingleSource.status).toBe(200)
    expect(llmCalls).toBe(1)

    // Positive control 2 (E105): explicit unified `all:title:客户经理-c1c4d7fd` mixing boss + zhilian -> 200 / 2
    const rOkUnified = await postCalibrate({
      jobTitle: '客户经理',
      platform: 'all',
      jobKey: 'all:title:客户经理-c1c4d7fd',
      feedbackItems: [
        {
          uid: 'u1',
          jobKey: 'boss@boss_acc_1:BK1',
          jobTitle: '客户经理',
          platform: 'boss',
          accountId: 'boss_acc_1',
          aiDecision: 'recommend',
          humanVerdict: 'false_positive',
          calibrationNote: 'BOSS同岗'
        },
        {
          uid: 'u2',
          jobKey: 'zhilian@boss_acc_2:ZK',
          jobTitle: '客户经理',
          platform: 'zhilian',
          accountId: 'boss_acc_2',
          aiDecision: 'recommend',
          humanVerdict: 'false_positive',
          calibrationNote: '智联同岗'
        }
      ]
    })
    expect(rOkUnified.status).toBe(200)
    expect(llmCalls).toBe(2)
  })

  it('T28 (Item #611): single-account BOSS 客户经理 (1 active + 6 offline + unified all:title v5 + 16 feedbacks) converges into unique card with hydrated v5 prompt, 16 feedbacks, and zero ghost row on interactive RecruitingReviewTab -> CalibrationDiffDrawer -> HTTP calibrate/PUT', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'item611-e2e-'))
    tmpDirs.push(dir)
    const configStore = new ConfigStore({ hrWorkspace: dir })
    const jobPromptStore = new JobPromptStore({ configStore })
    const coordinator = new ChannelSessionCoordinator({
      sleep: async () => undefined,
      liepinSessionPath: path.join(dir, 'sessions', 'liepin.json'),
      hrWorkspace: dir
    })

    const activeBossId = '1c8e31248215b4910n1939W6ElRW'
    const activeBossKey = `boss:${activeBossId}`
    const unifiedKey = 'all:title:客户经理-2b27e8ac'
    const v5Prompt = '目标岗位：客户经理（科学仪器销售方向）\n1、华东高校/科研院所客户资源。\n2、年龄不超过35岁，排除非科研仪器背景。'

    await jobPromptStore.upsert({
      jobKey: unifiedKey,
      platform: 'all',
      jobId: null,
      jobTitle: '客户经理',
      prompt: v5Prompt,
      platformKeywords: { boss: ['科学仪器', '高校资源', '药企', '磁共振', '核磁', '质谱', '流式'] }
    })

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
    const activeBossOpts: AvailableJobOption[] = [
      {
        jobKey: activeBossKey,
        platform: 'boss',
        jobId: activeBossId,
        jobTitle: '客户经理',
        hasPrompt: false,
        source: 'archived',
        updatedAt: null,
        jobStatus: 'active',
        accountId: 'default',
        accountName: 'HR甲'
      },
      ...otherBossTitles.map((title, idx) => ({
        jobKey: `boss:boss-act-${idx + 1}`,
        platform: 'boss' as const,
        jobId: `boss-act-${idx + 1}`,
        jobTitle: title,
        hasPrompt: false,
        source: 'archived' as const,
        updatedAt: null,
        jobStatus: 'active' as const,
        accountId: 'default',
        accountName: 'HR甲'
      }))
    ]
    const offlineBossOpts: AvailableJobOption[] = Array.from({ length: 6 }, (_, idx) => ({
      jobKey: `boss:boss-off-km-${idx + 1}`,
      platform: 'boss',
      jobId: `boss-off-km-${idx + 1}`,
      jobTitle: '客户经理',
      hasPrompt: false,
      source: 'archived',
      updatedAt: null,
      jobStatus: 'offline',
      accountId: 'default',
      accountName: 'HR甲'
    }))

    const singleAccountConfig: ConfiguredAccountsByPlatform = {
      boss: [
        {
          platform: 'boss',
          accountId: 'default',
          accountName: 'HR甲',
          displayName: 'HR甲',
          isDefault: true,
          state: 'human_gui'
        }
      ]
    }

    const candidates: ReviewCandidate[] = [
      makeCandidate({
        uid: 'km-aligned-1',
        name: '合成甲1',
        platform: 'boss',
        accountId: 'default',
        jobTitle: '客户经理',
        jobKey: activeBossId,
        decision: 'recommend',
        aiDecision: 'recommend',
        humanVerdict: 'aligned',
        calibrationNote: ''
      }),
      ...Array.from({ length: 15 }, (_, idx) =>
        makeCandidate({
          uid: `km-fp-${idx + 1}`,
          name: `合成误报${idx + 1}`,
          platform: 'boss',
          accountId: 'default',
          jobTitle: '客户经理',
          jobKey: activeBossId,
          decision: 'reject',
          aiDecision: 'recommend',
          humanVerdict: 'false_positive',
          calibrationNote: `误报理由${idx + 1}：非科研仪器背景`,
          calibrationNoteSource: 'hr_manual'
        })
      ),
      makeCandidate({
        uid: 'hgq-cross-1',
        name: '合成互感器1',
        platform: 'boss',
        accountId: 'default',
        jobTitle: '系统工程师-互感器',
        jobKey: '6715715226f62f4c0n1939S-ElRS',
        humanVerdict: 'false_positive',
        calibrationNote: '互感器专属理由_绝不串岗',
        calibrationNoteSource: 'hr_manual'
      })
    ]

    const recordedPost: Array<{ jobKey?: string | null; count: number; currentPrompt: string }> = []
    const recordedPut: Array<{ jobKey: string; platform?: string }> = []
    const router = createRecruitingHttpRouter({
      configStore,
      jobPromptStore,
      jobPromptGenerator: new JobPromptGenerator({
        customCalibrator: async () => ({
          provider: 'mock',
          model: 'offline',
          rawText: JSON.stringify({
            revisedPrompt: `${v5Prompt}\n3、优先科学仪器直销闭环经验。`,
            changeSummary: ['基于 16 条 BOSS 样本收紧科研仪器门槛']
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

    let listJobPromptsCalls = 0
    let resolvePendingPrompts: (() => void) | null = null
    let pendingPromptsGate: Promise<void> | null = null
    const apiClient = {
      listBatches: async () => ({
        batches: [
          {
            batchId: 'b-611',
            batchNumber: 1,
            platform: 'boss' as const,
            accountId: 'default',
            jobKey: activeBossId,
            jobTitle: '客户经理',
            roundId: 'r-611',
            source: 'ai_turn' as const,
            createdAt: '2026-12-22T10:00:00Z',
            updatedAt: '2026-12-22T11:11:59Z',
            candidateCount: candidates.length,
            isLatest: true,
            candidates
          }
        ],
        totalUniqueCandidates: candidates.length,
        totalBatchEntries: candidates.length,
        configuredAccounts: singleAccountConfig
      }),
      listJobPrompts: async () => {
        listJobPromptsCalls += 1
        if (pendingPromptsGate) {
          await pendingPromptsGate
        }
        return {
          items: await jobPromptStore.list(),
          availableJobs: [...activeBossOpts, ...offlineBossOpts],
          historicalStandards: [],
          archivedJobs: [],
          activeJobCount: 11,
          historicalStandardCount: 0,
          configuredAccounts: singleAccountConfig,
          matched: null,
          hasPrompt: true
        }
      },
      listRounds: async () => [],
      getRound: async () => createDemoRound(),
      listTalentPool: async () => ({ items: [] }),
      getHealth: async () => createDemoDiagnostics(),
      listChannelAccounts: async () => ({ accounts: [], configuredAccounts: singleAccountConfig }),
      calibrateJobPrompt: async (payload: JobPromptCalibrateRequest) => {
        recordedPost.push({
          jobKey: payload.jobKey,
          count: payload.feedbackItems.length,
          currentPrompt: payload.currentPrompt ?? ''
        })
        const resp = await router.handleRequest({
          method: 'POST',
          path: '/api/recruiting/job-prompts/calibrate',
          body: payload
        })
        expect(resp.status).toBe(200)
        return (resp.body as { data: JobPromptCalibrateResponse }).data
      },
      saveJobPrompt: async (
        jobKey: string,
        payload: Parameters<NonNullable<RecruitingApiClient['saveJobPrompt']>>[1]
      ) => {
        recordedPut.push({ jobKey, platform: payload.platform })
        const resp = await router.handleRequest({
          method: 'PUT',
          path: `/api/recruiting/job-prompts/${encodeURIComponent(jobKey)}`,
          body: payload
        })
        expect(resp.status).toBe(200)
        return { item: (resp.body as { item: JobPromptRecord }).item }
      },
      deleteJobPrompt: async () => undefined,
      getZhiyuResultsSummary: async () => ({
        lastSyncAt: null,
        degradedError: null,
        totals: { pushed: 0, interview: 0, reject: 0, hold: 0, pending: 0, interviewRate: null },
        jobs: []
      }),
      getZhiyuAuth: async () => ({ authenticated: false })
    } as unknown as RecruitingApiClient

    // First test the async pre-load race: user clicks "优化画像" BEFORE listJobPrompts finishes!
    pendingPromptsGate = new Promise<void>((resolve) => {
      resolvePendingPrompts = resolve
    })
    await act(async () => {
      root = createRoot(mountContainer as unknown as Element)
      root.render(createElement(RecruitingReviewTab, { apiClient, isActive: false }))
      await new Promise((r) => setTimeout(r, 20))
    })

    // Click topbar "优化画像" while listJobPrompts is still in-flight -> then resolve listJobPrompts
    const openBtn = mountContainer.querySelector('[data-testid="strip-open-diff-btn"]')!
    expect(openBtn).not.toBeNull()
    await act(async () => {
      openBtn.click()
      await Promise.resolve()
    })
    await act(async () => {
      pendingPromptsGate = null
      resolvePendingPrompts?.()
      await new Promise((r) => setTimeout(r, 50))
    })
    expect(listJobPromptsCalls).toBeGreaterThanOrEqual(1)

    // Verify ONLY ONE 客户经理 card (unified), ZERO ghost boss@default::客户经理 card!
    const jobCardTestIds = mountContainer
      .querySelectorAll('button')
      .map((b) => b.getAttribute('data-testid') ?? '')
      .filter((id) => id.startsWith('calibration-job-card-'))
    expect(jobCardTestIds.filter((id) => id.includes('客户经理'))).toEqual([
      'calibration-job-card-客户经理'
    ])
    // Switch to master tab and verify hydrated <textarea> contains full v5 prompt!
    const masterTab = mountContainer.querySelector('[data-testid="calibration-tab-master"]')!
    await act(async () => {
      masterTab.click()
      await Promise.resolve()
    })
    const promptTextarea = mountContainer
      .querySelectorAll('textarea')
      .find((el) => (el.getAttribute('placeholder') ?? '').includes('通用核心画像'))
    expect(promptTextarea?.value).toContain('目标岗位：客户经理（科学仪器销售方向）')
    expect(promptTextarea?.value).toContain('年龄不超过35岁')

    // Switch back to diff tab -> verify all 16 客户经理 samples & ZERO 互感器 leakage
    const diffTab = mountContainer.querySelector('[data-testid="calibration-tab-diff"]')!
    await act(async () => {
      diffTab.click()
      await Promise.resolve()
    })
    expect(mountContainer.textContent).toContain('纠偏反哺 Diff (16)')
    expect(mountContainer.textContent).toContain('一致率 6%')
    expect(mountContainer.textContent).not.toContain('互感器专属理由_绝不串岗')

    // Generate Diff & Apply -> MUST hit unified key & bump version without creating boss:* duplicate!
    const runBtn =
      mountContainer.querySelector('[data-testid="run-calibration-diff-btn"]') ??
      mountContainer
        .querySelectorAll('button')
        .find((b) => b.textContent.includes('立即生成修订建议与 Diff'))!
    await act(async () => {
      runBtn.click()
      await new Promise((r) => setTimeout(r, 40))
    })
    await act(async () => {
      mountContainer.querySelector('[data-testid="confirm-apply-diff-btn"]')!.click()
      await new Promise((r) => setTimeout(r, 40))
    })

    expect(recordedPost).toHaveLength(1)
    expect(recordedPost[0]!.jobKey).toBe(unifiedKey)
    expect(recordedPost[0]!.count).toBe(16)
    expect(recordedPost[0]!.currentPrompt).toContain('年龄不超过35岁')

    expect(recordedPut).toHaveLength(1)
    expect(recordedPut[0]!.jobKey).toBe(unifiedKey)
    expect(recordedPut[0]!.platform).toBe('all')

    const finalItems = await jobPromptStore.list()
    expect(finalItems.filter((i) => i.jobTitle === '客户经理')).toHaveLength(1)
    expect(finalItems[0]!.jobKey).toBe(unifiedKey)
    expect(finalItems[0]!.version).toBe(2)
  })
})

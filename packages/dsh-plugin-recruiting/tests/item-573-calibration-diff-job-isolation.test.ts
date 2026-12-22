import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CandidateCalibrationBar } from '../src/client/components/CalibrationBar.js'
import { CalibrationDiffDrawer } from '../src/client/components/CalibrationDiffDrawer.js'
import { ReviewWorkbench } from '../src/client/components/ReviewWorkbench.js'
import {
  collectCalibrationFeedbackItems,
  collectCalibrationFeedbackSummary,
  extractZhiyuRejectFeedbackItems,
  filterCandidatesForCalibrationScope
} from '../src/client/lib/calibration-utils.js'
import { createRecruitingHttpRouter } from '../src/host/http-api.js'
import { ChannelSessionCoordinator } from '../src/host/services/channel-coordinator.js'
import { ConfigStore } from '../src/host/services/config-store.js'
import { JobPromptGenerator } from '../src/host/services/job-prompt-generator.js'
import { JobPromptStore } from '../src/host/services/job-prompt-store.js'
import { SecretStore } from '../src/host/services/secret-store.js'
import { ZhiyuClient } from '../src/host/services/zhiyu-client.js'
import type {
  AvailableJobOption,
  CalibrationFeedbackItem,
  CaptureBatchView,
  ConfiguredAccountsByPlatform,
  JobPromptCalibrateRequest,
  JobPromptCalibrateResponse,
  JobPromptRecord,
  PlatformId,
  ReviewCandidate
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
  value = ''
  checked = false
  selected = false
  multiple = false
  type = ''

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
      '已取前 20 / 共 44 条'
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
        platform: 'boss',
        accountId: 'default',
        humanVerdict: 'false_positive',
        calibrationNote: '主号误报原因'
      }),
      makeCandidate({
        uid: 'hw-boss-slot2',
        name: '副号硬件人选',
        jobTitle: '硬件工程师',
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

    // Honest truncation copy
    expect(html).toMatch(/本轮待反哺样本：已取前 <strong[^>]*>20<\/strong> \/ 共 <strong[^>]*>25<\/strong> 条（优先误报\/漏报/)
    // Honest empty-note placeholder (NEVER shows AI draftReason as HR calibration reason)
    expect(html).toContain('HR 仅标不合适（未填理由）')
    expect(html).not.toContain(aiDraftText)
    // Platform & verdict attribution badge
    expect(html).toContain('data-testid="diff-feedback-attribution-badge"')
    expect(html).toContain('智联 · 误报')
    // P2 layout: flex items-baseline without flex-wrap + shrink-0 badges/name + min-w-0 flex-1 break-words note
    expect(html).toMatch(
      /data-testid="diff-feedback-sample-row" class="flex items-baseline gap-1\.5 text-\[11\.5px\]"/
    )
    expect(html).toMatch(
      /class="min-w-0 flex-1 break-words text-text-secondary" data-testid="diff-feedback-sample-note"/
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
})

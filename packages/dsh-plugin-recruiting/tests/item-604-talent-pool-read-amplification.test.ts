import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { RecruitingReviewTab } from '../src/client/components/RecruitingReviewTab.js'
import { createDemoDiagnostics, createDemoRound } from '../src/client/lib/demo-data.js'
import type { RecruitingApiClient } from '../src/client/types.js'
import { CaptureBatchStore } from '../src/host/services/capture-batch-store.js'
import { ConfigStore } from '../src/host/services/config-store.js'
import { TalentPoolStore } from '../src/host/services/talent-pool-store.js'
import type { ZhiyuClient } from '../src/host/services/zhiyu-client.js'
import { ZhiyuFeedbackSyncService } from '../src/host/services/zhiyu-feedback-sync-service.js'
import type {
  CaptureBatchView,
  ReviewCandidate,
  ReviewRoundFile,
  TalentPoolIndexEntry
} from '../src/shared/types.js'

// ---------------------------------------------------------------------------
// Minimal zero-dependency DOM shim for React 19 `createRoot` under Vitest node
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
  defaultValue = ''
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
  if (/^[a-zA-Z0-9_-]+$/.test(selector)) return el.tagName === selector.toUpperCase()
  return false
}

class FakeDocument extends FakeNode {
  readonly body: FakeElement
  readonly documentElement: FakeElement
  readonly defaultView: FakeWindow
  activeElement: FakeElement | null = null
  visibilityState = 'visible'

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
  setInterval = globalThis.setInterval.bind(globalThis)
  clearInterval = globalThis.clearInterval.bind(globalThis)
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
// Fixture Helpers
// ---------------------------------------------------------------------------

function makeRoundCand(overrides: Partial<ReviewCandidate> = {}): ReviewCandidate {
  return {
    uid: overrides.uid ?? 'zhilian-cand-1',
    name: overrides.name ?? '候选人',
    platform: overrides.platform ?? 'zhilian',
    accountId: overrides.accountId ?? 'default',
    decision: overrides.decision ?? 'recommend',
    score: overrides.score ?? 78,
    summary: overrides.summary ?? '2027届中科大材料与化工硕士，科研经历匹配',
    evidence: overrides.evidence ?? [
      { claim: '中科大材料硕士', sourceQuote: '2024.09 - 2027.07 | 中国科学技术大学 | 材料与化工' }
    ],
    gaps: overrides.gaps ?? [],
    draftReason: overrides.draftReason ?? '推荐跟进',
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
    jobKey: overrides.jobKey ?? 'zhilian:CC-NMR',
    jobTitle: overrides.jobTitle ?? '方案经理-固体核磁（校招）',
    jobTitleSource: overrides.jobTitleSource ?? 'candidate',
    roundId: overrides.roundId ?? 'round-nmr-1',
    ...overrides
  }
}

function makeFakeZhiyuClient(): ZhiyuClient {
  return {
    getOrigin: () => 'https://zhiyu.example.com',
    getAuthStatus: async () => ({
      authenticated: true,
      origin: 'https://zhiyu.example.com',
      userId: 'u-1',
      userName: '陈道奇',
      agentId: 'a-1',
      role: 'member',
      expiresAt: '2027-03-09T00:00:00.000Z',
      error: null
    }),
    getBatchFeedback: async () => ({
      batchId: 'zy-b-1',
      hasFeedback: false,
      candidates: []
    })
  } as unknown as ZhiyuClient
}

async function seedCandidateFiles(
  pool: TalentPoolStore,
  params: {
    uid: string
    name: string
    platform: 'zhilian' | 'boss'
    round1Job: { key: string; title: string; roundId: string; pushedBatchId?: string }
    round2Job: { key: string; title: string; roundId: string }
    ts1: string
    ts2: string
  }
): Promise<string> {
  const dirName = `${params.platform}_${params.uid}`
  const candDir = path.join(pool.getRootDir(), 'candidates', dirName)
  await fs.mkdir(candDir, { recursive: true })

  const eval1Push = params.round1Job.pushedBatchId
    ? {
        status: 'succeeded' as const,
        requestId: `req-${params.uid}`,
        batchId: params.round1Job.pushedBatchId,
        pushedAt: params.ts1,
        pushedJobTitle: params.round1Job.title,
        pushedJobKey: params.round1Job.key,
        pushedAccountId: 'default',
        pushedRoundId: params.round1Job.roundId
      }
    : { status: 'not_pushed' as const, requestId: null, batchId: null }

  const profile = {
    schemaVersion: 1,
    uid: params.uid,
    platform: params.platform,
    accountId: 'default',
    accountLabel: '陈道奇',
    candidateRef: params.uid,
    candidateId: null,
    resumeId: null,
    aliases: [],
    name: params.name,
    city: '合肥',
    education: '中国科学技术大学 材料与化工 硕士',
    experienceYears: '27年应届生',
    currentTitle: '在校',
    company: '中科大',
    salary: '1.5万-2万/月',
    latestDecision: 'recommend',
    latestScore: 78,
    latestJobKey: params.round2Job.key,
    latestJobTitle: params.round2Job.title,
    latestJobTitleSource: 'candidate',
    latestRoundId: params.round2Job.roundId,
    latestSummary: '2027届中科大材料与化工硕士',
    latestDraftReason: '匹配度高',
    sourcingChannel: 'recommend',
    latestPushState: { status: 'not_pushed', requestId: null, batchId: null },
    evaluationCount: 2,
    evaluations: [
      {
        roundId: params.round2Job.roundId,
        platform: params.platform,
        accountId: 'default',
        jobKey: params.round2Job.key,
        jobTitle: params.round2Job.title,
        jobTitleSource: 'candidate',
        decision: 'recommend',
        score: 78,
        summary: '2027届中科大材料与化工硕士',
        evidence: [],
        gaps: [],
        draftReason: '匹配度高',
        pushState: { status: 'not_pushed', requestId: null, batchId: null },
        evaluatedAt: params.ts2
      },
      {
        roundId: params.round1Job.roundId,
        platform: params.platform,
        accountId: 'default',
        jobKey: params.round1Job.key,
        jobTitle: params.round1Job.title,
        jobTitleSource: 'candidate',
        decision: 'recommend',
        score: 75,
        summary: '首轮评估',
        evidence: [],
        gaps: [],
        draftReason: '首轮推荐',
        pushState: eval1Push,
        evaluatedAt: params.ts1
      }
    ],
    hasOriginalResume: true,
    originalResumeSha256: `sha-${params.uid}`,
    originalResumeCharCount: 929,
    originalResumeArchivedAt: params.ts1,
    onlineResumeExport: null,
    attachment: {
      kind: 'none',
      verified: false,
      localPath: null,
      archivedPath: null,
      sha256: null,
      filename: null,
      mimeType: null,
      sizeBytes: null,
      archivedAt: null
    },
    firstSeenAt: params.ts1,
    lastEvaluatedAt: params.ts2,
    updatedAt: params.ts2
  }

  const originalResume = {
    schemaVersion: 1,
    uid: params.uid,
    platform: params.platform,
    candidateRef: params.uid,
    candidateId: null,
    resumeId: null,
    jobId: params.round2Job.key,
    requestId: null,
    archivedAt: params.ts1,
    source: 'zhilian_detail_api',
    responseSha256: `sha-${params.uid}`,
    charCount: 929,
    fullText: `完整原始在线简历留痕：${params.name} - 2027届中科大材料与化工硕士`,
    sections: [],
    structured: {
      baseInfo: { name: params.name, city: '合肥' },
      jobWants: [],
      workList: [],
      eduList: [],
      projectList: []
    }
  }

  await Promise.all([
    fs.writeFile(path.join(candDir, 'profile.json'), JSON.stringify(profile), 'utf8'),
    fs.writeFile(path.join(candDir, 'original-resume.json'), JSON.stringify(originalResume), 'utf8')
  ])
  return dirName
}

function makeIndexEntry(params: {
  uid: string
  dirName: string
  name: string
  platform: 'zhilian' | 'boss'
  jobKey: string
  jobTitle: string
  roundId: string
  ts1: string
  ts2: string
  evaluatedJobTitles?: string[]
  omitEvaluatedJobTitles?: boolean
  pushedBatchId?: string
}): TalentPoolIndexEntry {
  return {
    uid: params.uid,
    dirName: params.dirName,
    platform: params.platform,
    accountId: 'default',
    accountLabel: '陈道奇',
    candidateRef: params.uid,
    candidateId: null,
    resumeId: null,
    aliases: [],
    name: params.name,
    city: '合肥',
    education: '中国科学技术大学 材料与化工 硕士',
    experienceYears: '27年应届生',
    currentTitle: '在校',
    company: '中科大',
    salary: '1.5万-2万/月',
    latestDecision: 'recommend',
    latestScore: 78,
    latestJobKey: params.jobKey,
    latestJobTitle: params.jobTitle,
    latestJobTitleSource: 'candidate',
    latestRoundId: params.roundId,
    latestSummary: '2027届中科大材料与化工硕士',
    latestEvidence: [],
    latestGaps: [],
    latestDraftReason: '匹配度高',
    sourcingChannel: 'recommend',
    latestPushState: params.pushedBatchId
      ? {
          status: 'succeeded',
          requestId: `req-${params.uid}`,
          batchId: params.pushedBatchId,
          pushedAt: params.ts1
        }
      : { status: 'not_pushed', requestId: null, batchId: null },
    ...(!params.omitEvaluatedJobTitles && params.evaluatedJobTitles
      ? { evaluatedJobTitles: params.evaluatedJobTitles }
      : {}),
    // Deliberately omit `pushedJobHistory` (matching production `talent-pool-store.ts:2038` for unpushed / legacy entries)
    evaluationCount: 2,
    hasOriginalResume: true,
    originalResumeSha256: `sha-${params.uid}`,
    originalResumeCharCount: 929,
    originalResumeArchivedAt: params.ts1,
    attachmentVerified: false,
    attachmentFilename: null,
    attachmentSha256: null,
    attachmentLocalPath: null,
    attachmentSizeBytes: null,
    attachmentReason: null,
    attachmentArchivedAt: null,
    latestPushStatus: params.pushedBatchId ? 'succeeded' : 'not_pushed',
    firstSeenAt: params.ts1,
    lastEvaluatedAt: params.ts2,
    updatedAt: params.ts2
  }
}

describe('Item #604: TalentPool read-amplification regression & caching suite', () => {
  const tmpDirs: string[] = []

  afterEach(async () => {
    vi.restoreAllMocks()
    for (const dir of tmpDirs.splice(0, tmpDirs.length)) {
      await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined)
    }
  })

  it('T1 & T2 (P0-1): O(1) enrichTalentPoolDetail for unpushed candidate + zero read-amplification across 100 unpushed evaluationCount>=2 candidates while preserving #573 legacy multi-job isolation', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'item604-read-amp-'))
    tmpDirs.push(dir)
    const configStore = new ConfigStore({ hrWorkspace: dir })
    const talentPoolStore = new TalentPoolStore({ configStore })
    await fs.mkdir(talentPoolStore.getRootDir(), { recursive: true })

    const ts1 = '2026-12-18T06:00:00.000Z'
    const ts2 = '2026-12-20T07:09:04.096Z'
    const entries: Record<string, TalentPoolIndexEntry> = {}

    // Seed 100 unpushed evaluationCount=2 candidates (matching chuangan Neo's 56+ unpushed multi-eval entries)
    for (let i = 0; i < 100; i += 1) {
      const uid = i === 0 ? 'kxvQ7IuDBSmPwsTqgdQf2PCuDPjNA(LD' : `unpushed-multi-${i}`
      const name = i === 0 ? '李先生' : `候选人${i}`
      const dirName = await seedCandidateFiles(talentPoolStore, {
        uid,
        name,
        platform: 'zhilian',
        round1Job: { key: 'zhilian:CC-OLD', title: '应用工程师-固体核磁', roundId: 'round-old-1' },
        round2Job: { key: 'zhilian:CC-NMR', title: '方案经理-固体核磁（校招）', roundId: 'round-nmr-2' },
        ts1,
        ts2
      })
      entries[`zhilian:${uid}`] = makeIndexEntry({
        uid,
        dirName,
        name,
        platform: 'zhilian',
        jobKey: 'zhilian:CC-NMR',
        jobTitle: '方案经理-固体核磁（校招）',
        roundId: 'round-nmr-2',
        ts1,
        ts2,
        evaluatedJobTitles: ['方案经理-固体核磁（校招）', '应用工程师-固体核磁']
      })
    }

    // Legacy Candidate 1: pushed under Job B (客户经理), later switched to Job A (系统工程师-互感器),
    // with `pushedJobHistory` missing from index.json + matching screening cache entry
    const legacyPushedUid = 'legacy-pushed-multi'
    const legacyPushedDir = await seedCandidateFiles(talentPoolStore, {
      uid: legacyPushedUid,
      name: '张旧推多岗',
      platform: 'boss',
      round1Job: {
        key: 'boss:BK1',
        title: '客户经理',
        roundId: 'round-b-1',
        pushedBatchId: 'zy-batch-b'
      },
      round2Job: { key: 'boss:AK1', title: '系统工程师-互感器', roundId: 'round-a-2' },
      ts1,
      ts2
    })
    entries[`boss:${legacyPushedUid}`] = makeIndexEntry({
      uid: legacyPushedUid,
      dirName: legacyPushedDir,
      name: '张旧推多岗',
      platform: 'boss',
      jobKey: 'boss:AK1',
      jobTitle: '系统工程师-互感器',
      roundId: 'round-a-2',
      ts1,
      ts2,
      evaluatedJobTitles: ['系统工程师-互感器', '客户经理']
    })

    // Legacy Candidate 2: missing `evaluatedJobTitles` in index.json + legacy bare version:1 cache key
    // Must STILL hydrate `evaluatedJobTitles` from profile.json and REFUSE leaking Job B bare cache onto Job A!
    const legacyNoTitlesUid = 'legacy-no-eval-titles'
    const legacyNoTitlesDir = await seedCandidateFiles(talentPoolStore, {
      uid: legacyNoTitlesUid,
      name: '王缺历史岗',
      platform: 'boss',
      round1Job: { key: 'boss:BK1', title: '客户经理', roundId: 'round-b-legacy' },
      round2Job: { key: 'boss:AK1', title: '系统工程师-互感器', roundId: 'round-a-legacy' },
      ts1,
      ts2
    })
    entries[`boss:${legacyNoTitlesUid}`] = makeIndexEntry({
      uid: legacyNoTitlesUid,
      dirName: legacyNoTitlesDir,
      name: '王缺历史岗',
      platform: 'boss',
      jobKey: 'boss:AK1',
      jobTitle: '系统工程师-互感器',
      roundId: 'round-a-legacy',
      ts1,
      ts2,
      omitEvaluatedJobTitles: true
    })

    await fs.writeFile(
      talentPoolStore.getIndexFilePath(),
      JSON.stringify({
        schemaVersion: 1,
        syncedAt: ts2,
        updatedAt: ts2,
        entries
      }),
      'utf8'
    )

    // Pre-mark hydrated with matching ledger signature so test measures steady-state request paths (identical to live host)
    ;(talentPoolStore as unknown as { hydratedOnce: boolean; lastHydratedLedgerSignature: string | null }).hydratedOnce = true
    ;(talentPoolStore as unknown as { hydratedOnce: boolean; lastHydratedLedgerSignature: string | null }).lastHydratedLedgerSignature = 'missing'

    const syncSvc = new ZhiyuFeedbackSyncService({
      configStore,
      talentPoolStore,
      zhiyuClient: makeFakeZhiyuClient()
    })
    await fs.mkdir(path.dirname(syncSvc.getCachePath()), { recursive: true })
    await fs.writeFile(
      syncSvc.getCachePath(),
      JSON.stringify({
        version: 1,
        updatedAt: ts1,
        lastSyncAt: ts1,
        lastAttemptAt: ts1,
        lastError: null,
        batches: {},
        byCandidateKey: {
          [`boss@default:${legacyPushedUid}@batch:zy-batch-b`]: {
            batchId: 'zy-batch-b',
            batchUrl: 'https://zhiyu.example.com/batches/zy-batch-b',
            platform: 'boss',
            accountId: 'default',
            candidateUid: legacyPushedUid,
            aggregatedStatus: 'reject',
            reviewerCount: 1,
            primaryReviewerName: '宋效明',
            primaryNote: '仅原客户经理岗位评语',
            latestUpdatedAt: ts1,
            reviewers: [
              { reviewerName: '宋效明', status: 'reject', note: '仅原客户经理岗位评语', updatedAt: ts1 }
            ],
            syncedAt: ts1,
            matchMethod: 'uid_exact'
          },
          [`boss:${legacyNoTitlesUid}`]: {
            batchId: 'zy-batch-legacy',
            batchUrl: 'https://zhiyu.example.com/batches/zy-batch-legacy',
            aggregatedStatus: 'reject',
            reviewerCount: 1,
            primaryReviewerName: '业务评审',
            primaryNote: '旧版裸key仅属于原岗位',
            latestUpdatedAt: ts1,
            reviewers: [
              { reviewerName: '业务评审', status: 'reject', note: '旧版裸key仅属于原岗位', updatedAt: ts1 }
            ],
            syncedAt: ts1,
            matchMethod: 'uid_exact'
          }
        }
      }),
      'utf8'
    )

    // Read Li's detail once BEFORE attaching spy so we test `enrichTalentPoolDetail` cleanly in isolation
    const liDetail = await talentPoolStore.getTalentPoolCandidate(
      'kxvQ7IuDBSmPwsTqgdQf2PCuDPjNA(LD',
      'zhilian',
      'default'
    )
    expect(liDetail?.originalResume?.fullText).toContain('李先生')

    // Spy on fs.readFile and TalentPoolStore methods
    const origReadFile = fs.readFile.bind(fs)
    let indexReads = 0
    let profileReads = 0
    let originalResumeReads = 0
    const readFileSpy = vi.spyOn(fs, 'readFile').mockImplementation(async (filePath, ...rest) => {
      const p = String(filePath)
      if (p.endsWith(`${path.sep}talent-pool${path.sep}index.json`)) indexReads += 1
      else if (p.endsWith(`${path.sep}profile.json`)) profileReads += 1
      else if (p.endsWith(`${path.sep}original-resume.json`)) originalResumeReads += 1
      return (origReadFile as (...args: unknown[]) => ReturnType<typeof fs.readFile>)(
        filePath,
        ...rest
      )
    })
    const listPoolSpy = vi.spyOn(talentPoolStore, 'listTalentPool')
    const getCandSpy = vi.spyOn(talentPoolStore, 'getTalentPoolCandidate')

    // --- Assertion A: O(1) enrichTalentPoolDetail for unpushed candidate (李先生) ---
    const enrichedLi = await syncSvc.enrichTalentPoolDetail(liDetail!)
    expect(enrichedLi.zhiyuScreening).toBeUndefined()
    expect(indexReads).toBe(0)
    expect(profileReads).toBe(0)
    expect(originalResumeReads).toBe(0)
    expect(listPoolSpy).not.toHaveBeenCalled()
    expect(getCandSpy).not.toHaveBeenCalled()

    // --- Assertion B: Fresh TalentPoolStore (cold index cache) + 3x enrichCaptureBatches + 3x enrichTalentPoolList ---
    const freshPool = new TalentPoolStore({ configStore })
    ;(freshPool as unknown as { hydratedOnce: boolean; lastHydratedLedgerSignature: string | null }).hydratedOnce = true
    ;(freshPool as unknown as { hydratedOnce: boolean; lastHydratedLedgerSignature: string | null }).lastHydratedLedgerSignature = 'missing'
    const freshSyncSvc = new ZhiyuFeedbackSyncService({
      configStore,
      talentPoolStore: freshPool,
      zhiyuClient: makeFakeZhiyuClient()
    })

    indexReads = 0
    profileReads = 0
    originalResumeReads = 0

    const poolListInput = await freshPool.listTalentPool({ foregroundOnly: false })
    expect(indexReads).toBe(1) // cold read of index.json once

    const mockBatches: CaptureBatchView[] = [
      {
        batchId: 'b-job-b',
        batchNumber: 1,
        platform: 'boss',
        accountId: 'default',
        jobTitle: '客户经理',
        roundId: 'round-b-1',
        source: 'review_round',
        createdAt: ts1,
        updatedAt: ts1,
        candidateCount: 1,
        isLatest: false,
        status: 'completed',
        activityStage: null,
        activityLabel: null,
        candidates: [
          makeRoundCand({
            uid: legacyPushedUid,
            name: '张旧推多岗',
            platform: 'boss',
            jobKey: 'boss:BK1',
            jobTitle: '客户经理',
            roundId: 'round-b-1',
            pushState: {
              status: 'succeeded',
              requestId: `req-${legacyPushedUid}`,
              batchId: 'zy-batch-b',
              pushedAt: ts1
            }
          })
        ]
      },
      {
        batchId: 'b-job-a',
        batchNumber: 2,
        platform: 'boss',
        accountId: 'default',
        jobTitle: '系统工程师-互感器',
        roundId: 'round-a-2',
        source: 'review_round',
        createdAt: ts2,
        updatedAt: ts2,
        candidateCount: 2,
        isLatest: true,
        status: 'completed',
        activityStage: null,
        activityLabel: null,
        candidates: [
          makeRoundCand({
            uid: legacyPushedUid,
            name: '张旧推多岗',
            platform: 'boss',
            jobKey: 'boss:AK1',
            jobTitle: '系统工程师-互感器',
            roundId: 'round-a-2'
          }),
          makeRoundCand({
            uid: legacyNoTitlesUid,
            name: '王缺历史岗',
            platform: 'boss',
            jobKey: 'boss:AK1',
            jobTitle: '系统工程师-互感器',
            roundId: 'round-a-legacy'
          })
        ]
      }
    ]

    let lastBatchRes = null
    let lastPoolRes = null
    for (let i = 0; i < 3; i += 1) {
      lastBatchRes = await freshSyncSvc.enrichCaptureBatches({
        batches: mockBatches,
        totalUniqueCandidates: 2,
        totalBatchEntries: 3
      })
      lastPoolRes = await freshSyncSvc.enrichTalentPoolList(poolListInput)
    }

    // index.json disk read total across initial list + 3x enrichCaptureBatches + 3x enrichTalentPoolList MUST be <= 1 (never 600!)
    expect(indexReads).toBeLessThanOrEqual(1)
    // original-resume.json MUST NEVER be read during list/batch enrichment
    expect(originalResumeReads).toBe(0)
    // Only the 2 legacy entries should ever read profile.json, and each AT MOST ONCE thanks to stat-keyed cache!
    expect(profileReads).toBeLessThanOrEqual(2)

    // Verify Item #573 cross-job isolation contracts are 100% intact:
    // 1) legacyPushedUid pushed under 客户经理 attaches ONLY to 客户经理 batch, NEVER leaks onto 系统工程师-互感器!
    const jobBCand = lastBatchRes!.batches[0]!.candidates[0]!
    expect(jobBCand.zhiyuScreening?.batchId).toBe('zy-batch-b')
    expect(jobBCand.zhiyuScreening?.primaryNote).toContain('仅原客户经理岗位评语')
    const jobACandPushed = lastBatchRes!.batches[1]!.candidates.find((c) => c.uid === legacyPushedUid)!
    expect(jobACandPushed.zhiyuScreening).toBeUndefined()
    // 2) legacyNoTitlesUid (missing evaluatedJobTitles in index.json) was hydrated from profile.json -> multi-job -> bare cache REFUSED!
    const jobACandLegacy = lastBatchRes!.batches[1]!.candidates.find((c) => c.uid === legacyNoTitlesUid)!
    expect(jobACandLegacy.zhiyuScreening).toBeUndefined()
    const poolItemLegacy = lastPoolRes!.items.find((it) => it.uid === legacyNoTitlesUid)!
    expect(poolItemLegacy.zhiyuScreening).toBeUndefined()

    readFileSpy.mockRestore()
  })

  it('T3 (P0-2): TalentPoolStore.readIndex() serves unchanged file from stat cache and auto-invalidates on external overwrite or deletion', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'item604-index-cache-'))
    tmpDirs.push(dir)
    const configStore = new ConfigStore({ hrWorkspace: dir })
    const talentPoolStore = new TalentPoolStore({ configStore })
    ;(talentPoolStore as unknown as { hydratedOnce: boolean; lastHydratedLedgerSignature: string | null }).hydratedOnce = true
    ;(talentPoolStore as unknown as { hydratedOnce: boolean; lastHydratedLedgerSignature: string | null }).lastHydratedLedgerSignature = 'missing'

    await fs.mkdir(talentPoolStore.getRootDir(), { recursive: true })
    const ts = '2026-12-22T08:00:00.000Z'
    const entryV1 = makeIndexEntry({
      uid: 'u-cache-1',
      dirName: 'zhilian_u-cache-1',
      name: '初始姓名',
      platform: 'zhilian',
      jobKey: 'zhilian:J1',
      jobTitle: '方案经理',
      roundId: 'r-1',
      ts1: ts,
      ts2: ts,
      evaluatedJobTitles: ['方案经理']
    })
    await fs.writeFile(
      talentPoolStore.getIndexFilePath(),
      JSON.stringify({ schemaVersion: 1, syncedAt: ts, updatedAt: ts, entries: { 'zhilian:u-cache-1': entryV1 } }),
      'utf8'
    )

    const origReadFile = fs.readFile.bind(fs)
    let indexReads = 0
    vi.spyOn(fs, 'readFile').mockImplementation(async (filePath, ...rest) => {
      if (String(filePath) === talentPoolStore.getIndexFilePath()) {
        indexReads += 1
      }
      return (origReadFile as (...args: unknown[]) => ReturnType<typeof fs.readFile>)(
        filePath,
        ...rest
      )
    })

    // 5 consecutive reads hit disk only ONCE
    for (let i = 0; i < 5; i += 1) {
      const res = await talentPoolStore.listTalentPool({ foregroundOnly: false })
      expect(res.items).toHaveLength(1)
      expect(res.items[0]!.name).toBe('初始姓名')
    }
    expect(indexReads).toBe(1)

    // External overwrite (different content + size + mtime) must auto-invalidate cache
    const entryV2 = { ...entryV1, name: '外部改写后的新姓名-已同步' }
    await fs.writeFile(
      talentPoolStore.getIndexFilePath(),
      JSON.stringify({ schemaVersion: 1, syncedAt: ts, updatedAt: ts, entries: { 'zhilian:u-cache-1': entryV2 } }),
      'utf8'
    )
    const afterOverwrite = await talentPoolStore.listTalentPool({ foregroundOnly: false })
    expect(afterOverwrite.items[0]!.name).toBe('外部改写后的新姓名-已同步')
    expect(indexReads).toBe(2)

    // External deletion (ENOENT) must auto-invalidate cache cleanly
    await fs.unlink(talentPoolStore.getIndexFilePath())
    const afterDelete = await talentPoolStore.listTalentPool({ foregroundOnly: false })
    expect(afterDelete.items).toHaveLength(0)
  })

  it('T4 (P1-2): CaptureBatchStore.listCaptureBatches() reuses stat-keyed round parse cache and invalidates on external edit/deletion', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'item604-round-cache-'))
    tmpDirs.push(dir)
    const configStore = new ConfigStore({ hrWorkspace: dir })
    const setupPool = new TalentPoolStore({ configStore })
    const setupBatchStore = new CaptureBatchStore({ configStore, talentPoolStore: setupPool })

    for (let i = 1; i <= 5; i += 1) {
      const cand = makeRoundCand({
        uid: `boss-u-${i}`,
        name: `候选人${i}`,
        platform: 'boss',
        roundId: `hist-round-${i}`,
        jobKey: `boss:J${i}`,
        jobTitle: `岗位${i}`
      })
      const round: ReviewRoundFile = {
        schemaVersion: 1,
        roundId: `hist-round-${i}`,
        platform: 'boss',
        jobContext: { key: `boss:J${i}`, title: `岗位${i}`, requirements: '' },
        updatedAt: `2026-12-20T0${i}:00:00.000Z`,
        candidates: [cand]
      }
      await configStore.writeRound(round)
      await setupBatchStore.recordReviewBatch({
        platform: 'boss',
        roundId: round.roundId,
        accountId: 'default',
        jobKey: round.jobContext.key,
        jobTitle: round.jobContext.title,
        candidates: [cand],
        capturedAt: round.updatedAt
      })
    }

    // Fresh ConfigStore instance so we observe cold disk read vs subsequent cache hits
    const coldConfigStore = new ConfigStore({ hrWorkspace: dir })
    const coldPool = new TalentPoolStore({ configStore: coldConfigStore })
    ;(coldPool as unknown as { hydratedOnce: boolean; lastHydratedLedgerSignature: string | null }).hydratedOnce = true
    ;(coldPool as unknown as { hydratedOnce: boolean; lastHydratedLedgerSignature: string | null }).lastHydratedLedgerSignature = 'missing'
    const coldBatchStore = new CaptureBatchStore({
      configStore: coldConfigStore,
      talentPoolStore: coldPool
    })

    const origReadFile = fs.readFile.bind(fs)
    let roundFileReads = 0
    vi.spyOn(fs, 'readFile').mockImplementation(async (filePath, ...rest) => {
      if (String(filePath).endsWith(`${path.sep}review-candidates.json`)) {
        roundFileReads += 1
      }
      return (origReadFile as (...args: unknown[]) => ReturnType<typeof fs.readFile>)(
        filePath,
        ...rest
      )
    })

    // 3 consecutive listCaptureBatches() calls -> each of the 5 round files read ONLY ONCE total (5 vs 30!)
    for (let i = 0; i < 3; i += 1) {
      const res = await coldBatchStore.listCaptureBatches()
      expect(res.batches.length).toBeGreaterThanOrEqual(5)
    }
    expect(roundFileReads).toBe(5)

    // External modification to hist-round-1 invalidates ONLY that round
    const r1Path = coldConfigStore.getRoundFilePath('hist-round-1')
    const r1 = JSON.parse(await origReadFile(r1Path, 'utf8')) as ReviewRoundFile
    r1.candidates[0]!.name = '改名后的候选人1'
    await fs.writeFile(r1Path, JSON.stringify(r1, null, 2), 'utf8')

    const updated = await coldBatchStore.listCaptureBatches()
    expect(updated.batches.flatMap((b) => b.candidates).some((c) => c.name === '改名后的候选人1')).toBe(
      true
    )
    expect(roundFileReads).toBe(6)

    // External deletion invalidates the cached round immediately (ENOENT -> null & pruned from listRounds)
    await fs.rm(path.dirname(r1Path), { recursive: true, force: true })
    expect(await coldConfigStore.readRoundIfExists('hist-round-1')).toBeNull()
    expect((await coldConfigStore.listRounds()).map((r) => r.roundId)).not.toContain('hist-round-1')
    const afterDel = await coldBatchStore.listCaptureBatches()
    expect(afterDel.batches.length).toBeGreaterThanOrEqual(4)
    expect(roundFileReads).toBe(6)
  })

  it('T5 (P1-1): RecruitingReviewTab coalesces 5 concurrent silent refreshes while in-flight into 1 active + at most 1 trailing refresh', async () => {
    const fakeWin = new FakeWindow()
    const mountContainer = fakeWin.document.createElement('div')
    fakeWin.document.body.appendChild(mountContainer)

    const prevWindow = (globalThis as Record<string, unknown>).window
    const prevDocument = (globalThis as Record<string, unknown>).document
    const prevNode = (globalThis as Record<string, unknown>).Node
    const prevElement = (globalThis as Record<string, unknown>).Element
    const prevHTMLElement = (globalThis as Record<string, unknown>).HTMLElement
    const prevEventSource = (globalThis as Record<string, unknown>).EventSource
    const prevActEnv = (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT

    // Controllable FakeEventSource to drive real SSE `batch_update` silent refreshes
    const sseInstances: Array<{ emit: (type: string) => void; closed: boolean }> = []
    class FakeEventSource {
      private listeners = new Map<string, Set<() => void>>()
      closed = false
      constructor(_url: string) {
        sseInstances.push({
          emit: (type: string) => {
            for (const fn of this.listeners.get(type) ?? []) fn()
          },
          get closed() {
            return false
          }
        })
      }
      addEventListener(type: string, fn: () => void): void {
        let s = this.listeners.get(type)
        if (!s) {
          s = new Set()
          this.listeners.set(type, s)
        }
        s.add(fn)
      }
      removeEventListener(type: string, fn: () => void): void {
        this.listeners.get(type)?.delete(fn)
      }
      close(): void {
        this.closed = true
      }
    }

    ;(globalThis as Record<string, unknown>).window = fakeWin
    ;(globalThis as Record<string, unknown>).document = fakeWin.document
    ;(globalThis as Record<string, unknown>).Node = FakeNode
    ;(globalThis as Record<string, unknown>).Element = FakeElement
    ;(globalThis as Record<string, unknown>).HTMLElement = FakeElement
    ;(globalThis as Record<string, unknown>).EventSource = FakeEventSource
    ;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true

    const runningBatch: CaptureBatchView = {
      batchId: 'batch-boss-running',
      batchNumber: 1,
      platform: 'boss',
      accountId: 'default',
      jobTitle: '客户经理',
      roundId: null,
      source: 'live_stream',
      createdAt: '2026-12-22T09:41:16.174Z',
      updatedAt: '2026-12-22T09:53:53.651Z',
      candidateCount: 1,
      isLatest: true,
      status: 'running',
      activityStage: 'fetching',
      activityLabel: '正在采集',
      candidates: [
        makeRoundCand({
          uid: '54205928',
          name: '沈磊',
          platform: 'boss',
          jobTitle: '客户经理',
          roundId: null
        })
      ]
    }

    // Track interval callbacks manually so we can trigger 4s poll ticks deterministically
    const intervalCallbacks: Array<() => void> = []
    fakeWin.setInterval = ((cb: () => void) => {
      intervalCallbacks.push(cb)
      return intervalCallbacks.length as unknown as ReturnType<typeof setInterval>
    }) as typeof setInterval
    fakeWin.clearInterval = (() => undefined) as typeof clearInterval

    const deferredResolvers: Array<() => void> = []
    let listBatchesCalls = 0
    let listTalentPoolCalls = 0
    let holdRequests = false

    const mockApiClient = {
      getChannelEventsUrl: () => '/api/recruiting/channels/events',
      listRounds: async () => [],
      getRound: async () => createDemoRound(),
      listTalentPool: async () => {
        listTalentPoolCalls += 1
        if (holdRequests) {
          await new Promise<void>((resolve) => {
            deferredResolvers.push(resolve)
          })
        }
        return {
          items: [],
          total: 0,
          stats: {
            total: 0,
            withOriginalResumeCount: 0,
            withAttachmentCount: 0,
            decisionCounts: { recommend: 0, review: 0, reject: 0, unreviewed: 0 },
            jobCounts: []
          }
        }
      },
      listBatches: async () => {
        listBatchesCalls += 1
        if (holdRequests) {
          await new Promise<void>((resolve) => {
            deferredResolvers.push(resolve)
          })
        }
        return {
          batches: [runningBatch],
          totalUniqueCandidates: 1,
          totalBatchEntries: 1
        }
      },
      getTalentPoolCandidate: async () => ({
        profile: {
          schemaVersion: 1,
          uid: '54205928',
          platform: 'boss',
          name: '沈磊',
          evaluations: [],
          attachment: { kind: 'none', verified: false }
        },
        originalResume: null
      }),
      getHealth: async () => createDemoDiagnostics(),
      listJobPrompts: async () => ({
        items: [],
        availableJobs: [],
        historicalStandards: [],
        archivedJobs: []
      }),
      getZhiyuResultsSummary: async () => ({ lastSyncAt: null, jobs: [] }),
      syncZhiyuResults: async () => ({
        synced: false,
        skippedByTtl: true,
        degraded: false,
        degradedError: null,
        cachedSnapshotAvailable: false,
        lastSyncAt: null,
        fetchedBatches: 0,
        updatedCandidates: 0,
        totalTrackedBatches: 0,
        summariesByJob: []
      }),
      updateCandidate: async () => createDemoRound(),
      calibrateTalentCandidate: async () => ({}) as TalentPoolIndexEntry,
      pushZhiyuBatch: async () => ({}) as never,
      reconcileZhiyuTransaction: async () => ({}) as never
    } as unknown as RecruitingApiClient

    let root: Root | null = null
    try {
      await act(async () => {
        root = createRoot(mountContainer as unknown as Element)
        root.render(createElement(RecruitingReviewTab, { apiClient: mockApiClient, isActive: true }))
        await Promise.resolve()
        await Promise.resolve()
        await Promise.resolve()
      })

      // Initial mount ran 1 refresh and registered the 4s running-batch poll interval
      expect(listBatchesCalls).toBe(1)
      expect(listTalentPoolCalls).toBe(1)
      expect(intervalCallbacks.length).toBeGreaterThanOrEqual(1)
      const pollTick = intervalCallbacks[intervalCallbacks.length - 1]!

      // Hold the next request in-flight and fire 5 concurrent silent refreshes
      holdRequests = true
      await act(async () => {
        pollTick() // Request #2 starts and stays in-flight
        pollTick() // Coalesced #1
        pollTick() // Coalesced #2
        pollTick() // Coalesced #3
        pollTick() // Coalesced #4
        await Promise.resolve()
      })

      // Strictly 1 in-flight silent refresh started (total = 1 initial + 1 active = 2, NOT 6!)
      expect(listBatchesCalls).toBe(2)
      expect(listTalentPoolCalls).toBe(2)

      // Release Request #2 -> triggers AT MOST 1 coalesced trailing refresh (#3)
      const firstWave = deferredResolvers.splice(0, deferredResolvers.length)
      await act(async () => {
        for (const r of firstWave) r()
        await Promise.resolve()
        await Promise.resolve()
        await Promise.resolve()
      })

      expect(listBatchesCalls).toBe(3)
      expect(listTalentPoolCalls).toBe(3)

      // Release Request #3 -> settles completely with zero extra follow-up refreshes
      const secondWave = deferredResolvers.splice(0, deferredResolvers.length)
      await act(async () => {
        for (const r of secondWave) r()
        await Promise.resolve()
        await Promise.resolve()
      })

      expect(listBatchesCalls).toBe(3)
      expect(listTalentPoolCalls).toBe(3)

      // Unmount while a silent refresh is in-flight with pending trailing flag -> ZERO requests after unmount
      await act(async () => {
        pollTick() // Request #4 in-flight
        pollTick() // Marks pendingSilentRefresh = true
        await Promise.resolve()
      })
      expect(listBatchesCalls).toBe(4)

      await act(async () => {
        root?.unmount()
        root = null
      })
      const postUnmountWave = deferredResolvers.splice(0, deferredResolvers.length)
      await act(async () => {
        for (const r of postUnmountWave) r()
        await Promise.resolve()
        await Promise.resolve()
      })
      expect(listBatchesCalls).toBe(4)
    } finally {
      if (root) {
        await act(async () => {
          root?.unmount()
        })
      }
      ;(globalThis as Record<string, unknown>).window = prevWindow
      ;(globalThis as Record<string, unknown>).document = prevDocument
      ;(globalThis as Record<string, unknown>).Node = prevNode
      ;(globalThis as Record<string, unknown>).Element = prevElement
      ;(globalThis as Record<string, unknown>).HTMLElement = prevHTMLElement
      ;(globalThis as Record<string, unknown>).EventSource = prevEventSource
      ;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = prevActEnv
    }
  })
})

import { createHash } from 'node:crypto'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import fsSync from 'node:fs'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { runItem510GoldenEvalSuite } from '../eval/item-510-eval-suite.js'
import { ChannelBrowserTab } from '../src/client/components/ChannelBrowserTab.js'
import { shouldAcceptSlotStatus } from '../src/client/lib/bots-panel-bridge.js'
import {
  formatChannelSyncStatus,
  mergeSlotStatusMapMonotonic,
  shouldAcceptIncomingSlotStatus
} from '../src/client/lib/channel-auto-sync.js'
import type { DesktopBrowserBridge, RecruitingApiClient } from '../src/client/types.js'
import {
  buildRecruitingDshToolSpecs,
  createFallbackDshToolsModule
} from '../src/host/dsh-plugin.js'
import { createRecruitingHttpRouter } from '../src/host/http-api.js'
import { createRecruitingHostPlugin } from '../src/host/index.js'
import {
  ChannelSessionCoordinator,
  archivePlatformStopFile,
  inspectPlatformStopFile
} from '../src/host/services/channel-coordinator.js'
import { ALL_RECRUITING_TOOL_NAMES } from '../src/host/services/commission-isolation.js'
import { writeZhilianSessionAtomically } from '../src/host/services/liepin-cookie-bridge.js'
import {
  MULTI_DEVICE_COLLISION_SUSPECTED_CODE,
  inspectSlotLocksAndIntents,
  inspectZhilianHealthSignals
} from '../src/host/services/lock-inspector.js'
import { DEFAULT_CHANNEL_REGISTRY } from '../src/shared/channels.js'
import type {
  ChannelAccountSlotStatusView,
  ChannelSessionStatus,
  PlatformId
} from '../src/shared/types.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const PKG_ROOT = path.resolve(__dirname, '..')
const RUN_EVAL_PATH = path.join(PKG_ROOT, 'eval', 'run-eval.mjs')

async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-test-540-'))
  try {
    return await fn(dir)
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
}

async function writeJson(filePath: string, data: unknown): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 })
  await fs.writeFile(filePath, `${JSON.stringify(data, null, 2)}\n`, {
    encoding: 'utf8',
    mode: 0o600
  })
}

async function sha256File(filePath: string): Promise<string> {
  const buf = await fs.readFile(filePath)
  return createHash('sha256').update(buf).digest('hex')
}

async function flushMicrotasks(rounds = 8): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve()
  }
}

// ---------------------------------------------------------------------------
// Minimal zero-dependency DOM shim for React 19 interactive button tests
// ---------------------------------------------------------------------------

type ListenerEntry = {
  listener: (event: MiniEvent) => void
  capture: boolean
  once: boolean
}

class MiniEvent {
  readonly type: string
  readonly bubbles: boolean
  readonly cancelable: boolean
  target: MiniNode | null = null
  currentTarget: MiniNode | null = null
  defaultPrevented = false
  propagationStopped = false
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

class MiniNode {
  nodeType: number
  nodeName: string
  ownerDocument: MiniDocument | null
  parentNode: MiniNode | null = null
  readonly childNodes: MiniNode[] = []
  readonly listeners = new Map<string, ListenerEntry[]>()
  private _nodeValue: string | null = null

  constructor(nodeType: number, nodeName: string, ownerDocument: MiniDocument | null) {
    this.nodeType = nodeType
    this.nodeName = nodeName
    this.ownerDocument = ownerDocument
  }

  get parentElement(): MiniElement | null {
    return this.parentNode instanceof MiniElement ? this.parentNode : null
  }
  get firstChild(): MiniNode | null {
    return this.childNodes[0] ?? null
  }
  get lastChild(): MiniNode | null {
    return this.childNodes[this.childNodes.length - 1] ?? null
  }
  get nextSibling(): MiniNode | null {
    if (!this.parentNode) return null
    const idx = this.parentNode.childNodes.indexOf(this)
    return idx >= 0 ? (this.parentNode.childNodes[idx + 1] ?? null) : null
  }
  get previousSibling(): MiniNode | null {
    if (!this.parentNode) return null
    const idx = this.parentNode.childNodes.indexOf(this)
    return idx > 0 ? (this.parentNode.childNodes[idx - 1] ?? null) : null
  }
  get isConnected(): boolean {
    const doc = this.ownerDocument as unknown as MiniNode | null
    const body = (this.ownerDocument?.body ?? null) as unknown as MiniNode | null
    if (this === doc || this === body) return true
    let cur = this.parentNode
    while (cur) {
      if (cur === doc || cur === body) return true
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
    for (const c of [...this.childNodes]) c.parentNode = null
    this.childNodes.length = 0
    if (val !== '') {
      const txt = new MiniNode(3, '#text', this.ownerDocument)
      txt.nodeValue = String(val)
      this.appendChild(txt)
    }
  }
  appendChild<T extends MiniNode>(child: T): T {
    if (child.parentNode) child.parentNode.removeChild(child)
    child.parentNode = this
    this.childNodes.push(child)
    return child
  }
  insertBefore<T extends MiniNode>(newChild: T, refChild: MiniNode | null): T {
    if (!refChild) return this.appendChild(newChild)
    if (newChild.parentNode) newChild.parentNode.removeChild(newChild)
    const idx = this.childNodes.indexOf(refChild)
    if (idx < 0) return this.appendChild(newChild)
    newChild.parentNode = this
    this.childNodes.splice(idx, 0, newChild)
    return newChild
  }
  removeChild<T extends MiniNode>(child: T): T {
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
  contains(other: MiniNode | null): boolean {
    let cur = other
    while (cur) {
      if (cur === this) return true
      cur = cur.parentNode
    }
    return false
  }
  addEventListener(
    type: string,
    listener: ((ev: MiniEvent) => void) | { handleEvent: (ev: MiniEvent) => void },
    options?: boolean | { capture?: boolean; once?: boolean }
  ): void {
    const fn = typeof listener === 'function' ? listener : (ev: MiniEvent) => listener.handleEvent(ev)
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
    listener: (ev: MiniEvent) => void,
    options?: boolean | { capture?: boolean }
  ): void {
    const capture = typeof options === 'boolean' ? options : Boolean(options?.capture)
    const bucket = this.listeners.get(type)
    if (!bucket) return
    const idx = bucket.findIndex((e) => e.listener === listener && e.capture === capture)
    if (idx >= 0) bucket.splice(idx, 1)
  }
  dispatchEvent(event: MiniEvent): boolean {
    event.target = this
    const chain: MiniNode[] = [this]
    let cur = this.parentNode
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
  private invokeListeners(event: MiniEvent, capture: boolean): void {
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

class MiniElement extends MiniNode {
  readonly tagName: string
  readonly namespaceURI: string
  readonly attributes = new Map<string, string>()
  readonly style: Record<string, string> & {
    setProperty: (k: string, v: string) => void
    removeProperty: (k: string) => void
  }
  disabled = false
  checked = false
  type = ''
  value = ''
  src = ''
  currentUrl = 'about:blank'
  loadURL?: ReturnType<typeof vi.fn>
  reload?: ReturnType<typeof vi.fn>
  getURL?: () => string

  constructor(tagName: string, ownerDocument: MiniDocument, ns = 'http://www.w3.org/1999/xhtml') {
    super(1, tagName.toUpperCase(), ownerDocument)
    this.tagName = tagName.toUpperCase()
    this.namespaceURI = ns
    const styleStore: Record<string, string> = {}
    this.style = Object.assign(styleStore, {
      setProperty(k: string, v: string) {
        styleStore[k] = v
      },
      removeProperty(k: string) {
        delete styleStore[k]
      }
    })
    if (tagName.toLowerCase() === 'webview') {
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
  setAttribute(name: string, val: string): void {
    const key = name.toLowerCase()
    this.attributes.set(key, String(val))
    if (key === 'disabled') this.disabled = true
    if (key === 'src') this.src = String(val)
  }
  setAttributeNS(_ns: string | null, name: string, val: string): void {
    this.setAttribute(name, val)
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
    this.dispatchEvent(new MiniEvent('click', { bubbles: true, cancelable: true }))
  }
  querySelectorAll(selector: string): MiniElement[] {
    const out: MiniElement[] = []
    const attrEq = /^\[([a-zA-Z0-9_-]+)="([^"]+)"\]$/.exec(selector.trim())
    const tagOnly = /^[a-zA-Z0-9_-]+$/.test(selector.trim()) ? selector.trim().toUpperCase() : null
    const visit = (node: MiniNode) => {
      for (const child of node.childNodes) {
        if (child instanceof MiniElement) {
          if (attrEq && child.getAttribute(attrEq[1]!) === attrEq[2]) out.push(child)
          else if (tagOnly && child.tagName === tagOnly) out.push(child)
          visit(child)
        }
      }
    }
    visit(this)
    return out
  }
  querySelector(selector: string): MiniElement | null {
    return this.querySelectorAll(selector)[0] ?? null
  }
}

class MiniDocument extends MiniNode {
  readonly body: MiniElement
  readonly documentElement: MiniElement
  readonly defaultView: Record<string, unknown>
  activeElement: MiniElement | null = null
  visibilityState: 'visible' | 'hidden' = 'visible'

  constructor(win: Record<string, unknown>) {
    super(9, '#document', null)
    this.ownerDocument = this
    this.defaultView = win
    this.documentElement = new MiniElement('html', this)
    this.body = new MiniElement('body', this)
    this.appendChild(this.documentElement)
    this.documentElement.appendChild(this.body)
  }
  createElement(tag: string): MiniElement {
    return new MiniElement(tag, this)
  }
  createElementNS(ns: string, tag: string): MiniElement {
    return new MiniElement(tag, this, ns)
  }
  createTextNode(text: string): MiniNode {
    const node = new MiniNode(3, '#text', this)
    node.nodeValue = String(text)
    return node
  }
  createComment(text: string): MiniNode {
    const node = new MiniNode(8, '#comment', this)
    node.nodeValue = String(text)
    return node
  }
  createDocumentFragment(): MiniNode {
    return new MiniNode(11, '#document-fragment', this)
  }
}

class MiniEventSource {
  static instances: MiniEventSource[] = []
  readonly url: string
  readonly listeners = new Map<string, Array<(ev: { data: string }) => void>>()
  closed = false

  constructor(url: string) {
    this.url = url
    MiniEventSource.instances.push(this)
  }
  addEventListener(type: string, fn: (ev: { data: string }) => void): void {
    const list = this.listeners.get(type) ?? []
    list.push(fn)
    this.listeners.set(type, list)
  }
  removeEventListener(type: string, fn: (ev: { data: string }) => void): void {
    const list = this.listeners.get(type)
    if (!list) return
    const idx = list.indexOf(fn)
    if (idx >= 0) list.splice(idx, 1)
  }
  close(): void {
    this.closed = true
  }
  emit(type: string, payload: unknown): void {
    const data = typeof payload === 'string' ? payload : JSON.stringify(payload)
    for (const fn of [...(this.listeners.get(type) ?? [])]) {
      fn({ data })
    }
  }
}

function makeChannelStatus(
  platform: PlatformId,
  overrides: Partial<ChannelSessionStatus> = {}
): ChannelSessionStatus {
  return {
    platform,
    slotId: 'default',
    slotKey: `${platform}:default`,
    accountLabel: '主账号',
    partition: `persist:dsh-recruit-${platform}`,
    isDefault: true,
    state: 'human_gui',
    accountName: '智联主号',
    accountId: 'zl-1001',
    companyName: '国仪量子',
    quotaSummary: null,
    interventionKind: null,
    interventionReason: null,
    interventionCode: null,
    workspaceWarning: null,
    aiStartedAt: null,
    lastSyncedAt: '2026-12-21T09:00:00.000Z',
    officialViewLocked: false,
    protocolAllowed: false,
    sessionTurnActive: false,
    lockMode: 'idle',
    statusVersion: 1,
    updatedAt: '2026-12-21T09:00:00.000Z',
    ...overrides
  }
}

describe('Item #540: Eval HOME sandbox, Zhilian 401 collision dedup & 0-network ack, POST_CLEAR_COOLDOWN crash fix', () => {
  const restoreFns: Array<() => void> = []

  afterEach(() => {
    while (restoreFns.length > 0) {
      restoreFns.pop()?.()
    }
    MiniEventSource.instances = []
  })

  // -------------------------------------------------------------------------
  // T-540-01: eval/run-eval.mjs process-level HOME sandbox & ESM dynamic import ordering
  // -------------------------------------------------------------------------
  it('T-540-01: eval/run-eval.mjs isolates HOME/XDG_* before dynamic Vite import and detects any host session.json pollution', async () => {
    const src = await fs.readFile(RUN_EVAL_PATH, 'utf8')

    // 1. Strictly zero static imports of non-node modules (prevents ESM hoisting before sandbox)
    const staticImports = [...src.matchAll(/^\s*import\s+.+?\s+from\s+['"]([^'"]+)['"]/gm)].map(
      (m) => m[1]!
    )
    expect(staticImports.length).toBeGreaterThan(0)
    for (const spec of staticImports) {
      expect(spec.startsWith('node:'), `Static import "${spec}" must be node:* built-in only`).toBe(
        true
      )
    }

    const sandboxIdx = src.indexOf('setupEvalProcessSandbox()')
    const viteImportIdx = src.indexOf("await import('vite')")
    expect(sandboxIdx).toBeGreaterThan(-1)
    expect(viteImportIdx).toBeGreaterThan(sandboxIdx)

    // 2. Child-process runtime proof: clean run keeps all 4 host session.json files 100% untouched
    await withTempDir(async (fakeHostHome) => {
      const platforms = ['boss', 'zhilian', 'liepin', '51job'] as const
      const beforeMeta = new Map<string, { mtimeMs: number; sha256: string }>()
      for (const p of platforms) {
        const f = path.join(fakeHostHome, '.local', 'state', `${p}-operations`, 'session.json')
        await writeJson(f, { platform: p, token: `sentinel-${p}` })
        const st = await fs.stat(f)
        beforeMeta.set(p, { mtimeMs: st.mtimeMs, sha256: await sha256File(f) })
      }

      const probeScript = `
        import fs from 'node:fs';
        import os from 'node:os';
        import path from 'node:path';
        import { pathToFileURL } from 'node:url';
        const mod = await import(pathToFileURL(process.env.TEST_RUN_EVAL_PATH).href);
        const sandbox = mod.setupEvalProcessSandbox();
        const realTmp = fs.realpathSync(os.tmpdir());
        const effHome = fs.realpathSync(os.homedir());
        const rel = path.relative(realTmp, effHome);
        if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
          throw new Error('homedir not in tmpdir: ' + effHome);
        }
        // Write into sandboxed HOME — must NEVER affect original host HOME
        const fakeSess = path.join(os.homedir(), '.local', 'state', 'zhilian-operations', 'session.json');
        fs.mkdirSync(path.dirname(fakeSess), { recursive: true });
        fs.writeFileSync(fakeSess, JSON.stringify({ sandboxed: true }));
        const info = {
          originalHome: process.env.DSH_EVAL_ORIGINAL_HOME,
          sandboxRoot: sandbox.sandboxRoot,
          home: process.env.HOME,
          userprofile: process.env.USERPROFILE,
          xdgState: process.env.XDG_STATE_HOME,
          xdgConfig: process.env.XDG_CONFIG_HOME,
          xdgData: process.env.XDG_DATA_HOME,
          xdgCache: process.env.XDG_CACHE_HOME,
          beisenState: process.env.DSH_BEISEN_WEB_STATE_DIR
        };
        sandbox.cleanup();
        const sandboxStillExists = fs.existsSync(sandbox.sandboxRoot);
        console.log(JSON.stringify({ ...info, sandboxStillExists }));
      `
      const out = execFileSync(process.execPath, ['--input-type=module', '-e', probeScript], {
        env: {
          ...process.env,
          HOME: fakeHostHome,
          DSH_EVAL_ORIGINAL_HOME: '',
          TEST_RUN_EVAL_PATH: RUN_EVAL_PATH
        },
        encoding: 'utf8'
      })
      const parsed = JSON.parse(out.trim()) as Record<string, unknown>
      expect(parsed.originalHome).toBe(fakeHostHome)
      expect(parsed.home).toBe(parsed.sandboxRoot)
      expect(parsed.userprofile).toBe(parsed.sandboxRoot)
      expect(String(parsed.xdgState)).toBe(path.join(String(parsed.sandboxRoot), '.local', 'state'))
      expect(String(parsed.xdgConfig)).toBe(path.join(String(parsed.sandboxRoot), '.config'))
      expect(String(parsed.xdgData)).toBe(path.join(String(parsed.sandboxRoot), '.local', 'share'))
      expect(String(parsed.xdgCache)).toBe(path.join(String(parsed.sandboxRoot), '.cache'))
      expect(String(parsed.beisenState)).toBe(
        path.join(String(parsed.sandboxRoot), '.local', 'state', 'beisen-web')
      )
      expect(parsed.sandboxStillExists).toBe(false)

      for (const p of platforms) {
        const f = path.join(fakeHostHome, '.local', 'state', `${p}-operations`, 'session.json')
        const st = await fs.stat(f)
        const sha = await sha256File(f)
        expect(st.mtimeMs).toBe(beforeMeta.get(p)!.mtimeMs)
        expect(sha).toBe(beforeMeta.get(p)!.sha256)
      }

      // 3. Pollution detection proof: mutating original host session.json MUST fail loudly in cleanup()
      const polluteScript = `
        import fs from 'node:fs';
        import path from 'node:path';
        import { pathToFileURL } from 'node:url';
        const mod = await import(pathToFileURL(process.env.TEST_RUN_EVAL_PATH).href);
        const sandbox = mod.setupEvalProcessSandbox();
        const realZhilian = path.join(sandbox.originalHome, '.local', 'state', 'zhilian-operations', 'session.json');
        fs.writeFileSync(realZhilian, JSON.stringify({ polluted: true }));
        sandbox.cleanup();
      `
      let threwPollutionError = false
      let stderrText = ''
      try {
        execFileSync(process.execPath, ['--input-type=module', '-e', polluteScript], {
          env: {
            ...process.env,
            HOME: fakeHostHome,
            DSH_EVAL_ORIGINAL_HOME: '',
            TEST_RUN_EVAL_PATH: RUN_EVAL_PATH
          },
          encoding: 'utf8',
          stdio: 'pipe'
        })
      } catch (err) {
        threwPollutionError = true
        stderrText = String((err as { stderr?: unknown }).stderr ?? '')
      }
      expect(threwPollutionError).toBe(true)
      expect(stderrText).toContain('EVAL_HOST_SESSION_POLLUTED')
      expect(stderrText).toContain('zhilian')
      expect(stderrText).not.toContain('sentinel-zhilian')
    })
  })

  // -------------------------------------------------------------------------
  // T-540-02: E-510-04 writes strictly to explicit temp platformStateRoot, never touches HOME
  // -------------------------------------------------------------------------
  it('T-540-02: E-510-04 passes explicit platformStateRoot and never modifies HOME zhilian session.json', async () => {
    const eval510Src = await fs.readFile(path.join(PKG_ROOT, 'eval', 'item-510-eval-suite.ts'), 'utf8')
    const createCalls = [...eval510Src.matchAll(/createRecruitingHostPlugin\s*\(\{[\s\S]{0,220}?\}/g)]
    expect(createCalls.length).toBeGreaterThanOrEqual(4)
    for (const m of createCalls) {
      expect(m[0]).toContain('platformStateRoot')
    }

    // Plant sentinel file in current sandbox HOME/.local/state/zhilian-operations/session.json
    const homeZhilianSession = path.join(
      os.homedir(),
      '.local',
      'state',
      'zhilian-operations',
      'session.json'
    )
    const existedBefore = await fs
      .stat(homeZhilianSession)
      .then(() => true)
      .catch(() => false)
    const originalBytes = existedBefore ? await fs.readFile(homeZhilianSession) : null
    await writeJson(homeZhilianSession, { sentinel: 'do-not-overwrite-540', at: '2026-12-21T00:00:00Z' })
    const statBefore = await fs.stat(homeZhilianSession)
    const shaBefore = await sha256File(homeZhilianSession)

    try {
      const report = await runItem510GoldenEvalSuite()
      expect(report.failed).toBe(0)
      expect(report.passed).toBe(report.total)
      expect(report.cases.find((c) => c.id === 'E-510-04')?.passed).toBe(true)

      const statAfter = await fs.stat(homeZhilianSession)
      const shaAfter = await sha256File(homeZhilianSession)
      expect(statAfter.mtimeMs).toBe(statBefore.mtimeMs)
      expect(shaAfter).toBe(shaBefore)
    } finally {
      if (existedBefore && originalBytes) {
        await fs.writeFile(homeZhilianSession, originalBytes, { mode: 0o600 })
      } else {
        await fs.rm(homeZhilianSession, { force: true }).catch(() => undefined)
      }
    }
  })

  // -------------------------------------------------------------------------
  // T-540-03: lock-inspector.ts dedupes same sessionFileSha256 & alerts on 3 distinct hashes
  // -------------------------------------------------------------------------
  it('T-540-03: inspectZhilianHealthSignals dedupes repeated 401 kicks sharing sessionFileSha256 and triggers on 3 distinct hashes', async () => {
    await withTempDir(async (slotDir) => {
      const nowMs = Date.parse('2026-12-21T10:00:00.000Z')
      const sameHash = 'a'.repeat(64)

      // 5 kicks in account-diagnostics.json + 3 resolved-stops ALL with the SAME credentialFingerprint -> count=1 (no alert)
      await writeJson(path.join(slotDir, 'account-diagnostics.json'), {
        version: 1,
        kicks401: [
          {
            at: new Date(nowMs - 5 * 60_000).toISOString(),
            lastSeenAt: new Date(nowMs - 4 * 60_000).toISOString(),
            repeatCount: 2,
            credentialFingerprint: sameHash,
            sessionFileSha256: sameHash,
            deviceIdHash: 'dev-1'
          },
          { at: new Date(nowMs - 3 * 60_000).toISOString(), credentialFingerprint: sameHash, sessionFileSha256: sameHash },
          { at: new Date(nowMs - 2 * 60_000).toISOString(), credentialFingerprint: sameHash.toUpperCase(), sessionFileSha256: sameHash.toUpperCase() },
          { at: new Date(nowMs - 60_000).toISOString(), credentialFingerprint: sameHash, sessionFileSha256: sameHash }
        ]
      })
      for (let i = 0; i < 3; i += 1) {
        await writeJson(path.join(slotDir, 'resolved-stops', `stop-401-${i}.json`), {
          code: 'ZHILIAN_SESSION_INVALID',
          httpStatus: 401,
          credentialFingerprint: sameHash,
          sessionFileSha256: sameHash,
          stoppedAt: new Date(nowMs - (i + 1) * 30_000).toISOString()
        })
      }

      const deduped = await inspectZhilianHealthSignals(slotDir, { now: () => nowMs })
      expect(deduped.collision401Count24h).toBe(1)
      expect(deduped.multiDeviceCollision).toBeNull()

      // Clear prior resolved-stops from the same-hash sub-case before testing 3 distinct hashes
      await fs.rm(path.join(slotDir, 'resolved-stops'), { recursive: true, force: true })

      // Now seed 3 DISTINCT stable credentialFingerprint hashes -> count=3 & triggers MULTI_DEVICE_COLLISION_SUSPECTED
      await writeJson(path.join(slotDir, 'account-diagnostics.json'), {
        version: 1,
        kicks401: [
          { at: new Date(nowMs - 15 * 60_000).toISOString(), credentialFingerprint: '1'.repeat(64) },
          { at: new Date(nowMs - 10 * 60_000).toISOString(), credentialFingerprint: '2'.repeat(64) },
          { at: new Date(nowMs - 5 * 60_000).toISOString(), credentialFingerprint: '3'.repeat(64) }
        ]
      })
      const alerted = await inspectZhilianHealthSignals(slotDir, { now: () => nowMs })
      expect(alerted.collision401Count24h).toBe(3)
      expect(alerted.multiDeviceCollision?.code).toBe(MULTI_DEVICE_COLLISION_SUSPECTED_CODE)
      expect(alerted.multiDeviceCollision?.count24h).toBe(3)
    })
  })

  // -------------------------------------------------------------------------
  // T-540-04: collisionAcknowledgedAt cutoff filters kicks401 + resolved-stops (incl. explicitCollisionDetected) + re-alerts + slot isolation
  // -------------------------------------------------------------------------
  it('T-540-04: collisionAcknowledgedAt filters historical kicks401 & explicitCollisionDetected archives, re-alerts on 3 new distinct hashes, and isolates slots', async () => {
    await withTempDir(async (rootDir) => {
      const slotDefaultDir = path.join(rootDir, 'zhilian-operations')
      const slot2Dir = path.join(rootDir, 'slots', 'zhilian', 'slot-2')
      const t0 = Date.parse('2026-12-21T08:00:00.000Z')
      const ackIso = new Date(t0 + 30 * 60_000).toISOString()

      const seedHistory = async (dir: string) => {
        await writeJson(path.join(dir, 'account-diagnostics.json'), {
          version: 1,
          accountHistory: {
            acc1: { firstSeenAt: new Date(t0).toISOString(), lastSeenAt: new Date(t0 + 10_000).toISOString() }
          },
          kicks401: [
            { at: new Date(t0 + 1 * 60_000).toISOString(), credentialFingerprint: 'a1'.repeat(32) },
            { at: new Date(t0 + 2 * 60_000).toISOString(), credentialFingerprint: 'a2'.repeat(32) },
            { at: new Date(t0 + 3 * 60_000).toISOString(), credentialFingerprint: 'a3'.repeat(32) }
          ]
        })
        // Historical archived explicit MULTI_DEVICE_COLLISION_SUSPECTED stop BEFORE ack
        await writeJson(path.join(dir, 'resolved-stops', 'platform-stop-collision-old.json'), {
          code: MULTI_DEVICE_COLLISION_SUSPECTED_CODE,
          httpStatus: 401,
          stoppedAt: new Date(t0 + 4 * 60_000).toISOString()
        })
      }

      await seedHistory(slotDefaultDir)
      await seedHistory(slot2Dir)

      const nowBeforeAck = t0 + 20 * 60_000
      expect(
        (await inspectZhilianHealthSignals(slotDefaultDir, { now: () => nowBeforeAck }))
          .multiDeviceCollision?.code
      ).toBe(MULTI_DEVICE_COLLISION_SUSPECTED_CODE)
      expect(
        (await inspectZhilianHealthSignals(slot2Dir, { now: () => nowBeforeAck }))
          .multiDeviceCollision?.code
      ).toBe(MULTI_DEVICE_COLLISION_SUSPECTED_CODE)

      // Acknowledge ONLY default slot (slot-2 remains untouched!)
      const defaultDiag = JSON.parse(
        await fs.readFile(path.join(slotDefaultDir, 'account-diagnostics.json'), 'utf8')
      ) as Record<string, unknown>
      await writeJson(path.join(slotDefaultDir, 'account-diagnostics.json'), {
        ...defaultDiag,
        collisionAcknowledgedAt: ackIso
      })

      const nowAfterAck = t0 + 35 * 60_000
      const defaultAfterAck = await inspectZhilianHealthSignals(slotDefaultDir, {
        now: () => nowAfterAck
      })
      const slot2AfterAck = await inspectZhilianHealthSignals(slot2Dir, {
        now: () => nowAfterAck
      })
      expect(defaultAfterAck.collision401Count24h).toBe(0)
      expect(defaultAfterAck.multiDeviceCollision).toBeNull()
      // Multi-account slot isolation: slot-2 MUST still alert
      expect(slot2AfterAck.collision401Count24h).toBe(3)
      expect(slot2AfterAck.multiDeviceCollision?.code).toBe(MULTI_DEVICE_COLLISION_SUSPECTED_CODE)

      // After ack, 2 new distinct kicks are still below threshold
      const updatedKicks = [
        ...(defaultDiag.kicks401 as Array<Record<string, unknown>>),
        { at: new Date(t0 + 40 * 60_000).toISOString(), credentialFingerprint: 'b1'.repeat(32) },
        { at: new Date(t0 + 41 * 60_000).toISOString(), credentialFingerprint: 'b2'.repeat(32) }
      ]
      await writeJson(path.join(slotDefaultDir, 'account-diagnostics.json'), {
        ...defaultDiag,
        collisionAcknowledgedAt: ackIso,
        kicks401: updatedKicks
      })
      const twoNew = await inspectZhilianHealthSignals(slotDefaultDir, {
        now: () => t0 + 45 * 60_000
      })
      expect(twoNew.collision401Count24h).toBe(2)
      expect(twoNew.multiDeviceCollision).toBeNull()

      // 3rd new distinct-hash kick AFTER ack MUST re-trigger MULTI_DEVICE_COLLISION_SUSPECTED!
      updatedKicks.push({
        at: new Date(t0 + 42 * 60_000).toISOString(),
        credentialFingerprint: 'b3'.repeat(32)
      })
      await writeJson(path.join(slotDefaultDir, 'account-diagnostics.json'), {
        ...defaultDiag,
        collisionAcknowledgedAt: ackIso,
        kicks401: updatedKicks
      })
      const threeNew = await inspectZhilianHealthSignals(slotDefaultDir, {
        now: () => t0 + 45 * 60_000
      })
      expect(threeNew.collision401Count24h).toBe(3)
      expect(threeNew.multiDeviceCollision?.code).toBe(MULTI_DEVICE_COLLISION_SUSPECTED_CODE)
    })
  })

  // -------------------------------------------------------------------------
  // T-540-05: acknowledgeCollisionWarning & HTTP route (0600, 0 network, statusVersion++, 59/59 tools)
  // -------------------------------------------------------------------------
  it('T-540-05: acknowledgeCollisionWarning & HTTP route write 0600 locally with 0 network calls, clear warning, bump statusVersion, and keep 59/59 tools', async () => {
    await withTempDir(async (dir) => {
      let cliCalls = 0
      let fetchCalls = 0
      const stateRoot = path.join(dir, 'state')
      const host = createRecruitingHostPlugin({
        hrWorkspace: path.join(dir, 'wb'),
        platformStateRoot: stateRoot,
        sleep: async () => undefined,
        cliExecutor: async () => {
          cliCalls += 1
          return { exitCode: 0, stdout: '{}', stderr: '' }
        },
        fetchImpl: (async () => {
          fetchCalls += 1
          throw new Error('NO_NETWORK_ALLOWED')
        }) as unknown as typeof globalThis.fetch
      })

      try {
        // Verify zero new Bot top-level tools (59/59 redline)
        const specs = buildRecruitingDshToolSpecs(host, createFallbackDshToolsModule().ToolArgsError)
        expect(specs.length).toBe(59)
        expect(ALL_RECRUITING_TOOL_NAMES.length).toBe(59)

        // Register secondary zhilian slot-2 to verify multi-account slot isolation
        const slot2 = await host.configStore.addChannelAccountSlot('zhilian', { label: '智联副号' })
        host.coordinator.syncConfiguredAccountSlots(await host.configStore.listAllAccountSlots())

        const nowMs = Date.now()
        const seedSlotCollision = async (slotDir: string, acctId: string) => {
          await writeJson(path.join(slotDir, 'account-diagnostics.json'), {
            version: 1,
            accountHistory: {
              [acctId]: { firstSeenAt: '2026-12-20T00:00:00.000Z', lastSeenAt: '2026-12-21T00:00:00.000Z' }
            },
            kicks401: [
              { at: new Date(nowMs - 60_000).toISOString(), credentialFingerprint: 'c1'.repeat(32) },
              { at: new Date(nowMs - 40_000).toISOString(), credentialFingerprint: 'c2'.repeat(32) },
              { at: new Date(nowMs - 20_000).toISOString(), credentialFingerprint: 'c3'.repeat(32) }
            ]
          })
        }

        const defaultDir = host.coordinator.getSlotStateDir('zhilian:default')
        const slot2Dir = host.coordinator.getSlotStateDir(slot2.slotKey)
        await seedSlotCollision(defaultDir, 'zl-main')
        await seedSlotCollision(slot2Dir, 'zl-sub')

        await host.coordinator.refreshResidualLockWarnings({ platforms: ['zhilian'], force: true })
        const beforeDefault = host.coordinator.getStatus('zhilian:default')
        const beforeSlot2 = host.coordinator.getStatus(slot2.slotKey)
        expect(beforeDefault.workspaceWarning?.code).toBe(MULTI_DEVICE_COLLISION_SUSPECTED_CODE)
        expect(beforeSlot2.workspaceWarning?.code).toBe(MULTI_DEVICE_COLLISION_SUSPECTED_CODE)
        const prevVersionDefault = beforeDefault.statusVersion ?? 0

        const router = createRecruitingHttpRouter({
          configStore: host.configStore,
          coordinator: host.coordinator,
          zhiyuClient: host.zhiyuClient,
          talentPoolStore: host.talentPoolStore,
          captureBatchStore: host.captureBatchStore,
          jobPromptStore: host.jobPromptStore
        })

        // HTTP POST acknowledge-collision on default slot
        const res = await router.handleRequest({
          method: 'POST',
          path: '/api/recruiting/channels/zhilian/acknowledge-collision',
          body: { slotKey: 'zhilian:default' }
        })
        expect(res.status).toBe(200)
        const payload = res.body as {
          ok: boolean
          data: {
            acknowledged: boolean
            collisionAcknowledgedAt: string
            slotKey: string
            diagnosticsPath: string
            status: ChannelSessionStatus
          }
        }
        expect(payload.ok).toBe(true)
        expect(payload.data.acknowledged).toBe(true)
        expect(payload.data.slotKey).toBe('zhilian:default')
        expect(Number.isFinite(Date.parse(payload.data.collisionAcknowledgedAt))).toBe(true)
        expect(payload.data.status.workspaceWarning).toBeNull()
        expect(payload.data.status.statusVersion ?? 0).toBeGreaterThan(prevVersionDefault)

        // Strictly 0 external network / CLI calls
        expect(cliCalls).toBe(0)
        expect(fetchCalls).toBe(0)

        // File permission 0600 & preserved original accountHistory + kicks401
        const diagFile = path.join(defaultDir, 'account-diagnostics.json')
        const st = await fs.stat(diagFile)
        expect(st.mode & 0o777).toBe(0o600)
        const persisted = JSON.parse(await fs.readFile(diagFile, 'utf8')) as Record<string, unknown>
        expect(persisted.collisionAcknowledgedAt).toBe(payload.data.collisionAcknowledgedAt)
        expect(persisted.accountHistory).toEqual({
          'zl-main': { firstSeenAt: '2026-12-20T00:00:00.000Z', lastSeenAt: '2026-12-21T00:00:00.000Z' }
        })
        expect(Array.isArray(persisted.kicks401) && persisted.kicks401.length).toBe(3)

        // Sibling slot-2 remains alerted until explicitly acknowledged
        expect(host.coordinator.getStatus(slot2.slotKey).workspaceWarning?.code).toBe(
          MULTI_DEVICE_COLLISION_SUSPECTED_CODE
        )
        const resSlot2 = await router.handleRequest({
          method: 'POST',
          path: '/api/recruiting/channels/zhilian/acknowledge-collision',
          body: { slotKey: slot2.slotKey }
        })
        expect(resSlot2.status).toBe(200)
        expect(host.coordinator.getStatus(slot2.slotKey).workspaceWarning).toBeNull()

        // Unsupported platform without account-diagnostics.json rejects cleanly with 400
        const unsupportedRes = await router.handleRequest({
          method: 'POST',
          path: '/api/recruiting/channels/boss/acknowledge-collision',
          body: {}
        })
        expect(unsupportedRes.status).toBe(400)
        expect((unsupportedRes.body as { error?: { code?: string } }).error?.code).toBe(
          'COLLISION_ACKNOWLEDGE_UNSUPPORTED'
        )
      } finally {
        host.dispose()
      }
    })
  })

  // -------------------------------------------------------------------------
  // T-540-06: formatChannelSyncStatus text & ChannelBrowserTab acknowledge button UI regression
  // -------------------------------------------------------------------------
  it('T-540-06: formatChannelSyncStatus renders 碰撞预警 · 待核查 and ChannelBrowserTab acknowledge button clears warning with 0 webview reloads', async () => {
    const collisionStatus = makeChannelStatus('zhilian', {
      workspaceWarning: {
        code: MULTI_DEVICE_COLLISION_SUSPECTED_CODE,
        message: '近 24 小时内检测到 3 次智联 401 强制踢线',
        remediation: '请确认单机专用后消除预警。',
        canClearStop: false
      }
    })

    const display = formatChannelSyncStatus('zhilian', collisionStatus, false, null)
    expect(display.synced).toBe(false)
    expect(display.text).toBe('碰撞预警 · 待核查')
    expect(display.text).not.toContain('配置待处理')
    expect(display.title).toContain('401')

    // Interactive React 19 mount + button click regression
    class MiniHTMLIFrameElement extends MiniElement {}
    const prevGlobals = {
      IS_REACT_ACT_ENVIRONMENT: (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT,
      window: (globalThis as Record<string, unknown>).window,
      document: (globalThis as Record<string, unknown>).document,
      EventSource: (globalThis as Record<string, unknown>).EventSource,
      CustomEvent: (globalThis as Record<string, unknown>).CustomEvent,
      HTMLElement: (globalThis as Record<string, unknown>).HTMLElement,
      HTMLIFrameElement: (globalThis as Record<string, unknown>).HTMLIFrameElement,
      Element: (globalThis as Record<string, unknown>).Element,
      Node: (globalThis as Record<string, unknown>).Node,
      Document: (globalThis as Record<string, unknown>).Document,
      Event: (globalThis as Record<string, unknown>).Event
    }

    const fakeWindow: Record<string, unknown> = {
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      HTMLElement: MiniElement,
      HTMLIFrameElement: MiniHTMLIFrameElement,
      Element: MiniElement,
      Node: MiniNode,
      Document: MiniDocument,
      Event: MiniEvent,
      CustomEvent: MiniEvent,
      localStorage: {
        getItem: () => null,
        setItem: () => undefined,
        removeItem: () => undefined
      }
    }
    const fakeDoc = new MiniDocument(fakeWindow)
    fakeWindow.document = fakeDoc
    ;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true
    ;(globalThis as Record<string, unknown>).window = fakeWindow
    ;(globalThis as Record<string, unknown>).document = fakeDoc
    ;(globalThis as Record<string, unknown>).EventSource = MiniEventSource
    ;(globalThis as Record<string, unknown>).CustomEvent = MiniEvent
    ;(globalThis as Record<string, unknown>).HTMLElement = MiniElement
    ;(globalThis as Record<string, unknown>).HTMLIFrameElement = MiniHTMLIFrameElement
    ;(globalThis as Record<string, unknown>).Element = MiniElement
    ;(globalThis as Record<string, unknown>).Node = MiniNode
    ;(globalThis as Record<string, unknown>).Document = MiniDocument
    ;(globalThis as Record<string, unknown>).Event = MiniEvent

    const container = fakeDoc.createElement('div')
    fakeDoc.body.appendChild(container)
    const root: Root = createRoot(container as unknown as Element)

    restoreFns.push(() => {
      act(() => {
        root.unmount()
      })
      for (const [k, v] of Object.entries(prevGlobals)) {
        ;(globalThis as Record<string, unknown>)[k] = v
      }
    })

    const clearedStatus = makeChannelStatus('zhilian', {
      workspaceWarning: null,
      statusVersion: 2
    })
    const acknowledgeChannelCollision = vi
      .fn()
      .mockRejectedValueOnce(new Error('模拟本地写入失败'))
      .mockResolvedValueOnce({
        acknowledged: true,
        collisionAcknowledgedAt: '2026-12-21T09:30:00.000Z',
        platform: 'zhilian',
        accountId: 'default',
        slotKey: 'zhilian:default',
        diagnosticsPath: '/tmp/account-diagnostics.json',
        status: clearedStatus
      })

    const apiClient = {
      getChannels: vi.fn().mockResolvedValue({
        channels: DEFAULT_CHANNEL_REGISTRY,
        statuses: [collisionStatus]
      }),
      getChannelEventsUrl: () => '/api/recruiting/channels/events',
      syncChannelSnapshot: vi.fn().mockResolvedValue(collisionStatus),
      switchChannelMode: vi.fn().mockResolvedValue(collisionStatus),
      acknowledgeChannelCollision,
      getZhiyuAuth: vi.fn(),
      startZhiyuDeviceAuth: vi.fn(),
      pollZhiyuDeviceAuth: vi.fn(),
      logoutZhiyu: vi.fn(),
      searchZhiyuReviewers: vi.fn(),
      listRounds: vi.fn(),
      getRound: vi.fn(),
      updateCandidate: vi.fn(),
      pushZhiyuBatch: vi.fn(),
      reconcileZhiyuTransaction: vi.fn()
    } as unknown as RecruitingApiClient

    const browserBridge: DesktopBrowserBridge = {
      acquire: vi.fn().mockResolvedValue({
        lease: 'lease-zhilian-540',
        partition: 'persist:dsh-recruit-zhilian'
      }),
      readSessionSnapshot: vi.fn().mockResolvedValue({
        url: 'https://rd6.zhaopin.com/app/index',
        userAgent: 'Chrome/134',
        cookies: []
      })
    }

    await act(async () => {
      root.render(
        createElement(ChannelBrowserTab, {
          apiClient,
          browserBridge,
          singlePlatform: 'zhilian'
        })
      )
      await flushMicrotasks()
    })

    // Top pill shows 碰撞预警 · 待核查 and NEVER 配置待处理
    expect(container.textContent).toContain('碰撞预警 · 待核查')
    expect(container.textContent).not.toContain('配置待处理')

    const banner = container.querySelector('[data-testid="zhilian-multi-device-collision-banner"]')
    expect(banner).not.toBeNull()
    const ackBtn = container.querySelector('[data-testid="zhilian-acknowledge-collision-btn"]')
    expect(ackBtn).not.toBeNull()
    expect(ackBtn!.textContent).toContain('已核实单机专用，消除预警')

    const webview = container.querySelector('webview')
    const reloadBefore = webview?.reload?.mock.calls.length ?? 0

    // 1st click fails -> surfaces failure hint and keeps banner visible
    await act(async () => {
      ackBtn!.click()
      await flushMicrotasks()
    })
    expect(container.textContent).toContain('模拟本地写入失败')
    expect(container.querySelector('[data-testid="zhilian-multi-device-collision-banner"]')).not.toBeNull()

    // 2nd click succeeds -> passes slotKey, clears banner immediately, 0 webview reload
    const ackBtnRetry = container.querySelector('[data-testid="zhilian-acknowledge-collision-btn"]')
    expect(ackBtnRetry).not.toBeNull()
    await act(async () => {
      ackBtnRetry!.click()
      await flushMicrotasks()
    })
    expect(acknowledgeChannelCollision).toHaveBeenCalledTimes(2)
    expect(acknowledgeChannelCollision).toHaveBeenLastCalledWith('zhilian', {
      slotKey: 'zhilian:default'
    })
    expect(container.querySelector('[data-testid="zhilian-multi-device-collision-banner"]')).toBeNull()
    expect(container.textContent).not.toContain('碰撞预警 · 待核查')
    expect(webview?.reload?.mock.calls.length ?? 0).toBe(reloadBefore)
  })

  // -------------------------------------------------------------------------
  // T-540-07: POST_CLEAR_COOLDOWN_ACTIVE (<1s remaining) causes 0 unhandledRejection & 0 outbound whoami
  // -------------------------------------------------------------------------
  it('T-540-07: POST_CLEAR_COOLDOWN_ACTIVE with <1s remaining returns controlled results with 0 unhandledRejection and 0 whoami calls', async () => {
    const unhandledRejections: unknown[] = []
    const onUnhandledRejection = (reason: unknown) => {
      unhandledRejections.push(reason)
    }
    process.on('unhandledRejection', onUnhandledRejection)
    restoreFns.push(() => {
      process.off('unhandledRejection', onUnhandledRejection)
    })

    await withTempDir(async (dir) => {
      const stateRoot = path.join(dir, 'state')
      let whoamiCalls = 0
      let clearHoldCalls = 0
      const host = createRecruitingHostPlugin({
        hrWorkspace: path.join(dir, 'wb'),
        platformStateRoot: stateRoot,
        liepinSessionPath: path.join(stateRoot, 'liepin-operations', 'session.json'),
        platformSessionPaths: {
          liepin: path.join(stateRoot, 'liepin-operations', 'session.json'),
          boss: path.join(stateRoot, 'boss-operations', 'session.json'),
          zhilian: path.join(stateRoot, 'zhilian-operations', 'session.json'),
          '51job': path.join(stateRoot, '51job-operations', 'session.json')
        },
        postClearCooldownRangeMs: [600, 600],
        sleep: async () => undefined,
        cliExecutor: async ({ args }) => {
          if (args.includes('clear-hold')) {
            clearHoldCalls += 1
            return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: {} }), stderr: '' }
          }
          if (args.includes('whoami')) {
            whoamiCalls += 1
          }
          return {
            exitCode: 0,
            stdout: JSON.stringify({ ok: true, data: { accountName: '智联主号', accountId: 'zl-1' } }),
            stderr: ''
          }
        }
      })

      try {
        // Seed a risk-hold stop file and clear it -> arms <1s postClearCooldownUntil (~600ms)
        const zhilianDir = host.coordinator.getSlotStateDir('zhilian:default')
        await writeJson(path.join(zhilianDir, 'platform-stop.json'), {
          code: 'ZHILIAN_RISK_BLOCKED',
          reason: '触发风控验证',
          stoppedAt: new Date().toISOString()
        })
        await writeJson(path.join(zhilianDir, 'session.json'), {
          cookies: [
            { name: 'at', value: 'z-at', domain: '.zhaopin.com', path: '/' },
            { name: 'rt', value: 'z-rt', domain: '.zhaopin.com', path: '/' }
          ]
        })

        const cleared = await host.coordinator.clearPlatformStopAndVerify('zhilian')
        expect(cleared.postClearCooldownUntil).toBeTruthy()
        expect(clearHoldCalls).toBe(1)
        expect(host.coordinator.getPostClearCooldownRemainingMs('zhilian')).toBeGreaterThan(0)
        expect(host.coordinator.getPostClearCooldownRemainingMs('zhilian')).toBeLessThanOrEqual(600)

        // 1. Background probes & snapshot sync during <1s cooldown -> controlled return, 0 whoami calls
        const safeStatus = await host.coordinator.probeSlotStatusSafe('zhilian')
        expect(safeStatus.platform).toBe('zhilian')

        await host.coordinator.hydrateExistingSessionsFromDisk()
        const verified = await host.coordinator.verifyHydratedSessionsLive()
        expect(verified).toEqual([])

        const syncedDuringCooldown = await host.coordinator.syncFromBrowserSnapshot('zhilian', {
          url: 'https://rd6.zhaopin.com/app/index',
          userAgent: 'Chrome/134',
          cookies: [
            { name: 'at', value: 'z-at-2', domain: '.zhaopin.com', path: '/' },
            { name: 'rt', value: 'z-rt-2', domain: '.zhaopin.com', path: '/' }
          ]
        })
        expect(syncedDuringCooldown.postClearCooldownUntil).toBeTruthy()
        expect(whoamiCalls).toBe(0)

        // 2. Direct race simulation: beforeExecuteSlotHook throws POST_CLEAR_COOLDOWN_ACTIVE from inside
        //    runCoalescedWhoamiProbe (reproducing exact crash-2026-12-21T09-11-38-576Z-host.log stack!)
        const raceCooldownErr = Object.assign(
          new Error('风险暂停刚解除，正处于 1 秒静默冷静期，为防止解封后立即探活撞墙，请稍后再发起操作。'),
          {
            code: 'POST_CLEAR_COOLDOWN_ACTIVE',
            details: {
              postClearCooldownUntil: new Date(Date.now() + 418).toISOString(),
              remainingMs: 418
            }
          }
        )
        const throwingClient = {
          whoami: vi.fn().mockRejectedValue(raceCooldownErr)
        }
        // Clear in-memory and persisted cooldown so outer guard enters runCoalescedWhoamiProbe and hits inner throw!
        await fs
          .rm(path.join(host.coordinator.getSlotStateDir('zhilian:default'), 'post-clear-cooldown.json'), {
            force: true
          })
          .catch(() => undefined)
        ;(
          host.coordinator as unknown as {
            slotPostClearCooldownUntil: Map<string, number>
            runCoalescedWhoamiProbe: (
              slotKey: string,
              platform: PlatformId,
              client: { whoami: () => Promise<unknown> }
            ) => Promise<{ ok: boolean; errorCode?: string }>
          }
        ).slotPostClearCooldownUntil.clear()

        const raceRes = await (
          host.coordinator as unknown as {
            runCoalescedWhoamiProbe: (
              slotKey: string,
              platform: PlatformId,
              client: { whoami: () => Promise<unknown> }
            ) => Promise<{ ok: boolean; errorCode?: string }>
          }
        ).runCoalescedWhoamiProbe('zhilian:default', 'zhilian', throwingClient)
        expect(raceRes.ok).toBe(false)
        expect(raceRes.errorCode).toBe('POST_CLEAR_COOLDOWN_ACTIVE')
        // Must NOT retry POST_CLEAR_COOLDOWN_ACTIVE
        expect(throwingClient.whoami).toHaveBeenCalledTimes(1)

        // 3. Re-arm cooldown and verify direct CLI/enterAiMode protection STILL blocks with 0 outbound calls
        ;(
          host.coordinator as unknown as {
            slotPostClearCooldownUntil: Map<string, number>
          }
        ).slotPostClearCooldownUntil.set('zhilian:default', Date.now() + 500)
        await expect(host.coordinator.enterAiMode('zhilian')).rejects.toThrow(
          /POST_CLEAR_COOLDOWN_ACTIVE|静默冷静期/
        )
        await expect(host.cliRunner.channelWhoami('zhilian')).rejects.toThrow(
          /POST_CLEAR_COOLDOWN_ACTIVE|静默冷静期/
        )
        expect(whoamiCalls).toBe(0)

        // Flush timers & microtasks to confirm 0 unhandledRejection events ever fired
        await new Promise((resolve) => setTimeout(resolve, 30))
        expect(unhandledRejections).toEqual([])
      } finally {
        host.dispose()
      }
    })
  })

  // -------------------------------------------------------------------------
  // T-540-08: Dual-repo E2E interop with bundled vendor/recruiting-skills (aa1bbfa) & DSH Node v24.22.3 smoke
  // -------------------------------------------------------------------------
  it('T-540-08: bundled vendor/recruiting-skills account-state.mjs + doctor.mjs interoperate 1:1 with lock-inspector & coordinator (incl. DSH embedded Node smoke)', async () => {
    const vendorRoot = path.join(PKG_ROOT, 'vendor', 'recruiting-skills')
    const accountStatePath = path.join(
      vendorRoot,
      'packages',
      'zhilian',
      'scripts',
      'account-state.mjs'
    )
    const zhilianCliPath = path.join(
      vendorRoot,
      'packages',
      'zhilian',
      'bin',
      'recruit-zhilian.mjs'
    )
    expect(fsSync.existsSync(accountStatePath)).toBe(true)
    expect(fsSync.existsSync(zhilianCliPath)).toBe(true)

    const accountState = (await import(pathToFileURL(accountStatePath).href)) as {
      COLLISION_401_WINDOW_MS: number
      fingerprintDeviceId: (deviceId: string) => string | null
      resolveZhilianAccountIdFallback: (opts: Record<string, unknown>) => string | null
      recordZhilian401Kick: (opts: Record<string, unknown>) => Promise<{
        count24h: number
        deduplicated: boolean
        warning: { code: string; count24h: number } | null
        record: {
          at: number
          lastSeenAt: number
          repeatCount: number
          accountId: string | null
          sessionFileSha256: string | null
          deviceIdHash: string | null
        } | null
      }>
      recordZhilianAccountDeviceHistory: (opts: Record<string, unknown>) => Promise<unknown>
      acknowledgeZhilianCollisionWarning: (opts: Record<string, unknown>) => Promise<{
        acknowledged: boolean
        collisionAcknowledgedAt: string | null
        count24h: number
      }>
      inspectZhilianCollisionDiagnostics: (opts: Record<string, unknown>) => {
        kicks401In24h: number
        knownAccountIds: string[]
        warnings: Array<{ code: string }>
        collisionAcknowledgedAt?: string
      }
    }

    await withTempDir(async (dir) => {
      const stateRoot = path.join(dir, 'state')
      const workspaceDir = path.join(dir, 'wb')
      let clockMs = Date.parse('2026-12-21T10:00:00.000Z')

      const host = createRecruitingHostPlugin({
        hrWorkspace: workspaceDir,
        platformStateRoot: stateRoot,
        sleep: async () => undefined,
        cliExecutor: async () => ({ exitCode: 0, stdout: '{}', stderr: '' })
      })
      ;(host.coordinator as unknown as { now: () => number }).now = () => clockMs

      try {
        const slotDir = host.coordinator.getSlotStateDir('zhilian:default')
        const sessionFile = path.join(slotDir, 'session.json')
        await writeJson(sessionFile, { cookies: [{ name: 'at', value: 'broken-session-1' }] })
        const sha1 = await sha256File(sessionFile)
        const deviceId = 'device-mac-hr-01'
        const expectedDevHash = accountState.fingerprintDeviceId(deviceId)
        expect(expectedDevHash).toMatch(/^[0-9a-f]{16}$/)

        // Seed identity-ttl.json so resolveZhilianAccountIdFallback recovers accountId when CLI omits it
        await writeJson(path.join(slotDir, 'identity-ttl.json'), {
          accountId: '99887766',
          sessionFileSha256: sha1,
          verifiedAt: clockMs - 30_000
        })
        expect(
          accountState.resolveZhilianAccountIdFallback({
            root: slotDir,
            sessionFileSha256: sha1,
            nowMs: clockMs
          })
        ).toBe('99887766')

        // 1. Same broken sessionFileSha256 hitting 401 4 times -> deduped to count=1 in BOTH repos
        for (let i = 0; i < 4; i += 1) {
          clockMs += 10_000
          const r = await accountState.recordZhilian401Kick({
            root: slotDir,
            endpoint: 'resume/detail',
            sessionFile,
            deviceId,
            nowMs: clockMs
          })
          expect(r.count24h).toBe(1)
          expect(r.deduplicated).toBe(i > 0)
          expect(r.warning).toBeNull()
          expect(r.record?.repeatCount).toBe(i + 1)
          expect(r.record?.accountId).toBe('99887766')
          expect(r.record?.sessionFileSha256).toBe(sha1)
          expect(r.record?.deviceIdHash).toBe(expectedDevHash)
        }
        const dshDedup = await inspectZhilianHealthSignals(slotDir, { now: () => clockMs })
        expect(dshDedup.collision401Count24h).toBe(1)
        expect(dshDedup.multiDeviceCollision).toBeNull()

        // 2. Two more distinct session hashes -> count=3 triggers MULTI_DEVICE_COLLISION_SUSPECTED in BOTH repos
        await writeJson(sessionFile, { cookies: [{ name: 'at', value: 'broken-session-2' }] })
        clockMs += 10_000
        const r2 = await accountState.recordZhilian401Kick({
          root: slotDir,
          endpoint: 'search',
          sessionFile,
          deviceId,
          nowMs: clockMs
        })
        expect(r2.count24h).toBe(2)

        await writeJson(sessionFile, { cookies: [{ name: 'at', value: 'broken-session-3' }] })
        clockMs += 10_000
        const r3 = await accountState.recordZhilian401Kick({
          root: slotDir,
          endpoint: 'whoami',
          sessionFile,
          deviceId,
          nowMs: clockMs
        })
        expect(r3.count24h).toBe(3)
        expect(r3.warning?.code).toBe(MULTI_DEVICE_COLLISION_SUSPECTED_CODE)

        await host.coordinator.refreshResidualLockWarnings({ platforms: ['zhilian'], force: true })
        expect(host.coordinator.getStatus('zhilian:default').workspaceWarning?.code).toBe(
          MULTI_DEVICE_COLLISION_SUSPECTED_CODE
        )

        // 3. Bidirectional ack Direction A: DSH coordinator.acknowledgeCollisionWarning -> Track B & doctor
        clockMs += 60_000
        const dshAck = await host.coordinator.acknowledgeCollisionWarning('zhilian')
        expect(dshAck.acknowledged).toBe(true)
        expect(dshAck.status.workspaceWarning).toBeNull()

        const rsDiagAfterDshAck = accountState.inspectZhilianCollisionDiagnostics({
          root: slotDir,
          nowMs: clockMs
        })
        expect(rsDiagAfterDshAck.kicks401In24h).toBe(0)
        expect(
          rsDiagAfterDshAck.warnings.some((w) => w.code === MULTI_DEVICE_COLLISION_SUSPECTED_CODE)
        ).toBe(false)
        expect(rsDiagAfterDshAck.collisionAcknowledgedAt).toBe(dshAck.collisionAcknowledgedAt)

        // P1-5 contract (aa1bbfa): Re-hitting an old session hash AFTER collisionAcknowledgedAt MUST NOT
        // silently fold into pre-ack entries -> counts as a fresh post-ack kick (1 in BOTH repos)!
        clockMs += 15_000
        const repeatOld = await accountState.recordZhilian401Kick({
          root: slotDir,
          endpoint: 'whoami',
          sessionFileSha256: sha1,
          deviceId,
          nowMs: clockMs
        })
        expect(repeatOld.deduplicated).toBe(false)
        expect(repeatOld.count24h).toBe(1)
        await accountState.recordZhilianAccountDeviceHistory({
          root: slotDir,
          accountId: '99887766',
          deviceId,
          verifiedOnline: false,
          nowMs: clockMs
        })
        const dshAfterRepeatOld = await inspectZhilianHealthSignals(slotDir, {
          now: () => clockMs
        })
        expect(dshAfterRepeatOld.collision401Count24h).toBe(1)
        expect(dshAfterRepeatOld.multiDeviceCollision).toBeNull()

        // Re-acknowledge after the post-ack test kick so doctor surfaces 0 active kicks + collisionAcknowledgedAt
        clockMs += 5_000
        const dshAck2 = await host.coordinator.acknowledgeCollisionWarning('zhilian')
        expect(dshAck2.acknowledged).toBe(true)

        // Track B `doctor` CLI surfaces data.diagnostics.collisionAcknowledgedAt
        await fs.mkdir(workspaceDir, { recursive: true })
        const doctorProc = spawnSync(
          process.execPath,
          [zhilianCliPath, 'doctor', '--workspace', workspaceDir],
          {
            env: { ...process.env, RECRUITING_STATE_ROOT: slotDir },
            encoding: 'utf8',
            timeout: 15_000
          }
        )
        const doctorOut = JSON.parse((doctorProc.stdout || '').trim()) as {
          data?: { diagnostics?: { kicks401In24h?: number; collisionAcknowledgedAt?: string } }
        }
        expect(doctorOut.data?.diagnostics?.kicks401In24h).toBe(0)
        expect(doctorOut.data?.diagnostics?.collisionAcknowledgedAt).toBe(
          dshAck2.collisionAcknowledgedAt
        )

        // 4. Bidirectional ack Direction B: 3 fresh distinct hashes -> re-alert -> Track B ack clears DSH
        for (const tag of ['fresh-4', 'fresh-5', 'fresh-6']) {
          clockMs += 10_000
          await writeJson(sessionFile, { cookies: [{ name: 'at', value: tag }] })
          await accountState.recordZhilian401Kick({
            root: slotDir,
            endpoint: 'search',
            sessionFile,
            deviceId,
            nowMs: clockMs
          })
        }
        const dshReAlert = await inspectZhilianHealthSignals(slotDir, { now: () => clockMs })
        expect(dshReAlert.collision401Count24h).toBe(3)
        expect(dshReAlert.multiDeviceCollision?.code).toBe(MULTI_DEVICE_COLLISION_SUSPECTED_CODE)

        clockMs += 30_000
        const rsAck = await accountState.acknowledgeZhilianCollisionWarning({
          root: slotDir,
          nowMs: clockMs
        })
        expect(rsAck.acknowledged).toBe(true)
        expect(rsAck.count24h).toBe(0)

        const dshAfterRsAck = await inspectZhilianHealthSignals(slotDir, { now: () => clockMs })
        expect(dshAfterRsAck.collision401Count24h).toBe(0)
        expect(dshAfterRsAck.multiDeviceCollision).toBeNull()

        // Numeric ms collisionAcknowledgedAt compatibility
        const rawDiagDoc = JSON.parse(
          await fs.readFile(path.join(slotDir, 'account-diagnostics.json'), 'utf8')
        ) as Record<string, unknown>
        await writeJson(path.join(slotDir, 'account-diagnostics.json'), {
          ...rawDiagDoc,
          collisionAcknowledgedAt: clockMs
        })
        const dshAfterNumericAck = await inspectZhilianHealthSignals(slotDir, {
          now: () => clockMs + 5_000
        })
        expect(dshAfterNumericAck.collision401Count24h).toBe(0)
        expect(dshAfterNumericAck.multiDeviceCollision).toBeNull()

        // 5. DSH embedded Node (v24.22.3 when present) 4-platform & account-state.mjs smoke check
        const dshNodeCandidates = [
          '/Applications/DeepSeek Harness.app/Contents/Resources/runtime/primary-runtime/dependencies/node/bin/node',
          path.join(
            process.env.DSH_VITEST_ORIGINAL_HOME || os.homedir(),
            '.dsh',
            'dsh-runtimes',
            'dsh-primary-runtime',
            'dependencies',
            'node',
            'bin',
            'node'
          )
        ]
        const smokeNodeBin = dshNodeCandidates.find((p) => fsSync.existsSync(p)) ?? process.execPath
        for (const p of ['liepin', 'boss', 'zhilian', '51job'] as const) {
          const entry = path.join(vendorRoot, 'packages', p, 'bin', `recruit-${p}.mjs`)
          const helpOut = execFileSync(smokeNodeBin, [entry, '--help'], {
            cwd: vendorRoot,
            encoding: 'utf8',
            timeout: 15_000
          })
          expect(helpOut.length).toBeGreaterThan(20)
        }
        const smokeInteropOut = execFileSync(
          smokeNodeBin,
          [
            '--input-type=module',
            '-e',
            `import { pathToFileURL } from 'node:url';
             const m = await import(pathToFileURL(process.env.SMOKE_ACCT_STATE).href);
             const r = await m.acknowledgeZhilianCollisionWarning({ root: process.env.SMOKE_SLOT_DIR, nowMs: ${clockMs + 10_000} });
             console.log(JSON.stringify({ nodeVersion: process.version, acknowledged: r.acknowledged, count24h: r.count24h }));`
          ],
          {
            env: {
              ...process.env,
              SMOKE_ACCT_STATE: accountStatePath,
              SMOKE_SLOT_DIR: slotDir
            },
            encoding: 'utf8',
            timeout: 15_000
          }
        )
        const smokeParsed = JSON.parse(smokeInteropOut.trim()) as {
          nodeVersion: string
          acknowledged: boolean
          count24h: number
        }
        expect(smokeParsed.acknowledged).toBe(true)
        expect(smokeParsed.count24h).toBe(0)
        expect(smokeParsed.nodeVersion.startsWith('v24.')).toBe(true)
      } finally {
        host.dispose()
      }
    })
  })

  // -------------------------------------------------------------------------
  // T-540-09 (P0-1, P0-2, P1-5, P1-8): Stable credentialFingerprint / eventId union-merge,
  // archive observedAt preservation, clock skew rejection, & post-verified multi-kick counting
  // -------------------------------------------------------------------------
  it('T-540-09: P0-1/P0-2/P1-5/P1-8 stable credentialFingerprint dedup, archive observedAt/eventId union-merge, and clock-skew protection', async () => {
    await withTempDir(async (dir) => {
      const stateRoot = path.join(dir, 'state')
      const slotDir = path.join(stateRoot, 'zhilian-operations')
      const sessionPath = path.join(slotDir, 'session.json')
      const baseMs = Date.parse('2026-12-21T10:00:00.000Z')

      // 1. P0-1: Write the EXACT SAME Zhilian cookies 3 times via writeZhilianSessionAtomically
      //    so `updatedAt` & `sessionFileSha256` change 3 times, while stable `credentialFingerprint` is identical!
      const sameCookies = [
        { name: 'at', value: 'same-at-token-540', domain: '.zhaopin.com', path: '/' },
        { name: 'rt', value: 'same-rt-token-540', domain: '.zhaopin.com', path: '/' },
        { name: 'x-zp-device-id', value: 'dev-same-540', domain: '.zhaopin.com', path: '/' }
      ]
      const writes = []
      for (let i = 0; i < 3; i += 1) {
        writes.push(
          await writeZhilianSessionAtomically({
            filePath: sessionPath,
            cookies: sameCookies,
            userAgent: 'Chrome/134',
            nowMs: baseMs + i * 5_000
          })
        )
      }
      // Prove 3 distinct file sha256s were produced solely from updatedAt churn
      expect(new Set(writes.map((w) => w.sha256)).size).toBe(3)
      const stableCredentialFp = createHash('sha256')
        .update('at=same-at-token-540|rt=same-rt-token-540')
        .digest('hex')

      await writeJson(path.join(slotDir, 'account-diagnostics.json'), {
        version: 1,
        kicks401: writes.map((w, idx) => ({
          at: baseMs + idx * 5_000,
          credentialFingerprint: stableCredentialFp,
          sessionFileSha256: w.sha256
        }))
      })
      const sameCredHealth = await inspectZhilianHealthSignals(slotDir, {
        now: () => baseMs + 60_000
      })
      expect(sameCredHealth.collision401Count24h).toBe(1)
      expect(sameCredHealth.multiDeviceCollision).toBeNull()

      // 2. P0-2: Archive 3 stops sharing the SAME eventId alongside 1 diagnostics kick -> MUST count 1!
      const sharedEventId = 'ev-single-outage-540'
      await writeJson(path.join(slotDir, 'account-diagnostics.json'), {
        version: 1,
        kicks401: [
          {
            at: baseMs + 1_000,
            eventId: sharedEventId,
            credentialFingerprint: stableCredentialFp,
            sessionFileSha256: writes[0].sha256
          }
        ]
      })
      for (let i = 0; i < 3; i += 1) {
        await writeJson(path.join(slotDir, 'platform-stop.json'), {
          code: 'ZHILIAN_SESSION_INVALID',
          httpStatus: 401,
          observedAt: new Date(baseMs + 1_000 + i * 1_000).toISOString(),
          eventId: sharedEventId,
          credentialFingerprint: stableCredentialFp,
          sessionFileSha256: writes[i].sha256
        })
        const arch = await archivePlatformStopFile('zhilian', {
          archivedBy: 'auto-relogin-sync',
          reason: 'test-archive-preserve',
          stateRootOverride: stateRoot
        })
        expect(arch.archived).toBe(true)
        expect(arch.archivedPath).toBeTruthy()
        const archivedDoc = JSON.parse(await fs.readFile(arch.archivedPath!, 'utf8')) as Record<
          string,
          unknown
        >
        expect(archivedDoc.eventId).toBe(sharedEventId)
        expect(archivedDoc.credentialFingerprint).toBe(stableCredentialFp)
        expect(archivedDoc.observedAt).toBe(new Date(baseMs + 1_000 + i * 1_000).toISOString())
        expect(typeof archivedDoc.archivedAt).toBe('string')
      }
      const singleEventHealth = await inspectZhilianHealthSignals(slotDir, {
        now: () => baseMs + 60_000
      })
      expect(singleEventHealth.collision401Count24h).toBe(1)
      expect(singleEventHealth.multiDeviceCollision).toBeNull()

      // 3. P0-2 Complementary union-merge: diagnostics A,B + resolved-stop C -> strictly 3 (NOT Math.max(2,1)=2!)
      await fs.rm(path.join(slotDir, 'resolved-stops'), { recursive: true, force: true })
      await writeJson(path.join(slotDir, 'account-diagnostics.json'), {
        version: 1,
        kicks401: [
          { at: baseMs + 1_000, eventId: 'ev-A', credentialFingerprint: 'a1'.repeat(32) },
          { at: baseMs + 2_000, eventId: 'ev-B', credentialFingerprint: 'b2'.repeat(32) }
        ]
      })
      await writeJson(path.join(slotDir, 'resolved-stops', 'stop-C.json'), {
        code: 'ZHILIAN_SESSION_INVALID',
        httpStatus: 401,
        observedAt: new Date(baseMs + 3_000).toISOString(),
        eventId: 'ev-C',
        credentialFingerprint: 'c3'.repeat(32)
      })
      const complementary = await inspectZhilianHealthSignals(slotDir, {
        now: () => baseMs + 60_000
      })
      expect(complementary.collision401Count24h).toBe(3)
      expect(complementary.multiDeviceCollision?.code).toBe(MULTI_DEVICE_COLLISION_SUSPECTED_CODE)

      // 4. P1-8: Old stop with observedAt < ack, archived AFTER ack (archivedAt > ack & file mtime > ack)
      //    MUST NOT re-trigger warning (not even explicit MULTI_DEVICE_COLLISION_SUSPECTED)!
      const ackMs = baseMs + 120_000
      await writeJson(path.join(slotDir, 'account-diagnostics.json'), {
        version: 1,
        collisionAcknowledgedAt: new Date(ackMs).toISOString(),
        kicks401: []
      })
      await fs.rm(path.join(slotDir, 'resolved-stops'), { recursive: true, force: true })
      await writeJson(path.join(slotDir, 'resolved-stops', 'old-archived-after-ack.json'), {
        code: MULTI_DEVICE_COLLISION_SUSPECTED_CODE,
        httpStatus: 401,
        observedAt: new Date(ackMs - 60_000).toISOString(),
        archivedAt: new Date(ackMs + 30_000).toISOString()
      })
      const postAckOldArchive = await inspectZhilianHealthSignals(slotDir, {
        now: () => ackMs + 60_000
      })
      expect(postAckOldArchive.collision401Count24h).toBe(0)
      expect(postAckOldArchive.multiDeviceCollision).toBeNull()

      // 5. P1-8 Clock skew protection: abnormal future collisionAcknowledgedAt (+24h) is ignored,
      //    and abnormal future kick (+10m > 5m skew) is ignored.
      const checkNow = ackMs + 120_000
      await fs.rm(path.join(slotDir, 'resolved-stops'), { recursive: true, force: true })
      await writeJson(path.join(slotDir, 'account-diagnostics.json'), {
        version: 1,
        collisionAcknowledgedAt: new Date(checkNow + 24 * 60 * 60_000).toISOString(),
        kicks401: [
          { at: checkNow - 30_000, eventId: 'ev-real-1', credentialFingerprint: 'd1'.repeat(32) },
          { at: checkNow - 20_000, eventId: 'ev-real-2', credentialFingerprint: 'd2'.repeat(32) },
          { at: checkNow - 10_000, eventId: 'ev-real-3', credentialFingerprint: 'd3'.repeat(32) },
          { at: checkNow + 10 * 60_000, eventId: 'ev-future-invalid', credentialFingerprint: 'd4'.repeat(32) }
        ]
      })
      const skewChecked = await inspectZhilianHealthSignals(slotDir, { now: () => checkNow })
      expect(skewChecked.collision401Count24h).toBe(3)
      expect(skewChecked.multiDeviceCollision?.code).toBe(MULTI_DEVICE_COLLISION_SUSPECTED_CODE)

      // 6. P1-5: 3 distinct eventIds sharing the SAME credentialFingerprint (real multi-device kicks
      //    separated by verified online sessions) are NEVER collapsed -> strictly counts 3!
      await writeJson(path.join(slotDir, 'account-diagnostics.json'), {
        version: 1,
        lastVerifiedOnlineAt: new Date(checkNow - 15_000).toISOString(),
        kicks401: [
          { at: checkNow - 40_000, eventId: 'ev-sep-1', credentialFingerprint: stableCredentialFp },
          { at: checkNow - 25_000, eventId: 'ev-sep-2', credentialFingerprint: stableCredentialFp },
          { at: checkNow - 5_000, eventId: 'ev-sep-3', credentialFingerprint: stableCredentialFp }
        ]
      })
      const multiDistinctEvents = await inspectZhilianHealthSignals(slotDir, {
        now: () => checkNow
      })
      expect(multiDistinctEvents.collision401Count24h).toBe(3)
      expect(multiDistinctEvents.multiDeviceCollision?.code).toBe(
        MULTI_DEVICE_COLLISION_SUSPECTED_CODE
      )
    })
  })

  // -------------------------------------------------------------------------
  // T-540-10 (P0-3 & P2 telemetry): Queued probes behind clear-hold / fallback clear-stop,
  // with/without snapshot, host restart persistence, and remainingMs vs elapsedMs telemetry
  // -------------------------------------------------------------------------
  it('T-540-10: P0-3 queued verifyHydratedSessionsLive behind clear-hold/clear-stop and host restart invoke 0 CLI whoami calls', async () => {
    await withTempDir(async (dir) => {
      const stateRoot = path.join(dir, 'state')
      const workspaceDir = path.join(dir, 'wb')
      const zlSessionPath = path.join(stateRoot, 'zhilian-operations', 'session.json')
      const zlStopPath = path.join(stateRoot, 'zhilian-operations', 'platform-stop.json')
      let clockMs = Date.parse('2026-12-21T11:00:00.000Z')
      const unhandledRejections: unknown[] = []
      const onUnhandled = (reason: unknown) => unhandledRejections.push(reason)
      process.on('unhandledRejection', onUnhandled)

      try {
        await writeZhilianSessionAtomically({
          filePath: zlSessionPath,
          cookies: [
            { name: 'at', value: 'z-at-p03', domain: '.zhaopin.com', path: '/' },
            { name: 'rt', value: 'z-rt-p03', domain: '.zhaopin.com', path: '/' }
          ],
          userAgent: 'Chrome/134',
          nowMs: clockMs
        })

        // Sub-case A + B: fallback clear-hold -> clear-stop with deferred gate while verifyHydratedSessionsLive queues behind it!
        let whoamiExecCalls = 0
        let clearHoldExecCalls = 0
        let clearStopExecCalls = 0
        let releaseClearHold!: () => void
        const clearHoldStarted = new Promise<void>((resolve) => {
          void resolve
        })
        let markClearHoldStarted!: () => void
        const clearHoldStartedP = new Promise<void>((resolve) => {
          markClearHoldStarted = resolve
        })
        void clearHoldStarted
        const clearHoldGate = new Promise<void>((resolve) => {
          releaseClearHold = resolve
        })

        await writeJson(zlStopPath, {
          code: 'ZHILIAN_RISK_BLOCKED',
          signal: '100715',
          observedAt: new Date(clockMs - 5_000).toISOString()
        })

        const host1 = createRecruitingHostPlugin({
          hrWorkspace: workspaceDir,
          platformStateRoot: stateRoot,
          platformSessionPaths: {
            zhilian: zlSessionPath,
            boss: path.join(stateRoot, 'boss-operations', 'session.json'),
            liepin: path.join(stateRoot, 'liepin-operations', 'session.json'),
            '51job': path.join(stateRoot, '51job-operations', 'session.json')
          },
          now: () => clockMs,
          postClearCooldownRangeMs: [20_000, 20_000],
          sleep: async () => undefined,
          cliExecutor: async ({ args }) => {
            if (args.includes('clear-hold')) {
              clearHoldExecCalls += 1
              markClearHoldStarted()
              await clearHoldGate
              return {
                exitCode: 2,
                stdout: '',
                stderr: 'unknown subcommand: clear-hold'
              }
            }
            if (args.includes('clear-stop')) {
              clearStopExecCalls += 1
              return {
                exitCode: 0,
                stdout: JSON.stringify({
                  ok: true,
                  data: { cleared: true, postClearCooldownUntil: new Date(clockMs + 20_000).toISOString() }
                }),
                stderr: ''
              }
            }
            if (args.includes('whoami')) {
              whoamiExecCalls += 1
              return {
                exitCode: 0,
                stdout: JSON.stringify({ ok: true, data: { accountId: 'zl-1', accountName: 'HR' } }),
                stderr: ''
              }
            }
            return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: {} }), stderr: '' }
          }
        })

        try {
          // Hydrate disk session, then clear risk stop while concurrently queueing verifyHydratedSessionsLive + direct whoami
          await host1.coordinator.hydrateExistingSessionsFromDisk()
          // Simulate a human_gui hydrated slot entering verifyHydratedSessionsLive right as clear-hold starts
          const clearPromise = host1.coordinator.clearPlatformStopAndVerify('zhilian')
          await clearHoldStartedP

          // Queue verifyHydratedSessionsLive AND direct channelWhoami while clear-hold is mid-flight!
          const queuedVerifyPromise = host1.coordinator.verifyHydratedSessionsLive()
          const queuedDirectWhoami = host1.cliRunner.channelWhoami('zhilian').catch((err) => err)

          releaseClearHold()
          const [cleared, verified, directErr] = await Promise.all([
            clearPromise,
            queuedVerifyPromise,
            queuedDirectWhoami
          ])
          expect(clearHoldExecCalls).toBe(1)
          expect(clearStopExecCalls).toBe(1)
          expect(cleared.postClearCooldownUntil).toBeTruthy()
          expect(verified).toEqual([])
          expect(directErr).toBeInstanceOf(Error)
          expect(String((directErr as Error).message)).toMatch(/POST_CLEAR_COOLDOWN_ACTIVE|静默冷静期/)
          // CRITICAL P0-3 INVARIANT: ZERO whoami CLI calls during clear-hold -> clear-stop -> cooldown!
          expect(whoamiExecCalls).toBe(0)

          // Verify post-clear-cooldown.json was persisted with 0600 mode
          const cooldownFile = path.join(stateRoot, 'zhilian-operations', 'post-clear-cooldown.json')
          const cdStat = await fs.stat(cooldownFile)
          expect(cdStat.mode & 0o777).toBe(0o600)

          // Verify P2 telemetry: remainingMs / postClearCooldownMs populated, elapsedMs === 0 (NOT remaining!)
          const probeCooldownRes = await (
            host1.coordinator as unknown as {
              runCoalescedWhoamiProbe: (
                slotKey: string,
                platform: PlatformId,
                client: { whoami: () => Promise<unknown> }
              ) => Promise<{
                ok: boolean
                errorCode?: string
                errorMeta?: { elapsedMs?: number; remainingMs?: number; postClearCooldownMs?: number }
              }>
            }
          ).runCoalescedWhoamiProbe('zhilian:default', 'zhilian', {
            whoami: vi.fn()
          })
          expect(probeCooldownRes.ok).toBe(false)
          expect(probeCooldownRes.errorCode).toBe('POST_CLEAR_COOLDOWN_ACTIVE')
          expect(probeCooldownRes.errorMeta?.elapsedMs).toBe(0)
          expect(probeCooldownRes.errorMeta?.remainingMs).toBe(20_000)
          expect(probeCooldownRes.errorMeta?.postClearCooldownMs).toBe(20_000)
        } finally {
          host1.dispose()
        }

        // Sub-case C (Process restart / Host reconstruction): new plugin on same stateRoot MUST restore
        // cooldown from disk BEFORE verifyHydratedSessionsLive runs -> 0 CLI calls!
        clockMs += 5_000 // 15_000ms still remaining!
        let restartWhoamiCalls = 0
        const host2 = createRecruitingHostPlugin({
          hrWorkspace: workspaceDir,
          platformStateRoot: stateRoot,
          platformSessionPaths: {
            zhilian: zlSessionPath,
            boss: path.join(stateRoot, 'boss-operations', 'session.json'),
            liepin: path.join(stateRoot, 'liepin-operations', 'session.json'),
            '51job': path.join(stateRoot, '51job-operations', 'session.json')
          },
          now: () => clockMs,
          postClearCooldownRangeMs: [20_000, 20_000],
          sleep: async () => undefined,
          cliExecutor: async ({ args }) => {
            if (args.includes('whoami')) restartWhoamiCalls += 1
            return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: {} }), stderr: '' }
          }
        })
        try {
          expect(host2.coordinator.getPostClearCooldownRemainingMs('zhilian')).toBe(15_000)
          expect(host2.coordinator.getStatus('zhilian').postClearCooldownUntil).toBeTruthy()
          await host2.coordinator.hydrateExistingSessionsFromDisk()
          const verifiedAfterRestart = await host2.coordinator.verifyHydratedSessionsLive()
          expect(verifiedAfterRestart).toEqual([])
          expect(restartWhoamiCalls).toBe(0)

          // Sub-case D (with-snapshot clear + queued probe): advance clock past cooldown, seed risk stop,
          // run clearPlatformStopAndVerify WITH snapshot while verifyHydratedSessionsLive queues behind -> 0 CLI!
          clockMs += 25_000
          expect(host2.coordinator.getPostClearCooldownRemainingMs('zhilian')).toBe(0)
          await writeJson(zlStopPath, {
            code: 'ZHILIAN_RISK_BLOCKED',
            signal: '100715',
            observedAt: new Date(clockMs - 1_000).toISOString()
          })
          const [clearedWithSnap, queuedDuringSnap] = await Promise.all([
            host2.coordinator.clearPlatformStopAndVerify('zhilian', {
              snapshot: {
                url: 'https://rd6.zhaopin.com/app/index',
                userAgent: 'Chrome/134',
                cookies: [
                  { name: 'at', value: 'z-at-snap', domain: '.zhaopin.com', path: '/' },
                  { name: 'rt', value: 'z-rt-snap', domain: '.zhaopin.com', path: '/' }
                ]
              }
            }),
            host2.coordinator.verifyHydratedSessionsLive()
          ])
          expect(clearedWithSnap.postClearCooldownUntil).toBeTruthy()
          expect(queuedDuringSnap).toEqual([])
          expect(restartWhoamiCalls).toBe(0)
        } finally {
          host2.dispose()
        }

        await new Promise((resolve) => setTimeout(resolve, 20))
        expect(unhandledRejections).toEqual([])
      } finally {
        process.off('unhandledRejection', onUnhandled)
      }
    })
  })

  // -------------------------------------------------------------------------
  // T-540-11 (P0-4): Cooldown background sync across ALL 4 platforms (incl. 51job)
  // triggers ZERO CLI calls AND ZERO network fetch calls while preserving verified 51job tokens
  // -------------------------------------------------------------------------
  it('T-540-11: P0-4 post-clear cooldown snapshot sync triggers 0 CLI and 0 fetch across all 4 platforms including 51job', async () => {
    await withTempDir(async (dir) => {
      const stateRoot = path.join(dir, 'state')
      const workspaceDir = path.join(dir, 'wb')
      const clockMs = Date.parse('2026-12-21T12:00:00.000Z')
      let cliWhoamiCalls = 0
      let fetchCalls = 0

      // Pre-seed a verified 51job session file on disk
      const job51SessionPath = path.join(stateRoot, '51job-operations', 'session.json')
      const verified51jobSession = {
        schemaVersion: 1,
        platform: '51job',
        source: 'dsh-browser-oneway-sync',
        updatedAt: new Date(clockMs - 60_000).toISOString(),
        verifiedAt: new Date(clockMs - 60_000).toISOString(),
        userAgent: 'Chrome/134',
        cookies: [{ name: 'FormalT', value: 'token-51-old', domain: '.51job.com', path: '/' }],
        ehireToken: 'verified-ehire-token-keep',
        jwtToken: 'verified-jwt-token-keep',
        hruid: 'hr-51-1',
        ctmid: 'ctm-51-1'
      }
      await writeJson(job51SessionPath, verified51jobSession)

      // Seed risk stops for all 4 platforms
      for (const p of ['51job', 'zhilian', 'boss', 'liepin'] as const) {
        await writeJson(path.join(stateRoot, `${p}-operations`, 'platform-stop.json'), {
          code: `${p.toUpperCase()}_RISK_BLOCKED`,
          observedAt: new Date(clockMs - 10_000).toISOString()
        })
      }

      const host = createRecruitingHostPlugin({
        hrWorkspace: workspaceDir,
        platformStateRoot: stateRoot,
        platformSessionPaths: {
          '51job': job51SessionPath,
          zhilian: path.join(stateRoot, 'zhilian-operations', 'session.json'),
          boss: path.join(stateRoot, 'boss-operations', 'session.json'),
          liepin: path.join(stateRoot, 'liepin-operations', 'session.json')
        },
        now: () => clockMs,
        postClearCooldownRangeMs: [20_000, 20_000],
        sleep: async () => undefined,
        // Intentionally leave skip51jobTokenExchange = false (default production behavior!)
        skip51jobTokenExchange: false,
        fetchImpl: (async () => {
          fetchCalls += 1
          throw new Error('NO_NETWORK_FETCH_ALLOWED_DURING_COOLDOWN')
        }) as unknown as typeof globalThis.fetch,
        cliExecutor: async ({ args }) => {
          if (args.includes('clear-hold') || args.includes('clear-stop')) {
            return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: { cleared: true } }), stderr: '' }
          }
          cliWhoamiCalls += 1
          return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: {} }), stderr: '' }
        }
      })

      try {
        const snapshots = {
          '51job': {
            url: 'https://ehire.51job.com/MainIndex.aspx',
            userAgent: 'Chrome/134',
            cookies: [{ name: 'FormalT', value: 'token-51-new', domain: '.51job.com', path: '/' }]
          },
          zhilian: {
            url: 'https://rd6.zhaopin.com/app/index',
            userAgent: 'Chrome/134',
            cookies: [
              { name: 'at', value: 'z-at', domain: '.zhaopin.com', path: '/' },
              { name: 'rt', value: 'z-rt', domain: '.zhaopin.com', path: '/' }
            ]
          },
          boss: {
            url: 'https://www.zhipin.com/web/chat/index',
            userAgent: 'Chrome/134',
            cookies: [
              { name: 'wt2', value: 'boss-wt2', domain: '.zhipin.com', path: '/' },
              { name: 'zp_at', value: 'boss-at', domain: '.zhipin.com', path: '/' }
            ]
          },
          liepin: {
            url: 'https://lpt.liepin.com/index',
            userAgent: 'Chrome/134',
            cookies: [
              { name: 'UniqueKey', value: 'lp-uid', domain: '.liepin.com', path: '/' },
              { name: 'lt_auth', value: 'lp-auth', domain: '.liepin.com', path: '/' },
              { name: 'AccessToken', value: 'lp-acc', domain: '.liepin.com', path: '/' },
              { name: 'XSRF-TOKEN', value: 'lp-xsrf', domain: '.liepin.com', path: '/', httpOnly: false }
            ]
          }
        } as const

        for (const p of ['51job', 'zhilian', 'boss', 'liepin'] as const) {
          const cleared = await host.coordinator.clearPlatformStopAndVerify(p, {
            snapshot: snapshots[p]
          })
          expect(cleared.postClearCooldownUntil).toBeTruthy()
          expect(host.coordinator.getPostClearCooldownRemainingMs(p)).toBe(20_000)

          // Background snapshot sync during cooldown MUST make 0 CLI and 0 fetch calls
          const synced = await host.coordinator.syncFromBrowserSnapshot(p, snapshots[p], undefined, {
            background: true
          })
          expect(synced.postClearCooldownUntil).toBeTruthy()
        }

        expect(cliWhoamiCalls).toBe(0)
        expect(fetchCalls).toBe(0)

        // Existing verified 51job session file on disk MUST remain preserved intact
        const persisted51 = JSON.parse(await fs.readFile(job51SessionPath, 'utf8')) as Record<
          string,
          unknown
        >
        expect(persisted51.ehireToken).toBe('verified-ehire-token-keep')
        expect(persisted51.jwtToken).toBe('verified-jwt-token-keep')
      } finally {
        host.dispose()
      }
    })
  })

  // -------------------------------------------------------------------------
  // T-540-12 (P1-6): Cross-process diagnostics lock prevents lost updates & corrupt JSON is NEVER wiped
  // -------------------------------------------------------------------------
  it('T-540-12: P1-6 cross-process account-diagnostics.lock prevents clobbering and corrupt diagnostics JSON returns 409 without wiping original bytes', async () => {
    await withTempDir(async (dir) => {
      const stateRoot = path.join(dir, 'state')
      const clockMs = Date.now()
      const host = createRecruitingHostPlugin({
        hrWorkspace: path.join(dir, 'wb'),
        platformStateRoot: stateRoot,
        now: () => clockMs,
        sleep: async () => undefined,
        cliExecutor: async () => ({ exitCode: 0, stdout: '{}', stderr: '' })
      })

      try {
        const slotDir = host.coordinator.getSlotStateDir('zhilian:default')
        const diagPath = path.join(slotDir, 'account-diagnostics.json')
        const lockPath = path.join(slotDir, 'account-diagnostics.lock')

        // 1. Hold cross-process lock with live PID; external writer updates diagnostics before releasing lock
        await writeJson(diagPath, {
          version: 1,
          kicks401: [{ at: clockMs - 60_000, eventId: 'ev-initial' }],
          accountHistory: {
            acc1: {
              firstSeenAt: new Date(clockMs - 86_400_000).toISOString(),
              lastSeenAt: new Date(clockMs - 3_600_000).toISOString()
            }
          }
        })
        await writeJson(lockPath, {
          pid: process.pid,
          hostname: os.hostname(),
          createdAt: new Date(clockMs).toISOString(),
          createdAtMs: clockMs,
          token: 'external-cli-holder'
        })

        // Lock inspector MUST ignore account-diagnostics.lock (never flag as write lock!)
        const lockInspect = await inspectSlotLocksAndIntents(slotDir, {
          platform: 'zhilian',
          now: () => clockMs
        })
        expect(lockInspect.locks).toHaveLength(0)
        expect(lockInspect.staleLocks).toHaveLength(0)

        const ackPromise = host.coordinator.acknowledgeCollisionWarning('zhilian')
        // While lock is held, external CLI writes a new event & lastVerifiedOnlineAt, then releases lock
        await new Promise((resolve) => setTimeout(resolve, 60))
        await writeJson(diagPath, {
          version: 1,
          lastVerifiedOnlineAt: new Date(clockMs - 30_000).toISOString(),
          kicks401: [
            { at: clockMs - 60_000, eventId: 'ev-initial' },
            { at: clockMs - 10_000, eventId: 'ev-concurrent-cli' }
          ],
          accountHistory: {
            acc1: {
              firstSeenAt: new Date(clockMs - 86_400_000).toISOString(),
              lastSeenAt: new Date(clockMs - 3_600_000).toISOString()
            }
          }
        })
        await fs.unlink(lockPath)

        const ackRes = await ackPromise
        expect(ackRes.acknowledged).toBe(true)
        const mergedDoc = JSON.parse(await fs.readFile(diagPath, 'utf8')) as {
          collisionAcknowledgedAt?: string
          lastVerifiedOnlineAt?: string
          kicks401?: Array<{ eventId?: string }>
        }
        // BOTH concurrent CLI update AND DSH ack timestamp MUST be preserved!
        expect(mergedDoc.collisionAcknowledgedAt).toBe(new Date(clockMs).toISOString())
        expect(mergedDoc.lastVerifiedOnlineAt).toBe(new Date(clockMs - 30_000).toISOString())
        expect(mergedDoc.kicks401?.map((k) => k.eventId)).toEqual(['ev-initial', 'ev-concurrent-cli'])
        expect(fsSync.existsSync(lockPath)).toBe(false)

        // 2. Corrupt JSON file MUST NOT be wiped — HTTP route returns 409 ACCOUNT_DIAGNOSTICS_CORRUPT
        const corruptContent = '{corrupt-json-do-not-wipe'
        await fs.writeFile(diagPath, corruptContent, { encoding: 'utf8', mode: 0o600 })
        const router = createRecruitingHttpRouter({
          configStore: host.configStore,
          coordinator: host.coordinator,
          zhiyuClient: host.zhiyuClient,
          talentPoolStore: host.talentPoolStore,
          captureBatchStore: host.captureBatchStore,
          jobPromptStore: host.jobPromptStore
        })
        const corruptResp = await router.handleRequest({
          method: 'POST',
          path: '/api/recruiting/channels/zhilian/acknowledge-collision',
          body: { slotKey: 'zhilian:default' }
        })
        expect(corruptResp.status).toBe(409)
        expect((corruptResp.body as { error?: { code?: string } }).error?.code).toBe(
          'ACCOUNT_DIAGNOSTICS_CORRUPT'
        )
        expect(await fs.readFile(diagPath, 'utf8')).toBe(corruptContent)
      } finally {
        host.dispose()
      }
    })
  })

  // -------------------------------------------------------------------------
  // T-540-13 (P1-7): Bound state-dir resolution, strict slot/param/platform validation,
  // and 0 cross-slot side effects (sibling reconcile.lock untouched)
  // -------------------------------------------------------------------------
  it('T-540-13: P1-7 resolves valid account-state-bindings.json, rejects param conflicts (400) / unknown slots (404), and never touches sibling reconcile.lock', async () => {
    await withTempDir(async (dir) => {
      const realDir = fsSync.realpathSync(dir)
      const stateRoot = path.join(realDir, 'state')
      const workspaceDir = path.join(realDir, 'wb')
      const commonDir = path.join(stateRoot, 'zhilian-operations')
      const boundDir = path.join(stateRoot, 'zhilian-bound-987654')
      const clockMs = Date.parse('2026-12-21T14:00:00.000Z')

      await fs.mkdir(workspaceDir, { recursive: true, mode: 0o700 })
      await fs.mkdir(commonDir, { recursive: true, mode: 0o700 })
      await fs.mkdir(boundDir, { recursive: true, mode: 0o700 })

      // Seed valid workspace config + valid 0600 account-state-bindings.json pointing to boundDir
      await writeJson(path.join(workspaceDir, '招聘配置', 'zhilian', '当前配置.json'), {
        version: 2,
        platform: 'zhilian',
        accountId: '987654',
        workspaceId: 'ws-540-bound'
      })
      await writeJson(path.join(commonDir, 'account-state-bindings.json'), {
        version: 1,
        accounts: [
          {
            accountId: '987654',
            workspaceId: 'ws-540-bound',
            workspaceRoot: workspaceDir,
            directory: boundDir
          }
        ]
      })
      await writeJson(path.join(boundDir, 'account-diagnostics.json'), {
        version: 1,
        kicks401: [
          { at: clockMs - 30_000, eventId: 'ev-b1', credentialFingerprint: 'e1'.repeat(32) },
          { at: clockMs - 20_000, eventId: 'ev-b2', credentialFingerprint: 'e2'.repeat(32) },
          { at: clockMs - 10_000, eventId: 'ev-b3', credentialFingerprint: 'e3'.repeat(32) }
        ]
      })

      const host = createRecruitingHostPlugin({
        hrWorkspace: workspaceDir,
        platformStateRoot: stateRoot,
        now: () => clockMs,
        sleep: async () => undefined,
        cliExecutor: async () => ({ exitCode: 0, stdout: '{}', stderr: '' })
      })

      try {
        // Register secondary slot-2 and place an empty `reconcile.lock` inside slot-2
        const slot2 = await host.configStore.addChannelAccountSlot('zhilian', { label: '智联副号' })
        host.coordinator.syncConfiguredAccountSlots(await host.configStore.listAllAccountSlots())
        const slot2Dir = host.coordinator.getSlotStateDir(slot2.slotKey)
        const slot2ReconcileLock = path.join(slot2Dir, 'reconcile.lock')
        await fs.mkdir(slot2Dir, { recursive: true, mode: 0o700 })
        await fs.writeFile(slot2ReconcileLock, '', { encoding: 'utf8', mode: 0o600 })

        const router = createRecruitingHttpRouter({
          configStore: host.configStore,
          coordinator: host.coordinator,
          zhiyuClient: host.zhiyuClient,
          talentPoolStore: host.talentPoolStore,
          captureBatchStore: host.captureBatchStore,
          jobPromptStore: host.jobPromptStore
        })

        // 1. Default slot ack MUST write into boundDir (NOT commonDir) and leave slot-2 reconcile.lock 100% untouched!
        const ackBound = await router.handleRequest({
          method: 'POST',
          path: '/api/recruiting/channels/zhilian/acknowledge-collision',
          body: { slotKey: 'zhilian:default' }
        })
        expect(ackBound.status).toBe(200)
        expect(
          (ackBound.body as { data?: { diagnosticsPath?: string } }).data?.diagnosticsPath
        ).toBe(path.join(boundDir, 'account-diagnostics.json'))
        expect(fsSync.existsSync(path.join(commonDir, 'account-diagnostics.json'))).toBe(false)
        const boundHealthAfter = await inspectZhilianHealthSignals(boundDir, {
          now: () => clockMs + 5_000
        })
        expect(boundHealthAfter.collision401Count24h).toBe(0)
        // Sibling slot's reconcile.lock MUST remain completely untouched (0 cross-slot side effects!)
        expect(fsSync.existsSync(slot2ReconcileLock)).toBe(true)
        expect(fsSync.existsSync(path.join(slot2Dir, 'resolved'))).toBe(false)

        // 2. Conflicting slotKey vs accountId -> 400
        const conflictBody = await router.handleRequest({
          method: 'POST',
          path: '/api/recruiting/channels/zhilian/acknowledge-collision',
          body: { slotKey: 'zhilian:default', accountId: slot2.accountId }
        })
        expect(conflictBody.status).toBe(400)

        const conflictQuery = await router.handleRequest({
          method: 'POST',
          path: '/api/recruiting/channels/zhilian/acknowledge-collision',
          query: { slotKey: 'zhilian:default' },
          body: { slotKey: slot2.slotKey }
        })
        expect(conflictQuery.status).toBe(400)

        // 3. Unregistered slot -> 404
        const unknownSlot = await router.handleRequest({
          method: 'POST',
          path: '/api/recruiting/channels/zhilian/acknowledge-collision',
          body: { slotKey: 'zhilian:unregistered-ghost' }
        })
        expect(unknownSlot.status).toBe(404)
        expect((unknownSlot.body as { error?: { code?: string } }).error?.code).toBe(
          'ACCOUNT_SLOT_NOT_FOUND'
        )

        // 4. Non-zhilian platform ALWAYS rejected with 400 even if account-diagnostics.json exists!
        const bossDir = host.coordinator.getSlotStateDir('boss:default')
        await writeJson(path.join(bossDir, 'account-diagnostics.json'), { version: 1 })
        const nonZhilian = await router.handleRequest({
          method: 'POST',
          path: '/api/recruiting/channels/boss/acknowledge-collision',
          body: { slotKey: 'boss:default' }
        })
        expect(nonZhilian.status).toBe(400)
        expect((nonZhilian.body as { error?: { code?: string } }).error?.code).toBe(
          'COLLISION_ACKNOWLEDGE_UNSUPPORTED'
        )

        // 5. Invalid/corrupt account-state-bindings.json -> 409 (never silently falls back to commonDir!)
        await writeJson(path.join(commonDir, 'account-state-bindings.json'), {
          version: 99,
          accounts: 'invalid'
        })
        const badBinding = await router.handleRequest({
          method: 'POST',
          path: '/api/recruiting/channels/zhilian/acknowledge-collision',
          body: { slotKey: 'zhilian:default' }
        })
        expect(badBinding.status).toBe(409)
        expect((badBinding.body as { error?: { code?: string } }).error?.code).toBe(
          'INVALID_ACCOUNT_STATE_BINDING'
        )
      } finally {
        host.dispose()
      }
    })
  })

  // -------------------------------------------------------------------------
  // T-540-14 (P1-9): Hard stop (100715) / auth-expired / cooldown ALWAYS win over collision & synced
  // -------------------------------------------------------------------------
  it('T-540-14: P1-9 hard stop 100715 survives hydration, collision ack, and cooldown sync, and outranks collision/synced in top-bar pill', async () => {
    await withTempDir(async (dir) => {
      const stateRoot = path.join(dir, 'state')
      const slotDir = path.join(stateRoot, 'zhilian-operations')
      const clockMs = Date.parse('2026-12-21T15:00:00.000Z')

      await writeZhilianSessionAtomically({
        filePath: path.join(slotDir, 'session.json'),
        cookies: [
          { name: 'at', value: 'z-at-100715', domain: '.zhaopin.com', path: '/' },
          { name: 'rt', value: 'z-rt-100715', domain: '.zhaopin.com', path: '/' }
        ],
        userAgent: 'Chrome/134',
        nowMs: clockMs - 60_000
      })
      // Seed BOTH 100715 hard stop AND 3x 401 kicks
      await writeJson(path.join(slotDir, 'platform-stop.json'), {
        code: 100715,
        signal: 'ZHILIAN_RISK_BLOCKED',
        observedAt: new Date(clockMs - 30_000).toISOString()
      })
      await writeJson(path.join(slotDir, 'account-diagnostics.json'), {
        version: 1,
        kicks401: [
          { at: clockMs - 50_000, eventId: 'ev-h1', credentialFingerprint: 'f1'.repeat(32) },
          { at: clockMs - 40_000, eventId: 'ev-h2', credentialFingerprint: 'f2'.repeat(32) },
          { at: clockMs - 35_000, eventId: 'ev-h3', credentialFingerprint: 'f3'.repeat(32) }
        ]
      })

      const host = createRecruitingHostPlugin({
        hrWorkspace: path.join(dir, 'wb'),
        platformStateRoot: stateRoot,
        now: () => clockMs,
        postClearCooldownRangeMs: [20_000, 20_000],
        sleep: async () => undefined,
        cliExecutor: async () => ({ exitCode: 0, stdout: '{}', stderr: '' })
      })

      try {
        // 1. Disk hydration MUST surface intervention_required (100715), NOT mask under collision warning
        const hydrated = await host.coordinator.hydrateFromExistingSession('zhilian')
        expect(hydrated).toBe(true)
        const hydratedStatus = host.coordinator.getStatus('zhilian')
        expect(hydratedStatus.state).toBe('intervention_required')
        expect(hydratedStatus.interventionCode).toBe('100715')
        expect(hydratedStatus.protocolAllowed).toBe(false)

        // 2. Collision ack MUST NEVER clear 100715 hard stop or turn pill into "已同步"
        const ackRes = await host.coordinator.acknowledgeCollisionWarning('zhilian')
        expect(ackRes.status.state).toBe('intervention_required')
        expect(ackRes.status.interventionCode).toBe('100715')
        expect(ackRes.status.protocolAllowed).toBe(false)
        const pillAfterAck = formatChannelSyncStatus('zhilian', ackRes.status, false, null, clockMs)
        expect(pillAfterAck.text).toBe('安全暂停 · 待确认恢复')
        expect(pillAfterAck.synced).toBe(false)

        // 3. Cooldown snapshot sync while in intervention_required MUST preserve intervention_required + 100715 + protocolAllowed=false
        ;(
          host.coordinator as unknown as { slotPostClearCooldownUntil: Map<string, number> }
        ).slotPostClearCooldownUntil.set('zhilian:default', clockMs + 15_000)
        const syncedInCooldown = await host.coordinator.syncFromBrowserSnapshot('zhilian', {
          url: 'https://rd6.zhaopin.com/app/index',
          userAgent: 'Chrome/134',
          cookies: [
            { name: 'at', value: 'z-at-100715-2', domain: '.zhaopin.com', path: '/' },
            { name: 'rt', value: 'z-rt-100715-2', domain: '.zhaopin.com', path: '/' }
          ]
        })
        expect(syncedInCooldown.state).toBe('intervention_required')
        expect(syncedInCooldown.interventionCode).toBe('100715')
        expect(syncedInCooldown.protocolAllowed).toBe(false)

        // 4. Verify complete formatChannelSyncStatus priority hierarchy:
        //    hard stop > logged_out/auth-expired > active cooldown > collision > synced
        const baseStatus: ChannelSessionStatus = {
          platform: 'zhilian',
          slotId: 'default',
          slotKey: 'zhilian:default',
          state: 'human_gui',
          accountName: '主号',
          accountId: '987654',
          companyName: null,
          quotaSummary: null,
          interventionReason: null,
          interventionCode: null,
          workspaceWarning: {
            code: MULTI_DEVICE_COLLISION_SUSPECTED_CODE,
            message: '检测到 3 次 401',
            canClearStop: false
          },
          aiStartedAt: null,
          lastSyncedAt: new Date(clockMs - 5_000).toISOString(),
          officialViewLocked: false,
          protocolAllowed: false,
          sessionTurnActive: false,
          updatedAt: new Date(clockMs).toISOString()
        }

        expect(
          formatChannelSyncStatus(
            'zhilian',
            { ...baseStatus, state: 'intervention_required', interventionCode: '100715' },
            false,
            null,
            clockMs
          ).text
        ).toBe('安全暂停 · 待确认恢复')

        expect(
          formatChannelSyncStatus(
            'zhilian',
            { ...baseStatus, state: 'intervention_required', interventionCode: 'ZHILIAN_SESSION_INVALID' },
            false,
            null,
            clockMs
          ).text
        ).toBe('登录已失效 · 请重新扫码')

        const loggedOutPill = formatChannelSyncStatus(
          'zhilian',
          { ...baseStatus, state: 'logged_out' },
          false,
          null,
          clockMs
        )
        expect(loggedOutPill.text).not.toContain('碰撞预警')
        expect(loggedOutPill.text).not.toContain('已同步')

        expect(
          formatChannelSyncStatus(
            'zhilian',
            { ...baseStatus, postClearCooldownUntil: new Date(clockMs + 10_000).toISOString() },
            false,
            null,
            clockMs
          ).text
        ).toContain('静默冷静期中')

        expect(formatChannelSyncStatus('zhilian', baseStatus, false, null, clockMs).text).toBe(
          '碰撞预警 · 待核查'
        )
      } finally {
        host.dispose()
      }
    })
  })

  // -------------------------------------------------------------------------
  // T-540-15 (P1-10): Server concurrent ack coalescing, monotonic (slotKey, statusVersion)
  // discard of stale v11 after v12, and per-slot UI busy/error isolation
  // -------------------------------------------------------------------------
  it('T-540-15: P1-10 coalesces concurrent acks, discards stale statusVersion 11 after 12, and isolates busy/error per slotKey', async () => {
    // 1. Pure monotonic helper contract
    const v12: ChannelSessionStatus = {
      platform: 'zhilian',
      slotId: 'default',
      slotKey: 'zhilian:default',
      state: 'human_gui',
      accountName: '主号',
      accountId: 'acc-1',
      companyName: null,
      quotaSummary: null,
      interventionReason: null,
      interventionCode: null,
      workspaceWarning: null,
      aiStartedAt: null,
      lastSyncedAt: '2026-12-21T16:00:00.000Z',
      officialViewLocked: false,
      protocolAllowed: false,
      sessionTurnActive: false,
      statusVersion: 12,
      updatedAt: '2026-12-21T16:00:01.000Z'
    }
    const v11Stale: ChannelSessionStatus = {
      ...v12,
      statusVersion: 11,
      workspaceWarning: {
        code: MULTI_DEVICE_COLLISION_SUSPECTED_CODE,
        message: '旧版本碰撞预警',
        canClearStop: false
      }
    }
    expect(shouldAcceptIncomingSlotStatus(v12, v11Stale)).toBe(false)
    const merged = mergeSlotStatusMapMonotonic(
      { 'zhilian:default': v12 },
      [['zhilian:default', v11Stale]],
      { pruneMissing: true }
    )
    expect(merged.changed).toBe(false)
    expect(merged.nextMap['zhilian:default']?.statusVersion).toBe(12)
    expect(merged.nextMap['zhilian:default']?.workspaceWarning).toBeNull()

    // 2. Backend concurrent ack coalescing + sequential monotonic increment
    await withTempDir(async (dir) => {
      const host = createRecruitingHostPlugin({
        hrWorkspace: path.join(dir, 'wb'),
        platformStateRoot: path.join(dir, 'state'),
        sleep: async () => undefined,
        cliExecutor: async () => ({ exitCode: 0, stdout: '{}', stderr: '' })
      })
      try {
        const prevVer = host.coordinator.getStatus('zhilian:default').statusVersion ?? 0
        const [r1, r2, r3] = await Promise.all([
          host.coordinator.acknowledgeCollisionWarning('zhilian'),
          host.coordinator.acknowledgeCollisionWarning('zhilian'),
          host.coordinator.acknowledgeCollisionWarning('zhilian')
        ])
        // All 3 concurrent submissions in the same round coalesce to one clean bump
        expect(r1.status.statusVersion).toBe(prevVer + 1)
        expect(r2.status.statusVersion).toBe(r1.status.statusVersion)
        expect(r3.status.statusVersion).toBe(r1.status.statusVersion)
        // Next sequential ack bumps strictly monotonically
        const r4 = await host.coordinator.acknowledgeCollisionWarning('zhilian')
        expect(r4.status.statusVersion).toBe((r1.status.statusVersion ?? 0) + 1)
      } finally {
        host.dispose()
      }
    })

    // 3. Interactive ChannelBrowserTab DOM test: stale v11 SSE & polling cannot resurrect banner after v12,
    //    and error/busy on slot-1 does NOT leak onto slot-2 when switching accounts!
    class MiniHTMLIFrameElement extends MiniElement {}
    const prevGlobals = {
      IS_REACT_ACT_ENVIRONMENT: (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT,
      window: (globalThis as Record<string, unknown>).window,
      document: (globalThis as Record<string, unknown>).document,
      EventSource: (globalThis as Record<string, unknown>).EventSource,
      CustomEvent: (globalThis as Record<string, unknown>).CustomEvent,
      HTMLElement: (globalThis as Record<string, unknown>).HTMLElement,
      HTMLIFrameElement: (globalThis as Record<string, unknown>).HTMLIFrameElement,
      Element: (globalThis as Record<string, unknown>).Element,
      Node: (globalThis as Record<string, unknown>).Node,
      Document: (globalThis as Record<string, unknown>).Document,
      Event: (globalThis as Record<string, unknown>).Event
    }
    const fakeWindow: Record<string, unknown> = {
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      HTMLElement: MiniElement,
      HTMLIFrameElement: MiniHTMLIFrameElement,
      Element: MiniElement,
      Node: MiniNode,
      Document: MiniDocument,
      Event: MiniEvent,
      CustomEvent: MiniEvent,
      localStorage: {
        getItem: () => null,
        setItem: () => undefined,
        removeItem: () => undefined
      }
    }
    const fakeDoc = new MiniDocument(fakeWindow)
    fakeWindow.document = fakeDoc
    ;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true
    ;(globalThis as Record<string, unknown>).window = fakeWindow
    ;(globalThis as Record<string, unknown>).document = fakeDoc
    ;(globalThis as Record<string, unknown>).EventSource = MiniEventSource
    ;(globalThis as Record<string, unknown>).CustomEvent = MiniEvent
    ;(globalThis as Record<string, unknown>).HTMLElement = MiniElement
    ;(globalThis as Record<string, unknown>).HTMLIFrameElement = MiniHTMLIFrameElement
    ;(globalThis as Record<string, unknown>).Element = MiniElement
    ;(globalThis as Record<string, unknown>).Node = MiniNode
    ;(globalThis as Record<string, unknown>).Document = MiniDocument
    ;(globalThis as Record<string, unknown>).Event = MiniEvent

    const container = fakeDoc.createElement('div')
    fakeDoc.body.appendChild(container)
    let root: Root | null = null

    try {
      const slot1Initial: ChannelSessionStatus = {
        ...v11Stale,
        slotId: 'default',
        slotKey: 'zhilian:default',
        accountLabel: '主号',
        isDefault: true
      }
      const slot2Initial: ChannelSessionStatus = {
        ...v11Stale,
        slotId: 'slot-2',
        slotKey: 'zhilian:slot-2',
        accountLabel: '副号',
        isDefault: false,
        statusVersion: 5
      }
      const makeView = (st: ChannelSessionStatus): ChannelAccountSlotStatusView => ({
        platform: 'zhilian',
        accountId: st.slotId || 'default',
        slotKey: st.slotKey || 'zhilian:default',
        label: st.accountLabel || '主号',
        isDefault: Boolean(st.isDefault),
        createdAt: '2026-12-21T00:00:00.000Z',
        partition: `persist:recruiting-zhilian-${st.slotId}`,
        state: st.state,
        accountName: st.accountName,
        remoteAccountId: st.accountId,
        companyName: st.companyName,
        isAiRunning: st.state === 'ai_running',
        hasHold: st.state === 'intervention_required',
        aiCanExecute: st.state === 'human_gui',
        aiReadyToTakeover: st.state === 'human_gui',
        blockedByHuman: false,
        blockedReason: null,
        stateMeaning: '就绪',
        status: st,
        bot: null
      })

      let rejectAckSlot1!: (err: Error) => void
      let ackCallCount = 0

      const mockApiClient = {
        getChannels: vi.fn(async () => ({
          descriptors: DEFAULT_CHANNEL_REGISTRY,
          statuses: [slot1Initial],
          slotStatuses: [slot1Initial, slot2Initial],
          disabledPlatforms: []
        })),
        listChannelAccounts: vi.fn(async () => ({
          slots: [makeView(slot1Initial), makeView(slot2Initial)],
          byPlatform: {
            liepin: [],
            boss: [],
            zhilian: [makeView(slot1Initial), makeView(slot2Initial)],
            '51job': []
          }
        })),
        getChannelEventsUrl: () => '/api/recruiting/channels/events',
        syncChannelSnapshot: vi.fn(async () => v12),
        switchChannelMode: vi.fn(async () => v12),
        acknowledgeChannelCollision: vi.fn(async () => {
          ackCallCount += 1
          return new Promise<never>((_resolve, reject) => {
            rejectAckSlot1 = reject
          })
        })
      } as unknown as RecruitingApiClient

      root = createRoot(container as unknown as Element)
      await act(async () => {
        root!.render(
          createElement(ChannelBrowserTab, {
            apiClient: mockApiClient,
            singlePlatform: 'zhilian',
            isActive: true
          })
        )
        await flushMicrotasks(12)
      })

      expect(container.querySelector('[data-testid="zhilian-multi-device-collision-banner"]')).not.toBeNull()

      // Click ack on slot-1 while leaving request pending -> slot-1 button shows busy
      const ackBtn1 = container.querySelector('[data-testid="zhilian-acknowledge-collision-btn"]')
      expect(ackBtn1).not.toBeNull()
      await act(async () => {
        ackBtn1!.click()
        await flushMicrotasks(4)
      })
      expect(ackCallCount).toBe(1)
      expect(
        container.querySelector('[data-testid="zhilian-acknowledge-collision-btn"]')?.textContent
      ).toContain('正在消除预警')

      // Switch to slot-2 while slot-1 ack is in flight -> slot-2 button MUST NOT be busy!
      const slot2Btn = container.querySelector('[data-testid="channel-account-pill-zhilian:slot-2"]')
      expect(slot2Btn).not.toBeNull()
      await act(async () => {
        slot2Btn!.click()
        await flushMicrotasks(4)
      })
      expect(
        container.querySelector('[data-testid="zhilian-acknowledge-collision-btn"]')?.textContent
      ).toContain('已核实单机专用，消除预警')

      // Fail slot-1 ack -> error MUST NOT appear on slot-2!
      await act(async () => {
        rejectAckSlot1(new Error('SLOT1_ONLY_DIAG_CORRUPT'))
        await flushMicrotasks(6)
      })
      expect(container.textContent).not.toContain('SLOT1_ONLY_DIAG_CORRUPT')

      // Switch back to slot-1 -> error IS scoped to slot-1
      const slot1Btn = container.querySelector('[data-testid="channel-account-pill-zhilian:default"]')
      expect(slot1Btn).not.toBeNull()
      await act(async () => {
        slot1Btn!.click()
        await flushMicrotasks(4)
      })
      expect(container.textContent).toContain('SLOT1_ONLY_DIAG_CORRUPT')

      // Push v12 cleared status over SSE, then push stale v11 over SSE -> banner stays cleared!
      const es = MiniEventSource.instances[MiniEventSource.instances.length - 1]
      expect(es).toBeDefined()
      await act(async () => {
        es!.emit('status', v12)
        await flushMicrotasks(6)
      })
      expect(container.querySelector('[data-testid="zhilian-multi-device-collision-banner"]')).toBeNull()

      await act(async () => {
        es!.emit('status', v11Stale)
        await flushMicrotasks(6)
      })
      expect(container.querySelector('[data-testid="zhilian-multi-device-collision-banner"]')).toBeNull()
    } finally {
      if (root) {
        await act(async () => {
          root!.unmount()
          await flushMicrotasks(4)
        })
      }
      for (const [k, v] of Object.entries(prevGlobals)) {
        ;(globalThis as Record<string, unknown>)[k] = v
      }
    }
  })

  // -------------------------------------------------------------------------
  // T-540-16 (P1-11 & P2): eval/run-eval.mjs tracks real liepin/51job share default paths,
  // scrubs DSH_HOME/session env vars, separates cleanup vs pollution errors, and cleans up on SIGTERM
  // -------------------------------------------------------------------------
  it('T-540-16: P1-11 eval/run-eval.mjs catches liepin/51job real default path mutations, scrubs extra envs, separates cleanup errors, and cleans up on SIGTERM', async () => {
    await withTempDir(async (fakeHostHome) => {
      const shareSessionsDir = path.join(fakeHostHome, '.local', 'share', 'recruiting-skills', 'sessions')
      const liepinRealDefault = path.join(shareSessionsDir, 'liepin.json')
      const job51RealDefault = path.join(shareSessionsDir, '51job.json')
      await writeJson(liepinRealDefault, { sentinel: 'liepin-share-original' })
      await writeJson(job51RealDefault, { sentinel: '51job-share-original' })

      const runEvalMod = (await import(pathToFileURL(RUN_EVAL_PATH).href)) as {
        setupEvalProcessSandbox: (opts?: {
          originalHome?: string
          rmSyncImpl?: (p: string, opts?: unknown) => void
        }) => {
          sandboxRoot: string
          cleanup: (opts?: { restoreEnv?: boolean }) => void
        }
      }

      // 1. Mutating real default liepin.json + 51job.json under .local/share/recruiting-skills/sessions/
      //    MUST throw EVAL_HOST_SESSION_POLLUTED even if rmSync also throws!
      const prevDshHome = process.env.DSH_HOME
      const prevLiepinEnv = process.env.DSH_RECRUITING_LIEPIN_SESSION
      process.env.DSH_HOME = path.join(fakeHostHome, '.dsh')
      process.env.DSH_RECRUITING_LIEPIN_SESSION = liepinRealDefault

      let createdSandboxRoot = ''
      try {
        const sandbox = runEvalMod.setupEvalProcessSandbox({
          originalHome: fakeHostHome,
          rmSyncImpl: () => {
            throw new Error('SIMULATED_RM_FAILURE')
          }
        })
        createdSandboxRoot = sandbox.sandboxRoot
        // Extra envs MUST be scrubbed/isolated inside sandbox
        expect(process.env.DSH_HOME).toBe(path.join(sandbox.sandboxRoot, '.dsh'))
        expect(process.env.DSH_RECRUITING_LIEPIN_SESSION).toBeUndefined()

        // Mutate real default 51job.json
        await writeJson(job51RealDefault, { sentinel: '51job-share-POLLUTED' })
        expect(() => sandbox.cleanup({ restoreEnv: true })).toThrow(/EVAL_HOST_SESSION_POLLUTED/)
        // Env restored even when cleanup threw!
        expect(process.env.DSH_HOME).toBe(path.join(fakeHostHome, '.dsh'))
        expect(process.env.DSH_RECRUITING_LIEPIN_SESSION).toBe(liepinRealDefault)
      } finally {
        if (createdSandboxRoot) {
          fsSync.rmSync(createdSandboxRoot, { recursive: true, force: true })
        }
        if (prevDshHome === undefined) delete process.env.DSH_HOME
        else process.env.DSH_HOME = prevDshHome
        if (prevLiepinEnv === undefined) delete process.env.DSH_RECRUITING_LIEPIN_SESSION
        else process.env.DSH_RECRUITING_LIEPIN_SESSION = prevLiepinEnv
      }

      // 2. When host sessions are clean, failing rmSync surfaces EVAL_SANDBOX_CLEANUP_FAILED cleanly
      let createdSandboxRoot2 = ''
      try {
        const sandbox2 = runEvalMod.setupEvalProcessSandbox({
          originalHome: fakeHostHome,
          rmSyncImpl: () => {
            throw new Error('EPERM_TEMP_DIR')
          }
        })
        createdSandboxRoot2 = sandbox2.sandboxRoot
        expect(() => sandbox2.cleanup({ restoreEnv: true })).toThrow(/EVAL_SANDBOX_CLEANUP_FAILED/)
      } finally {
        if (createdSandboxRoot2) {
          fsSync.rmSync(createdSandboxRoot2, { recursive: true, force: true })
        }
      }

      // 3. SIGTERM child process running eval/run-eval.mjs cleans up its temp sandbox dir & exits 143
      const sigtermChild = spawn(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          `import { pathToFileURL } from 'node:url';
           const m = await import(pathToFileURL(process.env.RUN_EVAL_SCRIPT).href);
           const sb = m.setupEvalProcessSandbox({ originalHome: process.env.FAKE_HOST_HOME });
           process.once('SIGTERM', () => { sb.cleanup(); process.exit(143); });
           console.log(JSON.stringify({ sandboxRoot: sb.sandboxRoot }));
           setInterval(() => {}, 1000);`
        ],
        {
          env: {
            ...process.env,
            RUN_EVAL_SCRIPT: RUN_EVAL_PATH,
            FAKE_HOST_HOME: fakeHostHome
          },
          stdio: ['ignore', 'pipe', 'pipe']
        }
      )

      const childSandboxRoot = await new Promise<string>((resolve, reject) => {
        let out = ''
        const timer = setTimeout(() => reject(new Error('SIGTERM child startup timeout')), 10_000)
        sigtermChild.stdout.on('data', (chunk) => {
          out += String(chunk)
          const line = out.trim().split('\n')[0]
          if (line && line.startsWith('{')) {
            clearTimeout(timer)
            try {
              const parsed = JSON.parse(line) as { sandboxRoot: string }
              resolve(parsed.sandboxRoot)
            } catch (e) {
              reject(e)
            }
          }
        })
        sigtermChild.on('error', (err) => {
          clearTimeout(timer)
          reject(err)
        })
      })

      expect(fsSync.existsSync(childSandboxRoot)).toBe(true)
      sigtermChild.kill('SIGTERM')
      const exitCode = await new Promise<number | null>((resolve) => {
        sigtermChild.once('exit', (code) => resolve(code))
      })
      expect(exitCode).toBe(143)
      expect(fsSync.existsSync(childSandboxRoot)).toBe(false)
    })
  })

  // -------------------------------------------------------------------------
  // T-540-17 (Round 2 Phase 2 Real Dual-Repo E2E with vendor/recruiting-skills@aa1bbfadddef):
  //   - P0-1: writeZhilianSessionAtomically x3 (same cookies, changing updatedAt) + vendor guardedRequest 401 x3 -> 1 in BOTH repos
  //   - P0-2: vendor guardedRequest 401 + main archivePlatformStopFile (archive 2, keep 3rd) -> 1 in BOTH repos; complementary A,B + C -> 3
  //   - P1-5: same credentialFingerprint with interleaved recordZhilianOnlineSuccess 200 -> 3 in BOTH; post-ack reuse of old A/B/C -> 3 in BOTH
  //   - P1-6: real cross-process concurrent vendor recordZhilian401Kick + main acknowledgeCollisionWarning on same account-diagnostics.lock -> 0 lost data
  // -------------------------------------------------------------------------
  it('T-540-17: real dual-repo E2E with bundled vendor/recruiting-skills@aa1bbfa verifies P0-1, P0-2, P1-5, and P1-6 cross-process lock interop (0 external network)', async () => {
    const vendorRoot = path.join(PKG_ROOT, 'vendor', 'recruiting-skills')
    const manifestPath = path.join(vendorRoot, 'cli-bundle-manifest.json')
    const accountStatePath = path.join(
      vendorRoot,
      'packages',
      'zhilian',
      'scripts',
      'account-state.mjs'
    )
    const zhilianModPath = path.join(vendorRoot, 'packages', 'zhilian', 'scripts', 'zhilian.mjs')

    const manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8')) as {
      commitSha?: string
      lockHash?: string
    }
    expect(['6ede342625a4', '7d2bd4a53574']).toContain(manifest.commitSha)

    const accountState = (await import(pathToFileURL(accountStatePath).href)) as {
      computeZhilianCredentialFingerprint: (input: unknown) => string | null
      recordZhilian401Kick: (opts: Record<string, unknown>) => Promise<{
        count24h: number
        deduplicated: boolean
        eventId: string | null
        observedAt: string | null
        credentialFingerprint: string | null
        warning: { code: string; count24h: number } | null
        record: { repeatCount: number; eventId: string } | null
      }>
      recordZhilianOnlineSuccess: (opts: Record<string, unknown>) => Promise<{
        recorded: boolean
        lastVerifiedOnlineAt: string | null
      }>
      inspectZhilianCollisionDiagnostics: (opts: Record<string, unknown>) => {
        kicks401In24h: number
        warnings: Array<{ code: string }>
        collisionAcknowledgedAt?: string
        lastVerifiedOnlineAt?: string
      }
    }
    const zhilianMod = (await import(pathToFileURL(zhilianModPath).href)) as {
      guardedRequest: (opts: Record<string, unknown>) => Promise<unknown>
    }

    await withTempDir(async (dir) => {
      const stateRoot = path.join(dir, 'state')
      const workspaceDir = path.join(dir, 'wb')
      const slotDir = path.join(stateRoot, 'zhilian-operations')
      const sessionFile = path.join(slotDir, 'session.json')
      let clockMs = Date.parse('2026-12-21T16:00:00.000Z')

      const mock401Fetch = async () =>
        new Response(JSON.stringify({ code: 401, message: 'unauthorized' }), {
          status: 401,
          headers: { 'content-type': 'application/json' }
        })

      // ---------------------------------------------------------------------
      // 1. P0-1 + P0-2 Combined Real Cross-Repo Proof:
      //    Write the SAME cookies 3x via writeZhilianSessionAtomically (only updatedAt changes ->
      //    3 distinct sessionFileSha256s), invoke real bundled `guardedRequest` with mocked 401,
      //    and archive first 2 `platform-stop.json` via main repo's `archivePlatformStopFile`!
      // ---------------------------------------------------------------------
      const sameCookies = [
        { name: 'at', value: 'real-same-at-aa1bbfa', domain: '.zhaopin.com', path: '/' },
        { name: 'rt', value: 'real-same-rt-aa1bbfa', domain: '.zhaopin.com', path: '/' },
        { name: 'x-zp-device-id', value: 'mac-hr-device-01', domain: '.zhaopin.com', path: '/' }
      ]
      const writtenShas = new Set<string>()
      const observedEventIds = new Set<string>()
      let expectedCredFp: string | null = null

      for (let i = 0; i < 3; i += 1) {
        clockMs += 10_000
        const writeRes = await writeZhilianSessionAtomically({
          filePath: sessionFile,
          cookies: sameCookies,
          userAgent: 'Chrome/134',
          nowMs: clockMs
        })
        writtenShas.add(writeRes.sha256)
        const credFp = accountState.computeZhilianCredentialFingerprint(sessionFile)
        expect(credFp).toMatch(/^[0-9a-f]{64}$/)
        if (!expectedCredFp) expectedCredFp = credFp
        expect(credFp).toBe(expectedCredFp)

        let caught: { eventId?: string; collisionWarning?: unknown } | null = null
        try {
          await zhilianMod.guardedRequest({
            client: {
              cookie: `at=real-same-at-aa1bbfa; rt=real-same-rt-aa1bbfa`,
              deviceId: 'mac-hr-device-01',
              userAgent: 'Chrome/134',
              credentialFingerprint: credFp
            },
            spec: { method: 'GET', pathname: 'session', pageCode: '4206' },
            buildHeaders: () => ({ 'user-agent': 'Chrome/134' }),
            root: slotDir,
            fetchImpl: mock401Fetch,
            minInterval: 0,
            sleepFn: async () => undefined,
            nowFn: () => clockMs,
            sessionFile,
            sessionFileSha256: writeRes.sha256,
            credentialFingerprint: credFp,
            deviceId: 'mac-hr-device-01'
          })
        } catch (err) {
          caught = err as { eventId?: string; collisionWarning?: unknown }
        }
        expect(caught).not.toBeNull()
        expect(caught?.eventId).toMatch(/^zh401_/)
        expect(caught?.collisionWarning).toBeUndefined()
        observedEventIds.add(caught!.eventId!)

        // Archive first 2 platform-stop.json via main repo archivePlatformStopFile; keep 3rd active on disk
        if (i < 2) {
          const archived = await archivePlatformStopFile('zhilian', {
            archivedBy: 'auto-relogin-sync',
            reason: `e2e-p02-archive-${i}`,
            stateRootOverride: stateRoot
          })
          expect(archived.archived).toBe(true)
          const archDoc = JSON.parse(await fs.readFile(archived.archivedPath!, 'utf8')) as Record<
            string,
            unknown
          >
          expect(archDoc.eventId).toBe(caught!.eventId)
          expect(archDoc.credentialFingerprint).toBe(expectedCredFp)
          expect(typeof archDoc.observedAt).toBe('string')
        }
      }

      // 3 distinct file sha256s from updatedAt churn, yet ONE single eventId & count=1 in BOTH repos!
      expect(writtenShas.size).toBe(3)
      expect(observedEventIds.size).toBe(1)
      const rsAfterP01P02 = accountState.inspectZhilianCollisionDiagnostics({
        root: slotDir,
        nowMs: clockMs
      })
      const dshAfterP01P02 = await inspectZhilianHealthSignals(slotDir, { now: () => clockMs })
      expect(rsAfterP01P02.kicks401In24h).toBe(1)
      expect(rsAfterP01P02.warnings.some((w) => w.code === MULTI_DEVICE_COLLISION_SUSPECTED_CODE)).toBe(
        false
      )
      expect(dshAfterP01P02.collision401Count24h).toBe(1)
      expect(dshAfterP01P02.multiDeviceCollision).toBeNull()

      // Complementary evidence union-merge: keep diag A,B + archived stop C (absent from diag) -> count=3!
      await fs.rm(slotDir, { recursive: true, force: true })
      const compA = await accountState.recordZhilian401Kick({
        root: slotDir,
        credentialFingerprint: 'a1'.repeat(32),
        nowMs: clockMs + 1_000
      })
      const compB = await accountState.recordZhilian401Kick({
        root: slotDir,
        credentialFingerprint: 'b2'.repeat(32),
        nowMs: clockMs + 2_000
      })
      expect(compA.eventId).toBeTruthy()
      expect(compB.eventId).toBeTruthy()
      await writeJson(path.join(slotDir, 'resolved-stops', 'stop-complementary-c.json'), {
        code: 'ZHILIAN_SESSION_INVALID',
        httpStatus: 401,
        observedAt: new Date(clockMs + 3_000).toISOString(),
        eventId: `zh401_${clockMs + 3_000}_${'c3'.repeat(6)}`,
        credentialFingerprint: 'c3'.repeat(32)
      })
      const compHealth = await inspectZhilianHealthSignals(slotDir, { now: () => clockMs + 5_000 })
      expect(compHealth.collision401Count24h).toBe(3)
      expect(compHealth.multiDeviceCollision?.code).toBe(MULTI_DEVICE_COLLISION_SUSPECTED_CODE)

      // ---------------------------------------------------------------------
      // 2. P1-5 Real Cross-Repo Proof:
      //    (a) Same credentialFingerprint with real online 200 (`recordZhilianOnlineSuccess`) between kicks -> count=3 in BOTH repos
      //    (b) After main-repo ack, reusing the exact old fingerprints A/B/C once each -> count=3 in BOTH repos
      // ---------------------------------------------------------------------
      await fs.rm(slotDir, { recursive: true, force: true })
      const reuseFp = 'd4'.repeat(32)
      for (let i = 0; i < 3; i += 1) {
        clockMs += 10_000
        const k = await accountState.recordZhilian401Kick({
          root: slotDir,
          accountId: '99887766',
          credentialFingerprint: reuseFp,
          nowMs: clockMs
        })
        expect(k.count24h).toBe(i + 1)
        if (i < 2) {
          clockMs += 5_000
          const ok200 = await accountState.recordZhilianOnlineSuccess({
            root: slotDir,
            accountId: '99887766',
            credentialFingerprint: reuseFp,
            nowMs: clockMs
          })
          expect(ok200.recorded).toBe(true)
        }
      }
      expect(
        accountState.inspectZhilianCollisionDiagnostics({ root: slotDir, nowMs: clockMs }).kicks401In24h
      ).toBe(3)
      expect((await inspectZhilianHealthSignals(slotDir, { now: () => clockMs })).collision401Count24h).toBe(
        3
      )

      // Seed 3 fingerprints A/B/C, ack via main repo coordinator, then reuse A/B/C once each -> BOTH count=3!
      await fs.rm(slotDir, { recursive: true, force: true })
      const oldFps = ['1a'.repeat(32), '2b'.repeat(32), '3c'.repeat(32)]
      for (const fp of oldFps) {
        clockMs += 5_000
        await accountState.recordZhilian401Kick({
          root: slotDir,
          credentialFingerprint: fp,
          nowMs: clockMs
        })
      }
      const host = createRecruitingHostPlugin({
        hrWorkspace: workspaceDir,
        platformStateRoot: stateRoot,
        now: () => clockMs,
        sleep: async () => undefined,
        cliExecutor: async () => ({ exitCode: 0, stdout: '{}', stderr: '' })
      })
      try {
        clockMs += 10_000
        const acked = await host.coordinator.acknowledgeCollisionWarning('zhilian')
        expect(acked.acknowledged).toBe(true)
        expect(
          accountState.inspectZhilianCollisionDiagnostics({ root: slotDir, nowMs: clockMs })
            .kicks401In24h
        ).toBe(0)
        expect(
          (await inspectZhilianHealthSignals(slotDir, { now: () => clockMs })).collision401Count24h
        ).toBe(0)

        for (const fp of oldFps) {
          clockMs += 5_000
          await accountState.recordZhilian401Kick({
            root: slotDir,
            credentialFingerprint: fp,
            nowMs: clockMs
          })
        }
        const rsAfterReuse = accountState.inspectZhilianCollisionDiagnostics({
          root: slotDir,
          nowMs: clockMs
        })
        const dshAfterReuse = await inspectZhilianHealthSignals(slotDir, { now: () => clockMs })
        expect(rsAfterReuse.kicks401In24h).toBe(3)
        expect(
          rsAfterReuse.warnings.some((w) => w.code === MULTI_DEVICE_COLLISION_SUSPECTED_CODE)
        ).toBe(true)
        expect(dshAfterReuse.collision401Count24h).toBe(3)
        expect(dshAfterReuse.multiDeviceCollision?.code).toBe(
          MULTI_DEVICE_COLLISION_SUSPECTED_CODE
        )

        // -------------------------------------------------------------------
        // 3. P1-6 Real Cross-Process Lock Interop:
        //    Spawn a separate Node child process running bundled vendor `recordZhilian401Kick`
        //    5 times back-to-back CONCURRENTLY with main-repo `acknowledgeCollisionWarning`
        //    and `recordZhilianOnlineSuccess` on the exact same `account-diagnostics.lock`!
        // -------------------------------------------------------------------
        const childFps = ['71'.repeat(32), '72'.repeat(32), '73'.repeat(32), '74'.repeat(32), '75'.repeat(32)]
        const lockRaceStartMs = clockMs + 20_000
        clockMs = lockRaceStartMs + 5_000

        const childProc = spawn(
          process.execPath,
          [
            '--input-type=module',
            '-e',
            `import { pathToFileURL } from 'node:url';
             const m = await import(pathToFileURL(process.env.ACCT_STATE_MOD).href);
             const fps = JSON.parse(process.env.CHILD_FPS);
             const baseMs = Number(process.env.BASE_MS);
             for (let i = 0; i < fps.length; i += 1) {
               await m.recordZhilian401Kick({
                 root: process.env.SLOT_DIR,
                 credentialFingerprint: fps[i],
                 endpoint: 'child-race-' + i,
                 nowMs: baseMs + i * 100
               });
             }`
          ],
          {
            env: {
              ...process.env,
              ACCT_STATE_MOD: accountStatePath,
              SLOT_DIR: slotDir,
              CHILD_FPS: JSON.stringify(childFps),
              BASE_MS: String(lockRaceStartMs)
            },
            stdio: ['ignore', 'pipe', 'pipe']
          }
        )

        const childDone = new Promise<{ code: number | null; stderr: string }>((resolve) => {
          let stderr = ''
          childProc.stderr.on('data', (c) => {
            stderr += String(c)
          })
          childProc.once('exit', (code) => resolve({ code, stderr }))
        })

        // Concurrently fire main-repo acknowledgeCollisionWarning + online success while child process writes kicks!
        const [childRes, ack1, online1] = await Promise.all([
          childDone,
          host.coordinator.acknowledgeCollisionWarning('zhilian'),
          accountState.recordZhilianOnlineSuccess({
            root: slotDir,
            accountId: '99887766',
            nowMs: lockRaceStartMs + 2_000
          })
        ])
        expect(childRes.code, `child stderr: ${childRes.stderr}`).toBe(0)
        expect(ack1.acknowledged).toBe(true)
        expect(online1.recorded).toBe(true)

        // Verify valid JSON, 0600 permissions, NO leftover lock files, 0 lost kicks, preserved ack & online timestamps!
        const diagFile = path.join(slotDir, 'account-diagnostics.json')
        const diagStat = await fs.stat(diagFile)
        expect(diagStat.mode & 0o777).toBe(0o600)
        expect(fsSync.existsSync(path.join(slotDir, 'account-diagnostics.lock'))).toBe(false)
        expect(fsSync.existsSync(path.join(slotDir, 'account-diagnostics.lock.reclaim.lock'))).toBe(
          false
        )

        const finalDoc = JSON.parse(await fs.readFile(diagFile, 'utf8')) as {
          collisionAcknowledgedAt?: string
          lastVerifiedOnlineAt?: string
          kicks401?: Array<{ credentialFingerprint?: string }>
        }
        expect(finalDoc.collisionAcknowledgedAt).toBe(ack1.collisionAcknowledgedAt)
        expect(finalDoc.lastVerifiedOnlineAt).toBeTruthy()
        const presentFps = new Set((finalDoc.kicks401 ?? []).map((k) => k.credentialFingerprint))
        for (const fp of childFps) {
          expect(presentFps.has(fp), `child kick ${fp.slice(0, 8)} must never be clobbered`).toBe(true)
        }
      } finally {
        host.dispose()
      }
    })
  })

  // -------------------------------------------------------------------------
  // T-540-18 (Round 2 P0-B): Corrupt diagnostics / diagnosticsUnavailable=true stops & upgrade transition
  // -------------------------------------------------------------------------
  it('T-540-18: Round 2 P0-B prevents false collisions on corrupt diagnostics, diagnosticsUnavailable stops, and legacy unkeyed archives', async () => {
    await withTempDir(async (dir) => {
      const nowMs = Date.now()
      const credFp = 'ab'.repeat(32)
      const sha1 = 'cd'.repeat(32)

      // 1. Corrupt account-diagnostics.json + 3 retry stops sharing credentialFingerprint with DIFFERENT retry eventIds
      const corruptDir = path.join(dir, 'corrupt-diag')
      await fs.mkdir(path.join(corruptDir, 'resolved-stops'), { recursive: true })
      await fs.writeFile(path.join(corruptDir, 'account-diagnostics.json'), '{broken-json', 'utf8')
      for (let i = 0; i < 3; i += 1) {
        await writeJson(path.join(corruptDir, 'resolved-stops', `retry-${i}.json`), {
          code: 'ZHILIAN_SESSION_INVALID',
          httpStatus: 401,
          observedAt: new Date(nowMs - (3 - i) * 30_000).toISOString(),
          eventId: `zh401_${nowMs - (3 - i) * 30_000}_retry00000${i}`,
          credentialFingerprint: credFp,
          diagnosticsUnavailable: true
        })
      }
      const corruptHealth = await inspectZhilianHealthSignals(corruptDir, { now: () => nowMs })
      expect(corruptHealth.collision401Count24h).toBe(1)
      expect(corruptHealth.multiDeviceCollision).toBeNull()
      expect(corruptHealth.diagnosticsUnavailable).toBe(true)
      expect(corruptHealth.diagnosticsError?.code).toBe('ACCOUNT_DIAGNOSTICS_CORRUPT')

      // 2. Valid/missing diagnostics + 3 stops carrying diagnosticsUnavailable=true sharing credentialFingerprint
      const degradedDir = path.join(dir, 'degraded-stops')
      for (let i = 0; i < 3; i += 1) {
        await writeJson(path.join(degradedDir, 'resolved-stops', `deg-${i}.json`), {
          code: 'ZHILIAN_SESSION_INVALID',
          httpStatus: 401,
          observedAt: new Date(nowMs - (3 - i) * 20_000).toISOString(),
          eventId: `zh401_fallback_${i}`,
          credentialFingerprint: credFp,
          diagnosticsUnavailable: true
        })
      }
      const degradedHealth = await inspectZhilianHealthSignals(degradedDir, { now: () => nowMs })
      expect(degradedHealth.collision401Count24h).toBe(1)
      expect(degradedHealth.multiDeviceCollision).toBeNull()
      expect(degradedHealth.diagnosticsUnavailable).toBe(true)
      expect(degradedHealth.diagnosticsError?.code).toBe('ACCOUNT_DIAGNOSTICS_UNAVAILABLE')

      // 3. Upgrade transition: old 22ae835 sha-only kick + new credentialFingerprint+sha kick + 2 unkeyed stops 1h apart
      const upgradeDir = path.join(dir, 'upgrade-transition')
      await writeJson(path.join(upgradeDir, 'account-diagnostics.json'), {
        version: 1,
        kicks401: [
          { at: nowMs - 30 * 60_000, sessionFileSha256: sha1 },
          {
            at: nowMs - 25 * 60_000,
            eventId: 'zh401_modern_1',
            credentialFingerprint: credFp,
            sessionFileSha256: sha1
          }
        ]
      })
      await writeJson(path.join(upgradeDir, 'resolved-stops', 'legacy-unkeyed-1.json'), {
        code: 'ZHILIAN_SESSION_INVALID',
        httpStatus: 401,
        stoppedAt: new Date(nowMs - 3 * 3600_000).toISOString()
      })
      await writeJson(path.join(upgradeDir, 'resolved-stops', 'legacy-unkeyed-2.json'), {
        code: 'ZHILIAN_SESSION_INVALID',
        httpStatus: 401,
        stoppedAt: new Date(nowMs - 2 * 3600_000).toISOString()
      })
      const upgradeHealth = await inspectZhilianHealthSignals(upgradeDir, { now: () => nowMs })
      expect(upgradeHealth.collision401Count24h).toBe(1)
      expect(upgradeHealth.multiDeviceCollision).toBeNull()
      expect(upgradeHealth.legacyUnverifiedStopsCount).toBe(2)
    })
  })

  // -------------------------------------------------------------------------
  // T-540-19 (Round 2 P0-C): Common-dir 401 NEVER masks bound-dir 100715; unified bare 100715 detection
  // -------------------------------------------------------------------------
  it('T-540-19: Round 2 P0-C bound-dir 100715 is never masked by common-dir 401 on hydrate/clear (0 whoami, 0 prep, UI risk gate)', async () => {
    await withTempDir(async (dir) => {
      const realDir = fsSync.realpathSync(dir)
      const stateRoot = path.join(realDir, 'state')
      const workspaceDir = path.join(realDir, 'wb-a')
      const commonDir = path.join(stateRoot, 'zhilian-operations')
      const boundDir = path.join(stateRoot, 'zhilian-bound-54019')
      const nowMs = Date.now()

      await fs.mkdir(workspaceDir, { recursive: true, mode: 0o700 })
      await fs.mkdir(commonDir, { recursive: true, mode: 0o700 })
      await fs.mkdir(boundDir, { recursive: true, mode: 0o700 })

      await writeJson(path.join(workspaceDir, '招聘配置', 'zhilian', '当前配置.json'), {
        version: 2,
        platform: 'zhilian',
        accountId: '54019',
        workspaceId: 'ws-54019'
      })
      await writeJson(path.join(commonDir, 'account-state-bindings.json'), {
        version: 1,
        accounts: [
          {
            accountId: '54019',
            workspaceId: 'ws-54019',
            workspaceRoot: workspaceDir,
            directory: boundDir
          }
        ]
      })
      await writeZhilianSessionAtomically({
        filePath: path.join(commonDir, 'session.json'),
        userAgent: 'Chrome/134',
        cookies: [
          { name: 'at', value: 'at-54019', domain: '.zhaopin.com', path: '/' },
          { name: 'rt', value: 'rt-54019', domain: '.zhaopin.com', path: '/' }
        ]
      })

      const seedDualStops = async () => {
        // Common dir has a 401 session-expiry stop; bound dir has a bare 100715 hard stop!
        await writeJson(path.join(commonDir, 'platform-stop.json'), {
          code: 401,
          httpStatus: 401,
          signal: 'ZHILIAN_SESSION_INVALID',
          observedAt: new Date(nowMs - 120_000).toISOString()
        })
        await writeJson(path.join(boundDir, 'platform-stop.json'), {
          code: '100715',
          signal: '100715',
          reason: '账号异常风控 100715',
          observedAt: new Date(nowMs - 60_000).toISOString()
        })
      }

      const invokedSubcmds: string[] = []
      const host = createRecruitingHostPlugin({
        hrWorkspace: workspaceDir,
        platformStateRoot: stateRoot,
        now: () => nowMs,
        sleep: async () => undefined,
        postClearCooldownRangeMs: [20_000, 20_000],
        cliExecutor: async ({ args }) => {
          const sub = args.slice(1, 3).join(' ')
          invokedSubcmds.push(sub)
          if (sub === 'workspace clear-hold') {
            return { exitCode: 1, stdout: '', stderr: 'Unknown subcommand: clear-hold' }
          }
          return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: { cleared: true } }), stderr: '' }
        }
      })

      try {
        await seedDualStops()
        await host.coordinator.hydrateExistingSessionsFromDisk()
        const hydrated = host.coordinator.getStatus('zhilian:default')
        expect(hydrated.state).toBe('intervention_required')
        expect(hydrated.interventionCode).toBe('100715')
        expect(hydrated.workspaceWarning?.isRiskHold).toBe(true)
        expect(hydrated.workspaceWarning?.canClearStop).toBe(true)

        // Clear WITHOUT snapshot (triggers clear-hold -> clear-stop fallback): MUST arm cooldown & invoke 0 whoami / 0 prep!
        const clearedNoSnap = await host.coordinator.clearPlatformStopAndVerify('zhilian')
        expect(clearedNoSnap.archived).toBe(true)
        expect(clearedNoSnap.postClearCooldownUntil).toBeTruthy()
        expect(invokedSubcmds.filter((c) => c.startsWith('whoami'))).toHaveLength(0)
        expect(invokedSubcmds.filter((c) => /doctor|init|bind/.test(c))).toHaveLength(0)
        expect(fsSync.existsSync(path.join(commonDir, 'post-clear-cooldown.json'))).toBe(true)

        // Also clear WITH snapshot when both common 401 & bound 100715 exist -> STILL 0 whoami & 0 prep!
        invokedSubcmds.length = 0
        await seedDualStops()
        const clearedWithSnap = await host.coordinator.clearPlatformStopAndVerify('zhilian', {
          snapshot: {
            url: 'https://rd6.zhaopin.com/app/index',
            userAgent: 'Chrome/134',
            cookies: [
              { name: 'at', value: 'at-54019-2', domain: '.zhaopin.com', path: '/' },
              { name: 'rt', value: 'rt-54019-2', domain: '.zhaopin.com', path: '/' }
            ]
          }
        })
        expect(clearedWithSnap.postClearCooldownUntil).toBeTruthy()
        expect(invokedSubcmds.filter((c) => c.startsWith('whoami'))).toHaveLength(0)
        expect(invokedSubcmds.filter((c) => /doctor|init|bind/.test(c))).toHaveLength(0)

        // UI check: ChannelBrowserTab treats bare '100715' as risk-hold (requires checkbox before calling clearChannelStop, NOT switchChannelMode)
        class MiniHTMLIFrameElement19 extends MiniElement {}
        const prevGlobals = {
          IS_REACT_ACT_ENVIRONMENT: (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT,
          window: (globalThis as Record<string, unknown>).window,
          document: (globalThis as Record<string, unknown>).document,
          EventSource: (globalThis as Record<string, unknown>).EventSource,
          CustomEvent: (globalThis as Record<string, unknown>).CustomEvent,
          HTMLElement: (globalThis as Record<string, unknown>).HTMLElement,
          HTMLIFrameElement: (globalThis as Record<string, unknown>).HTMLIFrameElement,
          Element: (globalThis as Record<string, unknown>).Element,
          Node: (globalThis as Record<string, unknown>).Node,
          Document: (globalThis as Record<string, unknown>).Document,
          Event: (globalThis as Record<string, unknown>).Event
        }
        const fakeWin: Record<string, unknown> = {
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
          HTMLElement: MiniElement,
          HTMLIFrameElement: MiniHTMLIFrameElement19,
          Element: MiniElement,
          Node: MiniNode,
          Document: MiniDocument,
          Event: MiniEvent,
          CustomEvent: MiniEvent,
          localStorage: { getItem: () => null, setItem: () => undefined, removeItem: () => undefined }
        }
        const fakeDoc = new MiniDocument(fakeWin)
        fakeWin.document = fakeDoc
        ;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true
        ;(globalThis as Record<string, unknown>).window = fakeWin
        ;(globalThis as Record<string, unknown>).document = fakeDoc
        ;(globalThis as Record<string, unknown>).EventSource = MiniEventSource
        ;(globalThis as Record<string, unknown>).CustomEvent = MiniEvent
        ;(globalThis as Record<string, unknown>).HTMLElement = MiniElement
        ;(globalThis as Record<string, unknown>).HTMLIFrameElement = MiniHTMLIFrameElement19
        ;(globalThis as Record<string, unknown>).Element = MiniElement
        ;(globalThis as Record<string, unknown>).Node = MiniNode
        ;(globalThis as Record<string, unknown>).Document = MiniDocument
        ;(globalThis as Record<string, unknown>).Event = MiniEvent
        const container = fakeDoc.createElement('div')
        fakeDoc.body.appendChild(container)
        let root: Root | null = null
        try {
          const status100715: ChannelSessionStatus = {
            ...hydrated,
            interventionCode: '100715',
            workspaceWarning: null
          }
          const clearChannelStop = vi.fn().mockResolvedValue({
            archived: true,
            archivedPath: '/tmp/arch.json',
            postClearCooldownUntil: new Date(nowMs + 20_000).toISOString(),
            status: { ...status100715, state: 'human_gui', interventionCode: null, statusVersion: 9 }
          })
          const switchChannelMode = vi.fn()
          const mockApi = {
            getChannels: vi.fn().mockResolvedValue({
              descriptors: DEFAULT_CHANNEL_REGISTRY,
              statuses: [status100715],
              slotStatuses: [status100715],
              disabledPlatforms: []
            }),
            getChannelEventsUrl: () => '/api/recruiting/channels/events',
            clearChannelStop,
            switchChannelMode,
            syncChannelSnapshot: vi.fn()
          } as unknown as RecruitingApiClient

          root = createRoot(container as unknown as Element)
          await act(async () => {
            root!.render(
              createElement(ChannelBrowserTab, {
                apiClient: mockApi,
                singlePlatform: 'zhilian'
              })
            )
            await new Promise((r) => setTimeout(r, 20))
          })
          const checkbox = container.querySelector(
            '[data-testid="zhilian-risk-unlock-confirm-checkbox"]'
          )
          expect(checkbox).not.toBeNull()
        } finally {
          if (root) {
            await act(async () => {
              root!.unmount()
            })
          }
          for (const [k, v] of Object.entries(prevGlobals)) {
            ;(globalThis as Record<string, unknown>)[k] = v
          }
        }
      } finally {
        host.dispose()
      }
    })
  })

  // -------------------------------------------------------------------------
  // T-540-20 (Round 2 P0-D): Persisted 'clearing' blocks 2nd instance & EIO on cooldown write fails closed (HTTP 500)
  // -------------------------------------------------------------------------
  it('T-540-20: Round 2 P0-D persisted clearing blocks concurrent 2nd instance (0 CLI) and EIO fails closed with HTTP 500', async () => {
    await withTempDir(async (dir) => {
      const stateRoot = path.join(dir, 'state')
      const workspaceDir = path.join(dir, 'wb')
      const zlDir = path.join(stateRoot, 'zhilian-operations')
      const nowMs = Date.now()

      await writeZhilianSessionAtomically({
        filePath: path.join(zlDir, 'session.json'),
        userAgent: 'Chrome/134',
        cookies: [
          { name: 'at', value: 'at-p0d', domain: '.zhaopin.com', path: '/' },
          { name: 'rt', value: 'rt-p0d', domain: '.zhaopin.com', path: '/' }
        ]
      })
      await writeJson(path.join(zlDir, 'platform-stop.json'), {
        code: '100715',
        signal: '100715',
        observedAt: new Date(nowMs - 30_000).toISOString()
      })

      let resolveClearHold!: () => void
      const clearHoldEntered = new Promise<void>((resolve) => {
        resolveClearHold = resolve
      })
      let releaseClearHold!: () => void
      const clearHoldGate = new Promise<void>((resolve) => {
        releaseClearHold = resolve
      })

      const host1 = createRecruitingHostPlugin({
        hrWorkspace: workspaceDir,
        platformStateRoot: stateRoot,
        now: () => nowMs,
        sleep: async () => undefined,
        postClearCooldownRangeMs: [20_000, 20_000],
        cliExecutor: async ({ args }) => {
          if (args.includes('clear-hold')) {
            resolveClearHold()
            await clearHoldGate
          }
          return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: { cleared: true } }), stderr: '' }
        }
      })

      let host2CliCalls = 0
      const host2 = createRecruitingHostPlugin({
        hrWorkspace: workspaceDir,
        platformStateRoot: stateRoot,
        now: () => nowMs,
        sleep: async () => undefined,
        cliExecutor: async () => {
          host2CliCalls += 1
          return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: { accountId: 'x' } }), stderr: '' }
        }
      })

      try {
        await host1.coordinator.hydrateExistingSessionsFromDisk()
        const clearPromise = host1.coordinator.clearPlatformStopAndVerify('zhilian')
        await clearHoldEntered

        // Disk MUST already hold state='clearing' BEFORE workspaceClearHold finishes!
        const clearingDoc = JSON.parse(
          await fs.readFile(path.join(zlDir, 'post-clear-cooldown.json'), 'utf8')
        ) as { state?: string; clearingUntilMs?: number }
        expect(clearingDoc.state).toBe('clearing')
        expect(clearingDoc.clearingUntilMs).toBeGreaterThan(nowMs)

        // Second instance starts while host1 is mid-clear-hold -> MUST see clearing & invoke 0 CLI calls!
        await host2.coordinator.hydrateExistingSessionsFromDisk()
        await host2.coordinator.verifyHydratedSessionsLive()
        await expect(host2.cliRunner.channelWhoami('zhilian')).rejects.toThrow(
          /POST_CLEAR_COOLDOWN_ACTIVE|静默冷静期/
        )
        expect(host2CliCalls).toBe(0)

        releaseClearHold()
        const clearDone = await clearPromise
        expect(clearDone.postClearCooldownUntil).toBeTruthy()

        // 2. Simulated EIO when committing final post-clear-cooldown.json -> MUST fail closed (HTTP 500) & stay paused!
        await writeJson(path.join(zlDir, 'platform-stop.json'), {
          code: '100715',
          signal: '100715',
          observedAt: new Date(nowMs - 10_000).toISOString()
        })
        let cooldownRenameCount = 0
        const realRename = fs.rename.bind(fs)
        const renameSpy = vi.spyOn(fs, 'rename').mockImplementation(async (oldPath, newPath) => {
          if (String(newPath).endsWith('post-clear-cooldown.json')) {
            cooldownRenameCount += 1
            // Fail on the 2nd rename (final cooldown commit after clearing marker)
            if (cooldownRenameCount >= 2) {
              const eio = new Error('simulated EIO on post-clear-cooldown.json') as NodeJS.ErrnoException
              eio.code = 'EIO'
              throw eio
            }
          }
          return realRename(oldPath, newPath)
        })
        try {
          const router = createRecruitingHttpRouter({
            configStore: host1.configStore,
            coordinator: host1.coordinator,
            zhiyuClient: host1.zhiyuClient,
            talentPoolStore: host1.talentPoolStore,
            captureBatchStore: host1.captureBatchStore,
            jobPromptStore: host1.jobPromptStore
          })
          const failResp = await router.handleRequest({
            method: 'POST',
            path: '/api/recruiting/channels/zhilian/clear-stop',
            body: { confirmVerified: true }
          })
          expect(failResp.status).toBe(500)
          expect((failResp.body as { error?: { code?: string } }).error?.code).toBe(
            'POST_CLEAR_COOLDOWN_PERSIST_FAILED'
          )
          const stAfterFail = host1.coordinator.getStatus('zhilian:default')
          expect(stAfterFail.state).toBe('intervention_required')
          expect(stAfterFail.protocolAllowed).toBe(false)
        } finally {
          renameSpy.mockRestore()
        }
      } finally {
        host1.dispose()
        host2.dispose()
      }
    })
  })

  // -------------------------------------------------------------------------
  // T-540-21 (Round 2 P1-1): Live-PID lock past 15s is NEVER stolen; pre-commit lock-loss aborts write
  // -------------------------------------------------------------------------
  it('T-540-21: Round 2 P1-1 live local PID lock >15s is never stolen (HTTP 503 timeout) and pre-commit lock loss aborts without overwriting', async () => {
    await withTempDir(async (dir) => {
      const stateRoot = path.join(dir, 'state')
      const clockMs = Date.now() + 10 * 86_400_000 // shifted calendar clock verifies zero hardcoded-date dependency
      const coordinator = new ChannelSessionCoordinator({
        liepinSessionPath: path.join(dir, 'lp.json'),
        hrWorkspace: path.join(dir, 'wb'),
        platformStateRoot: stateRoot,
        now: () => clockMs,
        sleep: async () => undefined,
        diagnosticsLockTimeoutMs: 120
      })

      const slotDir = coordinator.getSlotStateDir('zhilian:default')
      const diagPath = path.join(slotDir, 'account-diagnostics.json')
      const lockPath = path.join(slotDir, 'account-diagnostics.lock')
      const initialDiag = { version: 1, kicks401: [{ at: clockMs - 5_000, eventId: 'ev-keep' }] }
      await writeJson(diagPath, initialDiag)

      // 1. Live local PID lock created 16.9s ago (>15s stale window) MUST NOT be stolen!
      const liveLockPayload = {
        pid: process.pid,
        hostname: os.hostname(),
        createdAt: new Date(Date.now() - 16_900).toISOString(),
        createdAtMs: Date.now() - 16_900,
        token: 'live-holder-token'
      }
      await writeJson(lockPath, liveLockPayload)
      const oldSec = (Date.now() - 16_900) / 1000
      await fs.utimes(lockPath, oldSec, oldSec)

      await expect(coordinator.acknowledgeCollisionWarning('zhilian')).rejects.toMatchObject({
        code: 'ACCOUNT_DIAGNOSTICS_LOCK_TIMEOUT'
      })
      // Original lock & diagnostics file MUST remain 100% untouched!
      const lockAfter = JSON.parse(await fs.readFile(lockPath, 'utf8')) as { token?: string }
      expect(lockAfter.token).toBe('live-holder-token')
      const diagAfterTimeout = JSON.parse(await fs.readFile(diagPath, 'utf8')) as {
        collisionAcknowledgedAt?: string
      }
      expect(diagAfterTimeout.collisionAcknowledgedAt).toBeUndefined()

      // Release live lock and verify pre-commit lock-loss check aborts rename cleanly
      await fs.unlink(lockPath)
      const realWriteFile = fs.writeFile.bind(fs)
      let hijackedOnce = false
      const writeSpy = vi.spyOn(fs, 'writeFile').mockImplementation(async (targetPath, data, opts) => {
        const res = await realWriteFile(targetPath, data, opts)
        if (!hijackedOnce && String(targetPath).includes('.account-diagnostics.json.')) {
          hijackedOnce = true
          // Simulate external lock replacement right before final rename
          await fs.unlink(lockPath).catch(() => undefined)
          await realWriteFile(
            lockPath,
            JSON.stringify({ pid: process.pid, hostname: os.hostname(), token: 'other-owner' }),
            'utf8'
          )
        }
        return res
      })
      try {
        await expect(coordinator.acknowledgeCollisionWarning('zhilian')).rejects.toMatchObject({
          code: 'ACCOUNT_DIAGNOSTICS_LOCK_LOST'
        })
        const diagAfterLoss = JSON.parse(await fs.readFile(diagPath, 'utf8')) as {
          collisionAcknowledgedAt?: string
        }
        expect(diagAfterLoss.collisionAcknowledgedAt).toBeUndefined()
      } finally {
        writeSpy.mockRestore()
        await fs.unlink(lockPath).catch(() => undefined)
      }
    })
  })

  // -------------------------------------------------------------------------
  // T-540-22 (Round 2 P1-2): Bound account B's 100715 stop NEVER leaks into bound account A
  // -------------------------------------------------------------------------
  it('T-540-22: Round 2 P1-2 bound account B 100715 stop never leaks into bound account A on hydrate, refresh, or collision ack', async () => {
    await withTempDir(async (dir) => {
      const realDir = fsSync.realpathSync(dir)
      const stateRoot = path.join(realDir, 'state')
      const commonDir = path.join(stateRoot, 'zhilian-operations')
      const wsA = path.join(realDir, 'wb-A')
      const wsB = path.join(realDir, 'wb-B')
      const dirA = path.join(stateRoot, 'zhilian-bound-A')
      const dirB = path.join(stateRoot, 'zhilian-bound-B')
      const nowMs = Date.now()

      await Promise.all([
        fs.mkdir(wsA, { recursive: true, mode: 0o700 }),
        fs.mkdir(wsB, { recursive: true, mode: 0o700 }),
        fs.mkdir(commonDir, { recursive: true, mode: 0o700 }),
        fs.mkdir(dirA, { recursive: true, mode: 0o700 }),
        fs.mkdir(dirB, { recursive: true, mode: 0o700 })
      ])

      await writeJson(path.join(wsA, '招聘配置', 'zhilian', '当前配置.json'), {
        version: 2,
        platform: 'zhilian',
        accountId: '100001',
        workspaceId: 'ws-id-A'
      })
      await writeJson(path.join(wsB, '招聘配置', 'zhilian', '当前配置.json'), {
        version: 2,
        platform: 'zhilian',
        accountId: '200002',
        workspaceId: 'ws-id-B'
      })
      await writeJson(path.join(commonDir, 'account-state-bindings.json'), {
        version: 1,
        accounts: [
          { accountId: '100001', workspaceId: 'ws-id-A', workspaceRoot: wsA, directory: dirA },
          { accountId: '200002', workspaceId: 'ws-id-B', workspaceRoot: wsB, directory: dirB }
        ]
      })
      await writeZhilianSessionAtomically({
        filePath: path.join(commonDir, 'session.json'),
        userAgent: 'Chrome/134',
        cookies: [
          { name: 'at', value: 'at-A', domain: '.zhaopin.com', path: '/' },
          { name: 'rt', value: 'rt-A', domain: '.zhaopin.com', path: '/' }
        ]
      })

      // Account B has 100715 in dirB AND an account-B-tagged stop in commonDir
      const stopBPath = path.join(dirB, 'platform-stop.json')
      await writeJson(stopBPath, {
        code: '100715',
        signal: '100715',
        accountId: '200002',
        observedAt: new Date(nowMs - 30_000).toISOString()
      })
      await writeJson(path.join(commonDir, 'platform-stop.json'), {
        code: '100715',
        signal: '100715',
        accountId: '200002',
        observedAt: new Date(nowMs - 25_000).toISOString()
      })

      // Account A has ONLY 3x 401 kicks in dirA
      await writeJson(path.join(dirA, 'account-diagnostics.json'), {
        version: 1,
        kicks401: [
          { at: nowMs - 180_000, eventId: 'ev-A1', credentialFingerprint: '11'.repeat(32) },
          { at: nowMs - 120_000, eventId: 'ev-A2', credentialFingerprint: '22'.repeat(32) },
          { at: nowMs - 60_000, eventId: 'ev-A3', credentialFingerprint: '33'.repeat(32) }
        ]
      })

      const hostA = createRecruitingHostPlugin({
        hrWorkspace: wsA,
        platformStateRoot: stateRoot,
        now: () => nowMs,
        sleep: async () => undefined,
        cliExecutor: async () => ({ exitCode: 0, stdout: '{}', stderr: '' })
      })

      try {
        await hostA.coordinator.hydrateExistingSessionsFromDisk()
        const hydratedA = hostA.coordinator.getStatus('zhilian:default')
        expect(hydratedA.state).toBe('human_gui')
        expect(hydratedA.interventionCode).toBeNull()
        expect(hydratedA.workspaceWarning?.code).toBe(MULTI_DEVICE_COLLISION_SUSPECTED_CODE)

        const ackA = await hostA.coordinator.acknowledgeCollisionWarning('zhilian')
        expect(ackA.status.state).toBe('human_gui')
        expect(ackA.status.interventionCode).toBeNull()
        expect(ackA.status.workspaceWarning).toBeNull()
        // Account B's stop file MUST remain 100% untouched!
        expect(fsSync.existsSync(stopBPath)).toBe(true)
      } finally {
        hostA.dispose()
      }
    })
  })

  // -------------------------------------------------------------------------
  // T-540-23 (Round 2 P1-3 & P1-7): +2m skew ack clears via acknowledgedEventIds without swallowing 1s-later events; kicks401={} -> 409
  // -------------------------------------------------------------------------
  it('T-540-23: Round 2 P1-3/P1-7 +2m skew events clear immediately via acknowledgedEventIds without swallowing new events, and non-array kicks401 returns 409', async () => {
    await withTempDir(async (dir) => {
      const stateRoot = path.join(dir, 'state')
      let clockMs = Date.now()
      const host = createRecruitingHostPlugin({
        hrWorkspace: path.join(dir, 'wb'),
        platformStateRoot: stateRoot,
        now: () => clockMs,
        sleep: async () => undefined,
        cliExecutor: async () => ({ exitCode: 0, stdout: '{}', stderr: '' })
      })
      const router = createRecruitingHttpRouter({
        configStore: host.configStore,
        coordinator: host.coordinator,
        zhiyuClient: host.zhiyuClient,
        talentPoolStore: host.talentPoolStore,
        captureBatchStore: host.captureBatchStore,
        jobPromptStore: host.jobPromptStore
      })

      try {
        const slotDir = host.coordinator.getSlotStateDir('zhilian:default')
        const diagPath = path.join(slotDir, 'account-diagnostics.json')

        // 1. Seed 3 events at now + 2m (within +5m clock skew window)
        await writeJson(diagPath, {
          version: 1,
          kicks401: [
            { at: clockMs + 120_000, eventId: 'ev-skew-1', credentialFingerprint: 'a1'.repeat(32) },
            { at: clockMs + 121_000, eventId: 'ev-skew-2', credentialFingerprint: 'a2'.repeat(32) },
            { at: clockMs + 122_000, eventId: 'ev-skew-3', credentialFingerprint: 'a3'.repeat(32) }
          ]
        })
        const beforeAck = await inspectZhilianHealthSignals(slotDir, { now: () => clockMs })
        expect(beforeAck.collision401Count24h).toBe(3)
        expect(beforeAck.multiDeviceCollision?.code).toBe(MULTI_DEVICE_COLLISION_SUSPECTED_CODE)

        const ackRes = await host.coordinator.acknowledgeCollisionWarning('zhilian')
        expect(ackRes.collisionAcknowledgedAt).toBe(new Date(clockMs).toISOString())
        expect(ackRes.remainingCount).toBe(0)
        expect(ackRes.stillActive).toBe(false)

        const savedDoc = JSON.parse(await fs.readFile(diagPath, 'utf8')) as {
          acknowledgedEventIds?: string[]
          kicks401?: Array<Record<string, unknown>>
        }
        expect(savedDoc.acknowledgedEventIds).toEqual(
          expect.arrayContaining(['ev-skew-1', 'ev-skew-2', 'ev-skew-3'])
        )

        // New events occurring just 1..3 seconds AFTER ack MUST NOT be swallowed!
        savedDoc.kicks401!.push(
          { at: clockMs + 1_000, eventId: 'ev-post-1', credentialFingerprint: 'b1'.repeat(32) },
          { at: clockMs + 2_000, eventId: 'ev-post-2', credentialFingerprint: 'b2'.repeat(32) },
          { at: clockMs + 3_000, eventId: 'ev-post-3', credentialFingerprint: 'b3'.repeat(32) }
        )
        await writeJson(diagPath, savedDoc)
        clockMs += 5_000
        const afterNew = await inspectZhilianHealthSignals(slotDir, { now: () => clockMs })
        expect(afterNew.collision401Count24h).toBe(3)
        expect(afterNew.multiDeviceCollision?.code).toBe(MULTI_DEVICE_COLLISION_SUSPECTED_CODE)

        // 2. Structural corruption: kicks401 is {} instead of [] -> HTTP 409 ACCOUNT_DIAGNOSTICS_CORRUPT, raw bytes preserved!
        const badStructRaw = JSON.stringify({ version: 1, kicks401: {}, accountHistory: {} })
        await fs.writeFile(diagPath, badStructRaw, { encoding: 'utf8', mode: 0o600 })
        const badResp = await router.handleRequest({
          method: 'POST',
          path: '/api/recruiting/channels/zhilian/acknowledge-collision',
          body: { slotKey: 'zhilian:default' }
        })
        expect(badResp.status).toBe(409)
        expect((badResp.body as { error?: { code?: string } }).error?.code).toBe(
          'ACCOUNT_DIAGNOSTICS_CORRUPT'
        )
        expect(await fs.readFile(diagPath, 'utf8')).toBe(badStructRaw)
      } finally {
        host.dispose()
      }
    })
  })

  // -------------------------------------------------------------------------
  // T-540-24 (Round 2 P1-4): Late-arriving 100715 in cooldown, syncing=true pill priority, active 401 stop after ack
  // -------------------------------------------------------------------------
  it('T-540-24: Round 2 P1-4 surfaces late 100715 during cooldown, keeps syncing=true below safety pills, and keeps auth-expired on active 401 stop after ack', async () => {
    await withTempDir(async (dir) => {
      const stateRoot = path.join(dir, 'state')
      const zlDir = path.join(stateRoot, 'zhilian-operations')
      const nowMs = Date.now()
      const snap = {
        url: 'https://rd6.zhaopin.com/app/index',
        userAgent: 'Chrome/134',
        cookies: [
          { name: 'at', value: 'at-p14', domain: '.zhaopin.com', path: '/' },
          { name: 'rt', value: 'rt-p14', domain: '.zhaopin.com', path: '/' }
        ]
      }
      await writeZhilianSessionAtomically({
        filePath: path.join(zlDir, 'session.json'),
        cookies: snap.cookies,
        userAgent: snap.userAgent
      })
      // Active cooldown persisted on disk, NO stop at hydration time
      await writeJson(path.join(zlDir, 'post-clear-cooldown.json'), {
        version: 1,
        state: 'cooldown',
        platform: 'zhilian',
        accountId: 'default',
        slotKey: 'zhilian:default',
        postClearCooldownUntil: new Date(nowMs + 25_000).toISOString(),
        untilMs: nowMs + 25_000
      })

      const host = createRecruitingHostPlugin({
        hrWorkspace: path.join(dir, 'wb'),
        platformStateRoot: stateRoot,
        now: () => nowMs,
        sleep: async () => undefined,
        cliExecutor: async () => ({ exitCode: 0, stdout: '{}', stderr: '' })
      })

      try {
        await host.coordinator.hydrateExistingSessionsFromDisk()
        expect(host.coordinator.getStatus('zhilian:default').state).toBe('human_gui')

        // 1. Late-arriving 100715 written to disk AFTER hydration while cooldown is active
        await writeJson(path.join(zlDir, 'platform-stop.json'), {
          code: '100715',
          signal: '100715',
          observedAt: new Date(nowMs).toISOString()
        })
        const syncedLate = await host.coordinator.syncFromBrowserSnapshot('zhilian', snap)
        expect(syncedLate.state).toBe('intervention_required')
        expect(syncedLate.interventionCode).toBe('100715')
        expect(syncedLate.protocolAllowed).toBe(false)
        expect(syncedLate.workspaceWarning?.isRiskHold).toBe(true)

        // 2. formatChannelSyncStatus with syncing=true MUST NEVER mask hard stop, auth expiry, cooldown, or collision!
        const hardStopSyncing = formatChannelSyncStatus('zhilian', syncedLate, true, null, nowMs)
        expect(hardStopSyncing.text).toBe('安全暂停 · 待确认恢复')
        const authExpiredSyncing = formatChannelSyncStatus(
          'zhilian',
          {
            ...syncedLate,
            interventionCode: 'ZHILIAN_SESSION_INVALID',
            interventionReason: '登录会话已失效',
            workspaceWarning: null
          },
          true,
          null,
          nowMs
        )
        expect(authExpiredSyncing.text).toBe('登录已失效 · 请重新扫码')
        const cooldownSyncing = formatChannelSyncStatus(
          'zhilian',
          {
            ...syncedLate,
            state: 'human_gui',
            interventionCode: null,
            interventionReason: null,
            workspaceWarning: null,
            postClearCooldownUntil: new Date(nowMs + 20_000).toISOString()
          },
          true,
          null,
          nowMs
        )
        expect(cooldownSyncing.text).toContain('静默冷静期中')
        const collisionSyncing = formatChannelSyncStatus(
          'zhilian',
          {
            ...syncedLate,
            state: 'human_gui',
            interventionCode: null,
            interventionReason: null,
            postClearCooldownUntil: null,
            workspaceWarning: {
              code: MULTI_DEVICE_COLLISION_SUSPECTED_CODE,
              message: '3x 401'
            }
          },
          true,
          null,
          nowMs
        )
        expect(collisionSyncing.text).toBe('碰撞预警 · 待核查')
        const cleanSyncing = formatChannelSyncStatus(
          'zhilian',
          {
            ...syncedLate,
            state: 'human_gui',
            interventionCode: null,
            interventionReason: null,
            postClearCooldownUntil: null,
            workspaceWarning: null
          },
          true,
          null,
          nowMs
        )
        expect(cleanSyncing.text).toBe('单向同步中…')

        // 3. Active unarchived 401 stop on disk + 3x 401 kicks -> ack collision MUST show auth-expired, NEVER "已同步"!
        const dir2 = path.join(dir, 'active-401')
        const stateRoot2 = path.join(dir2, 'state')
        const zlDir2 = path.join(stateRoot2, 'zhilian-operations')
        await writeZhilianSessionAtomically({
          filePath: path.join(zlDir2, 'session.json'),
          cookies: snap.cookies,
          userAgent: snap.userAgent
        })
        await writeJson(path.join(zlDir2, 'account-diagnostics.json'), {
          version: 1,
          kicks401: [
            { at: nowMs - 180_000, eventId: 'ev-401-1', credentialFingerprint: 'f1'.repeat(32) },
            { at: nowMs - 120_000, eventId: 'ev-401-2', credentialFingerprint: 'f2'.repeat(32) },
            { at: nowMs - 60_000, eventId: 'ev-401-3', credentialFingerprint: 'f3'.repeat(32) }
          ]
        })
        await writeJson(path.join(zlDir2, 'platform-stop.json'), {
          code: 401,
          httpStatus: 401,
          signal: 'ZHILIAN_SESSION_INVALID',
          observedAt: new Date(nowMs - 30_000).toISOString()
        })
        const host2 = createRecruitingHostPlugin({
          hrWorkspace: path.join(dir2, 'wb'),
          platformStateRoot: stateRoot2,
          now: () => nowMs,
          sleep: async () => undefined,
          cliExecutor: async () => ({ exitCode: 0, stdout: '{}', stderr: '' })
        })
        try {
          await host2.coordinator.hydrateExistingSessionsFromDisk()
          const ackWith401 = await host2.coordinator.acknowledgeCollisionWarning('zhilian')
          expect(ackWith401.status.state).toBe('intervention_required')
          expect(ackWith401.status.protocolAllowed).toBe(false)
          const pill = formatChannelSyncStatus('zhilian', ackWith401.status, false, null, nowMs)
          expect(pill.text).toBe('登录已失效 · 请重新扫码')
          expect(pill.text).not.toContain('已同步')
        } finally {
          host2.dispose()
        }
      } finally {
        host.dispose()
      }
    })
  })

  // -------------------------------------------------------------------------
  // T-540-25 (Round 2 P1-5): Stale refreshResidualLockWarnings never emits v3 after ack; versionless status never overwrites v2
  // -------------------------------------------------------------------------
  it('T-540-25: Round 2 P1-5 discards stale refreshResidualLockWarnings after concurrent ack and rejects versionless overwrite of versioned status', async () => {
    await withTempDir(async (dir) => {
      const stateRoot = path.join(dir, 'state')
      const zlDir = path.join(stateRoot, 'zhilian-operations')
      const nowMs = Date.now()
      await writeZhilianSessionAtomically({
        filePath: path.join(zlDir, 'session.json'),
        userAgent: 'Chrome/134',
        cookies: [
          { name: 'at', value: 'at-p15', domain: '.zhaopin.com', path: '/' },
          { name: 'rt', value: 'rt-p15', domain: '.zhaopin.com', path: '/' }
        ]
      })
      await writeJson(path.join(zlDir, 'account-diagnostics.json'), {
        version: 1,
        kicks401: [
          { at: nowMs - 180_000, eventId: 'ev-r1', credentialFingerprint: 'e1'.repeat(32) },
          { at: nowMs - 120_000, eventId: 'ev-r2', credentialFingerprint: 'e2'.repeat(32) },
          { at: nowMs - 60_000, eventId: 'ev-r3', credentialFingerprint: 'e3'.repeat(32) }
        ]
      })

      const host = createRecruitingHostPlugin({
        hrWorkspace: path.join(dir, 'wb'),
        platformStateRoot: stateRoot,
        now: () => nowMs,
        sleep: async () => undefined,
        cliExecutor: async () => ({ exitCode: 0, stdout: '{}', stderr: '' })
      })

      try {
        // Initial status MUST carry statusVersion >= 1
        expect(host.coordinator.getStatus('zhilian:default').statusVersion).toBe(1)

        await host.coordinator.hydrateExistingSessionsFromDisk()
        const hydrated = host.coordinator.getStatus('zhilian:default')
        expect(hydrated.workspaceWarning?.code).toBe(MULTI_DEVICE_COLLISION_SUSPECTED_CODE)

        // Pause refreshResidualLockWarnings mid-read AFTER it has read stale collision warning,
        // then run concurrent acknowledgeCollisionWarning, then resume stale refresh!
        const coordAny = host.coordinator as unknown as {
          inspectResidualLockOrUnresolvedWarning: (target: string) => Promise<unknown>
        }
        const origInspect = coordAny.inspectResidualLockOrUnresolvedWarning.bind(host.coordinator)
        let enteredInspect!: () => void
        const inspectStarted = new Promise<void>((r) => {
          enteredInspect = r
        })
        let resumeInspect!: () => void
        const inspectGate = new Promise<void>((r) => {
          resumeInspect = r
        })
        coordAny.inspectResidualLockOrUnresolvedWarning = async (target: string) => {
          const staleWarn = await origInspect(target)
          enteredInspect()
          await inspectGate
          return staleWarn
        }

        const refreshPromise = host.coordinator.refreshResidualLockWarnings({
          platforms: ['zhilian'],
          force: true
        })
        await inspectStarted
        const ackRes = await host.coordinator.acknowledgeCollisionWarning('zhilian')
        expect(ackRes.status.workspaceWarning).toBeNull()
        const versionAfterAck = ackRes.status.statusVersion!
        resumeInspect()
        await refreshPromise

        const finalStatus = host.coordinator.getStatus('zhilian:default')
        expect(finalStatus.statusVersion).toBe(versionAfterAck)
        expect(finalStatus.workspaceWarning).toBeNull()

        // Client monotonic guard: versionless incoming status MUST NEVER overwrite a versioned status!
        const versioned: ChannelSessionStatus = {
          ...finalStatus,
          state: 'human_gui',
          statusVersion: 2
        }
        const versionlessLoggedOut: ChannelSessionStatus = {
          ...finalStatus,
          state: 'logged_out',
          statusVersion: undefined
        }
        expect(shouldAcceptIncomingSlotStatus(versioned, versionlessLoggedOut)).toBe(false)
        const merged = mergeSlotStatusMapMonotonic(
          { 'zhilian:default': versioned },
          [['zhilian:default', versionlessLoggedOut]]
        )
        expect(merged.nextMap['zhilian:default']?.state).toBe('human_gui')
        expect(merged.nextMap['zhilian:default']?.statusVersion).toBe(2)
      } finally {
        host.dispose()
      }
    })
  })

  // -------------------------------------------------------------------------
  // T-540-26 (Round 2 P1-6 & P2-4): 51job delayed registerBrowserSource crossing clear -> 0 fetch & null lastSyncedAt; P2-4 sanitized log
  // -------------------------------------------------------------------------
  it('T-540-26: Round 2 P1-6/P2-4 51job delayed browserSource crossing clear triggers 0 fetch, preserves null lastSyncedAt with no file, and logs non-cooldown probe errors', async () => {
    await withTempDir(async (dir) => {
      const stateRoot = path.join(dir, 'state')
      const job51Dir = path.join(stateRoot, '51job-operations')
      const job51SessionPath = path.join(dir, 'sessions', '51job.json')
      let clockMs = Date.now()
      let fetchCalls = 0
      let clearStarted = false
      let postClearCliCalls = 0

      await writeJson(path.join(job51Dir, 'platform-stop.json'), {
        code: 'FIFTYONEJOB_RISK_BLOCKED',
        signal: 'FIFTYONEJOB_RISK_BLOCKED',
        observedAt: new Date(clockMs - 10_000).toISOString()
      })

      const host = createRecruitingHostPlugin({
        hrWorkspace: path.join(dir, 'wb'),
        platformStateRoot: stateRoot,
        platformSessionPaths: { '51job': job51SessionPath },
        now: () => clockMs,
        sleep: async () => undefined,
        postClearCooldownRangeMs: [20_000, 20_000],
        fetchImpl: async () => {
          fetchCalls += 1
          return new Response(JSON.stringify({ status: '1' }), { status: 200 })
        },
        cliExecutor: async ({ args }) => {
          if (clearStarted && !args.includes('clear-hold') && !args.includes('clear-stop')) {
            postClearCliCalls += 1
          }
          return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: { cleared: true } }), stderr: '' }
        }
      })

      try {
        let cookiesEntered!: () => void
        const cookiesStarted = new Promise<void>((r) => {
          cookiesEntered = r
        })
        let releaseCookies!: () => void
        const cookiesGate = new Promise<void>((r) => {
          releaseCookies = r
        })

        const valid51jobCookies = [
          { name: 'FormalT', value: 'tok-51-formal-valid', domain: '.51job.com', path: '/' },
          { name: 'guid', value: 'g-51', domain: '.51job.com', path: '/' }
        ]

        // Control: WITHOUT clearPlatformStopAndVerify (no cooldown), valid 51job cookies (`FormalT`)
        // genuinely reach the mocked token-exchange fetch (`controlFetchCalls === 1`)!
        let controlFetchCalls = 0
        const controlHost = createRecruitingHostPlugin({
          hrWorkspace: path.join(dir, 'wb-control'),
          platformStateRoot: path.join(dir, 'state-control'),
          platformSessionPaths: { '51job': path.join(dir, 'sessions', '51job-control.json') },
          now: () => clockMs,
          sleep: async () => undefined,
          fetchImpl: async () => {
            controlFetchCalls += 1
            return new Response(
              JSON.stringify({
                status: '1',
                data: {
                  ehireToken: 'etok-ctrl',
                  jwtToken: 'jtok-ctrl',
                  hruid: 'hr-51-ctrl',
                  ctmid: 'ctm-51-ctrl',
                  hruser: 'ctrl-hr'
                }
              }),
              { status: 200, headers: { 'content-type': 'application/json' } }
            )
          },
          cliExecutor: async () => ({ exitCode: 0, stdout: JSON.stringify({ ok: true }), stderr: '' })
        })
        try {
          controlHost.coordinator.registerBrowserSource('51job', {
            getCookies: async () => valid51jobCookies,
            getUserAgent: () => 'Chrome/134'
          })
          await controlHost.coordinator.syncFromBrowserInHumanMode('51job')
          expect(controlFetchCalls).toBe(1)
        } finally {
          controlHost.dispose()
        }

        host.coordinator.registerBrowserSource('51job', {
          async getCookies() {
            cookiesEntered()
            await cookiesGate
            return valid51jobCookies
          },
          getUserAgent() {
            return 'Chrome/134'
          }
        })

        // Start sync BEFORE clearPlatformStopAndVerify; pause inside getCookies() while clear arms cooldown!
        const syncPromise = host.coordinator.syncFromBrowserInHumanMode('51job')
        await cookiesStarted
        clearStarted = true
        const clearRes = await host.coordinator.clearPlatformStopAndVerify('51job')
        expect(clearRes.postClearCooldownUntil).toBeTruthy()
        releaseCookies()

        const syncedStatus = await syncPromise
        // Strictly 0 fetch & 0 post-clear CLI calls even though browserSource started before clear!
        expect(fetchCalls).toBe(0)
        expect(postClearCliCalls).toBe(0)
        // Because NO verified local 51job session file exists on disk, lastSyncedAt MUST remain null!
        expect(fsSync.existsSync(job51SessionPath)).toBe(false)
        expect(syncedStatus.lastSyncedAt).toBeNull()

        // After cooldown expires, top-bar pill MUST NOT falsely show "已同步"!
        clockMs += 25_000
        const pillAfterCooldown = formatChannelSyncStatus('51job', syncedStatus, false, null, clockMs)
        expect(pillAfterCooldown.synced).toBe(false)
        expect(pillAfterCooldown.text).not.toContain('已同步')

        // P2-4: verifyHydratedSessionsLive logs sanitized warning on unexpected non-cooldown error
        const zlDir = path.join(stateRoot, 'zhilian-operations')
        await writeZhilianSessionAtomically({
          filePath: path.join(zlDir, 'session.json'),
          userAgent: 'Chrome/134',
          cookies: [
            { name: 'at', value: 'at-p24', domain: '.zhaopin.com', path: '/' },
            { name: 'rt', value: 'rt-p24', domain: '.zhaopin.com', path: '/' }
          ]
        })
        await host.coordinator.hydrateExistingSessionsFromDisk()
        host.coordinator.registerProtocolClient('zhilian', {
          async whoami() {
            throw new Error('unexpected crash cookie=secret_tok_999 phone 13800138000')
          },
          async quota() {
            throw new Error('unused')
          },
          abortActive: () => undefined
        })
        const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
        try {
          await host.coordinator.verifyHydratedSessionsLive()
          expect(warnSpy).toHaveBeenCalled()
          const logged = String(warnSpy.mock.calls[0]?.[0] ?? '')
          expect(logged).toContain('[recruiting:verifyHydratedSessionsLive]')
          expect(logged).not.toContain('secret_tok_999')
          expect(logged).not.toContain('13800138000')
        } finally {
          warnSpy.mockRestore()
        }
      } finally {
        host.dispose()
      }
    })
  })

  // -------------------------------------------------------------------------
  // T-540-27 (Round 3 Phase 2 Real Dual-Repo E2E with vendor/recruiting-skills@975fcb9):
  //   - P0-A: 3x same snapshot + 401 with interleaved IDENTITY_UNVERIFIED & IDENTITY_MISMATCH -> both count 1
  //   - P0-B: corrupt diagnostics + 3x CLI 401 -> diagnosticsUnavailable:true, eventId:null, no false collision,
  //           raw corrupt file preserved; plus Round 1 sha-only upgrade merges to 1 across both repos
  //   - P1-1: live two-process lock contention (CLI recordZhilian401Kick vs DSH HTTP acknowledge-collision)
  //           + live PID never stolen even past staleMs -> 0 lost ack, 0 lost kicks
  //   - P1-3 & P1-7: +2m skew events acked via HTTP acknowledgedEventIds (preserving lastVerifiedOnlineBy*)
  //           -> both repos immediately count 0 & 1s-later new events count 3; kicks401:{} rejected by both
  // -------------------------------------------------------------------------
  it('T-540-27: real dual-repo E2E with bundled vendor/recruiting-skills@975fcb9 verifies P0-A, P0-B, P1-1, and P1-3/P1-7 end-to-end', async () => {
    const vendorRoot = path.join(PKG_ROOT, 'vendor', 'recruiting-skills')
    const accountStatePath = path.join(
      vendorRoot,
      'packages',
      'zhilian',
      'scripts',
      'account-state.mjs'
    )
    const zhilianScriptPath = path.join(
      vendorRoot,
      'packages',
      'zhilian',
      'scripts',
      'zhilian.mjs'
    )
    const manifestPath = path.join(vendorRoot, 'cli-bundle-manifest.json')
    expect(fsSync.existsSync(accountStatePath)).toBe(true)
    expect(fsSync.existsSync(zhilianScriptPath)).toBe(true)
    const manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8')) as { commitSha?: string }
    expect(['6ede342625a4', '7d2bd4a53574']).toContain(manifest.commitSha)

    const accountState = (await import(pathToFileURL(accountStatePath).href)) as {
      computeZhilianCredentialFingerprint: (input: unknown) => string | null
      recordZhilian401Kick: (opts: Record<string, unknown>) => Promise<{
        recorded: boolean
        eventId: string | null
        count24h: number
        warning: { code: string } | null
      }>
      recordZhilianOnlineSuccess: (opts: Record<string, unknown>) => Promise<{
        recorded: boolean
        lastVerifiedOnlineAt: string | null
      }>
      inspectZhilianCollisionDiagnostics: (opts: { root: string; nowMs?: number }) => {
        kicks401In24h: number
        warnings: Array<{ code: string }>
        acknowledgedEventIds?: string[]
        collisionAcknowledgedAt?: string | null
      }
    }
    const zhilianMod = (await import(pathToFileURL(zhilianScriptPath).href)) as {
      guardedRequest: (opts: Record<string, unknown>) => Promise<Record<string, unknown>>
    }

    await withTempDir(async (dir) => {
      const stateRoot = path.join(dir, 'state')
      const workspaceDir = path.join(dir, 'wb')
      const slotDir = path.join(stateRoot, 'zhilian-operations')
      const sessionFile = path.join(slotDir, 'session.json')
      let clockMs = Date.now()

      const makeJsonResp = (status: number, body: unknown) =>
        new Response(JSON.stringify(body), {
          status,
          headers: { 'content-type': 'application/json' }
        })

      // ---------------------------------------------------------------------
      // 1. P0-A Cross-Repo: writeZhilianSessionAtomically 3x same snapshot + bundled CLI 401
      //    interleaved with IDENTITY_UNVERIFIED & IDENTITY_MISMATCH 200 /api/session responses
      //    -> BOTH upstream & DSH strictly count 1 (NEVER inflated to 3!)
      // ---------------------------------------------------------------------
      const sameCookies = [
        { name: 'at', value: 'p0a-same-at-975fcb9', domain: '.zhaopin.com', path: '/' },
        { name: 'rt', value: 'p0a-same-rt-975fcb9', domain: '.zhaopin.com', path: '/' },
        { name: 'x-zp-device-id', value: 'mac-hr-p0a', domain: '.zhaopin.com', path: '/' }
      ]
      let p0aCredFp = ''

      for (let i = 0; i < 3; i += 1) {
        clockMs += 5_000
        const wRes = await writeZhilianSessionAtomically({
          filePath: sessionFile,
          cookies: sameCookies,
          userAgent: 'Chrome/134',
          nowMs: clockMs
        })
        const credFp = accountState.computeZhilianCredentialFingerprint(sessionFile)!
        expect(credFp).toMatch(/^[0-9a-f]{64}$/)
        if (!p0aCredFp) p0aCredFp = credFp
        expect(credFp).toBe(p0aCredFp)

        let caughtErr: { code?: string; eventId?: string } | null = null
        try {
          await zhilianMod.guardedRequest({
            client: {
              cookie: 'at=p0a-same-at-975fcb9; rt=p0a-same-rt-975fcb9',
              deviceId: 'mac-hr-p0a',
              userAgent: 'Chrome/134',
              credentialFingerprint: credFp
            },
            spec: { method: 'GET', pathname: 'session', pageCode: '4206' },
            buildHeaders: () => ({ 'user-agent': 'Chrome/134' }),
            root: slotDir,
            accountId: 'expected-acc-1001',
            fetchImpl: async () => makeJsonResp(401, { code: 401, message: 'unauthorized' }),
            minInterval: 0,
            sleepFn: async () => undefined,
            nowFn: () => clockMs,
            sessionFile,
            sessionFileSha256: wRes.sha256,
            credentialFingerprint: credFp,
            deviceId: 'mac-hr-p0a'
          })
        } catch (err) {
          caughtErr = err as { code?: string; eventId?: string }
        }
        expect(caughtErr).not.toBeNull()
        expect(caughtErr?.eventId).toMatch(/^zh401_/)

        await archivePlatformStopFile('zhilian', {
          archivedBy: 'auto-relogin-sync',
          reason: `p0a-archive-${i}`,
          stateRootOverride: stateRoot
        })

        // Between kicks, simulate HTTP 200 /api/session returning IDENTITY_UNVERIFIED (i=0)
        // and IDENTITY_MISMATCH (i=1, wrong staffId) -> MUST NOT poison online recovery!
        if (i === 0) {
          clockMs += 2_000
          await zhilianMod.guardedRequest({
            client: {
              cookie: 'at=p0a-same-at-975fcb9; rt=p0a-same-rt-975fcb9',
              deviceId: 'mac-hr-p0a',
              userAgent: 'Chrome/134',
              credentialFingerprint: credFp
            },
            spec: { method: 'GET', pathname: 'session', pageCode: '4206' },
            buildHeaders: () => ({ 'user-agent': 'Chrome/134' }),
            root: slotDir,
            accountId: 'expected-acc-1001',
            fetchImpl: async () =>
              makeJsonResp(200, { code: 200, data: { isLoggedIn: true, staff: {}, org: {} } }),
            minInterval: 0,
            sleepFn: async () => undefined,
            nowFn: () => clockMs,
            sessionFile,
            credentialFingerprint: credFp
          })
        } else if (i === 1) {
          clockMs += 2_000
          await zhilianMod.guardedRequest({
            client: {
              cookie: 'at=p0a-same-at-975fcb9; rt=p0a-same-rt-975fcb9',
              deviceId: 'mac-hr-p0a',
              userAgent: 'Chrome/134',
              credentialFingerprint: credFp
            },
            spec: { method: 'GET', pathname: 'session', pageCode: '4206' },
            buildHeaders: () => ({ 'user-agent': 'Chrome/134' }),
            root: slotDir,
            accountId: 'expected-acc-1001',
            fetchImpl: async () =>
              makeJsonResp(200, {
                code: 200,
                data: {
                  isLoggedIn: true,
                  staff: { staffId: 'wrong-other-acc-9999' },
                  org: { orgId: 'org-other' }
                }
              }),
            minInterval: 0,
            sleepFn: async () => undefined,
            nowFn: () => clockMs,
            sessionFile,
            credentialFingerprint: credFp
          })
        }
      }

      const rsP0A = accountState.inspectZhilianCollisionDiagnostics({ root: slotDir, nowMs: clockMs })
      const dshP0A = await inspectZhilianHealthSignals(slotDir, { now: () => clockMs })
      expect(rsP0A.kicks401In24h).toBe(1)
      expect(rsP0A.warnings.some((w) => w.code === MULTI_DEVICE_COLLISION_SUSPECTED_CODE)).toBe(false)
      expect(dshP0A.collision401Count24h).toBe(1)
      expect(dshP0A.multiDeviceCollision).toBeNull()

      // ---------------------------------------------------------------------
      // 2. P0-B Cross-Repo:
      //    (a) Corrupt account-diagnostics.json + bundled CLI 3x 401 -> stops have
      //        diagnosticsUnavailable: true, eventId: null; DSH does NOT false-alert & preserves bytes
      //    (b) Round 1 legacy sha-only kick upgraded by new bundled CLI -> BOTH repos count 1
      // ---------------------------------------------------------------------
      const corruptStateRoot = path.join(dir, 'state-p0b-corrupt')
      const corruptDir = path.join(corruptStateRoot, 'zhilian-operations')
      await fs.mkdir(corruptDir, { recursive: true, mode: 0o700 })
      const corruptDiagPath = path.join(corruptDir, 'account-diagnostics.json')
      const rawCorruptBytes = '{corrupt-p0b-preserve-me'
      await fs.writeFile(corruptDiagPath, rawCorruptBytes, { encoding: 'utf8', mode: 0o600 })

      for (let i = 0; i < 3; i += 1) {
        clockMs += 5_000
        let errObj: {
          diagnosticsUnavailable?: boolean
          diagnosticsError?: { code?: string }
          eventId?: string
        } | null = null
        try {
          await zhilianMod.guardedRequest({
            client: {
              cookie: 'at=p0a-same-at-975fcb9; rt=p0a-same-rt-975fcb9',
              deviceId: 'mac-hr-p0a',
              userAgent: 'Chrome/134',
              credentialFingerprint: p0aCredFp
            },
            spec: { method: 'GET', pathname: 'session', pageCode: '4206' },
            buildHeaders: () => ({ 'user-agent': 'Chrome/134' }),
            root: corruptDir,
            fetchImpl: async () => makeJsonResp(401, { code: 401, message: 'unauthorized' }),
            minInterval: 0,
            sleepFn: async () => undefined,
            nowFn: () => clockMs,
            credentialFingerprint: p0aCredFp,
            deviceId: 'mac-hr-p0a'
          })
        } catch (err) {
          errObj = err as {
            diagnosticsUnavailable?: boolean
            diagnosticsError?: { code?: string }
            eventId?: string
          }
        }
        expect(errObj?.diagnosticsUnavailable).toBe(true)
        expect(errObj?.diagnosticsError?.code).toBe('ACCOUNT_DIAGNOSTICS_CORRUPT')
        expect(errObj?.eventId).toBeUndefined()

        const stopRaw = JSON.parse(
          await fs.readFile(path.join(corruptDir, 'platform-stop.json'), 'utf8')
        ) as { diagnosticsUnavailable?: boolean; eventId?: unknown; diagnosticsError?: { code?: string } }
        expect(stopRaw.diagnosticsUnavailable).toBe(true)
        expect(stopRaw.eventId).toBeNull()
        expect(stopRaw.diagnosticsError?.code).toBe('ACCOUNT_DIAGNOSTICS_CORRUPT')

        if (i < 2) {
          await archivePlatformStopFile('zhilian', {
            archivedBy: 'auto-relogin-sync',
            reason: `p0b-corrupt-arch-${i}`,
            stateRootOverride: corruptStateRoot
          })
        }
      }

      // Corrupt original bytes preserved untouched & DSH reports count=1 with NO false collision!
      expect(await fs.readFile(corruptDiagPath, 'utf8')).toBe(rawCorruptBytes)
      const dshCorruptP0B = await inspectZhilianHealthSignals(corruptDir, { now: () => clockMs })
      expect(dshCorruptP0B.collision401Count24h).toBe(1)
      expect(dshCorruptP0B.multiDeviceCollision).toBeNull()
      expect(dshCorruptP0B.diagnosticsUnavailable).toBe(true)
      expect(dshCorruptP0B.diagnosticsError?.code).toBe('ACCOUNT_DIAGNOSTICS_CORRUPT')

      // (b) Round 1 legacy sha-only kick upgraded by new bundled CLI + 2 unkeyed stops 1h apart -> count=1 in BOTH repos
      const upgradeDir = path.join(dir, 'state-p0b-upgrade', 'zhilian-operations')
      const legacySha = 'ef'.repeat(32)
      await writeJson(path.join(upgradeDir, 'account-diagnostics.json'), {
        version: 1,
        kicks401: [
          { at: clockMs - 600_000, sessionFileSha256: legacySha },
          { at: clockMs - 500_000, sessionFileSha256: legacySha }
        ]
      })
      await writeJson(path.join(upgradeDir, 'resolved-stops', 'old-unkeyed-1.json'), {
        code: 'ZHILIAN_SESSION_INVALID',
        httpStatus: 401,
        stoppedAt: new Date(clockMs - 7_200_000).toISOString()
      })
      await writeJson(path.join(upgradeDir, 'resolved-stops', 'old-unkeyed-2.json'), {
        code: 'ZHILIAN_SESSION_INVALID',
        httpStatus: 401,
        stoppedAt: new Date(clockMs - 3_600_000).toISOString()
      })
      await accountState.recordZhilian401Kick({
        root: upgradeDir,
        credentialFingerprint: p0aCredFp,
        sessionFileSha256: legacySha,
        endpoint: 'session',
        nowMs: clockMs
      })
      const rsUpgrade = accountState.inspectZhilianCollisionDiagnostics({
        root: upgradeDir,
        nowMs: clockMs
      })
      const dshUpgrade = await inspectZhilianHealthSignals(upgradeDir, { now: () => clockMs })
      expect(rsUpgrade.kicks401In24h).toBe(1)
      expect(dshUpgrade.collision401Count24h).toBe(1)
      expect(dshUpgrade.multiDeviceCollision).toBeNull()
      expect(dshUpgrade.legacyUnverifiedStopsCount).toBe(2)

      // ---------------------------------------------------------------------
      // 3. P1-1 + P1-3 + P1-7 Cross-Repo:
      //    Real dual-process lock contention (child CLI recordZhilian401Kick vs DSH HTTP acknowledge-collision)
      //    + live PID never stolen past staleMs + +2m skew ack preserving lastVerifiedOnlineBy* + kicks401:{} 409
      // ---------------------------------------------------------------------
      const raceStateRoot = path.join(dir, 'state-p1-race')
      const raceSlotDir = path.join(raceStateRoot, 'zhilian-operations')
      let raceClockMs = Date.now()
      const host = createRecruitingHostPlugin({
        hrWorkspace: workspaceDir,
        platformStateRoot: raceStateRoot,
        now: () => raceClockMs,
        sleep: async () => undefined,
        cliExecutor: async () => ({ exitCode: 0, stdout: '{}', stderr: '' })
      })
      const router = createRecruitingHttpRouter({
        configStore: host.configStore,
        coordinator: host.coordinator,
        zhiyuClient: host.zhiyuClient,
        talentPoolStore: host.talentPoolStore,
        captureBatchStore: host.captureBatchStore,
        jobPromptStore: host.jobPromptStore
      })

      try {
        // Seed scoped online recovery records (P0-A fields) via bundled account-state.mjs
        const onlineFp = '99'.repeat(32)
        await accountState.recordZhilianOnlineSuccess({
          root: raceSlotDir,
          accountId: 'acc-975',
          credentialFingerprint: onlineFp,
          nowMs: raceClockMs - 30_000
        })
        await accountState.recordZhilianOnlineSuccess({
          root: raceSlotDir,
          accountId: 'acc-975-only',
          nowMs: raceClockMs - 20_000
        })

        // P1-1: Verify bundled CLI NEVER steals a live-PID lock even when staleMs=10ms and lock is 100ms old!
        const raceLockPath = path.join(raceSlotDir, 'account-diagnostics.lock')
        await writeJson(raceLockPath, {
          pid: process.pid,
          hostname: os.hostname(),
          token: 'live-dsh-lock-token',
          createdAt: new Date(Date.now() - 100).toISOString(),
          createdAtMs: Date.now() - 100
        })
        await expect(
          accountState.recordZhilian401Kick({
            root: raceSlotDir,
            credentialFingerprint: 'aa'.repeat(32),
            endpoint: 'live-lock-guard',
            nowMs: raceClockMs,
            lockOptions: { staleMs: 10, timeoutMs: 120 }
          })
        ).rejects.toMatchObject({ code: 'ACCOUNT_DIAGNOSTICS_LOCK_TIMEOUT' })
        // Lock owned by live process MUST still be intact!
        expect(
          (JSON.parse(await fs.readFile(raceLockPath, 'utf8')) as { token?: string }).token
        ).toBe('live-dsh-lock-token')
        await fs.unlink(raceLockPath)

        // Real two-process lock contention: child Node runs 4 bundled recordZhilian401Kick calls
        // while main process sends HTTP POST /api/recruiting/channels/zhilian/acknowledge-collision!
        const childFps = Array.from({ length: 4 }, (_, idx) =>
          createHash('sha256').update(`r3-child-fp-${idx}`).digest('hex')
        )
        const childProc = spawn(
          process.execPath,
          [
            '--input-type=module',
            '-e',
            `import { pathToFileURL } from 'node:url';
             const m = await import(pathToFileURL(process.env.ACCT_STATE_MOD).href);
             const fps = JSON.parse(process.env.CHILD_FPS);
             const baseMs = Number(process.env.BASE_MS);
             for (let i = 0; i < fps.length; i += 1) {
               await m.recordZhilian401Kick({
                 root: process.env.SLOT_DIR,
                 credentialFingerprint: fps[i],
                 endpoint: 'r3-child-race-' + i,
                 nowMs: baseMs + i * 50
               });
             }`
          ],
          {
            env: {
              ...process.env,
              ACCT_STATE_MOD: accountStatePath,
              SLOT_DIR: raceSlotDir,
              CHILD_FPS: JSON.stringify(childFps),
              BASE_MS: String(raceClockMs)
            },
            stdio: ['ignore', 'pipe', 'pipe']
          }
        )
        const childDone = new Promise<{ code: number | null; stderr: string }>((resolve) => {
          let stderr = ''
          childProc.stderr.on('data', (c) => {
            stderr += String(c)
          })
          childProc.once('exit', (code) => resolve({ code, stderr }))
        })

        const [childRes, httpAckRes] = await Promise.all([
          childDone,
          router.handleRequest({
            method: 'POST',
            path: '/api/recruiting/channels/zhilian/acknowledge-collision',
            body: { slotKey: 'zhilian:default' }
          })
        ])
        expect(childRes.code, `child stderr: ${childRes.stderr}`).toBe(0)
        expect(httpAckRes.status).toBe(200)

        const raceDoc = JSON.parse(
          await fs.readFile(path.join(raceSlotDir, 'account-diagnostics.json'), 'utf8')
        ) as {
          collisionAcknowledgedAt?: string
          lastVerifiedOnlineByFingerprint?: Record<string, { at?: string; accountId?: string }>
          lastVerifiedOnlineByAccount?: Record<string, string>
          kicks401?: Array<{ credentialFingerprint?: string }>
        }
        expect(raceDoc.collisionAcknowledgedAt).toBeTruthy()
        // P0-A fields MUST be preserved across DSH HTTP ack!
        expect(raceDoc.lastVerifiedOnlineByFingerprint?.[onlineFp]?.accountId).toBe('acc-975')
        expect(raceDoc.lastVerifiedOnlineByAccount?.['acc-975-only']).toBeTruthy()
        const seenChildFps = new Set((raceDoc.kicks401 ?? []).map((k) => k.credentialFingerprint))
        for (const fp of childFps) {
          expect(seenChildFps.has(fp)).toBe(true)
        }

        // P1-3 Cross-Repo: Establish clean baseline via HTTP ack after the concurrent race,
        // then bundled CLI produces 3x +2m skewed kicks -> DSH HTTP ack writes
        // acknowledgedEventIds -> BOTH repos immediately count 0, and 3 brand-new kicks 1s later count 3!
        raceClockMs += 10_000
        const baselineAckResp = await router.handleRequest({
          method: 'POST',
          path: '/api/recruiting/channels/zhilian/acknowledge-collision',
          body: { slotKey: 'zhilian:default' }
        })
        expect(baselineAckResp.status).toBe(200)
        expect(
          accountState.inspectZhilianCollisionDiagnostics({ root: raceSlotDir, nowMs: raceClockMs })
            .kicks401In24h
        ).toBe(0)

        const skewStartMs = raceClockMs + 60_000
        raceClockMs = skewStartMs
        for (let i = 0; i < 3; i += 1) {
          await accountState.recordZhilian401Kick({
            root: raceSlotDir,
            credentialFingerprint: createHash('sha256').update(`skew-fp-${i}`).digest('hex'),
            endpoint: 'skew-test',
            nowMs: skewStartMs + 120_000 + i * 1_000
          })
        }
        expect(
          accountState.inspectZhilianCollisionDiagnostics({ root: raceSlotDir, nowMs: raceClockMs })
            .kicks401In24h
        ).toBe(3)
        expect(
          (await inspectZhilianHealthSignals(raceSlotDir, { now: () => raceClockMs }))
            .collision401Count24h
        ).toBe(3)

        const skewAckResp = await router.handleRequest({
          method: 'POST',
          path: '/api/recruiting/channels/zhilian/acknowledge-collision',
          body: { slotKey: 'zhilian:default' }
        })
        expect(skewAckResp.status).toBe(200)
        const skewAckData = (skewAckResp.body as {
          data?: { remainingCount?: number; stillActive?: boolean }
        }).data
        expect(skewAckData?.remainingCount).toBe(0)
        expect(skewAckData?.stillActive).toBe(false)
        expect(
          accountState.inspectZhilianCollisionDiagnostics({ root: raceSlotDir, nowMs: raceClockMs })
            .kicks401In24h
        ).toBe(0)
        expect(
          (await inspectZhilianHealthSignals(raceSlotDir, { now: () => raceClockMs }))
            .collision401Count24h
        ).toBe(0)

        // 1s later: 3 brand-new kicks MUST NOT be swallowed in EITHER repo!
        for (let i = 0; i < 3; i += 1) {
          await accountState.recordZhilian401Kick({
            root: raceSlotDir,
            credentialFingerprint: createHash('sha256').update(`post-skew-fp-${i}`).digest('hex'),
            endpoint: 'post-skew',
            nowMs: skewStartMs + 1_000 + i * 500
          })
        }
        raceClockMs = skewStartMs + 5_000
        expect(
          accountState.inspectZhilianCollisionDiagnostics({ root: raceSlotDir, nowMs: raceClockMs })
            .kicks401In24h
        ).toBe(3)
        const dshPostSkew = await inspectZhilianHealthSignals(raceSlotDir, {
          now: () => raceClockMs
        })
        expect(dshPostSkew.collision401Count24h).toBe(3)
        expect(dshPostSkew.multiDeviceCollision?.code).toBe(MULTI_DEVICE_COLLISION_SUSPECTED_CODE)

        // P1-7 Cross-Repo: kicks401: {} rejected by BOTH bundled CLI and DSH HTTP route with original bytes preserved!
        const raceDiagPath = path.join(raceSlotDir, 'account-diagnostics.json')
        const badStruct = JSON.stringify({ version: 1, kicks401: {}, accountHistory: {} })
        await fs.writeFile(raceDiagPath, badStruct, { encoding: 'utf8', mode: 0o600 })
        await expect(
          accountState.recordZhilian401Kick({
            root: raceSlotDir,
            credentialFingerprint: 'bb'.repeat(32),
            nowMs: raceClockMs
          })
        ).rejects.toMatchObject({ code: 'ACCOUNT_DIAGNOSTICS_CORRUPT' })
        const badHttpResp = await router.handleRequest({
          method: 'POST',
          path: '/api/recruiting/channels/zhilian/acknowledge-collision',
          body: { slotKey: 'zhilian:default' }
        })
        expect(badHttpResp.status).toBe(409)
        expect((badHttpResp.body as { error?: { code?: string } }).error?.code).toBe(
          'ACCOUNT_DIAGNOSTICS_CORRUPT'
        )
        expect(await fs.readFile(raceDiagPath, 'utf8')).toBe(badStruct)
      } finally {
        host.dispose()
      }
    })
  })

  // -------------------------------------------------------------------------
  // T-540-28 (Round 4 P0-1): Round 1 upgrade rewriting updatedAt (1x/2x legacy sha-only + modern 401)
  // MUST count 1 in BOTH repos and NEVER trigger false MULTI_DEVICE_COLLISION_SUSPECTED
  // -------------------------------------------------------------------------
  it('T-540-28: Round 4 P0-1 single-machine upgrade with updatedAt-mutated sessionFileSha256 counts 1 in both repos (no false collision)', async () => {
    const vendorRoot = path.join(PKG_ROOT, 'vendor', 'recruiting-skills')
    const accountState = (await import(
      pathToFileURL(path.join(vendorRoot, 'packages', 'zhilian', 'scripts', 'account-state.mjs')).href
    )) as {
      computeZhilianCredentialFingerprint: (input: unknown) => string | null
      inspectZhilianCollisionDiagnostics: (opts: Record<string, unknown>) => {
        scope?: string
        kicks401In24h: number
        legacyUnverifiedCount?: number
        warnings: Array<{ code: string }>
      }
      recordZhilianOnlineSuccess: (opts: Record<string, unknown>) => Promise<unknown>
      recordZhilian401Kick: (opts: Record<string, unknown>) => Promise<{
        count24h: number
        legacyUnverifiedCount?: number
        warning: { code: string } | null
      }>
    }
    const zhilianMod = (await import(
      pathToFileURL(path.join(vendorRoot, 'packages', 'zhilian', 'scripts', 'zhilian.mjs')).href
    )) as {
      guardedRequest: (opts: Record<string, unknown>) => Promise<unknown>
    }

    await withTempDir(async (dir) => {
      const stateRoot = path.join(dir, 'state')
      const slotDir = path.join(stateRoot, 'zhilian-operations')
      const sessionPath = path.join(slotDir, 'session.json')
      const t0 = Date.parse('2026-12-21T11:00:00.000Z')
      const stableCookies = [
        { name: 'at', value: 'at_p01_same_machine', domain: '.zhaopin.com', path: '/' },
        { name: 'rt', value: 'rt_p01_same_machine', domain: '.zhaopin.com', path: '/' },
        { name: 'x-zp-device-id', value: 'dev-p01-same', domain: '.zhaopin.com', path: '/' }
      ]

      // 3 writes via writeZhilianSessionAtomically changing ONLY updatedAt -> 3 different sha256, 1 stable credFp
      const w1 = await writeZhilianSessionAtomically({
        filePath: sessionPath,
        userAgent: 'Chrome/134',
        cookies: stableCookies,
        nowMs: t0
      })
      const w2 = await writeZhilianSessionAtomically({
        filePath: sessionPath,
        userAgent: 'Chrome/134',
        cookies: stableCookies,
        nowMs: t0 + 60_000
      })
      const w3 = await writeZhilianSessionAtomically({
        filePath: sessionPath,
        userAgent: 'Chrome/134',
        cookies: stableCookies,
        nowMs: t0 + 120_000
      })
      expect(new Set([w1.sha256, w2.sha256, w3.sha256]).size).toBe(3)
      const stableFp = accountState.computeZhilianCredentialFingerprint(sessionPath)
      expect(stableFp).toMatch(/^[0-9a-f]{64}$/)

      // Seed 2 legacy Round 1 (22ae835) records (no eventId, no credentialFingerprint, volatile sha1 & sha2)
      // plus 2 DSH-archived legacy stops in resolved-stops/
      await writeJson(path.join(slotDir, 'account-diagnostics.json'), {
        version: 1,
        kicks401: [
          {
            at: t0,
            observedAt: new Date(t0).toISOString(),
            accountId: '90005401',
            endpoint: 'session',
            sessionFileSha256: w1.sha256
          },
          {
            at: t0 + 60_000,
            observedAt: new Date(t0 + 60_000).toISOString(),
            accountId: '90005401',
            endpoint: 'session',
            sessionFileSha256: w2.sha256
          }
        ],
        accountHistory: {}
      })
      await writeJson(path.join(slotDir, 'resolved-stops', 'legacy-stop-1.json'), {
        code: 401,
        httpStatus: 401,
        observedAt: new Date(t0).toISOString(),
        accountId: '90005401',
        sessionFileSha256: w1.sha256
      })
      await writeJson(path.join(slotDir, 'resolved-stops', 'legacy-stop-2.json'), {
        code: 401,
        httpStatus: 401,
        observedAt: new Date(t0 + 60_000).toISOString(),
        accountId: '90005401',
        sessionFileSha256: w2.sha256
      })

      // 3rd 401 via real bundled guardedRequest -> MUST count 1 in BOTH repos (NO false collision!)
      await expect(
        zhilianMod.guardedRequest({
          root: slotDir,
          minInterval: 0,
          client: { cookies: w3.session.cookies },
          spec: { method: 'GET', pathname: 'session', pageCode: '4206' },
          buildHeaders: () => ({ 'user-agent': 'Chrome/134' }),
          sessionFile: sessionPath,
          accountId: '90005401',
          nowFn: () => t0 + 120_000,
          sleepFn: async () => undefined,
          fetchImpl: async () =>
            new Response(JSON.stringify({ code: 401, message: '登录失效' }), {
              status: 401,
              headers: { 'content-type': 'application/json' }
            })
        })
      ).rejects.toMatchObject({ code: 'ZHILIAN_SESSION_EXPIRED' })

      const stopDoc = JSON.parse(
        await fs.readFile(path.join(slotDir, 'platform-stop.json'), 'utf8')
      ) as { collisionWarning?: unknown; eventId?: string }
      expect(stopDoc.collisionWarning).toBeUndefined()
      expect(stopDoc.eventId).toMatch(/^zh401_\d+_[0-9a-f]{12}$/)

      const rsDiag = accountState.inspectZhilianCollisionDiagnostics({
        root: slotDir,
        nowMs: t0 + 125_000
      })
      const dshHealth = await inspectZhilianHealthSignals(slotDir, { now: () => t0 + 125_000 })
      expect(rsDiag.scope).toBe('diagnostics_only')
      expect(rsDiag.kicks401In24h).toBe(1)
      expect(rsDiag.legacyUnverifiedCount).toBe(2)
      expect(rsDiag.warnings.some((w) => w.code === MULTI_DEVICE_COLLISION_SUSPECTED_CODE)).toBe(false)
      expect(dshHealth.collision401Count24h).toBe(1)
      expect(dshHealth.legacyUnverifiedCount).toBe(2)
      expect(dshHealth.multiDeviceCollision).toBeNull()

      // Subsequent verified online recoveries still split confirmed modern kicks cleanly 1 -> 2 -> 3
      await accountState.recordZhilianOnlineSuccess({
        root: slotDir,
        accountId: '90005401',
        credentialFingerprint: stableFp,
        nowMs: t0 + 140_000
      })
      const k2 = await accountState.recordZhilian401Kick({
        root: slotDir,
        accountId: '90005401',
        credentialFingerprint: stableFp,
        sessionFileSha256: w3.sha256,
        nowMs: t0 + 150_000
      })
      expect(k2.count24h).toBe(2)
      await accountState.recordZhilianOnlineSuccess({
        root: slotDir,
        accountId: '90005401',
        credentialFingerprint: stableFp,
        nowMs: t0 + 160_000
      })
      const k3 = await accountState.recordZhilian401Kick({
        root: slotDir,
        accountId: '90005401',
        credentialFingerprint: stableFp,
        sessionFileSha256: w3.sha256,
        nowMs: t0 + 170_000
      })
      expect(k3.count24h).toBe(3)
      expect(k3.warning?.code).toBe(MULTI_DEVICE_COLLISION_SUSPECTED_CODE)
      const dshAfter3 = await inspectZhilianHealthSignals(slotDir, { now: () => t0 + 175_000 })
      expect(dshAfter3.collision401Count24h).toBe(3)
      expect(dshAfter3.multiDeviceCollision?.code).toBe(MULTI_DEVICE_COLLISION_SUSPECTED_CODE)
    })
  })

  // -------------------------------------------------------------------------
  // T-540-29 (Round 4 P0-2): All 4 cooldown durability/race/EIO variants sealed
  // -------------------------------------------------------------------------
  it('T-540-29: Round 4 P0-2 seals duplicate clear-stop, cross-instance clearing race, partial-archive EIO, and cooldown-read EIO fail-closed', async () => {
    await withTempDir(async (rawDir) => {
      const dir = fsSync.realpathSync(rawDir)
      const stateRoot = path.join(dir, 'state')
      const wsDir = path.join(dir, 'wb')
      const commonDir = path.join(stateRoot, 'zhilian-operations')
      const boundDir = path.join(stateRoot, 'zhilian-bound-54029')
      let clockMs = Date.parse('2026-12-21T12:00:00.000Z')

      await fs.mkdir(path.join(wsDir, '招聘配置', 'zhilian'), { recursive: true, mode: 0o700 })
      await writeJson(path.join(wsDir, '招聘配置', 'zhilian', '当前配置.json'), {
        version: 2,
        platform: 'zhilian',
        accountId: '54029',
        workspaceId: 'ws-54029'
      })
      await writeJson(path.join(commonDir, 'account-state-bindings.json'), {
        version: 1,
        accounts: [
          {
            accountId: '54029',
            workspaceId: 'ws-54029',
            workspaceRoot: wsDir,
            directory: boundDir
          }
        ]
      })
      const sessionPath = path.join(commonDir, 'session.json')
      await writeZhilianSessionAtomically({
        filePath: sessionPath,
        userAgent: 'Chrome/134',
        cookies: [
          { name: 'at', value: 'at-p02', domain: '.zhaopin.com', path: '/' },
          { name: 'rt', value: 'rt-p02', domain: '.zhaopin.com', path: '/' }
        ],
        nowMs: clockMs
      })
      const seedDualStops = async () => {
        await writeJson(path.join(boundDir, 'platform-stop.json'), {
          code: 100715,
          accountId: '54029',
          observedAt: new Date(clockMs - 15_000).toISOString()
        })
        await writeJson(path.join(commonDir, 'platform-stop.json'), {
          code: 401,
          httpStatus: 401,
          stopCategory: 'session_expired',
          accountId: '54029',
          observedAt: new Date(clockMs - 12_000).toISOString()
        })
      }

      // --- Variant 1: Same instance sequential + concurrent duplicate HTTP clear-stop ---
      await seedDualStops()
      let host1Whoami = 0
      const host1 = createRecruitingHostPlugin({
        hrWorkspace: wsDir,
        platformStateRoot: stateRoot,
        platformSessionPaths: { zhilian: sessionPath },
        now: () => clockMs,
        sleep: async () => undefined,
        postClearCooldownRangeMs: [20_000, 20_000],
        cliExecutor: async ({ args }) => {
          if (args.includes('whoami')) host1Whoami += 1
          return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: { cleared: true } }), stderr: '' }
        }
      })
      const router1 = createRecruitingHttpRouter({
        configStore: host1.configStore,
        coordinator: host1.coordinator,
        zhiyuClient: host1.zhiyuClient,
        talentPoolStore: host1.talentPoolStore,
        captureBatchStore: host1.captureBatchStore,
        jobPromptStore: host1.jobPromptStore
      })
      try {
        await host1.coordinator.hydrateExistingSessionsFromDisk()
        const [dupA, dupB] = await Promise.all([
          router1.handleRequest({
            method: 'POST',
            path: '/api/recruiting/channels/zhilian/clear-stop',
            body: { confirmVerified: true }
          }),
          router1.handleRequest({
            method: 'POST',
            path: '/api/recruiting/channels/zhilian/clear-stop',
            body: { confirmVerified: true }
          })
        ])
        expect(dupA.status).toBe(200)
        expect(dupB.status).toBe(200)
        const dupSeq = await router1.handleRequest({
          method: 'POST',
          path: '/api/recruiting/channels/zhilian/clear-stop',
          body: { confirmVerified: true }
        })
        expect(dupSeq.status).toBe(200)
        expect(host1Whoami).toBe(0)

        const cooldownFile = path.join(commonDir, 'post-clear-cooldown.json')
        expect(fsSync.existsSync(cooldownFile)).toBe(true)
        const persistedDoc = JSON.parse(await fs.readFile(cooldownFile, 'utf8')) as {
          state?: string
          untilMs?: number
        }
        expect(persistedDoc.state).toBe('cooldown')
        expect(persistedDoc.untilMs).toBe(clockMs + 20_000)

        // Rebuild 1s later -> STILL ~19s remaining, 0 whoami!
        clockMs += 1_000
        let rebuildWhoami = 0
        const rebuilt = createRecruitingHostPlugin({
          hrWorkspace: wsDir,
          platformStateRoot: stateRoot,
          platformSessionPaths: { zhilian: sessionPath },
          now: () => clockMs,
          sleep: async () => undefined,
          cliExecutor: async ({ args }) => {
            if (args.includes('whoami')) rebuildWhoami += 1
            return { exitCode: 0, stdout: JSON.stringify({ ok: true }), stderr: '' }
          }
        })
        try {
          await rebuilt.coordinator.hydrateExistingSessionsFromDisk()
          await rebuilt.coordinator.verifyHydratedSessionsLive()
          expect(rebuilt.coordinator.getPostClearCooldownRemainingMs('zhilian')).toBe(19_000)
          expect(rebuildWhoami).toBe(0)
        } finally {
          rebuilt.dispose()
        }

        // --- Variant 4: Cooldown file read EIO on rebuilt instance -> strict fail-closed (0 whoami) ---
        let eioRebuildWhoami = 0
        const eioHost = createRecruitingHostPlugin({
          hrWorkspace: wsDir,
          platformStateRoot: stateRoot,
          platformSessionPaths: { zhilian: sessionPath },
          now: () => clockMs,
          sleep: async () => undefined,
          cliExecutor: async ({ args }) => {
            if (args.includes('whoami')) eioRebuildWhoami += 1
            return { exitCode: 0, stdout: JSON.stringify({ ok: true }), stderr: '' }
          }
        })
        const realReadFileSync = fsSync.readFileSync.bind(fsSync)
        const readSpy = vi.spyOn(fsSync, 'readFileSync').mockImplementation(((
          p: fsSync.PathOrFileDescriptor,
          opts?: unknown
        ) => {
          if (String(p).endsWith('post-clear-cooldown.json')) {
            const eio = new Error('simulated EIO reading post-clear-cooldown.json') as NodeJS.ErrnoException
            eio.code = 'EIO'
            throw eio
          }
          return realReadFileSync(p, opts as never)
        }) as typeof fsSync.readFileSync)
        try {
          await eioHost.coordinator.hydrateExistingSessionsFromDisk()
          await eioHost.coordinator.verifyHydratedSessionsLive()
          expect(eioRebuildWhoami).toBe(0)
          expect(eioHost.coordinator.getStatus('zhilian:default').state).toBe('intervention_required')
          expect(eioHost.coordinator.getStatus('zhilian:default').interventionCode).toBe(
            'POST_CLEAR_COOLDOWN_READ_FAILED'
          )
          await expect(eioHost.cliRunner.channelWhoami('zhilian')).rejects.toMatchObject({
            code: 'POST_CLEAR_COOLDOWN_READ_FAILED'
          })
          expect(eioRebuildWhoami).toBe(0)
        } finally {
          readSpy.mockRestore()
          // Once EIO lifts, remaining cooldown is still intact (~19,000ms)!
          expect(eioHost.coordinator.getPostClearCooldownRemainingMs('zhilian')).toBe(19_000)
          eioHost.dispose()
        }
      } finally {
        host1.dispose()
      }

      // --- Variant 2: Cross-instance race while Instance 1 is paused inside clear-hold ---
      clockMs += 30_000 // expire previous cooldown
      await seedDualStops()
      let enterHold!: () => void
      const holdEntered = new Promise<void>((r) => {
        enterHold = r
      })
      let releaseHold!: () => void
      const holdGate = new Promise<void>((r) => {
        releaseHold = r
      })
      const inst1 = createRecruitingHostPlugin({
        hrWorkspace: wsDir,
        platformStateRoot: stateRoot,
        platformSessionPaths: { zhilian: sessionPath },
        now: () => clockMs,
        sleep: async () => undefined,
        postClearCooldownRangeMs: [20_000, 20_000],
        cliExecutor: async ({ args }) => {
          if (args.includes('clear-hold') || args.includes('clear-stop')) {
            enterHold()
            await holdGate
          }
          return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: { cleared: true } }), stderr: '' }
        }
      })
      let inst2Whoami = 0
      const inst2 = createRecruitingHostPlugin({
        hrWorkspace: wsDir,
        platformStateRoot: stateRoot,
        platformSessionPaths: { zhilian: sessionPath },
        now: () => clockMs,
        sleep: async () => undefined,
        cliExecutor: async ({ args }) => {
          if (args.includes('whoami')) inst2Whoami += 1
          return { exitCode: 0, stdout: JSON.stringify({ ok: true }), stderr: '' }
        }
      })
      const router2 = createRecruitingHttpRouter({
        configStore: inst2.configStore,
        coordinator: inst2.coordinator,
        zhiyuClient: inst2.zhiyuClient,
        talentPoolStore: inst2.talentPoolStore,
        captureBatchStore: inst2.captureBatchStore,
        jobPromptStore: inst2.jobPromptStore
      })
      try {
        const p1 = inst1.coordinator.clearPlatformStopAndVerify('zhilian')
        await holdEntered

        const cooldownPath = path.join(commonDir, 'post-clear-cooldown.json')
        const markerBefore = JSON.parse(await fs.readFile(cooldownPath, 'utf8')) as {
          state?: string
          ownerToken?: string
        }
        expect(markerBefore.state).toBe('clearing')
        expect(typeof markerBefore.ownerToken).toBe('string')

        // Instance 2 attempts clear-stop while Instance 1 holds `clearing` -> MUST return 409 & NOT delete marker!
        const raceResp = await router2.handleRequest({
          method: 'POST',
          path: '/api/recruiting/channels/zhilian/clear-stop',
          body: { confirmVerified: true }
        })
        expect(raceResp.status).toBe(409)
        expect((raceResp.body as { error?: { code?: string } }).error?.code).toBe(
          'CLEAR_ALREADY_IN_PROGRESS'
        )
        expect(inst2Whoami).toBe(0)
        const markerStill = JSON.parse(await fs.readFile(cooldownPath, 'utf8')) as {
          state?: string
          ownerToken?: string
        }
        expect(markerStill.state).toBe('clearing')
        expect(markerStill.ownerToken).toBe(markerBefore.ownerToken)

        releaseHold()
        await p1
      } finally {
        inst1.dispose()
        inst2.dispose()
      }

      // --- Variant 3: Multi-file partial archive EIO (bound 100715 archived, common 401 rename EIO) ---
      clockMs += 30_000
      await seedDualStops()
      const inst3 = createRecruitingHostPlugin({
        hrWorkspace: wsDir,
        platformStateRoot: stateRoot,
        platformSessionPaths: { zhilian: sessionPath },
        now: () => clockMs,
        sleep: async () => undefined,
        postClearCooldownRangeMs: [20_000, 20_000],
        cliExecutor: async () => ({ exitCode: 0, stdout: JSON.stringify({ ok: true }), stderr: '' })
      })
      const router3 = createRecruitingHttpRouter({
        configStore: inst3.configStore,
        coordinator: inst3.coordinator,
        zhiyuClient: inst3.zhiyuClient,
        talentPoolStore: inst3.talentPoolStore,
        captureBatchStore: inst3.captureBatchStore,
        jobPromptStore: inst3.jobPromptStore
      })
      const realRename = fs.rename.bind(fs)
      const archiveRenameSpy = vi.spyOn(fs, 'rename').mockImplementation(async (oldPath, newPath) => {
        if (String(newPath).startsWith(path.join(commonDir, 'resolved-stops'))) {
          const eio = new Error('simulated EIO on common resolved-stops rename') as NodeJS.ErrnoException
          eio.code = 'EIO'
          throw eio
        }
        return realRename(oldPath, newPath)
      })
      try {
        const failResp = await router3.handleRequest({
          method: 'POST',
          path: '/api/recruiting/channels/zhilian/clear-stop',
          body: { confirmVerified: true }
        })
        expect(failResp.status).toBe(500)
        // Bound 100715 was already removed, common 401 still present, protection MUST remain on disk!
        expect(fsSync.existsSync(path.join(boundDir, 'platform-stop.json'))).toBe(false)
        expect(fsSync.existsSync(path.join(commonDir, 'platform-stop.json'))).toBe(true)
        const cooldownPath = path.join(commonDir, 'post-clear-cooldown.json')
        expect(fsSync.existsSync(cooldownPath)).toBe(true)
        const protectedDoc = JSON.parse(await fs.readFile(cooldownPath, 'utf8')) as { state?: string }
        expect(['cooldown', 'clearing']).toContain(protectedDoc.state)
        expect(inst3.coordinator.getStatus('zhilian:default').state).toBe('intervention_required')

        // Rebuilt instance executes 0 whoami!
        let postEioWhoami = 0
        const rebuilt3 = createRecruitingHostPlugin({
          hrWorkspace: wsDir,
          platformStateRoot: stateRoot,
          platformSessionPaths: { zhilian: sessionPath },
          now: () => clockMs + 1_000,
          sleep: async () => undefined,
          cliExecutor: async ({ args }) => {
            if (args.includes('whoami')) postEioWhoami += 1
            return { exitCode: 0, stdout: JSON.stringify({ ok: true }), stderr: '' }
          }
        })
        try {
          await rebuilt3.coordinator.hydrateExistingSessionsFromDisk()
          await rebuilt3.coordinator.verifyHydratedSessionsLive()
          expect(postEioWhoami).toBe(0)
        } finally {
          rebuilt3.dispose()
        }
      } finally {
        archiveRenameSpy.mockRestore()
        inst3.dispose()
      }
    })
  })

  // -------------------------------------------------------------------------
  // T-540-30 (Round 4 P0-3): Real risk 401 (`stopCategory='risk_or_blocked'` / captcha / isChallenge)
  // NEVER downgraded to plain session expiry; forces 15-30s cooldown, 0 whoami, 0 prep commands
  // -------------------------------------------------------------------------
  it('T-540-30: Round 4 P0-3 risk 401 (captcha / isChallenge / risk_or_blocked) never downgrades to session expiry', async () => {
    const vendorRoot = path.join(PKG_ROOT, 'vendor', 'recruiting-skills')
    const zhilianMod = (await import(
      pathToFileURL(path.join(vendorRoot, 'packages', 'zhilian', 'scripts', 'zhilian.mjs')).href
    )) as {
      guardedRequest: (opts: Record<string, unknown>) => Promise<unknown>
      isSessionExpiredStopRecord: (record: unknown) => boolean
    }

    await withTempDir(async (dir) => {
      const clockMs = Date.parse('2026-12-21T13:00:00.000Z')
      const cases = [
        {
          name: 'captcha-401',
          body: { code: 401, message: '触发安全验证，请完成滑块验证码后重试' }
        },
        {
          name: 'challenge-401',
          body: { code: 401, message: 'unauthorized', data: { isChallenge: true } }
        }
      ]

      for (const tc of cases) {
        const caseDir = path.join(dir, tc.name)
        const stateRoot = path.join(caseDir, 'state')
        const zlDir = path.join(stateRoot, 'zhilian-operations')
        const sessionPath = path.join(zlDir, 'session.json')
        const w = await writeZhilianSessionAtomically({
          filePath: sessionPath,
          userAgent: 'Chrome/134',
          cookies: [
            { name: 'at', value: `at-${tc.name}`, domain: '.zhaopin.com', path: '/' },
            { name: 'rt', value: `rt-${tc.name}`, domain: '.zhaopin.com', path: '/' }
          ],
          nowMs: clockMs
        })

        // Trigger real bundled guardedRequest -> writes platform-stop.json with stopCategory='risk_or_blocked'
        await expect(
          zhilianMod.guardedRequest({
            root: zlDir,
            minInterval: 0,
            client: { cookies: w.session.cookies },
            spec: { method: 'GET', pathname: 'session', pageCode: '4206' },
            buildHeaders: () => ({ 'user-agent': 'Chrome/134' }),
            sessionFile: sessionPath,
            nowFn: () => clockMs,
            sleepFn: async () => undefined,
            fetchImpl: async () =>
              new Response(JSON.stringify(tc.body), {
                status: 200,
                headers: { 'content-type': 'application/json' }
              })
          })
        ).rejects.toMatchObject({ code: 'ZHILIAN_PLATFORM_PAUSED' })

        const rawStop = JSON.parse(await fs.readFile(path.join(zlDir, 'platform-stop.json'), 'utf8')) as {
          stopCategory?: string
        }
        expect(rawStop.stopCategory).toBe('risk_or_blocked')
        expect(zhilianMod.isSessionExpiredStopRecord(rawStop)).toBe(false)

        const inspected = await inspectPlatformStopFile('zhilian', stateRoot)
        expect(inspected).not.toBeNull()
        expect(inspected!.isSessionExpiryOnly).toBe(false)
        expect(inspected!.code).toBe('ZHILIAN_PLATFORM_PAUSED')

        // Hydrate -> MUST show intervention_required ("安全暂停 · 待确认恢复"), NOT "已同步"!
        const executedSubcommands: string[] = []
        const host = createRecruitingHostPlugin({
          hrWorkspace: path.join(caseDir, 'wb'),
          platformStateRoot: stateRoot,
          platformSessionPaths: { zhilian: sessionPath },
          now: () => clockMs,
          sleep: async () => undefined,
          postClearCooldownRangeMs: [20_000, 20_000],
          cliExecutor: async ({ args }) => {
            executedSubcommands.push(args.join(' '))
            return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: { cleared: true } }), stderr: '' }
          }
        })
        const router = createRecruitingHttpRouter({
          configStore: host.configStore,
          coordinator: host.coordinator,
          zhiyuClient: host.zhiyuClient,
          talentPoolStore: host.talentPoolStore,
          captureBatchStore: host.captureBatchStore,
          jobPromptStore: host.jobPromptStore
        })
        try {
          await host.coordinator.hydrateExistingSessionsFromDisk()
          const hydratedStatus = host.coordinator.getStatus('zhilian:default')
          expect(hydratedStatus.state).toBe('intervention_required')
          const pill = formatChannelSyncStatus('zhilian', hydratedStatus, false, null, clockMs)
          expect(pill.synced).toBe(false)
          expect(pill.text).toContain('安全暂停')

          // HTTP clear-stop WITH snapshot -> MUST arm 20s disk cooldown, 0 whoami, 0 doctor/ledger migrate!
          const resp = await router.handleRequest({
            method: 'POST',
            path: '/api/recruiting/channels/zhilian/clear-stop',
            body: {
              confirmVerified: true,
              snapshot: {
                url: 'https://rd6.zhaopin.com/app/index',
                userAgent: 'Chrome/134',
                cookies: [
                  { name: 'at', value: `at-${tc.name}`, domain: '.zhaopin.com', path: '/' },
                  { name: 'rt', value: `rt-${tc.name}`, domain: '.zhaopin.com', path: '/' }
                ]
              }
            }
          })
          expect(resp.status).toBe(200)
          expect((resp.body as { data?: { postClearCooldownUntil?: string } }).data?.postClearCooldownUntil).toBeTruthy()
          expect(fsSync.existsSync(path.join(zlDir, 'post-clear-cooldown.json'))).toBe(true)
          expect(host.coordinator.getPostClearCooldownRemainingMs('zhilian')).toBe(20_000)
          expect(executedSubcommands.some((s) => /\bwhoami\b/.test(s))).toBe(false)
          expect(executedSubcommands.some((s) => /\bdoctor\b|\bmigrate\b/.test(s))).toBe(false)
        } finally {
          host.dispose()
        }
      }

      // Control: ordinary stopCategory='session_expired' 401 stays isSessionExpiryOnly === true
      const plainStateRoot = path.join(dir, 'plain-401', 'state')
      await writeJson(path.join(plainStateRoot, 'zhilian-operations', 'platform-stop.json'), {
        code: 401,
        httpStatus: 401,
        stopCategory: 'session_expired',
        message: '登录失效'
      })
      const plainInspected = await inspectPlatformStopFile('zhilian', plainStateRoot)
      expect(plainInspected?.isSessionExpiryOnly).toBe(true)
    })
  })

  // -------------------------------------------------------------------------
  // T-540-31 (Round 4 P0-4): Real bundled vendor/recruiting-skills@6ede342 CLI clear-hold -> clear-stop
  // isolates cross-account common stops (B untouched) AND aborts on late same-account 100715!
  // -------------------------------------------------------------------------
  it('T-540-31: Round 4 P0-4 real bundled CLI clear-stop preserves account B common stop and blocks late same-account 100715', async () => {
    const vendorRoot = path.join(PKG_ROOT, 'vendor', 'recruiting-skills')
    await withTempDir(async (rawDir) => {
      const fakeHome = fsSync.realpathSync(rawDir)
      const stateRoot = path.join(fakeHome, '.local', 'state')
      const commonDir = path.join(stateRoot, 'zhilian-operations')
      const boundDirA = path.join(stateRoot, 'zhilian-operations-54001')
      const boundDirB = path.join(stateRoot, 'zhilian-operations-54002')
      const wsA = path.join(fakeHome, 'ws-a')
      const wsB = path.join(fakeHome, 'ws-b')
      const clockMs = Date.now()

      for (const d of [
        commonDir,
        boundDirA,
        boundDirB,
        path.join(wsA, '招聘配置', 'zhilian'),
        path.join(wsB, '招聘配置', 'zhilian')
      ]) {
        await fs.mkdir(d, { recursive: true, mode: 0o700 })
      }
      await writeJson(path.join(wsA, '招聘配置', 'zhilian', '当前配置.json'), {
        version: 2,
        platform: 'zhilian',
        accountId: '54001',
        workspaceId: 'ws-54001'
      })
      await writeJson(path.join(wsB, '招聘配置', 'zhilian', '当前配置.json'), {
        version: 2,
        platform: 'zhilian',
        accountId: '54002',
        workspaceId: 'ws-54002'
      })
      await writeJson(path.join(commonDir, 'account-state-bindings.json'), {
        version: 1,
        accounts: [
          {
            accountId: '54001',
            workspaceId: 'ws-54001',
            workspaceRoot: wsA,
            directory: boundDirA
          },
          {
            accountId: '54002',
            workspaceId: 'ws-54002',
            workspaceRoot: wsB,
            directory: boundDirB
          }
        ]
      })

      // Account B's sole stop sits in commonDir tagged accountId='54002'
      const commonStopPath = path.join(commonDir, 'platform-stop.json')
      await writeJson(commonStopPath, {
        code: 100715,
        accountId: '54002',
        stopCategory: 'risk_or_blocked',
        observedAt: new Date(clockMs - 30_000).toISOString()
      })
      const bStopBytesBefore = await fs.readFile(commonStopPath, 'utf8')
      const bStopMtimeBefore = (await fs.stat(commonStopPath)).mtimeMs

      // Account A has its own 100715 in boundDirA
      await writeJson(path.join(boundDirA, 'platform-stop.json'), {
        code: 100715,
        accountId: '54001',
        stopCategory: 'risk_or_blocked',
        observedAt: new Date(clockMs - 25_000).toISOString()
      })

      const seenArgs: string[][] = []
      let whoamiCalls = 0
      const realCliExecutor = async (req: {
        binary: string
        args: string[]
        cwd: string
        env: NodeJS.ProcessEnv
      }) => {
        seenArgs.push([...req.args])
        if (req.args.includes('whoami')) {
          whoamiCalls += 1
          return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: { accountId: '54001' } }), stderr: '' }
        }
        const proc = spawnSync(process.execPath, req.args, {
          cwd: req.cwd,
          env: {
            ...req.env,
            HOME: fakeHome,
            XDG_STATE_HOME: stateRoot
          },
          encoding: 'utf8',
          timeout: 20_000
        })
        return {
          exitCode: proc.status ?? 1,
          stdout: proc.stdout ?? '',
          stderr: proc.stderr ?? ''
        }
      }

      const hostA = createRecruitingHostPlugin({
        hrWorkspace: wsA,
        recruitingSkillsPath: vendorRoot,
        platformStateRoot: stateRoot,
        now: () => clockMs,
        sleep: async () => undefined,
        postClearCooldownRangeMs: [20_000, 20_000],
        cliExecutor: realCliExecutor
      })
      const routerA = createRecruitingHttpRouter({
        configStore: hostA.configStore,
        coordinator: hostA.coordinator,
        zhiyuClient: hostA.zhiyuClient,
        talentPoolStore: hostA.talentPoolStore,
        captureBatchStore: hostA.captureBatchStore,
        jobPromptStore: hostA.jobPromptStore
      })

      try {
        // Subcase A: Account A clears its 100715 via real bundled clear-hold -> clear-stop --account-id 54001
        const clearAResp = await routerA.handleRequest({
          method: 'POST',
          path: '/api/recruiting/channels/zhilian/clear-stop',
          body: { confirmVerified: true }
        })
        expect(clearAResp.status).toBe(200)
        expect(whoamiCalls).toBe(0)
        expect(fsSync.existsSync(path.join(boundDirA, 'platform-stop.json'))).toBe(false)
        // Real bundled CLI MUST have been invoked with clear-stop + --account-id 54001
        expect(
          seenArgs.some(
            (a) => a.includes('clear-stop') && a.includes('--account-id') && a.includes('54001')
          )
        ).toBe(true)
        // Account B's common-dir stop MUST be 100% untouched (identical bytes AND mtime)!
        expect(await fs.readFile(commonStopPath, 'utf8')).toBe(bStopBytesBefore)
        expect((await fs.stat(commonStopPath)).mtimeMs).toBe(bStopMtimeBefore)
      } finally {
        hostA.dispose()
      }

      // Subcase B: DSH archives A's plain 401 stop, then a late same-account 100715 lands BEFORE real CLI clear-stop runs!
      await fs.rm(path.join(commonDir, 'post-clear-cooldown.json'), { force: true })
      await writeJson(path.join(boundDirA, 'platform-stop.json'), {
        code: 401,
        httpStatus: 401,
        stopCategory: 'session_expired',
        accountId: '54001',
        observedAt: new Date(clockMs - 10_000).toISOString()
      })
      let injectedLate100715 = false
      let subcaseBWhoami = 0
      const hostALate = createRecruitingHostPlugin({
        hrWorkspace: wsA,
        recruitingSkillsPath: vendorRoot,
        platformStateRoot: stateRoot,
        now: () => clockMs + 60_000,
        sleep: async () => undefined,
        postClearCooldownRangeMs: [20_000, 20_000],
        cliExecutor: async (req) => {
          if (req.args.includes('whoami')) {
            subcaseBWhoami += 1
            return { exitCode: 0, stdout: JSON.stringify({ ok: true }), stderr: '' }
          }
          // Right before the real CLI runs clear-hold/clear-stop (AFTER DSH already archived the 401),
          // inject a late same-account 100715 stop into boundDirA!
          if (!injectedLate100715 && (req.args.includes('clear-hold') || req.args.includes('clear-stop'))) {
            injectedLate100715 = true
            await writeJson(path.join(boundDirA, 'platform-stop.json'), {
              code: 100715,
              accountId: '54001',
              stopCategory: 'risk_or_blocked',
              observedAt: new Date(clockMs + 59_000).toISOString()
            })
          }
          const proc = spawnSync(process.execPath, req.args, {
            cwd: req.cwd,
            env: {
              ...req.env,
              HOME: fakeHome,
              XDG_STATE_HOME: stateRoot
            },
            encoding: 'utf8',
            timeout: 20_000
          })
          return {
            exitCode: proc.status ?? 1,
            stdout: proc.stdout ?? '',
            stderr: proc.stderr ?? ''
          }
        }
      })
      const routerALate = createRecruitingHttpRouter({
        configStore: hostALate.configStore,
        coordinator: hostALate.coordinator,
        zhiyuClient: hostALate.zhiyuClient,
        talentPoolStore: hostALate.talentPoolStore,
        captureBatchStore: hostALate.captureBatchStore,
        jobPromptStore: hostALate.jobPromptStore
      })
      try {
        const lateResp = await routerALate.handleRequest({
          method: 'POST',
          path: '/api/recruiting/channels/zhilian/clear-stop',
          body: { confirmVerified: true }
        })
        // MUST abort with HTTP 409 NEW_RISK_STOP_DETECTED, 0 whoami, late 100715 preserved on disk, B still untouched!
        expect(lateResp.status).toBe(409)
        expect((lateResp.body as { error?: { code?: string } }).error?.code).toBe(
          'NEW_RISK_STOP_DETECTED'
        )
        expect(subcaseBWhoami).toBe(0)
        expect(fsSync.existsSync(path.join(boundDirA, 'platform-stop.json'))).toBe(true)
        expect(hostALate.coordinator.getStatus('zhilian:default').state).toBe('intervention_required')
        expect(hostALate.coordinator.getPostClearCooldownRemainingMs('zhilian')).toBe(20_000)
        expect(await fs.readFile(commonStopPath, 'utf8')).toBe(bStopBytesBefore)
        expect((await fs.stat(commonStopPath)).mtimeMs).toBe(bStopMtimeBefore)
      } finally {
        hostALate.dispose()
      }
    })
  })

  // -------------------------------------------------------------------------
  // T-540-32 (Round 4 P1-3): Clock rollback future ack convergence, ID-less +2m legacy keys,
  // 7-char short IDs, and missing-version 409 ACCOUNT_DIAGNOSTICS_CORRUPT parity
  // -------------------------------------------------------------------------
  it('T-540-32: Round 4 P1-3 converges clock-rollback ack, clears ID-less +2m and 7-char IDs, and rejects missing version with 409', async () => {
    const vendorRoot = path.join(PKG_ROOT, 'vendor', 'recruiting-skills')
    const accountState = (await import(
      pathToFileURL(path.join(vendorRoot, 'packages', 'zhilian', 'scripts', 'account-state.mjs')).href
    )) as {
      acknowledgeZhilianCollisionWarning: (opts: Record<string, unknown>) => Promise<Record<string, unknown>>
      recordZhilian401Kick: (opts: Record<string, unknown>) => Promise<{ count24h: number }>
      inspectZhilianCollisionDiagnostics: (opts: Record<string, unknown>) => {
        kicks401In24h: number
        legacyUnverifiedCount?: number
        collisionAcknowledgedAt?: string
      }
    }

    await withTempDir(async (dir) => {
      const stateRoot = path.join(dir, 'state')
      const slotDir = path.join(stateRoot, 'zhilian-operations')
      const baseT = Date.parse('2026-12-21T14:00:00.000Z')
      let clockMs = baseT + 120_000

      // 1. Clock rollback T+120s -> T: ack at T+120s, write 3 kicks at T+126..128s, roll back to T
      await accountState.acknowledgeZhilianCollisionWarning({ root: slotDir, nowMs: baseT + 120_000 })
      for (let i = 0; i < 3; i += 1) {
        await accountState.recordZhilian401Kick({
          root: slotDir,
          credentialFingerprint: createHash('sha256').update(`rb-pre-${i}`).digest('hex'),
          endpoint: 'rb-pre',
          nowMs: baseT + 126_000 + i * 1_000
        })
      }
      clockMs = baseT
      expect(accountState.inspectZhilianCollisionDiagnostics({ root: slotDir, nowMs: clockMs }).kicks401In24h).toBe(3)
      expect((await inspectZhilianHealthSignals(slotDir, { now: () => clockMs })).collision401Count24h).toBe(3)

      const host = createRecruitingHostPlugin({
        hrWorkspace: path.join(dir, 'wb'),
        platformStateRoot: stateRoot,
        now: () => clockMs,
        sleep: async () => undefined,
        cliExecutor: async () => ({ exitCode: 0, stdout: '{}', stderr: '' })
      })
      const router = createRecruitingHttpRouter({
        configStore: host.configStore,
        coordinator: host.coordinator,
        zhiyuClient: host.zhiyuClient,
        talentPoolStore: host.talentPoolStore,
        captureBatchStore: host.captureBatchStore,
        jobPromptStore: host.jobPromptStore
      })
      try {
        const ackResp = await router.handleRequest({
          method: 'POST',
          path: '/api/recruiting/channels/zhilian/acknowledge-collision',
          body: { slotKey: 'zhilian:default' }
        })
        expect(ackResp.status).toBe(200)
        const ackBody = ackResp.body as {
          data?: { collisionAcknowledgedAt?: string; remainingCount?: number; stillActive?: boolean }
        }
        // collisionAcknowledgedAt MUST converge back to T (not stay at T+120s!)
        expect(ackBody.data?.collisionAcknowledgedAt).toBe(new Date(baseT).toISOString())
        expect(ackBody.data?.remainingCount).toBe(0)
        expect(ackBody.data?.stillActive).toBe(false)
        expect(accountState.inspectZhilianCollisionDiagnostics({ root: slotDir, nowMs: clockMs }).kicks401In24h).toBe(0)
        expect((await inspectZhilianHealthSignals(slotDir, { now: () => clockMs })).collision401Count24h).toBe(0)

        // Write 3 brand-new kicks at T+1,2,3s -> BOTH repos MUST count 3 (NOT 0!)
        for (let i = 0; i < 3; i += 1) {
          await accountState.recordZhilian401Kick({
            root: slotDir,
            credentialFingerprint: createHash('sha256').update(`rb-post-${i}`).digest('hex'),
            endpoint: 'rb-post',
            nowMs: baseT + 1_000 + i * 1_000
          })
        }
        clockMs = baseT + 5_000
        expect(accountState.inspectZhilianCollisionDiagnostics({ root: slotDir, nowMs: clockMs }).kicks401In24h).toBe(3)
        expect((await inspectZhilianHealthSignals(slotDir, { now: () => clockMs })).collision401Count24h).toBe(3)

        // 2. ID-less +2m confirmed-fingerprint events AND 7-char short IDs (`evtest1..3`) clear to 0 in BOTH repos!
        const diagPath = path.join(slotDir, 'account-diagnostics.json')
        await writeJson(diagPath, {
          version: 1,
          kicks401: [
            { at: clockMs + 120_000, credentialFingerprint: '11'.repeat(32), endpoint: 'idless-a' },
            { at: clockMs + 121_000, credentialFingerprint: '22'.repeat(32), endpoint: 'idless-b' },
            { at: clockMs + 122_000, credentialFingerprint: '33'.repeat(32), endpoint: 'idless-c' },
            { eventId: 'evtest1', at: clockMs + 123_000, endpoint: 'short-1' },
            { eventId: 'evtest2', at: clockMs + 124_000, endpoint: 'short-2' },
            { eventId: 'evtest3', at: clockMs + 125_000, endpoint: 'short-3' }
          ],
          accountHistory: {}
        })
        expect(accountState.inspectZhilianCollisionDiagnostics({ root: slotDir, nowMs: clockMs }).kicks401In24h).toBe(6)
        expect((await inspectZhilianHealthSignals(slotDir, { now: () => clockMs })).collision401Count24h).toBe(6)

        const ackIdless = await router.handleRequest({
          method: 'POST',
          path: '/api/recruiting/channels/zhilian/acknowledge-collision',
          body: { slotKey: 'zhilian:default' }
        })
        expect(ackIdless.status).toBe(200)
        expect((ackIdless.body as { data?: { remainingCount?: number; stillActive?: boolean } }).data?.remainingCount).toBe(0)
        expect((ackIdless.body as { data?: { stillActive?: boolean } }).data?.stillActive).toBe(false)
        expect(accountState.inspectZhilianCollisionDiagnostics({ root: slotDir, nowMs: clockMs }).kicks401In24h).toBe(0)
        expect((await inspectZhilianHealthSignals(slotDir, { now: () => clockMs })).collision401Count24h).toBe(0)

        // 3. Missing `version` strictly returns HTTP 409 ACCOUNT_DIAGNOSTICS_CORRUPT with original bytes untouched!
        const noVersionRaw = JSON.stringify({ kicks401: [], accountHistory: {} })
        await fs.writeFile(diagPath, noVersionRaw, { encoding: 'utf8', mode: 0o600 })
        const missingVerResp = await router.handleRequest({
          method: 'POST',
          path: '/api/recruiting/channels/zhilian/acknowledge-collision',
          body: { slotKey: 'zhilian:default' }
        })
        expect(missingVerResp.status).toBe(409)
        expect((missingVerResp.body as { error?: { code?: string } }).error?.code).toBe(
          'ACCOUNT_DIAGNOSTICS_CORRUPT'
        )
        expect(await fs.readFile(diagPath, 'utf8')).toBe(noVersionRaw)
      } finally {
        host.dispose()
      }
    })
  })

  // -------------------------------------------------------------------------
  // T-540-33 (Round 4 P1-4, P1-5, P1-6): Active 401 rebuild stays login-expired,
  // late 100715 never overwritten by ack/async browserSource, startup/live-probe version guards,
  // bots-panel-bridge rejects versionless status, and 51job corrupt/deleted file clears lastSyncedAt
  // -------------------------------------------------------------------------
  it('T-540-33: Round 4 P1-4/P1-5/P1-6 preserves login-expired 401 on rebuild, guards late 100715 & startup versions, and clears stale 51job lastSyncedAt', async () => {
    await withTempDir(async (dir) => {
      const stateRoot = path.join(dir, 'state')
      const zlDir = path.join(stateRoot, 'zhilian-operations')
      const zlSession = path.join(zlDir, 'session.json')
      const clockMs = Date.parse('2026-12-21T15:00:00.000Z')

      await writeZhilianSessionAtomically({
        filePath: zlSession,
        userAgent: 'Chrome/134',
        cookies: [
          { name: 'at', value: 'at-p14', domain: '.zhaopin.com', path: '/' },
          { name: 'rt', value: 'rt-p14', domain: '.zhaopin.com', path: '/' }
        ],
        nowMs: clockMs
      })
      // 1. P1-4: Acknowledged collision + active unarchived 401 stop -> rebuild + hydrate + force poll MUST stay login-expired!
      await writeJson(path.join(zlDir, 'account-diagnostics.json'), {
        version: 1,
        collisionAcknowledgedAt: new Date(clockMs).toISOString(),
        kicks401: [
          { eventId: 'ev_old_1', at: clockMs - 30_000 },
          { eventId: 'ev_old_2', at: clockMs - 20_000 },
          { eventId: 'ev_old_3', at: clockMs - 10_000 }
        ],
        accountHistory: {}
      })
      await writeJson(path.join(zlDir, 'platform-stop.json'), {
        code: 401,
        httpStatus: 401,
        stopCategory: 'session_expired',
        observedAt: new Date(clockMs - 5_000).toISOString()
      })

      const hostRebuild = createRecruitingHostPlugin({
        hrWorkspace: path.join(dir, 'wb-p14'),
        platformStateRoot: stateRoot,
        platformSessionPaths: { zhilian: zlSession },
        now: () => clockMs,
        sleep: async () => undefined,
        cliExecutor: async () => ({ exitCode: 0, stdout: '{}', stderr: '' })
      })
      try {
        await hostRebuild.coordinator.hydrateExistingSessionsFromDisk()
        await hostRebuild.coordinator.refreshResidualLockWarnings({ platforms: ['zhilian'], force: true })
        const stAfterRebuild = hostRebuild.coordinator.getStatus('zhilian:default')
        expect(stAfterRebuild.state).toBe('intervention_required')
        expect(stAfterRebuild.protocolAllowed).toBe(false)
        const pillRebuild = formatChannelSyncStatus('zhilian', stAfterRebuild, false, null, clockMs)
        expect(pillRebuild.synced).toBe(false)
        expect(pillRebuild.text).toContain('登录已失效')

        // Already in login-expired intervention + late 100715 lands on disk -> ack MUST upgrade to 100715!
        await writeJson(path.join(zlDir, 'platform-stop.json'), {
          code: 100715,
          stopCategory: 'risk_or_blocked',
          observedAt: new Date(clockMs).toISOString()
        })
        const ackUpgrade = await hostRebuild.coordinator.acknowledgeCollisionWarning('zhilian')
        expect(ackUpgrade.status.state).toBe('intervention_required')
        expect(ackUpgrade.status.interventionCode).toBe('100715')
        expect(ackUpgrade.status.workspaceWarning?.isRiskHold).toBe(true)
        expect(ackUpgrade.status.protocolAllowed).toBe(false)

        // Cooldown sync with delayed async browserSource: 100715 lands while getCookies() is suspended -> MUST return intervention_required!
        await fs.rm(path.join(zlDir, 'platform-stop.json'), { force: true })
        await writeJson(path.join(zlDir, 'post-clear-cooldown.json'), {
          version: 1,
          state: 'cooldown',
          platform: 'zhilian',
          accountId: 'default',
          slotKey: 'zhilian:default',
          postClearCooldownUntil: new Date(clockMs + 25_000).toISOString(),
          untilMs: clockMs + 25_000
        })
        const hostAsync = createRecruitingHostPlugin({
          hrWorkspace: path.join(dir, 'wb-p14-async'),
          platformStateRoot: stateRoot,
          platformSessionPaths: { zhilian: zlSession },
          now: () => clockMs,
          sleep: async () => undefined,
          cliExecutor: async () => ({ exitCode: 0, stdout: '{}', stderr: '' })
        })
        try {
          await hostAsync.coordinator.hydrateExistingSessionsFromDisk()
          expect(hostAsync.coordinator.getStatus('zhilian:default').state).toBe('human_gui')
          let cookiesStarted!: () => void
          const cookiesEntered = new Promise<void>((r) => {
            cookiesStarted = r
          })
          let releaseCookies!: () => void
          const cookiesGate = new Promise<void>((r) => {
            releaseCookies = r
          })
          hostAsync.coordinator.registerBrowserSource('zhilian', {
            async getCookies() {
              cookiesStarted()
              await cookiesGate
              return [
                { name: 'at', value: 'at-p14', domain: '.zhaopin.com', path: '/' },
                { name: 'rt', value: 'rt-p14', domain: '.zhaopin.com', path: '/' }
              ]
            },
            getUserAgent: () => 'Chrome/134'
          })
          const syncP = hostAsync.coordinator.syncFromBrowserInHumanMode('zhilian')
          await cookiesEntered
          // Late 100715 arrives DURING async browserSource read!
          await writeJson(path.join(zlDir, 'platform-stop.json'), {
            code: 100715,
            stopCategory: 'risk_or_blocked',
            observedAt: new Date(clockMs + 1_000).toISOString()
          })
          releaseCookies()
          const syncAfterLate = await syncP
          expect(syncAfterLate.state).toBe('intervention_required')
          expect(syncAfterLate.interventionCode).toBe('100715')
          expect(syncAfterLate.protocolAllowed).toBe(false)
        } finally {
          hostAsync.dispose()
        }
      } finally {
        hostRebuild.dispose()
      }

      // 2. P1-5: Startup hydrate + verifyHydratedSessionsLive version guards (paused old read vs concurrent ack)
      const p15StateRoot = path.join(dir, 'state-p15')
      const p15Dir = path.join(p15StateRoot, 'zhilian-operations')
      const p15Session = path.join(p15Dir, 'session.json')
      await writeZhilianSessionAtomically({
        filePath: p15Session,
        userAgent: 'Chrome/134',
        cookies: [
          { name: 'at', value: 'at-p15', domain: '.zhaopin.com', path: '/' },
          { name: 'rt', value: 'rt-p15', domain: '.zhaopin.com', path: '/' }
        ],
        nowMs: clockMs
      })
      await writeJson(path.join(p15Dir, 'account-diagnostics.json'), {
        version: 1,
        kicks401: [
          { eventId: 'p15_ev_1', at: clockMs - 30_000 },
          { eventId: 'p15_ev_2', at: clockMs - 20_000 },
          { eventId: 'p15_ev_3', at: clockMs - 10_000 }
        ],
        accountHistory: {}
      })
      const hostP15 = createRecruitingHostPlugin({
        hrWorkspace: path.join(dir, 'wb-p15'),
        platformStateRoot: p15StateRoot,
        platformSessionPaths: { zhilian: p15Session },
        now: () => clockMs,
        sleep: async () => undefined,
        cliExecutor: async () => ({
          exitCode: 0,
          stdout: JSON.stringify({ ok: true, data: { accountId: 'acc-p15', accountName: 'HR-P15' } }),
          stderr: ''
        })
      })
      const routerP15 = createRecruitingHttpRouter({
        configStore: hostP15.configStore,
        coordinator: hostP15.coordinator,
        zhiyuClient: hostP15.zhiyuClient,
        talentPoolStore: hostP15.talentPoolStore,
        captureBatchStore: hostP15.captureBatchStore,
        jobPromptStore: hostP15.jobPromptStore
      })
      try {
        await hostP15.coordinator.hydrateExistingSessionsFromDisk()
        expect(hostP15.coordinator.getStatus('zhilian:default').workspaceWarning?.code).toBe(
          MULTI_DEVICE_COLLISION_SUSPECTED_CODE
        )
        const vAfterHydrate = hostP15.coordinator.getStatus('zhilian:default').statusVersion ?? 0

        // Pause inside verifyHydratedSessionsLive's post-whoami diagnostics read, run 3x concurrent ack, then release!
        let diagPaused!: () => void
        const diagHit = new Promise<void>((r) => {
          diagPaused = r
        })
        let releaseDiag!: () => void
        const diagGate = new Promise<void>((r) => {
          releaseDiag = r
        })
        let interceptedOnce = false
        const realReadFile = fs.readFile.bind(fs)
        const readFileSpy = vi.spyOn(fs, 'readFile').mockImplementation((async (
          p: Parameters<typeof fs.readFile>[0],
          opts?: Parameters<typeof fs.readFile>[1]
        ) => {
          const data = await realReadFile(p, opts as never)
          if (!interceptedOnce && String(p).endsWith(path.join('state-p15', 'zhilian-operations', 'account-diagnostics.json'))) {
            interceptedOnce = true
            diagPaused()
            await diagGate
          }
          return data
        }) as typeof fs.readFile)

        try {
          const verifyP = hostP15.coordinator.verifyHydratedSessionsLive()
          await diagHit
          const ackResults = await Promise.all([
            routerP15.handleRequest({
              method: 'POST',
              path: '/api/recruiting/channels/zhilian/acknowledge-collision',
              body: { slotKey: 'zhilian:default' }
            }),
            routerP15.handleRequest({
              method: 'POST',
              path: '/api/recruiting/channels/zhilian/acknowledge-collision',
              body: { slotKey: 'zhilian:default' }
            }),
            routerP15.handleRequest({
              method: 'POST',
              path: '/api/recruiting/channels/zhilian/acknowledge-collision',
              body: { slotKey: 'zhilian:default' }
            })
          ])
          expect(ackResults.every((r) => r.status === 200)).toBe(true)
          const vAfterAck = hostP15.coordinator.getStatus('zhilian:default').statusVersion ?? 0
          expect(vAfterAck).toBeGreaterThan(vAfterHydrate)
          expect(hostP15.coordinator.getStatus('zhilian:default').workspaceWarning).toBeNull()

          releaseDiag()
          await verifyP
          // Stale paused read MUST be discarded — version MUST NOT jump & collision MUST NOT reappear!
          expect(hostP15.coordinator.getStatus('zhilian:default').statusVersion).toBe(vAfterAck)
          expect(hostP15.coordinator.getStatus('zhilian:default').workspaceWarning).toBeNull()
        } finally {
          readFileSpy.mockRestore()
        }
      } finally {
        hostP15.dispose()
      }

      // P1-5b: Pause initial `hydrateExistingSessionsFromDisk` (with active 401 + 3 kicks) while
      // concurrent HTTP ack runs -> releasing hydrate MUST NOT overwrite post-ack login-expired state or resurrect collision!
      const p15hStateRoot = path.join(dir, 'state-p15-hydrate')
      const p15hDir = path.join(p15hStateRoot, 'zhilian-operations')
      const p15hSession = path.join(p15hDir, 'session.json')
      await writeZhilianSessionAtomically({
        filePath: p15hSession,
        userAgent: 'Chrome/134',
        cookies: [
          { name: 'at', value: 'at-p15h', domain: '.zhaopin.com', path: '/' },
          { name: 'rt', value: 'rt-p15h', domain: '.zhaopin.com', path: '/' }
        ],
        nowMs: clockMs
      })
      await writeJson(path.join(p15hDir, 'account-diagnostics.json'), {
        version: 1,
        kicks401: [
          { eventId: 'p15h_ev_1', at: clockMs - 30_000 },
          { eventId: 'p15h_ev_2', at: clockMs - 20_000 },
          { eventId: 'p15h_ev_3', at: clockMs - 10_000 }
        ],
        accountHistory: {}
      })
      await writeJson(path.join(p15hDir, 'platform-stop.json'), {
        code: 401,
        httpStatus: 401,
        stopCategory: 'session_expired',
        observedAt: new Date(clockMs - 5_000).toISOString()
      })
      const hostP15h = createRecruitingHostPlugin({
        hrWorkspace: path.join(dir, 'wb-p15h'),
        platformStateRoot: p15hStateRoot,
        platformSessionPaths: { zhilian: p15hSession },
        now: () => clockMs,
        sleep: async () => undefined,
        cliExecutor: async () => ({ exitCode: 0, stdout: '{}', stderr: '' })
      })
      const routerP15h = createRecruitingHttpRouter({
        configStore: hostP15h.configStore,
        coordinator: hostP15h.coordinator,
        zhiyuClient: hostP15h.zhiyuClient,
        talentPoolStore: hostP15h.talentPoolStore,
        captureBatchStore: hostP15h.captureBatchStore,
        jobPromptStore: hostP15h.jobPromptStore
      })
      try {
        let hPaused!: () => void
        const hHit = new Promise<void>((r) => {
          hPaused = r
        })
        let hRelease!: () => void
        const hGate = new Promise<void>((r) => {
          hRelease = r
        })
        let hIntercepted = false
        const realReadFileH = fs.readFile.bind(fs)
        const spyH = vi.spyOn(fs, 'readFile').mockImplementation((async (
          p: Parameters<typeof fs.readFile>[0],
          opts?: Parameters<typeof fs.readFile>[1]
        ) => {
          const data = await realReadFileH(p, opts as never)
          if (!hIntercepted && String(p).endsWith(path.join('state-p15-hydrate', 'zhilian-operations', 'account-diagnostics.json'))) {
            hIntercepted = true
            hPaused()
            await hGate
          }
          return data
        }) as typeof fs.readFile)
        try {
          const hydrateP = hostP15h.coordinator.hydrateExistingSessionsFromDisk()
          await hHit
          const ackH = await routerP15h.handleRequest({
            method: 'POST',
            path: '/api/recruiting/channels/zhilian/acknowledge-collision',
            body: { slotKey: 'zhilian:default' }
          })
          expect(ackH.status).toBe(200)
          const stAfterAckH = hostP15h.coordinator.getStatus('zhilian:default')
          expect(stAfterAckH.state).toBe('intervention_required')
          expect(stAfterAckH.workspaceWarning).toBeNull()
          const vAfterAckH = stAfterAckH.statusVersion ?? 0

          hRelease()
          await hydrateP
          // Paused hydrate MUST be discarded — keeps post-ack login-expired state without stale collision!
          expect(hostP15h.coordinator.getStatus('zhilian:default').statusVersion).toBe(vAfterAckH)
          expect(hostP15h.coordinator.getStatus('zhilian:default').state).toBe('intervention_required')
          expect(hostP15h.coordinator.getStatus('zhilian:default').workspaceWarning).toBeNull()
        } finally {
          spyH.mockRestore()
        }
      } finally {
        hostP15h.dispose()
      }

      // P1-4b: Pause `acknowledgeCollisionWarning` during final health read while late 100715 arrives
      // and cooldown sync advances slot to v3 (100715) -> releasing ack MUST NOT overwrite 100715 with old 401!
      const p14bStateRoot = path.join(dir, 'state-p14b-ack-race')
      const p14bDir = path.join(p14bStateRoot, 'zhilian-operations')
      const p14bSession = path.join(p14bDir, 'session.json')
      await writeZhilianSessionAtomically({
        filePath: p14bSession,
        userAgent: 'Chrome/134',
        cookies: [
          { name: 'at', value: 'at-p14b', domain: '.zhaopin.com', path: '/' },
          { name: 'rt', value: 'rt-p14b', domain: '.zhaopin.com', path: '/' }
        ],
        nowMs: clockMs
      })
      await writeJson(path.join(p14bDir, 'account-diagnostics.json'), {
        version: 1,
        kicks401: [
          { eventId: 'p14b_ev_1', at: clockMs - 30_000 },
          { eventId: 'p14b_ev_2', at: clockMs - 20_000 },
          { eventId: 'p14b_ev_3', at: clockMs - 10_000 }
        ],
        accountHistory: {}
      })
      await writeJson(path.join(p14bDir, 'platform-stop.json'), {
        code: 401,
        httpStatus: 401,
        stopCategory: 'session_expired',
        observedAt: new Date(clockMs - 5_000).toISOString()
      })
      await writeJson(path.join(p14bDir, 'post-clear-cooldown.json'), {
        version: 1,
        state: 'cooldown',
        platform: 'zhilian',
        accountId: 'default',
        slotKey: 'zhilian:default',
        postClearCooldownUntil: new Date(clockMs + 25_000).toISOString(),
        untilMs: clockMs + 25_000
      })
      const hostP14b = createRecruitingHostPlugin({
        hrWorkspace: path.join(dir, 'wb-p14b'),
        platformStateRoot: p14bStateRoot,
        platformSessionPaths: { zhilian: p14bSession },
        now: () => clockMs,
        sleep: async () => undefined,
        cliExecutor: async () => ({ exitCode: 0, stdout: '{}', stderr: '' })
      })
      const routerP14b = createRecruitingHttpRouter({
        configStore: hostP14b.configStore,
        coordinator: hostP14b.coordinator,
        zhiyuClient: hostP14b.zhiyuClient,
        talentPoolStore: hostP14b.talentPoolStore,
        captureBatchStore: hostP14b.captureBatchStore,
        jobPromptStore: hostP14b.jobPromptStore
      })
      try {
        let ackReadCount = 0
        let ackPaused!: () => void
        const ackHit = new Promise<void>((r) => {
          ackPaused = r
        })
        let ackRelease!: () => void
        const ackGate = new Promise<void>((r) => {
          ackRelease = r
        })
        const realReadFileAck = fs.readFile.bind(fs)
        const spyAck = vi.spyOn(fs, 'readFile').mockImplementation((async (
          p: Parameters<typeof fs.readFile>[0],
          opts?: Parameters<typeof fs.readFile>[1]
        ) => {
          const data = await realReadFileAck(p, opts as never)
          if (String(p).endsWith(path.join('state-p14b-ack-race', 'zhilian-operations', 'account-diagnostics.json'))) {
            ackReadCount += 1
            // Pause on the 3rd read (post-write final health check inside acknowledgeCollisionWarning)
            if (ackReadCount === 3) {
              ackPaused()
              await ackGate
            }
          }
          return data
        }) as typeof fs.readFile)
        try {
          const ackP = routerP14b.handleRequest({
            method: 'POST',
            path: '/api/recruiting/channels/zhilian/acknowledge-collision',
            body: { slotKey: 'zhilian:default' }
          })
          await ackHit
          // While ack is paused in post-write health check, late 100715 arrives & cooldown HTTP sync transitions to 100715!
          await writeJson(path.join(p14bDir, 'platform-stop.json'), {
            code: 100715,
            stopCategory: 'risk_or_blocked',
            observedAt: new Date(clockMs).toISOString()
          })
          const syncDuringAck = await routerP14b.handleRequest({
            method: 'POST',
            path: '/api/recruiting/channels/zhilian/sync-session',
            body: {
              url: 'https://rd6.zhaopin.com/app/index',
              userAgent: 'Chrome/134',
              cookies: [
                { name: 'at', value: 'at-p14b', domain: '.zhaopin.com', path: '/' },
                { name: 'rt', value: 'rt-p14b', domain: '.zhaopin.com', path: '/' }
              ]
            }
          })
          expect(syncDuringAck.status).toBe(200)
          expect(hostP14b.coordinator.getStatus('zhilian:default').interventionCode).toBe('100715')

          ackRelease()
          const ackFinal = await ackP
          expect(ackFinal.status).toBe(200)
          // Final slot status MUST STILL be 100715 risk intervention, NEVER downgraded to old 401!
          const finalSt = hostP14b.coordinator.getStatus('zhilian:default')
          expect(finalSt.state).toBe('intervention_required')
          expect(finalSt.interventionCode).toBe('100715')
          expect(finalSt.workspaceWarning?.isRiskHold).toBe(true)
          expect(finalSt.protocolAllowed).toBe(false)
        } finally {
          spyAck.mockRestore()
        }
      } finally {
        hostP14b.dispose()
      }

      // P1-5: bots-panel-bridge `shouldAcceptSlotStatus` rejects versionless incoming once prev has statusVersion > 0
      const sameIso = '2026-12-21T15:00:00.000Z'
      const versionedPrev = {
        platform: 'zhilian',
        state: 'human_gui',
        officialViewLocked: false,
        protocolAllowed: false,
        statusVersion: 3,
        updatedAt: sameIso
      } as ChannelSessionStatus
      const versionlessStale = {
        platform: 'zhilian',
        state: 'intervention_required',
        officialViewLocked: false,
        protocolAllowed: false,
        updatedAt: sameIso
      } as ChannelSessionStatus
      expect(shouldAcceptSlotStatus(versionedPrev, versionlessStale)).toBe(false)
      expect(shouldAcceptSlotStatus(versionedPrev, { ...versionlessStale, statusVersion: 2 })).toBe(false)
      expect(shouldAcceptSlotStatus(versionedPrev, { ...versionlessStale, statusVersion: 3 })).toBe(true)

      // 3. P1-6: 51job corrupt session file & deleted session file MUST clear `lastSyncedAt` to null (never "已同步"!)
      const p16StateRoot = path.join(dir, 'state-p16')
      const job51Dir = path.join(p16StateRoot, '51job-operations')
      const job51Session = path.join(dir, 'sessions-p16', '51job.json')
      await fs.mkdir(path.dirname(job51Session), { recursive: true, mode: 0o700 })
      // Case 3a: Corrupt JSON session file on disk
      await fs.writeFile(job51Session, '{corrupt-51job-session-not-json', { encoding: 'utf8', mode: 0o600 })
      await writeJson(path.join(job51Dir, 'platform-stop.json'), {
        code: 'FIFTYONEJOB_RISK_BLOCKED',
        signal: 'FIFTYONEJOB_RISK_BLOCKED',
        observedAt: new Date(clockMs - 10_000).toISOString()
      })
      let p16FetchCalls = 0
      const host51Corrupt = createRecruitingHostPlugin({
        hrWorkspace: path.join(dir, 'wb-p16-a'),
        platformStateRoot: p16StateRoot,
        platformSessionPaths: { '51job': job51Session },
        now: () => clockMs,
        sleep: async () => undefined,
        postClearCooldownRangeMs: [20_000, 20_000],
        fetchImpl: async () => {
          p16FetchCalls += 1
          return new Response('{}', { status: 200 })
        },
        cliExecutor: async () => ({ exitCode: 0, stdout: JSON.stringify({ ok: true }), stderr: '' })
      })
      try {
        await host51Corrupt.coordinator.clearPlatformStopAndVerify('51job')
        const stSync = await host51Corrupt.coordinator.syncFromBrowserSnapshot('51job', {
          url: 'https://ehire.51job.com',
          userAgent: 'Chrome/134',
          cookies: [{ name: 'FormalT', value: 'tok-51-p16', domain: '.51job.com', path: '/' }]
        })
        expect(p16FetchCalls).toBe(0)
        expect(stSync.lastSyncedAt).toBeNull()
        const pillExpired = formatChannelSyncStatus('51job', stSync, false, null, clockMs + 25_000)
        expect(pillExpired.synced).toBe(false)
        expect(pillExpired.text).not.toContain('已同步')
      } finally {
        host51Corrupt.dispose()
      }

      // Case 3b: Valid 51job session hydrated first, then local file deleted before clear/sync -> MUST clear lastSyncedAt!
      const p16bStateRoot = path.join(dir, 'state-p16b')
      const job51bSession = path.join(dir, 'sessions-p16b', '51job.json')
      await writeJson(job51bSession, {
        schemaVersion: 1,
        platform: '51job',
        updatedAt: new Date(clockMs - 60_000).toISOString(),
        cookies: [{ name: 'FormalT', value: 'tok-valid', domain: '.51job.com', path: '/' }]
      })
      const host51Del = createRecruitingHostPlugin({
        hrWorkspace: path.join(dir, 'wb-p16-b'),
        platformStateRoot: p16bStateRoot,
        platformSessionPaths: { '51job': job51bSession },
        now: () => clockMs,
        sleep: async () => undefined,
        postClearCooldownRangeMs: [20_000, 20_000],
        fetchImpl: async () => {
          p16FetchCalls += 1
          return new Response('{}', { status: 200 })
        },
        cliExecutor: async () => ({ exitCode: 0, stdout: JSON.stringify({ ok: true }), stderr: '' })
      })
      try {
        await host51Del.coordinator.hydrateExistingSessionsFromDisk()
        expect(host51Del.coordinator.getStatus('51job:default').lastSyncedAt).toBeTruthy()
        // Delete local session file and seed risk stop
        await fs.unlink(job51bSession)
        await writeJson(path.join(p16bStateRoot, '51job-operations', 'platform-stop.json'), {
          code: 'FIFTYONEJOB_RISK_BLOCKED',
          signal: 'FIFTYONEJOB_RISK_BLOCKED',
          observedAt: new Date(clockMs - 5_000).toISOString()
        })
        await host51Del.coordinator.clearPlatformStopAndVerify('51job')
        const stAfterDelSync = await host51Del.coordinator.syncFromBrowserSnapshot('51job', {
          url: 'https://ehire.51job.com',
          userAgent: 'Chrome/134',
          cookies: [{ name: 'FormalT', value: 'tok-valid', domain: '.51job.com', path: '/' }]
        })
        expect(p16FetchCalls).toBe(0)
        expect(stAfterDelSync.lastSyncedAt).toBeNull()
        const pillAfterDel = formatChannelSyncStatus(
          '51job',
          stAfterDelSync,
          false,
          null,
          clockMs + 25_000
        )
        expect(pillAfterDel.synced).toBe(false)
        expect(pillAfterDel.text).not.toContain('已同步')
      } finally {
        host51Del.dispose()
      }
    })
  })
})

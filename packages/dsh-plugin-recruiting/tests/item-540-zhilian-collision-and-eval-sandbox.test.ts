import { createHash } from 'node:crypto'
import { execFileSync, spawnSync } from 'node:child_process'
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
import { formatChannelSyncStatus } from '../src/client/lib/channel-auto-sync.js'
import type { DesktopBrowserBridge, RecruitingApiClient } from '../src/client/types.js'
import {
  buildRecruitingDshToolSpecs,
  createFallbackDshToolsModule
} from '../src/host/dsh-plugin.js'
import { createRecruitingHttpRouter } from '../src/host/http-api.js'
import { createRecruitingHostPlugin } from '../src/host/index.js'
import { ALL_RECRUITING_TOOL_NAMES } from '../src/host/services/commission-isolation.js'
import {
  MULTI_DEVICE_COLLISION_SUSPECTED_CODE,
  inspectZhilianHealthSignals
} from '../src/host/services/lock-inspector.js'
import { DEFAULT_CHANNEL_REGISTRY } from '../src/shared/channels.js'
import type { ChannelSessionStatus, PlatformId } from '../src/shared/types.js'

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
    if (this === this.ownerDocument || this === this.ownerDocument?.body) return true
    let cur = this.parentNode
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

      // 5 kicks in account-diagnostics.json + 3 resolved-stops ALL with the SAME broken sessionFileSha256 -> count=1 (no alert)
      await writeJson(path.join(slotDir, 'account-diagnostics.json'), {
        schemaVersion: 1,
        kicks401: [
          {
            at: new Date(nowMs - 5 * 60_000).toISOString(),
            lastSeenAt: new Date(nowMs - 4 * 60_000).toISOString(),
            repeatCount: 2,
            sessionFileSha256: sameHash,
            deviceIdHash: 'dev-1'
          },
          { at: new Date(nowMs - 3 * 60_000).toISOString(), sessionFileSha256: sameHash },
          { at: new Date(nowMs - 2 * 60_000).toISOString(), sessionFileSha256: sameHash.toUpperCase() },
          { at: new Date(nowMs - 60_000).toISOString(), sessionFileSha256: sameHash }
        ]
      })
      for (let i = 0; i < 3; i += 1) {
        await writeJson(path.join(slotDir, 'resolved-stops', `stop-401-${i}.json`), {
          code: 'ZHILIAN_SESSION_INVALID',
          httpStatus: 401,
          sessionFileSha256: sameHash,
          stoppedAt: new Date(nowMs - (i + 1) * 30_000).toISOString()
        })
      }

      const deduped = await inspectZhilianHealthSignals(slotDir, { now: () => nowMs })
      expect(deduped.collision401Count24h).toBe(1)
      expect(deduped.multiDeviceCollision).toBeNull()

      // Now seed 3 DISTINCT sessionFileSha256 hashes -> count=3 & triggers MULTI_DEVICE_COLLISION_SUSPECTED
      await writeJson(path.join(slotDir, 'account-diagnostics.json'), {
        schemaVersion: 1,
        kicks401: [
          { at: new Date(nowMs - 15 * 60_000).toISOString(), sessionFileSha256: '1'.repeat(64) },
          { at: new Date(nowMs - 10 * 60_000).toISOString(), sessionFileSha256: '2'.repeat(64) },
          { at: new Date(nowMs - 5 * 60_000).toISOString(), sessionFileSha256: '3'.repeat(64) }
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
          schemaVersion: 1,
          accountHistory: {
            acc1: { firstSeenAt: new Date(t0).toISOString(), lastSeenAt: new Date(t0 + 10_000).toISOString() }
          },
          kicks401: [
            { at: new Date(t0 + 1 * 60_000).toISOString(), sessionFileSha256: 'a1'.repeat(32) },
            { at: new Date(t0 + 2 * 60_000).toISOString(), sessionFileSha256: 'a2'.repeat(32) },
            { at: new Date(t0 + 3 * 60_000).toISOString(), sessionFileSha256: 'a3'.repeat(32) }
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
        { at: new Date(t0 + 40 * 60_000).toISOString(), sessionFileSha256: 'b1'.repeat(32) },
        { at: new Date(t0 + 41 * 60_000).toISOString(), sessionFileSha256: 'b2'.repeat(32) }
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
        sessionFileSha256: 'b3'.repeat(32)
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
            schemaVersion: 1,
            accountHistory: {
              [acctId]: { firstSeenAt: '2026-12-20T00:00:00.000Z', lastSeenAt: '2026-12-21T00:00:00.000Z' }
            },
            kicks401: [
              { at: new Date(nowMs - 60_000).toISOString(), sessionFileSha256: 'c1'.repeat(32) },
              { at: new Date(nowMs - 40_000).toISOString(), sessionFileSha256: 'c2'.repeat(32) },
              { at: new Date(nowMs - 20_000).toISOString(), sessionFileSha256: 'c3'.repeat(32) }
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
      acquireLease: vi.fn().mockResolvedValue('persist:dsh-recruit-zhilian'),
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
        // Clear in-memory cooldown so outer guard enters runCoalescedWhoamiProbe and hits inner throw!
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
  // T-540-08: Dual-repo E2E interop with bundled vendor/recruiting-skills (22ae8356) & DSH Node v24.22.3 smoke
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
            sessionFileSha256: sha1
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

        // Re-hitting an ALREADY-acknowledged session hash keeps `at <= ackMs` -> BOTH repos stay count=0
        clockMs += 15_000
        const repeatOld = await accountState.recordZhilian401Kick({
          root: slotDir,
          endpoint: 'whoami',
          sessionFileSha256: sha1,
          deviceId,
          nowMs: clockMs
        })
        expect(repeatOld.deduplicated).toBe(true)
        expect(repeatOld.count24h).toBe(0)
        await accountState.recordZhilianAccountDeviceHistory({
          root: slotDir,
          accountId: '99887766',
          deviceId,
          nowMs: clockMs
        })
        const dshAfterRepeatOld = await inspectZhilianHealthSignals(slotDir, {
          now: () => clockMs
        })
        expect(dshAfterRepeatOld.collision401Count24h).toBe(0)
        expect(dshAfterRepeatOld.multiDeviceCollision).toBeNull()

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
          dshAck.collisionAcknowledgedAt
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
})

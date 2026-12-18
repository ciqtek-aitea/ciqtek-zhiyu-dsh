import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import {
  applyIncidentModalHostVisibility,
  BOTS_INCIDENT_MODAL_ATTR,
  BOTS_INCIDENT_REPORT_ATTR,
  BOTS_WINDOW_DRAG_STRIP_ATTR,
  installBotsPanelCalibrationBridge
} from '../src/client/lib/bots-panel-bridge.js'
import type { RecruitingApiClient } from '../src/client/types.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const PKG_ROOT = path.resolve(__dirname, '..')

class MiniNode {
  parentElement: MiniElement | null = null
  childNodes: MiniNode[] = []
  nodeType = 1
  ownerDocument: MiniDocument | null = null

  get children(): MiniElement[] {
    return this.childNodes.filter((n): n is MiniElement => n instanceof MiniElement)
  }

  get firstChild(): MiniNode | null {
    return this.childNodes[0] ?? null
  }

  get nextElementSibling(): MiniElement | null {
    if (!this.parentElement) return null
    const siblings = this.parentElement.children
    const idx = siblings.indexOf(this as unknown as MiniElement)
    return idx >= 0 ? (siblings[idx + 1] ?? null) : null
  }

  appendChild(child: MiniNode): MiniNode {
    if (child.parentElement) child.parentElement.removeChild(child)
    child.parentElement = this as unknown as MiniElement
    child.ownerDocument = this.ownerDocument
    this.childNodes.push(child)
    return child
  }

  removeChild(child: MiniNode): MiniNode {
    const idx = this.childNodes.indexOf(child)
    if (idx >= 0) {
      this.childNodes.splice(idx, 1)
      child.parentElement = null
    }
    return child
  }

  append(...nodes: Array<MiniNode | string>): void {
    for (const n of nodes) {
      if (typeof n !== 'string') this.appendChild(n)
    }
  }

  replaceChildren(...nodes: Array<MiniNode | string>): void {
    for (const child of [...this.childNodes]) {
      this.removeChild(child)
    }
    this.append(...nodes)
  }

  remove(): void {
    this.parentElement?.removeChild(this)
  }
}

class MiniElement extends MiniNode {
  tagName: string
  className = ''
  attrs = new Map<string, string>()
  style: Record<string, string> & { setProperty: (k: string, v: string) => void }
  listeners = new Map<string, Set<(ev: Record<string, unknown>) => void>>()
  textContent = ''
  type = ''
  title = ''

  constructor(tag: string) {
    super()
    this.tagName = tag.toUpperCase()
    const styleObj: Record<string, string> & { setProperty: (k: string, v: string) => void } = {
      setProperty: (k: string, v: string) => {
        styleObj[k] = v
      }
    } as Record<string, string> & { setProperty: (k: string, v: string) => void }
    this.style = styleObj
  }

  setAttribute(name: string, value: string): void {
    this.attrs.set(name, String(value))
    if (name === 'class') this.className = String(value)
  }

  getAttribute(name: string): string | null {
    return this.attrs.has(name) ? (this.attrs.get(name) ?? null) : null
  }

  hasAttribute(name: string): boolean {
    return this.attrs.has(name)
  }

  removeAttribute(name: string): void {
    this.attrs.delete(name)
  }

  addEventListener(type: string, fn: (ev: Record<string, unknown>) => void): void {
    let set = this.listeners.get(type)
    if (!set) {
      set = new Set()
      this.listeners.set(type, set)
    }
    set.add(fn)
  }

  removeEventListener(type: string, fn: (ev: Record<string, unknown>) => void): void {
    this.listeners.get(type)?.delete(fn)
  }

  click(): void {
    for (const fn of this.listeners.get('click') ?? []) {
      fn({ target: this, currentTarget: this, stopPropagation: () => undefined, preventDefault: () => undefined })
    }
  }

  matchesSelector(sel: string): boolean {
    const attrEq = sel.match(/^\[([a-zA-Z0-9_-]+)=["']([^"']+)["']\]$/)
    if (attrEq) return this.getAttribute(attrEq[1]) === attrEq[2]
    const attrOnly = sel.match(/^\[([a-zA-Z0-9_-]+)\]$/)
    if (attrOnly) return this.hasAttribute(attrOnly[1])
    if (sel.startsWith('.')) return this.className.split(/\s+/).includes(sel.slice(1))
    return this.tagName.toLowerCase() === sel.toLowerCase()
  }

  querySelectorAll(selector: string): MiniElement[] {
    const out: MiniElement[] = []
    const walk = (node: MiniElement) => {
      for (const child of node.children) {
        if (child.matchesSelector(selector)) out.push(child)
        walk(child)
      }
    }
    walk(this)
    return out
  }

  querySelector(selector: string): MiniElement | null {
    return this.querySelectorAll(selector)[0] ?? null
  }
}

class MiniDocument {
  body: MiniElement
  documentElement: MiniElement
  defaultView: unknown = null
  visibilityState = 'visible'

  constructor() {
    this.documentElement = new MiniElement('html')
    this.body = new MiniElement('body')
    this.documentElement.ownerDocument = this
    this.body.ownerDocument = this
    this.documentElement.append(this.body)
  }

  addEventListener(): void {
    // noop
  }

  removeEventListener(): void {
    // noop
  }

  createElement(tag: string): MiniElement {
    const el = new MiniElement(tag)
    el.ownerDocument = this
    return el
  }

  createElementNS(_ns: string, tag: string): MiniElement {
    return this.createElement(tag)
  }

  createTextNode(text: string): MiniNode {
    const n = new MiniNode()
    n.nodeType = 3
    ;(n as unknown as { textContent: string }).textContent = text
    n.ownerDocument = this
    return n
  }

  querySelector(selector: string): MiniElement | null {
    return this.body.querySelector(selector)
  }

  querySelectorAll(selector: string): MiniElement[] {
    return this.body.querySelectorAll(selector)
  }
}

describe('Item #401 — DSH native Tasks / BotsPanel right-pane layout isolation', () => {
  it('applyIncidentModalHostVisibility keeps modalHost strictly out of BotsPanel flex flow in both open and closed states', () => {
    const el = new MiniElement('div') as unknown as HTMLElement

    applyIncidentModalHostVisibility(el, true)
    expect(el.style.position).toBe('fixed')
    expect(el.style.inset).toBe('0')
    expect(el.style.zIndex).toBe('60')
    expect(el.style.backgroundColor).toBe('transparent')
    expect(el.style.display).toBe('flex')
    expect(el.style.pointerEvents).toBe('auto')
    expect(el.getAttribute('aria-hidden')).toBe('false')
    expect(el.getAttribute('data-modal-open')).toBe('true')
    expect(el.hasAttribute('inert')).toBe(false)

    applyIncidentModalHostVisibility(el, false)
    expect(el.style.position).toBe('fixed')
    expect(el.style.inset).toBe('0')
    expect(el.style.backgroundColor).toBe('transparent')
    expect(el.style.display).toBe('none')
    expect(el.style.pointerEvents).toBe('none')
    expect(el.getAttribute('aria-hidden')).toBe('true')
    expect(el.getAttribute('data-modal-open')).toBe('false')
    expect(el.hasAttribute('inert')).toBe(true)
  })

  it('every direct child appended to [data-dsh-bots-panel] by the bridge stays out-of-flow (position: fixed|absolute) so contentPane never collapses', async () => {
    const doc = new MiniDocument()
    const storageMap = new Map<string, string>()
    const keydownListeners = new Set<(ev: KeyboardEvent) => void>()
    class FakeIframe extends MiniElement {}

    const fakeWindow = {
      document: doc,
      HTMLIFrameElement: FakeIframe,
      addEventListener: (type: string, fn: (ev: KeyboardEvent) => void) => {
        if (type === 'keydown') keydownListeners.add(fn)
      },
      removeEventListener: (type: string, fn: (ev: KeyboardEvent) => void) => {
        if (type === 'keydown') keydownListeners.delete(fn)
      },
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
      requestAnimationFrame: (cb: FrameRequestCallback) => {
        cb(0)
        return 1
      },
      getComputedStyle: () => ({ position: 'relative', backgroundColor: 'rgb(24, 25, 28)' }),
      localStorage: {
        getItem: (k: string) => storageMap.get(k) ?? null,
        setItem: (k: string, v: string) => {
          storageMap.set(k, v)
        },
        removeItem: (k: string) => {
          storageMap.delete(k)
        }
      }
    }
    doc.defaultView = fakeWindow

    const prevGlobals = {
      window: globalThis.window,
      document: globalThis.document,
      Node: globalThis.Node,
      Element: globalThis.Element,
      HTMLElement: globalThis.HTMLElement,
      HTMLIFrameElement: (globalThis as Record<string, unknown>).HTMLIFrameElement,
      MutationObserver: globalThis.MutationObserver
    }

    class FakeMutationObserver {
      observe(): void {
        // noop
      }
      disconnect(): void {
        // noop
      }
    }

    Object.assign(globalThis, {
      window: fakeWindow,
      document: doc,
      Node: MiniNode,
      Element: MiniElement,
      HTMLElement: MiniElement,
      HTMLIFrameElement: FakeIframe,
      MutationObserver: FakeMutationObserver
    })

    const panel = new MiniElement('div')
    panel.setAttribute('data-dsh-bots-panel', 'true')
    const rail = new MiniElement('div')
    rail.setAttribute('data-dsh-bots-rail', 'true')
    const nav = new MiniElement('div')
    nav.setAttribute('data-dsh-bots-nav', 'true')
    rail.append(nav)
    const contentPane = new MiniElement('div')
    const tasksView = new MiniElement('div')
    tasksView.setAttribute('data-dsh-bots-tasks', 'true')
    contentPane.append(tasksView)
    panel.append(rail, contentPane)
    doc.body.append(panel)

    const apiClient = {
      getChannels: async () => ({ descriptors: [], statuses: [], disabledPlatforms: [] as const })
    } as unknown as RecruitingApiClient

    const uninstall = installBotsPanelCalibrationBridge({
      apiClient,
      onOpenZhiyuBatch: () => undefined,
      onEmbeddedAvailabilityChange: () => undefined,
      mountRoot: doc.body as unknown as ParentNode
    })

    try {
      const incidentBtn = panel.querySelector(`[${BOTS_INCIDENT_REPORT_ATTR}]`)
      expect(incidentBtn).not.toBeNull()

      // Trigger「报障反馈」open (this previously injected an in-flow .dsh-recruiting-root flex sibling!)
      incidentBtn?.click()

      const modalHost = panel.querySelector(`[${BOTS_INCIDENT_MODAL_ATTR}]`)
      expect(modalHost).not.toBeNull()
      expect(modalHost?.style.position).toBe('fixed')
      expect(modalHost?.style.inset).toBe('0')
      expect(modalHost?.style.backgroundColor).toBe('transparent')
      expect(modalHost?.style.display).toBe('flex')
      expect(modalHost?.getAttribute('data-modal-open')).toBe('true')

      // Audit EVERY direct child of [data-dsh-bots-panel] other than native rail + contentPane
      for (const child of panel.children) {
        if (child === rail || child === contentPane) continue
        expect(
          ['fixed', 'absolute'],
          `Direct BotsPanel child (${child.tagName} attrs=${JSON.stringify([...child.attrs.entries()])}) must be out of flex flow`
        ).toContain(child.style.position)
      }

      // Window drag strip (if present) is also out of flow
      const dragStrip = panel.querySelector(`[${BOTS_WINDOW_DRAG_STRIP_ATTR}]`)
      if (dragStrip) {
        expect(['fixed', 'absolute']).toContain(dragStrip.style.position)
      }
    } finally {
      await new Promise((resolve) => setImmediate(resolve))
      uninstall()
      await new Promise((resolve) => setImmediate(resolve))
      Object.assign(globalThis, prevGlobals)
    }
  })

  it('recruiting.css and compiled dist/recruiting.css isolate modalHost and never leak rules onto @kadaliao/dsh-bots native selectors', () => {
    const sourceCss = fs.readFileSync(
      path.join(PKG_ROOT, 'src/client/styles/recruiting.css'),
      'utf8'
    )

    // Defense-in-depth CSS isolation for [data-dsh-bots-recruiting-incident-modal]
    expect(sourceCss).toMatch(
      /\.dsh-recruiting-root\[data-dsh-bots-recruiting-incident-modal="true"\]\s*\{[^}]*position:\s*fixed;[^}]*inset:\s*0;[^}]*background-color:\s*transparent;/s
    )
    expect(sourceCss).toMatch(
      /\.dsh-recruiting-root\[data-dsh-bots-recruiting-incident-modal="true"\]:not\(\[data-modal-open="true"\]\)\s*\{\s*display:\s*none;\s*\}/s
    )

    // Zero leakage onto any @kadaliao/dsh-bots native view class or data attribute
    const dshBotsProtectedTokens = [
      '.dshb',
      '.dshb-preview-layout',
      '.dshb-preview-main',
      '.dshb-scroll',
      '.dshb-input',
      '.dshb-row',
      '.dshb-navtile',
      '.dshb-tab',
      '.dshb-card',
      'data-dsh-bots-tasks',
      'data-dsh-bots-needs',
      'data-dsh-bots-activity',
      'data-dsh-bots-usage',
      'data-dsh-bots-team-memory',
      'data-dsh-bots-apps-view',
      'data-dsh-bots-detail'
    ]

    const cssFilesToCheck: Array<{ label: string; content: string }> = [
      { label: 'src/client/styles/recruiting.css', content: sourceCss }
    ]
    const distCssPath = path.join(PKG_ROOT, 'dist/recruiting.css')
    if (fs.existsSync(distCssPath)) {
      cssFilesToCheck.push({
        label: 'dist/recruiting.css',
        content: fs.readFileSync(distCssPath, 'utf8')
      })
    }

    for (const { label, content } of cssFilesToCheck) {
      const stripped = content.replace(/\/\*[\s\S]*?\*\//g, '')
      for (const token of dshBotsProtectedTokens) {
        const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
        const re = new RegExp(`${escaped}(?![a-zA-Z0-9_-])`)
        expect(re.test(stripped), `${label} must NOT style @kadaliao/dsh-bots token ${token}`).toBe(
          false
        )
      }
    }
  })
})

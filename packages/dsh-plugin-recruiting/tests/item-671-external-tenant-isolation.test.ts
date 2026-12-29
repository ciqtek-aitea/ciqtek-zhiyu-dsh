import { execFileSync } from 'node:child_process'
import fsSync from 'node:fs'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { RecruitingUserGuideView } from '../src/client/components/RecruitingUserGuideView.js'
import { ZhiyuPlatformTab } from '../src/client/components/ZhiyuPlatformTab.js'
import {
  apply as applyClientPlugin,
  RECRUITING_CHANNEL_BEISEN_PANEL_ID,
  RECRUITING_COMMISSION_PANEL_ID,
  type DshClientContext,
  type DshSlotDescriptor
} from '../src/client/dsh-client-plugin.js'
import {
  BOTS_BEISEN_TILE_ATTR,
  BOTS_COMMISSION_TEMPLATE_ATTR,
  BOTS_COMMISSION_TILE_ATTR,
  installBotsPanelCalibrationBridge
} from '../src/client/lib/bots-panel-bridge.js'
import {
  getConfiguredZhiyuOrigin,
  sanitizePersistableBrowserUrl,
  setConfiguredZhiyuOrigin
} from '../src/client/lib/browser-tab-url-memory.js'
import {
  buildDingTalkGuideMarkdown,
  buildGuideViewModel,
  createFallbackGuideReadiness
} from '../src/client/lib/user-guide-content.js'
import type { RecruitingApiClient } from '../src/client/types.js'
import {
  ALL_RECRUITING_TOOL_NAMES,
  apply as applyRecruitingDshPlugin,
  buildRecruitingScheduledRoundSopV3,
  buildRecruitingSystemPrompt,
  createFallbackDshToolsModule,
  createRecruitingHostPlugin,
  reconcileBotVisibilityFiles,
  RECRUITING_SCHEDULED_SOP_SECTION_NAME,
  type DshCordisContext,
  type DshSystemPromptServiceLike,
  type DshToolExecution
} from '../src/host/index.js'
import { ConfigStore } from '../src/host/services/config-store.js'
import { resolveRoleToolProfile } from '../src/host/services/role-tool-profile.js'
import {
  isCiqtekZhiyuOrigin,
  isExternalTenantOrigin,
  neutralizeExternalTenantText,
  resolveEnableBeisen,
  resolveEnableCommission,
  resolveTenantBrandName
} from '../src/shared/tenant.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(__dirname, '..', '..', '..')
const BOOTSTRAP_SCRIPT = path.join(REPO_ROOT, 'scripts', 'bootstrap-hr-desktop.mjs')
const SETUP_BOTS_SCRIPT = path.join(REPO_ROOT, 'scripts', 'setup-recruiting-bots.mjs')

const EXTERNAL_ZHIYU_ORIGIN = 'https://zhiyu.gamstek.com'
const FORBIDDEN_EXTERNAL_TOKENS: readonly string[] = [
  '国仪',
  '国仪量子',
  'ciqtek',
  'ciqtek.com',
  'zhiyu.ciqtek',
  'cas.ciqtek',
  'commission.ciqtek',
  'horizon.ciqtek',
  '量子科仪谷',
  '宋效明',
  'cas/glm-5.3',
  '北森',
  'beisen',
  '@beisen',
  '销售提成',
  '提成中台',
  '@xs',
  'zhiyu-commission',
  '121.40.171.92',
  '猎聘冻结'
]
const FORBIDDEN_RESIDUAL_EXTERNAL_PHRASES: readonly RegExp[] = [
  /AI\s*电话/i,
  /Offer\s*提审/i,
  /Entry\s*入职/i,
  /HITL-2/i,
  /及\/钉钉/
]

const tempDirs: string[] = []

async function makeTempDir(prefix = 'item-671-'): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function writeFileEnsureSync(filePath: string, content: string): void {
  fsSync.mkdirSync(path.dirname(filePath), { recursive: true })
  fsSync.writeFileSync(filePath, content, 'utf8')
}

function createRealPresetsFakeBundle(rootDir: string, buildId = 'item671-test-1'): string {
  const bundleDir = path.join(rootDir, 'bundled-recruiting-suite')
  const pluginDir = path.join(bundleDir, 'plugins', '@ciqtek', 'dsh-plugin-recruiting')
  const botsDir = path.join(bundleDir, 'plugins', '@kadaliao', 'dsh-bots')
  const zodDir = path.join(bundleDir, 'extra-node-modules', 'zod')

  writeFileEnsureSync(
    path.join(bundleDir, 'suite-manifest.json'),
    JSON.stringify({ schemaVersion: 1, suiteVersion: '0.1.0', buildId }, null, 2)
  )
  writeFileEnsureSync(
    path.join(pluginDir, 'package.json'),
    JSON.stringify({ name: '@ciqtek/dsh-plugin-recruiting', version: '0.1.0', type: 'module' })
  )
  writeFileEnsureSync(path.join(pluginDir, 'dist', 'index.js'), 'export default {}\n')
  writeFileEnsureSync(path.join(pluginDir, 'dist', 'client.js'), 'export default {}\n')
  writeFileEnsureSync(path.join(pluginDir, 'cordis.patch.yml'), '- id: recruiting\n')
  for (const name of ['desktop-startup.mjs', 'schedule-rebind.mjs']) {
    writeFileEnsureSync(
      path.join(pluginDir, 'bin', name),
      fsSync.readFileSync(path.join(__dirname, '../bin', name), 'utf8')
    )
  }
  writeFileEnsureSync(path.join(pluginDir, 'bin', 'zhiyu-update-cli.mjs'), '#!/usr/bin/env node\n')
  for (const platform of ['liepin', 'boss', 'zhilian', '51job']) {
    writeFileEnsureSync(
      path.join(
        pluginDir,
        'vendor',
        'recruiting-skills',
        'packages',
        platform,
        'bin',
        `recruit-${platform}.mjs`
      ),
      '#!/usr/bin/env node\n'
    )
  }
  // Copy the REAL repository presets (bots-team.json, AGENTS.md, all skills, sales-commission)
  fsSync.cpSync(path.join(REPO_ROOT, 'presets'), path.join(pluginDir, 'vendor', 'presets'), {
    recursive: true
  })
  // Include a fake bundled `commission-runtime/uv` to verify external tenant NEVER installs it
  writeFileEnsureSync(path.join(bundleDir, 'commission-runtime', 'uv'), '#!/bin/sh\necho uv\n')
  writeFileEnsureSync(
    path.join(botsDir, 'package.json'),
    JSON.stringify({ name: '@kadaliao/dsh-bots', version: '0.24.2' })
  )
  writeFileEnsureSync(
    path.join(zodDir, 'package.json'),
    JSON.stringify({ name: 'zod', version: '3.24.4', main: 'index.js' })
  )
  writeFileEnsureSync(path.join(zodDir, 'index.js'), 'module.exports = { z: {} }\n')
  return bundleDir
}

function assertZeroForbiddenLeak(label: string, text: string): void {
  const lower = text.toLowerCase()
  for (const token of FORBIDDEN_EXTERNAL_TOKENS) {
    expect(lower, `${label} must not contain "${token}"`).not.toContain(token.toLowerCase())
  }
  for (const phraseRe of FORBIDDEN_RESIDUAL_EXTERNAL_PHRASES) {
    expect(text, `${label} must not match residual pattern ${phraseRe}`).not.toMatch(phraseRe)
  }
}

class MiniDomElement {
  readonly tagName: string
  readonly attrs = new Map<string, string>()
  readonly listeners = new Map<string, Array<(ev: unknown) => void>>()
  readonly childNodes: MiniDomElement[] = []
  readonly style: Record<string, string> & {
    setProperty: (k: string, v: string) => void
    removeProperty: (k: string) => void
  }
  parentElement: MiniDomElement | null = null
  className = ''
  title = ''
  type = ''
  disabled = false
  hidden = false
  private _text = ''

  constructor(tag: string) {
    this.tagName = tag.toUpperCase()
    const bag: Record<string, string> = {}
    this.style = Object.assign(bag, {
      setProperty: (k: string, v: string) => {
        bag[k] = v
      },
      removeProperty: (k: string) => {
        delete bag[k]
      }
    })
  }

  get isConnected(): boolean {
    if (this.tagName === 'BODY') return true
    return Boolean(this.parentElement?.isConnected)
  }

  get children(): MiniDomElement[] {
    return this.childNodes
  }

  get firstElementChild(): MiniDomElement | null {
    return this.childNodes[0] ?? null
  }

  get nextElementSibling(): MiniDomElement | null {
    if (!this.parentElement) return null
    const idx = this.parentElement.childNodes.indexOf(this)
    return idx >= 0 ? (this.parentElement.childNodes[idx + 1] ?? null) : null
  }

  get textContent(): string {
    return this._text + this.childNodes.map((c) => c.textContent).join('')
  }

  set textContent(v: string) {
    this._text = String(v ?? '')
    this.childNodes.length = 0
  }

  setAttribute(k: string, v: string): void {
    this.attrs.set(k, String(v))
    if (k === 'class') this.className = String(v)
  }

  getAttribute(k: string): string | null {
    if (k === 'class') return this.className || this.attrs.get('class') || null
    return this.attrs.get(k) ?? null
  }

  hasAttribute(k: string): boolean {
    return this.attrs.has(k)
  }

  removeAttribute(k: string): void {
    this.attrs.delete(k)
  }

  appendChild(child: MiniDomElement): MiniDomElement {
    if (child.parentElement) child.parentElement.removeChild(child)
    child.parentElement = this
    this.childNodes.push(child)
    return child
  }

  insertBefore(child: MiniDomElement, ref: MiniDomElement | null): MiniDomElement {
    if (!ref) return this.appendChild(child)
    if (child.parentElement) child.parentElement.removeChild(child)
    const idx = this.childNodes.indexOf(ref)
    child.parentElement = this
    if (idx < 0) this.childNodes.push(child)
    else this.childNodes.splice(idx, 0, child)
    return child
  }

  removeChild(child: MiniDomElement): MiniDomElement {
    const idx = this.childNodes.indexOf(child)
    if (idx >= 0) {
      this.childNodes.splice(idx, 1)
      child.parentElement = null
    }
    return child
  }

  remove(): void {
    this.parentElement?.removeChild(this)
  }

  addEventListener(type: string, fn: (ev: unknown) => void): void {
    const list = this.listeners.get(type) ?? []
    list.push(fn)
    this.listeners.set(type, list)
  }

  removeEventListener(type: string, fn: (ev: unknown) => void): void {
    const list = this.listeners.get(type)
    if (!list) return
    const idx = list.indexOf(fn)
    if (idx >= 0) list.splice(idx, 1)
  }

  contains(other: unknown): boolean {
    if (other === this) return true
    return this.childNodes.some((c) => c.contains(other))
  }

  matchesSimple(sel: string): boolean {
    const s = sel.trim()
    const attrEq = /^\[([^=\]]+)="([^"]*)"\]$/.exec(s)
    if (attrEq) return this.getAttribute(attrEq[1]!) === attrEq[2]
    const attrOnly = /^\[([^=\]]+)\]$/.exec(s)
    if (attrOnly) return this.hasAttribute(attrOnly[1]!)
    if (s.startsWith('.')) {
      const cls = s.slice(1)
      return this.className.split(/\s+/).includes(cls)
    }
    return this.tagName.toLowerCase() === s.toLowerCase()
  }

  matches(selector: string): boolean {
    return selector.split(',').some((part) => {
      const tokens = part.trim().split(/(?=\[|\.)/).filter(Boolean)
      return tokens.length > 0 && tokens.every((t) => this.matchesSimple(t))
    })
  }

  querySelectorAll(selector: string): MiniDomElement[] {
    const out: MiniDomElement[] = []
    const walk = (node: MiniDomElement) => {
      for (const child of node.childNodes) {
        if (child.matches(selector)) out.push(child)
        walk(child)
      }
    }
    walk(this)
    return out
  }

  querySelector(selector: string): MiniDomElement | null {
    return this.querySelectorAll(selector)[0] ?? null
  }
}

afterEach(async () => {
  setConfiguredZhiyuOrigin(null)
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) {
      await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined)
    }
  }
})

describe('Item #671: External tenant zero-leakage isolation & CIQTEK backward compatibility', () => {
  it('1. resolves tenant feature defaults strictly from zhiyuOrigin and supports explicit overrides', () => {
    expect(isCiqtekZhiyuOrigin(undefined)).toBe(true)
    expect(isCiqtekZhiyuOrigin('https://zhiyu.ciqtek.com')).toBe(true)
    expect(isExternalTenantOrigin('https://zhiyu.ciqtek.com')).toBe(false)
    expect(resolveEnableCommission('https://zhiyu.ciqtek.com')).toBe(true)
    expect(resolveEnableBeisen('https://zhiyu.ciqtek.com')).toBe(true)

    expect(isCiqtekZhiyuOrigin(EXTERNAL_ZHIYU_ORIGIN)).toBe(false)
    expect(isExternalTenantOrigin(EXTERNAL_ZHIYU_ORIGIN)).toBe(true)
    expect(resolveEnableCommission(EXTERNAL_ZHIYU_ORIGIN)).toBe(false)
    expect(resolveEnableBeisen(EXTERNAL_ZHIYU_ORIGIN)).toBe(false)
    expect(resolveTenantBrandName(EXTERNAL_ZHIYU_ORIGIN)).toBe('知遇 AI 招聘')

    // Explicit overrides take precedence
    expect(resolveEnableCommission(EXTERNAL_ZHIYU_ORIGIN, true)).toBe(true)
    expect(resolveEnableBeisen(EXTERNAL_ZHIYU_ORIGIN, true)).toBe(true)
    expect(resolveEnableCommission('https://zhiyu.ciqtek.com', false)).toBe(false)
    expect(resolveTenantBrandName(EXTERNAL_ZHIYU_ORIGIN, '引力波 AI 招聘')).toBe('引力波 AI 招聘')
  })

  it('2. hydrates ZhiyuClient from persisted zhiyuOrigin, updates dynamically on onConfigChange, and blocks commission/beisen HTTP APIs with 403', async () => {
    const dir = await makeTempDir('item671-host-')
    const wbDir = path.join(dir, '.workbench')
    await fs.mkdir(wbDir, { recursive: true })
    await fs.writeFile(
      path.join(wbDir, 'config.json'),
      JSON.stringify({ zhiyuOrigin: EXTERNAL_ZHIYU_ORIGIN, disabledPlatforms: [] }, null, 2),
      'utf8'
    )

    const fetchedUrls: string[] = []
    const plugin = createRecruitingHostPlugin({
      hrWorkspace: dir,
      secretStoreOptions: { mode: 'memory' },
      skipMobileBridge: true,
      fetchImpl: async (input) => {
        const url = String(input)
        fetchedUrls.push(url)
        if (url.endsWith('/api/skill/device/start')) {
          return new Response(
            JSON.stringify({
              deviceCode: 'dc-ext',
              userCode: 'EXT1234',
              expiresAt: new Date(Date.now() + 300_000).toISOString(),
              interval: 2
            }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          )
        }
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        })
      }
    })

    try {
      // ConfigStore & ZhiyuClient start immediately on external origin with commission & beisen disabled
      expect(plugin.configStore.getZhiyuOriginSync()).toBe(EXTERNAL_ZHIYU_ORIGIN)
      expect(plugin.configStore.isExternalTenantSync()).toBe(true)
      expect(plugin.configStore.getEnableCommissionSync()).toBe(false)
      expect(plugin.configStore.getEnableBeisenSync()).toBe(false)
      expect(plugin.zhiyuClient.getOrigin()).toBe(EXTERNAL_ZHIYU_ORIGIN)

      // Device auth start hits zhiyu.gamstek.com, never zhiyu.ciqtek.com
      await plugin.zhiyuClient.startDeviceAuth()
      expect(fetchedUrls).toContain(`${EXTERNAL_ZHIYU_ORIGIN}/api/skill/device/start`)
      expect(fetchedUrls.some((u) => u.includes('zhiyu.ciqtek.com'))).toBe(false)

      // Preferences GET returns full tenant metadata
      const prefsRes = await plugin.httpRouter.handleRequest({
        method: 'GET',
        path: '/api/recruiting/preferences'
      })
      expect(prefsRes.status).toBe(200)
      const prefsBody = (prefsRes.body as { data: Record<string, unknown> }).data
      expect(prefsBody.zhiyuOrigin).toBe(EXTERNAL_ZHIYU_ORIGIN)
      expect(prefsBody.enableCommission).toBe(false)
      expect(prefsBody.enableBeisen).toBe(false)
      expect(prefsBody.tenantBrandName).toBe('知遇 AI 招聘')
      expect(prefsBody.disabledPlatforms).toEqual([])

      // Commission endpoints return 403 COMMISSION_FEATURE_DISABLED
      const commStatus = await plugin.httpRouter.handleRequest({
        method: 'GET',
        path: '/api/recruiting/commission/status'
      })
      expect(commStatus.status).toBe(403)
      expect((commStatus.body as { error?: { code?: string } }).error?.code).toBe(
        'COMMISSION_FEATURE_DISABLED'
      )

      const commEnsure = await plugin.httpRouter.handleRequest({
        method: 'POST',
        path: '/api/recruiting/commission/bot/ensure',
        body: {}
      })
      expect(commEnsure.status).toBe(403)
      expect((commEnsure.body as { error?: { code?: string } }).error?.code).toBe(
        'COMMISSION_FEATURE_DISABLED'
      )

      // Beisen endpoints return 403 BEISEN_FEATURE_DISABLED
      const beisenStatus = await plugin.httpRouter.handleRequest({
        method: 'GET',
        path: '/api/recruiting/beisen/status'
      })
      expect(beisenStatus.status).toBe(403)
      expect((beisenStatus.body as { error?: { code?: string } }).error?.code).toBe(
        'BEISEN_FEATURE_DISABLED'
      )

      // Guide readiness reports commissionVisible=false, enableBeisen=false, without probing Beisen
      const readinessRes = await plugin.httpRouter.handleRequest({
        method: 'GET',
        path: '/api/recruiting/guide/readiness'
      })
      expect(readinessRes.status).toBe(200)
      const readinessBody = (readinessRes.body as { data: Record<string, unknown> }).data
      expect(readinessBody.commissionVisible).toBe(false)
      expect(readinessBody.enableBeisen).toBe(false)
      expect(fetchedUrls.some((u) => u.includes('beisen-proxy'))).toBe(false)

      // Dynamic config update propagates zhiyuOrigin to ZhiyuClient immediately
      const nextOrigin = 'https://zhiyu.alt-tenant.example'
      await plugin.configStore.updateConfig({ zhiyuOrigin: nextOrigin })
      expect(plugin.zhiyuClient.getOrigin()).toBe(nextOrigin)
      expect(plugin.configStore.getEnableCommissionSync()).toBe(false)
      expect(plugin.configStore.getEnableBeisenSync()).toBe(false)
    } finally {
      await plugin.dispose()
    }
  })

  it('3. allows remembering external zhiyuOrigin URLs in browser-tab-url-memory while rejecting ciqtek.com cross-tenant URLs', () => {
    expect(
      sanitizePersistableBrowserUrl('zhiyu', `${EXTERNAL_ZHIYU_ORIGIN}/batches/b-1`, {
        origin: EXTERNAL_ZHIYU_ORIGIN
      })
    ).toBe(`${EXTERNAL_ZHIYU_ORIGIN}/batches/b-1`)

    setConfiguredZhiyuOrigin(EXTERNAL_ZHIYU_ORIGIN)
    expect(getConfiguredZhiyuOrigin()).toBe(EXTERNAL_ZHIYU_ORIGIN)
    expect(sanitizePersistableBrowserUrl('zhiyu', `${EXTERNAL_ZHIYU_ORIGIN}/screening/42`)).toBe(
      `${EXTERNAL_ZHIYU_ORIGIN}/screening/42`
    )
    expect(sanitizePersistableBrowserUrl('zhiyu', 'https://zhiyu.ciqtek.com/batches/b-1')).toBeNull()
  })

  it('4. hides commission/beisen in client sidebar, BotsPanel bridge, guide view, and renders ZhiyuPlatformTab with external origin', async () => {
    // 4a. ZhiyuPlatformTab renders external origin with zero zhiyu.ciqtek.com
    const dummyApi = {} as unknown as RecruitingApiClient
    const zhiyuHtml = renderToStaticMarkup(
      createElement(ZhiyuPlatformTab, { apiClient: dummyApi, origin: EXTERNAL_ZHIYU_ORIGIN })
    )
    expect(zhiyuHtml).toContain(`data-zhiyu-origin="${EXTERNAL_ZHIYU_ORIGIN}"`)
    expect(zhiyuHtml).not.toContain('zhiyu.ciqtek.com')

    // 4b. Guide model, view & DingTalk markdown exclude Beisen when enableBeisen=false
    const extReadiness = createFallbackGuideReadiness([], false, false)
    const extVm = buildGuideViewModel(extReadiness)
    expect(extVm.readinessCards.some((c) => c.id === 'ready-beisen')).toBe(false)
    expect(extVm.chapters.some((c) => c.id === 'beisen')).toBe(false)
    const faqChapter = extVm.chapters.find((c) => c.id === 'faq')
    expect(faqChapter?.shortLabel).toContain('④')

    const guideHtml = renderToStaticMarkup(
      createElement(RecruitingUserGuideView, {
        readiness: extReadiness,
        enableBeisen: false
      })
    )
    expect(guideHtml).not.toContain('北森')
    expect(guideHtml).not.toContain('AI 电话')

    const dingTalkMd = buildDingTalkGuideMarkdown(extReadiness)
    expect(dingTalkMd).not.toContain('北森')
    expect(dingTalkMd).not.toContain('AI 电话')

    // 4c. Standalone client plugin removes commission & beisen sidebar panels when disabled
    const activeSidebarPanelIds = new Set<string>()
    const clientDisposers: Array<() => void> = []
    const originalFetch = globalThis.fetch
    globalThis.fetch = vi.fn(async (input) => {
      const url = String(input)
      if (url.includes('/api/recruiting/preferences')) {
        return new Response(
          JSON.stringify({
            ok: true,
            data: {
              zhiyuOrigin: EXTERNAL_ZHIYU_ORIGIN,
              enableCommission: false,
              enableBeisen: false,
              tenantBrandName: '知遇 AI 招聘',
              disabledPlatforms: [],
              dispatcherSummaryOnly: true,
              autoOpenBotsOnStartup: true
            }
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        )
      }
      return new Response(JSON.stringify({ ok: true, data: {} }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      })
    }) as typeof globalThis.fetch
    try {
      const mockClientCtx: DshClientContext = {
        slots: {
          inject: (_slotName, factory) => factory(),
          register: (desc: DshSlotDescriptor) => {
            if (desc.name === 'sidebar.panellist' && desc.id) {
              activeSidebarPanelIds.add(desc.id)
              return () => activeSidebarPanelIds.delete(desc.id!)
            }
            return () => undefined
          }
        },
        effect: (cb) => {
          const d = cb()
          if (typeof d === 'function') clientDisposers.push(d)
          return () => undefined
        },
        inject: () => undefined
      }
      applyClientPlugin(mockClientCtx)
      // Wait for async preferences hydration
      await new Promise((r) => setTimeout(r, 40))
      expect(activeSidebarPanelIds.has(RECRUITING_COMMISSION_PANEL_ID)).toBe(false)
      expect(activeSidebarPanelIds.has(RECRUITING_CHANNEL_BEISEN_PANEL_ID)).toBe(false)
      expect(getConfiguredZhiyuOrigin()).toBe(EXTERNAL_ZHIYU_ORIGIN)
      for (const d of clientDisposers) d()
    } finally {
      globalThis.fetch = originalFetch
    }

    // 4d. BotsPanel bridge hides commission tile, beisen tile, and New Bot commission template, with 0 commission/beisen polls
    const body = new MiniDomElement('body')
    const botsPanel = new MiniDomElement('div')
    botsPanel.className = 'bots-panel'
    const rail = new MiniDomElement('div')
    rail.className = 'bots-rail'
    const railHead = new MiniDomElement('div')
    railHead.className = 'bots-rail-head'
    const nav = new MiniDomElement('div')
    nav.className = 'bots-nav'
    const newBotBtn = new MiniDomElement('button')
    newBotBtn.textContent = '+ 新建 Bot'
    nav.appendChild(newBotBtn)
    rail.appendChild(railHead)
    rail.appendChild(nav)
    const main = new MiniDomElement('div')
    main.className = 'bots-main'
    botsPanel.appendChild(rail)
    botsPanel.appendChild(main)
    body.appendChild(botsPanel)

    const fakeDoc = {
      body,
      createElement: (tag: string) => new MiniDomElement(tag),
      querySelector: (sel: string) => body.querySelector(sel),
      querySelectorAll: (sel: string) => body.querySelectorAll(sel)
    } as unknown as Document

    const getCommissionStatus = vi.fn()
    const getBeisenStatus = vi.fn()
    const mockApi = {
      getPreferences: vi.fn(async () => ({
        zhiyuOrigin: EXTERNAL_ZHIYU_ORIGIN,
        enableCommission: false,
        enableBeisen: false,
        tenantBrandName: '知遇 AI 招聘',
        disabledPlatforms: [],
        dispatcherSummaryOnly: true,
        autoOpenBotsOnStartup: true
      })),
      getChannelsStatus: vi.fn(async () => ({ channels: [] })),
      getZhiyuAuth: vi.fn(async () => ({
        authenticated: false,
        origin: EXTERNAL_ZHIYU_ORIGIN,
        user: null,
        agentId: null,
        expiresAt: null
      })),
      getCommissionStatus,
      getBeisenStatus,
      listBatches: vi.fn(async () => ({ batches: [], totalCandidates: 0 })),
      getGuideReadiness: vi.fn(async () => extReadiness)
    } as unknown as RecruitingApiClient

    const disposeBridge = installBotsPanelCalibrationBridge({
      doc: fakeDoc,
      apiClient: mockApi,
      pollIntervalMs: 60_000,
      mountOverlay: () => () => undefined
    })
    await new Promise((r) => setTimeout(r, 30))

    expect(body.querySelector(`[${BOTS_COMMISSION_TILE_ATTR}]`)).toBeNull()
    expect(body.querySelector(`[${BOTS_BEISEN_TILE_ATTR}]`)).toBeNull()
    expect(body.querySelector(`[${BOTS_COMMISSION_TEMPLATE_ATTR}]`)).toBeNull()
    expect(getCommissionStatus).not.toHaveBeenCalled()
    expect(getBeisenStatus).not.toHaveBeenCalled()
    disposeBridge()
  })

  it('5. parks @beisen when enableBeisen=false, neutralizes system prompts, and skips Beisen startup probes on external tenants', async () => {
    const dir = await makeTempDir('item671-reconciler-')
    const botsJsonPath = path.join(dir, 'bots.json')
    const parkedPath = path.join(dir, 'parked-bots.json')
    await fs.writeFile(
      botsJsonPath,
      JSON.stringify(
        {
          version: 1,
          bots: [
            { id: 'b-zp', handle: 'zp', name: '招聘总控', role: 'primary' },
            { id: 'b-boss', handle: 'boss', name: 'BOSS专员', role: 'bot', team: 'team' },
            { id: 'b-beisen', handle: 'beisen', name: '北森流程专员', role: 'bot', team: 'team' }
          ]
        },
        null,
        2
      ),
      'utf8'
    )

    const parkRes = await reconcileBotVisibilityFiles({
      botsJsonPath,
      parkedBotsPath: parkedPath,
      disabledPlatforms: [],
      enableBeisen: false
    })
    expect(parkRes.parkedHandles).toContain('beisen')
    const afterPark = JSON.parse(await fs.readFile(botsJsonPath, 'utf8')) as {
      bots: Array<{ handle: string }>
    }
    expect(afterPark.bots.map((b) => b.handle)).toEqual(['zp', 'boss'])

    // Re-enabling restores @beisen cleanly
    const restoreRes = await reconcileBotVisibilityFiles({
      botsJsonPath,
      parkedBotsPath: parkedPath,
      disabledPlatforms: [],
      enableBeisen: true
    })
    expect(restoreRes.restoredHandles).toContain('beisen')
    const afterRestore = JSON.parse(await fs.readFile(botsJsonPath, 'utf8')) as {
      bots: Array<{ handle: string }>
    }
    expect(afterRestore.bots.map((b) => b.handle)).toContain('beisen')

    // System prompt neutralization for external tenant
    const extPrompt = buildRecruitingSystemPrompt(true, {
      isDispatcher: true,
      isExternalTenant: true,
      enableCommission: false,
      enableBeisen: false,
      tenantBrandName: '知遇 AI 招聘'
    })
    assertZeroForbiddenLeak('external system prompt', extPrompt)
    expect(extPrompt).not.toContain('北森')

    // Cordis plugin startup on external tenant skips Beisen startup probe & neutralizes tool description
    const extWs = await makeTempDir('item671-cordis-')
    await fs.mkdir(path.join(extWs, '.workbench'), { recursive: true })
    await fs.writeFile(
      path.join(extWs, '.workbench', 'config.json'),
      JSON.stringify({ zhiyuOrigin: EXTERNAL_ZHIYU_ORIGIN, disabledPlatforms: [] }, null, 2),
      'utf8'
    )
    const registeredTools: Array<{ name: string; description: string }> = []
    const disposers: Array<() => void> = []
    const mockCtx: DshCordisContext = {
      tools: {
        register: (tool) => {
          registeredTools.push({ name: tool.name, description: tool.description })
          return () => undefined
        },
        guard: () => () => undefined
      },
      inject: () => undefined,
      on: (_event, _cb) => () => undefined,
      effect: (cb) => {
        const d = cb()
        if (typeof d === 'function') disposers.push(d)
        return () => undefined
      }
    }
    const fetchSpy = vi.fn(async () => new Response('{}', { status: 200 }))
    await applyRecruitingDshPlugin(mockCtx, {
      hrWorkspace: extWs,
      secretStoreOptions: { mode: 'memory' },
      skipMobileBridge: true,
      dshToolsModule: createFallbackDshToolsModule(),
      fetchImpl: fetchSpy as unknown as typeof globalThis.fetch
    })
    await new Promise((r) => setTimeout(r, 30))
    const zhiyuQueryTool = registeredTools.find((t) => t.name === 'recruit_zhiyu_query')
    expect(zhiyuQueryTool).toBeDefined()
    expect(zhiyuQueryTool?.description).not.toContain('宋效明')
    expect(fetchSpy).not.toHaveBeenCalled()
    for (const d of disposers) d()
  })

  it('6. bootstrap-hr-desktop.mjs produces ZERO CIQTEK/commission/beisen leakage for external tenants (explicit flag AND auto-detected config.json)', async () => {
    const root = await makeTempDir('item671-bootstrap-ext-')
    const bundleDir = createRealPresetsFakeBundle(root, 'item671-ext-build')

    // Scenario A: fresh install with --zhiyu-origin https://zhiyu.gamstek.com
    const homeA = path.join(root, 'homeA')
    const dshHomeA = path.join(homeA, '.dsh')
    execFileSync(
      process.execPath,
      [
        BOOTSTRAP_SCRIPT,
        '--bundle-dir',
        bundleDir,
        '--dsh-home',
        dshHomeA,
        '--home',
        homeA,
        '--zhiyu-origin',
        EXTERNAL_ZHIYU_ORIGIN
      ],
      { encoding: 'utf8' }
    )

    const cfgA = JSON.parse(
      await fs.readFile(
        path.join(homeA, '.local', 'share', 'zhiyu-workbench', '.workbench', 'config.json'),
        'utf8'
      )
    ) as Record<string, unknown>
    expect(cfgA.zhiyuOrigin).toBe(EXTERNAL_ZHIYU_ORIGIN)
    expect(cfgA.enableCommission).toBe(false)
    expect(cfgA.enableBeisen).toBe(false)
    expect(cfgA.disabledPlatforms).toEqual([])

    const agentsMdA = await fs.readFile(
      path.join(homeA, '.local', 'share', 'zhiyu-workbench', 'agent-workdir', 'AGENTS.md'),
      'utf8'
    )
    const botsJsonRawA = await fs.readFile(path.join(dshHomeA, 'cache', 'bots', 'bots.json'), 'utf8')
    const settingsJsonRawA = await fs.readFile(
      path.join(dshHomeA, 'cache', 'bots', 'settings.json'),
      'utf8'
    )
    const cordisPatchA = await fs.readFile(
      path.join(dshHomeA, 'profiles', 'desktop', 'cordis.patch.yml'),
      'utf8'
    )

    assertZeroForbiddenLeak('external AGENTS.md', agentsMdA)
    assertZeroForbiddenLeak('external bots.json', botsJsonRawA)
    assertZeroForbiddenLeak('external settings.json', settingsJsonRawA)
    assertZeroForbiddenLeak('external cordis.patch.yml', cordisPatchA)
    expect(cordisPatchA).not.toContain('sales-commission')
    expect(fsSync.existsSync(path.join(homeA, '.local', 'share', 'zhiyu-commission'))).toBe(false)

    const botsDocA = JSON.parse(botsJsonRawA) as { bots: Array<{ handle: string }> }
    expect(botsDocA.bots.map((b) => b.handle).sort()).toEqual([
      'boss',
      'job51',
      'liepin',
      'zhilian',
      'zp'
    ])

    // Scenario B: auto-detected from pre-existing `.workbench/config.json` (no extra CLI flags, matching Electron desktop-start)
    const homeB = path.join(root, 'homeB')
    const dshHomeB = path.join(homeB, '.dsh')
    const cfgPathB = path.join(
      homeB,
      '.local',
      'share',
      'zhiyu-workbench',
      '.workbench',
      'config.json'
    )
    writeFileEnsureSync(
      cfgPathB,
      JSON.stringify({ zhiyuOrigin: EXTERNAL_ZHIYU_ORIGIN, disabledPlatforms: [] }, null, 2)
    )
    execFileSync(
      process.execPath,
      [BOOTSTRAP_SCRIPT, '--bundle-dir', bundleDir, '--dsh-home', dshHomeB, '--home', homeB],
      { encoding: 'utf8' }
    )

    const agentsMdB = await fs.readFile(
      path.join(homeB, '.local', 'share', 'zhiyu-workbench', 'agent-workdir', 'AGENTS.md'),
      'utf8'
    )
    const botsJsonRawB = await fs.readFile(path.join(dshHomeB, 'cache', 'bots', 'bots.json'), 'utf8')
    const cordisPatchB = await fs.readFile(
      path.join(dshHomeB, 'profiles', 'desktop', 'cordis.patch.yml'),
      'utf8'
    )
    assertZeroForbiddenLeak('auto-detected AGENTS.md', agentsMdB)
    assertZeroForbiddenLeak('auto-detected bots.json', botsJsonRawB)
    assertZeroForbiddenLeak('auto-detected cordis.patch.yml', cordisPatchB)
    expect(fsSync.existsSync(path.join(homeB, '.local', 'share', 'zhiyu-commission'))).toBe(false)

    // setup-recruiting-bots.mjs --dry-run respects external workspace config
    const dryRunOut = execFileSync(
      process.execPath,
      [
        SETUP_BOTS_SCRIPT,
        '--dry-run',
        '--workspace',
        path.join(homeA, '.local', 'share', 'zhiyu-workbench')
      ],
      { encoding: 'utf8' }
    )
    expect(dryRunOut).toContain(`zhiyuOrigin=${EXTERNAL_ZHIYU_ORIGIN}`)
    expect(dryRunOut).toContain('external=true enableCommission=false enableBeisen=false')
    expect(dryRunOut).toContain('@beisen [SKIPPED -> enableBeisen=false]')
    expect(dryRunOut).toContain('commission: disabled')
  })

  it('7. preserves 100% CIQTEK backward compatibility (enableCommission=true, enableBeisen=true, 59/59 tools, @xs 59/59 deny)', async () => {
    const dir = await makeTempDir('item671-ciqtek-')
    const configStore = new ConfigStore({ hrWorkspace: dir })
    expect(configStore.getZhiyuOriginSync()).toBe('https://zhiyu.ciqtek.com')
    expect(configStore.isExternalTenantSync()).toBe(false)
    expect(configStore.getEnableCommissionSync()).toBe(true)
    expect(configStore.getEnableBeisenSync()).toBe(true)

    // 59/59 tools preserved & @xs deny list intact
    expect(ALL_RECRUITING_TOOL_NAMES).toHaveLength(59)
    const ciqtekRegisteredTools: string[] = []
    const ciqtekDisposers: Array<() => void> = []
    const ciqtekCtx: DshCordisContext = {
      tools: {
        register: (tool) => {
          ciqtekRegisteredTools.push(tool.name)
          return () => undefined
        },
        guard: () => () => undefined
      },
      inject: () => undefined,
      on: () => () => undefined,
      effect: (cb) => {
        const d = cb()
        if (typeof d === 'function') ciqtekDisposers.push(d)
        return () => undefined
      }
    }
    await applyRecruitingDshPlugin(ciqtekCtx, {
      hrWorkspace: dir,
      secretStoreOptions: { mode: 'memory' },
      skipStartupHydration: true,
      skipMobileBridge: true,
      dshToolsModule: createFallbackDshToolsModule()
    })
    expect(ciqtekRegisteredTools).toHaveLength(59)
    const toolNameSet = new Set(ciqtekRegisteredTools)
    for (const deniedTool of ALL_RECRUITING_TOOL_NAMES) {
      expect(toolNameSet.has(deniedTool)).toBe(true)
    }
    for (const d of ciqtekDisposers) d()

    // CIQTEK HTTP API allows commission & beisen routes (not 403), using deterministic offline mock fetch & isolated commissionOptions
    const plugin = createRecruitingHostPlugin({
      hrWorkspace: dir,
      secretStoreOptions: { mode: 'memory' },
      skipMobileBridge: true,
      commissionOptions: {
        homeDir: dir,
        dshHome: path.join(dir, '.dsh'),
        commandExecutor: async () => ({ exitCode: 1, stdout: '', stderr: '' })
      },
      fetchImpl: async () =>
        new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        })
    })
    try {
      const prefs = await plugin.httpRouter.handleRequest({
        method: 'GET',
        path: '/api/recruiting/preferences'
      })
      expect(prefs.status).toBe(200)
      const prefsData = (prefs.body as { data: Record<string, unknown> }).data
      expect(prefsData.enableCommission).toBe(true)
      expect(prefsData.enableBeisen).toBe(true)

      const commRes = await plugin.httpRouter.handleRequest({
        method: 'GET',
        path: '/api/recruiting/commission/status'
      })
      expect(commRes.status).toBe(200)

      const beisenRes = await plugin.httpRouter.handleRequest({
        method: 'GET',
        path: '/api/recruiting/beisen/status'
      })
      expect(beisenRes.status).toBe(200)
    } finally {
      await plugin.dispose()
    }

    // CIQTEK guide keeps Beisen chapter & readiness card
    const ciqtekReadiness = createFallbackGuideReadiness()
    const ciqtekVm = buildGuideViewModel(ciqtekReadiness)
    expect(ciqtekVm.readinessCards.some((c) => c.id === 'ready-beisen')).toBe(true)
    expect(ciqtekVm.chapters.some((c) => c.id === 'beisen')).toBe(true)

    // CIQTEK bootstrap still seeds all 6 bots including @beisen, commission workdir & uv
    const root = await makeTempDir('item671-bootstrap-ciqtek-')
    const bundleDir = createRealPresetsFakeBundle(root, 'item671-ciqtek-build')
    const home = path.join(root, 'home')
    const dshHome = path.join(home, '.dsh')
    execFileSync(
      process.execPath,
      [BOOTSTRAP_SCRIPT, '--bundle-dir', bundleDir, '--dsh-home', dshHome, '--home', home],
      { encoding: 'utf8' }
    )
    const botsDoc = JSON.parse(
      await fs.readFile(path.join(dshHome, 'cache', 'bots', 'bots.json'), 'utf8')
    ) as { bots: Array<{ handle: string }> }
    expect(botsDoc.bots.map((b) => b.handle).sort()).toEqual([
      'beisen',
      'boss',
      'job51',
      'liepin',
      'zhilian',
      'zp'
    ])
    const cordisPatch = await fs.readFile(
      path.join(dshHome, 'profiles', 'desktop', 'cordis.patch.yml'),
      'utf8'
    )
    expect(cordisPatch).toContain('commission:')
    expect(cordisPatch).toContain('xs:')
    expect(
      fsSync.existsSync(path.join(home, '.local', 'share', 'zhiyu-commission', 'bin', 'uv'))
    ).toBe(true)
    // Neutralizer does not strip brand when given custom text
    expect(neutralizeExternalTenantText('国仪量子（CIQTEK）招聘', { brandName: '引力波招聘' })).toBe(
      '引力波招聘招聘'
    )
  })

  it('8. Item #824 anti-regression: zero runtime/preset leakage across SOP V3, all 7 presets + 4 manuals, role-tool-profile, tools.guard, and Mobile Bridge', async () => {
    const extOpts = {
      brandName: '知遇 AI 招聘',
      enableCommission: false,
      enableBeisen: false
    } as const

    // 8a. buildRecruitingScheduledRoundSopV3: dynamic platform scope & 0 forbidden terms for external tenants
    const extSopAllOpen = buildRecruitingScheduledRoundSopV3({
      disabledPlatforms: [],
      isExternalTenant: true,
      enableCommission: false,
      enableBeisen: false,
      tenantBrandName: '知遇 AI 招聘'
    })
    assertZeroForbiddenLeak('external SOP V3 (disabledPlatforms=[])', extSopAllOpen)
    expect(extSopAllOpen).toContain('猎聘 / BOSS直聘 / 智联招聘 / 前程无忧')
    expect(extSopAllOpen).not.toContain('仅覆盖已开放的 BOSS直聘 / 智联招聘')

    const extSopPartial = buildRecruitingScheduledRoundSopV3({
      disabledPlatforms: ['liepin', '51job'],
      isExternalTenant: true,
      enableCommission: false,
      enableBeisen: false,
      tenantBrandName: '知遇 AI 招聘'
    })
    assertZeroForbiddenLeak('external SOP V3 (disabledPlatforms=[liepin,51job])', extSopPartial)
    expect(extSopPartial).toContain('仅覆盖已开放的 BOSS直聘 / 智联招聘')

    // 8b. buildRecruitingSystemPrompt (dispatcher + specialist, with & without SOP V3 / guide)
    for (const [label, promptText] of [
      [
        'external @zp system prompt (with SOP V3 & guide)',
        buildRecruitingSystemPrompt(true, {
          isDispatcher: true,
          includeProductGuide: true,
          includeScheduledRoundSop: true,
          disabledPlatforms: [],
          isExternalTenant: true,
          enableCommission: false,
          enableBeisen: false,
          tenantBrandName: '知遇 AI 招聘'
        })
      ],
      [
        'external @zp system prompt (policy only)',
        buildRecruitingSystemPrompt(true, {
          isDispatcher: true,
          includeProductGuide: true,
          includeScheduledRoundSop: false,
          disabledPlatforms: [],
          isExternalTenant: true,
          enableCommission: false,
          enableBeisen: false,
          tenantBrandName: '知遇 AI 招聘'
        })
      ],
      [
        'external specialist system prompt',
        buildRecruitingSystemPrompt(false, {
          isDispatcher: false,
          includeProductGuide: false,
          includeScheduledRoundSop: true,
          disabledPlatforms: [],
          isExternalTenant: true,
          enableCommission: false,
          enableBeisen: false,
          tenantBrandName: '知遇 AI 招聘'
        })
      ]
    ] as const) {
      assertZeroForbiddenLeak(label, promptText)
    }

    // 8c. All 7 target presets/personas + 4 channel CLI manuals pass 20+ forbidden term scan after neutralization
    const agentsMdNeutral = neutralizeExternalTenantText(
      await fs.readFile(path.join(REPO_ROOT, 'presets', 'zhiyu-recruiting', 'AGENTS.md'), 'utf8'),
      extOpts
    )
    assertZeroForbiddenLeak('neutralized presets/zhiyu-recruiting/AGENTS.md', agentsMdNeutral)

    const zpPlaybookNeutral = neutralizeExternalTenantText(
      await fs.readFile(
        path.join(REPO_ROOT, 'presets', 'skills', 'zp-dispatch-playbook', 'SKILL.md'),
        'utf8'
      ),
      extOpts
    )
    assertZeroForbiddenLeak(
      'neutralized presets/skills/zp-dispatch-playbook/SKILL.md',
      zpPlaybookNeutral
    )

    const botsTeamRaw = JSON.parse(
      await fs.readFile(path.join(REPO_ROOT, 'presets', 'bots-team.json'), 'utf8')
    ) as {
      team: { description: string }
      primary: { bio: string; persona: string }
      commonRules: string
      specialists: Array<{
        handle: string
        bio: string
        specificRules: string
        skipCommonRules?: boolean
        skillDirs?: string[]
      }>
    }
    assertZeroForbiddenLeak(
      'neutralized bots-team team.description',
      neutralizeExternalTenantText(botsTeamRaw.team.description, extOpts)
    )
    assertZeroForbiddenLeak(
      'neutralized bots-team @zp bio',
      neutralizeExternalTenantText(botsTeamRaw.primary.bio, extOpts)
    )
    assertZeroForbiddenLeak(
      'neutralized bots-team @zp persona',
      neutralizeExternalTenantText(botsTeamRaw.primary.persona, extOpts)
    )
    const commonNeutral = neutralizeExternalTenantText(botsTeamRaw.commonRules, extOpts)
    assertZeroForbiddenLeak('neutralized bots-team commonRules', commonNeutral)

    for (const sp of botsTeamRaw.specialists) {
      if (sp.handle === 'beisen') continue
      const spPersona = sp.skipCommonRules
        ? neutralizeExternalTenantText(sp.specificRules, extOpts)
        : `${neutralizeExternalTenantText(sp.specificRules, extOpts)}\n\n${commonNeutral}`
      assertZeroForbiddenLeak(`neutralized bots-team @${sp.handle} bio`, neutralizeExternalTenantText(sp.bio, extOpts))
      assertZeroForbiddenLeak(`neutralized bots-team @${sp.handle} persona`, spPersona)
      for (const sd of sp.skillDirs ?? []) {
        const manualRaw = await fs.readFile(
          path.join(REPO_ROOT, 'presets', 'skills', sd, 'SKILL.md'),
          'utf8'
        )
        assertZeroForbiddenLeak(
          `neutralized presets/skills/${sd}/SKILL.md`,
          neutralizeExternalTenantText(manualRaw, extOpts)
        )
      }
    }

    // 8d. role-tool-profile: enableBeisen=false denies all 15 recruit_beisen_* tools for @zp while preserving 59/59 registry & @xs 59/59 deny
    const allBeisenTools = ALL_RECRUITING_TOOL_NAMES.filter((n) => n.startsWith('recruit_beisen_'))
    expect(ALL_RECRUITING_TOOL_NAMES).toHaveLength(59)
    expect(allBeisenTools).toHaveLength(15)

    const xsExt = resolveRoleToolProfile({ botHandle: 'xs', isCommission: true, enableBeisen: false })
    expect(xsExt.deniedRecruitingTools).toHaveLength(59)
    expect(xsExt.allowedRecruitingTools).toHaveLength(0)

    const zpCiqtek = resolveRoleToolProfile({ botHandle: 'zp', isDispatcher: true })
    for (const bt of allBeisenTools) {
      expect(zpCiqtek.allowedRecruitingTools).toContain(bt)
    }

    const zpExternal = resolveRoleToolProfile({
      botHandle: 'zp',
      isDispatcher: true,
      enableBeisen: false
    })
    for (const bt of allBeisenTools) {
      expect(zpExternal.allowedRecruitingTools).not.toContain(bt)
      expect(zpExternal.deniedRecruitingTools).toContain(bt)
      expect(zpExternal.denyList).toContain(bt)
    }
    expect(zpExternal.allowedRecruitingTools).toContain('recruit_ops_control')
    expect(zpExternal.allowedRecruitingTools).toContain('recruit_zhiyu_push')

    // 8e. Cordis host plugin on external tenant: per-agent SOP V3 is neutralized, tools.restrict denies 15 Beisen tools, and ctx.tools.guard returns BEISEN_FEATURE_DISABLED
    const extRoot = await makeTempDir('item824-cordis-ext-')
    const extWs = path.join(extRoot, 'wb')
    const extDshHome = path.join(extRoot, '.dsh')
    await fs.mkdir(path.join(extWs, '.workbench'), { recursive: true })
    await fs.mkdir(path.join(extDshHome, 'cache', 'bots'), { recursive: true })
    await fs.writeFile(
      path.join(extWs, '.workbench', 'config.json'),
      JSON.stringify({ zhiyuOrigin: EXTERNAL_ZHIYU_ORIGIN, disabledPlatforms: [] }, null, 2),
      'utf8'
    )
    await fs.writeFile(
      path.join(extDshHome, 'cache', 'bots', 'bots.json'),
      JSON.stringify({
        bots: [
          { id: 'bot-zp', handle: 'zp', name: '招聘总控', role: 'primary', sessionId: 'sess-zp-ext' },
          { id: 'bot-boss', handle: 'boss', name: 'BOSS专员', role: 'bot', sessionId: 'sess-boss-ext' }
        ]
      }),
      'utf8'
    )

    const capturedSections = new Map<string, Map<string, string>>()
    const capturedDenyLists = new Map<string, readonly string[]>()
    const makeMockAgent = (sid: string) => {
      const secMap = new Map<string, string>()
      capturedSections.set(sid, secMap)
      const promptSvc: DshSystemPromptServiceLike = {
        section: (sec) => {
          secMap.set(sec.name, sec.text)
          return () => {
            secMap.delete(sec.name)
          }
        }
      }
      return {
        id: sid,
        session: { id: sid },
        ctx: {
          systemPrompt: promptSvc,
          tools: {
            restrict: (spec: { deny?: readonly string[] }) => {
              capturedDenyLists.set(sid, spec.deny ?? [])
              return () => undefined
            }
          }
        }
      }
    }

    const mockAgents = [makeMockAgent('sess-zp-ext'), makeMockAgent('sess-boss-ext')]
    const guards: Array<(exec: DshToolExecution) => unknown> = []
    const disposers: Array<() => void> = []
    const extCtx: DshCordisContext = {
      tools: {
        register: () => () => undefined,
        guard: (fn) => {
          guards.push(fn)
          return () => undefined
        }
      },
      agents: {
        list: () => mockAgents
      } as unknown as DshCordisContext['agents'],
      inject: (deps, cb) => {
        if (deps.includes('agents')) {
          void cb(extCtx)
        }
      },
      on: () => () => undefined,
      effect: (cb) => {
        const d = cb()
        if (typeof d === 'function') disposers.push(d)
        return () => undefined
      }
    }

    await applyRecruitingDshPlugin(extCtx, {
      hrWorkspace: extWs,
      secretStoreOptions: { mode: 'memory' },
      skipStartupHydration: true,
      skipMobileBridge: true,
      dshToolsModule: createFallbackDshToolsModule(),
      commissionOptions: { homeDir: extRoot, dshHome: extDshHome }
    })

    try {
      for (const sid of ['sess-zp-ext', 'sess-boss-ext']) {
        const sections = capturedSections.get(sid)!
        const policyText = sections.get('recruiting:policy') ?? ''
        const sopText = sections.get(RECRUITING_SCHEDULED_SOP_SECTION_NAME) ?? ''
        expect(policyText.length).toBeGreaterThan(100)
        expect(sopText.length).toBeGreaterThan(100)
        assertZeroForbiddenLeak(`${sid} recruiting:policy`, policyText)
        assertZeroForbiddenLeak(`${sid} recruiting:scheduled-sop-v3`, sopText)
        expect(sopText).toContain('猎聘 / BOSS直聘 / 智联招聘 / 前程无忧')
      }

      const zpDenied = capturedDenyLists.get('sess-zp-ext') ?? []
      for (const bt of allBeisenTools) {
        expect(zpDenied, `@zp external tools.restrict must deny ${bt}`).toContain(bt)
      }

      for (const toolName of ['recruit_beisen_list_actions', 'recruit_beisen_call', 'recruit_beisen_phone_call']) {
        const mockExec = {
          callId: `call-ext-${toolName}`,
          name: toolName,
          arguments: {},
          signal: new AbortController().signal,
          sessionId: 'sess-zp-ext'
        } as DshToolExecution
        const blocked = guards
          .map((g) => g(mockExec))
          .find((res) => Boolean(res)) as { info?: { code?: string }; reason?: string } | undefined
        expect(blocked, `guard must block ${toolName} on external tenant`).toBeDefined()
        expect(blocked?.info?.code).toBe('BEISEN_FEATURE_DISABLED')
        assertZeroForbiddenLeak(`guard error reason for ${toolName}`, blocked?.reason ?? '')
      }
    } finally {
      for (const d of disposers) d()
    }

    // 8f. RecruitingMobileBridge on external tenant: health hides beisen_phone_readback & /recruiting-mobile/beisen/* returns 403 BEISEN_FEATURE_DISABLED
    const bridgeWs = await makeTempDir('item824-bridge-ext-')
    await fs.mkdir(path.join(bridgeWs, '.workbench'), { recursive: true })
    await fs.writeFile(
      path.join(bridgeWs, '.workbench', 'config.json'),
      JSON.stringify({ zhiyuOrigin: EXTERNAL_ZHIYU_ORIGIN, disabledPlatforms: [] }, null, 2),
      'utf8'
    )
    const bridgePlugin = createRecruitingHostPlugin({
      hrWorkspace: bridgeWs,
      secretStoreOptions: { mode: 'memory' }
    })
    try {
      const desc = await bridgePlugin.mobileBridge.start()
      const base = `http://127.0.0.1:${desc.port}`
      const authHeaders = {
        'x-recruiting-internal-token': desc.token,
        'content-type': 'application/json'
      }

      const healthRes = await fetch(`${base}/recruiting-mobile/health`, { headers: authHeaders })
      expect(healthRes.status).toBe(200)
      const healthJson = (await healthRes.json()) as {
        ok: boolean
        features: string[]
        disabledPlatforms: string[]
        tenant: { isExternalTenant: boolean; brandName: string; enableBeisen: boolean }
      }
      expect(healthJson.ok).toBe(true)
      expect(healthJson.features).toContain('job_prompts')
      expect(healthJson.features).not.toContain('beisen_phone_readback')
      expect(healthJson.disabledPlatforms).toEqual([])
      expect(healthJson.tenant).toEqual({
        isExternalTenant: true,
        brandName: '知遇 AI 招聘',
        enableBeisen: false
      })

      for (const reqSpec of [
        { method: 'GET', path: '/recruiting-mobile/beisen/phone/calls' },
        { method: 'GET', path: '/recruiting-mobile/beisen/phone/calls/call-1' },
        { method: 'POST', path: '/recruiting-mobile/beisen/phone/calls/call-1/readback' }
      ]) {
        const res = await fetch(`${base}${reqSpec.path}`, {
          method: reqSpec.method,
          headers: authHeaders,
          ...(reqSpec.method === 'POST' ? { body: '{}' } : {})
        })
        expect(res.status, `${reqSpec.method} ${reqSpec.path} must return 403`).toBe(403)
        const body = (await res.json()) as { ok: boolean; error?: { code?: string } }
        expect(body.ok).toBe(false)
        expect(body.error?.code).toBe('BEISEN_FEATURE_DISABLED')
      }
    } finally {
      await bridgePlugin.dispose()
    }
  })
})

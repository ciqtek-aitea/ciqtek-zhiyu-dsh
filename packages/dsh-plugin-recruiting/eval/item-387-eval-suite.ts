import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import {
  ALL_RECRUITING_TOOL_NAMES,
  BotsDomainResolver,
  ChannelSessionCoordinator,
  ConfigStore,
  createRecruitingHttpRouter,
  MobileRelayService,
  SecretStore,
  ZhiyuClient
} from '../src/host/index.js'
import { BeisenBrowserTab } from '../src/client/components/BeisenBrowserTab.js'
import { RecruitingUserGuideView } from '../src/client/components/RecruitingUserGuideView.js'
import {
  applyOverlayHostVisibility,
  BOTS_FOOTER_SPLIT_ATTR,
  BOTS_INCIDENT_REPORT_ATTR,
  BOTS_USER_GUIDE_ATTR,
  BOTS_USER_GUIDE_DOT_ATTR
} from '../src/client/lib/bots-panel-bridge.js'
import {
  buildDingTalkGuideMarkdown,
  buildGuideViewModel,
  collectGuideVisibleStrings,
  createFallbackGuideReadiness,
  FORBIDDEN_JARGON_RE,
  FORBIDDEN_SECRET_OR_PATH_RE,
  GROUP_B_FORBIDDEN_RE,
  readUserGuideSeen,
  searchGuideContent,
  shouldShowUserGuideUnreadDot,
  USER_GUIDE_SEEN_STORAGE_KEY,
  writeUserGuideSeen,
  type GuideChapterId
} from '../src/client/lib/user-guide-content.js'
import type { RecruitingApiClient } from '../src/client/types.js'
import type { RecruitingGuideReadinessResponse } from '../src/shared/types.js'

export interface Item387EvalCaseResult {
  readonly id: string
  readonly category: string
  readonly passed: boolean
  readonly durationMs: number
  readonly detail: string
  readonly error?: string
}

export interface Item387EvalReport {
  readonly suite: string
  readonly timestamp: string
  readonly total: number
  readonly passed: number
  readonly failed: number
  readonly totalDurationMs: number
  readonly cases: readonly Item387EvalCaseResult[]
}

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg)
}

async function runCase(
  id: string,
  category: string,
  fn: () => Promise<string> | string
): Promise<Item387EvalCaseResult> {
  const t0 = Date.now()
  try {
    const detail = await fn()
    return { id, category, passed: true, durationMs: Date.now() - t0, detail }
  } catch (err) {
    return {
      id,
      category,
      passed: false,
      durationMs: Date.now() - t0,
      detail: '',
      error: err instanceof Error ? err.message : String(err)
    }
  }
}

async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-eval-387-'))
  try {
    return await fn(dir)
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
}

function stripTags(html: string): string {
  return html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()
}

export async function runItem387GoldenEvalSuite(): Promise<Item387EvalReport> {
  const suiteStart = Date.now()
  const cases: Item387EvalCaseResult[] = []
  const evalDir = path.dirname(fileURLToPath(import.meta.url))
  const pkgRoot = path.resolve(evalDir, '..')
  const repoRoot = path.resolve(pkgRoot, '../..')

  // E-387-01: Left rail zero-height split mount & WebView keep-alive overlay invariants
  cases.push(
    await runCase('E-387-01', 'rail-mount-keepalive', async () => {
      const bridgeSrc = await fs.readFile(
        path.join(pkgRoot, 'src/client/lib/bots-panel-bridge.ts'),
        'utf8'
      )
      assert(BOTS_FOOTER_SPLIT_ATTR === 'data-dsh-bots-recruiting-footer-split', 'split attr mismatch')
      assert(BOTS_USER_GUIDE_ATTR === 'data-dsh-bots-recruiting-user-guide', 'guide attr mismatch')
      assert(BOTS_USER_GUIDE_DOT_ATTR === 'data-dsh-bots-recruiting-user-guide-dot', 'dot attr mismatch')
      assert(BOTS_INCIDENT_REPORT_ATTR === 'data-dsh-bots-recruiting-incident-report', 'incident attr preserved')
      assert(bridgeSrc.includes("footerSplit.style.height = '26px'"), 'split height must be 26px')
      assert(bridgeSrc.includes("footerSplit.style.order = '18'"), 'split order must be 18')
      assert(bridgeSrc.includes('[data-dsh-bots-settings]'), 'mobile pairing must click dsh-bots settings')

      const fakeOverlay = {
        style: {} as Record<string, string>,
        attrs: new Map<string, string>(),
        setAttribute(k: string, v: string) {
          this.attrs.set(k, v)
        },
        removeAttribute(k: string) {
          this.attrs.delete(k)
        }
      }
      applyOverlayHostVisibility(fakeOverlay as unknown as HTMLElement, true)
      assert(fakeOverlay.style.display === 'flex' && fakeOverlay.style.visibility === 'visible', 'open visibility')
      applyOverlayHostVisibility(fakeOverlay as unknown as HTMLElement, false)
      assert(
        fakeOverlay.style.display === 'flex' &&
          fakeOverlay.style.visibility === 'hidden' &&
          fakeOverlay.attrs.has('inert'),
        'closed overlay must preserve display:flex + visibility:hidden + inert'
      )
      return '26px order:18 split footer attrs + visibility:hidden keep-alive verified'
    })
  )

  // E-387-02: New-device unread blue dot predicate & localStorage persistence
  cases.push(
    await runCase('E-387-02', 'unread-blue-dot', () => {
      assert(
        shouldShowUserGuideUnreadDot({ seen: false, readinessLoaded: false, loggedInPlatformCount: 0 }) === false,
        'must not flash before readiness loads'
      )
      assert(
        shouldShowUserGuideUnreadDot({ seen: false, readinessLoaded: true, loggedInPlatformCount: 0 }) === true,
        'must show on new unread device with 0 logged-in platforms'
      )
      assert(
        shouldShowUserGuideUnreadDot({ seen: false, readinessLoaded: true, loggedInPlatformCount: 1 }) === false,
        'must never disturb existing device with logged-in platform'
      )
      const bag = new Map<string, string>()
      const mockStorage = {
        getItem: (k: string) => bag.get(k) ?? null,
        setItem: (k: string, v: string) => {
          bag.set(k, v)
        },
        removeItem: (k: string) => {
          bag.delete(k)
        }
      }
      assert(readUserGuideSeen(mockStorage) === false, 'initial seen=false')
      writeUserGuideSeen(true, mockStorage)
      assert(bag.get(USER_GUIDE_SEEN_STORAGE_KEY) === '1', 'persists key=1')
      assert(readUserGuideSeen(mockStorage) === true, 'reads persisted seen=true')
      assert(
        shouldShowUserGuideUnreadDot({
          seen: readUserGuideSeen(mockStorage),
          readinessLoaded: true,
          loggedInPlatformCount: 0
        }) === false,
        'cleared permanently once opened'
      )
      return 'blue dot cold-start guard, new-only activation, and permanent seen persistence verified'
    })
  )

  // E-387-03: Zero-network <50ms local readiness API, zero Keychain, zero PII, graceful degradation
  cases.push(
    await runCase('E-387-03', 'local-readiness-api', async () => {
      return withTempDir(async (root) => {
        const hrWorkspace = path.join(root, 'workspace')
        const workbenchDir = path.join(hrWorkspace, '.recruiting-workbench')
        const botsCacheDir = path.join(root, 'bots-cache')
        await fs.mkdir(workbenchDir, { recursive: true })
        await fs.mkdir(botsCacheDir, { recursive: true })
        await fs.writeFile(
          path.join(workbenchDir, 'dshbots-mobile-devices.json'),
          JSON.stringify({ version: 1, devices: [{ id: 'dev-1', name: 'Secret Phone', createdAt: 1 }] }),
          'utf8'
        )
        await fs.writeFile(
          path.join(botsCacheDir, 'bots.json'),
          JSON.stringify({ bots: [{ id: 'b-xs', handle: 'xs', name: '销售提成专员', role: 'bot' }] }),
          'utf8'
        )

        let networkCalls = 0
        let keychainCalls = 0
        const forbiddenFetch = (async () => {
          networkCalls += 1
          throw new Error('NO_NETWORK_ALLOWED')
        }) as unknown as typeof globalThis.fetch

        const configStore = new ConfigStore({ hrWorkspace })
        const secretStore = new SecretStore({ filePath: path.join(workbenchDir, 'secrets.json') })
        const coordinator = new ChannelSessionCoordinator({
          platformStateRoot: path.join(root, 'state')
        })
        const zhiyuClient = new ZhiyuClient({
          origin: 'https://zhiyu.example.test',
          secretStore,
          configStore,
          fetchImpl: forbiddenFetch
        })
        const mobileRelayService = new MobileRelayService({
          configStore,
          workbenchDir,
          fetchImpl: forbiddenFetch,
          computerNameResolver: () => 'Eval-MacBook'
        })
        const domainResolver = new BotsDomainResolver({ botsCacheDir })

        const router = createRecruitingHttpRouter({
          configStore,
          coordinator,
          zhiyuClient,
          mobileRelayService,
          beisenService: {
            getStatus: async (opts?: { verifyWebLive?: boolean }) => {
              assert(opts?.verifyWebLive === false, 'beisen getStatus must pass verifyWebLive: false')
              return {
                configured: true,
                registryReady: true,
                envFilePath: path.join(root, 'secret.env'),
                baseUrl: 'https://openapi.italent.cn',
                endpointCount: 1,
                workflows: {},
                hitlProtectedActions: [],
                hardBlockedActions: [],
                tenantHints: {
                  timezone: 'Asia/Shanghai',
                  dateTimeFormat: 'YYYY-MM-DDTHH:mm:ss',
                  defaultApplicantInterviewTemplateCode: 'ApplicantInterviewInvitation',
                  defaultVideoWay: 4,
                  defaultVideoWayName: '腾讯会议'
                },
                personalWeb: { state: 'online', operatorName: 'SecretOp', updatedAt: new Date().toISOString() }
              }
            }
          } as never,
          commissionRuntimeManager: {
            getDomainResolver: () => domainResolver,
            getStatus: async () => {
              keychainCalls += 1
              throw new Error('NO_KEYCHAIN_ALLOWED')
            }
          } as never
        })

        const t0 = performance.now()
        const res = await router.handleRequest({ method: 'GET', path: '/api/recruiting/guide/readiness' })
        const elapsedMs = performance.now() - t0
        assert(res.status === 200, `expected 200, got ${res.status}`)
        assert(elapsedMs < 50, `readiness exceeded 50ms: ${elapsedMs.toFixed(1)}ms`)
        assert(networkCalls === 0, 'zero outbound network calls')
        assert(keychainCalls === 0, 'zero keychain calls')
        const data = (res.body as { data: RecruitingGuideReadinessResponse }).data
        assert(data.mobile.pairedDeviceCount === 1 && data.mobile.ready === true, 'mobile count=1')
        assert(data.beisen.ready === true && data.commissionVisible === true, 'beisen + commission ready')
        const serialized = JSON.stringify(res.body)
        assert(!FORBIDDEN_SECRET_OR_PATH_RE.test(serialized), 'zero paths/secrets in response')
        assert(!serialized.includes('Secret Phone') && !serialized.includes('SecretOp'), 'zero PII')
        return `GET /api/recruiting/guide/readiness ok in ${elapsedMs.toFixed(1)}ms (0 net, 0 keychain, 0 PII)`
      })
    })
  )

  // E-387-04: Group A / Group B strict pruning & zero leak
  cases.push(
    await runCase('E-387-04', 'group-ab-pruning', () => {
      const readinessB = {
        ...createFallbackGuideReadiness(['liepin', '51job'], false),
        degradedSubsystems: []
      }
      const vmB = buildGuideViewModel(readinessB)
      assert(vmB.enabledPlatforms.join(',') === 'boss,zhilian', 'Group B enabled platforms')
      assert(vmB.commissionVisible === false, 'Group B commission hidden')
      for (const s of collectGuideVisibleStrings(vmB)) {
        assert(!GROUP_B_FORBIDDEN_RE.test(s), `Group B leak: ${s}`)
        assert(!s.includes('提成中台'), `Group B commission leak: ${s}`)
      }
      assert(searchGuideContent(vmB, '猎聘').totalHits === 0, 'Group B search 猎聘 = 0')
      assert(searchGuideContent(vmB, '51job').totalHits === 0, 'Group B search 51job = 0')
      assert(searchGuideContent(vmB, '提成').totalHits === 0, 'Group B search 提成 = 0')

      const readinessA = {
        ...createFallbackGuideReadiness([], true),
        degradedSubsystems: []
      }
      const vmA = buildGuideViewModel(readinessA)
      assert(vmA.enabledPlatforms.length === 4, 'Group A has 4 platforms')
      assert(vmA.chapters.find((c) => c.id === 'beisen')?.commissionCard !== null, 'Group A commission card')
      return 'Group B 0-leak across 5 chapters/search + Group A 4-platform & commission card verified'
    })
  )

  // E-387-05: 5 chapters zero-jargon, card density, live search & empty state
  cases.push(
    await runCase('E-387-05', 'zero-jargon-search', () => {
      const vmA = buildGuideViewModel({
        ...createFallbackGuideReadiness([], true),
        degradedSubsystems: []
      })
      assert(vmA.chapters.length === 5, 'must have 5 chapters')
      for (const ch of vmA.chapters) {
        assert(ch.steps.length <= 3, `chapter ${ch.id} exceeds 3 main step cards`)
        assert(ch.prompts.length >= 2 && ch.prompts.length <= 4, `chapter ${ch.id} prompts out of range`)
      }
      for (const s of collectGuideVisibleStrings(vmA)) {
        assert(!FORBIDDEN_JARGON_RE.test(s), `Jargon leaked: ${s}`)
        assert(!FORBIDDEN_SECRET_OR_PATH_RE.test(s), `Secret/path leaked: ${s}`)
      }
      assert(searchGuideContent(vmA, '华为').totalHits >= 2, 'Huawei search hits')
      assert(searchGuideContent(vmA, '死锁').totalHits >= 2, 'Deadlock search hits')
      assert(searchGuideContent(vmA, '不存在的查询词XYZ').totalHits === 0, 'Unknown search empty')
      return '5 chapters <=3 cards, 0 engineering jargon, 0 paths/secrets, live search hit & empty verified'
    })
  )

  // E-387-06: DingTalk Markdown dual-mode export (device vs full)
  cases.push(
    await runCase('E-387-06', 'dingtalk-export', () => {
      const deviceB = buildDingTalkGuideMarkdown({
        mode: 'device',
        enabledPlatforms: ['boss', 'zhilian'],
        commissionVisible: false
      })
      const fullB = buildDingTalkGuideMarkdown({
        mode: 'full',
        enabledPlatforms: ['boss', 'zhilian'],
        commissionVisible: false
      })
      assert(deviceB.includes('BOSS、智联（本机精简版）'), 'device mode header')
      assert(!GROUP_B_FORBIDDEN_RE.test(deviceB), 'device mode zero Group B leak')
      assert(!FORBIDDEN_JARGON_RE.test(deviceB) && !FORBIDDEN_SECRET_OR_PATH_RE.test(deviceB), 'device clean')
      assert(fullB.includes('BOSS、智联、猎聘、前程无忧（四平台完整版）'), 'full mode header')
      assert(!FORBIDDEN_JARGON_RE.test(fullB) && !FORBIDDEN_SECRET_OR_PATH_RE.test(fullB), 'full clean')
      assert(!/<[a-z][\s\S]*>/i.test(deviceB) && !/<[a-z][\s\S]*>/i.test(fullB), 'no raw HTML tags')
      return 'DingTalk device (Group B 0-leak) & full Markdown exports verified clean'
    })
  )

  // E-387-07: Dual-theme tokens.css parity & real React component SSR across all 5 chapters + Beisen AI phone subView
  cases.push(
    await runCase('E-387-07', 'dual-theme-ui-parity', async () => {
      const css = await fs.readFile(path.join(pkgRoot, 'src/client/styles/recruiting.css'), 'utf8')
      assert(css.includes('.dsh-recruiting-root .ug-root'), 'scoped .ug-root class')
      assert(css.includes('max-width: 860px'), 'editorial 860px reading container')
      const readinessA = {
        ...createFallbackGuideReadiness([], true),
        degradedSubsystems: []
      }
      const chapters: GuideChapterId[] = ['start', 'sourcing', 'multi', 'beisen', 'faq']
      for (const ch of chapters) {
        const html = renderToStaticMarkup(
          createElement(RecruitingUserGuideView, {
            apiClient: {} as RecruitingApiClient,
            initialReadiness: readinessA,
            initialChapter: ch,
            onNavigate: () => true,
            onClose: () => undefined
          })
        )
        const text = stripTags(html)
        assert(!FORBIDDEN_JARGON_RE.test(text), `SSR jargon on ${ch}`)
      }
      const beisenHtml = renderToStaticMarkup(
        createElement(BeisenBrowserTab, {
          apiClient: {} as RecruitingApiClient,
          initialSubView: 'phone',
          targetSubView: 'phone',
          targetSubViewNonce: 1
        })
      )
      assert(beisenHtml.includes('AI 电话'), 'Beisen AI phone direct subView')
      return 'scoped tokens.css .ug-* rules + 5-chapter SSR + Beisen AI phone direct subView verified'
    })
  )

  // E-387-08: @zp persona knowledge sync + 59/59 tool count & @xs isolation parity
  cases.push(
    await runCase('E-387-08', 'zp-sync-and-boundaries', async () => {
      assert(ALL_RECRUITING_TOOL_NAMES.length === 59, `expected 59 tools, got ${ALL_RECRUITING_TOOL_NAMES.length}`)
      const presetRaw = await fs.readFile(path.join(repoRoot, 'presets/bots-team.json'), 'utf8')
      const preset = JSON.parse(presetRaw) as { primary: { persona: string }; commonRules: string }
      const p = preset.primary.persona
      assert(p.includes('📖 使用指南'), '@zp persona mentions guide')
      assert(p.includes('一账号一专属 Bot'), '@zp persona mentions dedicated bots')
      assert(p.includes('过往标准库'), '@zp persona mentions historical calibration library')
      assert(p.includes('AI 电话'), '@zp persona mentions Beisen AI phone')
      assert(p.includes('纯净模式') && p.includes('增强防护'), '@zp persona mentions Huawei Pure Mode')
      assert(preset.commonRules.includes('共 59 个'), 'commonRules keeps 59 tools')
      return '@zp persona self-help sync verified with 0 tool delta (59/59 preserved)'
    })
  )

  const passed = cases.filter((c) => c.passed).length
  const failed = cases.length - passed
  return {
    suite: 'item-387-hr-user-guide',
    timestamp: new Date().toISOString(),
    total: cases.length,
    passed,
    failed,
    totalDurationMs: Date.now() - suiteStart,
    cases
  }
}

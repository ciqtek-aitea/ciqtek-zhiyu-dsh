import { describe, expect, it } from 'vitest'
import {
  applyBotsPanelWindowDrag,
  applyCollapsibleBotsNavLayout,
  BOTS_FOLDED_NATIVE_ATTRS,
  BOTS_NAV_SELECTOR,
  BOTS_PANEL_SELECTOR,
  BOTS_PRIMARY_NATIVE_ATTRS,
  BOTS_RAIL_HEAD_SELECTOR,
  BOTS_RAIL_SELECTOR,
  BOTS_SUMMARY_SETTING_ATTR,
  BOTS_SUMMARY_TOGGLE_ATTR,
  countUncalibratedCandidates,
  findBotsPanelMountTargets,
  findPrimaryBotRow,
  resolvePlatformDotTone,
  restoreBotsPanelWindowDrag,
  restoreCollapsibleBotsNavLayout
} from '../src/client/lib/bots-panel-bridge.js'
import type { CaptureBatchView, ReviewCandidate } from '../src/shared/types.js'

function makeCand(uid: string, humanVerdict?: ReviewCandidate['humanVerdict']): ReviewCandidate {
  return {
    uid,
    name: uid,
    decision: 'recommend',
    score: 85,
    summary: 'summary',
    evidence: [],
    gaps: [],
    draftReason: '',
    ...(humanVerdict ? { humanVerdict } : {}),
    attachment: { kind: 'none', verified: false, localPath: null, sha256: null, filename: null },
    pushState: { status: 'not_pushed', requestId: null, batchId: null }
  }
}

describe('BotsPanel non-invasive Calibration Studio bridge (Plan A)', () => {
  it('counts deduplicated uncalibrated candidates accurately across batches', () => {
    const batches: CaptureBatchView[] = [
      {
        batchId: 'b2',
        batchNumber: 2,
        platform: 'liepin',
        jobTitle: '高级硬件工程师',
        roundId: 'r2',
        source: 'ai_turn',
        createdAt: '2026-12-08T12:00:00Z',
        updatedAt: '2026-12-08T12:00:00Z',
        candidateCount: 2,
        isLatest: true,
        candidates: [
          makeCand('u1', 'aligned'),
          makeCand('u2', 'unreviewed')
        ]
      },
      {
        batchId: 'b1',
        batchNumber: 1,
        platform: 'boss',
        jobTitle: '高级硬件工程师',
        roundId: 'r1',
        source: 'ai_turn',
        createdAt: '2026-12-08T10:00:00Z',
        updatedAt: '2026-12-08T10:00:00Z',
        candidateCount: 2,
        isLatest: false,
        candidates: [
          makeCand('u1'), // duplicate uid already counted as aligned in latest batch
          makeCand('u3') // uncalibrated
        ]
      }
    ]
    expect(countUncalibratedCandidates(batches)).toEqual({ total: 3, uncalibrated: 2 })
  })

  it('detects absent, ready, and incompatible BotsPanel DOM structures for automatic fallback', () => {
    expect(findBotsPanelMountTargets(null)).toEqual({ status: 'absent' })

    // Ready mock DOM matching @kadaliao/dsh-bots BotsPanel structure
    const mockNav = { tagName: 'DIV' } as unknown as HTMLElement
    const mockContentPane = { tagName: 'DIV' } as unknown as HTMLElement
    const mockRail = {
      tagName: 'ASIDE',
      nextElementSibling: mockContentPane,
      querySelector: (sel: string) => (sel === BOTS_NAV_SELECTOR ? mockNav : null)
    } as unknown as HTMLElement
    const mockPanel = {
      tagName: 'DIV',
      querySelector: (sel: string) => (sel === BOTS_RAIL_SELECTOR ? mockRail : null)
    } as unknown as HTMLElement
    const mockRoot = {
      querySelector: (sel: string) => (sel === BOTS_PANEL_SELECTOR ? mockPanel : null)
    } as unknown as ParentNode

    const ready = findBotsPanelMountTargets(mockRoot)
    expect(ready.status).toBe('ready')
    if (ready.status === 'ready') {
      expect(ready.nav).toBe(mockNav)
      expect(ready.contentPane).toBe(mockContentPane)
    }

    // Incompatible mock DOM (upstream changed nav attribute -> must trigger automatic fallback!)
    const brokenRail = {
      tagName: 'ASIDE',
      nextElementSibling: mockContentPane,
      querySelector: () => null
    } as unknown as HTMLElement
    const brokenPanel = {
      tagName: 'DIV',
      querySelector: (sel: string) => (sel === BOTS_RAIL_SELECTOR ? brokenRail : null)
    } as unknown as HTMLElement
    const brokenRoot = {
      querySelector: (sel: string) => (sel === BOTS_PANEL_SELECTOR ? brokenPanel : null)
    } as unknown as ParentNode

    expect(findBotsPanelMountTargets(brokenRoot)).toEqual({
      status: 'incompatible',
      panel: brokenPanel
    })
  })

  it('prefers @zp dispatcher row when returning from Calibration Studio to Bot chat', () => {
    const liepinBtn = {
      textContent: '猎聘专员 @liepin',
      querySelector: () => null
    } as unknown as HTMLButtonElement
    const zpBtn = {
      textContent: '招聘总控 @zp',
      querySelector: () => null
    } as unknown as HTMLButtonElement
    const mockRail = {
      querySelectorAll: () => [liepinBtn, zpBtn]
    } as unknown as ParentNode

    expect(findPrimaryBotRow(mockRail)).toBe(zpBtn)
  })

  it('folds low-frequency native nav tiles cleanly via CSS without detaching DOM nodes and restores on teardown', () => {
    const mockNodes = new Map<
      string,
      { style: { order: string; display: string }; getAttribute: (k: string) => string | null; active: boolean }
    >()
    for (const attr of [...BOTS_PRIMARY_NATIVE_ATTRS, ...BOTS_FOLDED_NATIVE_ATTRS]) {
      mockNodes.set(`[${attr}]`, {
        style: { order: '', display: '' },
        active: false,
        getAttribute(k: string) {
          return k === 'data-active' ? (this.active ? 'true' : 'false') : null
        }
      })
    }
    const mockNav = {
      querySelector: (sel: string) => (mockNodes.get(sel) as unknown as HTMLElement) ?? null
    } as unknown as ParentNode

    // Default collapsed: 需求/任务 ordered 1..2; 5 admin tiles ordered 10..14 and hidden
    expect(applyCollapsibleBotsNavLayout(mockNav, false)).toBe(5)
    expect(mockNodes.get('[data-dsh-bots-needs-entry]')?.style.order).toBe('1')
    expect(mockNodes.get('[data-dsh-bots-tasks-entry]')?.style.order).toBe('2')
    expect(mockNodes.get('[data-dsh-bots-activity]')?.style.display).toBe('none')
    expect(mockNodes.get('[data-dsh-bots-usage-entry]')?.style.display).toBe('none')
    expect(mockNodes.get('[data-dsh-bots-memory-entry]')?.style.display).toBe('none')
    expect(mockNodes.get('[data-dsh-bots-apps-entry]')?.style.display).toBe('none')
    expect(mockNodes.get('[data-dsh-bots-teams-entry]')?.style.display).toBe('none')

    // If an admin tile is currently active, keep it visible even while collapsed
    mockNodes.get('[data-dsh-bots-usage-entry]')!.active = true
    applyCollapsibleBotsNavLayout(mockNav, false)
    expect(mockNodes.get('[data-dsh-bots-usage-entry]')?.style.display).toBe('')
    expect(mockNodes.get('[data-dsh-bots-activity]')?.style.display).toBe('none')

    // Expanded: all 5 admin tiles visible in order 10..14
    applyCollapsibleBotsNavLayout(mockNav, true)
    expect(mockNodes.get('[data-dsh-bots-activity]')?.style.display).toBe('')
    expect(mockNodes.get('[data-dsh-bots-teams-entry]')?.style.order).toBe('14')

    // Teardown restores all inline styles cleanly
    restoreCollapsibleBotsNavLayout(mockNav)
    for (const node of mockNodes.values()) {
      expect(node.style.order).toBe('')
      expect(node.style.display).toBe('')
    }
  })

  it('maps channel statuses to strict green/red/blue platform dot tones without false greens for unverified disk hydration', () => {
    expect(resolvePlatformDotTone(null)).toBe('offline')
    expect(resolvePlatformDotTone({ state: 'ai_running', lastSyncedAt: '2026-12-08T00:00:00Z', protocolAllowed: true })).toBe('running')
    expect(resolvePlatformDotTone({ state: 'intervention_required', lastSyncedAt: null, protocolAllowed: false })).toBe('offline')
    expect(resolvePlatformDotTone({ state: 'logged_out', lastSyncedAt: null, protocolAllowed: false })).toBe('offline')
    // Disk-hydrated human_gui without verified accountId/accountName must NOT falsely light green
    expect(
      resolvePlatformDotTone({
        state: 'human_gui',
        lastSyncedAt: '2026-12-07T00:00:00Z',
        protocolAllowed: false,
        accountId: null,
        accountName: null
      })
    ).toBe('offline')
    // Live-verified human_gui with account identity lights green
    expect(
      resolvePlatformDotTone({
        state: 'human_gui',
        lastSyncedAt: '2026-12-09T00:00:00Z',
        protocolAllowed: false,
        accountId: 'acc-1',
        accountName: '朱鹏'
      })
    ).toBe('online')
    expect(resolvePlatformDotTone({ state: 'human_gui', lastSyncedAt: '2026-12-08T00:00:00Z', protocolAllowed: true })).toBe('online')
  })

  it('adds and cleanly restores data-window-drag on BotsPanel rail head without modifying upstream code', () => {
    const attrs = new Map<string, string>()
    const railHead = {
      hasAttribute: (k: string) => attrs.has(k),
      getAttribute: (k: string) => attrs.get(k) ?? null,
      setAttribute: (k: string, v: string) => {
        attrs.set(k, v)
      },
      removeAttribute: (k: string) => {
        attrs.delete(k)
      }
    }
    const mockRail = {
      querySelector: (sel: string) => (sel === BOTS_RAIL_HEAD_SELECTOR ? railHead : null)
    } as unknown as HTMLElement

    applyBotsPanelWindowDrag(null, mockRail)
    expect(attrs.get('data-window-drag')).toBe('true')

    restoreBotsPanelWindowDrag(null, mockRail)
    expect(attrs.has('data-window-drag')).toBe(false)
  })

  it('exports summary toggle attributes and avoids replaceChildren() feedback loops in renderAllSummaryToggles', async () => {
    expect(BOTS_SUMMARY_TOGGLE_ATTR).toBe('data-dsh-bots-recruiting-summary-toggle')
    expect(BOTS_SUMMARY_SETTING_ATTR).toBe('data-dsh-bots-recruiting-summary-setting')
    const { readFile } = await import('node:fs/promises')
    const { fileURLToPath } = await import('node:url')
    const srcPath = fileURLToPath(new URL('../src/client/lib/bots-panel-bridge.ts', import.meta.url))
    const src = await readFile(srcPath, 'utf8')
    const startIdx = src.indexOf('const renderAllSummaryToggles =')
    const endIdx = src.indexOf('const refreshSummaryPref =', startIdx)
    expect(startIdx).toBeGreaterThan(-1)
    expect(endIdx).toBeGreaterThan(startIdx)
    const renderBody = src.slice(startIdx, endIdx)
    // Regression guard: calling replaceChildren() on every MutationObserver scan causes
    // a 60fps DOM thrash loop that detaches mousedown targets before mouseup and breaks clicks.
    expect(renderBody).not.toContain('replaceChildren(')
  })
})

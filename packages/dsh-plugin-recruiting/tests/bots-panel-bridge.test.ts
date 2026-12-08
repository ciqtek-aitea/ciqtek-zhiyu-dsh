import { describe, expect, it } from 'vitest'
import {
  BOTS_NAV_SELECTOR,
  BOTS_PANEL_SELECTOR,
  BOTS_RAIL_SELECTOR,
  countUncalibratedCandidates,
  findBotsPanelMountTargets,
  findPrimaryBotRow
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
})

import { createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type { CaptureBatchView } from '../../shared/types.js'
import { RecruitingReviewTab } from '../components/RecruitingReviewTab.js'
import type { RecruitingApiClient } from '../types.js'

export const BOTS_PANEL_SELECTOR = '[data-dsh-bots-panel]'
export const BOTS_RAIL_SELECTOR = '[data-dsh-bots-rail]'
export const BOTS_NAV_SELECTOR = '[data-dsh-bots-nav]'
export const BOTS_CALIBRATION_TILE_ATTR = 'data-dsh-bots-recruiting-calibration-entry'
export const BOTS_CALIBRATION_PANE_ATTR = 'data-dsh-bots-recruiting-calibration-pane'

export type BotsPanelMountLookup =
  | { status: 'absent' }
  | {
      status: 'ready'
      panel: HTMLElement
      rail: HTMLElement
      nav: HTMLElement
      contentPane: HTMLElement
    }
  | {
      status: 'incompatible'
      panel: HTMLElement
    }

/**
 * Inspects DOM for `@kadaliao/dsh-bots`'s BotsPanel and its stable rail/nav/content containers.
 * Returns `incompatible` when BotsPanel exists but upstream DOM changed so callers can restore the
 * standalone left-sidebar fallback immediately without white-screening.
 */
export function findBotsPanelMountTargets(
  root: ParentNode | null | undefined
): BotsPanelMountLookup {
  if (!root || typeof root.querySelector !== 'function') return { status: 'absent' }
  const panel = root.querySelector<HTMLElement>(BOTS_PANEL_SELECTOR)
  if (!panel) return { status: 'absent' }
  const rail = panel.querySelector<HTMLElement>(BOTS_RAIL_SELECTOR)
  const nav = rail?.querySelector<HTMLElement>(BOTS_NAV_SELECTOR) ?? null
  const contentPane = (rail?.nextElementSibling as HTMLElement | null) ?? null
  if (!rail || !nav || !contentPane) {
    return { status: 'incompatible', panel }
  }
  return { status: 'ready', panel, rail, nav, contentPane }
}

/**
 * Finds the primary dispatcher bot row (`@zp` or first bot row above the nav grid) inside BotsPanel's rail.
 */
export function findPrimaryBotRow(rail: ParentNode | null | undefined): HTMLButtonElement | null {
  if (!rail || typeof rail.querySelectorAll !== 'function') return null
  const buttons = Array.from(
    rail.querySelectorAll<HTMLButtonElement>('button.dshb-row:not(.dshb-navtile)')
  )
  if (buttons.length === 0) return null
  const zp = buttons.find((b) => (b.textContent ?? '').includes('@zp'))
  if (zp) return zp
  const dispatcher = buttons.find((b) => Boolean(b.querySelector('[title*="调度"], [title*="Dispatcher"], [title*="总控"]')))
  return dispatcher ?? buttons[0] ?? null
}

/**
 * Counts unique candidates awaiting calibration (`!humanVerdict || humanVerdict === 'unreviewed'`).
 */
export function countUncalibratedCandidates(
  batches: readonly CaptureBatchView[]
): { total: number; uncalibrated: number } {
  const seen = new Map<string, boolean>()
  for (const batch of batches) {
    for (const c of batch.candidates) {
      if (!seen.has(c.uid)) {
        seen.set(c.uid, !c.humanVerdict || c.humanVerdict === 'unreviewed')
      }
    }
  }
  let uncalibrated = 0
  for (const pending of seen.values()) {
    if (pending) uncalibrated += 1
  }
  return { total: seen.size, uncalibrated }
}

/**
 * React-controlled-input-safe textarea prefill inside BotsPanel's ChatTab composer.
 */
export function prefillBotsComposer(
  container: ParentNode | null | undefined,
  text?: string
): boolean {
  if (!container || typeof container.querySelector !== 'function') return false
  const textarea = container.querySelector<HTMLTextAreaElement>('textarea')
  if (!textarea) return false
  if (typeof text === 'string' && text.trim().length > 0) {
    const proto = typeof HTMLTextAreaElement !== 'undefined' ? HTMLTextAreaElement.prototype : null
    const setter = proto ? Object.getOwnPropertyDescriptor(proto, 'value')?.set : undefined
    if (setter) {
      setter.call(textarea, text)
    } else {
      textarea.value = text
    }
    textarea.dispatchEvent(new Event('input', { bubbles: true }))
    textarea.dispatchEvent(new Event('change', { bubbles: true }))
  }
  textarea.focus()
  return true
}

function buildCalibrationTileSvg(): SVGSVGElement {
  const ns = 'http://www.w3.org/2000/svg'
  const svg = document.createElementNS(ns, 'svg')
  svg.setAttribute('width', '15')
  svg.setAttribute('height', '15')
  svg.setAttribute('viewBox', '0 0 24 24')
  svg.setAttribute('fill', 'none')
  svg.setAttribute('stroke', 'currentColor')
  svg.setAttribute('stroke-width', '1.8')
  svg.setAttribute('stroke-linecap', 'round')
  svg.setAttribute('stroke-linejoin', 'round')
  svg.setAttribute('aria-hidden', 'true')

  const rect = document.createElementNS(ns, 'rect')
  rect.setAttribute('x', '5')
  rect.setAttribute('y', '4')
  rect.setAttribute('width', '14')
  rect.setAttribute('height', '17')
  rect.setAttribute('rx', '2.5')
  const p1 = document.createElementNS(ns, 'path')
  p1.setAttribute('d', 'M9 4.5h6')
  const p2 = document.createElementNS(ns, 'path')
  p2.setAttribute('d', 'm9 12.5 2 2 4-4.5')
  svg.append(rect, p1, p2)
  return svg
}

export interface BotsPanelCalibrationBridgeOptions {
  apiClient: RecruitingApiClient
  onOpenZhiyuBatch: (batchId: string) => void
  onEmbeddedAvailabilityChange: (embeddedAvailable: boolean) => void
  fetchImpl?: typeof globalThis.fetch
  mountRoot?: ParentNode
}

/**
 * Non-invasive bridge (Plan A): embeds JD Calibration Studio directly inside `@kadaliao/dsh-bots`'s
 * `BotsPanel` (bottom-left `data-dsh-bots-nav` tile + full right-pane overlay) with ZERO forks or
 * patches to `@kadaliao/dsh-bots`. Automatically falls back to restoring the standalone left-sidebar
 * entry if `@kadaliao/dsh-bots` is absent or changes DOM structure.
 */
export function installBotsPanelCalibrationBridge(
  options: BotsPanelCalibrationBridgeOptions
): () => void {
  if (typeof document === 'undefined' || typeof window === 'undefined') {
    return () => undefined
  }

  const rootNode: ParentNode = options.mountRoot ?? document.body
  const fetchFn = options.fetchImpl ?? globalThis.fetch?.bind(globalThis)
  let disposed = false
  let incompatibleDetected = false
  let lastNotifiedEmbedded: boolean | null = null

  const notifyAvailability = (available: boolean) => {
    if (disposed) return
    if (lastNotifiedEmbedded === available) return
    lastNotifiedEmbedded = available
    options.onEmbeddedAvailabilityChange(available)
  }

  // Active mounted state for the current BotsPanel DOM instance
  let mountedPanel: HTMLElement | null = null
  let mountedRail: HTMLElement | null = null
  let mountedContentPane: HTMLElement | null = null
  let tileButton: HTMLButtonElement | null = null
  let badgeSpan: HTMLSpanElement | null = null
  let overlayDiv: HTMLDivElement | null = null
  let reactRoot: Root | null = null
  let railClickListener: ((ev: Event) => void) | null = null
  let isOverlayOpen = false
  let uncalibratedCount = 0
  let totalCandidateCount = 0
  let pollTimer: ReturnType<typeof setInterval> | null = null
  let sseSource: EventSource | null = null

  const renderBadge = () => {
    if (!badgeSpan || !tileButton) return
    if (uncalibratedCount > 0) {
      badgeSpan.textContent = uncalibratedCount > 99 ? '99+' : String(uncalibratedCount)
      badgeSpan.style.display = 'inline-flex'
      tileButton.title = `画像校准台 · ${uncalibratedCount} 位试抓人选待校准（共 ${totalCandidateCount} 人）`
    } else if (totalCandidateCount > 0) {
      badgeSpan.textContent = String(totalCandidateCount)
      badgeSpan.style.display = 'inline-flex'
      badgeSpan.style.background = 'transparent'
      badgeSpan.style.color = 'var(--dshb-muted, #8a909b)'
      tileButton.title = `画像校准台 · 已全部校准（共 ${totalCandidateCount} 人）`
    } else {
      badgeSpan.style.display = 'none'
      tileButton.title = '画像校准台 · 冷启动试抓纠偏与主 JD 画像 Diff 修订'
    }
    if (uncalibratedCount > 0) {
      badgeSpan.style.background = '#e5484d'
      badgeSpan.style.color = '#ffffff'
    }
  }

  const refreshBadgeCounts = async () => {
    if (disposed || !options.apiClient.listBatches) return
    try {
      const res = await options.apiClient.listBatches()
      if (disposed) return
      const counts = countUncalibratedCandidates(res.batches ?? [])
      uncalibratedCount = counts.uncalibrated
      totalCandidateCount = counts.total
      renderBadge()
    } catch {
      // Non-blocking badge refresh
    }
  }

  const setOverlayOpen = (nextOpen: boolean) => {
    isOverlayOpen = nextOpen
    if (overlayDiv) {
      overlayDiv.style.display = nextOpen ? 'flex' : 'none'
    }
    if (tileButton) {
      tileButton.setAttribute('data-active', nextOpen ? 'true' : 'false')
    }
    if (nextOpen) {
      void refreshBadgeCounts()
    }
  }

  const handleReturnToBotChat = (prefillText?: string) => {
    setOverlayOpen(false)
    const primaryBtn = findPrimaryBotRow(mountedRail)
    if (primaryBtn) {
      primaryBtn.click()
    }
    const tryFocus = () => {
      if (disposed || !mountedContentPane) return
      prefillBotsComposer(mountedContentPane, prefillText)
    }
    window.setTimeout(tryFocus, 120)
  }

  const unmountFromPanel = () => {
    if (mountedRail && railClickListener) {
      mountedRail.removeEventListener('click', railClickListener, true)
    }
    railClickListener = null
    if (reactRoot) {
      try {
        reactRoot.unmount()
      } catch {
        // Ignore React unmount errors during host teardown
      }
      reactRoot = null
    }
    tileButton?.remove()
    overlayDiv?.remove()
    tileButton = null
    badgeSpan = null
    overlayDiv = null
    mountedPanel = null
    mountedRail = null
    mountedContentPane = null
    isOverlayOpen = false
  }

  const mountIntoPanel = (
    panel: HTMLElement,
    rail: HTMLElement,
    nav: HTMLElement,
    contentPane: HTMLElement
  ) => {
    if (mountedPanel === panel && tileButton?.isConnected && overlayDiv?.isConnected) {
      return
    }
    unmountFromPanel()
    mountedPanel = panel
    mountedRail = rail
    mountedContentPane = contentPane

    // 1. Native-styled NavTile in `data-dsh-bots-nav` (8th tile completes 2x4 grid symmetrically)
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.className = 'dshb-row dshb-navtile'
    btn.setAttribute(BOTS_CALIBRATION_TILE_ATTR, 'true')
    btn.setAttribute('data-active', 'false')
    btn.setAttribute('aria-label', '画像校准台')
    btn.title = '画像校准台 · 冷启动试抓纠偏与主 JD 画像 Diff 修订'

    const iconWrap = document.createElement('span')
    iconWrap.style.display = 'inline-flex'
    iconWrap.style.flex = 'none'
    iconWrap.style.color = 'currentColor'
    iconWrap.append(buildCalibrationTileSvg())

    const labelSpan = document.createElement('span')
    labelSpan.textContent = '画像校准台'
    labelSpan.style.flex = '1'
    labelSpan.style.minWidth = '0'
    labelSpan.style.fontWeight = '600'
    labelSpan.style.overflow = 'hidden'
    labelSpan.style.textOverflow = 'ellipsis'
    labelSpan.style.whiteSpace = 'nowrap'

    const badge = document.createElement('span')
    badge.setAttribute('data-dsh-bots-calibration-badge', 'true')
    badge.style.display = 'none'
    badge.style.flex = 'none'
    badge.style.minWidth = '18px'
    badge.style.height = '18px'
    badge.style.padding = '0 5px'
    badge.style.borderRadius = '999px'
    badge.style.alignItems = 'center'
    badge.style.justifyContent = 'center'
    badge.style.fontSize = '11px'
    badge.style.fontWeight = '700'
    badge.style.fontVariantNumeric = 'tabular-nums'

    btn.append(iconWrap, labelSpan, badge)
    btn.addEventListener('click', (ev) => {
      ev.stopPropagation()
      setOverlayOpen(!isOverlayOpen)
    })
    nav.append(btn)
    tileButton = btn
    badgeSpan = badge

    // 2. Right-pane embedded Calibration Studio overlay (zero React conflict with BotsPanel)
    const computedPos = window.getComputedStyle?.(contentPane)?.position
    if (!computedPos || computedPos === 'static') {
      contentPane.style.position = 'relative'
    }
    const overlay = document.createElement('div')
    overlay.setAttribute(BOTS_CALIBRATION_PANE_ATTR, 'true')
    overlay.className = 'dsh-recruiting-root'
    overlay.style.position = 'absolute'
    overlay.style.inset = '0'
    overlay.style.zIndex = '30'
    overlay.style.display = 'none'
    overlay.style.width = '100%'
    overlay.style.height = '100%'
    overlay.style.overflow = 'hidden'
    contentPane.append(overlay)
    overlayDiv = overlay

    reactRoot = createRoot(overlay)
    reactRoot.render(
      createElement(RecruitingReviewTab, {
        apiClient: options.apiClient,
        onOpenZhiyuBatch: options.onOpenZhiyuBatch,
        onFocusAiChat: handleReturnToBotChat
      })
    )

    // 3. Clicking any Bot row or other native NavTile in rail seamlessly switches back from Calibration Studio
    railClickListener = (ev: Event) => {
      if (!isOverlayOpen) return
      const target = ev.target as Element | null
      if (!target) return
      if (tileButton && (target === tileButton || tileButton.contains(target))) return
      const clickedNavOrBot = target.closest('button.dshb-row')
      if (clickedNavOrBot) {
        setOverlayOpen(false)
      }
    }
    rail.addEventListener('click', railClickListener, true)

    incompatibleDetected = false
    notifyAvailability(true)
    renderBadge()
    void refreshBadgeCounts()
  }

  let scanScheduled = false
  const scanDom = () => {
    scanScheduled = false
    if (disposed) return
    const lookup = findBotsPanelMountTargets(rootNode)
    if (lookup.status === 'ready') {
      mountIntoPanel(lookup.panel, lookup.rail, lookup.nav, lookup.contentPane)
    } else if (lookup.status === 'incompatible') {
      unmountFromPanel()
      incompatibleDetected = true
      notifyAvailability(false)
    } else if (mountedPanel) {
      unmountFromPanel()
    }
  }

  const scheduleScan = () => {
    if (disposed || scanScheduled) return
    scanScheduled = true
    window.requestAnimationFrame(scanDom)
  }

  // Probe whether `@kadaliao/dsh-bots` host routes are live on startup so standalone sidebar entry hides cleanly
  if (fetchFn) {
    void fetchFn('/__dsh_bots/state', { headers: { Accept: 'application/json' } })
      .then((res) => {
        if (!disposed && !incompatibleDetected) {
          notifyAvailability(res.ok)
        }
      })
      .catch(() => {
        if (!disposed) notifyAvailability(false)
      })
  }

  const observer =
    typeof MutationObserver !== 'undefined'
      ? new MutationObserver(() => {
          scheduleScan()
        })
      : null
  if (observer && rootNode instanceof Node) {
    observer.observe(rootNode, { childList: true, subtree: true })
  }

  // Live SSE badge updates when Bot finishes grabbing a trial batch
  const eventsUrl = options.apiClient.getChannelEventsUrl?.()
  if (eventsUrl && typeof EventSource !== 'undefined') {
    try {
      const es = new EventSource(eventsUrl)
      es.addEventListener('batch_update', () => {
        void refreshBadgeCounts()
      })
      sseSource = es
    } catch {
      // Non-fatal; fallback interval still refreshes badge
    }
  }
  pollTimer = setInterval(() => {
    if (mountedPanel) void refreshBadgeCounts()
  }, 25_000)

  // Initial scan in case BotsPanel is already mounted
  scanDom()

  return () => {
    disposed = true
    observer?.disconnect()
    if (pollTimer) clearInterval(pollTimer)
    pollTimer = null
    sseSource?.close()
    sseSource = null
    unmountFromPanel()
  }
}

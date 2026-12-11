import { useCallback, useEffect, useState } from 'react'
import type { StorageLike } from './browser-tab-url-memory.js'

export const WEBVIEW_ZOOM_STEPS = [1, 0.9, 0.85, 0.75] as const
export type WebviewZoomFactor = (typeof WEBVIEW_ZOOM_STEPS)[number]
export const WEBVIEW_ZOOM_STORAGE_PREFIX = 'dsh.recruiting.webviewZoom.'

export const BOTS_PANEL_FULLWIDTH_ATTR = 'data-dsh-recruiting-fullwidth'
export const BOTS_RAIL_COLLAPSED_ATTR = 'data-dsh-recruiting-rail-collapsed'
export const BOTS_FULLWIDTH_STYLE_ATTR = 'data-dsh-recruiting-fullwidth-style'
const BOTS_RAIL_PREV_DISPLAY_ATTR = 'data-dsh-recruiting-rail-prev-display'

function resolveDefaultStorage(explicit?: StorageLike | null): StorageLike | null {
  if (explicit !== undefined) return explicit
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      return window.localStorage
    }
    if (typeof globalThis !== 'undefined' && 'localStorage' in globalThis && globalThis.localStorage) {
      return globalThis.localStorage
    }
  } catch {
    return null
  }
  return null
}

export function getWebviewZoomStorageKey(scopeKey: string): string {
  const clean = scopeKey.trim() || 'default'
  return `${WEBVIEW_ZOOM_STORAGE_PREFIX}${clean}`
}

export function normalizeWebviewZoomFactor(raw: unknown): WebviewZoomFactor {
  const num = typeof raw === 'number' ? raw : typeof raw === 'string' ? Number(raw.trim()) : NaN
  if (Number.isFinite(num)) {
    for (const step of WEBVIEW_ZOOM_STEPS) {
      if (Math.abs(step - num) < 0.001) {
        return step
      }
    }
  }
  return 1
}

export function cycleWebviewZoomFactor(current: number): WebviewZoomFactor {
  const normalized = normalizeWebviewZoomFactor(current)
  const idx = WEBVIEW_ZOOM_STEPS.indexOf(normalized)
  const nextIdx = idx >= 0 ? (idx + 1) % WEBVIEW_ZOOM_STEPS.length : 0
  return WEBVIEW_ZOOM_STEPS[nextIdx] ?? 1
}

export function formatWebviewZoomLabel(factor: number): string {
  return `${Math.round(normalizeWebviewZoomFactor(factor) * 100)}%`
}

export function loadWebviewZoomFactor(
  scopeKey: string,
  storage?: StorageLike | null
): WebviewZoomFactor {
  const resolved = resolveDefaultStorage(storage)
  if (!resolved) return 1
  try {
    const raw = resolved.getItem(getWebviewZoomStorageKey(scopeKey))
    if (raw === null) return 1
    return normalizeWebviewZoomFactor(raw)
  } catch {
    return 1
  }
}

export function saveWebviewZoomFactor(
  scopeKey: string,
  factor: number,
  storage?: StorageLike | null
): WebviewZoomFactor {
  const normalized = normalizeWebviewZoomFactor(factor)
  const resolved = resolveDefaultStorage(storage)
  if (resolved) {
    try {
      resolved.setItem(getWebviewZoomStorageKey(scopeKey), String(normalized))
    } catch {
      // Ignore storage quota or security errors
    }
  }
  return normalized
}

export function useWebviewZoomFactor(scopeKey: string): {
  readonly zoomFactor: WebviewZoomFactor
  readonly cycleZoom: () => void
  readonly setZoomFactor: (next: number) => void
} {
  const [zoomFactor, setZoomState] = useState<WebviewZoomFactor>(() =>
    loadWebviewZoomFactor(scopeKey)
  )

  useEffect(() => {
    setZoomState(loadWebviewZoomFactor(scopeKey))
  }, [scopeKey])

  const setZoomFactor = useCallback(
    (next: number) => {
      const saved = saveWebviewZoomFactor(scopeKey, next)
      setZoomState(saved)
    },
    [scopeKey]
  )

  const cycleZoom = useCallback(() => {
    setZoomState((prev) => {
      const next = cycleWebviewZoomFactor(prev)
      return saveWebviewZoomFactor(scopeKey, next)
    })
  }, [scopeKey])

  return { zoomFactor, cycleZoom, setZoomFactor }
}

// ---------------------------------------------------------------------------
// One-click full-width focus mode (reversible collapse of Bots left rail)
// ---------------------------------------------------------------------------

let embeddedFullWidthState = false
let embeddedFullWidthConsumers = 0
const fullWidthListeners = new Set<(fullWidth: boolean) => void>()

function emitFullWidthChange(): void {
  for (const listener of [...fullWidthListeners]) {
    try {
      listener(embeddedFullWidthState)
    } catch {
      // Never let a single subscriber error block sidebar restoration
    }
  }
}

export function getEmbeddedFullWidth(): boolean {
  return embeddedFullWidthState
}

export function setEmbeddedFullWidth(next: boolean): boolean {
  const normalized = Boolean(next)
  if (embeddedFullWidthState === normalized) return embeddedFullWidthState
  embeddedFullWidthState = normalized
  emitFullWidthChange()
  return embeddedFullWidthState
}

export function toggleEmbeddedFullWidth(): boolean {
  return setEmbeddedFullWidth(!embeddedFullWidthState)
}

export function subscribeEmbeddedFullWidth(
  listener: (fullWidth: boolean) => void
): () => void {
  fullWidthListeners.add(listener)
  return () => {
    fullWidthListeners.delete(listener)
  }
}

/**
 * Tracks mounted embedded browser tabs so unmounting the final embedded tab
 * unconditionally restores the left Bots sidebar rail.
 */
export function registerEmbeddedFullWidthConsumer(): () => void {
  embeddedFullWidthConsumers += 1
  let released = false
  return () => {
    if (released) return
    released = true
    embeddedFullWidthConsumers = Math.max(0, embeddedFullWidthConsumers - 1)
    if (embeddedFullWidthConsumers === 0 && embeddedFullWidthState) {
      setEmbeddedFullWidth(false)
    }
  }
}

/**
 * Resets internal full-width module state (intended for unit test isolation).
 */
export function resetEmbeddedFullWidthForTests(): void {
  embeddedFullWidthConsumers = 0
  if (embeddedFullWidthState) {
    embeddedFullWidthState = false
    emitFullWidthChange()
  }
}

function ensureFullWidthStyleElement(): void {
  if (typeof document === 'undefined' || !document.head) return
  if (document.head.querySelector(`style[${BOTS_FULLWIDTH_STYLE_ATTR}]`)) return
  const style = document.createElement('style')
  style.setAttribute(BOTS_FULLWIDTH_STYLE_ATTR, 'true')
  style.textContent = `[data-dsh-bots-panel][${BOTS_PANEL_FULLWIDTH_ATTR}="true"] [data-dsh-bots-rail] { display: none !important; }`
  document.head.appendChild(style)
}

/**
 * Non-invasively collapses or restores `@kadaliao/dsh-bots`'s left rail inside `BotsPanel`.
 * Uses both a reversible data-attribute CSS rule (survives React re-renders) and inline display
 * backup/restore (works identically in headless DOM shims).
 */
export function applyEmbeddedFullWidthToPanel(
  panel: HTMLElement | null | undefined,
  rail: HTMLElement | null | undefined,
  fullWidth: boolean
): void {
  if (fullWidth) {
    ensureFullWidthStyleElement()
    panel?.setAttribute(BOTS_PANEL_FULLWIDTH_ATTR, 'true')
    if (rail) {
      if (!rail.hasAttribute(BOTS_RAIL_PREV_DISPLAY_ATTR)) {
        rail.setAttribute(BOTS_RAIL_PREV_DISPLAY_ATTR, rail.style.display ?? '')
      }
      rail.setAttribute(BOTS_RAIL_COLLAPSED_ATTR, 'true')
      rail.style.display = 'none'
    }
    return
  }

  panel?.removeAttribute(BOTS_PANEL_FULLWIDTH_ATTR)
  if (rail) {
    const prevDisplay = rail.getAttribute(BOTS_RAIL_PREV_DISPLAY_ATTR)
    if (prevDisplay !== null) {
      rail.style.display = prevDisplay
      rail.removeAttribute(BOTS_RAIL_PREV_DISPLAY_ATTR)
    } else if (rail.getAttribute(BOTS_RAIL_COLLAPSED_ATTR) === 'true') {
      rail.style.display = ''
    }
    rail.removeAttribute(BOTS_RAIL_COLLAPSED_ATTR)
  }
}

export function useEmbeddedFullWidth(): {
  readonly fullWidth: boolean
  readonly toggleFullWidth: () => void
  readonly setFullWidth: (next: boolean) => void
} {
  const [fullWidth, setFullWidthState] = useState<boolean>(() => getEmbeddedFullWidth())

  useEffect(() => {
    const unregister = registerEmbeddedFullWidthConsumer()
    const unsubscribe = subscribeEmbeddedFullWidth(setFullWidthState)
    setFullWidthState(getEmbeddedFullWidth())
    return () => {
      unsubscribe()
      unregister()
    }
  }, [])

  const toggleFullWidth = useCallback(() => {
    toggleEmbeddedFullWidth()
  }, [])

  const setFullWidth = useCallback((next: boolean) => {
    setEmbeddedFullWidth(next)
  }, [])

  return { fullWidth, toggleFullWidth, setFullWidth }
}

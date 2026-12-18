import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { ArrowLeft, ArrowRight, Maximize2, Minimize2, RotateCw, X } from 'lucide-react'
import { formatWebviewZoomLabel } from '../lib/embedded-viewport-controls.js'
import type {
  DesktopBrowserBridge,
  DesktopBrowserDownloadDonePayload,
  DesktopBrowserDownloadStartedPayload,
  DesktopBrowserOpenRequestedPayload
} from '../types.js'

export const MAX_SUB_TABS = 6
const BLANK_DOWNLOAD_FALLBACK_CLOSE_MS = 10 * 60 * 1000

export interface WebviewElementLike extends HTMLElement {
  src: string
  getURL?: () => string
  getTitle?: () => string
  canGoBack?: () => boolean
  canGoForward?: () => boolean
  goBack?: () => void
  goForward?: () => void
  clearHistory?: () => void
  reload?: () => void
  isLoading?: () => boolean
  loadURL?: (url: string) => Promise<void> | void
  setZoomFactor?: (factor: number) => void
}

export interface MultiPageNavState {
  readonly canGoBack: boolean
  readonly canGoForward: boolean
  readonly isLoading: boolean
  readonly subTabCount: number
  readonly activeTabId: string
}

export const EMPTY_MULTI_PAGE_NAV_STATE: MultiPageNavState = Object.freeze({
  canGoBack: false,
  canGoForward: false,
  isLoading: false,
  subTabCount: 0,
  activeTabId: 'primary'
})

export interface MultiPageWebviewHandle {
  readonly goBack: () => void
  readonly goForward: () => void
  readonly reload: () => void
  readonly navigatePrimary: (url: string, options?: { focusPrimary?: boolean }) => void
  readonly getPrimaryWebview: () => WebviewElementLike | null
  readonly getPrimaryLease: () => string | null
  /**
   * Returns an active tab's lease whose live URL matches `preferredOrigin` (e.g. `https://cloud.italent.cn`)
   * if available, otherwise falls back to the primary tab lease.
   */
  readonly getBestLeaseForSnapshot: (preferredOrigin?: string) => string | null
}

interface TabEntry {
  readonly id: string
  readonly isPrimary: boolean
  readonly initialUrl?: string
  readonly openedFromTabId?: string
  readonly pendingDownloadClose?: boolean
  readonly title: string
  readonly url: string
}

interface TabRuntime {
  webview: WebviewElementLike | null
  lease: string | null
  ready: boolean
  hasCommittedRealDocument: boolean
  canGoBack: boolean
  canGoForward: boolean
  isLoading: boolean
  url: string
}

function isElectronRenderer(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof navigator !== 'undefined' &&
    /Electron/i.test(navigator.userAgent)
  )
}

function extractRequestedUrl(payload: DesktopBrowserOpenRequestedPayload): string | null {
  const raw = typeof payload === 'string' ? payload : payload?.url
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed) return null
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
    return parsed.href
  } catch {
    return null
  }
}

function normalizeUrlForMatch(rawUrl: string | null | undefined): string {
  if (!rawUrl) return ''
  try {
    return new URL(rawUrl).href
  } catch {
    return rawUrl.trim()
  }
}

function fallbackTitleFromUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl)
    const seg = parsed.pathname.split('/').filter(Boolean).pop()
    return seg ? `${parsed.hostname}/${seg}` : parsed.hostname
  } catch {
    return '新页面'
  }
}

function readSafeWebviewUrl(webview: WebviewElementLike | null): string {
  if (!webview) return ''
  if (typeof webview.getURL === 'function') {
    try {
      const live = webview.getURL()
      if (typeof live === 'string' && live.trim()) return live.trim()
    } catch {
      // Ignore while webview is not yet attached
    }
  }
  const attr = webview.getAttribute('src')
  return typeof attr === 'string' ? attr.trim() : ''
}

function readSafeWebviewTitle(webview: WebviewElementLike | null): string {
  if (!webview || typeof webview.getTitle !== 'function') return ''
  try {
    const title = webview.getTitle()
    return typeof title === 'string' ? title.trim() : ''
  } catch {
    return ''
  }
}

function readSafeBool(fn?: () => boolean): boolean {
  if (typeof fn !== 'function') return false
  try {
    return Boolean(fn())
  } catch {
    return false
  }
}

function applySafeWebviewZoom(webview: WebviewElementLike | null, zoomFactor?: number): void {
  if (!webview || typeof webview.setZoomFactor !== 'function') return
  const normalized =
    typeof zoomFactor === 'number' && Number.isFinite(zoomFactor) && zoomFactor > 0
      ? zoomFactor
      : 1
  try {
    webview.setZoomFactor(normalized)
  } catch {
    // Ignore when Electron guest webContents is not yet attached
  }
}

interface ManagedWebviewLayerProps {
  readonly tab: TabEntry
  readonly partition: string
  readonly visible: boolean
  readonly isLocked: boolean
  readonly zoomFactor?: number
  readonly browserBridge?: DesktopBrowserBridge | null
  readonly resolveInitialUrl: () => string
  readonly onWebviewAttached?: (webview: WebviewElementLike, lease: string) => (() => void) | void
  readonly onRuntimeUpdated: (tabId: string, patch: Partial<TabRuntime>) => void
  readonly onTitleOrUrlChanged: (tabId: string, next: { title?: string; url?: string }) => void
  readonly onOpenRequested: (url: string) => void
  readonly onBlankDownloadStarted: (
    tabId: string,
    payload: DesktopBrowserDownloadStartedPayload
  ) => void
  readonly onBlankDownloadDone: (
    tabId: string,
    payload: DesktopBrowserDownloadDonePayload
  ) => void
  readonly onRealDocumentCommitted: (tabId: string) => void
  readonly onPrimaryStateChange?: (state: 'idle' | 'ready' | 'fallback' | 'error', error?: string | null) => void
  readonly errorFallbackMessage?: string
}

function ManagedWebviewLayer({
  tab,
  partition,
  visible,
  isLocked,
  zoomFactor = 1,
  browserBridge,
  resolveInitialUrl,
  onWebviewAttached,
  onRuntimeUpdated,
  onTitleOrUrlChanged,
  onOpenRequested,
  onBlankDownloadStarted,
  onBlankDownloadDone,
  onRealDocumentCommitted,
  onPrimaryStateChange,
  errorFallbackMessage
}: ManagedWebviewLayerProps) {
  const containerRef = useRef<HTMLDivElement | null>(null)
  const webviewRef = useRef<WebviewElementLike | null>(null)
  const isLockedRef = useRef(isLocked)
  const zoomFactorRef = useRef(zoomFactor)
  zoomFactorRef.current = zoomFactor
  const resolveInitialUrlRef = useRef(resolveInitialUrl)
  const onWebviewAttachedRef = useRef(onWebviewAttached)
  const onRuntimeUpdatedRef = useRef(onRuntimeUpdated)
  const onTitleOrUrlChangedRef = useRef(onTitleOrUrlChanged)
  const onOpenRequestedRef = useRef(onOpenRequested)
  const onBlankDownloadStartedRef = useRef(onBlankDownloadStarted)
  const onBlankDownloadDoneRef = useRef(onBlankDownloadDone)
  const onRealDocumentCommittedRef = useRef(onRealDocumentCommitted)
  const onPrimaryStateChangeRef = useRef(onPrimaryStateChange)
  const errorFallbackMessageRef = useRef(errorFallbackMessage)

  resolveInitialUrlRef.current = resolveInitialUrl
  onWebviewAttachedRef.current = onWebviewAttached
  onRuntimeUpdatedRef.current = onRuntimeUpdated
  onTitleOrUrlChangedRef.current = onTitleOrUrlChanged
  onOpenRequestedRef.current = onOpenRequested
  onBlankDownloadStartedRef.current = onBlankDownloadStarted
  onBlankDownloadDoneRef.current = onBlankDownloadDone
  onRealDocumentCommittedRef.current = onRealDocumentCommitted
  onPrimaryStateChangeRef.current = onPrimaryStateChange
  errorFallbackMessageRef.current = errorFallbackMessage

  useEffect(() => {
    isLockedRef.current = isLocked
    const el = webviewRef.current
    if (!el) return
    el.style.pointerEvents = isLocked ? 'none' : 'auto'
    if (isLocked) {
      el.setAttribute('inert', '')
    } else {
      el.removeAttribute('inert')
    }
  }, [isLocked])

  useEffect(() => {
    zoomFactorRef.current = zoomFactor
    applySafeWebviewZoom(webviewRef.current, zoomFactor)
  }, [zoomFactor])

  useEffect(() => {
    if (!isElectronRenderer() || !browserBridge?.acquire) {
      if (tab.isPrimary) {
        onPrimaryStateChangeRef.current?.('fallback', null)
      }
      return
    }

    const container = containerRef.current
    if (!container) return

    let mounted = true
    let acquiredLease: string | null = null
    let mountedEl: WebviewElementLike | null = null
    let unsubscribeOpen: (() => void) | null = null
    let unsubscribeDownloadStarted: (() => void) | null = null
    let unsubscribeDownloadDone: (() => void) | null = null
    let attachedDisposer: (() => void) | null = null
    let clearedBootstrapHistory = false
    let committedRealDoc = false

    const listenersToClean: Array<{ type: string; fn: (ev: Event) => void }> = []
    const bindListener = (
      el: WebviewElementLike,
      type: string,
      fn: (ev: Event) => void,
      options?: AddEventListenerOptions
    ) => {
      el.addEventListener(type, fn, options)
      listenersToClean.push({ type, fn })
    }

    void browserBridge
      .acquire(partition)
      .then((reservation) => {
        if (!mounted) {
          void browserBridge.release?.(reservation.lease)
          return
        }
        acquiredLease = reservation.lease

        const webview = document.createElement('webview') as unknown as WebviewElementLike
        webview.dataset.sidebarBrowserFrame = 'webview'
        webview.dataset.webviewTabId = tab.id
        webview.setAttribute('name', reservation.lease)
        webview.setAttribute('partition', reservation.partition)
        webview.setAttribute('allowpopups', '')
        webview.setAttribute('src', `about:blank#${reservation.lease}`)
        webview.style.width = '100%'
        webview.style.height = '100%'
        webview.style.border = 'none'
        webview.style.pointerEvents = isLockedRef.current ? 'none' : 'auto'
        if (isLockedRef.current) {
          webview.setAttribute('inert', '')
        }

        const syncNavSnapshot = (eventUrl?: string, committed = false) => {
          if (!mounted) return
          const liveUrl = (eventUrl && eventUrl.trim()) || readSafeWebviewUrl(webview)
          const isRealDoc = Boolean(liveUrl && !liveUrl.startsWith('about:'))
          if (committed && isRealDoc && !committedRealDoc) {
            committedRealDoc = true
            onRealDocumentCommittedRef.current(tab.id)
          }
          if (committed && isRealDoc && !clearedBootstrapHistory) {
            clearedBootstrapHistory = true
            try {
              webview.clearHistory?.()
            } catch {
              // Ignore if guest does not support clearHistory
            }
          }
          const canGoBack = readSafeBool(webview.canGoBack?.bind(webview))
          const canGoForward = readSafeBool(webview.canGoForward?.bind(webview))
          const isLoading = readSafeBool(webview.isLoading?.bind(webview))
          onRuntimeUpdatedRef.current(tab.id, {
            canGoBack,
            canGoForward,
            isLoading,
            ...(committedRealDoc ? { hasCommittedRealDocument: true } : {}),
            ...(isRealDoc ? { url: liveUrl } : {})
          })
          if (isRealDoc) {
            const title = readSafeWebviewTitle(webview)
            onTitleOrUrlChangedRef.current(tab.id, {
              url: liveUrl,
              ...(title && title !== 'about:blank' ? { title } : {})
            })
          }
        }

        const onDomReady = () => {
          if (!mounted) return
          applySafeWebviewZoom(webview, zoomFactorRef.current)
          onRuntimeUpdatedRef.current(tab.id, { ready: true })
          if (tab.isPrimary) {
            onPrimaryStateChangeRef.current?.('ready', null)
          }
          const targetUrl = tab.isPrimary ? resolveInitialUrlRef.current() : tab.initialUrl
          if (targetUrl && webview.loadURL) {
            void Promise.resolve(webview.loadURL(targetUrl)).catch(() => undefined)
          }
        }

        const onDomReadyZoom = () => {
          if (!mounted) return
          applySafeWebviewZoom(webview, zoomFactorRef.current)
        }

        const onDidNavigate = (ev: Event) => {
          const navEv = ev as Event & { url?: string; isMainFrame?: boolean }
          if (navEv.isMainFrame === false) return
          syncNavSnapshot(navEv.url, true)
        }

        const onDidFinishLoad = () => {
          applySafeWebviewZoom(webview, zoomFactorRef.current)
          syncNavSnapshot(undefined, true)
        }

        const onLoadingChanged = () => {
          syncNavSnapshot(undefined, false)
        }

        const onPageTitleUpdated = (ev: Event) => {
          if (!mounted) return
          const titleEv = ev as Event & { title?: string }
          const nextTitle =
            (typeof titleEv.title === 'string' ? titleEv.title.trim() : '') ||
            readSafeWebviewTitle(webview)
          if (nextTitle && nextTitle !== 'about:blank') {
            onTitleOrUrlChangedRef.current(tab.id, { title: nextTitle })
          }
        }

        bindListener(webview, 'dom-ready', onDomReady, { once: true })
        bindListener(webview, 'dom-ready', onDomReadyZoom)
        bindListener(webview, 'did-navigate', onDidNavigate)
        bindListener(webview, 'did-navigate-in-page', onDidNavigate)
        bindListener(webview, 'did-finish-load', onDidFinishLoad)
        bindListener(webview, 'did-start-loading', onLoadingChanged)
        bindListener(webview, 'did-stop-loading', onLoadingChanged)
        bindListener(webview, 'page-title-updated', onPageTitleUpdated)

        if (typeof browserBridge.onOpenRequested === 'function') {
          unsubscribeOpen = browserBridge.onOpenRequested(reservation.lease, (payload) => {
            if (!mounted) return
            const requestedUrl = extractRequestedUrl(payload)
            if (requestedUrl) {
              onOpenRequestedRef.current(requestedUrl)
            }
          })
        }
        if (typeof browserBridge.onDownloadStarted === 'function') {
          unsubscribeDownloadStarted = browserBridge.onDownloadStarted(
            reservation.lease,
            (payload) => {
              if (!mounted) return
              onBlankDownloadStartedRef.current(tab.id, payload)
            }
          )
        }
        if (typeof browserBridge.onDownloadDone === 'function') {
          unsubscribeDownloadDone = browserBridge.onDownloadDone(reservation.lease, (payload) => {
            if (!mounted) return
            onBlankDownloadDoneRef.current(tab.id, payload)
          })
        }

        if (tab.isPrimary && onWebviewAttachedRef.current) {
          const maybeDispose = onWebviewAttachedRef.current(webview, reservation.lease)
          if (typeof maybeDispose === 'function') {
            attachedDisposer = maybeDispose
          }
        }

        container.replaceChildren(webview)
        mountedEl = webview
        webviewRef.current = webview
        applySafeWebviewZoom(webview, zoomFactorRef.current)
        onRuntimeUpdatedRef.current(tab.id, {
          webview,
          lease: reservation.lease,
          ready: false,
          url: tab.initialUrl ?? ''
        })
      })
      .catch((err: unknown) => {
        if (!mounted) return
        if (tab.isPrimary) {
          onPrimaryStateChangeRef.current?.(
            'error',
            (err as Error)?.message || errorFallbackMessageRef.current || '初始化持久化浏览器失败'
          )
        }
      })

    return () => {
      mounted = false
      if (unsubscribeOpen) {
        unsubscribeOpen()
        unsubscribeOpen = null
      }
      if (unsubscribeDownloadStarted) {
        unsubscribeDownloadStarted()
        unsubscribeDownloadStarted = null
      }
      if (unsubscribeDownloadDone) {
        unsubscribeDownloadDone()
        unsubscribeDownloadDone = null
      }
      if (attachedDisposer) {
        attachedDisposer()
        attachedDisposer = null
      }
      if (mountedEl) {
        for (const entry of listenersToClean) {
          mountedEl.removeEventListener(entry.type, entry.fn)
        }
        listenersToClean.length = 0
        mountedEl.remove()
        mountedEl = null
      }
      webviewRef.current = null
      onRuntimeUpdatedRef.current(tab.id, {
        webview: null,
        lease: null,
        ready: false,
        canGoBack: false,
        canGoForward: false,
        isLoading: false
      })
      if (acquiredLease) {
        void browserBridge.release?.(acquiredLease)
      }
    }
  }, [browserBridge, partition, tab.id, tab.isPrimary, tab.initialUrl])

  return (
    <div
      data-webview-tab-pane={tab.id}
      aria-hidden={!visible}
      inert={!visible}
      style={{
        position: 'absolute',
        inset: 0,
        display: 'flex',
        width: '100%',
        height: '100%',
        overflow: 'hidden',
        visibility: visible ? 'visible' : 'hidden',
        pointerEvents: visible ? 'auto' : 'none',
        zIndex: visible ? 2 : 0
      }}
    >
      <div ref={containerRef} className="h-full w-full" />
    </div>
  )
}

export interface MultiPageWebviewStackProps {
  readonly partition: string
  readonly primaryTabLabel: string
  readonly browserBridge?: DesktopBrowserBridge | null
  readonly resolveInitialUrl: () => string
  readonly onPrimaryWebviewAttached?: (
    webview: WebviewElementLike,
    lease: string
  ) => (() => void) | void
  readonly onPrimaryLeaseChange?: (lease: string | null) => void
  readonly onPrimaryStateChange?: (
    state: 'idle' | 'ready' | 'fallback' | 'error',
    error?: string | null
  ) => void
  readonly onNavStateChange?: (state: MultiPageNavState) => void
  readonly onHandleReady?: (handle: MultiPageWebviewHandle | null) => void
  readonly isLocked?: boolean
  readonly zoomFactor?: number
  readonly shouldOpenInPlace?: (url: string) => boolean
  readonly renderFallback?: (info: {
    state: 'fallback' | 'error'
    error: string | null
  }) => ReactNode
  readonly errorFallbackMessage?: string
  readonly testIdPrefix?: string
}

export function MultiPageWebviewStack({
  partition,
  primaryTabLabel,
  browserBridge,
  resolveInitialUrl,
  onPrimaryWebviewAttached,
  onPrimaryLeaseChange,
  onPrimaryStateChange,
  onNavStateChange,
  onHandleReady,
  isLocked = false,
  zoomFactor = 1,
  shouldOpenInPlace,
  renderFallback,
  errorFallbackMessage,
  testIdPrefix = 'webview-stack'
}: MultiPageWebviewStackProps) {
  const [tabs, setTabs] = useState<readonly TabEntry[]>(() => [
    {
      id: 'primary',
      isPrimary: true,
      title: primaryTabLabel,
      url: ''
    }
  ])
  const [activeTabId, setActiveTabId] = useState<string>('primary')
  const [primaryState, setPrimaryState] = useState<'idle' | 'ready' | 'fallback' | 'error'>('idle')
  const [primaryError, setPrimaryError] = useState<string | null>(null)

  const tabsRef = useRef(tabs)
  tabsRef.current = tabs
  const activeTabIdRef = useRef(activeTabId)
  activeTabIdRef.current = activeTabId
  const isLockedRef = useRef(isLocked)
  isLockedRef.current = isLocked
  const subTabSeqRef = useRef(0)
  const runtimesRef = useRef<Map<string, TabRuntime>>(new Map())

  const onPrimaryLeaseChangeRef = useRef(onPrimaryLeaseChange)
  onPrimaryLeaseChangeRef.current = onPrimaryLeaseChange
  const onPrimaryStateChangeRef = useRef(onPrimaryStateChange)
  onPrimaryStateChangeRef.current = onPrimaryStateChange
  const onNavStateChangeRef = useRef(onNavStateChange)
  onNavStateChangeRef.current = onNavStateChange
  const onHandleReadyRef = useRef(onHandleReady)
  onHandleReadyRef.current = onHandleReady
  const shouldOpenInPlaceRef = useRef(shouldOpenInPlace)
  shouldOpenInPlaceRef.current = shouldOpenInPlace

  // Sync primary label when prop changes (keep primary tab id stable)
  useEffect(() => {
    setTabs((prev) =>
      prev.map((t) => (t.isPrimary && t.title === '' ? { ...t, title: primaryTabLabel } : t))
    )
  }, [primaryTabLabel])

  // Notify main process when AI mutex locks/unlocks this partition (backward-compatible optional chaining)
  const lockedSyncedRef = useRef(false)
  useEffect(() => {
    if (isLocked) {
      lockedSyncedRef.current = true
      void browserBridge?.setPartitionLocked?.(partition, true)?.catch(() => undefined)
    } else if (lockedSyncedRef.current) {
      lockedSyncedRef.current = false
      void browserBridge?.setPartitionLocked?.(partition, false)?.catch(() => undefined)
    }
  }, [browserBridge, partition, isLocked])

  useEffect(() => {
    return () => {
      if (lockedSyncedRef.current) {
        lockedSyncedRef.current = false
        void browserBridge?.setPartitionLocked?.(partition, false)?.catch(() => undefined)
      }
    }
  }, [browserBridge, partition])

  const emitNavState = useCallback(() => {
    const activeId = activeTabIdRef.current
    const rt = runtimesRef.current.get(activeId)
    const subTabCount = Math.max(0, tabsRef.current.length - 1)
    onNavStateChangeRef.current?.({
      canGoBack: Boolean(rt?.canGoBack),
      canGoForward: Boolean(rt?.canGoForward),
      isLoading: Boolean(rt?.isLoading),
      subTabCount,
      activeTabId: activeId
    })
  }, [])

  useEffect(() => {
    emitNavState()
  }, [activeTabId, tabs.length, emitNavState])

  const handleRuntimeUpdated = useCallback(
    (tabId: string, patch: Partial<TabRuntime>) => {
      const existing = runtimesRef.current.get(tabId) ?? {
        webview: null,
        lease: null,
        ready: false,
        hasCommittedRealDocument: false,
        canGoBack: false,
        canGoForward: false,
        isLoading: false,
        url: ''
      }
      const next: TabRuntime = { ...existing, ...patch }
      runtimesRef.current.set(tabId, next)
      if (tabId === 'primary' && 'lease' in patch) {
        onPrimaryLeaseChangeRef.current?.(next.lease)
      }
      if (tabId === activeTabIdRef.current) {
        emitNavState()
      }
    },
    [emitNavState]
  )

  const handleTitleOrUrlChanged = useCallback(
    (tabId: string, next: { title?: string; url?: string }) => {
      setTabs((prev) => {
        let changed = false
        const updated = prev.map((t) => {
          if (t.id !== tabId) return t
          const nextTitle = next.title ?? t.title
          const nextUrl = next.url ?? t.url
          if (nextTitle === t.title && nextUrl === t.url) return t
          changed = true
          return { ...t, title: nextTitle, url: nextUrl }
        })
        return changed ? updated : prev
      })
    },
    []
  )

  const handlePrimaryState = useCallback(
    (nextState: 'idle' | 'ready' | 'fallback' | 'error', error?: string | null) => {
      setPrimaryState(nextState)
      setPrimaryError(error ?? null)
      onPrimaryStateChangeRef.current?.(nextState, error ?? null)
    },
    []
  )

  const handleOpenRequested = useCallback((url: string) => {
    if (isLockedRef.current) return
    if (shouldOpenInPlaceRef.current?.(url)) {
      const activeRt = runtimesRef.current.get(activeTabIdRef.current)
      const fallbackRt = runtimesRef.current.get('primary')
      const targetWebview = activeRt?.webview ?? fallbackRt?.webview
      if (targetWebview?.loadURL) {
        void Promise.resolve(targetWebview.loadURL(url)).catch(() => undefined)
      }
      return
    }

    const normalized = normalizeUrlForMatch(url)
    const currentTabs = tabsRef.current
    for (const tab of currentTabs) {
      const rt = runtimesRef.current.get(tab.id)
      const liveNormalized = normalizeUrlForMatch(rt?.url || readSafeWebviewUrl(rt?.webview ?? null) || tab.url)
      if (liveNormalized && liveNormalized === normalized) {
        setActiveTabId(tab.id)
        return
      }
    }

    subTabSeqRef.current += 1
    const nextId = `sub-${subTabSeqRef.current}`
    const openedFromTabId = activeTabIdRef.current || 'primary'
    const nextTab: TabEntry = {
      id: nextId,
      isPrimary: false,
      initialUrl: url,
      openedFromTabId,
      title: fallbackTitleFromUrl(url),
      url
    }

    setTabs((prev) => {
      const primary = prev[0]
      const existingSubs = prev.slice(1)
      const trimmedSubs =
        existingSubs.length >= MAX_SUB_TABS
          ? existingSubs.slice(existingSubs.length - (MAX_SUB_TABS - 1))
          : existingSubs
      return primary ? [primary, ...trimmedSubs, nextTab] : [nextTab]
    })
    setActiveTabId(nextId)
  }, [])

  const pendingDownloadTimersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map())

  const clearPendingDownloadTimer = useCallback((tabId: string) => {
    const timer = pendingDownloadTimersRef.current.get(tabId)
    if (timer !== undefined) {
      clearTimeout(timer)
      pendingDownloadTimersRef.current.delete(tabId)
    }
  }, [])

  useEffect(() => {
    const timers = pendingDownloadTimersRef.current
    return () => {
      for (const timer of timers.values()) {
        clearTimeout(timer)
      }
      timers.clear()
    }
  }, [])

  const removeSubTabNow = useCallback(
    (tabId: string) => {
      if (tabId === 'primary') return
      clearPendingDownloadTimer(tabId)
      runtimesRef.current.delete(tabId)
      setTabs((prev) => {
        const idx = prev.findIndex((t) => t.id === tabId)
        if (idx <= 0) return prev
        const closingTab = prev[idx]
        const nextTabs = prev.filter((t) => t.id !== tabId)
        if (activeTabIdRef.current === tabId) {
          const preferred =
            closingTab?.openedFromTabId &&
            nextTabs.some((t) => t.id === closingTab.openedFromTabId && !t.pendingDownloadClose)
              ? closingTab.openedFromTabId
              : undefined
          const fallbackTab =
            (preferred ? nextTabs.find((t) => t.id === preferred) : undefined) ??
            nextTabs[Math.max(0, idx - 1)] ??
            nextTabs[0]
          if (fallbackTab) {
            setActiveTabId(fallbackTab.id)
          }
        }
        return nextTabs
      })
    },
    [clearPendingDownloadTimer]
  )

  const handleCloseSubTab = useCallback(
    (tabId: string) => {
      if (isLockedRef.current || tabId === 'primary') return
      removeSubTabNow(tabId)
    },
    [removeSubTabNow]
  )

  const handleBlankDownloadStarted = useCallback(
    (tabId: string, payload: DesktopBrowserDownloadStartedPayload) => {
      if (tabId === 'primary' || !payload.isBlankGuest) return
      const rt = runtimesRef.current.get(tabId)
      if (rt?.hasCommittedRealDocument) return
      const tab = tabsRef.current.find((t) => t.id === tabId)
      if (!tab || tab.isPrimary) return

      setTabs((prev) =>
        prev.map((t) => (t.id === tabId ? { ...t, pendingDownloadClose: true } : t))
      )
      if (activeTabIdRef.current === tabId) {
        const returnTarget =
          tab.openedFromTabId &&
          tabsRef.current.some(
            (t) => t.id === tab.openedFromTabId && t.id !== tabId && !t.pendingDownloadClose
          )
            ? tab.openedFromTabId
            : 'primary'
        setActiveTabId(returnTarget)
      }
      clearPendingDownloadTimer(tabId)
      const fallbackTimer = setTimeout(() => {
        const latestRt = runtimesRef.current.get(tabId)
        if (!latestRt?.hasCommittedRealDocument) {
          removeSubTabNow(tabId)
        }
      }, BLANK_DOWNLOAD_FALLBACK_CLOSE_MS)
      pendingDownloadTimersRef.current.set(tabId, fallbackTimer)
    },
    [clearPendingDownloadTimer, removeSubTabNow]
  )

  const handleBlankDownloadDone = useCallback(
    (tabId: string, payload: DesktopBrowserDownloadDonePayload) => {
      if (tabId === 'primary' || !payload.isBlankGuest) return
      const rt = runtimesRef.current.get(tabId)
      if (rt?.hasCommittedRealDocument) return
      const tab = tabsRef.current.find((t) => t.id === tabId)
      if (!tab || tab.isPrimary || !tab.pendingDownloadClose) return
      removeSubTabNow(tabId)
    },
    [removeSubTabNow]
  )

  const handleRealDocumentCommitted = useCallback(
    (tabId: string) => {
      clearPendingDownloadTimer(tabId)
      setTabs((prev) => {
        if (!prev.some((t) => t.id === tabId && t.pendingDownloadClose)) return prev
        return prev.map((t) => (t.id === tabId ? { ...t, pendingDownloadClose: false } : t))
      })
    },
    [clearPendingDownloadTimer]
  )

  // Expose imperative handle to parent tab component
  useEffect(() => {
    const handle: MultiPageWebviewHandle = {
      goBack: () => {
        if (isLockedRef.current) return
        const rt = runtimesRef.current.get(activeTabIdRef.current)
        if (rt?.webview?.goBack && readSafeBool(rt.webview.canGoBack?.bind(rt.webview))) {
          rt.webview.goBack()
        }
      },
      goForward: () => {
        if (isLockedRef.current) return
        const rt = runtimesRef.current.get(activeTabIdRef.current)
        if (rt?.webview?.goForward && readSafeBool(rt.webview.canGoForward?.bind(rt.webview))) {
          rt.webview.goForward()
        }
      },
      reload: () => {
        if (isLockedRef.current) return
        const rt = runtimesRef.current.get(activeTabIdRef.current)
        rt?.webview?.reload?.()
      },
      navigatePrimary: (url, options) => {
        if (isLockedRef.current) return
        if (options?.focusPrimary !== false) {
          setActiveTabId('primary')
        }
        const primaryRt = runtimesRef.current.get('primary')
        if (primaryRt?.ready && primaryRt.webview?.loadURL) {
          void Promise.resolve(primaryRt.webview.loadURL(url)).catch(() => undefined)
        }
      },
      getPrimaryWebview: () => runtimesRef.current.get('primary')?.webview ?? null,
      getPrimaryLease: () => runtimesRef.current.get('primary')?.lease ?? null,
      getBestLeaseForSnapshot: (preferredOrigin) => {
        const primaryRt = runtimesRef.current.get('primary')
        if (preferredOrigin) {
          const activeRt = runtimesRef.current.get(activeTabIdRef.current)
          const matchesOrigin = (rt?: TabRuntime): boolean => {
            if (!rt?.lease) return false
            const candidateUrl = rt.url || readSafeWebviewUrl(rt.webview)
            try {
              return new URL(candidateUrl).origin === preferredOrigin
            } catch {
              return false
            }
          }
          if (matchesOrigin(primaryRt)) return primaryRt!.lease
          if (matchesOrigin(activeRt)) return activeRt!.lease
          for (const rt of runtimesRef.current.values()) {
            if (matchesOrigin(rt)) return rt.lease
          }
        }
        return primaryRt?.lease ?? null
      }
    }
    onHandleReadyRef.current?.(handle)
    return () => {
      onHandleReadyRef.current?.(null)
    }
  }, [partition])

  const visibleTabs = tabs.filter((t) => t.isPrimary || !t.pendingDownloadClose)
  const showFallback = primaryState === 'fallback' || primaryState === 'error'
  const showSubTabStrip = !showFallback && visibleTabs.length > 1

  return (
    <div className="flex h-full min-h-0 w-full flex-col overflow-hidden">
      {/* Zero-bloat conditional 28px sub-tab strip: hidden (0px) when only 1 tab is open */}
      {showSubTabStrip && (
        <div
          data-testid={`${testIdPrefix}-subtab-strip`}
          className="flex h-[28px] shrink-0 items-center gap-1 overflow-x-auto border-b border-border-default bg-bg-subtle px-2 text-[11px]"
        >
          {visibleTabs.map((tab) => {
            const isSelected = tab.id === activeTabId
            const displayTitle = tab.isPrimary ? primaryTabLabel : tab.title || fallbackTitleFromUrl(tab.url)
            return (
              <div
                key={tab.id}
                data-testid={`${testIdPrefix}-subtab-${tab.id}`}
                data-active={isSelected ? 'true' : 'false'}
                className={`inline-flex h-[22px] max-w-[180px] shrink-0 items-center rounded border transition-colors ${
                  isSelected
                    ? 'border-accent-ai-border bg-bg-canvas font-medium text-text-primary shadow-2xs'
                    : 'border-transparent bg-transparent text-text-secondary hover:bg-bg-hover hover:text-text-primary'
                }`}
              >
                <button
                  type="button"
                  disabled={isLocked}
                  data-testid={`${testIdPrefix}-subtab-btn-${tab.id}`}
                  onClick={() => {
                    if (isLocked) return
                    setActiveTabId(tab.id)
                  }}
                  title={tab.url ? `${displayTitle} — ${tab.url}` : displayTitle}
                  className="inline-flex h-full min-w-0 items-center px-2 text-left disabled:cursor-not-allowed disabled:opacity-50"
                >
                  <span className="truncate">{displayTitle}</span>
                </button>
                {!tab.isPrimary && (
                  <button
                    type="button"
                    disabled={isLocked}
                    data-testid={`${testIdPrefix}-subtab-close-${tab.id}`}
                    onClick={(e) => {
                      e.stopPropagation()
                      handleCloseSubTab(tab.id)
                    }}
                    title="关闭此子页面"
                    className="mr-0.5 inline-flex h-[16px] w-[16px] shrink-0 items-center justify-center rounded text-text-muted hover:bg-bg-hover hover:text-text-primary disabled:cursor-not-allowed disabled:opacity-40"
                  >
                    <X className="h-2.5 w-2.5" />
                  </button>
                )}
              </div>
            )
          })}
        </div>
      )}

      {/* Stacked keep-alive webview container */}
      <div className="relative min-h-0 flex-1 overflow-hidden">
        {!showFallback &&
          tabs.map((tab) => (
            <ManagedWebviewLayer
              key={tab.id}
              tab={tab}
              partition={partition}
              visible={tab.id === activeTabId}
              isLocked={isLocked}
              zoomFactor={zoomFactor}
              browserBridge={browserBridge}
              resolveInitialUrl={resolveInitialUrl}
              onWebviewAttached={tab.isPrimary ? onPrimaryWebviewAttached : undefined}
              onRuntimeUpdated={handleRuntimeUpdated}
              onTitleOrUrlChanged={handleTitleOrUrlChanged}
              onOpenRequested={handleOpenRequested}
              onBlankDownloadStarted={handleBlankDownloadStarted}
              onBlankDownloadDone={handleBlankDownloadDone}
              onRealDocumentCommitted={handleRealDocumentCommitted}
              onPrimaryStateChange={tab.isPrimary ? handlePrimaryState : undefined}
              errorFallbackMessage={errorFallbackMessage}
            />
          ))}

        {showFallback &&
          renderFallback?.({
            state: primaryState,
            error: primaryError
          })}
      </div>
    </div>
  )
}

export interface WebviewNavControlsProps {
  readonly testIdPrefix: string
  readonly navState: MultiPageNavState
  readonly disabled?: boolean
  readonly onGoBack: () => void
  readonly onGoForward: () => void
  readonly onReload: () => void
  readonly zoomFactor?: number
  readonly onCycleZoom?: () => void
  readonly fullWidth?: boolean
  readonly onToggleFullWidth?: () => void
}

/** Compact Back / Forward / Reload + optional Zoom & Full-Width Focus controls (0px added height). */
export function WebviewNavControls({
  testIdPrefix,
  navState,
  disabled = false,
  onGoBack,
  onGoForward,
  onReload,
  zoomFactor,
  onCycleZoom,
  fullWidth = false,
  onToggleFullWidth
}: WebviewNavControlsProps) {
  const effectiveZoom = typeof zoomFactor === 'number' ? zoomFactor : 1
  const zoomLabel = formatWebviewZoomLabel(effectiveZoom)
  const isZoomed = Math.abs(effectiveZoom - 1) > 0.001

  return (
    <span className="inline-flex shrink-0 items-center gap-0.5">
      <button
        type="button"
        data-testid={`${testIdPrefix}-back-btn`}
        disabled={disabled || !navState.canGoBack}
        onClick={onGoBack}
        title={disabled ? 'AI 托管锁态下禁止操作' : '后退'}
        className="inline-flex h-[24px] w-[24px] items-center justify-center rounded-md border border-border-default bg-bg-canvas text-text-secondary hover:bg-bg-hover hover:text-text-primary disabled:cursor-not-allowed disabled:opacity-40"
      >
        <ArrowLeft className="h-3 w-3" />
      </button>
      <button
        type="button"
        data-testid={`${testIdPrefix}-forward-btn`}
        disabled={disabled || !navState.canGoForward}
        onClick={onGoForward}
        title={disabled ? 'AI 托管锁态下禁止操作' : '前进'}
        className="inline-flex h-[24px] w-[24px] items-center justify-center rounded-md border border-border-default bg-bg-canvas text-text-secondary hover:bg-bg-hover hover:text-text-primary disabled:cursor-not-allowed disabled:opacity-40"
      >
        <ArrowRight className="h-3 w-3" />
      </button>
      <button
        type="button"
        data-testid={`${testIdPrefix}-reload-btn`}
        disabled={disabled}
        onClick={onReload}
        title={disabled ? 'AI 托管锁态下禁止刷新' : '刷新当前页'}
        className="inline-flex h-[24px] w-[24px] items-center justify-center rounded-md border border-border-default bg-bg-canvas text-text-secondary hover:bg-bg-hover hover:text-text-primary disabled:cursor-not-allowed disabled:opacity-40"
      >
        <RotateCw className={`h-3 w-3 ${navState.isLoading ? 'animate-spin' : ''}`} />
      </button>
      {onCycleZoom && (
        <button
          type="button"
          data-testid={`${testIdPrefix}-zoom-btn`}
          onClick={onCycleZoom}
          title="切换页面缩放（小屏适配：100%/90%/85%/75%）"
          className={`inline-flex h-[24px] shrink-0 items-center justify-center rounded-md border px-1.5 text-[11px] font-medium tabular-nums whitespace-nowrap transition-colors ${
            isZoomed
              ? 'border-accent-ai-border bg-accent-ai-soft text-accent-ai'
              : 'border-border-default bg-bg-canvas text-text-secondary hover:bg-bg-hover hover:text-text-primary'
          }`}
        >
          {zoomLabel}
        </button>
      )}
      {onToggleFullWidth && (
        <button
          type="button"
          data-testid={`${testIdPrefix}-fullwidth-btn`}
          onClick={onToggleFullWidth}
          title={
            fullWidth
              ? '恢复左侧 Bots 侧边栏'
              : '收起左侧 Bots 侧边栏，进入全宽专注模式（+260px 小屏适配）'
          }
          className={`inline-flex h-[24px] shrink-0 items-center gap-1 rounded-md border px-2 text-[11px] font-medium whitespace-nowrap transition-colors ${
            fullWidth
              ? 'border-accent-ai-border bg-accent-ai-soft text-accent-ai'
              : 'border-border-default bg-bg-canvas text-text-secondary hover:bg-bg-hover hover:text-text-primary'
          }`}
        >
          {fullWidth ? (
            <Minimize2 className="h-3 w-3 shrink-0" />
          ) : (
            <Maximize2 className="h-3 w-3 shrink-0" />
          )}
          <span>{fullWidth ? '恢复侧栏' : '全宽'}</span>
        </button>
      )}
    </span>
  )
}

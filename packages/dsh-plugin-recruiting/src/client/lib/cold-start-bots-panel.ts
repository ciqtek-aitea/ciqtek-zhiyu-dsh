export const DSH_BOTS_PANEL_ID = 'bots' as const
export const DEFAULT_COLD_START_AUTO_OPEN_GUARD_KEY = '__dshRecruitingAutoOpenBotsDone'

export interface DshPanelInfoSnapshotLike {
  readonly activePanelId?: string | null
  readonly panels?: readonly unknown[]
}

export interface DshLayoutPanelInfoLike {
  readonly getSnapshot?: () => DshPanelInfoSnapshotLike | null | undefined
  readonly get?: () => DshPanelInfoSnapshotLike | null | undefined
  readonly value?: DshPanelInfoSnapshotLike | null | undefined
  readonly subscribe?: (
    listener: (value?: DshPanelInfoSnapshotLike | null) => void
  ) => (() => void) | void
}

export interface DshLayoutWithPanelInfoLike {
  readonly selectPanel: (panelId: string | null) => void
  readonly panelInfo?: DshLayoutPanelInfoLike
}

export interface ColdStartAutoOpenBotsOptions {
  readonly layout: DshLayoutWithPanelInfoLike | null | undefined
  readonly getPreferences?: () => Promise<
    { readonly autoOpenBotsOnStartup?: boolean } | null | undefined
  >
  readonly fetchImpl?: typeof globalThis.fetch
  readonly rootNode?: ParentNode | null
  readonly pollIntervalMs?: number
  readonly maxWaitMs?: number
  readonly postSelectVerifyMs?: number
  readonly postSelectRollbackMs?: number
  readonly preferencesTimeoutMs?: number
  /** Window sentinel key preventing duplicate runs across re-renders/hot reloads. Pass `null` to disable global sentinel (tests). */
  readonly guardKey?: string | null
}

function readActivePanelId(
  layout: DshLayoutWithPanelInfoLike | null | undefined,
  eventVal?: DshPanelInfoSnapshotLike | null
): string | null | undefined {
  if (eventVal && typeof eventVal === 'object' && 'activePanelId' in eventVal) {
    return eventVal.activePanelId
  }
  try {
    const obs = layout?.panelInfo
    if (!obs) return undefined
    const snap =
      typeof obs.getSnapshot === 'function'
        ? obs.getSnapshot()
        : typeof obs.get === 'function'
          ? obs.get()
          : obs.value
    if (snap && typeof snap === 'object' && 'activePanelId' in snap) {
      return snap.activePanelId
    }
  } catch {
    // Ignore panelInfo read errors
  }
  return undefined
}

function isBotsPanelMountedInDom(rootNode: ParentNode | null | undefined): boolean {
  if (!rootNode || typeof rootNode.querySelector !== 'function') return false
  return Boolean(rootNode.querySelector('[data-dsh-bots-panel]'))
}

function hasWindowSentinel(guardKey: string | null): boolean {
  if (!guardKey || typeof window === 'undefined') return false
  return Boolean((window as unknown as Record<string, unknown>)[guardKey])
}

function markWindowSentinel(guardKey: string | null): void {
  if (!guardKey || typeof window === 'undefined') return
  try {
    ;(window as unknown as Record<string, unknown>)[guardKey] = true
  } catch {
    // Ignore read-only global
  }
}

/**
 * Pure one-shot cold-start controller that lands HR directly on `@kadaliao/dsh-bots`'s
 * unified Bots workspace (`PANEL_ID = "bots"`) once per renderer boot when starting on the
 * default empty conversation (`activePanelId === null`), with 0-byte diff on `patches/`.
 *
 * Guarantees:
 * - Never fires more than once per renderer boot.
 * - Never fights user navigation (disarms immediately if `activePanelId` is non-null or changes).
 * - Respects `autoOpenBotsOnStartup` preference (default `true`).
 * - Verifies `@kadaliao/dsh-bots` host readiness before calling `layout.selectPanel('bots')`.
 * - Rolls back via `layout.selectPanel(null)` if `[data-dsh-bots-panel]` never mounts.
 */
export function installColdStartAutoOpenBots(options: ColdStartAutoOpenBotsOptions): () => void {
  const {
    layout,
    getPreferences,
    fetchImpl = typeof globalThis.fetch === 'function'
      ? globalThis.fetch.bind(globalThis)
      : undefined,
    rootNode = typeof document !== 'undefined' ? document.body : null,
    pollIntervalMs = 150,
    maxWaitMs = 8_000,
    postSelectVerifyMs = 600,
    postSelectRollbackMs = 1_500,
    preferencesTimeoutMs = 1_500,
    guardKey = DEFAULT_COLD_START_AUTO_OPEN_GUARD_KEY
  } = options

  if (!layout || typeof layout.selectPanel !== 'function') {
    return () => undefined
  }
  if (hasWindowSentinel(guardKey)) {
    return () => undefined
  }

  // If already on Bots or any other non-null panel at boot, disarm immediately
  const initialActive = readActivePanelId(layout)
  if (
    (initialActive !== null && initialActive !== undefined) ||
    isBotsPanelMountedInDom(rootNode)
  ) {
    markWindowSentinel(guardKey)
    return () => undefined
  }

  let disposed = false
  let disarmed = false
  let prefResolved = !getPreferences
  let prefEnabled = true
  let botsReady = false
  let probeInFlight = false
  let pollTimer: ReturnType<typeof setInterval> | null = null
  let maxWaitTimer: ReturnType<typeof setTimeout> | null = null
  let verifyTimer: ReturnType<typeof setTimeout> | null = null
  let rollbackTimer: ReturnType<typeof setTimeout> | null = null
  let mountObserver: MutationObserver | null = null
  let unsubPanelInfo: (() => void) | null = null

  const stopPolling = () => {
    if (pollTimer !== null) {
      clearInterval(pollTimer)
      pollTimer = null
    }
    if (maxWaitTimer !== null) {
      clearTimeout(maxWaitTimer)
      maxWaitTimer = null
    }
  }

  const stopPostSelectWatch = () => {
    if (verifyTimer !== null) {
      clearTimeout(verifyTimer)
      verifyTimer = null
    }
    if (rollbackTimer !== null) {
      clearTimeout(rollbackTimer)
      rollbackTimer = null
    }
    if (mountObserver) {
      mountObserver.disconnect()
      mountObserver = null
    }
  }

  const disarm = (setSentinel = true) => {
    disarmed = true
    if (setSentinel) markWindowSentinel(guardKey)
    stopPolling()
    if (unsubPanelInfo) {
      try {
        unsubPanelInfo()
      } catch {
        // Ignore unsubscribe error
      }
      unsubPanelInfo = null
    }
  }

  const startPostSelectRollbackGuard = () => {
    verifyTimer = setTimeout(() => {
      verifyTimer = null
      if (disposed) return
      if (isBotsPanelMountedInDom(rootNode)) return
      const currentAfter = readActivePanelId(layout)
      if (currentAfter !== undefined && currentAfter !== DSH_BOTS_PANEL_ID) {
        return
      }
      if (typeof MutationObserver !== 'undefined' && rootNode && 'nodeType' in rootNode) {
        try {
          mountObserver = new MutationObserver(() => {
            if (isBotsPanelMountedInDom(rootNode)) {
              stopPostSelectWatch()
            }
          })
          mountObserver.observe(rootNode as Node, { childList: true, subtree: true })
        } catch {
          // Non-fatal in non-DOM test environments
        }
      }
      rollbackTimer = setTimeout(() => {
        rollbackTimer = null
        stopPostSelectWatch()
        if (disposed) return
        if (isBotsPanelMountedInDom(rootNode)) return
        const latestPanel = readActivePanelId(layout)
        if (latestPanel === DSH_BOTS_PANEL_ID || latestPanel === undefined) {
          try {
            layout.selectPanel(null)
          } catch {
            // Ignore rollback failure
          }
        }
      }, postSelectRollbackMs)
    }, postSelectVerifyMs)
  }

  const tryOpenNow = () => {
    if (disposed || disarmed) return
    if (!prefResolved || !prefEnabled || !botsReady) return
    const current = readActivePanelId(layout)
    if ((current !== null && current !== undefined) || isBotsPanelMountedInDom(rootNode)) {
      disarm(true)
      return
    }
    // Disarm BEFORE calling selectPanel so any subsequent navigation (including user returning to null) is never fought
    disarm(true)
    try {
      layout.selectPanel(DSH_BOTS_PANEL_ID)
    } catch {
      return
    }
    startPostSelectRollbackGuard()
  }

  // Subscribe immediately so any user panel switch during boot disarms us cleanly
  try {
    if (typeof layout.panelInfo?.subscribe === 'function') {
      const off = layout.panelInfo.subscribe((snap) => {
        if (disposed || disarmed) return
        const nextPanel = readActivePanelId(layout, snap)
        if (nextPanel !== null && nextPanel !== undefined) {
          disarm(true)
        }
      })
      if (typeof off === 'function') {
        unsubPanelInfo = off
      }
    }
  } catch {
    // Non-fatal; continue with snapshot reads
  }

  // 1. Resolve `autoOpenBotsOnStartup` preference (default true, bounded timeout)
  if (getPreferences) {
    let settled = false
    const prefTimer = setTimeout(() => {
      if (settled || disposed || disarmed) return
      settled = true
      prefResolved = true
      prefEnabled = true
      tryOpenNow()
    }, preferencesTimeoutMs)
    void getPreferences()
      .then((prefs) => {
        if (settled || disposed || disarmed) return
        settled = true
        clearTimeout(prefTimer)
        prefResolved = true
        prefEnabled = prefs?.autoOpenBotsOnStartup !== false
        if (!prefEnabled) {
          disarm(true)
          return
        }
        tryOpenNow()
      })
      .catch(() => {
        if (settled || disposed || disarmed) return
        settled = true
        clearTimeout(prefTimer)
        prefResolved = true
        prefEnabled = true
        tryOpenNow()
      })
  }

  // 2. Verify `@kadaliao/dsh-bots` host readiness (404 -> absent -> disarm cleanly)
  const probeBotsReady = () => {
    if (disposed || disarmed || botsReady || probeInFlight) return
    const current = readActivePanelId(layout)
    if ((current !== null && current !== undefined) || isBotsPanelMountedInDom(rootNode)) {
      disarm(true)
      return
    }
    if (!fetchImpl) {
      // No fetch available (e.g. minimal SSR/test env): cannot confirm bots plugin -> disarm safely
      disarm(true)
      return
    }
    probeInFlight = true
    void fetchImpl('/__dsh_bots/state', { method: 'GET' })
      .then((res) => {
        if (disposed || disarmed) return
        if (res.ok) {
          botsReady = true
          stopPolling()
          tryOpenNow()
        } else if (res.status === 404) {
          // `@kadaliao/dsh-bots` is not installed/enabled on this profile -> clean no-op
          disarm(true)
        }
      })
      .catch(() => {
        // Transient startup network race -> wait for next bounded poll tick
      })
      .finally(() => {
        probeInFlight = false
      })
  }

  probeBotsReady()
  if (!disarmed && !botsReady) {
    pollTimer = setInterval(probeBotsReady, pollIntervalMs)
    maxWaitTimer = setTimeout(() => {
      if (!disposed && !disarmed) {
        disarm(true)
      }
    }, maxWaitMs)
  }

  return () => {
    disposed = true
    disarm(false)
    stopPostSelectWatch()
  }
}

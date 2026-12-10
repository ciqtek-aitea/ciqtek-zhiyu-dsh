import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { CheckCircle2, ExternalLink, Home, KeyRound, LogOut, RefreshCw, ShieldCheck, X } from 'lucide-react'
import {
  ZHIYU_BROWSER_PARTITION,
  type ZhiyuAuthStatus,
  type ZhiyuDeviceAuthStartResult
} from '../../shared/types.js'
import {
  attachBrowserTabUrlMemory,
  clearRememberedBrowserUrl,
  loadRememberedBrowserUrl,
  type BrowserTabUrlMemoryHandle
} from '../lib/browser-tab-url-memory.js'
import type { DesktopBrowserBridge, RecruitingApiClient } from '../types.js'

type DeviceAuthFlowStatus = 'idle' | 'pending' | 'approved' | 'expired' | 'denied' | 'error'

interface SharedDeviceAuthState {
  status: DeviceAuthFlowStatus
  session: ZhiyuDeviceAuthStartResult | null
  errorMessage: string | null
  approvedUserName: string | null
  authStatus: ZhiyuAuthStatus | null
}

// Module-level poller so switching tabs (e.g. clicking「同意授权」and immediately returning to 校准台)
// NEVER cancels an in-flight Zhiyu device-code poll!
let sharedDeviceAuth: SharedDeviceAuthState = {
  status: 'idle',
  session: null,
  errorMessage: null,
  approvedUserName: null,
  authStatus: null
}
let sharedPollTimer: ReturnType<typeof setTimeout> | null = null
let sharedPollEpoch = 0
const sharedDeviceAuthListeners = new Set<(next: SharedDeviceAuthState) => void>()

function emitSharedDeviceAuth(next: SharedDeviceAuthState): void {
  sharedDeviceAuth = next
  for (const listener of sharedDeviceAuthListeners) {
    listener(next)
  }
}

function stopSharedDevicePolling(): void {
  sharedPollEpoch += 1
  if (sharedPollTimer) {
    clearTimeout(sharedPollTimer)
    sharedPollTimer = null
  }
}

interface WebviewElementLike extends HTMLElement {
  src: string
  getURL?: () => string
  reload?: () => void
  loadURL?: (url: string) => Promise<void> | void
}

export interface ZhiyuPlatformTabProps {
  apiClient: RecruitingApiClient
  browserBridge?: DesktopBrowserBridge | null
  isActive?: boolean
  origin?: string
  targetBatchId?: string | null
  targetBatchNonce?: number
  onAuthStatusChanged?: (status: ZhiyuAuthStatus) => void
  headerAction?: ReactNode
}

const DEFAULT_ZHIYU_ORIGIN = 'https://zhiyu.ciqtek.com'

export function ZhiyuPlatformTab({
  apiClient,
  browserBridge,
  isActive = true,
  origin = DEFAULT_ZHIYU_ORIGIN,
  targetBatchId,
  targetBatchNonce,
  onAuthStatusChanged,
  headerAction
}: ZhiyuPlatformTabProps) {
  const normalizedOrigin = origin.replace(/\/+$/, '')
  const initialUrl = (() => {
    const trimmedBatchId = targetBatchId?.trim()
    if (trimmedBatchId) {
      return `${normalizedOrigin}/batches/${encodeURIComponent(trimmedBatchId)}`
    }
    return loadRememberedBrowserUrl('zhiyu', { origin: normalizedOrigin }) ?? normalizedOrigin
  })()
  const [currentUrl, setCurrentUrl] = useState<string>(initialUrl)
  const [authStatus, setAuthStatus] = useState<ZhiyuAuthStatus | null>(
    sharedDeviceAuth.authStatus
  )
  const [loadingAuth, setLoadingAuth] = useState(false)
  const [deviceState, setDeviceState] = useState<SharedDeviceAuthState>(sharedDeviceAuth)

  const webviewContainerRef = useRef<HTMLDivElement | null>(null)
  const webviewRef = useRef<WebviewElementLike | null>(null)
  const webviewReadyRef = useRef(false)
  const pendingUrlRef = useRef<string>(initialUrl)
  const leaseRef = useRef<string | null>(null)
  const wasActiveRef = useRef(isActive)
  const onAuthStatusChangedRef = useRef(onAuthStatusChanged)
  onAuthStatusChangedRef.current = onAuthStatusChanged
  const [webviewState, setWebviewState] = useState<'idle' | 'ready' | 'fallback' | 'error'>('idle')
  const [webviewError, setWebviewError] = useState<string | null>(null)

  useEffect(() => {
    const onChange = (next: SharedDeviceAuthState) => {
      setDeviceState(next)
      if (next.authStatus) {
        setAuthStatus(next.authStatus)
        onAuthStatusChangedRef.current?.(next.authStatus)
      }
    }
    sharedDeviceAuthListeners.add(onChange)
    setDeviceState(sharedDeviceAuth)
    return () => {
      sharedDeviceAuthListeners.delete(onChange)
    }
  }, [])

  const refreshAuthStatus = useCallback(async () => {
    setLoadingAuth(true)
    try {
      const next = await apiClient.getZhiyuAuth(false)
      setAuthStatus(next)
      onAuthStatusChangedRef.current?.(next)
    } catch {
      // Non-fatal in preview or offline mode
    } finally {
      setLoadingAuth(false)
    }
  }, [apiClient])

  useEffect(() => {
    void refreshAuthStatus()
  }, [refreshAuthStatus])

  useEffect(() => {
    const becameActive = !wasActiveRef.current && isActive
    wasActiveRef.current = isActive
    if (becameActive) {
      void refreshAuthStatus()
    }
  }, [isActive, refreshAuthStatus])

  const navigateWebview = useCallback((url: string) => {
    setCurrentUrl(url)
    pendingUrlRef.current = url
    if (webviewReadyRef.current && webviewRef.current?.loadURL) {
      void webviewRef.current.loadURL(url)
    }
  }, [])

  // Acquire persistent partition lease and mount Electron `<webview>` using DSH `about:blank#<lease>` protocol
  useEffect(() => {
    const isElectronEnv =
      typeof window !== 'undefined' &&
      typeof navigator !== 'undefined' &&
      /Electron/i.test(navigator.userAgent)

    if (!isElectronEnv || !browserBridge?.acquire) {
      setWebviewState('fallback')
      return
    }

    const container = webviewContainerRef.current
    if (!container) return

    let active = true
    let acquiredLease: string | null = null
    let mountedEl: WebviewElementLike | null = null
    let onDomReadyRef: (() => void) | null = null
    let urlMemoryHandle: BrowserTabUrlMemoryHandle | null = null

    void browserBridge
      .acquire(ZHIYU_BROWSER_PARTITION)
      .then((reservation) => {
        if (!active) {
          void browserBridge.release?.(reservation.lease)
          return
        }
        acquiredLease = reservation.lease
        leaseRef.current = reservation.lease
        webviewReadyRef.current = false

        const webview = document.createElement('webview') as unknown as WebviewElementLike
        webview.dataset.sidebarBrowserFrame = 'webview'
        webview.setAttribute('name', reservation.lease)
        webview.setAttribute('partition', reservation.partition)
        webview.setAttribute('allowpopups', '')
        webview.setAttribute('src', `about:blank#${reservation.lease}`)
        webview.style.width = '100%'
        webview.style.height = '100%'
        webview.style.border = 'none'

        const onDomReady = () => {
          if (!active) return
          webviewReadyRef.current = true
          setWebviewState('ready')
          if (webview.loadURL) {
            void webview.loadURL(pendingUrlRef.current)
          }
        }
        onDomReadyRef = onDomReady
        webview.addEventListener('dom-ready', onDomReady, { once: true })

        urlMemoryHandle = attachBrowserTabUrlMemory({
          channel: 'zhiyu',
          webview,
          origin: normalizedOrigin,
          onPersistedUrl: (url) => setCurrentUrl(url)
        })

        container.replaceChildren(webview)
        mountedEl = webview
        webviewRef.current = webview
      })
      .catch((err: unknown) => {
        if (!active) return
        setWebviewState('error')
        setWebviewError((err as Error)?.message || '初始化知遇持久化浏览器失败')
      })

    return () => {
      active = false
      webviewReadyRef.current = false
      if (urlMemoryHandle) {
        urlMemoryHandle.dispose()
        urlMemoryHandle = null
      }
      if (mountedEl) {
        if (onDomReadyRef) {
          mountedEl.removeEventListener('dom-ready', onDomReadyRef)
          onDomReadyRef = null
        }
        mountedEl.remove()
        mountedEl = null
      }
      webviewRef.current = null
      if (acquiredLease) {
        void browserBridge.release?.(acquiredLease)
        if (leaseRef.current === acquiredLease) leaseRef.current = null
      }
    }
  }, [browserBridge, normalizedOrigin])

  // Navigate directly to batch page when user clicks a pushed batch link in Review tab
  // (works both on initial cold mount AND on subsequent jumps while kept alive)
  useEffect(() => {
    const trimmedBatchId = targetBatchId?.trim()
    if (!trimmedBatchId) return
    const batchUrl = `${normalizedOrigin}/batches/${encodeURIComponent(trimmedBatchId)}`
    navigateWebview(batchUrl)
  }, [targetBatchId, targetBatchNonce, normalizedOrigin, navigateWebview])

  const startDeviceAuthFlow = useCallback(async () => {
    stopSharedDevicePolling()
    const myEpoch = sharedPollEpoch
    emitSharedDeviceAuth({
      status: 'pending',
      session: null,
      errorMessage: null,
      approvedUserName: null,
      authStatus: null
    })

    try {
      const started = await apiClient.startZhiyuDeviceAuth()
      if (myEpoch !== sharedPollEpoch) return
      emitSharedDeviceAuth({
        status: 'pending',
        session: started,
        errorMessage: null,
        approvedUserName: null,
        authStatus: null
      })
      navigateWebview(started.verificationUri)

      // Zhiyu server enforces 3000ms poll_after; add 250ms jitter cushion to avoid unnecessary slow_down
      let intervalMs = Math.max(3250, (started.interval || 3) * 1000 + 250)

      const pollOnce = async () => {
        if (myEpoch !== sharedPollEpoch) return
        try {
          const res = await apiClient.pollZhiyuDeviceAuth(started.deviceCode)
          if (myEpoch !== sharedPollEpoch) return
          if (res.status === 'approved') {
            stopSharedDevicePolling()
            const resolvedAuth = res.authStatus ?? null
            emitSharedDeviceAuth({
              status: 'approved',
              session: started,
              errorMessage: null,
              approvedUserName: resolvedAuth?.userName || resolvedAuth?.userId || null,
              authStatus: resolvedAuth
            })
            if (resolvedAuth) {
              onAuthStatusChangedRef.current?.(resolvedAuth)
            }
            return
          }
          if (res.status === 'expired' || res.status === 'consumed') {
            stopSharedDevicePolling()
            emitSharedDeviceAuth({
              status: 'expired',
              session: started,
              errorMessage: null,
              approvedUserName: null,
              authStatus: null
            })
            return
          }
          if (res.status === 'denied') {
            stopSharedDevicePolling()
            emitSharedDeviceAuth({
              status: 'denied',
              session: started,
              errorMessage: null,
              approvedUserName: null,
              authStatus: null
            })
            return
          }
          if (res.status === 'slow_down') {
            intervalMs = Math.min(intervalMs + 2000, 10_000)
          }
          sharedPollTimer = setTimeout(() => {
            void pollOnce()
          }, intervalMs)
        } catch (err) {
          if (myEpoch !== sharedPollEpoch) return
          stopSharedDevicePolling()
          emitSharedDeviceAuth({
            status: 'error',
            session: started,
            errorMessage: (err as Error).message || '轮询设备码授权状态失败',
            approvedUserName: null,
            authStatus: null
          })
        }
      }

      sharedPollTimer = setTimeout(() => {
        void pollOnce()
      }, intervalMs)
    } catch (err) {
      if (myEpoch !== sharedPollEpoch) return
      emitSharedDeviceAuth({
        status: 'error',
        session: null,
        errorMessage: (err as Error).message || '发起知遇设备码授权失败',
        approvedUserName: null,
        authStatus: null
      })
    }
  }, [apiClient, navigateWebview])

  const cancelDeviceAuthFlow = useCallback(() => {
    stopSharedDevicePolling()
    emitSharedDeviceAuth({
      status: 'idle',
      session: null,
      errorMessage: null,
      approvedUserName: null,
      authStatus: null
    })
  }, [])

  const handleLogout = async () => {
    cancelDeviceAuthFlow()
    await apiClient.logoutZhiyu().catch(() => undefined)
    await refreshAuthStatus()
  }

  const handleReload = () => {
    if (webviewRef.current?.reload) {
      webviewRef.current.reload()
    }
  }

  const handleGoHome = () => {
    clearRememberedBrowserUrl('zhiyu')
    navigateWebview(normalizedOrigin)
  }

  return (
    <div className="flex h-full min-h-0 flex-col bg-bg-canvas">
      {/* Compact 34px OneID & Device-Code One-Click Authorization Bar */}
      <div
        data-window-drag="true"
        className="flex h-[34px] shrink-0 items-center justify-between gap-2 border-b border-border-default bg-bg-subtle px-2.5 text-[11.5px]"
      >
        <div className="flex min-w-0 items-center gap-1.5">
          <button
            type="button"
            data-testid="zhiyu-home-btn"
            onClick={handleGoHome}
            title="返回知遇默认首页并重置记忆页面"
            className="inline-flex h-[24px] shrink-0 items-center gap-1 rounded-md border border-border-default bg-bg-canvas px-2 text-[11px] font-medium whitespace-nowrap text-text-secondary hover:bg-bg-hover hover:text-text-primary"
          >
            <Home className="h-3 w-3" />
            <span>回首页</span>
          </button>
          <button
            type="button"
            onClick={handleReload}
            title="刷新知遇页面"
            className="inline-flex h-[22px] w-[22px] shrink-0 items-center justify-center rounded text-text-secondary hover:bg-bg-hover hover:text-text-primary"
          >
            <RefreshCw className="h-3 w-3" />
          </button>
          <span className="truncate font-medium text-text-primary">知遇平台</span>
          <span className="font-mono hidden rounded bg-bg-inset px-1.5 py-0.5 text-[10px] text-text-muted md:inline">
            {ZHIYU_BROWSER_PARTITION}
          </span>
          {authStatus?.authenticated ? (
            <span className="inline-flex items-center gap-1 rounded bg-status-success-bg px-1.5 py-0.5 text-[10.5px] font-medium whitespace-nowrap text-status-success">
              <CheckCircle2 className="h-3 w-3" />
              <span>{authStatus.userName || authStatus.userId || '已授权'}</span>
              {authStatus.tokenPreview && (
                <span className="font-mono hidden opacity-80 lg:inline">
                  · {authStatus.tokenPreview}
                </span>
              )}
            </span>
          ) : (
            <span className="inline-flex items-center gap-1 rounded bg-status-warning-bg px-1.5 py-0.5 text-[10.5px] font-medium whitespace-nowrap text-status-warning">
              <ShieldCheck className="h-3 w-3" />
              <span>{loadingAuth ? '校验授权中…' : '待设备码授权'}</span>
            </span>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          <button
            type="button"
            onClick={() => void startDeviceAuthFlow()}
            className="inline-flex h-[24px] items-center gap-1 rounded-md bg-action-primary-bg px-2 text-[11px] font-medium whitespace-nowrap text-action-primary-text hover:bg-action-primary-hover"
          >
            <KeyRound className="h-3 w-3" />
            <span>{authStatus?.authenticated ? '重新授权' : '设备码授权'}</span>
          </button>
          {authStatus?.authenticated && (
            <button
              type="button"
              onClick={() => void handleLogout()}
              title="注销本机知遇凭据"
              className="inline-flex h-[24px] w-[24px] items-center justify-center rounded border border-border-default bg-bg-canvas text-text-secondary hover:bg-bg-hover hover:text-status-danger"
            >
              <LogOut className="h-3 w-3" />
            </button>
          )}
          {headerAction}
        </div>
      </div>

      {/* Non-Blocking Inline Device Authorization Bar (NEVER covers the webview「同意授权」button!) */}
      {deviceState.status !== 'idle' && (
        <div
          data-testid="zhiyu-inline-device-auth-bar"
          className={`flex shrink-0 flex-wrap items-center justify-between gap-2 border-b px-3 py-2 text-[12px] ${
            deviceState.status === 'approved'
              ? 'border-status-success-border bg-status-success-bg text-status-success'
              : deviceState.status === 'pending'
                ? 'border-accent-ai-border bg-accent-ai-soft text-text-primary'
                : 'border-status-danger-border bg-status-danger-bg text-status-danger'
          }`}
        >
          {deviceState.status === 'pending' && (
            <>
              <div className="flex flex-wrap items-center gap-2">
                <KeyRound className="h-3.5 w-3.5 shrink-0 text-accent-ai" />
                <span className="font-medium">
                  设备码授权中 — 请在下方知遇页面直接点击「同意授权」（切页也会自动保持轮询）
                </span>
                {deviceState.session?.userCode && (
                  <code className="font-mono rounded border border-accent-ai-border bg-bg-canvas px-2 py-0.5 text-[12.5px] font-bold tracking-[0.12em] text-accent-ai select-text">
                    {deviceState.session.userCode}
                  </code>
                )}
              </div>
              <div className="flex items-center gap-1.5">
                {deviceState.session?.verificationUri && (
                  <button
                    type="button"
                    onClick={() => navigateWebview(deviceState.session!.verificationUri)}
                    className="inline-flex h-[24px] items-center gap-1 rounded border border-border-default bg-bg-canvas px-2 text-[11px] text-text-primary hover:bg-bg-hover"
                  >
                    <ExternalLink className="h-3 w-3" />
                    <span>重新打开授权页</span>
                  </button>
                )}
                <button
                  type="button"
                  onClick={cancelDeviceAuthFlow}
                  className="inline-flex h-[24px] items-center gap-1 rounded border border-border-default bg-bg-canvas px-2 text-[11px] text-text-secondary hover:bg-bg-hover"
                >
                  <X className="h-3 w-3" />
                  <span>取消</span>
                </button>
              </div>
            </>
          )}

          {deviceState.status === 'approved' && (
            <>
              <div className="flex items-center gap-2 font-medium">
                <CheckCircle2 className="h-4 w-4 shrink-0" />
                <span>
                  知遇授权成功（{deviceState.approvedUserName || authStatus?.userName || '已绑定 OneID'}
                  ），个人凭据已保存至本机 0600 私有存储，现在可回「校准台」检索面试官并推送！
                </span>
              </div>
              <button
                type="button"
                onClick={cancelDeviceAuthFlow}
                className="inline-flex h-[24px] items-center gap-1 rounded border border-status-success-border bg-bg-canvas px-2 text-[11px] text-status-success hover:bg-bg-hover"
              >
                <X className="h-3 w-3" />
                <span>收起</span>
              </button>
            </>
          )}

          {(deviceState.status === 'expired' ||
            deviceState.status === 'denied' ||
            deviceState.status === 'error') && (
            <>
              <div className="font-medium">
                {deviceState.status === 'expired'
                  ? '设备确认码已过期，请重新发起授权。'
                  : deviceState.status === 'denied'
                    ? '已拒绝本次设备码授权。'
                    : deviceState.errorMessage || '设备码授权失败，请重试。'}
              </div>
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => void startDeviceAuthFlow()}
                  className="inline-flex h-[24px] items-center gap-1 rounded bg-action-primary-bg px-2.5 text-[11px] font-medium text-action-primary-text hover:bg-action-primary-hover"
                >
                  <span>重新授权</span>
                </button>
                <button
                  type="button"
                  onClick={cancelDeviceAuthFlow}
                  className="inline-flex h-[24px] items-center gap-1 rounded border border-border-default bg-bg-canvas px-2 text-[11px] text-text-secondary hover:bg-bg-hover"
                >
                  <X className="h-3 w-3" />
                  <span>关闭</span>
                </button>
              </div>
            </>
          )}
        </div>
      )}

      {/* Persistent Webview Container (`persist:dsh-recruit-zhiyu`) */}
      <div className="relative min-h-0 flex-1 overflow-hidden bg-bg-canvas">
        <div
          ref={webviewContainerRef}
          className={`h-full w-full ${webviewState === 'fallback' || webviewState === 'error' ? 'hidden' : 'block'}`}
        />
        {(webviewState === 'fallback' || webviewState === 'error') && (
          <div className="flex h-full flex-col items-center justify-center p-6 text-center">
            <div className="max-w-md space-y-2.5 rounded-lg border border-border-default bg-bg-subtle p-5">
              <div className="text-[13.5px] font-semibold text-text-primary">
                知遇平台持久化浏览器（{ZHIYU_BROWSER_PARTITION}）
              </div>
              {webviewError && (
                <div className="rounded border border-status-danger-border bg-status-danger-bg px-2.5 py-1.5 text-[11.5px] text-status-danger">
                  {webviewError}
                </div>
              )}
              <p className="text-[12px] leading-relaxed text-text-secondary">
                在二开版 DeepSeek Harness Desktop 中此处直接挂载 Electron{' '}
                <code className="font-mono text-[11px]">&lt;webview&gt;</code> 访问{' '}
                <span className="font-mono">{currentUrl}</span>，完整支持 OneID OIDC
                登录保活与原件 PDF 预览。
              </p>
              <div className="text-[11px] text-text-muted">
                请先在知遇完成 OneID 登录，再点击右上角「设备码授权」保存个人{' '}
                <code className="font-mono">sk_screening_*</code> 凭据。
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  )
}

import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { CheckCircle2, Home, KeyRound, LogOut, RefreshCw, ShieldCheck } from 'lucide-react'
import {
  ZHIYU_BROWSER_PARTITION,
  type ZhiyuAuthStatus,
  type ZhiyuDeviceAuthStartResult
} from '../../shared/types.js'
import type { DesktopBrowserBridge, RecruitingApiClient } from '../types.js'
import { DeviceAuthModal } from './Modals.js'

interface WebviewElementLike extends HTMLElement {
  src: string
  reload?: () => void
  loadURL?: (url: string) => Promise<void> | void
}

export interface ZhiyuPlatformTabProps {
  apiClient: RecruitingApiClient
  browserBridge?: DesktopBrowserBridge | null
  origin?: string
  targetBatchId?: string | null
  onAuthStatusChanged?: (status: ZhiyuAuthStatus) => void
  headerAction?: ReactNode
}

const DEFAULT_ZHIYU_ORIGIN = 'https://zhiyu.ciqtek.com'

export function ZhiyuPlatformTab({
  apiClient,
  browserBridge,
  origin = DEFAULT_ZHIYU_ORIGIN,
  targetBatchId,
  onAuthStatusChanged,
  headerAction
}: ZhiyuPlatformTabProps) {
  const normalizedOrigin = origin.replace(/\/+$/, '')
  const [currentUrl, setCurrentUrl] = useState<string>(normalizedOrigin)
  const [authStatus, setAuthStatus] = useState<ZhiyuAuthStatus | null>(null)
  const [loadingAuth, setLoadingAuth] = useState(false)
  const [deviceModalOpen, setDeviceModalOpen] = useState(false)
  const [deviceSession, setDeviceSession] = useState<ZhiyuDeviceAuthStartResult | null>(null)
  const [deviceStatus, setDeviceStatus] = useState<
    'idle' | 'pending' | 'approved' | 'expired' | 'denied' | 'error'
  >('idle')
  const [deviceError, setDeviceError] = useState<string | null>(null)
  const [approvedUserName, setApprovedUserName] = useState<string | null>(null)

  const webviewContainerRef = useRef<HTMLDivElement | null>(null)
  const webviewRef = useRef<WebviewElementLike | null>(null)
  const webviewReadyRef = useRef(false)
  const pendingUrlRef = useRef<string>(normalizedOrigin)
  const pollTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const leaseRef = useRef<string | null>(null)
  const [webviewState, setWebviewState] = useState<'idle' | 'ready' | 'fallback' | 'error'>('idle')
  const [webviewError, setWebviewError] = useState<string | null>(null)

  const refreshAuthStatus = useCallback(async () => {
    setLoadingAuth(true)
    try {
      const next = await apiClient.getZhiyuAuth(false)
      setAuthStatus(next)
      onAuthStatusChanged?.(next)
    } catch {
      // Non-fatal in preview or offline mode
    } finally {
      setLoadingAuth(false)
    }
  }, [apiClient, onAuthStatusChanged])

  useEffect(() => {
    void refreshAuthStatus()
  }, [refreshAuthStatus])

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
        webview.addEventListener('dom-ready', onDomReady, { once: true })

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
      if (mountedEl) {
        mountedEl.remove()
        mountedEl = null
      }
      webviewRef.current = null
      if (acquiredLease) {
        void browserBridge.release?.(acquiredLease)
        if (leaseRef.current === acquiredLease) leaseRef.current = null
      }
    }
  }, [browserBridge])

  // Navigate directly to batch page when user clicks a pushed batch link in Review tab
  useEffect(() => {
    if (!targetBatchId) return
    const batchUrl = `${normalizedOrigin}/batches/${encodeURIComponent(targetBatchId)}`
    navigateWebview(batchUrl)
  }, [targetBatchId, normalizedOrigin, navigateWebview])

  const stopPolling = useCallback(() => {
    if (pollTimerRef.current) {
      clearTimeout(pollTimerRef.current)
      pollTimerRef.current = null
    }
  }, [])

  useEffect(() => () => stopPolling(), [stopPolling])

  const startDeviceAuthFlow = useCallback(async () => {
    stopPolling()
    setDeviceModalOpen(true)
    setDeviceStatus('pending')
    setDeviceError(null)
    setApprovedUserName(null)

    try {
      const started = await apiClient.startZhiyuDeviceAuth()
      setDeviceSession(started)
      navigateWebview(started.verificationUri)

      let intervalMs = Math.max(2000, (started.interval || 3) * 1000)

      const pollOnce = async () => {
        try {
          const res = await apiClient.pollZhiyuDeviceAuth(started.deviceCode)
          if (res.status === 'approved') {
            setDeviceStatus('approved')
            if (res.authStatus) {
              setAuthStatus(res.authStatus)
              setApprovedUserName(res.authStatus.userName || res.authStatus.userId)
              onAuthStatusChanged?.(res.authStatus)
            }
            stopPolling()
            return
          }
          if (res.status === 'expired' || res.status === 'consumed') {
            setDeviceStatus('expired')
            stopPolling()
            return
          }
          if (res.status === 'denied') {
            setDeviceStatus('denied')
            stopPolling()
            return
          }
          if (res.status === 'slow_down') {
            intervalMs = Math.min(intervalMs + 2000, 10_000)
          }
          pollTimerRef.current = setTimeout(() => {
            void pollOnce()
          }, intervalMs)
        } catch (err) {
          setDeviceStatus('error')
          setDeviceError((err as Error).message || '轮询设备码授权状态失败')
          stopPolling()
        }
      }

      pollTimerRef.current = setTimeout(() => {
        void pollOnce()
      }, intervalMs)
    } catch (err) {
      setDeviceStatus('error')
      setDeviceError((err as Error).message || '发起知遇设备码授权失败')
    }
  }, [apiClient, navigateWebview, onAuthStatusChanged, stopPolling])

  const handleLogout = async () => {
    await apiClient.logoutZhiyu().catch(() => undefined)
    await refreshAuthStatus()
  }

  const handleReload = () => {
    if (webviewRef.current?.reload) {
      webviewRef.current.reload()
    }
  }

  const handleGoHome = () => {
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
            onClick={handleGoHome}
            title="返回知遇首页"
            className="inline-flex h-[22px] w-[22px] shrink-0 items-center justify-center rounded text-text-secondary hover:bg-bg-hover hover:text-text-primary"
          >
            <Home className="h-3.5 w-3.5" />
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

      <DeviceAuthModal
        open={deviceModalOpen}
        session={deviceSession}
        status={deviceStatus}
        errorMessage={deviceError}
        approvedUserName={approvedUserName}
        onRetry={() => void startDeviceAuthFlow()}
        onClose={() => {
          stopPolling()
          setDeviceModalOpen(false)
        }}
      />
    </div>
  )
}

import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import {
  CheckCircle2,
  ExternalLink,
  Home,
  KeyRound,
  LogOut,
  RefreshCw,
  ShieldCheck,
  X
} from 'lucide-react'
import {
  COMMISSION_BROWSER_PARTITION,
  type CommissionAuthFlowView,
  type CommissionStatusResponse
} from '../../shared/types.js'
import {
  attachBrowserTabUrlMemory,
  clearRememberedBrowserUrl,
  loadRememberedBrowserUrl,
  type BrowserTabUrlMemoryHandle
} from '../lib/browser-tab-url-memory.js'
import type { DesktopBrowserBridge, RecruitingApiClient } from '../types.js'

type CommissionDeviceFlowUiStatus =
  | 'idle'
  | 'pending'
  | 'approved'
  | 'expired'
  | 'forbidden_non_hr'
  | 'canceled'
  | 'error'

interface SharedCommissionAuthState {
  status: CommissionDeviceFlowUiStatus
  flow: CommissionAuthFlowView | null
  errorMessage: string | null
  latestStatus: CommissionStatusResponse | null
}

// Module-level poller so switching back to `@xs` or another tab NEVER drops an in-flight
// commission platform device-code authorization!
let sharedCommissionAuth: SharedCommissionAuthState = {
  status: 'idle',
  flow: null,
  errorMessage: null,
  latestStatus: null
}
let sharedPollTimer: ReturnType<typeof setTimeout> | null = null
let sharedPollEpoch = 0
const sharedCommissionAuthListeners = new Set<(next: SharedCommissionAuthState) => void>()

function emitSharedCommissionAuth(next: SharedCommissionAuthState): void {
  sharedCommissionAuth = next
  for (const listener of sharedCommissionAuthListeners) {
    listener(next)
  }
}

function stopSharedCommissionPolling(): void {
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

export interface CommissionPlatformTabProps {
  apiClient: RecruitingApiClient
  browserBridge?: DesktopBrowserBridge | null
  isActive?: boolean
  origin?: string
  initialStatus?: CommissionStatusResponse | null
  onStatusChanged?: (status: CommissionStatusResponse) => void
  headerAction?: ReactNode
}

const DEFAULT_COMMISSION_ORIGIN = 'https://commission.ciqtek.com'

export function CommissionPlatformTab({
  apiClient,
  browserBridge,
  isActive = true,
  origin = DEFAULT_COMMISSION_ORIGIN,
  initialStatus = null,
  onStatusChanged,
  headerAction
}: CommissionPlatformTabProps) {
  const normalizedOrigin = origin.replace(/\/+$/, '')
  const initialUrl =
    loadRememberedBrowserUrl('commission', { origin: normalizedOrigin }) ?? normalizedOrigin
  const [currentUrl, setCurrentUrl] = useState<string>(initialUrl)
  const [status, setStatus] = useState<CommissionStatusResponse | null>(
    sharedCommissionAuth.latestStatus ?? initialStatus
  )
  const [loadingStatus, setLoadingStatus] = useState(false)
  const [deviceState, setDeviceState] = useState<SharedCommissionAuthState>(sharedCommissionAuth)

  const webviewContainerRef = useRef<HTMLDivElement | null>(null)
  const webviewRef = useRef<WebviewElementLike | null>(null)
  const webviewReadyRef = useRef(false)
  const pendingUrlRef = useRef<string>(initialUrl)
  const leaseRef = useRef<string | null>(null)
  const wasActiveRef = useRef(isActive)
  const onStatusChangedRef = useRef(onStatusChanged)
  onStatusChangedRef.current = onStatusChanged
  const [webviewState, setWebviewState] = useState<'idle' | 'ready' | 'fallback' | 'error'>('idle')
  const [webviewError, setWebviewError] = useState<string | null>(null)

  useEffect(() => {
    const onChange = (next: SharedCommissionAuthState) => {
      setDeviceState(next)
      if (next.latestStatus) {
        setStatus(next.latestStatus)
        onStatusChangedRef.current?.(next.latestStatus)
      }
    }
    sharedCommissionAuthListeners.add(onChange)
    setDeviceState(sharedCommissionAuth)
    return () => {
      sharedCommissionAuthListeners.delete(onChange)
    }
  }, [])

  const refreshStatus = useCallback(
    async (verify = true, force = false) => {
      if (!apiClient.getCommissionStatus) return
      setLoadingStatus(true)
      try {
        const next = await apiClient.getCommissionStatus(
          verify,
          force ? { force: true } : undefined
        )
        setStatus(next)
        onStatusChangedRef.current?.(next)
      } catch {
        // Non-fatal in preview or offline mode
      } finally {
        setLoadingStatus(false)
      }
    },
    [apiClient]
  )

  useEffect(() => {
    void refreshStatus(true)
  }, [refreshStatus])

  useEffect(() => {
    const becameActive = !wasActiveRef.current && isActive
    wasActiveRef.current = isActive
    if (becameActive) {
      void refreshStatus(true)
    }
  }, [isActive, refreshStatus])

  const navigateWebview = useCallback((url: string) => {
    setCurrentUrl(url)
    pendingUrlRef.current = url
    if (webviewReadyRef.current && webviewRef.current?.loadURL) {
      void webviewRef.current.loadURL(url)
    }
  }, [])

  // Acquire isolated persistent partition (`persist:dsh-commission`) and mount Electron `<webview>`
  // via DSH `about:blank#<lease>` protocol (physically isolated from all recruiting partitions).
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
      .acquire(COMMISSION_BROWSER_PARTITION)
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
          channel: 'commission',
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
        setWebviewError((err as Error)?.message || '初始化销售提成中台独立持久化浏览器失败')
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

  const startDeviceAuthFlow = useCallback(async () => {
    if (!apiClient.startCommissionAuth || !apiClient.getCommissionStatus) return
    stopSharedCommissionPolling()
    const myEpoch = sharedPollEpoch
    emitSharedCommissionAuth({
      status: 'pending',
      flow: null,
      errorMessage: null,
      latestStatus: null
    })

    try {
      // Keep authorization strictly inside the embedded `persist:dsh-commission` webview
      // so HR reuses the logged-in OneID session without jumping to an external browser.
      const started = await apiClient.startCommissionAuth({ openBrowser: false })
      if (myEpoch !== sharedPollEpoch) return
      emitSharedCommissionAuth({
        status: 'pending',
        flow: started,
        errorMessage: null,
        latestStatus: null
      })
      if (started.approveUrl) {
        navigateWebview(started.approveUrl)
      }

      const pollOnce = async () => {
        if (myEpoch !== sharedPollEpoch) return
        try {
          const snap = await apiClient.getCommissionStatus!(false)
          if (myEpoch !== sharedPollEpoch) return
          const flow = snap.platform.activeAuthFlow
          if (!flow || flow.flowId !== started.flowId) {
            if (snap.platform.connected) {
              stopSharedCommissionPolling()
              const verified = await apiClient.getCommissionStatus!(true).catch(() => snap)
              if (myEpoch !== sharedPollEpoch) return
              emitSharedCommissionAuth({
                status: 'approved',
                flow: started,
                errorMessage: null,
                latestStatus: verified
              })
              return
            }
            sharedPollTimer = setTimeout(() => {
              void pollOnce()
            }, 1_800)
            return
          }

          if (flow.state === 'approved') {
            stopSharedCommissionPolling()
            const verified = await apiClient.getCommissionStatus!(true).catch(() => snap)
            if (myEpoch !== sharedPollEpoch) return
            emitSharedCommissionAuth({
              status: 'approved',
              flow,
              errorMessage: null,
              latestStatus: verified
            })
            return
          }

          if (
            flow.state === 'expired' ||
            flow.state === 'forbidden_non_hr' ||
            flow.state === 'canceled' ||
            flow.state === 'error'
          ) {
            stopSharedCommissionPolling()
            emitSharedCommissionAuth({
              status: flow.state,
              flow,
              errorMessage: flow.message || null,
              latestStatus: snap
            })
            return
          }

          sharedPollTimer = setTimeout(() => {
            void pollOnce()
          }, 1_800)
        } catch (err) {
          if (myEpoch !== sharedPollEpoch) return
          stopSharedCommissionPolling()
          emitSharedCommissionAuth({
            status: 'error',
            flow: started,
            errorMessage: (err as Error).message || '轮询销售提成中台授权状态失败',
            latestStatus: null
          })
        }
      }

      sharedPollTimer = setTimeout(() => {
        void pollOnce()
      }, 1_800)
    } catch (err) {
      if (myEpoch !== sharedPollEpoch) return
      emitSharedCommissionAuth({
        status: 'error',
        flow: null,
        errorMessage: (err as Error).message || '发起销售提成中台设备码授权失败',
        latestStatus: null
      })
    }
  }, [apiClient, navigateWebview])

  const cancelDeviceAuthFlow = useCallback(() => {
    stopSharedCommissionPolling()
    void apiClient.cancelCommissionAuth?.().catch(() => undefined)
    emitSharedCommissionAuth({
      status: 'idle',
      flow: null,
      errorMessage: null,
      latestStatus: null
    })
  }, [apiClient])

  const handleLogout = async () => {
    cancelDeviceAuthFlow()
    await apiClient.logoutCommissionPlatform?.().catch(() => undefined)
    await refreshStatus(true)
  }

  const handleReload = () => {
    if (webviewRef.current?.reload) {
      webviewRef.current.reload()
    }
  }

  const handleGoHome = () => {
    clearRememberedBrowserUrl('commission')
    navigateWebview(normalizedOrigin)
  }

  const platform = status?.platform ?? null
  const deptText =
    platform?.departments && platform.departments.length > 0
      ? platform.departments.join('/')
      : null

  return (
    <div className="flex h-full min-h-0 flex-col bg-bg-canvas">
      {/* Compact 34px Isolated Commission Platform Bar */}
      <div
        data-window-drag="true"
        className="flex h-[34px] shrink-0 items-center justify-between gap-2 border-b border-border-default bg-bg-subtle px-2.5 text-[11.5px]"
      >
        <div className="flex min-w-0 items-center gap-1.5">
          <button
            type="button"
            data-testid="commission-home-btn"
            onClick={handleGoHome}
            title="返回销售提成中台默认首页并重置记忆页面"
            className="inline-flex h-[24px] shrink-0 items-center gap-1 rounded-md border border-border-default bg-bg-canvas px-2 text-[11px] font-medium whitespace-nowrap text-text-secondary hover:bg-bg-hover hover:text-text-primary"
          >
            <Home className="h-3 w-3" />
            <span>回首页</span>
          </button>
          <button
            type="button"
            onClick={handleReload}
            title="刷新销售提成中台页面"
            className="inline-flex h-[22px] w-[22px] shrink-0 items-center justify-center rounded text-text-secondary hover:bg-bg-hover hover:text-text-primary"
          >
            <RefreshCw className="h-3 w-3" />
          </button>
          <span
            className="inline-flex h-[18px] w-[18px] shrink-0 items-center justify-center rounded text-[10px] font-bold"
            style={{
              background: 'rgba(16, 185, 129, 0.16)',
              color: '#10b981',
              border: '1px solid rgba(16, 185, 129, 0.42)'
            }}
          >
            提
          </span>
          <span className="truncate font-medium text-text-primary">提成中台</span>
          <span className="font-mono hidden rounded bg-bg-inset px-1.5 py-0.5 text-[10px] text-text-muted md:inline">
            {COMMISSION_BROWSER_PARTITION}
          </span>
          {platform?.connected ? (
            <span
              data-testid="commission-auth-badge"
              className={`inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10.5px] font-medium whitespace-nowrap ${
                platform.tone === 'amber'
                  ? 'bg-status-warning-bg text-status-warning'
                  : 'bg-status-success-bg text-status-success'
              }`}
              title={platform.message}
            >
              <CheckCircle2 className="h-3 w-3" />
              <span>{platform.ownerName || '已授权'}</span>
              {deptText ? (
                <span className="hidden opacity-85 xl:inline">· {deptText}</span>
              ) : null}
              {platform.daysRemaining !== null ? (
                <span className="hidden opacity-85 lg:inline">· 剩 {platform.daysRemaining} 天</span>
              ) : platform.remoteVerified ? (
                <span className="hidden opacity-85 lg:inline">· 长期有效</span>
              ) : null}
            </span>
          ) : status?.keychainGuard?.blocked || platform?.state === 'error' ? (
            <button
              type="button"
              data-testid="commission-auth-badge"
              onClick={() => void refreshStatus(true, true)}
              disabled={loadingStatus}
              className="inline-flex items-center gap-1 rounded bg-status-warning-bg px-1.5 py-0.5 text-[10.5px] font-medium whitespace-nowrap text-status-warning hover:opacity-90 disabled:opacity-60"
              title={
                platform?.message ??
                '系统钥匙串未解锁或已拒绝读取，点击重新检测'
              }
            >
              <ShieldCheck className="h-3 w-3" />
              <span>
                {loadingStatus
                  ? '重试中…'
                  : status?.keychainGuard?.blocked
                    ? '钥匙串待解锁 · 点刷新'
                    : '凭据检测异常 · 点刷新'}
              </span>
            </button>
          ) : (
            <span
              data-testid="commission-auth-badge"
              className="inline-flex items-center gap-1 rounded bg-status-warning-bg px-1.5 py-0.5 text-[10.5px] font-medium whitespace-nowrap text-status-warning"
              title={platform?.message ?? '检测销售提成中台 Agent 凭据状态中'}
            >
              <ShieldCheck className="h-3 w-3" />
              <span>
                {loadingStatus && !platform
                  ? '检测授权中…'
                  : platform?.state === 'expired'
                    ? '凭据已过期'
                    : platform?.state === 'forbidden_non_hr'
                      ? '无 HR 权限'
                      : '待设备码授权'}
              </span>
            </span>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          {apiClient.startCommissionAuth ? (
            <button
              type="button"
              data-testid="commission-device-auth-btn"
              onClick={() => void startDeviceAuthFlow()}
              disabled={deviceState.status === 'pending'}
              className="inline-flex h-[24px] items-center gap-1 rounded-md px-2 text-[11px] font-medium whitespace-nowrap text-white disabled:opacity-60"
              style={{ background: '#10b981' }}
            >
              <KeyRound className="h-3 w-3" />
              <span>
                {deviceState.status === 'pending'
                  ? '等待确认…'
                  : platform?.connected
                    ? '重新授权'
                    : '设备码授权'}
              </span>
            </button>
          ) : null}
          <a
            href={currentUrl || normalizedOrigin}
            target="_blank"
            rel="noreferrer"
            data-testid="commission-open-external-link"
            title="在系统默认浏览器打开销售提成中台"
            className="inline-flex h-[24px] items-center gap-1 rounded-md border border-border-default bg-bg-canvas px-2 text-[11px] font-medium whitespace-nowrap text-text-secondary no-underline hover:bg-bg-hover hover:text-text-primary"
          >
            <ExternalLink className="h-3 w-3" />
            <span className="hidden sm:inline">浏览器打开</span>
          </a>
          {platform?.connected && apiClient.logoutCommissionPlatform ? (
            <button
              type="button"
              onClick={() => void handleLogout()}
              title="注销本机钥匙串中的销售提成中台 Agent 凭据"
              className="inline-flex h-[24px] w-[24px] items-center justify-center rounded border border-border-default bg-bg-canvas text-text-secondary hover:bg-bg-hover hover:text-status-danger"
            >
              <LogOut className="h-3 w-3" />
            </button>
          ) : null}
          {headerAction}
        </div>
      </div>

      {/* Non-Blocking Inline Device Authorization Bar (NEVER covers the webview「确认绑定此设备」button!) */}
      {deviceState.status !== 'idle' && (
        <div
          data-testid="commission-inline-device-auth-bar"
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
                <KeyRound className="h-3.5 w-3.5 shrink-0" style={{ color: '#10b981' }} />
                <span className="font-medium">
                  设备码授权中 — 请在下方提成中台直接点击「确认绑定此设备」（切页也会自动保持轮询）
                </span>
                {deviceState.flow?.code ? (
                  <code className="font-mono rounded border border-border-default bg-bg-canvas px-2 py-0.5 text-[12.5px] font-bold tracking-[0.12em] select-text">
                    {deviceState.flow.code}
                  </code>
                ) : null}
              </div>
              <div className="flex items-center gap-1.5">
                {deviceState.flow?.approveUrl ? (
                  <button
                    type="button"
                    onClick={() => navigateWebview(deviceState.flow!.approveUrl)}
                    className="inline-flex h-[24px] items-center gap-1 rounded border border-border-default bg-bg-canvas px-2 text-[11px] text-text-primary hover:bg-bg-hover"
                  >
                    <ExternalLink className="h-3 w-3" />
                    <span>重新打开授权页</span>
                  </button>
                ) : null}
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
                  销售提成中台授权成功（
                  {deviceState.latestStatus?.platform.ownerName ||
                    deviceState.flow?.owner ||
                    'HR 账号'}
                  ），90 天凭据已安全写入本机系统钥匙串，@xs 与左下角状态灯已自动同步变绿！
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
            deviceState.status === 'forbidden_non_hr' ||
            deviceState.status === 'canceled' ||
            deviceState.status === 'error') && (
            <>
              <div className="font-medium">
                {deviceState.errorMessage ||
                  (deviceState.status === 'expired'
                    ? '设备确认码已过期（5 分钟有效），请重新发起授权。'
                    : deviceState.status === 'forbidden_non_hr'
                      ? '当前账号未开通销售提成中台 HR 权限，请联系管理员开通。'
                      : deviceState.status === 'canceled'
                        ? '已取消本次中台设备授权。'
                        : '销售提成中台设备授权失败，请重试。')}
              </div>
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => void startDeviceAuthFlow()}
                  className="inline-flex h-[24px] items-center gap-1 rounded px-2.5 text-[11px] font-medium text-white"
                  style={{ background: '#10b981' }}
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

      {/* Isolated Persistent Webview Container (`persist:dsh-commission`) */}
      <div className="relative min-h-0 flex-1 overflow-hidden bg-bg-canvas">
        <div
          ref={webviewContainerRef}
          className={`h-full w-full ${webviewState === 'fallback' || webviewState === 'error' ? 'hidden' : 'block'}`}
        />
        {(webviewState === 'fallback' || webviewState === 'error') && (
          <div className="flex h-full flex-col items-center justify-center p-6 text-center">
            <div className="max-w-md space-y-2.5 rounded-lg border border-border-default bg-bg-subtle p-5">
              <div className="text-[13.5px] font-semibold text-text-primary">
                销售提成中台独立持久化浏览器（{COMMISSION_BROWSER_PARTITION}）
              </div>
              {webviewError && (
                <div className="rounded border border-status-danger-border bg-status-danger-bg px-2.5 py-1.5 text-[11.5px] text-status-danger">
                  {webviewError}
                </div>
              )}
              <p className="text-[12px] leading-relaxed text-text-secondary">
                在二开版 DeepSeek Harness Desktop 中此处直接挂载独立隔离的 Electron{' '}
                <code className="font-mono text-[11px]">&lt;webview&gt;</code> 访问{' '}
                <span className="font-mono">{currentUrl}</span>，完整支持 OneID
                登录保活与页内核算表导出，与招聘 6 大分区彻底物理隔离。
              </p>
              <div className="text-[11px] text-text-muted">
                登录中台后可点击右上角「设备码授权」，直接在中台内确认绑定本机 90 天 HR 凭据。
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  )
}

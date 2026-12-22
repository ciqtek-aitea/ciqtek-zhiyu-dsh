import { useCallback, useEffect, useState, type CSSProperties } from 'react'
import { ShieldCheck } from 'lucide-react'
import type {
  BeisenDualStatusResponse,
  BeisenOpenApiProxyHealthState
} from '../../shared/types.js'
import { parseBeisenStatusSsePayload, type RecruitingApiClient } from '../types.js'

export interface BeisenConnectionsPanelProps {
  apiClient: RecruitingApiClient
  initialStatus?: BeisenDualStatusResponse | null
  onStatusChange?: (status: BeisenDualStatusResponse) => void
  onOpenBeisenLogin?: () => void
}

type PillTone = 'green' | 'amber' | 'red' | 'blue'

function toneColor(tone: PillTone): string {
  if (tone === 'green') return '#10b981'
  if (tone === 'amber') return '#f59e0b'
  if (tone === 'blue') return '#3b82f6'
  return '#ef4444'
}

function toneBg(tone: PillTone): string {
  if (tone === 'green') return 'rgba(16, 185, 129, 0.14)'
  if (tone === 'amber') return 'rgba(245, 158, 11, 0.15)'
  if (tone === 'blue') return 'rgba(59, 130, 246, 0.15)'
  return 'rgba(239, 68, 68, 0.14)'
}

function formatDateTimeShort(iso: string | null | undefined): string {
  if (!iso) return '尚未记录'
  const parsed = Date.parse(iso)
  if (!Number.isFinite(parsed)) return iso
  const d = new Date(parsed)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}

const cardStyle: CSSProperties = {
  borderRadius: 12,
  border: '1px solid var(--dshb-border1, rgba(255, 255, 255, 0.1))',
  background: 'var(--dshb-card, rgba(255, 255, 255, 0.03))',
  padding: '14px 16px',
  display: 'flex',
  flexDirection: 'column',
  gap: 10
}

const primaryBtnStyle: CSSProperties = {
  padding: '6px 12px',
  borderRadius: 8,
  border: '1px solid rgba(16, 185, 129, 0.45)',
  background: 'rgba(16, 185, 129, 0.16)',
  color: '#10b981',
  fontSize: 12,
  fontWeight: 600,
  cursor: 'pointer',
  whiteSpace: 'nowrap'
}

const secondaryBtnStyle: CSSProperties = {
  padding: '6px 11px',
  borderRadius: 8,
  border: '1px solid var(--dshb-border1, rgba(255, 255, 255, 0.14))',
  background: 'transparent',
  color: 'var(--dshb-text, inherit)',
  fontSize: 12,
  fontWeight: 500,
  cursor: 'pointer',
  whiteSpace: 'nowrap'
}

function StatusPill({ tone, label }: { tone: PillTone; label: string }) {
  return (
    <span
      data-beisen-pill-tone={tone}
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        gap: 6,
        padding: '2px 9px',
        borderRadius: 999,
        fontSize: 11.5,
        fontWeight: 600,
        color: toneColor(tone),
        background: toneBg(tone),
        whiteSpace: 'nowrap'
      }}
    >
      <span
        style={{
          width: 7,
          height: 7,
          borderRadius: '50%',
          background: toneColor(tone),
          display: 'inline-block',
          flex: 'none'
        }}
      />
      {label}
    </span>
  )
}

const PROXY_ONLY_HEALTH_STATES = new Set<string>([
  'auth_required',
  'permission_denied',
  'connector_disabled',
  'upstream_401',
  'upstream_403_ip_or_perm',
  'unreachable'
])

function resolveProxyHealthState(status: BeisenDualStatusResponse): BeisenOpenApiProxyHealthState {
  const detailState = status.openApiHealthDetail?.state
  if (
    detailState === 'healthy' ||
    detailState === 'auth_required' ||
    detailState === 'permission_denied' ||
    detailState === 'connector_disabled' ||
    detailState === 'upstream_401' ||
    detailState === 'upstream_403_ip_or_perm' ||
    detailState === 'unreachable' ||
    detailState === 'unknown' ||
    detailState === 'error'
  ) {
    return detailState
  }
  const errCode = status.openApiHealthDetail?.code ?? status.openApiLastErrorCode ?? ''
  if (errCode === 'BEISEN_PROXY_AUTH_REQUIRED') return 'auth_required'
  if (errCode === 'BEISEN_PROXY_ACCESS_DENIED') return 'permission_denied'
  if (errCode === 'BEISEN_PROXY_UNAVAILABLE') return 'connector_disabled'
  if (errCode === 'BEISEN_TOKEN_REJECTED') return 'upstream_401'
  if (
    errCode === 'CHECK_TRUSTED_IP' ||
    errCode === 'CHECK_INTERFACE_AUTHORIZATION' ||
    status.openApiHealth === 'ip_blocked'
  ) {
    return 'upstream_403_ip_or_perm'
  }
  if (errCode === 'BEISEN_PROXY_UNREACHABLE') return 'unreachable'
  if (status.openApiHealth === 'healthy' && status.configured) return 'healthy'
  if (status.openApiHealth === 'unknown') return 'unknown'
  if (status.openApiHealth === 'auth_failed') return 'upstream_401'
  if (status.openApiHealth === 'error') return 'error'
  return status.configured ? 'healthy' : 'auth_required'
}

interface OpenApiCardPresentation {
  isProxy: boolean
  tone: PillTone
  label: string
  infoSummary: string | null
  alertSummary: string | null
  alertColor: string
}

function resolveOpenApiCardPresentation(
  status: BeisenDualStatusResponse | null,
  loading: boolean
): OpenApiCardPresentation {
  if (!status) {
    return {
      isProxy: false,
      tone: 'red',
      label: loading ? '检测中…' : '未配置',
      infoSummary: null,
      alertSummary: null,
      alertColor: '#ef4444'
    }
  }

  const detailState = status.openApiHealthDetail?.state
  const isProxy =
    status.transportMode === 'proxy' ||
    (typeof detailState === 'string' && PROXY_ONLY_HEALTH_STATES.has(detailState))

  if (isProxy) {
    const proxyState = resolveProxyHealthState(status)
    const userName = status.proxyUserName?.trim() || null
    switch (proxyState) {
      case 'healthy':
        if (!status.registryReady) {
          return {
            isProxy: true,
            tone: 'amber',
            label: '注册表未就绪',
            infoSummary: null,
            alertSummary: '缺少本地北森注册表资产文件，请联系管理员检查插件完整性。',
            alertColor: '#f59e0b'
          }
        }
        return {
          isProxy: true,
          tone: 'green',
          label: '已连接 · 云端托管',
          infoSummary: userName
            ? `已通过知遇云端安全托管访问北森，本机无需保存密钥；操作人：${userName}`
            : '已通过知遇云端安全托管访问北森，本机无需保存密钥',
          alertSummary: null,
          alertColor: '#10b981'
        }
      case 'auth_required':
        return {
          isProxy: true,
          tone: 'amber',
          label: '待知遇授权',
          infoSummary: null,
          alertSummary:
            '尚未完成知遇登录授权或授权已过期，请先在「知遇」页完成设备授权后再使用北森官方接口',
          alertColor: '#f59e0b'
        }
      case 'permission_denied':
        return {
          isProxy: true,
          tone: 'red',
          label: '未开通代理权限',
          infoSummary: null,
          alertSummary: '当前账号暂未开通北森云端托管权限，请联系管理员在知遇开通',
          alertColor: '#ef4444'
        }
      case 'connector_disabled':
        return {
          isProxy: true,
          tone: 'red',
          label: '未启用托管服务',
          infoSummary: null,
          // Strictly zero CIQTEK domain / IP / connector detail leakage
          alertSummary: '当前服务暂未开通北森 OpenAPI 云端托管能力',
          alertColor: '#ef4444'
        }
      case 'upstream_401':
        return {
          isProxy: true,
          tone: 'red',
          label: '云端凭据异常 (401)',
          infoSummary: null,
          alertSummary:
            '服务端北森连接器凭据已失效或未通过认证，请联系管理员检查知遇后台北森连接器',
          alertColor: '#ef4444'
        }
      case 'upstream_403_ip_or_perm':
        return {
          isProxy: true,
          tone: 'amber',
          label: '北森接口受限 (403)',
          infoSummary: null,
          alertSummary:
            '北森开放平台拒绝本次接口访问（接口未授权或出口 IP 受限），请联系管理员核查连接器权限',
          alertColor: '#f59e0b'
        }
      case 'unreachable':
        return {
          isProxy: true,
          tone: 'red',
          label: '知遇连接中断',
          infoSummary: null,
          alertSummary:
            status.openApiHealthDetail?.message?.trim() ||
            status.openApiLastErrorSummary?.trim() ||
            '暂时无法连接知遇服务端，请检查网络后重试',
          alertColor: '#ef4444'
        }
      case 'unknown':
        return {
          isProxy: true,
          tone: 'amber',
          label: '云端托管 · 待验证',
          infoSummary: '知遇云端托管代理状态尚未验证，点击刷新状态完成校验',
          alertSummary: null,
          alertColor: '#f59e0b'
        }
      default:
        return {
          isProxy: true,
          tone: 'amber',
          label: '云端代理异常',
          infoSummary: null,
          alertSummary:
            status.openApiHealthDetail?.message?.trim() ||
            status.openApiLastErrorSummary?.trim() ||
            '知遇云端代理最近一次请求异常，请稍后重试',
          alertColor: '#f59e0b'
        }
    }
  }

  // Direct mode (legacy rollback): preserves 100% of Item #576 presentation
  const tone: PillTone = !status.configured
    ? 'red'
    : status.openApiHealth === 'auth_failed' || status.openApiHealth === 'ip_blocked'
      ? 'red'
      : status.openApiHealth === 'error' || status.openApiHealth === 'unknown'
        ? 'amber'
        : status.registryReady
          ? 'green'
          : 'amber'

  const label = !status.configured
    ? '未配置'
    : status.openApiHealth === 'auth_failed'
      ? status.openApiLastErrorCode === 'BEISEN_OPENAPI_FORBIDDEN'
        ? '权限不足 (403)'
        : '鉴权失败 (401)'
      : status.openApiHealth === 'ip_blocked'
        ? 'IP 受限 (403)'
        : status.openApiHealth === 'error'
          ? '调用异常'
          : !status.registryReady
            ? '注册表未就绪'
            : status.openApiHealth === 'unknown'
              ? '已配置 · 待验证'
              : '已连接'

  const alertSummary =
    status.configured &&
    (status.openApiHealth === 'auth_failed' ||
      status.openApiHealth === 'ip_blocked' ||
      status.openApiHealth === 'error')
      ? status.openApiLastErrorSummary?.trim() ||
        (status.openApiHealth === 'auth_failed'
          ? status.openApiLastErrorCode === 'BEISEN_OPENAPI_FORBIDDEN'
            ? '北森 OpenAPI 接口权限不足（403），请核对北森开放平台接口授权。'
            : '北森 OpenAPI 鉴权失败（401），请核对本机 beisen-openapi.env 凭据。'
          : status.openApiHealth === 'ip_blocked'
            ? '当前网络出口 IP 不在北森受信白名单（403），请联系 IT 放行出口 IP 或切换公司网络。'
            : '北森 OpenAPI 最近一次调用异常，请稍后重试。')
      : null

  return {
    isProxy: false,
    tone,
    label,
    infoSummary: null,
    alertSummary,
    alertColor: status.openApiHealth === 'error' ? '#f59e0b' : '#ef4444'
  }
}

export function BeisenConnectionsPanel({
  apiClient,
  initialStatus = null,
  onStatusChange,
  onOpenBeisenLogin
}: BeisenConnectionsPanelProps) {
  const [status, setStatus] = useState<BeisenDualStatusResponse | null>(initialStatus)
  const [loading, setLoading] = useState<boolean>(!initialStatus)
  const [busyAction, setBusyAction] = useState<string | null>(null)
  const [notice, setNotice] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null)

  const refresh = useCallback(
    async (verify = false) => {
      if (!apiClient.getBeisenStatus) {
        setLoading(false)
        return
      }
      try {
        const next = await apiClient.getBeisenStatus(verify)
        setStatus(next)
        onStatusChange?.(next)
      } catch (err) {
        setNotice({
          kind: 'err',
          text: err instanceof Error ? err.message : String(err)
        })
      } finally {
        setLoading(false)
      }
    },
    [apiClient, onStatusChange]
  )

  useEffect(() => {
    void refresh(false)
  }, [refresh])

  // Subscribe to SSE `event: beisen_status` so cards stay synchronized with background protocol checks
  useEffect(() => {
    const eventsUrl = apiClient.getChannelEventsUrl?.()
    if (!eventsUrl || typeof EventSource === 'undefined') return

    let closed = false
    const es = new EventSource(eventsUrl)
    const onBeisenStatus = (event: MessageEvent) => {
      if (closed) return
      const payload = parseBeisenStatusSsePayload(String(event.data || '{}'))
      if (!payload) return
      setStatus((prev) => {
        if (!prev) return prev
        const next: BeisenDualStatusResponse = {
          ...prev,
          configured: payload.openApiConfigured,
          ...(payload.transportMode !== undefined ? { transportMode: payload.transportMode } : {}),
          ...(payload.openApiHealth !== undefined ? { openApiHealth: payload.openApiHealth } : {}),
          ...(payload.openApiHealthDetail !== undefined
            ? { openApiHealthDetail: payload.openApiHealthDetail }
            : {}),
          ...(payload.proxyUserName !== undefined ? { proxyUserName: payload.proxyUserName } : {}),
          ...(payload.openApiLastErrorCode !== undefined
            ? { openApiLastErrorCode: payload.openApiLastErrorCode }
            : {}),
          ...(payload.openApiLastErrorSummary !== undefined
            ? { openApiLastErrorSummary: payload.openApiLastErrorSummary }
            : {}),
          ...(payload.openApiLastCheckedAt !== undefined
            ? { openApiLastCheckedAt: payload.openApiLastCheckedAt }
            : {}),
          personalWeb: payload.personalWeb
        }
        onStatusChange?.(next)
        return next
      })
    }
    es.addEventListener('beisen_status', onBeisenStatus as EventListener)
    return () => {
      closed = true
      es.removeEventListener('beisen_status', onBeisenStatus as EventListener)
      es.close()
    }
  }, [apiClient, onStatusChange])

  const runAction = async (key: string, fn: () => Promise<void>) => {
    if (busyAction) return
    setBusyAction(key)
    setNotice(null)
    try {
      await fn()
    } catch (err) {
      setNotice({
        kind: 'err',
        text: err instanceof Error ? err.message : String(err)
      })
    } finally {
      setBusyAction(null)
    }
  }

  const openApiCard = resolveOpenApiCardPresentation(status, loading)
  const openApiTone = openApiCard.tone
  const openApiLabel = openApiCard.label
  const openApiAlertSummary = openApiCard.alertSummary
  const openApiInfoSummary = openApiCard.infoSummary
  const openApiCheckedAt =
    status?.openApiHealthDetail?.checkedAt ?? status?.openApiLastCheckedAt ?? null

  const pw = status?.personalWeb ?? null
  const personalWebTone: PillTone = !pw
    ? 'red'
    : pw.busy
      ? 'blue'
      : pw.state === 'online' && pw.verified
        ? 'green'
        : pw.state === 'quark_drift'
          ? 'amber'
          : 'red'

  const personalWebLabel = !pw
    ? loading
      ? '检测中…'
      : '未登录'
    : pw.busy
      ? '协议执行中'
      : pw.state === 'online' && pw.verified
        ? '已验明在线'
        : pw.state === 'quark_drift'
          ? '签名策略漂移'
          : pw.state === 'expired'
            ? '登录已过期'
            : pw.state === 'online' && !pw.verified
              ? '待在线验明'
              : '未登录'

  const operatorDisplay =
    pw?.operatorName?.trim() ||
    (pw?.operatorUserId ? `操作人 #${pw.operatorUserId}` : null)

  const handleVerifySession = async () => {
    if (apiClient.verifyBeisenWebSession) {
      const res = await apiClient.verifyBeisenWebSession()
      if (status) {
        const next: BeisenDualStatusResponse = {
          ...status,
          personalWeb: res.personalWeb
        }
        setStatus(next)
        onStatusChange?.(next)
      } else {
        await refresh(false)
      }
      if (res.personalWeb.state === 'online' && res.personalWeb.verified) {
        const who =
          res.personalWeb.operatorName?.trim() ||
          (res.personalWeb.operatorUserId ? `UID #${res.personalWeb.operatorUserId}` : '当前账号')
        setNotice({
          kind: 'ok',
          text: `实时校验通过：个人北森会话在线（${who}），业务筛选通道就绪。`
        })
      } else {
        setNotice({
          kind: 'err',
          text:
            res.personalWeb.remediation ||
            '北森个人会话未通过实时校验，请点击「前往北森登录/重登」完成登录后重试。'
        })
      }
      return
    }
    await refresh(true)
  }

  return (
    <div
      data-beisen-panel-root="true"
      style={{
        display: 'flex',
        flexDirection: 'column',
        gap: 14,
        marginBottom: 4
      }}
    >
      {/* Header Bar */}
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 12,
          flexWrap: 'wrap'
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <span
            style={{
              fontSize: 13.5,
              fontWeight: 700,
              color: 'var(--dshb-text, inherit)'
            }}
          >
            北森双引擎连接状态
          </span>
          <span
            style={{
              fontSize: 11,
              padding: '2px 8px',
              borderRadius: 999,
              background: 'rgba(16, 185, 129, 0.12)',
              color: '#10b981',
              fontWeight: 600
            }}
          >
            OpenAPI + 个人登录分区
          </span>
        </div>
        <button
          type="button"
          style={secondaryBtnStyle}
          disabled={Boolean(busyAction)}
          onClick={() => void runAction('refresh', () => refresh(openApiCard.isProxy))}
          data-beisen-refresh="true"
        >
          {loading || busyAction === 'refresh' ? '刷新中…' : '刷新状态'}
        </button>
      </div>

      {notice ? (
        <div
          data-beisen-panel-notice="true"
          style={{
            padding: '9px 12px',
            borderRadius: 9,
            fontSize: 12,
            lineHeight: 1.5,
            background:
              notice.kind === 'ok' ? 'rgba(16, 185, 129, 0.12)' : 'rgba(239, 68, 68, 0.12)',
            border:
              notice.kind === 'ok'
                ? '1px solid rgba(16, 185, 129, 0.35)'
                : '1px solid rgba(239, 68, 68, 0.35)',
            color: notice.kind === 'ok' ? '#10b981' : '#ef4444'
          }}
        >
          {notice.text}
        </div>
      ) : null}

      {/* Dual-Engine Cards Grid */}
      <div
        style={{
          display: 'grid',
          gridTemplateColumns: 'repeat(auto-fit, minmax(310px, 1fr))',
          gap: 12
        }}
      >
        {/* Card 1: Beisen Official OpenAPI */}
        <div
          style={cardStyle}
          data-beisen-openapi-card="true"
          data-beisen-openapi-mode={openApiCard.isProxy ? 'proxy' : 'direct'}
        >
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 8
            }}
          >
            <span style={{ fontWeight: 600, fontSize: 13 }}>北森官方 OpenAPI</span>
            <StatusPill tone={openApiTone} label={openApiLabel} />
          </div>

          <div style={{ fontSize: 12, color: 'var(--dshb-muted, #8a909b)', lineHeight: 1.55 }}>
            <div>
              接口主机：
              <code style={{ fontSize: 11.5 }}>{status?.baseUrl ?? 'https://openapi.italent.cn'}</code>
            </div>
            <div style={{ marginTop: 3 }}>
              注册表状态：
              {status
                ? status.registryReady
                  ? `已就绪（${status.endpointCount} 个接口，HITL 保护 ${status.hitlProtectedActions.length} 项）`
                  : '未就绪（缺少注册表资产文件）'
                : '正在检测配置…'}
            </div>
            <div style={{ marginTop: 3 }}>
              覆盖范围：候选人/申请只读查询、面试官日历、固定时段约面（HITL-2 确认）与面试评价回读。
            </div>
            {openApiCheckedAt ? (
              <div style={{ marginTop: 3 }}>
                最近校验时间：{formatDateTimeShort(openApiCheckedAt)}
              </div>
            ) : null}
            {openApiInfoSummary ? (
              <div
                data-beisen-openapi-info="true"
                style={{
                  marginTop: 5,
                  color: openApiTone === 'green' ? '#10b981' : 'var(--dshb-muted, #8a909b)',
                  fontWeight: 500
                }}
              >
                {openApiInfoSummary}
              </div>
            ) : null}
            {openApiAlertSummary ? (
              <div
                data-beisen-openapi-error="true"
                style={{
                  marginTop: 5,
                  color: openApiCard.alertColor,
                  fontWeight: 500
                }}
              >
                {openApiAlertSummary}
              </div>
            ) : null}
          </div>

          {/* Green Shield Badge: Hard-Blocked Offer Writes */}
          <div
            data-beisen-offer-hard-blocked-badge="true"
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: 6,
              padding: '6px 10px',
              borderRadius: 8,
              background: 'rgba(16, 185, 129, 0.12)',
              border: '1px solid rgba(16, 185, 129, 0.35)',
              color: '#10b981',
              fontSize: 11.5,
              fontWeight: 600,
              marginTop: 'auto'
            }}
          >
            <ShieldCheck style={{ width: 15, height: 15, flex: 'none' }} />
            <span>Offer 写入已代码级硬封禁（仅只读追踪）</span>
          </div>
        </div>

        {/* Card 2: Beisen Personal Web Session (Business Screening Private Engine) */}
        <div style={cardStyle} data-beisen-personal-web-card="true">
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 8
            }}
          >
            <span style={{ fontWeight: 600, fontSize: 13 }}>
              北森个人登录态（业务筛选私有通道）
            </span>
            <StatusPill tone={personalWebTone} label={personalWebLabel} />
          </div>

          <div style={{ fontSize: 12, color: 'var(--dshb-muted, #8a909b)', lineHeight: 1.55 }}>
            <div>
              已验明操作人：
              <strong style={{ color: 'var(--dshb-text, inherit)' }}>
                {operatorDisplay ?? '尚未验明（请前往北森分区登录）'}
              </strong>
              {pw?.tenantId ? ` · 租户 ${pw.tenantId}` : ''}
            </div>
            <div style={{ marginTop: 3 }}>
              最近验明时间：{formatDateTimeShort(pw?.lastVerifiedAt)}
            </div>
            <div style={{ marginTop: 3 }}>
              最近同步时间：{formatDateTimeShort(pw?.lastSyncedAt)}
            </div>
            {pw?.remediation ? (
              <div
                data-beisen-personal-remediation="true"
                style={{
                  marginTop: 5,
                  color: pw.state === 'quark_drift' ? '#f59e0b' : '#ef4444'
                }}
              >
                {pw.remediation}
              </div>
            ) : null}
          </div>

          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 'auto' }}>
            <button
              type="button"
              style={primaryBtnStyle}
              disabled={Boolean(busyAction) || Boolean(pw?.busy)}
              onClick={() => onOpenBeisenLogin?.()}
              data-beisen-open-login="true"
            >
              前往北森登录/重登
            </button>
            <button
              type="button"
              style={secondaryBtnStyle}
              disabled={Boolean(busyAction) || Boolean(pw?.busy)}
              onClick={() => void runAction('verify-web', handleVerifySession)}
              data-beisen-verify-session="true"
            >
              {busyAction === 'verify-web' ? '实时校验中…' : '立即校验会话'}
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}

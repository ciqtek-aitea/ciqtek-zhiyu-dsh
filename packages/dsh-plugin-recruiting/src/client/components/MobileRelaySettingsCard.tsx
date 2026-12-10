import { useCallback, useEffect, useRef, useState, type CSSProperties } from 'react'
import type { MobileRelayPairResponse, MobileRelayStatusView } from '../../shared/types.js'
import type { RecruitingApiClient } from '../types.js'

export interface MobileRelaySettingsCardProps {
  apiClient: RecruitingApiClient
  initialStatus?: MobileRelayStatusView | null
}

const THEME = {
  cardBg: 'var(--dshb-card, var(--dsw-alias-bg-layer-1, var(--bg-subtle, #f8f9fb)))',
  surfaceBg: 'var(--dshb-surface, var(--dsw-alias-bg-base, var(--bg-elevated, #ffffff)))',
  surfaceInsetBg: 'var(--dshb-surface-inset, var(--dsw-alias-bg-layer-2, var(--bg-inset, #f1f3f6)))',
  border: 'var(--dshb-border, var(--dsw-alias-border-l2, var(--border-default, rgba(127, 127, 127, 0.25))))',
  borderSubtle: 'var(--dshb-border-subtle, var(--dsw-alias-border-l1, var(--border-subtle, rgba(127, 127, 127, 0.16))))',
  text: 'var(--dshb-text, var(--dsw-alias-label-primary, var(--text-primary, #111318)))',
  textMuted: 'var(--dshb-text-muted, var(--dsw-alias-label-secondary, var(--text-secondary, #4e5564)))',
  textFaint: 'var(--dshb-text-faint, var(--dsw-alias-label-tertiary, var(--dsw-alias-label-secondary, var(--text-muted, #64748b))))',
  brand: 'var(--dshb-accent, var(--dsw-alias-brand-primary, var(--accent-ai, #3b5bdb)))',
  brandFg: 'var(--dshb-accent-fg, var(--dsw-alias-label-primary-foreground, #ffffff))',
  success: 'var(--dshb-success, var(--dsw-alias-state-success-primary, var(--status-success, #15803d)))',
  warning: 'var(--dshb-warning, var(--dsw-alias-state-warn-primary, var(--status-warning, #b45309)))',
  danger: 'var(--dshb-danger, var(--dsw-alias-state-error-primary, var(--status-danger, #c81e1e)))',
  neutral: 'var(--dshb-neutral, var(--dsw-alias-label-secondary, var(--status-neutral, #5f6675)))'
} as const

function tint(color: string, pct: number): string {
  return `color-mix(in srgb, ${color} ${pct}%, transparent)`
}

function formatDeviceTime(ts: number | null | undefined): string {
  if (!ts || !Number.isFinite(ts)) return ''
  try {
    const d = new Date(ts)
    const mm = String(d.getMonth() + 1).padStart(2, '0')
    const dd = String(d.getDate()).padStart(2, '0')
    const hh = String(d.getHours()).padStart(2, '0')
    const mi = String(d.getMinutes()).padStart(2, '0')
    return `${mm}-${dd} ${hh}:${mi}`
  } catch {
    return ''
  }
}

function formatCountdown(remainingSec: number): string {
  const safe = Math.max(0, Math.floor(remainingSec))
  const m = Math.floor(safe / 60)
  const s = String(safe % 60).padStart(2, '0')
  return `${m}:${s}`
}

export function MobileRelaySettingsCard({
  apiClient,
  initialStatus = null
}: MobileRelaySettingsCardProps) {
  const [status, setStatus] = useState<MobileRelayStatusView | null>(initialStatus)
  const [loading, setLoading] = useState(!initialStatus)
  const [busy, setBusy] = useState(false)
  const [pairing, setPairing] = useState<MobileRelayPairResponse | null>(null)
  const [nowMs, setNowMs] = useState(() => Date.now())
  const [copied, setCopied] = useState(false)
  const [confirmRevokeId, setConfirmRevokeId] = useState<string | null>(null)
  const [notice, setNotice] = useState<{ tone: 'ok' | 'err'; text: string } | null>(null)
  const pairedBaselineRef = useRef<number>(initialStatus?.devices.length ?? 0)

  const refresh = useCallback(
    async (verify = true) => {
      if (!apiClient.getMobileRelayStatus) return
      setLoading(true)
      try {
        const next = await apiClient.getMobileRelayStatus(verify)
        setStatus(next)
      } catch (err) {
        setNotice({
          tone: 'err',
          text: err instanceof Error ? err.message : '读取公网手机直连状态失败'
        })
      } finally {
        setLoading(false)
      }
    },
    [apiClient]
  )

  useEffect(() => {
    if (!initialStatus) {
      void refresh(true)
    }
  }, [initialStatus, refresh])

  // Countdown tick + auto-detect when phone claims the pairing code
  useEffect(() => {
    if (!pairing) return undefined
    const tickId = setInterval(() => {
      const t = Date.now()
      setNowMs(t)
      if (t >= pairing.expiresAt) {
        setPairing(null)
        setNotice({ tone: 'err', text: '配对二维码已过期，如需绑定请重新生成。' })
      }
    }, 1_000)

    const pollId = setInterval(() => {
      if (!apiClient.getMobileRelayStatus) return
      void apiClient
        .getMobileRelayStatus(false)
        .then((next) => {
          setStatus((prev) =>
            prev
              ? { ...next, online: prev.online, message: prev.message }
              : next
          )
          const added = next.devices.length > pairedBaselineRef.current
          if (added || !next.activePairing) {
            setPairing(null)
            if (added) {
              const latest = next.devices[next.devices.length - 1]
              setNotice({
                tone: 'ok',
                text: `手机「${latest?.name ?? '新设备'}」已扫码配对成功，重启软件会自动保持连接。`
              })
            }
          }
        })
        .catch(() => undefined)
    }, 2_500)

    return () => {
      clearInterval(tickId)
      clearInterval(pollId)
    }
  }, [pairing, apiClient])

  const handleIssuePair = async () => {
    if (!apiClient.issueMobileRelayPair) return
    setBusy(true)
    setNotice(null)
    setCopied(false)
    pairedBaselineRef.current = status?.devices.length ?? 0
    try {
      const nextPair = await apiClient.issueMobileRelayPair()
      setPairing(nextPair)
      setNowMs(Date.now())
    } catch (err) {
      setNotice({
        tone: 'err',
        text: err instanceof Error ? err.message : '生成配对二维码失败'
      })
    } finally {
      setBusy(false)
    }
  }

  const handleCopyLink = async () => {
    if (!pairing?.pairUrl) return
    try {
      await navigator.clipboard.writeText(pairing.pairUrl)
      setCopied(true)
      setTimeout(() => setCopied(false), 2_000)
    } catch {
      setNotice({ tone: 'err', text: '剪贴板复制失败，请直接选中下方链接复制。' })
    }
  }

  const handleRevoke = async (deviceId: string) => {
    if (!apiClient.revokeMobileRelayDevice) return
    setBusy(true)
    setNotice(null)
    try {
      const updated = await apiClient.revokeMobileRelayDevice(deviceId)
      setStatus((prev) =>
        prev ? { ...updated, online: prev.online, message: prev.message } : updated
      )
      setConfirmRevokeId(null)
      setNotice({ tone: 'ok', text: '已移除该手机设备的远程访问权限。' })
    } catch (err) {
      setNotice({
        tone: 'err',
        text: err instanceof Error ? err.message : '移除设备失败'
      })
    } finally {
      setBusy(false)
    }
  }

  const remainingSec = pairing ? Math.max(0, Math.ceil((pairing.expiresAt - nowMs) / 1000)) : 0
  const dotColor = !status?.configured
    ? THEME.neutral
    : status.online
      ? THEME.success
      : THEME.warning
  const pillLabel = loading && !status
    ? '正在检测中继状态…'
    : !status?.configured
      ? '未接入公网中继'
      : status.online
        ? `公网中继在线 · ${status.hostId}`
        : `中继离线 · ${status.hostId}`
  const pillStyle: CSSProperties = !status?.configured
    ? {
        background: tint(THEME.neutral, 12),
        border: `1px solid ${THEME.borderSubtle}`,
        color: THEME.textMuted
      }
    : status.online
      ? {
          background: tint(THEME.success, 14),
          border: `1px solid ${tint(THEME.success, 30)}`,
          color: THEME.success
        }
      : {
          background: tint(THEME.warning, 14),
          border: `1px solid ${tint(THEME.warning, 30)}`,
          color: THEME.warning
        }

  return (
    <div
      data-testid="mobile-relay-settings-card"
      style={{
        display: 'flex',
        flexDirection: 'column',
        gap: '10px',
        padding: '12px 14px',
        borderRadius: '10px',
        border: `1px solid ${THEME.border}`,
        background: THEME.cardBg,
        color: THEME.text,
        WebkitAppRegion: 'no-drag'
      } as CSSProperties}
    >
      {/* Header row */}
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '10px', flexWrap: 'wrap' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '8px', minWidth: 0 }}>
          <span
            style={{
              width: '8px',
              height: '8px',
              borderRadius: '999px',
              background: dotColor,
              flex: 'none'
            }}
          />
          <span style={{ fontWeight: 600, fontSize: '13px', color: THEME.text }}>
            知遇公网手机直连（免 Tailscale）
          </span>
          <span
            data-testid="mobile-relay-status-pill"
            style={{
              fontSize: '11px',
              fontWeight: 500,
              padding: '2px 8px',
              borderRadius: '999px',
              fontFamily: 'var(--font-mono, ui-monospace, monospace)',
              ...pillStyle
            }}
          >
            {pillLabel}
          </span>
        </div>

        <button
          type="button"
          disabled={loading || busy}
          onClick={() => void refresh(true)}
          style={{
            padding: '3px 9px',
            borderRadius: '6px',
            border: `1px solid ${THEME.border}`,
            background: THEME.surfaceBg,
            color: THEME.textMuted,
            fontSize: '11.5px',
            cursor: loading || busy ? 'not-allowed' : 'pointer'
          }}
        >
          {loading ? '检测中…' : '刷新状态'}
        </button>
      </div>

      {/* Hint */}
      <div style={{ fontSize: '11.5px', color: THEME.textMuted, lineHeight: 1.5 }}>
        {status?.configured
          ? '手机 4G/5G 打开 DSH Bots App 直接扫码绑定，无需安装 Tailscale；绑定后本机重启软件也会自动保持连接。'
          : (status?.message ?? '本机尚未接入知遇多 HR 公网中继。')}
      </div>

      {/* Inline feedback notice */}
      {notice && (
        <div
          data-testid="mobile-relay-notice"
          style={{
            fontSize: '11.5px',
            padding: '6px 10px',
            borderRadius: '6px',
            border: `1px solid ${tint(notice.tone === 'ok' ? THEME.success : THEME.danger, 28)}`,
            background: tint(notice.tone === 'ok' ? THEME.success : THEME.danger, 13),
            color: notice.tone === 'ok' ? THEME.success : THEME.danger
          }}
        >
          {notice.text}
        </div>
      )}

      {/* Action / QR Panel */}
      {status?.configured && (
        pairing && remainingSec > 0 ? (
          <div
            data-testid="mobile-relay-qr-box"
            style={{
              display: 'flex',
              gap: '14px',
              alignItems: 'center',
              padding: '10px 12px',
              borderRadius: '8px',
              border: `1px solid ${THEME.border}`,
              background: THEME.surfaceBg,
              color: THEME.text,
              flexWrap: 'wrap'
            }}
          >
            <div
              data-testid="mobile-relay-qr-svg"
              style={{
                width: '168px',
                height: '168px',
                flex: 'none',
                background: '#ffffff',
                border: `1px solid ${THEME.borderSubtle}`,
                borderRadius: '8px',
                overflow: 'hidden',
                padding: '4px'
              }}
              dangerouslySetInnerHTML={{ __html: pairing.svg }}
            />
            <div style={{ display: 'flex', flexDirection: 'column', gap: '6px', flex: 1, minWidth: '180px' }}>
              <div style={{ fontWeight: 600, fontSize: '12.5px', color: THEME.text }}>
                请用手机 DSH Bots 扫码配对
              </div>
              <div style={{ fontSize: '11.5px', color: THEME.textMuted }}>
                单次有效 · 剩余 <strong style={{ color: THEME.text }}>{formatCountdown(remainingSec)}</strong>（扫码后自动完成并更新列表）
              </div>
              <code
                style={{
                  fontSize: '10.5px',
                  color: THEME.text,
                  wordBreak: 'break-all',
                  userSelect: 'all',
                  padding: '5px 7px',
                  borderRadius: '5px',
                  border: `1px solid ${THEME.borderSubtle}`,
                  background: THEME.surfaceInsetBg
                }}
              >
                {pairing.pairUrl}
              </code>
              <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', marginTop: '2px' }}>
                <button
                  type="button"
                  onClick={() => void handleCopyLink()}
                  style={{
                    padding: '4px 10px',
                    borderRadius: '6px',
                    border: `1px solid ${THEME.border}`,
                    background: THEME.surfaceInsetBg,
                    color: THEME.text,
                    fontSize: '11.5px',
                    fontWeight: 500,
                    cursor: 'pointer'
                  }}
                >
                  {copied ? '已复制链接' : '复制配对链接'}
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void handleIssuePair()}
                  style={{
                    padding: '4px 10px',
                    borderRadius: '6px',
                    border: `1px solid ${THEME.border}`,
                    background: 'transparent',
                    color: THEME.textMuted,
                    fontSize: '11.5px',
                    cursor: busy ? 'not-allowed' : 'pointer'
                  }}
                >
                  换一个码
                </button>
                <button
                  type="button"
                  onClick={() => setPairing(null)}
                  style={{
                    padding: '4px 10px',
                    borderRadius: '6px',
                    border: 'none',
                    background: 'transparent',
                    color: THEME.textFaint,
                    fontSize: '11.5px',
                    cursor: 'pointer'
                  }}
                >
                  收起
                </button>
              </div>
            </div>
          </div>
        ) : (
          <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
            <button
              type="button"
              data-testid="mobile-relay-pair-btn"
              disabled={busy}
              onClick={() => void handleIssuePair()}
              style={{
                padding: '6px 14px',
                borderRadius: '7px',
                border: '1px solid transparent',
                background: THEME.brand,
                color: THEME.brandFg,
                fontSize: '12px',
                fontWeight: 600,
                cursor: busy ? 'not-allowed' : 'pointer'
              }}
            >
              {busy ? '生成中…' : '生成手机配对二维码'}
            </button>
            {status.online === false && (
              <span style={{ fontSize: '11px', color: THEME.warning }}>
                {status.message}
              </span>
            )}
          </div>
        )
      )}

      {/* Paired devices list */}
      {status?.configured && (
        <div
          style={{
            borderTop: `1px solid ${THEME.borderSubtle}`,
            paddingTop: '8px',
            display: 'flex',
            flexDirection: 'column',
            gap: '6px'
          }}
        >
          <div style={{ fontSize: '11.5px', fontWeight: 600, color: THEME.textMuted }}>
            已配对手机（{status.devices.length}）
          </div>
          {status.devices.length === 0 ? (
            <div style={{ fontSize: '11.5px', color: THEME.textFaint }}>
              暂无已配对手机，点击上方「生成手机配对二维码」扫码即可绑定。
            </div>
          ) : (
            status.devices.map((dev) => {
              const confirming = confirmRevokeId === dev.id
              return (
                <div
                  key={dev.id}
                  data-testid={`mobile-relay-device-${dev.id}`}
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: '10px',
                    padding: '6px 10px',
                    borderRadius: '6px',
                    background: THEME.surfaceBg,
                    border: `1px solid ${THEME.borderSubtle}`
                  }}
                >
                  <div style={{ minWidth: 0 }}>
                    <div style={{ fontSize: '12.5px', fontWeight: 500, color: THEME.text }}>
                      {dev.name}
                    </div>
                    <div style={{ fontSize: '11px', color: THEME.textFaint }}>
                      绑定于 {formatDeviceTime(dev.createdAt)}
                      {dev.lastSeenAt ? ` · 最近活跃 ${formatDeviceTime(dev.lastSeenAt)}` : ''}
                    </div>
                  </div>
                  <div style={{ display: 'flex', gap: '6px', flex: 'none' }}>
                    {confirming ? (
                      <>
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => void handleRevoke(dev.id)}
                          data-testid={`mobile-relay-confirm-revoke-${dev.id}`}
                          style={{
                            padding: '3px 9px',
                            borderRadius: '5px',
                            border: `1px solid ${tint(THEME.danger, 45)}`,
                            background: tint(THEME.danger, 14),
                            color: THEME.danger,
                            fontSize: '11px',
                            fontWeight: 600,
                            cursor: busy ? 'not-allowed' : 'pointer'
                          }}
                        >
                          确认移除
                        </button>
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => setConfirmRevokeId(null)}
                          style={{
                            padding: '3px 8px',
                            borderRadius: '5px',
                            border: 'none',
                            background: 'transparent',
                            color: THEME.textMuted,
                            fontSize: '11px',
                            cursor: 'pointer'
                          }}
                        >
                          取消
                        </button>
                      </>
                    ) : (
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => setConfirmRevokeId(dev.id)}
                        data-testid={`mobile-relay-revoke-${dev.id}`}
                        style={{
                          padding: '3px 9px',
                          borderRadius: '5px',
                          border: `1px solid ${THEME.border}`,
                          background: THEME.surfaceInsetBg,
                          color: THEME.textMuted,
                          fontSize: '11px',
                          cursor: busy ? 'not-allowed' : 'pointer'
                        }}
                      >
                        移除
                      </button>
                    )}
                  </div>
                </div>
              )
            })
          )}
        </div>
      )}
    </div>
  )
}

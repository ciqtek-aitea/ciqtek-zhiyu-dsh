import { useCallback, useEffect, useRef, useState, type CSSProperties } from 'react'
import type { MobileRelayPairResponse, MobileRelayStatusView } from '../../shared/types.js'
import type { RecruitingApiClient } from '../types.js'

export interface MobileRelaySettingsCardProps {
  apiClient: RecruitingApiClient
  initialStatus?: MobileRelayStatusView | null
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
    ? '#8a909b'
    : status.online
      ? '#30a46c'
      : '#e5a00d'
  const pillLabel = loading && !status
    ? '正在检测中继状态…'
    : !status?.configured
      ? '未接入公网中继'
      : status.online
        ? `公网中继在线 · ${status.hostId}`
        : `中继离线 · ${status.hostId}`

  return (
    <div
      data-testid="mobile-relay-settings-card"
      style={{
        display: 'flex',
        flexDirection: 'column',
        gap: '10px',
        padding: '12px 14px',
        borderRadius: '10px',
        border: '1px solid var(--dshb-border1, rgba(255, 255, 255, 0.12))',
        background: 'var(--dshb-surface2, rgba(255, 255, 255, 0.03))',
        color: 'var(--dshb-text, #eceff4)',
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
          <span style={{ fontWeight: 600, fontSize: '13px' }}>
            知遇公网手机直连（免 Tailscale）
          </span>
          <span
            data-testid="mobile-relay-status-pill"
            style={{
              fontSize: '11px',
              padding: '2px 8px',
              borderRadius: '999px',
              background: status?.online
                ? 'rgba(48, 164, 108, 0.16)'
                : 'rgba(138, 144, 155, 0.16)',
              color: status?.online ? '#3dd68c' : 'var(--dshb-muted, #a1a9b8)',
              fontFamily: 'var(--font-mono, ui-monospace, monospace)'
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
            border: '1px solid var(--dshb-border1, rgba(255, 255, 255, 0.14))',
            background: 'transparent',
            color: 'var(--dshb-muted, #a1a9b8)',
            fontSize: '11.5px',
            cursor: loading || busy ? 'not-allowed' : 'pointer'
          }}
        >
          {loading ? '检测中…' : '刷新状态'}
        </button>
      </div>

      {/* Hint */}
      <div style={{ fontSize: '11.5px', color: 'var(--dshb-faint, #8a909b)', lineHeight: 1.5 }}>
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
            background:
              notice.tone === 'ok'
                ? 'rgba(48, 164, 108, 0.15)'
                : 'rgba(229, 72, 77, 0.15)',
            color: notice.tone === 'ok' ? '#3dd68c' : '#ff8085'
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
              border: '1px solid var(--dshb-border1, rgba(255, 255, 255, 0.1))',
              background: 'var(--dshb-surface1, rgba(0, 0, 0, 0.2))',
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
                borderRadius: '8px',
                overflow: 'hidden',
                padding: '4px'
              }}
              dangerouslySetInnerHTML={{ __html: pairing.svg }}
            />
            <div style={{ display: 'flex', flexDirection: 'column', gap: '6px', flex: 1, minWidth: '180px' }}>
              <div style={{ fontWeight: 600, fontSize: '12.5px' }}>
                请用手机 DSH Bots 扫码配对
              </div>
              <div style={{ fontSize: '11.5px', color: 'var(--dshb-faint, #8a909b)' }}>
                单次有效 · 剩余 <strong style={{ color: 'var(--dshb-text, #eceff4)' }}>{formatCountdown(remainingSec)}</strong>（扫码后自动完成并更新列表）
              </div>
              <code
                style={{
                  fontSize: '10.5px',
                  color: 'var(--dshb-muted, #a1a9b8)',
                  wordBreak: 'break-all',
                  userSelect: 'all',
                  padding: '4px 6px',
                  borderRadius: '4px',
                  background: 'rgba(0, 0, 0, 0.2)'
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
                    border: '1px solid var(--dshb-border1, rgba(255, 255, 255, 0.16))',
                    background: 'transparent',
                    color: 'var(--dshb-text, #eceff4)',
                    fontSize: '11.5px',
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
                    border: '1px solid var(--dshb-border1, rgba(255, 255, 255, 0.16))',
                    background: 'transparent',
                    color: 'var(--dshb-muted, #a1a9b8)',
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
                    color: 'var(--dshb-faint, #8a909b)',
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
                border: '1px solid rgba(116, 148, 255, 0.45)',
                background: 'rgba(116, 148, 255, 0.18)',
                color: '#d9e3ff',
                fontSize: '12px',
                fontWeight: 600,
                cursor: busy ? 'not-allowed' : 'pointer'
              }}
            >
              {busy ? '生成中…' : '生成手机配对二维码'}
            </button>
            {status.online === false && (
              <span style={{ fontSize: '11px', color: '#fbbf24' }}>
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
            borderTop: '1px solid var(--dshb-border1, rgba(255, 255, 255, 0.08))',
            paddingTop: '8px',
            display: 'flex',
            flexDirection: 'column',
            gap: '6px'
          }}
        >
          <div style={{ fontSize: '11.5px', fontWeight: 600, color: 'var(--dshb-muted, #a1a9b8)' }}>
            已配对手机（{status.devices.length}）
          </div>
          {status.devices.length === 0 ? (
            <div style={{ fontSize: '11.5px', color: 'var(--dshb-faint, #8a909b)' }}>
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
                    background: 'rgba(255, 255, 255, 0.03)',
                    border: '1px solid var(--dshb-border1, rgba(255, 255, 255, 0.06))'
                  }}
                >
                  <div style={{ minWidth: 0 }}>
                    <div style={{ fontSize: '12.5px', fontWeight: 500 }}>
                      {dev.name}
                    </div>
                    <div style={{ fontSize: '11px', color: 'var(--dshb-faint, #8a909b)' }}>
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
                            border: '1px solid rgba(248, 113, 113, 0.5)',
                            background: 'rgba(248, 113, 113, 0.18)',
                            color: '#fca5a5',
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
                            color: 'var(--dshb-faint, #8a909b)',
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
                          border: '1px solid var(--dshb-border1, rgba(255, 255, 255, 0.12))',
                          background: 'transparent',
                          color: 'var(--dshb-muted, #a1a9b8)',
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

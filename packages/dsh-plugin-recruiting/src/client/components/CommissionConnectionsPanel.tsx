import { useCallback, useEffect, useState, type CSSProperties } from 'react'
import type { CommissionConnectionTone, CommissionStatusResponse } from '../../shared/types.js'
import type { RecruitingApiClient } from '../types.js'

export interface CommissionConnectionsPanelProps {
  apiClient: RecruitingApiClient
  initialStatus?: CommissionStatusResponse | null
  onStatusChange?: (status: CommissionStatusResponse) => void
}

function toneColor(tone: CommissionConnectionTone): string {
  if (tone === 'green') return '#10b981'
  if (tone === 'amber') return '#f59e0b'
  return '#ef4444'
}

function toneBg(tone: CommissionConnectionTone): string {
  if (tone === 'green') return 'rgba(16, 185, 129, 0.14)'
  if (tone === 'amber') return 'rgba(245, 158, 11, 0.15)'
  return 'rgba(239, 68, 68, 0.14)'
}

function formatBytes(bytes: number | null): string {
  if (!bytes || bytes <= 0) return '-'
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${bytes} B`
}

function formatDateShort(iso: string | null): string {
  if (!iso) return '-'
  const parsed = Date.parse(iso)
  if (!Number.isFinite(parsed)) return iso
  const d = new Date(parsed)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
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

const dangerBtnStyle: CSSProperties = {
  padding: '6px 11px',
  borderRadius: 8,
  border: '1px solid rgba(239, 68, 68, 0.35)',
  background: 'rgba(239, 68, 68, 0.08)',
  color: '#ef4444',
  fontSize: 12,
  fontWeight: 500,
  cursor: 'pointer',
  whiteSpace: 'nowrap'
}

function StatusPill({ tone, label }: { tone: CommissionConnectionTone; label: string }) {
  return (
    <span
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

export function CommissionConnectionsPanel({
  apiClient,
  initialStatus = null,
  onStatusChange
}: CommissionConnectionsPanelProps) {
  const [status, setStatus] = useState<CommissionStatusResponse | null>(initialStatus)
  const [loading, setLoading] = useState<boolean>(!initialStatus)
  const [busyAction, setBusyAction] = useState<string | null>(null)
  const [notice, setNotice] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null)

  const refresh = useCallback(
    async (verify = true, force = false) => {
      if (!apiClient.getCommissionStatus) return
      try {
        const next = await apiClient.getCommissionStatus(
          verify,
          force ? { force: true } : undefined
        )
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
    void refresh(true)
  }, [refresh])

  // Fast poll while OneID device flow or Horizon OAuth login is waiting for browser approval
  const authPending = status?.platform.activeAuthFlow?.state === 'pending'
  const horizonPending = status?.horizon.activeLoginFlow?.state === 'pending'

  useEffect(() => {
    if (!authPending && !horizonPending) return
    const timer = window.setInterval(() => {
      void refresh(false)
    }, 1_800)
    return () => window.clearInterval(timer)
  }, [authPending, horizonPending, refresh])

  // Immediately run a full verified refresh once an in-flight auth completes
  const authFlowState = status?.platform.activeAuthFlow?.state
  const horizonFlowState = status?.horizon.activeLoginFlow?.state
  useEffect(() => {
    if (authFlowState === 'approved' || horizonFlowState === 'approved') {
      void refresh(true)
    }
  }, [authFlowState, horizonFlowState, refresh])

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

  const platformTone: CommissionConnectionTone = status?.platform.tone ?? 'red'
  const horizonTone: CommissionConnectionTone = status?.horizon.tone ?? 'red'
  const ws = status?.workspace
  const skill = status?.skill
  const runtime = status?.runtime

  const keychainBlocked = Boolean(status?.keychainGuard?.blocked)

  const platformLabel =
    status?.platform.state === 'connected'
      ? '已连接'
      : status?.platform.state === 'expiring_soon'
        ? `即将到期（剩 ${status.platform.daysRemaining ?? 0} 天）`
        : status?.platform.state === 'expired'
          ? '已过期'
          : status?.platform.state === 'forbidden_non_hr'
            ? '无 HR 权限'
            : status?.platform.state === 'revoked'
              ? '已失效'
              : status?.platform.state === 'error'
                ? keychainBlocked
                  ? '钥匙串待解锁'
                  : '检测异常'
                : '未连接'

  const horizonLabel =
    status?.horizon.state === 'connected'
      ? '已连接'
      : status?.horizon.state === 'expiring_soon'
        ? `即将到期（剩 ${status.horizon.daysRemaining ?? 0} 天）`
        : status?.horizon.state === 'expired'
          ? '已过期'
          : status?.horizon.state === 'error'
            ? keychainBlocked
              ? '钥匙串待解锁'
              : '检测异常'
            : '未连接'

  const needsIsolationUpgrade =
    Boolean(ws) &&
    (!ws?.cordisWorkdirConfigured || !ws?.recruitingToolsDenied || !ws?.skillLinked)

  return (
    <div
      data-commission-panel-root="true"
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
            销售提成专属连接与独立工作区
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
            高敏薪酬隔离域
          </span>
        </div>
        <button
          type="button"
          style={secondaryBtnStyle}
          disabled={Boolean(busyAction)}
          onClick={() => void runAction('refresh', () => refresh(true, true))}
          data-commission-refresh="true"
        >
          {loading || busyAction === 'refresh' ? '检测中…' : '刷新状态'}
        </button>
      </div>

      {keychainBlocked ? (
        <div
          data-commission-keychain-guard="true"
          style={{
            padding: '10px 12px',
            borderRadius: 9,
            fontSize: 12,
            lineHeight: 1.5,
            background: 'rgba(245, 158, 11, 0.12)',
            border: '1px solid rgba(245, 158, 11, 0.38)',
            color: '#f59e0b',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 10,
            flexWrap: 'wrap'
          }}
        >
          <span>
            系统钥匙串未解锁或已拒绝读取，已暂停后台自动检测以免反复弹窗。请在解锁系统钥匙串后点击右侧按钮重试。
          </span>
          <button
            type="button"
            style={{
              ...secondaryBtnStyle,
              borderColor: 'rgba(245, 158, 11, 0.5)',
              color: '#f59e0b'
            }}
            disabled={Boolean(busyAction)}
            onClick={() => void runAction('refresh', () => refresh(true, true))}
            data-commission-keychain-retry="true"
          >
            {busyAction === 'refresh' ? '重试中…' : '刷新重试'}
          </button>
        </div>
      ) : null}

      {notice ? (
        <div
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

      {/* Card 1: Dedicated Persistent File Workspace */}
      <div style={cardStyle} data-commission-workspace-card="true">
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 10,
            flexWrap: 'wrap'
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <span style={{ fontWeight: 600, fontSize: 13 }}>独立持续文件工作区</span>
            <StatusPill
              tone={
                ws?.cordisWorkdirConfigured && ws?.recruitingToolsDenied
                  ? ws.sessionStillInRecruitingWorkspace
                    ? 'amber'
                    : 'green'
                  : 'amber'
              }
              label={
                ws?.cordisWorkdirConfigured && ws?.recruitingToolsDenied
                  ? ws.sessionStillInRecruitingWorkspace
                    ? '目录已配置 · 待切新话题'
                    : '已与 AI 寻聘隔离'
                  : '待补齐隔离配置'
              }
            />
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            {apiClient.openCommissionWorkspace ? (
              <button
                type="button"
                style={secondaryBtnStyle}
                disabled={Boolean(busyAction)}
                onClick={() =>
                  void runAction('open-ws', async () => {
                    await apiClient.openCommissionWorkspace?.()
                  })
                }
                data-commission-open-workspace="true"
              >
                在访达打开目录
              </button>
            ) : null}
            {needsIsolationUpgrade && apiClient.ensureCommissionBot ? (
              <button
                type="button"
                style={primaryBtnStyle}
                disabled={Boolean(busyAction)}
                onClick={() =>
                  void runAction('ensure-bot', async () => {
                    const res = await apiClient.ensureCommissionBot?.({
                      upgradeExistingOnly: Boolean(ws?.botFound)
                    })
                    setNotice({
                      kind: 'ok',
                      text: res?.restartRequired
                        ? `已为 @${res.handle} 配置独立工作目录（sales-commission）并屏蔽全部 ${res.deniedToolCount} 个招聘工具；重启一次客户端后新建话题即彻底切入新目录。`
                        : `已补齐 @${res?.handle ?? 'commission'} 的独立工作目录与 ${res?.deniedToolCount ?? ws?.totalRecruitingToolCount ?? 0} 项招聘工具隔离。`
                    })
                    await refresh(true)
                  })
                }
                data-commission-ensure-isolation="true"
              >
                {busyAction === 'ensure-bot' ? '配置中…' : '一键补齐隔离配置'}
              </button>
            ) : null}
            {ws?.sessionStillInRecruitingWorkspace && apiClient.startCommissionNewTopic ? (
              <button
                type="button"
                style={primaryBtnStyle}
                disabled={Boolean(busyAction)}
                onClick={() =>
                  void runAction('new-topic', async () => {
                    await apiClient.startCommissionNewTopic?.()
                    setNotice({
                      kind: 'ok',
                      text: '已开启独立提成工作区新话题（原阶段 1 对话完整保留）。'
                    })
                    await refresh(true)
                  })
                }
                data-commission-new-topic="true"
              >
                {busyAction === 'new-topic' ? '切换中…' : '切入独立工作区（新话题）'}
              </button>
            ) : null}
          </div>
        </div>

        <div style={{ fontSize: 12, color: 'var(--dshb-muted, #8a909b)', lineHeight: 1.55 }}>
          <div>
            工作目录：
            <code style={{ fontSize: 11.5 }}>{ws?.workspaceDir ?? '~/Documents/deepseek-harness/sales-commission'}</code>
            （存放 Horizon 导出、核算草稿、校验报告与台账，不与 <code>zhiyu-recruiting</code> 混用）
          </div>
          <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap', marginTop: 4 }}>
            <span>
              招聘工具屏蔽：{ws?.deniedRecruitingToolCount ?? 0}/{ws?.totalRecruitingToolCount ?? 0}
            </span>
            <span>技能关联：{ws?.skillLinked ? '已关联 sales-commission-ai-rules' : '未关联'}</span>
            <span>
              Python 钥匙串环境：
              {runtime?.available
                ? `就绪（${runtime.mode} · Python ${runtime.pythonVersion ?? '3.12+'}）`
                : '缺失（需 Python 3.12+ 与 keyring）'}
            </span>
          </div>
          {ws?.restartRequired ? (
            <div style={{ color: '#f59e0b', marginTop: 4 }}>
              提示：已更新 <code>cordis.patch.yml</code> 独立目录映射，请重启一次桌面端后开启新话题使其生效。
            </div>
          ) : null}
        </div>
      </div>

      {/* Card 2 & 3: Dual Connection Lights Grid */}
      <div
        style={{
          display: 'grid',
          gridTemplateColumns: 'repeat(auto-fit, minmax(310px, 1fr))',
          gap: 12
        }}
      >
        {/* Commission Platform (OneID) */}
        <div style={cardStyle} data-commission-platform-card="true">
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 8
            }}
          >
            <span style={{ fontWeight: 600, fontSize: 13 }}>销售提成中台（OneID）</span>
            <StatusPill tone={platformTone} label={platformLabel} />
          </div>

          <div style={{ fontSize: 12, color: 'var(--dshb-muted, #8a909b)', lineHeight: 1.55 }}>
            <div>{status?.platform.message ?? '正在检查中台凭据…'}</div>
            {status?.platform.ownerName ? (
              <div style={{ marginTop: 3 }}>
                绑定账号：<strong>{status.platform.ownerName}</strong>
                {status.platform.expiresAt
                  ? ` · 有效期至 ${formatDateShort(status.platform.expiresAt)}`
                  : status.platform.remoteVerified && status.platform.connected
                    ? ' · 长期有效'
                    : ''}
              </div>
            ) : null}
            {status?.platform.departments && status.platform.departments.length > 0 ? (
              <div style={{ marginTop: 2 }} data-commission-platform-departments="true">
                负责部门：{status.platform.departments.join(' / ')}
              </div>
            ) : null}
          </div>

          {status?.platform.activeAuthFlow?.state === 'pending' ? (
            <div
              data-commission-auth-pending="true"
              style={{
                padding: '10px 12px',
                borderRadius: 9,
                background: 'rgba(16, 185, 129, 0.08)',
                border: '1px dashed rgba(16, 185, 129, 0.4)',
                fontSize: 12,
                lineHeight: 1.55
              }}
            >
              <div>
                确认码：<strong style={{ fontSize: 14, letterSpacing: '0.08em' }}>{status.platform.activeAuthFlow.code}</strong>
              </div>
              <div style={{ color: 'var(--dshb-muted, #8a909b)', marginTop: 2 }}>
                已自动打开浏览器授权页（如未弹出请点击下方链接），使用本人 HR 账号钉钉扫码并点「确认绑定此设备」后自动写入钥匙串。
              </div>
              <div style={{ marginTop: 6, display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                <a
                  href={status.platform.activeAuthFlow.approveUrl}
                  target="_blank"
                  rel="noreferrer"
                  style={{ color: '#10b981', fontSize: 11.5, textDecoration: 'underline' }}
                >
                  打开授权页
                </a>
                {apiClient.cancelCommissionAuth ? (
                  <button
                    type="button"
                    style={secondaryBtnStyle}
                    onClick={() =>
                      void runAction('cancel-auth', async () => {
                        await apiClient.cancelCommissionAuth?.()
                        await refresh(false)
                      })
                    }
                  >
                    取消授权
                  </button>
                ) : null}
              </div>
            </div>
          ) : null}

          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 'auto' }}>
            {apiClient.startCommissionAuth ? (
              <button
                type="button"
                style={primaryBtnStyle}
                disabled={Boolean(busyAction) || authPending}
                onClick={() =>
                  void runAction('start-auth', async () => {
                    await apiClient.startCommissionAuth?.({ openBrowser: true })
                    await refresh(false)
                  })
                }
                data-commission-platform-connect="true"
              >
                {authPending
                  ? '等待扫码确认…'
                  : status?.platform.connected
                    ? '重新授权'
                    : '去连接（扫码授权）'}
              </button>
            ) : null}
            <a
              href={status?.platform.origin ?? 'https://commission.ciqtek.com'}
              target="_blank"
              rel="noreferrer"
              style={{ ...secondaryBtnStyle, textDecoration: 'none', display: 'inline-flex', alignItems: 'center' }}
            >
              打开中台
            </a>
            {status?.platform.connected && apiClient.logoutCommissionPlatform ? (
              <button
                type="button"
                style={dangerBtnStyle}
                disabled={Boolean(busyAction)}
                onClick={() =>
                  void runAction('logout-platform', async () => {
                    await apiClient.logoutCommissionPlatform?.()
                    setNotice({ kind: 'ok', text: '已清除本机钥匙串中的销售提成中台凭据。' })
                    await refresh(true)
                  })
                }
                data-commission-platform-logout="true"
              >
                退出授权
              </button>
            ) : null}
          </div>
        </div>

        {/* Horizon OAuth */}
        <div style={cardStyle} data-commission-horizon-card="true">
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 8
            }}
          >
            <span style={{ fontWeight: 600, fontSize: 13 }}>Horizon（合同/回款只读取数）</span>
            <StatusPill tone={horizonTone} label={horizonLabel} />
          </div>

          <div style={{ fontSize: 12, color: 'var(--dshb-muted, #8a909b)', lineHeight: 1.55 }}>
            <div>{status?.horizon.message ?? '正在检测 Horizon 钥匙串状态…'}</div>
            {status?.horizon.absoluteExpiresAt ? (
              <div style={{ marginTop: 3 }}>
                有效期至：{formatDateShort(status.horizon.absoluteExpiresAt)}
              </div>
            ) : null}
          </div>

          {horizonPending ? (
            <div
              data-commission-horizon-pending="true"
              style={{
                padding: '9px 12px',
                borderRadius: 9,
                background: 'rgba(59, 130, 246, 0.1)',
                border: '1px dashed rgba(59, 130, 246, 0.4)',
                fontSize: 12,
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 8
              }}
            >
              <span>请在浏览器完成 Horizon 登录授权…</span>
              {apiClient.cancelHorizonLogin ? (
                <button
                  type="button"
                  style={secondaryBtnStyle}
                  onClick={() =>
                    void runAction('cancel-horizon', async () => {
                      await apiClient.cancelHorizonLogin?.()
                      await refresh(false)
                    })
                  }
                >
                  取消
                </button>
              ) : null}
            </div>
          ) : null}

          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 'auto' }}>
            {apiClient.startHorizonLogin ? (
              <button
                type="button"
                style={primaryBtnStyle}
                disabled={Boolean(busyAction) || horizonPending || !status?.horizon.scriptInstalled}
                title={
                  status?.horizon.scriptInstalled
                    ? '唤起浏览器执行 Horizon OAuth 授权并写入本机钥匙串'
                    : '请先授权提成中台并拉取一体化技能包'
                }
                onClick={() =>
                  void runAction('start-horizon', async () => {
                    await apiClient.startHorizonLogin?.()
                    await refresh(false)
                  })
                }
                data-commission-horizon-connect="true"
              >
                {horizonPending
                  ? '等待 Horizon 授权…'
                  : status?.horizon.connected
                    ? '重新授权'
                    : '连接 Horizon'}
              </button>
            ) : null}
            {status?.horizon.connected && apiClient.logoutHorizon ? (
              <button
                type="button"
                style={dangerBtnStyle}
                disabled={Boolean(busyAction)}
                onClick={() =>
                  void runAction('logout-horizon', async () => {
                    await apiClient.logoutHorizon?.()
                    setNotice({ kind: 'ok', text: '已退出并清除本机 Horizon 授权凭据。' })
                    await refresh(true)
                  })
                }
                data-commission-horizon-logout="true"
              >
                退出授权
              </button>
            ) : null}
          </div>
        </div>
      </div>

      {/* Card 4: Authenticated Skill Bundle Hot-Update */}
      <div style={cardStyle} data-commission-skill-card="true">
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 10,
            flexWrap: 'wrap'
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <span style={{ fontWeight: 600, fontSize: 13 }}>
              一体化提成政策与核算技能（<code>sales-commission-ai-rules</code>）
            </span>
            <StatusPill
              tone={
                !skill?.installed
                  ? 'red'
                  : skill.updateAvailable
                    ? 'amber'
                    : 'green'
              }
              label={
                !skill?.installed
                  ? '尚未拉取'
                  : skill.updateAvailable
                    ? '有新版可热更新'
                    : '已是最新'
              }
            />
          </div>

          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <button
              type="button"
              style={secondaryBtnStyle}
              disabled={Boolean(busyAction)}
              onClick={() => void runAction('check-skill', () => refresh(true, true))}
              data-commission-skill-check="true"
            >
              {busyAction === 'check-skill' ? '检查中…' : '检查更新'}
            </button>
            {apiClient.updateCommissionSkill ? (
              <button
                type="button"
                style={primaryBtnStyle}
                disabled={Boolean(busyAction) || Boolean(skill?.updating) || !status?.platform.connected}
                title={
                  status?.platform.connected
                    ? '使用本人 HR 凭据从销售提成中台下载 ZIP、校验 X-Bundle-SHA256 并原子替换升级'
                    : '需先完成上方「销售提成中台（OneID）」HR 账号授权'
                }
                onClick={() =>
                  void runAction('update-skill', async () => {
                    const res = await apiClient.updateCommissionSkill?.()
                    setNotice({
                      kind: 'ok',
                      text: `已校验 SHA-256（${res?.sha256.slice(0, 12)}）并更新 sales-commission-ai-rules 至 v${res?.version ?? '最新'}（${res?.fileCount ?? 0} 个文件），下轮对话立即生效。`
                    })
                    await refresh(true)
                  })
                }
                data-commission-skill-update="true"
              >
                {busyAction === 'update-skill' || skill?.updating
                  ? '正在鉴权拉取并验签…'
                  : skill?.installed
                    ? '一键热更新至最新版'
                    : '鉴权拉取一体化技能包'}
              </button>
            ) : null}
          </div>
        </div>

        <div style={{ fontSize: 12, color: 'var(--dshb-muted, #8a909b)', lineHeight: 1.55 }}>
          <div>
            本地已装：
            {skill?.installed
              ? `v${skill.localVersion ?? '未知'}${skill.localSha256 ? ` · SHA-256 ${skill.localSha256.slice(0, 12)}` : '（手动安装，热更新后写入 SHA-256 校验元数据）'}`
              : '未安装'}
            {skill?.remoteVersion ? (
              <>
                {' ｜ '}中台最新：v{skill.remoteVersion}
                {skill.remoteSha256 ? ` · ${skill.remoteSha256.slice(0, 12)}` : ''}
                {skill.remoteFileCount ? ` · ${skill.remoteFileCount} 文件` : ''}
                {skill.remoteSizeBytes ? ` (${formatBytes(skill.remoteSizeBytes)})` : ''}
              </>
            ) : null}
          </div>
          {skill?.checkError ? (
            <div style={{ color: '#f59e0b', marginTop: 3 }}>{skill.checkError}</div>
          ) : null}
          <div style={{ fontSize: 11.5, marginTop: 3, opacity: 0.85 }}>
            政策原件绝不随桌面端安装包静态分发，均凭本人 HR 账号从 <code>commission.ciqtek.com</code> 强鉴权热拉取并校验 <code>X-Bundle-SHA256</code>。
          </div>
        </div>
      </div>
    </div>
  )
}

import {
  findConfiguredAccountSlot,
  formatPlatformAccountCompact,
  isDefaultAccountId,
  isMultiAccountPlatform,
  normalizeAccountId,
  platformShortLabelShared,
  resolveEffectiveAccountDisplayName
} from '../../shared/account-display.js'
import type { ConfiguredAccountsByPlatform, PlatformId } from '../../shared/types.js'

export interface AccountAttributionBadgeProps {
  platform: PlatformId
  accountId?: string | null
  accountLabel?: string | null
  accountName?: string | null
  accountDisplayName?: string | null
  configuredAccounts?: ConfiguredAccountsByPlatform | null
  multiAccount?: boolean
  compactWithoutPlatform?: boolean
  size?: 'sm' | 'xs'
  className?: string
  testId?: string
}

/**
 * Gemini UI Spec §2.2 unified account attribution badge:
 * - Single-account platform: clean platform pill without dot (`is-single`)
 * - Multi-account primary (`default`): solid 5px dot + 1px solid platform border (`is-primary`)
 * - Multi-account secondary (`slot2+`): hollow 5px ring + 1px dashed platform border (`is-secondary`)
 * - Logged-out slot: amber hollow ring (`is-offline`)
 */
export function AccountAttributionBadge({
  platform,
  accountId,
  accountLabel,
  accountName,
  accountDisplayName,
  configuredAccounts,
  multiAccount,
  compactWithoutPlatform = false,
  size = 'sm',
  className = '',
  testId
}: AccountAttributionBadgeProps) {
  const normAccId = normalizeAccountId(accountId)
  const isMulti =
    multiAccount ?? isMultiAccountPlatform(platform, configuredAccounts, [normAccId])
  const slot = findConfiguredAccountSlot(configuredAccounts, platform, normAccId)
  const isSecondary = isMulti && !isDefaultAccountId(normAccId)
  const isLoggedOut = isMulti && slot?.state === 'logged_out'
  const shortPlatform = platformShortLabelShared(platform)
  const displayName = resolveEffectiveAccountDisplayName({
    platform,
    accountId: normAccId,
    accountName,
    accountLabel,
    accountDisplayName,
    configuredAccounts
  })

  const text = !isMulti
    ? shortPlatform
    : compactWithoutPlatform
      ? displayName
      : formatPlatformAccountCompact(platform, displayName)

  const modeClass = !isMulti
    ? 'is-single'
    : isLoggedOut
      ? 'is-secondary is-offline'
      : isSecondary
        ? 'is-secondary'
        : 'is-primary'

  const title = !isMulti
    ? `${shortPlatform}（单账号）`
    : `${formatPlatformAccountCompact(platform, displayName)}（${isSecondary ? '副账号槽位' : '主账号槽位'}${isLoggedOut ? ' · 未登录' : ''}）`

  return (
    <span
      data-testid={testId}
      data-account-role={!isMulti ? 'single' : isSecondary ? 'secondary' : 'primary'}
      data-account-id={normAccId}
      data-platform={platform}
      title={title}
      className={`er-acc-badge plat-${platform} ${modeClass} ${size === 'xs' ? 'er-acc-badge-xs' : ''} ${className}`.trim()}
    >
      <span className="er-acc-dot" aria-hidden="true" />
      <span className="truncate">{text}</span>
    </span>
  )
}

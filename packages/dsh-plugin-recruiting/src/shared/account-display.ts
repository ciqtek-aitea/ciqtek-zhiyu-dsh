import {
  DEFAULT_ACCOUNT_SLOT_ID,
  type ChannelControlState,
  type ConfiguredAccountHealthStatus,
  type ConfiguredAccountLoginState,
  type ConfiguredAccountProjection,
  type ConfiguredAccountWriteBlockKind,
  type ConfiguredAccountsByPlatform,
  type PlatformId
} from './types.js'

export const PLATFORM_SHORT_LABELS: Readonly<Record<PlatformId, string>> = Object.freeze({
  liepin: '猎聘',
  boss: 'BOSS',
  zhilian: '智联',
  '51job': '51job'
})

export function normalizeAccountId(accountId?: string | null): string {
  const trimmed = typeof accountId === 'string' ? accountId.trim() : ''
  return trimmed.length > 0 ? trimmed : DEFAULT_ACCOUNT_SLOT_ID
}

export function isDefaultAccountId(accountId?: string | null): boolean {
  return normalizeAccountId(accountId) === DEFAULT_ACCOUNT_SLOT_ID
}

export function toCandidateAccountKey(
  platform: PlatformId | string | null | undefined,
  uid: string,
  accountId?: string | null
): string {
  const plat = typeof platform === 'string' ? platform.trim() : ''
  const normAcc = normalizeAccountId(accountId)
  return `${plat}:${normAcc}:${uid.trim()}`
}

export function platformShortLabelShared(platform: PlatformId): string {
  return PLATFORM_SHORT_LABELS[platform] ?? platform
}

const GENERIC_PLATFORM_ACCOUNT_NAME_RE =
  /^(?:boss直聘|boss|智联招聘|智联|猎聘|前程无忧|51job)账号(?:\s*\([^)]*\))?$/i

export function isGenericAccountNamePlaceholder(raw?: string | null): boolean {
  if (typeof raw !== 'string') return true
  const trimmed = raw.trim()
  if (!trimmed) return true
  if (trimmed === '主账号') return true
  return GENERIC_PLATFORM_ACCOUNT_NAME_RE.test(trimmed)
}

/**
 * Deterministic display-name resolution priority (PRD §3.1 / UI Spec §2.1):
 * 1. Live or persisted real name `accountName` (e.g. "陈帆", "孙雨若"), excluding generic placeholders
 * 2. Custom slot alias `accountLabel` (e.g. "华东副号", ignoring empty strings)
 * 3. Slot fallback: "主账号" for `default`, otherwise `accountId`.
 */
export function resolveBaseAccountDisplayName(input: {
  accountName?: string | null
  accountLabel?: string | null
  accountId?: string | null
}): string {
  const name = typeof input.accountName === 'string' ? input.accountName.trim() : ''
  if (name && !isGenericAccountNamePlaceholder(name)) return name
  const label = typeof input.accountLabel === 'string' ? input.accountLabel.trim() : ''
  if (label) return label
  const normId = normalizeAccountId(input.accountId)
  return normId === DEFAULT_ACCOUNT_SLOT_ID ? '主账号' : normId
}

export interface RawAccountSlotProjectionInput {
  platform: PlatformId
  accountId: string
  accountLabel?: string | null
  labelCustomized?: boolean
  accountName?: string | null
  isDefault?: boolean
  state?: ChannelControlState
  loginState?: ConfiguredAccountLoginState
  schedulable?: boolean
  riskHold?: boolean
  riskCode?: string | null
  writeBlocked?: boolean
  writeBlockKind?: ConfiguredAccountWriteBlockKind
  writeBlockCode?: string | null
  writeBlockReason?: string | null
  requiresManualReview?: boolean
  healthStatus?: ConfiguredAccountHealthStatus
}

/**
 * Builds normalized `ConfiguredAccountProjection[]` for a single platform and applies
 * deterministic same-platform homonym disambiguation (e.g. "陈帆(主账号)" vs "陈帆(副号2)").
 */
export function buildDisambiguatedPlatformAccountProjections(
  slots: readonly RawAccountSlotProjectionInput[]
): ConfiguredAccountProjection[] {
  const baseEntries = slots.map((slot) => {
    const accountId = normalizeAccountId(slot.accountId)
    const isDefault = slot.isDefault ?? accountId === DEFAULT_ACCOUNT_SLOT_ID
    const accountLabel =
      (typeof slot.accountLabel === 'string' ? slot.accountLabel.trim() : '') ||
      (isDefault ? '主账号' : accountId)
    const rawName = typeof slot.accountName === 'string' ? slot.accountName.trim() : ''
    const accountName = rawName && !isGenericAccountNamePlaceholder(rawName) ? rawName : null
    const baseDisplayName = resolveBaseAccountDisplayName({
      accountName,
      accountLabel,
      accountId
    })
    return {
      platform: slot.platform,
      accountId,
      accountLabel,
      ...(slot.labelCustomized !== undefined ? { labelCustomized: slot.labelCustomized } : {}),
      accountName,
      isDefault,
      state: slot.state ?? 'human_gui',
      ...(slot.loginState !== undefined ? { loginState: slot.loginState } : {}),
      ...(slot.schedulable !== undefined ? { schedulable: slot.schedulable } : {}),
      ...(slot.riskHold !== undefined ? { riskHold: slot.riskHold } : {}),
      ...(slot.riskCode !== undefined ? { riskCode: slot.riskCode } : {}),
      ...(slot.writeBlocked !== undefined ? { writeBlocked: slot.writeBlocked } : {}),
      ...(slot.writeBlockKind !== undefined ? { writeBlockKind: slot.writeBlockKind } : {}),
      ...(slot.writeBlockCode !== undefined ? { writeBlockCode: slot.writeBlockCode } : {}),
      ...(slot.writeBlockReason !== undefined ? { writeBlockReason: slot.writeBlockReason } : {}),
      ...(slot.requiresManualReview !== undefined ? { requiresManualReview: slot.requiresManualReview } : {}),
      ...(slot.healthStatus !== undefined ? { healthStatus: slot.healthStatus } : {}),
      baseDisplayName
    }
  })

  const nameCounts = new Map<string, number>()
  for (const item of baseEntries) {
    const key = item.baseDisplayName.toLowerCase()
    nameCounts.set(key, (nameCounts.get(key) ?? 0) + 1)
  }

  return baseEntries.map((item) => {
    const isHomonym = (nameCounts.get(item.baseDisplayName.toLowerCase()) ?? 0) >= 2
    let displayName = item.baseDisplayName
    if (isHomonym) {
      const suffix =
        item.accountLabel &&
        item.accountLabel.toLowerCase() !== item.baseDisplayName.toLowerCase()
          ? item.accountLabel
          : item.isDefault
            ? '主账号'
            : item.accountId
      displayName = `${item.baseDisplayName}(${suffix})`
    }
    return {
      platform: item.platform,
      accountId: item.accountId,
      accountLabel: item.accountLabel,
      ...(item.labelCustomized !== undefined ? { labelCustomized: item.labelCustomized } : {}),
      accountName: item.accountName,
      displayName,
      isDefault: item.isDefault,
      state: item.state,
      ...(item.loginState !== undefined ? { loginState: item.loginState } : {}),
      ...(item.schedulable !== undefined ? { schedulable: item.schedulable } : {}),
      ...(item.riskHold !== undefined ? { riskHold: item.riskHold } : {}),
      ...(item.riskCode !== undefined ? { riskCode: item.riskCode } : {}),
      ...(item.writeBlocked !== undefined ? { writeBlocked: item.writeBlocked } : {}),
      ...(item.writeBlockKind !== undefined ? { writeBlockKind: item.writeBlockKind } : {}),
      ...(item.writeBlockCode !== undefined ? { writeBlockCode: item.writeBlockCode } : {}),
      ...(item.writeBlockReason !== undefined ? { writeBlockReason: item.writeBlockReason } : {}),
      ...(item.requiresManualReview !== undefined ? { requiresManualReview: item.requiresManualReview } : {}),
      ...(item.healthStatus !== undefined ? { healthStatus: item.healthStatus } : {})
    }
  })
}

export function findConfiguredAccountSlot(
  configuredAccounts: ConfiguredAccountsByPlatform | null | undefined,
  platform: PlatformId,
  accountId?: string | null
): ConfiguredAccountProjection | undefined {
  const slots = configuredAccounts?.[platform]
  if (!slots || slots.length === 0) return undefined
  const normId = normalizeAccountId(accountId)
  return slots.find((s) => normalizeAccountId(s.accountId) === normId)
}

/**
 * Config-driven + data-fallback multi-account trigger (PRD §3.2):
 * Returns true if `configuredAccounts[platform].length >= 2` (even when secondary slots have
 * 0 jobs, 0 candidates, or `logged_out` state) OR if observed data has any non-default / >=2 accounts.
 */
export function isMultiAccountPlatform(
  platform: PlatformId,
  configuredAccounts?: ConfiguredAccountsByPlatform | null,
  observedAccountIds?: Iterable<string | null | undefined>
): boolean {
  const configuredSlots = configuredAccounts?.[platform]
  if (configuredSlots && configuredSlots.length >= 2) {
    return true
  }
  if (observedAccountIds) {
    const seen = new Set<string>()
    for (const raw of observedAccountIds) {
      const norm = normalizeAccountId(raw)
      if (norm !== DEFAULT_ACCOUNT_SLOT_ID) return true
      seen.add(norm)
      if (seen.size >= 2) return true
    }
  }
  return false
}

export function hasAnyMultiAccountPlatform(
  configuredAccounts?: ConfiguredAccountsByPlatform | null,
  observedByPlatform?: ReadonlyMap<PlatformId, ReadonlySet<string>>
): boolean {
  const platforms: readonly PlatformId[] = ['liepin', 'boss', 'zhilian', '51job']
  for (const p of platforms) {
    if (isMultiAccountPlatform(p, configuredAccounts, observedByPlatform?.get(p))) {
      return true
    }
  }
  return false
}

export function resolveEffectiveAccountDisplayName(params: {
  platform: PlatformId
  accountId?: string | null
  accountName?: string | null
  accountLabel?: string | null
  accountDisplayName?: string | null
  configuredAccounts?: ConfiguredAccountsByPlatform | null
}): string {
  const configured = findConfiguredAccountSlot(
    params.configuredAccounts,
    params.platform,
    params.accountId
  )
  if (configured?.displayName) {
    return configured.displayName
  }
  const explicitDisplay =
    typeof params.accountDisplayName === 'string' ? params.accountDisplayName.trim() : ''
  if (explicitDisplay) return explicitDisplay
  return resolveBaseAccountDisplayName({
    accountName: configured?.accountName ?? params.accountName,
    accountLabel: configured?.accountLabel ?? params.accountLabel,
    accountId: params.accountId
  })
}

export function formatPlatformAccountCompact(
  platform: PlatformId,
  displayName: string
): string {
  const short = platformShortLabelShared(platform)
  const clean = displayName.trim()
  return clean ? `${short}·${clean}` : short
}

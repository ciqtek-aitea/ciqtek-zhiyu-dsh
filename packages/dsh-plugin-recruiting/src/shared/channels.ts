import {
  BEISEN_BROWSER_PARTITION,
  DEFAULT_ACCOUNT_SLOT_ID,
  MAX_CHANNEL_ACCOUNT_SLOTS,
  type BeisenChannelDescriptor,
  type ChannelAccountSlotConfig,
  type ChannelDescriptor,
  type ChannelSessionStatus,
  type ChannelSlotKey,
  type PlatformId
} from './types.js'

export { DEFAULT_ACCOUNT_SLOT_ID, MAX_CHANNEL_ACCOUNT_SLOTS }

export const ALL_RECRUITING_PLATFORMS: readonly PlatformId[] = Object.freeze([
  'liepin',
  'boss',
  'zhilian',
  '51job'
])

export const PLATFORM_DISPLAY_LABELS: Readonly<Record<PlatformId, string>> = Object.freeze({
  liepin: '猎聘',
  boss: 'BOSS直聘',
  zhilian: '智联招聘',
  '51job': '前程无忧'
})

export const PLATFORM_TO_BOT_HANDLE: Readonly<Record<PlatformId, string>> = Object.freeze({
  liepin: 'liepin',
  boss: 'boss',
  zhilian: 'zhilian',
  '51job': 'job51'
})

export const BOT_HANDLE_TO_PLATFORM: Readonly<Record<string, PlatformId>> = Object.freeze({
  liepin: 'liepin',
  boss: 'boss',
  zhilian: 'zhilian',
  job51: '51job',
  '51job': '51job'
})

export const PLATFORM_DISABLED_ON_DEVICE_CODE = 'PLATFORM_DISABLED_ON_DEVICE' as const

export function isKnownPlatformId(value: unknown): value is PlatformId {
  return value === 'liepin' || value === 'boss' || value === 'zhilian' || value === '51job'
}

export function normalizeDisabledPlatforms(raw?: readonly unknown[] | null): PlatformId[] {
  if (!Array.isArray(raw) || raw.length === 0) return []
  const present = new Set<PlatformId>()
  for (const entry of raw) {
    if (typeof entry !== 'string') continue
    const clean = entry.trim().toLowerCase()
    if (isKnownPlatformId(clean)) {
      present.add(clean)
    }
  }
  return ALL_RECRUITING_PLATFORMS.filter((p) => present.has(p))
}

export function getEnabledPlatforms(disabledPlatforms?: readonly PlatformId[] | null): PlatformId[] {
  const disabledSet = new Set(normalizeDisabledPlatforms(disabledPlatforms))
  return ALL_RECRUITING_PLATFORMS.filter((p) => !disabledSet.has(p))
}

export function isPlatformDisabled(
  platform: PlatformId,
  disabledPlatforms?: readonly PlatformId[] | null
): boolean {
  if (!Array.isArray(disabledPlatforms) || disabledPlatforms.length === 0) return false
  return disabledPlatforms.includes(platform)
}

export function resolvePlatformFromBotHandle(rawHandle: string | null | undefined): PlatformId | null {
  if (typeof rawHandle !== 'string') return null
  const clean = rawHandle.trim().replace(/^@+/, '').toLowerCase()
  if (!clean) return null
  return BOT_HANDLE_TO_PLATFORM[clean] ?? null
}

export function formatPlatformDisabledMessage(
  platform: PlatformId,
  disabledPlatforms?: readonly PlatformId[] | null
): string {
  const targetLabel = PLATFORM_DISPLAY_LABELS[platform]
  const enabledLabels = getEnabledPlatforms(disabledPlatforms).map((p) => PLATFORM_DISPLAY_LABELS[p])
  if (enabledLabels.length > 0) {
    return `当前设备暂未开放「${targetLabel}」渠道，目前仅开放 ${enabledLabels.join('、')}。`
  }
  return `当前设备暂未开放「${targetLabel}」渠道。`
}

export const ACCOUNT_SLOT_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,23}$/

export const RESERVED_ACCOUNT_SLOT_IDS: ReadonlySet<string> = new Set([
  'default',
  'all',
  'auto',
  'common',
  'slots',
  'beisen',
  'zhiyu',
  'commission'
])

export const RECRUIT_PERSISTENT_PARTITION_PATTERN =
  /^persist:dsh-recruit-(zhiyu|beisen|(?:liepin|boss|zhilian|51job)(?:-[a-z0-9][a-z0-9-]{0,23})?)$/

export const RECRUIT_REMOVABLE_SLOT_PARTITION_PATTERN =
  /^persist:dsh-recruit-(liepin|boss|zhilian|51job)-[a-z0-9][a-z0-9-]{0,23}$/

const RECRUIT_PLATFORM_ROOT_DOMAINS: Readonly<Record<string, string>> = {
  liepin: 'liepin.com',
  boss: 'zhipin.com',
  zhilian: 'zhaopin.com',
  '51job': '51job.com',
  beisen: 'italent.cn'
}

export function isValidSecondaryAccountSlotId(accountId: string): boolean {
  const trimmed = accountId.trim()
  if (!ACCOUNT_SLOT_ID_PATTERN.test(trimmed)) return false
  return !RESERVED_ACCOUNT_SLOT_IDS.has(trimmed)
}

export function isValidAccountSlotId(accountId: string): boolean {
  const trimmed = accountId.trim()
  return trimmed === DEFAULT_ACCOUNT_SLOT_ID || isValidSecondaryAccountSlotId(trimmed)
}

export function normalizeSlotId(accountId?: string | null): string {
  const trimmed = typeof accountId === 'string' ? accountId.trim() : ''
  return trimmed.length > 0 ? trimmed : DEFAULT_ACCOUNT_SLOT_ID
}

export function makeChannelSlotKey(platform: PlatformId, accountId?: string | null): ChannelSlotKey {
  return `${platform}:${normalizeSlotId(accountId)}`
}

export function parseChannelSlotKey(
  slotKey: string
): { platform: PlatformId; accountId: string } | null {
  const idx = slotKey.indexOf(':')
  if (idx <= 0) return null
  const platform = slotKey.slice(0, idx)
  const accountId = slotKey.slice(idx + 1)
  if (platform !== 'liepin' && platform !== 'boss' && platform !== 'zhilian' && platform !== '51job') {
    return null
  }
  if (!isValidAccountSlotId(accountId)) return null
  return { platform, accountId }
}

export function buildChannelSlotPartition(
  platform: PlatformId,
  accountId?: string | null
): string {
  const slotId = normalizeSlotId(accountId)
  if (slotId === DEFAULT_ACCOUNT_SLOT_ID) {
    return `persist:dsh-recruit-${platform}`
  }
  if (!isValidSecondaryAccountSlotId(slotId)) {
    throw new Error(`INVALID_ACCOUNT_SLOT_ID: ${slotId}`)
  }
  return `persist:dsh-recruit-${platform}-${slotId}`
}

export function resolveRecruitSnapshotDomainForPartition(partition: string): string | undefined {
  if (!RECRUIT_PERSISTENT_PARTITION_PATTERN.test(partition)) return undefined
  const suffix = partition.slice('persist:dsh-recruit-'.length)
  if (suffix === 'zhiyu') return undefined
  if (suffix === 'beisen') return RECRUIT_PLATFORM_ROOT_DOMAINS.beisen
  const match = /^(liepin|boss|zhilian|51job)(?:-[a-z0-9][a-z0-9-]{0,23})?$/.exec(suffix)
  return match ? RECRUIT_PLATFORM_ROOT_DOMAINS[match[1]] : undefined
}

export function isRemovableSlotPartition(partition: string): boolean {
  const match = RECRUIT_REMOVABLE_SLOT_PARTITION_PATTERN.exec(partition)
  if (!match) return false
  const suffix = partition.slice(`persist:dsh-recruit-${match[1]}-`.length)
  return isValidSecondaryAccountSlotId(suffix)
}

export function createDefaultAccountSlotConfig(createdAt = new Date().toISOString()): ChannelAccountSlotConfig {
  return {
    accountId: DEFAULT_ACCOUNT_SLOT_ID,
    label: '主账号',
    isDefault: true,
    createdAt
  }
}

export function normalizeChannelAccountSlots(
  rawSlots?: readonly ChannelAccountSlotConfig[] | null,
  fallbackCreatedAt = new Date().toISOString()
): ChannelAccountSlotConfig[] {
  const seen = new Set<string>()
  const normalized: ChannelAccountSlotConfig[] = []
  for (const item of rawSlots ?? []) {
    if (!item || typeof item.accountId !== 'string') continue
    const id = item.accountId.trim()
    if (!isValidAccountSlotId(id) || seen.has(id)) continue
    seen.add(id)
    const label =
      typeof item.label === 'string' && item.label.trim().length > 0
        ? item.label.trim().slice(0, 40)
        : id === DEFAULT_ACCOUNT_SLOT_ID
          ? '主账号'
          : id
    normalized.push({
      accountId: id,
      label,
      ...(item.labelCustomized !== undefined ? { labelCustomized: Boolean(item.labelCustomized) } : {}),
      isDefault: Boolean(item.isDefault),
      createdAt:
        typeof item.createdAt === 'string' && item.createdAt.trim()
          ? item.createdAt.trim()
          : fallbackCreatedAt
    })
    if (normalized.length >= MAX_CHANNEL_ACCOUNT_SLOTS) break
  }

  if (!seen.has(DEFAULT_ACCOUNT_SLOT_ID)) {
    normalized.unshift(createDefaultAccountSlotConfig(fallbackCreatedAt))
    if (normalized.length > MAX_CHANNEL_ACCOUNT_SLOTS) {
      normalized.length = MAX_CHANNEL_ACCOUNT_SLOTS
    }
  }

  // Ensure exactly one default slot
  const defaultIdx = normalized.findIndex((s) => s.isDefault)
  const effectiveDefaultIdx = defaultIdx >= 0 ? defaultIdx : 0
  return normalized.map((s, idx) => ({
    ...s,
    isDefault: idx === effectiveDefaultIdx
  }))
}

export function nextSecondaryAccountSlotId(existing: readonly ChannelAccountSlotConfig[]): string {
  const used = new Set(existing.map((s) => s.accountId))
  for (let n = 2; n <= 99; n += 1) {
    const candidate = `slot-${n}`
    if (!used.has(candidate)) return candidate
  }
  throw new Error('ACCOUNT_SLOT_LIMIT_EXCEEDED: 无法分配新的账号槽位 ID')
}

export const DEFAULT_CHANNEL_REGISTRY: readonly ChannelDescriptor[] = Object.freeze([
  {
    platform: 'liepin',
    label: '猎聘',
    shortLabel: '猎聘',
    partition: 'persist:dsh-recruit-liepin',
    allowedDomains: ['liepin.com'],
    availability: 'enabled',
    homeUrl: 'https://lpt.liepin.com/recommend',
    loginUrl: 'https://lpt.liepin.com/',
    description: '已启用：持久化分区 persist:dsh-recruit-liepin + 单向只读快照同步 + 人机互斥锁'
  },
  {
    platform: 'boss',
    label: 'BOSS直聘',
    shortLabel: 'BOSS',
    partition: 'persist:dsh-recruit-boss',
    allowedDomains: ['zhipin.com'],
    availability: 'enabled',
    homeUrl: 'https://www.zhipin.com/web/chat/recommend',
    loginUrl: 'https://www.zhipin.com/web/user/',
    description: '已启用：持久化分区 persist:dsh-recruit-boss + 单向只读快照同步 + 人机互斥锁'
  },
  {
    platform: 'zhilian',
    label: '智联招聘',
    shortLabel: '智联',
    partition: 'persist:dsh-recruit-zhilian',
    allowedDomains: ['zhaopin.com'],
    availability: 'enabled',
    homeUrl: 'https://rd6.zhaopin.com/',
    loginUrl: 'https://rd6.zhaopin.com/',
    description: '已启用：持久化分区 persist:dsh-recruit-zhilian + 单向只读快照同步 + 人机互斥锁'
  },
  {
    platform: '51job',
    label: '前程无忧',
    shortLabel: '51job',
    partition: 'persist:dsh-recruit-51job',
    allowedDomains: ['51job.com'],
    availability: 'enabled',
    homeUrl: 'https://ehire.51job.com/',
    loginUrl: 'https://ehire.51job.com/',
    description: '已启用：持久化分区 persist:dsh-recruit-51job + 单向只读快照同步 + 人机互斥锁'
  }
])

export function getChannelDescriptor(platform: PlatformId): ChannelDescriptor {
  const found = DEFAULT_CHANNEL_REGISTRY.find((item) => item.platform === platform)
  if (!found) {
    throw new Error(`Unsupported platform: ${platform}`)
  }
  return found
}

export const BEISEN_CHANNEL_DESCRIPTOR: BeisenChannelDescriptor = Object.freeze({
  channel: 'beisen',
  label: '北森',
  shortLabel: '北森',
  partition: BEISEN_BROWSER_PARTITION,
  allowedDomains: Object.freeze(['italent.cn'] as const),
  availability: 'enabled',
  homeUrl: 'https://www.italent.cn/',
  loginUrl: 'https://www.italent.cn/Login',
  description: '已启用：持久化分区 persist:dsh-recruit-beisen + 单向只读快照同步 + 个人业务筛选通道'
})

export function getBeisenChannelDescriptor(): BeisenChannelDescriptor {
  return BEISEN_CHANNEL_DESCRIPTOR
}

export function isChannelLockedStatus(
  status:
    | Pick<ChannelSessionStatus, 'state' | 'officialViewLocked' | 'sessionTurnActive'>
    | null
    | undefined
): boolean {
  if (!status) return false
  return (
    status.state === 'ai_running' ||
    status.state === 'syncing_to_ai' ||
    status.state === 'pausing_ai' ||
    status.sessionTurnActive === true ||
    Boolean(status.officialViewLocked)
  )
}

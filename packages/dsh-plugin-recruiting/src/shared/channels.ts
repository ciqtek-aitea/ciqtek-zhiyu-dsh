import type { ChannelDescriptor, ChannelSessionStatus, PlatformId } from './types.js'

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

import {
  DEFAULT_ACCOUNT_SLOT_ID,
  makeChannelSlotKey
} from '../../shared/channels.js'
import type {
  ArchivedJobSnapshot,
  ChannelAccountSlotStatusView,
  ChannelSlotKey,
  PlatformId,
  ResolvedChannelAccountSlot
} from '../../shared/types.js'

export type AccountResolvedBy =
  | 'bot_binding'
  | 'explicit_id'
  | 'explicit_label'
  | 'explicit_fuzzy'
  | 'single_slot'
  | 'candidate_owner'
  | 'job_owner'
  | 'single_online'
  | 'default_fallback'

export interface AccountResolverCandidateSummary {
  accountId: string
  slotKey: ChannelSlotKey
  label: string
  accountName: string | null
  state: string
  isDefault: boolean
}

export interface ResolvedAccountInfo {
  platform: PlatformId
  accountId: string
  slotKey: ChannelSlotKey
  label: string
  accountName: string | null
  isDefault: boolean
  resolvedBy: AccountResolvedBy
  slot: ResolvedChannelAccountSlot
}

export type AccountResolutionResult =
  | {
      ok: true
      resolved: ResolvedAccountInfo
      /** Populated on read-only calls when multiple accounts are online and no account was specified. */
      otherOnlineAccounts?: AccountResolverCandidateSummary[]
    }
  | {
      ok: false
      code:
        | 'ACCOUNT_DISAMBIGUATION_REQUIRED'
        | 'ACCOUNT_AMBIGUOUS_MATCH'
        | 'ACCOUNT_NOT_FOUND'
      message: string
      remediation: string
      platform: PlatformId
      onlineAccounts: AccountResolverCandidateSummary[]
      allAccounts: AccountResolverCandidateSummary[]
    }

export interface ResolveAccountInput {
  platform: PlatformId
  account?: string | null
  /** Optional accountId bound to the calling dedicated specialist Bot (Tier 0 priority when `account` omitted). */
  boundAccountId?: string | null
  jobId?: string | null
  jobTitle?: string | null
  /** Optional unique accountIds that own the targeted candidate (from TalentPoolStore / CaptureBatchStore). */
  candidateOwnerAccountIds?: readonly string[]
  isWriteAction: boolean
  slots: readonly ResolvedChannelAccountSlot[]
  statuses: readonly ChannelAccountSlotStatusView[]
  syncedJobs?: readonly ArchivedJobSnapshot[]
}

export const WRITE_CHANNEL_TOOL_NAMES: ReadonlySet<string> = new Set([
  'recruit_channel_greet',
  'recruit_channel_send',
  'recruit_channel_request_attachment',
  'recruit_channel_accept_attachment',
  'recruit_channel_mark_read'
])

export function isWriteChannelTool(
  toolName: string,
  args?: Record<string, unknown> | null
): boolean {
  const clean = toolName.trim()
  if (WRITE_CHANNEL_TOOL_NAMES.has(clean)) return true
  if (clean === 'recruit_channel_resume' && args?.execute === true) return true
  if (clean === 'recruit_liepin_resume' && args?.execute === true) return true
  return false
}

function platformLabel(platform: PlatformId): string {
  switch (platform) {
    case 'liepin':
      return '猎聘'
    case 'boss':
      return 'BOSS直聘'
    case 'zhilian':
      return '智联招聘'
    case '51job':
      return '前程无忧'
  }
}

function toCandidateSummary(
  view: ChannelAccountSlotStatusView
): AccountResolverCandidateSummary {
  return {
    accountId: view.accountId,
    slotKey: view.slotKey,
    label: view.label,
    accountName: view.accountName,
    state: view.state,
    isDefault: view.isDefault
  }
}

function normalizeText(value: string | null | undefined): string {
  return typeof value === 'string' ? value.trim().toLowerCase() : ''
}

function formatAccountDisplay(view: ChannelAccountSlotStatusView): string {
  if (view.accountName && view.accountName !== view.label) {
    return `${view.label}（${view.accountName}）`
  }
  return view.accountName || view.label || view.accountId
}

export function resolveChannelAccount(input: ResolveAccountInput): AccountResolutionResult {
  const { platform, isWriteAction, slots, statuses } = input
  const label = platformLabel(platform)
  const slotById = new Map<string, ResolvedChannelAccountSlot>(
    slots.map((s) => [s.accountId, s])
  )
  const statusById = new Map<string, ChannelAccountSlotStatusView>(
    statuses.map((s) => [s.accountId, s])
  )

  const orderedViews: ChannelAccountSlotStatusView[] = slots.map((slot) => {
    const existing = statusById.get(slot.accountId)
    if (existing) return existing
    return {
      platform,
      accountId: slot.accountId,
      slotKey: slot.slotKey,
      label: slot.label,
      isDefault: slot.isDefault,
      createdAt: slot.createdAt,
      partition: slot.partition,
      state: 'logged_out',
      accountName: null,
      remoteAccountId: null,
      companyName: null,
      isAiRunning: false,
      hasHold: false,
      status: {
        platform,
        slotId: slot.accountId,
        slotKey: slot.slotKey,
        accountLabel: slot.label,
        partition: slot.partition,
        isDefault: slot.isDefault,
        state: 'logged_out',
        accountName: null,
        accountId: null,
        companyName: null,
        quotaSummary: null,
        interventionReason: null,
        interventionCode: null,
        aiStartedAt: null,
        lastSyncedAt: null,
        officialViewLocked: false,
        protocolAllowed: false,
        sessionTurnActive: false,
        updatedAt: new Date().toISOString()
      }
    }
  })

  const onlineViews = orderedViews.filter((v) => v.state !== 'logged_out')
  const onlineSummaries = onlineViews.map(toCandidateSummary)
  const allSummaries = orderedViews.map(toCandidateSummary)

  const buildSuccess = (
    view: ChannelAccountSlotStatusView,
    resolvedBy: AccountResolvedBy,
    otherOnlineAccounts?: AccountResolverCandidateSummary[]
  ): AccountResolutionResult => {
    const slot = slotById.get(view.accountId)!
    return {
      ok: true,
      resolved: {
        platform,
        accountId: slot.accountId,
        slotKey: slot.slotKey,
        label: view.label,
        accountName: view.accountName,
        isDefault: slot.isDefault,
        resolvedBy,
        slot
      },
      ...(otherOnlineAccounts && otherOnlineAccounts.length > 0 ? { otherOnlineAccounts } : {})
    }
  }

  // Tier 0: Bound dedicated specialist Bot session omitting `account` -> deterministic lock to bound slot
  const rawQuery = typeof input.account === 'string' ? input.account.trim() : ''
  const cleanBoundAccountId = typeof input.boundAccountId === 'string' ? input.boundAccountId.trim() : ''
  if (!rawQuery && cleanBoundAccountId) {
    const boundView = orderedViews.find((v) => v.accountId === cleanBoundAccountId)
    if (boundView) {
      return buildSuccess(boundView, 'bot_binding')
    }
  }

  // Tier 1: Explicit `account` provided
  if (rawQuery) {
    const q = rawQuery.toLowerCase()
    // 1a. Exact slot accountId or full slotKey match
    const byExactId = orderedViews.filter(
      (v) => v.accountId.toLowerCase() === q || v.slotKey.toLowerCase() === q
    )
    if (byExactId.length === 1) {
      return buildSuccess(byExactId[0], 'explicit_id')
    }

    // 1b. Exact case-insensitive match on label, accountName, or remoteAccountId
    const byExactName = orderedViews.filter(
      (v) =>
        normalizeText(v.label) === q ||
        normalizeText(v.accountName) === q ||
        normalizeText(v.remoteAccountId) === q
    )
    if (byExactName.length === 1) {
      return buildSuccess(byExactName[0], 'explicit_label')
    }
    if (byExactName.length > 1) {
      const names = byExactName.map(formatAccountDisplay).join('、')
      return {
        ok: false,
        code: 'ACCOUNT_AMBIGUOUS_MATCH',
        message: `${label}下存在多个与「${rawQuery}」匹配的账号（${names}），请明确指定具体账号。`,
        remediation: `请向 HR 确认要使用的具体${label}账号（候选：${names}），并在 account 参数中传入明确名称或槽位 ID。`,
        platform,
        onlineAccounts: onlineSummaries,
        allAccounts: allSummaries
      }
    }

    // 1c. Substring case-insensitive match on label or accountName
    const byFuzzy = orderedViews.filter(
      (v) =>
        (normalizeText(v.label).length > 0 && normalizeText(v.label).includes(q)) ||
        (normalizeText(v.accountName).length > 0 && normalizeText(v.accountName).includes(q))
    )
    if (byFuzzy.length === 1) {
      return buildSuccess(byFuzzy[0], 'explicit_fuzzy')
    }
    if (byFuzzy.length > 1) {
      const names = byFuzzy.map(formatAccountDisplay).join('、')
      return {
        ok: false,
        code: 'ACCOUNT_AMBIGUOUS_MATCH',
        message: `${label}下有多个账号包含「${rawQuery}」（${names}），请进一步明确具体账号。`,
        remediation: `请向 HR 确认具体使用哪一个${label}账号（候选：${names}）。`,
        platform,
        onlineAccounts: onlineSummaries,
        allAccounts: allSummaries
      }
    }

    const availableText = orderedViews.map(formatAccountDisplay).join('、')
    return {
      ok: false,
      code: 'ACCOUNT_NOT_FOUND',
      message: `未在${label}找到名为「${rawQuery}」的账号。当前可用账号：${availableText || '无'}。`,
      remediation: `请先调用 recruit_channel_accounts 查看${label}已配置账号列表，再传入正确的账号名称或备注名。`,
      platform,
      onlineAccounts: onlineSummaries,
      allAccounts: allSummaries
    }
  }

  // Tier 2: Omitted `account` and platform has only 1 configured slot -> auto-route
  if (orderedViews.length <= 1) {
    const only = orderedViews[0]
    if (only) {
      return buildSuccess(only, 'single_slot')
    }
    const fallbackSlot: ResolvedChannelAccountSlot = {
      platform,
      accountId: DEFAULT_ACCOUNT_SLOT_ID,
      slotKey: makeChannelSlotKey(platform, DEFAULT_ACCOUNT_SLOT_ID),
      label: '主账号',
      isDefault: true,
      createdAt: new Date().toISOString(),
      partition: `persist:dsh-recruit-${platform}`,
      workspaceDir: '',
      sessionPath: ''
    }
    return {
      ok: true,
      resolved: {
        platform,
        accountId: DEFAULT_ACCOUNT_SLOT_ID,
        slotKey: fallbackSlot.slotKey,
        label: '主账号',
        accountName: null,
        isDefault: true,
        resolvedBy: 'single_slot',
        slot: fallbackSlot
      }
    }
  }

  // Tier 2.5: Omitted `account`, multiple slots, AND candidate owner lookup uniquely identifies an online account
  if (Array.isArray(input.candidateOwnerAccountIds) && input.candidateOwnerAccountIds.length > 0) {
    const onlineIdSet = new Set(onlineViews.map((v) => v.accountId))
    const uniqueOnlineOwners = [
      ...new Set(
        input.candidateOwnerAccountIds
          .map((id) => (id?.trim() ? id.trim() : DEFAULT_ACCOUNT_SLOT_ID))
          .filter((id) => onlineIdSet.has(id))
      )
    ]
    if (uniqueOnlineOwners.length === 1) {
      const ownerView = orderedViews.find((v) => v.accountId === uniqueOnlineOwners[0])
      if (ownerView) {
        return buildSuccess(ownerView, 'candidate_owner')
      }
    }
  }

  // Tier 3: Omitted `account`, multiple slots, AND `jobId` or `jobTitle` provided -> unique online job owner
  const cleanJobId = normalizeText(input.jobId)
  const cleanJobTitle = normalizeText(input.jobTitle)
  if ((cleanJobId || cleanJobTitle) && Array.isArray(input.syncedJobs) && input.syncedJobs.length > 0) {
    const onlineIdSet = new Set(onlineViews.map((v) => v.accountId))
    const activePlatformJobs = input.syncedJobs.filter(
      (j) => j.platform === platform && j.jobStatus === 'active'
    )
    const matchedSlotIds = new Set<string>()
    if (cleanJobId) {
      for (const job of activePlatformJobs) {
        const ownerId = job.accountId?.trim() || DEFAULT_ACCOUNT_SLOT_ID
        if (!onlineIdSet.has(ownerId)) continue
        if (normalizeText(job.jobId) === cleanJobId) {
          matchedSlotIds.add(ownerId)
        }
      }
    }
    if (matchedSlotIds.size === 0 && cleanJobTitle) {
      for (const job of activePlatformJobs) {
        const ownerId = job.accountId?.trim() || DEFAULT_ACCOUNT_SLOT_ID
        if (!onlineIdSet.has(ownerId)) continue
        const jt = normalizeText(job.jobTitle)
        if (jt === cleanJobTitle || jt.includes(cleanJobTitle) || cleanJobTitle.includes(jt)) {
          matchedSlotIds.add(ownerId)
        }
      }
    }
    if (matchedSlotIds.size === 1) {
      const uniqueOwnerId = [...matchedSlotIds][0]
      const ownerView = orderedViews.find((v) => v.accountId === uniqueOwnerId)
      if (ownerView) {
        return buildSuccess(ownerView, 'job_owner')
      }
    }
  }

  // Tier 4: Omitted `account`, multiple slots, no unique job owner
  if (isWriteAction) {
    const targetList = onlineViews.length > 0 ? onlineViews : orderedViews
    const displayList = targetList.map(formatAccountDisplay).join('、')
    return {
      ok: false,
      code: 'ACCOUNT_DISAMBIGUATION_REQUIRED',
      message: `${label}当前配置了多个账号（${displayList}），执行外发/写操作前必须明确指定账号，已拒绝盲发。`,
      remediation: `请先向 HR 确认本次操作要使用哪一个${label}账号（可选：${displayList}），或确认是否全部账号逐一执行；获得明确回复后携带 account 参数重新调用。`,
      platform,
      onlineAccounts: onlineSummaries,
      allAccounts: allSummaries
    }
  }

  // Read-only with single online slot -> auto-route
  if (onlineViews.length === 1) {
    return buildSuccess(onlineViews[0], 'single_online')
  }

  // Read-only with multiple online slots (or all offline) -> fallback to default online/default slot with hint
  const defaultOnline =
    onlineViews.find((v) => v.isDefault) ??
    onlineViews[0] ??
    orderedViews.find((v) => v.isDefault) ??
    orderedViews[0]
  const others = onlineSummaries.filter((c) => c.accountId !== defaultOnline.accountId)
  return buildSuccess(defaultOnline, 'default_fallback', others)
}

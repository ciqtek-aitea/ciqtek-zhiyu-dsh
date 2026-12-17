import {
  buildDisambiguatedPlatformAccountProjections,
  findConfiguredAccountSlot,
  normalizeAccountId,
  resolveBaseAccountDisplayName
} from '../../shared/account-display.js'
import type {
  ArchivedJobSnapshot,
  AvailableJobOption,
  CaptureBatchListResponse,
  CaptureBatchView,
  ConfiguredAccountsByPlatform,
  HistoricalStandardEntry,
  JobPromptListResponse,
  JobPromptRecord,
  PlatformId,
  ReviewCandidate
} from '../../shared/types.js'
import type { ChannelSessionCoordinator } from './channel-coordinator.js'
import type { ConfigStore } from './config-store.js'

/**
 * Builds the read-only `configuredAccounts` projection snapshot for all enabled platforms
 * (strictly omitting device-disabled platforms).
 */
export async function buildConfiguredAccountsSnapshot(deps: {
  configStore: ConfigStore
  coordinator?: ChannelSessionCoordinator | null
}): Promise<ConfiguredAccountsByPlatform> {
  const enabledPlatforms = deps.configStore.getEnabledPlatformsSync()
  const allSlots = await deps.configStore.listAllAccountSlots().catch(() => null)
  const result: ConfiguredAccountsByPlatform = {}

  for (const platform of enabledPlatforms) {
    const slots = allSlots?.[platform] ?? []
    if (slots.length === 0) continue
    result[platform] = buildDisambiguatedPlatformAccountProjections(
      slots.map((slot) => {
        const liveStatus = deps.coordinator?.getStatus(platform, slot.accountId)
        return {
          platform,
          accountId: slot.accountId,
          accountLabel: slot.label,
          labelCustomized: slot.labelCustomized,
          accountName: liveStatus?.accountName ?? null,
          isDefault: slot.isDefault,
          state: liveStatus?.state ?? 'human_gui'
        }
      })
    )
  }

  return result
}

function resolveAccountProjectionFields(
  platform: PlatformId,
  accountId: string | null | undefined,
  existingLabel: string | null | undefined,
  existingName: string | null | undefined,
  configuredAccounts: ConfiguredAccountsByPlatform
): {
  accountName?: string | null
  accountLabel?: string | null
  accountDisplayName?: string | null
} {
  const slot = findConfiguredAccountSlot(configuredAccounts, platform, accountId)
  const effectiveName = slot?.accountName ?? existingName ?? null
  const effectiveLabel = existingLabel?.trim() || slot?.accountLabel || null
  const effectiveDisplayName =
    slot?.displayName ??
    resolveBaseAccountDisplayName({
      accountName: effectiveName,
      accountLabel: effectiveLabel,
      accountId: normalizeAccountId(accountId)
    })
  return {
    ...(effectiveName ? { accountName: effectiveName } : {}),
    ...(effectiveLabel ? { accountLabel: effectiveLabel } : {}),
    ...(effectiveDisplayName ? { accountDisplayName: effectiveDisplayName } : {})
  }
}

/**
 * Read-only enrichment for `CaptureBatchListResponse`: backfills real-time `accountName`,
 * `accountLabel`, and disambiguated `accountDisplayName` on batches & candidates without
 * mutating persisted disk records.
 */
export function enrichCaptureBatchListWithAccounts<T extends CaptureBatchListResponse>(
  list: T,
  configuredAccounts: ConfiguredAccountsByPlatform
): T {
  const enrichedBatches: CaptureBatchView[] = list.batches.map((batch) => {
    const batchAccMeta = resolveAccountProjectionFields(
      batch.platform,
      batch.accountId,
      batch.accountLabel,
      batch.accountName,
      configuredAccounts
    )
    const enrichedCandidates: ReviewCandidate[] = batch.candidates.map((cand) => {
      const candPlatform = cand.platform ?? batch.platform
      const candAccountId = cand.accountId ?? batch.accountId
      const candAccMeta = resolveAccountProjectionFields(
        candPlatform,
        candAccountId,
        cand.accountLabel ?? batch.accountLabel,
        cand.accountName ?? batch.accountName,
        configuredAccounts
      )
      return {
        ...cand,
        ...candAccMeta
      }
    })
    return {
      ...batch,
      ...batchAccMeta,
      candidates: enrichedCandidates
    }
  })

  return {
    ...list,
    batches: enrichedBatches,
    configuredAccounts
  }
}

function enrichJobRecord<T extends JobPromptRecord | AvailableJobOption | HistoricalStandardEntry | ArchivedJobSnapshot>(
  record: T,
  configuredAccounts: ConfiguredAccountsByPlatform
): T {
  if (record.platform === 'all') return record
  const meta = resolveAccountProjectionFields(
    record.platform,
    record.accountId,
    record.accountLabel,
    record.accountName,
    configuredAccounts
  )
  return {
    ...record,
    ...meta
  }
}

/**
 * Read-only enrichment for `JobPromptListResponse`: attaches `configuredAccounts` and backfills
 * live real names & disambiguated display names across active items, availableJobs,
 * historicalStandards, and archivedJobs.
 */
export function enrichJobPromptListWithAccounts(
  payload: JobPromptListResponse,
  configuredAccounts: ConfiguredAccountsByPlatform
): JobPromptListResponse {
  return {
    ...payload,
    items: payload.items.map((item) => enrichJobRecord(item, configuredAccounts)),
    availableJobs: payload.availableJobs.map((opt) => enrichJobRecord(opt, configuredAccounts)),
    ...(payload.historicalStandards
      ? {
          historicalStandards: payload.historicalStandards.map((hist) =>
            enrichJobRecord(hist, configuredAccounts)
          )
        }
      : {}),
    ...(payload.archivedJobs
      ? {
          archivedJobs: payload.archivedJobs.map((arch) =>
            enrichJobRecord(arch, configuredAccounts)
          )
        }
      : {}),
    matched: payload.matched ? enrichJobRecord(payload.matched, configuredAccounts) : null,
    configuredAccounts
  }
}

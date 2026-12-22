import {
  buildDisambiguatedPlatformAccountProjections,
  findConfiguredAccountSlot,
  normalizeAccountId,
  resolveBaseAccountDisplayName
} from '../../shared/account-display.js'
import { makeChannelSlotKey } from '../../shared/channels.js'
import type {
  ArchivedJobSnapshot,
  AvailableJobOption,
  CaptureBatchListResponse,
  CaptureBatchView,
  ConfiguredAccountHealthStatus,
  ConfiguredAccountLoginState,
  ConfiguredAccountWriteBlockKind,
  ConfiguredAccountsByPlatform,
  HistoricalStandardEntry,
  JobPromptListResponse,
  JobPromptRecord,
  PlatformId,
  ReviewCandidate
} from '../../shared/types.js'
import {
  inspectPlatformStopFile,
  type ChannelSessionCoordinator
} from './channel-coordinator.js'
import type { ConfigStore } from './config-store.js'
import {
  formatLockTelemetrySummary,
  inspectSlotLocksAndIntents,
  isWriteLockErrorCode,
  mergeSlotLockInspections,
  type SlotLockInspectionResult
} from './lock-inspector.js'

/** Read-only lock & readiness snapshot shaped like upstream `recruit-zhilian doctor` output. */
export interface DoctorReadOnlyLockEntry {
  readonly name?: string
  readonly phase?: string | null
  readonly alive?: boolean | null
  readonly requiresManualReview?: boolean
  readonly requestId?: string | null
  readonly action?: string | null
}

export interface DoctorReadOnlySnapshot {
  readonly ready?: boolean
  readonly locks?: readonly DoctorReadOnlyLockEntry[]
  readonly unresolvedRequests?: readonly { requestId?: string | null; action?: string | null; status?: string | null }[]
}

const AUTH_EXPIRED_CODE_RE =
  /(?:LOGIN|AUTH|EXPIRED|SESSION_REQUIRED|SESSION_INVALID|IDENTITY_UNVERIFIED|IDENTITY_CONFLICT|IDENTITY_MISSING|RELOGIN_REQUIRED|COOKIE|401|UNAUTHORIZED)/i

/**
 * Builds the read-only `configuredAccounts` projection snapshot for all enabled platforms
 * (strictly omitting device-disabled platforms) while aggregating 0-network disk lock/stop
 * telemetry & optional read-only doctor snapshots so write-blocked or risk-held slots are
 * NEVER misreported as healthy or schedulable even when logged in (Item #558 P1-4).
 */
export async function buildConfiguredAccountsSnapshot(deps: {
  configStore: ConfigStore
  coordinator?: ChannelSessionCoordinator | null
  /** Optional read-only doctor snapshots keyed by `<platform>:<accountId>` (e.g. `zhilian:slot-2`). */
  doctorSnapshots?: Readonly<Record<string, DoctorReadOnlySnapshot | undefined>>
  /** Optional injectable PID liveness checker for deterministic lock-exposure tests. */
  isPidAlive?: (pid: number) => boolean
  /** Optional injectable clock for deterministic tests. */
  now?: () => number
}): Promise<ConfiguredAccountsByPlatform> {
  const enabledPlatforms = deps.configStore.getEnabledPlatformsSync()
  const allSlots = await deps.configStore.listAllAccountSlots().catch(() => null)
  const stateRootOverride = deps.coordinator?.getPlatformStateRoot() ?? null
  const result: ConfiguredAccountsByPlatform = {}

  for (const platform of enabledPlatforms) {
    const slots = allSlots?.[platform] ?? []
    if (slots.length === 0) continue
    const projectedSlots = await Promise.all(
      slots.map(async (slot) => {
        const slotKey = makeChannelSlotKey(platform, slot.accountId)
        const liveStatus = deps.coordinator?.getStatus(platform, slot.accountId)
        const resolvedDirs = deps.coordinator?.resolveEffectiveSlotStateDirs
          ? await deps.coordinator.resolveEffectiveSlotStateDirs(slotKey)
          : {
              primaryDir: deps.coordinator?.getSlotStateDir(slotKey) ?? slot.stateRoot,
              allDirs: [deps.coordinator?.getSlotStateDir(slotKey) ?? slot.stateRoot].filter(
                (d): d is string => Boolean(d)
              ),
              bindingError: null
            }
        const slotDir = resolvedDirs.primaryDir
        const slotWorkspace = deps.coordinator?.getSlotWorkspaceDir?.(slotKey) ?? slot.workspaceDir
        const doctor = deps.doctorSnapshots?.[slotKey]

        const inspectEffectiveDirs = async (): Promise<SlotLockInspectionResult | null> => {
          if (resolvedDirs.allDirs.length === 0) return null
          const results = await Promise.all(
            resolvedDirs.allDirs.map((dirPath) =>
              inspectSlotLocksAndIntents(dirPath, {
                platform,
                workspaceDir: slotWorkspace,
                isPidAlive: deps.isPidAlive,
                now: deps.now
              })
            )
          )
          const merged = results.length === 1 ? results[0]! : mergeSlotLockInspections(results)
          if (resolvedDirs.bindingError && !merged.sqliteInspectionError) {
            return { ...merged, sqliteInspectionError: resolvedDirs.bindingError }
          }
          return merged
        }

        let platformStopReadError: string | null = null
        const inspectEffectiveStop = async () => {
          for (const dirPath of resolvedDirs.allDirs) {
            try {
              const stop = await inspectPlatformStopFile(
                platform,
                stateRootOverride,
                slot.accountId,
                dirPath,
                {
                  boundStateDir: dirPath !== slot.stateRoot ? dirPath : null,
                  disableAllBindingsScan: true
                }
              )
              if (stop) return stop
            } catch (err) {
              platformStopReadError = err instanceof Error ? err.message : String(err)
              return null
            }
          }
          try {
            return await inspectPlatformStopFile(
              platform,
              stateRootOverride,
              slot.accountId,
              slotDir
            )
          } catch (err) {
            platformStopReadError = err instanceof Error ? err.message : String(err)
            return null
          }
        }

        const [lockInspection, platformStop] = await Promise.all([
          inspectEffectiveDirs().catch(() => null),
          inspectEffectiveStop()
        ])

        const interventionCode = liveStatus?.interventionCode ?? null
        const warningCode = liveStatus?.workspaceWarning?.code ?? null
        const isLiveWriteLockCode =
          isWriteLockErrorCode(interventionCode) || isWriteLockErrorCode(warningCode)

        // 1. Login state (strictly separated from write-block and risk-hold; disk 401 stop overrides stale human_gui!)
        let loginState: ConfiguredAccountLoginState = 'unknown'
        if (platformStop?.isSessionExpiryOnly === true) {
          loginState = 'logged_out'
        } else if (!liveStatus) {
          loginState = 'unknown'
        } else if (liveStatus.state === 'logged_out') {
          loginState = 'logged_out'
        } else if (
          liveStatus.state === 'human_gui' ||
          liveStatus.state === 'ai_running' ||
          liveStatus.state === 'syncing_to_ai'
        ) {
          if (warningCode && AUTH_EXPIRED_CODE_RE.test(warningCode)) {
            loginState = 'logged_out'
          } else if (
            warningCode === 'BOSS_SLOT_COEXISTENCE_MISMATCH' &&
            !liveStatus.accountId &&
            !liveStatus.accountName
          ) {
            loginState = 'unknown'
          } else {
            loginState = 'logged_in'
          }
        } else if (liveStatus.state === 'intervention_required') {
          if (interventionCode && AUTH_EXPIRED_CODE_RE.test(interventionCode)) {
            loginState = 'logged_out'
          } else if (liveStatus.accountName || liveStatus.accountId) {
            loginState = 'logged_in'
          } else {
            loginState = 'unknown'
          }
        }

        // 2. Risk hold (non-session-expiry platform-stop.json or risk intervention)
        const hasDiskRiskStop = Boolean(platformStop && !platformStop.isSessionExpiryOnly)
        const hasLiveRiskHold = Boolean(
          liveStatus?.workspaceWarning?.isRiskHold ||
            liveStatus?.workspaceWarning?.canClearStop ||
            (liveStatus?.state === 'intervention_required' &&
              !isLiveWriteLockCode &&
              loginState !== 'logged_out')
        )
        const riskHold = hasDiskRiskStop || hasLiveRiskHold
        const riskCode = hasDiskRiskStop
          ? (platformStop?.code ?? 'PLATFORM_STOP_PRESENT')
          : hasLiveRiskHold
            ? (interventionCode ?? warningCode ?? 'INTERVENTION_REQUIRED')
            : null

        // 3. Write block aggregation (disk locks/intents + PID-less write locks + SQLite/WAL/corrupt errors + doctor + live warning)
        const staleLock =
          lockInspection?.staleLocks[0] ??
          lockInspection?.locks.find(
            (l) =>
              (l.requiresManualReview || l.phase === 'write' || l.pid === null || l.unreadable) &&
              l.pidAlive !== true &&
              !l.suppressedSelfHealing &&
              !l.suppressedIdempotentMarkRead
          ) ??
          null
        const unresolvedIntent = lockInspection?.unresolvedIntents[0] ?? null
        const activeLock = lockInspection?.activePidLocks[0] ?? null
        const sqliteReadError =
          lockInspection?.sqliteInspectionError ??
          (platformStopReadError
            ? {
                code: 'SQLITE_READ_ERROR' as const,
                path: slotDir ?? '',
                message: `读取平台停机保护文件失败（${platformStopReadError}），保守阻断调度。`
              }
            : null)
        const hardSqliteReadError =
          sqliteReadError && sqliteReadError.code !== 'SQLITE_LEDGER_MISSING'
            ? sqliteReadError
            : null
        const missingLedgerError =
          sqliteReadError && sqliteReadError.code === 'SQLITE_LEDGER_MISSING'
            ? sqliteReadError
            : null

        const doctorManualLock =
          doctor?.locks?.find(
            (l) => l.requiresManualReview === true || (l.phase === 'write' && l.alive !== true)
          ) ?? null
        const doctorActiveLock =
          doctor?.locks?.find((l) => l.alive === true && l.phase === 'write') ??
          doctor?.locks?.find((l) => l.alive === true) ??
          null
        const doctorUnresolved = doctor?.unresolvedRequests?.[0] ?? null

        let writeBlocked = false
        let writeBlockKind: ConfiguredAccountWriteBlockKind = 'none'
        let writeBlockCode: string | null = null
        let writeBlockReason: string | null = null
        let requiresManualReview = false

        if (riskHold) {
          writeBlocked = true
          writeBlockKind = 'risk_hold'
          writeBlockCode = riskCode ?? 'RISK_HOLD'
          writeBlockReason =
            platformStop?.summary ??
            liveStatus?.interventionReason ??
            liveStatus?.workspaceWarning?.message ??
            '账号存在平台安全暂停/风控验证，需人工确认解除。'
          requiresManualReview = true
        } else if (staleLock || doctorManualLock) {
          writeBlocked = true
          writeBlockKind = 'stale_lock'
          const missingReqWriteFence = Boolean(
            (staleLock && staleLock.phase === 'write' && !staleLock.requestId) ||
              (doctorManualLock && !doctorManualLock.requestId)
          )
          writeBlockCode = 'ACCOUNT_LOCK_UNRESOLVED'
          writeBlockReason = staleLock
            ? missingReqWriteFence
              ? `存在写阶段遗留账号锁（缺少请求号，需人工核对写入结果，严禁自动清锁或重发；${formatLockTelemetrySummary(staleLock)}）`
              : `存在未释放写锁（${formatLockTelemetrySummary(staleLock)}），需人工核对写入结果后处理。`
            : missingReqWriteFence
              ? 'doctor 检测到写阶段残留账号锁且缺少请求号（原进程已退出），须人工核对写入结果，禁止自动清锁或重发。'
              : `doctor 检测到未释放写锁（requestId=${doctorManualLock?.requestId ?? '未知'}），须人工核对后处理。`
          requiresManualReview = true
        } else if (hardSqliteReadError) {
          writeBlocked = true
          writeBlockKind = 'unknown_read_error'
          writeBlockCode = hardSqliteReadError.code
          writeBlockReason = hardSqliteReadError.message
          requiresManualReview = true
        } else if (unresolvedIntent || doctorUnresolved) {
          writeBlocked = true
          writeBlockKind = 'unresolved_intent'
          const reqId = unresolvedIntent?.requestId ?? doctorUnresolved?.requestId ?? null
          const op = unresolvedIntent?.operation ?? doctorUnresolved?.action ?? '未知写操作'
          writeBlockCode = 'UNRESOLVED_REQUEST_INTENT'
          writeBlockReason = reqId
            ? `存在未决外部写入（${op}，requestId=${reqId}），写入结果未知前禁止新写入或自动重发。`
            : `存在未决外部写入（${op}，缺少请求号），须人工核对结果后处理。`
          requiresManualReview = true
        } else if (activeLock || doctorActiveLock) {
          writeBlocked = true
          writeBlockKind = 'active_lock'
          writeBlockCode = 'ACCOUNT_LOCKED'
          writeBlockReason = activeLock
            ? `当前有活跃进程持有账号写锁（${formatLockTelemetrySummary(activeLock)}），等待其自然结束。`
            : 'doctor 检测到活跃进程持有账号锁，暂不可并发调度。'
          requiresManualReview = false
        } else if (missingLedgerError) {
          writeBlocked = true
          writeBlockKind = 'unknown_read_error'
          writeBlockCode = missingLedgerError.code
          writeBlockReason = missingLedgerError.message
          requiresManualReview = true
        } else if (warningCode === 'BOSS_SLOT_COEXISTENCE_MISMATCH') {
          writeBlocked = true
          writeBlockKind = 'unresolved_intent'
          writeBlockCode = 'BOSS_SLOT_COEXISTENCE_MISMATCH'
          writeBlockReason =
            liveStatus?.workspaceWarning?.message ??
            'BOSS 共存凭证与当前槽位或账号不匹配，已阻断调度与外发，请完成单槽共存复验。'
          requiresManualReview = true
        } else if (isLiveWriteLockCode) {
          writeBlocked = true
          writeBlockKind = 'stale_lock'
          writeBlockCode = interventionCode ?? warningCode ?? 'ACCOUNT_LOCK_UNRESOLVED'
          writeBlockReason =
            liveStatus?.interventionReason ??
            liveStatus?.workspaceWarning?.message ??
            '账号存在写入阻塞，暂不可调度。'
          requiresManualReview = true
        } else if (doctor?.ready === false) {
          writeBlocked = true
          writeBlockKind = 'unresolved_intent'
          writeBlockCode = 'DOCTOR_NOT_READY'
          writeBlockReason = 'doctor 报告当前账号槽位未就绪，暂不可调度。'
          requiresManualReview = true
        }

        // 4. Unified health status & schedulability (NEVER report write-blocked or unknown as healthy!)
        let healthStatus: ConfiguredAccountHealthStatus
        if (riskHold) {
          healthStatus = 'risk_hold'
        } else if (writeBlockKind === 'unknown_read_error') {
          healthStatus = 'unknown'
        } else if (writeBlocked) {
          healthStatus = 'write_blocked'
        } else if (loginState === 'logged_out') {
          healthStatus = 'logged_out'
        } else if (loginState === 'unknown') {
          healthStatus = 'unknown'
        } else {
          healthStatus = 'healthy'
        }

        const schedulable = healthStatus === 'healthy'

        return {
          platform,
          accountId: slot.accountId,
          accountLabel: slot.label,
          labelCustomized: slot.labelCustomized,
          accountName: liveStatus?.accountName ?? null,
          isDefault: slot.isDefault,
          state: liveStatus?.state ?? 'human_gui',
          loginState,
          schedulable,
          riskHold,
          riskCode,
          writeBlocked,
          writeBlockKind,
          writeBlockCode,
          writeBlockReason,
          requiresManualReview,
          healthStatus
        }
      })
    )
    result[platform] = buildDisambiguatedPlatformAccountProjections(projectedSlots)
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

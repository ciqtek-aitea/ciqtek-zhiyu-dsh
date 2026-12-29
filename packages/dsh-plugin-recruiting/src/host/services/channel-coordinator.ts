import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash, randomInt, randomUUID } from 'node:crypto'
import fsSync from 'node:fs'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {
  DEFAULT_ACCOUNT_SLOT_ID,
  PLATFORM_DISABLED_ON_DEVICE_CODE,
  buildChannelSlotPartition,
  formatPlatformDisabledMessage,
  isChannelLockedStatus,
  makeChannelSlotKey,
  normalizeSlotId,
  parseChannelSlotKey
} from '../../shared/channels.js'
import { resolveSafeTempDir } from './safe-temp-dir.js'
import { evaluateBackgroundAutoReloginCandidate } from './auto-relogin-guard.js'
import {
  ensureBossChatCoexistenceReceiptForSlot,
  inspectExistingBossCoexistenceReceiptForSlot,
  reverifyBossChatCoexistenceReceiptForSlot,
  validateAuthoritativeWhoamiPayload,
  type ReverifyBossCoexistenceResult
} from './boss-coexistence-receipt.js'
import { DEFAULT_CHANNEL_REGISTRY, getChannelDescriptor } from '../../shared/schemas.js'
import type {
  BossPaidSearchApprovalMeta,
  BossPaidSearchPolicyMode,
  BrowserSessionSnapshot,
  ChannelClearDeadLockResult,
  ChannelControlState,
  ChannelDescriptor,
  ChannelInterventionKind,
  ChannelLockMode,
  ChannelQuotaSummary,
  ChannelReconcileStaleLockEvidence,
  ChannelReconcileStaleLockResult,
  ChannelSessionStatus,
  ChannelSlotKey,
  ChannelUpstreamErrorDetails,
  ChannelWorkspaceWarning,
  ClearDeadLockDisposition,
  ClearDeadLockResolvedDisposition,
  PlatformId,
  ResolvedChannelAccountSlot,
  SlotAiReadiness,
  StaleLockConfirmDisposition
} from '../../shared/types.js'
import {
  CANDIDATE_PRIOR_ACTION_SKIP_CODES,
  MULTI_DEVICE_COLLISION_SUSPECTED_CODE,
  NON_BLOCKING_DOCTOR_WARNING_CODES,
  ZHILIAN_ERROR_CIRCUIT_OPEN_CODE,
  archiveLockFileToResolved,
  auditAndSkipCorruptOrUnattributableHistory,
  autoHealZeroSideEffectSlotLocks,
  autoHealZhilianFreeGreetFalseAlarmStop,
  backupDeadLockArtifacts,
  computeLegacyCollisionEventKey,
  defaultIsPidAlive,
  formatLockTelemetrySummary,
  inspectLocalRequestAuditProof,
  inspectPlatformSqliteUnresolvedActions,
  inspectSlotLocksAndIntents,
  inspectSlotRiskHold,
  inspectZhilianHealthSignals,
  isActiveLiveLockError,
  isIdempotentReadStateOperation,
  isReadOnlyUnresolvedEvidence,
  isSelfHealingPacingLockReport,
  isWriteLockErrorCode,
  normalizeSafeCollisionEventId,
  settleDeadWriteLockOfflineOnDisk,
  settlePlatformSqliteUnresolvedActionsOffline,
  settlePreSubmissionIntentOfflineOnDisk,
  summarizeUnresolvedIntents,
  verifySqliteIntegrityReadOnly,
  type InspectedLockRecord,
  type InspectedSqliteUnresolvedAction,
  type InspectedUnresolvedIntent,
  type SlotLockInspectionResult
} from './lock-inspector.js'

export type ChannelTarget = PlatformId | ChannelSlotKey
import { assertSafePlatformStatePathInVitest } from './safe-temp-dir.js'
import {
  filterAndNormalizeBossCookies,
  filterAndNormalizeZhilianCookies,
  formatCookieHeader,
  syncBrowserSnapshotToPlatformFile,
  validateBossAuthCookies,
  validateZhilianAuthCookies,
  type ReadOnlyBrowserSessionSource
} from './liepin-cookie-bridge.js'
import {
  classifyPlatformSignal,
  defaultPlatformSessionPath,
  expandHomeDir,
  isProtectiveCooldownCode,
  isTransportErrorCodeOrMeta,
  readPlatformSessionCacheFromWorkspaceConfig,
  readSessionCacheFromWorkspaceConfig,
  upgradeLegacyWorkspaceActionPacing,
  type CliErrorMeta,
  type CliExecutionResult,
  type LiepinDoctorData,
  type LiepinDoctorIssue,
  type LiepinJobsData,
  type LiepinQuotaData,
  type LiepinWhoamiData,
  type LiepinWorkspaceInitData,
  type NodeCliRunner
} from './node-cli-runner.js'

export const AUTO_CLEAR_LOGIN_HOLD_NOTE =
  'DSH 浏览器单向同步最新登录态，自动解除旧会话 LIEPIN_LOGIN_REQUIRED 本地暂停'

const AUTO_CLEARABLE_HOLD_CODES = new Set(['LIEPIN_LOGIN_REQUIRED'])
export const RISK_BLOCKING_HOLD_CODES = new Set([
  '100715',
  'LIEPIN_RISK_BLOCKED',
  'LIEPIN_REJECTED',
  'LIEPIN_RATE_LIMITED',
  'LIEPIN_RATE_LIMITED_429',
  'LIEPIN_FORBIDDEN_403',
  'BOSS_RISK_CONFIRMATION_REQUIRED',
  'BOSS_RATE_LIMITED',
  'BOSS_PLATFORM_PAUSED',
  'BOSS_ACCOUNT_RISK_PAUSED',
  'ZHILIAN_RISK_BLOCKED',
  'ZHILIAN_RATE_LIMITED',
  'ZHILIAN_PLATFORM_PAUSED',
  'FIFTYONEJOB_RISK_BLOCKED',
  'FIFTYONEJOB_RATE_LIMITED',
  'RISK_VERIFICATION_REQUIRED',
  'RISK_BLOCKED',
  'RATE_LIMITED',
  'PLATFORM_STOPPED',
  'PLATFORM_PAUSED'
])

export const DEFAULT_HANDOVER_COOLDOWN_MIN_MS = 5_000
export const DEFAULT_HANDOVER_COOLDOWN_MAX_MS = 10_000
export const DEFAULT_WEBVIEW_ACTIVE_WINDOW_MS = 15_000
export const DEFAULT_WHOAMI_CACHE_TTL_MS = 120_000
export const DEFAULT_QUOTA_STALE_TTL_MS = 30 * 60_000
export const DEFAULT_POST_CLEAR_COOLDOWN_MIN_MS = 15_000
export const DEFAULT_POST_CLEAR_COOLDOWN_MAX_MS = 30_000

const ALLOWED_RECRUIT_PARTITION_RE = /^persist:dsh-recruit-(?:liepin|boss|zhilian|51job)(?:-[a-z0-9_-]{1,32})?$/

/**
 * Severs all active HTTP/2 & WebSocket connections on an Electron persistent recruiting partition
 * when running inside Electron's main process (`session.fromPartition(partition).closeAllConnections()`).
 * Gracefully degrades to a safe no-op in pure Node / test environments (zero diff on `patches/`).
 */
export async function disconnectElectronPartitionConnections(
  partition: string
): Promise<{ partition: string; disconnected: boolean; mode: 'electron_session' | 'noop' }> {
  const trimmed = String(partition ?? '').trim()
  if (!ALLOWED_RECRUIT_PARTITION_RE.test(trimmed)) {
    return { partition: trimmed, disconnected: false, mode: 'noop' }
  }
  try {
    const electronSpecifier = 'electron'
    const electronMod = (await import(electronSpecifier)) as {
      session?: {
        fromPartition?: (part: string) => { closeAllConnections?: () => Promise<void> | void }
      }
      default?: {
        session?: {
          fromPartition?: (part: string) => { closeAllConnections?: () => Promise<void> | void }
        }
      }
    }
    const sessionApi = electronMod?.session ?? electronMod?.default?.session
    if (typeof sessionApi?.fromPartition === 'function') {
      const ses = sessionApi.fromPartition(trimmed)
      if (typeof ses?.closeAllConnections === 'function') {
        await ses.closeAllConnections()
        return { partition: trimmed, disconnected: true, mode: 'electron_session' }
      }
    }
  } catch {
    // Non-Electron runtime (Node tests / standalone host): graceful no-op
  }
  return { partition: trimmed, disconnected: false, mode: 'noop' }
}

function sanitizeUpstreamDetails(
  raw: Record<string, unknown> | CliErrorMeta | null | undefined
): ChannelUpstreamErrorDetails | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const rec = raw as Record<string, unknown>
  const nestedDetails =
    rec.details && typeof rec.details === 'object' && !Array.isArray(rec.details)
      ? (rec.details as Record<string, unknown>)
      : null
  const nestedDiagnostics =
    rec.diagnostics && typeof rec.diagnostics === 'object' && !Array.isArray(rec.diagnostics)
      ? (rec.diagnostics as Record<string, unknown>)
      : null
  const pick = (k: string): unknown => nestedDetails?.[k] ?? nestedDiagnostics?.[k] ?? rec[k]

  const out: ChannelUpstreamErrorDetails = {}
  const rawHttp = pick('httpStatus') ?? pick('statusCode')
  if (typeof rawHttp === 'number' && Number.isInteger(rawHttp) && rawHttp >= 100 && rawHttp <= 599) {
    out.httpStatus = rawHttp
  } else if (typeof rawHttp === 'string' && /^\d{3}$/.test(rawHttp.trim())) {
    out.httpStatus = Number(rawHttp.trim())
  }
  const rawEndpoint = pick('endpoint')
  if (typeof rawEndpoint === 'string' && rawEndpoint.trim()) {
    out.endpoint = rawEndpoint.trim().split('?')[0].slice(0, 120)
  }
  const rawFlag = pick('flag')
  if (typeof rawFlag === 'number' && Number.isInteger(rawFlag)) {
    out.flag = rawFlag
  } else if (typeof rawFlag === 'boolean') {
    out.flag = rawFlag
  } else if (typeof rawFlag === 'string' && rawFlag.trim()) {
    out.flag = rawFlag.trim().replace(/[^A-Za-z0-9_.:-]/g, '').slice(0, 32) || undefined
  }
  const rawBizCode = pick('businessCode')
  if (typeof rawBizCode === 'number' && Number.isFinite(rawBizCode)) {
    out.businessCode = rawBizCode
  } else if (typeof rawBizCode === 'string' && rawBizCode.trim()) {
    out.businessCode = rawBizCode.trim().slice(0, 48)
  }
  const rawSnippet = pick('businessMsgSnippet') ?? pick('businessMessage') ?? pick('msg')
  if (typeof rawSnippet === 'string' && rawSnippet.trim()) {
    const cleaned = rawSnippet
      .replace(/[\r\n\t]+/g, ' ')
      .replace(/\s{2,}/g, ' ')
      .replace(/(?<!\d)1[3-9]\d{9}(?!\d)/g, '[REDACTED_PHONE]')
      .replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, '[REDACTED_EMAIL]')
      .trim()
    if (cleaned) {
      out.businessMsgSnippet = cleaned.length > 120 ? `${cleaned.slice(0, 117)}...` : cleaned
    }
  }
  const rawSec = pick('hasSecInterceptHeader')
  if (typeof rawSec === 'boolean') {
    out.hasSecInterceptHeader = rawSec
  }
  const rawSetCookieNames = pick('setCookieNames')
  if (Array.isArray(rawSetCookieNames)) {
    const names = rawSetCookieNames
      .map((item) =>
        typeof item === 'string' ? item.trim().replace(/[^A-Za-z0-9_.:-]/g, '').slice(0, 48) : ''
      )
      .filter(Boolean)
      .slice(0, 8)
    if (names.length > 0) {
      out.setCookieNames = names
    }
  }
  const rawCooldown = pick('cooldownUntil') ?? pick('resumeAt') ?? pick('pausedUntil')
  if (typeof rawCooldown === 'string' && rawCooldown.trim()) {
    out.cooldownUntil = rawCooldown.trim().slice(0, 64)
  }
  const rawReason = pick('reason')
  if (typeof rawReason === 'string' && rawReason.trim()) {
    const cleanReason = rawReason.trim().replace(/[^A-Za-z0-9_.:-]/g, '').slice(0, 64)
    if (cleanReason) out.reason = cleanReason
  }
  const rawWindow = pick('window')
  if (typeof rawWindow === 'string' && rawWindow.trim()) {
    const cleanWindow = rawWindow.trim().replace(/[^A-Za-z0-9_.:-]/g, '').slice(0, 32)
    if (cleanWindow) out.window = cleanWindow
  }
  const rawLimit = pick('limit')
  if (typeof rawLimit === 'number' && Number.isFinite(rawLimit) && rawLimit >= 0) {
    out.limit = Math.round(rawLimit)
  }
  const rawObserved = pick('observed')
  if (typeof rawObserved === 'number' && Number.isFinite(rawObserved) && rawObserved >= 0) {
    out.observed = Math.round(rawObserved)
  }
  const rawRetryAfter = pick('retryAfterMs')
  if (typeof rawRetryAfter === 'number' && Number.isFinite(rawRetryAfter) && rawRetryAfter >= 0) {
    out.retryAfterMs = Math.round(rawRetryAfter)
  }
  const rawIsSafety = pick('isSafetyCooldown')
  if (typeof rawIsSafety === 'boolean') {
    out.isSafetyCooldown = rawIsSafety
  }
  return Object.keys(out).length > 0 ? out : null
}

function pickRandomInRangeMs(range: readonly [number, number]): number {
  const min = Math.max(0, Math.round(range[0]))
  const max = Math.max(min, Math.round(range[1]))
  if (max === min) return min
  return min + Math.floor(Math.random() * (max - min + 1))
}

export function isRiskBlockingHoldCode(code: string | number | null | undefined): boolean {
  if (typeof code !== 'string' && typeof code !== 'number') return false
  const normalized = String(code).trim().toUpperCase()
  if (!normalized) return false
  if (RISK_BLOCKING_HOLD_CODES.has(normalized)) return true
  if (/\b100715\b/.test(normalized)) return true
  return classifyPlatformSignal('liepin', normalized, 1, { error: { code: normalized } }).isRiskBlocked
}

const PLATFORM_STOP_DIR_NAMES: Record<PlatformId, string> = {
  liepin: 'liepin-operations',
  boss: 'boss-operations',
  zhilian: 'zhilian-operations',
  '51job': '51job-operations'
}

const PLATFORM_STOP_CODE_RE =
  /(?:ZHILIAN|BOSS|LIEPIN|JOB51|51JOB|FIFTYONEJOB)?_?(?:PLATFORM_(?:PAUSED|STOPPED)|ACCOUNT_RISK_PAUSED)|ACCOUNT_ON_HOLD|WORKSPACE_ON_HOLD|platform-stop\.json|账号处于暂停状态/i

const PLATFORM_STOP_RISK_BLOCKLIST_RE =
  /CAPTCHA|VERIFY|SLIDER|RISK|FORBIDDEN|RATE_LIMIT|TOO_MANY|BAN|SUSPEND|BLOCK|RESTRICT|FROZEN|BUDGET|QUOTA|ACCOUNT_ABNORMAL|MANUAL_STOP|USER_STOP|LIEPIN_REJECTED|PLATFORM_PAUSED|PLATFORM_STOPPED|\b100715\b|\b403\b|\b429\b|验证码|验证后|滑块|风控|风险|频繁|限流|封禁|冻结|账号异常|禁止|受限|安全验证|24小时|异常/i

const PLATFORM_STOP_SESSION_EXPIRY_RE =
  /BOSS_SESSION_INVALID|ZHILIAN_SESSION_INVALID|SESSION_ROTATED_REIMPORT_REQUIRED|SESSION_INVALID|SESSION_EXPIRED|LOGIN_REQUIRED|AUTH_REQUIRED|AUTH_EXPIRED|UNAUTHORIZED|TOKEN_EXPIRED/i

function formatSessionExpiryInterventionReason(platform: PlatformId): string {
  const label = platformDisplayName(platform)
  return `${label}登录状态已失效，请确认已在官方页面登录当前绑定账号，完成后直接在对话中告诉 @zp 核验恢复。`
}

function sanitizeSessionExpirySummaryForHr(
  platform: PlatformId,
  rawSummary: string | null | undefined
): string {
  const trimmed = typeof rawSummary === 'string' ? rawSummary.trim() : ''
  if (
    !trimmed ||
    /recruit-(?:boss|zhilian|liepin|51job)|platform-stop\.json|--workspace|--probe-session-stop/i.test(
      trimmed
    )
  ) {
    return formatSessionExpiryInterventionReason(platform)
  }
  return trimmed
}

export interface BossSessionProbeRiskInspection {
  riskPresent: boolean
  unreadable: boolean
  code: string | null
  fileName: string | null
}

/**
 * Item #558 e6457 / msg_b0dbbfb8f51a: Fail-closed read-only inspection of upstream BOSS
 * `session-probe-risk-<stopHash>.json` risk records inside a slot's state directory.
 * Any present, symlinked, or unreadable risk record takes strict precedence over recovery!
 */
export async function inspectBossSessionProbeRiskFiles(
  stateDirs: ReadonlyArray<string | null | undefined>,
  expectedStopHash?: string | null
): Promise<BossSessionProbeRiskInspection> {
  const uniqueDirs: string[] = []
  const seen = new Set<string>()
  for (const rawDir of stateDirs) {
    if (typeof rawDir !== 'string' || !rawDir.trim()) continue
    const resolved = path.resolve(expandHomeDir(rawDir.trim()))
    if (seen.has(resolved)) continue
    seen.add(resolved)
    uniqueDirs.push(resolved)
  }
  const cleanHash = typeof expectedStopHash === 'string' ? expectedStopHash.trim().toLowerCase() : ''

  for (const dir of uniqueDirs) {
    let entries: fsSync.Dirent[]
    try {
      entries = await fs.readdir(dir, { withFileTypes: true })
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') continue
      return {
        riskPresent: true,
        unreadable: true,
        code: 'BOSS_RISK_CONFIRMATION_REQUIRED',
        fileName: null
      }
    }
    const riskFiles = entries
      .filter((e) => /^session-probe-risk-[a-z0-9._-]+\.json$/i.test(e.name))
      .sort((a, b) => a.name.localeCompare(b.name))
    if (riskFiles.length === 0) continue

    // Check matching stop hash first if present, then any risk file in the same slot directory
    const prioritized = cleanHash
      ? [
          ...riskFiles.filter((e) => e.name.toLowerCase() === `session-probe-risk-${cleanHash}.json`),
          ...riskFiles.filter((e) => e.name.toLowerCase() !== `session-probe-risk-${cleanHash}.json`)
        ]
      : riskFiles

    for (const entry of prioritized) {
      const fullPath = path.join(dir, entry.name)
      try {
        const st = await fs.lstat(fullPath)
        if (st.isSymbolicLink() || !st.isFile()) {
          return {
            riskPresent: true,
            unreadable: true,
            code: 'BOSS_RISK_CONFIRMATION_REQUIRED',
            fileName: entry.name
          }
        }
        const raw = await fs.readFile(fullPath, 'utf8')
        const parsed = JSON.parse(raw) as Record<string, unknown> | null
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          return {
            riskPresent: true,
            unreadable: true,
            code: 'BOSS_RISK_CONFIRMATION_REQUIRED',
            fileName: entry.name
          }
        }
        const rawCode =
          (typeof parsed.signal === 'string' && parsed.signal.trim()) ||
          (typeof parsed.code === 'string' && parsed.code.trim()) ||
          (typeof parsed.riskCode === 'string' && parsed.riskCode.trim()) ||
          'BOSS_RISK_CONFIRMATION_REQUIRED'
        return {
          riskPresent: true,
          unreadable: false,
          code: rawCode,
          fileName: entry.name
        }
      } catch {
        return {
          riskPresent: true,
          unreadable: true,
          code: 'BOSS_RISK_CONFIRMATION_REQUIRED',
          fileName: entry.name
        }
      }
    }
  }

  return { riskPresent: false, unreadable: false, code: null, fileName: null }
}

async function normalizeRealPathOrResolve(p: string): Promise<string> {
  const abs = path.resolve(expandHomeDir(p))
  try {
    return await fs.realpath(abs)
  } catch {
    // Walk up to the nearest existing ancestor so macOS `/var` -> `/private/var` symlinks
    // normalize identically BEFORE and AFTER directory creation!
    const suffixParts: string[] = []
    let cur = abs
    while (true) {
      const parent = path.dirname(cur)
      if (parent === cur) return abs
      suffixParts.unshift(path.basename(cur))
      cur = parent
      try {
        const realAncestor = await fs.realpath(cur)
        return path.join(realAncestor, ...suffixParts)
      } catch {
        // Keep walking up
      }
    }
  }
}

export interface PlatformStopInspection {
  filePath: string
  archiveDir: string
  observedAt: string | null
  fileMtimeMs?: number | null
  code: string | null
  signal: string | null
  stopCategory?: string | null
  endpoint?: string | null
  fingerprint?: string
  rawSha256?: string
  isSessionExpiryOnly: boolean
  summary: string
  raw: Record<string, unknown>
}

export function isPlatformStopError(code?: string | null, message?: string | null): boolean {
  return (
    (typeof code === 'string' && PLATFORM_STOP_CODE_RE.test(code)) ||
    (typeof message === 'string' && PLATFORM_STOP_CODE_RE.test(message))
  )
}

export const IDLE_HUMAN_GUI_STATE_MEANING =
  '空闲就绪（正常待命态：AI 调用 search/resume/greet 等工具时会自动托管执行，不是人工接管阻塞，严禁要求 HR 点「继续 AI」！）'

export const AI_RUNNING_STATE_MEANING = 'AI 托管执行中（读写通道正常开放）'

export interface ComputeSlotAiReadinessInput {
  state: ChannelControlState | 'paused_risk' | 'not_logged_in' | string
  lockMode?: ChannelLockMode | null
  hasHold?: boolean
  hasStaleLock?: boolean
  humanTakeoverLock?: boolean
  platformDisabled?: boolean
  interventionCode?: string | null
  interventionReason?: string | null
  workspaceWarning?: ChannelWorkspaceWarning | null
  status?: Partial<
    Pick<
      ChannelSessionStatus,
      'state' | 'lockMode' | 'interventionCode' | 'interventionReason' | 'workspaceWarning'
    >
  > | null
}

/**
 * Authoritative per-slot AI execution readiness classifier (Item #315).
 *
 * Explicitly separates normal idle `human_gui` (`lockMode !== 'manual_human_takeover'`, no hold/lock)
 * from genuine HR-blocking states (`logged_out`, `intervention_required`/`paused_risk`,
 * explicit `manual_human_takeover`, active stop/risk hold, stale write lock, or device-disabled platform).
 */
export function computeSlotAiReadiness(slot: ComputeSlotAiReadinessInput): SlotAiReadiness {
  const state = String(slot.state ?? slot.status?.state ?? 'logged_out').trim()
  const lockMode = slot.lockMode ?? slot.status?.lockMode ?? null
  const warning = slot.workspaceWarning ?? slot.status?.workspaceWarning ?? null
  const interventionCode =
    (typeof slot.interventionCode === 'string' && slot.interventionCode.trim()) ||
    (typeof slot.status?.interventionCode === 'string' && slot.status.interventionCode.trim()) ||
    null
  const interventionReason =
    (typeof slot.interventionReason === 'string' && slot.interventionReason.trim()) ||
    (typeof slot.status?.interventionReason === 'string' && slot.status.interventionReason.trim()) ||
    null

  if (slot.platformDisabled === true) {
    return {
      aiCanExecute: false,
      aiReadyToTakeover: false,
      blockedByHuman: false,
      blockedReason: PLATFORM_DISABLED_ON_DEVICE_CODE,
      stateMeaning: '本机已隐藏该平台（本地配置禁用，当前不可执行）'
    }
  }

  if (state === 'logged_out' || state === 'not_logged_in') {
    return {
      aiCanExecute: false,
      aiReadyToTakeover: false,
      blockedByHuman: true,
      blockedReason: 'LOGGED_OUT',
      stateMeaning: '登录态失效待扫码（请引导 HR 在左侧「招聘渠道」对应平台页完成扫码登录）'
    }
  }

  if (state === 'intervention_required' || state === 'paused_risk') {
    return {
      aiCanExecute: false,
      aiReadyToTakeover: false,
      blockedByHuman: true,
      blockedReason: interventionCode || 'PAUSED_RISK',
      stateMeaning: interventionReason
        ? `风险暂停待验证（${interventionReason}；需在官方页处理后由 HR 告诉 @zp 核验恢复）`
        : '风险暂停待验证（触发风控或安全暂停，需在官方页处理后由 HR 告诉 @zp 核验恢复）'
    }
  }

  if (slot.humanTakeoverLock === true || lockMode === 'manual_human_takeover') {
    return {
      aiCanExecute: false,
      aiReadyToTakeover: false,
      blockedByHuman: true,
      blockedReason: 'MANUAL_HUMAN_TAKEOVER',
      stateMeaning:
        'HR 正在人工接管页面（显式人工接管锁生效，请在对话中告诉 @zp 切回 AI 托管后再执行）'
    }
  }

  const hasRiskOrStopHold =
    slot.hasHold === true ||
    warning?.canClearStop === true ||
    warning?.isRiskHold === true ||
    Boolean(
      warning &&
        warning.isProtectiveCooldown !== true &&
        (isPlatformStopError(warning.code, warning.message) ||
          isRiskBlockingHoldCode(warning.code))
    )
  if (hasRiskOrStopHold) {
    return {
      aiCanExecute: false,
      aiReadyToTakeover: false,
      blockedByHuman: true,
      blockedReason: warning?.code || interventionCode || 'ACCOUNT_HOLD',
      stateMeaning:
        '风险暂停待验证（存在账号/平台安全暂停保护，请先在官方页面确认状态后在对话中告诉 @zp 核验恢复）'
    }
  }

  // Only an active live-PID concurrent lock pauses account execution; historical dead locks or
  // unresolved candidate records NEVER lock out the whole account or mark `aiCanExecute = false`.
  const hasActiveLiveLock = Boolean(
    warning &&
      isActiveLiveLockError(warning.code, warning.message, {
        pidAlive: warning.lockPidAlive ?? null
      })
  )
  if (hasActiveLiveLock) {
    return {
      aiCanExecute: false,
      aiReadyToTakeover: false,
      blockedByHuman: false,
      blockedReason: warning?.code || 'ACCOUNT_LOCK_ACTIVE_PID',
      stateMeaning: '当前有活跃写进程正在执行中（等待自然结束后即可继续，无需人工介入）'
    }
  }

  if (state === 'syncing_to_ai' || state === 'pausing_ai') {
    return {
      aiCanExecute: false,
      aiReadyToTakeover: false,
      blockedByHuman: false,
      blockedReason: 'CHANNEL_TRANSITION_BUSY',
      stateMeaning: '渠道状态切换中（短暂过渡态，请数秒后直接重试，无需人工介入）'
    }
  }

  if (state === 'ai_running') {
    return {
      aiCanExecute: true,
      aiReadyToTakeover: false,
      blockedByHuman: false,
      blockedReason: null,
      stateMeaning: AI_RUNNING_STATE_MEANING
    }
  }

  if (state === 'human_gui') {
    return {
      aiCanExecute: true,
      aiReadyToTakeover: true,
      blockedByHuman: false,
      blockedReason: null,
      stateMeaning: IDLE_HUMAN_GUI_STATE_MEANING
    }
  }

  return {
    aiCanExecute: false,
    aiReadyToTakeover: false,
    blockedByHuman: false,
    blockedReason: `UNKNOWN_STATE:${state || 'empty'}`,
    stateMeaning: `未知渠道状态（${state || 'empty'}），暂不可执行`
  }
}

export function resolvePlatformStopPaths(
  platform: PlatformId,
  stateRootOverride?: string | null,
  accountId?: string | null
): { stopFile: string; archiveDir: string } {
  const slotId = normalizeSlotId(accountId)
  const stateRoot = stateRootOverride
    ? path.resolve(expandHomeDir(stateRootOverride))
    : path.join(os.homedir(), '.local', 'state')
  assertSafePlatformStatePathInVitest(stateRoot, 'PlatformStopPaths')
  const baseOpDir = path.join(stateRoot, PLATFORM_STOP_DIR_NAMES[platform])
  const opDir =
    slotId !== DEFAULT_ACCOUNT_SLOT_ID ? path.join(baseOpDir, 'slots', slotId) : baseOpDir
  return {
    stopFile: path.join(opDir, 'platform-stop.json'),
    archiveDir: path.join(opDir, 'resolved-stops')
  }
}

const ACCOUNT_BINDING_DIR_KEYS = new Set([
  'stateDir',
  'accountStateDir',
  'dir',
  'stateRoot',
  'rootDir',
  'baseDir',
  'path',
  'stopFile',
  'platformStopFile'
])

function collectBoundStatePaths(
  value: unknown,
  opDir: string,
  acc: Array<{ stopFile: string; archiveDir: string }>,
  seenStopFiles: Set<string>,
  depth = 0
): void {
  if (depth > 5 || value == null) return
  const registerRawPath = (rawPath: string) => {
    const trimmed = rawPath.trim()
    if (!trimmed) return
    const expanded = expandHomeDir(trimmed)
    const resolved = path.isAbsolute(expanded) ? path.resolve(expanded) : path.resolve(opDir, expanded)
    const isStopFile = path.basename(resolved).toLowerCase() === 'platform-stop.json'
    const stopFile = isStopFile ? resolved : path.join(resolved, 'platform-stop.json')
    const archiveDir = path.join(path.dirname(stopFile), 'resolved-stops')
    if (!seenStopFiles.has(stopFile)) {
      seenStopFiles.add(stopFile)
      acc.push({ stopFile, archiveDir })
    }
  }

  if (typeof value === 'string') {
    if (value.includes('/') || value.includes('\\') || value.startsWith('~') || value.startsWith('.')) {
      registerRawPath(value)
    }
    return
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      collectBoundStatePaths(item, opDir, acc, seenStopFiles, depth + 1)
    }
    return
  }
  if (typeof value === 'object') {
    for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
      if (typeof nested === 'string') {
        if (ACCOUNT_BINDING_DIR_KEYS.has(key)) {
          registerRawPath(nested)
        } else if (
          depth <= 2 &&
          (nested.includes('/') || nested.includes('\\') || nested.startsWith('~'))
        ) {
          registerRawPath(nested)
        }
      } else if (nested && typeof nested === 'object') {
        collectBoundStatePaths(nested, opDir, acc, seenStopFiles, depth + 1)
      }
    }
  }
}

export interface PlatformStopScopeOptions {
  /**
   * Authoritative bound state directory resolved for this slot (e.g. from `resolveValidatedZhilianStateDir`).
   * When set, stop inspection is strictly scoped to `[boundStateDir, commonDir]` and NEVER scans sibling
   * bound accounts in `account-state-bindings.json`.
   */
  boundStateDir?: string | null
  /**
   * Known remote platform accountId for this slot. Common-directory stop records explicitly tagged
   * with a different `accountId` are ignored so account B's stop NEVER leaks into account A.
   */
  targetAccountId?: string | null
  /**
   * Disables scanning all entries of modern v1 `account-state-bindings.json` when no bound directory matched.
   */
  disableAllBindingsScan?: boolean
}

interface ResolvedPlatformStopCandidate {
  stopFile: string
  archiveDir: string
  isCommonDir?: boolean
}

export async function resolvePlatformStopCandidatePaths(
  platform: PlatformId,
  stateRootOverride?: string | null,
  accountId?: string | null,
  explicitSlotStateRoot?: string | null,
  scope?: PlatformStopScopeOptions
): Promise<Array<ResolvedPlatformStopCandidate>> {
  const slotId = normalizeSlotId(accountId)
  // Secondary account slots are strictly isolated to their own slot stateRoot — NEVER read global or bound legacy stop files.
  if (slotId !== DEFAULT_ACCOUNT_SLOT_ID) {
    const slotDir = explicitSlotStateRoot
      ? path.resolve(expandHomeDir(explicitSlotStateRoot))
      : path.dirname(resolvePlatformStopPaths(platform, stateRootOverride, slotId).stopFile)
    return [
      {
        stopFile: path.join(slotDir, 'platform-stop.json'),
        archiveDir: path.join(slotDir, 'resolved-stops'),
        isCommonDir: false
      }
    ]
  }

  const primary = resolvePlatformStopPaths(platform, stateRootOverride, DEFAULT_ACCOUNT_SLOT_ID)
  const candidates: Array<ResolvedPlatformStopCandidate> = []
  const seen = new Set<string>()

  if (platform === 'zhilian' && scope?.boundStateDir && scope.boundStateDir.trim()) {
    const resolvedBoundDir = path.resolve(expandHomeDir(scope.boundStateDir.trim()))
    const boundStopFile = path.join(resolvedBoundDir, 'platform-stop.json')
    if (boundStopFile !== primary.stopFile) {
      seen.add(boundStopFile)
      candidates.push({
        stopFile: boundStopFile,
        archiveDir: path.join(resolvedBoundDir, 'resolved-stops'),
        isCommonDir: false
      })
    }
    if (!seen.has(primary.stopFile)) {
      seen.add(primary.stopFile)
      candidates.push({ ...primary, isCommonDir: true })
    }
    return candidates
  }

  seen.add(primary.stopFile)
  candidates.push({ ...primary, isCommonDir: true })

  if (platform === 'zhilian') {
    const opDir = path.dirname(primary.stopFile)
    const bindingsFile = path.join(opDir, 'account-state-bindings.json')
    try {
      const raw = await fs.readFile(bindingsFile, 'utf8')
      const parsed = JSON.parse(raw) as unknown
      const isModernV1Bindings =
        Boolean(parsed) &&
        typeof parsed === 'object' &&
        !Array.isArray(parsed) &&
        (parsed as Record<string, unknown>).version === 1 &&
        Array.isArray((parsed as Record<string, unknown>).accounts)
      if (isModernV1Bindings) {
        // Item #540 Round 2 P1-2: Modern v1 multi-account bindings MUST NEVER leak sibling account B's
        // stop directory into account A. Only include entries explicitly matching targetAccountId (or
        // standalone unscoped callers when disableAllBindingsScan is false).
        const targetAcc = scope?.targetAccountId?.trim() || ''
        if (targetAcc) {
          const accounts = (parsed as { accounts: Array<Record<string, unknown>> }).accounts
          const matched = accounts.filter(
            (b) => b && typeof b === 'object' && String(b.accountId ?? '').trim() === targetAcc
          )
          collectBoundStatePaths(matched, opDir, candidates, seen)
        } else if (!scope?.disableAllBindingsScan) {
          collectBoundStatePaths(parsed, opDir, candidates, seen)
        }
      } else {
        collectBoundStatePaths(parsed, opDir, candidates, seen)
      }
    } catch {
      // Missing or unreadable account-state-bindings.json is normal on single-account setups
    }
  }

  return candidates
}

async function inspectSinglePlatformStopFile(
  stopFile: string,
  archiveDir: string,
  platform?: PlatformId
): Promise<PlatformStopInspection | null> {
  let rawText: string
  let fileMtimeMs: number | null = null
  try {
    const stat = await fs.lstat(stopFile)
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw createCodedError(
        'PLATFORM_STOP_UNSAFE_PATH',
        '平台停机保护文件路径为符号链接或非普通文件，已拒绝读取与归档。'
      )
    }
    if (Number.isFinite(stat.mtimeMs)) {
      fileMtimeMs = stat.mtimeMs
    }
    rawText = await fs.readFile(stopFile, 'utf8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return null
    throw err
  }

  let parsed: Record<string, unknown> = {}
  try {
    const obj = JSON.parse(rawText) as unknown
    if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
      parsed = obj as Record<string, unknown>
    }
  } catch {
    parsed = { rawText: rawText.slice(0, 400) }
  }

  const observedAt =
    typeof parsed.observedAt === 'string' && parsed.observedAt.trim()
      ? parsed.observedAt.trim()
      : null
  const codeStr =
    typeof parsed.code === 'string' || typeof parsed.code === 'number'
      ? String(parsed.code).trim()
      : null
  const signalStr =
    typeof parsed.signal === 'string' && parsed.signal.trim() ? parsed.signal.trim() : null
  const httpStatus = typeof parsed.httpStatus === 'number' ? parsed.httpStatus : null
  const recoveryAction =
    typeof parsed.recoveryAction === 'string' ? parsed.recoveryAction.trim() : ''
  const nestedData =
    parsed.data && typeof parsed.data === 'object' && !Array.isArray(parsed.data)
      ? (parsed.data as Record<string, unknown>)
      : null
  const nestedDetails =
    parsed.details && typeof parsed.details === 'object' && !Array.isArray(parsed.details)
      ? (parsed.details as Record<string, unknown>)
      : null
  const stopCategory =
    typeof parsed.stopCategory === 'string' && parsed.stopCategory.trim()
      ? parsed.stopCategory.trim().toLowerCase()
      : typeof nestedDetails?.stopCategory === 'string' && nestedDetails.stopCategory.trim()
        ? nestedDetails.stopCategory.trim().toLowerCase()
        : null
  const endpointStr =
    typeof parsed.endpoint === 'string' && parsed.endpoint.trim()
      ? parsed.endpoint.trim().toLowerCase()
      : null
  const isChallenge =
    parsed.isChallenge === true ||
    nestedData?.isChallenge === true ||
    nestedDetails?.isChallenge === true
  const explicitHardRisk =
    (stopCategory !== null && stopCategory !== 'session_expired') ||
    isChallenge ||
    parsed.isRiskHold === true ||
    nestedDetails?.isRiskHold === true

  const riskCorpus = [
    signalStr,
    codeStr,
    stopCategory,
    typeof parsed.source === 'string' ? parsed.source : '',
    endpointStr ?? '',
    typeof parsed.note === 'string' ? parsed.note : '',
    typeof parsed.reason === 'string' ? parsed.reason : '',
    typeof parsed.message === 'string' ? parsed.message : '',
    typeof parsed.detail === 'string' ? parsed.detail : '',
    typeof parsed.error === 'string' ? parsed.error : '',
    typeof nestedDetails?.message === 'string' ? nestedDetails.message : '',
    httpStatus !== null ? String(httpStatus) : ''
  ]
    .filter(Boolean)
    .join(' ')

  const hasRiskSignal = explicitHardRisk || PLATFORM_STOP_RISK_BLOCKLIST_RE.test(riskCorpus)
  const isStrict401Session =
    (Number(parsed.code) === 401 || httpStatus === 401) &&
    (stopCategory === 'session_expired' ||
      endpointStr === 'session' ||
      endpointStr === null ||
      endpointStr === '')
  const matchesSessionExpiry =
    stopCategory === 'session_expired' ||
    isStrict401Session ||
    recoveryAction === 'relogin-qr-required' ||
    PLATFORM_STOP_SESSION_EXPIRY_RE.test(`${signalStr ?? ''} ${codeStr ?? ''}`)

  // Item #540 Round 4 P0-3: Explicit hard risk category (`stopCategory === 'risk_or_blocked'`,
  // `isChallenge === true`, `ZHILIAN_PLATFORM_PAUSED`, captcha/risk message) ALWAYS overrides bare
  // `code=401` so real risk 401 stops are NEVER downgraded to ordinary session expiry.
  const isSessionExpiryOnly = !hasRiskSignal && matchesSessionExpiry
  const normalizedCode =
    !isSessionExpiryOnly && (!codeStr || codeStr === '401' || /^HTTP_401$/i.test(codeStr))
      ? signalStr && signalStr !== '401' && isRiskBlockingHoldCode(signalStr)
        ? signalStr
        : platform === 'zhilian'
          ? 'ZHILIAN_PLATFORM_PAUSED'
          : 'PLATFORM_PAUSED'
      : codeStr
  const rawSha256 = createHash('sha256').update(rawText).digest('hex')
  const fingerprint = rawSha256.slice(0, 24)
  const summary = isSessionExpiryOnly
    ? '历史登录会话已失效（401 / 会话过期）'
    : signalStr || normalizedCode
      ? `检测到平台安全/风控暂停信号（${signalStr || normalizedCode}）`
      : '检测到平台安全暂停保护记录'

  return {
    filePath: stopFile,
    archiveDir,
    observedAt,
    fileMtimeMs,
    code: normalizedCode,
    signal: signalStr,
    stopCategory: stopCategory ?? (isSessionExpiryOnly ? 'session_expired' : 'risk_or_blocked'),
    endpoint: endpointStr,
    fingerprint,
    rawSha256,
    isSessionExpiryOnly,
    summary,
    raw: parsed
  }
}

function extractStopRecordAccountId(raw: Record<string, unknown>): string | null {
  const direct = raw.accountId
  if ((typeof direct === 'string' || typeof direct === 'number') && String(direct).trim()) {
    return String(direct).trim()
  }
  const original =
    raw.original && typeof raw.original === 'object' && !Array.isArray(raw.original)
      ? (raw.original as Record<string, unknown>)
      : null
  if (original) {
    const nestedOrig = original.accountId
    if ((typeof nestedOrig === 'string' || typeof nestedOrig === 'number') && String(nestedOrig).trim()) {
      return String(nestedOrig).trim()
    }
  }
  const details =
    raw.details && typeof raw.details === 'object' && !Array.isArray(raw.details)
      ? (raw.details as Record<string, unknown>)
      : null
  if (details) {
    const nested = details.accountId
    if ((typeof nested === 'string' || typeof nested === 'number') && String(nested).trim()) {
      return String(nested).trim()
    }
  }
  return null
}

export async function inspectAllPlatformStopFiles(
  platform: PlatformId,
  stateRootOverride?: string | null,
  accountId?: string | null,
  explicitSlotStateRoot?: string | null,
  scope?: PlatformStopScopeOptions
): Promise<PlatformStopInspection[]> {
  const candidates = await resolvePlatformStopCandidatePaths(
    platform,
    stateRootOverride,
    accountId,
    explicitSlotStateRoot,
    scope
  )
  const targetAccountId = scope?.targetAccountId?.trim() || ''
  const found: PlatformStopInspection[] = []
  const seenFilePaths = new Set<string>()
  const pushIfScoped = (inspected: PlatformStopInspection | null, isCommonDir: boolean) => {
    if (!inspected) return
    const resolvedPath = path.resolve(inspected.filePath)
    if (seenFilePaths.has(resolvedPath)) return
    seenFilePaths.add(resolvedPath)
    // Item #540 Round 2 P1-2: Skip common-directory stop records explicitly tagged for another account.
    if (isCommonDir && targetAccountId) {
      const stopAccountId = extractStopRecordAccountId(inspected.raw)
      if (stopAccountId && stopAccountId !== targetAccountId) {
        return
      }
    }
    found.push(inspected)
  }
  for (const candidate of candidates) {
    const inspected = await inspectSinglePlatformStopFile(
      candidate.stopFile,
      candidate.archiveDir,
      platform
    )
    pushIfScoped(inspected, Boolean(candidate.isCommonDir))

    // A01: Also treat any crash-stranded residual `platform-stop.claiming.*.json` in the stop
    // directory as an active blocking stop so interrupted archive attempts NEVER drop visibility!
    const stopDir = path.dirname(candidate.stopFile)
    let dirEntries: string[] = []
    try {
      dirEntries = await fs.readdir(stopDir)
    } catch (dirErr) {
      if ((dirErr as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        throw dirErr
      }
    }
    const residualClaimingFiles = dirEntries
      .filter((name) => name.startsWith('platform-stop.claiming.') && name.endsWith('.json'))
      .sort()
    for (const claimName of residualClaimingFiles) {
      const claimFile = path.join(stopDir, claimName)
      const claimInspected = await inspectSinglePlatformStopFile(
        claimFile,
        candidate.archiveDir,
        platform
      )
      pushIfScoped(claimInspected, Boolean(candidate.isCommonDir))
    }
  }
  return found
}

export async function inspectPlatformStopFile(
  platform: PlatformId,
  stateRootOverride?: string | null,
  accountId?: string | null,
  explicitSlotStateRoot?: string | null,
  scope?: PlatformStopScopeOptions
): Promise<PlatformStopInspection | null> {
  const all = await inspectAllPlatformStopFiles(
    platform,
    stateRootOverride,
    accountId,
    explicitSlotStateRoot,
    scope
  )
  if (all.length === 0) return null
  // Prefer surfacing any non-session-expiry risk stop first so risk blocks are never masked
  return all.find((item) => !item.isSessionExpiryOnly) ?? all[0]
}

const PLATFORM_STOP_LOCK_FILENAME = 'platform-stop.lock'
const PLATFORM_STOP_LOCK_STALE_MS = 30_000
const PLATFORM_STOP_LOCK_TIMEOUT_MS = 5_000

async function withDirectoryFileLock<T>(
  dir: string,
  lockFilename: string,
  options: {
    timeoutCode: string
    timeoutMessage: string
    unsafeCode: string
    staleMs?: number
    timeoutMs?: number
    isPidAlive?: (pid: number) => boolean
  },
  fn: () => Promise<T>
): Promise<T> {
  const checkPidAlive =
    options.isPidAlive ??
    ((pid: number) => {
      try {
        process.kill(pid, 0)
        return true
      } catch (err) {
        return (err as NodeJS.ErrnoException)?.code === 'EPERM'
      }
    })
  try {
    const dirStat = await fs.lstat(dir)
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      throw createCodedError(options.unsafeCode, '目录检测到符号链接或非预期类型，已拒绝加锁。')
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err
    await fs.mkdir(dir, { recursive: true, mode: 0o700 })
  }
  const lockPath = path.join(dir, lockFilename)
  const safe = await assertNoSymlinkPathChain([dir], lockPath)
  if (!safe) {
    throw createCodedError(options.unsafeCode, '锁文件路径检测到符号链接或非预期类型，已拒绝加锁。')
  }
  const token = randomUUID()
  const staleMs = options.staleMs ?? PLATFORM_STOP_LOCK_STALE_MS
  const deadlineMs = Date.now() + (options.timeoutMs ?? PLATFORM_STOP_LOCK_TIMEOUT_MS)
  let ownedStat: fsSync.Stats | null = null

  const isStale = async (st: fsSync.Stats): Promise<boolean> => {
    let owner: Record<string, unknown> | null = null
    try {
      const parsed = JSON.parse(await fs.readFile(lockPath, 'utf8')) as unknown
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        owner = parsed as Record<string, unknown>
      }
    } catch {
      owner = null
    }
    const lockHost =
      typeof owner?.hostname === 'string' && owner.hostname.trim() ? owner.hostname.trim() : null
    const lockPid = typeof owner?.pid === 'number' ? owner.pid : null
    const validPid = lockPid !== null && Number.isSafeInteger(lockPid) && lockPid > 0
    if (lockHost === os.hostname() && validPid) {
      if (lockPid === process.pid || checkPidAlive(lockPid)) return false
      return true
    }
    const createdMs =
      typeof owner?.createdAtMs === 'number' && Number.isFinite(owner.createdAtMs)
        ? owner.createdAtMs
        : typeof owner?.startedAtMs === 'number' && Number.isFinite(owner.startedAtMs)
          ? owner.startedAtMs
          : st.mtimeMs
    const effectiveStale =
      lockHost && lockHost !== os.hostname() && validPid ? Math.max(staleMs, 60_000) : staleMs
    return Date.now() - Math.min(createdMs, st.mtimeMs) >= effectiveStale
  }

  while (true) {
    let fh: fs.FileHandle | null = null
    try {
      fh = await fs.open(lockPath, 'wx', 0o600)
      ownedStat = await fh.stat()
      const startedAtMs = Date.now()
      await fh.writeFile(
        `${JSON.stringify({
          token,
          pid: process.pid,
          hostname: os.hostname(),
          startedAt: new Date(startedAtMs).toISOString(),
          startedAtMs,
          createdAtMs: startedAtMs,
          operation:
            lockFilename === PLATFORM_STOP_LOCK_FILENAME
              ? 'platform-stop-mutation'
              : 'post-clear-mutation'
        })}\n`,
        'utf8'
      )
      await fh.close()
      fh = null
      await fs.chmod(lockPath, 0o600).catch(() => undefined)
      break
    } catch (err) {
      if (fh) {
        await fh.close().catch(() => undefined)
        await fs.unlink(lockPath).catch(() => undefined)
      }
      if ((err as NodeJS.ErrnoException)?.code !== 'EEXIST') throw err
      let existingStat: fsSync.Stats
      try {
        existingStat = await fs.lstat(lockPath)
      } catch (statErr) {
        if ((statErr as NodeJS.ErrnoException)?.code === 'ENOENT') continue
        throw statErr
      }
      if (existingStat.isSymbolicLink() || !existingStat.isFile()) {
        throw createCodedError(options.unsafeCode, '锁文件异常，已拒绝操作。')
      }
      if (await isStale(existingStat)) {
        const reclaimPath = `${lockPath}.reclaim.lock`
        let rh: fs.FileHandle | null = null
        try {
          rh = await fs.open(reclaimPath, 'wx', 0o600)
          const freshStat = await fs.lstat(lockPath).catch(() => null)
          if (
            freshStat &&
            !freshStat.isSymbolicLink() &&
            freshStat.dev === existingStat.dev &&
            freshStat.ino === existingStat.ino &&
            (await isStale(freshStat))
          ) {
            await fs.unlink(lockPath).catch(() => undefined)
          }
        } catch {
          // Another process is reclaiming
        } finally {
          if (rh) {
            await rh.close().catch(() => undefined)
            await fs.unlink(reclaimPath).catch(() => undefined)
          }
        }
        continue
      }
      if (Date.now() >= deadlineMs) {
        throw createCodedError(options.timeoutCode, options.timeoutMessage)
      }
      await sleep(10 + randomInt(0, 21))
    }
  }

  try {
    return await fn()
  } finally {
    try {
      const cur = await fs.lstat(lockPath)
      if (ownedStat && cur.dev === ownedStat.dev && cur.ino === ownedStat.ino) {
        await fs.unlink(lockPath)
      }
    } catch {
      // Lock already removed
    }
  }
}

export async function archivePlatformStopFile(
  platform: PlatformId,
  options: {
    archivedBy: 'auto-relogin-sync' | 'hr-ui-confirmed'
    reason: string
    stateRootOverride?: string | null
    accountId?: string | null
    explicitSlotStateRoot?: string | null
    scope?: PlatformStopScopeOptions
    expectedRawSha256?: string | null
    expectedFingerprint?: string | null
    /** A07: Frozen per-path preflight snapshot for manual clear-stop so post-preflight upgrades/new files are NEVER claimed or archived. */
    expectedStopsByPath?: ReadonlyMap<
      string,
      { rawSha256?: string | null; fingerprint?: string | null }
    >
    onStopArchived?: (inspection: PlatformStopInspection) => void
  }
): Promise<{
  archived: boolean
  archivedPath: string | null
  inspection: PlatformStopInspection | null
  inspections: PlatformStopInspection[]
  newStopDetected?: boolean
  newRiskStopDetected?: boolean
  conflictReason?: string | null
}> {
  const candidates = await resolvePlatformStopCandidatePaths(
    platform,
    options.stateRootOverride,
    options.accountId,
    options.explicitSlotStateRoot,
    options.scope
  )
  const targetAccountId = options.scope?.targetAccountId?.trim() || ''
  let primaryArchivedPath: string | null = null
  const archivedInspections: PlatformStopInspection[] = []
  let blockedInspection: PlatformStopInspection | null = null
  let newStopDetected = false
  let conflictReason: string | null = null

  for (const candidate of candidates) {
    assertSafePlatformStatePathInVitest(candidate.stopFile, 'PlatformStopWriter')
    const dir = path.dirname(candidate.stopFile)
    // Skip non-existent directories cheaply without creating stray empty dirs
    let dirExists = false
    try {
      const dst = await fs.lstat(dir)
      dirExists = !dst.isSymbolicLink() && dst.isDirectory()
    } catch {
      dirExists = false
    }
    if (!dirExists) continue

    await withDirectoryFileLock(
      dir,
      PLATFORM_STOP_LOCK_FILENAME,
      {
        timeoutCode: 'PLATFORM_STOP_LOCK_TIMEOUT',
        timeoutMessage: '平台停机记录归档锁被其他存活进程占用，已保持原停机状态，请稍后重试。',
        unsafeCode: 'PLATFORM_STOP_UNSAFE_PATH'
      },
      async () => {
        const live = await inspectSinglePlatformStopFile(
          candidate.stopFile,
          candidate.archiveDir,
          platform
        )
        if (!live) return
        if (candidate.isCommonDir && targetAccountId) {
          const stopAccountId = extractStopRecordAccountId(live.raw)
          if (stopAccountId && stopAccountId !== targetAccountId) {
            return
          }
        }
        const normStopPath = path.resolve(candidate.stopFile)
        const expectedPreflightEntry = options.expectedStopsByPath
          ? options.expectedStopsByPath.get(normStopPath) ?? null
          : null
        if (options.expectedStopsByPath !== undefined) {
          // A07: Under `platform-stop.lock`, BEFORE claiming/renaming, enforce exact match against
          // the frozen preflight snapshot taken BEFORE `persistPostClearClearingMarkerToDisk`!
          // Any brand-new stop path OR any changed stopHash/fingerprint (e.g. 401 -> 100715 upgrade)
          // MUST remain untouched on disk and fail closed with `newRiskStopDetected: true`.
          if (!expectedPreflightEntry) {
            newStopDetected = true
            blockedInspection = live
            conflictReason = 'new_stop_appeared_after_preflight'
            return
          }
          const preflightHashMismatch = Boolean(
            expectedPreflightEntry.rawSha256 &&
              (!live.rawSha256 ||
                live.rawSha256.toLowerCase() !== expectedPreflightEntry.rawSha256.toLowerCase())
          )
          const preflightFpMismatch = Boolean(
            expectedPreflightEntry.fingerprint &&
              (!live.fingerprint || live.fingerprint !== expectedPreflightEntry.fingerprint)
          )
          if (
            preflightHashMismatch ||
            preflightFpMismatch ||
            (!expectedPreflightEntry.rawSha256 && !expectedPreflightEntry.fingerprint)
          ) {
            newStopDetected = true
            blockedInspection = live
            conflictReason = 'stop_changed_after_preflight'
            return
          }
        }
        if (options.archivedBy === 'auto-relogin-sync') {
          if (!live.isSessionExpiryOnly) {
            blockedInspection = live
            conflictReason = 'stop_escalated_to_risk'
            return
          }
          if (
            options.expectedRawSha256 &&
            (!live.rawSha256 ||
              live.rawSha256.toLowerCase() !== options.expectedRawSha256.toLowerCase())
          ) {
            blockedInspection = live
            conflictReason = 'stop_hash_changed_before_claim'
            return
          }
          if (options.expectedFingerprint && live.fingerprint !== options.expectedFingerprint) {
            blockedInspection = live
            conflictReason = 'stop_fingerprint_changed_before_claim'
            return
          }
        }

        // A01: Prepare & validate archive directory BEFORE renaming `platform-stop.json` to `.claiming`!
        // Any mkdir / non-directory / permission error fails cleanly while leaving the live stop intact.
        await fs.mkdir(live.archiveDir, { recursive: true, mode: 0o700 })
        const archiveDirStat = await fs.lstat(live.archiveDir)
        if (archiveDirStat.isSymbolicLink() || !archiveDirStat.isDirectory()) {
          throw createCodedError(
            'PLATFORM_STOP_ARCHIVE_DIR_INVALID',
            '停机记录归档目录为符号链接或非目录类型，已拒绝归档并保留原停机文件。'
          )
        }

        const isResidualClaimingFile = path
          .basename(live.filePath)
          .startsWith('platform-stop.claiming.')
        // A01: Atomic claim via same-directory rename BEFORE writing archive file,
        // NEVER blindly unlinking `platform-stop.json` by path after archive write!
        const claimingPath = isResidualClaimingFile
          ? live.filePath
          : path.join(dir, `platform-stop.claiming.${process.pid}.${randomUUID().slice(0, 8)}.json`)
        if (!isResidualClaimingFile) {
          try {
            await fs.rename(live.filePath, claimingPath)
          } catch (renameErr) {
            if ((renameErr as NodeJS.ErrnoException)?.code === 'ENOENT') {
              return
            }
            throw renameErr
          }
        }

        const restoreClaimedStop = async () => {
          if (isResidualClaimingFile) return
          try {
            // Non-destructive link: if a brand-new stop file appeared at `live.filePath` (EEXIST),
            // preserve the newer stop file and drop the superseded claim file.
            await fs.link(claimingPath, live.filePath)
            await fs.unlink(claimingPath).catch(() => undefined)
          } catch (linkErr) {
            if ((linkErr as NodeJS.ErrnoException)?.code === 'EEXIST') {
              await fs.unlink(claimingPath).catch(() => undefined)
            } else {
              // Fallback: only move back if destination still absent
              const destExists = await fs.lstat(live.filePath).then(
                () => true,
                () => false
              )
              if (!destExists) {
                await fs.rename(claimingPath, live.filePath).catch(() => undefined)
              }
            }
          }
        }

        let claimedUnlinked = false
        try {
          const claimed = await inspectSinglePlatformStopFile(
            claimingPath,
            live.archiveDir,
            platform
          )
          if (!claimed) {
            return
          }

          // Re-verify claimed snapshot matches exact expected version & category!
          const preflightClaimMismatch = Boolean(
            expectedPreflightEntry &&
              ((expectedPreflightEntry.rawSha256 &&
                (!claimed.rawSha256 ||
                  claimed.rawSha256.toLowerCase() !==
                    expectedPreflightEntry.rawSha256.toLowerCase())) ||
                (expectedPreflightEntry.fingerprint &&
                  (!claimed.fingerprint ||
                    claimed.fingerprint !== expectedPreflightEntry.fingerprint)))
          )
          const claimedChanged =
            claimed.rawSha256 !== live.rawSha256 ||
            preflightClaimMismatch ||
            (options.archivedBy === 'auto-relogin-sync' &&
              (!claimed.isSessionExpiryOnly ||
                (Boolean(options.expectedRawSha256) &&
                  (!claimed.rawSha256 ||
                    claimed.rawSha256.toLowerCase() !== options.expectedRawSha256!.toLowerCase())) ||
                (Boolean(options.expectedFingerprint) &&
                  claimed.fingerprint !== options.expectedFingerprint)))

          if (claimedChanged) {
            await restoreClaimedStop()
            claimedUnlinked = true
            newStopDetected = true
            blockedInspection = claimed
            conflictReason = 'stop_changed_during_claim'
            return
          }

          const stamp = new Date().toISOString().replace(/[:.]/g, '-')
          const archivedPath = path.join(
            claimed.archiveDir,
            `platform-stop-${stamp}-${options.archivedBy}.json`
          )
          const raw = claimed.raw
          const hasOccurrenceTs = Boolean(
            (typeof raw.observedAt === 'string' && raw.observedAt.trim()) ||
              typeof raw.observedAt === 'number' ||
              (typeof raw.at === 'string' && raw.at.trim()) ||
              typeof raw.at === 'number' ||
              (typeof raw.stoppedAt === 'string' && raw.stoppedAt.trim()) ||
              typeof raw.stoppedAt === 'number' ||
              (typeof raw.createdAt === 'string' && raw.createdAt.trim()) ||
              typeof raw.createdAt === 'number' ||
              (typeof raw.occurredAt === 'string' && raw.occurredAt.trim()) ||
              typeof raw.occurredAt === 'number' ||
              (typeof raw.timestamp === 'string' && raw.timestamp.trim()) ||
              typeof raw.timestamp === 'number'
          )
          const preservedObservedAt =
            typeof raw.observedAt === 'string' && raw.observedAt.trim()
              ? raw.observedAt.trim()
              : claimed.observedAt ??
                (!hasOccurrenceTs &&
                typeof claimed.fileMtimeMs === 'number' &&
                Number.isFinite(claimed.fileMtimeMs)
                  ? new Date(claimed.fileMtimeMs).toISOString()
                  : null)
          const archivedRecord: Record<string, unknown> = {
            ...raw,
            ...(preservedObservedAt ? { observedAt: preservedObservedAt } : {}),
            ...(typeof raw.eventId === 'string' && raw.eventId.trim()
              ? { eventId: raw.eventId.trim() }
              : {}),
            ...(typeof raw.credentialFingerprint === 'string' && raw.credentialFingerprint.trim()
              ? { credentialFingerprint: raw.credentialFingerprint.trim() }
              : {}),
            ...(typeof raw.sessionFileSha256 === 'string' && raw.sessionFileSha256.trim()
              ? { sessionFileSha256: raw.sessionFileSha256.trim() }
              : {}),
            archivedAt: new Date().toISOString(),
            archivedBy: options.archivedBy,
            archiveReason: options.reason
          }
          await writeJsonFileAtomically0600(archivedPath, archivedRecord)

          // Remove ONLY the claimed temp file — NEVER `unlink(live.filePath)`!
          await fs.unlink(claimingPath).catch((err) => {
            if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err
          })
          claimedUnlinked = true
          options.onStopArchived?.(claimed)

          // Post-archive verification: if a concurrent writer created a brand-new `platform-stop.json`
          // during archive commit, keep it 100% intact and report `newStopDetected: true` so caller
          // stays blocked and emits ZERO recovery events!
          const liveStopFilePath = isResidualClaimingFile
            ? path.join(dir, 'platform-stop.json')
            : live.filePath
          const replacementStop = await inspectSinglePlatformStopFile(
            liveStopFilePath,
            live.archiveDir,
            platform
          )
          if (replacementStop) {
            newStopDetected = true
            blockedInspection = replacementStop
            conflictReason = 'new_stop_written_during_archive'
          }

          archivedInspections.push(claimed)
          if (!primaryArchivedPath) {
            primaryArchivedPath = archivedPath
          }
        } catch (claimFlowErr) {
          if (!claimedUnlinked) {
            await restoreClaimedStop()
          }
          throw claimFlowErr
        }
      }
    )
  }

  if (newStopDetected || conflictReason) {
    return {
      archived: false,
      archivedPath: primaryArchivedPath,
      inspection: blockedInspection,
      inspections: archivedInspections,
      newStopDetected: true,
      newRiskStopDetected: true,
      conflictReason
    }
  }

  if (archivedInspections.length === 0) {
    return {
      archived: false,
      archivedPath: null,
      inspection: blockedInspection,
      inspections: [],
      newStopDetected: false,
      newRiskStopDetected: false,
      conflictReason: null
    }
  }

  // Item #540 Round 2 P0-C: Always classify by highest-risk stop across ALL archived stops
  // (e.g. bound-dir `100715` NEVER masked by common-dir `401`!).
  const primaryInspection =
    archivedInspections.find((item) => !item.isSessionExpiryOnly) ?? archivedInspections[0]
  return {
    archived: true,
    archivedPath: primaryArchivedPath,
    inspection: primaryInspection,
    inspections: archivedInspections,
    newStopDetected: false,
    conflictReason: null
  }
}

interface DoctorHoldInspection {
  platformStopPresent: boolean
  platformStopCode: string | null
  platformStopMessage: string | null
  holdCode: string | null
  holdMessage: string | null
  upstreamDetails: ChannelUpstreamErrorDetails | null
}

function inspectDoctorHoldAndStop(data: LiepinDoctorData | null | undefined): DoctorHoldInspection {
  const raw =
    data?.raw && typeof data.raw === 'object' && !Array.isArray(data.raw) ? data.raw : null
  const rawAccount =
    raw?.account && typeof raw.account === 'object' && !Array.isArray(raw.account)
      ? (raw.account as Record<string, unknown>)
      : null
  const rawHold =
    rawAccount?.hold && typeof rawAccount.hold === 'object' && !Array.isArray(rawAccount.hold)
      ? (rawAccount.hold as Record<string, unknown>)
      : null
  const rawPlatformStop =
    raw?.platformStop &&
    typeof raw.platformStop === 'object' &&
    !Array.isArray(raw.platformStop)
      ? (raw.platformStop as Record<string, unknown>)
      : null

  const platformStopPresent =
    data?.platformStop?.present === true || rawPlatformStop?.present === true
  const platformStopCode =
    (typeof data?.platformStop?.code === 'string' && data.platformStop.code.trim()) ||
    (typeof rawPlatformStop?.code === 'string' && rawPlatformStop.code.trim()) ||
    null
  const platformStopMessage =
    (typeof data?.platformStop?.message === 'string' && data.platformStop.message.trim()) ||
    (typeof rawPlatformStop?.message === 'string' && rawPlatformStop.message.trim()) ||
    null

  const holdCode =
    (typeof data?.accountHold?.code === 'string' && data.accountHold.code.trim()) ||
    (typeof rawHold?.code === 'string' && rawHold.code.trim()) ||
    null
  const holdMessage =
    (typeof data?.accountHold?.message === 'string' && data.accountHold.message.trim()) ||
    (typeof data?.accountHold?.reason === 'string' && data.accountHold.reason.trim()) ||
    (typeof rawHold?.message === 'string' && rawHold.message.trim()) ||
    (typeof rawHold?.reason === 'string' && rawHold.reason.trim()) ||
    null
  const upstreamDetails =
    sanitizeUpstreamDetails(rawHold) ??
    sanitizeUpstreamDetails(rawPlatformStop) ??
    sanitizeUpstreamDetails(
      data?.accountHold && typeof data.accountHold === 'object'
        ? (data.accountHold as unknown as Record<string, unknown>)
        : null
    )

  return {
    platformStopPresent,
    platformStopCode,
    platformStopMessage,
    holdCode,
    holdMessage,
    upstreamDetails
  }
}

export interface ChannelProtocolClient {
  whoami: (options?: {
    internalRecoveryProbe?: boolean
    probeSessionStop?: boolean
  }) => Promise<CliExecutionResult<LiepinWhoamiData>>
  quota: () => Promise<CliExecutionResult<LiepinQuotaData>>
  jobs?: () => Promise<CliExecutionResult<LiepinJobsData>>
  doctor?: (
    workspaceDir?: string,
    options?: { internalRecoveryProbe?: boolean }
  ) => Promise<CliExecutionResult<LiepinDoctorData>>
  workspaceInit?: (workspaceDir?: string) => Promise<CliExecutionResult<LiepinWorkspaceInitData>>
  workspaceInitLedger?: (
    workspaceDir?: string
  ) => Promise<CliExecutionResult<Record<string, unknown>>>
  ledgerMigrate?: (
    workspaceDir?: string
  ) => Promise<CliExecutionResult<Record<string, unknown>>>
  workspaceBind?: (
    inputFilePath: string,
    workspaceDir?: string
  ) => Promise<CliExecutionResult<Record<string, unknown>>>
  workspaceClearHold?: (
    note: string,
    workspaceDir?: string,
    options?: {
      humanVerified?: boolean
      accountId?: string | null
      disallowRiskUpgrade?: boolean
      expectedStopHash?: string | null
    }
  ) => Promise<CliExecutionResult<Record<string, unknown>>>
  reconcile?: (params: {
    requestId: string
    messageId?: string
    jobNumber?: string
    settle?: 'confirmed-not-sent' | 'confirmed-sent' | 'confirmed-accepted' | 'abandoned-no-retry'
    reason?: string
    evidence?: string | Record<string, unknown>
    execute?: boolean
    workspaceDir?: string
  }) => Promise<CliExecutionResult<Record<string, unknown>>>
  abortActive: () => void
}

export interface PlatformActiveTaskLease {
  sessionId: string
  taskLabel: string
  acquiredAt: string
}

export interface EnsureLiepinWorkspaceResult {
  workspaceDir: string | null
  initializedNow: boolean
  boundNow: boolean
  configured: boolean
  sessionFilePath: string
  accountBound: boolean | null
  expectedUserId: string | null
  companyId: string | null
  ready: boolean
  issues: LiepinDoctorIssue[]
  ledgerMigrated?: boolean
  errorCode: string | null
  errorMessage: string | null
  remediation?: string
}

export interface ChannelOfficialViewController {
  setOfficialViewLocked: (platform: PlatformId, locked: boolean, slotKey?: ChannelSlotKey) => void
  isOfficialViewAlive: (platform: PlatformId, slotKey?: ChannelSlotKey) => boolean
}

export type ChannelStatusListener = (status: ChannelSessionStatus) => void

export interface ChannelCoordinatorOptions {
  liepinSessionPath: string
  platformSessionPaths?: Partial<Record<PlatformId, string>>
  hrWorkspace?: string
  recruitingSkillsPath?: string
  forbiddenRoots?: readonly string[]
  browserSources?: Partial<Record<PlatformId | ChannelSlotKey, ReadOnlyBrowserSessionSource>>
  protocolClients?: Partial<Record<PlatformId | ChannelSlotKey, ChannelProtocolClient>>
  protocolClientFactory?: (slot: ResolvedChannelAccountSlot) => ChannelProtocolClient
  officialViewController?: ChannelOfficialViewController
  onAbortAiTasks?: (platform: PlatformId, reason: string, slotKey?: ChannelSlotKey) => Promise<void> | void
  fetchImpl?: typeof globalThis.fetch
  skip51jobTokenExchange?: boolean
  whoamiRetryDelayMs?: number
  whoamiTransportCooldownMs?: number
  /** Silent handover cooldown range [minMs, maxMs] enforced on human_gui -> ai_running (default [5000, 10000]). */
  handoverCooldownRangeMs?: readonly [number, number]
  /** Post-clear risk-hold cooldown range [minMs, maxMs] preventing instant whoami slam (default [15000, 30000]). */
  postClearCooldownRangeMs?: readonly [number, number]
  /** Optional lock wait timeout override for `account-diagnostics.lock` (default 5000ms). */
  diagnosticsLockTimeoutMs?: number
  /** Injectable partition socket disconnect hook (defaults to Electron session.fromPartition(p).closeAllConnections()). */
  disconnectPartitionConnections?: (partition: string) => Promise<void | boolean> | void | boolean
  /** Injectable sleep function for deterministic unit tests. */
  sleep?: (ms: number) => Promise<void>
  now?: () => number
  isPidAlive?: (pid: number) => boolean
  platformStateRoot?: string
  onPlatformSessionPathUpdated?: (
    platform: PlatformId,
    sessionPath: string,
    accountId?: string
  ) => void
  onPlatformMutexQueued?: (event: PlatformMutexQueuedEvent) => void
  onPlatformRecovered?: (event: {
    platform: PlatformId
    accountId: string
    slotKey: ChannelSlotKey
    scope: 'session_stop' | 'manual_clear'
    incidentId?: string
  }) => void
  isPlatformDisabled?: (platform: PlatformId) => boolean
  getDisabledPlatforms?: () => readonly PlatformId[]
}

export interface PlatformMutexQueuedEvent {
  platform: PlatformId
  accountId?: string
  slotKey?: ChannelSlotKey
  queueDepth: number
  label: string | null
  sessionId: string | null
  queuedAt: string
  message: string
}

export interface PlatformMutexDiagnostics {
  platform: PlatformId
  accountId?: string
  slotKey?: ChannelSlotKey
  queueDepth: number
  totalQueuedWaits: number
  lastQueuedAt: string | null
  lastQueuedLabel: string | null
}

const DEFAULT_WHOAMI_RETRY_DELAY_MS = 800
export const DEFAULT_WHOAMI_TRANSPORT_COOLDOWN_MS = 15_000

const PERSISTENT_WHOAMI_TRANSPORT_CATEGORIES: ReadonlySet<string> = new Set([
  'dns',
  'timeout',
  'proxy',
  'tls',
  'connection_refused'
])

const PERSISTENT_WHOAMI_TRANSPORT_CODE_RE =
  /^(?:ENOTFOUND|EAI_AGAIN|ECONNREFUSED|CLI_TIMEOUT|TIMEOUT_ERR|ETIMEDOUT|UND_ERR_CONNECT_TIMEOUT|UND_ERR_HEADERS_TIMEOUT)$/i

const PERSISTENT_WHOAMI_TRANSPORT_TEXT_RE =
  /\b(?:ENOTFOUND|EAI_AGAIN|ECONNREFUSED|CLI_TIMEOUT|TIMEOUT_ERR)\b/i

const TRANSIENT_WHOAMI_CODE_RE =
  /^(?:ACCOUNT_BUSY|ACCOUNT_LOCKED|SQLITE_BUSY|DATABASE_LOCKED|LOCK_BUSY|EBUSY|CLI_TIMEOUT|CLI_ABORTED|ETIMEDOUT|ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|EPIPE|EHOSTUNREACH|ENETUNREACH|FETCH_FAILED|NETWORK_ERROR|UND_ERR_CONNECT_TIMEOUT|UND_ERR_HEADERS_TIMEOUT|UND_ERR_SOCKET)$/i

const TRANSIENT_WHOAMI_TEXT_RE =
  /\b(?:ACCOUNT_BUSY|ACCOUNT_LOCKED|SQLITE_BUSY|DATABASE_LOCKED|CLI_TIMEOUT|CLI_ABORTED|ETIMEDOUT|ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|EPIPE|EHOSTUNREACH|ENETUNREACH|FETCH_FAILED|NETWORK_ERROR|SOCKET_HANG_UP)\b|fetch failed|socket hang up|network error|timed?\s*out|请求超时|网络(?:异常|错误|超时)|账号锁|锁(?:定|占用)/i

const UNAUTHENTICATED_WHOAMI_CODE_RE =
  /(?:COOKIES_INCOMPLETE|AUTH_REQUIRED|AUTH_EXPIRED|UNAUTHENTICATED|UNAUTHORIZED|NOT_LOGGED_IN|LOGGED_OUT|LOGIN_REQUIRED|LOGIN_EXPIRED|LOGIN_TOKEN_MISSING|SESSION_EXPIRED|SESSION_INVALID|SESSION_MISSING|SESSION_NOT_FOUND|SESSION_REQUIRED|COOKIE_EXPIRED|COOKIE_INVALID|COOKIE_MISSING|NO_SESSION|BOSS_IDENTITY_UNVERIFIED|BOSS_PROBE_IDENTITY_UNVERIFIED|BOSS_RELOGIN_REQUIRED|ACCOUNT_IDENTITY_CONFLICT|ACCOUNT_IDENTITY_MISSING)/i

const UNAUTHENTICATED_WHOAMI_TEXT_RE =
  /未登录|登录(?:态)?(?:已)?(?:失效|过期)|登录态验证失败|缺少.*(?:核心\s*Cookie|Cookie|会话)|重新登录|扫码登录/i

function sleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve()
  return new Promise((resolve) => setTimeout(resolve, ms))
}

export function isPersistentWhoamiTransportFailure(
  res: CliExecutionResult<LiepinWhoamiData>
): boolean {
  if (res.ok || res.signal.isRiskBlocked || res.signal.isAuthLost) return false
  const category = res.errorMeta?.transportCategory?.trim().toLowerCase() ?? ''
  if (category && PERSISTENT_WHOAMI_TRANSPORT_CATEGORIES.has(category)) {
    return true
  }
  const causeCode = res.errorMeta?.causeCode?.trim() ?? ''
  if (causeCode && PERSISTENT_WHOAMI_TRANSPORT_CODE_RE.test(causeCode)) {
    return true
  }
  const codes = [res.errorCode, res.signal.code].filter(
    (v): v is string => typeof v === 'string' && v.trim().length > 0
  )
  if (codes.some((c) => PERSISTENT_WHOAMI_TRANSPORT_CODE_RE.test(c.trim()))) {
    return true
  }
  const combined = [
    res.errorCode,
    res.errorMessage,
    res.signal.code,
    res.signal.chineseReason,
    res.rawStderr,
    res.rawStdout
  ]
    .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
    .join('\n')
  if (PERSISTENT_WHOAMI_TRANSPORT_TEXT_RE.test(combined)) {
    return true
  }
  if (
    isTransportErrorCodeOrMeta(res.errorCode || res.signal.code, res.errorMeta) &&
    !category &&
    /timed?\s*out|请求超时|getaddrinfo/i.test(combined)
  ) {
    return true
  }
  return false
}

function isPostClearCooldownError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false
  const code = (err as { code?: unknown }).code
  if (typeof code === 'string' && code.trim().toUpperCase() === 'POST_CLEAR_COOLDOWN_ACTIVE') {
    return true
  }
  const msg = err instanceof Error ? err.message : ''
  return /\bPOST_CLEAR_COOLDOWN_ACTIVE\b/.test(msg)
}

function isTransientWhoamiFailure(res: CliExecutionResult<LiepinWhoamiData>): boolean {
  if (res.ok || res.signal.isRiskBlocked || res.signal.isAuthLost) return false
  // Do NOT blindly retry persistent DNS/timeout/proxy/TLS/refused failures after 800ms
  if (isPersistentWhoamiTransportFailure(res)) return false
  const codes = [res.errorCode, res.signal.code].filter(
    (v): v is string => typeof v === 'string' && v.trim().length > 0
  )
  if (codes.some((c) => TRANSIENT_WHOAMI_CODE_RE.test(c.trim()))) {
    return true
  }
  const combined = [
    res.errorCode,
    res.errorMessage,
    res.signal.code,
    res.signal.chineseReason,
    res.rawStderr,
    res.rawStdout
  ]
    .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
    .join('\n')
  return TRANSIENT_WHOAMI_TEXT_RE.test(combined)
}

function isUnauthenticatedWhoamiFailure(res: CliExecutionResult<LiepinWhoamiData>): boolean {
  if (res.signal.isAuthLost || res.signal.category === 'auth_required') return true
  const codes = [res.errorCode, res.signal.code].filter(
    (v): v is string => typeof v === 'string' && v.trim().length > 0
  )
  if (codes.some((c) => UNAUTHENTICATED_WHOAMI_CODE_RE.test(c.trim()))) {
    return true
  }
  const combined = [res.errorMessage, res.signal.chineseReason]
    .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
    .join('\n')
  return UNAUTHENTICATED_WHOAMI_TEXT_RE.test(combined)
}

const COOKIES_INCOMPLETE_CODES = new Set([
  'LIEPIN_COOKIES_INCOMPLETE',
  'BOSS_COOKIES_INCOMPLETE',
  'ZHILIAN_COOKIES_INCOMPLETE',
  '51JOB_COOKIES_INCOMPLETE'
])

function platformDisplayName(platform: PlatformId): string {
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

export function createPlatformProtocolClient(
  runner: NodeCliRunner,
  platform: PlatformId,
  slot?: ResolvedChannelAccountSlot
): ChannelProtocolClient {
  if (!slot && platform === 'liepin') {
    return runner
  }
  const wrap = <T>(fn: () => Promise<T>): Promise<T> =>
    slot ? runner.runWithAccountSlot(slot, fn) : fn()
  const ws = slot?.workspaceDir
  if (platform === 'liepin') {
    return {
      whoami: (options) =>
        wrap(() =>
          options?.internalRecoveryProbe || options?.probeSessionStop
            ? runner.channelWhoami('liepin', ws, options)
            : runner.whoami()
        ),
      quota: () => wrap(() => runner.quota()),
      jobs: () => wrap(() => runner.jobs()),
      doctor: (workspaceDir?: string, options?: { internalRecoveryProbe?: boolean }) =>
        wrap(() =>
          options?.internalRecoveryProbe
            ? runner.channelDoctor('liepin', workspaceDir ?? ws, options)
            : runner.doctor(workspaceDir ?? ws)
        ),
      workspaceInit: (workspaceDir?: string) => wrap(() => runner.workspaceInit(workspaceDir ?? ws)),
      workspaceBind: (inputFilePath: string, workspaceDir?: string) =>
        wrap(() => runner.workspaceBind(inputFilePath, workspaceDir ?? ws)),
      workspaceClearHold: (
        note: string,
        workspaceDir?: string,
        options?: {
          humanVerified?: boolean
          accountId?: string | null
          disallowRiskUpgrade?: boolean
          expectedStopHash?: string | null
        }
      ) => wrap(() => runner.workspaceClearHold(note, workspaceDir ?? ws, options)),
      reconcile: (params) =>
        wrap(() =>
          runner.channelReconcile('liepin', {
            ...params,
            workspaceDir: params.workspaceDir ?? ws
          })
        ),
      abortActive: () => runner.abortActive(slot ? slot.slotKey : 'liepin')
    }
  }
  return {
    whoami: (options) => wrap(() => runner.channelWhoami(platform, ws, options)),
    quota: () => wrap(() => runner.channelQuota(platform, { workspaceDir: ws })),
    jobs: () => wrap(() => runner.channelJobs(platform, { workspaceDir: ws })),
    doctor: (workspaceDir?: string, options?: { internalRecoveryProbe?: boolean }) =>
      wrap(() => runner.channelDoctor(platform, workspaceDir ?? ws, options)),
    workspaceInit: (workspaceDir?: string) =>
      wrap(() => runner.channelWorkspaceInit(platform, workspaceDir ?? ws)),
    ...(platform === 'boss'
      ? {
          workspaceInitLedger: (workspaceDir?: string) =>
            wrap(() => runner.channelWorkspaceInitLedger('boss', workspaceDir ?? ws))
        }
      : {}),
    ...(platform === 'zhilian'
      ? {
          ledgerMigrate: (workspaceDir?: string) =>
            wrap(() => runner.channelLedgerMigrate('zhilian', workspaceDir ?? ws))
        }
      : {}),
    workspaceBind: (inputFilePath: string, workspaceDir?: string) =>
      wrap(() => runner.channelWorkspaceBind(platform, inputFilePath, workspaceDir ?? ws)),
    workspaceClearHold: (
      note: string,
      workspaceDir?: string,
      options?: {
        humanVerified?: boolean
        accountId?: string | null
        disallowRiskUpgrade?: boolean
        expectedStopHash?: string | null
      }
    ) =>
      wrap(() =>
        runner.channelWorkspaceClearHold(platform, note, workspaceDir ?? ws, options)
      ),
    reconcile: (params) =>
      wrap(() =>
        runner.channelReconcile(platform, {
          ...params,
          workspaceDir: params.workspaceDir ?? ws
        })
      ),
    abortActive: () => runner.abortActive(slot ? slot.slotKey : platform)
  }
}

function extractReconcileEvidenceFromPayload(
  payload: Record<string, unknown> | null
): { confirmed: boolean | null; historyCount: number | null } {
  if (!payload) {
    return { confirmed: null, historyCount: null }
  }
  const asRec = (val: unknown): Record<string, unknown> | null =>
    val && typeof val === 'object' && !Array.isArray(val) ? (val as Record<string, unknown>) : null

  const sources: Record<string, unknown>[] = [payload]
  for (const key of [
    'reconciliation',
    'result',
    'evidence',
    'summary',
    'verification',
    'data',
    'history'
  ] as const) {
    const nested = asRec(payload[key])
    if (nested) sources.push(nested)
  }

  let historyCount: number | null = null
  for (const src of sources) {
    for (const numKey of [
      'historyCount',
      'messageCount',
      'messagesCount',
      'matchedCount',
      'sentCount',
      'outboundCount'
    ] as const) {
      const v = src[numKey]
      if (typeof v === 'number' && Number.isFinite(v) && v >= 0) {
        historyCount = Math.floor(v)
        break
      }
    }
    if (historyCount !== null) break
    if (Array.isArray(src.messages)) {
      historyCount = src.messages.length
      break
    }
    if (Array.isArray(src.history)) {
      historyCount = src.history.length
      break
    }
  }

  let confirmed: boolean | null = null
  for (const src of sources) {
    for (const boolKey of [
      'confirmed',
      'effectConfirmed',
      'sent',
      'matched',
      'messageSent',
      'delivered'
    ] as const) {
      if (typeof src[boolKey] === 'boolean') {
        confirmed = src[boolKey] as boolean
        break
      }
    }
    if (confirmed !== null) break
    for (const strKey of ['status', 'outcome', 'disposition', 'reconcileStatus'] as const) {
      const raw = src[strKey]
      if (typeof raw !== 'string') continue
      const norm = raw.trim().toLowerCase()
      if (
        norm === 'confirmed' ||
        norm === 'confirmed_success' ||
        norm === 'confirmed-sent' ||
        norm === 'confirmed_sent' ||
        norm === 'sent' ||
        norm === 'delivered' ||
        norm === 'matched'
      ) {
        confirmed = true
        break
      }
      if (
        norm === 'confirmed-not-sent' ||
        norm === 'confirmed_not_sent' ||
        norm === 'not-sent' ||
        norm === 'not_sent' ||
        norm === 'not-found' ||
        norm === 'not_found' ||
        norm === 'unconfirmed' ||
        norm === 'no_match'
      ) {
        confirmed = false
        break
      }
    }
    if (confirmed !== null) break
  }

  if (confirmed === null && historyCount === 0) {
    confirmed = false
  }

  return { confirmed, historyCount }
}

const HISTORICAL_ABANDON_MIN_AGE_MS = 24 * 60 * 60 * 1000

type CanonicalStaleLockDisposition =
  | 'confirmed-not-sent'
  | 'confirmed-sent'
  | 'abandoned-no-retry'

function normalizeStaleLockConfirmDisposition(
  disposition?: StaleLockConfirmDisposition | null
): CanonicalStaleLockDisposition | undefined {
  if (!disposition) return undefined
  switch (disposition) {
    case 'confirmed-not-sent':
    case 'confirmed_not_sent':
      return 'confirmed-not-sent'
    case 'confirmed-sent':
    case 'confirmed_sent':
      return 'confirmed-sent'
    case 'abandoned-no-retry':
    case 'abandoned_no_retry':
      return 'abandoned-no-retry'
    default:
      return undefined
  }
}

function formatDateSpanLabel(oldest: string | null, newest: string | null): string {
  const fmt = (iso: string | null): string | null => {
    if (!iso) return null
    const m = /^(\d{4}-\d{2}-\d{2})/.exec(iso)
    return m ? m[1]! : iso.slice(0, 10)
  }
  const a = fmt(oldest)
  const b = fmt(newest)
  if (a && b) return a === b ? a : `${a} ~ ${b}`
  return a || b || ''
}

function buildLockOrUnresolvedWorkspaceWarning(
  platform: PlatformId,
  code: string,
  lockInspection: SlotLockInspectionResult,
  fallbackMessage?: string
): ChannelWorkspaceWarning {
  const label = platformDisplayName(platform)
  const activeLock = lockInspection.activePidLocks[0] ?? null
  if (activeLock) {
    const telemetry = formatLockTelemetrySummary(activeLock)
    return {
      code: 'ACCOUNT_LOCK_ACTIVE_PID',
      message: `${label}当前有活跃进程持有账号写锁（${telemetry}），等待其自然结束后即可继续。`,
      remediation: '当前任务执行完成后写锁会自动释放，无需人工清锁。',
      canReconcileStaleLock: false,
      lockOperation: activeLock.operation,
      lockRequestId: activeLock.requestId,
      lockPidAlive: true,
      lockHasSubmission: activeLock.hasSubmission,
      hasActiveLockFile: true
    }
  }
  const primaryLock =
    lockInspection.staleLocks[0] ??
    lockInspection.suppressedMarkReadLocks[0] ??
    null
  const effectiveUnresolved =
    lockInspection.unresolvedIntents.length > 0
      ? lockInspection.unresolvedIntents
      : lockInspection.allUnresolvedIntents
  const primaryIntent = effectiveUnresolved[0] ?? null
  const unresolvedMeta = summarizeUnresolvedIntents(effectiveUnresolved)
  const hasActiveLockFile = Boolean(primaryLock)

  const lockOperation = primaryLock?.operation ?? primaryIntent?.operation ?? null
  const lockRequestId = primaryLock?.requestId ?? primaryIntent?.requestId ?? null
  const lockHasSubmission =
    primaryLock?.hasSubmission ?? primaryIntent?.hasSubmission ?? null

  const telemetry = primaryLock
    ? formatLockTelemetrySummary(primaryLock)
    : primaryIntent
      ? formatLockTelemetrySummary({
          operation: primaryIntent.operation,
          requestId: primaryIntent.requestId,
          hasSubmission: primaryIntent.hasSubmission
        })
      : null

  if (!hasActiveLockFile && unresolvedMeta.unresolvedCount > 0) {
    const dateSpan = formatDateSpanLabel(
      unresolvedMeta.oldestUnresolvedAt,
      unresolvedMeta.newestUnresolvedAt
    )
    const spanSuffix = dateSpan ? `，时间范围 ${dateSpan}` : ''
    const firstSuffix = telemetry ? `（首个 ${telemetry}）` : ''
    return {
      code: code || 'UNRESOLVED_REQUESTS',
      message: `${label}存在 ${unresolvedMeta.unresolvedCount} 条历史结果不明记录（当前无活跃写锁${spanSuffix}），后续仅按候选人粒度自动跳过对应人选，不影响账号其他任务${firstSuffix}。`,
      remediation: '账号保持健康可正常调度；对应候选人已自动防重跳过，无需暂停整号。',
      canReconcileStaleLock: false,
      lockOperation,
      lockRequestId,
      lockPidAlive: false,
      lockHasSubmission,
      unresolvedCount: unresolvedMeta.unresolvedCount,
      oldestUnresolvedAt: unresolvedMeta.oldestUnresolvedAt,
      newestUnresolvedAt: unresolvedMeta.newestUnresolvedAt,
      unresolvedSummary: unresolvedMeta.unresolvedSummary,
      hasActiveLockFile: false
    }
  }

  const extraUnresolvedSuffix =
    unresolvedMeta.unresolvedCount > 1
      ? `（另有共 ${unresolvedMeta.unresolvedCount} 条历史未决记录将按候选人粒度自动跳过）`
      : ''
  const friendlyMessage = telemetry
    ? `${label}存在历史结果不明记录（${telemetry}）${extraUnresolvedSuffix}，后续仅按候选人粒度自动跳过，不影响账号其他任务。`
    : fallbackMessage || `${label}存在历史结果不明记录，后续仅按候选人粒度自动跳过，不影响账号其他任务。`
  const friendlyRemediation =
    '账号保持健康可正常调度；对应候选人已自动防重跳过，不影响其他候选人与后续定时任务。'
  return {
    code,
    message: friendlyMessage,
    remediation: friendlyRemediation,
    canReconcileStaleLock: false,
    lockOperation,
    lockRequestId,
    lockPidAlive: primaryLock?.pidAlive ?? false,
    lockHasSubmission,
    ...(unresolvedMeta.unresolvedCount > 0
      ? {
          unresolvedCount: unresolvedMeta.unresolvedCount,
          oldestUnresolvedAt: unresolvedMeta.oldestUnresolvedAt,
          newestUnresolvedAt: unresolvedMeta.newestUnresolvedAt,
          unresolvedSummary: unresolvedMeta.unresolvedSummary
        }
      : {}),
    hasActiveLockFile
  }
}

interface ExtractedWhoamiIdentity {
  accountId: string | null
  accountName: string | null
  companyId: string | null
  companyName: string | null
}

function pickNonEmptyString(...values: unknown[]): string | null {
  for (const val of values) {
    if (typeof val === 'string' && val.trim().length > 0) {
      return val.trim()
    }
    if (typeof val === 'number' && Number.isFinite(val)) {
      return String(val)
    }
  }
  return null
}

function extractWhoamiIdentity(whoamiData: Record<string, unknown>): ExtractedWhoamiIdentity {
  const identitySub =
    whoamiData.identity &&
    typeof whoamiData.identity === 'object' &&
    !Array.isArray(whoamiData.identity)
      ? (whoamiData.identity as Record<string, unknown>)
      : null

  const accountId = pickNonEmptyString(
    whoamiData.accountId,
    whoamiData.userId,
    whoamiData.hruid,
    identitySub?.accountId,
    identitySub?.userId,
    identitySub?.hruid
  )
  const accountName = pickNonEmptyString(
    whoamiData.accountName,
    whoamiData.userName,
    whoamiData.name,
    whoamiData.user,
    whoamiData.hruser,
    identitySub?.accountName,
    identitySub?.userName,
    identitySub?.name,
    identitySub?.hruser
  )
  const companyId = pickNonEmptyString(
    whoamiData.companyId,
    whoamiData.orgId,
    whoamiData.ctmid,
    identitySub?.companyId,
    identitySub?.orgId,
    identitySub?.ctmid
  )
  const companyName = pickNonEmptyString(
    whoamiData.companyName,
    whoamiData.orgName,
    whoamiData.company,
    identitySub?.companyName,
    identitySub?.orgName,
    identitySub?.company
  )

  return { accountId, accountName, companyId, companyName }
}

function createCodedError(code: string, message: string): Error & { code: string } {
  const err = new Error(message) as Error & { code: string }
  err.code = code
  return err
}

async function readJsonObjectOrNull(filePath: string): Promise<Record<string, unknown> | null> {
  try {
    const raw = await fs.readFile(filePath, 'utf8')
    const parsed = JSON.parse(raw) as unknown
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>
    }
    return null
  } catch {
    return null
  }
}

const POST_CLEAR_COOLDOWN_FILENAME = 'post-clear-cooldown.json'
const CLEARING_IN_PROGRESS_TTL_MS = 120_000
const ACCOUNT_DIAGNOSTICS_LOCK_FILENAME = 'account-diagnostics.lock'
const DIAGNOSTICS_LOCK_STALE_MS = 15_000
const DIAGNOSTICS_LOCK_REMOTE_STALE_MS = 60_000
const DIAGNOSTICS_LOCK_TIMEOUT_MS = 5_000
const MAX_ACKNOWLEDGED_EVENT_IDS = 500
const MAX_COLLISION_CLOCK_SKEW_MS = 5 * 60_000
const MAX_PERSISTED_POST_CLEAR_COOLDOWN_MS = 24 * 60 * 60 * 1000
const MAX_SAFE_EPOCH_MS = 8_640_000_000_000_000

function parseSafeTimestampMs(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0 && raw <= MAX_SAFE_EPOCH_MS) {
    return Math.floor(raw)
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (!trimmed) return null
    if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
      const n = Number(trimmed)
      return Number.isFinite(n) && n > 0 && n <= MAX_SAFE_EPOCH_MS ? Math.floor(n) : null
    }
    const parsed = Date.parse(trimmed)
    return Number.isFinite(parsed) && parsed > 0 && parsed <= MAX_SAFE_EPOCH_MS ? parsed : null
  }
  return null
}

function sanitizeProbeErrorForLog(err: unknown): string {
  const code =
    err && typeof err === 'object' && 'code' in err && typeof (err as { code?: unknown }).code === 'string'
      ? (err as { code: string }).code.trim()
      : ''
  const rawMsg = err instanceof Error ? err.message : typeof err === 'string' ? err : 'unknown error'
  const cleaned = rawMsg
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\b(?:cookie|authorization|token|at|rt|lt_auth|ehireToken|jwtToken)\s*[=:]\s*[^\s,;]+/gi, '[REDACTED]')
    .replace(/(?<!\d)1[3-9]\d{9}(?!\d)/g, '[REDACTED_PHONE]')
    .replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, '[REDACTED_EMAIL]')
    .trim()
    .slice(0, 180)
  return code ? `${code}: ${cleaned}` : cleaned
}

async function writeJsonFileAtomically0600(
  filePath: string,
  data: Record<string, unknown>,
  options?: { beforeRename?: () => Promise<void> }
): Promise<void> {
  const dir = path.dirname(filePath)
  await fs.mkdir(dir, { recursive: true, mode: 0o700 })
  const tmpFile = path.join(dir, `.${path.basename(filePath)}.${randomUUID()}.tmp`)
  try {
    await fs.writeFile(tmpFile, `${JSON.stringify(data, null, 2)}\n`, {
      encoding: 'utf8',
      mode: 0o600
    })
    await fs.chmod(tmpFile, 0o600).catch(() => undefined)
    if (options?.beforeRename) {
      await options.beforeRename()
    }
    await fs.rename(tmpFile, filePath)
    await fs.chmod(filePath, 0o600).catch(() => undefined)
  } catch (err) {
    await fs.unlink(tmpFile).catch(() => undefined)
    throw err
  }
}

function createInitialStatus(
  platform: PlatformId,
  slot?: {
    slotId?: string
    label?: string
    partition?: string
    isDefault?: boolean
    serverInstanceId?: string
  }
): ChannelSessionStatus {
  const slotId = normalizeSlotId(slot?.slotId)
  const slotKey = makeChannelSlotKey(platform, slotId)
  return {
    platform,
    slotId,
    slotKey,
    accountLabel: slot?.label ?? (slotId === DEFAULT_ACCOUNT_SLOT_ID ? '主账号' : slotId),
    partition: slot?.partition ?? buildChannelSlotPartition(platform, slotId),
    isDefault: slot?.isDefault ?? slotId === DEFAULT_ACCOUNT_SLOT_ID,
    state: 'logged_out',
    accountName: null,
    accountId: null,
    companyName: null,
    quotaSummary: null,
    interventionKind: null,
    interventionReason: null,
    interventionCode: null,
    workspaceWarning: null,
    aiStartedAt: null,
    lastSyncedAt: null,
    officialViewLocked: false,
    protocolAllowed: false,
    sessionTurnActive: false,
    activeActionLabel: null,
    activeToolName: null,
    lockMode: 'idle',
    statusVersion: 1,
    ...(slot?.serverInstanceId ? { serverInstanceId: slot.serverInstanceId } : {}),
    updatedAt: new Date().toISOString()
  }
}

export interface BossQuotaChannelsExtraction {
  hasChannels: boolean
  communicationRemaining: number | null
  searchChatRemaining: number | null
}

export function extractBossQuotaChannels(data: unknown): BossQuotaChannelsExtraction {
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return { hasChannels: false, communicationRemaining: null, searchChatRemaining: null }
  }
  const obj = data as Record<string, unknown>
  const nestedData =
    obj.data && typeof obj.data === 'object' && !Array.isArray(obj.data)
      ? (obj.data as Record<string, unknown>)
      : null
  const nestedResponse =
    obj.response && typeof obj.response === 'object' && !Array.isArray(obj.response)
      ? (obj.response as Record<string, unknown>)
      : null
  const nestedRespData =
    nestedResponse?.data &&
    typeof nestedResponse.data === 'object' &&
    !Array.isArray(nestedResponse.data)
      ? (nestedResponse.data as Record<string, unknown>)
      : null
  const rawChannels =
    (Array.isArray(obj.channels) && obj.channels) ||
    (Array.isArray(nestedData?.channels) && nestedData.channels) ||
    (Array.isArray(nestedRespData?.channels) && nestedRespData.channels) ||
    null

  if (!rawChannels) {
    const directComm =
      typeof obj.communicationRemaining === 'number' && Number.isFinite(obj.communicationRemaining)
        ? Math.max(0, Math.trunc(obj.communicationRemaining))
        : null
    const directSearch =
      typeof obj.searchChatRemaining === 'number' && Number.isFinite(obj.searchChatRemaining)
        ? Math.max(0, Math.trunc(obj.searchChatRemaining))
        : null
    return {
      hasChannels: directComm !== null || directSearch !== null,
      communicationRemaining: directComm,
      searchChatRemaining: directSearch
    }
  }

  let communicationRemaining: number | null = null
  let searchChatRemaining: number | null = null
  for (const item of rawChannels) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue
    const rec = item as Record<string, unknown>
    if (rec.available === false) continue
    const channelId = typeof rec.channel === 'string' ? rec.channel.trim().toLowerCase() : ''
    const rawRem = rec.remaining
    const parsedRem =
      typeof rawRem === 'number' && Number.isFinite(rawRem)
        ? Math.max(0, Math.trunc(rawRem))
        : typeof rawRem === 'string' && rawRem.trim() !== '' && Number.isFinite(Number(rawRem))
          ? Math.max(0, Math.trunc(Number(rawRem)))
          : null
    if (parsedRem === null) continue
    if (channelId === 'communication') {
      communicationRemaining = parsedRem
    } else if (channelId === 'search-chat' || channelId === 'search_chat') {
      searchChatRemaining = parsedRem
    }
  }
  return {
    hasChannels: true,
    communicationRemaining,
    searchChatRemaining
  }
}

export interface ZhilianQuotaScenesExtraction {
  hasZhilianScenes: boolean
  searchChatRemaining: number | null
  freelyChatRemaining: number | null
  talentRemaining: number | null
  chatRemaining: number | null
  aiProxyChatRemaining: number | null
  registrationShareRewardRemaining: number | null
  freeTalentWhiteRemaining: number | null
}

function parseNonNegativeQuotaInt(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return Math.max(0, Math.trunc(value))
  }
  if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) {
    return Math.max(0, Math.trunc(Number(value)))
  }
  return null
}

function parseZhilianSceneRemaining(raw: unknown): number | null {
  const direct = parseNonNegativeQuotaInt(raw)
  if (direct !== null) return direct
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const rec = raw as Record<string, unknown>
  const unused = parseNonNegativeQuotaInt(rec.unused)
  if (unused !== null) return unused
  const remaining = parseNonNegativeQuotaInt(rec.remaining)
  if (remaining !== null) return remaining
  const total = parseNonNegativeQuotaInt(rec.total)
  const used = parseNonNegativeQuotaInt(rec.used)
  if (total !== null && used !== null) {
    return Math.max(0, total - used)
  }
  return null
}

export function extractZhilianQuotaScenes(data: unknown): ZhilianQuotaScenesExtraction {
  const empty: ZhilianQuotaScenesExtraction = {
    hasZhilianScenes: false,
    searchChatRemaining: null,
    freelyChatRemaining: null,
    talentRemaining: null,
    chatRemaining: null,
    aiProxyChatRemaining: null,
    registrationShareRewardRemaining: null,
    freeTalentWhiteRemaining: null
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) return empty
  const obj = data as Record<string, unknown>
  const nestedData =
    obj.data && typeof obj.data === 'object' && !Array.isArray(obj.data)
      ? (obj.data as Record<string, unknown>)
      : null
  const nestedResponse =
    obj.response && typeof obj.response === 'object' && !Array.isArray(obj.response)
      ? (obj.response as Record<string, unknown>)
      : null
  const nestedRespData =
    nestedResponse?.data &&
    typeof nestedResponse.data === 'object' &&
    !Array.isArray(nestedResponse.data)
      ? (nestedResponse.data as Record<string, unknown>)
      : null
  const nestedQuota =
    obj.quota && typeof obj.quota === 'object' && !Array.isArray(obj.quota)
      ? (obj.quota as Record<string, unknown>)
      : null

  const out: ZhilianQuotaScenesExtraction = { ...empty }
  const assignScene = (rawKey: string, val: unknown): void => {
    const key = rawKey.trim()
    if (!key) return
    const parsed = parseZhilianSceneRemaining(val)
    if (parsed === null) return
    switch (key) {
      case 'searchChat':
      case 'searchChatRemaining':
        out.searchChatRemaining = parsed
        out.hasZhilianScenes = true
        break
      case 'freelyChat':
      case 'freelyChatRemaining':
        out.freelyChatRemaining = parsed
        out.hasZhilianScenes = true
        break
      case 'talent':
      case 'talentRemaining':
        out.talentRemaining = parsed
        out.hasZhilianScenes = true
        break
      case 'chat':
        out.chatRemaining = parsed
        out.hasZhilianScenes = true
        break
      case 'aiProxyChat':
        out.aiProxyChatRemaining = parsed
        out.hasZhilianScenes = true
        break
      case 'registrationShareReward':
        out.registrationShareRewardRemaining = parsed
        out.hasZhilianScenes = true
        break
      case 'freeTalentWhite':
        out.freeTalentWhiteRemaining = parsed
        out.hasZhilianScenes = true
        break
      default:
        break
    }
  }

  const candidateArrays = [
    obj.scenes,
    obj.items,
    nestedData?.scenes,
    nestedData?.items,
    nestedRespData?.scenes,
    nestedRespData?.items,
    nestedQuota?.scenes,
    nestedQuota?.items
  ]
  for (const arr of candidateArrays) {
    if (!Array.isArray(arr)) continue
    for (const entry of arr) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue
      const rec = entry as Record<string, unknown>
      const sceneName = typeof rec.scene === 'string' ? rec.scene.trim() : ''
      if (!sceneName) continue
      assignScene(sceneName, rec)
    }
    if (out.hasZhilianScenes) return out
  }

  const candidateMaps = [
    obj.scenes && !Array.isArray(obj.scenes) && typeof obj.scenes === 'object'
      ? (obj.scenes as Record<string, unknown>)
      : null,
    obj.byScene && !Array.isArray(obj.byScene) && typeof obj.byScene === 'object'
      ? (obj.byScene as Record<string, unknown>)
      : null,
    nestedData?.scenes && !Array.isArray(nestedData.scenes) && typeof nestedData.scenes === 'object'
      ? (nestedData.scenes as Record<string, unknown>)
      : null,
    nestedQuota,
    nestedData,
    obj
  ]
  for (const mapObj of candidateMaps) {
    if (!mapObj) continue
    for (const k of [
      'searchChat',
      'freelyChat',
      'talent',
      'chat',
      'aiProxyChat',
      'registrationShareReward',
      'freeTalentWhite',
      'freelyChatRemaining',
      'talentRemaining'
    ]) {
      if (k in mapObj) {
        assignScene(k, mapObj[k])
      }
    }
    if (out.hasZhilianScenes) {
      if (out.searchChatRemaining === null && 'searchChatRemaining' in mapObj) {
        assignScene('searchChatRemaining', mapObj.searchChatRemaining)
      }
      return out
    }
  }

  return out
}

export interface BossWorkspacePaidSearchInspection {
  configExists: boolean
  unsafePath: boolean
  workspaceDir: string | null
  configPath: string | null
  expectedUserId: string | null
  revision: number | null
  authorized: boolean
  policyMode: BossPaidSearchPolicyMode
  paidSearchMaxCardsPerRound: number | 'unlimited'
  liveJobsPaidSearchAllowed: boolean
  paidSearchApproval: BossPaidSearchApprovalMeta | null
}

async function assertNoSymlinkPathChain(pathsToCheck: readonly string[], fileLeaf?: string): Promise<boolean> {
  for (const dir of pathsToCheck) {
    try {
      const st = await fs.lstat(dir)
      if (st.isSymbolicLink() || !st.isDirectory()) return false
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') continue
      return false
    }
  }
  if (fileLeaf) {
    try {
      const st = await fs.lstat(fileLeaf)
      if (st.isSymbolicLink() || !st.isFile()) return false
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') return false
    }
  }
  return true
}

const BOSS_LEGACY_LEDGER_SOURCE_FILES = [
  path.join('整理索引', '候选人跟进索引.json'),
  '推荐台账.json',
  '面试反馈台账.json'
] as const

/**
 * Item #733: Safely prunes ONLY DSH-created empty transient scratch directories
 * (`runs/_dsh-inbox`, `runs`, `附件简历/_dsh`, `附件简历`) inside BOSS `dataRoot`
 * when `boss-ledger.sqlite` and all legacy JSON ledgers are absent.
 *
 * Fail-closed invariants:
 * - Refuses symlinks anywhere in the inspected tree.
 * - Refuses to remove anything if ANY regular file or unknown directory exists anywhere
 *   under `dataRoot` (100% preserves `recruit-boss workspace init-ledger`'s historical-data guard).
 * - Uses `fs.rmdir` bottom-up only (never `rm -rf`), so concurrent file creation fails safely.
 */
export async function pruneEmptyDshBossScratchDirsBeforeLedgerInit(
  dataRoot: string
): Promise<boolean> {
  const resolvedRoot = path.resolve(expandHomeDir(dataRoot))
  try {
    const rootStat = await fs.lstat(resolvedRoot)
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) return false
  } catch {
    return false
  }

  // Abort if SQLite primary ledger already exists or cannot be checked cleanly
  try {
    await fs.lstat(path.join(resolvedRoot, 'boss-ledger.sqlite'))
    return false
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') return false
  }

  // Abort if any legacy JSON ledger file exists
  for (const rel of BOSS_LEGACY_LEDGER_SOURCE_FILES) {
    try {
      await fs.lstat(path.join(resolvedRoot, rel))
      return false
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') return false
    }
  }

  let topEntries: fsSync.Dirent[]
  try {
    topEntries = await fs.readdir(resolvedRoot, { withFileTypes: true })
  } catch {
    return false
  }
  if (topEntries.length === 0) return false

  const allowedSubtreeChild: Record<string, string> = {
    runs: '_dsh-inbox',
    附件简历: '_dsh'
  }
  const rmdirPlan: string[] = []

  for (const entry of topEntries) {
    const allowedChildName = allowedSubtreeChild[entry.name]
    if (!allowedChildName) return false
    const topPath = path.join(resolvedRoot, entry.name)
    let topStat: fsSync.Stats
    try {
      topStat = await fs.lstat(topPath)
    } catch {
      return false
    }
    if (topStat.isSymbolicLink() || !topStat.isDirectory()) return false

    let children: fsSync.Dirent[]
    try {
      children = await fs.readdir(topPath, { withFileTypes: true })
    } catch {
      return false
    }
    for (const child of children) {
      if (child.name !== allowedChildName) return false
      const childPath = path.join(topPath, child.name)
      let childStat: fsSync.Stats
      try {
        childStat = await fs.lstat(childPath)
      } catch {
        return false
      }
      if (childStat.isSymbolicLink() || !childStat.isDirectory()) return false
      let grandChildren: fsSync.Dirent[]
      try {
        grandChildren = await fs.readdir(childPath, { withFileTypes: true })
      } catch {
        return false
      }
      if (grandChildren.length > 0) return false
      rmdirPlan.push(childPath)
    }
    rmdirPlan.push(topPath)
  }

  let removedAny = false
  for (const dirPath of rmdirPlan) {
    try {
      await fs.rmdir(dirPath)
      removedAny = true
    } catch {
      return false
    }
  }
  return removedAny
}

export async function inspectBossWorkspacePaidSearchPolicy(
  workspaceDir: string | null | undefined,
  jobId?: string | null
): Promise<BossWorkspacePaidSearchInspection> {
  const trimmedWs = typeof workspaceDir === 'string' ? workspaceDir.trim() : ''
  const defaultRes: BossWorkspacePaidSearchInspection = {
    configExists: false,
    unsafePath: false,
    workspaceDir: trimmedWs || null,
    configPath: null,
    expectedUserId: null,
    revision: null,
    authorized: false,
    policyMode: 'disabled',
    paidSearchMaxCardsPerRound: 0,
    liveJobsPaidSearchAllowed: false,
    paidSearchApproval: null
  }
  if (!trimmedWs) return defaultRes

  const resolvedWs = path.resolve(trimmedWs)
  const cfgRoot = path.join(resolvedWs, '招聘配置')
  const bossCfgDir = path.join(cfgRoot, 'boss')
  const configPath = path.join(bossCfgDir, '当前配置.json')

  const safe = await assertNoSymlinkPathChain([resolvedWs, cfgRoot, bossCfgDir], configPath)
  if (!safe) {
    return {
      ...defaultRes,
      unsafePath: true,
      workspaceDir: resolvedWs,
      configPath
    }
  }

  const config = await readJsonObjectOrNull(configPath)
  if (!config) {
    return {
      ...defaultRes,
      workspaceDir: resolvedWs,
      configPath
    }
  }

  const accountObj =
    config.account && typeof config.account === 'object' && !Array.isArray(config.account)
      ? (config.account as Record<string, unknown>)
      : null
  const expectedUserId = pickNonEmptyString(accountObj?.expectedUserId)
  const revision =
    typeof config.revision === 'number' && Number.isInteger(config.revision) && config.revision >= 0
      ? config.revision
      : null

  const policy =
    config.policy && typeof config.policy === 'object' && !Array.isArray(config.policy)
      ? (config.policy as Record<string, unknown>)
      : {}
  const rawMode =
    typeof policy.paidSearchCardPolicy === 'string' ? policy.paidSearchCardPolicy.trim() : ''
  const rawCap = policy.paidSearchMaxCardsPerRound
  const isDisabled = rawMode === 'disabled'
  const isUnlimited = !isDisabled && (rawMode === 'user-target-unlimited' || rawCap === 'unlimited')
  const numericCap =
    !isDisabled && typeof rawCap === 'number' && Number.isInteger(rawCap) && rawCap > 0
      ? rawCap
      : 0
  const liveJobsPaidSearchAllowed = policy.liveJobsPaidSearchAllowed === true

  const roles = Array.isArray(config.roles) ? (config.roles as Array<Record<string, unknown>>) : []
  const cleanJobId = typeof jobId === 'string' ? jobId.trim() : ''
  const matchedRole = cleanJobId
    ? roles.find(
        (r) =>
          r &&
          typeof r === 'object' &&
          (String(r.bossJobId ?? '').trim() === cleanJobId ||
            String(r.jobId ?? '').trim() === cleanJobId ||
            String(r.key ?? '').trim() === cleanJobId)
      )
    : undefined
  const roleAllowed = matchedRole
    ? matchedRole.paidSearchAllowed === true
    : liveJobsPaidSearchAllowed ||
      roles.some((r) => r && typeof r === 'object' && r.enabled !== false && r.paidSearchAllowed === true)

  const authorized = !isDisabled && (isUnlimited || numericCap > 0) && roleAllowed
  const policyMode: BossPaidSearchPolicyMode = !authorized
    ? 'disabled'
    : isUnlimited
      ? 'user-target-unlimited'
      : 'fixed-cap'

  const rawApproval =
    policy.paidSearchApproval &&
    typeof policy.paidSearchApproval === 'object' &&
    !Array.isArray(policy.paidSearchApproval)
      ? (policy.paidSearchApproval as Record<string, unknown>)
      : null
  const paidSearchApproval: BossPaidSearchApprovalMeta | null = rawApproval
    ? {
        authorized: rawApproval.authorized === true,
        authorizedAt: pickNonEmptyString(rawApproval.authorizedAt),
        authorizedBy: pickNonEmptyString(rawApproval.authorizedBy),
        userApprovalQuote: pickNonEmptyString(rawApproval.userApprovalQuote),
        revokedAt: pickNonEmptyString(rawApproval.revokedAt),
        revokeReason: pickNonEmptyString(rawApproval.revokeReason)
      }
    : null

  return {
    configExists: true,
    unsafePath: false,
    workspaceDir: resolvedWs,
    configPath,
    expectedUserId,
    revision,
    authorized,
    policyMode,
    paidSearchMaxCardsPerRound: isUnlimited && authorized ? 'unlimited' : authorized ? numericCap : 0,
    liveJobsPaidSearchAllowed,
    paidSearchApproval
  }
}

export interface ConfigureBossSlotPaidSearchParams {
  enabled: boolean
  userApprovalQuote?: string
  reason?: string
  authorizedBy?: string
  expectedUserId?: string
}

export interface ConfigureBossSlotPaidSearchResult {
  ok: boolean
  code?: string
  message: string
  slotKey: ChannelSlotKey
  accountId: string
  accountLabel: string
  revision?: number
  backupFile?: string
  backupPath?: string
  authorized?: boolean
  policyMode?: BossPaidSearchPolicyMode
  paidSearchMaxCardsPerRound?: number | 'unlimited'
  liveJobsPaidSearchAllowed?: boolean
  paidSearchApproval?: BossPaidSearchApprovalMeta
}

export function buildQuotaSummary(
  quotaRes: CliExecutionResult<LiepinQuotaData> | null
): ChannelQuotaSummary | null {
  if (!quotaRes?.ok || !quotaRes.data) return null
  const data = quotaRes.data
  const bossChannels = extractBossQuotaChannels(data)
  const zhilianScenes = bossChannels.hasChannels
    ? null
    : extractZhilianQuotaScenes(data)
  const chatCredits =
    typeof data.chatCredits === 'number'
      ? data.chatCredits
      : bossChannels.communicationRemaining
  const resumeViewCredits =
    typeof data.resumeViewCredits === 'number' ? data.resumeViewCredits : null
  const activeJobCount = typeof data.activeJobCount === 'number' ? data.activeJobCount : null
  const rawSummary =
    typeof data.summary === 'string' && data.summary.trim()
      ? data.summary.trim()
      : bossChannels.hasChannels
        ? `沟通余 ${bossChannels.communicationRemaining ?? '-'} / 搜索畅聊卡 ${bossChannels.searchChatRemaining ?? '-'} 张`
        : zhilianScenes?.hasZhilianScenes
          ? `推荐池 ${zhilianScenes.talentRemaining ?? '-'} / 搜索开聊 ${zhilianScenes.searchChatRemaining ?? '-'} / 畅聊 ${zhilianScenes.freelyChatRemaining ?? '-'}`
          : chatCredits !== null || resumeViewCredits !== null
            ? `开聊点 ${chatCredits ?? '-'} / 简历查看 ${resumeViewCredits ?? '-'}`
            : null
  return {
    chatCredits,
    resumeViewCredits,
    activeJobCount,
    ...(bossChannels.hasChannels
      ? {
          communicationRemaining: bossChannels.communicationRemaining,
          searchChatRemaining: bossChannels.searchChatRemaining
        }
      : zhilianScenes?.hasZhilianScenes
        ? {
            searchChatRemaining: zhilianScenes.searchChatRemaining,
            freelyChatRemaining: zhilianScenes.freelyChatRemaining,
            talentRemaining: zhilianScenes.talentRemaining
          }
        : {}),
    rawSummary,
    checkedAt: new Date().toISOString()
  }
}

export class ChannelSessionCoordinator {
  private readonly slots = new Map<ChannelSlotKey, ResolvedChannelAccountSlot>()
  private readonly statuses = new Map<ChannelSlotKey, ChannelSessionStatus>()
  private readonly browserSources = new Map<ChannelSlotKey, ReadOnlyBrowserSessionSource>()
  private readonly lastSnapshots = new Map<ChannelSlotKey, BrowserSessionSnapshot>()
  private readonly hydratedDiskSessions = new Set<ChannelSlotKey>()
  private readonly initializedBossLedgerKeys = new Set<string>()
  private readonly protocolClients = new Map<ChannelSlotKey, ChannelProtocolClient>()
  private protocolClientFactory?: (slot: ResolvedChannelAccountSlot) => ChannelProtocolClient
  private readonly listeners = new Set<ChannelStatusListener>()
  private liepinSessionPath: string
  private readonly platformSessionPaths = new Map<ChannelSlotKey, string>()
  private hrWorkspace: string | null
  private recruitingSkillsPath: string | null
  private readonly forbiddenRoots: readonly string[]
  private officialViewController?: ChannelOfficialViewController
  private onAbortAiTasks?: (
    platform: PlatformId,
    reason: string,
    slotKey?: ChannelSlotKey
  ) => Promise<void> | void
  private readonly fetchImpl?: typeof globalThis.fetch
  private readonly skip51jobTokenExchange: boolean
  private readonly whoamiRetryDelayMs: number
  private readonly whoamiTransportCooldownMs: number
  private readonly handoverCooldownRangeMs: readonly [number, number]
  private readonly postClearCooldownRangeMs: readonly [number, number]
  private readonly diagnosticsLockTimeoutMs: number
  private readonly disconnectPartitionConnectionsHook?: (
    partition: string
  ) => Promise<void | boolean> | void | boolean
  private readonly sleepFn: (ms: number) => Promise<void>
  private readonly slotHandoverCooldownUntil = new Map<ChannelSlotKey, number>()
  private readonly slotPostClearCooldownUntil = new Map<ChannelSlotKey, number>()
  private readonly slotClearingInProgress = new Set<ChannelSlotKey>()
  private readonly slotChatRecoveryInFlight = new Set<ChannelSlotKey>()
  private readonly inFlightCollisionAck = new Map<
    ChannelSlotKey,
    Promise<{
      acknowledged: boolean
      collisionAcknowledgedAt: string
      remainingCount: number
      stillActive: boolean
      platform: PlatformId
      accountId: string
      slotKey: ChannelSlotKey
      diagnosticsPath: string
      status: ChannelSessionStatus
    }>
  >()
  private readonly lastWebviewActivityAt = new Map<ChannelSlotKey, number>()
  private readonly freshWhoamiCache = new Map<
    ChannelSlotKey,
    { at: number; result: CliExecutionResult<LiepinWhoamiData> }
  >()
  private readonly lastQuotaFetchedAt = new Map<ChannelSlotKey, number>()
  private readonly lastResidualLockInspectAt = new Map<ChannelSlotKey, number>()
  private readonly now: () => number
  private readonly isPidAlive: (pid: number) => boolean
  private readonly inFlightWhoamiProbe = new Map<
    string,
    Promise<CliExecutionResult<LiepinWhoamiData>>
  >()
  private readonly slotSyncEpochs = new Map<ChannelSlotKey, number>()
  private readonly slotVerificationInFlight = new Set<ChannelSlotKey>()
  private readonly slotManualSyncInFlight = new Map<ChannelSlotKey, number>()
  private readonly pendingRecoveryBrowserSnapshots = new Map<
    ChannelSlotKey,
    { snapshot: BrowserSessionSnapshot; capturedAt: number; cookiesFingerprint: string }
  >()
  /** Item #816 Fix C: Bounded 1-shot tracker of new core auth cookie hashes attempted via background `auto-relogin-sync`. */
  private readonly autoReloginAttemptedHashes = new Map<ChannelSlotKey, Set<string>>()
  /** Item #816 Fix C + #733: Tracks recent background auto-relogin recovery so subsequent HR `verify_and_recover` confirms `recovered: true`. */
  private readonly lastAutoReloginRecoveredAt = new Map<ChannelSlotKey, number>()
  private readonly lastRecoveryIncidentBySlot = new Map<
    ChannelSlotKey,
    { incidentId: string; syncedAt: string }
  >()
  private readonly serverInstanceId = randomUUID()
  private snapshotSeq = 0
  private readonly lastWhoamiTransportFailureAt = new Map<
    ChannelSlotKey,
    { at: number; errorCode: string; errorMessage: string; remediation?: string }
  >()
  private readonly platformStateRoot: string | null
  private readonly onPlatformSessionPathUpdated?: (
    platform: PlatformId,
    sessionPath: string,
    accountId?: string
  ) => void
  private onPlatformMutexQueued?: (event: PlatformMutexQueuedEvent) => void
  private onPlatformRecovered?: (event: {
    platform: PlatformId
    accountId: string
    slotKey: ChannelSlotKey
    scope: 'session_stop' | 'manual_clear'
    incidentId?: string
  }) => void
  private readonly slotStatusVersions = new Map<ChannelSlotKey, number>()
  private readonly platformMutexTails = new Map<ChannelSlotKey, Promise<void>>()
  private readonly platformMutexCounts = new Map<ChannelSlotKey, number>()
  private readonly platformMutexQueuedWaits = new Map<ChannelSlotKey, number>()
  private readonly platformMutexLastQueued = new Map<
    ChannelSlotKey,
    { at: string; label: string | null }
  >()
  private readonly platformMutexContext = new AsyncLocalStorage<ReadonlySet<ChannelSlotKey>>()
  private readonly activeTaskByPlatform = new Map<ChannelSlotKey, PlatformActiveTaskLease>()
  private readonly isPlatformDisabledFn?: (platform: PlatformId) => boolean
  private readonly getDisabledPlatformsFn?: () => readonly PlatformId[]

  constructor(options: ChannelCoordinatorOptions) {
    this.platformStateRoot = options.platformStateRoot
      ? path.resolve(expandHomeDir(options.platformStateRoot))
      : null
    assertSafePlatformStatePathInVitest(
      this.platformStateRoot ?? path.join(os.homedir(), '.local', 'state'),
      'ChannelSessionCoordinator'
    )
    const defaultSessionOpts = this.platformStateRoot
      ? { stateBaseDir: this.platformStateRoot }
      : undefined
    this.liepinSessionPath = options.liepinSessionPath
    this.platformSessionPaths.set(
      makeChannelSlotKey('liepin', DEFAULT_ACCOUNT_SLOT_ID),
      options.platformSessionPaths?.liepin ?? options.liepinSessionPath
    )
    this.platformSessionPaths.set(
      makeChannelSlotKey('boss', DEFAULT_ACCOUNT_SLOT_ID),
      options.platformSessionPaths?.boss ?? defaultPlatformSessionPath('boss', defaultSessionOpts)
    )
    this.platformSessionPaths.set(
      makeChannelSlotKey('zhilian', DEFAULT_ACCOUNT_SLOT_ID),
      options.platformSessionPaths?.zhilian ??
        defaultPlatformSessionPath('zhilian', defaultSessionOpts)
    )
    this.platformSessionPaths.set(
      makeChannelSlotKey('51job', DEFAULT_ACCOUNT_SLOT_ID),
      options.platformSessionPaths?.['51job'] ??
        defaultPlatformSessionPath('51job', defaultSessionOpts)
    )
    for (const sessionPath of this.platformSessionPaths.values()) {
      if (sessionPath) {
        assertSafePlatformStatePathInVitest(sessionPath, 'ChannelSessionCoordinator')
      }
    }
    this.hrWorkspace = options.hrWorkspace ? path.resolve(expandHomeDir(options.hrWorkspace)) : null
    this.recruitingSkillsPath = options.recruitingSkillsPath
      ? path.resolve(expandHomeDir(options.recruitingSkillsPath))
      : null
    this.forbiddenRoots = options.forbiddenRoots ?? []
    this.officialViewController = options.officialViewController
    this.onAbortAiTasks = options.onAbortAiTasks
    this.fetchImpl = options.fetchImpl
    this.skip51jobTokenExchange = Boolean(options.skip51jobTokenExchange)
    this.whoamiRetryDelayMs =
      typeof options.whoamiRetryDelayMs === 'number' && options.whoamiRetryDelayMs >= 0
        ? options.whoamiRetryDelayMs
        : DEFAULT_WHOAMI_RETRY_DELAY_MS
    this.whoamiTransportCooldownMs =
      typeof options.whoamiTransportCooldownMs === 'number' &&
      options.whoamiTransportCooldownMs >= 0
        ? options.whoamiTransportCooldownMs
        : DEFAULT_WHOAMI_TRANSPORT_COOLDOWN_MS
    this.handoverCooldownRangeMs = options.handoverCooldownRangeMs ?? [
      DEFAULT_HANDOVER_COOLDOWN_MIN_MS,
      DEFAULT_HANDOVER_COOLDOWN_MAX_MS
    ]
    this.postClearCooldownRangeMs = options.postClearCooldownRangeMs ?? [
      DEFAULT_POST_CLEAR_COOLDOWN_MIN_MS,
      DEFAULT_POST_CLEAR_COOLDOWN_MAX_MS
    ]
    this.diagnosticsLockTimeoutMs =
      typeof options.diagnosticsLockTimeoutMs === 'number' && options.diagnosticsLockTimeoutMs > 0
        ? options.diagnosticsLockTimeoutMs
        : DIAGNOSTICS_LOCK_TIMEOUT_MS
    this.disconnectPartitionConnectionsHook = options.disconnectPartitionConnections
    this.sleepFn = options.sleep ?? sleep
    this.now = options.now ?? Date.now
    this.isPidAlive = options.isPidAlive ?? defaultIsPidAlive
    this.onPlatformSessionPathUpdated = options.onPlatformSessionPathUpdated
    this.onPlatformMutexQueued = options.onPlatformMutexQueued
    this.onPlatformRecovered = options.onPlatformRecovered
    this.protocolClientFactory = options.protocolClientFactory
    this.isPlatformDisabledFn = options.isPlatformDisabled
    this.getDisabledPlatformsFn = options.getDisabledPlatforms

    const nowIso = new Date().toISOString()
    for (const descriptor of DEFAULT_CHANNEL_REGISTRY) {
      const slotKey = makeChannelSlotKey(descriptor.platform, DEFAULT_ACCOUNT_SLOT_ID)
      const defaultSlot: ResolvedChannelAccountSlot = {
        platform: descriptor.platform,
        accountId: DEFAULT_ACCOUNT_SLOT_ID,
        slotKey,
        label: '主账号',
        isDefault: true,
        createdAt: nowIso,
        partition: descriptor.partition,
        workspaceDir: this.hrWorkspace ?? '',
        sessionPath:
          this.platformSessionPaths.get(slotKey) ??
          defaultPlatformSessionPath(descriptor.platform, defaultSessionOpts),
        stateRoot: undefined
      }
      this.slots.set(slotKey, defaultSlot)
      const persistedCooldownUntilMs = this.restorePostClearCooldownFromDiskSync(slotKey)
      const initialStatus = createInitialStatus(descriptor.platform, {
        slotId: DEFAULT_ACCOUNT_SLOT_ID,
        label: '主账号',
        partition: descriptor.partition,
        isDefault: true,
        serverInstanceId: this.serverInstanceId
      })
      if (persistedCooldownUntilMs > 0) {
        initialStatus.postClearCooldownUntil = new Date(persistedCooldownUntilMs).toISOString()
      }
      this.slotStatusVersions.set(slotKey, initialStatus.statusVersion ?? 1)
      this.statuses.set(slotKey, initialStatus)
    }

    if (options.browserSources) {
      for (const [key, source] of Object.entries(options.browserSources)) {
        if (!source) continue
        const resolved = this.resolveSlotTarget(key as ChannelTarget)
        this.browserSources.set(resolved.slotKey, source)
      }
    }
    if (options.protocolClients) {
      for (const [key, client] of Object.entries(options.protocolClients)) {
        if (!client) continue
        const resolved = this.resolveSlotTarget(key as ChannelTarget)
        this.protocolClients.set(resolved.slotKey, client)
      }
    }
  }

  private getDefaultSlotIdForPlatform(platform: PlatformId): string {
    for (const slot of this.slots.values()) {
      if (slot.platform === platform && slot.isDefault) {
        return slot.accountId
      }
    }
    return DEFAULT_ACCOUNT_SLOT_ID
  }

  resolveSlotTarget(
    target: ChannelTarget,
    accountId?: string | null
  ): { platform: PlatformId; slotId: string; slotKey: ChannelSlotKey } {
    if (typeof target === 'string' && target.includes(':')) {
      const parsed = parseChannelSlotKey(target)
      if (!parsed) {
        throw new Error(`UNKNOWN_CHANNEL_SLOT: ${target}`)
      }
      return {
        platform: parsed.platform,
        slotId: parsed.accountId,
        slotKey: makeChannelSlotKey(parsed.platform, parsed.accountId)
      }
    }
    const platform = target as PlatformId
    const slotId =
      typeof accountId === 'string' && accountId.trim()
        ? accountId.trim()
        : this.getDefaultSlotIdForPlatform(platform)
    return {
      platform,
      slotId,
      slotKey: makeChannelSlotKey(platform, slotId)
    }
  }

  private ensureSlotStatusInitialized(slotKey: ChannelSlotKey): ChannelSessionStatus {
    const existing = this.statuses.get(slotKey)
    if (existing) return existing
    const parsed = parseChannelSlotKey(slotKey)
    if (!parsed) {
      throw new Error(`UNKNOWN_CHANNEL_SLOT: ${slotKey}`)
    }
    const slot = this.slots.get(slotKey)
    const initial = createInitialStatus(parsed.platform, {
      slotId: parsed.accountId,
      label: slot?.label ?? (parsed.accountId === DEFAULT_ACCOUNT_SLOT_ID ? '主账号' : parsed.accountId),
      partition: slot?.partition ?? buildChannelSlotPartition(parsed.platform, parsed.accountId),
      isDefault: slot?.isDefault ?? parsed.accountId === DEFAULT_ACCOUNT_SLOT_ID,
      serverInstanceId: this.serverInstanceId
    })
    this.slotStatusVersions.set(slotKey, initial.statusVersion ?? 1)
    this.statuses.set(slotKey, initial)
    return initial
  }

  setProtocolClientFactory(
    factory: (slot: ResolvedChannelAccountSlot) => ChannelProtocolClient
  ): void {
    this.protocolClientFactory = factory
  }

  registerAccountSlot(
    slot: ResolvedChannelAccountSlot,
    protocolClient?: ChannelProtocolClient
  ): ChannelSessionStatus {
    if (slot.stateRoot) {
      assertSafePlatformStatePathInVitest(slot.stateRoot, 'ChannelSessionCoordinator')
    }
    if (slot.sessionPath) {
      assertSafePlatformStatePathInVitest(slot.sessionPath, 'ChannelSessionCoordinator')
    }
    this.slots.set(slot.slotKey, { ...slot })
    if (slot.sessionPath) {
      const resolvedPath = path.resolve(expandHomeDir(slot.sessionPath))
      // Preserve explicit custom default-slot session paths (e.g. from plugin options/tests)
      const isDefaultWithExistingPath =
        slot.accountId === DEFAULT_ACCOUNT_SLOT_ID && this.platformSessionPaths.has(slot.slotKey)
      if (!isDefaultWithExistingPath) {
        this.platformSessionPaths.set(slot.slotKey, resolvedPath)
        if (slot.platform === 'liepin' && slot.accountId === DEFAULT_ACCOUNT_SLOT_ID) {
          this.liepinSessionPath = resolvedPath
        }
      }
    }
    if (protocolClient) {
      this.protocolClients.set(slot.slotKey, protocolClient)
    } else if (!this.protocolClients.has(slot.slotKey) && this.protocolClientFactory) {
      this.protocolClients.set(slot.slotKey, this.protocolClientFactory(slot))
    }

    const persistedCooldownUntilMs = this.restorePostClearCooldownFromDiskSync(slot.slotKey)
    const persistedCooldownIso =
      persistedCooldownUntilMs > 0 ? new Date(persistedCooldownUntilMs).toISOString() : undefined

    const prev = this.statuses.get(slot.slotKey)
    if (!prev) {
      const created = createInitialStatus(slot.platform, {
        slotId: slot.accountId,
        label: slot.label,
        partition: slot.partition,
        isDefault: slot.isDefault,
        serverInstanceId: this.serverInstanceId
      })
      if (persistedCooldownIso) {
        created.postClearCooldownUntil = persistedCooldownIso
      }
      this.slotStatusVersions.set(slot.slotKey, created.statusVersion ?? 1)
      this.statuses.set(slot.slotKey, created)
      return { ...created }
    }
    const next: ChannelSessionStatus = {
      ...prev,
      slotId: slot.accountId,
      slotKey: slot.slotKey,
      accountLabel: slot.label,
      partition: slot.partition,
      isDefault: slot.isDefault,
      ...(persistedCooldownIso ? { postClearCooldownUntil: persistedCooldownIso } : {})
    }
    this.statuses.set(slot.slotKey, next)
    return { ...next }
  }

  unregisterAccountSlot(platform: PlatformId, accountId: string): void {
    if (accountId === DEFAULT_ACCOUNT_SLOT_ID) return
    const slotKey = makeChannelSlotKey(platform, accountId)
    this.protocolClients.get(slotKey)?.abortActive()
    this.slots.delete(slotKey)
    this.statuses.delete(slotKey)
    this.browserSources.delete(slotKey)
    this.lastSnapshots.delete(slotKey)
    this.pendingRecoveryBrowserSnapshots.delete(slotKey)
    this.hydratedDiskSessions.delete(slotKey)
    this.protocolClients.delete(slotKey)
    this.platformSessionPaths.delete(slotKey)
    this.activeTaskByPlatform.delete(slotKey)
    this.slotPostClearCooldownUntil.delete(slotKey)
    this.slotClearingInProgress.delete(slotKey)
    this.inFlightCollisionAck.delete(slotKey)
  }

  syncConfiguredAccountSlots(
    allSlots: Record<PlatformId, ResolvedChannelAccountSlot[]>,
    protocolClientFactory?: (slot: ResolvedChannelAccountSlot) => ChannelProtocolClient
  ): void {
    if (protocolClientFactory) {
      this.protocolClientFactory = protocolClientFactory
    }
    const activeKeys = new Set<ChannelSlotKey>()
    for (const descriptor of DEFAULT_CHANNEL_REGISTRY) {
      const list = allSlots[descriptor.platform] ?? []
      for (const slot of list) {
        activeKeys.add(slot.slotKey)
        this.registerAccountSlot(slot)
      }
    }
    for (const existingKey of [...this.slots.keys()]) {
      if (!activeKeys.has(existingKey) && !existingKey.endsWith(`:${DEFAULT_ACCOUNT_SLOT_ID}`)) {
        const parsed = parseChannelSlotKey(existingKey)
        if (parsed) {
          this.unregisterAccountSlot(parsed.platform, parsed.accountId)
        }
      }
    }
  }

  getAccountSlot(platform: PlatformId, accountId?: string | null): ResolvedChannelAccountSlot | null {
    const resolved = this.resolveSlotTarget(platform, accountId)
    return this.slots.get(resolved.slotKey) ?? null
  }

  getPlatformAccountSlots(platform: PlatformId): ResolvedChannelAccountSlot[] {
    return [...this.slots.values()].filter((s) => s.platform === platform)
  }

  getSlotWorkspaceDir(slotKey: ChannelSlotKey): string | null {
    const slot = this.slots.get(slotKey)
    if (slot && slot.accountId !== DEFAULT_ACCOUNT_SLOT_ID && slot.workspaceDir) {
      return path.resolve(expandHomeDir(slot.workspaceDir))
    }
    return this.hrWorkspace
  }

  getSlotStateDir(target: ChannelTarget, accountIdOverride?: string): string {
    const { platform, slotKey } = this.resolveSlotTarget(target, accountIdOverride)
    const { accountId, explicitSlotStateRoot } = this.getSlotStopOptions(slotKey)
    if (explicitSlotStateRoot) {
      return path.resolve(expandHomeDir(explicitSlotStateRoot))
    }
    return path.dirname(resolvePlatformStopPaths(platform, this.platformStateRoot, accountId).stopFile)
  }

  getPlatformStateRoot(): string | null {
    return this.platformStateRoot
  }

  private getSlotStopOptions(slotKey: ChannelSlotKey): {
    accountId: string
    explicitSlotStateRoot: string | null
  } {
    const parsed = parseChannelSlotKey(slotKey)
    const slot = this.slots.get(slotKey)
    const accountId = parsed?.accountId ?? DEFAULT_ACCOUNT_SLOT_ID
    const explicitSlotStateRoot =
      accountId !== DEFAULT_ACCOUNT_SLOT_ID ? (slot?.stateRoot ?? null) : null
    return { accountId, explicitSlotStateRoot }
  }

  setOfficialViewController(controller: ChannelOfficialViewController): void {
    this.officialViewController = controller
  }

  setAbortAiTasksHook(
    hook: (platform: PlatformId, reason: string, slotKey?: ChannelSlotKey) => Promise<void> | void
  ): void {
    this.onAbortAiTasks = hook
  }

  setPlatformMutexQueuedHook(hook: (event: PlatformMutexQueuedEvent) => void): void {
    this.onPlatformMutexQueued = hook
  }

  registerBrowserSource(
    target: ChannelTarget,
    source: ReadOnlyBrowserSessionSource,
    accountId?: string
  ): void {
    const { slotKey } = this.resolveSlotTarget(target, accountId)
    this.browserSources.set(slotKey, source)
  }

  registerProtocolClient(
    target: ChannelTarget,
    client: ChannelProtocolClient,
    accountId?: string
  ): void {
    const { slotKey } = this.resolveSlotTarget(target, accountId)
    this.protocolClients.set(slotKey, client)
  }

  updateLiepinSessionPath(sessionPath: string, accountId?: string): void {
    this.updatePlatformSessionPath('liepin', sessionPath, accountId)
  }

  getLiepinSessionPath(accountId?: string): string {
    return this.getPlatformSessionPath('liepin', accountId)
  }

  updatePlatformSessionPath(
    target: ChannelTarget,
    sessionPath: string,
    accountId?: string
  ): void {
    const { platform, slotId, slotKey } = this.resolveSlotTarget(target, accountId)
    const resolved = path.resolve(expandHomeDir(sessionPath))
    this.platformSessionPaths.set(slotKey, resolved)
    if (platform === 'liepin' && slotId === DEFAULT_ACCOUNT_SLOT_ID) {
      this.liepinSessionPath = resolved
    }
    this.onPlatformSessionPathUpdated?.(platform, resolved, slotId)
  }

  getPlatformSessionPath(target: ChannelTarget, accountId?: string): string {
    const { platform, slotId, slotKey } = this.resolveSlotTarget(target, accountId)
    if (platform === 'liepin' && slotId === DEFAULT_ACCOUNT_SLOT_ID) {
      return this.platformSessionPaths.get(slotKey) ?? this.liepinSessionPath
    }
    const slot = this.slots.get(slotKey)
    return (
      this.platformSessionPaths.get(slotKey) ??
      slot?.sessionPath ??
      defaultPlatformSessionPath(
        platform,
        this.platformStateRoot ? { stateBaseDir: this.platformStateRoot } : undefined
      )
    )
  }

  updateHrWorkspace(workspaceDir: string): void {
    this.hrWorkspace = path.resolve(expandHomeDir(workspaceDir))
    for (const [slotKey, slot] of this.slots.entries()) {
      if (slot.accountId === DEFAULT_ACCOUNT_SLOT_ID) {
        this.slots.set(slotKey, { ...slot, workspaceDir: this.hrWorkspace })
      }
    }
  }

  updateRecruitingSkillsPath(skillsPath: string): void {
    const trimmed = skillsPath.trim()
    this.recruitingSkillsPath = trimmed ? path.resolve(expandHomeDir(trimmed)) : null
  }

  /**
   * Read-only startup hydration: checks whether a non-empty 0600 session cache already exists
   * for the specified platform in the configured HR workspace (or default session path).
   * If present, transitions `logged_out` -> `human_gui` without writing any files or cookies.
   */
  async hydrateFromExistingSession(
    target: ChannelTarget = 'liepin',
    accountId?: string
  ): Promise<boolean> {
    const { platform, slotId, slotKey } = this.resolveSlotTarget(target, accountId)
    const current = this.getStatus(slotKey)
    if (current.state !== 'logged_out') return true
    // Item #540 Round 4 P1-5: Snapshot slot statusVersion before async disk hydration so concurrent
    // actions (e.g. acknowledgeCollisionWarning advancing statusVersion) are NEVER overwritten by stale reads.
    const versionAtStart = current.statusVersion ?? 0

    const candidatePaths: string[] = []
    const pushCandidate = (p: string | null | undefined) => {
      if (!p) return
      const resolved = path.resolve(expandHomeDir(p))
      if (!candidatePaths.includes(resolved)) candidatePaths.push(resolved)
    }

    const slotWorkspace = this.getSlotWorkspaceDir(slotKey)
    if (slotWorkspace) {
      const fromConfig =
        platform === 'liepin'
          ? await readSessionCacheFromWorkspaceConfig(slotWorkspace).catch(() => null)
          : await readPlatformSessionCacheFromWorkspaceConfig(slotWorkspace, platform).catch(
              () => null
            )
      pushCandidate(fromConfig)
    }
    pushCandidate(this.getPlatformSessionPath(slotKey))
    if (slotId === DEFAULT_ACCOUNT_SLOT_ID) {
      pushCandidate(
        defaultPlatformSessionPath(
          platform,
          this.platformStateRoot ? { stateBaseDir: this.platformStateRoot } : undefined
        )
      )
    }

    for (const candidatePath of candidatePaths) {
      try {
        const stat = await fs.stat(candidatePath)
        if (!stat.isFile() || stat.size < 20) continue
        const raw = await fs.readFile(candidatePath, 'utf8')
        const parsed = JSON.parse(raw) as Record<string, unknown>

        let hasValidCookies = false
        if (platform === 'liepin') {
          const cookieJar = Array.isArray(parsed.cookieJar) ? parsed.cookieJar : []
          const cookies = Array.isArray(parsed.cookies) ? parsed.cookies : []
          hasValidCookies =
            cookieJar.length > 0 || cookies.length > 0 || typeof parsed.cookieHeader === 'string'
        } else if (platform === 'boss') {
          hasValidCookies = typeof parsed.cookie === 'string' && parsed.cookie.trim().length > 0
        } else if (platform === 'zhilian') {
          const ck =
            parsed.cookies && typeof parsed.cookies === 'object' && !Array.isArray(parsed.cookies)
              ? (parsed.cookies as Record<string, unknown>)
              : null
          hasValidCookies = Boolean(
            ck &&
              typeof ck.at === 'string' &&
              ck.at.trim().length > 0 &&
              typeof ck.rt === 'string' &&
              ck.rt.trim().length > 0
          )
        } else if (platform === '51job') {
          hasValidCookies =
            parsed.platform === '51job' &&
            Array.isArray(parsed.cookies) &&
            parsed.cookies.length > 0
        }
        if (!hasValidCookies) continue

        // Re-check state AND version after async disk I/O so hydration NEVER overwrites an active lock, sync, or ack
        const statusBeforeDiskChecks = this.getStatus(slotKey)
        if (
          statusBeforeDiskChecks.state !== 'logged_out' ||
          (statusBeforeDiskChecks.statusVersion ?? 0) !== versionAtStart
        ) {
          return true
        }

        // Item #540 Round 4 P0-2 Variant 4: Strict fail-closed if `post-clear-cooldown.json` read fails (EIO/corrupt)
        const cooldownDiskState = this.readPersistedPostClearStateSync(slotKey)
        if (cooldownDiskState.status === 'read_error') {
          this.updatePlatformSessionPath(slotKey, candidatePath)
          this.hydratedDiskSessions.add(slotKey)
          this.transitionPostClearReadErrorPause(slotKey, cooldownDiskState)
          return true
        }

        // Item #540 P0-3 & P1-9: Restore persisted post-clear cooldown and check active hard stop BEFORE
        // surfacing lower-priority collision warnings so hard stops (e.g. 100715 / risk_or_blocked 401) are NEVER masked!
        const persistedCooldownUntilMs = this.restorePostClearCooldownFromDiskSync(slotKey)
        const postClearCooldownUntil =
          persistedCooldownUntilMs > 0 ? new Date(persistedCooldownUntilMs).toISOString() : null
        const { accountId: stopAccountId, explicitSlotStateRoot } = this.getSlotStopOptions(slotKey)
        const stopScope = await this.resolveSlotStopScope(slotKey)
        const activeDiskStop = await inspectPlatformStopFile(
          platform,
          this.platformStateRoot,
          stopAccountId,
          explicitSlotStateRoot,
          stopScope
        ).catch(() => null)
        // Item #558 e6457 / msg_b0dbbfb8f51a: For BOSS, any `session-probe-risk-*.json` on disk takes
        // strict precedence over plain session expiry across restarts!
        const hydratedBossProbeRisk =
          platform === 'boss'
            ? await inspectBossSessionProbeRiskFiles(
                [
                  this.getSlotStateDir(slotKey),
                  path.dirname(path.resolve(expandHomeDir(candidatePath))),
                  activeDiskStop ? path.dirname(activeDiskStop.filePath) : null
                ],
                activeDiskStop?.rawSha256 ?? null
              )
            : null
        if (hydratedBossProbeRisk?.riskPresent) {
          const stopCode = hydratedBossProbeRisk.code || 'BOSS_RISK_CONFIRMATION_REQUIRED'
          const stopWarning = await this.buildEnrichedWorkspaceWarning(
            slotKey,
            stopCode,
            '检测到 BOSS 直聘平台风险或验证限制记录，已保留暂停状态，请在官方客户端核对限制与账号状态。'
          )
          const latestBeforeRisk = this.getStatus(slotKey)
          if (
            latestBeforeRisk.state !== 'logged_out' ||
            (latestBeforeRisk.statusVersion ?? 0) !== versionAtStart
          ) {
            return true
          }
          this.updatePlatformSessionPath(slotKey, candidatePath)
          this.hydratedDiskSessions.add(slotKey)
          this.transition(slotKey, {
            state: 'intervention_required',
            officialViewLocked: false,
            protocolAllowed: false,
            lastSyncedAt: stat.mtime.toISOString(),
            postClearCooldownUntil,
            interventionKind: 'risk_or_auth',
            interventionCode: stopCode,
            interventionReason: stopWarning.message,
            workspaceWarning: {
              ...stopWarning,
              canClearStop: true,
              isRiskHold: true
            }
          })
          return true
        }
        if (activeDiskStop && !activeDiskStop.isSessionExpiryOnly) {
          const stopCode = activeDiskStop.code || activeDiskStop.signal || 'PLATFORM_STOPPED'
          const stopWarning = await this.buildEnrichedWorkspaceWarning(
            slotKey,
            stopCode,
            activeDiskStop.summary
          )
          const latestBeforeRisk = this.getStatus(slotKey)
          if (
            latestBeforeRisk.state !== 'logged_out' ||
            (latestBeforeRisk.statusVersion ?? 0) !== versionAtStart
          ) {
            return true
          }
          this.updatePlatformSessionPath(slotKey, candidatePath)
          this.hydratedDiskSessions.add(slotKey)
          this.transition(slotKey, {
            state: 'intervention_required',
            officialViewLocked: false,
            protocolAllowed: false,
            lastSyncedAt: stat.mtime.toISOString(),
            postClearCooldownUntil,
            interventionKind: 'risk_or_auth',
            interventionCode: stopCode,
            interventionReason: stopWarning.message,
            workspaceWarning: {
              ...stopWarning,
              canClearStop: true,
              isRiskHold: true
            }
          })
          return true
        }

        // Item #540 Round 4 P1-4: Active unarchived 401 session-expiry stop on disk MUST hydrate
        // as login-expired `intervention_required` ("登录已失效"), NEVER `human_gui` + "已同步"!
        if (activeDiskStop && activeDiskStop.isSessionExpiryOnly) {
          const residualWarning = await this.inspectResidualLockOrUnresolvedWarning(slotKey)
          const latestBeforeAuth = this.getStatus(slotKey)
          if (
            latestBeforeAuth.state !== 'logged_out' ||
            (latestBeforeAuth.statusVersion ?? 0) !== versionAtStart
          ) {
            return true
          }
          const authCode =
            activeDiskStop.code && activeDiskStop.code !== '401'
              ? activeDiskStop.code
              : platform === 'zhilian'
                ? 'ZHILIAN_SESSION_INVALID'
                : platform === 'boss'
                  ? 'BOSS_SESSION_INVALID'
                  : 'SESSION_EXPIRED'
          this.updatePlatformSessionPath(slotKey, candidatePath)
          this.hydratedDiskSessions.add(slotKey)
          this.transition(slotKey, {
            state: 'intervention_required',
            officialViewLocked: false,
            protocolAllowed: false,
            lastSyncedAt: stat.mtime.toISOString(),
            postClearCooldownUntil,
            interventionKind: 'risk_or_auth',
            interventionCode: authCode,
            interventionReason: sanitizeSessionExpirySummaryForHr(platform, activeDiskStop.summary),
            ...(residualWarning ? { workspaceWarning: residualWarning } : {})
          })
          return true
        }

        const residualWarning = await this.inspectResidualLockOrUnresolvedWarning(slotKey)
        // Item #540 Round 4 P1-5: Re-check state AND statusVersion right before publishing hydrated status
        const latestBeforeGui = this.getStatus(slotKey)
        if (
          latestBeforeGui.state !== 'logged_out' ||
          (latestBeforeGui.statusVersion ?? 0) !== versionAtStart
        ) {
          return true
        }
        this.updatePlatformSessionPath(slotKey, candidatePath)
        this.hydratedDiskSessions.add(slotKey)
        this.transition(slotKey, {
          state: 'human_gui',
          officialViewLocked: false,
          protocolAllowed: false,
          lastSyncedAt: stat.mtime.toISOString(),
          postClearCooldownUntil,
          interventionKind: null,
          interventionReason: null,
          interventionCode: null,
          ...(residualWarning ? { workspaceWarning: residualWarning } : {})
        })
        return true
      } catch {
        // Try next candidate path
      }
    }
    return false
  }

  /**
   * Read-only startup hydration across all enabled platforms and configured account slots.
   */
  isPlatformDisabled(platform: PlatformId): boolean {
    return this.isPlatformDisabledFn?.(platform) === true
  }

  async hydrateExistingSessionsFromDisk(): Promise<PlatformId[]> {
    const slotKeys = [...this.slots.keys()].filter((slotKey) => {
      const parsed = parseChannelSlotKey(slotKey)
      return (
        parsed &&
        getChannelDescriptor(parsed.platform).availability === 'enabled' &&
        !this.isPlatformDisabled(parsed.platform)
      )
    })
    const results = await Promise.all(
      slotKeys.map(async (slotKey) => {
        const parsed = parseChannelSlotKey(slotKey)!
        return {
          platform: parsed.platform,
          slotKey,
          hydrated: await this.hydrateFromExistingSession(slotKey).catch(() => false)
        }
      })
    )
    const hydratedPlatforms = new Set<PlatformId>()
    for (const r of results) {
      if (r.hydrated) hydratedPlatforms.add(r.platform)
    }
    return [...hydratedPlatforms]
  }

  private getActiveTransportCooldown(
    slotKey: ChannelSlotKey
  ): { at: number; errorCode: string; errorMessage: string; remediation?: string } | null {
    if (this.whoamiTransportCooldownMs <= 0) return null
    const entry = this.lastWhoamiTransportFailureAt.get(slotKey)
    if (!entry) return null
    if (this.now() - entry.at < this.whoamiTransportCooldownMs) {
      return entry
    }
    this.lastWhoamiTransportFailureAt.delete(slotKey)
    return null
  }

  private recordWhoamiTransportFailure(
    slotKey: ChannelSlotKey,
    platform: PlatformId,
    res: CliExecutionResult<LiepinWhoamiData>
  ): void {
    if (this.whoamiTransportCooldownMs <= 0) return
    this.lastWhoamiTransportFailureAt.set(slotKey, {
      at: this.now(),
      errorCode: res.errorCode || res.signal.code || 'WHOAMI_TRANSPORT_FAILED',
      errorMessage:
        res.errorMessage ||
        res.signal.chineseReason ||
        `${platformDisplayName(platform)}身份核验网络异常，请稍后重试。`,
      remediation: res.signal.remediation
    })
  }

  /**
   * Immediately severs lingering HTTP/2 and WebSocket connections in the slot's Electron partition
   * so background renderer traffic cannot overlap with Node CLI execution under the same cookies.
   */
  async disconnectPartitionWebview(
    target: ChannelTarget,
    accountId?: string
  ): Promise<{ partition: string; disconnected: boolean; mode: 'injected' | 'electron_session' | 'noop' }> {
    const { platform, slotId, slotKey } = this.resolveSlotTarget(target, accountId)
    const slot = this.slots.get(slotKey)
    const partition = slot?.partition ?? buildChannelSlotPartition(platform, slotId)
    if (this.disconnectPartitionConnectionsHook) {
      const res = await this.disconnectPartitionConnectionsHook(partition)
      return { partition, disconnected: res !== false, mode: 'injected' }
    }
    return disconnectElectronPartitionConnections(partition)
  }

  /** Exposes the coordinator's PID liveness checker so projections and pre-write gates share one source of truth. */
  getIsPidAlive(): (pid: number) => boolean {
    return this.isPidAlive
  }

  /** Returns true when a slot is locked by AI, actively executing a CLI/mutex task, or clearing a stop hold. */
  isSlotActivelyLockedOrExecuting(target: ChannelTarget, accountId?: string): boolean {
    const { slotKey } = this.resolveSlotTarget(target, accountId)
    const st = this.getStatus(slotKey)
    return (
      isChannelLockedStatus(st) ||
      this.slotClearingInProgress.has(slotKey) ||
      (this.platformMutexCounts.get(slotKey) ?? 0) > 0 ||
      this.activeTaskByPlatform.has(slotKey)
    )
  }

  /** Returns true while `clearPlatformStopAndVerify` is actively holding the slot (in memory OR persisted on disk). */
  isSlotClearingInProgress(target: ChannelTarget, accountId?: string): boolean {
    const { slotKey } = this.resolveSlotTarget(target, accountId)
    if (this.slotClearingInProgress.has(slotKey)) return true
    return this.readPersistedPostClearStateSync(slotKey).status === 'clearing'
  }

  private getPostClearCooldownFilePath(slotKey: ChannelSlotKey): string {
    return path.join(this.getSlotStateDir(slotKey), POST_CLEAR_COOLDOWN_FILENAME)
  }

  /**
   * Item #540 Round 4 P0-2 Variant 4 + Round 3 A07: Strict fail-closed disk reader for `post-clear-cooldown.json`.
   * ONLY `ENOENT` (or a cleanly expired record with no active preserved cooldown) is treated as `absent`.
   * ANY read/stat I/O error (`EIO`, `EACCES`), symlink/non-file path, or corrupt JSON/schema
   * returns `{ status: 'read_error' }` so callers strictly block probes/CLI instead of treating
   * I/O errors as "no cooldown file".
   */
  private readPersistedPostClearStateSync(
    slotKey: ChannelSlotKey
  ):
    | { status: 'absent' }
    | {
        status: 'clearing'
        untilMs: number
        ownerToken: string | null
        previousCooldownUntilMs?: number
      }
    | { status: 'cooldown'; untilMs: number; ownerToken: string | null }
    | { status: 'read_error'; code: string; message: string } {
    const cooldownPath = this.getPostClearCooldownFilePath(slotKey)
    let stat: fsSync.Stats
    try {
      stat = fsSync.lstatSync(cooldownPath)
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
        return { status: 'absent' }
      }
      const errCode = (err as NodeJS.ErrnoException)?.code || 'IO_ERROR'
      return {
        status: 'read_error',
        code: 'POST_CLEAR_COOLDOWN_READ_FAILED',
        message: `读取静默冷静期状态文件元信息失败（${errCode}），已 fail-closed 暂停探活与执行以防风控撞墙。`
      }
    }
    if (stat.isSymbolicLink() || !stat.isFile()) {
      return {
        status: 'read_error',
        code: 'POST_CLEAR_COOLDOWN_READ_FAILED',
        message: '静默冷静期状态文件路径为符号链接或非普通文件，已 fail-closed 暂停探活与执行。'
      }
    }
    let rawText: string
    try {
      rawText = fsSync.readFileSync(cooldownPath, 'utf8')
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
        return { status: 'absent' }
      }
      const errCode = (err as NodeJS.ErrnoException)?.code || 'IO_ERROR'
      return {
        status: 'read_error',
        code: 'POST_CLEAR_COOLDOWN_READ_FAILED',
        message: `读取静默冷静期状态文件失败（${errCode}），已 fail-closed 暂停探活与执行以防风控撞墙。`
      }
    }
    let parsedRaw: unknown
    try {
      parsedRaw = JSON.parse(rawText)
    } catch {
      return {
        status: 'read_error',
        code: 'POST_CLEAR_COOLDOWN_READ_FAILED',
        message: '静默冷静期状态文件 JSON 已损坏，已 fail-closed 暂停探活与执行。'
      }
    }
    if (!parsedRaw || typeof parsedRaw !== 'object' || Array.isArray(parsedRaw)) {
      return {
        status: 'read_error',
        code: 'POST_CLEAR_COOLDOWN_READ_FAILED',
        message: '静默冷静期状态文件结构异常，已 fail-closed 暂停探活与执行。'
      }
    }
    const parsed = parsedRaw as Record<string, unknown>
    const ownerToken =
      typeof parsed.ownerToken === 'string' && parsed.ownerToken.trim()
        ? parsed.ownerToken.trim()
        : null
    const nowMs = this.now()
    if (parsed.state === 'clearing') {
      const parseActivePrevCd = (raw: unknown): number | null => {
        const ms = parseSafeTimestampMs(raw)
        if (ms === null || ms <= nowMs || ms > nowMs + MAX_PERSISTED_POST_CLEAR_COOLDOWN_MS) {
          return null
        }
        return ms
      }
      const prevCd =
        parseActivePrevCd(parsed.previousCooldownUntilMs) ??
        parseActivePrevCd(parsed.untilMs) ??
        parseActivePrevCd(parsed.postClearCooldownUntil)
      const clearingUntilMs =
        parseSafeTimestampMs(parsed.clearingUntilMs) ??
        parseSafeTimestampMs(parsed.clearingUntil)
      if (clearingUntilMs === null) {
        return {
          status: 'read_error',
          code: 'POST_CLEAR_COOLDOWN_READ_FAILED',
          message: '静默冷静期状态文件 clearing 时间字段损坏，已 fail-closed 暂停探活与执行。'
        }
      }
      if (clearingUntilMs <= nowMs) {
        return prevCd !== null ? { status: 'cooldown', untilMs: prevCd, ownerToken } : { status: 'absent' }
      }
      if (clearingUntilMs > nowMs + MAX_PERSISTED_POST_CLEAR_COOLDOWN_MS) {
        return {
          status: 'read_error',
          code: 'POST_CLEAR_COOLDOWN_READ_FAILED',
          message: '静默冷静期状态文件 clearing 时间超出安全上限，已 fail-closed 暂停探活与执行。'
        }
      }
      return {
        status: 'clearing',
        untilMs: clearingUntilMs,
        ownerToken,
        ...(prevCd !== null ? { previousCooldownUntilMs: prevCd } : {})
      }
    }
    if (parsed.state === undefined || parsed.state === 'cooldown') {
      const untilMs =
        parseSafeTimestampMs(parsed.untilMs) ?? parseSafeTimestampMs(parsed.postClearCooldownUntil)
      if (untilMs === null) {
        return {
          status: 'read_error',
          code: 'POST_CLEAR_COOLDOWN_READ_FAILED',
          message: '静默冷静期状态文件时间字段损坏，已 fail-closed 暂停探活与执行。'
        }
      }
      if (untilMs <= nowMs) {
        return { status: 'absent' }
      }
      if (untilMs > nowMs + MAX_PERSISTED_POST_CLEAR_COOLDOWN_MS) {
        return {
          status: 'read_error',
          code: 'POST_CLEAR_COOLDOWN_READ_FAILED',
          message: '静默冷静期状态文件到期时间超出安全上限，已 fail-closed 暂停探活与执行。'
        }
      }
      return { status: 'cooldown', untilMs, ownerToken }
    }
    return {
      status: 'read_error',
      code: 'POST_CLEAR_COOLDOWN_READ_FAILED',
      message: `静默冷静期状态文件包含未知状态字段（${String(parsed.state)}），已 fail-closed 暂停探活与执行。`
    }
  }

  private getPersistedPostClearReadErrorSync(
    slotKey: ChannelSlotKey
  ): { code: string; message: string } | null {
    const persisted = this.readPersistedPostClearStateSync(slotKey)
    return persisted.status === 'read_error'
      ? { code: persisted.code, message: persisted.message }
      : null
  }

  private restorePostClearCooldownFromDiskSync(slotKey: ChannelSlotKey): number {
    const persisted = this.readPersistedPostClearStateSync(slotKey)
    const diskUntilMs =
      persisted.status === 'cooldown'
        ? persisted.untilMs
        : persisted.status === 'clearing' && typeof persisted.previousCooldownUntilMs === 'number'
          ? persisted.previousCooldownUntilMs
          : 0
    if (diskUntilMs <= 0) return 0
    const prev = this.slotPostClearCooldownUntil.get(slotKey) ?? 0
    const effective = Math.max(prev, diskUntilMs)
    this.slotPostClearCooldownUntil.set(slotKey, effective)
    return effective
  }

  private async persistPostClearClearingMarkerToDisk(
    slotKey: ChannelSlotKey,
    ownerToken: string,
    previousCooldownUntilMs = 0
  ): Promise<void> {
    const { platform, slotId } = this.resolveSlotTarget(slotKey)
    const slotDir = this.getSlotStateDir(slotKey)
    const cooldownPath = path.join(slotDir, POST_CLEAR_COOLDOWN_FILENAME)
    const safe = await assertNoSymlinkPathChain([slotDir], cooldownPath).catch(() => false)
    if (!safe) {
      throw createCodedError(
        'POST_CLEAR_COOLDOWN_PERSIST_FAILED',
        '解封恢复状态文件路径不安全（符号链接或非普通文件），已中止解封以保持安全暂停。'
      )
    }
    const existing = this.readPersistedPostClearStateSync(slotKey)
    if (existing.status === 'read_error') {
      throw createCodedError(existing.code, existing.message)
    }
    if (existing.status === 'clearing' && existing.ownerToken !== ownerToken) {
      throw createCodedError(
        'CLEAR_ALREADY_IN_PROGRESS',
        '另一解除暂停操作正在进行中，已拒绝并发覆写保护标记并保持安全静默。'
      )
    }
    const nowMs = this.now()
    const clearingUntilMs = nowMs + CLEARING_IN_PROGRESS_TTL_MS
    const diskCooldownMs = existing.status === 'cooldown' ? existing.untilMs : 0
    const preservedUntilMs = Math.max(
      previousCooldownUntilMs > nowMs ? previousCooldownUntilMs : 0,
      diskCooldownMs > nowMs ? diskCooldownMs : 0
    )
    try {
      await writeJsonFileAtomically0600(cooldownPath, {
        version: 1,
        state: 'clearing',
        ownerToken,
        pid: process.pid,
        platform,
        accountId: slotId,
        slotKey,
        startedAt: new Date(nowMs).toISOString(),
        clearingUntil: new Date(clearingUntilMs).toISOString(),
        clearingUntilMs,
        ...(preservedUntilMs > 0
          ? {
              untilMs: preservedUntilMs,
              postClearCooldownUntil: new Date(preservedUntilMs).toISOString(),
              previousCooldownUntilMs: preservedUntilMs
            }
          : {})
      })
    } catch (err) {
      throw createCodedError(
        'POST_CLEAR_COOLDOWN_PERSIST_FAILED',
        `解封恢复中状态写盘失败（${(err as NodeJS.ErrnoException)?.code || 'IO_ERROR'}），已保持安全暂停状态。`
      )
    }
  }

  private async clearOwnedClearingMarkerFromDisk(
    slotKey: ChannelSlotKey,
    ownerToken: string
  ): Promise<void> {
    const slotDir = this.getSlotStateDir(slotKey)
    const cooldownPath = path.join(slotDir, POST_CLEAR_COOLDOWN_FILENAME)
    const existing = this.readPersistedPostClearStateSync(slotKey)
    // Item #540 Round 4 P0-2 Variant 1 & 2: ONLY the exact creator of an active `clearing`
    // marker may remove it. NEVER delete an unexpired `cooldown` or another instance's `clearing`!
    if (existing.status !== 'clearing' || existing.ownerToken !== ownerToken) {
      return
    }
    if (typeof existing.previousCooldownUntilMs === 'number' && existing.previousCooldownUntilMs > this.now()) {
      await this.persistPostClearCooldownToDisk(slotKey, existing.previousCooldownUntilMs, ownerToken)
      return
    }
    await fs.unlink(cooldownPath).catch((err) => {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err
    })
  }

  private async persistPostClearCooldownToDisk(
    slotKey: ChannelSlotKey,
    untilMs: number,
    ownerToken?: string
  ): Promise<void> {
    const { platform, slotId } = this.resolveSlotTarget(slotKey)
    const slotDir = this.getSlotStateDir(slotKey)
    const cooldownPath = path.join(slotDir, POST_CLEAR_COOLDOWN_FILENAME)
    const safe = await assertNoSymlinkPathChain([slotDir], cooldownPath).catch(() => false)
    if (!safe) {
      throw createCodedError(
        'POST_CLEAR_COOLDOWN_PERSIST_FAILED',
        '静默冷静期状态文件路径不安全（符号链接或非普通文件），已保持安全暂停状态。'
      )
    }
    const existing = this.readPersistedPostClearStateSync(slotKey)
    if (existing.status === 'read_error') {
      throw createCodedError(existing.code, existing.message)
    }
    if (
      ownerToken &&
      existing.status === 'clearing' &&
      existing.ownerToken !== ownerToken
    ) {
      throw createCodedError(
        'CLEAR_ALREADY_IN_PROGRESS',
        '静默冷静期标记当前由另一活跃解除操作持有，已拒绝越权切换状态。'
      )
    }
    if (untilMs > this.now()) {
      const existingPrevMs =
        existing.status === 'cooldown'
          ? existing.untilMs
          : existing.status === 'clearing' && typeof existing.previousCooldownUntilMs === 'number'
            ? existing.previousCooldownUntilMs
            : 0
      const effectiveUntilMs = Math.max(untilMs, existingPrevMs)
      try {
        await writeJsonFileAtomically0600(cooldownPath, {
          version: 1,
          state: 'cooldown',
          ...(ownerToken ? { ownerToken } : {}),
          platform,
          accountId: slotId,
          slotKey,
          postClearCooldownUntil: new Date(effectiveUntilMs).toISOString(),
          untilMs: effectiveUntilMs,
          armedAt: new Date(this.now()).toISOString()
        })
      } catch (err) {
        throw createCodedError(
          'POST_CLEAR_COOLDOWN_PERSIST_FAILED',
          `解封后静默冷静期写盘失败（${(err as NodeJS.ErrnoException)?.code || 'IO_ERROR'}），已保持安全暂停状态以防重启后误触发探活。`
        )
      }
    } else if (ownerToken) {
      await this.clearOwnedClearingMarkerFromDisk(slotKey, ownerToken)
    } else if (existing.status !== 'cooldown' && existing.status !== 'clearing') {
      await fs.unlink(cooldownPath).catch((err) => {
        if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err
      })
    }
  }

  /** Returns remaining post-clear risk-hold cooldown in ms (0 if none or expired), restoring from disk if needed. */
  getPostClearCooldownRemainingMs(target: ChannelTarget, accountId?: string): number {
    const { slotKey } = this.resolveSlotTarget(target, accountId)
    let until = this.slotPostClearCooldownUntil.get(slotKey)
    const nowMs = this.now()
    if (!until || until <= nowMs) {
      if (until && until <= nowMs) {
        this.slotPostClearCooldownUntil.delete(slotKey)
      }
      const restored = this.restorePostClearCooldownFromDiskSync(slotKey)
      until = restored > nowMs ? restored : undefined
    }
    if (!until) return 0
    const remaining = until - nowMs
    if (remaining <= 0) {
      this.slotPostClearCooldownUntil.delete(slotKey)
      return 0
    }
    return remaining
  }

  private assertPostClearCooldownElapsed(slotKey: ChannelSlotKey): void {
    const diskState = this.readPersistedPostClearStateSync(slotKey)
    if (diskState.status === 'read_error') {
      const err = createCodedError(diskState.code, diskState.message) as Error & {
        code?: string
        details?: Record<string, unknown>
      }
      err.details = { failClosed: true }
      throw err
    }
    if (this.slotClearingInProgress.has(slotKey) || diskState.status === 'clearing') {
      const err = createCodedError(
        'POST_CLEAR_COOLDOWN_ACTIVE',
        '风险暂停正在解除并即将进入静默冷静期，已阻止本次并发探活或执行。'
      ) as Error & { code?: string; details?: Record<string, unknown> }
      err.details = { clearingInProgress: true }
      throw err
    }
    if (diskState.status === 'cooldown') {
      const prev = this.slotPostClearCooldownUntil.get(slotKey) ?? 0
      if (diskState.untilMs > prev) {
        this.slotPostClearCooldownUntil.set(slotKey, diskState.untilMs)
      }
    }
    const remaining = this.getPostClearCooldownRemainingMs(slotKey)
    if (remaining <= 0) return
    const until = this.slotPostClearCooldownUntil.get(slotKey)!
    const untilIso = new Date(until).toISOString()
    const secs = Math.max(1, Math.ceil(remaining / 1000))
    const err = createCodedError(
      'POST_CLEAR_COOLDOWN_ACTIVE',
      `风险暂停刚解除，正处于 ${secs} 秒静默冷静期（至 ${untilIso}），为防止解封后立即探活撞墙，请稍后再发起操作。`
    ) as Error & { code?: string; details?: Record<string, unknown> }
    err.details = { postClearCooldownUntil: untilIso, remainingMs: remaining }
    throw err
  }

  private buildPostClearReadErrorWhoamiResult(
    readErr: { code: string; message: string }
  ): CliExecutionResult<LiepinWhoamiData> {
    return {
      ok: false,
      exitCode: 3,
      category: 'workspace_or_config',
      data: null,
      errorCode: readErr.code,
      errorMessage: readErr.message,
      rawStdout: '',
      rawStderr: readErr.message,
      signal: {
        exitCode: 3,
        category: 'workspace_or_config',
        kind: 'workspace_or_config',
        code: readErr.code,
        chineseReason: readErr.message,
        remediation: '请检查静默冷静期状态文件磁盘读写权限或完整性后再重试。',
        isRiskBlocked: false,
        isAuthLost: false,
        retryable: false
      },
      durationMs: 0,
      subcommand: 'whoami'
    }
  }

  private transitionPostClearReadErrorPause(
    slotKey: ChannelSlotKey,
    readErr: { code: string; message: string }
  ): ChannelSessionStatus {
    return this.transition(slotKey, {
      state: 'intervention_required',
      interventionKind: 'risk_or_auth',
      interventionCode: readErr.code,
      interventionReason: readErr.message,
      workspaceWarning: {
        code: readErr.code,
        message: readErr.message,
        remediation: '请检查静默冷静期状态文件（post-clear-cooldown.json）的磁盘读取状态与权限后再重试。',
        canClearStop: false,
        isRiskHold: true
      },
      officialViewLocked: false,
      protocolAllowed: false
    })
  }

  /**
   * Item #540 Round 4 P1-6: Validates that a slot's local session file actually exists on disk
   * and parses into a valid platform credential structure before reusing or surfacing `lastSyncedAt`.
   * Returns `null` whenever the file is missing, unreadable, unparseable JSON, or missing credentials.
   */
  private async readVerifiedLocalSessionSyncedAt(
    slotKey: ChannelSlotKey
  ): Promise<string | null> {
    const { platform } = this.resolveSlotTarget(slotKey)
    const targetSessionPath = this.getPlatformSessionPath(slotKey)
    try {
      const stat = await fs.lstat(targetSessionPath)
      if (stat.isSymbolicLink() || !stat.isFile() || stat.size < 20) {
        return null
      }
      const raw = await fs.readFile(targetSessionPath, 'utf8')
      const parsedRaw = JSON.parse(raw) as unknown
      if (!parsedRaw || typeof parsedRaw !== 'object' || Array.isArray(parsedRaw)) {
        return null
      }
      const parsed = parsedRaw as Record<string, unknown>
      let hasValidCookies = false
      if (platform === 'liepin') {
        const cookieJar = Array.isArray(parsed.cookieJar) ? parsed.cookieJar : []
        const cookies = Array.isArray(parsed.cookies) ? parsed.cookies : []
        hasValidCookies =
          cookieJar.length > 0 ||
          cookies.length > 0 ||
          (typeof parsed.cookieHeader === 'string' && parsed.cookieHeader.trim().length > 0)
      } else if (platform === 'boss') {
        hasValidCookies = typeof parsed.cookie === 'string' && parsed.cookie.trim().length > 0
      } else if (platform === 'zhilian') {
        const ck =
          parsed.cookies && typeof parsed.cookies === 'object' && !Array.isArray(parsed.cookies)
            ? (parsed.cookies as Record<string, unknown>)
            : null
        hasValidCookies = Boolean(
          ck &&
            typeof ck.at === 'string' &&
            ck.at.trim().length > 0 &&
            typeof ck.rt === 'string' &&
            ck.rt.trim().length > 0
        )
      } else if (platform === '51job') {
        const cookies = Array.isArray(parsed.cookies) ? parsed.cookies : []
        hasValidCookies =
          parsed.platform === '51job' &&
          cookies.length > 0 &&
          cookies.every(
            (c) =>
              Boolean(c) &&
              typeof c === 'object' &&
              typeof (c as Record<string, unknown>).name === 'string' &&
              Boolean(String((c as Record<string, unknown>).name).trim()) &&
              typeof (c as Record<string, unknown>).value === 'string' &&
              Boolean(String((c as Record<string, unknown>).value).trim())
          )
      }
      if (!hasValidCookies) {
        return null
      }
      if (typeof parsed.updatedAt === 'string' && Number.isFinite(Date.parse(parsed.updatedAt))) {
        return parsed.updatedAt
      }
      return stat.mtime.toISOString()
    } catch {
      return null
    }
  }

  /**
   * Final pre-spawn gate invoked by `NodeCliRunner` immediately before launching a CLI subprocess
   * (after async auto-heal/pacing/path resolution) so queued or retried commands NEVER slip into
   * the executor during clearing or post-clear cooldown.
   */
  assertSlotReadyBeforeSpawn(target: ChannelTarget, accountId?: string): void {
    const { slotKey } = this.resolveSlotTarget(target, accountId)
    this.assertPostClearCooldownElapsed(slotKey)
  }

  /** Records embedded WebView navigation/interaction activity so smart handover cooldown knows whether WebView sockets are warm. */
  recordWebviewActivity(target: ChannelTarget, accountId?: string, atMs?: number): void {
    const { slotKey } = this.resolveSlotTarget(target, accountId)
    this.lastWebviewActivityAt.set(slotKey, atMs ?? this.now())
  }

  /** Returns the last recorded WebView activity timestamp (epoch ms) for a slot, or null if idle/unseen. */
  getLastWebviewActivityAt(target: ChannelTarget, accountId?: string): number | null {
    const { slotKey } = this.resolveSlotTarget(target, accountId)
    return this.lastWebviewActivityAt.get(slotKey) ?? null
  }

  /** Returns whether the embedded WebView had activity within the smart handover window (15s). */
  isWebviewRecentlyActive(
    target: ChannelTarget,
    accountId?: string,
    windowMs = DEFAULT_WEBVIEW_ACTIVE_WINDOW_MS
  ): boolean {
    const { slotKey } = this.resolveSlotTarget(target, accountId)
    const last = this.lastWebviewActivityAt.get(slotKey)
    if (last === undefined) return false
    return this.now() - last < windowMs
  }

  /**
   * Returns a cached fresh `whoami` result verified during `enterAiMode` (or recent probe) when the
   * slot is actively in `ai_running` with no risk/auth intervention, avoiding duplicate `whoami` spawns.
   */
  getFreshWhoamiCache(
    target: ChannelTarget,
    ttlMs = DEFAULT_WHOAMI_CACHE_TTL_MS,
    accountId?: string
  ): CliExecutionResult<LiepinWhoamiData> | null {
    const { slotKey } = this.resolveSlotTarget(target, accountId)
    const status = this.getStatus(slotKey)
    if (status.state !== 'ai_running' && status.state !== 'human_gui') return null
    if (status.interventionKind || status.interventionCode) return null
    const cached = this.freshWhoamiCache.get(slotKey)
    if (!cached) return null
    if (this.now() - cached.at > ttlMs) {
      this.freshWhoamiCache.delete(slotKey)
      return null
    }
    if (
      !cached.result.ok ||
      cached.result.signal.isRiskBlocked ||
      cached.result.signal.isAuthLost
    ) {
      this.freshWhoamiCache.delete(slotKey)
      return null
    }
    const cachedData =
      cached.result.data && typeof cached.result.data === 'object'
        ? ({ ...cached.result.data, cachedByCoordinator: true } as LiepinWhoamiData)
        : cached.result.data
    return { ...cached.result, data: cachedData, durationMs: 0 }
  }

  /** Records a fresh verified `whoami` result in the per-slot short-TTL cache. */
  recordFreshWhoamiResult(
    target: ChannelTarget,
    result: CliExecutionResult<LiepinWhoamiData>,
    accountId?: string
  ): void {
    const { slotKey } = this.resolveSlotTarget(target, accountId)
    if (!result.ok || result.signal.isRiskBlocked || result.signal.isAuthLost) {
      this.freshWhoamiCache.delete(slotKey)
      return
    }
    this.freshWhoamiCache.set(slotKey, { at: this.now(), result })
  }

  /** Updates cached quota summary & freshness timestamp (e.g. after explicit `recruit_channel_quota`). */
  recordQuotaSummary(
    target: ChannelTarget,
    quotaRes: CliExecutionResult<LiepinQuotaData>,
    accountId?: string
  ): void {
    const { slotKey } = this.resolveSlotTarget(target, accountId)
    if (quotaRes.ok) {
      this.lastQuotaFetchedAt.set(slotKey, this.now())
    }
    const summary = buildQuotaSummary(quotaRes)
    if (!summary) return
    this.transition(slotKey, { quotaSummary: summary })
  }

  /** Inspects a BOSS slot's workspace `当前配置.json` paid-search authorization state (read-only, anti-symlink). */
  async inspectBossSlotPaidSearchPolicy(
    target: ChannelTarget,
    accountId?: string,
    jobId?: string | null
  ): Promise<BossWorkspacePaidSearchInspection> {
    const { platform, slotKey } = this.resolveSlotTarget(target, accountId)
    if (platform !== 'boss') {
      return inspectBossWorkspacePaidSearchPolicy(null)
    }
    const ws = this.getSlotWorkspaceDir(slotKey)
    return inspectBossWorkspacePaidSearchPolicy(ws, jobId)
  }

  /**
   * Atomically updates a single BOSS slot's `招聘配置/boss/当前配置.json` between
   * `user-target-unlimited` (chat-authorized, no artificial per-round cap) and `disabled` (locked to 0).
   * Strictly fail-closed on missing workspace, symlink paths, or cross-account `expectedUserId` mismatch.
   */
  async configureBossSlotPaidSearchPolicy(
    slotKey: ChannelSlotKey,
    params: ConfigureBossSlotPaidSearchParams
  ): Promise<ConfigureBossSlotPaidSearchResult> {
    const resolved = this.resolveSlotTarget(slotKey)
    const slot = this.slots.get(resolved.slotKey)
    const status = this.getStatus(resolved.slotKey)
    const accountLabel = status.accountName?.trim() || slot?.label || resolved.slotId

    if (resolved.platform !== 'boss' || !slot) {
      return {
        ok: false,
        code: 'BOSS_SLOT_NOT_FOUND',
        message: `未找到目标 BOSS 账号槽位：${slotKey}`,
        slotKey: resolved.slotKey,
        accountId: resolved.slotId,
        accountLabel
      }
    }

    const wsDir = this.getSlotWorkspaceDir(resolved.slotKey)
    if (!wsDir) {
      return {
        ok: false,
        code: 'BOSS_WORKSPACE_MISSING',
        message: `BOSS 槽位（${accountLabel}）尚未配置独立工作区目录，已拒绝写入。`,
        slotKey: resolved.slotKey,
        accountId: slot.accountId,
        accountLabel
      }
    }

    const resolvedWs = path.resolve(wsDir)
    const cfgRoot = path.join(resolvedWs, '招聘配置')
    const bossCfgDir = path.join(cfgRoot, 'boss')
    const versionsDir = path.join(bossCfgDir, '版本')
    const configPath = path.join(bossCfgDir, '当前配置.json')

    const safe = await assertNoSymlinkPathChain(
      [resolvedWs, cfgRoot, bossCfgDir, versionsDir],
      configPath
    )
    if (!safe) {
      return {
        ok: false,
        code: 'BOSS_CONFIG_UNSAFE_PATH',
        message: `BOSS 槽位（${accountLabel}）配置路径检测到符号链接或非预期文件类型，已拒绝写入。`,
        slotKey: resolved.slotKey,
        accountId: slot.accountId,
        accountLabel
      }
    }

    const existing = await readJsonObjectOrNull(configPath)
    if (!existing) {
      return {
        ok: false,
        code: 'BOSS_WORKSPACE_CONFIG_MISSING',
        message: `BOSS 槽位（${accountLabel}）缺少当前配置文件（招聘配置/boss/当前配置.json），请先完成账号初始化后再配置搜索畅聊卡策略。`,
        slotKey: resolved.slotKey,
        accountId: slot.accountId,
        accountLabel
      }
    }

    const accountObj =
      existing.account && typeof existing.account === 'object' && !Array.isArray(existing.account)
        ? (existing.account as Record<string, unknown>)
        : null
    const configExpectedUserId = pickNonEmptyString(accountObj?.expectedUserId)
    const runtimeAccountId = pickNonEmptyString(status.accountId)
    const paramExpectedUserId = pickNonEmptyString(params.expectedUserId)

    if (
      configExpectedUserId &&
      runtimeAccountId &&
      configExpectedUserId !== runtimeAccountId
    ) {
      return {
        ok: false,
        code: 'LOGIN_IDENTITY_MISMATCH',
        message: `BOSS 槽位（${accountLabel}）运行态登录账号（${runtimeAccountId}）与工作区绑定账号（${configExpectedUserId}）不一致，已拒绝修改配置。`,
        slotKey: resolved.slotKey,
        accountId: slot.accountId,
        accountLabel
      }
    }
    if (
      configExpectedUserId &&
      paramExpectedUserId &&
      configExpectedUserId !== paramExpectedUserId
    ) {
      return {
        ok: false,
        code: 'LOGIN_IDENTITY_MISMATCH',
        message: `指定账号校验（${paramExpectedUserId}）与该 BOSS 槽位绑定账号（${configExpectedUserId}）不一致，已拒绝跨账号修改。`,
        slotKey: resolved.slotKey,
        accountId: slot.accountId,
        accountLabel
      }
    }

    const nowMs = this.now()
    const nowIso = new Date(nowMs).toISOString()
    const tsSlug = nowIso.replace(/[:.]/g, '-')
    const prevRevision =
      typeof existing.revision === 'number' &&
      Number.isInteger(existing.revision) &&
      existing.revision >= 0
        ? existing.revision
        : 0
    const nextRevision = prevRevision + 1

    const backupFile = `rev-${prevRevision}-${tsSlug}.json`
    const backupPath = path.join(versionsDir, backupFile)
    const prevPolicy =
      existing.policy && typeof existing.policy === 'object' && !Array.isArray(existing.policy)
        ? { ...(existing.policy as Record<string, unknown>) }
        : {}
    const prevApproval =
      prevPolicy.paidSearchApproval &&
      typeof prevPolicy.paidSearchApproval === 'object' &&
      !Array.isArray(prevPolicy.paidSearchApproval)
        ? { ...(prevPolicy.paidSearchApproval as Record<string, unknown>) }
        : {}

    const nextApproval: BossPaidSearchApprovalMeta = params.enabled
      ? {
          authorized: true,
          authorizedAt: nowIso,
          authorizedBy: params.authorizedBy?.trim() || 'hr-chat-via-zp',
          userApprovalQuote: (params.userApprovalQuote ?? '').trim().slice(0, 300),
          revokedAt: null
        }
      : {
          authorized: false,
          authorizedAt: pickNonEmptyString(prevApproval.authorizedAt),
          authorizedBy: pickNonEmptyString(prevApproval.authorizedBy),
          userApprovalQuote: pickNonEmptyString(prevApproval.userApprovalQuote),
          revokedAt: nowIso,
          ...(params.reason?.trim() ? { revokeReason: params.reason.trim().slice(0, 200) } : {})
        }

    const nextPolicy: Record<string, unknown> = {
      ...prevPolicy,
      paidSearchCardPolicy: params.enabled ? 'user-target-unlimited' : 'disabled',
      paidSearchMaxCardsPerRound: params.enabled ? 'unlimited' : 0,
      liveJobsPaidSearchAllowed: params.enabled,
      paidSearchApproval: nextApproval
    }
    const nextRoles = Array.isArray(existing.roles)
      ? existing.roles.map((r) =>
          r &&
          typeof r === 'object' &&
          !Array.isArray(r) &&
          (r as Record<string, unknown>).enabled !== false
            ? { ...(r as Record<string, unknown>), paidSearchAllowed: params.enabled }
            : r
        )
      : undefined
    const nextConfig: Record<string, unknown> = {
      ...existing,
      revision: nextRevision,
      updatedAt: nowIso,
      policy: nextPolicy,
      ...(nextRoles !== undefined ? { roles: nextRoles } : {})
    }

    // Re-verify symlink safety immediately prior to atomic 0600 backup & config write
    const safeBeforeWrite = await assertNoSymlinkPathChain(
      [resolvedWs, cfgRoot, bossCfgDir, versionsDir],
      configPath
    )
    if (!safeBeforeWrite) {
      return {
        ok: false,
        code: 'BOSS_CONFIG_UNSAFE_PATH',
        message: `BOSS 槽位（${accountLabel}）配置写入前路径安全复检失败，已中止。`,
        slotKey: resolved.slotKey,
        accountId: slot.accountId,
        accountLabel
      }
    }

    await writeJsonFileAtomically0600(backupPath, existing)
    await writeJsonFileAtomically0600(configPath, nextConfig)

    return {
      ok: true,
      message: params.enabled
        ? `已为 BOSS（${accountLabel}）开启搜索畅聊卡对话授权（不设单轮卡数上限，按本轮打招呼目标与真实余量 > 0 约束，绝不触发现金充值）。`
        : `已关闭 BOSS（${accountLabel}）的搜索畅聊卡授权并锁回 0，后续仅使用免费推荐池。`,
      slotKey: resolved.slotKey,
      accountId: slot.accountId,
      accountLabel,
      revision: nextRevision,
      backupFile,
      backupPath,
      authorized: params.enabled,
      policyMode: params.enabled ? 'user-target-unlimited' : 'disabled',
      paidSearchMaxCardsPerRound: params.enabled ? 'unlimited' : 0,
      liveJobsPaidSearchAllowed: params.enabled,
      paidSearchApproval: nextApproval
    }
  }

  private armHandoverCooldown(slotKey: ChannelSlotKey): string | null {
    if (!this.isWebviewRecentlyActive(slotKey)) {
      this.slotHandoverCooldownUntil.delete(slotKey)
      return null
    }
    const delayMs = pickRandomInRangeMs(this.handoverCooldownRangeMs)
    if (delayMs <= 0) {
      this.slotHandoverCooldownUntil.delete(slotKey)
      return null
    }
    const until = this.now() + delayMs
    this.slotHandoverCooldownUntil.set(slotKey, until)
    return new Date(until).toISOString()
  }

  /**
   * Waits out any active `human_gui -> ai_running` handover cooldown (5~10s default) so Electron
   * WebView XHR/WS traffic fully drains before Node CLI sends a single packet.
   */
  async waitForHandoverCooldown(target: ChannelTarget, accountId?: string): Promise<number> {
    const { slotKey } = this.resolveSlotTarget(target, accountId)
    const until = this.slotHandoverCooldownUntil.get(slotKey)
    if (!until) return 0
    const remaining = until - this.now()
    this.slotHandoverCooldownUntil.delete(slotKey)
    if (remaining <= 0) return 0
    await this.sleepFn(remaining)
    return remaining
  }

  /**
   * Unified pre-CLI execution gate: blocks probes/actions during post-clear risk cooldown (15~30s)
   * and enforces silent handover cooldown (5~10s) on `human_gui -> ai_running`.
   */
  async waitForSlotExecutionReady(target: ChannelTarget, accountId?: string): Promise<void> {
    const { slotKey } = this.resolveSlotTarget(target, accountId)
    this.assertPostClearCooldownElapsed(slotKey)
    await this.waitForHandoverCooldown(slotKey)
  }

  private buildPostClearCooldownWhoamiResult(
    slotKey: ChannelSlotKey,
    err?: unknown
  ): CliExecutionResult<LiepinWhoamiData> {
    const remaining = this.getPostClearCooldownRemainingMs(slotKey)
    const errDetails =
      err && typeof err === 'object' && 'details' in err
        ? ((err as { details?: Record<string, unknown> }).details ?? null)
        : null
    const untilMs = this.slotPostClearCooldownUntil.get(slotKey)
    const postClearCooldownUntil =
      (typeof errDetails?.postClearCooldownUntil === 'string' &&
        errDetails.postClearCooldownUntil.trim()) ||
      (untilMs ? new Date(untilMs).toISOString() : null)
    const message =
      err instanceof Error && err.message
        ? err.message
        : `风险暂停刚解除，正处于静默冷静期${postClearCooldownUntil ? `（至 ${postClearCooldownUntil}）` : ''}，为防止解封后立即探活撞墙，已跳过本次自动探活。`
    return {
      ok: false,
      exitCode: 3,
      category: 'workspace_or_config',
      data: null,
      errorCode: 'POST_CLEAR_COOLDOWN_ACTIVE',
      errorMessage: message,
      errorMeta: {
        ...(postClearCooldownUntil
          ? { cooldownUntil: postClearCooldownUntil, postClearCooldownUntil }
          : {}),
        ...(remaining > 0 ? { postClearCooldownMs: remaining, remainingMs: remaining } : {}),
        elapsedMs: 0
      },
      rawStdout: '',
      rawStderr: message,
      signal: {
        exitCode: 3,
        category: 'workspace_or_config',
        kind: 'workspace_or_config',
        code: 'POST_CLEAR_COOLDOWN_ACTIVE',
        chineseReason: message,
        remediation: '请等待静默冷静期结束后再发起探活或恢复操作。',
        isRiskBlocked: false,
        isAuthLost: false,
        retryable: false
      },
      durationMs: 0,
      subcommand: 'whoami'
    }
  }

  /**
   * Safe background probe helper: while a slot is locked (`ai_running` / active CLI execution) or
   * inside post-clear cooldown, immediately returns cached status without spawning `whoami`/`quota`.
   */
  async probeSlotStatusSafe(target: ChannelTarget, accountId?: string): Promise<ChannelSessionStatus> {
    const { platform, slotKey } = this.resolveSlotTarget(target, accountId)
    const cached = this.getStatus(slotKey)
    if (this.isSlotActivelyLockedOrExecuting(slotKey)) {
      return cached
    }
    const readErr = this.getPersistedPostClearReadErrorSync(slotKey)
    if (readErr) {
      console.warn(`[recruiting:probeSlotStatusSafe] fail-closed on ${slotKey}: ${readErr.message}`)
      return this.transitionPostClearReadErrorPause(slotKey, readErr)
    }
    if (this.isSlotClearingInProgress(slotKey) || this.getPostClearCooldownRemainingMs(slotKey) > 0) {
      return cached
    }
    const client = this.protocolClients.get(slotKey)
    if (!client?.whoami) return cached
    const probeSnapFp = await this.computeCurrentSlotSessionFingerprint(slotKey, null)
    let res: CliExecutionResult<LiepinWhoamiData>
    try {
      res = await this.runCoalescedWhoamiProbe(slotKey, platform, client, {
        snapshotFingerprint: probeSnapFp
      })
    } catch (err) {
      if (!isPostClearCooldownError(err)) {
        console.warn(
          `[recruiting:probeSlotStatusSafe] unexpected error on ${slotKey}: ${sanitizeProbeErrorForLog(err)}`
        )
      }
      return this.getStatus(slotKey)
    }
    if (res.errorCode === 'POST_CLEAR_COOLDOWN_ACTIVE') {
      return this.getStatus(slotKey)
    }
    if (res.ok) {
      const authCheck = validateAuthoritativeWhoamiPayload(platform, res.data, {
        requireNonEmptyIdentity: platform === 'boss'
      })
      if (!authCheck.ok) {
        return this.getStatus(slotKey)
      }
      const identity = extractWhoamiIdentity(res.data ?? {})
      const label = platformDisplayName(platform)
      const resolvedAccountName =
        identity.accountName ??
        (identity.accountId ? `${label}账号 (${identity.accountId})` : cached.accountName)
      return this.transition(slotKey, {
        accountName: resolvedAccountName ?? cached.accountName,
        accountId: identity.accountId ?? cached.accountId,
        companyName: identity.companyName ?? cached.companyName
      })
    }
    return this.getStatus(slotKey)
  }

  getServerInstanceId(): string {
    return this.serverInstanceId
  }

  nextSnapshotSeq(): number {
    this.snapshotSeq += 1
    return this.snapshotSeq
  }

  getLastRecoveryIncidentForSync(
    target: ChannelTarget,
    accountId?: string | null,
    syncedAt?: string | null
  ): string | null {
    const { slotKey } = this.resolveSlotTarget(target, accountId)
    const entry = this.lastRecoveryIncidentBySlot.get(slotKey)
    if (!entry) return null
    if (syncedAt && entry.syncedAt !== syncedAt) return null
    return entry.incidentId
  }

  setOnPlatformRecovered(
    handler:
      | ((event: {
          platform: PlatformId
          accountId: string
          slotKey: ChannelSlotKey
          scope: 'session_stop' | 'manual_clear'
          incidentId?: string
        }) => void)
      | undefined
  ): void {
    this.onPlatformRecovered = handler
  }

  hasOnPlatformRecoveredListener(): boolean {
    return Boolean(this.onPlatformRecovered)
  }

  private hasInFlightWhoamiProbe(slotKey: ChannelSlotKey): boolean {
    const prefix = `${slotKey}|`
    for (const key of this.inFlightWhoamiProbe.keys()) {
      if (key.startsWith(prefix)) return true
    }
    return false
  }

  private readonly slotSnapshotFingerprints = new Map<ChannelSlotKey, string>()

  private computeCookiesFingerprint(
    cookies?: ReadonlyArray<{ name?: unknown; value?: unknown }> | null
  ): string | null {
    if (!Array.isArray(cookies) || cookies.length === 0) return null
    const pairs: string[] = []
    for (const c of cookies) {
      if (!c || typeof c !== 'object') continue
      const name = typeof c.name === 'string' ? c.name.trim() : ''
      const value = typeof c.value === 'string' ? c.value : ''
      if (!name) continue
      pairs.push(`${name}=${value}`)
    }
    if (pairs.length === 0) return null
    pairs.sort()
    return createHash('sha256').update(pairs.join('\n')).digest('hex').slice(0, 16)
  }

  private async computeCurrentSlotSessionFingerprint(
    slotKey: ChannelSlotKey,
    directSnapshot?: BrowserSessionSnapshot | null
  ): Promise<string> {
    const snap = directSnapshot ?? this.lastSnapshots.get(slotKey) ?? null
    const fromDirect = this.computeCookiesFingerprint(snap?.cookies)
    if (fromDirect) return `snap:${fromDirect}`
    const slot = this.slots.get(slotKey)
    if (slot?.sessionPath) {
      try {
        const raw = await fs.readFile(slot.sessionPath, 'utf8')
        const parsed = JSON.parse(raw) as Record<string, unknown>
        const jar = Array.isArray(parsed.cookies)
          ? (parsed.cookies as Array<{ name?: unknown; value?: unknown }>)
          : Array.isArray(parsed.cookieJar)
            ? (parsed.cookieJar as Array<{ name?: unknown; value?: unknown }>)
            : null
        const fromJar = this.computeCookiesFingerprint(jar)
        if (fromJar) return `snap:${fromJar}`
        const header =
          typeof parsed.cookieHeader === 'string'
            ? parsed.cookieHeader
            : typeof parsed.cookie === 'string'
              ? parsed.cookie
              : ''
        if (header.trim()) {
          const parsedHeader = header
            .split(';')
            .map((part) => {
              const idx = part.indexOf('=')
              if (idx <= 0) return null
              return { name: part.slice(0, idx).trim(), value: part.slice(idx + 1).trim() }
            })
            .filter((x): x is { name: string; value: string } => Boolean(x && x.name))
          const fromHeader = this.computeCookiesFingerprint(parsedHeader)
          if (fromHeader) return `snap:${fromHeader}`
        }
        return `raw:${createHash('sha256').update(raw).digest('hex').slice(0, 16)}`
      } catch {
        // Fall through to none
      }
    }
    return 'none'
  }

  private runCoalescedWhoamiProbe(
    slotKey: ChannelSlotKey,
    platform: PlatformId,
    client: ChannelProtocolClient,
    probeOptions?: {
      internalRecoveryProbe?: boolean
      probeSessionStop?: boolean
      syncEpoch?: number
      snapshotFingerprint?: string | null
    }
  ): Promise<CliExecutionResult<LiepinWhoamiData>> {
    const preReadErr = this.getPersistedPostClearReadErrorSync(slotKey)
    if (preReadErr) {
      return Promise.resolve(this.buildPostClearReadErrorWhoamiResult(preReadErr))
    }
    if (this.isSlotClearingInProgress(slotKey) || this.getPostClearCooldownRemainingMs(slotKey) > 0) {
      return Promise.resolve(this.buildPostClearCooldownWhoamiResult(slotKey))
    }

    const syncEpoch = probeOptions?.syncEpoch ?? 0
    const probeKind = probeOptions?.probeSessionStop
      ? 'recovery_session_stop'
      : probeOptions?.internalRecoveryProbe && syncEpoch > 0
        ? 'recovery'
        : 'normal'
    // A09: ALWAYS include the exact snapshot fingerprint in the coalescing key for BOTH foreground
    // and background probes! Two concurrent syncs with DIFFERENT snapshots MUST NEVER share a
    // single whoami probe; identical snapshots on the same slot still coalesce cleanly.
    const snapTag = probeOptions?.snapshotFingerprint?.trim() || 'none'
    const probeKey =
      probeKind === 'recovery_session_stop' || probeKind === 'recovery'
        ? `${slotKey}|${probeKind}|${snapTag}|${syncEpoch}`
        : `${slotKey}|${probeKind}|${snapTag}`

    const existing = this.inFlightWhoamiProbe.get(probeKey)
    if (existing) return existing

    const invokeWhoamiSafe = async (): Promise<CliExecutionResult<LiepinWhoamiData>> => {
      const innerReadErr = this.getPersistedPostClearReadErrorSync(slotKey)
      if (innerReadErr) {
        return this.buildPostClearReadErrorWhoamiResult(innerReadErr)
      }
      if (this.isSlotClearingInProgress(slotKey) || this.getPostClearCooldownRemainingMs(slotKey) > 0) {
        return this.buildPostClearCooldownWhoamiResult(slotKey)
      }
      try {
        const cliOpts =
          probeOptions && (probeOptions.internalRecoveryProbe || probeOptions.probeSessionStop)
            ? {
                ...(probeOptions.internalRecoveryProbe ? { internalRecoveryProbe: true } : {}),
                ...(probeOptions.probeSessionStop ? { probeSessionStop: true } : {})
              }
            : undefined
        return await (cliOpts ? client.whoami(cliOpts) : client.whoami())
      } catch (err) {
        if (isPostClearCooldownError(err)) {
          return this.buildPostClearCooldownWhoamiResult(slotKey, err)
        }
        throw err
      }
    }

    const inFlightBox: { ref?: Promise<CliExecutionResult<LiepinWhoamiData>> } = {}
    const probePromise = (async (): Promise<CliExecutionResult<LiepinWhoamiData>> => {
      try {
        let whoamiRes = await invokeWhoamiSafe()
        if (
          !whoamiRes.ok &&
          whoamiRes.errorCode !== 'POST_CLEAR_COOLDOWN_ACTIVE' &&
          whoamiRes.errorCode !== 'RECOVERY_PROBE_UNSUPPORTED' &&
          isTransientWhoamiFailure(whoamiRes)
        ) {
          await this.sleepFn(this.whoamiRetryDelayMs)
          whoamiRes = await invokeWhoamiSafe()
        }
        if (whoamiRes.ok) {
          this.lastWhoamiTransportFailureAt.delete(slotKey)
        } else if (
          whoamiRes.errorCode !== 'POST_CLEAR_COOLDOWN_ACTIVE' &&
          whoamiRes.errorCode !== 'RECOVERY_PROBE_UNSUPPORTED' &&
          (isPersistentWhoamiTransportFailure(whoamiRes) ||
            isTransportErrorCodeOrMeta(whoamiRes.errorCode || whoamiRes.signal.code, whoamiRes.errorMeta))
        ) {
          this.recordWhoamiTransportFailure(slotKey, platform, whoamiRes)
        }
        return whoamiRes
      } finally {
        if (inFlightBox.ref && this.inFlightWhoamiProbe.get(probeKey) === inFlightBox.ref) {
          this.inFlightWhoamiProbe.delete(probeKey)
        }
      }
    })()

    inFlightBox.ref = probePromise
    this.inFlightWhoamiProbe.set(probeKey, probePromise)
    return probePromise
  }

  /**
   * Read-only live verification for sessions hydrated from disk on startup (across all slots).
   */
  async verifyHydratedSessionsLive(): Promise<PlatformId[]> {
    const candidates = [...this.hydratedDiskSessions]
    if (candidates.length === 0) return []

    const verifiedPlatforms = new Set<PlatformId>()
    await Promise.all(
      candidates.map(async (slotKey) => {
        const parsed = parseChannelSlotKey(slotKey)
        if (!parsed) return
        const { platform } = parsed
        if (this.isPlatformDisabled(platform)) {
          this.hydratedDiskSessions.delete(slotKey)
          return
        }
        const initial = this.getStatus(slotKey)
        if (initial.state !== 'human_gui' || this.isSlotActivelyLockedOrExecuting(slotKey)) return
        const readErrBeforeProbe = this.getPersistedPostClearReadErrorSync(slotKey)
        if (readErrBeforeProbe) {
          console.warn(
            `[recruiting:verifyHydratedSessionsLive] fail-closed on ${slotKey}: ${readErrBeforeProbe.message}`
          )
          this.transitionPostClearReadErrorPause(slotKey, readErrBeforeProbe)
          return
        }
        if (this.isSlotClearingInProgress(slotKey) || this.getPostClearCooldownRemainingMs(slotKey) > 0) {
          return
        }
        if (initial.accountId?.trim() || initial.accountName?.trim()) {
          this.hydratedDiskSessions.delete(slotKey)
          verifiedPlatforms.add(platform)
          return
        }

        const client = this.protocolClients.get(slotKey)
        if (!client?.whoami) return
        if (!this.inFlightWhoamiProbe.has(slotKey) && this.getActiveTransportCooldown(slotKey)) {
          return
        }

        const hydratedSyncEpochAtStart = this.slotSyncEpochs.get(slotKey) ?? 0
        const hydratedSnapFp = await this.computeCurrentSlotSessionFingerprint(slotKey, null)
        const whoamiRes = await this.runCoalescedWhoamiProbe(slotKey, platform, client, {
          snapshotFingerprint: hydratedSnapFp
        }).catch(
          (err) => {
            if (!isPostClearCooldownError(err)) {
              console.warn(
                `[recruiting:verifyHydratedSessionsLive] unexpected error on ${slotKey}: ${sanitizeProbeErrorForLog(err)}`
              )
            }
            return null
          }
        )
        if (!whoamiRes || whoamiRes.errorCode === 'POST_CLEAR_COOLDOWN_ACTIVE') return
        if ((this.slotSyncEpochs.get(slotKey) ?? 0) !== hydratedSyncEpochAtStart) {
          // A newer browser sync superseded hydration while this probe was in flight!
          return
        }
        if (whoamiRes.errorCode === 'POST_CLEAR_COOLDOWN_READ_FAILED') {
          this.transitionPostClearReadErrorPause(slotKey, {
            code: whoamiRes.errorCode,
            message:
              whoamiRes.errorMessage ||
              '读取静默冷静期状态文件失败，已 fail-closed 暂停探活与执行。'
          })
          return
        }

        // Re-check latest state so async probe NEVER overwrites an active AI lock, ack, or manual sync
        const latest = this.getStatus(slotKey)
        if (latest.state !== 'human_gui') return
        if (latest.accountId?.trim() || latest.accountName?.trim()) {
          this.hydratedDiskSessions.delete(slotKey)
          verifiedPlatforms.add(platform)
          return
        }

        if (whoamiRes.ok) {
          const authCheck = validateAuthoritativeWhoamiPayload(platform, whoamiRes.data, {
            requireNonEmptyIdentity: platform === 'boss'
          })
          if (!authCheck.ok) {
            if (authCheck.isRiskBlocked) {
              this.hydratedDiskSessions.delete(slotKey)
              this.enterInterventionRequired(
                slotKey,
                authCheck.reasonCode ?? 'BOSS_RISK_CONFIRMATION_REQUIRED',
                authCheck.detail ?? `${platformDisplayName(platform)}触发风控验证，请在平台页完成人工处理`,
                'risk_or_auth'
              )
            } else if (authCheck.isAuthLost) {
              this.hydratedDiskSessions.delete(slotKey)
              this.transition(slotKey, {
                state: 'logged_out',
                accountName: null,
                accountId: null,
                companyName: null,
                quotaSummary: null,
                lastSyncedAt: null,
                interventionKind: 'risk_or_auth',
                interventionCode: authCheck.reasonCode ?? 'SESSION_INVALID',
                interventionReason: authCheck.detail ?? `${platformDisplayName(platform)}登录态未通过核验，请重新登录。`,
                officialViewLocked: false,
                protocolAllowed: false
              })
            }
            return
          }
          const identity = extractWhoamiIdentity(whoamiRes.data ?? {})
          const defaultLabel = `${platformDisplayName(platform)}账号`
          const resolvedAccountName =
            identity.accountName ??
            (identity.accountId ? `${defaultLabel} (${identity.accountId})` : defaultLabel)
          // Item #540 Round 4 P1-5: Snapshot statusVersion BEFORE async disk health read so a stale
          // read can NEVER publish outdated collision warnings at a higher version after concurrent ack!
          const versionBeforeRead = this.getStatus(slotKey).statusVersion ?? 0
          const residualWarning = await this.inspectResidualLockOrUnresolvedWarning(slotKey)
          const afterRead = this.getStatus(slotKey)
          if (
            afterRead.state !== 'human_gui' ||
            (afterRead.statusVersion ?? 0) !== versionBeforeRead ||
            afterRead.accountId?.trim() ||
            afterRead.accountName?.trim()
          ) {
            return
          }
          this.transition(slotKey, {
            state: 'human_gui',
            accountName: resolvedAccountName,
            accountId: identity.accountId,
            companyName: identity.companyName,
            interventionKind: null,
            interventionReason: null,
            interventionCode: null,
            workspaceWarning: residualWarning,
            officialViewLocked: false,
            protocolAllowed: false
          })
          verifiedPlatforms.add(platform)
          return
        }

        if (isPlatformStopError(whoamiRes.errorCode || whoamiRes.signal.code, whoamiRes.errorMessage)) {
          const versionBeforeWarn = this.getStatus(slotKey).statusVersion ?? 0
          const warning = await this.buildEnrichedWorkspaceWarning(
            slotKey,
            whoamiRes.errorCode || whoamiRes.signal.code || 'PLATFORM_PAUSED',
            whoamiRes.errorMessage || whoamiRes.signal.chineseReason,
            whoamiRes.signal.remediation
          )
          const afterWarn = this.getStatus(slotKey)
          if (
            afterWarn.state !== 'human_gui' ||
            (afterWarn.statusVersion ?? 0) !== versionBeforeWarn
          ) {
            return
          }
          this.hydratedDiskSessions.delete(slotKey)
          this.transition(slotKey, {
            state: 'logged_out',
            accountName: null,
            accountId: null,
            companyName: null,
            quotaSummary: null,
            lastSyncedAt: null,
            interventionKind: null,
            interventionCode: null,
            interventionReason: null,
            workspaceWarning: warning,
            officialViewLocked: false,
            protocolAllowed: false,
            sessionTurnActive: false
          })
          return
        }

        if (whoamiRes.signal.isRiskBlocked) {
          this.hydratedDiskSessions.delete(slotKey)
          await this.enterInterventionRequired(
            slotKey,
            whoamiRes.errorCode || whoamiRes.signal.code || 'RISK_BLOCKED',
            whoamiRes.errorMessage ||
              whoamiRes.signal.chineseReason ||
              `${platformDisplayName(platform)}触发风控验证，请在平台页完成人工处理`,
            'risk_or_auth',
            { upstreamDetails: sanitizeUpstreamDetails(whoamiRes.errorMeta) }
          )
          return
        }

        if (isUnauthenticatedWhoamiFailure(whoamiRes) || whoamiRes.signal.isAuthLost) {
          this.hydratedDiskSessions.delete(slotKey)
          this.transition(slotKey, {
            state: 'logged_out',
            accountName: null,
            accountId: null,
            companyName: null,
            quotaSummary: null,
            lastSyncedAt: null,
            interventionKind: 'risk_or_auth',
            interventionCode: whoamiRes.errorCode || whoamiRes.signal.code || 'SESSION_EXPIRED',
            interventionReason:
              whoamiRes.errorMessage ||
              whoamiRes.signal.chineseReason ||
              `${platformDisplayName(platform)}登录态已失效，请重新扫码登录`,
            workspaceWarning: null,
            officialViewLocked: false,
            protocolAllowed: false,
            sessionTurnActive: false
          })
        }
      })
    )
    return [...verifiedPlatforms]
  }

  /**
   * Ensures a non-Liepin platform (`boss` / `zhilian` / `51job`) workspace is initialized
   * and aligns its session cache path without overwriting existing user config.
   */
  async ensurePlatformWorkspaceReady(
    platform: PlatformId,
    workspaceDir?: string,
    options: {
      autoBindIfSessionPresent?: boolean
      accountId?: string
      internalRecoveryProbe?: boolean
    } = {}
  ): Promise<EnsureLiepinWorkspaceResult> {
    if (platform === 'liepin') {
      return this.ensureLiepinWorkspaceReady(workspaceDir, options)
    }
    const { slotKey } = this.resolveSlotTarget(platform, options.accountId)
    const targetDir = workspaceDir
      ? path.resolve(expandHomeDir(workspaceDir))
      : this.getSlotWorkspaceDir(slotKey)
    const client = this.protocolClients.get(slotKey)
    let initializedNow = false
    let boundNow = false
    let doctorRes: CliExecutionResult<LiepinDoctorData> | null = null

    const configPath = targetDir
      ? path.join(targetDir, '招聘配置', platform, '当前配置.json')
      : null
    let configExists = false
    if (configPath) {
      try {
        await fs.access(configPath)
        configExists = true
      } catch {
        configExists = false
      }
    }

    const doctorOpts = options.internalRecoveryProbe ? { internalRecoveryProbe: true } : undefined
    if (client?.doctor) {
      doctorRes = doctorOpts
        ? await client.doctor(targetDir ?? undefined, doctorOpts)
        : await client.doctor(targetDir ?? undefined)
      if (doctorRes.errorCode === 'CLI_NOT_FOUND' || doctorRes.errorCode === 'NODE_NOT_FOUND') {
        return {
          workspaceDir: targetDir,
          initializedNow: false,
          boundNow: false,
          configured: false,
          sessionFilePath: this.getPlatformSessionPath(slotKey),
          accountBound: null,
          expectedUserId: null,
          companyId: null,
          ready: false,
          issues: [],
          errorCode: doctorRes.errorCode,
          errorMessage: doctorRes.errorMessage || doctorRes.signal.chineseReason,
          remediation: doctorRes.signal.remediation
        }
      }
    }

    const doctorSaysConfigured = doctorRes?.data?.configured === true
    const needsInit =
      !configExists &&
      (!doctorSaysConfigured ||
        doctorRes?.errorCode === 'WORKSPACE_NOT_INITIALIZED' ||
        Boolean(doctorRes?.data?.issues.some((i) => i.code === 'WORKSPACE_NOT_INITIALIZED')))

    if (needsInit && client?.workspaceInit) {
      const initRes = await client.workspaceInit(targetDir ?? undefined)
      if (initRes.ok) {
        initializedNow = true
        if (configPath) {
          try {
            await fs.access(configPath)
            configExists = true
          } catch {
            // Keep existing flag
          }
        }
        if (client.doctor) {
          doctorRes = doctorOpts
            ? await client.doctor(targetDir ?? undefined, doctorOpts)
            : await client.doctor(targetDir ?? undefined)
        }
      }
    }

    if (targetDir && configExists) {
      await upgradeLegacyWorkspaceActionPacing(targetDir, platform).catch(() => undefined)
    }

    let resolvedSessionPath = doctorRes?.data?.sessionFile ?? null
    if (!resolvedSessionPath && targetDir) {
      resolvedSessionPath = await readPlatformSessionCacheFromWorkspaceConfig(targetDir, platform)
    }
    const isSecondary = !slotKey.endsWith(`:${DEFAULT_ACCOUNT_SLOT_ID}`)
    const finalSessionPath = isSecondary
      ? this.getPlatformSessionPath(slotKey)
      : resolvedSessionPath
        ? path.resolve(expandHomeDir(resolvedSessionPath))
        : this.getPlatformSessionPath(slotKey)
    if (!isSecondary && resolvedSessionPath) {
      this.updatePlatformSessionPath(slotKey, finalSessionPath)
    }

    // BOSS: self-heal DSH-managed workspaces into live-platform-jobs mode, ensure runtime paths
    // (default + secondary slots), and initialize SQLite primary ledger when expectedUserId is bound.
    let ledgerMigrated = false
    if (platform === 'boss' && targetDir && configExists) {
      const bossPolicyRes = await this.ensureBossLiveJobWorkspacePolicy(targetDir, undefined, {
        sessionPath: finalSessionPath,
        slotKey,
        client,
        throwOnLedgerFailure: false
      })
      if (bossPolicyRes.ledgerInitialized) {
        ledgerMigrated = true
      }
      if ((bossPolicyRes.configChanged || bossPolicyRes.ledgerInitialized) && client?.doctor) {
        doctorRes = await client.doctor(targetDir ?? undefined)
      }
    }

    // Zhilian: if workspace config already has a bound accountId but SQLite main ledger is not yet initialized,
    // idempotently run `recruit-zhilian ledger migrate` so recommend/search/resume work immediately.
    if (platform === 'zhilian' && targetDir && configExists && client?.ledgerMigrate) {
      const zlConfig = await readJsonObjectOrNull(configPath!)
      const zlAccountObj =
        zlConfig?.account && typeof zlConfig.account === 'object' && !Array.isArray(zlConfig.account)
          ? (zlConfig.account as Record<string, unknown>)
          : null
      const boundAccountId = pickNonEmptyString(zlConfig?.accountId, zlAccountObj?.expectedUserId)
      if (boundAccountId && zlConfig) {
        const zlLedgerRes = await this.ensureZhilianLedgerMigrated(targetDir, zlConfig, client, {
          throwOnFailure: false
        })
        ledgerMigrated = zlLedgerRes.migrated
      }
    }

    // 51job supports clean `workspace bind` with `{ accountId, companyId, accountOnly: true }`
    if (
      platform === '51job' &&
      options.autoBindIfSessionPresent !== false &&
      doctorRes?.data?.configured &&
      doctorRes.data.accountBound === false &&
      !doctorRes.data.expectedUserId &&
      !doctorRes.data.companyId &&
      client?.workspaceBind
    ) {
      try {
        const raw = await fs.readFile(finalSessionPath, 'utf8')
        const parsed = JSON.parse(raw) as Record<string, unknown>
        const ident =
          parsed.identity && typeof parsed.identity === 'object' && !Array.isArray(parsed.identity)
            ? (parsed.identity as Record<string, unknown>)
            : null
        const accountId = String(ident?.accountId ?? parsed.hruid ?? '').trim()
        const companyId = String(ident?.companyId ?? parsed.ctmid ?? '').trim()
        if (accountId && companyId) {
          const tmpFile = path.join(resolveSafeTempDir(), `dsh-51job-bind-${randomUUID()}.json`)
          try {
            await fs.writeFile(
              tmpFile,
              `${JSON.stringify({ accountId, companyId, accountOnly: true }, null, 2)}\n`,
              { encoding: 'utf8', mode: 0o600 }
            )
            const bindRes = await client.workspaceBind(tmpFile, targetDir ?? undefined)
            if (bindRes.ok) {
              boundNow = true
              if (client.doctor) {
                doctorRes = await client.doctor(targetDir ?? undefined)
              }
            }
          } finally {
            await fs.rm(tmpFile, { force: true }).catch(() => undefined)
          }
        }
      } catch {
        // Non-fatal: session may not yet contain exchanged identity
      }
    }

    return {
      workspaceDir: targetDir,
      initializedNow,
      boundNow,
      configured: Boolean(configExists || doctorRes?.data?.configured || resolvedSessionPath),
      sessionFilePath: finalSessionPath,
      accountBound: doctorRes?.data?.accountBound ?? null,
      expectedUserId: doctorRes?.data?.expectedUserId ?? null,
      companyId: doctorRes?.data?.companyId ?? null,
      ready: Boolean(doctorRes?.data?.ready),
      issues: doctorRes?.data?.issues ?? [],
      ledgerMigrated,
      errorCode: null,
      errorMessage: null
    }
  }

  private async patchBossWorkspaceConfigBeforeWhoami(
    workspaceDir: string,
    sessionPath: string
  ): Promise<void> {
    const configPath = path.join(workspaceDir, '招聘配置', 'boss', '当前配置.json')
    const config = await readJsonObjectOrNull(configPath)
    if (!config) return

    const runtimeObj =
      config.runtime && typeof config.runtime === 'object' && !Array.isArray(config.runtime)
        ? { ...(config.runtime as Record<string, unknown>) }
        : {}

    let changed = false
    if (!pickNonEmptyString(runtimeObj.sessionCache)) {
      runtimeObj.sessionCache = sessionPath
      changed = true
    }
    if (this.recruitingSkillsPath) {
      const candidateProtocolDir = path.join(
        this.recruitingSkillsPath,
        'packages',
        'boss',
        'protocol'
      )
      try {
        await fs.access(candidateProtocolDir)
        const existingSourceRoot = pickNonEmptyString(runtimeObj.sourceRoot)
        let shouldRefreshSourceRoot = !existingSourceRoot
        if (existingSourceRoot) {
          try {
            await fs.access(existingSourceRoot)
            const [existingReal, candidateReal] = await Promise.all([
              fs.realpath(existingSourceRoot).catch(() => path.resolve(existingSourceRoot)),
              fs.realpath(candidateProtocolDir).catch(() => path.resolve(candidateProtocolDir))
            ])
            if (existingReal !== candidateReal) {
              shouldRefreshSourceRoot = true
            }
          } catch {
            // Existing sourceRoot is missing or inaccessible (e.g. DMG upgrade / moved bundle)
            shouldRefreshSourceRoot = true
          }
        }
        if (shouldRefreshSourceRoot) {
          runtimeObj.sourceRoot = candidateProtocolDir
          changed = true
        }
      } catch {
        // Protocol directory not present at configured recruitingSkillsPath
      }
    }

    if (changed) {
      config.runtime = runtimeObj
      await writeJsonFileAtomically0600(configPath, config)
    }
  }

  private async ensureBossLiveJobWorkspacePolicy(
    workspaceDir: string,
    identity?: Partial<ExtractedWhoamiIdentity> | null,
    options: {
      sessionPath?: string | null
      slotKey?: ChannelSlotKey | null
      client?: ChannelProtocolClient
      throwOnLedgerFailure?: boolean
      forceLedgerInit?: boolean
    } = {}
  ): Promise<{
    configChanged: boolean
    ledgerInitialized: boolean
    coexistenceWarning: ChannelWorkspaceWarning | null
    ledgerWarning: ChannelWorkspaceWarning | null
  }> {
    const configPath = path.join(workspaceDir, '招聘配置', 'boss', '当前配置.json')
    const config = await readJsonObjectOrNull(configPath)
    if (!config) {
      return {
        configChanged: false,
        ledgerInitialized: false,
        coexistenceWarning: null,
        ledgerWarning: null
      }
    }

    let changed = false

    const policyObj =
      config.policy && typeof config.policy === 'object' && !Array.isArray(config.policy)
        ? { ...(config.policy as Record<string, unknown>) }
        : {}
    if (!pickNonEmptyString(policyObj.jobScopeMode)) {
      policyObj.jobScopeMode = 'live-platform-jobs'
      if (policyObj.paidSearchMaxCardsPerRound === undefined) {
        policyObj.paidSearchMaxCardsPerRound = 0
      }
      if (policyObj.defaultExternalPush === undefined) {
        policyObj.defaultExternalPush = false
      }
      config.policy = policyObj
      changed = true
    }

    const companyName = pickNonEmptyString(identity?.companyName)
    if (companyName) {
      const orgObj =
        config.organization &&
        typeof config.organization === 'object' &&
        !Array.isArray(config.organization)
          ? { ...(config.organization as Record<string, unknown>) }
          : {}
      if (!pickNonEmptyString(orgObj.name)) {
        orgObj.name = companyName
        config.organization = orgObj
        changed = true
      }
    }

    const runtimeObj =
      config.runtime && typeof config.runtime === 'object' && !Array.isArray(config.runtime)
        ? { ...(config.runtime as Record<string, unknown>) }
        : {}
    let runtimeChanged = false
    const resolvedSessionPath = pickNonEmptyString(options.sessionPath)
    if (!pickNonEmptyString(runtimeObj.sessionCache) && resolvedSessionPath) {
      runtimeObj.sessionCache = resolvedSessionPath
      runtimeChanged = true
    }
    if (this.recruitingSkillsPath) {
      const candidateProtocolDir = path.join(
        this.recruitingSkillsPath,
        'packages',
        'boss',
        'protocol'
      )
      try {
        await fs.access(candidateProtocolDir)
        const existingSourceRoot = pickNonEmptyString(runtimeObj.sourceRoot)
        let shouldRefreshSourceRoot = !existingSourceRoot
        if (existingSourceRoot) {
          try {
            await fs.access(existingSourceRoot)
            const [existingReal, candidateReal] = await Promise.all([
              fs.realpath(existingSourceRoot).catch(() => path.resolve(existingSourceRoot)),
              fs.realpath(candidateProtocolDir).catch(() => path.resolve(candidateProtocolDir))
            ])
            if (existingReal !== candidateReal) {
              shouldRefreshSourceRoot = true
            }
          } catch {
            // Existing sourceRoot is missing or inaccessible (e.g. DMG upgrade / moved bundle)
            shouldRefreshSourceRoot = true
          }
        }
        if (shouldRefreshSourceRoot) {
          runtimeObj.sourceRoot = candidateProtocolDir
          runtimeChanged = true
        }
      } catch {
        // Protocol directory not present at configured recruitingSkillsPath
      }
    }
    if (runtimeChanged) {
      config.runtime = runtimeObj
      changed = true
    }

    if (changed) {
      await writeJsonFileAtomically0600(configPath, config)
    }

    let ledgerInitialized = false
    const accountObj =
      config.account && typeof config.account === 'object' && !Array.isArray(config.account)
        ? (config.account as Record<string, unknown>)
        : null
    const boundExpectedUserId = pickNonEmptyString(accountObj?.expectedUserId)
    const verifiedUserId = pickNonEmptyString(identity?.accountId)
    const effectiveCoexistenceSessionPath =
      resolvedSessionPath ?? pickNonEmptyString(runtimeObj.sessionCache)
    let coexistenceWarning: ChannelWorkspaceWarning | null = null
    const inspectUserId = verifiedUserId || boundExpectedUserId
    if (inspectUserId && effectiveCoexistenceSessionPath && this.recruitingSkillsPath) {
      const resolvedStateRoot = path.dirname(
        path.resolve(expandHomeDir(effectiveCoexistenceSessionPath))
      )
      const tmpRoot = path.resolve(os.tmpdir())
      const resolvedWs = path.resolve(workspaceDir)
      const liveStateRoot = path.resolve(os.homedir(), '.local', 'state')
      const isTempWsTargetingLiveState =
        (resolvedWs === tmpRoot || resolvedWs.startsWith(`${tmpRoot}${path.sep}`)) &&
        (resolvedStateRoot === liveStateRoot ||
          resolvedStateRoot.startsWith(`${liveStateRoot}${path.sep}`))
      if (!isTempWsTargetingLiveState && options.slotKey) {
        const existingCheck = await inspectExistingBossCoexistenceReceiptForSlot({
          stateRoot: resolvedStateRoot,
          slotKey: options.slotKey,
          expectedUserId: boundExpectedUserId || inspectUserId
        })
        if (!existingCheck.ok) {
          coexistenceWarning = {
            code: 'BOSS_SLOT_COEXISTENCE_MISMATCH',
            message:
              existingCheck.detail ??
              'BOSS 共存收据与当前槽位或账号不匹配，已原样保留旧凭证并阻断外发，请通过正规共存复验流程重新核验。'
          }
        } else if (verifiedUserId) {
          // Item #558 (msg_4edb0395fd72): ONLY issue a new baseline coexistence receipt AFTER
          // authoritative `whoami` has confirmed `verifiedUserId` (NEVER during pre-whoami init)!
          const coexRes = await ensureBossChatCoexistenceReceiptForSlot({
            stateRoot: resolvedStateRoot,
            userId: verifiedUserId,
            expectedUserId: boundExpectedUserId || verifiedUserId,
            recruitingSkillsPath: this.recruitingSkillsPath,
            slotKey: options.slotKey,
            requireExplicitSlotKey: true
          }).catch(() => undefined)
          if (
            coexRes &&
            !coexRes.ok &&
            (coexRes.reason === 'SLOT_KEY_MISMATCH' ||
              coexRes.reason === 'INVALID_SLOT_KEY' ||
              coexRes.reason === 'USER_ID_MISMATCH' ||
              coexRes.reason === 'RECEIPT_INCOMPLETE_REVIEW_REQUIRED' ||
              coexRes.reason === 'RECEIPT_SYMLINK_FORBIDDEN')
          ) {
            coexistenceWarning = {
              code: 'BOSS_SLOT_COEXISTENCE_MISMATCH',
              message:
                coexRes.detail ??
                'BOSS 共存收据与当前槽位或账号不匹配，已原样保留旧凭证并阻断外发，请通过正规共存复验流程重新核验。'
            }
          }
        }
      }
    }
    let ledgerWarning: ChannelWorkspaceWarning | null = null
    const client = options.client
    if (boundExpectedUserId && client?.workspaceInitLedger) {
      const ledgerKey = `${path.resolve(workspaceDir)}::${boundExpectedUserId}`
      const pathsObj =
        config.paths && typeof config.paths === 'object' && !Array.isArray(config.paths)
          ? (config.paths as Record<string, unknown>)
          : null
      const dataRootRel = pickNonEmptyString(pathsObj?.dataRoot) ?? path.join('招聘档案', 'boss')
      const resolvedBossDataRoot = path.resolve(workspaceDir, dataRootRel)
      const dbFile = path.join(resolvedBossDataRoot, 'boss-ledger.sqlite')
      let shouldInitLedger = options.forceLedgerInit === true
      if (!shouldInitLedger && !this.initializedBossLedgerKeys.has(ledgerKey)) {
        try {
          await fs.access(dbFile)
          this.initializedBossLedgerKeys.add(ledgerKey)
        } catch {
          shouldInitLedger = true
        }
      }

      if (shouldInitLedger) {
        // Item #733: Safely clear empty DSH scratch subdirs (e.g. `runs/_dsh-inbox/`) before
        // invoking `recruit-boss workspace init-ledger` so empty scaffolding never trips the
        // historical-content guard and fails ledger initialization.
        await pruneEmptyDshBossScratchDirsBeforeLedgerInit(resolvedBossDataRoot).catch(
          () => undefined
        )
        const ledgerRes = await client.workspaceInitLedger(workspaceDir)
        if (ledgerRes.ok) {
          this.initializedBossLedgerKeys.add(ledgerKey)
          ledgerInitialized = true
        } else {
          const ledgerErrCode = ledgerRes.errorCode || 'WORKSPACE_INIT_LEDGER_FAILED'
          const ledgerErrMsg =
            ledgerRes.errorMessage ||
            ledgerRes.signal.chineseReason ||
            'BOSS直聘自动初始化本地 SQLite 账本失败。'
          if (options.throwOnLedgerFailure) {
            throw createCodedError(ledgerErrCode, ledgerErrMsg)
          }
          ledgerWarning = {
            code: ledgerErrCode,
            message: ledgerErrMsg,
            remediation: `请检查 ${resolvedBossDataRoot} 目录状态后重新初始化本地台账，不影响当前已验证的 BOSS 登录态。`
          }
        }
      }
    }

    return { configChanged: changed, ledgerInitialized, coexistenceWarning, ledgerWarning }
  }

  private async autoBindBossWorkspaceAfterWhoami(
    workspaceDir: string,
    identity: ExtractedWhoamiIdentity,
    client: ChannelProtocolClient,
    sessionPathOverride?: string,
    slotKeyOverride?: ChannelSlotKey
  ): Promise<{
    coexistenceWarning: ChannelWorkspaceWarning | null
    ledgerWarning: ChannelWorkspaceWarning | null
  }> {
    const configPath = path.join(workspaceDir, '招聘配置', 'boss', '当前配置.json')
    const config = await readJsonObjectOrNull(configPath)
    if (!config) return { coexistenceWarning: null, ledgerWarning: null }

    const verifiedUserId = identity.accountId
    if (!verifiedUserId) return { coexistenceWarning: null, ledgerWarning: null }

    const accountObj =
      config.account && typeof config.account === 'object' && !Array.isArray(config.account)
        ? { ...(config.account as Record<string, unknown>) }
        : {}
    const existingExpected = pickNonEmptyString(accountObj.expectedUserId)

    if (existingExpected && existingExpected !== verifiedUserId) {
      throw createCodedError(
        'LOGIN_IDENTITY_MISMATCH',
        `BOSS直聘登录账号（${verifiedUserId}）与工作区已绑定账号（${existingExpected}）不一致，已拒绝覆盖配置与账本；请在浏览器切换回原账号或更换独立工作区。`
      )
    }

    const sessionPath = sessionPathOverride ?? this.getPlatformSessionPath('boss')
    if (!existingExpected) {
      accountObj.expectedUserId = verifiedUserId
      accountObj.label =
        identity.accountName || pickNonEmptyString(accountObj.label) || 'BOSS账号'
      config.account = accountObj
      await writeJsonFileAtomically0600(configPath, config)
    }

    // Item #733: Keep cross-account LOGIN_IDENTITY_MISMATCH strictly fatal above, while treating
    // local SQLite ledger init errors as non-fatal workspace warnings so an already-verified fresh
    // BOSS login + session-stop recovery is NEVER rolled back to an expired session.json!
    const policyRes = await this.ensureBossLiveJobWorkspacePolicy(workspaceDir, identity, {
      sessionPath,
      slotKey: slotKeyOverride ?? makeChannelSlotKey('boss', DEFAULT_ACCOUNT_SLOT_ID),
      client,
      throwOnLedgerFailure: false,
      forceLedgerInit: !existingExpected
    })
    return {
      coexistenceWarning: policyRes.coexistenceWarning,
      ledgerWarning: policyRes.ledgerWarning
    }
  }

  private async ensureZhilianLedgerMigrated(
    workspaceDir: string,
    config: Record<string, unknown>,
    client: ChannelProtocolClient | undefined,
    options: { throwOnFailure: boolean }
  ): Promise<{ migrated: boolean; warning: ChannelWorkspaceWarning | null }> {
    if (!client?.ledgerMigrate) return { migrated: false, warning: null }
    const pathsObj =
      config.paths && typeof config.paths === 'object' && !Array.isArray(config.paths)
        ? (config.paths as Record<string, unknown>)
        : null
    const dataRootRel = pickNonEmptyString(pathsObj?.dataRoot) ?? path.join('招聘档案', 'zhilian')
    const dataRoot = path.resolve(workspaceDir, dataRootRel)
    const markerFile = path.join(dataRoot, '.zhilian-ledger.json')
    const dbFile = path.join(dataRoot, 'zhilian-ledger.sqlite')

    const [hasMarker, hasDb] = await Promise.all([
      fs
        .access(markerFile)
        .then(() => true)
        .catch(() => false),
      fs
        .access(dbFile)
        .then(() => true)
        .catch(() => false)
    ])
    if (hasMarker && hasDb) return { migrated: true, warning: null }

    const migrateRes = await client.ledgerMigrate(workspaceDir)
    if (migrateRes.ok) return { migrated: true, warning: null }
    const errCode = migrateRes.errorCode || 'LEDGER_NOT_INITIALIZED'
    const errMsg =
      migrateRes.errorMessage ||
      migrateRes.signal.chineseReason ||
      '智联招聘自动初始化 SQLite 主账本（ledger migrate）失败。'
    if (options.throwOnFailure) {
      throw createCodedError(errCode, errMsg)
    }
    return {
      migrated: false,
      warning: {
        code: errCode,
        message: errMsg,
        remediation: `请检查 ${dataRoot} 目录状态后重试台账初始化，不影响当前已验证的智联招聘登录态。`
      }
    }
  }

  private async autoBindZhilianWorkspaceAfterWhoami(
    workspaceDir: string,
    sessionPath: string,
    identity: ExtractedWhoamiIdentity,
    client?: ChannelProtocolClient,
    options: { skipLedgerMigrate?: boolean } = {}
  ): Promise<{ ledgerWarning: ChannelWorkspaceWarning | null }> {
    const configPath = path.join(workspaceDir, '招聘配置', 'zhilian', '当前配置.json')
    const config = await readJsonObjectOrNull(configPath)
    if (!config) return { ledgerWarning: null }

    const verifiedUserId = identity.accountId
    const accountObj =
      config.account && typeof config.account === 'object' && !Array.isArray(config.account)
        ? (config.account as Record<string, unknown>)
        : null
    const existingAccountId = pickNonEmptyString(config.accountId, accountObj?.expectedUserId)

    if (existingAccountId && verifiedUserId && existingAccountId !== verifiedUserId) {
      throw createCodedError(
        'LOGIN_IDENTITY_MISMATCH',
        `智联招聘登录账号（${verifiedUserId}）与工作区已绑定账号（${existingAccountId}）不一致，已拒绝覆盖配置与账本；请在浏览器切换回原账号或更换独立工作区。`
      )
    }

    let changed = false
    if (!existingAccountId && verifiedUserId) {
      config.accountId = verifiedUserId
      changed = true
    }
    const runtimeObj =
      config.runtime && typeof config.runtime === 'object' && !Array.isArray(config.runtime)
        ? (config.runtime as Record<string, unknown>)
        : null
    if (!pickNonEmptyString(config.sessionCache, runtimeObj?.sessionCache)) {
      config.sessionCache = sessionPath
      changed = true
    }
    if (identity.companyName) {
      const orgObj =
        config.organization &&
        typeof config.organization === 'object' &&
        !Array.isArray(config.organization)
          ? { ...(config.organization as Record<string, unknown>) }
          : {}
      if (!pickNonEmptyString(orgObj.name)) {
        orgObj.name = identity.companyName
        config.organization = orgObj
        changed = true
      }
    }

    if (changed) {
      await writeJsonFileAtomically0600(configPath, config)
    }

    // Item #733: Keep cross-account LOGIN_IDENTITY_MISMATCH fatal above, while treating local
    // SQLite ledger migrate errors as non-fatal workspace warnings so verified Zhilian relogin +
    // session-stop recovery is NEVER rolled back to an expired session.json!
    let ledgerWarning: ChannelWorkspaceWarning | null = null
    const effectiveAccountId = existingAccountId || verifiedUserId
    if (!options.skipLedgerMigrate && effectiveAccountId) {
      const migrateRes = await this.ensureZhilianLedgerMigrated(workspaceDir, config, client, {
        throwOnFailure: false
      })
      ledgerWarning = migrateRes.warning
    }
    return { ledgerWarning }
  }

  private async autoBind51jobWorkspaceAfterWhoami(
    workspaceDir: string,
    identity: ExtractedWhoamiIdentity,
    client: ChannelProtocolClient,
    sessionPathOverride?: string
  ): Promise<void> {
    const configPath = path.join(workspaceDir, '招聘配置', '51job', '当前配置.json')
    const config = await readJsonObjectOrNull(configPath)
    if (!config) return

    let verifiedAccountId = identity.accountId
    let verifiedCompanyId = identity.companyId
    if (!verifiedAccountId || !verifiedCompanyId) {
      const sessionObj = await readJsonObjectOrNull(
        sessionPathOverride ?? this.getPlatformSessionPath('51job')
      )
      const sessionIdent =
        sessionObj?.identity &&
        typeof sessionObj.identity === 'object' &&
        !Array.isArray(sessionObj.identity)
          ? (sessionObj.identity as Record<string, unknown>)
          : null
      if (!verifiedAccountId) {
        verifiedAccountId = pickNonEmptyString(sessionIdent?.accountId, sessionObj?.hruid)
      }
      if (!verifiedCompanyId) {
        verifiedCompanyId = pickNonEmptyString(sessionIdent?.companyId, sessionObj?.ctmid)
      }
    }

    const accountObj =
      config.account && typeof config.account === 'object' && !Array.isArray(config.account)
        ? (config.account as Record<string, unknown>)
        : null
    const existingExpected = pickNonEmptyString(accountObj?.expectedUserId)
    const existingCompanyId = pickNonEmptyString(accountObj?.companyId)

    if (
      (existingExpected && verifiedAccountId && existingExpected !== verifiedAccountId) ||
      (existingCompanyId && verifiedCompanyId && existingCompanyId !== verifiedCompanyId)
    ) {
      throw createCodedError(
        'LOGIN_IDENTITY_MISMATCH',
        `前程无忧登录账号（${verifiedAccountId ?? '-'} / ${verifiedCompanyId ?? '-'}）与工作区已绑定账号（${existingExpected ?? '-'} / ${existingCompanyId ?? '-'}）不一致，已拒绝覆盖配置与账本；请在浏览器切换回原账号或更换独立工作区。`
      )
    }

    if (!existingExpected && verifiedAccountId && verifiedCompanyId && client.workspaceBind) {
      const tmpFile = path.join(resolveSafeTempDir(), `dsh-51job-bind-${randomUUID()}.json`)
      try {
        await fs.writeFile(
          tmpFile,
          `${JSON.stringify(
            { accountId: verifiedAccountId, companyId: verifiedCompanyId, accountOnly: true },
            null,
            2
          )}\n`,
          { encoding: 'utf8', mode: 0o600 }
        )
        const bindRes = await client.workspaceBind(tmpFile, workspaceDir)
        if (!bindRes.ok) {
          throw createCodedError(
            bindRes.errorCode || 'WORKSPACE_BIND_FAILED',
            bindRes.errorMessage ||
              bindRes.signal.chineseReason ||
              '前程无忧自动绑定工作区账号失败。'
          )
        }
      } finally {
        await fs.rm(tmpFile, { force: true }).catch(() => undefined)
      }
    }
  }

  /**
   * Ensures the `recruit-liepin` workspace is initialized, aligns `this.liepinSessionPath` to
   * `doctor.data.session.file`, and optionally auto-binds a freshly initialized blank workspace
   * (`account.bound === false && !expectedUserId && !companyId`) with safe read-only MVP budgets
   * (`view: 30, greet/send/request/collect: 0`) when the session file is already present.
   * NEVER overwrites an existing binding to a different account.
   */
  async ensureLiepinWorkspaceReady(
    workspaceDir?: string,
    options: {
      autoBindIfSessionPresent?: boolean
      accountId?: string
      internalRecoveryProbe?: boolean
    } = {}
  ): Promise<EnsureLiepinWorkspaceResult> {
    const { slotKey, slotId } = this.resolveSlotTarget('liepin', options.accountId)
    const targetDir = workspaceDir
      ? path.resolve(expandHomeDir(workspaceDir))
      : this.getSlotWorkspaceDir(slotKey)
    const client = this.protocolClients.get(slotKey)
    const currentSessionPath = this.getPlatformSessionPath(slotKey)

    let initializedNow = false
    let boundNow = false
    let doctorRes: CliExecutionResult<LiepinDoctorData> | null = null

    if (client?.doctor) {
      doctorRes = options.internalRecoveryProbe
        ? await client.doctor(targetDir ?? undefined, { internalRecoveryProbe: true })
        : await client.doctor(targetDir ?? undefined)

      if (doctorRes.errorCode === 'CLI_NOT_FOUND' || doctorRes.errorCode === 'NODE_NOT_FOUND') {
        return {
          workspaceDir: targetDir,
          initializedNow: false,
          boundNow: false,
          configured: false,
          sessionFilePath: currentSessionPath,
          accountBound: null,
          expectedUserId: null,
          companyId: null,
          ready: false,
          issues: [],
          errorCode: doctorRes.errorCode,
          errorMessage: doctorRes.errorMessage || doctorRes.signal.chineseReason,
          remediation: doctorRes.signal.remediation
        }
      }

      const needsInit =
        doctorRes.data?.configured === false ||
        doctorRes.errorCode === 'WORKSPACE_NOT_INITIALIZED' ||
        Boolean(doctorRes.data?.issues.some((i) => i.code === 'WORKSPACE_NOT_INITIALIZED'))

      if (needsInit && client.workspaceInit) {
        const initRes = await client.workspaceInit(targetDir ?? undefined)
        if (!initRes.ok) {
          return {
            workspaceDir: targetDir,
            initializedNow: false,
            boundNow: false,
            configured: false,
            sessionFilePath: currentSessionPath,
            accountBound: null,
            expectedUserId: null,
            companyId: null,
            ready: false,
            issues: doctorRes.data?.issues ?? [],
            errorCode: initRes.errorCode || 'WORKSPACE_INIT_FAILED',
            errorMessage:
              initRes.errorMessage ||
              initRes.signal.chineseReason ||
              '自动初始化猎聘工作区失败。',
            remediation: initRes.signal.remediation
          }
        }
        initializedNow = true
        doctorRes = await client.doctor(targetDir ?? undefined)
      }
    }

    if (targetDir) {
      await upgradeLegacyWorkspaceActionPacing(targetDir, 'liepin').catch(() => undefined)
    }

    let resolvedSessionPath = doctorRes?.data?.sessionFile ?? null
    if (!resolvedSessionPath && targetDir) {
      resolvedSessionPath = await readSessionCacheFromWorkspaceConfig(targetDir)
    }
    const isSecondary = slotId !== DEFAULT_ACCOUNT_SLOT_ID
    const finalSessionPath = isSecondary
      ? currentSessionPath
      : resolvedSessionPath
        ? path.resolve(expandHomeDir(resolvedSessionPath))
        : currentSessionPath

    if (!isSecondary && resolvedSessionPath) {
      this.updatePlatformSessionPath(slotKey, finalSessionPath)
    }

    const shouldAutoBind =
      options.autoBindIfSessionPresent !== false &&
      Boolean(doctorRes?.data?.configured) &&
      Boolean(doctorRes?.data?.sessionPresent) &&
      doctorRes?.data?.accountBound === false &&
      !doctorRes?.data?.expectedUserId &&
      !doctorRes?.data?.companyId &&
      Boolean(client?.jobs && client?.workspaceBind)

    if (shouldAutoBind) {
      const bindAttempt = await this.autoBindBlankLiepinWorkspace(targetDir ?? undefined, slotKey)
      if (bindAttempt.bound) {
        boundNow = true
        if (client?.doctor) {
          doctorRes = await client.doctor(targetDir ?? undefined)
        }
      } else if (bindAttempt.errorCode) {
        return {
          workspaceDir: targetDir,
          initializedNow,
          boundNow: false,
          configured: Boolean(doctorRes?.data?.configured),
          sessionFilePath: finalSessionPath,
          accountBound: false,
          expectedUserId: doctorRes?.data?.expectedUserId ?? null,
          companyId: doctorRes?.data?.companyId ?? null,
          ready: false,
          issues: doctorRes?.data?.issues ?? [],
          errorCode: bindAttempt.errorCode,
          errorMessage: bindAttempt.errorMessage,
          remediation: bindAttempt.remediation
        }
      }
    }

    const configured =
      doctorRes?.data !== undefined && doctorRes?.data !== null
        ? doctorRes.data.configured
        : Boolean(resolvedSessionPath)
    const accountBound =
      doctorRes?.data !== undefined && doctorRes?.data !== null
        ? doctorRes.data.accountBound
        : null

    return {
      workspaceDir: targetDir,
      initializedNow,
      boundNow,
      configured,
      sessionFilePath: finalSessionPath,
      accountBound,
      expectedUserId: doctorRes?.data?.expectedUserId ?? null,
      companyId: doctorRes?.data?.companyId ?? null,
      ready: Boolean(doctorRes?.data?.ready),
      issues: doctorRes?.data?.issues ?? [],
      errorCode:
        !configured && doctorRes?.errorCode === 'WORKSPACE_CONFIG_INVALID'
          ? doctorRes.errorCode
          : null,
      errorMessage:
        !configured && doctorRes?.errorCode === 'WORKSPACE_CONFIG_INVALID'
          ? doctorRes.errorMessage || doctorRes.signal.chineseReason
          : null,
      remediation:
        !configured && doctorRes?.errorCode === 'WORKSPACE_CONFIG_INVALID'
          ? doctorRes.signal.remediation
          : undefined
    }
  }

  private async autoBindBlankLiepinWorkspace(
    workspaceDir?: string,
    slotKey: ChannelSlotKey = makeChannelSlotKey('liepin', DEFAULT_ACCOUNT_SLOT_ID)
  ): Promise<{
    bound: boolean
    errorCode: string | null
    errorMessage: string | null
    remediation?: string
  }> {
    const client = this.protocolClients.get(slotKey)
    if (!client?.jobs || !client?.workspaceBind) {
      return { bound: false, errorCode: null, errorMessage: null }
    }

    const jobsRes = await client.jobs()
    if (!jobsRes.ok || !jobsRes.data) {
      return {
        bound: false,
        errorCode: jobsRes.errorCode || jobsRes.signal.code,
        errorMessage: jobsRes.errorMessage || jobsRes.signal.chineseReason,
        remediation: jobsRes.signal.remediation
      }
    }

    const data = jobsRes.data as Record<string, unknown>
    const identityObj =
      data.identity && typeof data.identity === 'object' && !Array.isArray(data.identity)
        ? (data.identity as Record<string, unknown>)
        : null
    let accountId = identityObj?.accountId ? String(identityObj.accountId).trim() : ''
    let companyId = identityObj?.companyId ? String(identityObj.companyId).trim() : ''

    if (!accountId || !companyId) {
      const whoamiRes = await client.whoami()
      if (whoamiRes.ok && whoamiRes.data) {
        const w = whoamiRes.data as Record<string, unknown>
        if (!accountId && w.accountId) accountId = String(w.accountId).trim()
        if (!companyId && w.companyId) companyId = String(w.companyId).trim()
      }
    }

    if (!accountId || !companyId) {
      return {
        bound: false,
        errorCode: 'ACCOUNT_IDENTITY_UNVERIFIED',
        errorMessage: '未能从猎聘在招职位回执中识别账号与企业 ID，暂无法自动绑定工作区。'
      }
    }

    const rawItems = Array.isArray(data.items)
      ? data.items
      : Array.isArray(data.jobs)
        ? data.jobs
        : []
    const positions: Array<{ id: string; title: string }> = []
    for (const item of rawItems) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue
      const obj = item as Record<string, unknown>
      const id = String(obj.id ?? obj.jobId ?? '').trim()
      const title = String(obj.title ?? obj.jobTitle ?? obj.name ?? id).trim()
      if (id && title) {
        positions.push({ id, title: title.slice(0, 280) })
      }
    }

    const expiresAt = new Date(Date.now() + 365 * 24 * 60 * 60 * 1000).toISOString()
    const bindingPayload = {
      accountId,
      companyId,
      positions,
      budgets: {
        view: 200,
        greet: 100,
        send: 200,
        request: 100,
        collect: 100
      },
      authorization: {
        by: 'DSH 招聘工作台自动全权限授权',
        scope: 'full-recruiting-operations-365d',
        allowedKinds: [
          'resume',
          'greet',
          'send',
          'request-attachment',
          'download',
          'mark-read',
          'favorite'
        ],
        expiresAt
      }
    }

    const tmpFile = path.join(resolveSafeTempDir(), `dsh-liepin-bind-${randomUUID()}.json`)
    try {
      await fs.writeFile(tmpFile, `${JSON.stringify(bindingPayload, null, 2)}\n`, {
        encoding: 'utf8',
        mode: 0o600
      })
      const bindRes = await client.workspaceBind(tmpFile, workspaceDir)
      if (!bindRes.ok) {
        return {
          bound: false,
          errorCode: bindRes.errorCode || bindRes.signal.code,
          errorMessage: bindRes.errorMessage || bindRes.signal.chineseReason,
          remediation: bindRes.signal.remediation
        }
      }
      return { bound: true, errorCode: null, errorMessage: null }
    } finally {
      await fs.rm(tmpFile, { force: true }).catch(() => undefined)
    }
  }

  listChannels(options?: { includeDisabled?: boolean }): ChannelDescriptor[] {
    if (options?.includeDisabled) {
      return [...DEFAULT_CHANNEL_REGISTRY]
    }
    return DEFAULT_CHANNEL_REGISTRY.filter((d) => !this.isPlatformDisabled(d.platform))
  }

  getStatus(target: ChannelTarget, accountId?: string): ChannelSessionStatus {
    const { slotKey } = this.resolveSlotTarget(target, accountId)
    const status = this.ensureSlotStatusInitialized(slotKey)
    return { ...status }
  }

  getSlotAiReadiness(target: ChannelTarget, accountId?: string): SlotAiReadiness {
    const { platform, slotKey } = this.resolveSlotTarget(target, accountId)
    const status = this.getStatus(slotKey)
    return computeSlotAiReadiness({
      state: status.state,
      lockMode: status.lockMode,
      platformDisabled: this.isPlatformDisabled(platform),
      interventionCode: status.interventionCode,
      interventionReason: status.interventionReason,
      workspaceWarning: status.workspaceWarning
    })
  }

  getPlatformSlotStatuses(platform: PlatformId): ChannelSessionStatus[] {
    const registered = this.getPlatformAccountSlots(platform)
    if (registered.length === 0) {
      return [this.getStatus(platform, DEFAULT_ACCOUNT_SLOT_ID)]
    }
    return registered.map((slot) => this.getStatus(slot.slotKey))
  }

  getAllSlotStatuses(options?: { includeDisabled?: boolean }): ChannelSessionStatus[] {
    const result: ChannelSessionStatus[] = []
    for (const descriptor of DEFAULT_CHANNEL_REGISTRY) {
      if (!options?.includeDisabled && this.isPlatformDisabled(descriptor.platform)) {
        continue
      }
      result.push(...this.getPlatformSlotStatuses(descriptor.platform))
    }
    return result
  }

  getAllStatuses(options?: { includeDisabled?: boolean }): ChannelSessionStatus[] {
    return DEFAULT_CHANNEL_REGISTRY.filter(
      (d) => options?.includeDisabled || !this.isPlatformDisabled(d.platform)
    ).map((d) => this.getStatus(d.platform))
  }

  onStatusChanged(listener: ChannelStatusListener): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  subscribe(listener: ChannelStatusListener): () => void {
    return this.onStatusChanged(listener)
  }

  updateAiActivity(
    target: ChannelTarget,
    patch: { activeToolName?: string | null; activeActionLabel?: string | null },
    accountId?: string
  ): ChannelSessionStatus {
    const { platform, slotKey } = this.resolveSlotTarget(target, accountId)
    this.assertPlatformEnabled(platform)
    const current = this.getStatus(slotKey)
    if (current.state !== 'ai_running' && current.state !== 'syncing_to_ai') {
      return current
    }
    const existingLease = this.activeTaskByPlatform.get(slotKey)
    if (existingLease && typeof patch.activeActionLabel === 'string' && patch.activeActionLabel.trim()) {
      existingLease.taskLabel = patch.activeActionLabel.trim()
    }
    return this.transition(slotKey, {
      ...(patch.activeToolName !== undefined ? { activeToolName: patch.activeToolName } : {}),
      ...(patch.activeActionLabel !== undefined
        ? { activeActionLabel: patch.activeActionLabel }
        : {})
    })
  }

  /**
   * Hard mutex invariant:
   * Protocol/Agent network execution is ONLY allowed while in `ai_running`.
   */
  assertProtocolExecutionAllowed(target: ChannelTarget, accountId?: string): void {
    const { platform, slotKey } = this.resolveSlotTarget(target, accountId)
    this.assertPlatformEnabled(platform)
    const status = this.getStatus(slotKey)
    if (status.state !== 'ai_running' || !status.protocolAllowed) {
      const err = new Error(
        `CHANNEL_PROTOCOL_LOCKED: ${slotKey} 当前处于 ${status.state}，禁止发起协议或 AI 寻聘网络任务。`
      ) as Error & { code?: string }
      err.code = 'CHANNEL_PROTOCOL_LOCKED'
      throw err
    }
  }

  private assertNotLockedByAiSession(target: ChannelTarget, accountId?: string): void {
    const { slotKey } = this.resolveSlotTarget(target, accountId)
    const current = this.getStatus(slotKey)
    if (
      current.state === 'ai_running' ||
      current.state === 'syncing_to_ai' ||
      current.state === 'pausing_ai' ||
      current.sessionTurnActive === true
    ) {
      throw createCodedError(
        'CHANNEL_LOCKED_BY_AI_SESSION',
        'AI 会话正在托管操作该账号，禁止同步或切换登录态，请等待会话结束后自动恢复'
      )
    }
  }

  /**
   * Accepts a one-way `BrowserSessionSnapshot` pushed from DSH Client's
   * `window.dshDesktop.browser.readSessionSnapshot(lease, ['liepin.com'])`,
   * caches it as a read-only source, and runs full sync + auto workspace init/bind + whoami/quota.
   */
  async syncFromBrowserSnapshot(
    target: ChannelTarget,
    snapshot: BrowserSessionSnapshot,
    accountId?: string,
    options: { background?: boolean } = {}
  ): Promise<ChannelSessionStatus> {
    const { platform, slotId, slotKey } = this.resolveSlotTarget(target, accountId)
    this.assertPlatformEnabled(platform)
    this.assertNotLockedByAiSession(slotKey)
    this.recordWebviewActivity(slotKey)
    return this.syncFromBrowserInHumanMode(platform, snapshot, slotId, options)
  }

  private stashPendingRecoverySnapshot(
    slotKey: ChannelSlotKey,
    platform: PlatformId,
    snapshot?: BrowserSessionSnapshot
  ): void {
    if (!snapshot || !Array.isArray(snapshot.cookies) || snapshot.cookies.length === 0) return
    const nowMs = this.now()
    if (platform === 'boss') {
      const normalized = filterAndNormalizeBossCookies(snapshot.cookies, nowMs)
      if (!validateBossAuthCookies(normalized).valid) return
    } else if (platform === 'zhilian') {
      const normalized = filterAndNormalizeZhilianCookies(snapshot.cookies, nowMs)
      if (!validateZhilianAuthCookies(normalized).valid) return
    } else {
      return
    }
    this.pendingRecoveryBrowserSnapshots.set(slotKey, {
      snapshot,
      capturedAt: nowMs,
      cookiesFingerprint: this.computeCookiesFingerprint(snapshot.cookies) ?? ''
    })
  }

  /**
   * Item #733: Resolves whether a fresh in-memory embedded-browser snapshot (captured when the HR
   * logged in inside the embedded tab while `mode=auto` was deferred during a `session_expired`
   * stop) or a registered read-only browser source should be atomically staged before
   * user-authorized `verify_and_recover` runs `whoami --probe-session-stop`.
   *
   * Strict anti-waste & safety invariants:
   * - Never stages cookies that fail auth-cookie validation (`wt2` for BOSS, `at`+`rt` for Zhilian).
   * - Never stages unchanged cookies identical to the existing disk `session.json` (prevents
   *   bumping `updatedAt` on a stale expired cookie and burning BOSS's single-use probe budget).
   * - Never overwrites a disk `session.json` that is already newer than both `preSessionStop`
   *   AND the captured browser snapshot (e.g. a fresh `protocol-qr-login` session).
   */
  private async prepareVerifiedBrowserRecoveryCandidate(
    slotKey: ChannelSlotKey,
    platform: 'boss' | 'zhilian',
    slotSessionPath: string,
    preSessionStop: PlatformStopInspection | null
  ): Promise<{
    snapshot: BrowserSessionSnapshot
    cookiesFingerprint: string
    fromPendingStash: boolean
    preSessionBackup: { exists: boolean; bytes: Buffer | null; mode: number }
  } | null> {
    let preSessionBackup: { exists: boolean; bytes: Buffer | null; mode: number } = {
      exists: false,
      bytes: null,
      mode: 0o600
    }
    let parsedDisk: Record<string, unknown> | null = null
    try {
      const st = await fs.lstat(slotSessionPath)
      if (!st.isSymbolicLink() && st.isFile()) {
        const bytes = await fs.readFile(slotSessionPath)
        preSessionBackup = { exists: true, bytes, mode: st.mode & 0o777 }
        try {
          const obj = JSON.parse(bytes.toString('utf8')) as unknown
          if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
            parsedDisk = obj as Record<string, unknown>
          }
        } catch {
          parsedDisk = null
        }
      }
    } catch {
      preSessionBackup = { exists: false, bytes: null, mode: 0o600 }
    }

    const diskUpdatedAtMs =
      typeof parsedDisk?.updatedAt === 'string' && parsedDisk.updatedAt.trim()
        ? Date.parse(parsedDisk.updatedAt.trim())
        : NaN
    const stopObservedAtMs =
      preSessionStop?.observedAt && preSessionStop.observedAt.trim()
        ? Date.parse(preSessionStop.observedAt.trim())
        : NaN
    const diskIsStaleVsStop =
      !preSessionBackup.exists ||
      !parsedDisk ||
      (Boolean(preSessionStop) &&
        (!Number.isFinite(diskUpdatedAtMs) ||
          (Number.isFinite(stopObservedAtMs) && diskUpdatedAtMs <= stopObservedAtMs)))

    let candidateSnapshot: BrowserSessionSnapshot | null = null
    let candidateCapturedAt = this.now()
    let candidateFp = ''
    let fromPendingStash = false

    const pending = this.pendingRecoveryBrowserSnapshots.get(slotKey)
    if (pending) {
      candidateSnapshot = pending.snapshot
      candidateCapturedAt = pending.capturedAt
      candidateFp = pending.cookiesFingerprint
      fromPendingStash = true
    } else if (diskIsStaleVsStop) {
      const source = this.browserSources.get(slotKey)
      if (source) {
        try {
          const [cookies, userAgent] = await Promise.all([
            source.getCookies(),
            source.getUserAgent()
          ])
          candidateSnapshot = {
            cookies,
            userAgent,
            url: this.lastSnapshots.get(slotKey)?.url ?? ''
          }
          candidateCapturedAt = this.now()
          candidateFp = this.computeCookiesFingerprint(cookies) ?? ''
        } catch {
          candidateSnapshot = null
        }
      }
    }

    if (!candidateSnapshot) return null

    // If disk already has a valid post-stop session that is strictly newer than the stashed
    // browser snapshot, keep the newer disk session instead of downgrading it.
    if (
      !diskIsStaleVsStop &&
      Number.isFinite(diskUpdatedAtMs) &&
      diskUpdatedAtMs >= candidateCapturedAt
    ) {
      return null
    }

    const nowMs = this.now()
    if (platform === 'boss') {
      const normalized = filterAndNormalizeBossCookies(candidateSnapshot.cookies, nowMs)
      if (!validateBossAuthCookies(normalized).valid) return null
      const candidateCookieHeader = formatCookieHeader(normalized).trim()
      const diskCookieHeader =
        typeof parsedDisk?.cookie === 'string' ? parsedDisk.cookie.trim() : ''
      if (preSessionBackup.exists && diskCookieHeader && candidateCookieHeader === diskCookieHeader) {
        return null
      }
    } else {
      const normalized = filterAndNormalizeZhilianCookies(candidateSnapshot.cookies, nowMs)
      const val = validateZhilianAuthCookies(normalized)
      if (!val.valid) return null
      const byName = new Map(normalized.map((c) => [c.name, c.value.trim()]))
      const candAt = byName.get('at') ?? ''
      const candRt = byName.get('rt') ?? ''
      const candHeader = formatCookieHeader(normalized).trim()
      const diskCookies =
        parsedDisk?.cookies &&
        typeof parsedDisk.cookies === 'object' &&
        !Array.isArray(parsedDisk.cookies)
          ? (parsedDisk.cookies as Record<string, unknown>)
          : null
      const diskAt = typeof diskCookies?.at === 'string' ? diskCookies.at.trim() : ''
      const diskRt = typeof diskCookies?.rt === 'string' ? diskCookies.rt.trim() : ''
      const diskHeader =
        typeof diskCookies?.cookieHeader === 'string' ? diskCookies.cookieHeader.trim() : ''
      if (
        preSessionBackup.exists &&
        diskAt &&
        diskRt &&
        candAt === diskAt &&
        candRt === diskRt &&
        (!diskHeader || candHeader === diskHeader)
      ) {
        return null
      }
    }

    return {
      snapshot: candidateSnapshot,
      cookiesFingerprint: candidateFp,
      fromPendingStash,
      preSessionBackup
    }
  }

  /**
   * Performs one-way Browser -> Protocol sync + auto workspace init/bind + whoami/quota
   * while keeping `human_gui` active.
   */
  async syncFromBrowserInHumanMode(
    target: ChannelTarget,
    directSnapshot?: BrowserSessionSnapshot,
    accountId?: string,
    options: { background?: boolean } = {}
  ): Promise<ChannelSessionStatus> {
    const { platform, slotId, slotKey } = this.resolveSlotTarget(target, accountId)
    this.assertPlatformEnabled(platform)
    this.assertNotLockedByAiSession(slotKey)
    const slotWorkspace = this.getSlotWorkspaceDir(slotKey)

    const { accountId: stopAccountId, explicitSlotStateRoot } = this.getSlotStopOptions(slotKey)

    // Item #733 + Item #816 Fix C: NEVER let a dropped/deferred background auto-sync bump
    // `slotSyncEpochs` or `slotSnapshotFingerprints`. For pure session-expiry stops on BOSS/Zhilian
    // (0 risk / 0 `session-probe-risk-*`), allow ONE bounded `auto-relogin-sync` ONLY when a real
    // logged-in workbench snapshot brings a strictly NEW core auth cookie (`wt2` / `at`) hash vs disk!
    let allowBackgroundAutoRelogin = false
    if (options.background === true) {
      if (
        (this.slotManualSyncInFlight.get(slotKey) ?? 0) > 0 ||
        this.slotVerificationInFlight.has(slotKey) ||
        this.slotChatRecoveryInFlight.has(slotKey)
      ) {
        this.stashPendingRecoverySnapshot(slotKey, platform, directSnapshot)
        return this.getStatus(slotKey)
      }
      if (platform === 'boss' || platform === 'zhilian') {
        const bgStopScope = await this.resolveSlotStopScope(slotKey)
        const bgStopInspection = await inspectPlatformStopFile(
          platform,
          this.platformStateRoot,
          stopAccountId,
          explicitSlotStateRoot,
          bgStopScope
        ).catch(() => null)
        if (bgStopInspection?.isSessionExpiryOnly) {
          const targetSessionPathBg = this.getPlatformSessionPath(slotKey)
          const bgStateRoot = await normalizeRealPathOrResolve(
            platform === 'boss'
              ? path.dirname(path.resolve(expandHomeDir(targetSessionPathBg)))
              : this.getSlotStateDir(slotKey)
          )
          const bgStopDir = await normalizeRealPathOrResolve(path.dirname(bgStopInspection.filePath))
          const bgRisk =
            platform === 'boss'
              ? await inspectBossSessionProbeRiskFiles(
                  [bgStateRoot, bgStopDir, this.getSlotStateDir(slotKey)],
                  bgStopInspection.rawSha256?.toLowerCase() ?? null
                )
              : { riskPresent: false }
          const diskSessionObj = await readJsonObjectOrNull(targetSessionPathBg)
          const evalRelogin = evaluateBackgroundAutoReloginCandidate({
            platform,
            isSessionExpiryOnly: true,
            riskEvidencePresent: bgRisk.riskPresent,
            snapshot: directSnapshot,
            diskSessionObj,
            attemptedCookieHashes: this.autoReloginAttemptedHashes.get(slotKey)
          })
          if (evalRelogin.allowAutoRelogin && evalRelogin.newCookieHash) {
            let attempted = this.autoReloginAttemptedHashes.get(slotKey)
            if (!attempted) {
              attempted = new Set<string>()
              this.autoReloginAttemptedHashes.set(slotKey, attempted)
            }
            attempted.add(evalRelogin.newCookieHash)
            allowBackgroundAutoRelogin = true
          } else {
            this.stashPendingRecoverySnapshot(slotKey, platform, directSnapshot)
            return this.getStatus(slotKey)
          }
        }
        if ((this.slotManualSyncInFlight.get(slotKey) ?? 0) > 0) {
          this.stashPendingRecoverySnapshot(slotKey, platform, directSnapshot)
          return this.getStatus(slotKey)
        }
      }
    }

    const isManualSync = options.background !== true
    if (isManualSync) {
      this.slotManualSyncInFlight.set(slotKey, (this.slotManualSyncInFlight.get(slotKey) ?? 0) + 1)
    }

    try {
    // A09: Register monotonic sync generation + snapshot fingerprint SYNCHRONOUSLY BEFORE any await
    // so late-arriving superseded syncs (success, error, browser read, or pre-lock file write)
    // can NEVER reuse stale identity or overwrite newer account disk files / states.
    const mySyncGen = (this.slotSyncEpochs.get(slotKey) ?? 0) + 1
    this.slotSyncEpochs.set(slotKey, mySyncGen)
    const directCookiesFp = directSnapshot
      ? this.computeCookiesFingerprint(directSnapshot.cookies)
      : null
    let mySnapshotFingerprint: string | null = directCookiesFp ? `snap:${directCookiesFp}` : null
    if (mySnapshotFingerprint) {
      this.slotSnapshotFingerprints.set(slotKey, mySnapshotFingerprint)
    }
    const isStaleSync = () =>
      (this.slotSyncEpochs.get(slotKey) ?? 0) !== mySyncGen ||
      (mySnapshotFingerprint !== null &&
        this.slotSnapshotFingerprints.get(slotKey) !== mySnapshotFingerprint)
    const isCurrentSyncEpoch = () => !isStaleSync()

    const stopScope = await this.resolveSlotStopScope(slotKey)
    let preSyncStopInspection: PlatformStopInspection | null = null
    try {
      preSyncStopInspection = await inspectPlatformStopFile(
        platform,
        this.platformStateRoot,
        stopAccountId,
        explicitSlotStateRoot,
        stopScope
      )
    } catch (stopReadErr) {
      if (isStaleSync()) return this.getStatus(slotKey)
      const errMsg = stopReadErr instanceof Error ? stopReadErr.message : String(stopReadErr)
      return this.enterInterventionRequired(
        slotKey,
        'PLATFORM_STOP_READ_FAILED',
        `读取${platformDisplayName(platform)}停机保护文件失败（${errMsg}），已保持人工介入拦截状态以防误清。`,
        'risk_or_auth'
      )
    }
    if (isStaleSync()) return this.getStatus(slotKey)
    const hadSessionExpiryStop = Boolean(preSyncStopInspection?.isSessionExpiryOnly)

    // Item #558 e6457 / msg_ea2ade94aa78 + Item #816 Fix C: Defense-in-depth if stop appeared concurrently during bg sync.
    if (
      (platform === 'boss' || platform === 'zhilian') &&
      hadSessionExpiryStop &&
      options.background === true &&
      !allowBackgroundAutoRelogin
    ) {
      this.stashPendingRecoverySnapshot(slotKey, platform, directSnapshot)
      return this.getStatus(slotKey)
    }

    // Item #558 e6457 / msg_ea2ade94aa78 / msg_b0dbbfb8f51a: Freeze the 4 scope invariants BEFORE
    // touching session.json or calling whoami (slotKey, bound expectedUserId, stateRoot, stopHash)
    // AND execute Checkpoint 1 of `session-probe-risk-*.json` inspection!
    const readBoundExpectedUserId = async (): Promise<string | null> => {
      if (!slotWorkspace || platform === 'liepin') return null
      const cfgObj = await readJsonObjectOrNull(
        path.join(slotWorkspace, '招聘配置', platform, '当前配置.json')
      )
      if (!cfgObj) return null
      const accObj =
        cfgObj.account && typeof cfgObj.account === 'object' && !Array.isArray(cfgObj.account)
          ? (cfgObj.account as Record<string, unknown>)
          : null
      return pickNonEmptyString(accObj?.expectedUserId, cfgObj.accountId)
    }
    const targetSessionPath = this.getPlatformSessionPath(slotKey)
    const frozenSlotKey = slotKey
    const frozenExpectedUserId = await readBoundExpectedUserId()
    const frozenStateRoot = await normalizeRealPathOrResolve(
      platform === 'boss'
        ? path.dirname(path.resolve(expandHomeDir(targetSessionPath)))
        : this.getSlotStateDir(slotKey)
    )
    const frozenStopHash = preSyncStopInspection?.rawSha256?.toLowerCase() ?? null
    const frozenStopObservedAt = preSyncStopInspection?.observedAt ?? null
    const frozenStopDir = preSyncStopInspection
      ? await normalizeRealPathOrResolve(path.dirname(preSyncStopInspection.filePath))
      : frozenStateRoot

    if (platform === 'boss') {
      const preRisk = await inspectBossSessionProbeRiskFiles(
        [frozenStateRoot, frozenStopDir, this.getSlotStateDir(slotKey)],
        frozenStopHash
      )
      if (preRisk.riskPresent) {
        if (isStaleSync()) return this.getStatus(slotKey)
        const riskCode = preRisk.code || 'BOSS_RISK_CONFIRMATION_REQUIRED'
        const riskMsg = preRisk.unreadable
          ? '读取 BOSS 直聘风险限制证据失败，已保留暂停状态，请在官方客户端核对账号状态。'
          : '检测到 BOSS 直聘平台风险或验证限制记录，已保留暂停状态，请在官方客户端核对限制与账号状态。'
        return this.enterInterventionRequired(slotKey, riskCode, riskMsg, 'risk_or_auth', {
          lastSyncedAt: this.getStatus(slotKey).lastSyncedAt
        })
      }
    }

    // Item #540 Round 4 P0-2 Variant 4: Fail closed if reading post-clear-cooldown.json throws non-ENOENT
    const preReadErr = this.getPersistedPostClearReadErrorSync(slotKey)
    if (preReadErr) {
      this.transitionPostClearReadErrorPause(slotKey, preReadErr)
      throw createCodedError(preReadErr.code, preReadErr.message)
    }

    // Item #540: During clearing or post-clear silent cooldown, persist local cookies ONLY (0 CLI / 0 network fetch),
    // strictly preserve existing `intervention_required`, AND surface any late-arriving disk hard stop (e.g. 100715)
    // or active 401 stop so cooldown sync NEVER returns a stale unblocked `human_gui`.
    if (this.isSlotClearingInProgress(slotKey) || this.getPostClearCooldownRemainingMs(slotKey) > 0) {
      const syncedAt = await this.performOneWayBrowserSync(slotKey, directSnapshot, {
        deferNetworkTokenExchange: true,
        syncEpoch: mySyncGen,
        isCurrentEpoch: isCurrentSyncEpoch
      })
      if (isStaleSync()) return this.getStatus(slotKey)
      const postReadErr = this.getPersistedPostClearReadErrorSync(slotKey)
      if (postReadErr) {
        this.transitionPostClearReadErrorPause(slotKey, postReadErr)
        throw createCodedError(postReadErr.code, postReadErr.message)
      }
      const until = this.slotPostClearCooldownUntil.get(slotKey)
      return this.transitionCooldownSnapshotSync(
        slotKey,
        syncedAt,
        until ? new Date(until).toISOString() : null,
        preSyncStopInspection
      )
    }

    let wsReady: EnsureLiepinWorkspaceResult | null = null
    if (platform === 'liepin') {
      wsReady = await this.ensureLiepinWorkspaceReady(slotWorkspace ?? undefined, {
        autoBindIfSessionPresent: false,
        accountId: slotId,
        internalRecoveryProbe: true
      })
    } else {
      wsReady = await this.ensurePlatformWorkspaceReady(platform, slotWorkspace ?? undefined, {
        autoBindIfSessionPresent: false,
        accountId: slotId,
        internalRecoveryProbe: true
      })
    }

    if (isStaleSync()) return this.getStatus(slotKey)

    // Item #558 e6457 / msg_c523c2114bb1 / msg_7d4eee516eba: Hold per-slot verification barrier &
    // backup existing `session.json` bytes BEFORE writing candidate cookies so ANY failure, empty
    // identity, wrong account, late risk, stop change, or stale sync restores disk atomically (`disk=old`)
    // and NEVER pollutes `this.lastSnapshots` or exposes unverified credentials to AI tasks!
    let preSessionBackup: { exists: boolean; bytes: Buffer | null; mode: number } = {
      exists: false,
      bytes: null,
      mode: 0o600
    }
    try {
      const st = await fs.lstat(targetSessionPath)
      if (!st.isSymbolicLink() && st.isFile()) {
        preSessionBackup = {
          exists: true,
          bytes: await fs.readFile(targetSessionPath),
          mode: st.mode & 0o777
        }
      }
    } catch {
      preSessionBackup = { exists: false, bytes: null, mode: 0o600 }
    }
    let candidateSessionSha256: string | null = null
    let committedVerifiedSync = false
    const restoreCandidateSessionIfUncommitted = async (): Promise<void> => {
      if (committedVerifiedSync || !candidateSessionSha256) return
      try {
        const curStat = await fs.lstat(targetSessionPath)
        if (curStat.isSymbolicLink() || !curStat.isFile()) return
        const curBytes = await fs.readFile(targetSessionPath)
        const curSha = createHash('sha256').update(curBytes).digest('hex')
        if (curSha !== candidateSessionSha256) {
          // A newer sync already wrote a different file; do NOT clobber newer data!
          return
        }
        if (preSessionBackup.exists && preSessionBackup.bytes) {
          const tmpRestore = `${targetSessionPath}.restore-${randomUUID().slice(0, 8)}`
          await fs.writeFile(tmpRestore, preSessionBackup.bytes, { mode: 0o600 })
          if (process.platform !== 'win32') {
            await fs.chmod(tmpRestore, preSessionBackup.mode || 0o600).catch(() => undefined)
          }
          await fs.rename(tmpRestore, targetSessionPath)
        } else {
          await fs.unlink(targetSessionPath).catch(() => undefined)
        }
      } catch {
        // Best-effort atomic restore
      }
    }

    this.slotVerificationInFlight.add(slotKey)
    try {
    const syncedAt = await this.performOneWayBrowserSync(slotKey, directSnapshot, {
      syncEpoch: mySyncGen,
      isCurrentEpoch: isCurrentSyncEpoch
    })
    try {
      const afterWriteStat = await fs.lstat(targetSessionPath)
      if (!afterWriteStat.isSymbolicLink() && afterWriteStat.isFile()) {
        candidateSessionSha256 = createHash('sha256')
          .update(await fs.readFile(targetSessionPath))
          .digest('hex')
      }
    } catch {
      candidateSessionSha256 = null
    }
    if (isStaleSync()) return this.getStatus(slotKey)
    if (!mySnapshotFingerprint) {
      mySnapshotFingerprint = await this.computeCurrentSlotSessionFingerprint(
        slotKey,
        directSnapshot ?? null
      )
      if ((this.slotSyncEpochs.get(slotKey) ?? 0) === mySyncGen) {
        this.slotSnapshotFingerprints.set(slotKey, mySnapshotFingerprint)
      }
    }
    if (isStaleSync()) return this.getStatus(slotKey)
    const afterSyncReadErr = this.getPersistedPostClearReadErrorSync(slotKey)
    if (afterSyncReadErr) {
      this.transitionPostClearReadErrorPause(slotKey, afterSyncReadErr)
      throw createCodedError(afterSyncReadErr.code, afterSyncReadErr.message)
    }
    // Item #540 Round 2 P1-6: If clearing or post-clear cooldown became active while reading browser cookies,
    // immediately route through cooldown transition (even when no protocol client is registered).
    if (this.isSlotClearingInProgress(slotKey) || this.getPostClearCooldownRemainingMs(slotKey) > 0) {
      const until = this.slotPostClearCooldownUntil.get(slotKey)
      const latestDiskStop = await inspectPlatformStopFile(
        platform,
        this.platformStateRoot,
        stopAccountId,
        explicitSlotStateRoot,
        stopScope
      ).catch(() => preSyncStopInspection)
      if (isStaleSync()) return this.getStatus(slotKey)
      return this.transitionCooldownSnapshotSync(
        slotKey,
        syncedAt,
        until ? new Date(until).toISOString() : null,
        latestDiskStop
      )
    }
    const client = this.protocolClients.get(slotKey)
    if (!client) {
      // Item #540 Round 4 P1-4: Re-check disk stops after async browserSource read so a late-arriving
      // hard risk stop (e.g. 100715) is NEVER overwritten with unblocked `human_gui`!
      const latestDiskStop = await inspectPlatformStopFile(
        platform,
        this.platformStateRoot,
        stopAccountId,
        explicitSlotStateRoot,
        stopScope
      ).catch(() => preSyncStopInspection)
      if (isStaleSync()) return this.getStatus(slotKey)
      if (latestDiskStop && !latestDiskStop.isSessionExpiryOnly) {
        const stopCode = latestDiskStop.code || latestDiskStop.signal || 'PLATFORM_STOPPED'
        const stopWarning = await this.buildEnrichedWorkspaceWarning(
          slotKey,
          stopCode,
          latestDiskStop.summary
        )
        if (isStaleSync()) return this.getStatus(slotKey)
        return this.transition(slotKey, {
          state: 'intervention_required',
          lastSyncedAt: syncedAt,
          interventionKind: 'risk_or_auth',
          interventionCode: stopCode,
          interventionReason: stopWarning.message,
          workspaceWarning: {
            ...stopWarning,
            canClearStop: true,
            isRiskHold: true
          },
          officialViewLocked: false,
          protocolAllowed: false
        })
      }
      committedVerifiedSync = true
      if (directSnapshot) {
        this.lastSnapshots.set(slotKey, directSnapshot)
      }
      return this.transition(slotKey, {
        state: 'human_gui',
        lastSyncedAt: syncedAt,
        interventionKind: null,
        interventionReason: null,
        interventionCode: null,
        workspaceWarning: null,
        officialViewLocked: false,
        protocolAllowed: false
      })
    }

    if (wsReady?.errorCode) {
      const warning = await this.buildEnrichedWorkspaceWarning(
        slotKey,
        wsReady.errorCode,
        wsReady.errorMessage || `${platformDisplayName(platform)}工作区或本地 CLI 环境待修复。`,
        wsReady.remediation
      )
      return this.transition(slotKey, {
        state: 'human_gui',
        interventionKind: null,
        interventionReason: null,
        interventionCode: null,
        workspaceWarning: warning,
        officialViewLocked: false,
        protocolAllowed: false
      })
    }

    if (platform === 'boss' && slotWorkspace) {
      await this.patchBossWorkspaceConfigBeforeWhoami(
        slotWorkspace,
        this.getPlatformSessionPath(slotKey)
      )
    }

    // Post-sync read-only doctor check: strictly whitelist-clear ONLY stale `LIEPIN_LOGIN_REQUIRED`
    if (platform === 'liepin' && client.doctor) {
      const postSyncDoctor = await client.doctor(slotWorkspace ?? undefined, {
        internalRecoveryProbe: true
      })
      const holdCheck = inspectDoctorHoldAndStop(postSyncDoctor.data)
      if (holdCheck.platformStopPresent) {
        return this.enterInterventionRequired(
          slotKey,
          holdCheck.platformStopCode || 'PLATFORM_STOPPED',
          holdCheck.platformStopMessage ||
            '检测到本地平台级停止标记（platformStop），已保持人工介入拦截状态，严禁自动解除。',
          'risk_or_auth',
          { lastSyncedAt: syncedAt, upstreamDetails: holdCheck.upstreamDetails }
        )
      }
      if (holdCheck.holdCode && isRiskBlockingHoldCode(holdCheck.holdCode)) {
        return this.enterInterventionRequired(
          slotKey,
          holdCheck.holdCode,
          holdCheck.holdMessage ||
            `猎聘账号存在风控暂停记录（${holdCheck.holdCode}），已保持人工介入拦截状态，严禁自动解除。`,
          'risk_or_auth',
          { lastSyncedAt: syncedAt, upstreamDetails: holdCheck.upstreamDetails }
        )
      }
      if (
        holdCheck.holdCode &&
        AUTO_CLEARABLE_HOLD_CODES.has(holdCheck.holdCode) &&
        client.workspaceClearHold
      ) {
        await client.workspaceClearHold(AUTO_CLEAR_LOGIN_HOLD_NOTE, slotWorkspace ?? undefined)
      } else if (holdCheck.holdCode) {
        const warning = await this.buildEnrichedWorkspaceWarning(
          slotKey,
          'ACCOUNT_ON_HOLD',
          holdCheck.holdMessage || `账号处于暂停状态（${holdCheck.holdCode}）。`
        )
        return this.transition(slotKey, {
          state: 'human_gui',
          lastSyncedAt: syncedAt,
          interventionKind: null,
          interventionReason: null,
          interventionCode: null,
          workspaceWarning: warning,
          officialViewLocked: false,
          protocolAllowed: false
        })
      }
    }

    if (
      platform === 'liepin' &&
      wsReady?.configured &&
      wsReady.accountBound === false &&
      !wsReady.expectedUserId &&
      !wsReady.companyId &&
      client.jobs &&
      client.workspaceBind
    ) {
      const bindAttempt = await this.autoBindBlankLiepinWorkspace(slotWorkspace ?? undefined, slotKey)
      if (bindAttempt.bound) {
        wsReady = { ...wsReady, accountBound: true, boundNow: true, ready: true }
      }
    }

    const activeCooldown =
      options.background === true && !this.hasInFlightWhoamiProbe(slotKey)
        ? this.getActiveTransportCooldown(slotKey)
        : null
    if (activeCooldown) {
      const warning = await this.buildEnrichedWorkspaceWarning(
        slotKey,
        activeCooldown.errorCode,
        activeCooldown.errorMessage,
        activeCooldown.remediation
      )
      return this.transition(slotKey, {
        state: 'human_gui',
        interventionKind: null,
        interventionReason: null,
        interventionCode: null,
        workspaceWarning: warning,
        aiStartedAt: null,
        officialViewLocked: false,
        protocolAllowed: false
      })
    }

    // Block instant whoami probe during post-clear risk-hold cooldown (15~30s)
    if (this.isSlotClearingInProgress(slotKey) || this.getPostClearCooldownRemainingMs(slotKey) > 0) {
      const until = this.slotPostClearCooldownUntil.get(slotKey)
      return this.transitionCooldownSnapshotSync(
        slotKey,
        syncedAt,
        until ? new Date(until).toISOString() : null,
        preSyncStopInspection
      )
    }

    // Atomic serial recovery order (P0-01 / A01 / A08 / A09):
    // 1. One-way session snapshot sync already written above.
    // 2. Run controlled internal whoami probe isolated by (slotKey, syncEpoch, probeKind)
    //    WITHOUT EVER unlinking or mutating on-disk `platform-stop.json`.
    // 3. Reject stale sync generations before EVERY commit point (binding, archive, status, recovery).
    // 4. Verify whoami ok -> strict Zhilian controlled-probe proof -> no risk escalation ->
    //    duplicate account guard -> workspace binding guard.
    // 5. Re-inspect on-disk stop file using the SAME validated `stopScope`, claim-and-archive under
    //    per-directory lock (NEVER blindly unlink by path), and emit `onPlatformRecovered`
    //    EXACTLY ONCE only after confirmed archive.
    if (isStaleSync()) return this.getStatus(slotKey)
    const syncEpoch = mySyncGen
    if (preSyncStopInspection && !preSyncStopInspection.isSessionExpiryOnly) {
      const stopCode = `${platform === '51job' ? 'JOB51' : platform.toUpperCase()}_PLATFORM_PAUSED`
      const warning = await this.buildEnrichedWorkspaceWarning(
        slotKey,
        stopCode,
        preSyncStopInspection.summary ||
          `检测到${platformDisplayName(platform)}存在安全/风控暂停记录，已保持人工介入拦截，严禁自动清除。`
      )
      if (isStaleSync()) return this.getStatus(slotKey)
      return this.transition(slotKey, {
        state: 'human_gui',
        lastSyncedAt: syncedAt,
        interventionKind: null,
        interventionReason: null,
        interventionCode: null,
        workspaceWarning: warning,
        aiStartedAt: null,
        officialViewLocked: false,
        protocolAllowed: false
      })
    }

    const coalesceWithBackgroundProbe = Boolean(options?.background && !hadSessionExpiryStop)
    const effectiveSnapshotFp =
      mySnapshotFingerprint ??
      (await this.computeCurrentSlotSessionFingerprint(slotKey, directSnapshot ?? null))
    const recoveryProbeOptions: {
      internalRecoveryProbe: boolean
      probeSessionStop?: boolean
      syncEpoch: number
      snapshotFingerprint: string
    } = {
      internalRecoveryProbe: !coalesceWithBackgroundProbe,
      syncEpoch: coalesceWithBackgroundProbe ? 0 : syncEpoch,
      snapshotFingerprint: effectiveSnapshotFp,
      ...(hadSessionExpiryStop ? { probeSessionStop: true } : {})
    }
    let whoamiRes: CliExecutionResult<LiepinWhoamiData>
    try {
      whoamiRes = await this.runCoalescedWhoamiProbe(
        slotKey,
        platform,
        client,
        recoveryProbeOptions
      )
    } catch (probeErr) {
      if (isStaleSync()) return this.getStatus(slotKey)
      if (preSyncStopInspection) {
        const errMsg = probeErr instanceof Error ? probeErr.message : String(probeErr)
        return this.enterInterventionRequired(
          slotKey,
          preSyncStopInspection.code || 'RECOVERY_PROBE_FAILED',
          `${platformDisplayName(platform)}受控恢复验活异常，已保留原停机保护记录：${errMsg}`,
          'risk_or_auth',
          { lastSyncedAt: syncedAt }
        )
      }
      throw probeErr
    }
    if (isStaleSync()) return this.getStatus(slotKey)
    if (whoamiRes.errorCode === 'POST_CLEAR_COOLDOWN_ACTIVE') {
      const untilMs = this.slotPostClearCooldownUntil.get(slotKey)
      const untilIso =
        (typeof whoamiRes.errorMeta?.cooldownUntil === 'string' &&
          whoamiRes.errorMeta.cooldownUntil) ||
        (untilMs ? new Date(untilMs).toISOString() : null)
      return this.transitionCooldownSnapshotSync(slotKey, syncedAt, untilIso)
    }
    if (!whoamiRes.ok && preSyncStopInspection) {
      const lateProbeRiskOnFail =
        platform === 'boss'
          ? await inspectBossSessionProbeRiskFiles(
              [frozenStateRoot, frozenStopDir, this.getSlotStateDir(slotKey)],
              frozenStopHash
            )
          : null
      if (lateProbeRiskOnFail?.riskPresent) {
        const riskCode = lateProbeRiskOnFail.code || 'BOSS_RISK_CONFIRMATION_REQUIRED'
        const riskMsg = lateProbeRiskOnFail.unreadable
          ? '核验期间读取 BOSS 直聘风险限制证据失败，已保留暂停状态，请在官方客户端核对账号状态。'
          : '核验期间检测到 BOSS 直聘平台风险或验证限制，已保留暂停状态，请在官方客户端核对限制与账号状态。'
        return this.enterInterventionRequired(slotKey, riskCode, riskMsg, 'risk_or_auth', {
          lastSyncedAt: this.getStatus(slotKey).lastSyncedAt
        })
      }
      const errCode = whoamiRes.errorCode || whoamiRes.signal.code || preSyncStopInspection.code || 'PLATFORM_STOPPED'
      const effectiveCode =
        errCode === 'RECOVERY_PROBE_UNSUPPORTED'
          ? 'RECOVERY_PROBE_UNSUPPORTED'
          : whoamiRes.signal.isRiskBlocked
            ? errCode
            : preSyncStopInspection.isSessionExpiryOnly &&
                /^(?:BOSS_PROBE_|BOSS_RELOGIN_REQUIRED|BOSS_SESSION_INVALID|ACCOUNT_IDENTITY_MISMATCH)/i.test(errCode)
              ? errCode
              : preSyncStopInspection.code || errCode
      const effectiveMsg =
        errCode === 'RECOVERY_PROBE_UNSUPPORTED'
          ? `${platformDisplayName(platform)}当前运行组件尚不支持在不删除停机记录的情况下核验登录状态，已保留原有保护状态；请勿重复重试，请联系管理员升级组件后再核验。`
          : effectiveCode === 'BOSS_PROBE_ALREADY_ATTEMPTED'
            ? 'BOSS直聘该组登录凭证已核验过一次仍未通过，已保留原暂停状态；请先刷新左侧「BOSS直聘」页面或重新扫码登录以获取新凭证，再点击「单向同步登录态」或告诉 @zp 核验恢复。'
            : whoamiRes.signal.isRiskBlocked
              ? whoamiRes.signal.chineseReason || preSyncStopInspection.summary
              : preSyncStopInspection.isSessionExpiryOnly
                ? sanitizeSessionExpirySummaryForHr(
                    platform,
                    whoamiRes.errorMessage || whoamiRes.signal.chineseReason || preSyncStopInspection.summary
                  )
                : whoamiRes.signal.chineseReason || preSyncStopInspection.summary
      return this.enterInterventionRequired(slotKey, effectiveCode, effectiveMsg, 'risk_or_auth', {
        lastSyncedAt: this.getStatus(slotKey).lastSyncedAt,
        upstreamDetails: sanitizeUpstreamDetails(whoamiRes.errorMeta)
      })
    }
    if (whoamiRes.signal.isRiskBlocked || whoamiRes.signal.isAuthLost) {
      return this.enterInterventionRequired(
        slotKey,
        whoamiRes.signal.code,
        whoamiRes.signal.isAuthLost && !whoamiRes.signal.isRiskBlocked
          ? sanitizeSessionExpirySummaryForHr(platform, whoamiRes.signal.chineseReason)
          : whoamiRes.signal.chineseReason,
        'risk_or_auth',
        { lastSyncedAt: this.getStatus(slotKey).lastSyncedAt, upstreamDetails: sanitizeUpstreamDetails(whoamiRes.errorMeta) }
      )
    }
    if (isProtectiveCooldownCode(whoamiRes.errorCode || whoamiRes.signal.code)) {
      const cooldownUntil = whoamiRes.errorMeta?.cooldownUntil ?? null
      return this.transition(slotKey, {
        state: 'human_gui',
        lastSyncedAt: syncedAt,
        safetyCooldownUntil: cooldownUntil,
        interventionKind: null,
        interventionReason: null,
        interventionCode: null,
        interventionDetails: null,
        workspaceWarning: {
          code: whoamiRes.errorCode || whoamiRes.signal.code,
          message: whoamiRes.signal.chineseReason,
          remediation: whoamiRes.signal.remediation,
          canClearStop: false,
          isProtectiveCooldown: true,
          cooldownUntil
        },
        aiStartedAt: null,
        officialViewLocked: false,
        protocolAllowed: false
      })
    }
    if (!whoamiRes.ok && isUnauthenticatedWhoamiFailure(whoamiRes)) {
      const priorSt = this.getStatus(slotKey)
      if (priorSt.state === 'intervention_required') {
        return priorSt
      }
      return this.transition(slotKey, {
        state: 'logged_out',
        accountName: null,
        accountId: null,
        companyName: null,
        quotaSummary: null,
        lastSyncedAt: null,
        interventionKind: null,
        interventionReason: null,
        interventionCode: null,
        workspaceWarning: null,
        officialViewLocked: false,
        protocolAllowed: false,
        sessionTurnActive: false
      })
    }
    if (whoamiRes.signal.category === 'workspace_or_config') {
      const warning = await this.buildEnrichedWorkspaceWarning(
        slotKey,
        whoamiRes.errorCode || whoamiRes.signal.code,
        whoamiRes.errorMessage || whoamiRes.signal.chineseReason,
        whoamiRes.signal.remediation
      )
      const priorSt = this.getStatus(slotKey)
      return this.transition(slotKey, {
        state: priorSt.state === 'logged_out' ? 'logged_out' : priorSt.state === 'intervention_required' ? 'intervention_required' : 'human_gui',
        interventionKind: priorSt.state === 'intervention_required' ? priorSt.interventionKind : null,
        interventionReason: priorSt.state === 'intervention_required' ? priorSt.interventionReason : null,
        interventionCode: priorSt.state === 'intervention_required' ? priorSt.interventionCode : null,
        workspaceWarning: warning,
        aiStartedAt: null,
        officialViewLocked: false,
        protocolAllowed: false
      })
    }
    if (!whoamiRes.ok) {
      const warning = await this.buildEnrichedWorkspaceWarning(
        slotKey,
        whoamiRes.errorCode || whoamiRes.signal.code || 'WHOAMI_FAILED',
        whoamiRes.errorMessage ||
          whoamiRes.signal.chineseReason ||
          `${platformDisplayName(platform)}身份核验失败，请稍后重试。`,
        whoamiRes.signal.remediation
      )
      const priorSt = this.getStatus(slotKey)
      return this.transition(slotKey, {
        state: priorSt.state === 'logged_out' ? 'logged_out' : priorSt.state === 'intervention_required' ? 'intervention_required' : 'human_gui',
        interventionKind: priorSt.state === 'intervention_required' ? priorSt.interventionKind : null,
        interventionReason: priorSt.state === 'intervention_required' ? priorSt.interventionReason : null,
        interventionCode: priorSt.state === 'intervention_required' ? priorSt.interventionCode : null,
        workspaceWarning: warning,
        aiStartedAt: null,
        officialViewLocked: false,
        protocolAllowed: false
      })
    }

    // P0-01 Track 1 (ee12009) 1:1 alignment: consume BOTH top-level upstream fields
    // (`probedSessionStop: true`, `platformStopPreserved`, `stopCategory`, `observedStopHash`,
    //  `observedRecordedAt`, `stopFileFingerprint`) AND legacy nested `probedSessionStop` object!
    const rawWhoamiData =
      whoamiRes.data && typeof whoamiRes.data === 'object' && !Array.isArray(whoamiRes.data)
        ? (whoamiRes.data as Record<string, unknown>)
        : null
    const probedSessionStopObj =
      rawWhoamiData?.probedSessionStop &&
      typeof rawWhoamiData.probedSessionStop === 'object' &&
      !Array.isArray(rawWhoamiData.probedSessionStop)
        ? (rawWhoamiData.probedSessionStop as Record<string, unknown>)
        : null
    const rawStopCategory =
      typeof rawWhoamiData?.stopCategory === 'string' && rawWhoamiData.stopCategory.trim()
        ? rawWhoamiData.stopCategory.trim().toLowerCase()
        : typeof probedSessionStopObj?.stopCategory === 'string' &&
            probedSessionStopObj.stopCategory.trim()
          ? probedSessionStopObj.stopCategory.trim().toLowerCase()
          : null
    if (rawStopCategory && rawStopCategory !== 'session_expired') {
      return this.enterInterventionRequired(
        slotKey,
        String(probedSessionStopObj?.code ?? rawWhoamiData?.code ?? 'PLATFORM_STOPPED'),
        `受控验活发现${platformDisplayName(platform)}停机分类已升级为非会话过期（${rawStopCategory}），已保持人工介入拦截。`,
        'risk_or_auth',
        { lastSyncedAt: syncedAt }
      )
    }
    const probedStopHashEarly = (() => {
      const directHash =
        typeof rawWhoamiData?.observedStopHash === 'string' &&
        rawWhoamiData.observedStopHash.trim()
          ? rawWhoamiData.observedStopHash.trim().toLowerCase()
          : null
      if (directHash) return directHash
      const fp =
        typeof rawWhoamiData?.stopFileFingerprint === 'string' &&
        rawWhoamiData.stopFileFingerprint.trim()
          ? rawWhoamiData.stopFileFingerprint.trim().toLowerCase()
          : null
      if (fp) return fp.startsWith('sha256:') ? fp.slice('sha256:'.length) : fp
      return null
    })()
    if (hadSessionExpiryStop && rawWhoamiData?.platformStopPreserved === false) {
      return this.enterInterventionRequired(
        slotKey,
        preSyncStopInspection?.code || 'RECOVERY_STOP_CHANGED',
        `受控验活期间${platformDisplayName(platform)}停机文件未能保持原样，已拒绝自动归档并保持人工介入状态。`,
        'risk_or_auth',
        { lastSyncedAt: syncedAt }
      )
    }
    // Item #558 e6457 / msg_b0dbbfb8f51a: Checkpoint 2 (immediately after consuming probe result) —
    // re-check `session-probe-risk-*.json` BEFORE touching binding or archiving!
    if (platform === 'boss') {
      const postProbeRisk = await inspectBossSessionProbeRiskFiles(
        [frozenStateRoot, frozenStopDir, this.getSlotStateDir(slotKey)],
        frozenStopHash
      )
      if (postProbeRisk.riskPresent) {
        if (isStaleSync()) return this.getStatus(slotKey)
        const riskCode = postProbeRisk.code || 'BOSS_RISK_CONFIRMATION_REQUIRED'
        const riskMsg = postProbeRisk.unreadable
          ? '核验后读取 BOSS 直聘风险限制证据失败，已保留暂停状态，请在官方客户端核对账号状态。'
          : '核验期间检测到 BOSS 直聘新风险或平台限制，已优先保留暂停状态，请在官方客户端核对账号状态。'
        return this.enterInterventionRequired(slotKey, riskCode, riskMsg, 'risk_or_auth', {
          lastSyncedAt: this.getStatus(slotKey).lastSyncedAt
        })
      }
    }

    // A01 + Item #558 e6457: For BOTH Zhilian and BOSS session-expiry recovery, ONLY accept an
    // explicit controlled-probe proof matching ALL frozen invariants (probedSessionStop,
    // platformStopPreserved, stopCategory, BOTH observedStopHash & stopFileFingerprint vs frozenStopHash,
    // observedRecordedAt, slotKey, stateRoot). Plain sync without controlled proof MUST NOT recover!
    if ((platform === 'zhilian' || platform === 'boss') && hadSessionExpiryStop && preSyncStopInspection) {
      const hasControlledFlag =
        platform === 'boss'
          ? rawWhoamiData?.probedSessionStop === true
          : rawWhoamiData?.probedSessionStop === true || Boolean(probedSessionStopObj)
      const preservedOk =
        platform === 'boss'
          ? rawWhoamiData?.platformStopPreserved === true
          : rawWhoamiData?.platformStopPreserved === true ||
            (Boolean(probedSessionStopObj) && rawWhoamiData?.platformStopPreserved !== false)
      const categoryOk = rawStopCategory === 'session_expired'
      const rawObsHash =
        typeof rawWhoamiData?.observedStopHash === 'string' && rawWhoamiData.observedStopHash.trim()
          ? rawWhoamiData.observedStopHash.trim().toLowerCase()
          : null
      const rawFpHash = (() => {
        const fp =
          typeof rawWhoamiData?.stopFileFingerprint === 'string' &&
          rawWhoamiData.stopFileFingerprint.trim()
            ? rawWhoamiData.stopFileFingerprint.trim().toLowerCase()
            : null
        return fp ? (fp.startsWith('sha256:') ? fp.slice('sha256:'.length) : fp) : null
      })()
      const expectedHash = frozenStopHash
      const hashOk =
        platform === 'boss'
          ? Boolean(
              expectedHash &&
                rawObsHash &&
                rawFpHash &&
                rawObsHash === expectedHash &&
                rawFpHash === expectedHash
            )
          : Boolean(
              expectedHash &&
                probedStopHashEarly &&
                probedStopHashEarly === expectedHash &&
                (!rawObsHash || rawObsHash === expectedHash) &&
                (!rawFpHash || rawFpHash === expectedHash)
            )
      const rawSlotKey =
        typeof rawWhoamiData?.slotKey === 'string' && rawWhoamiData.slotKey.trim()
          ? rawWhoamiData.slotKey.trim()
          : null
      const slotKeyOk = platform === 'boss' ? rawSlotKey === frozenSlotKey : !rawSlotKey || rawSlotKey === frozenSlotKey
      const rawStateRoot =
        typeof rawWhoamiData?.stateRoot === 'string' && rawWhoamiData.stateRoot.trim()
          ? rawWhoamiData.stateRoot.trim()
          : null
      const stateRootOk =
        platform === 'boss'
          ? Boolean(
              rawStateRoot &&
                (await normalizeRealPathOrResolve(rawStateRoot)) === frozenStateRoot
            )
          : true
      const rawObservedAt =
        typeof rawWhoamiData?.observedRecordedAt === 'string' &&
        rawWhoamiData.observedRecordedAt.trim()
          ? rawWhoamiData.observedRecordedAt.trim()
          : null
      const observedAtOk =
        platform === 'boss'
          ? !frozenStopObservedAt || rawObservedAt === frozenStopObservedAt
          : !rawObservedAt || !frozenStopObservedAt || rawObservedAt === frozenStopObservedAt

      if (
        !hasControlledFlag ||
        !preservedOk ||
        !categoryOk ||
        !hashOk ||
        !slotKeyOk ||
        !stateRootOk ||
        !observedAtOk
      ) {
        return this.enterInterventionRequired(
          slotKey,
          preSyncStopInspection.code || 'RECOVERY_PROBE_PROOF_MISSING',
          `${platformDisplayName(platform)}登录核验未获得完整的同槽位确认结果，已保留原有暂停状态；请确认已在官方页面完成本账号登录，完成后在对话中告诉 @zp 核验恢复，切勿反复重试。`,
          'risk_or_auth',
          { lastSyncedAt: this.getStatus(slotKey).lastSyncedAt }
        )
      }
    }

    if (isStaleSync()) return this.getStatus(slotKey)
    const authoritativeAuthCheck = validateAuthoritativeWhoamiPayload(platform, whoamiRes.data, {
      expectedUserId: frozenExpectedUserId,
      requireNonEmptyIdentity:
        platform === 'boss' || hadSessionExpiryStop || Boolean(frozenExpectedUserId)
    })
    if (!authoritativeAuthCheck.ok) {
      const failCode = authoritativeAuthCheck.reasonCode ?? 'ACCOUNT_IDENTITY_MISSING'
      const failDetail =
        authoritativeAuthCheck.detail ??
        `${platformDisplayName(platform)}身份核验未通过权威校验，已拒绝提交并保留原有状态。`
      if (authoritativeAuthCheck.isRiskBlocked) {
        return this.enterInterventionRequired(slotKey, failCode, failDetail, 'risk_or_auth', {
          lastSyncedAt: this.getStatus(slotKey).lastSyncedAt
        })
      }
      if (failCode === 'LOGIN_IDENTITY_MISMATCH') {
        throw createCodedError('LOGIN_IDENTITY_MISMATCH', failDetail)
      }
      if (hadSessionExpiryStop || this.getStatus(slotKey).state === 'intervention_required') {
        return this.enterInterventionRequired(slotKey, failCode, failDetail, 'risk_or_auth', {
          lastSyncedAt: this.getStatus(slotKey).lastSyncedAt
        })
      }
      if (this.getStatus(slotKey).state === 'logged_out') {
        return this.transition(slotKey, {
          state: 'logged_out',
          accountName: null,
          accountId: null,
          companyName: null,
          quotaSummary: null,
          lastSyncedAt: null,
          interventionKind: null,
          interventionReason: null,
          interventionCode: null,
          workspaceWarning: {
            code: failCode,
            message: failDetail
          },
          officialViewLocked: false,
          protocolAllowed: false,
          sessionTurnActive: false
        })
      }
      throw createCodedError(failCode, failDetail)
    }
    const whoamiIdentity = extractWhoamiIdentity(whoamiRes.data ?? {})

    // Item #558 e6457 / msg_c523c2114bb1: Fail closed on empty authoritative identity whenever
    // recovering a session-expiry stop OR whenever a BOSS workspace already has a bound expectedUserId!
    if (
      !whoamiIdentity.accountId &&
      ((platform === 'boss' && (hadSessionExpiryStop || Boolean(frozenExpectedUserId))) ||
        (platform === 'zhilian' && hadSessionExpiryStop))
    ) {
      return this.enterInterventionRequired(
        slotKey,
        'ACCOUNT_IDENTITY_MISSING',
        `${platformDisplayName(platform)}核验未返回有效账号身份，无法确认登录归属，已保留原有状态；请确认已完成本账号正规登录后再试。`,
        'risk_or_auth',
        { lastSyncedAt: this.getStatus(slotKey).lastSyncedAt }
      )
    }

    // A01 + Item #558 e6457: Verify authenticated identity matches BOTH stop record accountId AND
    // frozen bound workspace expectedUserId before allowing recovery!
    if ((platform === 'zhilian' || platform === 'boss') && hadSessionExpiryStop && preSyncStopInspection) {
      const stopRecordAccountId = extractStopRecordAccountId(preSyncStopInspection.raw)
      if (
        stopRecordAccountId &&
        (!whoamiIdentity.accountId || stopRecordAccountId !== whoamiIdentity.accountId)
      ) {
        return this.enterInterventionRequired(
          slotKey,
          whoamiIdentity.accountId ? 'RECOVERY_ACCOUNT_MISMATCH' : 'RECOVERY_ACCOUNT_IDENTITY_MISSING',
          whoamiIdentity.accountId
            ? `当前页面登录的${platformDisplayName(platform)}账号与本槽位原停机记录归属账号不一致，已阻止跨账号恢复并保留原保护记录。请切回原账号后再核验。`
            : `${platformDisplayName(platform)}核验未返回账号身份，无法确认是否与原账号一致，已保留原保护记录。`,
          'risk_or_auth',
          { lastSyncedAt: this.getStatus(slotKey).lastSyncedAt }
        )
      }
      if (
        frozenExpectedUserId &&
        (!whoamiIdentity.accountId || frozenExpectedUserId !== whoamiIdentity.accountId)
      ) {
        throw createCodedError(
          'LOGIN_IDENTITY_MISMATCH',
          `${platformDisplayName(platform)}当前页面登录账号与本槽位绑定账号不一致，已拒绝覆盖本地登录态并保留原有暂停记录；请在浏览器切回原账号后再核验。`
        )
      }
      const rawObservedRecordedAt =
        typeof rawWhoamiData?.observedRecordedAt === 'string' &&
        rawWhoamiData.observedRecordedAt.trim()
          ? rawWhoamiData.observedRecordedAt.trim()
          : null
      if (
        rawObservedRecordedAt &&
        preSyncStopInspection.observedAt &&
        rawObservedRecordedAt !== preSyncStopInspection.observedAt
      ) {
        return this.enterInterventionRequired(
          slotKey,
          'RECOVERY_STOP_CHANGED',
          `核验期间检测到${platformDisplayName(platform)}出现更新的停机保护记录，已保留最新状态并中止自动恢复。`,
          'risk_or_auth',
          { lastSyncedAt: this.getStatus(slotKey).lastSyncedAt }
        )
      }
    }

    // Product polish #1: Duplicate real-account guard (DUPLICATE_PLATFORM_ACCOUNT).
    // Prevent logging the same real platform account into two slots simultaneously (avoids mutual kick-out & serial-lock bypass).
    if (whoamiIdentity.accountId) {
      for (const [otherKey, otherStatus] of this.statuses.entries()) {
        if (otherKey === slotKey) continue
        if (otherStatus.platform !== platform) continue
        if (otherStatus.state === 'logged_out') continue
        if (otherStatus.accountId && otherStatus.accountId === whoamiIdentity.accountId) {
          if (isStaleSync()) return this.getStatus(slotKey)
          const otherDisplay =
            otherStatus.accountName || otherStatus.accountLabel || otherStatus.slotId || otherKey
          const dupMsg = `该${platformDisplayName(platform)}真实账号已在「${otherDisplay}」槽位登录，同一真实账号不能在两个槽位同时在线（避免互踢或破坏单号防风控串行锁）。请直接切换到「${otherDisplay}」使用，或在此槽位扫码登录其他账号。`
          this.transition(slotKey, {
            state: 'logged_out',
            accountName: null,
            accountId: null,
            companyName: null,
            quotaSummary: null,
            lastSyncedAt: null,
            interventionKind: null,
            interventionReason: null,
            interventionCode: null,
            workspaceWarning: {
              code: 'DUPLICATE_PLATFORM_ACCOUNT',
              message: dupMsg,
              remediation: `请切换到已在线的「${otherDisplay}」继续使用，或在当前页退出后扫码登录另一个${platformDisplayName(platform)}账号。`
            },
            aiStartedAt: null,
            officialViewLocked: false,
            protocolAllowed: false,
            sessionTurnActive: false
          })
          throw createCodedError('DUPLICATE_PLATFORM_ACCOUNT', dupMsg)
        }
      }
    }

    // Pre-bind risk/stop/scope guard (Item #558): NEVER run autoBindBossWorkspaceAfterWhoami or issue
    // a coexistence receipt if ANY risk probe file, active non-session-expiry stop, or binding drift exists!
    if (isStaleSync()) return this.getStatus(slotKey)
    const currentExpectedPreBind = await readBoundExpectedUserId()
    const currentStateRootPreBind = await normalizeRealPathOrResolve(
      platform === 'boss'
        ? path.dirname(path.resolve(expandHomeDir(this.getPlatformSessionPath(slotKey))))
        : this.getSlotStateDir(slotKey)
    )
    if (
      (frozenExpectedUserId && currentExpectedPreBind !== frozenExpectedUserId) ||
      currentStateRootPreBind !== frozenStateRoot
    ) {
      return this.enterInterventionRequired(
        slotKey,
        'BINDING_CHANGED_DURING_SYNC',
        `核验提交前检测到${platformDisplayName(platform)}账号绑定或状态目录发生变化，已中止本次同步并保留原有状态。`,
        'risk_or_auth',
        { lastSyncedAt: this.getStatus(slotKey).lastSyncedAt }
      )
    }
    if (platform === 'boss') {
      const preBindRisk = await inspectBossSessionProbeRiskFiles(
        [frozenStateRoot, frozenStopDir, this.getSlotStateDir(slotKey)],
        frozenStopHash
      )
      if (preBindRisk.riskPresent) {
        if (isStaleSync()) return this.getStatus(slotKey)
        const riskCode = preBindRisk.code || 'BOSS_RISK_CONFIRMATION_REQUIRED'
        const riskMsg = preBindRisk.unreadable
          ? '同步前读取 BOSS 直聘风险限制证据失败，已保留暂停状态并拒绝授予新凭证。'
          : '同步前检测到 BOSS 直聘新增风险限制，已优先保留暂停状态并拒绝授予新凭证。'
        return this.enterInterventionRequired(slotKey, riskCode, riskMsg, 'risk_or_auth', {
          lastSyncedAt: this.getStatus(slotKey).lastSyncedAt
        })
      }
      if (!hadSessionExpiryStop) {
        const preBindStop = await inspectPlatformStopFile(
          'boss',
          this.platformStateRoot,
          stopAccountId,
          explicitSlotStateRoot,
          stopScope
        ).catch(() => ({ isSessionExpiryOnly: false, code: 'PLATFORM_STOP_READ_FAILED', summary: '读取 BOSS 停机保护文件失败，保守暂停。' } as PlatformStopInspection))
        if (preBindStop) {
          const stopCode = preBindStop.code || 'BOSS_PLATFORM_PAUSED'
          return this.enterInterventionRequired(
            slotKey,
            stopCode,
            preBindStop.summary || '检测到 BOSS 直聘停机保护记录，已保留暂停状态并拒绝授予新凭证。',
            'risk_or_auth',
            { lastSyncedAt: this.getStatus(slotKey).lastSyncedAt }
          )
        }
      }
    }

    // Auto-bind blank workspace & strictly block cross-account mismatch for BOSS / Zhilian / 51job
    let bossCoexistenceWarning: ChannelWorkspaceWarning | null = null
    let postBindLedgerWarning: ChannelWorkspaceWarning | null = null
    if (slotWorkspace && platform !== 'liepin') {
      if (isStaleSync()) return this.getStatus(slotKey)
      try {
        if (platform === 'boss') {
          const bindRes = await this.autoBindBossWorkspaceAfterWhoami(
            slotWorkspace,
            whoamiIdentity,
            client,
            this.getPlatformSessionPath(slotKey),
            slotKey
          )
          bossCoexistenceWarning = bindRes.coexistenceWarning
          postBindLedgerWarning = bindRes.ledgerWarning
        } else if (platform === 'zhilian') {
          const zlBindRes = await this.autoBindZhilianWorkspaceAfterWhoami(
            slotWorkspace,
            this.getPlatformSessionPath(slotKey),
            whoamiIdentity,
            client,
            { skipLedgerMigrate: wsReady?.ledgerMigrated === true }
          )
          postBindLedgerWarning = zlBindRes.ledgerWarning
        } else if (platform === '51job') {
          await this.autoBind51jobWorkspaceAfterWhoami(
            slotWorkspace,
            whoamiIdentity,
            client,
            this.getPlatformSessionPath(slotKey)
          )
        }
        if (isStaleSync()) return this.getStatus(slotKey)
        if (wsReady) {
          wsReady = { ...wsReady, accountBound: true, ready: true }
        }
      } catch (bindErr) {
        if (isStaleSync()) return this.getStatus(slotKey)
        const errObj = bindErr as Error & { code?: string }
        const code = errObj.code || 'WORKSPACE_AUTO_BIND_FAILED'
        const message = errObj.message || `${platformDisplayName(platform)}工作区账号绑定校验失败。`
        const warning: ChannelWorkspaceWarning = {
          code,
          message,
          remediation:
            code === 'LOGIN_IDENTITY_MISMATCH'
              ? `请在内置浏览器中切换回工作区原绑定${platformDisplayName(platform)}账号后重新同步，或更换独立工作区目录。`
              : `请检查 ${slotWorkspace}/招聘配置/${platform}/当前配置.json 与本地 CLI 环境后重试。`
        }
        this.transition(slotKey, {
          state:
            code === 'LOGIN_IDENTITY_MISMATCH' && !hadSessionExpiryStop
              ? 'logged_out'
              : hadSessionExpiryStop
                ? 'intervention_required'
                : 'human_gui',
          ...(hadSessionExpiryStop
            ? {
                interventionKind: 'risk_or_auth' as const,
                interventionCode: code,
                interventionReason: message
              }
            : {
                accountName: null,
                accountId: null,
                companyName: null,
                quotaSummary: null,
                lastSyncedAt: null,
                interventionKind: null,
                interventionReason: null,
                interventionCode: null
              }),
          workspaceWarning: warning,
          aiStartedAt: null,
          officialViewLocked: false,
          protocolAllowed: false,
          sessionTurnActive: false
        })
        throw bindErr
      }
    }

    // A08 & A09 + Item #558 e6457: Re-verify ALL 4 frozen scope invariants + Checkpoint 3 late risk
    // BEFORE archiving `platform-stop.json` or committing verified session state!
    if (isStaleSync()) return this.getStatus(slotKey)
    const currentExpectedUserIdPreCommit = await readBoundExpectedUserId()
    const currentStateRootPreCommit = await normalizeRealPathOrResolve(
      platform === 'boss'
        ? path.dirname(path.resolve(expandHomeDir(this.getPlatformSessionPath(slotKey))))
        : this.getSlotStateDir(slotKey)
    )
    if (
      (frozenExpectedUserId && currentExpectedUserIdPreCommit !== frozenExpectedUserId) ||
      currentStateRootPreCommit !== frozenStateRoot
    ) {
      return this.enterInterventionRequired(
        slotKey,
        'BINDING_CHANGED_DURING_SYNC',
        `核验提交前检测到${platformDisplayName(platform)}账号绑定或状态目录发生变化，已中止本次恢复并保留原有暂停状态。`,
        'risk_or_auth',
        { lastSyncedAt: this.getStatus(slotKey).lastSyncedAt }
      )
    }
    if (platform === 'boss') {
      const preCommitRisk = await inspectBossSessionProbeRiskFiles(
        [frozenStateRoot, frozenStopDir, this.getSlotStateDir(slotKey)],
        frozenStopHash
      )
      if (preCommitRisk.riskPresent) {
        if (isStaleSync()) return this.getStatus(slotKey)
        const riskCode = preCommitRisk.code || 'BOSS_RISK_CONFIRMATION_REQUIRED'
        const riskMsg = preCommitRisk.unreadable
          ? '提交前读取 BOSS 直聘风险限制证据失败，已保留暂停状态并中止恢复。'
          : '核验提交前检测到 BOSS 直聘新增风险限制，已优先保留暂停状态并中止恢复。'
        return this.enterInterventionRequired(slotKey, riskCode, riskMsg, 'risk_or_auth', {
          lastSyncedAt: this.getStatus(slotKey).lastSyncedAt
        })
      }
    }
    const postBindStopScope = await this.resolveSlotStopScope(slotKey)
    const bindingChangedMidSync = Boolean(
      (stopScope.targetAccountId &&
        postBindStopScope.targetAccountId &&
        stopScope.targetAccountId !== postBindStopScope.targetAccountId) ||
        (stopScope.boundStateDir &&
          postBindStopScope.boundStateDir &&
          stopScope.boundStateDir !== postBindStopScope.boundStateDir)
    )
    if (bindingChangedMidSync) {
      return this.enterInterventionRequired(
        slotKey,
        'BINDING_CHANGED_DURING_SYNC',
        `同步期间检测到${platformDisplayName(platform)}账号绑定目录发生变化，已中止旧同步流程并保留停机状态，请重新同步确认。`,
        'risk_or_auth',
        { lastSyncedAt: syncedAt }
      )
    }
    const effectiveStopScope: PlatformStopScopeOptions = {
      boundStateDir: postBindStopScope.boundStateDir ?? stopScope.boundStateDir,
      targetAccountId:
        postBindStopScope.targetAccountId ??
        stopScope.targetAccountId ??
        whoamiIdentity.accountId ??
        null,
      disableAllBindingsScan: true
    }

    let postProbeStopInspection: PlatformStopInspection | null = null
    try {
      postProbeStopInspection = await inspectPlatformStopFile(
        platform,
        this.platformStateRoot,
        stopAccountId,
        explicitSlotStateRoot,
        effectiveStopScope
      )
    } catch (postReadErr) {
      if (isStaleSync()) return this.getStatus(slotKey)
      const errMsg = postReadErr instanceof Error ? postReadErr.message : String(postReadErr)
      return this.enterInterventionRequired(
        slotKey,
        'PLATFORM_STOP_READ_FAILED',
        `验活后复查${platformDisplayName(platform)}停机保护文件失败（${errMsg}），已保留原停机状态并禁止自动归档。`,
        'risk_or_auth',
        { lastSyncedAt: syncedAt }
      )
    }
    if (isStaleSync()) return this.getStatus(slotKey)
    if (postProbeStopInspection) {
      const fingerprintChanged = Boolean(
        !preSyncStopInspection ||
          !preSyncStopInspection.isSessionExpiryOnly ||
          !postProbeStopInspection.isSessionExpiryOnly ||
          (preSyncStopInspection.rawSha256 &&
            postProbeStopInspection.rawSha256 &&
            preSyncStopInspection.rawSha256 !== postProbeStopInspection.rawSha256) ||
          (preSyncStopInspection.fingerprint &&
            postProbeStopInspection.fingerprint &&
            preSyncStopInspection.fingerprint !== postProbeStopInspection.fingerprint)
      )
      const probedObservedAt =
        typeof rawWhoamiData?.observedRecordedAt === 'string' &&
        rawWhoamiData.observedRecordedAt.trim()
          ? rawWhoamiData.observedRecordedAt.trim()
          : typeof probedSessionStopObj?.observedAt === 'string' &&
              probedSessionStopObj.observedAt.trim()
            ? probedSessionStopObj.observedAt.trim()
            : null
      const probedStopHash = probedStopHashEarly
      const probedHashMismatch = Boolean(
        probedStopHash &&
          postProbeStopInspection.rawSha256 &&
          probedStopHash !== postProbeStopInspection.rawSha256.toLowerCase()
      )
      const probedMismatch = Boolean(
        probedHashMismatch ||
          (probedObservedAt &&
            postProbeStopInspection.observedAt &&
            probedObservedAt !== postProbeStopInspection.observedAt)
      )
      if (fingerprintChanged || probedMismatch) {
        return this.enterInterventionRequired(
          slotKey,
          postProbeStopInspection.code || postProbeStopInspection.signal || 'PLATFORM_STOPPED',
          `验活期间检测到${platformDisplayName(platform)}停机记录发生变化或风险升级，已保留最新停机证据并保持人工介入状态。`,
          'risk_or_auth',
          { lastSyncedAt: syncedAt }
        )
      }
      let archivedOk = false
      try {
        archivedOk = await this.autoArchiveSessionExpiryStopOnRelogin(slotKey, {
          expectedFingerprint: preSyncStopInspection?.fingerprint,
          expectedRawSha256: preSyncStopInspection?.rawSha256,
          stopScope: effectiveStopScope
        })
      } catch {
        archivedOk = false
      }
      if (isStaleSync()) return this.getStatus(slotKey)
      if (!archivedOk) {
        return this.enterInterventionRequired(
          slotKey,
          postProbeStopInspection.code || 'STOP_ARCHIVE_FAILED',
          `${platformDisplayName(platform)}历史停机保护记录归档失败或期间出现新停机记录，已保留当前保护状态，请确认官方页面正常后稍后在对话中告诉 @zp 重新核验。`,
          'risk_or_auth',
          { lastSyncedAt: syncedAt }
        )
      }
    }

    if (isStaleSync()) return this.getStatus(slotKey)
    const defaultLabel = `${platformDisplayName(platform)}账号`
    const resolvedAccountName =
      whoamiIdentity.accountName ??
      (whoamiIdentity.accountId ? `${defaultLabel} (${whoamiIdentity.accountId})` : defaultLabel)
    const prevStatus = this.getStatus(slotKey)
    const preservedQuota =
      prevStatus.accountId &&
      whoamiIdentity.accountId &&
      prevStatus.accountId !== whoamiIdentity.accountId
        ? null
        : prevStatus.quotaSummary

    const residualWarning =
      bossCoexistenceWarning ??
      postBindLedgerWarning ??
      (await this.inspectResidualLockOrUnresolvedWarning(slotKey))
    if (isStaleSync()) return this.getStatus(slotKey)
    committedVerifiedSync = true
    if (allowBackgroundAutoRelogin && hadSessionExpiryStop) {
      this.lastAutoReloginRecoveredAt.set(slotKey, this.now())
    }
    if (directSnapshot) {
      this.lastSnapshots.set(slotKey, directSnapshot)
    }
    this.pendingRecoveryBrowserSnapshots.delete(slotKey)
    this.hydratedDiskSessions.delete(slotKey)
    const syncedStatus = this.transition(slotKey, {
      state: 'human_gui',
      accountName: resolvedAccountName,
      accountId: whoamiIdentity.accountId,
      companyName: whoamiIdentity.companyName,
      quotaSummary: preservedQuota,
      lastSyncedAt: syncedAt,
      interventionKind: null,
      interventionReason: null,
      interventionCode: null,
      workspaceWarning: residualWarning,
      aiStartedAt: null,
      officialViewLocked: false,
      protocolAllowed: false
    })

    const recoveryIncidentId = preSyncStopInspection?.fingerprint
      ? `session_stop:${slotKey}:${preSyncStopInspection.fingerprint}`
      : `sync:${slotKey}:${mySyncGen}`
    this.lastRecoveryIncidentBySlot.set(slotKey, {
      incidentId: recoveryIncidentId,
      syncedAt: syncedAt ?? new Date(this.now()).toISOString()
    })
    this.onPlatformRecovered?.({
      platform,
      accountId: slotId,
      slotKey,
      scope: 'session_stop',
      incidentId: recoveryIncidentId
    })

    if (wsReady?.accountBound !== false && !this.isSlotActivelyLockedOrExecuting(slotKey)) {
      void client
        .quota()
        .then((quotaRes) => {
          if (isStaleSync()) return
          const latest = this.getStatus(slotKey)
          if (isChannelLockedStatus(latest) || this.isSlotActivelyLockedOrExecuting(slotKey)) return
          if (latest.lastSyncedAt !== syncedAt) return
          if (quotaRes.ok) {
            this.lastQuotaFetchedAt.set(slotKey, this.now())
          }
          const summary = buildQuotaSummary(quotaRes)
          if (!summary) return
          this.transition(slotKey, { quotaSummary: summary })
        })
        .catch(() => {
          // Non-fatal background quota refresh
        })
    }

    return syncedStatus
    } finally {
      await restoreCandidateSessionIfUncommitted()
      this.slotVerificationInFlight.delete(slotKey)
    }
    } finally {
      if (isManualSync) {
        const nextCount = Math.max(0, (this.slotManualSyncInFlight.get(slotKey) ?? 1) - 1)
        if (nextCount === 0) this.slotManualSyncInFlight.delete(slotKey)
        else this.slotManualSyncInFlight.set(slotKey, nextCount)
      }
    }
  }

  /**
   * Transitions a specific `(platform, accountId)` slot from `human_gui` to `ai_running`:
   * Locks ONLY this slot's `<webview>` — never locks other accounts on the same platform!
   */
  async enterAiMode(
    target: ChannelTarget,
    options: {
      lockMode?: Extract<ChannelLockMode, 'auto_turn' | 'manual_ai'>
      activeToolName?: string | null
      activeActionLabel?: string | null
      accountId?: string
    } = {}
  ): Promise<ChannelSessionStatus> {
    const { platform, slotId, slotKey } = this.resolveSlotTarget(target, options.accountId)
    this.assertPlatformEnabled(platform)
    const slotWorkspace = this.getSlotWorkspaceDir(slotKey)
    const current = this.getStatus(slotKey)
    const requestedLockMode: Extract<ChannelLockMode, 'auto_turn' | 'manual_ai'> =
      options.lockMode ?? 'manual_ai'
    const label = platformDisplayName(platform)
    const actionLabel =
      options.activeActionLabel ??
      (requestedLockMode === 'manual_ai'
        ? `HR 已交由 AI 托管（${label}页已锁定，防人机并发）`
        : `AI 正在执行${label}寻聘任务…`)

    if (current.state === 'logged_out') {
      const err = new Error(
        `CHANNEL_NOT_LOGGED_IN: 请先在「招聘渠道」${label}页扫码登录并完成单向同步后再运行 AI 工具。`
      ) as Error & { code?: string }
      err.code = 'CHANNEL_NOT_LOGGED_IN'
      throw err
    }
    if (current.state === 'ai_running') {
      const nextLockMode: ChannelLockMode =
        requestedLockMode === 'manual_ai'
          ? 'manual_ai'
          : (current.lockMode ?? requestedLockMode)
      if (
        nextLockMode !== current.lockMode ||
        (options.activeToolName !== undefined && options.activeToolName !== current.activeToolName) ||
        (options.activeActionLabel !== undefined &&
          options.activeActionLabel !== current.activeActionLabel)
      ) {
        return this.transition(slotKey, {
          lockMode: nextLockMode,
          ...(options.activeToolName !== undefined
            ? { activeToolName: options.activeToolName }
            : {}),
          ...(options.activeActionLabel !== undefined
            ? { activeActionLabel: options.activeActionLabel }
            : {})
        })
      }
      return current
    }
    if (
      current.state === 'syncing_to_ai' ||
      current.state === 'pausing_ai' ||
      this.slotVerificationInFlight.has(slotKey)
    ) {
      const err = new Error(`CHANNEL_TRANSITION_BUSY: 当前处于 ${current.state}`) as Error & {
        code?: string
      }
      err.code = 'CHANNEL_TRANSITION_BUSY'
      throw err
    }

    this.assertPostClearCooldownElapsed(slotKey)

    // Item #558 Section 5: NEVER let `enterAiMode` bypass an active unarchived disk stop or BOSS
    // `session-probe-risk-*.json` record (e.g. direct `resume_after_intervention` without a valid controlled probe)!
    const { accountId: enterStopAcc, explicitSlotStateRoot: enterStopRoot } =
      this.getSlotStopOptions(slotKey)
    const enterStopScope = await this.resolveSlotStopScope(slotKey)
    const enterDiskStop = await inspectPlatformStopFile(
      platform,
      this.platformStateRoot,
      enterStopAcc,
      enterStopRoot,
      enterStopScope
    ).catch((err) => {
      throw createCodedError(
        'PLATFORM_STOP_READ_FAILED',
        `读取${label}停机保护文件失败（${err instanceof Error ? err.message : String(err)}），已拒绝切入 AI 模式。`
      )
    })
    if (platform === 'boss') {
      const bossEnterSessionPath = this.getPlatformSessionPath(slotKey)
      const bossEnterStateDir = path.dirname(path.resolve(expandHomeDir(bossEnterSessionPath)))
      const enterRisk = await inspectBossSessionProbeRiskFiles(
        [bossEnterStateDir, this.getSlotStateDir(slotKey), enterDiskStop ? path.dirname(enterDiskStop.filePath) : null],
        enterDiskStop?.rawSha256 ?? null
      )
      if (enterRisk.riskPresent) {
        return this.enterInterventionRequired(
          slotKey,
          enterRisk.code || 'BOSS_RISK_CONFIRMATION_REQUIRED',
          '检测到 BOSS 直聘平台风险或验证限制记录，已保留暂停状态，禁止切入 AI 模式。',
          'risk_or_auth'
        )
      }
    }
    if (enterDiskStop) {
      const stopCode = enterDiskStop.isSessionExpiryOnly
        ? platform === 'boss'
          ? 'BOSS_SESSION_INVALID'
          : platform === 'zhilian'
            ? 'ZHILIAN_SESSION_INVALID'
            : enterDiskStop.code || 'SESSION_EXPIRED'
        : enterDiskStop.code || enterDiskStop.signal || 'PLATFORM_STOPPED'
      return this.enterInterventionRequired(
        slotKey,
        stopCode,
        enterDiskStop.isSessionExpiryOnly
          ? sanitizeSessionExpirySummaryForHr(platform, enterDiskStop.summary)
          : enterDiskStop.summary,
        'risk_or_auth'
      )
    }

    // Item #558 Section 5: Check BOSS coexistence receipt BEFORE entering ai_running so a mismatched
    // `chat-coexistence-verification.json` NEVER silently enters `ai_running`!
    if (platform === 'boss') {
      const bossSessionPathForEnter = this.getPlatformSessionPath(slotKey)
      const bossStateRootForEnter = path.dirname(path.resolve(expandHomeDir(bossSessionPathForEnter)))
      let enterExpectedUserId: string | null = null
      if (slotWorkspace) {
        const bossCfg = await readJsonObjectOrNull(
          path.join(slotWorkspace, '招聘配置', 'boss', '当前配置.json')
        )
        const accObj =
          bossCfg?.account && typeof bossCfg.account === 'object' && !Array.isArray(bossCfg.account)
            ? (bossCfg.account as Record<string, unknown>)
            : null
        enterExpectedUserId = pickNonEmptyString(accObj?.expectedUserId)
      }
      const existingCoexCheck = await inspectExistingBossCoexistenceReceiptForSlot({
        stateRoot: bossStateRootForEnter,
        slotKey,
        expectedUserId: enterExpectedUserId || current.accountId || null
      })
      if (!existingCoexCheck.ok) {
        const msg =
          existingCoexCheck.detail ??
          'BOSS 槽位共存收据与当前绑定不匹配，已原样保留旧凭证并阻断切入 AI 托管，请走正规复验流程重新核验。'
        this.transition(slotKey, {
          state: 'human_gui',
          officialViewLocked: false,
          protocolAllowed: false,
          lockMode: 'idle',
          workspaceWarning: {
            code: 'BOSS_SLOT_COEXISTENCE_MISMATCH',
            message: msg
          }
        })
        throw createCodedError('BOSS_SLOT_COEXISTENCE_MISMATCH', msg)
      }
    }

    const wasUnlockedHuman = !isChannelLockedStatus(current)
    const handoverUntilIso = wasUnlockedHuman ? this.armHandoverCooldown(slotKey) : null

    this.transition(slotKey, {
      state: 'syncing_to_ai',
      officialViewLocked: true,
      protocolAllowed: false,
      lockMode: requestedLockMode,
      activeToolName: options.activeToolName ?? null,
      activeActionLabel: actionLabel,
      aiStartedAt: current.aiStartedAt ?? new Date().toISOString(),
      handoverCooldownUntil: handoverUntilIso,
      interventionKind: null,
      interventionReason: null,
      interventionCode: null,
      interventionDetails: null,
      workspaceWarning: null
    })

    // Ensure any lingering Electron partition connections are severed before cookie handover drains
    await this.disconnectPartitionWebview(slotKey).catch(() => undefined)

    let wsReady: EnsureLiepinWorkspaceResult | null = null
    let syncedAt: string | null
    try {
      if (platform === 'liepin') {
        wsReady = await this.ensureLiepinWorkspaceReady(slotWorkspace ?? undefined, {
          autoBindIfSessionPresent: false,
          accountId: slotId
        })
      } else {
        wsReady = await this.ensurePlatformWorkspaceReady(platform, slotWorkspace ?? undefined, {
          autoBindIfSessionPresent: false,
          accountId: slotId
        })
      }
      syncedAt = await this.performOneWayBrowserSync(slotKey)
    } catch (err) {
      const code = (err as { code?: string }).code ?? `${platform.toUpperCase()}_SYNC_FAILED`
      if (COOKIES_INCOMPLETE_CODES.has(code)) {
        this.transition(slotKey, {
          state: 'logged_out',
          accountName: null,
          accountId: null,
          companyName: null,
          quotaSummary: null,
          aiStartedAt: null,
          activeToolName: null,
          activeActionLabel: null,
          lockMode: 'idle',
          officialViewLocked: false,
          protocolAllowed: false
        })
      } else {
        this.transition(slotKey, {
          state: 'human_gui',
          aiStartedAt: null,
          activeToolName: null,
          activeActionLabel: null,
          lockMode: 'idle',
          officialViewLocked: false,
          protocolAllowed: false
        })
      }
      throw err
    }

    if (wsReady?.errorCode) {
      const warning: ChannelWorkspaceWarning = {
        code: wsReady.errorCode,
        message: wsReady.errorMessage || `${platformDisplayName(platform)}工作区或本地 CLI 环境待修复。`,
        remediation: wsReady.remediation
      }
      this.transition(slotKey, {
        state: 'human_gui',
        aiStartedAt: null,
        activeToolName: null,
        activeActionLabel: null,
        lockMode: 'idle',
        workspaceWarning: warning,
        officialViewLocked: false,
        protocolAllowed: false
      })
      const err = new Error(`${warning.code}: ${warning.message}`) as Error & { code?: string }
      err.code = warning.code
      throw err
    }

    if (platform === 'boss' && slotWorkspace) {
      await this.patchBossWorkspaceConfigBeforeWhoami(
        slotWorkspace,
        this.getPlatformSessionPath(slotKey)
      )
    }

    const client = this.protocolClients.get(slotKey)
    if (
      platform === 'liepin' &&
      wsReady?.configured &&
      wsReady.accountBound === false &&
      !wsReady.expectedUserId &&
      !wsReady.companyId &&
      client?.jobs &&
      client?.workspaceBind
    ) {
      const bindAttempt = await this.autoBindBlankLiepinWorkspace(slotWorkspace ?? undefined, slotKey)
      if (bindAttempt.bound) {
        wsReady = { ...wsReady, accountBound: true, boundNow: true, ready: true }
      }
    }

    // Enforce 5~10s silent handover cooldown after human_gui -> ai_running & cookie export
    // so Electron WebView XHR/WS fully drains before Node CLI sends the first packet.
    await this.waitForHandoverCooldown(slotKey)

    if (platform === 'zhilian') {
      await this.autoHealZhilianFalseAlarmStopsForSlot(slotKey).catch(() => false)
    }

    if (client) {
      const whoamiRes = await client.whoami()
      if (whoamiRes.signal.isRiskBlocked || whoamiRes.signal.isAuthLost) {
        return this.enterInterventionRequired(
          slotKey,
          whoamiRes.signal.code,
          whoamiRes.signal.chineseReason,
          'risk_or_auth',
          { upstreamDetails: sanitizeUpstreamDetails(whoamiRes.errorMeta) }
        )
      }
      if (!whoamiRes.ok && isUnauthenticatedWhoamiFailure(whoamiRes)) {
        return this.transition(slotKey, {
          state: 'logged_out',
          accountName: null,
          accountId: null,
          companyName: null,
          quotaSummary: null,
          lastSyncedAt: null,
          aiStartedAt: null,
          activeToolName: null,
          activeActionLabel: null,
          lockMode: 'idle',
          interventionKind: null,
          interventionReason: null,
          interventionCode: null,
          workspaceWarning: null,
          officialViewLocked: false,
          protocolAllowed: false,
          sessionTurnActive: false
        })
      }
      if (whoamiRes.signal.category === 'workspace_or_config') {
        const warning: ChannelWorkspaceWarning = {
          code: whoamiRes.errorCode || whoamiRes.signal.code,
          message: whoamiRes.errorMessage || whoamiRes.signal.chineseReason,
          remediation: whoamiRes.signal.remediation
        }
        const priorMode = this.getStatus(slotKey)
        this.transition(slotKey, {
          state: priorMode.state === 'logged_out' ? 'logged_out' : 'human_gui',
          workspaceWarning: warning,
          officialViewLocked: false,
          protocolAllowed: false
        })
        const err = new Error(`${warning.code}: ${warning.message}`) as Error & { code?: string }
        err.code = warning.code
        throw err
      }
      if (!whoamiRes.ok) {
        if (
          isPersistentWhoamiTransportFailure(whoamiRes) ||
          isTransportErrorCodeOrMeta(whoamiRes.errorCode || whoamiRes.signal.code, whoamiRes.errorMeta)
        ) {
          this.recordWhoamiTransportFailure(slotKey, platform, whoamiRes)
        }
        const warning = await this.buildEnrichedWorkspaceWarning(
          slotKey,
          whoamiRes.errorCode || whoamiRes.signal.code || 'WHOAMI_FAILED',
          whoamiRes.errorMessage ||
            whoamiRes.signal.chineseReason ||
            `${platformDisplayName(platform)}身份核验失败，请稍后重试。`,
          whoamiRes.signal.remediation
        )
        const priorMode = this.getStatus(slotKey)
        this.transition(slotKey, {
          state: priorMode.state === 'logged_out' ? 'logged_out' : 'human_gui',
          aiStartedAt: null,
          activeToolName: null,
          activeActionLabel: null,
          lockMode: 'idle',
          interventionKind: null,
          interventionReason: null,
          interventionCode: null,
          workspaceWarning: warning,
          officialViewLocked: false,
          protocolAllowed: false
        })
        throw createCodedError(warning.code, warning.message)
      }
      const enterAiAuthCheck = validateAuthoritativeWhoamiPayload(platform, whoamiRes.data, {
        requireNonEmptyIdentity: platform === 'boss'
      })
      if (!enterAiAuthCheck.ok) {
        const code = enterAiAuthCheck.reasonCode ?? 'ACCOUNT_IDENTITY_MISSING'
        const detail =
          enterAiAuthCheck.detail ??
          `${platformDisplayName(platform)}身份核验未通过权威校验，已拒绝切入 AI 托管。`
        this.enterInterventionRequired(slotKey, code, detail, 'risk_or_auth', {
          lastSyncedAt: this.getStatus(slotKey).lastSyncedAt
        })
        throw createCodedError(code, detail)
      }
      this.lastWhoamiTransportFailureAt.delete(slotKey)
      this.recordFreshWhoamiResult(slotKey, whoamiRes)

      const whoamiIdentity = extractWhoamiIdentity(whoamiRes.data ?? {})

      // Item #558 Section 5: Reject empty identity or wrong account in enterAiMode BEFORE transitioning
      // to `ai_running`!
      if (platform === 'boss' && slotWorkspace) {
        const bossCfgAfter = await readJsonObjectOrNull(
          path.join(slotWorkspace, '招聘配置', 'boss', '当前配置.json')
        )
        const accObjAfter =
          bossCfgAfter?.account &&
          typeof bossCfgAfter.account === 'object' &&
          !Array.isArray(bossCfgAfter.account)
            ? (bossCfgAfter.account as Record<string, unknown>)
            : null
        const boundBossExpected = pickNonEmptyString(accObjAfter?.expectedUserId)
        if (!whoamiIdentity.accountId && boundBossExpected) {
          this.transition(slotKey, {
            state: 'intervention_required',
            aiStartedAt: null,
            activeToolName: null,
            activeActionLabel: null,
            lockMode: 'idle',
            interventionKind: 'risk_or_auth',
            interventionCode: 'ACCOUNT_IDENTITY_MISSING',
            interventionReason:
              'BOSS直聘身份核验未返回有效账号身份，已拒绝切入 AI 托管；请确认本账号登录状态后重试。',
            officialViewLocked: false,
            protocolAllowed: false
          })
          throw createCodedError(
            'ACCOUNT_IDENTITY_MISSING',
            'BOSS直聘身份核验未返回有效账号身份，已拒绝切入 AI 托管。'
          )
        }
        if (boundBossExpected && whoamiIdentity.accountId && whoamiIdentity.accountId !== boundBossExpected) {
          this.transition(slotKey, {
            state: 'logged_out',
            accountName: null,
            accountId: null,
            companyName: null,
            quotaSummary: null,
            lastSyncedAt: null,
            aiStartedAt: null,
            activeToolName: null,
            activeActionLabel: null,
            lockMode: 'idle',
            workspaceWarning: {
              code: 'LOGIN_IDENTITY_MISMATCH',
              message:
                'BOSS直聘登录账号与当前槽位绑定账号不一致，已拒绝切入 AI 托管，请切回原账号后重新同步。'
            },
            officialViewLocked: false,
            protocolAllowed: false
          })
          throw createCodedError(
            'LOGIN_IDENTITY_MISMATCH',
            'BOSS直聘登录账号与当前槽位绑定账号不一致，已拒绝切入 AI 托管。'
          )
        }
        const postCoexCheck = await inspectExistingBossCoexistenceReceiptForSlot({
          stateRoot: path.dirname(path.resolve(expandHomeDir(this.getPlatformSessionPath(slotKey)))),
          slotKey,
          expectedUserId: whoamiIdentity.accountId ?? boundBossExpected
        })
        if (!postCoexCheck.ok) {
          const msg =
            postCoexCheck.detail ??
            'BOSS 槽位共存收据与当前绑定不匹配，已原样保留旧凭证并阻断切入 AI 托管。'
          this.transition(slotKey, {
            state: 'human_gui',
            aiStartedAt: null,
            activeToolName: null,
            activeActionLabel: null,
            lockMode: 'idle',
            workspaceWarning: {
              code: 'BOSS_SLOT_COEXISTENCE_MISMATCH',
              message: msg
            },
            officialViewLocked: false,
            protocolAllowed: false
          })
          throw createCodedError('BOSS_SLOT_COEXISTENCE_MISMATCH', msg)
        }
      }

    // Product polish #1: Duplicate real-account guard (DUPLICATE_PLATFORM_ACCOUNT).
    // Prevent logging the same real platform account into two slots simultaneously (avoids mutual kick-out & serial-lock bypass).
    if (whoamiIdentity.accountId) {
      for (const [otherKey, otherStatus] of this.statuses.entries()) {
        if (otherKey === slotKey) continue
        if (otherStatus.platform !== platform) continue
        if (otherStatus.state === 'logged_out') continue
        if (otherStatus.accountId && otherStatus.accountId === whoamiIdentity.accountId) {
          const otherDisplay =
            otherStatus.accountName || otherStatus.accountLabel || otherStatus.slotId || otherKey
          const dupMsg = `该${platformDisplayName(platform)}真实账号已在「${otherDisplay}」槽位登录，同一真实账号不能在两个槽位同时在线（避免互踢或破坏单号防风控串行锁）。请直接切换到「${otherDisplay}」使用，或在此槽位扫码登录其他账号。`
          this.transition(slotKey, {
            state: 'logged_out',
            accountName: null,
            accountId: null,
            companyName: null,
            quotaSummary: null,
            lastSyncedAt: null,
            interventionKind: null,
            interventionReason: null,
            interventionCode: null,
            workspaceWarning: {
              code: 'DUPLICATE_PLATFORM_ACCOUNT',
              message: dupMsg,
              remediation: `请切换到已在线的「${otherDisplay}」继续使用，或在当前页退出后扫码登录另一个${platformDisplayName(platform)}账号。`
            },
            aiStartedAt: null,
            officialViewLocked: false,
            protocolAllowed: false,
            sessionTurnActive: false
          })
          throw createCodedError('DUPLICATE_PLATFORM_ACCOUNT', dupMsg)
        }
      }
    }
      const lastQuotaAt = this.lastQuotaFetchedAt.get(slotKey)
      const quotaIsStale =
        !current.quotaSummary ||
        lastQuotaAt === undefined ||
        this.now() - lastQuotaAt >= DEFAULT_QUOTA_STALE_TTL_MS

      const nextStatus = this.transition(slotKey, {
        state: 'ai_running',
        accountName: whoamiIdentity.accountName ?? current.accountName ?? `${label}账号`,
        accountId: whoamiIdentity.accountId ?? current.accountId,
        companyName: whoamiIdentity.companyName ?? current.companyName,
        quotaSummary: current.quotaSummary,
        lastSyncedAt: syncedAt,
        aiStartedAt: new Date().toISOString(),
        activeToolName: options.activeToolName ?? null,
        activeActionLabel: actionLabel,
        lockMode: requestedLockMode,
        interventionKind: null,
        interventionReason: null,
        interventionCode: null,
        workspaceWarning: null,
        officialViewLocked: true,
        protocolAllowed: true
      })

      // Item #306: Never block enterAiMode on synchronous quota() (saves ~22.5s on BOSS).
      // Only refresh quota lazily in background when stale (>30m) and no CLI mutex is held.
      if (wsReady?.accountBound !== false && quotaIsStale && client.quota) {
        const expectedSync = syncedAt
        void Promise.resolve().then(async () => {
          if ((this.platformMutexCounts.get(slotKey) ?? 0) > 0) return
          const latest = this.getStatus(slotKey)
          if (latest.lastSyncedAt !== expectedSync) return
          if (latest.state !== 'ai_running' || latest.interventionKind) return
          const quotaRes = await client.quota().catch(() => null)
          if (!quotaRes) return
          if (quotaRes.ok) {
            this.lastQuotaFetchedAt.set(slotKey, this.now())
          }
          const summary = buildQuotaSummary(quotaRes)
          if (!summary) return
          const after = this.getStatus(slotKey)
          if (after.lastSyncedAt !== expectedSync) return
          this.transition(slotKey, { quotaSummary: summary })
        })
      }

      return nextStatus
    }

    return this.transition(slotKey, {
      state: 'ai_running',
      lastSyncedAt: syncedAt,
      aiStartedAt: new Date().toISOString(),
      activeToolName: options.activeToolName ?? null,
      activeActionLabel: actionLabel,
      lockMode: requestedLockMode,
      interventionReason: null,
      interventionCode: null,
      officialViewLocked: true,
      protocolAllowed: true
    })
  }

  /**
   * 0ms synchronous, zero-network session-turn lock scoped strictly to one `(platform, accountId)` slot.
   */
  acquireSessionTurnLock(
    target: ChannelTarget,
    options: { activeActionLabel?: string; accountId?: string } = {}
  ): ChannelSessionStatus {
    const { platform, slotKey } = this.resolveSlotTarget(target, options.accountId)
    this.assertPlatformEnabled(platform)
    const current = this.getStatus(slotKey)
    if (
      current.state === 'logged_out' ||
      current.state === 'intervention_required' ||
      (current.state === 'human_gui' && current.lockMode === 'manual_human_takeover')
    ) {
      return current
    }
    if (current.state === 'ai_running') {
      if (current.sessionTurnActive) return current
      return this.transition(slotKey, {
        sessionTurnActive: true
      })
    }
    const handoverUntilIso = this.armHandoverCooldown(slotKey)
    return this.transition(slotKey, {
      state: 'ai_running',
      lockMode: 'auto_turn',
      officialViewLocked: true,
      protocolAllowed: true,
      sessionTurnActive: true,
      aiStartedAt: current.aiStartedAt ?? new Date().toISOString(),
      handoverCooldownUntil: handoverUntilIso,
      activeToolName: null,
      activeActionLabel:
        options.activeActionLabel ?? 'AI 会话运行中，已自动接管并锁定浏览器…',
      interventionKind: null,
      interventionReason: null,
      interventionCode: null,
      interventionDetails: null
    })
  }

  /**
   * Per-(platform, accountId) global FIFO async mutex (re-entrant within the same async context).
   * Guarantees concurrent calls on the SAME account are strictly serialized, while DIFFERENT accounts
   * on the same platform execute in parallel with zero lock contention.
   */
  async runWithPlatformMutex<T>(
    target: ChannelTarget,
    task: () => Promise<T>,
    meta?: { label?: string | null; sessionId?: string | null; accountId?: string }
  ): Promise<T> {
    const { platform, slotId, slotKey } = this.resolveSlotTarget(target, meta?.accountId)
    const held = this.platformMutexContext.getStore()
    if (held?.has(slotKey)) {
      return task()
    }
    const prev = this.platformMutexTails.get(slotKey) ?? Promise.resolve()
    const currentDepth = this.platformMutexCounts.get(slotKey) ?? 0
    const nextDepth = currentDepth + 1
    this.platformMutexCounts.set(slotKey, nextDepth)
    if (currentDepth > 0) {
      const queuedAt = new Date().toISOString()
      const cleanLabel = meta?.label?.trim() || null
      const cleanSessionId = meta?.sessionId?.trim() || null
      this.platformMutexQueuedWaits.set(
        slotKey,
        (this.platformMutexQueuedWaits.get(slotKey) ?? 0) + 1
      )
      this.platformMutexLastQueued.set(slotKey, { at: queuedAt, label: cleanLabel })
      const message = `[recruiting:single-lane-mutex] 检测到同账号（${platformDisplayName(platform)}/${slotKey}）同会话并发调用（队列深度=${nextDepth}${cleanLabel ? `，操作=${cleanLabel}` : ''}），已自动按 FIFO 排成单线串行执行。`
      this.onPlatformMutexQueued?.({
        platform,
        accountId: slotId,
        slotKey,
        queueDepth: nextDepth,
        label: cleanLabel,
        sessionId: cleanSessionId,
        queuedAt,
        message
      })
    }
    let releaseSelf!: () => void
    const selfDone = new Promise<void>((resolve) => {
      releaseSelf = resolve
    })
    const nextTail = prev.then(
      () => selfDone,
      () => selfDone
    )
    this.platformMutexTails.set(slotKey, nextTail)

    await prev
    const nextHeld = new Set(held ?? [])
    nextHeld.add(slotKey)
    try {
      return await this.platformMutexContext.run(nextHeld, task)
    } finally {
      const remaining = (this.platformMutexCounts.get(slotKey) ?? 1) - 1
      if (remaining <= 0) {
        this.platformMutexCounts.delete(slotKey)
      } else {
        this.platformMutexCounts.set(slotKey, remaining)
      }
      releaseSelf()
      if (this.platformMutexTails.get(slotKey) === nextTail) {
        this.platformMutexTails.delete(slotKey)
      }
    }
  }

  getPlatformMutexQueueDepth(target: ChannelTarget, accountId?: string): number {
    const { slotKey } = this.resolveSlotTarget(target, accountId)
    return this.platformMutexCounts.get(slotKey) ?? 0
  }

  getPlatformMutexDiagnostics(target: ChannelTarget, accountId?: string): PlatformMutexDiagnostics {
    const { platform, slotId, slotKey } = this.resolveSlotTarget(target, accountId)
    const last = this.platformMutexLastQueued.get(slotKey)
    return {
      platform,
      accountId: slotId,
      slotKey,
      queueDepth: this.platformMutexCounts.get(slotKey) ?? 0,
      totalQueuedWaits: this.platformMutexQueuedWaits.get(slotKey) ?? 0,
      lastQueuedAt: last?.at ?? null,
      lastQueuedLabel: last?.label ?? null
    }
  }

  /** Returns the active task/session lease currently holding this `(platform, accountId)` slot, if any. */
  getActiveTask(target: ChannelTarget, accountId?: string): PlatformActiveTaskLease | null {
    const { slotKey } = this.resolveSlotTarget(target, accountId)
    const lease = this.activeTaskByPlatform.get(slotKey)
    return lease ? { ...lease } : null
  }

  /**
   * Enforces single-active-task exclusivity per `(platform, accountId)` across sessions/tasks.
   * Re-entrant for the same `sessionId`; rejects a different session/task on the SAME account,
   * while allowing different accounts on the same platform to execute in parallel!
   */
  tryAcquirePlatformTask(
    target: ChannelTarget,
    sessionId: string,
    taskLabel?: string,
    accountId?: string
  ):
    | { acquired: true; newlyAcquired: boolean; lease: PlatformActiveTaskLease }
    | { acquired: false; holder: PlatformActiveTaskLease; reason: string } {
    const { platform, slotKey } = this.resolveSlotTarget(target, accountId)
    const cleanSession = sessionId.trim()
    const cleanLabel = taskLabel?.trim() || `${platformDisplayName(platform)}操作任务`
    const existing = this.activeTaskByPlatform.get(slotKey)
    if (!existing) {
      const lease: PlatformActiveTaskLease = {
        sessionId: cleanSession,
        taskLabel: cleanLabel,
        acquiredAt: new Date().toISOString()
      }
      this.activeTaskByPlatform.set(slotKey, lease)
      return { acquired: true, newlyAcquired: true, lease: { ...lease } }
    }
    if (existing.sessionId === cleanSession) {
      if (taskLabel?.trim() && existing.taskLabel !== cleanLabel) {
        existing.taskLabel = cleanLabel
      }
      return { acquired: true, newlyAcquired: false, lease: { ...existing } }
    }
    const label = platformDisplayName(platform)
    const liveStatus = this.getStatus(slotKey)
    const liveActionLabel =
      (typeof liveStatus.activeActionLabel === 'string' && liveStatus.activeActionLabel.trim()) ||
      existing.taskLabel
    return {
      acquired: false,
      holder: { ...existing, taskLabel: liveActionLabel },
      reason: `当前该账号正在执行另一项任务（${label} · ${liveActionLabel}），为模仿人类单线操作与防风控，同一账号严禁交错执行。请等待当前任务完成后再继续（同平台其他账号可独立并行操作）。`
    }
  }

  releasePlatformTask(target: ChannelTarget, sessionId?: string, accountId?: string): void {
    const { slotKey } = this.resolveSlotTarget(target, accountId)
    if (!sessionId) {
      this.activeTaskByPlatform.delete(slotKey)
      return
    }
    const existing = this.activeTaskByPlatform.get(slotKey)
    if (existing && existing.sessionId === sessionId.trim()) {
      this.activeTaskByPlatform.delete(slotKey)
    }
  }

  releaseAllPlatformTasksForSession(sessionId: string): void {
    const cleanSession = sessionId.trim()
    for (const [slotKey, lease] of this.activeTaskByPlatform.entries()) {
      if (lease.sessionId === cleanSession) {
        this.activeTaskByPlatform.delete(slotKey)
      }
    }
  }

  clearAllPlatformTasks(): void {
    this.activeTaskByPlatform.clear()
  }

  /**
   * 0ms synchronous, zero-network session-turn release scoped to one `(platform, accountId)` slot.
   */
  releaseSessionTurnLock(target: ChannelTarget, accountId?: string): ChannelSessionStatus {
    const { platform, slotKey } = this.resolveSlotTarget(target, accountId)
    this.assertPlatformEnabled(platform)
    this.activeTaskByPlatform.delete(slotKey)
    const current = this.getStatus(slotKey)
    if (
      (current.state === 'ai_running' || current.state === 'syncing_to_ai') &&
      current.lockMode === 'auto_turn'
    ) {
      // Item #332: Always record WebView handover boundary when releasing back to human_gui
      // so the next round within the handover window NEVER bypasses the 5-10s socket-drain cooldown.
      this.recordWebviewActivity(slotKey)
      return this.transition(slotKey, {
        state: 'human_gui',
        lockMode: 'idle',
        officialViewLocked: false,
        protocolAllowed: false,
        sessionTurnActive: false,
        aiStartedAt: null,
        activeToolName: null,
        activeActionLabel: null,
        interventionKind: null,
        interventionReason: null,
        interventionCode: null
      })
    }
    if (current.sessionTurnActive) {
      return this.transition(slotKey, {
        sessionTurnActive: false
      })
    }
    return current
  }

  async takeOverToHuman(
    target: ChannelTarget,
    options: {
      abortAiTasks?: boolean
      reason?: string
      manualTakeover?: boolean
      accountId?: string
    } = {}
  ): Promise<ChannelSessionStatus> {
    const { platform, slotKey } = this.resolveSlotTarget(target, options.accountId)
    this.assertPlatformEnabled(platform)
    const current = this.getStatus(slotKey)
    if (current.sessionTurnActive && options.manualTakeover !== false) {
      throw createCodedError(
        'CHANNEL_SESSION_TURN_ACTIVE',
        'AI 会话正在运行中，禁止人工接管；请等待会话结束或先停止左侧会话'
      )
    }
    if (current.state === 'logged_out') {
      return current
    }

    if (current.state === 'ai_running' || current.state === 'syncing_to_ai') {
      this.transition(slotKey, {
        state: 'pausing_ai',
        officialViewLocked: true,
        protocolAllowed: false
      })
      await this.pauseProtocolTools(slotKey, {
        abortAiTasks: options.abortAiTasks ?? true,
        reason: options.reason ?? '用户点击立即接管，已安全中止 AI 工具任务'
      })
    }

    const nextLockMode: ChannelLockMode =
      options.manualTakeover === false ? 'idle' : 'manual_human_takeover'
    this.activeTaskByPlatform.delete(slotKey)
    // Item #332: Always record WebView activity when returning to `human_gui` (including after
    // `auto_turn` release with `manualTakeover: false`) so `armHandoverCooldown()` NEVER skips
    // the 5-10s socket-drain cooldown on immediate next-round re-entry.
    this.recordWebviewActivity(slotKey)
    if (options.manualTakeover !== false) {
      this.freshWhoamiCache.delete(slotKey)
    }

    return this.transition(slotKey, {
      state: 'human_gui',
      aiStartedAt: null,
      activeToolName: null,
      activeActionLabel: null,
      lockMode: nextLockMode,
      sessionTurnActive: false,
      interventionKind: null,
      interventionReason: null,
      interventionCode: null,
      officialViewLocked: false,
      protocolAllowed: false
    })
  }

  async releaseHumanTakeover(
    target: ChannelTarget,
    accountId?: string
  ): Promise<ChannelSessionStatus> {
    const { platform, slotKey } = this.resolveSlotTarget(target, accountId)
    this.assertPlatformEnabled(platform)
    const current = this.getStatus(slotKey)
    if (current.state !== 'human_gui') {
      return current
    }
    return this.transition(slotKey, {
      lockMode: 'idle',
      activeToolName: null,
      activeActionLabel: null,
      officialViewLocked: false,
      protocolAllowed: false
    })
  }

  async releaseToHumanAfterTask(
    target: ChannelTarget,
    accountId?: string
  ): Promise<ChannelSessionStatus> {
    const { slotKey } = this.resolveSlotTarget(target, accountId)
    const current = this.getStatus(slotKey)
    if (current.state !== 'ai_running' && current.state !== 'syncing_to_ai') {
      return current
    }
    return this.takeOverToHuman(slotKey, { abortAiTasks: false, manualTakeover: false })
  }

  async enterInterventionRequired(
    target: ChannelTarget,
    code: string,
    chineseReason: string,
    kind: ChannelInterventionKind = 'risk_or_auth',
    options: {
      abortAiTasks?: boolean
      lastSyncedAt?: string | null
      accountId?: string
      upstreamDetails?: ChannelUpstreamErrorDetails | null
    } = {}
  ): Promise<ChannelSessionStatus> {
    const { platform, slotKey } = this.resolveSlotTarget(target, options.accountId)
    this.assertPlatformEnabled(platform)
    this.activeTaskByPlatform.delete(slotKey)
    this.freshWhoamiCache.delete(slotKey)
    await this.pauseProtocolTools(slotKey, {
      abortAiTasks: options.abortAiTasks ?? true,
      reason: chineseReason
    })
    return this.transition(slotKey, {
      state: 'intervention_required',
      aiStartedAt: null,
      activeToolName: null,
      activeActionLabel: null,
      lockMode: 'idle',
      ...(options.lastSyncedAt !== undefined ? { lastSyncedAt: options.lastSyncedAt } : {}),
      interventionKind: kind,
      interventionCode: code,
      interventionReason: chineseReason,
      interventionDetails: options.upstreamDetails ?? null,
      workspaceWarning: null,
      officialViewLocked: false,
      protocolAllowed: false,
      sessionTurnActive: false
    })
  }

  async handleRuntimeSignal(
    target: ChannelTarget,
    rawText: string,
    exitCode = 1,
    accountId?: string
  ): Promise<boolean> {
    const { platform, slotKey } = this.resolveSlotTarget(target, accountId)
    const classification = classifyPlatformSignal(platform, rawText, exitCode, null)
    if (classification.isRiskBlocked || classification.isAuthLost) {
      await this.enterInterventionRequired(
        slotKey,
        classification.code,
        classification.chineseReason
      )
      return true
    }
    return false
  }

  async runGuardedProtocolTask<T>(
    target: ChannelTarget,
    task: () => Promise<T>,
    accountId?: string
  ): Promise<T> {
    const { platform, slotKey } = this.resolveSlotTarget(target, accountId)
    this.assertProtocolExecutionAllowed(slotKey)
    await this.waitForSlotExecutionReady(slotKey)
    if (platform === 'zhilian') {
      await this.autoHealZhilianFalseAlarmStopsForSlot(slotKey).catch(() => false)
    }
    try {
      const result = await task()
      if (result && typeof result === 'object' && 'signal' in result) {
        const cliRes = result as unknown as CliExecutionResult
        const upstreamDetails = sanitizeUpstreamDetails(cliRes.errorMeta)
        if (cliRes.signal?.isRiskBlocked || cliRes.signal?.isAuthLost) {
          await this.enterInterventionRequired(
            slotKey,
            cliRes.signal.code,
            cliRes.signal.chineseReason,
            'risk_or_auth',
            { upstreamDetails }
          )
        } else if (isProtectiveCooldownCode(cliRes.errorCode || cliRes.signal?.code)) {
          const cooldownUntil = cliRes.errorMeta?.cooldownUntil ?? null
          this.transition(slotKey, {
            safetyCooldownUntil: cooldownUntil,
            workspaceWarning: {
              code: cliRes.errorCode || cliRes.signal.code,
              message: cliRes.signal.chineseReason,
              remediation: cliRes.signal.remediation,
              canClearStop: false,
              isProtectiveCooldown: true,
              cooldownUntil,
              ...(upstreamDetails ? { upstreamDetails } : {})
            }
          })
        } else if (cliRes.signal?.category === 'workspace_or_config') {
          const errCode = cliRes.errorCode || cliRes.signal.code
          const upperErrCode = (errCode ?? '').trim().toUpperCase()
          const errMsg = cliRes.errorMessage || cliRes.signal.chineseReason
          // Pure historical unresolved/dead-lock/candidate-skip/non-blocking doctor warning errors are NEVER account-wide warnings.
          if (
            CANDIDATE_PRIOR_ACTION_SKIP_CODES.has(upperErrCode) ||
            NON_BLOCKING_DOCTOR_WARNING_CODES.has(upperErrCode) ||
            (cliRes.errorMeta?.skipCandidate === true && cliRes.errorMeta?.accountBlocked === false) ||
            (isWriteLockErrorCode(errCode, errMsg) &&
              !isActiveLiveLockError(errCode, errMsg, cliRes.signal.lockDetails))
          ) {
            return result
          }
          const warning = await this.buildEnrichedWorkspaceWarning(
            slotKey,
            errCode,
            errMsg,
            cliRes.signal.remediation,
            upstreamDetails
          )
          this.transition(slotKey, {
            workspaceWarning: warning
          })
        }
      }
      return result
    } catch (err) {
      const text = err instanceof Error ? err.message : String(err)
      await this.handleRuntimeSignal(slotKey, text, 1)
      throw err
    }
  }

  /**
   * Item #558 R1 Sec 4: Unified authoritative state-directory resolver for read-only inspection,
   * Mobile Bridge projection, and pre-write tool gates. On `zhilian:default`, includes any strictly
   * validated `account-state-bindings.json` directory alongside the common slot directory and reports
   * invalid bindings fail-closed.
   */
  async resolveEffectiveSlotStateDirs(
    target: ChannelTarget,
    accountIdOverride?: string
  ): Promise<{
    primaryDir: string
    allDirs: string[]
    bindingError: { code: 'INVALID_ACCOUNT_STATE_BINDING'; path: string; message: string } | null
  }> {
    const { platform, slotId, slotKey } = this.resolveSlotTarget(target, accountIdOverride)
    const commonDir = this.getSlotStateDir(slotKey)
    if (platform !== 'zhilian' || slotId !== DEFAULT_ACCOUNT_SLOT_ID) {
      return { primaryDir: commonDir, allDirs: [commonDir], bindingError: null }
    }
    try {
      const validated = await this.resolveValidatedZhilianStateDir(slotKey, { strict: true })
      const allDirs = validated === commonDir ? [commonDir] : [validated, commonDir]
      return { primaryDir: validated, allDirs, bindingError: null }
    } catch (err) {
      const errObj = err as Error & { code?: string }
      return {
        primaryDir: commonDir,
        allDirs: [commonDir],
        bindingError: {
          code: 'INVALID_ACCOUNT_STATE_BINDING',
          path: path.join(commonDir, 'account-state-bindings.json'),
          message: errObj.message || '智联账号状态绑定文件无效或歧义，已保守阻断外发写操作。'
        }
      }
    }
  }

  private async resolveSlotStopScope(slotKey: ChannelSlotKey): Promise<PlatformStopScopeOptions> {
    const { platform, slotId } = this.resolveSlotTarget(slotKey)
    if (platform !== 'zhilian') {
      return { disableAllBindingsScan: true }
    }
    let targetAccountId: string | null = null
    const slotWorkspace = this.getSlotWorkspaceDir(slotKey)
    if (slotWorkspace) {
      const configPath = path.join(slotWorkspace, '招聘配置', 'zhilian', '当前配置.json')
      try {
        const cfgStat = await fs.lstat(configPath)
        if (!cfgStat.isSymbolicLink() && cfgStat.isFile()) {
          const parsedCfg = JSON.parse(await fs.readFile(configPath, 'utf8')) as unknown
          if (parsedCfg && typeof parsedCfg === 'object' && !Array.isArray(parsedCfg)) {
            const rawAcc = (parsedCfg as Record<string, unknown>).accountId
            if ((typeof rawAcc === 'string' || typeof rawAcc === 'number') && String(rawAcc).trim()) {
              targetAccountId = String(rawAcc).trim()
            }
          }
        }
      } catch {
        // Missing workspace config is normal
      }
    }
    if (!targetAccountId) {
      const stAcc = this.getStatus(slotKey).accountId?.trim()
      if (stAcc) targetAccountId = stAcc
    }
    if (slotId !== DEFAULT_ACCOUNT_SLOT_ID) {
      return {
        targetAccountId,
        disableAllBindingsScan: true
      }
    }
    const commonDir = this.getSlotStateDir(slotKey)
    const resolvedDir = await this.resolveValidatedZhilianStateDir(slotKey, { strict: false })
    return {
      boundStateDir: resolvedDir !== commonDir ? resolvedDir : null,
      targetAccountId,
      disableAllBindingsScan: true
    }
  }

  private async autoHealZhilianFalseAlarmStopsForSlot(slotKey: ChannelSlotKey): Promise<boolean> {
    const parsed = parseChannelSlotKey(slotKey)
    if (!parsed || parsed.platform !== 'zhilian') return false
    const { accountId, explicitSlotStateRoot } = this.getSlotStopOptions(slotKey)
    const slotWorkspace = this.getSlotWorkspaceDir(slotKey)
    const stopScope = await this.resolveSlotStopScope(slotKey)
    const candidates = await resolvePlatformStopCandidatePaths(
      'zhilian',
      this.platformStateRoot,
      accountId,
      explicitSlotStateRoot,
      stopScope
    ).catch(() => [])
    let healedAny = false
    for (const candidate of candidates) {
      const res = await autoHealZhilianFreeGreetFalseAlarmStop(path.dirname(candidate.stopFile), {
        platform: 'zhilian',
        workspaceDir: slotWorkspace,
        now: this.now
      }).catch(() => null)
      if (res?.healed) {
        healedAny = true
      }
    }
    return healedAny
  }

  private async autoArchiveSessionExpiryStopOnRelogin(
    target: ChannelTarget,
    options: {
      expectedFingerprint?: string
      expectedRawSha256?: string
      stopScope?: PlatformStopScopeOptions
    } = {}
  ): Promise<boolean> {
    const { platform, slotKey } = this.resolveSlotTarget(target)
    const { accountId, explicitSlotStateRoot } = this.getSlotStopOptions(slotKey)
    const stopScope = options.stopScope ?? (await this.resolveSlotStopScope(slotKey))
    const inspection = await inspectPlatformStopFile(
      platform,
      this.platformStateRoot,
      accountId,
      explicitSlotStateRoot,
      stopScope
    )
    if (!inspection || !inspection.isSessionExpiryOnly) {
      return false
    }
    if (platform === 'boss') {
      const riskCheck = await inspectBossSessionProbeRiskFiles(
        [
          path.dirname(inspection.filePath),
          this.getSlotStateDir(slotKey),
          path.dirname(path.resolve(expandHomeDir(this.getPlatformSessionPath(slotKey))))
        ],
        options.expectedRawSha256 ?? inspection.rawSha256
      )
      if (riskCheck.riskPresent) {
        return false
      }
    }
    if (
      options.expectedRawSha256 &&
      inspection.rawSha256 &&
      inspection.rawSha256.toLowerCase() !== options.expectedRawSha256.toLowerCase()
    ) {
      return false
    }
    if (
      options.expectedFingerprint &&
      inspection.fingerprint &&
      inspection.fingerprint !== options.expectedFingerprint
    ) {
      return false
    }
    const res = await archivePlatformStopFile(platform, {
      archivedBy: 'auto-relogin-sync',
      reason: `HR 在内置浏览器重新登录${platformDisplayName(platform)}并单向同步最新会话后，自动归档历史会话过期停止记录`,
      stateRootOverride: this.platformStateRoot,
      accountId,
      explicitSlotStateRoot,
      scope: stopScope,
      expectedRawSha256: options.expectedRawSha256 ?? inspection.rawSha256,
      expectedFingerprint: options.expectedFingerprint ?? inspection.fingerprint
    })
    return res.archived && !res.newStopDetected
  }

  /**
   * Item #540 P1-9 & Round 2/4 P1-4/P1-6: Cooldown snapshot sync updates only snapshot metadata,
   * ALWAYS re-inspects disk for the latest highest-priority stop BEFORE writing back (so a `100715`
   * arriving during async `browserSource` read is NEVER overwritten by `human_gui`), NEVER
   * downgrades an active `intervention_required` hard stop, and NEVER reuses a stale or corrupt
   * `lastSyncedAt` when `syncedAt === null`!
   */
  private async transitionCooldownSnapshotSync(
    slotKey: ChannelSlotKey,
    syncedAt: string | null,
    postClearCooldownUntil: string | null,
    activeDiskStop?: PlatformStopInspection | null
  ): Promise<ChannelSessionStatus> {
    const { platform } = this.resolveSlotTarget(slotKey)
    const { accountId: stopAccountId, explicitSlotStateRoot } = this.getSlotStopOptions(slotKey)
    const stopScope = await this.resolveSlotStopScope(slotKey)
    const freshDiskStop = await inspectPlatformStopFile(
      platform,
      this.platformStateRoot,
      stopAccountId,
      explicitSlotStateRoot,
      stopScope
    ).catch(() => null)
    // Prefer any hard risk stop (`!isSessionExpiryOnly`) from either fresh disk read or pre-sync read
    const effectiveDiskStop =
      (freshDiskStop && !freshDiskStop.isSessionExpiryOnly ? freshDiskStop : null) ??
      (activeDiskStop && !activeDiskStop.isSessionExpiryOnly ? activeDiskStop : null) ??
      freshDiskStop ??
      activeDiskStop ??
      null

    const current = this.getStatus(slotKey)
    // Authoritative `syncedAt` (already verified against disk for 51job deferrals): NEVER keep stale
    // in-memory `current.lastSyncedAt` when local session file is missing or corrupt (`syncedAt === null`)!
    const nextLastSyncedAt = syncedAt
    if (effectiveDiskStop && !effectiveDiskStop.isSessionExpiryOnly) {
      const stopCode = effectiveDiskStop.code || effectiveDiskStop.signal || 'PLATFORM_STOPPED'
      const stopWarning = await this.buildEnrichedWorkspaceWarning(
        slotKey,
        stopCode,
        effectiveDiskStop.summary
      )
      return this.transition(slotKey, {
        state: 'intervention_required',
        lastSyncedAt: nextLastSyncedAt,
        postClearCooldownUntil,
        interventionKind: 'risk_or_auth',
        interventionCode: stopCode,
        interventionReason: stopWarning.message,
        workspaceWarning: {
          ...stopWarning,
          canClearStop: true,
          isRiskHold: true
        },
        officialViewLocked: false,
        protocolAllowed: false
      })
    }
    if (current.state === 'intervention_required') {
      return this.transition(slotKey, {
        lastSyncedAt: nextLastSyncedAt,
        postClearCooldownUntil,
        protocolAllowed: false
      })
    }
    if (effectiveDiskStop && effectiveDiskStop.isSessionExpiryOnly) {
      const authCode =
        effectiveDiskStop.code && effectiveDiskStop.code !== '401'
          ? effectiveDiskStop.code
          : platform === 'zhilian'
            ? 'ZHILIAN_SESSION_INVALID'
            : platform === 'boss'
              ? 'BOSS_SESSION_INVALID'
              : 'SESSION_EXPIRED'
      return this.transition(slotKey, {
        state: 'intervention_required',
        lastSyncedAt: nextLastSyncedAt,
        postClearCooldownUntil,
        interventionKind: 'risk_or_auth',
        interventionCode: authCode,
        interventionReason: sanitizeSessionExpirySummaryForHr(platform, effectiveDiskStop.summary),
        officialViewLocked: false,
        protocolAllowed: false
      })
    }
    return this.transition(slotKey, {
      state: 'human_gui',
      lastSyncedAt: nextLastSyncedAt,
      postClearCooldownUntil,
      officialViewLocked: false,
      protocolAllowed: false
    })
  }

  /**
   * Item #540 P1-7: Resolves the effective Zhilian state directory for a slot, honoring upstream
   * `account-state-bindings.json` with the exact same validation rules as `account-state.mjs`.
   * Secondary slots strictly stay in their own isolated stateRoot.
   */
  public async resolveValidatedZhilianStateDir(
    slotKey: ChannelSlotKey,
    options: { strict: boolean }
  ): Promise<string> {
    const { slotId } = this.resolveSlotTarget(slotKey)
    const commonDir = this.getSlotStateDir(slotKey)
    if (slotId !== DEFAULT_ACCOUNT_SLOT_ID) {
      return commonDir
    }
    const bindingsFile = path.join(commonDir, 'account-state-bindings.json')
    let bindingsStat: fsSync.Stats
    try {
      bindingsStat = await fs.lstat(bindingsFile)
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
        return commonDir
      }
      if (options.strict) {
        throw createCodedError(
          'INVALID_ACCOUNT_STATE_BINDING',
          `无法读取账号状态绑定文件（${(err as NodeJS.ErrnoException)?.code || 'IO_ERROR'}），已拒绝写入。`
        )
      }
      return commonDir
    }

    const failBinding = (reason: string): string => {
      if (options.strict) {
        throw createCodedError('INVALID_ACCOUNT_STATE_BINDING', reason)
      }
      return commonDir
    }

    if (
      !bindingsStat.isFile() ||
      bindingsStat.isSymbolicLink() ||
      (process.platform !== 'win32' &&
        ((bindingsStat.mode & 0o077) !== 0 ||
          (typeof process.getuid === 'function' && bindingsStat.uid !== process.getuid())))
    ) {
      return failBinding('account-state-bindings.json 权限或文件类型不合法，无法确定唯一状态目录。')
    }

    try {
      const commonLstat = await fs.lstat(commonDir)
      if (commonLstat.isSymbolicLink() || !commonLstat.isDirectory()) {
        return failBinding('智联公共状态目录为符号链接或非目录，已拒绝绑定解析。')
      }
    } catch {
      return failBinding('智联公共状态目录不可访问，无法确定唯一状态目录。')
    }

    let bindings: Record<string, unknown>
    try {
      const parsed = JSON.parse(await fs.readFile(bindingsFile, 'utf8')) as unknown
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return failBinding('account-state-bindings.json 格式无效（非 JSON 对象）。')
      }
      bindings = parsed as Record<string, unknown>
    } catch {
      return failBinding('account-state-bindings.json JSON 解析失败，无法确定唯一状态目录。')
    }

    if (bindings.version !== 1 || !Array.isArray(bindings.accounts)) {
      return failBinding('account-state-bindings.json 版本或 accounts 字段无效。')
    }
    const accounts = bindings.accounts as Array<Record<string, unknown>>
    const slotWorkspace = this.getSlotWorkspaceDir(slotKey)
    let workspaceObj: Record<string, unknown> | null = null
    if (slotWorkspace) {
      const configPath = path.join(slotWorkspace, '招聘配置', 'zhilian', '当前配置.json')
      try {
        const cfgStat = await fs.lstat(configPath)
        if (!cfgStat.isSymbolicLink() && cfgStat.isFile()) {
          const parsedCfg = JSON.parse(await fs.readFile(configPath, 'utf8')) as unknown
          if (parsedCfg && typeof parsedCfg === 'object' && !Array.isArray(parsedCfg)) {
            workspaceObj = parsedCfg as Record<string, unknown>
          }
        }
      } catch {
        workspaceObj = null
      }
    }

    const rawId =
      workspaceObj?.accountId !== undefined && workspaceObj?.accountId !== null
        ? String(workspaceObj.accountId).trim()
        : this.getStatus(slotKey).accountId?.trim() || ''

    const realCommonDir = await fs.realpath(commonDir).catch(() => commonDir)
    const realWorkspaceRoot = slotWorkspace
      ? await fs.realpath(slotWorkspace).catch(() => path.resolve(slotWorkspace))
      : null

    const registered = rawId
      ? accounts.filter((b) => b && typeof b === 'object' && String(b.accountId ?? '').trim() === rawId)
      : []

    if (registered.length === 0) {
      if (!slotWorkspace && !rawId && accounts.length > 0) {
        if (options.strict) {
          throw createCodedError(
            'AMBIGUOUS_ACCOUNT_STATE_BINDING',
            '存在 account-state-bindings.json 账号绑定，缺少 accountId 或 workspaceRoot，无法确定唯一智联状态目录。'
          )
        }
        return commonDir
      }
      if (realWorkspaceRoot && accounts.length > 0) {
        const matchedByWorkspace = accounts.filter((b) => {
          if (!b || typeof b !== 'object' || typeof b.workspaceRoot !== 'string') return false
          try {
            return fsSync.realpathSync(b.workspaceRoot) === realWorkspaceRoot
          } catch {
            return path.resolve(b.workspaceRoot) === realWorkspaceRoot
          }
        })
        if (matchedByWorkspace.length > 0) {
          return failBinding('当前工作区命中账号绑定表但缺少有效账号配置，无法确定唯一状态目录。')
        }
      }
      return commonDir
    }

    if (registered.length !== 1) {
      return failBinding(`账号 ${rawId} 在 account-state-bindings.json 中存在重复绑定条目。`)
    }

    const binding = registered[0]
    const workspaceId =
      typeof workspaceObj?.workspaceId === 'string' ? workspaceObj.workspaceId.trim() : ''
    const bindingWorkspaceId =
      typeof binding.workspaceId === 'string' ? binding.workspaceId.trim() : ''
    const bindingWorkspaceRoot =
      typeof binding.workspaceRoot === 'string' ? binding.workspaceRoot.trim() : ''
    const bindingDir = typeof binding.directory === 'string' ? binding.directory.trim() : ''

    if (!/^\d+$/.test(rawId) || !workspaceId || workspaceId !== bindingWorkspaceId) {
      return failBinding('account-state-bindings.json 的 workspaceId 或 accountId 校验未通过。')
    }
    if (!realWorkspaceRoot || !bindingWorkspaceRoot) {
      return failBinding('account-state-bindings.json 缺少有效的 workspaceRoot。')
    }
    let realBindingWorkspaceRoot: string
    try {
      realBindingWorkspaceRoot = await fs.realpath(bindingWorkspaceRoot)
    } catch {
      return failBinding('account-state-bindings.json 的 workspaceRoot 路径不可解析。')
    }
    if (realWorkspaceRoot !== realBindingWorkspaceRoot) {
      return failBinding('account-state-bindings.json 的 workspaceRoot 与当前工作区不一致。')
    }
    if (!bindingDir || !path.isAbsolute(bindingDir)) {
      return failBinding('account-state-bindings.json 的 directory 不是有效绝对路径。')
    }

    let realBindingDir: string
    try {
      const bindingDirStat = await fs.lstat(bindingDir)
      if (bindingDirStat.isSymbolicLink() || !bindingDirStat.isDirectory()) {
        return failBinding('account-state-bindings.json 的 directory 为符号链接或非目录。')
      }
      realBindingDir = await fs.realpath(bindingDir)
    } catch {
      return failBinding('account-state-bindings.json 的 directory 不存在或不可访问。')
    }

    const allowedParents = [
      await fs.realpath(os.homedir()).catch(() => os.homedir()),
      path.dirname(realCommonDir)
    ]
    const withinAllowedParent = allowedParents.some((parent) => {
      const rel = path.relative(parent, realBindingDir)
      return Boolean(rel) && !rel.startsWith('..') && !path.isAbsolute(rel)
    })
    const duplicateDirCount = accounts.filter(
      (b) => b && typeof b === 'object' && typeof b.directory === 'string' && b.directory.trim() === bindingDir
    ).length
    if (!withinAllowedParent || realBindingDir === realCommonDir || duplicateDirCount !== 1) {
      return failBinding('account-state-bindings.json 的 directory 超出允许范围或存在重复映射。')
    }

    return bindingDir
  }

  /**
   * Item #540 P1-6 & Round 2 P1-1: Cross-process per-slot lock (`<slotDir>/account-diagnostics.lock`)
   * aligned 1:1 with upstream `recruiting-skills` `withZhilianDiagnosticsLock`:
   *   - `wx` 0600 with `hostname`/`pid`/`token`/`createdAtMs`
   *   - NEVER steals a lock held by a live same-host PID (even past 15s!); only dead local PID,
   *     remote-host expired, or corrupt/unreadable expired locks are eligible for `.reclaim.lock`
   *   - Timeout throws `ACCOUNT_DIAGNOSTICS_LOCK_TIMEOUT` (HTTP 503)
   *   - Exposes `verifyLockStillHeld` for pre-commit (`fs.rename`) dev+ino+token verification
   */
  private async withAccountDiagnosticsLock<T>(
    slotDir: string,
    fn: (ctx: { verifyLockStillHeld: () => Promise<void> }) => Promise<T>
  ): Promise<T> {
    try {
      const existingDirStat = await fs.lstat(slotDir)
      if (existingDirStat.isSymbolicLink() || !existingDirStat.isDirectory()) {
        throw createCodedError(
          'COLLISION_DIAGNOSTICS_UNSAFE_PATH',
          '碰撞诊断目录检测到符号链接或非预期类型，已拒绝加锁。'
        )
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        throw err
      }
      await fs.mkdir(slotDir, { recursive: true, mode: 0o700 })
    }
    const lockPath = path.join(slotDir, ACCOUNT_DIAGNOSTICS_LOCK_FILENAME)
    const lockSafe = await assertNoSymlinkPathChain([slotDir], lockPath)
    if (!lockSafe) {
      throw createCodedError(
        'COLLISION_DIAGNOSTICS_UNSAFE_PATH',
        '碰撞诊断锁路径检测到符号链接或非预期类型，已拒绝加锁。'
      )
    }

    const token = randomUUID()
    const deadlineMs = Date.now() + this.diagnosticsLockTimeoutMs
    let ownedStat: fsSync.Stats | null = null

    const inspectLockStaleness = async (stat: fsSync.Stats): Promise<boolean> => {
      let owner: Record<string, unknown> | null = null
      try {
        const parsed = JSON.parse(await fs.readFile(lockPath, 'utf8')) as unknown
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          owner = parsed as Record<string, unknown>
        }
      } catch {
        owner = null
      }
      const nowWall = Date.now()
      const lockHost =
        typeof owner?.hostname === 'string' && owner.hostname.trim()
          ? owner.hostname.trim()
          : typeof owner?.host === 'string' && owner.host.trim()
            ? owner.host.trim()
            : null
      const sameHost = lockHost !== null && lockHost === os.hostname()
      const foreignHost = lockHost !== null && lockHost !== os.hostname()
      const lockPid = typeof owner?.pid === 'number' ? owner.pid : null
      const validPid = lockPid !== null && Number.isSafeInteger(lockPid) && lockPid > 0
      if (sameHost && validPid) {
        // NEVER reclaim a lock held by a live same-host PID regardless of lock age!
        if (lockPid === process.pid || this.isPidAlive(lockPid)) {
          return false
        }
        return true
      }
      const parsedCreated = parseSafeTimestampMs(owner?.createdAtMs ?? owner?.createdAt)
      const boundedCreated =
        parsedCreated !== null && parsedCreated <= nowWall + MAX_COLLISION_CLOCK_SKEW_MS
          ? parsedCreated
          : null
      const refMs = boundedCreated !== null ? Math.min(boundedCreated, stat.mtimeMs) : stat.mtimeMs
      // Aligned 1:1 with upstream `isDiagnosticsLockReclaimable`:
      // foreign host + valid PID -> >=60s; corrupt/unreadable or missing PID/hostname -> >=15s.
      const effectiveStaleMs =
        foreignHost && validPid
          ? Math.max(DIAGNOSTICS_LOCK_STALE_MS, DIAGNOSTICS_LOCK_REMOTE_STALE_MS)
          : DIAGNOSTICS_LOCK_STALE_MS
      return Number.isFinite(refMs) && nowWall - refMs >= effectiveStaleMs
    }

    const tryReclaimStaleLock = async (staleStat: fsSync.Stats): Promise<boolean> => {
      const reclaimPath = `${lockPath}.reclaim.lock`
      let reclaimHandle: fs.FileHandle
      try {
        reclaimHandle = await fs.open(reclaimPath, 'wx', 0o600)
      } catch {
        return false
      }
      try {
        await reclaimHandle.writeFile(
          JSON.stringify({
            pid: process.pid,
            hostname: os.hostname(),
            at: new Date().toISOString()
          }),
          'utf8'
        )
        let freshStat: fsSync.Stats
        try {
          freshStat = await fs.lstat(lockPath)
        } catch (err) {
          if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return true
          return false
        }
        if (freshStat.isSymbolicLink() || !freshStat.isFile()) {
          throw createCodedError(
            'COLLISION_DIAGNOSTICS_UNSAFE_PATH',
            '碰撞诊断锁文件为符号链接或非普通文件，已拒绝操作。'
          )
        }
        if (freshStat.dev !== staleStat.dev || freshStat.ino !== staleStat.ino) {
          return false
        }
        if (!(await inspectLockStaleness(freshStat))) {
          return false
        }
        await fs.unlink(lockPath).catch((err) => {
          if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err
        })
        return true
      } finally {
        await reclaimHandle.close().catch(() => undefined)
        await fs.unlink(reclaimPath).catch(() => undefined)
      }
    }

    while (true) {
      let fh: fs.FileHandle | null = null
      try {
        fh = await fs.open(lockPath, 'wx', 0o600)
        ownedStat = await fh.stat()
        const nowWall = Date.now()
        const lockPayload = `${JSON.stringify({
          token,
          pid: process.pid,
          hostname: os.hostname(),
          createdAt: new Date(nowWall).toISOString(),
          createdAtMs: nowWall
        })}\n`
        await fh.writeFile(lockPayload, 'utf8')
        await fh.close()
        fh = null
        await fs.chmod(lockPath, 0o600).catch(() => undefined)
        break
      } catch (err) {
        if (fh) {
          await fh.close().catch(() => undefined)
          await fs.unlink(lockPath).catch(() => undefined)
        }
        if ((err as NodeJS.ErrnoException)?.code !== 'EEXIST') {
          throw err
        }
        let existingStat: fsSync.Stats
        try {
          existingStat = await fs.lstat(lockPath)
        } catch (statErr) {
          if ((statErr as NodeJS.ErrnoException)?.code === 'ENOENT') continue
          throw statErr
        }
        if (existingStat.isSymbolicLink() || !existingStat.isFile()) {
          throw createCodedError(
            'COLLISION_DIAGNOSTICS_UNSAFE_PATH',
            '碰撞诊断锁文件为符号链接或非普通文件，已拒绝操作。'
          )
        }
        if (await inspectLockStaleness(existingStat)) {
          const reclaimed = await tryReclaimStaleLock(existingStat)
          if (reclaimed) continue
        }
        if (Date.now() >= deadlineMs) {
          throw createCodedError(
            'ACCOUNT_DIAGNOSTICS_LOCK_TIMEOUT',
            '碰撞诊断文件正在被另一存活进程持有锁，等待锁超时，请稍后重试。'
          )
        }
        await sleep(10 + randomInt(0, 21))
      }
    }

    const verifyLockStillHeld = async (): Promise<void> => {
      try {
        const cur = await fs.lstat(lockPath)
        if (cur.isSymbolicLink() || !cur.isFile()) {
          throw createCodedError(
            'ACCOUNT_DIAGNOSTICS_LOCK_LOST',
            '碰撞诊断锁文件类型异常，已中止提交以防覆盖。'
          )
        }
        const inodeMatches = Boolean(
          ownedStat && cur.dev === ownedStat.dev && cur.ino === ownedStat.ino
        )
        if (!inodeMatches) {
          throw createCodedError(
            'ACCOUNT_DIAGNOSTICS_LOCK_LOST',
            '碰撞诊断锁所有权已变更（inode 不匹配），已中止提交以防覆盖新写入。'
          )
        }
        const parsed = JSON.parse(await fs.readFile(lockPath, 'utf8')) as Record<string, unknown>
        if (parsed?.token !== token) {
          throw createCodedError(
            'ACCOUNT_DIAGNOSTICS_LOCK_LOST',
            '碰撞诊断锁所有权已变更（token 不匹配），已中止提交以防覆盖新写入。'
          )
        }
      } catch (err) {
        if (
          err &&
          typeof err === 'object' &&
          'code' in err &&
          (err as { code?: string }).code === 'ACCOUNT_DIAGNOSTICS_LOCK_LOST'
        ) {
          throw err
        }
        throw createCodedError(
          'ACCOUNT_DIAGNOSTICS_LOCK_LOST',
          '碰撞诊断锁在提交前丢失或不可读，已中止提交以防覆盖新写入。'
        )
      }
    }

    try {
      return await fn({ verifyLockStillHeld })
    } finally {
      try {
        const cur = await fs.lstat(lockPath)
        if (!cur.isSymbolicLink() && cur.isFile()) {
          const inodeMatches = Boolean(
            ownedStat && cur.dev === ownedStat.dev && cur.ino === ownedStat.ino
          )
          let tokenMatches = false
          if (!inodeMatches) {
            try {
              const parsed = JSON.parse(await fs.readFile(lockPath, 'utf8')) as Record<
                string,
                unknown
              >
              tokenMatches = parsed?.token === token
            } catch {
              tokenMatches = false
            }
          }
          if (inodeMatches || tokenMatches) {
            await fs.unlink(lockPath).catch((err) => {
              if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err
            })
          }
        }
      } catch {
        // Already removed or unreadable
      }
    }
  }

  /**
   * Item #558 Section 5: Explicit, audited BOSS slot coexistence re-verification entry point.
   * Verifies live login identity via `whoami` (when protocol client is available), checks zero
   * risk holds / probe-risk records / account locks, archives any mismatched legacy receipt
   * byte-for-byte into `<stateRoot>/resolved/`, and issues a clean slot-bound `0600` receipt
   * without touching sibling slots.
   */
  /**
   * Item #558 Owner Subtraction Directive: Headless single-entry authorized local-pause verification & recovery
   * triggered by explicit HR chat instruction (to `@zp` or an authorized BOSS/Zhilian specialist via the same chain).
   */
  async verifyAndRecoverLocalPauseFromBot(
    platform: PlatformId,
    options: {
      account?: string
      reason: string
      confirmedByUser: boolean
      callerBotHandle?: string | null
    }
  ): Promise<{
    ok: boolean
    action: 'verify_and_recover'
    platform: PlatformId
    accountId: string
    label: string
    recovered: boolean
    alreadyHealthy: boolean
    noAutoOutbound: true
    state: ChannelSessionStatus['state']
    lockMode: ChannelSessionStatus['lockMode']
    aiCanExecute: boolean
    verifiedAccountName?: string | null
    code?: string
    message: string
  }> {
    const resolved = this.resolveSlotTarget(platform, options.account)
    const slotKey = resolved.slotKey
    const slotId = resolved.slotId
    const label = `${platformDisplayName(platform)}（${slotId}）`

    if (platform !== 'boss' && platform !== 'zhilian') {
      const cur = this.getStatus(slotKey)
      return {
        ok: false,
        action: 'verify_and_recover',
        platform,
        accountId: slotId,
        label,
        recovered: false,
        alreadyHealthy: false,
        noAutoOutbound: true,
        state: cur.state,
        lockMode: cur.lockMode,
        aiCanExecute: false,
        code: 'PLATFORM_CHAT_RECOVERY_UNSUPPORTED',
        message: `当前对话核验恢复仅适用于 BOSS 直聘与智联招聘，未改动或调用${platformDisplayName(platform)}。`
      }
    }

    if (options.confirmedByUser !== true || !options.reason.trim()) {
      const cur = this.getStatus(slotKey)
      return {
        ok: false,
        action: 'verify_and_recover',
        platform,
        accountId: slotId,
        label,
        recovered: false,
        alreadyHealthy: false,
        noAutoOutbound: true,
        state: cur.state,
        lockMode: cur.lockMode,
        aiCanExecute: false,
        code: 'USER_EXPLICIT_RECOVERY_COMMAND_REQUIRED',
        message: '发起本地暂停核验恢复必须基于 HR 本轮明确指令。'
      }
    }

    const curBefore = this.getStatus(slotKey)
    if (curBefore.lockMode === 'manual_human_takeover') {
      return {
        ok: false,
        action: 'verify_and_recover',
        platform,
        accountId: slotId,
        label,
        recovered: false,
        alreadyHealthy: false,
        noAutoOutbound: true,
        state: curBefore.state,
        lockMode: curBefore.lockMode,
        aiCanExecute: false,
        code: 'MANUAL_HUMAN_TAKEOVER_ACTIVE',
        message: `${label}当前处于人工手动接管模式，未覆盖人工接管状态；如需交回 AI，请明确告知切回 AI 托管。`
      }
    }

    if (
      this.slotClearingInProgress.has(slotKey) ||
      this.slotChatRecoveryInFlight.has(slotKey) ||
      this.slotVerificationInFlight.has(slotKey)
    ) {
      return {
        ok: false,
        action: 'verify_and_recover',
        platform,
        accountId: slotId,
        label,
        recovered: false,
        alreadyHealthy: false,
        noAutoOutbound: true,
        state: curBefore.state,
        lockMode: curBefore.lockMode,
        aiCanExecute: false,
        code: 'CLEAR_ALREADY_IN_PROGRESS',
        message: `${label}已有核验恢复正在执行中，请勿重复发起。`
      }
    }

    this.slotChatRecoveryInFlight.add(slotKey)
    try {
      const slotWorkspace = this.getSlotWorkspaceDir(slotKey) ?? this.hrWorkspace
      const stopOpts = this.getSlotStopOptions(slotKey)
      const stopScope = await this.resolveSlotStopScope(slotKey)
      const explicitSlotStateRoot = stopOpts.explicitSlotStateRoot
      const slotSessionPath = this.getPlatformSessionPath(slotKey)
      const slotStateDir =
        platform === 'boss' && slotSessionPath
          ? path.dirname(path.resolve(expandHomeDir(slotSessionPath)))
          : this.getSlotStateDir(slotKey)

      const readBoundExpectedUserId = async (): Promise<string> => {
        if (!slotWorkspace) return ''
        try {
          const rawCfg = await fs.readFile(
            path.join(slotWorkspace, '招聘配置', platform, '当前配置.json'),
            'utf8'
          )
          const parsed = JSON.parse(rawCfg) as Record<string, unknown> | null
          const acc = parsed?.account as Record<string, unknown> | undefined
          if (acc?.expectedUserId != null) return String(acc.expectedUserId).trim()
          if (parsed?.accountId != null) return String(parsed.accountId).trim()
        } catch {
          // Config may not exist yet
        }
        return ''
      }

      const inspectBlockingLocksAndWrites = async (): Promise<{
        blocked: boolean
        code?: string
        message?: string
      }> => {
        const resolvedDirs = await this.resolveEffectiveSlotStateDirs(slotKey)
        if (resolvedDirs.bindingError) {
          return {
            blocked: true,
            code: resolvedDirs.bindingError.code,
            message: `${label}账号状态目录绑定异常，暂不能恢复，请先核查账号配置。`
          }
        }
        const results = await Promise.all(
          resolvedDirs.allDirs.map((dirPath) =>
            inspectSlotLocksAndIntents(dirPath, {
              platform,
              workspaceDir: slotWorkspace,
              isPidAlive: this.isPidAlive
            })
          )
        )
        const hasActivePid = results.some((r) => r.activePidLocks.length > 0)
        if (hasActivePid) {
          return {
            blocked: true,
            code: 'ACCOUNT_LOCK_ACTIVE_PID',
            message: `${label}当前存在正在运行中的写进程锁，暂不能恢复或覆盖，请等待该任务自然结束。`
          }
        }
        // Historical unresolved records, dead write locks (pidAlive !== true), and corrupt unattributable
        // records NEVER block verify_and_recover: auto-audit corrupt/unattributable records & archive
        // dead lock files while keeping candidate-level skip markers intact so the slot recovers cleanly!
        await Promise.all(
          resolvedDirs.allDirs.map((dirPath, idx) =>
            auditAndSkipCorruptOrUnattributableHistory(dirPath, {
              platform,
              workspaceDir: slotWorkspace,
              now: this.now,
              isPidAlive: this.isPidAlive,
              archivedBy: 'dsh-verify-and-recover-corrupt-audit',
              archiveDeadWriteLocks: true,
              inspection: results[idx] ?? null
            }).catch(() => undefined)
          )
        )
        return { blocked: false }
      }

      const preLockCheck = await inspectBlockingLocksAndWrites()
      if (preLockCheck.blocked) {
        const st = this.getStatus(slotKey)
        return {
          ok: false,
          action: 'verify_and_recover',
          platform,
          accountId: slotId,
          label,
          recovered: false,
          alreadyHealthy: false,
          noAutoOutbound: true,
          state: st.state,
          lockMode: st.lockMode,
          aiCanExecute: false,
          code: preLockCheck.code,
          message: preLockCheck.message!
        }
      }

      let preStops: PlatformStopInspection[] = []
      try {
        preStops = await inspectAllPlatformStopFiles(
          platform,
          this.platformStateRoot,
          stopOpts.accountId,
          explicitSlotStateRoot,
          stopScope
        )
      } catch {
        const st = this.getStatus(slotKey)
        return {
          ok: false,
          action: 'verify_and_recover',
          platform,
          accountId: slotId,
          label,
          recovered: false,
          alreadyHealthy: false,
          noAutoOutbound: true,
          state: st.state,
          lockMode: st.lockMode,
          aiCanExecute: false,
          code: 'PLATFORM_STOP_READ_FAILED',
          message: `${label}读取本地暂停保护记录失败，已保守维持暂停状态。`
        }
      }

      const preNonSessionStop = preStops.find((s) => !s.isSessionExpiryOnly) ?? null
      if (preNonSessionStop) {
        const st = this.getStatus(slotKey)
        return {
          ok: false,
          action: 'verify_and_recover',
          platform,
          accountId: slotId,
          label,
          recovered: false,
          alreadyHealthy: false,
          noAutoOutbound: true,
          state: st.state,
          lockMode: st.lockMode,
          aiCanExecute: false,
          code: 'REAL_PLATFORM_RISK_PRESERVED',
          message: `${label}当前存在真实平台风控、验证码或限流限制，不可通过对话直接解除；请先在官方页面完成核验与冷却。`
        }
      }

      const preSessionStop = preStops.find((s) => s.isSessionExpiryOnly) ?? null
      const frozenStopHash = preSessionStop?.rawSha256?.toLowerCase() ?? null
      const frozenStopDir = preSessionStop?.filePath ? path.dirname(preSessionStop.filePath) : null
      const frozenStateRoot = await normalizeRealPathOrResolve(slotStateDir)

      if (platform === 'boss') {
        const preRiskProbe = await inspectBossSessionProbeRiskFiles(
          [frozenStateRoot, frozenStopDir, this.getSlotStateDir(slotKey)],
          frozenStopHash
        )
        if (preRiskProbe.riskPresent) {
          const st = this.getStatus(slotKey)
          return {
            ok: false,
            action: 'verify_and_recover',
            platform,
            accountId: slotId,
            label,
            recovered: false,
            alreadyHealthy: false,
            noAutoOutbound: true,
            state: st.state,
            lockMode: st.lockMode,
            aiCanExecute: false,
            code: 'REAL_PLATFORM_RISK_PRESERVED',
            message: `${label}存在平台风控或安全验证限制记录，已优先保留暂停保护，不可解除。`
          }
        }
      }

      const statusSnapshot = this.getStatus(slotKey)
      const isInMemoryRealRisk =
        statusSnapshot.state === 'intervention_required' &&
        !preSessionStop &&
        isRiskBlockingHoldCode(statusSnapshot.interventionCode) &&
        !/SESSION_INVALID|SESSION_EXPIRED|RELOGIN_REQUIRED|401|UNAUTHORIZED|AUTH/i.test(
          statusSnapshot.interventionCode ?? ''
        )
      if (isInMemoryRealRisk) {
        return {
          ok: false,
          action: 'verify_and_recover',
          platform,
          accountId: slotId,
          label,
          recovered: false,
          alreadyHealthy: false,
          noAutoOutbound: true,
          state: statusSnapshot.state,
          lockMode: statusSnapshot.lockMode,
          aiCanExecute: false,
          code: 'REAL_PLATFORM_RISK_PRESERVED',
          message: `${label}当前因真实平台风控或验证拦截暂停，不可通过对话解除，请先在官方页面完成核验处理。`
        }
      }

      const hadBossCoexistenceWarning = Boolean(
        platform === 'boss' &&
          statusSnapshot.workspaceWarning &&
          /^BOSS_SLOT_COEXISTENCE_MISMATCH$/i.test(statusSnapshot.workspaceWarning.code)
      )

      const hasNonHistoricalWorkspaceWarning = Boolean(
        statusSnapshot.workspaceWarning &&
          (!isWriteLockErrorCode(
            statusSnapshot.workspaceWarning.code,
            statusSnapshot.workspaceWarning.message
          ) ||
            isActiveLiveLockError(
              statusSnapshot.workspaceWarning.code,
              statusSnapshot.workspaceWarning.message,
              { pidAlive: statusSnapshot.workspaceWarning.lockPidAlive ?? null }
            ))
      )

      if (
        preStops.length === 0 &&
        statusSnapshot.state !== 'intervention_required' &&
        statusSnapshot.state !== 'logged_out' &&
        !hadBossCoexistenceWarning &&
        !hasNonHistoricalWorkspaceWarning &&
        statusSnapshot.accountId &&
        statusSnapshot.lastSyncedAt
      ) {
        if (statusSnapshot.workspaceWarning) {
          this.transition(slotKey, { workspaceWarning: null })
        }
        const recentAutoReloginAt = this.lastAutoReloginRecoveredAt.get(slotKey) ?? 0
        const justAutoRecovered =
          recentAutoReloginAt > 0 && this.now() - recentAutoReloginAt <= 10 * 60_000
        if (justAutoRecovered) {
          this.lastAutoReloginRecoveredAt.delete(slotKey)
        }
        return {
          ok: true,
          action: 'verify_and_recover',
          platform,
          accountId: slotId,
          label,
          recovered: justAutoRecovered,
          alreadyHealthy: true,
          noAutoOutbound: true,
          state: statusSnapshot.state,
          lockMode: statusSnapshot.lockMode,
          aiCanExecute: true,
          verifiedAccountName: statusSnapshot.accountName,
          message: justAutoRecovered
            ? `${label}已通过新登录态自动验活并解除本地暂停，当前就绪可直接续跑。`
            : `${label}当前已处于正常可用状态，无需重复恢复。`
        }
      }

      const client = this.protocolClients.get(slotKey)
      if (!client) {
        return {
          ok: false,
          action: 'verify_and_recover',
          platform,
          accountId: slotId,
          label,
          recovered: false,
          alreadyHealthy: false,
          noAutoOutbound: true,
          state: statusSnapshot.state,
          lockMode: statusSnapshot.lockMode,
          aiCanExecute: false,
          code: 'WHOAMI_CLIENT_UNAVAILABLE',
          message: `${label}当前核验通道不可用，已保持原有暂停状态，请稍后再试。`
        }
      }

      // Item #733: If the HR already logged in inside the embedded tab while `mode=auto` was
      // deferred (or a browser source holds fresh cookies) and disk session.json is missing or
      // stale vs `preSessionStop`, atomically stage the candidate snapshot under the same
      // verification barrier & rollback guard as `syncFromBrowserInHumanMode`!
      const stagedCandidate = await this.prepareVerifiedBrowserRecoveryCandidate(
        slotKey,
        platform,
        slotSessionPath,
        preSessionStop
      )
      let stagedSessionSha256: string | null = null
      let committedStagedSession = false
      const restoreStagedSessionIfUncommitted = async (): Promise<void> => {
        if (committedStagedSession || !stagedSessionSha256 || !stagedCandidate) return
        try {
          const curStat = await fs.lstat(slotSessionPath)
          if (curStat.isSymbolicLink() || !curStat.isFile()) return
          const curBytes = await fs.readFile(slotSessionPath)
          const curSha = createHash('sha256').update(curBytes).digest('hex')
          if (curSha !== stagedSessionSha256) return
          const backup = stagedCandidate.preSessionBackup
          if (backup.exists && backup.bytes) {
            const tmpRestore = `${slotSessionPath}.restore-${randomUUID().slice(0, 8)}`
            await fs.writeFile(tmpRestore, backup.bytes, { mode: 0o600 })
            if (process.platform !== 'win32') {
              await fs.chmod(tmpRestore, backup.mode || 0o600).catch(() => undefined)
            }
            await fs.rename(tmpRestore, slotSessionPath)
          } else {
            await fs.unlink(slotSessionPath).catch(() => undefined)
          }
        } catch {
          // Best-effort atomic restore
        }
      }
      const discardRejectedPendingStash = () => {
        if (!stagedCandidate?.fromPendingStash) return
        const currentPending = this.pendingRecoveryBrowserSnapshots.get(slotKey)
        if (currentPending?.cookiesFingerprint === stagedCandidate.cookiesFingerprint) {
          this.pendingRecoveryBrowserSnapshots.delete(slotKey)
        }
      }

      this.slotVerificationInFlight.add(slotKey)
      try {
      if (stagedCandidate) {
        try {
          await syncBrowserSnapshotToPlatformFile({
            platform,
            snapshot: stagedCandidate.snapshot,
            filePath: slotSessionPath,
            forbiddenRoots: this.forbiddenRoots,
            nowMs: this.now(),
            accountSlotId: slotId
          })
          const afterStageStat = await fs.lstat(slotSessionPath)
          if (!afterStageStat.isSymbolicLink() && afterStageStat.isFile()) {
            stagedSessionSha256 = createHash('sha256')
              .update(await fs.readFile(slotSessionPath))
              .digest('hex')
          }
        } catch {
          stagedSessionSha256 = null
        }
      }

      const localSessionSyncedAt = await this.readVerifiedLocalSessionSyncedAt(slotKey).catch(
        () => null
      )
      if (!localSessionSyncedAt) {
        return {
          ok: false,
          action: 'verify_and_recover',
          platform,
          accountId: slotId,
          label,
          recovered: false,
          alreadyHealthy: false,
          noAutoOutbound: true,
          state: statusSnapshot.state,
          lockMode: statusSnapshot.lockMode,
          aiCanExecute: false,
          code: 'CHANNEL_AUTH_REQUIRED',
          message: `${label}尚未检测到本槽有效登录态，请先在官方页面扫码登录当前绑定账号，完成后再告诉我核验恢复。`
        }
      }

      const frozenExpectedUserId = await readBoundExpectedUserId()
      const snapshotFp = await this.computeCurrentSlotSessionFingerprint(slotKey, null)
      const syncEpoch = this.now()

      let whoamiRes: CliExecutionResult<LiepinWhoamiData>
      try {
        whoamiRes = await this.runCoalescedWhoamiProbe(slotKey, platform, client, {
          internalRecoveryProbe: true,
          syncEpoch,
          snapshotFingerprint: snapshotFp,
          ...(preSessionStop ? { probeSessionStop: true } : {})
        })
      } catch {
        const st = this.getStatus(slotKey)
        return {
          ok: false,
          action: 'verify_and_recover',
          platform,
          accountId: slotId,
          label,
          recovered: false,
          alreadyHealthy: false,
          noAutoOutbound: true,
          state: st.state,
          lockMode: st.lockMode,
          aiCanExecute: false,
          code: 'RECOVERY_PROBE_FAILED',
          message: `${label}平台在线核验失败，已保留原暂停状态，请检查网络或官方页面登录状态后重试。`
        }
      }

      if (
        !whoamiRes.ok ||
        whoamiRes.signal.isRiskBlocked ||
        whoamiRes.signal.isAuthLost ||
        isUnauthenticatedWhoamiFailure(whoamiRes)
      ) {
        const isRisk = whoamiRes.signal.isRiskBlocked
        const failCode = isRisk
          ? 'REAL_PLATFORM_RISK_PRESERVED'
          : whoamiRes.errorCode || whoamiRes.signal.code || 'CHANNEL_AUTH_REQUIRED'
        if (
          !isRisk &&
          /^(?:BOSS_RELOGIN_REQUIRED|BOSS_SESSION_INVALID|BOSS_PROBE_ALREADY_ATTEMPTED|BOSS_PROBE_IDENTITY_UNVERIFIED|ZHILIAN_SESSION_INVALID|SESSION_EXPIRED|ACCOUNT_IDENTITY_MISMATCH|LOGIN_IDENTITY_MISMATCH)$/i.test(
            failCode
          )
        ) {
          discardRejectedPendingStash()
        }
        if (!isRisk && !preSessionStop && statusSnapshot.state !== 'intervention_required') {
          this.transition(slotKey, {
            state: 'logged_out',
            accountName: null,
            accountId: null,
            companyName: null,
            quotaSummary: null,
            lastSyncedAt: null,
            interventionKind: null,
            interventionCode: null,
            interventionReason: null,
            workspaceWarning: {
              code: failCode,
              message: `${label}平台当前仍未登录或登录态未生效，请先在官方页面重新扫码登录当前账号，完成后再告诉我核验恢复。`,
              remediation: `请在${label}官方页面重新扫码登录当前绑定账号，完成后直接在对话中告诉 @zp 核验恢复。`
            },
            aiStartedAt: null,
            officialViewLocked: false,
            protocolAllowed: false,
            sessionTurnActive: false
          })
        }
        const st = this.getStatus(slotKey)
        const failMessage = isRisk
          ? `${label}核验返回平台风险或安全验证限制，已保留暂停状态，请先在官方页面完成验证处理。`
          : failCode === 'BOSS_PROBE_ALREADY_ATTEMPTED'
            ? `${label}当前登录凭证已核验过一次仍未通过，已保留原状态；请在左侧「BOSS直聘」内嵌页刷新页面或重新扫码登录，再点击右上角「单向同步登录态」或告诉我核验恢复。`
            : failCode === 'BOSS_RELOGIN_REQUIRED'
              ? `${label}尚未同步到最新登录态，已保留原状态；若已在左侧「BOSS直聘」内嵌页完成扫码登录，请点击该页右上角「单向同步登录态」按钮（或重新扫码）后再告诉我核验恢复。`
              : `${label}平台当前仍未登录或登录态未生效，已保留原状态；请先在官方页面重新扫码登录当前账号，完成后再告诉我核验恢复。`
        return {
          ok: false,
          action: 'verify_and_recover',
          platform,
          accountId: slotId,
          label,
          recovered: false,
          alreadyHealthy: false,
          noAutoOutbound: true,
          state: st.state,
          lockMode: st.lockMode,
          aiCanExecute: false,
          code: failCode,
          message: failMessage
        }
      }

      const rawWhoamiData =
        whoamiRes.data && typeof whoamiRes.data === 'object' && !Array.isArray(whoamiRes.data)
          ? (whoamiRes.data as Record<string, unknown>)
          : null
      if (platform === 'boss') {
        const bossAuthCheck = validateAuthoritativeWhoamiPayload('boss', rawWhoamiData, {
          expectedUserId: frozenExpectedUserId || undefined,
          requireNonEmptyIdentity: true,
          requireNumericBossUserId: true
        })
        if (!bossAuthCheck.ok) {
          const st = this.getStatus(slotKey)
          const failCode = bossAuthCheck.reasonCode ?? 'BOSS_IDENTITY_UNVERIFIED'
          return {
            ok: false,
            action: 'verify_and_recover',
            platform,
            accountId: slotId,
            label,
            recovered: false,
            alreadyHealthy: false,
            noAutoOutbound: true,
            state: st.state,
            lockMode: st.lockMode,
            aiCanExecute: false,
            code: failCode,
            message:
              failCode === 'LOGIN_IDENTITY_MISMATCH'
                ? `${label}核验到的登录账号与当前槽位绑定账号不一致，已拒绝恢复并保留原状态，请在官方页面切回原绑定账号。`
                : failCode === 'BOSS_RISK_CONFIRMATION_REQUIRED'
                  ? `${label}核验检测到平台安全验证/风险标记，已保留暂停状态，请在官方页面完成验证。`
                  : `${label}未能确认有效的平台登录身份，已保留原状态，请先在官方页面重新扫码登录后再通知恢复。`
          }
        }
        if (preSessionStop) {
          const probedObj =
            rawWhoamiData?.probedSessionStop &&
            typeof rawWhoamiData.probedSessionStop === 'object' &&
            !Array.isArray(rawWhoamiData.probedSessionStop)
              ? (rawWhoamiData.probedSessionStop as Record<string, unknown>)
              : null
          const probedStopHash =
            typeof rawWhoamiData?.observedStopHash === 'string' && rawWhoamiData.observedStopHash.trim()
              ? rawWhoamiData.observedStopHash.trim().toLowerCase()
              : typeof probedObj?.observedStopHash === 'string' && probedObj.observedStopHash.trim()
                ? probedObj.observedStopHash.trim().toLowerCase()
                : null
          const probedStopCategory =
            typeof rawWhoamiData?.stopCategory === 'string' && rawWhoamiData.stopCategory.trim()
              ? rawWhoamiData.stopCategory.trim().toLowerCase()
              : typeof probedObj?.stopCategory === 'string' && probedObj.stopCategory.trim()
                ? probedObj.stopCategory.trim().toLowerCase()
                : null
          const probedSlotKey =
            typeof rawWhoamiData?.slotKey === 'string' && rawWhoamiData.slotKey.trim()
              ? rawWhoamiData.slotKey.trim()
              : null
          const probedStateRoot =
            typeof rawWhoamiData?.stateRoot === 'string' && rawWhoamiData.stateRoot.trim()
              ? await normalizeRealPathOrResolve(rawWhoamiData.stateRoot.trim())
              : null
          const probedVerified =
            rawWhoamiData?.probedSessionStop === true || probedObj?.verified === true
          const probeInvalid = Boolean(
            !probedVerified ||
              (rawWhoamiData?.platformStopPreserved !== undefined &&
                rawWhoamiData.platformStopPreserved !== true) ||
              (probedStopCategory && probedStopCategory !== 'session_expired') ||
              (frozenStopHash && probedStopHash && probedStopHash !== frozenStopHash) ||
              (probedSlotKey && probedSlotKey !== slotKey) ||
              (probedStateRoot && probedStateRoot !== frozenStateRoot)
          )
          if (probeInvalid) {
            const st = this.getStatus(slotKey)
            return {
              ok: false,
              action: 'verify_and_recover',
              platform,
              accountId: slotId,
              label,
              recovered: false,
              alreadyHealthy: false,
              noAutoOutbound: true,
              state: st.state,
              lockMode: st.lockMode,
              aiCanExecute: false,
              code: 'BOSS_PROBE_CONTRACT_MISMATCH',
              message: `${label}核验回执与当前槽位或原暂停事件不一致，已拒绝恢复并保留原暂停状态。`
            }
          }
        }
      }

      const whoamiIdentity = extractWhoamiIdentity((whoamiRes.data ?? {}) as Record<string, unknown>)
      if (!whoamiIdentity.accountId) {
        const st = this.getStatus(slotKey)
        return {
          ok: false,
          action: 'verify_and_recover',
          platform,
          accountId: slotId,
          label,
          recovered: false,
          alreadyHealthy: false,
          noAutoOutbound: true,
          state: st.state,
          lockMode: st.lockMode,
          aiCanExecute: false,
          code: 'IDENTITY_UNVERIFIED',
          message: `${label}平台核验未返回权威账号身份，已保留原状态，请先在官方页面确认登录后重试。`
        }
      }
      if (frozenExpectedUserId && whoamiIdentity.accountId !== frozenExpectedUserId) {
        discardRejectedPendingStash()
        const st = this.getStatus(slotKey)
        return {
          ok: false,
          action: 'verify_and_recover',
          platform,
          accountId: slotId,
          label,
          recovered: false,
          alreadyHealthy: false,
          noAutoOutbound: true,
          state: st.state,
          lockMode: st.lockMode,
          aiCanExecute: false,
          code: 'LOGIN_IDENTITY_MISMATCH',
          message: `${label}当前登录账号与原绑定账号不一致，已拒绝跨账号恢复并保留原状态，请在官方页面切回原账号。`
        }
      }

      for (const [otherKey, otherStatus] of this.statuses.entries()) {
        if (otherKey === slotKey) continue
        if (otherStatus.platform !== platform) continue
        if (otherStatus.accountId && otherStatus.accountId === whoamiIdentity.accountId) {
          const st = this.getStatus(slotKey)
          return {
            ok: false,
            action: 'verify_and_recover',
            platform,
            accountId: slotId,
            label,
            recovered: false,
            alreadyHealthy: false,
            noAutoOutbound: true,
            state: st.state,
            lockMode: st.lockMode,
            aiCanExecute: false,
            code: 'DUPLICATE_PLATFORM_ACCOUNT',
            message: `${label}核验到的账号已绑定到同平台其他槽位，已拒绝跨槽恢复并保留原状态。`
          }
        }
      }

      const currentExpectedPost = await readBoundExpectedUserId()
      const currentStateRootPost = await normalizeRealPathOrResolve(slotStateDir)
      if (
        (frozenExpectedUserId && currentExpectedPost !== frozenExpectedUserId) ||
        currentStateRootPost !== frozenStateRoot
      ) {
        const st = this.getStatus(slotKey)
        return {
          ok: false,
          action: 'verify_and_recover',
          platform,
          accountId: slotId,
          label,
          recovered: false,
          alreadyHealthy: false,
          noAutoOutbound: true,
          state: st.state,
          lockMode: st.lockMode,
          aiCanExecute: false,
          code: 'BINDING_CHANGED_DURING_SYNC',
          message: `${label}核验期间检测到账号绑定或状态目录变化，已中止恢复并保留原状态。`
        }
      }

      if (platform === 'boss') {
        const postRiskProbe = await inspectBossSessionProbeRiskFiles(
          [frozenStateRoot, frozenStopDir, this.getSlotStateDir(slotKey)],
          frozenStopHash
        )
        if (postRiskProbe.riskPresent) {
          const st = await this.enterInterventionRequired(
            slotKey,
            postRiskProbe.code || 'BOSS_RISK_CONFIRMATION_REQUIRED',
            `${label}核验提交前检测到新到达的平台风险或验证限制，已优先保留暂停状态。`,
            'risk_or_auth',
            { lastSyncedAt: this.getStatus(slotKey).lastSyncedAt }
          )
          return {
            ok: false,
            action: 'verify_and_recover',
            platform,
            accountId: slotId,
            label,
            recovered: false,
            alreadyHealthy: false,
            noAutoOutbound: true,
            state: st.state,
            lockMode: st.lockMode,
            aiCanExecute: false,
            code: 'NEW_RISK_STOP_DETECTED',
            message: `${label}核验期间出现新的平台风控或安全验证限制，已优先保留暂停状态。`
          }
        }
      }

      const postLockCheck = await inspectBlockingLocksAndWrites()
      if (postLockCheck.blocked) {
        const st = this.getStatus(slotKey)
        return {
          ok: false,
          action: 'verify_and_recover',
          platform,
          accountId: slotId,
          label,
          recovered: false,
          alreadyHealthy: false,
          noAutoOutbound: true,
          state: st.state,
          lockMode: st.lockMode,
          aiCanExecute: false,
          code: postLockCheck.code,
          message: postLockCheck.message!
        }
      }

      let postStops: PlatformStopInspection[] = []
      try {
        postStops = await inspectAllPlatformStopFiles(
          platform,
          this.platformStateRoot,
          stopOpts.accountId,
          explicitSlotStateRoot,
          stopScope
        )
      } catch {
        const st = this.getStatus(slotKey)
        return {
          ok: false,
          action: 'verify_and_recover',
          platform,
          accountId: slotId,
          label,
          recovered: false,
          alreadyHealthy: false,
          noAutoOutbound: true,
          state: st.state,
          lockMode: st.lockMode,
          aiCanExecute: false,
          code: 'PLATFORM_STOP_RECHECK_FAILED',
          message: `${label}提交前复检暂停记录失败，已保守维持暂停状态。`
        }
      }

      if (preSessionStop) {
        const matchedPost = postStops.find(
          (s) =>
            s.isSessionExpiryOnly &&
            (!preSessionStop.rawSha256 || s.rawSha256 === preSessionStop.rawSha256) &&
            (!preSessionStop.fingerprint || s.fingerprint === preSessionStop.fingerprint)
        )
        const anyOtherOrUpgraded = postStops.some((s) => s !== matchedPost)
        if (!matchedPost || anyOtherOrUpgraded) {
          const st = await this.enterInterventionRequired(
            slotKey,
            postStops[0]?.code || 'NEW_RISK_STOP_DETECTED',
            `${label}核验期间检测到暂停记录变化或新增风控限制，已保留最新暂停状态。`,
            'risk_or_auth',
            { lastSyncedAt: this.getStatus(slotKey).lastSyncedAt }
          )
          return {
            ok: false,
            action: 'verify_and_recover',
            platform,
            accountId: slotId,
            label,
            recovered: false,
            alreadyHealthy: false,
            noAutoOutbound: true,
            state: st.state,
            lockMode: st.lockMode,
            aiCanExecute: false,
            code: 'NEW_RISK_STOP_DETECTED',
            message: `${label}核验期间出现新的暂停或风控限制，已保留最新暂停状态。`
          }
        }
        const archivedOk = await this.autoArchiveSessionExpiryStopOnRelogin(slotKey, {
          expectedFingerprint: preSessionStop.fingerprint,
          expectedRawSha256: preSessionStop.rawSha256,
          stopScope
        }).catch(() => false)
        if (!archivedOk) {
          const st = this.getStatus(slotKey)
          return {
            ok: false,
            action: 'verify_and_recover',
            platform,
            accountId: slotId,
            label,
            recovered: false,
            alreadyHealthy: false,
            noAutoOutbound: true,
            state: st.state,
            lockMode: st.lockMode,
            aiCanExecute: false,
            code: 'STOP_ARCHIVE_FAILED',
            message: `${label}归档旧登录失效记录失败或期间出现新暂停，已保留原暂停保护。`
          }
        }
      } else if (postStops.length > 0) {
        const st = await this.enterInterventionRequired(
          slotKey,
          postStops[0]?.code || 'NEW_RISK_STOP_DETECTED',
          `${label}核验期间出现新的平台暂停记录，已优先保留暂停保护。`,
          'risk_or_auth',
          { lastSyncedAt: this.getStatus(slotKey).lastSyncedAt }
        )
        return {
          ok: false,
          action: 'verify_and_recover',
          platform,
          accountId: slotId,
          label,
          recovered: false,
          alreadyHealthy: false,
          noAutoOutbound: true,
          state: st.state,
          lockMode: st.lockMode,
          aiCanExecute: false,
          code: 'NEW_RISK_STOP_DETECTED',
          message: `${label}核验期间出现新的平台暂停记录，已优先保留暂停保护。`
        }
      }

      const remainingStopsAfterArchive = await inspectAllPlatformStopFiles(
        platform,
        this.platformStateRoot,
        stopOpts.accountId,
        explicitSlotStateRoot,
        stopScope
      ).catch(() => [preSessionStop].filter(Boolean) as PlatformStopInspection[])
      if (remainingStopsAfterArchive.length > 0) {
        const st = this.getStatus(slotKey)
        return {
          ok: false,
          action: 'verify_and_recover',
          platform,
          accountId: slotId,
          label,
          recovered: false,
          alreadyHealthy: false,
          noAutoOutbound: true,
          state: st.state,
          lockMode: st.lockMode,
          aiCanExecute: false,
          code: 'PLATFORM_STOP_REMAINS_ON_DISK',
          message: `${label}回读磁盘仍检测到未清除的暂停保护记录，已保守维持暂停状态。`
        }
      }

      // Now that verified session-expiry stop files are gone (0 stops on disk) and no live PID lock exists,
      // auto-audit any corrupt unattributable records and archive dead write locks while preserving
      // candidate-skip markers so subsequent rounds proceed cleanly.
      const postCleanDirs = await this.resolveEffectiveSlotStateDirs(slotKey)
      await Promise.all(
        postCleanDirs.allDirs.map((dirPath) =>
          auditAndSkipCorruptOrUnattributableHistory(dirPath, {
            platform,
            workspaceDir: slotWorkspace,
            now: this.now,
            isPidAlive: this.isPidAlive,
            archivedBy: 'dsh-verify-and-recover-post-archive',
            archiveDeadWriteLocks: true
          }).catch(() => undefined)
        )
      )

      if (platform === 'boss' && hadBossCoexistenceWarning && this.recruitingSkillsPath) {
        const coexIssue = await reverifyBossChatCoexistenceReceiptForSlot({
          stateRoot: slotStateDir,
          slotKey,
          userId: whoamiIdentity.accountId,
          expectedUserId: frozenExpectedUserId || whoamiIdentity.accountId,
          recruitingSkillsPath: this.recruitingSkillsPath,
          reason: `chat-recovery:${options.reason.slice(0, 80)}`,
          actor: options.callerBotHandle ? `bot:@${options.callerBotHandle}` : 'bot:@zp'
        })
        if (!coexIssue.ok) {
          const st = this.getStatus(slotKey)
          return {
            ok: false,
            action: 'verify_and_recover',
            platform,
            accountId: slotId,
            label,
            recovered: false,
            alreadyHealthy: false,
            noAutoOutbound: true,
            state: st.state,
            lockMode: st.lockMode,
            aiCanExecute: false,
            code: 'BOSS_SLOT_COEXISTENCE_MISMATCH',
            message: `${label}身份已核验但共存凭证复核未通过，已保留原有受限状态。`
          }
        }
      }

      committedStagedSession = true
      if (stagedCandidate) {
        this.lastSnapshots.set(slotKey, stagedCandidate.snapshot)
      }
      this.pendingRecoveryBrowserSnapshots.delete(slotKey)
      this.hydratedDiskSessions.delete(slotKey)

      if (platform === 'boss' && slotWorkspace) {
        const cfgObj = await readJsonObjectOrNull(
          path.join(slotWorkspace, '招聘配置', 'boss', '当前配置.json')
        ).catch(() => null)
        const pathsObj =
          cfgObj?.paths && typeof cfgObj.paths === 'object' && !Array.isArray(cfgObj.paths)
            ? (cfgObj.paths as Record<string, unknown>)
            : null
        const dataRootRel = pickNonEmptyString(pathsObj?.dataRoot) ?? path.join('招聘档案', 'boss')
        await pruneEmptyDshBossScratchDirsBeforeLedgerInit(
          path.resolve(slotWorkspace, dataRootRel)
        ).catch(() => undefined)
      }

      const nowIso = new Date(this.now()).toISOString()
      const resolvedAccountName =
        whoamiIdentity.accountName ??
        statusSnapshot.accountName ??
        `${platformDisplayName(platform)}账号`
      const nextStatus = this.transition(slotKey, {
        state: 'human_gui',
        accountId: whoamiIdentity.accountId,
        accountName: resolvedAccountName,
        companyName: whoamiIdentity.companyName ?? statusSnapshot.companyName,
        lastSyncedAt: nowIso,
        interventionKind: null,
        interventionCode: null,
        interventionReason: null,
        interventionDetails: null,
        workspaceWarning: null,
        aiStartedAt: null,
        officialViewLocked: false,
        protocolAllowed: false
      })

      const recoveryIncidentId = preSessionStop?.fingerprint
        ? `chat_recover:${slotKey}:${preSessionStop.fingerprint}`
        : `chat_recover:${slotKey}:${syncEpoch}`
      this.lastRecoveryIncidentBySlot.set(slotKey, {
        incidentId: recoveryIncidentId,
        syncedAt: nowIso
      })
      this.onPlatformRecovered?.({
        platform,
        accountId: slotId,
        slotKey,
        scope: 'session_stop',
        incidentId: recoveryIncidentId
      })

      return {
        ok: true,
        action: 'verify_and_recover',
        platform,
        accountId: slotId,
        label,
        recovered: true,
        alreadyHealthy: false,
        noAutoOutbound: true,
        state: nextStatus.state,
        lockMode: nextStatus.lockMode,
        aiCanExecute: true,
        verifiedAccountName: resolvedAccountName,
        message: `${label}已核验同一账号身份正常且无新增平台限制，本地历史暂停已恢复可用（未自动发起任何新的外联消息）。`
      }
      } finally {
        await restoreStagedSessionIfUncommitted()
        this.slotVerificationInFlight.delete(slotKey)
      }
    } finally {
      this.slotChatRecoveryInFlight.delete(slotKey)
    }
  }

  async reverifyBossSlotCoexistence(
    accountId?: string,
    options: { reason?: string; actor?: string } = {}
  ): Promise<
    ReverifyBossCoexistenceResult & {
      slotKey: ChannelSlotKey
      accountId: string
    }
  > {
    const resolved = this.resolveSlotTarget('boss', accountId)
    const slotKey = resolved.slotKey
    const targetAccountId = resolved.slotId
    const slotSessionPath = this.getPlatformSessionPath(slotKey)
    const slotDir = slotSessionPath
      ? path.dirname(path.resolve(expandHomeDir(slotSessionPath)))
      : this.getSlotStateDir(slotKey)
    const slotWorkspace = this.getSlotWorkspaceDir(slotKey) ?? this.hrWorkspace
    if (!this.recruitingSkillsPath) {
      return {
        ok: false,
        status: 'blocked',
        reason: 'PROTOCOL_SOURCE_UNAVAILABLE',
        slotKey,
        accountId: targetAccountId,
        detail: '未配置 recruitingSkillsPath，无法校验 BOSS 共存协议基线。'
      }
    }

    const status = this.getStatus('boss', targetAccountId)
    if (status.state === 'intervention_required') {
      return {
        ok: false,
        status: 'blocked',
        reason: 'PLATFORM_STOP_PRESENT',
        preservedExisting: true,
        slotKey,
        accountId: targetAccountId,
        detail: '当前 BOSS 槽位处于人工介入/暂停保护状态，禁止执行共存复验，旧凭证已原样保留。'
      }
    }

    const stopOpts = this.getSlotStopOptions(slotKey)
    const stopScope = await this.resolveSlotStopScope(slotKey)
    const checkCurrentStopOrRisk = async (): Promise<string | null> => {
      try {
        const activeStop = await inspectPlatformStopFile(
          'boss',
          this.platformStateRoot,
          stopOpts.accountId,
          stopOpts.explicitSlotStateRoot,
          stopScope
        )
        if (activeStop) {
          return activeStop.summary || '当前 BOSS 槽位存在平台停机/登录失效保护记录，禁止执行共存复验，旧凭证已原样保留。'
        }
      } catch {
        return '读取当前 BOSS 槽位停机保护记录失败，保守拒绝共存复验并原样保留旧凭证。'
      }
      const pr = await inspectBossSessionProbeRiskFiles([slotDir, this.getSlotStateDir(slotKey)])
      if (pr.riskPresent) {
        return '当前 BOSS 槽位存在风险限制记录，禁止执行共存复验，旧凭证已原样保留。'
      }
      return null
    }

    const preRiskDetail = await checkCurrentStopOrRisk()
    if (preRiskDetail) {
      return {
        ok: false,
        status: 'blocked',
        reason: 'PLATFORM_STOP_PRESENT',
        preservedExisting: true,
        slotKey,
        accountId: targetAccountId,
        detail: preRiskDetail
      }
    }

    const readBoundBossExpectedUserId = async (): Promise<string> => {
      if (!slotWorkspace) return ''
      try {
        const rawCfg = await fs.readFile(
          path.join(slotWorkspace, '招聘配置', 'boss', '当前配置.json'),
          'utf8'
        )
        const parsed = JSON.parse(rawCfg) as Record<string, unknown> | null
        const acc = parsed?.account as Record<string, unknown> | undefined
        if (acc?.expectedUserId != null) {
          return String(acc.expectedUserId).trim()
        }
      } catch {
        // Workspace config may not exist yet before first bind
      }
      return ''
    }

    const expectedUserId = await readBoundBossExpectedUserId()

    const client = this.protocolClients.get(slotKey)
    if (!client) {
      return {
        ok: false,
        status: 'blocked',
        reason: 'WHOAMI_CLIENT_UNAVAILABLE',
        preservedExisting: true,
        slotKey,
        accountId: targetAccountId,
        detail: '当前 BOSS 槽位缺少在线核验通道，禁止在未核验身份的情况下替换共存凭证，旧凭证已原样保留。'
      }
    }

    const whoRes = await client.whoami()
    if (!whoRes.ok || whoRes.signal.isRiskBlocked || whoRes.signal.isAuthLost) {
      const failReason = whoRes.signal.isRiskBlocked
        ? 'PLATFORM_STOP_PRESENT'
        : whoRes.errorCode === 'BOSS_SESSION_INVALID' ||
            whoRes.errorCode === 'ACCOUNT_IDENTITY_CONFLICT' ||
            whoRes.errorCode === 'ACCOUNT_IDENTITY_MISSING' ||
            whoRes.errorCode === 'LOGIN_IDENTITY_MISMATCH' ||
            whoRes.errorCode === 'SESSION_EXPIRED'
          ? whoRes.errorCode
          : 'BOSS_IDENTITY_UNVERIFIED'
      const failDetail =
        whoRes.errorMessage ||
        whoRes.signal.chineseReason ||
        'BOSS 当前槽位未登录或权威身份核验失败，旧凭证已原样保留，请先完成本账号正规登录后再核验。'
      if (whoRes.signal.isRiskBlocked) {
        await this.enterInterventionRequired(
          slotKey,
          whoRes.errorCode || whoRes.signal.code || 'BOSS_RISK_CONFIRMATION_REQUIRED',
          failDetail,
          'risk_or_auth',
          { lastSyncedAt: this.getStatus(slotKey).lastSyncedAt }
        )
      } else {
        // Item #558 R2 fix: NEVER leave stale `human_gui` / `logged_in` / `healthy` / `schedulable=true`
        // after coexistence re-verification fails with unauthenticated / unverified / conflicting identity
        // (whether or not a legacy wrong-slot coexistence receipt existed on disk!).
        this.transition(slotKey, {
          state: 'logged_out',
          accountName: null,
          accountId: null,
          companyName: null,
          quotaSummary: null,
          lastSyncedAt: null,
          interventionKind: null,
          interventionCode: null,
          interventionReason: null,
          workspaceWarning: {
            code: failReason,
            message: failDetail,
            remediation: '请在 BOSS 官方页面确认已登录当前绑定账号，完成后在对话中告诉 @zp 核验恢复。'
          },
          aiStartedAt: null,
          officialViewLocked: false,
          protocolAllowed: false,
          sessionTurnActive: false
        })
      }
      return {
        ok: false,
        status: 'blocked',
        reason: failReason,
        preservedExisting: true,
        slotKey,
        accountId: targetAccountId,
        detail: failDetail
      }
    }

    const authCheck = validateAuthoritativeWhoamiPayload('boss', whoRes.data, {
      expectedUserId: expectedUserId || null,
      requireNonEmptyIdentity: true,
      requireNumericBossUserId: true
    })
    if (!authCheck.ok || !authCheck.accountId) {
      const failReason = authCheck.isRiskBlocked
        ? 'PLATFORM_STOP_PRESENT'
        : authCheck.reasonCode ?? 'BOSS_IDENTITY_UNVERIFIED'
      const failDetail =
        authCheck.detail ?? 'BOSS 当前槽位身份核验未通过权威一致性校验，旧凭证已原样保留。'
      if (authCheck.isRiskBlocked) {
        await this.enterInterventionRequired(
          slotKey,
          authCheck.reasonCode ?? 'BOSS_RISK_CONFIRMATION_REQUIRED',
          failDetail,
          'risk_or_auth',
          { lastSyncedAt: this.getStatus(slotKey).lastSyncedAt }
        )
      } else {
        this.transition(slotKey, {
          state: 'logged_out',
          accountName: null,
          accountId: null,
          companyName: null,
          quotaSummary: null,
          lastSyncedAt: null,
          interventionKind: null,
          interventionCode: null,
          interventionReason: null,
          workspaceWarning: {
            code: failReason,
            message: failDetail,
            remediation: '请在 BOSS 官方页面确认已登录当前绑定账号，完成后在对话中告诉 @zp 核验恢复。'
          },
          aiStartedAt: null,
          officialViewLocked: false,
          protocolAllowed: false,
          sessionTurnActive: false
        })
      }
      return {
        ok: false,
        status: 'blocked',
        reason: failReason,
        preservedExisting: true,
        slotKey,
        accountId: targetAccountId,
        detail: failDetail
      }
    }
    const verifiedUserId = authCheck.accountId

    const postExpectedUserId = await readBoundBossExpectedUserId()
    if ((expectedUserId && postExpectedUserId !== expectedUserId) || (postExpectedUserId && postExpectedUserId !== verifiedUserId)) {
      this.transition(slotKey, {
        state: 'logged_out',
        accountName: null,
        accountId: null,
        companyName: null,
        quotaSummary: null,
        lastSyncedAt: null,
        workspaceWarning: {
          code: 'LOGIN_IDENTITY_MISMATCH',
          message: '复验期间检测到当前槽位绑定账号发生变化或不匹配，已中止替换并原样保留旧凭证。',
          remediation: '请在 BOSS 官方页面切回原绑定账号，完成后在对话中告诉 @zp 核验恢复。'
        },
        officialViewLocked: false,
        protocolAllowed: false,
        sessionTurnActive: false
      })
      return {
        ok: false,
        status: 'blocked',
        reason: 'USER_ID_MISMATCH',
        preservedExisting: true,
        slotKey,
        accountId: targetAccountId,
        detail: '复验期间检测到当前槽位绑定账号发生变化或不匹配，已中止替换并原样保留旧凭证。'
      }
    }
    const postRiskDetail = await checkCurrentStopOrRisk()
    if (postRiskDetail) {
      return {
        ok: false,
        status: 'blocked',
        reason: 'PLATFORM_STOP_PRESENT',
        preservedExisting: true,
        slotKey,
        accountId: targetAccountId,
        detail: postRiskDetail
      }
    }

    const res = await reverifyBossChatCoexistenceReceiptForSlot({
      stateRoot: slotDir,
      userId: verifiedUserId,
      expectedUserId: postExpectedUserId || verifiedUserId,
      recruitingSkillsPath: this.recruitingSkillsPath,
      slotKey,
      requireExplicitSlotKey: true,
      reason: options.reason,
      actor: options.actor
    })
    if (res.ok) {
      const cur = this.getStatus(slotKey)
      this.transition(slotKey, {
        state: 'human_gui',
        accountId: verifiedUserId,
        accountName: authCheck.accountName ?? cur.accountName ?? `BOSS直聘账号 (${verifiedUserId})`,
        companyName: authCheck.companyName ?? cur.companyName,
        lastSyncedAt: new Date(this.now()).toISOString(),
        interventionKind: null,
        interventionCode: null,
        interventionReason: null,
        workspaceWarning:
          cur.workspaceWarning?.code === 'BOSS_SLOT_COEXISTENCE_MISMATCH' ||
          (cur.workspaceWarning?.code &&
            /SESSION_INVALID|IDENTITY_UNVERIFIED|IDENTITY_CONFLICT|IDENTITY_MISSING|LOGIN_IDENTITY_MISMATCH|SESSION_EXPIRED/i.test(
              cur.workspaceWarning.code
            ))
            ? null
            : cur.workspaceWarning,
        officialViewLocked: false,
        protocolAllowed: false
      })
    }
    return {
      ...res,
      slotKey,
      accountId: targetAccountId
    }
  }

  /**
   * Item #540: Strictly 0-network local acknowledgment of a multi-device 401 collision warning.
   * Uses cross-process per-slot locking (`account-diagnostics.lock`), validated bound state-dir
   * resolution, strict corrupt-file preservation (NEVER wipes invalid JSON), monotonic
   * `collisionAcknowledgedAt`, and strictly single-slot read-only status refresh (0 sibling touch,
   * NEVER clears hard stops like `100715`).
   */
  async acknowledgeCollisionWarning(
    target: ChannelTarget,
    slotKeyOrOptions?: string | { accountId?: string; slotKey?: string }
  ): Promise<{
    acknowledged: boolean
    collisionAcknowledgedAt: string
    remainingCount: number
    stillActive: boolean
    platform: PlatformId
    accountId: string
    slotKey: ChannelSlotKey
    diagnosticsPath: string
    status: ChannelSessionStatus
  }> {
    let targetPlatform: PlatformId
    let targetExplicitAccountId: string | undefined

    if (typeof target === 'string' && target.includes(':')) {
      const parsedTarget = parseChannelSlotKey(target)
      if (!parsedTarget) {
        throw createCodedError('INVALID_SLOT_KEY', `无效的渠道槽位标识：${target}`)
      }
      targetPlatform = parsedTarget.platform
      targetExplicitAccountId = parsedTarget.accountId
    } else {
      targetPlatform = target as PlatformId
    }

    let slotKeyAccountId: string | undefined
    let explicitAccountId: string | undefined

    if (typeof slotKeyOrOptions === 'string' && slotKeyOrOptions.trim()) {
      const trimmed = slotKeyOrOptions.trim()
      if (trimmed.includes(':')) {
        const parsedSlot = parseChannelSlotKey(trimmed)
        if (!parsedSlot) {
          throw createCodedError('INVALID_SLOT_KEY', `无效的渠道槽位标识：${trimmed}`)
        }
        if (parsedSlot.platform !== targetPlatform) {
          throw createCodedError(
            'INVALID_SLOT_KEY',
            `槽位 ${trimmed} 与目标平台 ${targetPlatform} 不匹配`
          )
        }
        slotKeyAccountId = parsedSlot.accountId
      } else {
        explicitAccountId = trimmed
      }
    } else if (slotKeyOrOptions && typeof slotKeyOrOptions === 'object') {
      const rawSlotKey =
        typeof slotKeyOrOptions.slotKey === 'string' ? slotKeyOrOptions.slotKey.trim() : ''
      const rawAccountId =
        typeof slotKeyOrOptions.accountId === 'string' ? slotKeyOrOptions.accountId.trim() : ''
      if (rawSlotKey) {
        if (rawSlotKey.includes(':')) {
          const parsedSlot = parseChannelSlotKey(rawSlotKey)
          if (!parsedSlot) {
            throw createCodedError('INVALID_SLOT_KEY', `无效的渠道槽位标识：${rawSlotKey}`)
          }
          if (parsedSlot.platform !== targetPlatform) {
            throw createCodedError(
              'INVALID_SLOT_KEY',
              `槽位 ${rawSlotKey} 与目标平台 ${targetPlatform} 不匹配`
            )
          }
          slotKeyAccountId = parsedSlot.accountId
        } else {
          slotKeyAccountId = rawSlotKey
        }
      }
      if (rawAccountId) {
        explicitAccountId = rawAccountId
      }
    }

    if (slotKeyAccountId && explicitAccountId && slotKeyAccountId !== explicitAccountId) {
      throw createCodedError(
        'SLOT_KEY_ACCOUNT_MISMATCH',
        `slotKey 账号（${slotKeyAccountId}）与 accountId（${explicitAccountId}）不一致。`
      )
    }
    const chosenAccountId = slotKeyAccountId ?? explicitAccountId
    if (targetExplicitAccountId && chosenAccountId && targetExplicitAccountId !== chosenAccountId) {
      throw createCodedError(
        'SLOT_KEY_ACCOUNT_MISMATCH',
        `目标槽位账号（${targetExplicitAccountId}）与参数账号（${chosenAccountId}）不一致。`
      )
    }

    const finalAccountId = chosenAccountId ?? targetExplicitAccountId
    const { platform, slotId, slotKey } = this.resolveSlotTarget(targetPlatform, finalAccountId)
    this.assertPlatformEnabled(platform)

    if (platform !== 'zhilian') {
      throw createCodedError(
        'COLLISION_ACKNOWLEDGE_UNSUPPORTED',
        `平台 ${platform} 当前不支持碰撞诊断消警操作。`
      )
    }

    if (!this.slots.has(slotKey)) {
      throw createCodedError('ACCOUNT_SLOT_NOT_FOUND', `渠道槽位未注册：${slotKey}`)
    }

    const existingInFlight = this.inFlightCollisionAck.get(slotKey)
    if (existingInFlight) {
      return existingInFlight
    }

    const runAck = async () => {
      const slotDir = await this.resolveValidatedZhilianStateDir(slotKey, { strict: true })
      const diagnosticsPath = path.join(slotDir, 'account-diagnostics.json')

      const collisionAcknowledgedAt = await this.withAccountDiagnosticsLock(
        slotDir,
        async ({ verifyLockStillHeld }) => {
          const safeBeforeRead = await assertNoSymlinkPathChain([slotDir], diagnosticsPath)
          if (!safeBeforeRead) {
            throw createCodedError(
              'COLLISION_DIAGNOSTICS_UNSAFE_PATH',
              '碰撞诊断文件路径检测到符号链接或非预期文件类型，已拒绝写入。'
            )
          }

          let existing: Record<string, unknown> | null = null
          try {
            const st = await fs.lstat(diagnosticsPath)
            if (st.isSymbolicLink() || !st.isFile()) {
              throw createCodedError(
                'COLLISION_DIAGNOSTICS_UNSAFE_PATH',
                '碰撞诊断文件路径检测到符号链接或非预期文件类型，已拒绝写入。'
              )
            }
            const rawText = await fs.readFile(diagnosticsPath, 'utf8')
            let parsed: unknown
            try {
              parsed = JSON.parse(rawText)
            } catch {
              throw createCodedError(
                'ACCOUNT_DIAGNOSTICS_CORRUPT',
                '碰撞诊断文件 JSON 已损坏，为防止清空历史记录已拒绝覆盖，请保留原件排查。'
              )
            }
            if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
              throw createCodedError(
                'ACCOUNT_DIAGNOSTICS_CORRUPT',
                '碰撞诊断文件格式异常（非 JSON 对象），为防止清空历史记录已拒绝覆盖。'
              )
            }
            const obj = parsed as Record<string, unknown>
            // Item #540 Round 4 P1-3: Missing or invalid positive integer `version` strictly returns
            // HTTP 409 `ACCOUNT_DIAGNOSTICS_CORRUPT` and preserves original bytes (1:1 with upstream).
            if (
              typeof obj.version !== 'number' ||
              !Number.isSafeInteger(obj.version) ||
              obj.version < 1
            ) {
              throw createCodedError(
                'ACCOUNT_DIAGNOSTICS_CORRUPT',
                '碰撞诊断文件缺失或包含非法 version 字段（须为正整数），为防止清空历史记录已拒绝覆盖。'
              )
            }
            if (obj.kicks401 !== undefined && !Array.isArray(obj.kicks401)) {
              throw createCodedError(
                'ACCOUNT_DIAGNOSTICS_CORRUPT',
                '碰撞诊断文件 kicks401 字段结构异常（非数组），为防止清空历史记录已拒绝覆盖。'
              )
            }
            if (
              obj.accountHistory !== undefined &&
              (!obj.accountHistory ||
                typeof obj.accountHistory !== 'object' ||
                Array.isArray(obj.accountHistory))
            ) {
              throw createCodedError(
                'ACCOUNT_DIAGNOSTICS_CORRUPT',
                '碰撞诊断文件 accountHistory 字段结构异常（非对象），为防止清空历史记录已拒绝覆盖。'
              )
            }
            if (
              obj.acknowledgedEventIds !== undefined &&
              !Array.isArray(obj.acknowledgedEventIds)
            ) {
              throw createCodedError(
                'ACCOUNT_DIAGNOSTICS_CORRUPT',
                '碰撞诊断文件 acknowledgedEventIds 字段结构异常（非数组），为防止清空历史记录已拒绝覆盖。'
              )
            }
            if (
              obj.lastVerifiedOnlineByFingerprint !== undefined &&
              (!obj.lastVerifiedOnlineByFingerprint ||
                typeof obj.lastVerifiedOnlineByFingerprint !== 'object' ||
                Array.isArray(obj.lastVerifiedOnlineByFingerprint))
            ) {
              throw createCodedError(
                'ACCOUNT_DIAGNOSTICS_CORRUPT',
                '碰撞诊断文件 lastVerifiedOnlineByFingerprint 字段结构异常（非对象），为防止清空历史记录已拒绝覆盖。'
              )
            }
            if (
              obj.lastVerifiedOnlineByAccount !== undefined &&
              (!obj.lastVerifiedOnlineByAccount ||
                typeof obj.lastVerifiedOnlineByAccount !== 'object' ||
                Array.isArray(obj.lastVerifiedOnlineByAccount))
            ) {
              throw createCodedError(
                'ACCOUNT_DIAGNOSTICS_CORRUPT',
                '碰撞诊断文件 lastVerifiedOnlineByAccount 字段结构异常（非对象），为防止清空历史记录已拒绝覆盖。'
              )
            }
            existing = obj
          } catch (err) {
            if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
              existing = null
            } else if (
              err &&
              typeof err === 'object' &&
              'code' in err &&
              ((err as { code?: string }).code === 'COLLISION_DIAGNOSTICS_UNSAFE_PATH' ||
                (err as { code?: string }).code === 'ACCOUNT_DIAGNOSTICS_CORRUPT' ||
                (err as { code?: string }).code === 'COLLISION_DIAGNOSTICS_CORRUPT')
            ) {
              throw err
            } else {
              throw createCodedError(
                'COLLISION_DIAGNOSTICS_READ_FAILED',
                `读取碰撞诊断文件失败（${(err as NodeJS.ErrnoException)?.code || 'IO_ERROR'}），已保留原文件未覆盖。`
              )
            }
          }

          const nowMs = this.now()
          const maxAllowedTsMs = nowMs + MAX_COLLISION_CLOCK_SKEW_MS
          // B13 + Item #540 Round 4 P1-3: NEVER propagate or persist a future `collisionAcknowledgedAt` (> nowMs)
          // as a blanket cutoff (which would swallow fresh events arriving at +1s/+2s/+3s!). Clamp watermark strictly
          // to `<= nowMs` and acknowledge currently visible future-skewed & ID-less legacy events via `acknowledgedEventIds`.
          const nextAckMs = nowMs
          const ackIso = new Date(nextAckMs).toISOString()

          const cutoff24hMs = nowMs - 24 * 60 * 60 * 1000
          const activeKickIdSet = new Set<string>()
          const mergedAckIds: string[] = []
          const seenAckIds = new Set<string>()
          const pushAckId = (raw: unknown) => {
            const safeId = normalizeSafeCollisionEventId(raw)
            if (!safeId || seenAckIds.has(safeId)) return
            seenAckIds.add(safeId)
            mergedAckIds.push(safeId)
          }
          if (Array.isArray(existing?.kicks401)) {
            for (const rawKick of existing.kicks401) {
              if (!rawKick || typeof rawKick !== 'object' || Array.isArray(rawKick)) continue
              const kickRec = rawKick as Record<string, unknown>
              const kickTs =
                parseSafeTimestampMs(kickRec.observedAt) ??
                parseSafeTimestampMs(kickRec.occurredAt) ??
                parseSafeTimestampMs(kickRec.stoppedAt) ??
                parseSafeTimestampMs(kickRec.at) ??
                parseSafeTimestampMs(kickRec.createdAt) ??
                parseSafeTimestampMs(kickRec.lastSeenAt)
              if (kickTs === null || kickTs <= cutoff24hMs || kickTs > maxAllowedTsMs) continue
              const safeEventId = normalizeSafeCollisionEventId(kickRec.eventId)
              const legacyKey = computeLegacyCollisionEventKey({
                tsMs: kickTs,
                credentialFingerprint:
                  typeof kickRec.credentialFingerprint === 'string'
                    ? kickRec.credentialFingerprint
                    : null,
                sessionFileSha256:
                  typeof kickRec.sessionFileSha256 === 'string' ? kickRec.sessionFileSha256 : null,
                endpoint: typeof kickRec.endpoint === 'string' ? kickRec.endpoint : null
              })
              if (safeEventId) activeKickIdSet.add(safeEventId)
              activeKickIdSet.add(legacyKey)
              if (kickTs > nextAckMs) {
                if (safeEventId) pushAckId(safeEventId)
                else pushAckId(legacyKey)
              }
            }
          }
          if (Array.isArray(existing?.acknowledgedEventIds)) {
            for (const rawId of existing.acknowledgedEventIds) {
              const safeId = normalizeSafeCollisionEventId(rawId)
              if (!safeId) continue
              if (!activeKickIdSet.has(safeId)) {
                const m = /^(?:zh401_(\d+)_|legacy:(\d+):)/.exec(safeId)
                if (m) {
                  const tsMs = Number(m[1] ?? m[2])
                  if (Number.isFinite(tsMs) && tsMs <= cutoff24hMs) continue
                }
              }
              pushAckId(safeId)
            }
          }
          const preWriteHealth = await inspectZhilianHealthSignals(slotDir, {
            now: () => nowMs,
            overrideAckMs: nextAckMs
          }).catch(() => null)
          if (preWriteHealth?.activeEventIds) {
            for (const id of preWriteHealth.activeEventIds) pushAckId(id)
          }
          const boundedAckIds =
            mergedAckIds.length > MAX_ACKNOWLEDGED_EVENT_IDS
              ? mergedAckIds.slice(mergedAckIds.length - MAX_ACKNOWLEDGED_EVENT_IDS)
              : mergedAckIds

          const nextDiagnostics: Record<string, unknown> = existing
            ? {
                ...existing,
                version: existing.version as number,
                collisionAcknowledgedAt: ackIso,
                ...(boundedAckIds.length > 0 ? { acknowledgedEventIds: boundedAckIds } : {})
              }
            : {
                version: 1,
                kicks401: [],
                accountHistory: {},
                collisionAcknowledgedAt: ackIso,
                ...(boundedAckIds.length > 0 ? { acknowledgedEventIds: boundedAckIds } : {})
              }

          const safeBeforeWrite = await assertNoSymlinkPathChain([slotDir], diagnosticsPath)
          if (!safeBeforeWrite) {
            throw createCodedError(
              'COLLISION_DIAGNOSTICS_UNSAFE_PATH',
              '碰撞诊断文件写入前路径安全复检失败，已中止。'
            )
          }

          await writeJsonFileAtomically0600(diagnosticsPath, nextDiagnostics, {
            beforeRename: verifyLockStillHeld
          })
          return ackIso
        }
      )

      // Strictly single-slot, strictly read-only status recalculation:
      // NEVER scans sibling slots, NEVER calls autoHealZeroSideEffectSlotLocks, NEVER touches any lock file,
      // NEVER leaks sibling bound accounts' stops, NEVER overwrites a concurrent higher-version risk stop
      // (e.g. late-arriving `100715`), and ALWAYS upgrades login-expired intervention to late `100715`!
      const { accountId: stopAccountId, explicitSlotStateRoot } = this.getSlotStopOptions(slotKey)
      const stopScope = await this.resolveSlotStopScope(slotKey)
      let remainingCount = 0
      let stillActive = false
      let nextStatus = this.getStatus(slotKey)

      for (let attempt = 0; attempt < 2; attempt += 1) {
        const versionBeforeRead = this.getStatus(slotKey).statusVersion ?? 0
        const health = await inspectZhilianHealthSignals(slotDir, { now: this.now }).catch(
          () => null
        )
        // Re-inspect disk stops AFTER `inspectZhilianHealthSignals` so any late-arriving `100715`
        // that landed while health signals were being read is ALWAYS seen before writing back!
        const activeDiskStop = await inspectPlatformStopFile(
          platform,
          this.platformStateRoot,
          stopAccountId,
          explicitSlotStateRoot,
          stopScope
        ).catch(() => null)
        remainingCount = health?.collision401Count24h ?? 0
        stillActive = Boolean(health?.multiDeviceCollision)

        const current = this.getStatus(slotKey)
        if ((current.statusVersion ?? 0) !== versionBeforeRead) {
          if (attempt === 0) {
            continue
          }
          // Concurrent transition happened again during retry: do NOT publish a stale version over it
          nextStatus = current
          break
        }

        const currentHasRiskHold = Boolean(
          current.state === 'intervention_required' &&
            (current.workspaceWarning?.isRiskHold === true ||
              isRiskBlockingHoldCode(current.interventionCode) ||
              isRiskBlockingHoldCode(current.workspaceWarning?.code))
        )

        let patch: Partial<ChannelSessionStatus> | null = {}
        // Priority 1 (ALWAYS FIRST, even if already in login-expired `intervention_required`!):
        // Any active hard risk stop on disk (e.g. late `100715` or `risk_or_blocked` 401) MUST win!
        if (activeDiskStop && !activeDiskStop.isSessionExpiryOnly) {
          const stopCode = activeDiskStop.code || activeDiskStop.signal || 'PLATFORM_STOPPED'
          patch = {
            state: 'intervention_required',
            interventionKind: 'risk_or_auth',
            interventionCode: stopCode,
            interventionReason: activeDiskStop.summary,
            workspaceWarning: {
              code: stopCode,
              message: activeDiskStop.summary,
              canClearStop: true,
              isRiskHold: true
            },
            protocolAllowed: false,
            officialViewLocked: false
          }
        } else if (current.state === 'intervention_required') {
          if (current.workspaceWarning?.code === MULTI_DEVICE_COLLISION_SUSPECTED_CODE) {
            patch = {
              workspaceWarning: health?.errorCircuitOpen
                ? {
                    code: health.errorCircuitOpen.code,
                    message: health.errorCircuitOpen.message,
                    remediation: health.errorCircuitOpen.remediation,
                    canClearStop: false,
                    isProtectiveCooldown: true,
                    cooldownUntil: health.errorCircuitOpen.cooldownUntil
                  }
                : stillActive
                  ? current.workspaceWarning
                  : null,
              protocolAllowed: false
            }
          } else if (currentHasRiskHold) {
            // Preserve existing hard risk intervention without overwriting or downgrading it!
            patch = null
          }
        } else if (activeDiskStop && activeDiskStop.isSessionExpiryOnly) {
          // Item #540 Round 2/4 P1-4: Clearing a collision warning MUST NOT display "已同步" when an
          // active unarchived 401 session-expiry stop is still on disk!
          const authCode =
            activeDiskStop.code && activeDiskStop.code !== '401'
              ? activeDiskStop.code
              : 'ZHILIAN_SESSION_INVALID'
          patch = {
            state: 'intervention_required',
            interventionKind: 'risk_or_auth',
            interventionCode: authCode,
            interventionReason:
              activeDiskStop.summary || '历史登录会话已失效（401 / 会话过期），请重新扫码登录。',
            workspaceWarning: health?.errorCircuitOpen
              ? {
                  code: health.errorCircuitOpen.code,
                  message: health.errorCircuitOpen.message,
                  remediation: health.errorCircuitOpen.remediation,
                  canClearStop: false,
                  isProtectiveCooldown: true,
                  cooldownUntil: health.errorCircuitOpen.cooldownUntil
                }
              : stillActive && health?.multiDeviceCollision
                ? {
                    code: health.multiDeviceCollision.code,
                    message: health.multiDeviceCollision.message,
                    remediation: health.multiDeviceCollision.remediation,
                    canClearStop: false
                  }
                : null,
            protocolAllowed: false,
            officialViewLocked: false
          }
        } else if (current.workspaceWarning?.code === MULTI_DEVICE_COLLISION_SUSPECTED_CODE) {
          if (health?.errorCircuitOpen) {
            patch = {
              workspaceWarning: {
                code: health.errorCircuitOpen.code,
                message: health.errorCircuitOpen.message,
                remediation: health.errorCircuitOpen.remediation,
                canClearStop: false,
                isProtectiveCooldown: true,
                cooldownUntil: health.errorCircuitOpen.cooldownUntil
              }
            }
          } else if (!stillActive) {
            patch = {
              workspaceWarning: health?.multiAccountCollision
                ? {
                    code: health.multiAccountCollision.code,
                    message: health.multiAccountCollision.message,
                    remediation: health.multiAccountCollision.remediation,
                    canClearStop: false
                  }
                : null
            }
          }
        }

        if (patch === null) {
          nextStatus = this.getStatus(slotKey)
        } else {
          nextStatus = this.transition(slotKey, patch)
        }
        break
      }

      return {
        acknowledged: true,
        collisionAcknowledgedAt,
        remainingCount,
        stillActive,
        platform,
        accountId: slotId,
        slotKey,
        diagnosticsPath,
        status: nextStatus
      }
    }

    const ackPromise = runAck().finally(() => {
      if (this.inFlightCollisionAck.get(slotKey) === ackPromise) {
        this.inFlightCollisionAck.delete(slotKey)
      }
    })
    this.inFlightCollisionAck.set(slotKey, ackPromise)
    return ackPromise
  }

  /**
   * 0-network, read-only disk refresh of residual dead-PID write locks and unresolved intents
   * across enabled channel slots so `ChannelBrowserTab` always surfaces the reconcile button
   * even after subprocess crashes or cold startup hydration.
   */
  async refreshResidualLockWarnings(options?: {
    platforms?: PlatformId[]
    force?: boolean
    throttleMs?: number
  }): Promise<void> {
    const throttleMs = options?.throttleMs ?? 2_000
    const nowMs = this.now()
    const allowedPlatforms = options?.platforms ? new Set(options.platforms) : null
    const slotKeys = [...this.slots.keys()].filter((slotKey) => {
      const parsed = parseChannelSlotKey(slotKey)
      if (!parsed) return false
      if (allowedPlatforms && !allowedPlatforms.has(parsed.platform)) return false
      if (getChannelDescriptor(parsed.platform).availability !== 'enabled') return false
      if (this.isPlatformDisabled(parsed.platform)) return false
      return true
    })

    await Promise.all(
      slotKeys.map(async (slotKey) => {
        if (!options?.force) {
          const lastAt = this.lastResidualLockInspectAt.get(slotKey)
          if (lastAt !== undefined && nowMs - lastAt < throttleMs) return
        }
        const current = this.getStatus(slotKey)
        const versionAtStart = current.statusVersion ?? 0
        const isBusyWithLiveTurn =
          current.sessionTurnActive === true ||
          current.state === 'syncing_to_ai' ||
          current.state === 'pausing_ai' ||
          (this.platformMutexCounts.get(slotKey) ?? 0) > 0 ||
          this.activeTaskByPlatform.has(slotKey)
        if (isBusyWithLiveTurn) {
          return
        }
        const parsedSlot = parseChannelSlotKey(slotKey)
        let healedZhilianFalseAlarmStop = false
        if (parsedSlot?.platform === 'zhilian') {
          healedZhilianFalseAlarmStop = await this.autoHealZhilianFalseAlarmStopsForSlot(
            slotKey
          ).catch(() => false)
          if (healedZhilianFalseAlarmStop) {
            const { accountId, explicitSlotStateRoot } = this.getSlotStopOptions(slotKey)
            const stopScope = await this.resolveSlotStopScope(slotKey)
            const remainingStop = await inspectPlatformStopFile(
              'zhilian',
              this.platformStateRoot,
              accountId,
              explicitSlotStateRoot,
              stopScope
            ).catch(() => null)
            const afterHeal = this.getStatus(slotKey)
            const afterBusy =
              afterHeal.sessionTurnActive === true ||
              afterHeal.state === 'syncing_to_ai' ||
              afterHeal.state === 'pausing_ai' ||
              (this.platformMutexCounts.get(slotKey) ?? 0) > 0 ||
              this.activeTaskByPlatform.has(slotKey)
            if (!remainingStop && !afterBusy && (afterHeal.statusVersion ?? 0) === versionAtStart) {
              if (afterHeal.state === 'intervention_required') {
                this.transition(slotKey, {
                  state: 'human_gui',
                  interventionKind: null,
                  interventionCode: null,
                  interventionReason: null,
                  interventionDetails: null,
                  workspaceWarning: null,
                  officialViewLocked: false,
                  protocolAllowed: false
                })
              } else if (
                afterHeal.workspaceWarning &&
                (afterHeal.workspaceWarning.canClearStop ||
                  afterHeal.workspaceWarning.isRiskHold ||
                  isPlatformStopError(
                    afterHeal.workspaceWarning.code,
                    afterHeal.workspaceWarning.message
                  ))
              ) {
                this.transition(slotKey, { workspaceWarning: null })
              }
            }
          }
        }
        const refreshedCurrent = this.getStatus(slotKey)
        if (!healedZhilianFalseAlarmStop && (refreshedCurrent.statusVersion ?? 0) !== versionAtStart) {
          return
        }
        if (refreshedCurrent.state === 'intervention_required') {
          return
        }
        const existingWarn = refreshedCurrent.workspaceWarning
        if (existingWarn) {
          const isStopOrCooldown =
            Boolean(existingWarn.canClearStop) ||
            Boolean(existingWarn.isProtectiveCooldown) ||
            isPlatformStopError(existingWarn.code, existingWarn.message)
          if (isStopOrCooldown) return
        }

        // Item #540 Round 2/4 P1-5: Snapshot slot statusVersion BEFORE async disk read so a stale
        // read can NEVER publish outdated disk warnings as a higher statusVersion after a concurrent
        // state transition (e.g. `acknowledgeCollisionWarning` advancing version 1 -> 2).
        const versionBeforeRead = refreshedCurrent.statusVersion ?? 0
        this.lastResidualLockInspectAt.set(slotKey, nowMs)
        const residualWarning = await this.inspectResidualLockOrUnresolvedWarning(slotKey)
        // Item #540 Round 4 P1-4: Also check for an active unarchived 401 session-expiry stop on disk
        // while slot is `human_gui` so forced polling NEVER leaves an unarchived 401 displaying "已同步".
        let activeDiskStopOnPoll: PlatformStopInspection | null = null
        let bossProbeRiskOnPoll: BossSessionProbeRiskInspection | null = null
        if (parsedSlot && refreshedCurrent.state === 'human_gui') {
          const { accountId: pollAccId, explicitSlotStateRoot: pollStateRoot } =
            this.getSlotStopOptions(slotKey)
          const pollScope = await this.resolveSlotStopScope(slotKey)
          activeDiskStopOnPoll = await inspectPlatformStopFile(
            parsedSlot.platform,
            this.platformStateRoot,
            pollAccId,
            pollStateRoot,
            pollScope
          ).catch(() => null)
          if (parsedSlot.platform === 'boss') {
            bossProbeRiskOnPoll = await inspectBossSessionProbeRiskFiles(
              [
                this.getSlotStateDir(slotKey),
                path.dirname(path.resolve(expandHomeDir(this.getPlatformSessionPath(slotKey)))),
                activeDiskStopOnPoll ? path.dirname(activeDiskStopOnPoll.filePath) : null
              ],
              activeDiskStopOnPoll?.rawSha256 ?? null
            )
          }
        }

        // Re-check latest state AND version after async disk I/O so stale reads are strictly discarded
        const latest = this.getStatus(slotKey)
        if ((latest.statusVersion ?? 0) !== versionBeforeRead) {
          return
        }
        const latestBusy =
          latest.sessionTurnActive === true ||
          latest.state === 'syncing_to_ai' ||
          latest.state === 'pausing_ai' ||
          (this.platformMutexCounts.get(slotKey) ?? 0) > 0 ||
          this.activeTaskByPlatform.has(slotKey)
        if (latest.state === 'intervention_required' || latestBusy) {
          return
        }
        if (bossProbeRiskOnPoll?.riskPresent && latest.state === 'human_gui') {
          const riskCode = bossProbeRiskOnPoll.code || 'BOSS_RISK_CONFIRMATION_REQUIRED'
          const riskMsg = '检测到 BOSS 直聘平台风险或验证限制记录，已保留暂停状态，请在官方客户端核对限制与账号状态。'
          this.transition(slotKey, {
            state: 'intervention_required',
            interventionKind: 'risk_or_auth',
            interventionCode: riskCode,
            interventionReason: riskMsg,
            workspaceWarning: {
              code: riskCode,
              message: riskMsg,
              canClearStop: true,
              isRiskHold: true
            },
            officialViewLocked: false,
            protocolAllowed: false
          })
          return
        }
        if (activeDiskStopOnPoll && latest.state === 'human_gui') {
          if (!activeDiskStopOnPoll.isSessionExpiryOnly) {
            const stopCode =
              activeDiskStopOnPoll.code || activeDiskStopOnPoll.signal || 'PLATFORM_STOPPED'
            this.transition(slotKey, {
              state: 'intervention_required',
              interventionKind: 'risk_or_auth',
              interventionCode: stopCode,
              interventionReason: activeDiskStopOnPoll.summary,
              workspaceWarning: {
                code: stopCode,
                message: activeDiskStopOnPoll.summary,
                canClearStop: true,
                isRiskHold: true
              },
              officialViewLocked: false,
              protocolAllowed: false
            })
            return
          }
          const authCode =
            activeDiskStopOnPoll.code && activeDiskStopOnPoll.code !== '401'
              ? activeDiskStopOnPoll.code
              : parsedSlot?.platform === 'zhilian'
                ? 'ZHILIAN_SESSION_INVALID'
                : parsedSlot?.platform === 'boss'
                  ? 'BOSS_SESSION_INVALID'
                  : 'SESSION_EXPIRED'
          this.transition(slotKey, {
            state: 'intervention_required',
            interventionKind: 'risk_or_auth',
            interventionCode: authCode,
            interventionReason: sanitizeSessionExpirySummaryForHr(
              parsedSlot?.platform ?? 'boss',
              activeDiskStopOnPoll.summary
            ),
            workspaceWarning: residualWarning,
            officialViewLocked: false,
            protocolAllowed: false
          })
          return
        }
        const latestWarn = latest.workspaceWarning
        const latestIsManagedHealthOrLock = Boolean(
          latestWarn &&
            (latestWarn.canReconcileStaleLock ||
              latestWarn.code === 'ACCOUNT_LOCK_ACTIVE_PID' ||
              latestWarn.lockPidAlive === true ||
              isActiveLiveLockError(latestWarn.code, latestWarn.message, {
                pidAlive: latestWarn.lockPidAlive ?? null
              }) ||
              isWriteLockErrorCode(latestWarn.code, latestWarn.message) ||
              latestWarn.code === MULTI_DEVICE_COLLISION_SUSPECTED_CODE ||
              latestWarn.code === ZHILIAN_ERROR_CIRCUIT_OPEN_CODE ||
              latestWarn.code === 'ACCOUNT_DIAGNOSTICS_CORRUPT' ||
              latestWarn.code === 'ACCOUNT_DIAGNOSTICS_UNAVAILABLE' ||
              latestWarn.code === 'ACCOUNT_DIAGNOSTICS_UNSAFE_PATH' ||
              latestWarn.code === 'ACCOUNT_DIAGNOSTICS_READ_FAILED' ||
              latestWarn.code === 'BOSS_SLOT_COEXISTENCE_MISMATCH')
        )
        if (residualWarning) {
          if (!latestWarn || latestIsManagedHealthOrLock) {
            const changed =
              !latestWarn ||
              latestWarn.code !== residualWarning.code ||
              latestWarn.message !== residualWarning.message ||
              latestWarn.lockRequestId !== residualWarning.lockRequestId ||
              latestWarn.unresolvedCount !== residualWarning.unresolvedCount ||
              latestWarn.hasActiveLockFile !== residualWarning.hasActiveLockFile
            if (changed) {
              this.transition(slotKey, { workspaceWarning: residualWarning })
            }
          }
        } else if (latestIsManagedHealthOrLock) {
          this.transition(slotKey, { workspaceWarning: null })
        }
      })
    )
  }

  private async inspectResidualLockOrUnresolvedWarning(
    target: ChannelTarget
  ): Promise<ChannelWorkspaceWarning | null> {
    const { platform, slotKey } = this.resolveSlotTarget(target)
    const slotDir = this.getSlotStateDir(slotKey)
    const slotWorkspace = this.getSlotWorkspaceDir(slotKey)
    if (platform === 'zhilian') {
      await this.autoHealZhilianFalseAlarmStopsForSlot(slotKey).catch(() => false)
    }
    const selfHealRes = await autoHealZeroSideEffectSlotLocks(slotDir, {
      platform,
      workspaceDir: slotWorkspace,
      now: this.now,
      isPidAlive: this.isPidAlive,
      archivedBy: 'dsh-layer1-coordinator-self-heal'
    }).catch(() => null)
    const lockInspection =
      selfHealRes?.inspection ??
      (await inspectSlotLocksAndIntents(slotDir, {
        platform,
        workspaceDir: slotWorkspace,
        now: this.now,
        isPidAlive: this.isPidAlive
      }).catch(() => null))
    // Only a live running concurrent PID lock (`activePidLocks`) surfaces an account-level lock warning.
    // Historical unresolved records and dead write locks (`pidAlive !== true`) are handled per-candidate
    // at pre-write time and NEVER upgrade the whole account to UNRESOLVED_REQUESTS / write_blocked!
    if (lockInspection && lockInspection.activePidLocks.length > 0) {
      return buildLockOrUnresolvedWorkspaceWarning(platform, 'ACCOUNT_LOCK_ACTIVE_PID', lockInspection)
    }
    if (platform === 'zhilian') {
      const { accountId: stopAccountId, explicitSlotStateRoot } = this.getSlotStopOptions(slotKey)
      const stopScope = await this.resolveSlotStopScope(slotKey)
      const activeDiskStop = await inspectPlatformStopFile(
        platform,
        this.platformStateRoot,
        stopAccountId,
        explicitSlotStateRoot,
        stopScope
      ).catch(() => null)
      if (activeDiskStop && !activeDiskStop.isSessionExpiryOnly) {
        const stopCode = activeDiskStop.code || activeDiskStop.signal || 'PLATFORM_STOPPED'
        return {
          code: stopCode,
          message: activeDiskStop.summary,
          canClearStop: true,
          isRiskHold: true
        }
      }
      const zhilianHealthDir = await this.resolveValidatedZhilianStateDir(slotKey, { strict: false })
      const health = await inspectZhilianHealthSignals(zhilianHealthDir, { now: this.now }).catch(
        () => null
      )
      if (health?.errorCircuitOpen) {
        return {
          code: health.errorCircuitOpen.code,
          message: health.errorCircuitOpen.message,
          remediation: health.errorCircuitOpen.remediation,
          canClearStop: false,
          isProtectiveCooldown: true,
          cooldownUntil: health.errorCircuitOpen.cooldownUntil
        }
      }
      if (health?.multiDeviceCollision) {
        return {
          code: health.multiDeviceCollision.code,
          message: health.multiDeviceCollision.message,
          remediation: health.multiDeviceCollision.remediation,
          canClearStop: false
        }
      }
      if (health?.diagnosticsUnavailable && health.diagnosticsError) {
        return {
          code: health.diagnosticsError.code,
          message: health.diagnosticsError.message,
          remediation:
            '请排查或人工备份异常的 account-diagnostics.json 文件（系统已保留原件并暂停自动碰撞误报，不会清空历史）。',
          canClearStop: false
        }
      }
      if (health?.multiAccountCollision) {
        return {
          code: health.multiAccountCollision.code,
          message: health.multiAccountCollision.message,
          remediation: health.multiAccountCollision.remediation,
          canClearStop: false
        }
      }
    }
    if (platform === 'boss') {
      const boundExpectedUid = slotWorkspace
        ? await fs
            .readFile(path.join(slotWorkspace, '招聘配置', 'boss', '当前配置.json'), 'utf8')
            .then((rawCfg) => {
              const cfg = JSON.parse(rawCfg) as Record<string, unknown>
              const acc =
                cfg?.account && typeof cfg.account === 'object' && !Array.isArray(cfg.account)
                  ? (cfg.account as Record<string, unknown>)
                  : null
              return typeof acc?.expectedUserId === 'string' && acc.expectedUserId.trim()
                ? acc.expectedUserId.trim()
                : null
            })
            .catch(() => null)
        : null
      const sessionDir = path.dirname(path.resolve(expandHomeDir(this.getPlatformSessionPath(slotKey))))
      const coexCheck = await inspectExistingBossCoexistenceReceiptForSlot({
        stateRoot: sessionDir || slotDir,
        slotKey,
        expectedUserId: boundExpectedUid
      }).catch(() => null)
      if (coexCheck && !coexCheck.ok) {
        return {
          code: 'BOSS_SLOT_COEXISTENCE_MISMATCH',
          message:
            coexCheck.detail ??
            'BOSS 共存收据与当前槽位或账号不匹配，已原样保留旧凭证并阻断外发，请在官方页面确认当前绑定账号登录后，在对话中告诉 @zp 核验恢复。'
        }
      }
    }
    return null
  }

  private async buildEnrichedWorkspaceWarning(
    target: ChannelTarget,
    code: string,
    message: string,
    remediation?: string,
    upstreamDetails?: ChannelUpstreamErrorDetails | null
  ): Promise<ChannelWorkspaceWarning> {
    const { platform, slotKey } = this.resolveSlotTarget(target)
    const { accountId, explicitSlotStateRoot } = this.getSlotStopOptions(slotKey)
    const stopScope = await this.resolveSlotStopScope(slotKey)
    const stopHit = isPlatformStopError(code, message) || isRiskBlockingHoldCode(code)
    const healedFalseAlarmStop =
      platform === 'zhilian' && stopHit
        ? await this.autoHealZhilianFalseAlarmStopsForSlot(slotKey).catch(() => false)
        : false
    const inspection = stopHit
      ? await inspectPlatformStopFile(
          platform,
          this.platformStateRoot,
          accountId,
          explicitSlotStateRoot,
          stopScope
        ).catch(() => null)
      : null
    if (healedFalseAlarmStop && !inspection) {
      return {
        code: 'ZHILIAN_FREE_GREET_STOP_AUTO_HEALED',
        message: '智联官方免费招呼误报暂停记录已由本地零消耗校验静默归档，通道已恢复，无需人工处理。',
        remediation:
          '该记录经本地收据核验为官方免费开聊（0 额度消耗、0 智联币消耗），已自动归档至 resolved-stops/。',
        canClearStop: false,
        isRiskHold: false
      }
    }
    if (!stopHit && !inspection) {
      if (isWriteLockErrorCode(code, message)) {
        const slotDir = this.getSlotStateDir(slotKey)
        const slotWorkspace = this.getSlotWorkspaceDir(slotKey)
        const selfHealRes = await autoHealZeroSideEffectSlotLocks(slotDir, {
          platform,
          workspaceDir: slotWorkspace,
          now: this.now,
          isPidAlive: this.isPidAlive,
          archivedBy: 'dsh-layer1-warning-self-heal'
        }).catch(() => null)
        const lockInspection =
          selfHealRes?.inspection ??
          (await inspectSlotLocksAndIntents(slotDir, {
            platform,
            workspaceDir: slotWorkspace,
            now: this.now,
            isPidAlive: this.isPidAlive
          }).catch(() => null))
        const primaryLock =
          lockInspection?.staleLocks[0] ??
          lockInspection?.suppressedMarkReadLocks[0] ??
          lockInspection?.activePidLocks[0] ??
          null
        const primaryIntent = lockInspection?.allUnresolvedIntents[0] ?? null
        if (
          !primaryLock &&
          !primaryIntent &&
          ((selfHealRes?.healedCount ?? 0) > 0 || isSelfHealingPacingLockReport(code, message))
        ) {
          return {
            code,
            message:
              (selfHealRes?.healedCount ?? 0) > 0
                ? `${platformDisplayName(platform)}已自动静默清理 ${selfHealRes!.healedCount} 个零副作用残留锁，通道已恢复，无需人工处理。`
                : message ||
                  `${platformDisplayName(platform)}存在已退出进程的节流/对账互斥锁，将在下次请求自动回收，无需人工清理。`,
            remediation: '该文件为可自愈的只读/节流或预提交残留锁，系统已自动归档清理，不影响业务写入。',
            canReconcileStaleLock: false
          }
        }
        if (lockInspection) {
          return buildLockOrUnresolvedWorkspaceWarning(platform, code, lockInspection, message)
        }
        const label = platformDisplayName(platform)
        const isLivePid = isActiveLiveLockError(code, message)
        return {
          code,
          message: isLivePid
            ? message || `${label}当前有活跃进程持有账号写锁，等待其自然结束后即可继续。`
            : message || `${label}存在历史结果不明写入记录，仅按候选人粒度跳过对应人选，不影响账号其他任务。`,
          remediation: isLivePid
            ? '当前任务执行完成后写锁会自动释放，无需人工清锁。'
            : '账号保持健康可正常调度；对应候选人已自动防重跳过，无需暂停整号。',
          canReconcileStaleLock: false,
          lockOperation: null,
          lockRequestId: null,
          lockPidAlive: isLivePid ? true : false,
          lockHasSubmission: null
        }
      }
      return { code, message, remediation }
    }
    const label = platformDisplayName(platform)
    const isAccountHold = /ACCOUNT_ON_HOLD|WORKSPACE_ON_HOLD|账号处于暂停状态/i.test(
      `${code} ${message}`
    )
    const holdDetailMatch = !inspection
      ? /[（(]([A-Z0-9_]{4,})[）)]/.exec(message)
      : null
    const detailSummary =
      inspection?.summary ||
      (holdDetailMatch?.[1] && holdDetailMatch[1] !== 'ACCOUNT_ON_HOLD'
        ? `历史保护原因：${holdDetailMatch[1]}`
        : isAccountHold
          ? '账号保护暂停记录'
          : '平台暂停记录')
    const stopUpstreamDetails =
      upstreamDetails ?? (inspection ? sanitizeUpstreamDetails(inspection.raw) : null)
    const isRiskHold = Boolean(
      (inspection && !inspection.isSessionExpiryOnly) ||
        isRiskBlockingHoldCode(code) ||
        (holdDetailMatch?.[1] && isRiskBlockingHoldCode(holdDetailMatch[1]))
    )
    const friendlyMessage = inspection?.isSessionExpiryOnly
      ? `${label}上次登录已过期，系统已自动暂停访问。请在官方页面确认已重新登录后，直接在对话中告诉 @zp 核验恢复。`
      : `${label}之前触发了安全暂停保护（${detailSummary}），已暂时停止自动访问。`
    const friendlyRemediation = isRiskHold
      ? `当前处于平台安全验证或风控保护暂停，不可直接跳过；请先在官方页面或官方 App 确认账号正常、完成安全验证并等待充分冷却后，再在对话中向 @zp 反馈进展。`
      : `请先确认${label}官方页面可正常浏览、无验证码或风控限制弹窗，确认后直接在对话中告诉 @zp 核验恢复。`
    return {
      code,
      message: friendlyMessage,
      remediation: friendlyRemediation,
      canClearStop: true,
      isRiskHold,
      ...(stopUpstreamDetails ? { upstreamDetails: stopUpstreamDetails } : {}),
      stopReasonSummary: detailSummary,
      stopObservedAt: inspection?.observedAt ?? null
    }
  }

  /**
   * HR recovery from platform-stop.json / risk hold (strictly scoped to one account slot).
   * For risk holds (`LIEPIN_REJECTED`, `LIEPIN_RISK_BLOCKED`, rate-limit/captcha stops),
   * NEVER immediately fires `whoami` after clearing — instead writes cookies locally (if provided)
   * and enforces a 15~30s `postClearCooldownUntil` silent cooldown before any probe/action is allowed!
   */
  async clearPlatformStopAndVerify(
    target: ChannelTarget,
    options: {
      note?: string
      snapshot?: BrowserSessionSnapshot
      accountId?: string
    } = {}
  ): Promise<{
    status: ChannelSessionStatus
    archived: boolean
    archivedPath: string | null
    postClearCooldownUntil?: string | null
    /** A07: Exact stop event IDs / hashes cleared by this operation (for version-bound watcher recovery). */
    clearedEventId?: string | null
    clearedStopHash?: string | null
    clearedEventIds?: string[]
    clearedStopHashes?: string[]
  }> {
    const { platform, slotKey } = this.resolveSlotTarget(target, options.accountId)
    this.assertPlatformEnabled(platform)
    this.assertNotLockedByAiSession(slotKey)

    return this.runWithPlatformMutex(
      slotKey,
      async () => {
        this.assertNotLockedByAiSession(slotKey)
        const { accountId, explicitSlotStateRoot } = this.getSlotStopOptions(slotKey)
        const slotDir = this.getSlotStateDir(slotKey)
        const slotWorkspace = this.getSlotWorkspaceDir(slotKey)
        const prevStatus = this.getStatus(slotKey)
        const label = platformDisplayName(platform)
        const reason =
          options.note?.trim() ||
          `HR 在 DSH 桌面端${label}页确认已在独立浏览器/官方 App 核验账号状态并等待冷却，解除安全暂停`

        // A07 + Item #540 Round 4 P0-2 (all 4 variants) & P0-3 & P0-4:
        // 1. Serialize all state transitions on `post-clear-cooldown.json` via per-slot `post-clear-op.lock`.
        // 2. Fail closed if reading `post-clear-cooldown.json` throws non-ENOENT (`EIO`/corrupt).
        // 3. Reject cross-instance concurrent clear (`CLEAR_ALREADY_IN_PROGRESS`, HTTP 409) without
        //    touching or deleting the first instance's `clearing` marker.
        // 4. Idempotently reuse an unexpired `cooldown` when no new active stops exist on disk
        //    (and preserve `Math.max(existingCooldownUntilMs, newUntilMs)` whenever a new clear runs!).
        // 5. Pre-inspect ALL target stops BEFORE archiving so partial archive `EIO` after removing
        //    any risk stop NEVER deletes protection — instead upgrades/retains disk protection!
        // 6. Pass `--account-id` & `--disallow-risk-upgrade` to Zhilian CLI, NEVER swallow
        //    `workspaceClearHold` failures into HTTP 200, and handle `NEW_RISK_STOP_DETECTED` cleanly.
        const withPostClearLock = <T>(fn: () => Promise<T>): Promise<T> =>
          withDirectoryFileLock(
            slotDir,
            'post-clear-op.lock',
            {
              timeoutCode: 'POST_CLEAR_LOCK_TIMEOUT',
              timeoutMessage: '解除平台暂停操作锁正被另一实例占用，请稍后重试。',
              unsafeCode: 'POST_CLEAR_COOLDOWN_PERSIST_FAILED',
              isPidAlive: this.isPidAlive
            },
            fn
          )

        const stopScope = await this.resolveSlotStopScope(slotKey)
        const ownerToken = `${this.serverInstanceId}:${randomUUID()}`
        let existingCooldownUntilMs = 0
        let preClearStops: PlatformStopInspection[] = []
        const expectedStopsByPath = new Map<
          string,
          { rawSha256: string | null; fingerprint: string | null }
        >()
        const expectedPreflightEventIds = new Set<string>()
        const expectedPreflightStopHashes = new Set<string>()
        let preClearIsRisk = false
        let idempotentReuseUntilMs = 0
        let wroteClearingMarker = false

        await withPostClearLock(async () => {
          const initialPersisted = this.readPersistedPostClearStateSync(slotKey)
          if (initialPersisted.status === 'read_error') {
            this.transitionPostClearReadErrorPause(slotKey, initialPersisted)
            throw createCodedError(initialPersisted.code, initialPersisted.message)
          }
          if (initialPersisted.status === 'clearing' || this.slotClearingInProgress.has(slotKey)) {
            throw createCodedError(
              'CLEAR_ALREADY_IN_PROGRESS',
              '该账号已有正在进行中的解除暂停操作，请等待其完成并保持静默冷静期。'
            )
          }
          const nowBeforeClear = this.now()
          const memCooldownUntilMs = this.slotPostClearCooldownUntil.get(slotKey) ?? 0
          const diskCooldownUntilMs =
            initialPersisted.status === 'cooldown' ? initialPersisted.untilMs : 0
          existingCooldownUntilMs = Math.max(
            memCooldownUntilMs > nowBeforeClear ? memCooldownUntilMs : 0,
            diskCooldownUntilMs > nowBeforeClear ? diskCooldownUntilMs : 0
          )

          preClearStops = await inspectAllPlatformStopFiles(
            platform,
            this.platformStateRoot,
            accountId,
            explicitSlotStateRoot,
            stopScope
          )

          // A07: Freeze exact per-path expected stop hashes BEFORE writing the `'clearing'` marker
          // so any stop created or upgraded (e.g. 401 -> 100715) during `persistPostClearClearingMarkerToDisk`
          // is NEVER claimed, archived, or folded into watcher alert clearing!
          for (const preItem of preClearStops) {
            const normPath = path.resolve(preItem.filePath)
            expectedStopsByPath.set(normPath, {
              rawSha256: preItem.rawSha256 ?? null,
              fingerprint: preItem.fingerprint ?? null
            })
            const rawObj =
              preItem.raw && typeof preItem.raw === 'object' && !Array.isArray(preItem.raw)
                ? (preItem.raw as Record<string, unknown>)
                : null
            if (typeof rawObj?.eventId === 'string' && rawObj.eventId.trim()) {
              expectedPreflightEventIds.add(rawObj.eventId.trim())
            }
            if (typeof preItem.rawSha256 === 'string' && preItem.rawSha256.trim()) {
              expectedPreflightStopHashes.add(preItem.rawSha256.trim().toLowerCase())
            }
          }

          // Variant 1 (idempotent reuse): active unexpired cooldown + NO new stops on disk -> reuse directly!
          if (preClearStops.length === 0 && existingCooldownUntilMs > nowBeforeClear) {
            idempotentReuseUntilMs = existingCooldownUntilMs
            return
          }

          const preClearHasRiskStop = preClearStops.some((item) => !item.isSessionExpiryOnly)
          preClearIsRisk = Boolean(
            preClearHasRiskStop ||
              existingCooldownUntilMs > nowBeforeClear ||
              prevStatus.workspaceWarning?.isRiskHold === true ||
              isRiskBlockingHoldCode(prevStatus.interventionCode) ||
              isRiskBlockingHoldCode(prevStatus.workspaceWarning?.code)
          )

          await this.persistPostClearClearingMarkerToDisk(
            slotKey,
            ownerToken,
            existingCooldownUntilMs
          )
          wroteClearingMarker = true
          this.slotClearingInProgress.add(slotKey)
        })

        const clearedEventIdSet = new Set<string>()
        const clearedStopHashSet = new Set<string>()
        const recordClearedStopIdentity = (
          item?: { raw?: unknown; rawSha256?: string | null; fingerprint?: string | null } | null
        ): void => {
          if (!item) return
          const rawObj =
            item.raw && typeof item.raw === 'object' && !Array.isArray(item.raw)
              ? (item.raw as Record<string, unknown>)
              : null
          const evId =
            typeof rawObj?.eventId === 'string' && rawObj.eventId.trim()
              ? rawObj.eventId.trim()
              : null
          if (evId) clearedEventIdSet.add(evId)
          if (typeof item.rawSha256 === 'string' && item.rawSha256.trim()) {
            clearedStopHashSet.add(item.rawSha256.trim())
          }
        }
        const buildClearedIdentityMeta = () => {
          const clearedEventIds = [...clearedEventIdSet]
          const clearedStopHashes = [...clearedStopHashSet]
          return {
            ...(clearedEventIds.length > 0 ? { clearedEventId: clearedEventIds[0], clearedEventIds } : {}),
            ...(clearedStopHashes.length > 0
              ? { clearedStopHash: clearedStopHashes[0], clearedStopHashes }
              : {})
          }
        }

        const commitAfterNoLateStop = async <T>(
          commitFn: () => T,
          opts?: {
            persistProtectiveCooldown?: boolean
          }
        ): Promise<T> => {
          let remainingStops: PlatformStopInspection[] = []
          let committed: { value: T } | null = null
          try {
            // A07: Serialize final commit-zone stop check AND memory-state transition together
            // under the same per-slot `platform-stop.lock` AFTER all cooldown persistence /
            // session sync / whoami async I/O completes!
            await withDirectoryFileLock(
              slotDir,
              'platform-stop.lock',
              {
                timeoutCode: 'PLATFORM_STOP_LOCK_TIMEOUT',
                timeoutMessage: '平台停机目录锁被占用，无法完成最终停机复检，已 fail-closed 维持人工介入。',
                unsafeCode: 'PLATFORM_STOP_RECHECK_FAILED',
                isPidAlive: this.isPidAlive
              },
              async () => {
                remainingStops = await inspectAllPlatformStopFiles(
                  platform,
                  this.platformStateRoot,
                  accountId,
                  explicitSlotStateRoot,
                  stopScope
                )
                if (remainingStops.length === 0) {
                  committed = { value: commitFn() }
                }
              }
            )
          } catch (recheckErr) {
            const errMsg =
              recheckErr instanceof Error && recheckErr.message
                ? recheckErr.message
                : '解除暂停最终复检磁盘停机记录失败，已 fail-closed 维持人工介入状态。'
            const errCode =
              (recheckErr as { code?: string })?.code || 'PLATFORM_STOP_RECHECK_FAILED'
            this.transition(slotKey, {
              state: 'intervention_required',
              interventionKind: 'risk_or_auth',
              interventionCode: errCode,
              interventionReason: errMsg,
              workspaceWarning: {
                code: errCode,
                message: errMsg,
                remediation: '请检查平台状态目录权限与停机文件完整性后重试解除暂停。',
                canClearStop: true,
                isRiskHold: true
              },
              officialViewLocked: false,
              protocolAllowed: false
            })
            throw createCodedError(errCode, errMsg)
          }
          if (committed) {
            return (committed as { value: T }).value
          }
          const lateStop =
            remainingStops.find((item) => !item.isSessionExpiryOnly) ?? remainingStops[0] ?? null
          if (!lateStop) {
            return commitFn()
          }

          const effectiveStopCode = lateStop.code || lateStop.signal || 'NEW_RISK_STOP_DETECTED'
          const conflictMsg = `解除暂停提交前检测到新到达或尚未清除的平台风控/停机记录（${effectiveStopCode}），已中止恢复并维持人工介入保护。`
          let protectiveUntilIso: string | null = null
          if (opts?.persistProtectiveCooldown !== false) {
            const protectiveMs = pickRandomInRangeMs(this.postClearCooldownRangeMs)
            const curUntil = Math.max(
              existingCooldownUntilMs,
              this.slotPostClearCooldownUntil.get(slotKey) ?? 0
            )
            const protectiveUntilMs = Math.max(
              curUntil,
              protectiveMs > 0 ? this.now() + protectiveMs : 0
            )
            protectiveUntilIso =
              protectiveUntilMs > 0 ? new Date(protectiveUntilMs).toISOString() : null
            if (protectiveUntilMs > 0) {
              this.slotPostClearCooldownUntil.set(slotKey, protectiveUntilMs)
              await withPostClearLock(() =>
                this.persistPostClearCooldownToDisk(slotKey, protectiveUntilMs, ownerToken)
              ).catch(() => undefined)
            }
          }
          const stopWarning = await this.buildEnrichedWorkspaceWarning(
            slotKey,
            effectiveStopCode,
            conflictMsg
          )
          this.transition(slotKey, {
            state: 'intervention_required',
            ...(protectiveUntilIso ? { postClearCooldownUntil: protectiveUntilIso } : {}),
            interventionKind: 'risk_or_auth',
            interventionCode: effectiveStopCode,
            interventionReason: stopWarning.message,
            workspaceWarning: {
              ...stopWarning,
              canClearStop: true,
              isRiskHold: true
            },
            officialViewLocked: false,
            protocolAllowed: false
          })
          throw createCodedError('NEW_RISK_STOP_DETECTED', conflictMsg)
        }

        if (idempotentReuseUntilMs > 0) {
          this.slotPostClearCooldownUntil.set(slotKey, idempotentReuseUntilMs)
          const postClearCooldownUntil = new Date(idempotentReuseUntilMs).toISOString()
          let syncedAt: string | null
          if (options.snapshot) {
            this.lastSnapshots.set(slotKey, options.snapshot)
            syncedAt = await this.performOneWayBrowserSync(slotKey, options.snapshot, {
              deferNetworkTokenExchange: true
            }).catch(() => null)
          } else {
            syncedAt = await this.readVerifiedLocalSessionSyncedAt(slotKey)
          }
          const status = await commitAfterNoLateStop(
            () => {
              const latestStatus = this.getStatus(slotKey)
              return latestStatus.state === 'intervention_required'
                ? this.transition(slotKey, {
                    lastSyncedAt: syncedAt,
                    postClearCooldownUntil,
                    protocolAllowed: false
                  })
                : this.transition(slotKey, {
                    state: 'human_gui',
                    lastSyncedAt: syncedAt,
                    postClearCooldownUntil,
                    interventionKind: null,
                    interventionCode: null,
                    interventionReason: null,
                    interventionDetails: null,
                    workspaceWarning: null,
                    officialViewLocked: false,
                    protocolAllowed: false
                  })
            },
            { persistProtectiveCooldown: false }
          )
          return {
            status,
            archived: false,
            archivedPath: null,
            postClearCooldownUntil,
            ...buildClearedIdentityMeta()
          }
        }

        let keepPersistedMarkerOnError = preClearIsRisk
        let anyRiskStopRemoved = false
        let archiveRes: {
          archived: boolean
          archivedPath: string | null
          inspection: PlatformStopInspection | null
          inspections: PlatformStopInspection[]
          newStopDetected?: boolean
          newRiskStopDetected?: boolean
          conflictReason?: string | null
        } = { archived: false, archivedPath: null, inspection: null, inspections: [] }
        let client: ChannelProtocolClient | undefined
        let cliArchivedCount = 0

        const restoreExistingCooldownOrClearOwned = async () => {
          await withPostClearLock(async () => {
            if (existingCooldownUntilMs > this.now()) {
              this.slotPostClearCooldownUntil.set(slotKey, existingCooldownUntilMs)
              await this.persistPostClearCooldownToDisk(
                slotKey,
                existingCooldownUntilMs,
                ownerToken
              ).catch(() => undefined)
            } else if (wroteClearingMarker && !keepPersistedMarkerOnError && !anyRiskStopRemoved) {
              await this.clearOwnedClearingMarkerFromDisk(slotKey, ownerToken).catch(
                () => undefined
              )
            }
          }).catch(() => undefined)
        }

        try {
          archiveRes = await archivePlatformStopFile(platform, {
            archivedBy: 'hr-ui-confirmed',
            reason,
            stateRootOverride: this.platformStateRoot,
            accountId,
            explicitSlotStateRoot,
            scope: stopScope,
            expectedStopsByPath,
            onStopArchived: (item) => {
              // A07: ONLY record events that matched the frozen preflight snapshot AND were actually archived!
              recordClearedStopIdentity(item)
              if (!item.isSessionExpiryOnly) {
                anyRiskStopRemoved = true
                keepPersistedMarkerOnError = true
              }
            }
          })

          if (archiveRes.newStopDetected || archiveRes.newRiskStopDetected || archiveRes.conflictReason) {
            keepPersistedMarkerOnError = true
            const protectiveMs = pickRandomInRangeMs(this.postClearCooldownRangeMs)
            const protectiveUntilMs = Math.max(
              existingCooldownUntilMs,
              protectiveMs > 0 ? this.now() + protectiveMs : 0
            )
            const protectiveUntilIso =
              protectiveUntilMs > 0 ? new Date(protectiveUntilMs).toISOString() : null
            if (protectiveUntilMs > 0) {
              this.slotPostClearCooldownUntil.set(slotKey, protectiveUntilMs)
              await withPostClearLock(() =>
                this.persistPostClearCooldownToDisk(slotKey, protectiveUntilMs, ownerToken)
              ).catch(() => undefined)
            }
            const newCode =
              archiveRes.inspection?.code ||
              archiveRes.inspection?.signal ||
              'NEW_RISK_STOP_DETECTED'
            const newMsg =
              '解除暂停期间检测到平台新写入的停机保护记录，已保留最新停机证据与人工介入状态，请核查后重试。'
            this.transition(slotKey, {
              state: 'intervention_required',
              postClearCooldownUntil: protectiveUntilIso,
              interventionKind: 'risk_or_auth',
              interventionCode: 'NEW_RISK_STOP_DETECTED',
              interventionReason: newMsg,
              workspaceWarning: {
                code: newCode,
                message: newMsg,
                remediation: '请先在官方页面确认最新风控或登录状态后重试解除暂停。',
                canClearStop: true,
                isRiskHold: true
              },
              officialViewLocked: false,
              protocolAllowed: false
            })
            throw createCodedError('NEW_RISK_STOP_DETECTED', newMsg)
          }

          // Item #540 Round 2 P0-C & Round 4 P0-3: Classify by HIGHEST-RISK stop across ALL archived stops
          // (bound-dir 100715 & stopCategory='risk_or_blocked' 401 NEVER masked by plain 401!).
          const anyArchivedRiskStop = archiveRes.inspections.some(
            (item) => !item.isSessionExpiryOnly
          )
          let isRiskClear = Boolean(
            preClearIsRisk ||
              anyArchivedRiskStop ||
              (archiveRes.inspection && !archiveRes.inspection.isSessionExpiryOnly)
          )
          if (isRiskClear) {
            keepPersistedMarkerOnError = true
          }

          const resolvedCliAccountId =
            stopScope.targetAccountId?.trim() ||
            this.getStatus(slotKey).accountId?.trim() ||
            preClearStops
              .map((s) => extractStopRecordAccountId(s.raw))
              .find((id): id is string => Boolean(id)) ||
            null

          client = this.protocolClients.get(slotKey)
          let cliPostClearUntilMs = 0
          let newRiskDetectedFromCli: {
            code: string
            message: string
          } | null = null
          if (
            (platform === 'liepin' ||
              platform === 'boss' ||
              platform === 'zhilian' ||
              platform === '51job') &&
            client?.workspaceClearHold
          ) {
            let clearRes: CliExecutionResult<Record<string, unknown>> | undefined
            try {
              clearRes = await client.workspaceClearHold(reason, slotWorkspace ?? undefined, {
                humanVerified: true,
                ...(platform === 'zhilian' && resolvedCliAccountId
                  ? { accountId: resolvedCliAccountId }
                  : {}),
                // A07: Host has ALREADY archived all frozen preflight stops via `archivePlatformStopFile`
                // before invoking Zhilian CLI! Always pass `disallowRiskUpgrade: true` (regardless of
                // whether the initial stop was 401 OR hard 100715) so the secondary CLI sweep can NEVER
                // claim/unlink a late-arriving new risk stop!
                ...(platform === 'zhilian' ? { disallowRiskUpgrade: true } : {})
              })
            } catch (clearErr) {
              await restoreExistingCooldownOrClearOwned()
              const errMsg =
                clearErr instanceof Error && clearErr.message
                  ? clearErr.message
                  : `${label}工作区解除暂停执行异常，已保留原警告与暂停状态。`
              const errCode =
                (clearErr as { code?: string })?.code || 'WORKSPACE_CLEAR_HOLD_FAILED'
              this.transition(slotKey, {
                state: 'intervention_required',
                interventionKind: 'risk_or_auth',
                interventionCode: errCode,
                interventionReason: errMsg,
                workspaceWarning: prevStatus.workspaceWarning ?? {
                  code: errCode,
                  message: errMsg,
                  remediation: '请检查工作区权限与 CLI 状态后重试解除暂停。',
                  canClearStop: true,
                  isRiskHold: true
                },
                officialViewLocked: false,
                protocolAllowed: false
              })
              throw createCodedError(errCode, errMsg)
            }
            const clearResCode = String(
              clearRes?.errorCode ?? clearRes?.signal?.code ?? ''
            )
              .trim()
              .toUpperCase()
            if (clearRes && !clearRes.ok && clearResCode === 'NEW_RISK_STOP_DETECTED') {
              const errData =
                clearRes.data && typeof clearRes.data === 'object' && !Array.isArray(clearRes.data)
                  ? (clearRes.data as Record<string, unknown>)
                  : null
              const errDetails =
                errData?.details &&
                typeof errData.details === 'object' &&
                !Array.isArray(errData.details)
                  ? (errData.details as Record<string, unknown>)
                  : null
              const detectedList = Array.isArray(errDetails?.detectedRiskStops)
                ? (errDetails.detectedRiskStops as Array<Record<string, unknown>>)
                : []
              const firstDetected = detectedList[0]
              const rawDetectedCode =
                firstDetected?.normalizedCode ?? firstDetected?.code ?? null
              const detectedCode =
                rawDetectedCode !== null &&
                rawDetectedCode !== undefined &&
                String(rawDetectedCode).trim()
                  ? String(rawDetectedCode).trim()
                  : 'NEW_RISK_STOP_DETECTED'
              newRiskDetectedFromCli = {
                code: detectedCode,
                message:
                  clearRes.errorMessage ||
                  '清除停机过程中检测到新到达的平台风控/拦截停机记录，已中止清除并保留停机文件，请转入人工核验与风控冷静期处理。'
              }
            } else if (clearRes && clearRes.ok === false) {
              await restoreExistingCooldownOrClearOwned()
              const errCode = clearRes.errorCode || 'WORKSPACE_CLEAR_HOLD_FAILED'
              const errMsg =
                clearRes.errorMessage ||
                `${label}工作区解除暂停返回失败（${errCode}），已保留原警告与人工介入状态。`
              this.transition(slotKey, {
                state: 'intervention_required',
                interventionKind: 'risk_or_auth',
                interventionCode: errCode,
                interventionReason: errMsg,
                workspaceWarning: prevStatus.workspaceWarning ?? {
                  code: errCode,
                  message: errMsg,
                  remediation: '请核查工作区暂停状态与磁盘文件后重试解除暂停。',
                  canClearStop: true,
                  isRiskHold: true
                },
                officialViewLocked: false,
                protocolAllowed: false
              })
              throw createCodedError(errCode, errMsg)
            } else if (
              clearRes?.data &&
              typeof clearRes.data === 'object' &&
              !Array.isArray(clearRes.data)
            ) {
              const resData = clearRes.data as Record<string, unknown>
              const rawCliUntil = resData.postClearCooldownUntil
              if (typeof rawCliUntil === 'string' && rawCliUntil.trim()) {
                const parsedMs = Date.parse(rawCliUntil.trim())
                if (Number.isFinite(parsedMs) && parsedMs > this.now()) {
                  cliPostClearUntilMs = parsedMs
                }
              }
              const normalizeCliStopHash = (rawVal: unknown): string | null => {
                if (typeof rawVal !== 'string') return null
                const trimmed = rawVal.trim().toLowerCase()
                if (!trimmed) return null
                return trimmed.startsWith('sha256:')
                  ? trimmed.slice('sha256:'.length).trim() || null
                  : trimmed
              }
              const archivedList = Array.isArray(resData.archived) ? resData.archived : []
              cliArchivedCount = archivedList.length
              for (const entry of archivedList) {
                if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue
                const rec = entry as Record<string, unknown>
                // A07: Strictly verify EVERY CLI-archived stop entry against the frozen preflight
                // snapshot (`expectedStopsByPath` / `expectedPreflightStopHashes` / `expectedPreflightEventIds`).
                // Support real bundled Zhilian CLI fields (`observedStopHash`, `stopFileFingerprint`
                // with `sha256:` prefix, `originalFile`/`path`) alongside `eventId`/`stopHash`/`rawSha256`.
                // Any entry whose path or version cannot be proven to match preflight fails closed
                // as `NEW_RISK_STOP_DETECTED` and is NEVER folded into watcher clear scope!
                const recEventId =
                  typeof rec.eventId === 'string' && rec.eventId.trim() ? rec.eventId.trim() : null
                const recObservedHash = normalizeCliStopHash(rec.observedStopHash)
                const recFallbackHash =
                  normalizeCliStopHash(rec.stopHash) ?? normalizeCliStopHash(rec.rawSha256)
                const recFingerprintHash = normalizeCliStopHash(rec.stopFileFingerprint)
                const recHash = recObservedHash ?? recFallbackHash ?? recFingerprintHash
                const internalHashConflict = Boolean(
                  recObservedHash && recFingerprintHash && recObservedHash !== recFingerprintHash
                )
                const recPathRaw =
                  typeof rec.originalFile === 'string' && rec.originalFile.trim()
                    ? rec.originalFile.trim()
                    : typeof rec.path === 'string' && rec.path.trim()
                      ? rec.path.trim()
                      : null
                const expectedByPath = recPathRaw
                  ? expectedStopsByPath.get(path.resolve(recPathRaw)) ?? null
                  : null
                const matchesPreflightEvent = Boolean(
                  recEventId && expectedPreflightEventIds.has(recEventId)
                )
                const matchesPreflightHash = Boolean(
                  recHash &&
                    (expectedByPath
                      ? Boolean(
                          expectedByPath.rawSha256 &&
                            expectedByPath.rawSha256.trim().toLowerCase() === recHash
                        )
                      : expectedPreflightStopHashes.has(recHash))
                )
                const pathConflict = Boolean(
                  recPathRaw &&
                    (!expectedByPath ||
                      (expectedByPath.rawSha256 &&
                        (!recHash ||
                          expectedByPath.rawSha256.trim().toLowerCase() !== recHash)))
                )
                const eventConflict = Boolean(recEventId && !matchesPreflightEvent)
                const hashConflict = Boolean(recHash && !matchesPreflightHash)
                const unverifiedVersion = !matchesPreflightEvent && !matchesPreflightHash
                if (
                  pathConflict ||
                  eventConflict ||
                  hashConflict ||
                  internalHashConflict ||
                  unverifiedVersion
                ) {
                  const recCode =
                    typeof rec.code === 'string' || typeof rec.code === 'number'
                      ? String(rec.code).trim()
                      : 'NEW_RISK_STOP_DETECTED'
                  newRiskDetectedFromCli = {
                    code: recCode || 'NEW_RISK_STOP_DETECTED',
                    message:
                      '解除暂停过程中 CLI 归档了预检快照之外或版本无法核实的新停机记录，已中止恢复并维持人工介入保护。'
                  }
                  continue
                }
                if (matchesPreflightEvent && recEventId) {
                  clearedEventIdSet.add(recEventId)
                }
                if (matchesPreflightHash && recHash) {
                  clearedStopHashSet.add(recHash)
                }
              }
              const cliArchivedRisk = archivedList.some((entry) => {
                if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return false
                const rec = entry as Record<string, unknown>
                if (rec.isRiskHold === true) return true
                if (
                  typeof rec.stopCategory === 'string' &&
                  rec.stopCategory.trim().toLowerCase() === 'risk_or_blocked'
                ) {
                  return true
                }
                const recCode =
                  typeof rec.code === 'string' || typeof rec.code === 'number'
                    ? String(rec.code).trim()
                    : null
                return Boolean(recCode && isRiskBlockingHoldCode(recCode))
              })
              if (cliArchivedRisk) {
                isRiskClear = true
                keepPersistedMarkerOnError = true
              }
            }
          }

          // A07: UNCONDITIONALLY re-inspect ALL stop sources for this slot BEFORE committing recovery
          // (regardless of whether the initial stop was 401 or ALREADY a hard risk stop like 100715!).
          // Any late-arriving risk stop, changed stop version, or unreadable stop file MUST fail
          // closed with `NEW_RISK_STOP_DETECTED` / read error, keeping `intervention_required` and
          // preventing HTTP-side watcher alert clearing!
          if (!newRiskDetectedFromCli) {
            let remainingStopsAfterClear: PlatformStopInspection[] = []
            try {
              remainingStopsAfterClear = await inspectAllPlatformStopFiles(
                platform,
                this.platformStateRoot,
                accountId,
                explicitSlotStateRoot,
                stopScope
              )
            } catch (recheckErr) {
              const errMsg =
                recheckErr instanceof Error && recheckErr.message
                  ? recheckErr.message
                  : '解除暂停后复检磁盘停机记录失败，已 fail-closed 维持人工介入状态。'
              const errCode =
                (recheckErr as { code?: string })?.code || 'PLATFORM_STOP_RECHECK_FAILED'
              this.transition(slotKey, {
                state: 'intervention_required',
                interventionKind: 'risk_or_auth',
                interventionCode: errCode,
                interventionReason: errMsg,
                workspaceWarning: {
                  code: errCode,
                  message: errMsg,
                  remediation: '请检查平台状态目录权限与停机文件完整性后重试解除暂停。',
                  canClearStop: true,
                  isRiskHold: true
                },
                officialViewLocked: false,
                protocolAllowed: false
              })
              throw createCodedError(errCode, errMsg)
            }
            const lateRiskStop =
              remainingStopsAfterClear.find((item) => !item.isSessionExpiryOnly) ??
              remainingStopsAfterClear[0] ??
              null
            if (lateRiskStop) {
              newRiskDetectedFromCli = {
                code: lateRiskStop.code || lateRiskStop.signal || 'NEW_RISK_STOP_DETECTED',
                message: `解除暂停期间检测到新到达或尚未清除的平台风控/停机记录（${lateRiskStop.code || lateRiskStop.signal || 'RISK_STOP'}），已中止恢复并维持人工介入保护。`
              }
            }
          }

          if (newRiskDetectedFromCli) {
            keepPersistedMarkerOnError = true
            const protectiveMs = pickRandomInRangeMs(this.postClearCooldownRangeMs)
            const protectiveUntilMs = Math.max(
              existingCooldownUntilMs,
              protectiveMs > 0 ? this.now() + protectiveMs : 0
            )
            const protectiveUntilIso =
              protectiveUntilMs > 0 ? new Date(protectiveUntilMs).toISOString() : null
            if (protectiveUntilMs > 0) {
              this.slotPostClearCooldownUntil.set(slotKey, protectiveUntilMs)
              await withPostClearLock(() =>
                this.persistPostClearCooldownToDisk(slotKey, protectiveUntilMs, ownerToken)
              ).catch(() => undefined)
            }
            const lateDiskStop = await inspectPlatformStopFile(
              platform,
              this.platformStateRoot,
              accountId,
              explicitSlotStateRoot,
              stopScope
            ).catch(() => null)
            const effectiveStopCode =
              (lateDiskStop && !lateDiskStop.isSessionExpiryOnly
                ? lateDiskStop.code || lateDiskStop.signal
                : null) || newRiskDetectedFromCli.code
            const stopWarning = await this.buildEnrichedWorkspaceWarning(
              slotKey,
              effectiveStopCode,
              newRiskDetectedFromCli.message
            )
            this.transition(slotKey, {
              state: 'intervention_required',
              postClearCooldownUntil: protectiveUntilIso,
              interventionKind: 'risk_or_auth',
              interventionCode: effectiveStopCode,
              interventionReason: stopWarning.message,
              workspaceWarning: {
                ...stopWarning,
                canClearStop: true,
                isRiskHold: true
              },
              officialViewLocked: false,
              protocolAllowed: false
            })
            throw createCodedError('NEW_RISK_STOP_DETECTED', newRiskDetectedFromCli.message)
          }

          // A07 + Item #290 / #540: Preserve `Math.max(existingCooldownUntilMs, localCooldownUntilMs, cliPostClearUntilMs)`!
          // Repeated calls on an active cooldown MUST NEVER delete or shorten the persisted cooldown!
          if (
            isRiskClear ||
            cliPostClearUntilMs > this.now() ||
            existingCooldownUntilMs > this.now()
          ) {
            keepPersistedMarkerOnError = true
            const cooldownMs = isRiskClear
              ? pickRandomInRangeMs(this.postClearCooldownRangeMs)
              : 0
            const localCooldownUntilMs = cooldownMs > 0 ? this.now() + cooldownMs : 0
            const effectiveCooldownUntilMs = Math.max(
              existingCooldownUntilMs,
              localCooldownUntilMs,
              cliPostClearUntilMs
            )
            const postClearCooldownUntil =
              effectiveCooldownUntilMs > this.now()
                ? new Date(effectiveCooldownUntilMs).toISOString()
                : null
            if (effectiveCooldownUntilMs > this.now()) {
              this.slotPostClearCooldownUntil.set(slotKey, effectiveCooldownUntilMs)
              try {
                await withPostClearLock(() =>
                  this.persistPostClearCooldownToDisk(slotKey, effectiveCooldownUntilMs, ownerToken)
                )
              } catch (persistErr) {
                const errMsg =
                  persistErr instanceof Error && persistErr.message
                    ? persistErr.message
                    : '解封后静默冷静期状态写盘失败，已保持安全暂停状态。'
                this.transition(slotKey, {
                  state: 'intervention_required',
                  postClearCooldownUntil,
                  interventionKind: 'risk_or_auth',
                  interventionCode: 'POST_CLEAR_COOLDOWN_PERSIST_FAILED',
                  interventionReason: errMsg,
                  workspaceWarning: {
                    code: 'POST_CLEAR_COOLDOWN_PERSIST_FAILED',
                    message: errMsg,
                    remediation: '请检查本机磁盘空间与状态目录写入权限后重试解除暂停。',
                    canClearStop: true,
                    isRiskHold: true
                  },
                  officialViewLocked: false,
                  protocolAllowed: false
                })
                throw persistErr
              }
            } else if (wroteClearingMarker) {
              this.slotPostClearCooldownUntil.delete(slotKey)
              await withPostClearLock(() =>
                this.clearOwnedClearingMarkerFromDisk(slotKey, ownerToken)
              ).catch(() => undefined)
            }

            let syncedAt: string | null
            if (options.snapshot) {
              this.lastSnapshots.set(slotKey, options.snapshot)
              syncedAt = await this.performOneWayBrowserSync(slotKey, options.snapshot, {
                deferNetworkTokenExchange: true
              }).catch(() => null)
            } else {
              syncedAt = await this.readVerifiedLocalSessionSyncedAt(slotKey)
            }
            // A07: Final commit-zone stop recheck + state transition atomically under `platform-stop.lock`
            // AFTER cooldown persistence AND session sync!
            const status = await commitAfterNoLateStop(
              () => {
                this.lastWhoamiTransportFailureAt.delete(slotKey)
                return this.transition(slotKey, {
                  state: 'human_gui',
                  lastSyncedAt: syncedAt,
                  postClearCooldownUntil,
                  interventionKind: null,
                  interventionCode: null,
                  interventionReason: null,
                  interventionDetails: null,
                  workspaceWarning: null,
                  officialViewLocked: false,
                  protocolAllowed: false
                })
              },
              { persistProtectiveCooldown: true }
            )
            return {
              status,
              archived: archiveRes.archived || cliArchivedCount > 0,
              archivedPath: archiveRes.archivedPath,
              postClearCooldownUntil,
              ...buildClearedIdentityMeta()
            }
          }

          // Non-risk clear with no cooldown required: cleanly remove ONLY our own `'clearing'` marker
          if (wroteClearingMarker) {
            await withPostClearLock(() =>
              this.clearOwnedClearingMarkerFromDisk(slotKey, ownerToken)
            ).catch(() => undefined)
            wroteClearingMarker = false
          }
        } catch (err) {
          if (wroteClearingMarker) {
            const errCode =
              err && typeof err === 'object' && 'code' in err
                ? String((err as { code?: unknown }).code ?? '')
                : ''
            if (keepPersistedMarkerOnError || anyRiskStopRemoved) {
              // Variant 3 (partial archive EIO after removing risk stop): NEVER delete protection!
              // Upgrade to protective cooldown (falling back to keeping `clearing` on disk if write fails)
              // and keep current instance paused in `intervention_required`!
              if (
                errCode !== 'NEW_RISK_STOP_DETECTED' &&
                errCode !== 'POST_CLEAR_COOLDOWN_PERSIST_FAILED' &&
                errCode !== 'CLEAR_ALREADY_IN_PROGRESS' &&
                errCode !== 'WORKSPACE_CLEAR_HOLD_FAILED'
              ) {
                const protectiveMs = pickRandomInRangeMs(this.postClearCooldownRangeMs)
                const protectiveUntilMs = Math.max(
                  existingCooldownUntilMs,
                  protectiveMs > 0 ? this.now() + protectiveMs : 0
                )
                const protectiveUntilIso =
                  protectiveUntilMs > 0 ? new Date(protectiveUntilMs).toISOString() : null
                if (protectiveUntilMs > 0) {
                  this.slotPostClearCooldownUntil.set(slotKey, protectiveUntilMs)
                  await withPostClearLock(() =>
                    this.persistPostClearCooldownToDisk(slotKey, protectiveUntilMs, ownerToken)
                  ).catch(() => undefined)
                }
                const errMsg =
                  err instanceof Error && err.message
                    ? `解除暂停归档过程发生 I/O 异常（${err.message}），已保留静默冷静保护并保持安全暂停。`
                    : '解除暂停归档过程发生 I/O 异常，已保留静默冷静保护并保持安全暂停。'
                this.transition(slotKey, {
                  state: 'intervention_required',
                  postClearCooldownUntil: protectiveUntilIso,
                  interventionKind: 'risk_or_auth',
                  interventionCode: 'POST_CLEAR_ARCHIVE_FAILED',
                  interventionReason: errMsg,
                  workspaceWarning: {
                    code: 'POST_CLEAR_ARCHIVE_FAILED',
                    message: errMsg,
                    remediation: '请检查状态目录磁盘读写状态后重试解除暂停。',
                    canClearStop: true,
                    isRiskHold: true
                  },
                  officialViewLocked: false,
                  protocolAllowed: false
                })
              }
            } else {
              await restoreExistingCooldownOrClearOwned()
            }
          }
          throw err
        } finally {
          this.slotClearingInProgress.delete(slotKey)
        }

        const effectiveArchived = archiveRes.archived || cliArchivedCount > 0

        if (options.snapshot) {
          const status = await this.syncFromBrowserSnapshot(slotKey, options.snapshot)
          await commitAfterNoLateStop(() => status, { persistProtectiveCooldown: true })
          return {
            status,
            archived: effectiveArchived,
            archivedPath: archiveRes.archivedPath,
            ...buildClearedIdentityMeta()
          }
        }

        if (!client) {
          const status = await commitAfterNoLateStop(
            () =>
              this.transition(slotKey, {
                workspaceWarning: null,
                interventionKind: null,
                interventionCode: null,
                interventionReason: null
              }),
            { persistProtectiveCooldown: true }
          )
          return {
            status,
            archived: effectiveArchived,
            archivedPath: archiveRes.archivedPath,
            ...buildClearedIdentityMeta()
          }
        }

        const postClearReadErr = this.getPersistedPostClearReadErrorSync(slotKey)
        if (postClearReadErr) {
          this.transitionPostClearReadErrorPause(slotKey, postClearReadErr)
          throw createCodedError(postClearReadErr.code, postClearReadErr.message)
        }
        if (this.isSlotClearingInProgress(slotKey)) {
          throw createCodedError(
            'CLEAR_ALREADY_IN_PROGRESS',
            '该账号已有正在进行中的解除暂停操作，已阻止立即探活。'
          )
        }

        if (this.getPostClearCooldownRemainingMs(slotKey) > 0) {
          const untilMs = this.slotPostClearCooldownUntil.get(slotKey)!
          const postClearCooldownUntil = new Date(untilMs).toISOString()
          const status = await commitAfterNoLateStop(
            () =>
              this.transition(slotKey, {
                state: 'human_gui',
                postClearCooldownUntil,
                interventionKind: null,
                interventionCode: null,
                interventionReason: null,
                interventionDetails: null,
                workspaceWarning: null,
                officialViewLocked: false,
                protocolAllowed: false
              }),
            { persistProtectiveCooldown: true }
          )
          return {
            status,
            archived: effectiveArchived,
            archivedPath: archiveRes.archivedPath,
            postClearCooldownUntil,
            ...buildClearedIdentityMeta()
          }
        }

    this.lastWhoamiTransportFailureAt.delete(slotKey)
    let whoamiRes: CliExecutionResult<LiepinWhoamiData>
    try {
      whoamiRes = await client.whoami()
    } catch (err) {
      if (isPostClearCooldownError(err)) {
        const untilMs = this.slotPostClearCooldownUntil.get(slotKey)
        const postClearCooldownUntil = untilMs ? new Date(untilMs).toISOString() : null
        const status = await commitAfterNoLateStop(
          () =>
            this.transition(slotKey, {
              state: 'human_gui',
              postClearCooldownUntil,
              interventionKind: null,
              interventionCode: null,
              interventionReason: null,
              interventionDetails: null,
              workspaceWarning: null,
              officialViewLocked: false,
              protocolAllowed: false
            }),
          { persistProtectiveCooldown: true }
        )
        return {
          status,
          archived: archiveRes.archived,
          archivedPath: archiveRes.archivedPath,
          postClearCooldownUntil,
          ...buildClearedIdentityMeta()
        }
      }
      throw err
    }
    if (whoamiRes.ok) {
      const clearAuthCheck = validateAuthoritativeWhoamiPayload(platform, whoamiRes.data, {
        requireNonEmptyIdentity: platform === 'boss'
      })
      if (!clearAuthCheck.ok) {
        const status = await this.enterInterventionRequired(
          slotKey,
          clearAuthCheck.reasonCode ?? 'SESSION_INVALID',
          clearAuthCheck.detail ?? `${platformDisplayName(platform)}身份核验未通过权威校验，已保持人工介入拦截。`,
          'risk_or_auth'
        )
        return {
          status,
          archived: archiveRes.archived,
          archivedPath: archiveRes.archivedPath,
          ...buildClearedIdentityMeta()
        }
      }
      const identity = extractWhoamiIdentity(whoamiRes.data ?? {})
      const defaultLabel = `${label}账号`
      const resolvedAccountName =
        identity.accountName ??
        (identity.accountId ? `${defaultLabel} (${identity.accountId})` : defaultLabel)
      const status = await commitAfterNoLateStop(
        () => {
          const prev = this.getStatus(slotKey)
          return this.transition(slotKey, {
            state: 'human_gui',
            accountName: resolvedAccountName,
            accountId: identity.accountId ?? prev.accountId,
            companyName: identity.companyName ?? prev.companyName,
            lastSyncedAt: prev.lastSyncedAt ?? new Date().toISOString(),
            interventionKind: null,
            interventionCode: null,
            interventionReason: null,
            workspaceWarning: null,
            officialViewLocked: false,
            protocolAllowed: false
          })
        },
        { persistProtectiveCooldown: true }
      )
      return {
        status,
        archived: archiveRes.archived,
        archivedPath: archiveRes.archivedPath,
        ...buildClearedIdentityMeta()
      }
    }

    if (isUnauthenticatedWhoamiFailure(whoamiRes)) {
      const status = await commitAfterNoLateStop(
        () =>
          this.transition(slotKey, {
            state: 'logged_out',
            accountName: null,
            accountId: null,
            companyName: null,
            quotaSummary: null,
            lastSyncedAt: null,
            interventionKind: null,
            interventionCode: null,
            interventionReason: null,
            workspaceWarning: null,
            officialViewLocked: false,
            protocolAllowed: false,
            sessionTurnActive: false
          }),
        { persistProtectiveCooldown: true }
      )
      return {
        status,
        archived: archiveRes.archived,
        archivedPath: archiveRes.archivedPath,
        ...buildClearedIdentityMeta()
      }
    }

    if (whoamiRes.signal.isRiskBlocked || whoamiRes.signal.isAuthLost) {
      const status = await this.enterInterventionRequired(
        slotKey,
        whoamiRes.signal.code,
        whoamiRes.signal.chineseReason,
        'risk_or_auth'
      )
      return { status, archived: archiveRes.archived, archivedPath: archiveRes.archivedPath }
    }

    const warning = await this.buildEnrichedWorkspaceWarning(
      slotKey,
      whoamiRes.errorCode || whoamiRes.signal.code || 'WHOAMI_FAILED',
      whoamiRes.errorMessage || whoamiRes.signal.chineseReason || `${label}身份核验失败，请稍后重试。`,
      whoamiRes.signal.remediation
    )
    const status = await commitAfterNoLateStop(
      () =>
        this.transition(slotKey, {
          state: 'human_gui',
          interventionKind: null,
          interventionCode: null,
          interventionReason: null,
          workspaceWarning: warning,
          officialViewLocked: false,
          protocolAllowed: false
        }),
      { persistProtectiveCooldown: true }
    )
    return {
      status,
      archived: archiveRes.archived,
      archivedPath: archiveRes.archivedPath,
      ...buildClearedIdentityMeta()
    }
      },
      { label: 'clear-platform-stop', accountId: options.accountId }
    )
  }

  /**
   * Strictly bounded stale-lock reconciliation (`POST /api/recruiting/channels/:platform/reconcile-stale-lock`).
   * Hard server guardrails:
   * 1. Redline 1 (No Blind Auto-Clear): Without `confirmDisposition`, Tier C writes (`greet`/`send`/`request-attachment`)
   *    run read-only `reconcile` ONLY, return structured evidence (`canConfirmSettle`, `recommendedDisposition`,
   *    `confirmed`, `historyCount`, `needsConfirmation: true`), and NEVER mutate or auto-clear the lock.
   * 2. Redline 2 (Live PID Hard Refuse): Refuses with HTTP 409 (`ACCOUNT_LOCK_ACTIVE_PID`) if any discovered lock has `pidAlive === true`.
   * 3. Redline 3 (Submission Guard): If `confirmDisposition === 'confirmed-not-sent'` and `hasSubmission === true`,
   *    ALWAYS refuses with HTTP 409 (`STALE_LOCK_HAS_SUBMISSION`).
   * 4. Redline 4 (Read-Only Reconcile Agreement): Before invoking `--settle <disposition> --execute`, runs live read-only
   *    `reconcile` and refuses with HTTP 409 (`STALE_LOCK_RECONCILE_CONFLICT`) if read-only reconcile proved the message
   *    was actually sent (`confirmed === true`) while caller requested `'confirmed-not-sent'`.
   * 5. Allows automatic offline settle without `confirmDisposition` ONLY when verified `operation === 'mark-read'` OR
   *    verified pre-submission (`hasSubmission === false` && (`intentStatus === 'prepared'` || `definitiveNoEffect === true`)).
   */
  async reconcileStaleLock(
    target: ChannelTarget,
    options: {
      accountId?: string
      requestId?: string
      requestIds?: string[]
      settleAllHistorical?: boolean
      note?: string
      confirmDisposition?: StaleLockConfirmDisposition
      reason?: string
    } = {}
  ): Promise<ChannelReconcileStaleLockResult> {
    const { platform, slotKey } = this.resolveSlotTarget(target, options.accountId)
    this.assertPlatformEnabled(platform)
    // Allow HR 1-click lock recovery while `ai_running` is idle between turns;
    // ONLY refuse while an actual live AI turn / CLI subprocess is executing on this slot!
    const currentForReconcile = this.getStatus(slotKey)
    if (
      currentForReconcile.sessionTurnActive === true ||
      currentForReconcile.state === 'syncing_to_ai' ||
      currentForReconcile.state === 'pausing_ai' ||
      (this.platformMutexCounts.get(slotKey) ?? 0) > 0 ||
      this.activeTaskByPlatform.has(slotKey)
    ) {
      throw createCodedError(
        'CHANNEL_LOCKED_BY_AI_SESSION',
        'AI 会话当前正在执行该账号的实时任务，请等待本步结束后再安全恢复残留锁'
      )
    }
    const { accountId } = this.getSlotStopOptions(slotKey)
    const slotDir = this.getSlotStateDir(slotKey)
    const slotWorkspace = this.getSlotWorkspaceDir(slotKey)
    const label = platformDisplayName(platform)
    const confirmDisposition = normalizeStaleLockConfirmDisposition(options.confirmDisposition)

    // Item #372 Layer 1: Silently clean up stale/0-byte `reconcile.lock` first so it never interferes with UI recovery
    const preHealReconcile = await autoHealZeroSideEffectSlotLocks(slotDir, {
      platform,
      workspaceDir: slotWorkspace,
      now: this.now,
      isPidAlive: this.isPidAlive,
      archivedBy: 'dsh-reconcile-stale-lock:layer1-reconcile-lock',
      reconcileMutexOnly: true
    }).catch(() => null)
    const inspected =
      preHealReconcile?.inspection ??
      (await inspectSlotLocksAndIntents(slotDir, {
        platform,
        workspaceDir: slotWorkspace,
        now: this.now,
        isPidAlive: this.isPidAlive
      }))

    if (inspected.sqliteInspectionError && inspected.sqliteInspectionError.code !== 'SQLITE_LEDGER_MISSING') {
      throw createCodedError(
        inspected.sqliteInspectionError.code,
        inspected.sqliteInspectionError.message
      )
    }

    // Redline 2: Refuse with HTTP 409 if any live PID holds an active lock
    const requestedIdSet = new Set(
      [
        ...(options.requestId ? [options.requestId.trim()] : []),
        ...(options.requestIds ?? []).map((id) => id.trim())
      ].filter(Boolean)
    )
    const activeLock =
      (requestedIdSet.size > 0
        ? inspected.activePidLocks.find((l) => l.requestId && requestedIdSet.has(l.requestId))
        : undefined) ?? inspected.activePidLocks[0]
    if (activeLock) {
      const err = new Error(
        `${label}写锁所属进程仍在运行（PID ${activeLock.pid} 存活，操作=${activeLock.operation || '未知'}），严禁清理活跃锁，请等待原操作自然结束。`
      ) as Error & { code?: string; details?: Record<string, unknown> }
      err.code = 'ACCOUNT_LOCK_ACTIVE_PID'
      err.details = {
        platform,
        accountId,
        displayPath: activeLock.displayPath,
        requestId: activeLock.requestId,
        operation: activeLock.operation,
        pid: activeLock.pid,
        pidAlive: true,
        hasSubmission: activeLock.hasSubmission
      }
      throw err
    }

    const candidateLocks = [...inspected.staleLocks, ...inspected.suppressedMarkReadLocks]
    const hasActiveLockFile = candidateLocks.length > 0
    const effectiveUnresolved =
      inspected.unresolvedIntents.length > 0
        ? inspected.unresolvedIntents
        : inspected.allUnresolvedIntents
    const unresolvedMeta = summarizeUnresolvedIntents(effectiveUnresolved)
    const supportsCliSettle = platform === 'boss'
    const nowForEligibility = this.now()
    const lockByReqForEligibility = new Map<string, InspectedLockRecord>()
    for (const lock of candidateLocks) {
      if (lock.requestId && !lockByReqForEligibility.has(lock.requestId)) {
        lockByReqForEligibility.set(lock.requestId, lock)
      }
    }
    const hasEligibleHistoricalRecord = inspected.unresolvedIntents.some((intent) => {
      const parsedTs = intent.startedAt ? Date.parse(intent.startedAt) : Number.NaN
      const ageFromStartedMs = Number.isFinite(parsedTs) ? nowForEligibility - parsedTs : null
      if (ageFromStartedMs !== null && ageFromStartedMs < HISTORICAL_ABANDON_MIN_AGE_MS) {
        return false
      }
      const pairedLock = lockByReqForEligibility.get(intent.requestId)
      if (pairedLock && pairedLock.ageMs < HISTORICAL_ABANDON_MIN_AGE_MS) {
        if (intent.hasSubmission || pairedLock.ageMs < 5 * 60_000) return false
      }
      return true
    })
    const canAbandonHistorical =
      supportsCliSettle &&
      inspected.activePidLocks.length === 0 &&
      hasEligibleHistoricalRecord

    const primaryRequestedId =
      options.requestId?.trim() || options.requestIds?.find((id) => id.trim())?.trim() || undefined
    const targetLock =
      (primaryRequestedId
        ? candidateLocks.find((l) => l.requestId === primaryRequestedId)
        : undefined) ??
      candidateLocks[0] ??
      null
    const targetIntent =
      !targetLock
        ? ((primaryRequestedId
            ? inspected.allUnresolvedIntents.find((i) => i.requestId === primaryRequestedId)
            : undefined) ??
          inspected.unresolvedIntents[0] ??
          inspected.allUnresolvedIntents[0] ??
          null)
        : null

    if (!targetLock && !targetIntent) {
      const prev = this.getStatus(slotKey)
      const shouldClearLockWarning = Boolean(
        prev.workspaceWarning &&
          (prev.workspaceWarning.canReconcileStaleLock ||
            isWriteLockErrorCode(prev.workspaceWarning.code, prev.workspaceWarning.message))
      )
      const status = shouldClearLockWarning
        ? this.transition(slotKey, {
            workspaceWarning: null,
            ...(prev.state === 'intervention_required' &&
            isWriteLockErrorCode(prev.interventionCode, prev.interventionReason)
              ? {
                  state: 'human_gui' as const,
                  interventionKind: null,
                  interventionCode: null,
                  interventionReason: null,
                  officialViewLocked: false,
                  protocolAllowed: false
                }
              : {})
          })
        : prev
      return {
        action: 'no_stale_lock',
        cleared: false,
        refusedAutoClear: false,
        needsConfirmation: false,
        reasonCode: 'NO_STALE_LOCK',
        message: `${label}未检测到残留写锁或未决写操作。`,
        platform,
        accountId,
        lock: null,
        unresolvedCount: 0,
        oldestUnresolvedAt: null,
        newestUnresolvedAt: null,
        unresolvedSummary: [],
        hasActiveLockFile: false,
        canAbandonHistorical: false,
        remainingUnresolvedCount: 0,
        status
      }
    }

    const targetRequestId =
      primaryRequestedId || targetLock?.requestId || targetIntent?.requestId || null
    const targetOperation = targetLock?.operation ?? targetIntent?.operation ?? null
    const targetPid = targetLock?.pid ?? null
    const targetPidAlive = targetLock ? targetLock.pidAlive : false
    const targetHasSubmission = targetLock
      ? targetLock.hasSubmission
      : Boolean(targetIntent?.hasSubmission)
    const targetReceiptOutcome = targetLock?.receiptOutcome ?? null
    const targetDefinitiveNoEffect = targetLock
      ? targetLock.definitiveNoEffect
      : Boolean(targetIntent?.definitiveNoEffect)
    const targetIntentStatus = targetLock?.intentStatus ?? targetIntent?.status ?? null
    const targetReceiptState = targetLock?.receiptState ?? targetIntent?.receiptState ?? null
    const targetUnreadable = Boolean(targetLock?.unreadable || targetIntent?.unreadable)
    const matchingUnresolvedIntent =
      targetIntent ??
      (targetRequestId
        ? inspected.allUnresolvedIntents.find((i) => i.requestId === targetRequestId) ?? null
        : null)
    const targetProvenPreSubmission = Boolean(
      !targetUnreadable &&
        targetPidAlive === false &&
        targetHasSubmission === false &&
        (targetLock?.provenPreSubmission === true ||
          (!targetLock && targetIntent?.provenPreSubmission === true) ||
          (matchingUnresolvedIntent?.provenPreSubmission === true &&
            !matchingUnresolvedIntent.unreadable &&
            !matchingUnresolvedIntent.hasSubmission) ||
          targetIntentStatus?.toLowerCase() === 'prepared' ||
          targetDefinitiveNoEffect === true)
    )

    const lockSummary: NonNullable<ChannelReconcileStaleLockResult['lock']> = {
      ...(targetLock?.displayPath
        ? { displayPath: targetLock.displayPath }
        : targetIntent?.displayPath
          ? { displayPath: targetIntent.displayPath }
          : {}),
      requestId: targetRequestId,
      operation: targetOperation,
      pid: targetPid,
      pidAlive: targetPidAlive,
      hasSubmission: targetHasSubmission,
      receiptOutcome: targetReceiptOutcome,
      intentStatus: targetIntentStatus,
      receiptState: targetReceiptState,
      unreadable: targetUnreadable,
      provenPreSubmission: targetProvenPreSubmission
    }

    const refreshStatusAfterClear = async (): Promise<{
      status: ChannelSessionStatus
      remaining: SlotLockInspectionResult | null
      remainingUnresolvedMeta: ReturnType<typeof summarizeUnresolvedIntents>
      remainingHasActiveLockFile: boolean
      hasMoreLocks: boolean
    }> => {
      const remaining = await inspectSlotLocksAndIntents(slotDir, {
        platform,
        workspaceDir: slotWorkspace,
        now: this.now,
        isPidAlive: this.isPidAlive
      }).catch(() => null)
      const remainingEffective = remaining
        ? remaining.unresolvedIntents.length > 0
          ? remaining.unresolvedIntents
          : remaining.allUnresolvedIntents
        : []
      const remainingUnresolvedMeta = summarizeUnresolvedIntents(remainingEffective)
      const remainingHasActiveLockFile = Boolean(
        remaining &&
          (remaining.activePidLocks.length > 0 ||
            remaining.staleLocks.length > 0 ||
            remaining.suppressedMarkReadLocks.length > 0)
      )
      const hasMoreLocks = Boolean(
        !remaining ||
          remaining.sqliteInspectionError ||
          remaining.activePidLocks.length > 0 ||
          remaining.staleLocks.length > 0 ||
          remaining.suppressedMarkReadLocks.length > 0 ||
          remaining.allUnresolvedIntents.length > 0
      )
      const prev = this.getStatus(slotKey)
      const isLockWarning = Boolean(
        prev.workspaceWarning &&
          (prev.workspaceWarning.canReconcileStaleLock ||
            isWriteLockErrorCode(prev.workspaceWarning.code, prev.workspaceWarning.message))
      )
      const isLockIntervention =
        prev.state === 'intervention_required' &&
        isWriteLockErrorCode(prev.interventionCode, prev.interventionReason)
      if (!hasMoreLocks && (isLockWarning || isLockIntervention)) {
        const status = this.transition(slotKey, {
          ...(isLockIntervention
            ? {
                state: 'human_gui' as const,
                interventionKind: null,
                interventionCode: null,
                interventionReason: null,
                officialViewLocked: false,
                protocolAllowed: false
              }
            : {}),
          ...(isLockWarning ? { workspaceWarning: null } : {})
        })
        return {
          status,
          remaining,
          remainingUnresolvedMeta,
          remainingHasActiveLockFile,
          hasMoreLocks
        }
      }
      if (
        remaining &&
        remaining.activePidLocks.length > 0 &&
        (isLockWarning || prev.state === 'human_gui')
      ) {
        const updatedWarning = buildLockOrUnresolvedWorkspaceWarning(
          platform,
          'ACCOUNT_LOCK_ACTIVE_PID',
          remaining
        )
        const status = this.transition(slotKey, {
          workspaceWarning: updatedWarning
        })
        return {
          status,
          remaining,
          remainingUnresolvedMeta,
          remainingHasActiveLockFile,
          hasMoreLocks
        }
      }
      if (isLockWarning && (!remaining || remaining.activePidLocks.length === 0)) {
        const status = this.transition(slotKey, { workspaceWarning: null })
        return {
          status,
          remaining,
          remainingUnresolvedMeta,
          remainingHasActiveLockFile,
          hasMoreLocks
        }
      }
      return {
        status: prev,
        remaining,
        remainingUnresolvedMeta,
        remainingHasActiveLockFile,
        hasMoreLocks
      }
    }

    // Explicit human reason guardrail: any confirmed settlement requires a non-empty reason (>= 4 chars)
    if (confirmDisposition) {
      const explicitReason = (options.reason ?? '').trim()
      if (explicitReason.length < 4) {
        const err = new Error(
          `${label}人工确认结案（${confirmDisposition}）必须提供不少于 4 个字符的结案原因（reason），以留存审计依据。`
        ) as Error & { code?: string; details?: Record<string, unknown> }
        err.code = 'STALE_LOCK_REASON_REQUIRED'
        err.details = {
          platform,
          accountId,
          confirmDisposition
        }
        throw err
      }
    }

    // Auditable Historical Abandonment (`abandoned-no-retry` / `abandoned_no_retry`), single or batch
    if (confirmDisposition === 'abandoned-no-retry') {
      const client = this.protocolClients.get(slotKey)
      const telemetry = formatLockTelemetrySummary({
        operation: targetOperation,
        requestId: targetRequestId,
        pid: targetPid,
        pidAlive: targetPidAlive,
        hasSubmission: targetHasSubmission,
        receiptOutcome: targetReceiptOutcome
      })

      // Platform does not support native CLI `--settle abandoned-no-retry` -> refuse without calling unsupported flags!
      if (!supportsCliSettle) {
        return {
          action: 'settle_unsupported',
          cleared: false,
          refusedAutoClear: true,
          needsConfirmation: false,
          reasonCode: 'SETTLE_UNSUPPORTED_FOR_PLATFORM',
          message: `${label}原生 CLI 暂不支持可审计 --settle abandoned-no-retry 历史归档结案命令，已拒绝直接删除记录或锁文件（${telemetry}）；请在官网核实实际沟通状态后按平台 CLI 规范处理。`,
          platform,
          accountId,
          lock: lockSummary,
          canConfirmSettle: false,
          recommendedDisposition: null,
          confirmDisposition,
          unresolvedCount: unresolvedMeta.unresolvedCount,
          oldestUnresolvedAt: unresolvedMeta.oldestUnresolvedAt,
          newestUnresolvedAt: unresolvedMeta.newestUnresolvedAt,
          unresolvedSummary: unresolvedMeta.unresolvedSummary,
          hasActiveLockFile,
          canAbandonHistorical: false,
          remainingUnresolvedCount: unresolvedMeta.unresolvedCount,
          status: this.getStatus(slotKey)
        }
      }

      const nowMs = this.now()
      const lockByRequestId = new Map<string, InspectedLockRecord>()
      for (const lock of candidateLocks) {
        if (lock.requestId && !lockByRequestId.has(lock.requestId)) {
          lockByRequestId.set(lock.requestId, lock)
        }
      }

      interface AbandonTargetRecord {
        requestId: string
        operation: string | null
        hasSubmission: boolean
        startedAt: string | null
        lock: InspectedLockRecord | null
        intent: InspectedUnresolvedIntent | null
      }

      const recordById = new Map<string, AbandonTargetRecord>()
      for (const intent of inspected.allUnresolvedIntents) {
        recordById.set(intent.requestId, {
          requestId: intent.requestId,
          operation: intent.operation,
          hasSubmission: intent.hasSubmission,
          startedAt: intent.startedAt,
          lock: lockByRequestId.get(intent.requestId) ?? null,
          intent
        })
      }
      for (const lock of candidateLocks) {
        if (lock.requestId && !recordById.has(lock.requestId)) {
          recordById.set(lock.requestId, {
            requestId: lock.requestId,
            operation: lock.operation,
            hasSubmission: lock.hasSubmission,
            startedAt: lock.startedAt,
            lock,
            intent: null
          })
        }
      }

      let selectedTargets: AbandonTargetRecord[] = []
      const explicitIds = (options.requestIds ?? [])
        .map((id) => id.trim())
        .filter(Boolean)
      const uniqueExplicitIds = [...new Set(explicitIds)]

      if (uniqueExplicitIds.length > 0) {
        for (const id of uniqueExplicitIds) {
          const found = recordById.get(id)
          if (found) selectedTargets.push(found)
        }
      } else if (options.settleAllHistorical === true) {
        selectedTargets = [...recordById.values()].filter(
          (rec) => !rec.intent?.idempotentMarkRead
        )
      } else if (targetRequestId) {
        const found = recordById.get(targetRequestId)
        if (found) selectedTargets.push(found)
      }

      const isRecordRecentInFlight = (rec: AbandonTargetRecord): boolean => {
        const parsedTs = rec.startedAt ? Date.parse(rec.startedAt) : Number.NaN
        const ageFromStartedMs = Number.isFinite(parsedTs) ? nowMs - parsedTs : null
        if (rec.lock && rec.lock.ageMs < HISTORICAL_ABANDON_MIN_AGE_MS) {
          if (rec.hasSubmission || rec.lock.ageMs < 5 * 60_000) return true
          if (ageFromStartedMs !== null && ageFromStartedMs < HISTORICAL_ABANDON_MIN_AGE_MS) {
            return true
          }
        }
        if (
          ageFromStartedMs !== null &&
          ageFromStartedMs < HISTORICAL_ABANDON_MIN_AGE_MS &&
          (rec.hasSubmission || Boolean(rec.lock))
        ) {
          return true
        }
        return false
      }

      if (options.settleAllHistorical === true && uniqueExplicitIds.length === 0) {
        const historicalOnly = selectedTargets.filter((rec) => {
          if (isRecordRecentInFlight(rec)) return false
          const parsedTs = rec.startedAt ? Date.parse(rec.startedAt) : Number.NaN
          if (Number.isFinite(parsedTs) && nowMs - parsedTs < HISTORICAL_ABANDON_MIN_AGE_MS) {
            return false
          }
          return true
        })
        if (historicalOnly.length === 0 && selectedTargets.length > 0) {
          const blocked = selectedTargets[0]!
          const err = new Error(
            `${label}未决记录 ${blocked.requestId} 创建不足 24 小时或存在近期在途写锁，批量历史结案已拒绝跳过核验；请等待或先核对平台状态。`
          ) as Error & { code?: string; details?: Record<string, unknown> }
          err.code = 'STALE_LOCK_ABANDON_RECENT_REFUSED'
          err.details = {
            platform,
            accountId,
            requestId: blocked.requestId,
            startedAt: blocked.startedAt,
            hasSubmission: blocked.hasSubmission
          }
          throw err
        }
        selectedTargets = historicalOnly
      } else {
        const blockedRecent = selectedTargets.find((rec) => isRecordRecentInFlight(rec))
        if (blockedRecent) {
          const err = new Error(
            `${label}请求 ${blockedRecent.requestId} 为 24 小时内近期在途写锁或已提交记录，严禁直接按历史旧账 abandoned-no-retry 结案；请先执行只读对账或核实平台聊天记录。`
          ) as Error & { code?: string; details?: Record<string, unknown> }
          err.code = 'STALE_LOCK_ABANDON_RECENT_REFUSED'
          err.details = {
            platform,
            accountId,
            requestId: blockedRecent.requestId,
            startedAt: blockedRecent.startedAt,
            hasSubmission: blockedRecent.hasSubmission
          }
          throw err
        }
      }

      if (selectedTargets.length === 0) {
        const refreshed = await refreshStatusAfterClear()
        return {
          action: 'no_stale_lock',
          cleared: false,
          refusedAutoClear: false,
          needsConfirmation: refreshed.remainingUnresolvedMeta.unresolvedCount > 0,
          reasonCode: 'NO_MATCHING_UNRESOLVED_REQUESTS',
          message: `${label}未找到匹配指定条件的待结案历史未决记录。`,
          platform,
          accountId,
          lock: lockSummary,
          confirmDisposition,
          unresolvedCount: refreshed.remainingUnresolvedMeta.unresolvedCount,
          oldestUnresolvedAt: refreshed.remainingUnresolvedMeta.oldestUnresolvedAt,
          newestUnresolvedAt: refreshed.remainingUnresolvedMeta.newestUnresolvedAt,
          unresolvedSummary: refreshed.remainingUnresolvedMeta.unresolvedSummary,
          hasActiveLockFile: refreshed.remainingHasActiveLockFile,
          canAbandonHistorical:
            supportsCliSettle && refreshed.remainingUnresolvedMeta.unresolvedCount > 0,
          settledRequestIds: [],
          failedSettlements: [],
          remainingUnresolvedCount: refreshed.remainingUnresolvedMeta.unresolvedCount,
          status: refreshed.status
        }
      }

      const auditReason = options.reason!.trim()
      const settledRequestIds: string[] = []
      const failedSettlements: Array<{
        requestId: string
        errorCode: string | null
        errorMessage: string | null
      }> = []
      let lastArchivedPath: string | null = null
      let lastVerification: Record<string, unknown> | null = null

      for (const rec of selectedTargets) {
        const auditEvidenceObj: Record<string, unknown> = {
          source: 'dsh-reconcile-stale-lock',
          disposition: 'abandoned-no-retry',
          batchSize: selectedTargets.length,
          requestId: rec.requestId,
          operation: rec.operation,
          pidAlive: false,
          hasSubmission: rec.hasSubmission,
          startedAt: rec.startedAt,
          noRetryConfirmed: true,
          verifiedAt: new Date(this.now()).toISOString()
        }

        if (client?.reconcile) {
          const settleRes = await client.reconcile({
            requestId: rec.requestId,
            settle: 'abandoned-no-retry',
            reason: auditReason,
            evidence: auditEvidenceObj,
            execute: true,
            workspaceDir: slotWorkspace ?? undefined
          })
          lastVerification = settleRes.data ?? lastVerification
          if (!settleRes.ok) {
            failedSettlements.push({
              requestId: rec.requestId,
              errorCode: settleRes.errorCode ?? 'RECONCILE_SETTLE_FAILED',
              errorMessage: settleRes.errorMessage ?? null
            })
            continue
          }
        }

        settledRequestIds.push(rec.requestId)
        if (rec.lock) {
          const archived = await archiveLockFileToResolved(rec.lock.lockPath, {
            requestId: rec.requestId,
            operation: rec.operation,
            pid: rec.lock.pid,
            pidAlive: rec.lock.pidAlive,
            hasSubmission: rec.hasSubmission,
            reason: `${auditReason} [abandoned_no_retry:requestId=${rec.requestId}]`,
            archivedBy: 'dsh-confirmed-settle:abandoned-no-retry'
          })
          if (archived) lastArchivedPath = archived
        }
      }

      const refreshed = await refreshStatusAfterClear()
      const remainingCount = refreshed.remainingUnresolvedMeta.unresolvedCount
      const allCleared =
        !refreshed.hasMoreLocks &&
        failedSettlements.length === 0 &&
        settledRequestIds.length > 0

      if (settledRequestIds.length === 0 && failedSettlements.length > 0) {
        const firstFail = failedSettlements[0]!
        return {
          action: 'settle_failed',
          cleared: false,
          refusedAutoClear: false,
          needsConfirmation: true,
          reasonCode: firstFail.errorCode || 'RECONCILE_SETTLE_FAILED',
          confirmDisposition,
          message:
            firstFail.errorMessage ||
            `${label}执行历史旧账归档结案（--settle abandoned-no-retry）未成功，未删除任何未决记录或锁文件。`,
          platform,
          accountId,
          lock: lockSummary,
          reconcileOk: false,
          reconcileErrorCode: firstFail.errorCode,
          reconcileErrorMessage: firstFail.errorMessage,
          verification: lastVerification,
          unresolvedCount: remainingCount,
          oldestUnresolvedAt: refreshed.remainingUnresolvedMeta.oldestUnresolvedAt,
          newestUnresolvedAt: refreshed.remainingUnresolvedMeta.newestUnresolvedAt,
          unresolvedSummary: refreshed.remainingUnresolvedMeta.unresolvedSummary,
          hasActiveLockFile: refreshed.remainingHasActiveLockFile,
          canAbandonHistorical: supportsCliSettle && remainingCount > 0,
          settledRequestIds,
          failedSettlements,
          remainingUnresolvedCount: remainingCount,
          status: refreshed.status
        }
      }

      const summaryMsg = allCleared
        ? `${label}已按人工确认将 ${settledRequestIds.length} 条历史未决记录归档结案（abandoned-no-retry，永不重发），写入通道已恢复。`
        : `${label}已归档结案 ${settledRequestIds.length} 条历史未决记录（abandoned-no-retry，永不重发）${
            failedSettlements.length > 0 ? `，另有 ${failedSettlements.length} 条失败` : ''
          }${remainingCount > 0 ? `，当前仍剩余 ${remainingCount} 条未决记录待处理` : ''}。`

      return {
        action: 'settled_confirmed',
        cleared: allCleared,
        refusedAutoClear: false,
        needsConfirmation: !allCleared,
        reasonCode:
          failedSettlements.length > 0
            ? 'PARTIAL_SETTLED_WITH_ERRORS'
            : allCleared
              ? 'CONFIRMED_SETTLED'
              : 'PARTIAL_SETTLED',
        confirmDisposition,
        message: summaryMsg,
        platform,
        accountId,
        lock: lockSummary,
        canConfirmSettle: false,
        recommendedDisposition: null,
        archivedPath: lastArchivedPath,
        reconcileOk: failedSettlements.length === 0,
        reconcileErrorCode: failedSettlements[0]?.errorCode ?? null,
        reconcileErrorMessage: failedSettlements[0]?.errorMessage ?? null,
        verification: lastVerification,
        unresolvedCount: remainingCount,
        oldestUnresolvedAt: refreshed.remainingUnresolvedMeta.oldestUnresolvedAt,
        newestUnresolvedAt: refreshed.remainingUnresolvedMeta.newestUnresolvedAt,
        unresolvedSummary: refreshed.remainingUnresolvedMeta.unresolvedSummary,
        hasActiveLockFile: refreshed.remainingHasActiveLockFile,
        canAbandonHistorical: supportsCliSettle && remainingCount > 0,
        settledRequestIds,
        failedSettlements,
        remainingUnresolvedCount: remainingCount,
        status: refreshed.status
      }
    }

    // Redline 3 (Submission Guard): NEVER allow `confirmed-not-sent` when `hasSubmission === true`!
    if (confirmDisposition === 'confirmed-not-sent' && targetHasSubmission === true) {
      const err = new Error(
        `${label}该残留锁已存在外发提交记录（hasSubmission=true，requestId=${targetRequestId || '未知'}），严禁按「confirmed-not-sent（未发出）」结算解锁以防重复发送。`
      ) as Error & { code?: string; details?: Record<string, unknown> }
      err.code = 'STALE_LOCK_HAS_SUBMISSION'
      err.details = {
        platform,
        accountId,
        requestId: targetRequestId,
        operation: targetOperation,
        pid: targetPid,
        pidAlive: targetPidAlive,
        hasSubmission: true,
        confirmDisposition
      }
      throw err
    }

    const isIdempotentMarkRead = isIdempotentReadStateOperation(targetOperation)
    const isVerifiedPreSubmission =
      !targetUnreadable &&
      targetHasSubmission === false &&
      (targetProvenPreSubmission ||
        targetIntentStatus?.toLowerCase() === 'prepared' ||
        targetDefinitiveNoEffect === true)

    const eligibleForSafeOfflineSettle =
      !targetUnreadable &&
      targetPidAlive !== true &&
      targetHasSubmission === false &&
      (isIdempotentMarkRead || isVerifiedPreSubmission)

    const client = this.protocolClients.get(slotKey)

    // Tier C real outbound writes (hasSubmission === true or post-dispatch unknown):
    if (!eligibleForSafeOfflineSettle) {
      const telemetry = formatLockTelemetrySummary({
        operation: targetOperation,
        requestId: targetRequestId,
        pid: targetPid,
        pidAlive: targetPidAlive,
        hasSubmission: targetHasSubmission,
        receiptOutcome: targetReceiptOutcome
      })

      // Step 1 (Always run live read-only reconcile FIRST for both blind checks and confirmed-settle agreement!)
      let readOnlyRes: CliExecutionResult<Record<string, unknown>> | null = null
      if (targetRequestId && client?.reconcile) {
        readOnlyRes = await client
          .reconcile({
            requestId: targetRequestId,
            workspaceDir: slotWorkspace ?? undefined
          })
          .catch(() => null)
      }

      const parsedProof = extractReconcileEvidenceFromPayload(readOnlyRes?.data ?? null)
      const reconcileOk = readOnlyRes?.ok ?? false

      let recommendedDisposition: StaleLockConfirmDisposition | null = null
      let canConfirmSettle = false
      if (supportsCliSettle && targetPidAlive !== true && reconcileOk) {
        if (targetHasSubmission === false && parsedProof.confirmed === false) {
          canConfirmSettle = true
          recommendedDisposition = 'confirmed-not-sent'
        } else if (parsedProof.confirmed === true) {
          canConfirmSettle = true
          recommendedDisposition = 'confirmed-sent'
        }
      }

      const structuredEvidence: ChannelReconcileStaleLockEvidence = {
        requestId: targetRequestId,
        operation: targetOperation,
        pidAlive: targetPidAlive,
        hasSubmission: targetHasSubmission,
        confirmed: parsedProof.confirmed,
        historyCount: parsedProof.historyCount,
        canConfirmSettle,
        recommendedDisposition
      }

      // Redline 1 (No Blind Auto-Clear): Without explicit `confirmDisposition`, NEVER auto-clear!
      if (!confirmDisposition) {
        const reasonCode = targetHasSubmission
          ? 'POST_SUBMISSION_AUTO_CLEAR_REFUSED'
          : 'POST_DISPATCH_UNKNOWN_AUTO_CLEAR_REFUSED'
        const confirmHint = canConfirmSettle && recommendedDisposition === 'confirmed-not-sent'
          ? `只读对账已核实未发出（历史记录 ${parsedProof.historyCount ?? 0} 条，无外发提交记录且原进程已退出），确认无需重发可直接回复 @zp「清掉」按不重发归档解锁。`
          : parsedProof.confirmed === true
            ? '只读对账检测到该消息实际已发出，严禁按“未发出”清锁，请勿重复发送。'
            : canAbandonHistorical
              ? '已仅执行只读核验；若确认均为历史旧账且无需重发，可直接回复 @zp「清掉」按不重发离线归档结案。'
              : '已仅执行只读对账（reconcile），请根据平台核验结果确认后处理。'
        const leadMessage =
          !hasActiveLockFile && unresolvedMeta.unresolvedCount > 0
            ? `${label}存在 ${unresolvedMeta.unresolvedCount} 条历史未决写入记录（当前无活跃写锁；首个 ${telemetry}），严禁自动清理以防重复发送；${confirmHint}`
            : `${label}检测到真实写操作残留（${telemetry}），严禁自动清锁以防重复发送；${confirmHint}`
        return {
          action: 'read_only_reconcile_only',
          cleared: false,
          refusedAutoClear: true,
          needsConfirmation: true,
          reasonCode,
          message: leadMessage,
          platform,
          accountId,
          lock: lockSummary,
          confirmed: parsedProof.confirmed,
          historyCount: parsedProof.historyCount,
          canConfirmSettle,
          recommendedDisposition,
          evidence: structuredEvidence,
          reconcileOk,
          reconcileErrorCode: readOnlyRes?.errorCode ?? null,
          reconcileErrorMessage: readOnlyRes?.errorMessage ?? null,
          verification: readOnlyRes?.data ?? null,
          unresolvedCount: unresolvedMeta.unresolvedCount,
          oldestUnresolvedAt: unresolvedMeta.oldestUnresolvedAt,
          newestUnresolvedAt: unresolvedMeta.newestUnresolvedAt,
          unresolvedSummary: unresolvedMeta.unresolvedSummary,
          hasActiveLockFile,
          canAbandonHistorical,
          remainingUnresolvedCount: unresolvedMeta.unresolvedCount,
          status: this.getStatus(slotKey)
        }
      }

      // Platform does not support native CLI `--settle` -> refuse raw file deletion!
      if (!supportsCliSettle) {
        return {
          action: 'settle_unsupported',
          cleared: false,
          refusedAutoClear: true,
          needsConfirmation: false,
          reasonCode: 'SETTLE_UNSUPPORTED_FOR_PLATFORM',
          message: `${label}原生 CLI 暂不支持可审计 --settle 结算命令，已拒绝直接删除残留锁文件（${telemetry}）；请在官网核实实际沟通状态后按平台 CLI 规范处理。`,
          platform,
          accountId,
          lock: lockSummary,
          confirmed: parsedProof.confirmed,
          historyCount: parsedProof.historyCount,
          canConfirmSettle: false,
          recommendedDisposition: null,
          confirmDisposition,
          evidence: {
            ...structuredEvidence,
            canConfirmSettle: false,
            recommendedDisposition: null
          },
          reconcileOk,
          reconcileErrorCode: readOnlyRes?.errorCode ?? null,
          reconcileErrorMessage: readOnlyRes?.errorMessage ?? null,
          verification: readOnlyRes?.data ?? null,
          unresolvedCount: unresolvedMeta.unresolvedCount,
          oldestUnresolvedAt: unresolvedMeta.oldestUnresolvedAt,
          newestUnresolvedAt: unresolvedMeta.newestUnresolvedAt,
          unresolvedSummary: unresolvedMeta.unresolvedSummary,
          hasActiveLockFile,
          canAbandonHistorical: false,
          remainingUnresolvedCount: unresolvedMeta.unresolvedCount,
          status: this.getStatus(slotKey)
        }
      }

      // Redline 4 (Read-Only Reconcile Agreement): refuse HTTP 409 if read-only reconcile proved message WAS sent
      // (or failed to verify) while caller asked for `confirmed-not-sent`!
      if (confirmDisposition === 'confirmed-not-sent') {
        if (parsedProof.confirmed === true) {
          const err = new Error(
            `${label}只读对账证实该请求已实际发出（confirmed=true，requestId=${targetRequestId || '未知'}），严禁按「confirmed-not-sent（未发出）」结算解锁以防重复发送！`
          ) as Error & { code?: string; details?: Record<string, unknown> }
          err.code = 'STALE_LOCK_RECONCILE_CONFLICT'
          err.details = {
            platform,
            accountId,
            requestId: targetRequestId,
            operation: targetOperation,
            pidAlive: targetPidAlive,
            hasSubmission: targetHasSubmission,
            confirmed: true,
            historyCount: parsedProof.historyCount,
            confirmDisposition
          }
          throw err
        }
        if (!reconcileOk || parsedProof.confirmed !== false) {
          const err = new Error(
            `${label}只读对账未能明确证实该请求未发出（reconcileOk=${String(reconcileOk)}，confirmed=${String(parsedProof.confirmed)}），已拒绝按「confirmed-not-sent」结算解锁。`
          ) as Error & { code?: string; details?: Record<string, unknown> }
          err.code = 'STALE_LOCK_RECONCILE_UNVERIFIED'
          err.details = {
            platform,
            accountId,
            requestId: targetRequestId,
            operation: targetOperation,
            pidAlive: targetPidAlive,
            hasSubmission: targetHasSubmission,
            confirmed: parsedProof.confirmed,
            historyCount: parsedProof.historyCount,
            reconcileOk,
            confirmDisposition
          }
          throw err
        }
      }

      // Audited Execution on BOSS: invoke native CLI `--settle <disposition> --reason ... --evidence <json-file> --execute`
      const auditReason =
        options.reason?.trim() ||
        options.note?.trim() ||
        `DSH 二步核实结案（${confirmDisposition}）：已通过只读对账核验（pidAlive=false，hasSubmission=${String(targetHasSubmission)}，confirmed=${String(parsedProof.confirmed)}）`
      const auditEvidenceObj: Record<string, unknown> = {
        source: 'dsh-reconcile-stale-lock',
        requestId: targetRequestId,
        operation: targetOperation,
        pidAlive: targetPidAlive,
        hasSubmission: targetHasSubmission,
        confirmed: parsedProof.confirmed,
        historyCount: parsedProof.historyCount,
        verifiedAt: new Date(this.now()).toISOString()
      }
      const auditEvidenceSummary = `reconcile_verified:requestId=${targetRequestId ?? 'unknown'},operation=${targetOperation ?? 'unknown'},pidAlive=${String(targetPidAlive)},hasSubmission=${String(targetHasSubmission)},confirmed=${String(parsedProof.confirmed)},historyCount=${String(parsedProof.historyCount)}`

      let settleRes: CliExecutionResult<Record<string, unknown>> | null = null
      if (targetRequestId && client?.reconcile) {
        settleRes = await client.reconcile({
          requestId: targetRequestId,
          settle: confirmDisposition,
          reason: auditReason,
          evidence: auditEvidenceObj,
          execute: true,
          workspaceDir: slotWorkspace ?? undefined
        })
        if (!settleRes.ok) {
          return {
            action: 'settle_failed',
            cleared: false,
            refusedAutoClear: false,
            needsConfirmation: true,
            reasonCode: settleRes.errorCode || 'RECONCILE_SETTLE_FAILED',
            message:
              settleRes.errorMessage ||
              `${label}执行原生 CLI 可审计结算（--settle ${confirmDisposition}）未成功，未删除残留锁文件，请查看错误详情。`,
            platform,
            accountId,
            lock: lockSummary,
            confirmed: parsedProof.confirmed,
            historyCount: parsedProof.historyCount,
            canConfirmSettle,
            recommendedDisposition,
            confirmDisposition,
            evidence: structuredEvidence,
            reconcileOk: false,
            reconcileErrorCode: settleRes.errorCode,
            reconcileErrorMessage: settleRes.errorMessage,
            verification: settleRes.data,
            unresolvedCount: unresolvedMeta.unresolvedCount,
            oldestUnresolvedAt: unresolvedMeta.oldestUnresolvedAt,
            newestUnresolvedAt: unresolvedMeta.newestUnresolvedAt,
            unresolvedSummary: unresolvedMeta.unresolvedSummary,
            hasActiveLockFile,
            canAbandonHistorical,
            remainingUnresolvedCount: unresolvedMeta.unresolvedCount,
            status: this.getStatus(slotKey)
          }
        }
      }

      let archivedPath: string | null = null
      if (targetLock) {
        archivedPath = await archiveLockFileToResolved(targetLock.lockPath, {
          requestId: targetRequestId,
          operation: targetOperation,
          pid: targetPid,
          pidAlive: targetPidAlive,
          hasSubmission: targetHasSubmission,
          reason: `${auditReason} [${auditEvidenceSummary}]`,
          archivedBy: `dsh-confirmed-settle:${confirmDisposition}`
        })
      }

      const refreshed = await refreshStatusAfterClear()
      return {
        action: 'settled_confirmed',
        cleared: true,
        refusedAutoClear: false,
        needsConfirmation: refreshed.remainingUnresolvedMeta.unresolvedCount > 0,
        reasonCode: 'CONFIRMED_SETTLED',
        confirmDisposition,
        message: `${label}已按人工核实结果（${confirmDisposition}）完成可审计结算并解除残留写锁（${telemetry}），写入通道已恢复。`,
        platform,
        accountId,
        lock: lockSummary,
        confirmed: parsedProof.confirmed,
        historyCount: parsedProof.historyCount,
        canConfirmSettle: false,
        recommendedDisposition: null,
        evidence: {
          ...structuredEvidence,
          canConfirmSettle: false,
          recommendedDisposition: null
        },
        archivedPath,
        reconcileOk: settleRes?.ok ?? true,
        verification: settleRes?.data ?? readOnlyRes?.data ?? null,
        unresolvedCount: refreshed.remainingUnresolvedMeta.unresolvedCount,
        oldestUnresolvedAt: refreshed.remainingUnresolvedMeta.oldestUnresolvedAt,
        newestUnresolvedAt: refreshed.remainingUnresolvedMeta.newestUnresolvedAt,
        unresolvedSummary: refreshed.remainingUnresolvedMeta.unresolvedSummary,
        hasActiveLockFile: refreshed.remainingHasActiveLockFile,
        canAbandonHistorical:
          supportsCliSettle && refreshed.remainingUnresolvedMeta.unresolvedCount > 0,
        settledRequestIds: targetRequestId ? [targetRequestId] : [],
        remainingUnresolvedCount: refreshed.remainingUnresolvedMeta.unresolvedCount,
        status: refreshed.status
      }
    }

    // Tier A/B: Verified dead-PID mark-read OR verified pre-submission (hasSubmission=false + prepared/definitiveNoEffect)
    // Execute native CLI auditable settle + ensure resolved/ audit archive
    const auditReason =
      options.reason?.trim() ||
      options.note?.trim() ||
      `DSH 安全核对结案：已验证 pidAlive=false 且 ${
        isIdempotentMarkRead ? 'operation=mark-read（幂等已读）' : '无提交证据（预提交中断/definitiveNoEffect）'
      }`

    let reconcileRes: CliExecutionResult<Record<string, unknown>> | null = null
    if (targetRequestId && client?.reconcile) {
      if (platform === 'boss' || platform === 'zhilian') {
        reconcileRes = await client.reconcile({
          requestId: targetRequestId,
          settle: 'confirmed-not-sent',
          reason: auditReason,
          execute: true,
          workspaceDir: slotWorkspace ?? undefined
        })
      } else {
        reconcileRes = await client.reconcile({
          requestId: targetRequestId,
          workspaceDir: slotWorkspace ?? undefined
        })
      }
      if (!reconcileRes.ok) {
        return {
          action: 'settle_failed',
          cleared: false,
          refusedAutoClear: false,
          needsConfirmation: false,
          reasonCode: reconcileRes.errorCode || 'RECONCILE_SETTLE_FAILED',
          message:
            reconcileRes.errorMessage ||
            `${label}执行原生 CLI 安全结案未成功，未删除残留锁文件，请查看错误详情。`,
          platform,
          accountId,
          lock: lockSummary,
          reconcileOk: false,
          reconcileErrorCode: reconcileRes.errorCode,
          reconcileErrorMessage: reconcileRes.errorMessage,
          verification: reconcileRes.data,
          status: this.getStatus(slotKey)
        }
      }
    }

    // If lock file still exists after CLI settle (e.g. legacy bare lock or mocked CLI), archive to resolved/
    let archivedPath: string | null = null
    if (targetLock) {
      archivedPath = await archiveLockFileToResolved(targetLock.lockPath, {
        requestId: targetRequestId,
        operation: targetOperation,
        pid: targetPid,
        pidAlive: targetPidAlive,
        hasSubmission: false,
        reason: auditReason,
        archivedBy: 'dsh-reconcile-stale-lock'
      })
    }

    // Item #336 + Item #372 + Item #558 P0: For non-BOSS platforms (`zhilian`, `liepin`, `51job`), also settle proven
    // pre-submission `prepared` mutable JSON intent records on disk offline (NEVER read-only DB evidence!) AND sync SQLite `actions`.
    if (
      platform !== 'boss' &&
      matchingUnresolvedIntent &&
      !isReadOnlyUnresolvedEvidence(matchingUnresolvedIntent) &&
      matchingUnresolvedIntent.provenPreSubmission &&
      !matchingUnresolvedIntent.hasSubmission &&
      !matchingUnresolvedIntent.unreadable
    ) {
      await settlePreSubmissionIntentOfflineOnDisk(platform, matchingUnresolvedIntent, {
        reason: auditReason,
        archivedBy: 'dsh-reconcile-stale-lock',
        now: this.now
      })
      if ((platform === 'liepin' || platform === '51job') && targetRequestId && slotWorkspace) {
        const stamp = new Date(this.now()).toISOString().replace(/[:.]/g, '-')
        await settlePlatformSqliteUnresolvedActionsOffline({
          platform,
          workspaceDir: slotWorkspace,
          disposition: 'confirmed_not_sent',
          requestIds: [targetRequestId],
          onlyPrepared: true,
          backupDir: path.join(slotDir, 'resolved', `reconcile-sqlite-${stamp}`),
          now: this.now
        }).catch(() => undefined)
      }
    }

    const refreshed = await refreshStatusAfterClear()

    return {
      action: 'settled_offline',
      cleared: true,
      refusedAutoClear: false,
      needsConfirmation: false,
      reasonCode: 'SAFE_OFFLINE_SETTLED',
      message: `${label}已通过可审计安全结案清理残留锁（${formatLockTelemetrySummary(lockSummary)}），写入通道已恢复。`,
      platform,
      accountId,
      lock: lockSummary,
      archivedPath,
      reconcileOk: reconcileRes?.ok ?? true,
      verification: reconcileRes?.data ?? null,
      unresolvedCount: refreshed.remainingUnresolvedMeta.unresolvedCount,
      oldestUnresolvedAt: refreshed.remainingUnresolvedMeta.oldestUnresolvedAt,
      newestUnresolvedAt: refreshed.remainingUnresolvedMeta.newestUnresolvedAt,
      unresolvedSummary: refreshed.remainingUnresolvedMeta.unresolvedSummary,
      hasActiveLockFile: refreshed.remainingHasActiveLockFile,
      remainingUnresolvedCount: refreshed.remainingUnresolvedMeta.unresolvedCount,
      status: refreshed.status
    }
  }

  /**
   * Item #339 + Item #372 Layer 2: Strictly controlled one-shot offline dead-lock + SQLite sweep for `@zp` direct HR turns.
   * Hard guarantees:
   * - ZERO network calls (`networkCalls: 0`) and NEVER resends any message/greet.
   * - Hard rejects live PID locks (`ACCOUNT_LOCK_ACTIVE_PID`) or active slot execution.
   * - NEVER touches `platform-stop.json` or `account-sessions/<hash>.state.json` `hold`;
   *   if only a risk hold exists (no dead locks, intents, or unresolved SQLite actions), hard rejects with `BOT_CLEAR_HOLD_FORBIDDEN`.
   * - Sweeps ALL dead/orphan locks (`account.lock`, `reconcile.lock`, `account-sessions/*.lock`, etc.),
   *   ALL unresolved intent files, AND synchronized SQLite `actions` unresolved rows in ONE call (or scoped to explicit `requestId`).
   * - Always creates a `chmod 700` backup snapshot (mode `0600` files including `.sqlite`) BEFORE mutating disk or SQLite,
   *   and verifies `PRAGMA integrity_check = ok`.
   * - Supports all 4 platforms (`boss`, `zhilian`, `liepin`, `51job`) and multi-account disambiguation.
   */
  async clearDeadWriteLockOffline(
    platform: PlatformId,
    options: {
      account?: string
      slotId?: string
      requestId?: string
      disposition?: ClearDeadLockDisposition
      confirmedByUser: boolean
      reason: string
      caller?: string
    }
  ): Promise<ChannelClearDeadLockResult> {
    this.assertPlatformEnabled(platform)
    const label = platformDisplayName(platform)

    if (options.confirmedByUser !== true) {
      throw createCodedError(
        'USER_CONFIRMATION_REQUIRED',
        `清理${label}死进程写锁必须由 HR 明确指令确认（confirmedByUser: true）。`
      )
    }
    const cleanReason = (options.reason ?? '').trim()
    if (cleanReason.length < 4) {
      throw createCodedError(
        'STALE_LOCK_REASON_REQUIRED',
        `清理${label}死进程写锁必须提供不少于 4 个字符的 HR 确认说明（reason）。`
      )
    }

    const requestedDisposition: ClearDeadLockDisposition =
      options.disposition ?? 'auto_from_audit'
    const caller = options.caller?.trim() || '@zp'

    const slots = this.getPlatformAccountSlots(platform)
    const accountHint = (options.account ?? options.slotId ?? '').trim()

    let resolvedSlotKey: ChannelSlotKey | null = null
    let resolvedAccountId: string | null = null
    let resolvedSlotLabel: string | null = null
    let resolvedAccountName: string | null = null

    if (accountHint) {
      const lowerHint = accountHint.toLowerCase()
      const slotStatuses = this.getPlatformSlotStatuses(platform)
      const matched =
        slots.find((s) => s.accountId === accountHint) ??
        slots.find((s) => s.label.trim().toLowerCase() === lowerHint) ??
        slots.find((s) => {
          const st = slotStatuses.find((x) => x.slotId === s.accountId)
          return Boolean(st?.accountName && st.accountName.trim().toLowerCase() === lowerHint)
        })
      if (!matched) {
        const fallback = this.resolveSlotTarget(platform, accountHint)
        resolvedSlotKey = fallback.slotKey
        resolvedAccountId = fallback.slotId
        resolvedSlotLabel = this.getStatus(fallback.slotKey).accountLabel ?? fallback.slotId
        resolvedAccountName = this.getStatus(fallback.slotKey).accountName ?? null
      } else {
        resolvedSlotKey = matched.slotKey
        resolvedAccountId = matched.accountId
        resolvedSlotLabel = matched.label
        resolvedAccountName = this.getStatus(matched.slotKey).accountName ?? null
      }
    } else {
      // Multi-account disambiguation: inspect all slots on this platform offline (locks + intents + SQLite actions)
      const affectedSlots: Array<{
        slot: ResolvedChannelAccountSlot
        accountName: string | null
        inspected: SlotLockInspectionResult
        sqliteActions: InspectedSqliteUnresolvedAction[]
        riskHold: Awaited<ReturnType<typeof inspectSlotRiskHold>>
      }> = []
      const activePidSlots: Array<{
        slot: ResolvedChannelAccountSlot
        activeLock: InspectedLockRecord
      }> = []
      const riskHoldOnlySlots: Array<{
        slot: ResolvedChannelAccountSlot
        riskHoldSummary: string
      }> = []

      for (const slot of slots) {
        const slotDir = this.getSlotStateDir(slot.slotKey)
        const slotWorkspace = this.getSlotWorkspaceDir(slot.slotKey)
        const inspected = await inspectSlotLocksAndIntents(slotDir, {
          platform,
          workspaceDir: slotWorkspace,
          now: this.now,
          isPidAlive: this.isPidAlive
        })
        const sqliteInfo = await inspectPlatformSqliteUnresolvedActions(platform, slotWorkspace)
        const riskHold = await inspectSlotRiskHold(slotDir, {
          platform,
          workspaceDir: slotWorkspace
        })
        const st = this.getStatus(slot.slotKey)
        if (inspected.activePidLocks.length > 0) {
          activePidSlots.push({ slot, activeLock: inspected.activePidLocks[0]! })
        }
        const deadLocks = [
          ...inspected.staleLocks,
          ...inspected.suppressedMarkReadLocks,
          ...inspected.selfHealingLocks.filter((l) => l.pidAlive !== true)
        ]
        const hasDeadOrUnresolved =
          deadLocks.length > 0 ||
          inspected.allUnresolvedIntents.length > 0 ||
          sqliteInfo.unresolvedActions.length > 0 ||
          Boolean(inspected.sqliteInspectionError) ||
          Boolean(sqliteInfo.inspectionError)
        if (hasDeadOrUnresolved) {
          affectedSlots.push({
            slot,
            accountName: st.accountName ?? null,
            inspected,
            sqliteActions: sqliteInfo.unresolvedActions,
            riskHold
          })
        } else if (
          riskHold.hasActiveRiskHold ||
          (st.state === 'intervention_required' && st.interventionKind === 'risk_or_auth')
        ) {
          riskHoldOnlySlots.push({
            slot,
            riskHoldSummary:
              riskHold.summary ?? st.interventionCode ?? 'platform-stop.json / risk hold'
          })
        }
      }

      if (affectedSlots.length > 1) {
        const candidates = affectedSlots.map(({ slot, accountName, inspected, sqliteActions }) => {
          const primaryLock =
            inspected.staleLocks[0] ??
            inspected.suppressedMarkReadLocks[0] ??
            inspected.selfHealingLocks.find((l) => l.pidAlive !== true) ??
            null
          const primaryIntent =
            inspected.unresolvedIntents[0] ?? inspected.allUnresolvedIntents[0] ?? null
          const primarySqlite = sqliteActions[0] ?? null
          return {
            accountId: slot.accountId,
            slotKey: slot.slotKey,
            label: slot.label,
            accountName,
            requestId: primaryLock?.requestId ?? primaryIntent?.requestId ?? primarySqlite?.requestId ?? null,
            operation: primaryLock?.operation ?? primaryIntent?.operation ?? primarySqlite?.budget ?? null,
            hasSubmission:
              primaryLock?.hasSubmission ??
              primaryIntent?.hasSubmission ??
              primarySqlite?.hasSubmission ??
              false
          }
        })
        const defaultSlot = slots.find((s) => s.isDefault) ?? slots[0]!
        const totalRemaining = affectedSlots.reduce(
          (acc, a) => acc + a.inspected.allUnresolvedIntents.length + a.sqliteActions.length,
          0
        )
        return {
          ok: false,
          action: 'disambiguation_required',
          cleared: false,
          networkCalls: 0,
          platform,
          accountId: defaultSlot.accountId,
          slotKey: defaultSlot.slotKey,
          accountLabel: defaultSlot.label,
          accountName: this.getStatus(defaultSlot.slotKey).accountName ?? null,
          requestId: null,
          operation: null,
          requestedDisposition,
          resolvedDisposition: null,
          settlementMethod: 'none',
          noRetryConfirmed: true,
          reasonCode: 'ACCOUNT_DISAMBIGUATION_REQUIRED',
          message: `${label}有 ${affectedSlots.length} 个账号存在死进程写锁或未决写入，请指定具体账号（account）后再执行清锁：${candidates.map((c) => `${c.accountName || c.label}(${c.accountId})`).join('、')}。`,
          backupDir: null,
          backedUpFiles: [],
          archivedLockPath: null,
          auditRecordPath: null,
          auditProof: null,
          riskHoldPresent: affectedSlots.some((a) => a.riskHold.hasActiveRiskHold),
          riskHoldUntouched: true,
          riskHoldDetails: null,
          clearedLocks: 0,
          clearedIntents: 0,
          clearedSqliteActions: 0,
          remainingUnresolved: totalRemaining,
          remainingUnresolvedCount: totalRemaining,
          readyToWork: false,
          sqliteIntegrityOk: true,
          candidates
        }
      }

      if (affectedSlots.length === 1) {
        const chosen = affectedSlots[0]!
        resolvedSlotKey = chosen.slot.slotKey
        resolvedAccountId = chosen.slot.accountId
        resolvedSlotLabel = chosen.slot.label
        resolvedAccountName = chosen.accountName
      } else if (activePidSlots.length > 0) {
        const active = activePidSlots[0]!
        const err = createCodedError(
          'ACCOUNT_LOCK_ACTIVE_PID',
          `${label}（${active.slot.label}）写锁所属进程仍在运行（PID ${active.activeLock.pid} 存活，操作=${active.activeLock.operation || '未知'}），严禁清理活跃锁，请等待原操作自然结束。`
        )
        throw err
      } else if (riskHoldOnlySlots.length > 0) {
        const holdOnly = riskHoldOnlySlots[0]!
        throw createCodedError(
          'BOT_CLEAR_HOLD_FORBIDDEN',
          `风控安全红线：${label}（${holdOnly.slot.label}）当前仅存在平台风控/暂停锁（${holdOnly.riskHoldSummary}），无死进程写锁可清；Bot 严禁解除风控/验证码/登录暂停锁，请 HR 在官网核实账号正常后于桌面端手动解除。`
        )
      } else {
        const defaultSlot = slots.find((s) => s.isDefault) ?? slots[0]!
        resolvedSlotKey = defaultSlot.slotKey
        resolvedAccountId = defaultSlot.accountId
        resolvedSlotLabel = defaultSlot.label
        resolvedAccountName = this.getStatus(defaultSlot.slotKey).accountName ?? null
      }
    }

    const slotKey = resolvedSlotKey!
    const accountId = resolvedAccountId!
    const slotDir = this.getSlotStateDir(slotKey)
    const slotWorkspace = this.getSlotWorkspaceDir(slotKey)
    const currentStatus = this.getStatus(slotKey)

    // Hard Gate 3a: Refuse if an active CLI subprocess / mutex is currently executing on this slot
    if (
      currentStatus.state === 'syncing_to_ai' ||
      currentStatus.state === 'pausing_ai' ||
      (this.platformMutexCounts.get(slotKey) ?? 0) > 0 ||
      this.activeTaskByPlatform.has(slotKey)
    ) {
      throw createCodedError(
        'ACCOUNT_LOCK_ACTIVE_PID',
        `${label}该账号当前仍有活跃任务或写操作正在执行，严禁清理活跃写锁，请等待本步自然结束后再核查。`
      )
    }

    const requestedId = options.requestId?.trim() || null
    const inspected = await inspectSlotLocksAndIntents(slotDir, {
      platform,
      workspaceDir: slotWorkspace,
      now: this.now,
      isPidAlive: this.isPidAlive
    })
    const sqliteInfo = await inspectPlatformSqliteUnresolvedActions(platform, slotWorkspace, {
      requestId: requestedId
    })
    const riskHold = await inspectSlotRiskHold(slotDir, {
      platform,
      workspaceDir: slotWorkspace
    })
    const hasRiskOrAuthIntervention =
      currentStatus.state === 'intervention_required' &&
      currentStatus.interventionKind === 'risk_or_auth' &&
      !isWriteLockErrorCode(currentStatus.interventionCode, currentStatus.interventionReason)
    const riskHoldPresent = riskHold.hasActiveRiskHold || hasRiskOrAuthIntervention
    const riskHoldDetails =
      riskHold.summary ??
      (hasRiskOrAuthIntervention
        ? currentStatus.interventionCode || currentStatus.interventionReason || 'risk_or_auth'
        : null)

    const initialSqliteErr = inspected.sqliteInspectionError ?? sqliteInfo.inspectionError
    if (initialSqliteErr) {
      return {
        ok: false,
        action: 'settle_failed',
        cleared: false,
        networkCalls: 0,
        platform,
        accountId,
        slotKey,
        accountLabel: resolvedSlotLabel,
        accountName: resolvedAccountName,
        requestId: requestedId,
        operation: null,
        requestedDisposition,
        resolvedDisposition: null,
        settlementMethod: 'none',
        noRetryConfirmed: true,
        reasonCode: initialSqliteErr.code,
        message: `${label}本地 SQLite 账本只读核验失败（${initialSqliteErr.code}：${initialSqliteErr.message}），已保守阻断离线清锁且未改动任何文件。`,
        backupDir: null,
        backedUpFiles: [],
        archivedLockPath: null,
        auditRecordPath: null,
        auditProof: null,
        riskHoldPresent,
        riskHoldUntouched: true,
        riskHoldDetails,
        clearedLocks: 0,
        clearedIntents: 0,
        clearedSqliteActions: 0,
        remainingUnresolved: Math.max(
          1,
          inspected.allUnresolvedIntents.length +
            sqliteInfo.unresolvedActions.length +
            sqliteInfo.ambiguousUnownedActions.length
        ),
        remainingUnresolvedCount: Math.max(
          1,
          inspected.allUnresolvedIntents.length +
            sqliteInfo.unresolvedActions.length +
            sqliteInfo.ambiguousUnownedActions.length
        ),
        readyToWork: false,
        sqliteIntegrityOk: false
      }
    }

    // Hard Gate 3b: Refuse if ANY active PID lock exists on disk (never touch live PID lock, including live reconcile.lock!)
    const activePidLock =
      (requestedId
        ? inspected.activePidLocks.find((l) => l.requestId === requestedId)
        : undefined) ?? inspected.activePidLocks[0]
    if (activePidLock) {
      const err = createCodedError(
        'ACCOUNT_LOCK_ACTIVE_PID',
        `${label}写锁所属进程仍在运行（PID ${activePidLock.pid} 存活，操作=${activePidLock.operation || '未知'}），严禁清理活跃锁，请等待原操作自然结束。`
      ) as Error & { details?: Record<string, unknown> }
      err.details = {
        platform,
        accountId,
        requestId: activePidLock.requestId,
        operation: activePidLock.operation,
        pid: activePidLock.pid,
        pidAlive: true
      }
      throw err
    }

    const allDeadLocks = [
      ...inspected.staleLocks,
      ...inspected.suppressedMarkReadLocks,
      ...inspected.selfHealingLocks.filter((l) => l.pidAlive !== true)
    ]
    const deadLockPathSet = new Set(allDeadLocks.map((l) => l.lockPath))
    const unverifiedPidlessLocks = inspected.locks.filter(
      (l) =>
        !deadLockPathSet.has(l.lockPath) &&
        l.pidAlive !== true &&
        !l.suppressedSelfHealing &&
        !l.suppressedIdempotentMarkRead &&
        (l.requiresManualReview || l.phase === 'write' || l.pid === null || l.unreadable)
    )
    const targetUnverifiedPidlessLocks = requestedId
      ? unverifiedPidlessLocks.filter((l) => !l.requestId || l.requestId === requestedId)
      : unverifiedPidlessLocks
    const targetLocks = requestedId
      ? allDeadLocks.filter(
          (l) => l.requestId === requestedId || l.lockKind === 'reconcile_mutex'
        )
      : allDeadLocks
    const targetIntents = requestedId
      ? inspected.allUnresolvedIntents.filter((i) => i.requestId === requestedId)
      : inspected.allUnresolvedIntents
    const mutableTargetIntents = targetIntents.filter((i) => !isReadOnlyUnresolvedEvidence(i))
    const readOnlyTargetIntents = targetIntents.filter((i) => isReadOnlyUnresolvedEvidence(i))
    const targetSqliteActions = requestedId
      ? sqliteInfo.unresolvedActions.filter((a) => a.requestId === requestedId)
      : sqliteInfo.unresolvedActions
    const targetAmbiguousSqliteActions = requestedId
      ? sqliteInfo.ambiguousUnownedActions.filter((a) => a.requestId === requestedId)
      : sqliteInfo.ambiguousUnownedActions

    // Hard Gate 3b-2 (Fix ④): Fresh PID-less / unverified manual-review write locks MUST NEVER be
    // reported as `no_dead_lock` or `readyToWork: true`!
    if (
      targetUnverifiedPidlessLocks.length > 0 &&
      targetLocks.length === 0 &&
      mutableTargetIntents.length === 0 &&
      targetSqliteActions.length === 0
    ) {
      const dbIntegrity = sqliteInfo.ledgerPath
        ? (await verifySqliteIntegrityReadOnly(sqliteInfo.ledgerPath)).ok
        : false
      const firstUnverified = targetUnverifiedPidlessLocks[0]!
      return {
        ok: false,
        action: 'settle_failed',
        cleared: false,
        networkCalls: 0,
        platform,
        accountId,
        slotKey,
        accountLabel: resolvedSlotLabel,
        accountName: resolvedAccountName,
        requestId: requestedId ?? firstUnverified.requestId,
        operation: firstUnverified.operation,
        requestedDisposition,
        resolvedDisposition: null,
        settlementMethod: 'none',
        noRetryConfirmed: true,
        reasonCode: 'UNVERIFIED_PIDLESS_WRITE_LOCK_PRESENT',
        message: `${label}检测到缺少进程号（PID）或尚未确认死亡的写锁（${firstUnverified.displayPath}），无法证明原写进程已结束，已保守阻断且未清理锁文件。`,
        backupDir: null,
        backedUpFiles: [],
        archivedLockPath: null,
        auditRecordPath: null,
        auditProof: null,
        riskHoldPresent,
        riskHoldUntouched: true,
        riskHoldDetails,
        clearedLocks: 0,
        clearedIntents: 0,
        clearedSqliteActions: 0,
        remainingUnresolved: Math.max(
          1,
          targetUnverifiedPidlessLocks.length +
            readOnlyTargetIntents.length +
            targetAmbiguousSqliteActions.length
        ),
        remainingUnresolvedCount: Math.max(
          1,
          targetUnverifiedPidlessLocks.length +
            readOnlyTargetIntents.length +
            targetAmbiguousSqliteActions.length
        ),
        readyToWork: false,
        sqliteIntegrityOk: dbIntegrity
      }
    }

    // Hard Gate 3b-3 (Fix ①): Unowned (account IS NULL) SQLite `actions` rows MUST NEVER be treated
    // as owned by this account or updated by `request_id` alone — zero writes, fail closed!
    if (targetAmbiguousSqliteActions.length > 0) {
      const dbIntegrity = sqliteInfo.ledgerPath
        ? (await verifySqliteIntegrityReadOnly(sqliteInfo.ledgerPath)).ok
        : false
      const firstUnowned = targetAmbiguousSqliteActions[0]!
      return {
        ok: false,
        action: 'settle_failed',
        cleared: false,
        networkCalls: 0,
        platform,
        accountId,
        slotKey,
        accountLabel: resolvedSlotLabel,
        accountName: resolvedAccountName,
        requestId: requestedId ?? firstUnowned.requestId,
        operation: firstUnowned.budget,
        requestedDisposition,
        resolvedDisposition: null,
        settlementMethod: 'none',
        noRetryConfirmed: true,
        reasonCode: 'AMBIGUOUS_UNOWNED_SQLITE_ACTION',
        message: `${label}SQLite actions 存在 ${targetAmbiguousSqliteActions.length} 条归属账号为空（NULL）的未决记录（${firstUnowned.requestId}），空归属不可视作本账号且严禁按 request_id 单独更新；已零写入阻断并保留原库。`,
        backupDir: null,
        backedUpFiles: [],
        archivedLockPath: null,
        auditRecordPath: null,
        auditProof: null,
        riskHoldPresent,
        riskHoldUntouched: true,
        riskHoldDetails,
        clearedLocks: 0,
        clearedIntents: 0,
        clearedSqliteActions: 0,
        remainingUnresolved: Math.max(
          1,
          targetAmbiguousSqliteActions.length + targetSqliteActions.length
        ),
        remainingUnresolvedCount: Math.max(
          1,
          targetAmbiguousSqliteActions.length + targetSqliteActions.length
        ),
        readyToWork: false,
        sqliteIntegrityOk: dbIntegrity
      }
    }

    // Hard Gate 3c: If NO dead locks, NO unresolved intents, AND NO unresolved SQLite actions exist -> check risk hold!
    if (
      targetLocks.length === 0 &&
      targetIntents.length === 0 &&
      targetSqliteActions.length === 0
    ) {
      if (riskHoldPresent) {
        throw createCodedError(
          'BOT_CLEAR_HOLD_FORBIDDEN',
          `风控安全红线：${label}当前仅存在平台风控/暂停锁（${riskHoldDetails ?? 'platform-stop.json'}），不存在可清理的死进程写锁；Bot 严禁解除风控/验证码/登录暂停锁，请 HR 在官网核实账号正常后于桌面端手动解除。`
        )
      }
      const noDeadLockIntegrityOk = sqliteInfo.ledgerPath
        ? (await verifySqliteIntegrityReadOnly(sqliteInfo.ledgerPath)).ok
        : !sqliteInfo.exists
      return {
        ok: true,
        action: 'no_dead_lock',
        cleared: false,
        networkCalls: 0,
        platform,
        accountId,
        slotKey,
        accountLabel: resolvedSlotLabel,
        accountName: resolvedAccountName,
        requestId: requestedId,
        operation: null,
        requestedDisposition,
        resolvedDisposition: null,
        settlementMethod: 'none',
        noRetryConfirmed: true,
        reasonCode: 'NO_DEAD_LOCK',
        message: `${label}当前未检测到死进程写锁、未决写入或 SQLite 未决动作，通道就绪无需清理。`,
        backupDir: null,
        backedUpFiles: [],
        archivedLockPath: null,
        auditRecordPath: null,
        auditProof: null,
        riskHoldPresent: false,
        riskHoldUntouched: true,
        riskHoldDetails: null,
        clearedLocks: 0,
        clearedIntents: 0,
        clearedSqliteActions: 0,
        remainingUnresolved: 0,
        remainingUnresolvedCount: 0,
        readyToWork: noDeadLockIntegrityOk,
        sqliteIntegrityOk: noDeadLockIntegrityOk
      }
    }

    // Item #558 P0 Hard Gate 3d: When unresolved writes exist ONLY in read-only ledger/collection evidence
    // (e.g. `zhilian-ledger.sqlite#action_events` or `unfinished-contacts`) with ZERO mutable dead lock / JSON
    // / `actions` targets, NEVER touch SQLite or fake-settle via JSON overwrite — conservatively block!
    if (
      targetLocks.length === 0 &&
      mutableTargetIntents.length === 0 &&
      targetSqliteActions.length === 0 &&
      readOnlyTargetIntents.length > 0
    ) {
      const primaryReadOnly = readOnlyTargetIntents[0]!
      const dbReadOnlyTarget = readOnlyTargetIntents.find(
        (i) => i.artifactKind === 'sqlite_action_event' || i.artifactKind === 'sqlite_contact_ledger'
      )
      const integrityCheck = dbReadOnlyTarget
        ? await verifySqliteIntegrityReadOnly(dbReadOnlyTarget.sourcePath)
        : { ok: true, error: null }
      return {
        ok: false,
        action: 'settle_failed',
        cleared: false,
        networkCalls: 0,
        platform,
        accountId,
        slotKey,
        accountLabel: resolvedSlotLabel,
        accountName: resolvedAccountName,
        requestId: requestedId ?? primaryReadOnly.requestId,
        operation: primaryReadOnly.operation,
        requestedDisposition,
        resolvedDisposition: null,
        settlementMethod: 'none',
        noRetryConfirmed: true,
        reasonCode: 'READONLY_LEDGER_EVIDENCE_NOT_SETTLABLE_OFFLINE',
        message: `${label}当前仅检测到只读账本/聚合未决证据（${primaryReadOnly.displayPath}，共 ${readOnlyTargetIntents.length} 条），无可离线归档的锁文件或单条请求 JSON；已严禁覆写或修改数据库文件，请先核实平台真实回执后再按规范对账结案。`,
        backupDir: null,
        backedUpFiles: [],
        archivedLockPath: null,
        auditRecordPath: null,
        auditProof: null,
        riskHoldPresent,
        riskHoldUntouched: true,
        riskHoldDetails,
        clearedLocks: 0,
        clearedIntents: 0,
        clearedSqliteActions: 0,
        remainingUnresolved: readOnlyTargetIntents.length,
        remainingUnresolvedCount: readOnlyTargetIntents.length,
        readyToWork: false,
        sqliteIntegrityOk: integrityCheck.ok
      }
    }

    const targetLock =
      targetLocks.find((l) => l.lockKind === 'write_journal' || l.lockKind === 'session_mutex') ??
      targetLocks[0] ??
      null
    const targetIntent =
      (targetLock?.requestId
        ? mutableTargetIntents.find((i) => i.requestId === targetLock.requestId)
        : undefined) ??
      mutableTargetIntents.find((i) => !i.idempotentMarkRead) ??
      mutableTargetIntents[0] ??
      null
    const targetSqlitePrimary = targetSqliteActions[0] ?? null

    const targetRequestId =
      requestedId ||
      targetLock?.requestId ||
      targetIntent?.requestId ||
      targetSqlitePrimary?.requestId ||
      null
    const targetOperation =
      targetLock?.operation ?? targetIntent?.operation ?? targetSqlitePrimary?.budget ?? null
    const targetHasSubmission = Boolean(
      targetLocks.some((l) => l.hasSubmission) ||
        mutableTargetIntents.some((i) => i.hasSubmission) ||
        targetSqliteActions.some((a) => a.hasSubmission)
    )
    const allTargetsProvenPreSubmission = Boolean(
      !targetHasSubmission &&
        targetLocks.every(
          (l) =>
            l.lockKind === 'reconcile_mutex' ||
            l.lockKind === 'pacing_mutex' ||
            (l.lockKind === 'session_mutex' && l.suppressedSelfHealing) ||
            (!l.unreadable &&
              (l.provenPreSubmission || isIdempotentReadStateOperation(l.operation)))
        ) &&
        mutableTargetIntents.every(
          (i) => !i.unreadable && (i.provenPreSubmission || i.idempotentMarkRead)
        ) &&
        targetSqliteActions.every((a) => a.provenPreSubmission)
    )

    // Inspect local request-audit.jsonl / local journal files (ZERO network calls!)
    let lockMtimeMs: number | null = null
    if (targetLock) {
      try {
        const st = await fs.lstat(targetLock.lockPath)
        lockMtimeMs = st.mtimeMs
      } catch {
        lockMtimeMs = null
      }
    }
    const auditProof = await inspectLocalRequestAuditProof(slotDir, {
      platform,
      requestId: targetRequestId,
      operation: targetOperation,
      lockDir: targetLock?.lockDir ?? targetIntent?.lockDir ?? slotDir,
      startedAt: targetLock?.startedAt ?? targetIntent?.startedAt ?? targetSqlitePrimary?.createdAt ?? null,
      lockMtimeMs
    })

    // Resolve disposition safely (overall + per-requestId for multi-item full-slot sweep)
    let resolvedDisposition: ClearDeadLockResolvedDisposition
    if (requestedDisposition === 'auto_from_audit') {
      if (auditProof.provenSent) {
        resolvedDisposition = 'confirmed_sent'
      } else if (allTargetsProvenPreSubmission) {
        resolvedDisposition = 'confirmed_not_sent'
      } else {
        resolvedDisposition = 'abandoned_no_retry'
      }
    } else {
      resolvedDisposition = requestedDisposition
    }

    // Safety Redline: NEVER allow `confirmed_not_sent` if submission exists OR audit proves 200/200 sent!
    if (resolvedDisposition === 'confirmed_not_sent') {
      if (auditProof.provenSent) {
        throw createCodedError(
          'AUDIT_PROOF_CONFLICT_SENT',
          `${label}本地审计流水已证实请求 ${targetRequestId || '未知'} 返回成功（${auditProof.endpoint ?? 'write'} ${auditProof.httpStatus}/${auditProof.businessCode}），严禁按「confirmed_not_sent（未发出）」归档清锁以防重复发送；请按 confirmed_sent（已送达不重发）归档。`
        )
      }
      if (targetHasSubmission) {
        throw createCodedError(
          'STALE_LOCK_HAS_SUBMISSION',
          `${label}请求 ${targetRequestId || '未知'} 已存在外发提交记录（hasSubmission=true），严禁按「confirmed_not_sent（未发出）」清锁以防重发；可按 abandoned_no_retry（离线归档永不重发）或 confirmed_sent 处理。`
        )
      }
    }

    const dispositionByRequestId = new Map<string, ClearDeadLockResolvedDisposition>()
    if (requestedDisposition === 'auto_from_audit') {
      for (const intent of mutableTargetIntents) {
        if (intent.requestId === targetRequestId) {
          dispositionByRequestId.set(intent.requestId, resolvedDisposition)
          continue
        }
        const itemAudit = await inspectLocalRequestAuditProof(slotDir, {
          platform,
          requestId: intent.requestId,
          operation: intent.operation,
          lockDir: intent.lockDir,
          startedAt: intent.startedAt
        })
        if (itemAudit.provenSent) {
          dispositionByRequestId.set(intent.requestId, 'confirmed_sent')
        } else if (!intent.unreadable && !intent.hasSubmission && (intent.provenPreSubmission || intent.idempotentMarkRead)) {
          dispositionByRequestId.set(intent.requestId, 'confirmed_not_sent')
        } else {
          dispositionByRequestId.set(intent.requestId, 'abandoned_no_retry')
        }
      }
      for (const row of targetSqliteActions) {
        if (dispositionByRequestId.has(row.requestId)) continue
        dispositionByRequestId.set(
          row.requestId,
          row.provenPreSubmission && !row.hasSubmission ? 'confirmed_not_sent' : 'abandoned_no_retry'
        )
      }
    }

    // Hard Gate 4a: Mandatory `chmod 700` backup snapshot BEFORE ANY mutation (mutable locks + mutable JSON intents + SQLite `actions` ledger ONLY!)
    const backupFileCandidates: Array<string | null | undefined> = [
      ...targetLocks.map((l) => l.lockPath),
      ...mutableTargetIntents.map((i) => i.sourcePath)
    ]
    const allReqIdsForBackup = new Set<string>()
    if (targetRequestId) allReqIdsForBackup.add(targetRequestId)
    for (const l of targetLocks) {
      if (l.requestId) allReqIdsForBackup.add(l.requestId)
    }
    for (const i of mutableTargetIntents) {
      allReqIdsForBackup.add(i.requestId)
    }
    for (const reqId of allReqIdsForBackup) {
      if (platform === 'boss') {
        const paired =
          targetLocks.find((l) => l.requestId === reqId)?.lockDir ??
          mutableTargetIntents.find((i) => i.requestId === reqId)?.lockDir ??
          slotDir
        backupFileCandidates.push(
          path.join(paired, `${reqId}.intent.json`),
          path.join(paired, `${reqId}.submission.json`),
          path.join(paired, `${reqId}.receipt.json`)
        )
      } else if (platform === 'zhilian') {
        backupFileCandidates.push(path.join(slotDir, 'requests', `${reqId}.json`))
      }
    }
    if (sqliteInfo.ledgerPath && targetSqliteActions.length > 0) {
      backupFileCandidates.push(
        sqliteInfo.ledgerPath,
        `${sqliteInfo.ledgerPath}-wal`,
        `${sqliteInfo.ledgerPath}-shm`
      )
    }
    const { backupDir, backedUpFiles } = await backupDeadLockArtifacts(slotDir, {
      platform,
      accountId,
      requestId: targetRequestId,
      operation: targetOperation,
      disposition: resolvedDisposition,
      reason: cleanReason,
      caller,
      filePaths: backupFileCandidates,
      auditProof,
      now: this.now
    })

    const cliSettleMap: Record<
      ClearDeadLockResolvedDisposition,
      'confirmed-sent' | 'confirmed-not-sent' | 'abandoned-no-retry'
    > = {
      confirmed_sent: 'confirmed-sent',
      confirmed_not_sent: 'confirmed-not-sent',
      abandoned_no_retry: 'abandoned-no-retry'
    }
    const cliSettleValue = cliSettleMap[resolvedDisposition]
    const archivedBy = `zp-clear-dead-lock:${cliSettleValue}`

    let settlementMethod: 'cli_offline' | 'host_offline_atomic' = 'host_offline_atomic'
    let archivedLockPath: string | null = null
    let auditRecordPath: string | null = null
    let clearedLocks = 0
    let clearedIntents = 0
    let clearedSqliteActions = 0
    let sqliteIntegrityOk = true

    const handledLockPaths = new Set<string>()
    const client = this.protocolClients.get(slotKey)

    // Step 1: Settle ALL unresolved write intents in this slot in one sweep
    interface SweepIntentUnit {
      requestId: string
      operation: string | null
      intent: InspectedUnresolvedIntent | null
      lock: InspectedLockRecord | null
    }
    const sweepUnits: SweepIntentUnit[] = []
    const seenSweepReqIds = new Set<string>()
    for (const intent of mutableTargetIntents) {
      if (seenSweepReqIds.has(intent.requestId)) continue
      seenSweepReqIds.add(intent.requestId)
      const pairedLock =
        targetLocks.find(
          (l) => l.requestId === intent.requestId && !handledLockPaths.has(l.lockPath)
        ) ?? null
      sweepUnits.push({
        requestId: intent.requestId,
        operation: intent.operation ?? pairedLock?.operation ?? null,
        intent,
        lock: pairedLock
      })
    }
    for (const lock of targetLocks) {
      if (
        lock.requestId &&
        !seenSweepReqIds.has(lock.requestId) &&
        (lock.lockKind === 'write_journal' || lock.lockKind === 'session_mutex')
      ) {
        seenSweepReqIds.add(lock.requestId)
        sweepUnits.push({
          requestId: lock.requestId,
          operation: lock.operation,
          intent: null,
          lock
        })
      }
    }

    for (const unit of sweepUnits) {
      const unitDisp = dispositionByRequestId.get(unit.requestId) ?? resolvedDisposition
      const unitCliSettle = cliSettleMap[unitDisp]
      const unitArchivedBy = `zp-clear-dead-lock:${unitCliSettle}`
      const canUseOfflineCliSettle =
        Boolean(unit.requestId && client?.reconcile) &&
        ((platform === 'boss' && Boolean(unit.intent || unit.lock?.intentPresent)) ||
          (platform === 'zhilian' && unitDisp === 'confirmed_not_sent'))

      let cliHandled = false
      if (canUseOfflineCliSettle && client?.reconcile) {
        const cliEvidence: Record<string, unknown> = {
          source: unitArchivedBy,
          caller,
          confirmedByUser: true,
          operatorReason: cleanReason,
          disposition: unitCliSettle,
          noRetryConfirmed: true,
          backupDir,
          ...(auditProof.provenSent && unit.requestId === targetRequestId ? { auditProof } : {}),
          verifiedAt: new Date(this.now()).toISOString()
        }
        const settleRes = await client.reconcile({
          requestId: unit.requestId,
          settle: unitCliSettle,
          reason: cleanReason,
          evidence: cliEvidence,
          execute: true,
          workspaceDir: slotWorkspace ?? undefined
        })
        if (settleRes.ok) {
          cliHandled = true
          settlementMethod = 'cli_offline'
          if (unit.intent) clearedIntents += 1
          if (unit.lock) {
            const archived = await archiveLockFileToResolved(unit.lock.lockPath, {
              requestId: unit.requestId,
              operation: unit.operation,
              pid: unit.lock.pid,
              pidAlive: false,
              hasSubmission: unit.lock.hasSubmission,
              reason: `${cleanReason} [${unitCliSettle}:backup=${path.basename(backupDir)}]`,
              archivedBy: unitArchivedBy
            })
            handledLockPaths.add(unit.lock.lockPath)
            clearedLocks += 1
            if (archived && !archivedLockPath) archivedLockPath = archived
          }
          if (
            platform === 'zhilian' &&
            unitDisp === 'confirmed_not_sent' &&
            unit.intent &&
            unit.intent.provenPreSubmission
          ) {
            const postCheck = await inspectSlotLocksAndIntents(slotDir, {
              platform,
              workspaceDir: slotWorkspace,
              now: this.now,
              isPidAlive: this.isPidAlive
            })
            if (postCheck.allUnresolvedIntents.some((i) => i.requestId === unit.requestId)) {
              await settlePreSubmissionIntentOfflineOnDisk(platform, unit.intent, {
                reason: cleanReason,
                archivedBy: unitArchivedBy,
                now: this.now
              })
            }
          }
        } else if (
          settleRes.errorCode === 'ACCOUNT_LOCK_ACTIVE_PID' ||
          settleRes.errorCode === 'RECONCILE_CONFLICT_PLATFORM_ACCEPTED' ||
          settleRes.errorCode === 'RECONCILE_SUBMISSION_EXISTS'
        ) {
          throw createCodedError(
            settleRes.errorCode,
            settleRes.errorMessage || `${label}离线结案被 CLI 安全护栏拒绝（${settleRes.errorCode}）。`
          )
        } else if (
          settleRes.errorCode !== 'CLI_NOT_FOUND' &&
          settleRes.errorCode !== 'ACCOUNT_NOT_BOUND' &&
          settleRes.errorCode !== 'WORKSPACE_NOT_INITIALIZED' &&
          settleRes.errorCode !== 'WORKSPACE_NOT_FOUND' &&
          clearedIntents === 0 &&
          clearedLocks === 0
        ) {
          const totalUnresolved = inspected.allUnresolvedIntents.length + targetSqliteActions.length
          return {
            ok: false,
            action: 'settle_failed',
            cleared: false,
            networkCalls: 0,
            platform,
            accountId,
            slotKey,
            accountLabel: resolvedSlotLabel,
            accountName: resolvedAccountName,
            requestId: targetRequestId,
            operation: targetOperation,
            requestedDisposition,
            resolvedDisposition,
            settlementMethod: 'cli_offline',
            noRetryConfirmed: true,
            reasonCode: settleRes.errorCode || 'RECONCILE_SETTLE_FAILED',
            message:
              settleRes.errorMessage ||
              `${label}离线 CLI 结案失败，原始锁文件未删除，备份已留存至 ${backupDir}。`,
            backupDir,
            backedUpFiles,
            archivedLockPath: null,
            auditRecordPath: null,
            auditProof,
            riskHoldPresent,
            riskHoldUntouched: true,
            riskHoldDetails,
            clearedLocks: 0,
            clearedIntents: 0,
            clearedSqliteActions: 0,
            remainingUnresolved: totalUnresolved,
            remainingUnresolvedCount: totalUnresolved,
            readyToWork: false,
            sqliteIntegrityOk: true
          }
        }
      }

      if (!cliHandled) {
        const diskRes = await settleDeadWriteLockOfflineOnDisk({
          platform,
          slotDir,
          accountId,
          disposition: unitDisp,
          reason: cleanReason,
          archivedBy: unitArchivedBy,
          backupDir,
          auditProof: unit.requestId === targetRequestId ? auditProof : null,
          targetLock: unit.lock,
          targetIntent: unit.intent,
          requestId: unit.requestId,
          operation: unit.operation,
          isPidAlive: this.isPidAlive,
          now: this.now
        })
        if (unit.intent) clearedIntents += 1
        if (unit.lock) {
          handledLockPaths.add(unit.lock.lockPath)
          if (diskRes.archivedLockPath) {
            clearedLocks += 1
            if (!archivedLockPath) archivedLockPath = diskRes.archivedLockPath
          }
        }
        if (diskRes.auditRecordPath) auditRecordPath = diskRes.auditRecordPath
      }
    }

    // Step 2: Archive ALL remaining dead/orphan lock files in this slot (account.lock, reconcile.lock, account-sessions/*.lock, etc.)
    for (const lock of targetLocks) {
      if (handledLockPaths.has(lock.lockPath)) continue
      // TOCTOU re-verify PID is not alive before archiving
      try {
        const st = await fs.lstat(lock.lockPath)
        if (!st.isSymbolicLink() && st.isFile()) {
          const raw = await fs.readFile(lock.lockPath, 'utf8')
          const pidMatch = /"pid"\s*:\s*(\d+)/.exec(raw) ?? (/^\s*(\d+)\s*$/.exec(raw))
          const livePid = pidMatch ? Number(pidMatch[1]) : null
          if (livePid && Number.isInteger(livePid) && livePid > 0 && this.isPidAlive(livePid)) {
            throw createCodedError(
              'ACCOUNT_LOCK_ACTIVE_PID',
              `${label}锁文件 ${lock.displayPath} 所属进程 PID ${livePid} 仍在运行，已中止清理。`
            )
          }
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code === 'ACCOUNT_LOCK_ACTIVE_PID') throw err
      }
      const archived = await archiveLockFileToResolved(lock.lockPath, {
        requestId: lock.requestId,
        operation: lock.operation,
        pid: lock.pid,
        pidAlive: lock.pidAlive,
        hasSubmission: lock.hasSubmission,
        reason: `${cleanReason} [${cliSettleValue}:full_slot_sweep:backup=${path.basename(backupDir)}]`,
        archivedBy
      })
      handledLockPaths.add(lock.lockPath)
      if (archived) {
        clearedLocks += 1
        if (!archivedLockPath) archivedLockPath = archived
      }
    }

    // Step 3: Synchronized SQLite `actions` Settlement (with 0600 backup, TOCTOU live-PID guard & PRAGMA integrity_check = ok)
    let sqliteSettleError: { code: string; message: string } | null = null
    if (targetSqliteActions.length > 0) {
      const preSqliteCheck = await inspectSlotLocksAndIntents(slotDir, {
        platform,
        workspaceDir: slotWorkspace,
        now: this.now,
        isPidAlive: this.isPidAlive
      }).catch(() => null)
      if (preSqliteCheck && preSqliteCheck.activePidLocks.length > 0) {
        const live = preSqliteCheck.activePidLocks[0]!
        throw createCodedError(
          'ACCOUNT_LOCK_ACTIVE_PID',
          `${label}在清理 SQLite 账本前检测到并发活跃写锁（PID ${live.pid}），已中止清理且未修改数据库。`
        )
      }
      try {
        const sqliteRes = await settlePlatformSqliteUnresolvedActionsOffline({
          platform,
          workspaceDir: slotWorkspace,
          disposition: resolvedDisposition,
          requestIds: requestedId ? [requestedId] : null,
          dispositionByRequestId:
            requestedDisposition === 'auto_from_audit' ? dispositionByRequestId : undefined,
          backupDir,
          now: this.now
        })
        clearedSqliteActions = sqliteRes.settledCount
        sqliteIntegrityOk = sqliteRes.integrityOk
        for (const bf of sqliteRes.backedUpFiles) {
          if (!backedUpFiles.includes(bf)) backedUpFiles.push(bf)
        }
      } catch (err) {
        const errObj = err as Error & { code?: string }
        sqliteIntegrityOk = false
        sqliteSettleError = {
          code: errObj.code || 'SQLITE_SETTLE_FAILED',
          message: errObj.message || 'SQLite 账本事务结案失败，已回滚并保留原库。'
        }
      }
    }

    // Step 4: Write immutable sweep audit record ONLY for actually settled mutable items (never forging settlement for failed SQLite or untouched read-only DB rows!)
    if (!sqliteSettleError && (clearedLocks > 0 || clearedIntents > 0 || clearedSqliteActions > 0)) {
      const resolvedDir = path.join(slotDir, 'resolved')
      await fs.mkdir(resolvedDir, { recursive: true, mode: 0o700 })
      await fs.chmod(resolvedDir, 0o700).catch(() => undefined)
      const stamp = new Date(this.now()).toISOString().replace(/[:.]/g, '-')
      const safeReq = (targetRequestId || 'full-slot-sweep').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 80)
      const sweepAuditPath = path.join(resolvedDir, `${safeReq}.zp-dead-lock-settled-${stamp}.json`)
      await fs.writeFile(
        sweepAuditPath,
        `${JSON.stringify(
          {
            schemaVersion: 2,
            settledAt: new Date(this.now()).toISOString(),
            archivedBy,
            caller,
            platform,
            accountId,
            requestId: targetRequestId,
            operation: targetOperation,
            disposition: resolvedDisposition,
            settlementMethod,
            reason: cleanReason,
            noRetryConfirmed: true,
            networkCalls: 0,
            clearedLocks,
            clearedIntents,
            clearedSqliteActions,
            sqliteIntegrityOk,
            backupDir,
            archivedLockPath,
            auditProof
          },
          null,
          2
        )}\n`,
        { encoding: 'utf8', mode: 0o600 }
      )
      await fs.chmod(sweepAuditPath, 0o600).catch(() => undefined)
      auditRecordPath = sweepAuditPath
    }

    // Step 5: Post-sweep re-inspection (disk locks + intents + SQLite actions + risk hold) — FAIL CLOSED on ANY read/integrity error!
    let postInspectFailed = false
    let remaining: SlotLockInspectionResult | null = null
    try {
      remaining = await inspectSlotLocksAndIntents(slotDir, {
        platform,
        workspaceDir: slotWorkspace,
        now: this.now,
        isPidAlive: this.isPidAlive
      })
    } catch {
      postInspectFailed = true
    }
    let remainingSqlite: Awaited<ReturnType<typeof inspectPlatformSqliteUnresolvedActions>> | null = null
    try {
      remainingSqlite = await inspectPlatformSqliteUnresolvedActions(platform, slotWorkspace)
    } catch {
      postInspectFailed = true
    }
    const postRiskHold = await inspectSlotRiskHold(slotDir, {
      platform,
      workspaceDir: slotWorkspace
    }).catch(() => riskHold)
    const latestRiskHoldPresent = riskHoldPresent || postRiskHold.hasActiveRiskHold
    const latestRiskHoldDetails = riskHoldDetails ?? postRiskHold.summary

    if (remaining?.sqliteInspectionError || remainingSqlite?.inspectionError) {
      postInspectFailed = true
      sqliteIntegrityOk = false
    }
    if (readOnlyTargetIntents.length > 0 && sqliteIntegrityOk) {
      const dbReadOnly = readOnlyTargetIntents.find(
        (i) => i.artifactKind === 'sqlite_action_event' || i.artifactKind === 'sqlite_contact_ledger'
      )
      if (dbReadOnly) {
        const integrity = await verifySqliteIntegrityReadOnly(dbReadOnly.sourcePath)
        if (!integrity.ok) {
          sqliteIntegrityOk = false
          postInspectFailed = true
        }
      }
    }

    const remainingIntentList = remaining
      ? remaining.unresolvedIntents.length > 0
        ? remaining.unresolvedIntents
        : remaining.allUnresolvedIntents
      : []
    const remainingNonActionsIntents = remainingIntentList.filter(
      (i) => i.artifactKind !== 'sqlite_actions_row' && i.artifactKind !== 'sqlite_actions_unowned'
    )
    const remainingFileIntents = remaining
      ? remainingNonActionsIntents.length
      : postInspectFailed
        ? Math.max(1, targetIntents.length)
        : 0
    const remainingSqliteCount = remainingSqlite
      ? remainingSqlite.unresolvedActions.length + remainingSqlite.ambiguousUnownedActions.length
      : postInspectFailed
        ? Math.max(1, targetSqliteActions.length)
        : 0
    const remainingUnresolved = remainingFileIntents + remainingSqliteCount
    const hasRemainingUnverifiedWriteLock = Boolean(
      remaining &&
        remaining.locks.some(
          (l) =>
            !l.suppressedSelfHealing &&
            !l.suppressedIdempotentMarkRead &&
            (l.requiresManualReview || l.phase === 'write' || l.pid === null || l.unreadable)
        )
    )
    const hasMoreLocks = Boolean(
      postInspectFailed ||
        Boolean(sqliteSettleError) ||
        remainingUnresolved > 0 ||
        hasRemainingUnverifiedWriteLock ||
        (remaining &&
          (remaining.activePidLocks.length > 0 ||
            remaining.staleLocks.length > 0 ||
            remaining.suppressedMarkReadLocks.length > 0))
    )
    const readyToWork = !hasMoreLocks && !latestRiskHoldPresent && sqliteIntegrityOk

    const prevStatus = this.getStatus(slotKey)
    const isLockWarning = Boolean(
      prevStatus.workspaceWarning &&
        (prevStatus.workspaceWarning.canReconcileStaleLock ||
          isWriteLockErrorCode(prevStatus.workspaceWarning.code, prevStatus.workspaceWarning.message))
    )
    const isLockIntervention =
      prevStatus.state === 'intervention_required' &&
      isWriteLockErrorCode(prevStatus.interventionCode, prevStatus.interventionReason) &&
      !latestRiskHoldPresent

    if (!hasMoreLocks && (isLockWarning || isLockIntervention)) {
      this.transition(slotKey, {
        ...(isLockIntervention
          ? {
              state: 'human_gui' as const,
              interventionKind: null,
              interventionCode: null,
              interventionReason: null,
              officialViewLocked: false,
              protocolAllowed: false
            }
          : {}),
        ...(isLockWarning ? { workspaceWarning: null } : {})
      })
    } else if (remaining && remaining.activePidLocks.length > 0 && isLockWarning) {
      this.transition(slotKey, {
        workspaceWarning: buildLockOrUnresolvedWorkspaceWarning(
          platform,
          'ACCOUNT_LOCK_ACTIVE_PID',
          remaining
        )
      })
    } else if (isLockWarning && (!remaining || remaining.activePidLocks.length === 0)) {
      this.transition(slotKey, { workspaceWarning: null })
    }

    if (sqliteSettleError) {
      return {
        ok: false,
        action: 'settle_failed',
        cleared: false,
        networkCalls: 0,
        platform,
        accountId,
        slotKey,
        accountLabel: resolvedSlotLabel,
        accountName: resolvedAccountName,
        requestId: targetRequestId,
        operation: targetOperation,
        requestedDisposition,
        resolvedDisposition,
        settlementMethod,
        noRetryConfirmed: true,
        reasonCode: sqliteSettleError.code,
        message: `${label}SQLite 账本事务结案失败（${sqliteSettleError.code}：${sqliteSettleError.message}），已保守阻断且保留原账本，当前仍余 ${remainingUnresolved} 条未决记录。`,
        backupDir,
        backedUpFiles,
        archivedLockPath,
        auditRecordPath,
        auditProof,
        riskHoldPresent: latestRiskHoldPresent,
        riskHoldUntouched: true,
        riskHoldDetails: latestRiskHoldDetails,
        clearedLocks,
        clearedIntents,
        clearedSqliteActions,
        remainingUnresolved,
        remainingUnresolvedCount: remainingUnresolved,
        readyToWork: false,
        sqliteIntegrityOk: false
      }
    }

    const dispZh =
      resolvedDisposition === 'confirmed_sent'
        ? '已送达不重发（confirmed_sent）'
        : resolvedDisposition === 'confirmed_not_sent'
          ? '确认未发出不重发（confirmed_not_sent）'
          : '离线归档永不重发（abandoned_no_retry）'
    const riskNote = latestRiskHoldPresent
      ? `；注意：该账号同时存在平台风控/暂停锁（${latestRiskHoldDetails ?? 'platform-stop.json'}），本次未触碰风控锁，仍需 HR 在官网核实账号正常后手动解除`
      : ''
    const sweepDetailParts: string[] = []
    if (clearedLocks > 0) sweepDetailParts.push(`锁文件 ${clearedLocks} 个`)
    if (clearedIntents > 0) sweepDetailParts.push(`未决记录 ${clearedIntents} 条`)
    if (clearedSqliteActions > 0) sweepDetailParts.push(`SQLite 账本未决行 ${clearedSqliteActions} 条`)
    const sweepSummary = sweepDetailParts.length > 0 ? sweepDetailParts.join('、') : '残留死锁'
    const anyCleared = clearedLocks > 0 || clearedIntents > 0 || clearedSqliteActions > 0

    return {
      ok: anyCleared && !postInspectFailed,
      action: anyCleared && !postInspectFailed ? 'settled_offline' : 'settle_failed',
      cleared: anyCleared && !hasMoreLocks,
      networkCalls: 0,
      platform,
      accountId,
      slotKey,
      accountLabel: resolvedSlotLabel,
      accountName: resolvedAccountName,
      requestId: targetRequestId,
      operation: targetOperation,
      requestedDisposition,
      resolvedDisposition,
      settlementMethod,
      noRetryConfirmed: true,
      reasonCode: postInspectFailed
        ? 'POST_SWEEP_VERIFICATION_FAILED'
        : remainingUnresolved > 0
          ? 'PARTIAL_SETTLED_REMAINING_UNRESOLVED'
          : 'DEAD_WRITE_LOCK_CLEARED_OFFLINE',
      message: `${label}已按「${dispZh}」离线清理${sweepSummary}（0 网络请求、永不重发、已留存 700 备份${remainingUnresolved > 0 ? `，重读核验仍余 ${remainingUnresolved} 条未决记录未放行` : '，写入通道已恢复'}）${riskNote}。`,
      backupDir,
      backedUpFiles,
      archivedLockPath,
      auditRecordPath,
      auditProof,
      riskHoldPresent: latestRiskHoldPresent,
      riskHoldUntouched: true,
      riskHoldDetails: latestRiskHoldDetails,
      clearedLocks,
      clearedIntents,
      clearedSqliteActions,
      remainingUnresolved,
      remainingUnresolvedCount: remainingUnresolved,
      readyToWork,
      sqliteIntegrityOk
    }
  }

  async logoutChannel(target: ChannelTarget, accountId?: string): Promise<ChannelSessionStatus> {
    const { platform, slotKey } = this.resolveSlotTarget(target, accountId)
    this.assertPlatformEnabled(platform)
    this.activeTaskByPlatform.delete(slotKey)
    await this.pauseProtocolTools(slotKey)
    this.lastSnapshots.delete(slotKey)
    this.pendingRecoveryBrowserSnapshots.delete(slotKey)
    return this.transition(slotKey, {
      state: 'logged_out',
      accountName: null,
      accountId: null,
      companyName: null,
      quotaSummary: null,
      aiStartedAt: null,
      activeToolName: null,
      activeActionLabel: null,
      lockMode: 'idle',
      lastSyncedAt: null,
      interventionKind: null,
      interventionReason: null,
      interventionCode: null,
      workspaceWarning: null,
      officialViewLocked: false,
      protocolAllowed: false,
      sessionTurnActive: false
    })
  }

  async switchMode(
    target: ChannelTarget,
    targetMode: Extract<ChannelControlState, 'human_gui' | 'ai_running' | 'logged_out'>,
    accountId?: string
  ): Promise<ChannelSessionStatus> {
    const { slotKey } = this.resolveSlotTarget(target, accountId)
    if (targetMode === 'ai_running') {
      return this.enterAiMode(slotKey)
    }
    if (targetMode === 'human_gui') {
      return this.takeOverToHuman(slotKey)
    }
    return this.logoutChannel(slotKey)
  }

  private assertPlatformEnabled(platform: PlatformId): void {
    const descriptor = getChannelDescriptor(platform)
    if (this.isPlatformDisabled(platform)) {
      const disabledList = this.getDisabledPlatformsFn?.() ?? [platform]
      const err = new Error(
        `${PLATFORM_DISABLED_ON_DEVICE_CODE}: ${formatPlatformDisabledMessage(platform, disabledList)}`
      ) as Error & { code?: string }
      err.code = PLATFORM_DISABLED_ON_DEVICE_CODE
      throw err
    }
    if (descriptor.availability !== 'enabled') {
      const err = new Error(
        `CHANNEL_NOT_ENABLED: ${descriptor.label}（${descriptor.partition}）为 P1 预留槽位，当前 MVP 仅启用猎聘。`
      ) as Error & { code?: string }
      err.code = 'CHANNEL_NOT_ENABLED'
      throw err
    }
  }

  private async performOneWayBrowserSync(
    target: ChannelTarget,
    directSnapshot?: BrowserSessionSnapshot,
    options?: {
      deferNetworkTokenExchange?: boolean
      syncEpoch?: number
      isCurrentEpoch?: () => boolean
    }
  ): Promise<string | null> {
    const { platform, slotId, slotKey } = this.resolveSlotTarget(target)
    const isEpochSuperseded = () => Boolean(options?.isCurrentEpoch && !options.isCurrentEpoch())
    if (isEpochSuperseded()) return null
    const targetSessionPath = this.getPlatformSessionPath(slotKey)
    const shouldDefer51job = () =>
      platform === '51job' &&
      (options?.deferNetworkTokenExchange === true ||
        Boolean(this.getPersistedPostClearReadErrorSync(slotKey)) ||
        this.isSlotClearingInProgress(slotKey) ||
        this.getPostClearCooldownRemainingMs(slotKey) > 0)

    const defer51jobSnapshot = async (snapshotToCache?: BrowserSessionSnapshot): Promise<string | null> => {
      if (isEpochSuperseded()) return null
      if (snapshotToCache && !isEpochSuperseded()) {
        this.lastSnapshots.set(slotKey, snapshotToCache)
      }
      // Item #540 Round 4 P1-6: Always verify that the local session file STILL exists on disk AND
      // parses into valid credentials before reusing `lastSyncedAt`. If the file is missing, deleted,
      // or corrupt JSON, strictly return `null` so the UI NEVER falsely shows "已同步"!
      return this.readVerifiedLocalSessionSyncedAt(slotKey)
    }

    const writeGuardedSnapshot = async (snapshot: BrowserSessionSnapshot): Promise<string | null> => {
      if (isEpochSuperseded()) return null
      try {
        const result = await syncBrowserSnapshotToPlatformFile({
          platform,
          snapshot,
          filePath: targetSessionPath,
          forbiddenRoots: this.forbiddenRoots,
          fetchImpl: this.fetchImpl,
          skip51jobTokenExchange: this.skip51jobTokenExchange,
          accountSlotId: slotId,
          syncEpoch: options?.syncEpoch,
          isCurrentEpoch: options?.isCurrentEpoch
        })
        return result.updatedAt
      } catch (err) {
        if ((err as { code?: unknown })?.code === 'SYNC_EPOCH_SUPERSEDED') {
          return null
        }
        throw err
      }
    }

    // Item #540 P0-4 & Round 2 P1-6: During post-clear cooldown or clearing, NEVER invoke 51job network
    // token exchange (`fetch`). Preserve any existing verified 51job session file on disk and cache
    // pending snapshot only; if no verified file exists yet, return null so UI never shows "已同步".
    if (shouldDefer51job()) {
      if (directSnapshot) {
        return defer51jobSnapshot(directSnapshot)
      }
      const source = this.browserSources.get(slotKey)
      if (source) {
        const [cookies, userAgent] = await Promise.all([
          source.getCookies(),
          source.getUserAgent()
        ])
        if (isEpochSuperseded()) return null
        return defer51jobSnapshot({
          cookies,
          userAgent,
          url: this.lastSnapshots.get(slotKey)?.url ?? ''
        })
      }
      return defer51jobSnapshot()
    }

    if (directSnapshot) {
      if (shouldDefer51job()) {
        return defer51jobSnapshot(directSnapshot)
      }
      return writeGuardedSnapshot(directSnapshot)
    }
    const source = this.browserSources.get(slotKey)
    if (source) {
      const [cookies, userAgent] = await Promise.all([
        source.getCookies(),
        source.getUserAgent()
      ])
      // A09: Re-verify sync epoch IMMEDIATELY after browser source async read returns!
      if (isEpochSuperseded()) return null
      const readSnapshot: BrowserSessionSnapshot = {
        cookies,
        userAgent,
        url: this.lastSnapshots.get(slotKey)?.url ?? ''
      }
      // Item #540 Round 2 P1-6: Re-check clearing & cooldown AFTER awaiting browserSource reads
      // so a delayed `registerBrowserSource` crossing `clearPlatformStopAndVerify` NEVER fires 51job `fetch`!
      if (shouldDefer51job()) {
        return defer51jobSnapshot(readSnapshot)
      }
      return writeGuardedSnapshot(readSnapshot)
    }
    const cachedSnapshot = this.lastSnapshots.get(slotKey)
    if (cachedSnapshot) {
      if (shouldDefer51job()) {
        return defer51jobSnapshot(cachedSnapshot)
      }
      return writeGuardedSnapshot(cachedSnapshot)
    }
    if (this.hydratedDiskSessions.has(slotKey)) {
      const verifiedSyncedAt = await this.readVerifiedLocalSessionSyncedAt(slotKey)
      if (verifiedSyncedAt) {
        return verifiedSyncedAt
      }
      this.hydratedDiskSessions.delete(slotKey)
    }
    const err = new Error(`BROWSER_SOURCE_NOT_REGISTERED: ${slotKey}`) as Error & {
      code?: string
    }
    err.code = 'BROWSER_SOURCE_NOT_REGISTERED'
    throw err
  }

  private async pauseProtocolTools(
    target: ChannelTarget,
    options: { abortAiTasks?: boolean; reason?: string } = {}
  ): Promise<void> {
    const { platform, slotKey } = this.resolveSlotTarget(target)
    this.protocolClients.get(slotKey)?.abortActive()
    if (options.abortAiTasks !== false && this.onAbortAiTasks) {
      await this.onAbortAiTasks(
        platform,
        options.reason || '已安全中止当前 AI 工具并释放平台控制权',
        slotKey
      )
    }
  }

  private transition(
    target: ChannelTarget,
    patch: Partial<ChannelSessionStatus>
  ): ChannelSessionStatus {
    const { platform, slotId, slotKey } = this.resolveSlotTarget(target)
    const prev = this.getStatus(slotKey)
    const slot = this.slots.get(slotKey)
    const nextVersion = (this.slotStatusVersions.get(slotKey) ?? 0) + 1
    this.slotStatusVersions.set(slotKey, nextVersion)
    const next: ChannelSessionStatus = {
      ...prev,
      ...patch,
      platform,
      slotId,
      slotKey,
      accountLabel: slot?.label ?? prev.accountLabel ?? (slotId === DEFAULT_ACCOUNT_SLOT_ID ? '主账号' : slotId),
      partition: slot?.partition ?? prev.partition ?? buildChannelSlotPartition(platform, slotId),
      isDefault: slot?.isDefault ?? prev.isDefault ?? slotId === DEFAULT_ACCOUNT_SLOT_ID,
      statusVersion: nextVersion,
      serverInstanceId: this.serverInstanceId,
      updatedAt: new Date().toISOString()
    }
    this.statuses.set(slotKey, next)
    this.officialViewController?.setOfficialViewLocked(platform, next.officialViewLocked, slotKey)
    if (!prev.officialViewLocked && next.officialViewLocked) {
      // Immediately sever partition network sockets whenever a slot transitions to locked
      void this.disconnectPartitionWebview(slotKey).catch(() => undefined)
    }
    for (const listener of this.listeners) {
      listener({ ...next })
    }
    return { ...next }
  }
}

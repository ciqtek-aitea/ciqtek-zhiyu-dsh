import {
  claimOutboundIntent,
  hasOutboundIntentIdRecord,
  hasZhilianZeroWriteContradiction,
  isProvenZhilianZeroWriteRequestFile,
  isVerifiedZhilianZeroWriteReceiptFile,
  type OutboundIntent,
  type OutboundIntentClaim,
  type OutboundIntentResolution
} from './outbound-intent.js'
import { assertTurnMayDispatch } from './turn-isolation.js'
import { AsyncLocalStorage } from 'node:async_hooks'
import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import {
  ensureBossChatCoexistenceReceiptForSlot,
  inspectExistingBossCoexistenceReceiptForSlot,
  validateAuthoritativeWhoamiPayload,
  type EnsureBossCoexistenceResult
} from './boss-coexistence-receipt.js'
import {
  DEFAULT_ACCOUNT_SLOT_ID,
  PLATFORM_DISABLED_ON_DEVICE_CODE,
  formatPlatformDisabledMessage,
  makeChannelSlotKey
} from '../../shared/channels.js'
import {
  DEFAULT_BOSS_RECOMMEND_GREETING_FALLBACK,
  DEFAULT_ZHILIAN_GREETING_FALLBACK,
  GREETING_TOO_LONG_ERROR_CODE,
  MESSAGE_TOO_LONG_ERROR_CODE,
  OFF_PLATFORM_SOLICITATION_BLOCKED_ERROR_CODE,
  validateChannelGreetPayloadLength,
  validateChannelOutboundMessagePolicy,
  type ChannelGreetLengthValidationResult,
  type OffPlatformSolicitationValidationResult,
  type OutboundMessageAction,
  type OutboundMessagePolicyValidationResult,
  type SendMessageLengthValidationResult
} from '../../shared/greeting-policy.js'
import type {
  ChannelSlotKey,
  PlatformId,
  ResolvedChannelAccountSlot
} from '../../shared/types.js'
import { redactSecrets } from './secret-store.js'
import {
  assertSafePlatformStatePathInVitest,
  isUnsafeEphemeralTempPath,
  resolveSafeTempDir
} from './safe-temp-dir.js'
export { isUnsafeEphemeralTempPath, resolveSafeTempDir }
import { sniffAttachmentFormatFromFile } from './talent-pool-store.js'
import {
  archiveLockFileToResolved,
  autoHealZeroSideEffectSlotLocks,
  autoHealZhilianFreeGreetFalseAlarmStop,
  CANDIDATE_PRIOR_ACTION_SKIP_CODES,
  defaultIsPidAlive,
  extractCandidateIdsFromObject,
  inspectSlotLocksAndIntents,
  inspectSlotRiskHold,
  isActiveLiveLockError,
  NON_BLOCKING_DOCTOR_WARNING_CODES,
  recordCandidateUnresolvedSkipMarker,
  isWriteLockErrorCode,
  settlePreSubmissionIntentOfflineOnDisk
} from './lock-inspector.js'

/** Opt-in per-slot isolated operations state directory injected ONLY for non-default secondary accounts. */
export const RECRUITING_STATE_ROOT_ENV = 'RECRUITING_STATE_ROOT'
export const RECRUITING_SLOT_KEY_ENV = 'RECRUITING_SLOT_KEY'

/** Forced on all Bot CLI subprocesses to prevent self-clearing risk holds. */
export const RECRUITING_DISALLOW_BOT_CLEAR_HOLD_ENV = 'RECRUITING_DISALLOW_BOT_CLEAR_HOLD'
/** Only injected on the HR UI one-click recovery chain (`已确认账号正常，解除暂停并重试`). */
export const RECRUITING_HUMAN_VERIFIED_CLEAR_HOLD_ENV = 'RECRUITING_HUMAN_VERIFIED_CLEAR_HOLD'
/** Forced on all Bot CLI subprocesses to disable 4-platform job publish/online/offline/edit/delete (e1992). */
export const RECRUITING_DISALLOW_BOT_JOB_WRITE_ENV = 'RECRUITING_DISALLOW_BOT_JOB_WRITE'

/** Official Liepin CLI pacing `byAction` whitelist (aligned 1:1 with workspace-contract.schema.json; never write illegal keys like `favorite`/`job-online`/`job-offline`/`job-create`). */
export const LIEPIN_PACING_ACTIONS = new Set([
  'whoami',
  'jobs',
  'quota',
  'recommend',
  'search',
  'resume',
  'conversations',
  'history',
  'attachment-info',
  'greet',
  'send',
  'mark-read',
  'request-attachment',
  'download',
  'export-online-resume',
  'reconcile',
  'workspace-bind',
  'favorite-groups',
  'favorite-add',
  'favorite-remove',
  'job-create-draft',
  'job-publish-draft',
  'job-edit',
  'job-end'
] as const)

/** Default human-like randomized pacing configuration for auto-upgrading legacy `fixed <= 15000ms` Liepin configs. */
export const HUMAN_LIKE_ACTION_PACING_DEFAULT = {
  mode: 'random',
  minMs: 20_000,
  maxMs: 45_000,
  serial: true,
  from: 'action-started',
  byAction: {
    resume: { mode: 'random', minMs: 20_000, maxMs: 45_000, serial: true },
    greet: { mode: 'random', minMs: 30_000, maxMs: 65_000, serial: true },
    send: { mode: 'random', minMs: 25_000, maxMs: 55_000, serial: true },
    'request-attachment': { mode: 'random', minMs: 25_000, maxMs: 55_000, serial: true },
    'job-create-draft': { mode: 'random', minMs: 35_000, maxMs: 75_000, serial: true },
    'job-publish-draft': { mode: 'random', minMs: 35_000, maxMs: 75_000, serial: true },
    'job-edit': { mode: 'random', minMs: 30_000, maxMs: 65_000, serial: true },
    'job-end': { mode: 'random', minMs: 30_000, maxMs: 65_000, serial: true }
  }
} as const

/** Default human-like randomized request pacing for auto-upgrading legacy `fixed <= 15000ms` 51job configs. */
export const HUMAN_LIKE_51JOB_REQUEST_PACING_DEFAULT = {
  mode: 'random',
  minMs: 20_000,
  maxMs: 45_000,
  from: 'request-completed'
} as const

export interface UpgradeActionPacingResult {
  upgraded: boolean
  configPath: string
  reason:
    | 'upgraded'
    | 'missing'
    | 'already_random'
    | 'not_legacy_fixed'
    | 'invalid_json'
    | 'platform_preserved'
}

/**
 * Item #558 P2-3: Strict BOSS peer `uid` + `friendSource` validator.
 * Rejects composite session IDs (`800558:1` — never auto-splits!), opaque/encrypted `securityId`s,
 * Chinese names, `uid` vs `input.uid` conflicts, and `src` vs `input.friendSource` conflicts at 0-HTTP.
 */
export function validateBossPeerUidAndFriendSource(params: {
  topUid?: string | null
  inputUid?: unknown
  candidateRefFallback?: string | null
  resolvedUid?: string | null
  topSrc?: unknown
  inputFriendSource?: unknown
  extraFriendSources?: readonly unknown[]
  strictNumeric?: boolean
}):
  | { ok: true; uid: string; src?: number }
  | { ok: false; code: 'BOSS_NUMERIC_UID_REQUIRED' | 'BOSS_UID_CONFLICT' | 'BOSS_FRIEND_SOURCE_CONFLICT' | 'INVALID_ARGUMENT'; message: string } {
  const cleanTopUid = typeof params.topUid === 'string' ? params.topUid.trim() : ''
  const cleanInputUid =
    typeof params.inputUid === 'string'
      ? params.inputUid.trim()
      : typeof params.inputUid === 'number' && Number.isSafeInteger(params.inputUid)
        ? String(params.inputUid)
        : ''

  if (cleanTopUid && cleanInputUid && cleanTopUid !== cleanInputUid) {
    return {
      ok: false,
      code: 'BOSS_UID_CONFLICT',
      message: `BOSS 参数冲突：顶层 uid (${cleanTopUid}) 与 input.uid (${cleanInputUid}) 不一致，请只传当前会话的原始数字 uid。`
    }
  }

  const candidateUid = (
    params.resolvedUid?.trim() ||
    cleanTopUid ||
    cleanInputUid ||
    params.candidateRefFallback?.trim() ||
    ''
  ).trim()
  const isPureNumericUid = /^[1-9]\d*$/.test(candidateUid)
  if (!isPureNumericUid) {
    // Always reject composite session IDs (`800558:1`), encrypted securityIds, CJK names, empty/zero!
    const isCompositeSessionId = /^\d+:\d+$/.test(candidateUid) || candidateUid.includes(':')
    const isOpaqueOrInvalidToken =
      !candidateUid ||
      candidateUid === '0' ||
      candidateUid.includes('~') ||
      /[\s\u4e00-\u9fff]/.test(candidateUid) ||
      candidateUid.length >= 24
    if (params.strictNumeric || isCompositeSessionId || isOpaqueOrInvalidToken) {
      return {
        ok: false,
        code: 'BOSS_NUMERIC_UID_REQUIRED',
        message: isCompositeSessionId
          ? `BOSS --uid 不接受形如「${candidateUid}」的会话复合标识（禁止自动拆分或猜测），请从 recruit_channel_inbox / recruit_channel_conversations 取同一行的原始数字 uid 和 friendSource 分别传入。`
          : `BOSS --uid 必须是当前账号会话的原始数字 uid（不能用 sessionId、加密 securityId 或姓名）；同一行的 friendSource 传给 src。`
      }
    }
  }

  const parseSrc = (raw: unknown): { ok: true; value?: number } | { ok: false; reason: string } => {
    if (raw === undefined || raw === null || raw === '') return { ok: true, value: undefined }
    if (typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= 0 && raw <= 100) {
      return { ok: true, value: raw }
    }
    if (typeof raw === 'string' && /^\d+$/.test(raw.trim())) {
      const n = Number(raw.trim())
      if (Number.isSafeInteger(n) && n >= 0 && n <= 100) return { ok: true, value: n }
    }
    return { ok: false, reason: 'src / friendSource 必须是 0–100 的整数' }
  }
  const allSrcRaw: unknown[] = [
    params.topSrc,
    params.inputFriendSource,
    ...(params.extraFriendSources ?? [])
  ]
  const parsedSrcValues: number[] = []
  for (const rawVal of allSrcRaw) {
    const parsed = parseSrc(rawVal)
    if (!parsed.ok) return { ok: false, code: 'INVALID_ARGUMENT', message: `BOSS ${parsed.reason}。` }
    if (parsed.value !== undefined) parsedSrcValues.push(parsed.value)
  }
  const distinctSrc = new Set(parsedSrcValues)
  if (distinctSrc.size > 1) {
    const vals = [...distinctSrc]
    return {
      ok: false,
      code: 'BOSS_FRIEND_SOURCE_CONFLICT',
      message: `BOSS 参数冲突：src / friendSource 存在多个不一致的值 (${vals.join(' vs ')})。`
    }
  }
  return {
    ok: true,
    uid: candidateUid,
    ...(parsedSrcValues.length > 0 ? { src: parsedSrcValues[0] } : {})
  }
}

/**
 * Item #558 P2-4 / msg_0eb9edec1657: Strict slot-binding & freshness validator for BOSS
 * `mark-read` `handledEvidence` files — refuses cross-slot, symlink/escaped, wrong-account,
 * wrong-uid, or stale `throughMessageId` evidence!
 */
export async function validateBossHandledEvidenceForSlot(params: {
  evidencePath: string
  workspaceDir: string
  slotKey: ChannelSlotKey
  expectedWorkspaceId?: string | null
  expectedUserId?: string | null
  peerUid?: string | null
  expectedFriendSource?: number | null
  requiredMinMessageId?: string | null
  requiredMaxMessageId?: string | null
}): Promise<
  | { ok: true; resolvedPath: string; throughMessageId: string }
  | { ok: false; code: 'BOSS_HANDLED_EVIDENCE_INVALID'; message: string }
> {
  const cleanPath = params.evidencePath.trim()
  if (!cleanPath || cleanPath.includes('\0')) {
    return {
      ok: false,
      code: 'BOSS_HANDLED_EVIDENCE_INVALID',
      message: 'BOSS handledEvidence 路径无效。'
    }
  }
  const resolvedWs = path.resolve(params.workspaceDir)
  const candidateAbs = path.isAbsolute(cleanPath)
    ? path.resolve(cleanPath)
    : path.resolve(resolvedWs, cleanPath)
  const rel = path.relative(resolvedWs, candidateAbs)
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    return {
      ok: false,
      code: 'BOSS_HANDLED_EVIDENCE_INVALID',
      message: 'BOSS handledEvidence 越界：证据文件必须位于当前槽位工作区内，严禁跨槽复用其他账号证据。'
    }
  }
  let rawText: string
  try {
    const stat = await fs.lstat(candidateAbs)
    if (stat.isSymbolicLink() || !stat.isFile()) {
      return {
        ok: false,
        code: 'BOSS_HANDLED_EVIDENCE_INVALID',
        message: 'BOSS handledEvidence 必须为普通文件（禁止符号链接）。'
      }
    }
    rawText = await fs.readFile(candidateAbs, 'utf8')
  } catch {
    return {
      ok: false,
      code: 'BOSS_HANDLED_EVIDENCE_INVALID',
      message: 'BOSS handledEvidence 文件不存在或不可读。'
    }
  }
  let parsed: Record<string, unknown>
  try {
    const obj = JSON.parse(rawText) as unknown
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
      throw new Error('not object')
    }
    parsed = obj as Record<string, unknown>
  } catch {
    return {
      ok: false,
      code: 'BOSS_HANDLED_EVIDENCE_INVALID',
      message: 'BOSS handledEvidence JSON 格式无效。'
    }
  }
  const isSecondary = !params.slotKey.endsWith(`:${DEFAULT_ACCOUNT_SLOT_ID}`)
  const fileSlotKey = typeof parsed.slotKey === 'string' ? parsed.slotKey.trim() : ''
  if (fileSlotKey && fileSlotKey !== params.slotKey) {
    return {
      ok: false,
      code: 'BOSS_HANDLED_EVIDENCE_INVALID',
      message: `BOSS handledEvidence 槽位不匹配（文件=${fileSlotKey}，当前槽位=${params.slotKey}），禁止跨槽误用旧证据。`
    }
  }
  if (isSecondary && !fileSlotKey) {
    return {
      ok: false,
      code: 'BOSS_HANDLED_EVIDENCE_INVALID',
      message: `BOSS 副号槽位（${params.slotKey}）要求 handledEvidence 显式绑定 slotKey，拒绝未绑定槽位的旧证据。`
    }
  }
  const fileWsId = typeof parsed.workspaceId === 'string' ? parsed.workspaceId.trim() : ''
  if (params.expectedWorkspaceId && (!fileWsId || fileWsId !== params.expectedWorkspaceId)) {
    return {
      ok: false,
      code: 'BOSS_HANDLED_EVIDENCE_INVALID',
      message: !fileWsId
        ? 'BOSS handledEvidence 缺少 workspaceId，禁止在已绑定工作区中使用未绑定证据。'
        : 'BOSS handledEvidence 的 workspaceId 与当前槽位工作区不匹配，禁止复用旧证据。'
    }
  }
  const fileAccId = String(parsed.accountId ?? '').trim()
  if (params.expectedUserId && fileAccId !== params.expectedUserId) {
    return {
      ok: false,
      code: 'BOSS_HANDLED_EVIDENCE_INVALID',
      message: 'BOSS handledEvidence 的 accountId 与当前绑定平台账号不一致，禁止跨账号标已读。'
    }
  }
  const fileUid = String(parsed.uid ?? '').trim()
  if (params.peerUid && fileUid !== params.peerUid) {
    return {
      ok: false,
      code: 'BOSS_HANDLED_EVIDENCE_INVALID',
      message: 'BOSS handledEvidence 的候选人 uid 与目标会话不一致，禁止误用他人证据。'
    }
  }
  if (params.expectedFriendSource !== undefined && params.expectedFriendSource !== null) {
    const rawFileSrc = parsed.friendSource ?? parsed.src
    const fileSrc =
      typeof rawFileSrc === 'number' && Number.isSafeInteger(rawFileSrc)
        ? rawFileSrc
        : typeof rawFileSrc === 'string' && /^\d+$/.test(rawFileSrc.trim())
          ? Number(rawFileSrc.trim())
          : null
    if (fileSrc === null || fileSrc !== params.expectedFriendSource) {
      return {
        ok: false,
        code: 'BOSS_HANDLED_EVIDENCE_INVALID',
        message: 'BOSS handledEvidence 的 friendSource 与目标会话来源不一致，禁止复用错误来源证据。'
      }
    }
  }
  const throughMid = String(parsed.throughMessageId ?? '').trim()
  if (!/^[1-9]\d*$/.test(throughMid)) {
    return {
      ok: false,
      code: 'BOSS_HANDLED_EVIDENCE_INVALID',
      message: 'BOSS handledEvidence 缺少有效的数字 throughMessageId。'
    }
  }
  if (
    params.requiredMinMessageId &&
    /^[1-9]\d*$/.test(params.requiredMinMessageId) &&
    BigInt(throughMid) < BigInt(params.requiredMinMessageId)
  ) {
    return {
      ok: false,
      code: 'BOSS_HANDLED_EVIDENCE_INVALID',
      message: `BOSS handledEvidence 已过期（证据 throughMessageId=${throughMid} 早于当前消息 ${params.requiredMinMessageId}），禁止误用旧证据标已读。`
    }
  }
  if (
    params.requiredMaxMessageId &&
    /^[1-9]\d*$/.test(params.requiredMaxMessageId) &&
    BigInt(throughMid) > BigInt(params.requiredMaxMessageId)
  ) {
    return {
      ok: false,
      code: 'BOSS_HANDLED_EVIDENCE_INVALID',
      message: `BOSS handledEvidence 消息游标超前于本次标已读目标（证据 throughMessageId=${throughMid} > 目标 ${params.requiredMaxMessageId}），禁止复用超前或错批证据。`
    }
  }
  return { ok: true, resolvedPath: candidateAbs, throughMessageId: throughMid }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value))
}

function isAllowedLiepinPacingAction(action: string): boolean {
  return (LIEPIN_PACING_ACTIONS as ReadonlySet<string>).has(action)
}

/**
 * Returns true if an `actionPacing` / `requestPacing` block is still the legacy mechanical `fixed 15000ms`
 * (or faster fixed `<= 15000ms`) default without user-customized `random` pacing.
 */
export function isLegacyFixed15000ActionPacing(pacing: unknown): boolean {
  if (!isPlainRecord(pacing)) return false
  const mode = typeof pacing.mode === 'string' ? pacing.mode.trim().toLowerCase() : ''
  if (mode !== 'fixed') return false
  const numericValues = [
    pacing.intervalMs,
    pacing.fixedMs,
    pacing.ms,
    pacing.delayMs,
    pacing.minIntervalMs,
    pacing.minMs,
    pacing.maxMs
  ].filter((v): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0)
  if (numericValues.length === 0) return true
  return numericValues.every((v) => v <= 15_000)
}

export function buildHumanLikeLiepinByAction(
  existingTopByAction?: unknown,
  legacyNestedByAction?: unknown
): Record<string, unknown> {
  const mergedByAction: Record<string, unknown> = {}
  for (const [action, rule] of Object.entries(HUMAN_LIKE_ACTION_PACING_DEFAULT.byAction)) {
    if (isAllowedLiepinPacingAction(action)) {
      mergedByAction[action] = { ...rule }
    }
  }
  const applySource = (source: unknown) => {
    if (!isPlainRecord(source)) return
    for (const [action, rawRule] of Object.entries(source)) {
      if (!isAllowedLiepinPacingAction(action)) continue
      if (isPlainRecord(rawRule) && !isLegacyFixed15000ActionPacing(rawRule)) {
        mergedByAction[action] = { ...rawRule, serial: true }
      }
    }
  }
  // Apply legacy misplaced `pacing.actionPacing.byAction` first, then top-level `pacing.byAction`
  // so existing custom rules in either location are preserved without clobbering.
  applySource(legacyNestedByAction)
  applySource(existingTopByAction)
  return mergedByAction
}

export function buildHumanLikeActionPacing(
  existing: Record<string, unknown>
): Record<string, unknown> {
  const next: Record<string, unknown> = { ...existing }
  delete next.intervalMs
  delete next.fixedMs
  delete next.ms
  delete next.delayMs
  delete next.minIntervalMs
  // Item #290: `byAction` belongs at top-level `pacing.byAction`, NEVER nested inside `pacing.actionPacing.byAction`!
  delete next.byAction

  return {
    ...next,
    mode: HUMAN_LIKE_ACTION_PACING_DEFAULT.mode,
    minMs: HUMAN_LIKE_ACTION_PACING_DEFAULT.minMs,
    maxMs: HUMAN_LIKE_ACTION_PACING_DEFAULT.maxMs,
    serial: HUMAN_LIKE_ACTION_PACING_DEFAULT.serial,
    from: HUMAN_LIKE_ACTION_PACING_DEFAULT.from
  }
}

function sanitizeLiepinByActionMap(
  existing: Record<string, unknown>
): { sanitized: Record<string, unknown>; changed: boolean } {
  let changed = false
  const cleanedByAction: Record<string, unknown> = {}
  for (const [action, rule] of Object.entries(existing)) {
    if (!isAllowedLiepinPacingAction(action)) {
      changed = true
      continue
    }
    if (isPlainRecord(rule) && rule.serial !== true) {
      cleanedByAction[action] = { ...rule, serial: true }
      changed = true
    } else {
      cleanedByAction[action] = rule
    }
  }
  return {
    sanitized: changed ? cleanedByAction : existing,
    changed
  }
}

function buildHumanLike51JobRequestPacing(
  existing: Record<string, unknown>
): Record<string, unknown> {
  const next: Record<string, unknown> = { ...existing }
  delete next.intervalMs
  delete next.fixedMs
  delete next.ms
  delete next.delayMs
  delete next.minIntervalMs
  delete next.byAction
  return {
    ...next,
    mode: HUMAN_LIKE_51JOB_REQUEST_PACING_DEFAULT.mode,
    minMs: HUMAN_LIKE_51JOB_REQUEST_PACING_DEFAULT.minMs,
    maxMs: HUMAN_LIKE_51JOB_REQUEST_PACING_DEFAULT.maxMs,
    from: HUMAN_LIKE_51JOB_REQUEST_PACING_DEFAULT.from
  }
}

async function writeJsonFileAtomically0600(filePath: string, payload: unknown): Promise<void> {
  const dir = path.dirname(filePath)
  await fs.mkdir(dir, { recursive: true, mode: 0o700 })
  const tmpFile = path.join(dir, `.${path.basename(filePath)}.${process.pid}.${randomUUID()}.tmp`)
  await fs.writeFile(tmpFile, `${JSON.stringify(payload, null, 2)}\n`, {
    encoding: 'utf8',
    mode: 0o600
  })
  await fs.chmod(tmpFile, 0o600).catch(() => undefined)
  await fs.rename(tmpFile, filePath)
  await fs.chmod(filePath, 0o600).catch(() => undefined)
}

/**
 * Losslessly upgrades legacy mechanical `fixed <= 15000ms` pacing in `<workspaceDir>/招聘配置/<platform>/当前配置.json`:
 * - `boss` & `zhilian`: strictly preserved as-is (`reason: "platform_preserved"`, zero slowdown).
 * - `liepin`: upgrades `parsed.pacing.actionPacing` (plus backward-compat top-level `parsed.actionPacing` /
 *   `parsed.runtime.actionPacing`) to human-like random `20~45s` with `byAction` keys strictly inside `LIEPIN_PACING_ACTIONS`.
 * - `51job`: upgrades `parsed.pacing.requestPacing` (and `parsed.pacing.minIntervalMs <= 15000`, plus backward-compat
 *   top-level `requestPacing`/`actionPacing`) to `random 20~45s, from: "request-completed"`.
 * Never overwrites user-customized `random` pacing or custom slower fixed intervals.
 */
export async function upgradeLegacyWorkspaceActionPacing(
  workspaceDir: string,
  platform: PlatformId
): Promise<UpgradeActionPacingResult> {
  const configPath = path.join(workspaceDir, '招聘配置', platform, '当前配置.json')
  if (platform === 'boss' || platform === 'zhilian') {
    return { upgraded: false, configPath, reason: 'platform_preserved' }
  }

  let raw: string
  try {
    raw = await fs.readFile(configPath, 'utf8')
  } catch {
    return { upgraded: false, configPath, reason: 'missing' }
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return { upgraded: false, configPath, reason: 'invalid_json' }
  }
  if (!isPlainRecord(parsed)) {
    return { upgraded: false, configPath, reason: 'invalid_json' }
  }

  let changed = false
  let sawRandom = false

  if (platform === 'liepin') {
    const processLiepinBlock = (
      block: Record<string, unknown>
    ): {
      next: Record<string, unknown>
      modified: boolean
      extractedLegacyByAction?: Record<string, unknown>
    } => {
      const legacyNested = isPlainRecord(block.byAction) ? block.byAction : undefined
      const mode = typeof block.mode === 'string' ? block.mode.trim().toLowerCase() : ''
      if (mode === 'random') {
        sawRandom = true
        if (legacyNested) {
          const cleaned = { ...block }
          delete cleaned.byAction
          return { next: cleaned, modified: true, extractedLegacyByAction: legacyNested }
        }
        return { next: block, modified: false }
      }
      if (isLegacyFixed15000ActionPacing(block)) {
        return {
          next: buildHumanLikeActionPacing(block),
          modified: true,
          ...(legacyNested ? { extractedLegacyByAction: legacyNested } : {})
        }
      }
      if (legacyNested) {
        const cleaned = { ...block }
        delete cleaned.byAction
        return { next: cleaned, modified: true, extractedLegacyByAction: legacyNested }
      }
      return { next: block, modified: false }
    }

    if (isPlainRecord(parsed.pacing)) {
      const pacingObj: Record<string, unknown> = { ...parsed.pacing }
      let pacingModified = false
      let legacyNestedByAction: Record<string, unknown> | undefined

      if (isPlainRecord(pacingObj.actionPacing)) {
        const res = processLiepinBlock(pacingObj.actionPacing)
        legacyNestedByAction = res.extractedLegacyByAction
        if (res.modified) {
          pacingObj.actionPacing = res.next
          pacingModified = true
        }
      }

      if (legacyNestedByAction) {
        // Smoothly migrate misplaced `pacing.actionPacing.byAction` to top-level `pacing.byAction`
        // without clobbering any existing custom values.
        pacingObj.byAction = buildHumanLikeLiepinByAction(pacingObj.byAction, legacyNestedByAction)
        pacingModified = true
      } else if (isPlainRecord(pacingObj.byAction)) {
        const { sanitized, changed: sanitizedChanged } = sanitizeLiepinByActionMap(
          pacingObj.byAction
        )
        if (sanitizedChanged) {
          pacingObj.byAction = sanitized
          pacingModified = true
        }
      } else if (pacingModified) {
        // Upgraded fixed -> random and top-level `pacing.byAction` was absent: seed canonical `pacing.byAction`
        pacingObj.byAction = buildHumanLikeLiepinByAction(undefined, undefined)
      }

      if (pacingModified) {
        parsed.pacing = pacingObj
        changed = true
      }
    }

    if (isPlainRecord(parsed.actionPacing)) {
      const res = processLiepinBlock(parsed.actionPacing)
      if (res.modified) {
        parsed.actionPacing = res.next
        const existingPacing = isPlainRecord(parsed.pacing) ? { ...parsed.pacing } : {}
        existingPacing.byAction = buildHumanLikeLiepinByAction(
          existingPacing.byAction,
          res.extractedLegacyByAction
        )
        parsed.pacing = existingPacing
        changed = true
      }
    }

    if (isPlainRecord(parsed.runtime) && isPlainRecord(parsed.runtime.actionPacing)) {
      const res = processLiepinBlock(parsed.runtime.actionPacing)
      if (res.modified) {
        parsed.runtime = {
          ...parsed.runtime,
          actionPacing: res.next
        }
        const existingPacing = isPlainRecord(parsed.pacing) ? { ...parsed.pacing } : {}
        existingPacing.byAction = buildHumanLikeLiepinByAction(
          existingPacing.byAction,
          res.extractedLegacyByAction
        )
        parsed.pacing = existingPacing
        changed = true
      }
    }
  } else if (platform === '51job') {
    if (isPlainRecord(parsed.pacing)) {
      const pacingObj: Record<string, unknown> = { ...parsed.pacing }
      let pacingChanged = false
      if (isPlainRecord(pacingObj.requestPacing)) {
        const rp = pacingObj.requestPacing
        const mode = typeof rp.mode === 'string' ? rp.mode.trim().toLowerCase() : ''
        if (mode === 'random') {
          sawRandom = true
        } else if (isLegacyFixed15000ActionPacing(rp)) {
          pacingObj.requestPacing = buildHumanLike51JobRequestPacing(rp)
          if (
            typeof pacingObj.minIntervalMs === 'number' &&
            Number.isFinite(pacingObj.minIntervalMs) &&
            pacingObj.minIntervalMs > 0 &&
            pacingObj.minIntervalMs <= 15_000
          ) {
            pacingObj.minIntervalMs = HUMAN_LIKE_51JOB_REQUEST_PACING_DEFAULT.minMs
          }
          pacingChanged = true
        }
      } else if (
        typeof pacingObj.minIntervalMs === 'number' &&
        Number.isFinite(pacingObj.minIntervalMs) &&
        pacingObj.minIntervalMs > 0 &&
        pacingObj.minIntervalMs <= 15_000
      ) {
        pacingObj.minIntervalMs = HUMAN_LIKE_51JOB_REQUEST_PACING_DEFAULT.minMs
        pacingObj.requestPacing = { ...HUMAN_LIKE_51JOB_REQUEST_PACING_DEFAULT }
        pacingChanged = true
      }
      if (pacingChanged) {
        parsed.pacing = pacingObj
        changed = true
      }
    }

    if (isPlainRecord(parsed.requestPacing)) {
      const mode =
        typeof parsed.requestPacing.mode === 'string'
          ? parsed.requestPacing.mode.trim().toLowerCase()
          : ''
      if (mode === 'random') {
        sawRandom = true
      } else if (isLegacyFixed15000ActionPacing(parsed.requestPacing)) {
        parsed.requestPacing = buildHumanLike51JobRequestPacing(parsed.requestPacing)
        changed = true
      }
    }

    if (isPlainRecord(parsed.actionPacing)) {
      const mode =
        typeof parsed.actionPacing.mode === 'string'
          ? parsed.actionPacing.mode.trim().toLowerCase()
          : ''
      if (mode === 'random') {
        sawRandom = true
      } else if (isLegacyFixed15000ActionPacing(parsed.actionPacing)) {
        parsed.actionPacing = buildHumanLike51JobRequestPacing(parsed.actionPacing)
        changed = true
      }
    }
  }

  if (!changed) {
    return {
      upgraded: false,
      configPath,
      reason: sawRandom ? 'already_random' : 'not_legacy_fixed'
    }
  }

  await writeJsonFileAtomically0600(configPath, parsed)
  return { upgraded: true, configPath, reason: 'upgraded' }
}

export type CliExitCategory =
  | 'success'
  | 'business_error'
  | 'auth_required'
  | 'risk_blocked'
  | 'workspace_or_config'
  | 'unknown_write_state'

export type LiepinErrorKind =
  | 'none'
  | 'risk_or_auth'
  | 'workspace_or_config'
  | 'unknown_write_state'
  | 'business_error'

export interface CliLockDetails {
  lockFile?: string | null
  operation?: string | null
  requestId?: string | null
  pid?: number | null
  pidAlive?: boolean | null
  startedAt?: string | null
  hasSubmission?: boolean | null
  receiptOutcome?: string | null
  idempotentAction?: boolean | null
}

export interface LiepinSignalClassification {
  exitCode: number
  category: CliExitCategory
  kind: LiepinErrorKind
  isRiskBlocked: boolean
  isAuthLost: boolean
  retryable?: boolean
  code: string
  chineseReason: string
  remediation?: string
  partialCategory?: 'paginated_truncation' | null
  lockDetails?: CliLockDetails
}

export interface CliErrorMeta {
  endpoint?: string | null
  httpStatus?: number | null
  flag?: number | string | boolean | null
  businessCode?: string | number | null
  businessMessage?: string | null
  businessMsgSnippet?: string | null
  hasSecInterceptHeader?: boolean | null
  setCookieNames?: string[] | null
  cooldownUntil?: string | null
  reason?: string | null
  window?: string | null
  limit?: number | null
  observed?: number | null
  retryAfterMs?: number | null
  isSafetyCooldown?: boolean | null
  postClearCooldownMs?: number | null
  postClearCooldownUntil?: string | null
  remainingMs?: number | null
  scope?: string | null
  status?: string | null
  retryPolicy?: string | null
  transportCategory?: string | null
  causeCode?: string | null
  errorName?: string | null
  elapsedMs?: number | null
  timeoutMs?: number | null
  stage?: string | null
  syscall?: string | null
  operation?: string | null
  requestId?: string | null
  pidAlive?: boolean | null
  hasSubmission?: boolean | null
  receiptOutcome?: string | null
  field?: string | null
  unsupportedFields?: string[] | null
  unknownFields?: string[] | null
  allowedFields?: string[] | null
  missingFields?: string[] | null
  collisionWarning?: {
    code?: string | null
    count24h?: number | null
    windowHours?: number | null
    message?: string | null
  } | null
  stopCategory?: string | null
  observedStopHash?: string | null
  previousStopHash?: string | null
  stopEscalated?: boolean | null
  eventId?: string | null
  diagnosticsUnavailable?: boolean | null
  diagnosticsError?: {
    code?: string | null
    message?: string | null
  } | null
  taskId?: string | null
  exportState?: string | null
  accepted?: boolean | null
  attempts?: number | null
  lastState?: string | null
  skipCandidate?: boolean | null
  doNotResend?: boolean | null
  accountBlocked?: boolean | null
  originalRequestId?: string | null
}

/**
 * Idle subprocess timeout baseline for `whoami` (45s so a stuck network/DNS probe never hangs
 * >45s holding `account.lock`), while still allowing `stderr` `action_pacing` / `human_break` /
 * `request_pacing` progress events to dynamically renew up to `WHOAMI_MAX_TIMEOUT_MS` (240s).
 * Explicitly exempted from #204's 300s (liepin) / 360s (51job) static platform floors.
 */
export const DEFAULT_WHOAMI_TIMEOUT_MS = 45_000
export const WHOAMI_MAX_TIMEOUT_MS = 240_000
export const DEFAULT_AUTO_MARK_READ_TIMEOUT_MS = 25_000
/** Pacing-aware upper bound for autoMarkRead on Liepin/BOSS/Zhilian when CLI emits stderr pacing progress events. */
export const AUTO_MARK_READ_PACING_MAX_TIMEOUT_MS = 90_000
/** Backwards-compatible alias for Item #290 Liepin autoMarkRead pacing ceiling. */
export const LIEPIN_AUTO_MARK_READ_MAX_TIMEOUT_MS = AUTO_MARK_READ_PACING_MAX_TIMEOUT_MS
const AUTO_MARK_READ_PACING_PLATFORMS = new Set<PlatformId>(['liepin', 'boss', 'zhilian'])
export const DEFAULT_AUTO_RECONCILE_DELAY_MS = 20_000
export const DEFAULT_AUTO_MARK_READ_FAILURE_THRESHOLD = 3
export const DEFAULT_AUTO_MARK_READ_BACKOFF_MS = 10 * 60_000

export interface CliExecutionResult<T = Record<string, unknown>> {
  ok: boolean
  exitCode: number
  category: CliExitCategory
  data: T | null
  errorCode: string | null
  errorMessage: string | null
  rawStdout: string
  rawStderr: string
  signal: LiepinSignalClassification
  durationMs: number
  subcommand?: string
  errorMeta?: CliErrorMeta
}

export interface SpawnResult {
  exitCode: number
  stdout: string
  stderr: string
}

export type CommandExecutor = (params: {
  binary: string
  args: string[]
  cwd: string
  env: NodeJS.ProcessEnv
  timeoutMs: number
  maxTimeoutMs?: number
  gracefulKillMs?: number
  signal?: AbortSignal
}) => Promise<SpawnResult>

export interface AutoMarkReadOutcome {
  attempted: boolean
  ok: boolean
  platform: PlatformId
  targetId?: string
  alreadyConfirmedByCommand?: boolean
  skippedReason?:
    | 'disabled'
    | 'reentrant'
    | 'recently_marked_read'
    | 'backoff_paused'
    | 'missing_target'
    | '51job_cli_unsupported'
    | 'no_messages_in_history'
    | 'no_inbound_message_to_mark'
    | 'delivery_unconfirmed'
    | 'replayed_or_duplicate'
    | 'outbound_write_skipped'
    | 'non_inbound_read_skipped'
    | 'no_unread_inbound_messages'
    | 'slot_busy_skipped'
    | 'history_read_does_not_mark_read'
    | 'accept_attachment_pending_download'
    | 'pending_items_remain_in_thread'
  errorCode?: string | null
  errorMessage?: string | null
}

export interface NodeCliRunnerOptions {
  nodeBinaryPath?: string
  recruitingSkillsPath: string
  hrWorkspace: string
  sessionFilePath?: string
  platformSessionPaths?: Partial<Record<PlatformId, string>>
  defaultTimeoutMs?: number
  maxTimeoutMs?: number
  gracefulKillMs?: number
  minReadIntervalMs?: number
  /**
   * 仅在真正读取候选人入站未读消息（history / download 且确认存在候选人未读入站消息）时自动标记已读；
   * 绝不对 replayed/duplicatePrevented 或己方外发写动作（request-attachment / send / greet）自动触发。
   */
  autoMarkRead?: boolean
  /** 同一会话连续触发多个聊天工具时的自动标已读去重窗口（毫秒，默认 15000） */
  autoMarkReadDedupMs?: number
  /** autoMarkRead 子进程独立空闲超时上限（毫秒，默认 25000，不继承 180000ms 写超时） */
  autoMarkReadTimeoutMs?: number
  /** 同一槽位连续 autoMarkRead 失败触发退避的阈值（默认 3 次） */
  autoMarkReadFailureThreshold?: number
  /** 触发退避后暂停 autoMarkRead 的时长（毫秒，默认 10 分钟） */
  autoMarkReadBackoffMs?: number
  /** 是否在真实未知/模糊写结果（submitted_or_unknown / exitCode=4）后执行受控只读对账 */
  autoReconcile?: boolean
  /** 触发受控 auto-reconcile 前遵守全局节拍的等待时长（毫秒，默认 20000） */
  autoReconcileDelayMs?: number
  /** Item #313 Tier-1 受控自动归档：仅限 BOSS pidAlive=false && hasSubmission=false && historyComplete=true && count=0（绝不重发） */
  tier1AutoReconcileNotSent?: boolean
  /** 平台状态目录覆写（默认 ~/.local/state），用于定位 boss-operations 锁目录 */
  platformStateRoot?: string | null
  /** 可注入进程存活检测函数（用于确定性单测） */
  isPidAlive?: (pid: number) => boolean
  /** 可注入延迟函数（用于快速单测） */
  sleep?: (ms: number) => Promise<void>
  /** 执行前槽位就绪钩子（如 5~10s handover 冷却与解封后 15~30s 冷静期拦截） */
  beforeExecuteSlot?: (
    platform: PlatformId,
    slotKey: ChannelSlotKey,
    subcommand: string
  ) => Promise<void> | void
  isPlatformDisabled?: (platform: PlatformId) => boolean
  getDisabledPlatforms?: () => readonly PlatformId[]
  /** 仅用于确定性单测：允许自定义 executor 下也执行 BOSS request/accept-attachment 缺 securityId 的历史/分页回查 */
  enableBossAttachmentNetworkFallback?: boolean
  now?: () => number
  executor?: CommandExecutor
}

export interface LiepinWhoamiData {
  accountName?: string
  accountId?: string
  companyName?: string
  companyId?: string
  userId?: string
  name?: string
  userName?: string
  company?: string
  loggedIn?: boolean
  [key: string]: unknown
}

export interface LiepinQuotaData {
  chatCredits?: number | null
  resumeViewCredits?: number | null
  activeJobCount?: number | null
  summary?: string
  [key: string]: unknown
}

export interface LiepinJobsData {
  jobs?: Array<Record<string, unknown>>
  items?: Array<Record<string, unknown>>
  identity?: Record<string, unknown>
  [key: string]: unknown
}

export interface LiepinDoctorIssue {
  code: string
  message: string
  nextAction?: string | null
}

export interface LiepinDoctorWarning {
  code: string
  message: string
  kind?: string | null
  pid?: number | null
  pidAlive?: boolean | null
  autoReclaimable?: boolean
  count?: number | null
}

export interface LiepinAccountHoldInfo {
  code: string | null
  message?: string | null
  reason?: string | null
  [key: string]: unknown
}

export interface LiepinPlatformStopInfo {
  present: boolean
  code?: string | null
  message?: string | null
  file?: string | null
  [key: string]: unknown
}

export interface LiepinDoctorData {
  configured: boolean
  workspaceId: string | null
  configFile: string | null
  sessionFile: string | null
  sessionPresent: boolean
  accountBound: boolean
  expectedUserId: string | null
  companyId: string | null
  accountHold?: LiepinAccountHoldInfo | null
  platformStop?: LiepinPlatformStopInfo | null
  ready: boolean
  issues: LiepinDoctorIssue[]
  warnings?: LiepinDoctorWarning[]
  raw: Record<string, unknown> | null
}

export interface LiepinWorkspaceInitData {
  workspace: string
  configFile: string
  existingConfigPreserved: boolean
  configured: boolean
  network: boolean
}

const BOT_JOB_WRITE_SUBCOMMANDS = new Set([
  'job-create',
  'job-create-draft',
  'job-publish',
  'job-publish-draft',
  'job-republish',
  'job-edit',
  'job-copy',
  'job-online',
  'job-offline',
  'job-reopen',
  'job-end',
  'job-delete',
  'jobs-create',
  'jobs-create-draft',
  'jobs-publish',
  'jobs-publish-draft',
  'jobs-republish',
  'jobs-edit',
  'jobs-copy',
  'jobs-online',
  'jobs-offline',
  'jobs-reopen',
  'jobs-end',
  'jobs-delete'
])

const BOT_JOB_WRITE_DISABLED_MESSAGE =
  '当前已禁止 AI Bot 在猎聘、BOSS 直聘、智联招聘、前程无忧（51job）执行任何岗位发布、上线、下架、修改或删除操作，请由您自行在对应招聘平台（或左侧内嵌平台页签）手动发布/操作。'

const FORBIDDEN_MVP_SUBCOMMANDS = new Set([
  'greet',
  'send',
  'send-message',
  'request-attachment',
  'accept-attachment',
  'contact-batch',
  'resume-batch',
  'job-create',
  'job-create-draft',
  'job-publish',
  'job-online',
  'job-end',
  'job-offline',
  'job-reopen',
  'job-copy',
  'job-delete',
  'job-edit',
  'job-publish-draft',
  'job-republish',
  'handoff-upload'
])

/**
 * Controlled chat write subcommands explicitly permitted ONLY via dedicated native
 * `recruit_channel_*` tools (which enforce channel mutex, idempotent requestId,
 * preview-by-default `--execute`, and Guardrail C full-resume check for `greet`).
 */
const CONTROLLED_CHAT_WRITE_SUBCOMMANDS = new Set([
  'greet',
  'send',
  'send-message',
  'request-attachment',
  'accept-attachment',
  'mark-read',
  'communication-mark-read'
])

const THROTTLED_READ_SUBCOMMANDS = new Set([
  'recommend',
  'search',
  'resume',
  'download',
  'export-online-resume'
])

const WORKSPACE_OR_CONFIG_PATTERNS: ReadonlyArray<{
  code: string
  regex: RegExp
  fallbackMessage: string
  remediation: string
}> = [
  {
    code: 'WORKSPACE_NOT_INITIALIZED',
    regex: /\bWORKSPACE_NOT_INITIALIZED\b|工作区尚未初始化/i,
    fallbackMessage: '猎聘工作区尚未初始化配置文件。',
    remediation:
      '系统将自动执行离线 workspace init 初始化配置；如仍提示请点击「单向同步登录态」或核查工作区路径。'
  },
  {
    code: 'WORKSPACE_CONFIG_INVALID',
    regex: /\bWORKSPACE_CONFIG_INVALID\b|工作区配置无效/i,
    fallbackMessage: '猎聘工作区配置文件格式无效。',
    remediation: '请前往本机诊断核查工作区目录及 招聘配置/liepin/当前配置.json。'
  },
  {
    code: 'WORKSPACE_UNBOUND',
    regex: /\b(?:WORKSPACE_UNBOUND|ACCOUNT_BINDING_REQUIRED|ACCOUNT_NOT_BOUND)\b|尚未绑定.*(?:猎聘|BOSS|智联|前程无忧)?账号/i,
    fallbackMessage: '工作区尚未绑定已核账号与企业，暂仅支持只读身份与职位核验。',
    remediation: '请先在对应平台页完成登录，然后点击「单向同步登录态」自动完成账号绑定。'
  },
  {
    code: 'ACCOUNT_MISMATCH',
    regex:
      /\b(?:LOGIN_IDENTITY_MISMATCH|ACCOUNT_MISMATCH|ACCOUNT_IDENTITY_MISMATCH|ACCOUNT_BINDING_MISMATCH|LIEPIN_IDENTITY_MISMATCH|LIEPIN_IM_IDENTITY_MISMATCH|FIFTYONEJOB_IM_IDENTITY_MISMATCH)\b|账号.*不匹配/i,
    fallbackMessage: '当前登录账号与工作区已绑定账号不一致。',
    remediation: '请在对应平台内置浏览器确认登录的招聘账号，或切换到对应工作区。'
  },
  {
    code: 'ACCOUNT_ON_HOLD',
    regex: /\bACCOUNT_ON_HOLD\b|账号处于暂停状态/i,
    fallbackMessage: '账号已进入安全暂停保护，暂时停止自动访问。',
    remediation:
      '请先确认官方页面可正常使用、无验证码或风控限制弹窗，确认后直接在对话中告诉 @zp 核验恢复。'
  },
  {
    code: 'WRITE_LOCK_PRESENT',
    regex:
      /\b(?:WRITE_LOCK_PRESENT|UNRESOLVED_REQUESTS|UNRESOLVED_REQUEST_INTENT|ACCOUNT_LOCK_PRESENT|ACCOUNT_LOCK_UNRESOLVED)\b|账号有进行中或中断的写操作|存在未完成或结果未知的外部写入/i,
    fallbackMessage: '该候选人存在历史结果不明记录或残留写锁，已跳过防重发（不影响本账号其他候选人）。',
    remediation:
      '若为历史结果不明记录请直接跳过该候选人继续下一位，严禁重发打扰；若为活跃进程锁请等待当前操作自然结束。'
  },
  {
    code: 'ACCOUNT_ACTION_UNRESOLVED',
    regex: /\bACCOUNT_ACTION_UNRESOLVED\b|存在未决或结果未知的外部动作/i,
    fallbackMessage: '该候选人存在历史结果不明写入记录，已跳过防重发（不影响本账号后续任务）。',
    remediation:
      '请直接跳过该候选人继续处理后续候选人，严禁重发打扰，无需暂停整号或中断整轮任务。'
  },
  {
    code: 'CLI_NOT_FOUND',
    regex: /\b(?:CLI_NOT_FOUND|ERR_MODULE_NOT_FOUND|MODULE_NOT_FOUND)\b|Cannot find module.*recruit-liepin/i,
    fallbackMessage: '未找到本机 recruit-liepin 协议 CLI 入口文件。',
    remediation:
      '请核查 recruitingSkillsPath 是否指向包含 packages/liepin/bin/recruit-liepin.mjs 的目录。'
  },
  {
    code: 'NODE_NOT_FOUND',
    regex: /\bNODE_NOT_FOUND\b|spawn\s+\S*node\S*\s+ENOENT/i,
    fallbackMessage: '未检测到可用的 Node 24+ 运行时。',
    remediation: '请安装 Node.js >= 24 并在插件配置中指定正确的 Node 可执行路径。'
  },
  {
    code: 'LEDGER_NOT_INITIALIZED',
    regex: /\bLEDGER_NOT_INITIALIZED\b|尚未迁移\s*SQLite\s*主账本/i,
    fallbackMessage: '工作区本地记录尚未初始化，系统将在同步时自动完成。',
    remediation: '请点击「单向同步登录态」自动初始化本地工作区记录。'
  },
  {
    code: 'SESSION_NOT_FOUND',
    regex: /\b(?:SESSION_NOT_FOUND|SESSION_REQUIRED)\b|会话文件不存在|缺少.*会话/i,
    fallbackMessage: '工作区引用的猎聘会话文件尚未生成。',
    remediation:
      '请在猎聘常驻浏览器完成扫码登录后点击「单向同步登录态」，系统将自动把 Cookie 同步至工作区指定的 0600 会话路径。'
  }
]

const RISK_PATTERNS = [
  /td-secintercept-redirect/i,
  /\bLIEPIN_RISK_BLOCKED\b/i,
  /\bLIEPIN_REJECTED\b/i,
  /\bLIEPIN_RATE_LIMITED(?:_429)?\b/i,
  /\bBOSS_RISK_CONFIRMATION_REQUIRED\b/i,
  /\bBOSS_RATE_LIMITED\b/i,
  /\bBOSS_PLATFORM_PAUSED\b/i,
  /\bBOSS_ACCOUNT_RISK_PAUSED\b/i,
  /\bZHILIAN_PLATFORM_PAUSED\b/i,
  /\bZHILIAN_RISK_BLOCKED\b/i,
  /\bZHILIAN_RATE_LIMITED\b/i,
  /\bFIFTYONEJOB_RISK_BLOCKED\b/i,
  /\bRISK_VERIFICATION_REQUIRED\b/i,
  /\bRISK_BLOCKED\b/i,
  /\bRATE_LIMIT(?:ED)?\b/i,
  /\bPLATFORM_STOPPED\b/i,
  /\bHTTP\s*403\b/i,
  /\bstatus["']?\s*[:=]\s*403\b/i,
  /\b403\s+Forbidden\b/i,
  /\bHTTP\s*429\b/i,
  /\bstatus["']?\s*[:=]\s*429\b/i,
  /\b429\s+Too\s+Many\s+Requests\b/i,
  /验证码/,
  /安全验证/,
  /滑块验证/,
  /请求过于频繁/,
  /风控拦截/
]

const AUTH_LOST_PATTERNS = [
  /-1701\b/,
  /-1401\b/,
  /\bHTTP\s*401\b/i,
  /\bstatus["']?\s*[:=]\s*401\b/i,
  /\bLIEPIN_LOGIN_REQUIRED\b/i,
  /\bLIEPIN_AUTH_REQUIRED\b/i,
  /\bLIEPIN_SESSION_EXPIRED\b/i,
  /\bBOSS_SESSION_INVALID\b/i,
  /\bBOSS_IDENTITY_UNVERIFIED\b/i,
  /\bBOSS_PROBE_IDENTITY_UNVERIFIED\b/i,
  /\bBOSS_RELOGIN_REQUIRED\b/i,
  /\bACCOUNT_IDENTITY_CONFLICT\b/i,
  /\bZHILIAN_AUTH_EXPIRED\b/i,
  /\bZHILIAN_SESSION_EXPIRED\b/i,
  /\bZHILIAN_SESSION_INVALID\b/i,
  /\bSESSION_ROTATED_REIMPORT_REQUIRED\b/i,
  /\bFIFTYONEJOB_LOGIN_REQUIRED\b/i,
  /\bFIFTYONEJOB_LOGIN_EXPIRED\b/i,
  /\bFIFTYONEJOB_LOGIN_TOKEN_MISSING\b/i,
  /\bSESSION_INVALID\b/i,
  /\bSESSION_EXPIRED\b/i,
  /\bLOGIN_REQUIRED\b/i,
  /\bNOT_LOGGED_IN\b/i,
  /\bCOOKIE_EXPIRED\b/i,
  /登录已失效/,
  /登录态失效/,
  /登录态验证失败/,
  /被踢下线/,
  /需要重新登录/
]

export function expandHomeDir(filePath: string): string {
  const trimmed = filePath.trim()
  if (trimmed === '~') return os.homedir()
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return path.join(os.homedir(), trimmed.slice(2))
  }
  return trimmed
}

export interface DefaultPlatformSessionPathOptions {
  homeDir?: string
  stateBaseDir?: string
}

export function defaultPlatformStateRoot(homeDir?: string): string {
  const baseHome = homeDir ? path.resolve(expandHomeDir(homeDir)) : os.homedir()
  const resolved = path.join(baseHome, '.local', 'state')
  assertSafePlatformStatePathInVitest(resolved, 'PlatformStateRoot')
  return resolved
}

export function defaultPlatformSessionPath(
  platform: PlatformId,
  options?: DefaultPlatformSessionPathOptions
): string {
  const baseHome = options?.homeDir ? path.resolve(expandHomeDir(options.homeDir)) : os.homedir()
  const stateBase = options?.stateBaseDir
    ? path.resolve(expandHomeDir(options.stateBaseDir))
    : path.join(baseHome, '.local', 'state')
  let resolved: string
  switch (platform) {
    case 'liepin':
      resolved = path.join(baseHome, '.local', 'share', 'recruiting-skills', 'sessions', 'liepin.json')
      break
    case 'boss':
      resolved = path.join(stateBase, 'boss-operations', 'session.json')
      break
    case 'zhilian':
      resolved = path.join(stateBase, 'zhilian-operations', 'session.json')
      break
    case '51job':
      resolved = path.join(baseHome, '.local', 'share', 'recruiting-skills', 'sessions', '51job.json')
      break
  }
  assertSafePlatformStatePathInVitest(resolved, 'PlatformSessionPath')
  return resolved
}

export async function readPlatformSessionCacheFromWorkspaceConfig(
  workspaceDir: string,
  platform: PlatformId
): Promise<string | null> {
  const configPath = path.join(workspaceDir, '招聘配置', platform, '当前配置.json')
  try {
    const raw = await fs.readFile(configPath, 'utf8')
    const parsed = JSON.parse(raw) as Record<string, unknown>
    const runtime =
      parsed.runtime && typeof parsed.runtime === 'object' && !Array.isArray(parsed.runtime)
        ? (parsed.runtime as Record<string, unknown>)
        : null
    const rawCache =
      (typeof parsed.sessionCache === 'string' && parsed.sessionCache.trim()) ||
      (typeof runtime?.sessionCache === 'string' && runtime.sessionCache.trim()) ||
      null
    if (rawCache) {
      const expanded = expandHomeDir(rawCache)
      return path.isAbsolute(expanded)
        ? path.resolve(expanded)
        : path.resolve(workspaceDir, expanded)
    }
    return null
  } catch {
    return null
  }
}

export async function readSessionCacheFromWorkspaceConfig(
  workspaceDir: string
): Promise<string | null> {
  return readPlatformSessionCacheFromWorkspaceConfig(workspaceDir, 'liepin')
}

export function parseLiepinDoctorData(payload: Record<string, unknown> | null): LiepinDoctorData {
  const raw =
    payload && payload.data && typeof payload.data === 'object' && !Array.isArray(payload.data)
      ? (payload.data as Record<string, unknown>)
      : payload

  const wsObj =
    raw?.workspace && typeof raw.workspace === 'object' && !Array.isArray(raw.workspace)
      ? (raw.workspace as Record<string, unknown>)
      : null
  const accObj =
    raw?.account && typeof raw.account === 'object' && !Array.isArray(raw.account)
      ? (raw.account as Record<string, unknown>)
      : null
  const sessObj =
    raw?.session && typeof raw.session === 'object' && !Array.isArray(raw.session)
      ? (raw.session as Record<string, unknown>)
      : null

  const rawSessionFile =
    typeof sessObj?.file === 'string' && sessObj.file.trim()
      ? path.resolve(expandHomeDir(sessObj.file))
      : null

  const rawIssues = Array.isArray(raw?.issues) ? raw.issues : []
  const issues: LiepinDoctorIssue[] = []
  for (const item of rawIssues) {
    if (item && typeof item === 'object' && !Array.isArray(item)) {
      const obj = item as Record<string, unknown>
      if (typeof obj.code === 'string' && obj.code.trim()) {
        issues.push({
          code: obj.code.trim(),
          message: typeof obj.message === 'string' ? obj.message : obj.code.trim(),
          nextAction: typeof obj.nextAction === 'string' ? obj.nextAction : null
        })
      }
    }
  }

  const rawWarnings = Array.isArray(raw?.warnings) ? raw.warnings : []
  const warnings: LiepinDoctorWarning[] = []
  for (const item of rawWarnings) {
    if (item && typeof item === 'object' && !Array.isArray(item)) {
      const obj = item as Record<string, unknown>
      if (typeof obj.code === 'string' && obj.code.trim()) {
        warnings.push({
          code: obj.code.trim(),
          message: typeof obj.message === 'string' ? obj.message : obj.code.trim(),
          kind: typeof obj.kind === 'string' ? obj.kind : null,
          pid: typeof obj.pid === 'number' && Number.isInteger(obj.pid) ? obj.pid : null,
          pidAlive: typeof obj.pidAlive === 'boolean' ? obj.pidAlive : null,
          autoReclaimable: obj.autoReclaimable === true,
          count: typeof obj.count === 'number' && Number.isInteger(obj.count) ? obj.count : null
        })
      }
    }
  }

  const rawHold =
    accObj?.hold && typeof accObj.hold === 'object' && !Array.isArray(accObj.hold)
      ? (accObj.hold as Record<string, unknown>)
      : null
  const accountHold: LiepinAccountHoldInfo | null = rawHold
    ? {
        ...rawHold,
        code: typeof rawHold.code === 'string' && rawHold.code.trim() ? rawHold.code.trim() : null,
        message: typeof rawHold.message === 'string' ? rawHold.message : null,
        reason: typeof rawHold.reason === 'string' ? rawHold.reason : null
      }
    : null

  const rawPlatformStop =
    raw?.platformStop && typeof raw.platformStop === 'object' && !Array.isArray(raw.platformStop)
      ? (raw.platformStop as Record<string, unknown>)
      : null
  const platformStop: LiepinPlatformStopInfo | null = rawPlatformStop
    ? {
        ...rawPlatformStop,
        present: Boolean(rawPlatformStop.present),
        code:
          typeof rawPlatformStop.code === 'string' && rawPlatformStop.code.trim()
            ? rawPlatformStop.code.trim()
            : null,
        message: typeof rawPlatformStop.message === 'string' ? rawPlatformStop.message : null,
        file: typeof rawPlatformStop.file === 'string' ? rawPlatformStop.file : null
      }
    : null

  return {
    configured: Boolean(wsObj?.configured),
    workspaceId: typeof wsObj?.workspaceId === 'string' ? wsObj.workspaceId : null,
    configFile: typeof wsObj?.configFile === 'string' ? wsObj.configFile : null,
    sessionFile: rawSessionFile,
    sessionPresent: Boolean(sessObj?.present),
    accountBound: Boolean(accObj?.bound),
    expectedUserId: typeof accObj?.expectedUserId === 'string' ? accObj.expectedUserId : null,
    companyId: typeof accObj?.companyId === 'string' ? accObj.companyId : null,
    accountHold,
    platformStop,
    ready: Boolean(raw?.ready),
    issues,
    ...(warnings.length > 0 ? { warnings } : {}),
    raw: raw ?? null
  }
}

export type PacingProgressKind =
  | 'human_break'
  | 'action_pacing'
  | 'request_pacing'
  | 'sub_request_pacing'
  | 'post_clear_cooldown'
  | 'global_pacing'
  | 'intra_request_pacing'
  | 'cooldown'

export interface ParsedPacingProgress {
  kind: PacingProgressKind
  waitMs: number
  plannedMs?: number
  platform?: string
  action?: string | null
  phase?: string
}

const PACING_PROGRESS_KINDS: ReadonlySet<string> = new Set<string>([
  'human_break',
  'action_pacing',
  'request_pacing',
  'sub_request_pacing',
  'post_clear_cooldown',
  'global_pacing',
  'intra_request_pacing',
  'cooldown'
])

export const DEFAULT_GRACEFUL_KILL_MS = 5_000
export const MAX_SINGLE_PACING_WAIT_EXTENSION_MS = 300_000
export const DEFAULT_MAX_CLI_TIMEOUT_MS = 480_000
/**
 * Item #367: Bounded per-call timeout for online-only `jobs` sync (`channelJobsAllOnline` /
 * `onlineOnly: true`) so a stuck or slow platform never hangs calibration sync for 5+ minutes.
 */
export const DEFAULT_ONLINE_JOBS_SYNC_TIMEOUT_MS = 120_000

/**
 * Item #367: Detects when an older platform CLI rejects `--online-only` with an invalid/unknown
 * option error so the host can gracefully retry once without `--online-only`.
 */
export function isUnsupportedOnlineOnlyOptionError(res: CliExecutionResult<unknown>): boolean {
  if (res.ok) return false
  const isInvalidArgCode =
    res.errorCode === 'INVALID_ARGUMENT' || res.signal?.code === 'INVALID_ARGUMENT'
  // Legacy recruiting-core/cli.mjs (`scripts/cli.mjs`) throws bare `fail('INVALID_ARGUMENT')`
  // without echoing the unrecognized flag name; allow single fallback on bare INVALID_ARGUMENT.
  const trimmedMsg = (res.errorMessage ?? '').trim()
  if (isInvalidArgCode && (!trimmedMsg || trimmedMsg === 'INVALID_ARGUMENT')) {
    return true
  }
  const text = [
    res.errorCode ?? '',
    res.errorMessage ?? '',
    res.signal?.code ?? '',
    res.signal?.chineseReason ?? '',
    res.rawStdout ?? '',
    res.rawStderr ?? ''
  ].join('\n')
  if (!/--online-only(?![a-z0-9_-])/i.test(text)) return false
  return (
    isInvalidArgCode ||
    /\bINVALID_ARGUMENT\b|未知参数|未知选项|不支持(?:的|该)?(?:参数|选项)|不支持\s*--online-only|unknown\s+(?:option|argument|flag)|unrecognized\s+(?:option|argument|flag)|unexpected\s+(?:option|argument|flag)|invalid\s+(?:option|argument|flag)/i.test(
      text
    )
  )
}
/**
 * Item #336: Minimum base timeout headroom for paced write commands (`greet`, `send`,
 * `request-attachment`, `accept-attachment`) across all 4 platforms, safely covering
 * pre-checks + platform write pacing (8-55s) + Human Break (90-180s) without mid-flight 120s kills.
 */
export const DEFAULT_PACED_WRITE_TIMEOUT_MS = 300_000

export const PACED_WRITE_SUBCOMMANDS: ReadonlySet<string> = new Set([
  'greet',
  'send',
  'request-attachment',
  'accept-attachment'
])

const PLATFORM_MAX_TIMEOUT_MS: Readonly<Record<PlatformId, number>> = {
  liepin: 480_000,
  '51job': 720_000,
  boss: 600_000,
  zhilian: 480_000
}

const ZHILIAN_PACED_WRITE_OR_MULTI_SUBCOMMANDS = new Set([
  'send',
  'greet',
  'request-attachment',
  'mark-read',
  'communication',
  'recommend',
  'search',
  'resume',
  'attachments',
  'download',
  'export-online-resume',
  'inbox',
  'conversations',
  'history'
])

export function isProgressNoticeObject(obj: Record<string, unknown>): boolean {
  return obj.event === 'progress'
}

export function parsePacingProgressLine(rawLine: string): ParsedPacingProgress | null {
  const trimmed = rawLine.trim()
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return null
  try {
    const parsed = JSON.parse(trimmed) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    const rec = parsed as Record<string, unknown>
    if (rec.event !== 'progress') return null
    if (typeof rec.kind !== 'string' || !PACING_PROGRESS_KINDS.has(rec.kind)) return null
    const waitMs = rec.waitMs
    if (typeof waitMs !== 'number' || !Number.isFinite(waitMs) || waitMs <= 0) return null
    return {
      kind: rec.kind as PacingProgressKind,
      waitMs,
      ...(typeof rec.plannedMs === 'number' && Number.isFinite(rec.plannedMs)
        ? { plannedMs: rec.plannedMs }
        : {}),
      ...(typeof rec.platform === 'string' ? { platform: rec.platform } : {}),
      ...(typeof rec.action === 'string' || rec.action === null ? { action: rec.action } : {}),
      ...(typeof rec.phase === 'string' ? { phase: rec.phase } : {})
    }
  } catch {
    return null
  }
}

export function parseLastJsonObject(
  stdout: string,
  options: { ignoreProgressEvents?: boolean } = {}
): Record<string, unknown> | null {
  const ignoreProgress = options.ignoreProgressEvents ?? true
  const trimmed = stdout.trim()
  if (!trimmed) return null
  try {
    const direct = JSON.parse(trimmed) as unknown
    if (direct && typeof direct === 'object' && !Array.isArray(direct)) {
      const rec = direct as Record<string, unknown>
      if (!ignoreProgress || !isProgressNoticeObject(rec)) {
        return rec
      }
      return null
    }
  } catch {
    // Fall through to line-by-line reverse scan
  }

  const lines = trimmed
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    try {
      const parsed = JSON.parse(lines[i]) as unknown
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const rec = parsed as Record<string, unknown>
        if (ignoreProgress && isProgressNoticeObject(rec)) {
          continue
        }
        return rec
      }
    } catch {
      // Keep scanning
    }
  }
  return null
}

function extractJobRoleKeyMapFromRolesPayload(payload: unknown): Map<string, string> {
  const out = new Map<string, string>()
  const register = (rawJobNo: unknown, rawRoleKey: unknown) => {
    const jobNo =
      typeof rawJobNo === 'string'
        ? rawJobNo.trim()
        : typeof rawJobNo === 'number' && Number.isFinite(rawJobNo)
          ? String(rawJobNo)
          : ''
    const rk = typeof rawRoleKey === 'string' ? rawRoleKey.trim() : ''
    if (jobNo && rk && !out.has(jobNo)) {
      out.set(jobNo, rk)
    }
  }

  const scanEntry = (entry: unknown, fallbackRoleKey?: string) => {
    if (!isPlainRecord(entry)) return
    const rk =
      (typeof entry.roleKey === 'string' && entry.roleKey.trim()) ||
      (typeof entry.key === 'string' && entry.key.trim()) ||
      fallbackRoleKey ||
      ''
    if (!rk) return
    register(entry.jobNumber, rk)
    register(entry.jobId, rk)
    if (Array.isArray(entry.jobNumbers)) {
      for (const jn of entry.jobNumbers) register(jn, rk)
    }
    if (Array.isArray(entry.jobIds)) {
      for (const jn of entry.jobIds) register(jn, rk)
    }
  }

  if (Array.isArray(payload)) {
    for (const item of payload) scanEntry(item)
    return out
  }
  if (!isPlainRecord(payload)) return out

  for (const listKey of ['roles', 'jobs', 'items', 'list'] as const) {
    const val = payload[listKey]
    if (Array.isArray(val)) {
      for (const item of val) scanEntry(item)
    } else if (isPlainRecord(val)) {
      for (const [k, v] of Object.entries(val)) {
        if (typeof v === 'string') {
          register(k, v)
        } else if (isPlainRecord(v)) {
          if (typeof v.roleKey === 'string' && v.roleKey.trim()) {
            register(k, v.roleKey)
          }
          scanEntry(v, listKey === 'roles' ? k : undefined)
        }
      }
    }
  }

  for (const mapKey of ['rolesByJobNumber', 'byJobNumber'] as const) {
    const val = payload[mapKey]
    if (isPlainRecord(val)) {
      for (const [jobNo, entry] of Object.entries(val)) {
        if (typeof entry === 'string') {
          register(jobNo, entry)
        } else if (isPlainRecord(entry)) {
          register(jobNo, entry.roleKey ?? entry.key)
        }
      }
    }
  }
  return out
}

/**
 * Best-effort optional lookup of `jobNumber -> roleKey` from a Zhilian workspace's
 * `当前配置.json` + `rolesFile` (`岗位登记.json`). NEVER fails if files are missing.
 */
export async function loadOptionalZhilianJobRoleKeyMap(
  workspaceDir: string,
  parsedCfg?: Record<string, unknown> | null
): Promise<Map<string, string>> {
  let cfg = parsedCfg ?? null
  if (!cfg) {
    try {
      const raw = await fs.readFile(
        path.join(workspaceDir, '招聘配置', 'zhilian', '当前配置.json'),
        'utf8'
      )
      const parsed = JSON.parse(raw) as unknown
      if (isPlainRecord(parsed)) cfg = parsed
    } catch {
      cfg = null
    }
  }
  const pathsObj = isPlainRecord(cfg?.paths) ? cfg.paths : null
  const rolesFileRel =
    (typeof cfg?.rolesFile === 'string' && cfg.rolesFile.trim()) ||
    (typeof pathsObj?.rolesFile === 'string' && pathsObj.rolesFile.trim()) ||
    (typeof pathsObj?.roleRegistry === 'string' && pathsObj.roleRegistry.trim()) ||
    path.join('招聘配置', 'zhilian', '岗位登记.json')
  const rolesAbs = path.isAbsolute(rolesFileRel)
    ? rolesFileRel
    : path.resolve(workspaceDir, rolesFileRel)
  try {
    const raw = await fs.readFile(rolesAbs, 'utf8')
    const parsed = JSON.parse(raw) as unknown
    return extractJobRoleKeyMapFromRolesPayload(parsed)
  } catch {
    return new Map<string, string>()
  }
}

async function lookupOptionalZhilianRoleKeyFromConfig(
  workspaceDir: string,
  parsedCfg: Record<string, unknown> | null,
  jobNumber: string
): Promise<string | null> {
  const cleanJobNo = jobNumber.trim()
  if (!cleanJobNo) return null
  const map = await loadOptionalZhilianJobRoleKeyMap(workspaceDir, parsedCfg)
  return map.get(cleanJobNo) ?? null
}

/**
 * Per-candidate / per-conversation / per-job business limit & item-scoped identity mismatch codes.
 * Keep genuine account-level identity mismatch codes (`ACCOUNT_IDENTITY_MISMATCH`,
 * `LIEPIN_IDENTITY_MISMATCH`, `LIEPIN_IM_IDENTITY_MISMATCH`, `FIFTYONEJOB_IM_IDENTITY_MISMATCH`,
 * `LOGIN_IDENTITY_MISMATCH`) strictly OUT of this set so account mismatches remain
 * high-severity `workspace_or_config` blockers.
 */
export const CANDIDATE_BUSINESS_LIMIT_CODES: ReadonlySet<string> = new Set([
  'CANDIDATE_PRIOR_ACTION_UNKNOWN_SKIP',
  'JOB_PRIOR_ACTION_UNKNOWN_SKIP',
  'CANDIDATE_UNRESOLVED_HISTORY_SKIPPED',
  'SESSION_HISTORY_UNAVAILABLE',
  'EXISTING_SESSION_REQUIRED',
  'ATTACHMENT_UNAVAILABLE',
  'ZHILIAN_ONLINE_EXPORT_UNAVAILABLE',
  'ZHILIAN_ONLINE_EXPORT_TIMEOUT',
  'ZHILIAN_ONLINE_EXPORT_INVALID',
  'LIEPIN_ONLINE_EXPORT_UNAVAILABLE',
  'LIEPIN_ONLINE_EXPORT_INVALID',
  'CHAT_NOT_FOUND',
  'CONVERSATION_NOT_FOUND',
  'RESUME_UNAVAILABLE',
  'CANDIDATE_UNAVAILABLE',
  'LIEPIN_RESUME_IDENTITY_MISMATCH',
  'CONVERSATION_IDENTITY_MISMATCH',
  'CONVERSATION_IDENTITY_AMBIGUOUS',
  'JOB_IDENTITY_MISMATCH',
  'CANDIDATE_IDENTITY_REQUIRED',
  'CANDIDATE_HISTORY_IDENTITY_UNVERIFIED',
  'FIFTYONEJOB_CHAT_IDENTITY_UNVERIFIED',
  'LIEPIN_JOB_IDENTITY_FORBIDDEN',
  'CANDIDATE_NOT_OPEN_FOR_SOCIAL_ROLE',
  'OPERATION_ABORTED'
])

export function sanitizeCliEndpoint(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  let text = raw.trim()
  if (!text) return null
  if (/^https?:\/\//i.test(text)) {
    try {
      const parsed = new URL(text)
      text = parsed.pathname
    } catch {
      text = text.replace(/^https?:\/\/[^/?#]+/i, '')
    }
  }
  text = text.split(/[?#]/, 1)[0] ?? ''
  text = text.replace(/^\/+/, '')
  text = text.replace(/\d{8,}/g, ':id')
  text = text.replace(/[^A-Za-z0-9_./:-]/g, '')
  text = text.replace(/\/{2,}/g, '/')
  if (text.length > 80) {
    text = text.slice(0, 80)
  }
  return text || null
}

function sanitizeCliBusinessCode(raw: unknown): string | number | null {
  if (typeof raw === 'number') {
    return Number.isFinite(raw) ? raw : null
  }
  if (typeof raw === 'string') {
    const cleaned = redactSecrets(raw)
      .replace(/[\r\n\t]+/g, ' ')
      .trim()
      .replace(/[^A-Za-z0-9_.:-]/g, '')
      .slice(0, 32)
    return cleaned || null
  }
  return null
}

function sanitizeCliBusinessMessage(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  let text = redactSecrets(raw)
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim()
  if (!text) return null
  text = text.replace(/\bBasic\s+[A-Za-z0-9+/=]{8,}/gi, 'Basic [REDACTED]')
  text = text.replace(
    /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}\b/g,
    '[REDACTED_JWT]'
  )
  text = text.replace(
    /\b(?:gh[po]_[A-Za-z0-9]{16,}|xox[a-z]-[A-Za-z0-9-]{10,})\b/gi,
    '[REDACTED_TOKEN]'
  )
  text = text.replace(
    /(?<![A-Za-z0-9_])(?:wt2|bst|stoken|__zp_stoken__|JSESSIONID|sessionid|cookie|token|secret|password)\s*[=:]\s*[^\s;,，。]+/gi,
    '[REDACTED_CREDENTIAL]'
  )
  text = text.replace(
    /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g,
    '[REDACTED_EMAIL]'
  )
  text = text.replace(/(?<!\d)1[3-9]\d{9}(?!\d)/g, '[REDACTED_PHONE]')
  text = text.replace(
    /(?<![A-Za-z0-9/_-])[A-Za-z0-9+/=_-]{80,}(?![A-Za-z0-9/_-])/g,
    '[REDACTED_BLOB]'
  )
  if (text.length > 160) {
    text = `${text.slice(0, 157)}...`
  }
  return text || null
}

function sanitizeCliShortToken(raw: unknown, maxLen = 48): string | null {
  if (typeof raw !== 'string') return null
  const cleaned = raw
    .trim()
    .replace(/[^A-Za-z0-9_.:-]/g, '')
    .slice(0, maxLen)
  return cleaned || null
}

function sanitizeCliHttpStatus(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw) && Number.isInteger(raw)) {
    return raw
  }
  if (typeof raw === 'string' && /^\d{3}$/.test(raw.trim())) {
    return Number(raw.trim())
  }
  return null
}

const ALLOWED_TRANSPORT_CATEGORIES: ReadonlySet<string> = new Set([
  'dns',
  'timeout',
  'connection_refused',
  'connection_reset',
  'tls',
  'proxy',
  'redirect',
  'aborted',
  'response_body',
  'network'
])

const TRANSPORT_FAILURE_CODE_SET: ReadonlySet<string> = new Set([
  'NETWORK_ERROR',
  'TIMEOUT_ERR',
  'CLI_TIMEOUT',
  'LIEPIN_SSO_BOOTSTRAP_FAILED'
])

const TRANSPORT_FAILURE_CODE_RE = /_(?:TRANSPORT|NETWORK|RESPONSE)_FAILED$/i

export function sanitizeCliTransportCategory(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const normalized = raw.trim().toLowerCase()
  return ALLOWED_TRANSPORT_CATEGORIES.has(normalized) ? normalized : null
}

export function sanitizeCliCauseCode(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  return /^[A-Z][A-Z0-9_]{1,47}$/.test(trimmed) ? trimmed : null
}

export function sanitizeCliErrorName(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  return /^[A-Za-z][A-Za-z0-9_]{1,39}$/.test(trimmed) ? trimmed : null
}

export function sanitizeCliSyscall(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim().toLowerCase()
  return /^[a-z][a-z0-9_]{1,23}$/.test(trimmed) ? trimmed : null
}

export function sanitizeCliNonNegativeInt(raw: unknown, maxVal = 3_600_000): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 0) {
    return Math.min(maxVal, Math.round(raw))
  }
  if (typeof raw === 'string' && /^\d{1,7}$/.test(raw.trim())) {
    const num = Number(raw.trim())
    if (Number.isFinite(num) && num >= 0) {
      return Math.min(maxVal, Math.round(num))
    }
  }
  return null
}

export const PROTECTIVE_COOLDOWN_CODES: ReadonlySet<string> = new Set([
  'LIEPIN_SAFETY_BUDGET_REACHED',
  'LIEPIN_TRANSPORT_COOLDOWN',
  'ZHILIAN_SAFETY_BUDGET_REACHED',
  'ZHILIAN_TRANSPORT_COOLDOWN',
  'ZHILIAN_ERROR_CIRCUIT_OPEN',
  'OUTBOUND_RESERVE_BUDGET_REACHED',
  'ZHILIAN_OUTBOUND_RESERVE_BUDGET_REACHED',
  'LIEPIN_OUTBOUND_RESERVE_BUDGET_REACHED'
])

const PROTECTIVE_COOLDOWN_CODE_RE =
  /(?:^OUTBOUND_RESERVE_BUDGET_REACHED$|_OUTBOUND_RESERVE_BUDGET_REACHED$|_SAFETY_BUDGET_REACHED$|_TRANSPORT_COOLDOWN$|_ERROR_CIRCUIT_OPEN$)/i

export function isProtectiveCooldownCode(
  code?: string | null,
  errorMeta?: CliErrorMeta | null
): boolean {
  if (errorMeta?.isSafetyCooldown === true) return true
  const upper = String(code ?? '').trim().toUpperCase()
  return Boolean(upper && (PROTECTIVE_COOLDOWN_CODES.has(upper) || PROTECTIVE_COOLDOWN_CODE_RE.test(upper)))
}

export function isTransportErrorCodeOrMeta(
  code?: string | null,
  errorMeta?: CliErrorMeta | null
): boolean {
  if (isProtectiveCooldownCode(code, errorMeta)) return false
  if (errorMeta?.transportCategory) return true
  const upper = String(code ?? '').trim().toUpperCase()
  if (!upper) return false
  return TRANSPORT_FAILURE_CODE_SET.has(upper) || TRANSPORT_FAILURE_CODE_RE.test(upper)
}

export function formatSanitizedTransportTag(errorMeta?: CliErrorMeta | null): string | null {
  if (!errorMeta) return null
  const category = sanitizeCliTransportCategory(errorMeta.transportCategory)
  const causeCode = sanitizeCliCauseCode(errorMeta.causeCode)
  const errorName = sanitizeCliErrorName(errorMeta.errorName)
  const stage = sanitizeCliShortToken(errorMeta.stage, 32)
  const elapsedMs = sanitizeCliNonNegativeInt(errorMeta.elapsedMs)
  const timeoutMs = sanitizeCliNonNegativeInt(errorMeta.timeoutMs)
  const syscall = sanitizeCliSyscall(errorMeta.syscall)

  if (
    !category &&
    !causeCode &&
    !errorName &&
    !stage &&
    elapsedMs === null &&
    timeoutMs === null &&
    !syscall
  ) {
    return null
  }

  const parts: string[] = []
  const causeOrName = causeCode ?? errorName
  if (category && causeOrName) {
    parts.push(`${category}/${causeOrName}`)
  } else if (category) {
    parts.push(category)
  } else if (causeOrName) {
    parts.push(causeOrName)
  }

  const endpoint = sanitizeCliEndpoint(errorMeta.endpoint)
  if (endpoint) {
    parts.push(`endpoint=${endpoint}`)
  }
  if (elapsedMs !== null && timeoutMs !== null) {
    parts.push(`${elapsedMs}ms/${timeoutMs}ms`)
  } else if (elapsedMs !== null) {
    parts.push(`${elapsedMs}ms`)
  } else if (timeoutMs !== null) {
    parts.push(`timeout=${timeoutMs}ms`)
  }
  if (stage) {
    parts.push(`stage=${stage}`)
  }
  if (syscall && !causeCode) {
    parts.push(`syscall=${syscall}`)
  }

  return parts.length > 0 ? `[${parts.join(' · ')}]` : null
}

export function extractErrorFields(payload: Record<string, unknown> | null): {
  code: string | null
  message: string | null
  details?: unknown
  errorMeta?: CliErrorMeta
  lockDetails?: CliLockDetails
} {
  if (!payload) return { code: null, message: null }
  const errorObj =
    payload.error && typeof payload.error === 'object' && !Array.isArray(payload.error)
      ? (payload.error as Record<string, unknown>)
      : null
  const errorDetails =
    errorObj?.details && typeof errorObj.details === 'object' && !Array.isArray(errorObj.details)
      ? (errorObj.details as Record<string, unknown>)
      : null
  const topDetails =
    payload.details && typeof payload.details === 'object' && !Array.isArray(payload.details)
      ? (payload.details as Record<string, unknown>)
      : null
  const dataObj =
    payload.data && typeof payload.data === 'object' && !Array.isArray(payload.data)
      ? (payload.data as Record<string, unknown>)
      : null
  const nestedLockObj =
    (errorDetails?.lock && typeof errorDetails.lock === 'object' && !Array.isArray(errorDetails.lock)
      ? (errorDetails.lock as Record<string, unknown>)
      : null) ??
    (errorDetails?.lockOwner &&
    typeof errorDetails.lockOwner === 'object' &&
    !Array.isArray(errorDetails.lockOwner)
      ? (errorDetails.lockOwner as Record<string, unknown>)
      : null) ??
    (dataObj?.lock && typeof dataObj.lock === 'object' && !Array.isArray(dataObj.lock)
      ? (dataObj.lock as Record<string, unknown>)
      : null)

  const code =
    typeof errorObj?.code === 'string'
      ? errorObj.code
      : typeof payload.errorCode === 'string'
        ? payload.errorCode
        : typeof payload.code === 'string'
          ? payload.code
          : null
  const message =
    typeof errorObj?.message === 'string'
      ? errorObj.message
      : typeof payload.errorMessage === 'string'
        ? payload.errorMessage
        : typeof payload.message === 'string'
          ? payload.message
          : null
  const details = errorObj?.details !== undefined ? errorObj.details : payload.details

  const skipDetailsObj =
    (payload.skipDetails &&
    typeof payload.skipDetails === 'object' &&
    !Array.isArray(payload.skipDetails)
      ? (payload.skipDetails as Record<string, unknown>)
      : null) ??
    (dataObj?.skipDetails &&
    typeof dataObj.skipDetails === 'object' &&
    !Array.isArray(dataObj.skipDetails)
      ? (dataObj.skipDetails as Record<string, unknown>)
      : null)

  const pickRaw = (key: string): unknown =>
    errorDetails?.[key] ??
    skipDetailsObj?.[key] ??
    nestedLockObj?.[key] ??
    errorObj?.[key] ??
    topDetails?.[key] ??
    dataObj?.[key] ??
    payload[key]

  const nestedCauseObj =
    (errorDetails?.cause && typeof errorDetails.cause === 'object' && !Array.isArray(errorDetails.cause)
      ? (errorDetails.cause as Record<string, unknown>)
      : null) ??
    (errorObj?.cause && typeof errorObj.cause === 'object' && !Array.isArray(errorObj.cause)
      ? (errorObj.cause as Record<string, unknown>)
      : null) ??
    (topDetails?.cause && typeof topDetails.cause === 'object' && !Array.isArray(topDetails.cause)
      ? (topDetails.cause as Record<string, unknown>)
      : null)

  const endpoint = sanitizeCliEndpoint(pickRaw('endpoint'))
  const httpStatus = sanitizeCliHttpStatus(pickRaw('httpStatus') ?? pickRaw('statusCode'))
  const rawFlag = pickRaw('flag')
  const flag =
    typeof rawFlag === 'number' && Number.isFinite(rawFlag) && Number.isInteger(rawFlag)
      ? rawFlag
      : typeof rawFlag === 'boolean'
        ? rawFlag
        : typeof rawFlag === 'string' && rawFlag.trim()
          ? sanitizeCliShortToken(rawFlag, 32)
          : null
  const businessCode = sanitizeCliBusinessCode(pickRaw('businessCode'))
  const businessMessage = sanitizeCliBusinessMessage(pickRaw('businessMessage'))
  const rawMsgSnippet = sanitizeCliBusinessMessage(
    pickRaw('businessMsgSnippet') ?? pickRaw('msg')
  )
  const businessMsgSnippet =
    rawMsgSnippet && rawMsgSnippet.length > 120
      ? `${rawMsgSnippet.slice(0, 117)}...`
      : rawMsgSnippet
  const rawHasSecIntercept = pickRaw('hasSecInterceptHeader')
  const hasSecInterceptHeader =
    typeof rawHasSecIntercept === 'boolean' ? rawHasSecIntercept : null
  const rawSetCookieNames = pickRaw('setCookieNames')
  const setCookieNames = Array.isArray(rawSetCookieNames)
    ? rawSetCookieNames
        .map((name) => sanitizeCliShortToken(name, 48))
        .filter((name): name is string => Boolean(name))
        .slice(0, 8)
    : null
  const rawCooldownUntil =
    pickRaw('cooldownUntil') ?? pickRaw('resumeAt') ?? pickRaw('pausedUntil')
  const cooldownUntil =
    typeof rawCooldownUntil === 'string' && rawCooldownUntil.trim()
      ? rawCooldownUntil.trim().slice(0, 64)
      : null
  const reason = sanitizeCliShortToken(pickRaw('reason'), 64)
  const windowName = sanitizeCliShortToken(pickRaw('window'), 32)
  const limit = sanitizeCliNonNegativeInt(pickRaw('limit'), 1_000_000)
  const observed = sanitizeCliNonNegativeInt(pickRaw('observed'), 1_000_000)
  const retryAfterMs = sanitizeCliNonNegativeInt(pickRaw('retryAfterMs'), 86_400_000)
  const rawIsSafetyCooldown = pickRaw('isSafetyCooldown')
  const isSafetyCooldown = typeof rawIsSafetyCooldown === 'boolean' ? rawIsSafetyCooldown : null
  const postClearCooldownMs = sanitizeCliNonNegativeInt(pickRaw('postClearCooldownMs'), 300_000)
  const rawPostClearUntil = pickRaw('postClearCooldownUntil')
  const postClearCooldownUntil =
    typeof rawPostClearUntil === 'string' && rawPostClearUntil.trim()
      ? rawPostClearUntil.trim().slice(0, 64)
      : null
  const scope = sanitizeCliShortToken(pickRaw('scope'), 32)
  const status = sanitizeCliShortToken(pickRaw('status'), 32)
  const retryPolicy = sanitizeCliShortToken(pickRaw('retryPolicy'), 32)
  const transportCategory = sanitizeCliTransportCategory(pickRaw('transportCategory'))
  const causeCode = sanitizeCliCauseCode(pickRaw('causeCode') ?? nestedCauseObj?.code)
  const errorName = sanitizeCliErrorName(pickRaw('errorName') ?? nestedCauseObj?.name)
  const elapsedMs = sanitizeCliNonNegativeInt(pickRaw('elapsedMs'))
  const timeoutMs = sanitizeCliNonNegativeInt(pickRaw('timeoutMs'))
  const stage = sanitizeCliShortToken(pickRaw('stage'), 32)
  const syscall = sanitizeCliSyscall(pickRaw('syscall') ?? nestedCauseObj?.syscall)

  const operation = sanitizeCliShortToken(
    pickRaw('operation') ?? pickRaw('originalOperation') ?? pickRaw('action') ?? pickRaw('kind'),
    48
  )
  const originalRequestId = sanitizeCliShortToken(pickRaw('originalRequestId'), 120)
  const requestId = sanitizeCliShortToken(
    pickRaw('requestId') ?? originalRequestId ?? pickRaw('reqId'),
    120
  )
  const skipCandidate =
    typeof pickRaw('skipCandidate') === 'boolean' ? (pickRaw('skipCandidate') as boolean) : null
  const doNotResend =
    typeof pickRaw('doNotResend') === 'boolean' ? (pickRaw('doNotResend') as boolean) : null
  const accountBlocked =
    typeof pickRaw('accountBlocked') === 'boolean' ? (pickRaw('accountBlocked') as boolean) : null
  const rawPid = pickRaw('pid')
  const pid =
    typeof rawPid === 'number' && Number.isInteger(rawPid) && rawPid > 0 ? rawPid : null
  const rawPidAlive = pickRaw('pidAlive')
  const pidAlive = typeof rawPidAlive === 'boolean' ? rawPidAlive : null
  const rawHasSubmission = pickRaw('hasSubmission')
  const hasSubmission = typeof rawHasSubmission === 'boolean' ? rawHasSubmission : null
  const receiptOutcome = sanitizeCliShortToken(
    pickRaw('receiptOutcome') ?? pickRaw('outcome'),
    48
  )
  const rawLockFile = pickRaw('lockFile')
  const lockFile =
    typeof rawLockFile === 'string' && /^[a-zA-Z0-9._/-]{1,120}$/.test(rawLockFile.trim())
      ? rawLockFile.trim()
      : null
  const rawStartedAt = pickRaw('startedAt')
  const startedAt =
    typeof rawStartedAt === 'string' && /^\d{4}-\d{2}-\d{2}T[\d:.+-Z]+$/.test(rawStartedAt.trim())
      ? rawStartedAt.trim()
      : null
  const rawIdempotentAction = pickRaw('idempotentAction')
  const idempotentAction = typeof rawIdempotentAction === 'boolean' ? rawIdempotentAction : null

  const sanitizeFieldNameList = (rawVal: unknown, maxItems: number): string[] | null => {
    if (!Array.isArray(rawVal)) return null
    const out: string[] = []
    for (const item of rawVal) {
      if (out.length >= maxItems) break
      if (typeof item !== 'string') continue
      const clean = item.trim()
      if (!clean || clean.length > 64 || !/^[a-zA-Z0-9_.\-\u4e00-\u9fa5]+$/.test(clean)) continue
      if (!out.includes(clean)) out.push(clean)
    }
    return out.length > 0 ? out : null
  }

  const fieldName = sanitizeCliShortToken(pickRaw('field'), 64)
  const unsupportedFields = sanitizeFieldNameList(pickRaw('unsupportedFields'), 20)
  const unknownFields = sanitizeFieldNameList(pickRaw('unknownFields'), 20)
  const allowedFields = sanitizeFieldNameList(pickRaw('allowedFields'), 40)
  const missingFields = sanitizeFieldNameList(pickRaw('missingFields'), 20)
  const stopCategory = sanitizeCliShortToken(pickRaw('stopCategory'), 48)
  const observedStopHash = sanitizeCliShortToken(pickRaw('observedStopHash'), 96)
  const previousStopHash = sanitizeCliShortToken(pickRaw('previousStopHash'), 96)
  const stopEscalated = typeof pickRaw('stopEscalated') === 'boolean' ? (pickRaw('stopEscalated') as boolean) : null
  const eventId = sanitizeCliShortToken(pickRaw('eventId'), 96)
  const diagnosticsUnavailable =
    typeof pickRaw('diagnosticsUnavailable') === 'boolean'
      ? (pickRaw('diagnosticsUnavailable') as boolean)
      : null
  const rawDiagErr = pickRaw('diagnosticsError')
  const diagnosticsError = (() => {
    if (!rawDiagErr || typeof rawDiagErr !== 'object' || Array.isArray(rawDiagErr)) return null
    const rec = rawDiagErr as Record<string, unknown>
    const dCode = sanitizeCliShortToken(rec.code, 64)
    const dMsg =
      typeof rec.message === 'string' && rec.message.trim()
        ? redactSecrets(rec.message.trim()).slice(0, 240)
        : null
    if (!dCode && !dMsg) return null
    return {
      ...(dCode ? { code: dCode } : {}),
      ...(dMsg ? { message: dMsg } : {})
    }
  })()
  const taskId = sanitizeCliShortToken(pickRaw('taskId'), 128)
  const exportState = sanitizeCliShortToken(pickRaw('exportState'), 48)
  const accepted = typeof pickRaw('accepted') === 'boolean' ? (pickRaw('accepted') as boolean) : null
  const attempts = sanitizeCliNonNegativeInt(pickRaw('attempts'))
  const lastState = sanitizeCliShortToken(pickRaw('lastState'), 48)
  const rawCollision = pickRaw('collisionWarning')
  const collisionWarning = (() => {
    if (typeof rawCollision === 'string' && rawCollision.trim()) {
      const codeTok = sanitizeCliShortToken(rawCollision, 64)
      return codeTok ? { code: codeTok } : null
    }
    if (!rawCollision || typeof rawCollision !== 'object' || Array.isArray(rawCollision)) return null
    const rec = rawCollision as Record<string, unknown>
    const cwCode = sanitizeCliShortToken(rec.code, 64)
    const cwCount = sanitizeCliNonNegativeInt(rec.count24h ?? rec.kicks401In24h)
    const cwWindow = sanitizeCliNonNegativeInt(rec.windowHours)
    const cwMsg =
      typeof rec.message === 'string' && rec.message.trim()
        ? redactSecrets(rec.message.trim()).slice(0, 240)
        : null
    if (!cwCode && cwCount === null && cwWindow === null && !cwMsg) return null
    return {
      ...(cwCode ? { code: cwCode } : {}),
      ...(cwCount !== null ? { count24h: cwCount } : {}),
      ...(cwWindow !== null ? { windowHours: cwWindow } : {}),
      ...(cwMsg ? { message: cwMsg } : {})
    }
  })()

  const lockDetails: CliLockDetails = {}
  if (lockFile !== null) lockDetails.lockFile = lockFile
  if (operation !== null) lockDetails.operation = operation
  if (requestId !== null) lockDetails.requestId = requestId
  if (pid !== null) lockDetails.pid = pid
  if (pidAlive !== null) lockDetails.pidAlive = pidAlive
  if (startedAt !== null) lockDetails.startedAt = startedAt
  if (hasSubmission !== null) lockDetails.hasSubmission = hasSubmission
  if (receiptOutcome !== null) lockDetails.receiptOutcome = receiptOutcome
  if (idempotentAction !== null) lockDetails.idempotentAction = idempotentAction
  const hasLockDetails = Object.keys(lockDetails).length > 0

  const errorMeta: CliErrorMeta = {}
  if (endpoint !== null) errorMeta.endpoint = endpoint
  if (httpStatus !== null) errorMeta.httpStatus = httpStatus
  if (flag !== null) errorMeta.flag = flag
  if (businessCode !== null) errorMeta.businessCode = businessCode
  if (businessMessage !== null) errorMeta.businessMessage = businessMessage
  if (businessMsgSnippet !== null) errorMeta.businessMsgSnippet = businessMsgSnippet
  if (hasSecInterceptHeader !== null) errorMeta.hasSecInterceptHeader = hasSecInterceptHeader
  if (setCookieNames && setCookieNames.length > 0) errorMeta.setCookieNames = setCookieNames
  if (cooldownUntil !== null) errorMeta.cooldownUntil = cooldownUntil
  if (reason !== null) errorMeta.reason = reason
  if (windowName !== null) errorMeta.window = windowName
  if (limit !== null) errorMeta.limit = limit
  if (observed !== null) errorMeta.observed = observed
  if (retryAfterMs !== null) errorMeta.retryAfterMs = retryAfterMs
  if (isSafetyCooldown !== null) errorMeta.isSafetyCooldown = isSafetyCooldown
  if (postClearCooldownMs !== null) errorMeta.postClearCooldownMs = postClearCooldownMs
  if (postClearCooldownUntil !== null) errorMeta.postClearCooldownUntil = postClearCooldownUntil
  if (scope !== null) errorMeta.scope = scope
  if (status !== null) errorMeta.status = status
  if (retryPolicy !== null) errorMeta.retryPolicy = retryPolicy
  if (transportCategory !== null) errorMeta.transportCategory = transportCategory
  if (causeCode !== null) errorMeta.causeCode = causeCode
  if (errorName !== null) errorMeta.errorName = errorName
  if (elapsedMs !== null) errorMeta.elapsedMs = elapsedMs
  if (timeoutMs !== null) errorMeta.timeoutMs = timeoutMs
  if (stage !== null) errorMeta.stage = stage
  if (syscall !== null) errorMeta.syscall = syscall
  if (operation !== null) errorMeta.operation = operation
  if (requestId !== null) errorMeta.requestId = requestId
  if (originalRequestId !== null) errorMeta.originalRequestId = originalRequestId
  if (skipCandidate !== null) errorMeta.skipCandidate = skipCandidate
  if (doNotResend !== null) errorMeta.doNotResend = doNotResend
  if (accountBlocked !== null) errorMeta.accountBlocked = accountBlocked
  if (pidAlive !== null) errorMeta.pidAlive = pidAlive
  if (hasSubmission !== null) errorMeta.hasSubmission = hasSubmission
  if (receiptOutcome !== null) errorMeta.receiptOutcome = receiptOutcome
  if (fieldName !== null) {
    errorMeta.field = fieldName
  }
  if (unsupportedFields && unsupportedFields.length > 0) {
    errorMeta.unsupportedFields = unsupportedFields
  }
  if (unknownFields && unknownFields.length > 0) {
    errorMeta.unknownFields = unknownFields
  }
  if (allowedFields && allowedFields.length > 0) {
    errorMeta.allowedFields = allowedFields
  }
  if (missingFields && missingFields.length > 0) {
    errorMeta.missingFields = missingFields
  }
  if (collisionWarning) {
    errorMeta.collisionWarning = collisionWarning
  }
  if (stopCategory !== null) {
    errorMeta.stopCategory = stopCategory
  }
  if (observedStopHash !== null) errorMeta.observedStopHash = observedStopHash
  if (previousStopHash !== null) errorMeta.previousStopHash = previousStopHash
  if (stopEscalated !== null) errorMeta.stopEscalated = stopEscalated
  if (eventId !== null) errorMeta.eventId = eventId
  if (diagnosticsUnavailable !== null) errorMeta.diagnosticsUnavailable = diagnosticsUnavailable
  if (diagnosticsError) errorMeta.diagnosticsError = diagnosticsError
  if (taskId !== null) errorMeta.taskId = taskId
  if (exportState !== null) errorMeta.exportState = exportState
  if (accepted !== null) errorMeta.accepted = accepted
  if (attempts !== null) errorMeta.attempts = attempts
  if (lastState !== null) errorMeta.lastState = lastState

  return {
    code,
    message,
    ...(details !== undefined ? { details } : {}),
    ...(Object.keys(errorMeta).length > 0 ? { errorMeta } : {}),
    ...(hasLockDetails ? { lockDetails } : {})
  }
}

const PAGINATED_PARTIAL_OK_SUBCOMMANDS = new Set([
  'conversations',
  'recommend',
  'search',
  'jobs',
  'inbox',
  'history'
])

export interface SingleResumeValidityResult {
  valid: boolean
  isPreview: boolean
  hasPlainText: boolean
  hasStructuredContent: boolean
  formattedText: string | null
  reason?: string
}

/**
 * Shared single-entity resume validity evaluator (P0-10):
 * - Rejects `null`, `{}`, whitespace-only strings, missing resume fields, `ok === false`,
 *   `decryptError`, and identity-only stubs (`{ uid, name }`).
 * - Recognizes substantive structured experience/education/project/summary records and formats
 *   them into readable text so even if archiving fails, valid structured resumes are never falsely
 *   reported as empty.
 * - Preview exemption applies ONLY to Liepin/51job explicit preview payloads (NEVER BOSS/Zhilian).
 */
export function inspectSingleResumePayloadValidity(
  platform: PlatformId | string,
  rawData: unknown,
  options: { execute?: boolean } = {}
): SingleResumeValidityResult {
  if (!rawData || typeof rawData !== 'object' || Array.isArray(rawData)) {
    return {
      valid: false,
      isPreview: false,
      hasPlainText: false,
      hasStructuredContent: false,
      formattedText: null,
      reason: 'RESUME_BODY_EMPTY'
    }
  }
  const data = rawData as Record<string, unknown>
  if (data.ok === false) {
    return {
      valid: false,
      isPreview: false,
      hasPlainText: false,
      hasStructuredContent: false,
      formattedText: null,
      reason: String(data.errorCode || 'RESUME_READ_INCOMPLETE')
    }
  }
  if (data.decryptError) {
    return {
      valid: false,
      isPreview: false,
      hasPlainText: false,
      hasStructuredContent: false,
      formattedText: null,
      reason: 'RESUME_DECRYPT_FAILED'
    }
  }

  const supportsPreview = platform === 'liepin' || platform === '51job'
  const isPreview = Boolean(
    supportsPreview &&
      (options.execute === false ||
        data.mode === 'preview' ||
        data.preview === true ||
        (data.preview && typeof data.preview === 'object'))
  )

  const asRec = (v: unknown): Record<string, unknown> | null =>
    v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null
  const nonEmptyStr = (v: unknown): string | null =>
    typeof v === 'string' && v.trim().length > 0 ? v.trim() : null

  const respData = asRec(asRec(data.response)?.data)
  const completeness = asRec(data.completeness)
  const resumeObj = asRec(data.resume) ?? asRec(respData?.resume)
  const detailObj =
    asRec(asRec(data.detail)?.resumeDetailVo) ??
    asRec(data.resumeDetailVo) ??
    asRec(data.detail) ??
    asRec(asRec(respData?.detail)?.resumeDetailVo) ??
    asRec(respData?.resumeDetailVo) ??
    asRec(respData?.detail)

  const plainCandidates = [
    completeness?.text,
    data.onlineResumeText,
    data.resumeText,
    data.fullText,
    data.text,
    resumeObj?.onlineResumeText,
    resumeObj?.text,
    resumeObj?.resumeText,
    resumeObj?.fullText,
    detailObj?.onlineResumeText,
    detailObj?.text,
    detailObj?.resumeText,
    respData?.onlineResumeText,
    respData?.resumeText,
    respData?.fullText,
    respData?.text
  ]
  const plainText = plainCandidates.map(nonEmptyStr).find((s): s is string => Boolean(s)) ?? null
  if (plainText) {
    return {
      valid: true,
      isPreview: false,
      hasPlainText: true,
      hasStructuredContent: false,
      formattedText: plainText
    }
  }

  const gbiForContainers = asRec(resumeObj?.geekBaseInfo) ?? asRec(data.geekBaseInfo)
  const baseInfoForContainers = asRec(resumeObj?.baseInfo) ?? asRec(data.baseInfo)
  const containers = [
    data,
    respData,
    resumeObj,
    detailObj,
    gbiForContainers,
    baseInfoForContainers
  ].filter((c): c is Record<string, unknown> => Boolean(c))
  const sections: string[] = []
  const pickArray = (keys: readonly string[]): unknown[] => {
    for (const container of containers) {
      for (const k of keys) {
        const val = container[k]
        if (Array.isArray(val) && val.length > 0) return val
      }
    }
    return []
  }
  const formatObjLine = (obj: Record<string, unknown>, keys: readonly string[]): string => {
    const parts: string[] = []
    for (const k of keys) {
      const s = nonEmptyStr(obj[k])
      if (s) parts.push(s)
    }
    return parts.join(' | ')
  }

  const RESUME_IDENTITY_ONLY_KEYS = new Set([
    'id',
    'uid',
    'geekId',
    'securityId',
    'encryptGeekId',
    'encryptJobId',
    'jobId',
    'index',
    'sort',
    'type',
    'code',
    'status',
    'avatar',
    'tinyAvatar'
  ])
  const extractGenericSubstantiveLine = (obj: Record<string, unknown>): string => {
    const parts: string[] = []
    for (const [k, v] of Object.entries(obj)) {
      if (RESUME_IDENTITY_ONLY_KEYS.has(k)) continue
      if (typeof v === 'string' && v.trim()) {
        parts.push(v.trim())
      } else if (Array.isArray(v)) {
        const nested = v
          .map((x) => (typeof x === 'string' ? x.trim() : ''))
          .filter(Boolean)
          .join(' / ')
        if (nested) parts.push(nested)
      }
    }
    return parts.join(' | ')
  }

  const works = pickArray([
    'workExperiences',
    'works',
    'workExpList',
    'geekWorks',
    'geekWorkExpList',
    'workExperienceList',
    'workHistory'
  ])
  const workLines: string[] = []
  for (const w of works) {
    if (typeof w === 'string' && w.trim()) {
      workLines.push(w.trim())
      continue
    }
    const rec = asRec(w)
    if (!rec) continue
    // B03: Align 1:1 with upstream `operations.mjs` — extract `workContent` plus all standard
    // structured work keys, falling back to any non-identity substantive string fields.
    const line =
      formatObjLine(rec, [
        'timeRange',
        'startDate',
        'endDate',
        'company',
        'companyName',
        'orgName',
        'position',
        'positionName',
        'jobTitle',
        'title',
        'role',
        'workContent',
        'workDescription',
        'description',
        'duty',
        'responsibility',
        'content',
        'summary'
      ]) || extractGenericSubstantiveLine(rec)
    if (line) workLines.push(line)
  }
  if (workLines.length > 0) {
    sections.push(`【工作经历】\n${workLines.join('\n')}`)
  }

  const edus = pickArray([
    'educationExperiences',
    'eduExperiences',
    'educations',
    'geekEdus',
    'geekEduExpList',
    'eduExpList',
    'educationExpList',
    'educationList'
  ])
  const eduLines: string[] = []
  for (const e of edus) {
    if (typeof e === 'string' && e.trim()) {
      eduLines.push(e.trim())
      continue
    }
    const rec = asRec(e)
    if (!rec) continue
    const line =
      formatObjLine(rec, [
        'timeRange',
        'startDate',
        'endDate',
        'school',
        'schoolName',
        'university',
        'major',
        'majorName',
        'degree',
        'degreeName',
        'educationLabel',
        'edu'
      ]) || extractGenericSubstantiveLine(rec)
    if (line) eduLines.push(line)
  }
  if (eduLines.length > 0) {
    sections.push(`【教育背景】\n${eduLines.join('\n')}`)
  }

  const projects = pickArray([
    'projectExperiences',
    'projectExperienceList',
    'projects',
    'geekProjExpList',
    'projExpList',
    'projectExpList',
    'projectList'
  ])
  const projLines: string[] = []
  for (const p of projects) {
    if (typeof p === 'string' && p.trim()) {
      projLines.push(p.trim())
      continue
    }
    const rec = asRec(p)
    if (!rec) continue
    const line =
      formatObjLine(rec, [
        'timeRange',
        'name',
        'projectName',
        'role',
        'description',
        'projectDesc',
        'projectContent',
        'performance',
        'content'
      ]) || extractGenericSubstantiveLine(rec)
    if (line) projLines.push(line)
  }
  if (projLines.length > 0) {
    sections.push(`【项目经历】\n${projLines.join('\n')}`)
  }

  const skillsAndOther = pickArray([
    'geekSkillList',
    'skillList',
    'skills',
    'certList',
    'awardList',
    'geekExpectList',
    'expectList',
    'paperList',
    'publications'
  ])
  const skillLines: string[] = []
  for (const s of skillsAndOther) {
    if (typeof s === 'string' && s.trim()) {
      skillLines.push(s.trim())
      continue
    }
    const rec = asRec(s)
    if (!rec) continue
    const line = extractGenericSubstantiveLine(rec)
    if (line) skillLines.push(line)
  }
  if (skillLines.length > 0) {
    sections.push(`【技能与资质】\n${skillLines.join('\n')}`)
  }

  const summaryParts: string[] = []
  for (const container of containers) {
    for (const k of [
      'onlineResumeText',
      'userDescription',
      'selfEvaluation',
      'selfDesc',
      'advantage',
      'personalAdvantage',
      'summary',
      'resumeText',
      'content',
      'text',
      'profile',
      'highlights',
      'workContent',
      'workDescription',
      'responsibility',
      'projectContent',
      'projectDescription',
      'skillsText'
    ]) {
      const s = nonEmptyStr(container[k])
      if (s && !summaryParts.includes(s)) summaryParts.push(s)
    }
  }
  if (summaryParts.length > 0) {
    sections.push(`【自我评价/摘要】\n${summaryParts.join('\n')}`)
  }

  if (sections.length > 0) {
    return {
      valid: true,
      isPreview: false,
      hasPlainText: false,
      hasStructuredContent: true,
      formattedText: sections.join('\n\n')
    }
  }

  if (isPreview) {
    return {
      valid: false,
      isPreview: true,
      hasPlainText: false,
      hasStructuredContent: false,
      formattedText: null,
      reason: 'RESUME_PREVIEW_ONLY'
    }
  }

  return {
    valid: false,
    isPreview: false,
    hasPlainText: false,
    hasStructuredContent: false,
    formattedText: null,
    reason: 'RESUME_BODY_EMPTY'
  }
}

export function classifyLiepinSignal(
  combinedText: string,
  exitCode: number,
  payload: Record<string, unknown> | null = null,
  platform?: PlatformId,
  subcommand?: string
): LiepinSignalClassification {
  const {
    code: payloadCode,
    message: payloadMessage,
    errorMeta,
    lockDetails
  } = extractErrorFields(payload)
  const inspectText = [combinedText, payloadCode ?? '', payloadMessage ?? ''].join('\n')
  const resolvedPlatform: PlatformId =
    platform ??
    (/\bBOSS_/i.test(inspectText) || /recruit-boss/i.test(inspectText)
      ? 'boss'
      : /\bZHILIAN_/i.test(inspectText) || /recruit-zhilian/i.test(inspectText)
        ? 'zhilian'
        : /\b(?:FIFTYONEJOB|51JOB)_/i.test(inspectText) || /recruit-51job/i.test(inspectText)
          ? '51job'
          : 'liepin')
  const platLabel =
    resolvedPlatform === 'boss'
      ? 'BOSS直聘'
      : resolvedPlatform === 'zhilian'
        ? '智联招聘'
        : resolvedPlatform === '51job'
          ? '前程无忧'
          : '猎聘'
  const platCodePrefix =
    resolvedPlatform === 'boss'
      ? 'BOSS'
      : resolvedPlatform === 'zhilian'
        ? 'ZHILIAN'
        : resolvedPlatform === '51job'
          ? 'FIFTYONEJOB'
          : 'LIEPIN'
  const upperPayloadCode = (payloadCode ?? '').trim().toUpperCase()
  const normSubcommand = (subcommand ?? '').trim().toLowerCase().split(/\s+/)[0] || ''
  const isSingleResumeSubcommand = normSubcommand === 'resume'
  const payloadDataObj =
    payload?.data && typeof payload.data === 'object' && !Array.isArray(payload.data)
      ? (payload.data as Record<string, unknown>)
      : null

  // Item #764 P1-1 #1: When CLI exited 0 with explicit structured `ok: true` and ZERO error fields,
  // NEVER scan candidate resume body / conversation prose in raw stdout with RISK_PATTERNS or AUTH_LOST_PATTERNS!
  // (Prevents a 10,389-char BOSS resume containing words like "验证码"/"安全验证"/"风控拦截" from triggering
  // a false `LIEPIN_RISK_BLOCKED` 8-hour outage!)
  const isCleanStructuredSuccess =
    exitCode === 0 &&
    payload?.ok === true &&
    !upperPayloadCode &&
    !payload?.error &&
    payloadDataObj?.ok !== false
  if (isCleanStructuredSuccess) {
    if (isSingleResumeSubcommand) {
      const resumeCheck = payloadDataObj
        ? inspectSingleResumePayloadValidity(resolvedPlatform, payloadDataObj)
        : null
      if (!payloadDataObj || (!resumeCheck?.valid && !resumeCheck?.isPreview)) {
        const resolvedResumeErrCode = resumeCheck?.reason || 'RESUME_BODY_EMPTY'
        return {
          exitCode: 2,
          category: 'business_error',
          kind: 'business_error',
          isRiskBlocked: false,
          isAuthLost: false,
          retryable: false,
          code: resolvedResumeErrCode,
          chineseReason:
            '在线简历正文读取不完整或为空（未获取有效简历字段），已阻止按成功归档，请核对候选人凭证或刷新列表后重试。',
          remediation:
            '请勿基于空正文继续研判或沉淀经验记忆；请核对候选人最新 uid / securityId / resumeNumber 或重新翻页刷新上下文后重试读取。'
        }
      }
    }
    return {
      exitCode: 0,
      category: 'success',
      kind: 'none',
      isRiskBlocked: false,
      isAuthLost: false,
      code: 'OK',
      chineseReason: '操作成功'
    }
  }

  // Item #764 P1-1 #3: Zhilian enterprise-entity businessCode=400 ("当前公司无法查看该简历") on resume/detail
  // is a single-candidate permission restriction — NEVER treat as risk, auth loss, or account-wide outage!
  const isZhilianCompanyResumeAccessDenied =
    resolvedPlatform === 'zhilian' &&
    (String(errorMeta?.businessCode ?? '') === '400' ||
      /businessCode["']?\s*[:=]\s*400\b|\bbizCode=400\b/i.test(inspectText)) &&
    (isSingleResumeSubcommand ||
      errorMeta?.endpoint === 'resume/detail' ||
      /resume\/detail/i.test(inspectText)) &&
    /当前公司无法查看|无法查看该简历|暂无权限查看|无权查看该简历|简历已隐藏|简历已删除|简历不存在/i.test(
      inspectText
    )
  if (isZhilianCompanyResumeAccessDenied) {
    return {
      exitCode: exitCode === 0 ? 1 : exitCode,
      category: 'business_error',
      kind: 'business_error',
      isRiskBlocked: false,
      isAuthLost: false,
      retryable: false,
      code: 'ZHILIAN_RESUME_COMPANY_ACCESS_DENIED',
      chineseReason:
        '当前企业主体无权查看该候选人简历（businessCode=400，属单人权限限制，非风控/非系统异常，严禁触发整号熔断），请直接跳过该候选人继续评估下一位。',
      remediation:
        '直接跳过该候选人继续下一位即可，无需重试该简历，也无需暂停账号或中断本轮。'
    }
  }

  const normScope = (errorMeta?.scope ?? '').trim().toLowerCase()
  const fallbackCandidateLimitCode =
    !upperPayloadCode && !/\bACCOUNT_ON_HOLD\b/i.test(inspectText)
      ? ([...CANDIDATE_BUSINESS_LIMIT_CODES].find((code) =>
          new RegExp(`\\b${code}\\b`).test(inspectText)
        ) ?? '')
      : ''
  const resolvedCandidateLimitCode = CANDIDATE_BUSINESS_LIMIT_CODES.has(upperPayloadCode)
    ? upperPayloadCode
    : fallbackCandidateLimitCode
  const isCandidateBusinessLimit =
    Boolean(resolvedCandidateLimitCode) ||
    normScope === 'candidate_session' ||
    normScope === 'candidate_item' ||
    normScope === 'job_item'
  const isExplicitBusinessFailure = /_BUSINESS_FAILURE$/i.test(upperPayloadCode)

  const isCandidatePriorUnknownSkip =
    CANDIDATE_PRIOR_ACTION_SKIP_CODES.has(upperPayloadCode) ||
    (errorMeta?.skipCandidate === true && errorMeta?.accountBlocked === false)

  if (
    exitCode !== 4 &&
    (isCandidatePriorUnknownSkip || NON_BLOCKING_DOCTOR_WARNING_CODES.has(upperPayloadCode))
  ) {
    const resolvedSkipCode = upperPayloadCode || 'CANDIDATE_PRIOR_ACTION_UNKNOWN_SKIP'
    const origReqId = errorMeta?.originalRequestId ?? errorMeta?.requestId ?? null
    const reqTag = origReqId ? `（originalRequestId=${origReqId}）` : ''
    return {
      exitCode: exitCode === 0 ? 0 : exitCode,
      category: 'business_error',
      kind: 'business_error',
      isRiskBlocked: false,
      isAuthLost: false,
      retryable: false,
      code: resolvedSkipCode,
      chineseReason:
        payloadMessage?.trim() ||
        `该候选人在当前${platLabel}账号存在历史结果不明写入记录${reqTag}，已按单候选人粒度跳过（严禁重发，不影响本账号后续任务）。`,
      remediation:
        '请直接跳过该候选人继续处理下一位候选人，严禁向该候选人重发，无需暂停当前账号或中断整轮任务。'
    }
  }

  if (
    exitCode === 4 ||
    /WRITE_UNKNOWN|UNKNOWN_STATE|LIEPIN_SSO_(?:HANDOFF_)?UNKNOWN/i.test(payloadCode ?? '')
  ) {
    return {
      exitCode: 4,
      category: 'unknown_write_state',
      kind: 'unknown_write_state',
      isRiskBlocked: false,
      isAuthLost: false,
      code: payloadCode || 'UNKNOWN_WRITE_STATE',
      chineseReason:
        '该候选人本次写入结果不明（原请求 ID 已留底防重发），请直接跳过该候选人继续处理下一位，不影响本账号后续任务。',
      ...(lockDetails ? { lockDetails } : {})
    }
  }

  // Item #290 + Item #332 + Item #404: Classify protective anti-ban cooldown & outbound reserve codes cleanly BEFORE workspace/risk patterns.
  // Never misclassify OUTBOUND_RESERVE_BUDGET_REACHED / *_SAFETY_BUDGET_REACHED / *_TRANSPORT_COOLDOWN / *_ERROR_CIRCUIT_OPEN (or isSafetyCooldown: true) as risk_blocked or workspace_or_config!
  const matchedProtectiveCooldownCode = isProtectiveCooldownCode(upperPayloadCode, errorMeta)
    ? upperPayloadCode || `${platCodePrefix}_SAFETY_BUDGET_REACHED`
    : (/\b((?:[A-Z0-9]+_)?OUTBOUND_RESERVE_BUDGET_REACHED|[A-Z0-9]+_(?:SAFETY_BUDGET_REACHED|TRANSPORT_COOLDOWN|ERROR_CIRCUIT_OPEN))\b/i
        .exec(inspectText)?.[1]
        ?.toUpperCase() ?? '')
  if (matchedProtectiveCooldownCode) {
    const cooldownUntilLabel = errorMeta?.cooldownUntil?.trim() || ''
    const isOutboundReserve = /OUTBOUND_RESERVE_BUDGET_REACHED$/i.test(matchedProtectiveCooldownCode)
    const isReadOnlyResumeReserve = isOutboundReserve && isSingleResumeSubcommand
    const isBudget = /_SAFETY_BUDGET_REACHED$/i.test(matchedProtectiveCooldownCode)
    const isCircuit = /_ERROR_CIRCUIT_OPEN$/i.test(matchedProtectiveCooldownCode)
    const quotaTag =
      errorMeta?.observed !== undefined &&
      errorMeta?.observed !== null &&
      errorMeta?.limit !== undefined &&
      errorMeta?.limit !== null
        ? `（${errorMeta.window ? `${errorMeta.window} ` : ''}${errorMeta.observed}/${errorMeta.limit}）`
        : ''
    const baseChinese = isReadOnlyResumeReserve
      ? `上游 CLI 10 分钟外发预留水位线暂时拦截了只读拉取简历${quotaTag}${cooldownUntilLabel ? `（预计 ${cooldownUntilLabel} 窗口释放）` : ''}（非风控、非日上限，请勿因此提前结束本轮）。`
      : isOutboundReserve
        ? `已达外发防封预留水位线${quotaTag}${cooldownUntilLabel ? `，暂停新寻源/打招呼至 ${cooldownUntilLabel}` : '，已暂停本窗口新寻源/打招呼'}，剩余额度专属预留给收件箱与附件简历下载（非风控，本轮可正常收尾）。`
        : isBudget
          ? `已触发防封安全限流保护${quotaTag}${cooldownUntilLabel ? `，自动暂停至 ${cooldownUntilLabel}` : '，已自动暂停本窗口访问'}（保护账号安全，非封号，到期自动恢复）。`
          : isCircuit
            ? `已触发连续错误保护熔断${quotaTag}${cooldownUntilLabel ? `，自动暂停至 ${cooldownUntilLabel}` : '，已自动进入冷却期'}（防止连续报错风暴触发风控，到期自动恢复）。`
            : `已触发连续超时冷静保护${quotaTag}${cooldownUntilLabel ? `，自动暂停至 ${cooldownUntilLabel}` : '，已自动进入冷静期'}（防止网络抖动或高频脉冲撞墙，到期自动恢复）。`
    return {
      exitCode: exitCode === 0 ? 1 : exitCode,
      category: 'business_error',
      kind: 'business_error',
      isRiskBlocked: false,
      isAuthLost: false,
      retryable: isReadOnlyResumeReserve,
      code: matchedProtectiveCooldownCode,
      chineseReason: baseChinese,
      remediation: isReadOnlyResumeReserve
        ? '只读读简历不消耗外发触达名额；如本地人才库已归档可自动回退使用，否则可先处理其他候选人或待短窗口释放后继续读取，切勿误判风控或早退。'
        : isOutboundReserve
          ? '当前为收件预留保护（非风控），收件箱/聊天历史/附件下载仍可正常执行；新打招呼与寻源待窗口恢复后继续。'
          : cooldownUntilLabel
            ? `当前为防封主动限流/冷静保护，无需人工解封；请等待至 ${cooldownUntilLabel} 后再继续。`
            : '当前为防封主动限流/冷静保护，无需人工解封；请等待冷静期结束后自动恢复。'
    }
  }

  if (
    upperPayloadCode === 'MULTI_DEVICE_COLLISION_SUSPECTED' ||
    /\bMULTI_DEVICE_COLLISION_SUSPECTED\b/i.test(inspectText)
  ) {
    return {
      exitCode: exitCode === 0 ? 1 : exitCode,
      category: 'workspace_or_config',
      kind: 'workspace_or_config',
      isRiskBlocked: false,
      isAuthLost: false,
      retryable: false,
      code: 'MULTI_DEVICE_COLLISION_SUSPECTED',
      chineseReason:
        '近 24 小时内检测到多次 401 强制踢线，疑似存在多设备/多端同时登录同一智联账号碰撞，极易触发账号异常风控。',
      remediation:
        '请立即排查是否在其他电脑、手机或旧自动化脚本登录了同一智联账号，保持一机一号专用并稳定后再恢复自动寻聘。'
    }
  }

  // Strictly classify workspace/config/environment blockers BEFORE risk/auth checks.
  // Never misreport WORKSPACE_NOT_INITIALIZED / ACCOUNT_BINDING_REQUIRED / ACCOUNT_ON_HOLD / WRITE_LOCK_PRESENT / ACCOUNT_ACTION_UNRESOLVED as 403/risk control!
  // Skip workspace/config regex matching when payload explicitly carries a per-candidate/per-session business limit code/scope.
  if (!isCandidateBusinessLimit) {
    for (const wsPattern of WORKSPACE_OR_CONFIG_PATTERNS) {
      if (wsPattern.regex.test(payloadCode ?? '') || wsPattern.regex.test(inspectText)) {
        const isLockPattern =
          wsPattern.code === 'WRITE_LOCK_PRESENT' ||
          wsPattern.code === 'ACCOUNT_ACTION_UNRESOLVED'
        const lockTelemetryParts: string[] = []
        if (isLockPattern && lockDetails) {
          if (lockDetails.operation) lockTelemetryParts.push(`operation=${lockDetails.operation}`)
          if (lockDetails.requestId) lockTelemetryParts.push(`requestId=${lockDetails.requestId}`)
          if (typeof lockDetails.pidAlive === 'boolean') {
            lockTelemetryParts.push(`pidAlive=${lockDetails.pidAlive}`)
          }
          if (typeof lockDetails.hasSubmission === 'boolean') {
            lockTelemetryParts.push(`hasSubmission=${lockDetails.hasSubmission}`)
          }
        }
        const baseReason = (payloadMessage?.trim() || wsPattern.fallbackMessage).replace(
          /猎聘/g,
          platLabel
        )
        const chineseReason =
          lockTelemetryParts.length > 0 && !baseReason.includes('requestId=')
            ? `${baseReason}（${lockTelemetryParts.join('，')}）`
            : baseReason
        return {
          exitCode: exitCode === 0 ? 3 : exitCode,
          category: 'workspace_or_config',
          kind: 'workspace_or_config',
          isRiskBlocked: false,
          isAuthLost: false,
          code: payloadCode || wsPattern.code,
          chineseReason,
          remediation: wsPattern.remediation.replace(/猎聘/g, platLabel),
          ...(lockDetails ? { lockDetails } : {})
        }
      }
    }
  }

  // Real risk/rate-limit/403/429/captcha/platform-stopped/platform-paused signals
  const matchedRisk = RISK_PATTERNS.some((re) => re.test(inspectText))
  if (matchedRisk) {
    const explicitPlatformPauseMatch =
      /\b(ZHILIAN_PLATFORM_PAUSED|BOSS_PLATFORM_PAUSED|BOSS_ACCOUNT_RISK_PAUSED|PLATFORM_STOPPED)\b/i.exec(
        inspectText
      )
    const explicitRiskCodeMatch =
      /\b(ZHILIAN_RISK_BLOCKED|ZHILIAN_RATE_LIMITED|BOSS_RISK_CONFIRMATION_REQUIRED|BOSS_RATE_LIMITED|FIFTYONEJOB_RISK_BLOCKED|LIEPIN_RISK_BLOCKED|LIEPIN_REJECTED|LIEPIN_RATE_LIMITED(?:_429)?)\b/i.exec(
        inspectText
      )
    const explicitRiskCodeRaw = explicitRiskCodeMatch?.[1]?.toUpperCase() ?? null
    // Item #764 P1-1 #1: Non-Liepin platforms (BOSS/Zhilian/51job) MUST NEVER emit LIEPIN_* fallback codes!
    const safeExplicitRiskCode =
      explicitRiskCodeRaw &&
      (resolvedPlatform === 'liepin' || !explicitRiskCodeRaw.startsWith('LIEPIN_'))
        ? explicitRiskCodeRaw
        : null
    const safePayloadRiskCode =
      payloadCode && (resolvedPlatform === 'liepin' || !payloadCode.toUpperCase().startsWith('LIEPIN_'))
        ? payloadCode
        : null
    const platformDefaultRiskCode =
      resolvedPlatform === 'boss'
        ? 'BOSS_RISK_CONFIRMATION_REQUIRED'
        : `${platCodePrefix}_RISK_BLOCKED`
    const platformDefaultRateLimitCode =
      resolvedPlatform === 'liepin'
        ? 'LIEPIN_RATE_LIMITED_429'
        : `${platCodePrefix}_RATE_LIMITED`
    const platformDefaultForbiddenCode = `${platCodePrefix}_FORBIDDEN_403`
    const isPlatformStopped = Boolean(explicitPlatformPauseMatch)
    const isLiepinRejected =
      resolvedPlatform === 'liepin' &&
      (upperPayloadCode === 'LIEPIN_REJECTED' || /\bLIEPIN_REJECTED\b/i.test(inspectText))
    const is429 = /\b429\b|RATE_LIMIT|频率|频繁/i.test(inspectText)
    const is403 = /\b403\b/.test(inspectText)
    const isSecIntercept =
      errorMeta?.hasSecInterceptHeader === true ||
      /td-secintercept-redirect|验证码|安全验证|滑块|LIEPIN_RISK_BLOCKED|ZHILIAN_RISK_BLOCKED|FIFTYONEJOB_RISK_BLOCKED|BOSS_RISK_CONFIRMATION_REQUIRED|RISK_BLOCKED/i.test(
        inspectText
      )
    const code = explicitPlatformPauseMatch
      ? explicitPlatformPauseMatch[1].toUpperCase()
      : safeExplicitRiskCode
        ? safeExplicitRiskCode
        : isSecIntercept
          ? safePayloadRiskCode || platformDefaultRiskCode
          : is429
            ? safePayloadRiskCode || platformDefaultRateLimitCode
            : is403
              ? safePayloadRiskCode || platformDefaultForbiddenCode
              : safePayloadRiskCode || platformDefaultRiskCode
    const diagParts: string[] = []
    if (errorMeta?.httpStatus !== undefined && errorMeta.httpStatus !== null) {
      diagParts.push(`HTTP=${errorMeta.httpStatus}`)
    }
    if (errorMeta?.endpoint) {
      diagParts.push(`endpoint=${errorMeta.endpoint}`)
    }
    if (errorMeta?.businessCode !== undefined && errorMeta.businessCode !== null) {
      diagParts.push(`bizCode=${errorMeta.businessCode}`)
    }
    if (errorMeta?.hasSecInterceptHeader === true) {
      diagParts.push('secIntercept=true')
    }
    const diagSnippet = errorMeta?.businessMsgSnippet ?? errorMeta?.businessMessage
    if (diagSnippet) {
      diagParts.push(`上游摘要=${diagSnippet.length > 120 ? `${diagSnippet.slice(0, 117)}...` : diagSnippet}`)
    }
    const diagSuffix = diagParts.length > 0 ? ` [${diagParts.join(', ')}]` : ''
    const chineseReason = isPlatformStopped
      ? `${payloadMessage?.trim() || `检测到${platLabel}全局平台急停记录（${code}），已暂停 AI 协议工具，请人工核查后解除。`}${diagSuffix}`
      : isLiepinRejected
        ? `检测到猎聘疑似风控/安全拒绝（LIEPIN_REJECTED），已保守暂停 AI 协议工具并解锁官方页；请先在独立浏览器或官方 App 核验账号状态并等待充分冷却，切勿立即重试。${diagSuffix}`
        : isSecIntercept
          ? `检测到${platLabel}风控或安全验证，已自动暂停 AI 协议工具并解锁${platLabel}官方页，请前往${platLabel}工作区完成验证。${diagSuffix}`
          : is429
            ? `${platLabel}触发频率限制（429），已自动暂停 AI 协议工具并解锁${platLabel}官方页，请稍后前往${platLabel}工作区确认状态。${diagSuffix}`
            : `${platLabel}返回访问受限（403/风控），已自动暂停 AI 协议工具并解锁${platLabel}官方页，请前往${platLabel}工作区核查。${diagSuffix}`
    return {
      exitCode: exitCode === 0 ? 3 : exitCode,
      category: 'risk_blocked',
      kind: 'risk_or_auth',
      isRiskBlocked: true,
      isAuthLost: false,
      code,
      chineseReason
    }
  }

  // Paginated reads (e.g. `recruit-boss conversations --limit N`) return exitCode=2 with
  // `status: "partial"` / `RESULT_INCOMPLETE` alongside full valid `data` when more pages remain.
  // Single-entity `resume` reads MUST NEVER be folded into `ok: true` when exitCode=2, `data.ok === false`,
  // `status === "partial"`, or the resume body is empty/incomplete!
  const payloadErrorObj =
    payload?.error && typeof payload.error === 'object' && !Array.isArray(payload.error)
      ? (payload.error as Record<string, unknown>)
      : null
  const payloadErrorDetails =
    payloadErrorObj?.details &&
    typeof payloadErrorObj.details === 'object' &&
    !Array.isArray(payloadErrorObj.details)
      ? (payloadErrorObj.details as Record<string, unknown>)
      : null
  const upstreamErrorCategory =
    typeof payloadErrorDetails?.category === 'string' && payloadErrorDetails.category.trim()
      ? payloadErrorDetails.category.trim().toLowerCase()
      : typeof payloadErrorObj?.category === 'string' && payloadErrorObj.category.trim()
        ? payloadErrorObj.category.trim().toLowerCase()
        : typeof payloadDataObj?.category === 'string' && payloadDataObj.category.trim()
          ? payloadDataObj.category.trim().toLowerCase()
          : ''
  const upstreamAuthFailure = payloadErrorDetails?.authFailure === true
  const upstreamNonAuthFailure =
    payloadErrorDetails?.nonAuthFailure === true ||
    upstreamErrorCategory === 'partial_read_incomplete'
  const isPayloadDataFailed =
    payloadDataObj?.ok === false ||
    payloadCode === 'READ_INCOMPLETE' ||
    payloadCode === 'RESUME_READ_EMPTY' ||
    payloadCode === 'RESUME_READ_INCOMPLETE' ||
    payloadCode === 'BOSS_RESUME_EMPTY' ||
    upstreamErrorCategory === 'resume_read_empty' ||
    upstreamNonAuthFailure
  const resumeValidity =
    isSingleResumeSubcommand && payloadDataObj
      ? inspectSingleResumePayloadValidity(resolvedPlatform, payloadDataObj)
      : null
  const isEmptySingleResume =
    isSingleResumeSubcommand &&
    Boolean(
      (payloadDataObj &&
        (payloadDataObj.ok === false ||
          Boolean(payloadDataObj.decryptError) ||
          (!resumeValidity?.valid && !resumeValidity?.isPreview))) ||
        (exitCode === 0 && payload?.ok === true && !payloadDataObj)
    )
  const hasExplicitAuthPattern = AUTH_LOST_PATTERNS.some((re) => re.test(inspectText))
  const isExplicitUpstreamResumeEmpty =
    payloadCode === 'RESUME_READ_EMPTY' || upstreamErrorCategory === 'resume_read_empty'
  if (
    (isExplicitUpstreamResumeEmpty ||
      (isSingleResumeSubcommand &&
        (isEmptySingleResume ||
          payloadDataObj?.ok === false ||
          (exitCode === 2 &&
            (payload?.status === 'partial' ||
              payloadCode === 'RESULT_INCOMPLETE' ||
              payloadCode === 'READ_INCOMPLETE' ||
              payloadCode === 'RESUME_READ_INCOMPLETE')) ||
          ((payload?.status === 'partial' || payloadCode === 'READ_INCOMPLETE') &&
            payload?.ok !== true)))) &&
    !hasExplicitAuthPattern &&
    !upstreamAuthFailure
  ) {
    const resolvedResumeErrCode =
      payloadCode && payloadCode !== 'RESULT_INCOMPLETE'
        ? payloadCode
        : resumeValidity?.reason || 'RESUME_READ_INCOMPLETE'
    return {
      exitCode: exitCode === 0 ? 2 : exitCode,
      category: 'business_error',
      kind: 'business_error',
      isRiskBlocked: false,
      isAuthLost: false,
      retryable: false,
      code: resolvedResumeErrCode,
      chineseReason:
        payloadMessage?.trim() ||
        '在线简历正文读取不完整或为空（未获取有效简历字段），已阻止按成功归档，请核对候选人凭证或刷新列表后重试。',
      remediation:
        '请勿基于空正文继续研判或沉淀经验记忆；请核对候选人最新 uid / securityId / resumeNumber 或重新翻页刷新上下文后重试读取。'
    }
  }

  const isExplicitReadFailure =
    payloadCode === 'READ_INCOMPLETE' ||
    upstreamErrorCategory === 'partial_read_incomplete' ||
    upstreamNonAuthFailure ||
    isPayloadDataFailed

  const isPartialReadSuccess =
    exitCode === 2 &&
    !isSingleResumeSubcommand &&
    !upstreamAuthFailure &&
    !isExplicitReadFailure &&
    (!normSubcommand || PAGINATED_PARTIAL_OK_SUBCOMMANDS.has(normSubcommand)) &&
    (payload?.status === 'partial' ||
      payloadCode === 'RESULT_INCOMPLETE' ||
      payloadCode === 'INBOX_INCOMPLETE' ||
      upstreamErrorCategory === 'paginated_truncation') &&
    payload?.data !== null &&
    payload?.data !== undefined
  if (isPartialReadSuccess) {
    return {
      exitCode: 2,
      category: 'success',
      kind: 'none',
      isRiskBlocked: false,
      isAuthLost: false,
      code: 'PARTIAL_OK',
      ...(upstreamErrorCategory === 'paginated_truncation'
        ? { partialCategory: 'paginated_truncation' as const }
        : {}),
      chineseReason: '已按上限返回当前页结果（可继续翻页）'
    }
  }

  // P1-02: Separate READ_INCOMPLETE (partial retrieved items followed by a non-auth failure)
  // from AUTH_REQUIRED so interrupted paginated/history reads NEVER pause the account as auth_required,
  // while explicitly flagging non-auth incomplete reads so negative self-heal is blocked!
  const isNonAuthReadIncomplete =
    !hasExplicitAuthPattern &&
    !upstreamAuthFailure &&
    !isSingleResumeSubcommand &&
    (payloadCode === 'READ_INCOMPLETE' ||
      upstreamNonAuthFailure ||
      (exitCode === 2 &&
        (payload?.status === 'partial' || payloadDataObj?.ok === false) &&
        payloadDataObj !== null))
  if (isNonAuthReadIncomplete) {
    return {
      exitCode: exitCode === 0 ? 2 : exitCode,
      category: 'business_error',
      kind: 'business_error',
      isRiskBlocked: false,
      isAuthLost: false,
      retryable: true,
      code: payloadCode || 'READ_INCOMPLETE',
      chineseReason:
        payloadMessage?.trim() ||
        '分页或历史读取中途未完成（已保留部分取回结果，非登录失效，禁止据此执行负向自愈）。',
      remediation: '可按原游标稍后重试翻页；严禁将未完成的历史片段当作完整历史清除待办。'
    }
  }

  // Classify explicit argument/context contract errors BEFORE exitCode=2 auth_required fallback
  // so CLI `INVALID_ARGUMENT` or plugin-side context blocks never misclassify as auth loss or trigger blind retries.
  const isContractArgError =
    payloadCode === 'INVALID_ARGUMENT' ||
    payloadCode === 'ZHILIAN_GREET_CONTEXT_MISSING' ||
    payloadCode === 'ZHILIAN_CONTACT_CONTEXT_MISSING' ||
    /\b(?:INVALID_ARGUMENT|ZHILIAN_GREET_CONTEXT_MISSING|ZHILIAN_CONTACT_CONTEXT_MISSING)\b/.test(
      inspectText
    )
  if (isContractArgError && payload?.ok !== true) {
    const resolvedCode =
      payloadCode ||
      /\b(ZHILIAN_GREET_CONTEXT_MISSING|ZHILIAN_CONTACT_CONTEXT_MISSING|INVALID_ARGUMENT)\b/.exec(
        inspectText
      )?.[1] ||
      'INVALID_ARGUMENT'
    const isZhilianContextMissing =
      resolvedCode === 'ZHILIAN_GREET_CONTEXT_MISSING' ||
      resolvedCode === 'ZHILIAN_CONTACT_CONTEXT_MISSING'
    const fallbackReason = isZhilianContextMissing
      ? '缺少必需的智联候选人上下文，已由插件直接拦截（未启动 CLI）；请勿重复重试，请先刷新寻源或会话上下文。'
      : '参数或前置上下文不符合平台 CLI 契约（INVALID_ARGUMENT），请勿以相同参数重复重试。'
    const remediation =
      resolvedCode === 'ZHILIAN_GREET_CONTEXT_MISSING'
        ? '请勿重复调用 recruit_channel_greet 重试；请先对该岗位执行一次推荐池（recruit_channel_recommend）或搜索（recruit_channel_search）刷新该候选人的寻源上下文后再发起打招呼。'
        : resolvedCode === 'ZHILIAN_CONTACT_CONTEXT_MISSING'
          ? '请勿以相同参数重复重试；请先刷新智联沟通会话列表（recruit_channel_conversations）后再发起操作。'
          : '请勿以相同参数重复重试；请检查缺失或无效的参数字段，或先刷新推荐池/搜索/会话上下文后再发起操作。'
    return {
      exitCode: exitCode === 0 ? 1 : exitCode,
      category: 'business_error',
      kind: 'business_error',
      isRiskBlocked: false,
      isAuthLost: false,
      retryable: false,
      code: resolvedCode,
      chineseReason: payloadMessage?.trim() || fallbackReason,
      remediation
    }
  }

  // Item #558 e6457 / P0-01: A succeeded (`exitCode === 0 && payload.ok === true`) controlled
  // `whoami --probe-session-stop` response intentionally contains `stopCategory: "session_expired"`
  // to identify the pre-existing stop it probed — NEVER misclassify that success payload as auth_lost!
  const isControlledSessionStopProbeSuccess =
    exitCode === 0 &&
    payload?.ok === true &&
    Boolean(
      payloadDataObj?.probedSessionStop === true ||
        (payloadDataObj?.probedSessionStop &&
          typeof payloadDataObj.probedSessionStop === 'object' &&
          !Array.isArray(payloadDataObj.probedSessionStop))
    ) &&
    String(
      payloadDataObj?.stopCategory ??
        (payloadDataObj?.probedSessionStop &&
        typeof payloadDataObj.probedSessionStop === 'object' &&
        !Array.isArray(payloadDataObj.probedSessionStop)
          ? (payloadDataObj.probedSessionStop as Record<string, unknown>).stopCategory
          : '') ??
        ''
    )
      .trim()
      .toLowerCase() === 'session_expired'

  const matchedAuthLost =
    !isControlledSessionStopProbeSuccess &&
    (exitCode === 2 || AUTH_LOST_PATTERNS.some((re) => re.test(inspectText)))
  if (matchedAuthLost) {
    const isKickout = /-1701\b|-1401\b|被踢/.test(inspectText)
    return {
      exitCode: exitCode === 0 ? 2 : exitCode,
      category: 'auth_required',
      kind: 'risk_or_auth',
      isRiskBlocked: false,
      isAuthLost: true,
      code: isKickout ? 'LIEPIN_SESSION_KICKED_1701' : payloadCode || 'LIEPIN_AUTH_REQUIRED',
      chineseReason: isKickout
        ? '检测到猎聘登录态失效（-1701），已自动暂停 AI 协议工具并解锁猎聘官方页，请前往猎聘工作区重新确认登录。'
        : payloadMessage?.trim() ||
          '猎聘登录态已过期或未就绪，已暂停 AI 协议工具，请前往猎聘工作区扫码登录。'
    }
  }

  if (exitCode === 0 && payload?.ok !== false) {
    return {
      exitCode: 0,
      category: 'success',
      kind: 'none',
      isRiskBlocked: false,
      isAuthLost: false,
      code: 'OK',
      chineseReason: '执行成功'
    }
  }

  if (isCandidateBusinessLimit || isExplicitBusinessFailure) {
    return {
      exitCode: exitCode || 3,
      category: 'business_error',
      kind: 'business_error',
      isRiskBlocked: false,
      isAuthLost: false,
      code: payloadCode || resolvedCandidateLimitCode || 'BUSINESS_LIMIT',
      chineseReason: payloadMessage?.trim() || '当前候选人或会话暂不满足该操作条件。'
    }
  }

  if (isTransportErrorCodeOrMeta(upperPayloadCode, errorMeta)) {
    const transportTag = formatSanitizedTransportTag(errorMeta)
    const baseMsg =
      payloadMessage?.trim() ||
      `${platLabel}网络或传输请求失败，请检查本机网络、DNS 或代理后重试。`
    const chineseReason =
      transportTag && !baseMsg.includes(transportTag) ? `${baseMsg} ${transportTag}` : baseMsg
    return {
      exitCode: exitCode || 1,
      category: 'business_error',
      kind: 'business_error',
      isRiskBlocked: false,
      isAuthLost: false,
      code: payloadCode || `${platCodePrefix}_TRANSPORT_FAILED`,
      chineseReason
    }
  }

  if (exitCode === 3) {
    return {
      exitCode: 3,
      category: 'workspace_or_config',
      kind: 'workspace_or_config',
      isRiskBlocked: false,
      isAuthLost: false,
      code: payloadCode || `${platCodePrefix}_PRECONDITION_BLOCKED`,
      chineseReason:
        payloadMessage?.trim() ||
        `${platLabel}工作区前置条件未满足，请根据提示检查工作区配置、写锁状态或账号绑定。`,
      remediation: `请前往左侧「${platLabel}」页检查工作区配置、连接状态或残留写锁。`,
      ...(lockDetails ? { lockDetails } : {})
    }
  }

  return {
    exitCode: exitCode || 1,
    category: 'business_error',
    kind: 'business_error',
    isRiskBlocked: false,
    isAuthLost: false,
    code: payloadCode || `${platCodePrefix}_CLI_ERROR`,
    chineseReason: payloadMessage?.trim() || `${platLabel}协议命令执行未成功，请查看状态或重试。`,
    ...(lockDetails ? { lockDetails } : {})
  }
}

export const defaultCommandExecutor: CommandExecutor = ({
  binary,
  args,
  cwd,
  env,
  timeoutMs,
  maxTimeoutMs,
  gracefulKillMs,
  signal
}) => {
  return new Promise<SpawnResult>((resolve, reject) => {
    if (signal?.aborted) {
      reject(Object.assign(new Error('CLI_ABORTED'), { code: 'CLI_ABORTED' }))
      return
    }

    const startedAt = Date.now()
    const baseTimeoutMs = Math.max(1, timeoutMs)
    const effectiveMaxTimeoutMs = Math.max(
      baseTimeoutMs,
      maxTimeoutMs ?? DEFAULT_MAX_CLI_TIMEOUT_MS
    )
    const effectiveGraceMs = Math.max(0, gracefulKillMs ?? DEFAULT_GRACEFUL_KILL_MS)
    const useProcessGroup = process.platform !== 'win32'

    const child = spawn(binary, args, {
      cwd,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      ...(useProcessGroup ? { detached: true } : {})
    })

    let stdout = ''
    let stderr = ''
    let stderrLineBuf = ''
    let settled = false
    let terminating = false
    let terminalError: Error | null = null
    let currentDeadlineAt = startedAt + baseTimeoutMs
    let timeoutTimer: ReturnType<typeof setTimeout> | null = null
    let graceTimer: ReturnType<typeof setTimeout> | null = null
    let hardSettleTimer: ReturnType<typeof setTimeout> | null = null

    const killProcessTree = (sig: NodeJS.Signals) => {
      if (useProcessGroup && typeof child.pid === 'number' && child.pid > 0) {
        try {
          process.kill(-child.pid, sig)
          return
        } catch {
          // Fallback to direct child signal (e.g. ESRCH / non-leader)
        }
      }
      try {
        child.kill(sig)
      } catch {
        // Child already exited
      }
    }

    const finish = (err: Error | null, result?: SpawnResult) => {
      if (settled) return
      settled = true
      if (timeoutTimer) {
        clearTimeout(timeoutTimer)
        timeoutTimer = null
      }
      if (graceTimer) {
        clearTimeout(graceTimer)
        graceTimer = null
      }
      if (hardSettleTimer) {
        clearTimeout(hardSettleTimer)
        hardSettleTimer = null
      }
      signal?.removeEventListener('abort', onAbort)
      if (err) {
        reject(err)
      } else if (result) {
        resolve(result)
      }
    }

    const beginTermination = (err: Error) => {
      if (settled || terminating) return
      terminating = true
      terminalError = err
      if (timeoutTimer) {
        clearTimeout(timeoutTimer)
        timeoutTimer = null
      }
      if (child.exitCode !== null || child.signalCode !== null) {
        finish(err)
        return
      }
      killProcessTree('SIGTERM')
      graceTimer = setTimeout(() => {
        graceTimer = null
        if (!settled) {
          killProcessTree('SIGKILL')
        }
      }, effectiveGraceMs)
      graceTimer.unref?.()
      hardSettleTimer = setTimeout(() => {
        hardSettleTimer = null
        if (!settled) {
          killProcessTree('SIGKILL')
          finish(err)
        }
      }, effectiveGraceMs + 1_500)
      hardSettleTimer.unref?.()
    }

    const armTimeoutTimer = () => {
      if (settled || terminating) return
      if (timeoutTimer) clearTimeout(timeoutTimer)
      const delay = Math.max(1, currentDeadlineAt - Date.now())
      timeoutTimer = setTimeout(() => {
        beginTermination(Object.assign(new Error('CLI_TIMEOUT'), { code: 'CLI_TIMEOUT' }))
      }, delay)
    }

    const handleStderrLine = (rawLine: string) => {
      const progress = parsePacingProgressLine(rawLine)
      if (!progress) return
      const clampedWaitMs = Math.min(progress.waitMs, MAX_SINGLE_PACING_WAIT_EXTENSION_MS)
      const candidateDeadline = Date.now() + clampedWaitMs + baseTimeoutMs
      const nextDeadlineAt = Math.min(startedAt + effectiveMaxTimeoutMs, candidateDeadline)
      if (nextDeadlineAt > currentDeadlineAt) {
        currentDeadlineAt = nextDeadlineAt
        armTimeoutTimer()
      }
    }

    const onAbort = () => {
      beginTermination(Object.assign(new Error('CLI_ABORTED'), { code: 'CLI_ABORTED' }))
    }

    signal?.addEventListener('abort', onAbort, { once: true })
    armTimeoutTimer()

    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8')
    })
    child.stderr.on('data', (chunk: Buffer) => {
      const text = chunk.toString('utf8')
      stderr += text
      if (!settled && !terminating) {
        stderrLineBuf += text
        let nlIdx = stderrLineBuf.indexOf('\n')
        while (nlIdx !== -1) {
          const line = stderrLineBuf.slice(0, nlIdx)
          stderrLineBuf = stderrLineBuf.slice(nlIdx + 1)
          handleStderrLine(line)
          nlIdx = stderrLineBuf.indexOf('\n')
        }
        if (stderrLineBuf.length > 64 * 1024) {
          stderrLineBuf = stderrLineBuf.slice(-4096)
        }
      }
    })
    child.on('error', (err) => {
      finish(terminalError ?? err)
    })
    child.on('close', (code) => {
      if (terminalError) {
        finish(terminalError)
        return
      }
      finish(null, { exitCode: code ?? 1, stdout, stderr })
    })
  })
}

export async function resolveNodeBinaryPath(configuredPath?: string): Promise<string> {
  const trimmed = (configuredPath || '').trim()
  const isElectronExec =
    Boolean(process.versions.electron) || /Electron/i.test(path.basename(process.execPath))

  const candidates: string[] = []
  const pushCandidate = (candidate?: string | null) => {
    if (!candidate) return
    const cleaned = expandHomeDir(candidate.trim())
    if (cleaned && !candidates.includes(cleaned)) {
      candidates.push(cleaned)
    }
  }

  if (trimmed && trimmed !== 'node') {
    pushCandidate(trimmed)
  }

  // Prefer DSH Desktop's own bundled Node 24 runtime so HR computers require ZERO Node.js installation
  if (process.env.DSH_PRIMARY_RUNTIME) {
    pushCandidate(path.join(process.env.DSH_PRIMARY_RUNTIME, 'dependencies', 'node', 'bin', 'node'))
  }
  pushCandidate(
    path.join(
      os.homedir(),
      '.dsh',
      'dsh-runtimes',
      'dsh-primary-runtime',
      'dependencies',
      'node',
      'bin',
      'node'
    )
  )
  if (process.platform === 'darwin') {
    pushCandidate(
      '/Applications/DeepSeek Harness.app/Contents/Resources/runtime/primary-runtime/dependencies/node/bin/node'
    )
  }
  pushCandidate('/opt/homebrew/bin/node')
  pushCandidate('/usr/local/bin/node')
  if (!isElectronExec && process.execPath) {
    pushCandidate(process.execPath)
  }

  for (const candidate of candidates) {
    try {
      await fs.access(candidate)
      return candidate
    } catch {
      // Try next candidate
    }
  }
  return trimmed || 'node'
}

export function buildEnhancedProcessEnv(params: {
  baseEnv?: NodeJS.ProcessEnv
  nodeBinaryPath?: string
  hrWorkspace?: string
  sessionFilePath?: string
  extraEnv?: Record<string, string>
}): NodeJS.ProcessEnv {
  const base = params.baseEnv ?? process.env
  const pathEntries: string[] = []
  const pushDir = (dir?: string | null) => {
    if (!dir) return
    const cleaned = dir.trim()
    if (!cleaned || pathEntries.includes(cleaned)) return
    pathEntries.push(cleaned)
  }

  if (params.nodeBinaryPath && path.isAbsolute(params.nodeBinaryPath)) {
    pushDir(path.dirname(params.nodeBinaryPath))
  }
  pushDir('/opt/homebrew/bin')
  pushDir('/usr/local/bin')
  pushDir(path.join(os.homedir(), '.local', 'bin'))
  pushDir('/usr/bin')
  pushDir('/bin')
  pushDir('/usr/sbin')
  pushDir('/sbin')

  for (const existing of (base.PATH || '').split(path.delimiter)) {
    pushDir(existing)
  }

  const safeTmpDir = resolveSafeTempDir({ baseEnv: base })

  return {
    ...base,
    PATH: pathEntries.join(path.delimiter),
    TMPDIR: safeTmpDir,
    TEMP: safeTmpDir,
    TMP: safeTmpDir,
    ...(params.hrWorkspace ? { RECRUIT_WORKSPACE: params.hrWorkspace } : {}),
    ...(params.sessionFilePath ? { LIEPIN_SESSION_FILE: params.sessionFilePath } : {}),
    ...(params.extraEnv ?? {})
  }
}

export async function detectNodeVersion(
  nodeBinaryPath = 'node',
  executor: CommandExecutor = defaultCommandExecutor
): Promise<{ ok: boolean; version: string | null; major: number | null; error?: string }> {
  try {
    const resolvedBinary =
      executor === defaultCommandExecutor
        ? await resolveNodeBinaryPath(nodeBinaryPath)
        : nodeBinaryPath || 'node'
    const res = await executor({
      binary: resolvedBinary,
      args: ['-v'],
      cwd: process.cwd(),
      env: buildEnhancedProcessEnv({ nodeBinaryPath: resolvedBinary }),
      timeoutMs: 5000
    })
    const version = res.stdout.trim()
    const match = /^v?(\d+)\.(\d+)\.(\d+)/.exec(version)
    if (!match) {
      return { ok: false, version: version || null, major: null, error: '无法解析 Node 版本号' }
    }
    const major = Number(match[1])
    return {
      ok: major >= 24,
      version,
      major,
      ...(major < 24 ? { error: `需要 Node >= 24，当前为 ${version}` } : {})
    }
  } catch (err) {
    return {
      ok: false,
      version: null,
      major: null,
      error: (err as Error).message
    }
  }
}

export type ChannelConversationsAction =
  | 'list'
  | 'schema'
  | 'filters'
  | 'count'
  | 'search'
  | 'quick-greetings'

export type ChannelConversationsSearchDimension =
  | 'ALL'
  | 'MESSAGE'
  | 'USER_NAME'
  | 'JOB'
  | 'RESUME_COMPANY'

export interface ChannelInboxParams {
  tab?: string
  tag?: string
  tags?: string[]
  customLabel?: string
  jobId?: string
  contact?: string
  contacts?: string[]
  messageTime?: string
  chatStatus?: string | string[]
  before?: string
  /** Item #558 Round 2: Explicit in-flight pending user IDs for bounded Zhilian incremental recovery (`--pending-user-ids`). */
  pendingUserIds?: readonly string[]
  /** Item #558 Round 2: Explicit page cap for bounded Zhilian incremental recovery (`--max-pages`). */
  maxPages?: number
  incremental?: boolean
  full?: boolean
  maxHydrate?: number
  stateDir?: string
  input?: Record<string, unknown>
  resume?: boolean
  workspaceDir?: string
}

export interface ChannelConversationsParams {
  action?: ChannelConversationsAction
  tab?: string
  tag?: string
  tags?: string[]
  customLabel?: string
  unread?: boolean
  jobId?: string
  keyword?: string
  dimension?: ChannelConversationsSearchDimension
  messageType?: string
  contact?: string
  contacts?: string[]
  messageTime?: string
  chatStatus?: string | string[]
  days?: number
  page?: number
  pageSize?: number
  input?: Record<string, unknown>
  resume?: boolean
  workspaceDir?: string
}

function joinCsvFilterValues(
  single?: string,
  list?: string | string[]
): string | undefined {
  const values: string[] = []
  const pushItem = (raw: string) => {
    const trimmed = raw.trim()
    if (trimmed && !values.includes(trimmed)) {
      values.push(trimmed)
    }
  }
  if (typeof single === 'string') {
    pushItem(single)
  }
  if (typeof list === 'string') {
    pushItem(list)
  } else if (Array.isArray(list)) {
    for (const item of list) {
      if (typeof item === 'string') pushItem(item)
    }
  }
  return values.length > 0 ? values.join(',') : undefined
}

async function withTempJsonInputFile<T>(
  prefix: string,
  payload: Record<string, unknown>,
  fn: (filePath: string) => Promise<T>
): Promise<T> {
  const tmpFile = path.join(resolveSafeTempDir(), `${prefix}-${randomUUID()}.json`)
  await fs.writeFile(tmpFile, `${JSON.stringify(payload, null, 2)}\n`, {
    encoding: 'utf8',
    mode: 0o600
  })
  try {
    return await fn(tmpFile)
  } finally {
    await fs.rm(tmpFile, { force: true }).catch(() => undefined)
  }
}

const PLATFORM_BIN_ENV_VARS: Readonly<Record<PlatformId, string>> = {
  liepin: 'RECRUIT_LIEPIN_BIN',
  boss: 'RECRUIT_BOSS_BIN',
  zhilian: 'RECRUIT_ZHILIAN_BIN',
  '51job': 'RECRUIT_51JOB_BIN'
}

const ZHILIAN_SEARCH_TOP_LEVEL_KEYS = new Set([
  'jobNumber',
  'keyword',
  'pageNo',
  'pageSize',
  'filters'
])

const ZHILIAN_RECOMMEND_TOP_LEVEL_KEYS = new Set([
  'jobNumber',
  'pageNo',
  'pageSize',
  'filters',
  'filterType',
  'recommendType'
])

const ZHILIAN_SEARCH_SCOPE_STRIP_KEYS = new Set([
  'jobNumber',
  'jobNumbers',
  'jobId',
  'jobTitle',
  'resume',
  'localOffset',
  'batchToken',
  'pageNo',
  'pageSize',
  'limit',
  'extraSearchFields',
  'saveCondition',
  'keyword',
  'query',
  'keywords'
])

/** Exact upstream Zhilian `search` filter whitelist aligned 1:1 with `packages/zhilian/scripts/api.mjs:83`. */
export const ZHILIAN_SEARCH_ALLOWED_FILTER_KEYS: ReadonlySet<string> = new Set([
  'expectedCityIds',
  'desiredCityIds',
  'educations',
  'education',
  'workYears',
  'graduationYears',
  'activeTime',
  'careerStates',
  'careerStatuses',
  'schoolTypes',
  'isUnified',
  'schoolNatures',
  'newMajors',
  'newExpectedJobTypes',
  'newCurrentJobTypes',
  'filteringChatted',
  'filteringRead',
  'filteringDownloaded',
  'filteringOtherChattedType',
  'sort',
  'matchLatestWorkExperience',
  'desiredSalary',
  'currentIndustries',
  'expectedIndustries',
  'companyKeywords',
  'schoolKeywords',
  'majorKeywords',
  'workIndustryKeywords',
  'projectType',
  'resumeLevels'
])

export const ZHILIAN_SEARCH_PERSONAL_FILTER_KEYS: ReadonlySet<string> = new Set([
  'gender',
  'age',
  'minAge',
  'maxAge',
  'ageRange',
  'huKouCityIds'
])

export const ZHILIAN_SEARCH_HOST_CONTROL_KEYS = [
  'localOffset',
  'resume',
  'batchToken',
  'jobId'
] as const

export interface ResolvedZhilianSearchControlsOk {
  ok: true
  jobId?: string
  resume?: boolean
  localOffset?: number
  batchToken?: string
  cleanedInput?: Record<string, unknown>
  hoistedFields: string[]
}

export interface ResolvedZhilianSearchControlsError {
  ok: false
  code: 'SEARCH_PARAM_CONFLICT' | 'INVALID_ARGUMENT' | 'UNSUPPORTED_FILTER_FIELD' | 'UNRELATED_PERSONAL_FILTER'
  message: string
  details: Record<string, unknown>
}

export type ResolvedZhilianSearchControlsResult =
  | ResolvedZhilianSearchControlsOk
  | ResolvedZhilianSearchControlsError

/**
 * Item #558 P1-2: Unifies schema, hoisting, and validation for Zhilian `recruit_channel_search`.
 * - Safely hoists `localOffset`, `resume`, `batchToken`, `jobId` from `input` / `input.filters` ONLY when unambiguous.
 * - Rejects top-level vs `input` / `input.filters` conflicts (and `jobId` vs `input.jobNumber` conflicts) with `SEARCH_PARAM_CONFLICT`.
 * - Strips all 4 host-managed control keys so they NEVER leak into CLI `filters` or alter search semantics / pagination identity.
 */
export function resolveAndValidateZhilianSearchControls(params: {
  jobId?: string
  resume?: boolean
  localOffset?: number
  batchToken?: string
  input?: Record<string, unknown>
}): ResolvedZhilianSearchControlsResult {
  const rawInput =
    params.input && typeof params.input === 'object' && !Array.isArray(params.input)
      ? params.input
      : undefined
  if (
    rawInput &&
    'filters' in rawInput &&
    rawInput.filters !== undefined &&
    rawInput.filters !== null &&
    (typeof rawInput.filters !== 'object' || Array.isArray(rawInput.filters))
  ) {
    return {
      ok: false,
      code: 'INVALID_ARGUMENT',
      message: '参数 input.filters 无效：必须为普通 JSON 对象，不能传入字符串、数组或原始值。',
      details: { field: 'filters', source: 'input.filters', reason: 'filters must be a plain object' }
    }
  }
  const rawFilters =
    rawInput?.filters && typeof rawInput.filters === 'object' && !Array.isArray(rawInput.filters)
      ? (rawInput.filters as Record<string, unknown>)
      : undefined

  const cleanedInput: Record<string, unknown> | undefined = rawInput ? { ...rawInput } : undefined
  const cleanedFilters: Record<string, unknown> | undefined = rawFilters ? { ...rawFilters } : undefined

  const conflicts: Array<{ field: string; sources: string[] }> = []
  const hoistedFields: string[] = []

  const normalizeControlValue = (
    field: (typeof ZHILIAN_SEARCH_HOST_CONTROL_KEYS)[number] | 'jobNumber',
    raw: unknown
  ): { ok: true; value: string | number | boolean } | { ok: false; reason: string } => {
    if (field === 'localOffset') {
      if (typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= 0 && raw <= 5000) {
        return { ok: true, value: raw }
      }
      return { ok: false, reason: 'localOffset 必须为 0–5000 的整数' }
    }
    if (field === 'resume') {
      if (typeof raw === 'boolean') return { ok: true, value: raw }
      return { ok: false, reason: 'resume 必须为布尔值（true/false）' }
    }
    if (field === 'batchToken') {
      if (typeof raw === 'string' && raw.trim().length > 0 && raw.trim().length <= 64) {
        return { ok: true, value: raw.trim() }
      }
      return { ok: false, reason: 'batchToken 必须为 1–64 字符的非空字符串' }
    }
    if (typeof raw === 'string' && raw.trim().length > 0) {
      return { ok: true, value: raw.trim() }
    }
    return { ok: false, reason: `${field} 必须为非空字符串` }
  }

  const resolveField = <T extends string | number | boolean>(
    field: (typeof ZHILIAN_SEARCH_HOST_CONTROL_KEYS)[number],
    topVal: T | undefined,
    extraAliases: readonly { source: string; value: unknown }[] = []
  ): { ok: true; value?: T } | ResolvedZhilianSearchControlsError => {
    const candidates: Array<{ source: string; value: T }> = []
    const pushCandidate = (source: string, raw: unknown, aliasField: (typeof ZHILIAN_SEARCH_HOST_CONTROL_KEYS)[number] | 'jobNumber' = field) => {
      if (raw === undefined) return null
      const norm = normalizeControlValue(aliasField, raw)
      if (!norm.ok) {
        return {
          ok: false as const,
          code: 'INVALID_ARGUMENT' as const,
          message: `参数 ${source} 无效：${norm.reason}。resume、localOffset、batchToken、jobId 属于顶层宿主控制参数，请直接放在工具顶层入参而非 input.filters 中。`,
          details: { field, source, reason: norm.reason }
        }
      }
      candidates.push({ source, value: norm.value as T })
      return null
    }

    const e1 = pushCandidate(field, topVal)
    if (e1) return e1
    const e2 = pushCandidate(`input.${field}`, rawInput?.[field])
    if (e2) return e2
    const e3 = pushCandidate(`input.filters.${field}`, rawFilters?.[field])
    if (e3) return e3
    for (const extra of extraAliases) {
      const ee = pushCandidate(extra.source, extra.value, 'jobNumber')
      if (ee) return ee
    }

    if (cleanedInput && field in cleanedInput) {
      delete cleanedInput[field]
    }
    if (cleanedFilters && field in cleanedFilters) {
      delete cleanedFilters[field]
    }

    if (candidates.length === 0) return { ok: true, value: undefined }
    const distinct = new Set(candidates.map((c) => String(c.value)))
    if (distinct.size > 1) {
      conflicts.push({ field, sources: candidates.map((c) => c.source) })
      return { ok: true, value: candidates[0]!.value }
    }
    if (topVal === undefined && candidates.some((c) => c.source.startsWith('input.'))) {
      hoistedFields.push(field)
    }
    return { ok: true, value: candidates[0]!.value }
  }

  const jobAliases: Array<{ source: string; value: unknown }> = []
  if (rawInput?.jobNumber !== undefined) {
    jobAliases.push({ source: 'input.jobNumber', value: rawInput.jobNumber })
  }
  if (rawFilters?.jobNumber !== undefined) {
    jobAliases.push({ source: 'input.filters.jobNumber', value: rawFilters.jobNumber })
  }

  const resolvedJobId = resolveField('jobId', params.jobId, jobAliases)
  if (!resolvedJobId.ok) return resolvedJobId
  if (cleanedFilters && 'jobNumber' in cleanedFilters) {
    delete cleanedFilters.jobNumber
  }
  const resolvedResume = resolveField('resume', params.resume)
  if (!resolvedResume.ok) return resolvedResume
  const resolvedLocalOffset = resolveField('localOffset', params.localOffset)
  if (!resolvedLocalOffset.ok) return resolvedLocalOffset
  const resolvedBatchToken = resolveField('batchToken', params.batchToken)
  if (!resolvedBatchToken.ok) return resolvedBatchToken

  if (rawInput && rawFilters) {
    const flatSort = rawInput.sort ?? rawInput['排序']
    const nestedSort = rawFilters.sort ?? rawFilters['排序']
    if (flatSort !== undefined && nestedSort !== undefined) {
      const s1 = normalizeZhilianSearchSort(flatSort).canonicalKey
      const s2 = normalizeZhilianSearchSort(nestedSort).canonicalKey
      if (s1 !== s2) {
        conflicts.push({ field: 'sort', sources: ['input.sort', 'input.filters.sort'] })
      }
    }
    for (const [k, nestedVal] of Object.entries(rawFilters)) {
      if (
        k === 'sort' ||
        k === '排序' ||
        k === 'jobId' ||
        k === 'jobNumber' ||
        k === 'resume' ||
        k === 'localOffset' ||
        k === 'batchToken'
      ) {
        continue
      }
      if (k in rawInput && rawInput[k] !== undefined && nestedVal !== undefined) {
        if (JSON.stringify(rawInput[k]) !== JSON.stringify(nestedVal)) {
          conflicts.push({ field: k, sources: [`input.${k}`, `input.filters.${k}`] })
        }
      }
    }
  }

  if (conflicts.length > 0) {
    const names = conflicts.map((c) => `${c.field} (${c.sources.join(' vs ')})`).join('；')
    return {
      ok: false,
      code: 'SEARCH_PARAM_CONFLICT',
      message: `智联搜索控制参数存在内外冲突：${names}。请统一放在工具顶层参数（jobId / resume / localOffset / batchToken），不要在 input 或 input.filters 中重复传入不同值。`,
      details: { conflicts }
    }
  }

  if (cleanedInput && cleanedFilters) {
    if (Object.keys(cleanedFilters).length > 0) {
      cleanedInput.filters = cleanedFilters
    } else {
      delete cleanedInput.filters
    }
  }

  return {
    ok: true,
    ...(resolvedJobId.value !== undefined ? { jobId: resolvedJobId.value } : {}),
    ...(resolvedResume.value !== undefined ? { resume: resolvedResume.value } : {}),
    ...(resolvedLocalOffset.value !== undefined ? { localOffset: resolvedLocalOffset.value } : {}),
    ...(resolvedBatchToken.value !== undefined ? { batchToken: resolvedBatchToken.value } : {}),
    ...(cleanedInput !== undefined ? { cleanedInput } : {}),
    hoistedFields
  }
}

/**
 * Validates normalized Zhilian `search` filter keys against upstream's exact whitelist
 * so unknown or unsupported filter keys fail explicitly at 0-HTTP instead of silently drifting.
 */
export function validateNormalizedZhilianSearchFilters(
  normalized: Record<string, unknown>
):
  | { ok: true }
  | {
      ok: false
      code: 'UNSUPPORTED_FILTER_FIELD' | 'UNRELATED_PERSONAL_FILTER'
      message: string
      details: { unsupportedFields: string[]; allowedFields: string[] }
    } {
  const filters =
    normalized.filters && typeof normalized.filters === 'object' && !Array.isArray(normalized.filters)
      ? (normalized.filters as Record<string, unknown>)
      : null
  if (!filters) return { ok: true }
  const keys = Object.keys(filters)
  const personalBad = keys.filter((k) => ZHILIAN_SEARCH_PERSONAL_FILTER_KEYS.has(k))
  if (personalBad.length > 0) {
    return {
      ok: false,
      code: 'UNRELATED_PERSONAL_FILTER',
      message: `智联搜索禁止传入与岗位能力无关的个人属性筛选字段：${personalBad.join(', ')}。`,
      details: {
        unsupportedFields: personalBad,
        allowedFields: [...ZHILIAN_SEARCH_ALLOWED_FILTER_KEYS]
      }
    }
  }
  const unknownBad = keys.filter((k) => !ZHILIAN_SEARCH_ALLOWED_FILTER_KEYS.has(k))
  if (unknownBad.length > 0) {
    return {
      ok: false,
      code: 'UNSUPPORTED_FILTER_FIELD',
      message: `智联搜索存在未知/不支持的筛选字段：${unknownBad.join(', ')}。合法筛选字段见 recruit_channel_search({ platform: "zhilian", schemaOnly: true })；resume/localOffset/batchToken/jobId 须放在顶层入参而非 input.filters。`,
      details: {
        unsupportedFields: unknownBad,
        allowedFields: [...ZHILIAN_SEARCH_ALLOWED_FILTER_KEYS]
      }
    }
  }
  return { ok: true }
}

const ZHILIAN_RECOMMEND_SCOPE_STRIP_KEYS = new Set([
  'jobNumber',
  'jobNumbers',
  'pageNo',
  'pageSize',
  'limit',
  'saveCondition'
])

const ZHILIAN_EDU_PRESET_LABELS = new Set([
  '不限',
  '大专及以上',
  '本科及以上',
  '硕士及以上',
  '博士'
])

const ZHILIAN_EDU_SINGLE_CODE: Readonly<Record<string, string>> = {
  博士: '1',
  博士研究生: '1',
  硕士: '3',
  硕士研究生: '3',
  研究生: '3',
  mba: '10',
  emba: '10',
  'mba/emba': '10',
  本科: '4',
  大专: '5',
  专科: '5',
  中专: '7',
  高中: '9'
}

const ZHILIAN_EDU_PRESET_CODES: Readonly<Record<string, string[]>> = {
  不限: [],
  大专及以上: ['5', '4', '3', '10', '1'],
  本科及以上: ['4', '3', '10', '1'],
  硕士及以上: ['3', '10', '1'],
  博士: ['1']
}

const ZHILIAN_SCHOOL_CODE_TO_LABEL: Readonly<Record<string, string>> = {
  '1': '985',
  '2': '211',
  '12': '双一流',
  '18': '海外院校',
  school985: '985',
  school211: '211',
  double_first_class: '双一流',
  overseas: '海外院校',
  '985': '985',
  '211': '211',
  双一流: '双一流',
  统招: '统招',
  全日制: '统招',
  全日制统招: '统招',
  统招全日制: '统招',
  海外: '海外院校',
  海外院校: '海外院校',
  海外留学: '海外院校',
  留学生: '海外院校'
}

const ZHILIAN_SCHOOL_LABEL_TO_CODE: Readonly<Record<string, number>> = {
  '1': 1,
  '985': 1,
  school985: 1,
  '2': 2,
  '211': 2,
  school211: 2,
  '12': 12,
  双一流: 12,
  double_first_class: 12,
  '18': 18,
  海外: 18,
  海外院校: 18,
  overseas: 18,
  '-1': -1,
  不限: -1
}

const ZHILIAN_SCHOOL_NATURE_MAP: Readonly<Record<string, string>> = {
  '985': 'SCHOOL985',
  '1': 'SCHOOL985',
  school985: 'SCHOOL985',
  '211': 'SCHOOL211',
  '2': 'SCHOOL211',
  school211: 'SCHOOL211',
  双一流: 'DOUBLE_FIRST_CLASS',
  '12': 'DOUBLE_FIRST_CLASS',
  double_first_class: 'DOUBLE_FIRST_CLASS',
  海外: 'OVERSEAS',
  海外院校: 'OVERSEAS',
  '18': 'OVERSEAS',
  overseas: 'OVERSEAS'
}

const ZHILIAN_KEYWORD_META_NOISE = new Set([
  '硕士',
  '博士',
  '本科',
  '大专',
  '专科',
  '研究生',
  '硕博',
  '硕士研究生',
  '博士研究生',
  '校招',
  '社招',
  '校园招聘',
  '社会招聘',
  '应届',
  '应届生',
  '毕业生',
  '25届',
  '26届',
  '27届',
  '28届',
  '29届',
  '2025届',
  '2026届',
  '2027届',
  '2028届',
  '2029届',
  '25届硕士',
  '26届硕士',
  '27届硕士',
  '28届硕士',
  '2025届硕士',
  '2026届硕士',
  '2027届硕士',
  '2028届硕士',
  '25届博士',
  '26届博士',
  '27届博士',
  '28届博士',
  '985',
  '211',
  '双一流',
  '985硕士',
  '211硕士',
  '统招',
  '全日制',
  '合肥',
  '北京',
  '上海',
  '深圳',
  '广州',
  '杭州',
  '南京',
  '苏州',
  '武汉',
  '成都',
  '西安'
])

const ZHILIAN_KEYWORD_PURE_GENERIC_TITLE_BLOCKLIST = new Set([
  '系统工程师',
  '工程师',
  '高级工程师',
  '资深工程师',
  '研发工程师',
  '开发工程师',
  '软件工程师',
  '硬件工程师',
  '技术工程师',
  '测试工程师',
  '经理',
  '技术经理',
  '研发经理',
  '项目经理',
  '产品经理',
  '主管',
  '总监',
  '专员',
  '技术员',
  '技术人员',
  '研究员',
  '研发',
  '开发',
  '技术',
  '岗位',
  '职位',
  '硕士',
  '博士',
  '本科',
  '大专',
  '应届',
  '应届生',
  '应届毕业生',
  '校招',
  '社招'
])

export const ZHILIAN_SEARCH_KEYWORD_INVALID_CODE = 'ZHILIAN_SEARCH_KEYWORD_INVALID' as const

/**
 * Item #764 P1-1 #4: Hard guard on Zhilian search keywords at 0-HTTP:
 * 1. Rejects pure generic job-title / meta words (e.g. "系统工程师", "工程师", "经理", "硕士")
 *    that flood search with unrelated noise;
 * 2. Rejects overly long multi-word concatenated queries (>= 4 space/delimiter tokens or > 20 chars
 *    with multiple words) that destroy Zhilian search precision.
 */
export function validateZhilianSearchKeywordGuard(rawKeyword?: string | null):
  | { ok: true }
  | {
      ok: false
      code: typeof ZHILIAN_SEARCH_KEYWORD_INVALID_CODE
      message: string
      details: { keyword: string; reason: 'pure_generic_meta_word' | 'overly_long_multi_word'; tokenCount: number }
    } {
  const trimmed = String(rawKeyword ?? '').trim()
  if (!trimmed) return { ok: true }

  const normalizedSingle = trimmed.replace(/\s+/g, '')
  if (
    ZHILIAN_KEYWORD_PURE_GENERIC_TITLE_BLOCKLIST.has(normalizedSingle) ||
    ZHILIAN_KEYWORD_META_NOISE.has(normalizedSingle) ||
    /^(?:20)?2[4-9]届(?:硕|博|本|硕士|博士|本科|应届|应届生)?$/.test(normalizedSingle)
  ) {
    return {
      ok: false,
      code: ZHILIAN_SEARCH_KEYWORD_INVALID_CODE,
      message: `智联搜索规范拦截（${ZHILIAN_SEARCH_KEYWORD_INVALID_CODE}）：关键词「${trimmed}」属于纯职位泛词或学历/届别元词，命中噪声极高；请改用 1 个具体专业技术或特殊经验短词（2–6 字，如「低温」「超导」「核磁」「STM32」「五轴」），学历/届别请放入 filters。`,
      details: { keyword: trimmed, reason: 'pure_generic_meta_word', tokenCount: 1 }
    }
  }

  const tokens = trimmed
    .split(/(?:[\s、，,；;|]+|\s+\+\s+)+/)
    .map((t) => t.trim())
    .filter(Boolean)
  if (tokens.length >= 4 || (tokens.length >= 2 && trimmed.length > 20)) {
    return {
      ok: false,
      code: ZHILIAN_SEARCH_KEYWORD_INVALID_CODE,
      message: `智联搜索规范拦截（${ZHILIAN_SEARCH_KEYWORD_INVALID_CODE}）：关键词「${trimmed}」包含过多拼接词（${tokens.length} 词 / ${trimmed.length} 字），智联会做宽泛拆词导致召回严重失真；每次 search 严格只传 1 个独立短词，多词请拆为多轮单短词搜索。`,
      details: { keyword: trimmed, reason: 'overly_long_multi_word', tokenCount: tokens.length }
    }
  }

  return { ok: true }
}

const ZHILIAN_KEYWORD_GENERIC_ROLE_FILLERS = new Set([
  '工程师',
  '研发',
  '开发',
  '方向',
  '岗位',
  '职位',
  '人员',
  '人才',
  '经验',
  '相关',
  '专业',
  '系统'
])

export interface ZhilianKeywordSanitization {
  keyword: string
  original: string
  strippedMetaTokens: string[]
  deferredKeywords: string[]
  changed: boolean
}

/**
 * Enforces Zhilian HR best practice: ONE single concrete specialty/experience
 * keyword per search call (e.g. `低温`, `超导`, `核磁`, `STM32`), stripping
 * structured meta-noise (`硕士`, `校招`, `27届硕士`, `985`, etc.) and deferring
 * extra keywords so the bot runs them one by one instead of polluting Zhilian's
 * OR-expanded search recall.
 */
export function sanitizeZhilianSearchKeyword(raw: string): ZhilianKeywordSanitization {
  const original = String(raw ?? '').trim()
  if (!original) {
    return {
      keyword: '',
      original: '',
      strippedMetaTokens: [],
      deferredKeywords: [],
      changed: false
    }
  }

  // Split on whitespace or Chinese/English list delimiters (preserve intact tokens like C++, C/C++, CP/MAS)
  const rawTokens = original
    .split(/(?:[\s、，,；;|]+|\s+\+\s+)+/)
    .map((t) => t.trim())
    .filter(Boolean)

  if (rawTokens.length <= 1) {
    const only = rawTokens[0] ?? original
    return {
      keyword: only,
      original,
      strippedMetaTokens: [],
      deferredKeywords: [],
      changed: only !== original
    }
  }

  const strippedMetaTokens: string[] = []
  const cleanedTokens: string[] = []
  for (const token of rawTokens) {
    const lower = token.toLowerCase()
    if (
      ZHILIAN_KEYWORD_META_NOISE.has(token) ||
      ZHILIAN_KEYWORD_META_NOISE.has(lower) ||
      /^(?:20)?2[4-9]届(?:硕|博|本|硕士|博士|本科|应届|应届生)?$/.test(token)
    ) {
      strippedMetaTokens.push(token)
      continue
    }
    // Trim trailing "方向" suffix on multi-token phrases like "27届硕士、硬件方向" -> "硬件"
    const normalizedToken =
      token.length >= 4 && token.endsWith('方向') ? token.slice(0, -2) : token
    if (normalizedToken !== token) {
      strippedMetaTokens.push('方向')
    }
    if (normalizedToken) cleanedTokens.push(normalizedToken)
  }

  // Fallback if every token was noise: keep original trimmed first token
  const afterMeta = cleanedTokens.length > 0 ? cleanedTokens : [rawTokens[0]!]

  // Drop generic role fillers ("工程师", "研发", "系统", etc.) only when concrete specialty tokens exist
  const concreteTokens: string[] = []
  for (const token of afterMeta) {
    if (afterMeta.length > 1 && ZHILIAN_KEYWORD_GENERIC_ROLE_FILLERS.has(token)) {
      strippedMetaTokens.push(token)
    } else {
      concreteTokens.push(token)
    }
  }
  const finalCandidates = concreteTokens.length > 0 ? concreteTokens : afterMeta
  const dedupedCandidates = [...new Set(finalCandidates)]
  const primary = dedupedCandidates[0]!
  const deferredKeywords = dedupedCandidates.slice(1)

  return {
    keyword: primary,
    original,
    strippedMetaTokens: [...new Set(strippedMetaTokens)],
    deferredKeywords,
    changed: primary !== original
  }
}

function normalizeZhilianGraduationYears(
  value: unknown
): Array<{ minGraduationYear: number; maxGraduationYear: number }> {
  const result: Array<{ minGraduationYear: number; maxGraduationYear: number }> = []
  const pushRange = (min: number, max: number) => {
    if (!Number.isInteger(min) || !Number.isInteger(max) || min < 1990 || max > 2050) return
    if (!result.some((r) => r.minGraduationYear === min && r.maxGraduationYear === max)) {
      result.push({ minGraduationYear: min, maxGraduationYear: max })
    }
  }
  const parseItem = (item: unknown) => {
    if (item === undefined || item === null || item === '') return
    if (Array.isArray(item)) {
      for (const entry of item) parseItem(entry)
      return
    }
    if (typeof item === 'object') {
      const obj = item as Record<string, unknown>
      const min = Number(obj.minGraduationYear ?? obj.min ?? obj.year)
      const max = Number(obj.maxGraduationYear ?? obj.max ?? obj.year ?? min)
      if (Number.isFinite(min) && Number.isFinite(max)) {
        pushRange(Math.trunc(min), Math.trunc(max))
      }
      return
    }
    if (typeof item === 'number' && Number.isInteger(item)) {
      const fullYear = item >= 20 && item <= 50 ? 2000 + item : item
      pushRange(fullYear, fullYear)
      return
    }
    const text = String(item).trim()
    if (!text) return
    if (text.startsWith('[') || text.startsWith('{')) {
      try {
        parseItem(JSON.parse(text))
        return
      } catch {
        // fall through to regex parsing
      }
    }
    const rangeMatch = /^(\d{4})\s*[-~至]\s*(\d{4})$/.exec(text)
    if (rangeMatch) {
      pushRange(Number(rangeMatch[1]), Number(rangeMatch[2]))
      return
    }
    const fullYearMatch = /(20\d{2})/.exec(text)
    if (fullYearMatch) {
      const y = Number(fullYearMatch[1])
      pushRange(y, y)
      return
    }
    const shortYearMatch = /^(\d{2})(?:年毕业|届|年)?$/.exec(text)
    if (shortYearMatch) {
      const y = 2000 + Number(shortYearMatch[1])
      pushRange(y, y)
    }
  }
  parseItem(value)
  return result
}

function splitToStringTokens(value: unknown): string[] {
  if (value === undefined || value === null) return []
  if (Array.isArray(value)) {
    return value.flatMap((v) => splitToStringTokens(v))
  }
  const s = String(value).trim()
  if (!s) return []
  if (/[,，、/;|]/.test(s)) {
    return s
      .split(/[,，、/;|]+/)
      .map((part) => part.trim())
      .filter(Boolean)
  }
  return [s]
}

function normalizeZhilianEducationPreset(raw: string): string | null {
  const s = raw.trim()
  if (!s) return null
  if (ZHILIAN_EDU_PRESET_LABELS.has(s)) return s
  if (/^(?:本科|本科学历)(?:以上|\+|及以上)$/.test(s)) return '本科及以上'
  if (/^(?:硕士|研究生|硕博|硕士学历)(?:以上|\+|及以上)?$/.test(s) && /以上|\+|硕博/.test(s)) {
    return '硕士及以上'
  }
  if (/^(?:大专|专科)(?:以上|\+|及以上)$/.test(s)) return '大专及以上'
  if (/^博士(?:以上|\+|及以上|研究生)?$/.test(s)) return '博士'
  return null
}

function mapZhilianEducationToCodes(value: unknown): string[] {
  const tokens = splitToStringTokens(value)
  const codes: string[] = []
  for (const token of tokens) {
    if (/^\d+$/.test(token)) {
      codes.push(token)
      continue
    }
    const preset = normalizeZhilianEducationPreset(token)
    if (preset) {
      codes.push(...(ZHILIAN_EDU_PRESET_CODES[preset] ?? []))
      continue
    }
    const single = ZHILIAN_EDU_SINGLE_CODE[token.toLowerCase()]
    if (single) {
      codes.push(single)
    }
  }
  return [...new Set(codes)]
}

/**
 * Normalizes `recruit_channel_search` / `recruit_channel_recommend` payloads for
 * `recruit-zhilian`, whose `scripts/api.mjs` strictly enforces top-level parameter
 * keys (`jobNumber`, `keyword`, `pageNo`, `pageSize`, `filters`) and rejects any
 * flat filter keys (e.g. `education`, `educations`, `schoolTypes`, `schoolType`)
 * with `UNKNOWN_INPUT_FIELD`.
 */
export interface NormalizedZhilianSearchSort {
  canonicalKey: string
  cliValue: string
  displayLabel: string
  complementaryKey: 'RELEVANCE' | 'COMPLEX'
  complementaryCliValue: 'RELEVANCE' | 'COMPLEX'
  complementaryDisplayLabel: string
}

/**
 * B01: Single shared Zhilian search sort normalizer used across request normalization,
 * cursor stream keys, local batch cache hashing, round progress tracking, and complementary planning.
 * Always emits upstream-valid protocol strings (`'RELEVANCE'` or `'COMPLEX'`, never `'综合'` / `'comprehensive'`).
 */
export function normalizeZhilianSearchSort(raw: unknown): NormalizedZhilianSearchSort {
  const rawStr =
    typeof raw === 'object' && raw !== null
      ? String((raw as Record<string, unknown>).type ?? '').trim()
      : String(raw ?? '').trim()
  const upper = rawStr.toUpperCase()
  if (
    !rawStr ||
    upper === 'RELEVANCE' ||
    upper === 'MATCH' ||
    upper === 'MATCHING' ||
    rawStr === '匹配' ||
    rawStr === '匹配度' ||
    rawStr === '匹配优先' ||
    rawStr === '推荐优先'
  ) {
    return {
      canonicalKey: 'RELEVANCE',
      cliValue: 'RELEVANCE',
      displayLabel: '匹配优先',
      complementaryKey: 'COMPLEX',
      complementaryCliValue: 'COMPLEX',
      complementaryDisplayLabel: '综合排序'
    }
  }
  if (
    upper === 'COMPLEX' ||
    upper === 'COMPREHENSIVE' ||
    upper === 'DEFAULT' ||
    upper === '0' ||
    rawStr === '综合' ||
    rawStr === '综合排序' ||
    rawStr === '默认'
  ) {
    return {
      canonicalKey: 'COMPLEX',
      cliValue: 'COMPLEX',
      displayLabel: '综合排序',
      complementaryKey: 'RELEVANCE',
      complementaryCliValue: 'RELEVANCE',
      complementaryDisplayLabel: '匹配优先'
    }
  }
  if (upper === 'TIME' || upper === 'DISTANCE') {
    return {
      canonicalKey: upper,
      cliValue: upper,
      displayLabel: upper,
      complementaryKey: 'RELEVANCE',
      complementaryCliValue: 'RELEVANCE',
      complementaryDisplayLabel: '匹配优先'
    }
  }
  return {
    canonicalKey: upper,
    cliValue: rawStr,
    displayLabel: rawStr,
    complementaryKey: 'RELEVANCE',
    complementaryCliValue: 'RELEVANCE',
    complementaryDisplayLabel: '匹配优先'
  }
}

export function normalizeZhilianChannelInput(
  mode: 'search' | 'recommend',
  rawInput: Record<string, unknown> | undefined,
  defaults: {
    jobNumber: string
    pageNo: number
    pageSize: number
    keyword?: string
    explicitTopLevelLimit?: number
  }
): Record<string, unknown> {
  const allowedTopLevel =
    mode === 'search' ? ZHILIAN_SEARCH_TOP_LEVEL_KEYS : ZHILIAN_RECOMMEND_TOP_LEVEL_KEYS
  const stripFromFilters =
    mode === 'search' ? ZHILIAN_SEARCH_SCOPE_STRIP_KEYS : ZHILIAN_RECOMMEND_SCOPE_STRIP_KEYS

  const inputObj = rawInput && typeof rawInput === 'object' && !Array.isArray(rawInput) ? rawInput : {}
  const top: Record<string, unknown> = {
    pageNo: defaults.pageNo,
    pageSize: defaults.pageSize
  }
  const mergedFilters: Record<string, unknown> = {}

  // 1. Seed from explicit nested `filters` first
  if (inputObj.filters && typeof inputObj.filters === 'object' && !Array.isArray(inputObj.filters)) {
    Object.assign(mergedFilters, inputObj.filters as Record<string, unknown>)
  }

  // 2. Partition top-level keys vs stray flat filter keys (prevents UNKNOWN_INPUT_FIELD)
  for (const [key, val] of Object.entries(inputObj)) {
    if (val === undefined) continue
    if (key === 'filters') continue
    if (allowedTopLevel.has(key)) {
      top[key] = val
    } else if (mode === 'search' && (key === 'query' || key === 'keywords')) {
      if (typeof top.keyword !== 'string' || !top.keyword.trim()) {
        top.keyword = String(val)
      }
    } else {
      mergedFilters[key] = val
    }
  }

  // 2.5 P0-07 Single authoritative pageSize calculation shared identically by search & recommend:
  // Precedence: explicit top-level `limit` > `input.pageSize` > `input.limit` > `filters.limit` > `defaults.pageSize`
  const parsePositivePageSize = (raw: unknown): number | null => {
    const n =
      typeof raw === 'number'
        ? raw
        : typeof raw === 'string' && /^\d+$/.test(raw.trim())
          ? Number(raw.trim())
          : NaN
    if (!Number.isFinite(n) || n < 1) return null
    return Math.min(50, Math.max(1, Math.trunc(n)))
  }
  const authoritativePageSize =
    parsePositivePageSize(defaults.explicitTopLevelLimit) ??
    parsePositivePageSize(inputObj.pageSize) ??
    parsePositivePageSize(inputObj.limit) ??
    parsePositivePageSize(mergedFilters.limit) ??
    parsePositivePageSize(defaults.pageSize) ??
    defaults.pageSize
  top.pageSize = authoritativePageSize

  // 3. Enforce canonical top-level identifiers
  if (defaults.jobNumber) {
    top.jobNumber = defaults.jobNumber
  }
  if (mode === 'search') {
    if (defaults.keyword) {
      top.keyword = defaults.keyword
    } else if (
      (typeof top.keyword !== 'string' || !top.keyword.trim()) &&
      typeof mergedFilters.keyword === 'string' &&
      mergedFilters.keyword.trim()
    ) {
      top.keyword = mergedFilters.keyword.trim()
    } else if (
      (typeof top.keyword !== 'string' || !top.keyword.trim()) &&
      typeof mergedFilters.query === 'string' &&
      mergedFilters.query.trim()
    ) {
      top.keyword = mergedFilters.query.trim()
    }
    if (typeof top.keyword === 'string' && top.keyword.trim()) {
      const sanitized = sanitizeZhilianSearchKeyword(top.keyword)
      if (sanitized.keyword) {
        top.keyword = sanitized.keyword
      }
    }
  }

  // 4. Strip scope-override keys from filters
  for (const k of stripFromFilters) {
    delete mergedFilters[k]
  }

  // 4.5 Universal Zhilian zero-miss defaults on search:
  // - Nationwide (`expectedCityIds: []`) unless caller explicitly scoped a city
  // - Unlimited `activeTime` (`'不限'`) unless caller explicitly slices by activity
  // - B01: Always normalize `sort` via shared `normalizeZhilianSearchSort` to strict upstream
  //   protocol values (`'RELEVANCE'` for channel 1 / `'COMPLEX'` for channel 2; never `'综合'` or `'comprehensive'`)
  if (mode === 'search') {
    if (mergedFilters['排序'] !== undefined) {
      if (mergedFilters.sort === undefined) {
        mergedFilters.sort = mergedFilters['排序']
      }
      delete mergedFilters['排序']
    }
    mergedFilters.sort = normalizeZhilianSearchSort(mergedFilters.sort).cliValue
    if (mergedFilters.expectedCityIds === undefined) {
      mergedFilters.expectedCityIds = []
    }
    if (mergedFilters.activeTime === undefined && mergedFilters.activeDays === undefined) {
      mergedFilters.activeTime = '不限'
    }
  }

  // 5. Normalize education aliases -> `education` / `educations`
  const eduAliasKeys = [
    'degree',
    'minEducation',
    'educationLabel',
    'educationLabels',
    'educationCodes',
    'educationRequirement',
    '学历',
    '学历要求'
  ]
  for (const alias of eduAliasKeys) {
    if (mergedFilters[alias] !== undefined) {
      const rawVal = mergedFilters[alias]
      delete mergedFilters[alias]
      if (mergedFilters.educations === undefined && mergedFilters.education === undefined) {
        if (typeof rawVal === 'string' && normalizeZhilianEducationPreset(rawVal)) {
          mergedFilters.education = normalizeZhilianEducationPreset(rawVal)
        } else {
          const codes = mapZhilianEducationToCodes(rawVal)
          if (codes.length > 0) {
            mergedFilters.educations = codes
          } else if (typeof rawVal === 'string' && rawVal.trim()) {
            mergedFilters.education = rawVal.trim()
          }
        }
      }
    }
  }

  if (mergedFilters.education !== undefined) {
    const rawEdu = mergedFilters.education
    if (mode === 'recommend') {
      const codes = mapZhilianEducationToCodes(rawEdu)
      delete mergedFilters.education
      if (codes.length > 0 && mergedFilters.educations === undefined) {
        mergedFilters.educations = codes
      }
    } else if (typeof rawEdu === 'string') {
      const preset = normalizeZhilianEducationPreset(rawEdu)
      if (preset) {
        mergedFilters.education = preset
      } else {
        const codes = mapZhilianEducationToCodes(rawEdu)
        if (codes.length > 0) {
          delete mergedFilters.education
          if (mergedFilters.educations === undefined) {
            mergedFilters.educations = codes
          }
        }
      }
    } else if (Array.isArray(rawEdu)) {
      const codes = mapZhilianEducationToCodes(rawEdu)
      delete mergedFilters.education
      if (codes.length > 0 && mergedFilters.educations === undefined) {
        mergedFilters.educations = codes
      }
    }
  }

  if (mergedFilters.educations !== undefined) {
    const codes = mapZhilianEducationToCodes(mergedFilters.educations)
    if (codes.length > 0) {
      mergedFilters.educations = codes
    }
  }

  // 6. Normalize school / tier aliases -> `schoolTypes` / `schoolType` / `schoolKeywords` / `schoolNatures`
  const schoolAliasKeys = [
    'schools',
    'schoolLabel',
    'schoolTags',
    'schoolRequirement',
    '院校',
    '院校要求',
    ...(mode === 'search' ? ['schoolType'] : [])
  ]
  for (const alias of schoolAliasKeys) {
    if (mergedFilters[alias] !== undefined) {
      const rawVal = mergedFilters[alias]
      delete mergedFilters[alias]
      const tokens = splitToStringTokens(rawVal)
      const mappedLabels = tokens
        .map((t) => ZHILIAN_SCHOOL_CODE_TO_LABEL[t.toLowerCase()] ?? t)
        .filter(Boolean)
      if (mappedLabels.length > 0 && mergedFilters.schoolTypes === undefined) {
        mergedFilters.schoolTypes = [...new Set(mappedLabels)]
      }
    }
  }

  if (mergedFilters.school !== undefined) {
    const rawSchool = mergedFilters.school
    delete mergedFilters.school
    const tokens = splitToStringTokens(rawSchool)
    const tierTags: string[] = []
    const schoolNames: string[] = []
    for (const token of tokens) {
      const mapped = ZHILIAN_SCHOOL_CODE_TO_LABEL[token.toLowerCase()]
      if (mapped) tierTags.push(mapped)
      else schoolNames.push(token)
    }
    if (tierTags.length > 0 && mergedFilters.schoolTypes === undefined) {
      mergedFilters.schoolTypes = [...new Set(tierTags)]
    }
    if (schoolNames.length > 0 && mode === 'search' && mergedFilters.schoolKeywords === undefined) {
      mergedFilters.schoolKeywords = schoolNames
    }
  }

  if (mergedFilters.schoolTypes !== undefined) {
    const tokens = splitToStringTokens(mergedFilters.schoolTypes)
    const mapped = tokens
      .map((t) => ZHILIAN_SCHOOL_CODE_TO_LABEL[t.toLowerCase()] ?? t)
      .filter(Boolean)
    if (mapped.length > 0) {
      mergedFilters.schoolTypes = [...new Set(mapped)]
    }
  }

  if (mergedFilters.schoolNatures !== undefined) {
    const tokens = splitToStringTokens(mergedFilters.schoolNatures)
    const mapped = tokens
      .map((t) => ZHILIAN_SCHOOL_NATURE_MAP[t.toLowerCase()] ?? t)
      .filter(Boolean)
    if (mapped.length > 0) {
      mergedFilters.schoolNatures = [...new Set(mapped)]
    }
  }

  if (mode === 'recommend') {
    // Recommend API ONLY honors numeric `schoolType` ([1]=985, [2]=211, [12]=双一流, [18]=海外, [-1]=不限)
    // and silently drops `schoolTypes` / `schoolNatures`. Unify all school tier inputs into `schoolType`.
    const rawRecommendSchoolTokens: string[] = [
      ...splitToStringTokens(mergedFilters.schoolType),
      ...splitToStringTokens(mergedFilters.schoolTypes),
      ...splitToStringTokens(mergedFilters.schoolNatures)
    ]
    delete mergedFilters.schoolTypes
    delete mergedFilters.schoolNatures
    if (rawRecommendSchoolTokens.length > 0) {
      const codes: number[] = []
      let wantUnified = false
      for (const token of rawRecommendSchoolTokens) {
        const lower = token.toLowerCase()
        if (token === '统招' || token === '全日制' || token === '统招全日制' || token === '全日制统招') {
          wantUnified = true
          continue
        }
        const code = ZHILIAN_SCHOOL_LABEL_TO_CODE[lower]
        if (typeof code === 'number' && Number.isFinite(code)) {
          codes.push(code)
        }
      }
      if (codes.length > 0) {
        mergedFilters.schoolType = [...new Set(codes)]
      } else {
        delete mergedFilters.schoolType
      }
      if (wantUnified && mergedFilters.isUnified === undefined) {
        mergedFilters.isUnified = true
      }
    }

    // Recommend API requires `graduationYears` as range objects `[{ minGraduationYear, maxGraduationYear }]`
    if (mergedFilters.graduationYears !== undefined) {
      const normalizedGrad = normalizeZhilianGraduationYears(mergedFilters.graduationYears)
      if (normalizedGrad.length > 0) {
        mergedFilters.graduationYears = normalizedGrad
      } else {
        delete mergedFilters.graduationYears
      }
    }
  } else if (mergedFilters.graduationYears !== undefined) {
    // Search API rejects top-level `graduationYears` in `filters`; graduation year ranges belong in `workYears`.
    const normalizedGrad = normalizeZhilianGraduationYears(mergedFilters.graduationYears)
    delete mergedFilters.graduationYears
    if (normalizedGrad.length > 0) {
      const existingWorkYears = Array.isArray(mergedFilters.workYears)
        ? [...mergedFilters.workYears]
        : mergedFilters.workYears !== undefined && mergedFilters.workYears !== null && mergedFilters.workYears !== ''
          ? [mergedFilters.workYears]
          : []
      mergedFilters.workYears = [...existingWorkYears, ...normalizedGrad]
    }
  }

  // 7. Attach `filters` only when non-empty
  if (Object.keys(mergedFilters).length > 0) {
    top.filters = mergedFilters
  }

  return top
}

const BOSS_TOP_LEVEL_KEYS = new Set([
  'filters',
  'keyword',
  'keywords',
  'query',
  'jobId',
  'encryptJobId',
  'limit',
  'maxPages',
  'startPage',
  'page',
  'continuation'
])

/**
 * Normalizes BOSS `recommend`/`search` JSON payloads so flat filter keys (e.g.
 * `{ degree: '本科及以上', schoolLevel: '985', activeness: '30天内活跃' }`)
 * are automatically placed inside `filters: { ... }` as `recruit-boss` expects.
 */
export function normalizeBossChannelInput(
  rawInput: Record<string, unknown> | undefined
): Record<string, unknown> | undefined {
  if (!rawInput || typeof rawInput !== 'object' || Array.isArray(rawInput)) return undefined
  const entries = Object.entries(rawInput).filter(([, v]) => v !== undefined)
  if (entries.length === 0) return undefined

  const top: Record<string, unknown> = {}
  const mergedFilters: Record<string, unknown> = {}
  if (rawInput.filters && typeof rawInput.filters === 'object' && !Array.isArray(rawInput.filters)) {
    Object.assign(mergedFilters, rawInput.filters as Record<string, unknown>)
  }

  for (const [k, v] of entries) {
    if (k === 'filters') continue
    if (BOSS_TOP_LEVEL_KEYS.has(k)) {
      top[k] = v
    } else {
      mergedFilters[k] = v
    }
  }

  // Never allow jobId/encryptJobId inside filters (rejected by BOSS recommend/search validator)
  delete mergedFilters.jobId
  delete mergedFilters.encryptJobId

  if (Object.keys(mergedFilters).length > 0) {
    top.filters = mergedFilters
  }
  return Object.keys(top).length > 0 ? top : undefined
}

const FIFTYONEJOB_TOP_LEVEL_KEYS = new Set([
  'filters',
  'jobId',
  'keyword',
  'pageIndex',
  'page',
  'pageSize',
  'limit',
  'continuation',
  'subConditionParam',
  'platformRequestId',
  'searchRequestId',
  'exposures',
  'endpoint',
  'payload'
])

/**
 * Normalizes 51job `recommend`/`search` JSON payloads so flat filter keys (e.g.
 * `{ is985: true, is211: true, isFullTime: true }`) are automatically hoisted
 * into `filters: { ... }` as `recruit-51job` `normalizeAcquisitionInput` expects.
 */
export function normalize51jobChannelInput(
  mode: 'search' | 'recommend',
  rawInput: Record<string, unknown> | undefined,
  defaults: { keyword?: string; continuation?: string; limit?: number } = {}
): Record<string, unknown> {
  const inputObj =
    rawInput && typeof rawInput === 'object' && !Array.isArray(rawInput) ? rawInput : {}
  const top: Record<string, unknown> = {}
  const mergedFilters: Record<string, unknown> = {}

  if (inputObj.filters && typeof inputObj.filters === 'object' && !Array.isArray(inputObj.filters)) {
    Object.assign(mergedFilters, inputObj.filters as Record<string, unknown>)
  }

  for (const [k, v] of Object.entries(inputObj)) {
    if (v === undefined || k === 'filters') continue
    if (FIFTYONEJOB_TOP_LEVEL_KEYS.has(k)) {
      top[k] = v
    } else if (mode === 'search' && (k === 'keywords' || k === 'query')) {
      if (!top.keyword) top.keyword = String(v)
    } else {
      mergedFilters[k] = v
    }
  }

  if (mode === 'search' && defaults.keyword && !top.keyword) {
    top.keyword = defaults.keyword
  }
  if (defaults.continuation && !top.continuation) {
    top.continuation = defaults.continuation
  }
  if (defaults.limit !== undefined && top.limit === undefined) {
    top.limit = defaults.limit
  }
  if (Object.keys(mergedFilters).length > 0) {
    top.filters = mergedFilters
  }
  return top
}

export function classifyPlatformSignal(
  platform: PlatformId,
  combinedText: string,
  exitCode: number,
  payload: Record<string, unknown> | null = null,
  subcommand?: string
): LiepinSignalClassification {
  const base = classifyLiepinSignal(combinedText, exitCode, payload, platform, subcommand)
  if (platform === 'liepin') return base
  const label =
    platform === 'boss' ? 'BOSS直聘' : platform === 'zhilian' ? '智联招聘' : '前程无忧'
  return {
    ...base,
    chineseReason: base.chineseReason.replace(/猎聘/g, label),
    ...(base.remediation ? { remediation: base.remediation.replace(/猎聘/g, label) } : {})
  }
}

const ZHILIAN_SOURCING_CACHE_MAX_ENTRIES = 5000
const ZHILIAN_SOURCING_CACHE_TTL_MS = 30 * 24 * 60 * 60 * 1000
const ZHILIAN_ARTIFACT_RECOVERY_MAX_FILES = 400
const ZHILIAN_ARTIFACT_RECOVERY_MAX_BYTES = 16 * 1024 * 1024

interface ZhilianSourcingCacheEntry {
  sourceFile: string
  sourceIndex: number
  jobNumber: string
  api: 'recommend' | 'search'
  uid?: string
  resumeNumber?: string
  resumeLanguage?: string
  resumeK?: string
  resumeT?: string
  resumeVersion?: string
  updatedAt: string
}

type HydrateZhilianContactResult =
  | { ok: true; payload: Record<string, unknown> }
  | {
      ok: false
      errorCode: 'ZHILIAN_GREET_CONTEXT_MISSING' | 'ZHILIAN_CONTACT_CONTEXT_MISSING'
      errorMessage: string
      remediation: string
      missingFields: string[]
      diagnostics: Record<string, unknown>
    }

function extractZhilianSourcingCandidateIds(cand: Record<string, unknown>): {
  uid: string
  resumeNumber: string
  resumeLanguage: string
  resumeK: string
  resumeT: string
  resumeVersion: string
  keys: string[]
} {
  const userObj = isPlainRecord(cand.user) ? cand.user : null
  const resumeObj = isPlainRecord(cand.resume) ? cand.resume : null
  const readClean = (val: unknown): string => {
    if (val === undefined || val === null) return ''
    return String(val).trim()
  }
  const uidCandidates = [
    cand.userMasterId,
    cand.userId,
    cand.uid,
    userObj?.userMasterId,
    userObj?.userId,
    userObj?.id
  ]
    .map(readClean)
    .filter(Boolean)
  const resumeCandidates = [
    cand.resumeNumber,
    cand.resumeId,
    cand.number,
    resumeObj?.resumeNumber,
    resumeObj?.number
  ]
    .map(readClean)
    .filter(Boolean)
  const extraCandidates = [cand.candidateRef].map(readClean).filter(Boolean)
  const resumeLanguage =
    [cand.resumeLanguage, cand.language, resumeObj?.resumeLanguage, resumeObj?.language]
      .map(readClean)
      .find(Boolean) ?? ''
  const resumeK =
    [cand.resumeK, cand.k, resumeObj?.resumeK, resumeObj?.k].map(readClean).find(Boolean) ?? ''
  const resumeT =
    [cand.resumeT, cand.t, resumeObj?.resumeT, resumeObj?.t].map(readClean).find(Boolean) ?? ''
  const resumeVersion =
    [cand.resumeVersion, resumeObj?.resumeVersion].map(readClean).find(Boolean) ?? ''
  const preferredUid = uidCandidates.find((v) => /^\d+$/.test(v)) ?? uidCandidates[0] ?? ''
  const keys = [...new Set([...uidCandidates, ...resumeCandidates, ...extraCandidates])]
  return {
    uid: preferredUid,
    resumeNumber: resumeCandidates[0] ?? '',
    resumeLanguage,
    resumeK,
    resumeT,
    resumeVersion,
    keys
  }
}

export function extractBossSecurityIdFromMessages(
  messages: ReadonlyArray<Record<string, unknown>>
): string | null {
  const readValidSecId = (val: unknown): string | null => {
    if (typeof val !== 'string') return null
    const trimmed = val.trim()
    return trimmed && !/^\d+$/.test(trimmed) ? trimmed : null
  }
  // Pass 1 (highest priority): latest attachment-invite dialog message (body.dialog.type === 2 / aid=41)
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i]
    if (!isPlainRecord(msg)) continue
    const body = isPlainRecord(msg.body) ? msg.body : null
    const dialog = isPlainRecord(body?.dialog) ? body.dialog : null
    if (!dialog) continue
    const dialogType = dialog.type
    const isAttachmentInviteDialog =
      dialogType === 2 ||
      dialogType === '2' ||
      String(dialog.url ?? dialog.actionUrl ?? dialog.text ?? '').includes('aid=41') ||
      /附件简历|简历附件/.test(String(dialog.title ?? dialog.text ?? ''))
    if (!isAttachmentInviteDialog) continue
    const secId =
      readValidSecId(msg.securityId) ??
      readValidSecId(body?.securityId) ??
      readValidSecId(dialog.securityId)
    if (secId) return secId
  }
  // Pass 2 (fallback): latest message carrying a non-empty non-numeric securityId
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i]
    if (!isPlainRecord(msg)) continue
    const body = isPlainRecord(msg.body) ? msg.body : null
    const secId = readValidSecId(msg.securityId) ?? readValidSecId(body?.securityId)
    if (secId) return secId
  }
  return null
}

function extractBossSecurityIdFromPayload(raw: unknown): string | null {
  const readValidSecId = (val: unknown): string | null => {
    if (typeof val !== 'string') return null
    const trimmed = val.trim()
    return trimmed && !/^\d+$/.test(trimmed) ? trimmed : null
  }
  if (!isPlainRecord(raw)) return null
  const direct = readValidSecId(raw.securityId)
  if (direct) return direct
  for (const nestedKey of ['candidate', 'conversation', 'invite', 'raw', 'geekCard', 'friend']) {
    const nested = raw[nestedKey]
    if (!isPlainRecord(nested)) continue
    const hit = readValidSecId(nested.securityId)
    if (hit) return hit
  }
  return null
}

function extractZhilianSourcingListAndJob(
  parsed: Record<string, unknown>
): { list: Array<Record<string, unknown>>; jobNumber: string } {
  const resp = isPlainRecord(parsed.response) ? parsed.response : null
  const respData = isPlainRecord(resp?.data)
    ? resp.data
    : isPlainRecord(parsed.data)
      ? parsed.data
      : null
  const rawList = Array.isArray(respData?.list)
    ? respData.list
    : Array.isArray(parsed.list)
      ? parsed.list
      : Array.isArray(parsed.cards)
        ? parsed.cards
        : Array.isArray(parsed.items)
          ? parsed.items
          : []
  const list = rawList.filter((item): item is Record<string, unknown> => isPlainRecord(item))
  const reqObj = isPlainRecord(parsed.request) ? parsed.request : null
  const scopeObj = isPlainRecord(reqObj?.scope) ? reqObj.scope : null
  const jobNumber = String(
    scopeObj?.jobNumber ?? reqObj?.jobNumber ?? parsed.jobNumber ?? parsed.jobId ?? ''
  ).trim()
  return { list, jobNumber }
}

export function buildGreetingTooLongCliResult(
  platform: PlatformId,
  validation: ChannelGreetLengthValidationResult
): CliExecutionResult<Record<string, unknown>> {
  const msg =
    validation.message ||
    `首聊打招呼语过长（当前 ${validation.length} 字，超过代码硬上限 ${validation.maxChars} 字）：请精简重写为 ${validation.recommendedRange} 字后重试，严禁生硬截断。`
  const remediation =
    '请将首聊打招呼语精简重写为 35–60 字（1~2 句自然口语：点出 1 个最核心匹配亮点 + 礼貌邀聊/索要简历附件）后重试，严禁生硬截断。'
  const signal: LiepinSignalClassification = {
    exitCode: 3,
    category: 'business_error',
    kind: 'business_error',
    isRiskBlocked: false,
    isAuthLost: false,
    retryable: false,
    code: GREETING_TOO_LONG_ERROR_CODE,
    chineseReason: msg,
    remediation
  }
  return {
    ok: false,
    exitCode: 3,
    category: 'business_error',
    data: {
      retryable: false,
      platform,
      action: 'greet',
      errorCode: GREETING_TOO_LONG_ERROR_CODE,
      ...(validation.field ? { field: validation.field } : {}),
      length: validation.length,
      maxChars: validation.maxChars,
      recommendedRange: validation.recommendedRange,
      remediation
    },
    errorCode: GREETING_TOO_LONG_ERROR_CODE,
    errorMessage: msg,
    rawStdout: '',
    rawStderr: msg,
    signal,
    durationMs: 0,
    subcommand: 'greet'
  }
}

export function buildMessageTooLongCliResult(
  platform: PlatformId,
  validation: SendMessageLengthValidationResult
): CliExecutionResult<Record<string, unknown>> {
  const msg =
    validation.message ||
    `沟通消息过长（当前 ${validation.length} 字，超过代码硬上限 ${validation.maxChars} 字）：请精简重写至 ${validation.recommendedRange} 字以内后重试，严禁生硬截断。`
  const remediation =
    '请将沟通消息精简重写至 80 字以内（最多 1~2 句自然站内口语，硬上限 140 字）后重试，严禁发送超长模板墙或生硬截断。'
  const signal: LiepinSignalClassification = {
    exitCode: 3,
    category: 'business_error',
    kind: 'business_error',
    isRiskBlocked: false,
    isAuthLost: false,
    retryable: false,
    code: MESSAGE_TOO_LONG_ERROR_CODE,
    chineseReason: msg,
    remediation
  }
  return {
    ok: false,
    exitCode: 3,
    category: 'business_error',
    data: {
      retryable: false,
      platform,
      action: 'send',
      errorCode: MESSAGE_TOO_LONG_ERROR_CODE,
      ...(validation.field ? { field: validation.field } : {}),
      length: validation.length,
      maxChars: validation.maxChars,
      recommendedRange: validation.recommendedRange,
      remediation
    },
    errorCode: MESSAGE_TOO_LONG_ERROR_CODE,
    errorMessage: msg,
    rawStdout: '',
    rawStderr: msg,
    signal,
    durationMs: 0,
    subcommand: 'send'
  }
}

export function buildOffPlatformSolicitationBlockedCliResult(
  platform: PlatformId,
  action: OutboundMessageAction,
  validation: OffPlatformSolicitationValidationResult | OutboundMessagePolicyValidationResult
): CliExecutionResult<Record<string, unknown>> {
  const msg =
    validation.message ||
    '防引流合规门禁拦截（OFF_PLATFORM_SOLICITATION_BLOCKED）：严禁在自动打招呼或发消息中引导候选人加微信、留电话/手机号或使用第三方工具。'
  const remediation =
    '请删除所有加微信/留电话/手机号/WPS/转 Word 等站外引流表述，改用纯站内合规话术或平台原生「索要附件简历」功能后重试。'
  const signal: LiepinSignalClassification = {
    exitCode: 3,
    category: 'business_error',
    kind: 'business_error',
    isRiskBlocked: false,
    isAuthLost: false,
    retryable: false,
    code: OFF_PLATFORM_SOLICITATION_BLOCKED_ERROR_CODE,
    chineseReason: msg,
    remediation
  }
  return {
    ok: false,
    exitCode: 3,
    category: 'business_error',
    data: {
      retryable: false,
      platform,
      action,
      errorCode: OFF_PLATFORM_SOLICITATION_BLOCKED_ERROR_CODE,
      ...(validation.field ? { field: validation.field } : {}),
      ...(validation.matchedRule ? { matchedRule: validation.matchedRule } : {}),
      ...(validation.matchedSnippet ? { matchedSnippet: validation.matchedSnippet } : {}),
      remediation
    },
    errorCode: OFF_PLATFORM_SOLICITATION_BLOCKED_ERROR_CODE,
    errorMessage: msg,
    rawStdout: '',
    rawStderr: msg,
    signal,
    durationMs: 0,
    subcommand: action
  }
}

export function buildOutboundMessagePolicyBlockedCliResult(
  platform: PlatformId,
  validation: OutboundMessagePolicyValidationResult
): CliExecutionResult<Record<string, unknown>> {
  if (validation.code === OFF_PLATFORM_SOLICITATION_BLOCKED_ERROR_CODE) {
    return buildOffPlatformSolicitationBlockedCliResult(platform, validation.action, validation)
  }
  if (validation.code === MESSAGE_TOO_LONG_ERROR_CODE) {
    return buildMessageTooLongCliResult(platform, {
      ok: false,
      normalizedText: '',
      length: validation.length ?? 0,
      maxChars: 140,
      recommendedMaxChars: 80,
      recommendedRange: '<=80',
      code: MESSAGE_TOO_LONG_ERROR_CODE,
      message: validation.message,
      field: validation.field
    })
  }
  return buildGreetingTooLongCliResult(platform, {
    ok: false,
    normalizedText: '',
    length: validation.length ?? 0,
    maxChars: 75,
    recommendedMinChars: 35,
    recommendedMaxChars: 60,
    recommendedRange: '35-60',
    code: GREETING_TOO_LONG_ERROR_CODE,
    message: validation.message,
    field: validation.field
  })
}

export class NodeCliRunner {
  private nodeBinaryPath: string
  private recruitingSkillsPath: string
  private hrWorkspace: string
  private sessionFilePath?: string
  private readonly platformSessionPaths = new Map<PlatformId, string>()
  private readonly slotSessionPaths = new Map<ChannelSlotKey, string>()
  private readonly slotConfigs = new Map<ChannelSlotKey, ResolvedChannelAccountSlot>()
  private readonly slotContext = new AsyncLocalStorage<ResolvedChannelAccountSlot>()
  private readonly callerSignalContext = new AsyncLocalStorage<AbortSignal>()
  private readonly lastCliActivityAt = new Map<PlatformId, number>()
  private readonly activeCliCounts = new Map<PlatformId, number>()
  private readonly lastInboxBaselineAt = new Map<string, number>()
  private readonly lastChannelQuotaByScope = new Map<
    string,
    { res: CliExecutionResult<LiepinQuotaData>; atMs: number }
  >()
  private readonly defaultTimeoutMs: number
  private readonly explicitMaxTimeoutMs?: number
  private readonly gracefulKillMs: number
  private readonly hasCustomDefaultTimeout: boolean
  private readonly minReadIntervalMs: number
  private readonly autoMarkReadEnabled: boolean
  private readonly autoMarkReadDedupMs: number
  private readonly autoMarkReadTimeoutMs: number
  private readonly autoMarkReadFailureThreshold: number
  private readonly autoMarkReadBackoffMs: number
  private readonly autoReconcileEnabled: boolean
  private readonly autoReconcileDelayMs: number
  private readonly tier1AutoReconcileEnabled: boolean
  private readonly platformStateRoot: string | null
  private readonly isPidAlive: (pid: number) => boolean
  private readonly sleepFn: (ms: number) => Promise<void>
  private beforeExecuteSlotHook?: (
    platform: PlatformId,
    slotKey: ChannelSlotKey,
    subcommand: string
  ) => Promise<void> | void
  onDuplicateOutbound?: () => void
  private beforeSpawnSlotHook?: (
    platform: PlatformId,
    slotKey: ChannelSlotKey,
    subcommand: string
  ) => Promise<void> | void
  private readonly isPlatformDisabledFn?: (platform: PlatformId) => boolean
  private readonly getDisabledPlatformsFn?: () => readonly PlatformId[]
  private readonly enableBossAttachmentNetworkFallback: boolean
  private readonly now: () => number
  private readonly executor: CommandExecutor
  private readonly platformQueues = new Map<ChannelSlotKey, Promise<void>>()
  private readonly platformQueueCounts = new Map<ChannelSlotKey, number>()
  private readonly platformQueuedWaits = new Map<ChannelSlotKey, number>()
  private readonly platformMutexContext = new AsyncLocalStorage<ReadonlySet<ChannelSlotKey>>()
  private readonly pacingCheckedMtimeByPath = new Map<string, number>()
  private readonly activeAbortControllers = new Map<ChannelSlotKey, AbortController>()
  private readonly lastThrottledRunByPlatform = new Map<ChannelSlotKey, number>()
  private readonly inAutoMarkReadKeys = new Set<string>()
  private readonly lastAutoMarkReadAt = new Map<string, number>()
  private readonly autoMarkReadFailureState = new Map<
    string,
    { consecutiveFailures: number; pausedUntil: number }
  >()
  private readonly zhilianAttachmentEvidenceMap = new Map<string, string>()
  private readonly zhilianAttachmentUidMap = new Map<string, string>()
  private readonly zhilianResumeToUidCache = new Map<string, string>()
  private readonly zhilianSourcingCache = new Map<string, ZhilianSourcingCacheEntry>()
  private readonly zhilianDiskCacheLoadedWorkspaces = new Set<string>()
  private readonly zhilianConversationCache = new Map<
    string,
    {
      sourceFile: string
      sourceIndex: number
      jobNumber: string
      sessionId: string
      resumeNumber?: string
      resumeLanguage?: string
    }
  >()
  private readonly zhilianSearchCursors = new Map<
    string,
    {
      lastPage: number
      pageSize: number
      fetchedOffset: number
      totalCount: number | null
      foundTotal: number | null
      hardExhausted: boolean
      exhaustedReason?: 'platform_hard_end' | 'inferred_end' | null
      hit1000Cap: boolean
      sortMode: string
    }
  >()
  private readonly zhilianResumeFileCache = new Map<string, string>()
  private readonly zhilianHistoryCache = new Map<
    string,
    { historyFile: string; messages: Array<Record<string, unknown>>; cachedAt: number }
  >()
  private bossCacheClock = 0
  private readonly bossCandidateCache = new Map<
    string,
    {
      candidate: Record<string, unknown>
      source: 'recommend' | 'search'
      jobId: string
      updatedAtMs?: number
    }
  >()
  private readonly bossConversationCache = new Map<string, Record<string, unknown>>()
  private readonly bossConversationMeta = new Map<
    string,
    { updatedAtMs: number; source: string }
  >()
  private readonly bossHistoryCache = new Map<string, Array<Record<string, unknown>>>()
  private readonly bossRecentHistoryProof = new Map<
    string,
    { historyComplete: boolean; count: number; observedAt: number }
  >()
  private readonly bossWriteTargetByRequestId = new Map<
    string,
    { uid: string; friendSource: number; operation: string }
  >()
  private autoReconciledNotSentCount = 0
  private readonly autoReconcileAuditLog: Array<{
    at: string
    platform: PlatformId
    requestId: string
    operation: string
    reasonCode: string
    settled: boolean
    historyComplete: boolean
    historyCount: number
  }> = []
  private readonly bossDiskCacheLoadedWorkspaces = new Set<string>()
  private executionObserver:
    | ((event: {
        platform: PlatformId
        accountSlotId: string
        subcommand?: string
        result: CliExecutionResult<unknown>
        isAutoMarkRead?: boolean
        isInternalRecoveryProbe?: boolean
      }) => void)
    | null = null
  private autoMarkReadThreadGuard:
    | ((ctx: {
        platform: PlatformId
        accountId: string
        targetId: string
        action: 'download' | 'send'
      }) => Promise<{ allowed: boolean; reason?: string }> | { allowed: boolean; reason?: string })
    | null = null

  setAutoMarkReadThreadGuard(
    guard:
      | ((ctx: {
          platform: PlatformId
          accountId: string
          targetId: string
          action: 'download' | 'send'
        }) => Promise<{ allowed: boolean; reason?: string }> | { allowed: boolean; reason?: string })
      | null
  ): void {
    this.autoMarkReadThreadGuard = guard
  }

  /**
   * Read-only zero-network Zhilian `resumeNumber / sessionId -> uid` lookup scoped strictly to active account slot.
   */
  lookupZhilianUidAlias(aliasOrResumeNumber: string): string | null {
    const clean = aliasOrResumeNumber.trim()
    if (!clean) return null
    return this.zhilianResumeToUidCache.get(this.scopedCacheKey('zhilian', clean)) ?? null
  }

  /**
   * Item #720 R4-P1-1: Guarded Zhilian alias cache writer — never overwrites an existing
   * alias already mapped to a different candidate UID in the active slot.
   */
  private setZhilianAliasCacheGuarded(alias: string, uid: string): boolean {
    const cleanAlias = alias.trim()
    const cleanUid = uid.trim()
    if (!cleanAlias || !cleanUid || cleanAlias === cleanUid) return false
    const key = this.scopedCacheKey('zhilian', cleanAlias)
    const existingUid = this.zhilianResumeToUidCache.get(key)
    if (existingUid && existingUid !== cleanUid) {
      return false
    }
    this.zhilianResumeToUidCache.set(key, cleanUid)
    return true
  }

  /**
   * Item #720 R4-P1-1: Evicts a conflicting/poisoned Zhilian alias entry from the active slot's
   * volatile in-memory caches when persistent stores (`TalentPoolStore` / `InboxReconcileStore`)
   * show that alias belongs to a different candidate.
   */
  evictZhilianSlotAlias(alias: string, conflictingUid?: string): void {
    const cleanAlias = alias.trim()
    if (!cleanAlias) return
    const key = this.scopedCacheKey('zhilian', cleanAlias)
    const existingUid = this.zhilianResumeToUidCache.get(key)
    if (!conflictingUid || existingUid === conflictingUid) {
      this.zhilianResumeToUidCache.delete(key)
      this.zhilianConversationCache.delete(key)
    }
  }

  /**
   * Exports all cached Zhilian aliases (`resumeNumber/sessionId -> uid`) for the active account slot only.
   */
  exportZhilianSlotAliases(): Map<string, string> {
    const out = new Map<string, string>()
    const prefix = `${this.resolveActiveSlotKey('zhilian')}::`
    for (const [scopedKey, uid] of this.zhilianResumeToUidCache.entries()) {
      if (scopedKey.startsWith(prefix)) {
        const rawAlias = scopedKey.slice(prefix.length)
        if (rawAlias) out.set(rawAlias, uid)
      }
    }
    return out
  }

  setExecutionObserver(
    observer:
      | ((event: {
          platform: PlatformId
          accountSlotId: string
          subcommand?: string
          result: CliExecutionResult<unknown>
          isAutoMarkRead?: boolean
          isInternalRecoveryProbe?: boolean
        }) => void)
      | null
  ): void {
    this.executionObserver = observer
  }

  private notifyExecutionObserver(
    platform: PlatformId,
    result: CliExecutionResult<unknown>,
    options: { isAutoMarkRead?: boolean; isInternalRecoveryProbe?: boolean } = {}
  ): void {
    if (!this.executionObserver) return
    const activeSlot = this.slotContext.getStore()
    const accountSlotId =
      activeSlot && activeSlot.platform === platform && activeSlot.accountId
        ? activeSlot.accountId
        : DEFAULT_ACCOUNT_SLOT_ID
    try {
      this.executionObserver({
        platform,
        accountSlotId,
        subcommand: result.subcommand,
        result,
        ...(options.isAutoMarkRead ? { isAutoMarkRead: true } : {}),
        ...(options.isInternalRecoveryProbe ? { isInternalRecoveryProbe: true } : {})
      })
    } catch {
      // Telemetry observer must never disrupt CLI execution
    }
  }

  registerAccountSlot(slot: ResolvedChannelAccountSlot): void {
    this.slotConfigs.set(slot.slotKey, { ...slot })
    if (slot.sessionPath) {
      this.slotSessionPaths.set(slot.slotKey, path.resolve(expandHomeDir(slot.sessionPath)))
    }
  }

  unregisterAccountSlot(slotKey: ChannelSlotKey): void {
    this.slotConfigs.delete(slotKey)
    this.slotSessionPaths.delete(slotKey)
    this.abortActive(slotKey)
  }

  runWithAccountSlot<T>(
    slot: ResolvedChannelAccountSlot,
    task: () => Promise<T>
  ): Promise<T> {
    this.registerAccountSlot(slot)
    return this.slotContext.run(slot, task)
  }

  runWithAbortSignal<T>(
    signal: AbortSignal | undefined,
    task: () => Promise<T>
  ): Promise<T> {
    if (!signal) return task()
    const existing = this.callerSignalContext.getStore()
    const combined = existing ? AbortSignal.any([existing, signal]) : signal
    return this.callerSignalContext.run(combined, task)
  }

  resolveActiveSlot(
    platform: PlatformId,
    accountId?: string
  ): ResolvedChannelAccountSlot | null {
    if (accountId) {
      return this.slotConfigs.get(makeChannelSlotKey(platform, accountId)) ?? null
    }
    const ctxSlot = this.slotContext.getStore()
    if (ctxSlot && ctxSlot.platform === platform) {
      return ctxSlot
    }
    return this.slotConfigs.get(makeChannelSlotKey(platform, DEFAULT_ACCOUNT_SLOT_ID)) ?? null
  }

  resolveActiveSlotKey(platform: PlatformId, accountId?: string): ChannelSlotKey {
    if (accountId) {
      return makeChannelSlotKey(platform, accountId)
    }
    const ctxSlot = this.slotContext.getStore()
    if (ctxSlot && ctxSlot.platform === platform) {
      return ctxSlot.slotKey
    }
    return makeChannelSlotKey(platform, DEFAULT_ACCOUNT_SLOT_ID)
  }

  private resolveEffectiveWorkspaceDir(
    platform: PlatformId,
    explicitWorkspaceDir?: string
  ): string {
    if (explicitWorkspaceDir) {
      return path.resolve(expandHomeDir(explicitWorkspaceDir))
    }
    const activeSlot = this.resolveActiveSlot(platform)
    if (activeSlot?.workspaceDir) {
      return path.resolve(expandHomeDir(activeSlot.workspaceDir))
    }
    return this.hrWorkspace
  }

  private scopedCacheKey(platform: PlatformId, rawKey: string): string {
    return `${this.resolveActiveSlotKey(platform)}::${rawKey}`
  }

  private zhilianSafeSlotSegment(): string {
    const activeSlot = this.resolveActiveSlot('zhilian')
    const slotId = activeSlot?.accountId?.trim() || DEFAULT_ACCOUNT_SLOT_ID
    return slotId.replace(/[^a-zA-Z0-9_-]/g, '_') || DEFAULT_ACCOUNT_SLOT_ID
  }

  private zhilianArtifactRelDir(targetWs: string): string {
    const activeSlot = this.resolveActiveSlot('zhilian')
    const isSharedSecondaryWorkspace = Boolean(
      activeSlot &&
        activeSlot.accountId !== DEFAULT_ACCOUNT_SLOT_ID &&
        path.resolve(targetWs) === path.resolve(this.hrWorkspace)
    )
    if (isSharedSecondaryWorkspace) {
      return path.join('招聘档案', 'zhilian', 'runs', '_dsh-artifacts', 'slots', this.zhilianSafeSlotSegment())
    }
    return path.join('招聘档案', 'zhilian', 'runs', '_dsh-artifacts')
  }

  private zhilianSourcingDiskCachePath(workspaceDir?: string): string {
    const targetWs = this.resolveEffectiveWorkspaceDir('zhilian', workspaceDir)
    const activeSlot = this.resolveActiveSlot('zhilian')
    const slotId = activeSlot?.accountId?.trim() || DEFAULT_ACCOUNT_SLOT_ID
    const filename =
      slotId === DEFAULT_ACCOUNT_SLOT_ID
        ? '_dsh-zhilian-sourcing-cache.json'
        : `_dsh-zhilian-sourcing-cache-${this.zhilianSafeSlotSegment()}.json`
    return path.join(targetWs, '招聘档案', 'zhilian', 'runs', filename)
  }

  private resolveZhilianStateRootForCache(): string | null {
    const activeSlot = this.resolveActiveSlot('zhilian')
    if (activeSlot?.stateRoot && activeSlot.stateRoot.trim()) {
      return path.resolve(expandHomeDir(activeSlot.stateRoot))
    }
    return null
  }

  private async ensureZhilianSourcingDiskCacheLoaded(workspaceDir?: string): Promise<void> {
    const slotKey = this.resolveActiveSlotKey('zhilian')
    const expectedStateRoot = this.resolveZhilianStateRootForCache()
    const cachePath = this.zhilianSourcingDiskCachePath(workspaceDir)
    const scopeKey = `${slotKey}:${expectedStateRoot ?? ''}:${cachePath}`
    if (this.zhilianDiskCacheLoadedWorkspaces.has(scopeKey)) return
    this.zhilianDiskCacheLoadedWorkspaces.add(scopeKey)
    try {
      const raw = await fs.readFile(cachePath, 'utf8')
      const parsed = JSON.parse(raw) as unknown
      if (!isPlainRecord(parsed)) return
      if (typeof parsed.slotKey === 'string' && parsed.slotKey.trim() && parsed.slotKey !== slotKey) {
        return
      }
      const fileStateRoot =
        typeof parsed.stateRoot === 'string' && parsed.stateRoot.trim()
          ? path.resolve(expandHomeDir(parsed.stateRoot))
          : null
      if (fileStateRoot !== expectedStateRoot) {
        return
      }
      const now = Date.now()
      const entries = Array.isArray(parsed.entries) ? parsed.entries : []
      for (const item of entries) {
        if (!isPlainRecord(item)) continue
        const sourceFile = typeof item.sourceFile === 'string' ? item.sourceFile.trim() : ''
        const sourceIndex =
          typeof item.sourceIndex === 'number' && Number.isInteger(item.sourceIndex)
            ? item.sourceIndex
            : -1
        const jobNumber = typeof item.jobNumber === 'string' ? item.jobNumber.trim() : ''
        const api: 'recommend' | 'search' = item.api === 'search' ? 'search' : 'recommend'
        const updatedAt =
          typeof item.updatedAt === 'string' && item.updatedAt.trim()
            ? item.updatedAt.trim()
            : new Date(now).toISOString()
        const updatedMs = Date.parse(updatedAt)
        if (!sourceFile || sourceIndex < 0) continue
        if (Number.isFinite(updatedMs) && now - updatedMs > ZHILIAN_SOURCING_CACHE_TTL_MS) {
          continue
        }
        const uid = typeof item.uid === 'string' && item.uid.trim() ? item.uid.trim() : undefined
        const resumeNumber =
          typeof item.resumeNumber === 'string' && item.resumeNumber.trim()
            ? item.resumeNumber.trim()
            : undefined
        const resumeLanguage =
          item.resumeLanguage !== undefined &&
          item.resumeLanguage !== null &&
          String(item.resumeLanguage).trim()
            ? String(item.resumeLanguage).trim()
            : undefined
        const resumeK =
          typeof item.resumeK === 'string' && item.resumeK.trim() ? item.resumeK.trim() : undefined
        const resumeT =
          item.resumeT !== undefined && item.resumeT !== null && String(item.resumeT).trim()
            ? String(item.resumeT).trim()
            : undefined
        const resumeVersion =
          item.resumeVersion !== undefined &&
          item.resumeVersion !== null &&
          String(item.resumeVersion).trim()
            ? String(item.resumeVersion).trim()
            : undefined
        const entry: ZhilianSourcingCacheEntry = {
          sourceFile,
          sourceIndex,
          jobNumber,
          api,
          ...(uid ? { uid } : {}),
          ...(resumeNumber ? { resumeNumber } : {}),
          ...(resumeLanguage ? { resumeLanguage } : {}),
          ...(resumeK ? { resumeK } : {}),
          ...(resumeT ? { resumeT } : {}),
          ...(resumeVersion ? { resumeVersion } : {}),
          updatedAt
        }
        const rawKeys = Array.isArray(item.keys) ? item.keys : []
        const allKeys = new Set<string>()
        for (const k of [...rawKeys, uid, resumeNumber]) {
          if (k !== undefined && k !== null && String(k).trim()) {
            allKeys.add(String(k).trim())
          }
        }
        for (const key of allKeys) {
          const scoped = this.scopedCacheKey('zhilian', key)
          if (!this.zhilianSourcingCache.has(scoped)) {
            this.zhilianSourcingCache.set(scoped, entry)
          }
        }
      }
    } catch {
      // Cache file does not exist yet or is unreadable; ignore cleanly
    }
  }

  private async persistZhilianSourcingDiskCache(workspaceDir?: string): Promise<void> {
    if (this.executor !== defaultCommandExecutor) return
    await this.ensureZhilianSourcingDiskCacheLoaded(workspaceDir)
    const slotKey = this.resolveActiveSlotKey('zhilian')
    const slotPrefix = `${slotKey}::`
    const cachePath = this.zhilianSourcingDiskCachePath(workspaceDir)
    const expectedStateRoot = this.resolveZhilianStateRootForCache()
    const now = Date.now()

    const grouped = new Map<
      string,
      { entry: ZhilianSourcingCacheEntry; keys: Set<string>; updatedMs: number }
    >()
    for (const [scopedKey, entry] of this.zhilianSourcingCache.entries()) {
      if (!scopedKey.startsWith(slotPrefix)) continue
      const rawKey = scopedKey.slice(slotPrefix.length).trim()
      if (!rawKey || !entry.sourceFile || entry.sourceIndex < 0) continue
      const updatedMs = Date.parse(entry.updatedAt)
      if (Number.isFinite(updatedMs) && now - updatedMs > ZHILIAN_SOURCING_CACHE_TTL_MS) {
        this.zhilianSourcingCache.delete(scopedKey)
        continue
      }
      const dedupKey = `${entry.sourceFile}#${entry.sourceIndex}#${entry.jobNumber}#${entry.api}`
      const existing = grouped.get(dedupKey)
      if (existing) {
        existing.keys.add(rawKey)
        if (entry.uid) existing.keys.add(entry.uid)
        if (entry.resumeNumber) existing.keys.add(entry.resumeNumber)
        if (Number.isFinite(updatedMs) && updatedMs > existing.updatedMs) {
          existing.entry = entry
          existing.updatedMs = updatedMs
        }
      } else {
        const keys = new Set<string>([rawKey])
        if (entry.uid) keys.add(entry.uid)
        if (entry.resumeNumber) keys.add(entry.resumeNumber)
        grouped.set(dedupKey, {
          entry,
          keys,
          updatedMs: Number.isFinite(updatedMs) ? updatedMs : now
        })
      }
    }

    const sorted = [...grouped.values()]
      .sort((a, b) => a.updatedMs - b.updatedMs)
      .slice(-ZHILIAN_SOURCING_CACHE_MAX_ENTRIES)
      .map(({ entry, keys }) => ({
        keys: [...keys],
        ...(entry.uid ? { uid: entry.uid } : {}),
        ...(entry.resumeNumber ? { resumeNumber: entry.resumeNumber } : {}),
        ...(entry.resumeLanguage ? { resumeLanguage: entry.resumeLanguage } : {}),
        ...(entry.resumeK ? { resumeK: entry.resumeK } : {}),
        ...(entry.resumeT ? { resumeT: entry.resumeT } : {}),
        ...(entry.resumeVersion ? { resumeVersion: entry.resumeVersion } : {}),
        sourceFile: entry.sourceFile,
        sourceIndex: entry.sourceIndex,
        jobNumber: entry.jobNumber,
        api: entry.api,
        updatedAt: entry.updatedAt
      }))

    try {
      await writeJsonFileAtomically0600(cachePath, {
        version: 1,
        slotKey,
        stateRoot: expectedStateRoot,
        updatedAt: new Date(now).toISOString(),
        entries: sorted
      })
    } catch {
      // Non-fatal best-effort cache persistence
    }
  }

  private resolveWorkspaceFilePath(targetWs: string, filePath: string): string {
    const trimmed = filePath.trim()
    return path.isAbsolute(trimmed) ? path.resolve(trimmed) : path.resolve(targetWs, trimmed)
  }

  private async isExistingRegularFile(absPath: string): Promise<boolean> {
    try {
      const stat = await fs.stat(absPath)
      return stat.isFile() && stat.size <= ZHILIAN_ARTIFACT_RECOVERY_MAX_BYTES
    } catch {
      return false
    }
  }

  private async verifyZhilianSourcingFileEntry(
    targetWs: string,
    candidateKeySet: ReadonlySet<string>,
    entry: { sourceFile: string; sourceIndex: number; jobNumber: string; api?: 'recommend' | 'search' },
    preferredJobNumber?: string
  ): Promise<
    | {
        valid: true
        sourceFile: string
        sourceIndex: number
        jobNumber: string
        api: 'recommend' | 'search'
        uid: string
        resumeNumber: string
        resumeLanguage: string
        resumeK: string
        resumeT: string
        resumeVersion: string
        keys: string[]
      }
    | { valid: false; reason: 'missing_file' | 'invalid_json' | 'index_mismatch' | 'missing_job_number' }
  > {
    const absFile = this.resolveWorkspaceFilePath(targetWs, entry.sourceFile)
    if (!(await this.isExistingRegularFile(absFile))) {
      return { valid: false, reason: 'missing_file' }
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(await fs.readFile(absFile, 'utf8'))
    } catch {
      return { valid: false, reason: 'invalid_json' }
    }
    if (!isPlainRecord(parsed)) {
      return { valid: false, reason: 'invalid_json' }
    }
    const { list, jobNumber: fileJobNumber } = extractZhilianSourcingListAndJob(parsed)
    if (entry.sourceIndex < 0 || entry.sourceIndex >= list.length) {
      return { valid: false, reason: 'index_mismatch' }
    }
    const cand = list[entry.sourceIndex]
    const extracted = extractZhilianSourcingCandidateIds(cand)
    const matched = extracted.keys.some((k) => candidateKeySet.has(k))
    if (!matched) {
      return { valid: false, reason: 'index_mismatch' }
    }
    const effectiveJobNumber = (preferredJobNumber || entry.jobNumber || fileJobNumber).trim()
    if (!effectiveJobNumber) {
      return { valid: false, reason: 'missing_job_number' }
    }
    const inferredApi: 'recommend' | 'search' =
      entry.api ?? (/^search/i.test(path.basename(absFile)) ? 'search' : 'recommend')
    return {
      valid: true,
      sourceFile: entry.sourceFile,
      sourceIndex: entry.sourceIndex,
      jobNumber: effectiveJobNumber,
      api: inferredApi,
      uid: extracted.uid,
      resumeNumber: extracted.resumeNumber,
      resumeLanguage: extracted.resumeLanguage,
      resumeK: extracted.resumeK,
      resumeT: extracted.resumeT,
      resumeVersion: extracted.resumeVersion,
      keys: extracted.keys
    }
  }

  private invalidateZhilianSourcingEntriesForSourceFile(sourceFile: string): boolean {
    const slotPrefix = `${this.resolveActiveSlotKey('zhilian')}::`
    let removed = false
    for (const [scopedKey, entry] of this.zhilianSourcingCache.entries()) {
      if (!scopedKey.startsWith(slotPrefix)) continue
      if (entry.sourceFile === sourceFile) {
        this.zhilianSourcingCache.delete(scopedKey)
        removed = true
      }
    }
    return removed
  }

  private async recoverZhilianSourcingContextFromDisk(
    targetWs: string,
    workspaceDir: string | undefined,
    candidateKeySet: ReadonlySet<string>,
    options?: {
      preferredApi?: 'recommend' | 'search'
      preferredJobNumber?: string
    }
  ): Promise<{
    sourceFile: string
    sourceIndex: number
    jobNumber: string
    api: 'recommend' | 'search'
    uid: string
    resumeNumber: string
    resumeLanguage: string
    resumeK: string
    resumeT: string
    resumeVersion: string
    keys: string[]
  } | null> {
    if (candidateKeySet.size === 0) return null
    const artifactRelDir = this.zhilianArtifactRelDir(targetWs)
    const artifactAbsDir = path.join(targetWs, artifactRelDir)
    const runsAbsDir = path.join(targetWs, '招聘档案', 'zhilian', 'runs')
    const isSharedSecondaryWorkspace =
      artifactRelDir !== path.join('招聘档案', 'zhilian', 'runs', '_dsh-artifacts')

    const candidateDirs = isSharedSecondaryWorkspace
      ? [artifactAbsDir]
      : [artifactAbsDir, runsAbsDir]

    // Item #764 P1-1 #3: Also scan 1-level-deep run subdirectories under `runs/` (e.g. `runs/<roundId>/recommend.json`)
    // so cross-round follow-up greets reliably recover sourcing files created in prior rounds!
    if (!isSharedSecondaryWorkspace) {
      try {
        const runDirents = await fs.readdir(runsAbsDir, { withFileTypes: true })
        for (const ent of runDirents) {
          if (!ent.isDirectory() || ent.name.startsWith('.')) continue
          const subPath = path.join(runsAbsDir, ent.name)
          if (subPath !== artifactAbsDir) {
            candidateDirs.push(subPath)
          }
        }
      } catch {
        // runsAbsDir may not exist yet
      }
    }

    const discoveredFiles: Array<{
      absPath: string
      relPath: string
      mtimeMs: number
      api: 'recommend' | 'search'
    }> = []
    const seenAbs = new Set<string>()

    for (const dir of candidateDirs) {
      let entries: string[]
      try {
        entries = await fs.readdir(dir)
      } catch {
        continue
      }
      for (const name of entries) {
        const lower = name.toLowerCase()
        if (!lower.endsWith('.json')) continue
        if (lower.startsWith('_dsh-') || lower.endsWith('.plan.json')) continue
        const isRecommend = lower.startsWith('recommend-') || lower === 'recommend.json' || lower.startsWith('recommend_')
        const isSearch = lower.startsWith('search-') || lower === 'search.json' || lower.startsWith('search_')
        if (!isRecommend && !isSearch) continue
        const absPath = path.join(dir, name)
        if (seenAbs.has(absPath)) continue
        seenAbs.add(absPath)
        try {
          const stat = await fs.stat(absPath)
          if (!stat.isFile() || stat.size <= 0 || stat.size > ZHILIAN_ARTIFACT_RECOVERY_MAX_BYTES) {
            continue
          }
          discoveredFiles.push({
            absPath,
            relPath: path.relative(targetWs, absPath),
            mtimeMs: stat.mtimeMs,
            api: isSearch ? 'search' : 'recommend'
          })
        } catch {
          // Skip transient/unreadable files
        }
      }
    }

    if (discoveredFiles.length === 0) return null

    // Sort newest first; prefer matching api first when caller explicitly specified source
    discoveredFiles.sort((a, b) => {
      if (options?.preferredApi) {
        const aPref = a.api === options.preferredApi ? 0 : 1
        const bPref = b.api === options.preferredApi ? 0 : 1
        if (aPref !== bPref) return aPref - bPref
      }
      return b.mtimeMs - a.mtimeMs
    })

    const boundedFiles = discoveredFiles.slice(0, ZHILIAN_ARTIFACT_RECOVERY_MAX_FILES)
    let fallbackMatch: {
      sourceFile: string
      sourceIndex: number
      jobNumber: string
      api: 'recommend' | 'search'
      uid: string
      resumeNumber: string
      resumeLanguage: string
      resumeK: string
      resumeT: string
      resumeVersion: string
      keys: string[]
      priority: number
    } | null = null

    for (const file of boundedFiles) {
      let parsed: unknown
      try {
        parsed = JSON.parse(await fs.readFile(file.absPath, 'utf8'))
      } catch {
        continue
      }
      if (!isPlainRecord(parsed)) continue
      const { list, jobNumber: fileJobNumber } = extractZhilianSourcingListAndJob(parsed)
      if (list.length === 0) continue

      for (let i = 0; i < list.length; i += 1) {
        const cand = list[i]
        const extracted = extractZhilianSourcingCandidateIds(cand)
        if (!extracted.keys.some((k) => candidateKeySet.has(k))) continue

        const candJobNumber = String(cand.jobNumber ?? '').trim()
        const resolvedFileJob = fileJobNumber || candJobNumber
        const preferredJob = options?.preferredJobNumber?.trim() || ''
        const effectiveJobNumber = preferredJob || resolvedFileJob
        if (!effectiveJobNumber) continue

        const apiMatches = !options?.preferredApi || file.api === options.preferredApi
        const jobMatches =
          !preferredJob || !resolvedFileJob || resolvedFileJob === preferredJob
        const hasTokens = Boolean(extracted.resumeK && extracted.resumeT)
        const basePriority = apiMatches && jobMatches ? 1 : jobMatches ? 2 : 3
        const priority = hasTokens ? basePriority : basePriority + 10

        if (!fallbackMatch || priority < fallbackMatch.priority) {
          fallbackMatch = {
            sourceFile: file.relPath,
            sourceIndex: i,
            jobNumber: effectiveJobNumber,
            api: file.api,
            uid: extracted.uid,
            resumeNumber: extracted.resumeNumber,
            resumeLanguage: extracted.resumeLanguage,
            resumeK: extracted.resumeK,
            resumeT: extracted.resumeT,
            resumeVersion: extracted.resumeVersion,
            keys: extracted.keys,
            priority
          }
        }
        if (priority === 1) break
      }
      if (fallbackMatch?.priority === 1) break
    }

    if (!fallbackMatch) return null

    // Warm in-memory + disk cache so follow-up calls are instant O(1) hits
    const nowIso = new Date().toISOString()
    const cacheEntry: ZhilianSourcingCacheEntry = {
      sourceFile: fallbackMatch.sourceFile,
      sourceIndex: fallbackMatch.sourceIndex,
      jobNumber: fallbackMatch.jobNumber,
      api: fallbackMatch.api,
      ...(fallbackMatch.uid ? { uid: fallbackMatch.uid } : {}),
      ...(fallbackMatch.resumeNumber ? { resumeNumber: fallbackMatch.resumeNumber } : {}),
      ...(fallbackMatch.resumeLanguage ? { resumeLanguage: fallbackMatch.resumeLanguage } : {}),
      ...(fallbackMatch.resumeK ? { resumeK: fallbackMatch.resumeK } : {}),
      ...(fallbackMatch.resumeT ? { resumeT: fallbackMatch.resumeT } : {}),
      ...(fallbackMatch.resumeVersion ? { resumeVersion: fallbackMatch.resumeVersion } : {}),
      updatedAt: nowIso
    }
    const warmKeys = new Set<string>([...fallbackMatch.keys, ...candidateKeySet])
    for (const key of warmKeys) {
      this.zhilianSourcingCache.set(this.scopedCacheKey('zhilian', key), cacheEntry)
    }
    await this.persistZhilianSourcingDiskCache(workspaceDir)

    return {
      sourceFile: fallbackMatch.sourceFile,
      sourceIndex: fallbackMatch.sourceIndex,
      jobNumber: fallbackMatch.jobNumber,
      api: fallbackMatch.api,
      uid: fallbackMatch.uid,
      resumeNumber: fallbackMatch.resumeNumber,
      resumeLanguage: fallbackMatch.resumeLanguage,
      resumeK: fallbackMatch.resumeK,
      resumeT: fallbackMatch.resumeT,
      resumeVersion: fallbackMatch.resumeVersion,
      keys: fallbackMatch.keys
    }
  }

  private async indexZhilianSourcingCards(
    kind: 'recommend' | 'search',
    data: Record<string, unknown> | null | undefined,
    options?: { jobNumber?: string; sourceFile?: string; workspaceDir?: string }
  ): Promise<number> {
    if (!data || typeof data !== 'object') return 0
    let { list, jobNumber: parsedJobNumber } = extractZhilianSourcingListAndJob(data)
    let effectiveSourceFile = options?.sourceFile?.trim() ?? ''

    if (list.length === 0) {
      const savedPath = [data.saved, data.artifactPath, data.out, data.file]
        .find((v): v is string => typeof v === 'string' && v.trim().length > 0)
        ?.trim()
      if (savedPath) {
        const targetWs = this.resolveEffectiveWorkspaceDir('zhilian', options?.workspaceDir)
        const absSaved = this.resolveWorkspaceFilePath(targetWs, savedPath)
        try {
          const parsedSaved = JSON.parse(await fs.readFile(absSaved, 'utf8')) as unknown
          if (isPlainRecord(parsedSaved)) {
            const loaded = extractZhilianSourcingListAndJob(parsedSaved)
            list = loaded.list
            if (!parsedJobNumber && loaded.jobNumber) parsedJobNumber = loaded.jobNumber
            if (!effectiveSourceFile) {
              effectiveSourceFile = path.isAbsolute(savedPath)
                ? path.relative(targetWs, savedPath)
                : savedPath
            }
          }
        } catch {
          // Saved artifact unreadable; ignore cleanly
        }
      }
    }

    const jobNumber = String(parsedJobNumber || options?.jobNumber || '').trim()
    const nowIso = new Date().toISOString()
    let indexedCount = 0
    for (let i = 0; i < list.length; i += 1) {
      const cand = list[i]
      const extracted = extractZhilianSourcingCandidateIds(cand)
      if (extracted.keys.length === 0) continue
      const candJobNumber = jobNumber || String(cand.jobNumber ?? '').trim()
      const entry: ZhilianSourcingCacheEntry = {
        sourceFile: effectiveSourceFile,
        sourceIndex: i,
        jobNumber: candJobNumber,
        api: kind,
        ...(extracted.uid ? { uid: extracted.uid } : {}),
        ...(extracted.resumeNumber ? { resumeNumber: extracted.resumeNumber } : {}),
        ...(extracted.resumeLanguage ? { resumeLanguage: extracted.resumeLanguage } : {}),
        ...(extracted.resumeK ? { resumeK: extracted.resumeK } : {}),
        ...(extracted.resumeT ? { resumeT: extracted.resumeT } : {}),
        ...(extracted.resumeVersion ? { resumeVersion: extracted.resumeVersion } : {}),
        updatedAt: nowIso
      }
      for (const key of extracted.keys) {
        this.zhilianSourcingCache.set(this.scopedCacheKey('zhilian', key), entry)
        indexedCount += 1
      }
      if (extracted.uid && extracted.resumeNumber) {
        this.setZhilianAliasCacheGuarded(extracted.resumeNumber, extracted.uid)
      }
    }
    return indexedCount
  }

  private extractZhilianConversationSessions(
    data: Record<string, unknown>
  ): Array<Record<string, unknown>> {
    const resp =
      data.response && typeof data.response === 'object' && !Array.isArray(data.response)
        ? (data.response as Record<string, unknown>)
        : null
    const respData = resp?.data
    const candidates = Array.isArray(respData)
      ? respData
      : isPlainRecord(respData) && Array.isArray(respData.list)
        ? respData.list
        : Array.isArray(data.items)
          ? data.items
          : Array.isArray(data.conversations)
            ? data.conversations
            : []
    return candidates.filter((item): item is Record<string, unknown> => isPlainRecord(item))
  }

  private indexZhilianConversations(data: Record<string, unknown>, sourceFile: string): number {
    const sessions = this.extractZhilianConversationSessions(data)
    // Item #720 R6-P1-1: Never cache an ambiguous resumeNumber/sessionId appearing on >1 distinct UID in the same batch!
    const batchRefOwners = new Map<string, Set<string>>()
    for (const sess of sessions) {
      const uidRaw = sess.userId ?? sess.uid ?? sess.userMasterId
      const uid = uidRaw !== undefined && uidRaw !== null ? String(uidRaw).trim() : ''
      if (!uid) continue
      const sessionId = typeof sess.sessionId === 'string' ? sess.sessionId.trim() : ''
      const resumeNumberRaw = sess.resumeNumber ?? sess.resumeId
      const resumeNumber = typeof resumeNumberRaw === 'string' ? resumeNumberRaw.trim() : ''
      for (const tok of [sessionId, resumeNumber]) {
        if (!tok || tok === uid) continue
        let owners = batchRefOwners.get(tok)
        if (!owners) {
          owners = new Set<string>()
          batchRefOwners.set(tok, owners)
        }
        owners.add(uid)
      }
    }
    const ambiguousBatchTokens = new Set<string>()
    for (const [tok, owners] of batchRefOwners.entries()) {
      if (owners.size > 1) ambiguousBatchTokens.add(tok)
    }
    let indexed = 0
    for (let i = 0; i < sessions.length; i += 1) {
      const sess = sessions[i]
      const uidRaw = sess.userId ?? sess.uid ?? sess.userMasterId
      const uid = uidRaw !== undefined && uidRaw !== null ? String(uidRaw).trim() : ''
      const sessionId = typeof sess.sessionId === 'string' ? sess.sessionId.trim() : ''
      const jobNumber = typeof sess.jobNumber === 'string' ? sess.jobNumber.trim() : ''
      const resumeNumberRaw = sess.resumeNumber ?? sess.resumeId
      const resumeNumber = typeof resumeNumberRaw === 'string' ? resumeNumberRaw.trim() : ''
      const resumeLangRaw = sess.resumeLanguage ?? sess.language
      const resumeLanguage =
        resumeLangRaw !== undefined && resumeLangRaw !== null && String(resumeLangRaw).trim()
          ? String(resumeLangRaw).trim()
          : ''
      if (uid && (sessionId || resumeNumber)) {
        const entry = {
          sourceFile,
          sourceIndex: i,
          jobNumber,
          sessionId,
          ...(resumeNumber ? { resumeNumber } : {}),
          ...(resumeLanguage ? { resumeLanguage } : {})
        }
        this.zhilianConversationCache.set(this.scopedCacheKey('zhilian', uid), entry)
        if (
          sessionId &&
          !ambiguousBatchTokens.has(sessionId) &&
          this.setZhilianAliasCacheGuarded(sessionId, uid)
        ) {
          this.zhilianConversationCache.set(this.scopedCacheKey('zhilian', sessionId), entry)
        }
        if (
          resumeNumber &&
          !ambiguousBatchTokens.has(resumeNumber) &&
          this.setZhilianAliasCacheGuarded(resumeNumber, uid)
        ) {
          this.zhilianConversationCache.set(this.scopedCacheKey('zhilian', resumeNumber), entry)
        }
        indexed += 1
      }
    }
    return indexed
  }

  private async recoverZhilianConversationContextFromDisk(
    targetWs: string,
    lookupKeys: ReadonlySet<string>,
    options?: { preferredJobNumber?: string }
  ): Promise<{
    sourceFile: string
    sourceIndex: number
    jobNumber: string
    sessionId: string
    resumeNumber: string
    resumeLanguage: string
  } | null> {
    if (lookupKeys.size === 0) return null
    const artifactRelDir = this.zhilianArtifactRelDir(targetWs)
    const artifactAbsDir = path.join(targetWs, artifactRelDir)
    let entries: string[]
    try {
      entries = await fs.readdir(artifactAbsDir)
    } catch {
      return null
    }

    const discoveredFiles: Array<{ absPath: string; relPath: string; mtimeMs: number }> = []
    for (const name of entries) {
      const lower = name.toLowerCase()
      if (!lower.endsWith('.json')) continue
      if (lower.startsWith('_dsh-') || lower.endsWith('.plan.json')) continue
      const isConversations =
        lower.startsWith('conversations-') ||
        lower === 'conversations.json' ||
        lower.startsWith('conversations_')
      if (!isConversations) continue
      const absPath = path.join(artifactAbsDir, name)
      try {
        const stat = await fs.stat(absPath)
        if (!stat.isFile() || stat.size <= 0 || stat.size > ZHILIAN_ARTIFACT_RECOVERY_MAX_BYTES) {
          continue
        }
        discoveredFiles.push({
          absPath,
          relPath: path.relative(targetWs, absPath),
          mtimeMs: stat.mtimeMs
        })
      } catch {
        // Skip transient/unreadable files
      }
    }

    if (discoveredFiles.length === 0) return null
    discoveredFiles.sort((a, b) => b.mtimeMs - a.mtimeMs)
    const boundedFiles = discoveredFiles.slice(0, ZHILIAN_ARTIFACT_RECOVERY_MAX_FILES)
    const preferredJob = options?.preferredJobNumber?.trim() || ''

    let fallbackMatch: {
      uid: string
      sourceFile: string
      sourceIndex: number
      jobNumber: string
      sessionId: string
      resumeNumber: string
      resumeLanguage: string
    } | null = null

    for (const file of boundedFiles) {
      let parsed: unknown
      try {
        parsed = JSON.parse(await fs.readFile(file.absPath, 'utf8'))
      } catch {
        continue
      }
      if (!isPlainRecord(parsed)) continue
      const sessions = this.extractZhilianConversationSessions(parsed)
      for (let i = 0; i < sessions.length; i += 1) {
        const sess = sessions[i]
        const uidRaw = sess.userId ?? sess.uid ?? sess.userMasterId
        const uid = uidRaw !== undefined && uidRaw !== null ? String(uidRaw).trim() : ''
        const sessionId = typeof sess.sessionId === 'string' ? sess.sessionId.trim() : ''
        const jobNumber = typeof sess.jobNumber === 'string' ? sess.jobNumber.trim() : ''
        const resumeNumberRaw = sess.resumeNumber ?? sess.resumeId
        const resumeNumber = typeof resumeNumberRaw === 'string' ? resumeNumberRaw.trim() : ''
        const resumeLangRaw = sess.resumeLanguage ?? sess.language
        const resumeLanguage =
          resumeLangRaw !== undefined && resumeLangRaw !== null && String(resumeLangRaw).trim()
            ? String(resumeLangRaw).trim()
            : ''
        if (!resumeNumber || /^\d+$/.test(resumeNumber)) continue

        const sessionKeys = [uid, sessionId, resumeNumber].filter(Boolean)
        if (!sessionKeys.some((k) => lookupKeys.has(k))) continue

        const match = {
          uid,
          sourceFile: file.relPath,
          sourceIndex: i,
          jobNumber,
          sessionId,
          resumeNumber,
          resumeLanguage
        }
        const jobMatches = !preferredJob || !jobNumber || jobNumber === preferredJob
        if (jobMatches) {
          fallbackMatch = match
          break
        }
        if (!fallbackMatch) {
          fallbackMatch = match
        }
      }
      if (
        fallbackMatch &&
        (!preferredJob || !fallbackMatch.jobNumber || fallbackMatch.jobNumber === preferredJob)
      ) {
        break
      }
    }

    if (!fallbackMatch) return null

    const cacheEntry = {
      sourceFile: fallbackMatch.sourceFile,
      sourceIndex: fallbackMatch.sourceIndex,
      jobNumber: fallbackMatch.jobNumber,
      sessionId: fallbackMatch.sessionId,
      resumeNumber: fallbackMatch.resumeNumber,
      ...(fallbackMatch.resumeLanguage ? { resumeLanguage: fallbackMatch.resumeLanguage } : {})
    }
    if (fallbackMatch.uid) {
      this.zhilianConversationCache.set(
        this.scopedCacheKey('zhilian', fallbackMatch.uid),
        cacheEntry
      )
    }
    if (fallbackMatch.sessionId) {
      if (!fallbackMatch.uid || this.setZhilianAliasCacheGuarded(fallbackMatch.sessionId, fallbackMatch.uid)) {
        this.zhilianConversationCache.set(
          this.scopedCacheKey('zhilian', fallbackMatch.sessionId),
          cacheEntry
        )
      }
    }
    if (!fallbackMatch.uid || this.setZhilianAliasCacheGuarded(fallbackMatch.resumeNumber, fallbackMatch.uid)) {
      this.zhilianConversationCache.set(
        this.scopedCacheKey('zhilian', fallbackMatch.resumeNumber),
        cacheEntry
      )
    }

    return {
      sourceFile: fallbackMatch.sourceFile,
      sourceIndex: fallbackMatch.sourceIndex,
      jobNumber: fallbackMatch.jobNumber,
      sessionId: fallbackMatch.sessionId,
      resumeNumber: fallbackMatch.resumeNumber,
      resumeLanguage: fallbackMatch.resumeLanguage
    }
  }

  /**
   * Item #720 R6-P1-2: Unified Zhilian history message array extractor handling BOTH nested
   * `response.data.messages`, `data.messages`, and top-level `messages` identically in default
   * executor and test paths!
   */
  private extractZhilianHistoryMessages(
    data: Record<string, unknown>
  ): Array<Record<string, unknown>> {
    const resp =
      data.response && typeof data.response === 'object' && !Array.isArray(data.response)
        ? (data.response as Record<string, unknown>)
        : null
    const respData =
      resp?.data && typeof resp.data === 'object' && !Array.isArray(resp.data)
        ? (resp.data as Record<string, unknown>)
        : null
    const nestedData =
      data.data && typeof data.data === 'object' && !Array.isArray(data.data)
        ? (data.data as Record<string, unknown>)
        : null
    const rawList = Array.isArray(respData?.messages)
      ? respData.messages
      : Array.isArray(nestedData?.messages)
        ? nestedData.messages
        : Array.isArray(data.messages)
          ? data.messages
          : []
    return rawList.filter((m): m is Record<string, unknown> => Boolean(m && typeof m === 'object' && !Array.isArray(m)))
  }

  private indexZhilianHistoryAttachmentOwners(
    data: Record<string, unknown>,
    trimmedUid: string
  ): void {
    const messages = this.extractZhilianHistoryMessages(data)
    for (const msg of messages) {
      if (!msg || typeof msg !== 'object') continue
      const directAttId = msg.attachmentIdText ?? msg.attachmentId
      if (directAttId !== undefined && directAttId !== null && String(directAttId).trim()) {
        const attKey = this.scopedCacheKey('zhilian', String(directAttId).trim())
        if (!this.zhilianAttachmentUidMap.has(attKey)) {
          this.zhilianAttachmentUidMap.set(attKey, trimmedUid)
        }
      }
      if (typeof msg.content === 'string' && msg.content.trim().startsWith('{')) {
        try {
          const parsed = JSON.parse(msg.content) as Record<string, unknown>
          const inner =
            parsed.content && typeof parsed.content === 'object' && !Array.isArray(parsed.content)
              ? (parsed.content as Record<string, unknown>)
              : parsed
          const attVal =
            inner.attachmentIdText ??
            inner.attachmentId ??
            inner.resumeAttachmentId ??
            parsed.attachmentIdText ??
            parsed.attachmentId
          if (attVal !== undefined && attVal !== null && String(attVal).trim()) {
            const attKey = this.scopedCacheKey('zhilian', String(attVal).trim())
            if (!this.zhilianAttachmentUidMap.has(attKey)) {
              this.zhilianAttachmentUidMap.set(attKey, trimmedUid)
            }
          }
          const rnVal = inner.resumeNumber ?? parsed.resumeNumber
          if (typeof rnVal === 'string' && rnVal.trim()) {
            this.setZhilianAliasCacheGuarded(rnVal.trim(), trimmedUid)
          }
        } catch {
          // Ignore non-JSON message content
        }
      }
    }
  }

  private async persistZhilianArtifact(
    workspaceDir: string | undefined,
    kind: 'recommend' | 'search' | 'conversations' | 'resume' | 'history',
    data: Record<string, unknown> | null | undefined,
    meta?: { uid?: string; candidateRef?: string; jobNumber?: string }
  ): Promise<string | null> {
    if (!data || typeof data !== 'object') return null
    if (this.executor !== defaultCommandExecutor) {
      if (kind === 'recommend' || kind === 'search') {
        await this.indexZhilianSourcingCards(kind, data, {
          jobNumber: meta?.jobNumber,
          workspaceDir
        })
      } else if (kind === 'conversations') {
        this.indexZhilianConversations(data, '')
      } else if (kind === 'history' && meta?.uid) {
        const trimmedUid = String(meta.uid).trim()
        if (trimmedUid) {
          this.indexZhilianHistoryAttachmentOwners(data, trimmedUid)
        }
      }
      return null
    }
    const targetWs = this.resolveEffectiveWorkspaceDir('zhilian', workspaceDir)
    const relDir = this.zhilianArtifactRelDir(targetWs)
    const absDir = path.join(targetWs, relDir)
    await fs.mkdir(absDir, { recursive: true, mode: 0o700 }).catch(() => undefined)
    const filename = `${kind}-${randomUUID().slice(0, 12)}.json`
    const relFile = path.join(relDir, filename)
    const absFile = path.join(targetWs, relFile)
    try {
      await fs.writeFile(absFile, `${JSON.stringify(data, null, 2)}\n`, {
        encoding: 'utf8',
        mode: 0o600
      })
    } catch {
      return null
    }

    const resp =
      data.response && typeof data.response === 'object'
        ? (data.response as Record<string, unknown>)
        : null
    const respData = resp?.data

    if (kind === 'recommend' || kind === 'search') {
      const indexedCount = await this.indexZhilianSourcingCards(kind, data, {
        jobNumber: meta?.jobNumber,
        sourceFile: relFile,
        workspaceDir
      })
      if (indexedCount > 0) {
        await this.persistZhilianSourcingDiskCache(workspaceDir)
      }
    } else if (kind === 'conversations') {
      this.indexZhilianConversations(data, relFile)
    } else if (kind === 'resume') {
      const userObj =
        respData && typeof respData === 'object' && !Array.isArray(respData)
          ? ((respData as Record<string, unknown>).user as Record<string, unknown> | undefined)
          : undefined
      const resolvedUid = String(userObj?.id ?? userObj?.userId ?? meta?.uid ?? '').trim()
      for (const idVal of [userObj?.id, userObj?.userId, meta?.uid, meta?.candidateRef]) {
        if (idVal !== undefined && idVal !== null && String(idVal).trim()) {
          this.zhilianResumeFileCache.set(
            this.scopedCacheKey('zhilian', String(idVal).trim()),
            relFile
          )
        }
      }
      if (resolvedUid) {
        for (const alias of [meta?.candidateRef, userObj?.resumeNumber]) {
          if (typeof alias === 'string' && alias.trim()) {
            this.setZhilianAliasCacheGuarded(alias.trim(), resolvedUid)
          }
        }
      }
    } else if (kind === 'history') {
      const messages = this.extractZhilianHistoryMessages(data)
      if (meta?.uid) {
        const trimmedUid = String(meta.uid).trim()
        if (trimmedUid) {
          this.zhilianHistoryCache.set(this.scopedCacheKey('zhilian', trimmedUid), {
            historyFile: relFile,
            messages,
            cachedAt: Date.now()
          })
          this.indexZhilianHistoryAttachmentOwners(data, trimmedUid)
        }
      }
    }
    return relFile
  }

  private extractNumericBossUidFromValues(values: readonly unknown[]): string | null {
    for (const val of values) {
      if (val === undefined || val === null) continue
      const s = String(val).trim()
      if (/^[1-9]\d*$/.test(s)) return s
    }
    return null
  }

  private resolveBossNumericUid(
    values: readonly unknown[],
    extraLookupKeys: readonly unknown[] = []
  ): string | null {
    const direct = this.extractNumericBossUidFromValues(values)
    if (direct) return direct
    for (const rawKey of [...values, ...extraLookupKeys]) {
      if (rawKey === undefined || rawKey === null) continue
      const key = String(rawKey).trim()
      if (!key) continue
      const conv = this.bossConversationCache.get(this.scopedCacheKey('boss', key))
      if (conv) {
        const fromConv = this.extractNumericBossUidFromValues([
          conv.uid,
          conv.friendId,
          conv.rawUid,
          conv.raw_uid,
          conv.geekId,
          conv.userId
        ])
        if (fromConv) return fromConv
      }
      const cand = this.bossCandidateCache.get(this.scopedCacheKey('boss', key))?.candidate
      if (cand) {
        const rawSub = isPlainRecord(cand.raw) ? cand.raw : null
        const rawGeekCard = isPlainRecord(rawSub?.geekCard) ? rawSub.geekCard : null
        const fromCand = this.extractNumericBossUidFromValues([
          cand.geekId,
          cand.uid,
          cand.rawUid,
          cand.raw_uid,
          cand.userId,
          rawGeekCard?.geekId,
          rawGeekCard?.uid,
          rawSub?.geekId,
          rawSub?.uid
        ])
        if (fromCand) return fromCand
      }
    }
    return null
  }

  private bossDiskCachePath(workspaceDir?: string): string {
    const targetWs = this.resolveEffectiveWorkspaceDir('boss', workspaceDir)
    return path.join(targetWs, '招聘档案', 'boss', 'runs', '_dsh-boss-card-cache.json')
  }

  private async ensureBossDiskCacheLoaded(workspaceDir?: string): Promise<void> {
    const cachePath = this.bossDiskCachePath(workspaceDir)
    const scopeKey = `${this.resolveActiveSlotKey('boss')}:${cachePath}`
    if (this.bossDiskCacheLoadedWorkspaces.has(scopeKey)) return
    this.bossDiskCacheLoadedWorkspaces.add(scopeKey)
    try {
      const raw = await fs.readFile(cachePath, 'utf8')
      const parsed = JSON.parse(raw) as unknown
      if (!isPlainRecord(parsed)) return
      const candidates = Array.isArray(parsed.candidates) ? parsed.candidates : []
      for (const item of candidates) {
        if (!isPlainRecord(item) || !isPlainRecord(item.candidate)) continue
        const source: 'recommend' | 'search' = item.source === 'search' ? 'search' : 'recommend'
        const jobId = typeof item.jobId === 'string' ? item.jobId.trim() : ''
        const entry = { candidate: item.candidate, source, jobId }
        const cand = item.candidate
        for (const idVal of [
          cand.uid,
          cand.rawUid,
          cand.userId,
          cand.geekId,
          cand.securityId,
          cand.encryptGeekId,
          cand.candidateRef
        ]) {
          if (idVal !== undefined && idVal !== null && String(idVal).trim()) {
            const scoped = this.scopedCacheKey('boss', String(idVal).trim())
            if (!this.bossCandidateCache.has(scoped)) {
              this.bossCandidateCache.set(scoped, entry)
            }
          }
        }
      }
      const conversations = Array.isArray(parsed.conversations) ? parsed.conversations : []
      for (const conv of conversations) {
        if (!isPlainRecord(conv)) continue
        for (const idVal of [conv.uid, conv.friendId, conv.securityId, conv.encryptUid]) {
          if (idVal !== undefined && idVal !== null && String(idVal).trim()) {
            const scoped = this.scopedCacheKey('boss', String(idVal).trim())
            if (!this.bossConversationCache.has(scoped)) {
              this.bossConversationCache.set(scoped, conv)
            }
          }
        }
      }
    } catch {
      // Cache file does not exist yet or is unreadable; ignore cleanly
    }
  }

  private async persistBossDiskCache(workspaceDir?: string): Promise<void> {
    if (this.executor !== defaultCommandExecutor) return
    const cachePath = this.bossDiskCachePath(workspaceDir)
    const slotPrefix = `${this.resolveActiveSlotKey('boss')}:`
    const uniqueCandidates = new Map<
      string,
      { candidate: Record<string, unknown>; source: 'recommend' | 'search'; jobId: string }
    >()
    for (const [key, entry] of this.bossCandidateCache.entries()) {
      if (!key.startsWith(slotPrefix)) continue
      const c = entry.candidate
      const dedupKey = String(
        c.securityId ?? c.geekId ?? c.uid ?? c.encryptGeekId ?? key
      ).trim()
      if (dedupKey) uniqueCandidates.set(dedupKey, entry)
    }
    const uniqueConversations = new Map<string, Record<string, unknown>>()
    for (const [key, conv] of this.bossConversationCache.entries()) {
      if (!key.startsWith(slotPrefix)) continue
      const dedupKey = String(conv.uid ?? conv.friendId ?? conv.securityId ?? key).trim()
      if (dedupKey) uniqueConversations.set(dedupKey, conv)
    }
    const candList = [...uniqueCandidates.values()].slice(-500).map((entry) => {
      const c = entry.candidate
      const compactCand: Record<string, unknown> = {}
      for (const field of [
        'name',
        'uid',
        'rawUid',
        'userId',
        'geekId',
        'securityId',
        'encryptGeekId',
        'encryptUid',
        'encryptJobId',
        'jobId',
        'jobName',
        'positionName',
        'expectId',
        'lid',
        'suid',
        'segs',
        'geekSource',
        'friendSource',
        'searchChatCardCostCount'
      ]) {
        if (c[field] !== undefined && c[field] !== null && c[field] !== '') {
          compactCand[field] = c[field]
        }
      }
      const rawSub = isPlainRecord(c.raw) ? c.raw : null
      const rawGeekCard = isPlainRecord(rawSub?.geekCard) ? rawSub.geekCard : null
      if (
        compactCand.searchChatCardCostCount === undefined &&
        rawGeekCard?.searchChatCardCostCount !== undefined
      ) {
        compactCand.searchChatCardCostCount = rawGeekCard.searchChatCardCostCount
      }
      return {
        source: entry.source,
        jobId: entry.jobId,
        candidate: compactCand
      }
    })
    const convList = [...uniqueConversations.values()].slice(-500).map((conv) => {
      const compactConv: Record<string, unknown> = {}
      for (const field of [
        'uid',
        'friendId',
        'securityId',
        'encryptUid',
        'encryptFriendId',
        'encryptJobId',
        'encryptExpectId',
        'jobId',
        'friendSource',
        'name'
      ]) {
        if (conv[field] !== undefined && conv[field] !== null && conv[field] !== '') {
          compactConv[field] = conv[field]
        }
      }
      return compactConv
    })
    try {
      await writeJsonFileAtomically0600(cachePath, {
        version: 1,
        updatedAt: new Date().toISOString(),
        candidates: candList,
        conversations: convList
      })
    } catch {
      // Non-fatal best-effort cache persistence
    }
  }

  private indexBossReadResult(
    kind: 'recommend' | 'search' | 'conversations',
    data: Record<string, unknown> | null | undefined,
    jobId?: string,
    workspaceDir?: string
  ): void {
    if (!data || typeof data !== 'object') return
    if (kind === 'recommend' || kind === 'search') {
      const cards = Array.isArray(data.cards)
        ? (data.cards as Array<Record<string, unknown>>)
        : Array.isArray(data.items)
          ? (data.items as Array<Record<string, unknown>>)
          : []
      for (const card of cards) {
        if (!card || typeof card !== 'object') continue
        const innerCard = isPlainRecord(card.geekCard)
          ? card.geekCard
          : isPlainRecord(card.card)
            ? card.card
            : null
        const rawSub = isPlainRecord(card.raw) ? card.raw : null
        const rawGeekCard = isPlainRecord(rawSub?.geekCard) ? rawSub.geekCard : null
        const pickFirstVal = (...vals: unknown[]): unknown => {
          for (const v of vals) {
            if (v !== undefined && v !== null && String(v).trim() !== '') return v
          }
          return undefined
        }
        const numericUid = this.extractNumericBossUidFromValues([
          card.geekId,
          card.uid,
          card.rawUid,
          card.userId,
          innerCard?.geekId,
          innerCard?.uid,
          rawGeekCard?.geekId,
          rawGeekCard?.uid,
          rawSub?.geekId,
          rawSub?.uid
        ])
        const encryptJobId = String(
          pickFirstVal(card.encryptJobId, innerCard?.encryptJobId, rawGeekCard?.encryptJobId, jobId) ?? ''
        ).trim()
        const securityId = pickFirstVal(card.securityId, innerCard?.securityId, rawGeekCard?.securityId)
        const encryptGeekId = pickFirstVal(
          card.encryptGeekId,
          card.encGeekId,
          innerCard?.encryptGeekId,
          rawGeekCard?.encryptGeekId
        )
        const lid = pickFirstVal(card.lid, innerCard?.lid, rawGeekCard?.lid)
        const suid = pickFirstVal(card.suid, innerCard?.suid, rawGeekCard?.suid)
        const segs = pickFirstVal(card.segs, innerCard?.segs, rawGeekCard?.segs)
        const expectId = pickFirstVal(card.expectId, innerCard?.expectId, rawGeekCard?.expectId)
        const geekSource = pickFirstVal(card.geekSource, innerCard?.geekSource, rawGeekCard?.geekSource)
        const normalizedCard: Record<string, unknown> = {
          ...card,
          ...(encryptJobId ? { encryptJobId } : {}),
          ...(numericUid ? { geekId: numericUid, uid: numericUid } : {}),
          ...(securityId !== undefined ? { securityId } : {}),
          ...(encryptGeekId !== undefined ? { encryptGeekId } : {}),
          ...(lid !== undefined ? { lid } : {}),
          ...(suid !== undefined ? { suid } : {}),
          ...(segs !== undefined ? { segs } : {}),
          ...(expectId !== undefined ? { expectId } : {}),
          ...(geekSource !== undefined ? { geekSource } : {})
        }
        const updatedAtMs = ++this.bossCacheClock
        const entry = {
          candidate: normalizedCard,
          source: kind,
          jobId: encryptJobId,
          updatedAtMs
        }
        // Evict stale securityId alias for the same numericUid when token rotates
        if (numericUid && typeof securityId === 'string' && securityId.trim()) {
          const prevCand = this.bossCandidateCache.get(this.scopedCacheKey('boss', numericUid))
          const prevSec =
            typeof prevCand?.candidate?.securityId === 'string'
              ? prevCand.candidate.securityId.trim()
              : ''
          if (prevSec && prevSec !== securityId.trim()) {
            const prevBySec = this.bossCandidateCache.get(this.scopedCacheKey('boss', prevSec))
            const prevSecUid = prevBySec
              ? this.extractNumericBossUidFromValues([
                  prevBySec.candidate.uid,
                  prevBySec.candidate.geekId,
                  prevBySec.candidate.userId
                ])
              : null
            if (!prevSecUid || prevSecUid === numericUid) {
              this.bossCandidateCache.delete(this.scopedCacheKey('boss', prevSec))
            }
          }
        }
        for (const idVal of [
          normalizedCard.uid,
          normalizedCard.rawUid,
          normalizedCard.userId,
          normalizedCard.geekId,
          normalizedCard.securityId,
          normalizedCard.encryptGeekId,
          normalizedCard.encryptUid,
          normalizedCard.candidateRef
        ]) {
          if (idVal !== undefined && idVal !== null && String(idVal).trim()) {
            this.bossCandidateCache.set(this.scopedCacheKey('boss', String(idVal).trim()), entry)
          }
        }
      }
      void this.persistBossDiskCache(workspaceDir)
    } else if (kind === 'conversations') {
      const convs = Array.isArray(data.conversations)
        ? (data.conversations as Array<Record<string, unknown>>)
        : []
      for (const c of convs) {
        if (!c || typeof c !== 'object') continue
        const updatedAtMs = ++this.bossCacheClock
        const convUid = this.extractNumericBossUidFromValues([c.uid, c.friendId, c.geekId, c.userId])
        const convSec =
          typeof c.securityId === 'string' && c.securityId.trim() && !/^\d+$/.test(c.securityId.trim())
            ? c.securityId.trim()
            : ''
        if (convUid && convSec) {
          this.evictStaleBossSecurityAliases(convUid, convSec, updatedAtMs)
        }
        for (const idVal of [c.uid, c.friendId, c.securityId, c.encryptUid]) {
          if (idVal !== undefined && idVal !== null && String(idVal).trim()) {
            const scoped = this.scopedCacheKey('boss', String(idVal).trim())
            this.bossConversationCache.set(scoped, c)
            this.bossConversationMeta.set(scoped, { updatedAtMs, source: 'conversations' })
          }
        }
      }
      void this.persistBossDiskCache(workspaceDir)
    }
  }

  private evictStaleBossSecurityAliases(
    numericUid: string,
    freshSec: string,
    updatedAtMs: number
  ): void {
    const uidKey = this.scopedCacheKey('boss', numericUid)
    const prevConv = this.bossConversationCache.get(uidKey)
    const prevConvSec =
      typeof prevConv?.securityId === 'string' ? prevConv.securityId.trim() : ''
    if (prevConvSec && prevConvSec !== freshSec) {
      const staleKey = this.scopedCacheKey('boss', prevConvSec)
      const staleRec = this.bossConversationCache.get(staleKey)
      const staleUid = staleRec
        ? this.extractNumericBossUidFromValues([staleRec.uid, staleRec.friendId, staleRec.geekId])
        : null
      if (!staleUid || staleUid === numericUid) {
        this.bossConversationCache.delete(staleKey)
        this.bossConversationMeta.delete(staleKey)
      }
    }
    const prevCand = this.bossCandidateCache.get(uidKey)
    if (prevCand) {
      const prevCandSec =
        typeof prevCand.candidate.securityId === 'string'
          ? prevCand.candidate.securityId.trim()
          : ''
      if (prevCandSec && prevCandSec !== freshSec) {
        const staleKey = this.scopedCacheKey('boss', prevCandSec)
        const staleEntry = this.bossCandidateCache.get(staleKey)
        const staleUid = staleEntry
          ? this.extractNumericBossUidFromValues([
              staleEntry.candidate.uid,
              staleEntry.candidate.geekId,
              staleEntry.candidate.userId
            ])
          : null
        if (!staleUid || staleUid === numericUid) {
          this.bossCandidateCache.delete(staleKey)
        }
        const refreshedEntry = {
          ...prevCand,
          candidate: { ...prevCand.candidate, securityId: freshSec },
          updatedAtMs
        }
        this.bossCandidateCache.set(uidKey, refreshedEntry)
        this.bossCandidateCache.set(this.scopedCacheKey('boss', freshSec), refreshedEntry)
      }
    }
  }

  private indexBossResumeResult(
    lookupHints: readonly unknown[],
    data: Record<string, unknown> | null | undefined,
    workspaceDir?: string
  ): void {
    if (!data || typeof data !== 'object') return
    const resumeObj = isPlainRecord(data.resume) ? data.resume : null
    const gbi = isPlainRecord(resumeObj?.geekBaseInfo) ? resumeObj.geekBaseInfo : null
    const numericUid = this.extractNumericBossUidFromValues([
      gbi?.userId,
      gbi?.geekId,
      data.uid,
      data.userId
    ])
    const encryptGeekId = typeof gbi?.encryptGeekId === 'string' ? gbi.encryptGeekId.trim() : ''
    const geekSource = gbi?.geekSource
    const name = typeof gbi?.name === 'string' ? gbi.name.trim() : ''
    if (!numericUid && !encryptGeekId) return

    let existingEntry:
      | { candidate: Record<string, unknown>; source: 'recommend' | 'search'; jobId: string }
      | undefined
    for (const hint of [...lookupHints, numericUid, encryptGeekId]) {
      if (hint === undefined || hint === null) continue
      const s = String(hint).trim()
      if (!s) continue
      const hit = this.bossCandidateCache.get(this.scopedCacheKey('boss', s))
      if (hit) {
        existingEntry = hit
        break
      }
    }
    if (!existingEntry) return

    const updatedCandidate: Record<string, unknown> = {
      ...existingEntry.candidate,
      ...(numericUid ? { geekId: numericUid, uid: numericUid, userId: numericUid } : {}),
      ...(encryptGeekId && !existingEntry.candidate.encryptGeekId ? { encryptGeekId } : {}),
      ...(geekSource !== undefined && existingEntry.candidate.geekSource === undefined
        ? { geekSource }
        : {}),
      ...(name && !existingEntry.candidate.name ? { name } : {})
    }
    const updatedEntry = { ...existingEntry, candidate: updatedCandidate }
    for (const idVal of [
      ...lookupHints,
      numericUid,
      encryptGeekId,
      updatedCandidate.securityId,
      updatedCandidate.uid,
      updatedCandidate.geekId,
      updatedCandidate.encryptGeekId
    ]) {
      if (idVal !== undefined && idVal !== null && String(idVal).trim()) {
        this.bossCandidateCache.set(this.scopedCacheKey('boss', String(idVal).trim()), updatedEntry)
      }
    }
    void this.persistBossDiskCache(workspaceDir)
  }

  private upsertBossConversationSecurityId(
    uid: string,
    securityId: string,
    extras?: { friendSource?: number; name?: string },
    workspaceDir?: string
  ): void {
    const cleanUid = uid.trim()
    const cleanSec = securityId.trim()
    if (!cleanUid || !cleanSec || /^\d+$/.test(cleanSec)) return
    const existing = this.bossConversationCache.get(this.scopedCacheKey('boss', cleanUid))
    const merged: Record<string, unknown> = {
      ...(existing ?? {}),
      uid: cleanUid,
      securityId: cleanSec
    }
    if (
      extras?.friendSource !== undefined &&
      Number.isInteger(extras.friendSource) &&
      merged.friendSource === undefined
    ) {
      merged.friendSource = extras.friendSource
    }
    if (extras?.name && !merged.name) {
      merged.name = extras.name
    }
    const updatedAtMs = ++this.bossCacheClock
    this.evictStaleBossSecurityAliases(cleanUid, cleanSec, updatedAtMs)
    const uidScoped = this.scopedCacheKey('boss', cleanUid)
    const secScoped = this.scopedCacheKey('boss', cleanSec)
    this.bossConversationCache.set(uidScoped, merged)
    this.bossConversationCache.set(secScoped, merged)
    this.bossConversationMeta.set(uidScoped, { updatedAtMs, source: 'conversation_upsert' })
    this.bossConversationMeta.set(secScoped, { updatedAtMs, source: 'conversation_upsert' })
    void this.persistBossDiskCache(workspaceDir)
  }

  private indexBossInboxSnapshot(
    data: Record<string, unknown> | null | undefined,
    workspaceDir?: string
  ): void {
    if (!data || typeof data !== 'object') return
    const collections = [
      data.items,
      data.conversations,
      data.rows,
      data.unread,
      data.pending,
      data.pendingAttachments,
      data.threads
    ]
    let updated = false
    for (const coll of collections) {
      if (!Array.isArray(coll)) continue
      for (const item of coll) {
        if (!isPlainRecord(item)) continue
        const candObj = isPlainRecord(item.candidate) ? item.candidate : null
        const convObj = isPlainRecord(item.conversation) ? item.conversation : null
        const numericUid = this.extractNumericBossUidFromValues([
          item.uid,
          item.friendId,
          item.geekId,
          candObj?.uid,
          candObj?.friendId,
          convObj?.uid,
          convObj?.friendId
        ])
        if (!numericUid) continue
        const secId =
          extractBossSecurityIdFromPayload(item) ??
          (Array.isArray(item.messages)
            ? extractBossSecurityIdFromMessages(
                item.messages.filter((m): m is Record<string, unknown> => isPlainRecord(m))
              )
            : null)
        if (!secId) continue
        const rawFriendSource =
          item.friendSource ?? convObj?.friendSource ?? candObj?.friendSource ?? item.geekSource
        const friendSource =
          rawFriendSource !== undefined && Number.isInteger(Number(rawFriendSource))
            ? Number(rawFriendSource)
            : undefined
        const existing = this.bossConversationCache.get(this.scopedCacheKey('boss', numericUid))
        const merged: Record<string, unknown> = {
          ...(existing ?? {}),
          ...item,
          uid: numericUid,
          securityId: secId,
          ...(friendSource !== undefined ? { friendSource } : {})
        }
        const updatedAtMs = ++this.bossCacheClock
        this.evictStaleBossSecurityAliases(numericUid, secId, updatedAtMs)
        const uidScoped = this.scopedCacheKey('boss', numericUid)
        const secScoped = this.scopedCacheKey('boss', secId)
        this.bossConversationCache.set(uidScoped, merged)
        this.bossConversationCache.set(secScoped, merged)
        this.bossConversationMeta.set(uidScoped, { updatedAtMs, source: 'inbox' })
        this.bossConversationMeta.set(secScoped, { updatedAtMs, source: 'inbox' })
        updated = true
      }
    }
    if (updated) {
      void this.persistBossDiskCache(workspaceDir)
    }
  }

  private async lookupBossSecurityIdFromLedger(
    workspaceDir: string | undefined,
    numericUid: string
  ): Promise<string | null> {
    const cleanUid = numericUid.trim()
    if (!/^\d+$/.test(cleanUid)) return null
    const targetWs = this.resolveEffectiveWorkspaceDir('boss', workspaceDir)
    if (!targetWs) return null
    if (this.executor !== defaultCommandExecutor) {
      const liveWorkbench = path.resolve(os.homedir(), '.local', 'share', 'zhiyu-workbench')
      const resolvedTarget = path.resolve(targetWs)
      if (
        resolvedTarget === liveWorkbench ||
        resolvedTarget.startsWith(`${liveWorkbench}${path.sep}`)
      ) {
        return null
      }
    }

    let dataRootRel = path.join('招聘档案', 'boss')
    try {
      const rawCfg = await fs.readFile(path.join(targetWs, '招聘配置', 'boss', '当前配置.json'), 'utf8')
      const parsedCfg = JSON.parse(rawCfg) as unknown
      if (isPlainRecord(parsedCfg) && isPlainRecord(parsedCfg.paths)) {
        const cfgDataRoot = parsedCfg.paths.dataRoot
        if (typeof cfgDataRoot === 'string' && cfgDataRoot.trim()) {
          dataRootRel = cfgDataRoot.trim()
        }
      }
    } catch {
      // Use default dataRoot
    }

    const dbPath = path.resolve(targetWs, dataRootRel, 'boss-ledger.sqlite')
    try {
      await fs.access(dbPath)
    } catch {
      return null
    }

    let db: DatabaseSync | null = null
    try {
      db = new DatabaseSync(dbPath, { readOnly: true })
      const tablesRows = db
        .prepare("SELECT name FROM sqlite_master WHERE type='table'")
        .all() as Array<{ name?: string }>
      const tables = new Set(tablesRows.map((r) => String(r.name ?? '')))

      const parseRowPayload = (jsonStr: unknown): string | null => {
        if (typeof jsonStr !== 'string' || !jsonStr.trim()) return null
        try {
          return extractBossSecurityIdFromPayload(JSON.parse(jsonStr))
        } catch {
          return null
        }
      }

      if (tables.has('contact_states')) {
        const rows = db
          .prepare('SELECT payload_json FROM contact_states WHERE uid = ? LIMIT 10')
          .all(cleanUid) as Array<{ payload_json?: string }>
        for (const row of rows) {
          const hit = parseRowPayload(row.payload_json)
          if (hit) return hit
        }
      }
      if (tables.has('ledger_events')) {
        const rows = db
          .prepare(
            'SELECT payload_json FROM ledger_events WHERE uid = ? ORDER BY recorded_at DESC LIMIT 20'
          )
          .all(cleanUid) as Array<{ payload_json?: string }>
        for (const row of rows) {
          const hit = parseRowPayload(row.payload_json)
          if (hit) return hit
        }
      }
      if (tables.has('candidates')) {
        const colsRows = db.prepare('PRAGMA table_info(candidates)').all() as Array<{ name?: string }>
        const cols = new Set(colsRows.map((c) => String(c.name ?? '')))
        if (cols.has('security_id') && cols.has('uid')) {
          const rows = db
            .prepare('SELECT security_id FROM candidates WHERE uid = ? AND security_id IS NOT NULL LIMIT 5')
            .all(cleanUid) as Array<{ security_id?: string }>
          for (const row of rows) {
            const s = typeof row.security_id === 'string' ? row.security_id.trim() : ''
            if (s && !/^\d+$/.test(s)) return s
          }
        }
        if (cols.has('payload_json') && cols.has('uid')) {
          const rows = db
            .prepare('SELECT payload_json FROM candidates WHERE uid = ? LIMIT 10')
            .all(cleanUid) as Array<{ payload_json?: string }>
          for (const row of rows) {
            const hit = parseRowPayload(row.payload_json)
            if (hit) return hit
          }
        }
      }
      return null
    } catch {
      return null
    } finally {
      try {
        db?.close()
      } catch {
        // ignore close failure
      }
    }
  }

  private async ensureBossCoexistenceReceiptBeforeSend(
    workspaceDir: string | undefined,
    options: { skipWhoamiFallback?: boolean } = {}
  ): Promise<EnsureBossCoexistenceResult | null> {
    if (!this.recruitingSkillsPath) return null
    const targetWs = this.resolveEffectiveWorkspaceDir('boss', workspaceDir)
    const activeSlot = this.resolveActiveSlot('boss')
    const slotKey = this.resolveActiveSlotKey('boss')
    const isSecondarySlot = Boolean(activeSlot && activeSlot.accountId !== DEFAULT_ACCOUNT_SLOT_ID)
    const explicitSessionPath =
      this.slotSessionPaths.get(slotKey) ??
      activeSlot?.sessionPath ??
      (!isSecondarySlot ? this.platformSessionPaths.get('boss') : undefined)
    const configSessionPath =
      !isSecondarySlot && !explicitSessionPath
        ? await readPlatformSessionCacheFromWorkspaceConfig(targetWs, 'boss')
        : null
    const bossStateRoot =
      (isSecondarySlot && activeSlot?.stateRoot
        ? path.resolve(expandHomeDir(activeSlot.stateRoot))
        : null) ??
      (explicitSessionPath ? path.dirname(path.resolve(expandHomeDir(explicitSessionPath))) : null) ??
      (configSessionPath ? path.dirname(path.resolve(expandHomeDir(configSessionPath))) : null) ??
      (this.platformStateRoot
        ? path.join(path.resolve(expandHomeDir(this.platformStateRoot)), 'boss-operations')
        : path.dirname(defaultPlatformSessionPath('boss')))

    const liveStateRoot = path.resolve(os.homedir(), '.local', 'state')
    const isLiveStateDir =
      bossStateRoot === liveStateRoot || bossStateRoot.startsWith(`${liveStateRoot}${path.sep}`)
    if (this.executor !== defaultCommandExecutor && isLiveStateDir) {
      return null
    }

    let expectedUserId = ''
    try {
      const rawCfg = await fs.readFile(path.join(targetWs, '招聘配置', 'boss', '当前配置.json'), 'utf8')
      const parsedCfg = JSON.parse(rawCfg) as unknown
      if (isPlainRecord(parsedCfg) && isPlainRecord(parsedCfg.account)) {
        const rawExpected = parsedCfg.account.expectedUserId
        if (rawExpected !== undefined && rawExpected !== null) {
          expectedUserId = String(rawExpected).trim()
        }
      }
    } catch {
      // Fall back to whoami if config is absent
    }

    // 0-HTTP fail-closed slot & account check against any existing on-disk coexistence receipt
    const existingCoexCheck = await inspectExistingBossCoexistenceReceiptForSlot({
      stateRoot: bossStateRoot,
      slotKey,
      expectedUserId: expectedUserId || null
    })
    if (!existingCoexCheck.ok) {
      return {
        ok: false,
        status: 'blocked',
        reason: existingCoexCheck.reason ?? 'SLOT_KEY_MISMATCH',
        filePath: existingCoexCheck.filePath,
        preservedExisting: true,
        detail:
          existingCoexCheck.detail ??
          'BOSS 共存收据与当前绑定槽位或账号不匹配，已原样保留旧凭证并阻断写入/标已读。'
      }
    }

    try {
      const stopStat = await fs.lstat(path.join(bossStateRoot, 'platform-stop.json')).catch(() => null)
      if (stopStat) {
        return {
          ok: false,
          status: 'blocked',
          reason: 'PLATFORM_STOP_PRESENT',
          filePath: existingCoexCheck.filePath,
          preservedExisting: existingCoexCheck.exists,
          detail: 'BOSS 当前槽位存在平台停机/登录失效保护记录，已阻断写入/标已读且不授予新共存凭证。'
        }
      }
      const dirEntries = await fs.readdir(bossStateRoot).catch(() => [] as string[])
      if (dirEntries.some((name) => /^session-probe-risk-.*\.json$/i.test(name))) {
        return {
          ok: false,
          status: 'blocked',
          reason: 'PLATFORM_STOP_PRESENT',
          filePath: existingCoexCheck.filePath,
          preservedExisting: existingCoexCheck.exists,
          detail: 'BOSS 当前槽位存在风险探测记录，已阻断写入/标已读且不授予新共存凭证。'
        }
      }
    } catch {
      return {
        ok: false,
        status: 'blocked',
        reason: 'PLATFORM_STOP_PRESENT',
        filePath: existingCoexCheck.filePath,
        preservedExisting: existingCoexCheck.exists,
        detail: '读取 BOSS 槽位停机状态目录失败，保守阻断写入/标已读。'
      }
    }

    if (existingCoexCheck.exists) {
      return null
    }

    // Item #558 (msg_4edb0395fd72): NEVER fabricate a new `allowSend=true` baseline receipt solely
    // from config `expectedUserId` before authoritative live `whoami` has verified this slot!
    if (options.skipWhoamiFallback) {
      return {
        ok: false,
        status: 'blocked',
        reason: 'BOSS_COEXISTENCE_UNVERIFIED',
        filePath: existingCoexCheck.filePath,
        preservedExisting: false,
        detail: 'BOSS 当前槽位尚无已核验的共存收据且本次跳过在线核验，已阻断写入/标已读，请先完成正规登录同步。'
      }
    }

    let verifiedUserId = ''
    try {
      const whoRes = await this.channelWhoami('boss', workspaceDir)
      if (!whoRes.ok || whoRes.signal.isRiskBlocked || whoRes.signal.isAuthLost) {
        return {
          ok: false,
          status: 'blocked',
          reason: whoRes.signal.isRiskBlocked
            ? 'PLATFORM_STOP_PRESENT'
            : whoRes.errorCode === 'BOSS_SESSION_INVALID' ||
                whoRes.errorCode === 'ACCOUNT_IDENTITY_CONFLICT' ||
                whoRes.errorCode === 'ACCOUNT_IDENTITY_MISSING' ||
                whoRes.errorCode === 'LOGIN_IDENTITY_MISMATCH' ||
                whoRes.errorCode === 'SESSION_EXPIRED'
              ? whoRes.errorCode
              : 'BOSS_IDENTITY_UNVERIFIED',
          filePath: existingCoexCheck.filePath,
          preservedExisting: false,
          detail:
            whoRes.errorMessage ||
            'BOSS 当前槽位登录身份未通过权威核验，严禁授予共存可写凭证并已阻断写入/标已读。'
        }
      }
      const authCheck = validateAuthoritativeWhoamiPayload('boss', whoRes.data, {
        expectedUserId: expectedUserId || null,
        requireNonEmptyIdentity: true,
        requireNumericBossUserId: true
      })
      if (!authCheck.ok || !authCheck.accountId) {
        return {
          ok: false,
          status: 'blocked',
          reason: authCheck.reasonCode ?? 'BOSS_IDENTITY_UNVERIFIED',
          filePath: existingCoexCheck.filePath,
          preservedExisting: false,
          detail:
            authCheck.detail ??
            'BOSS 当前槽位身份核验不一致或未登录，严禁授予共存可写凭证并已阻断写入/标已读。'
        }
      }
      verifiedUserId = authCheck.accountId
    } catch {
      return {
        ok: false,
        status: 'blocked',
        reason: 'BOSS_IDENTITY_UNVERIFIED',
        filePath: existingCoexCheck.filePath,
        preservedExisting: false,
        detail: 'BOSS 在线身份核验异常，严禁授予共存可写凭证并已阻断写入/标已读。'
      }
    }
    if (!/^[1-9]\d*$/.test(verifiedUserId)) {
      return {
        ok: false,
        status: 'blocked',
        reason: 'BOSS_IDENTITY_UNVERIFIED',
        filePath: existingCoexCheck.filePath,
        preservedExisting: false,
        detail: 'BOSS 身份核验未返回有效数字账号，已阻断写入/标已读。'
      }
    }

    return ensureBossChatCoexistenceReceiptForSlot({
      stateRoot: bossStateRoot,
      userId: verifiedUserId,
      expectedUserId: expectedUserId || verifiedUserId,
      recruitingSkillsPath: this.recruitingSkillsPath,
      slotKey,
      requireExplicitSlotKey: true
    }).catch((): EnsureBossCoexistenceResult => ({
      ok: false,
      status: 'blocked',
      reason: 'WRITE_FAILED',
      filePath: existingCoexCheck.filePath,
      detail: '签发 BOSS 共存收据失败，保守阻断写入/标已读。'
    }))
  }

  /**
   * Authoritative BOSS opaque `securityId` resolver & tamper guard.
   * Ensures bare numeric UIDs NEVER masquerade as `securityId`, and LLM-mutated/truncated
   * non-empty `securityId` values NEVER overwrite the active slot's cached token or escape to outbound writes.
   */
  private resolveAuthoritativeBossSecurityId(params: {
    numericUid?: string | null
    callerSecurityId?: unknown
    callerCandidateRef?: unknown
    jobId?: string | null
    mode: 'read' | 'write'
    preferConversationCache?: boolean
  }):
    | {
        ok: true
        securityId: string | null
        source:
          | 'host_cache_hydrated'
          | 'caller_verified'
          | 'host_cache_corrected'
          | 'caller_unverified'
          | 'none'
        cachedRecord?: Record<string, unknown>
        callerLen?: number
        authoritativeLen?: number
        numericUid?: string | null
      }
    | {
        ok: false
        errorCode: 'BOSS_SECURITY_ID_CONFLICT' | 'BOSS_SECURITY_ID_MISSING'
        errorMessage: string
        callerLen?: number
        authoritativeLen?: number
      } {
    // P0-04: Strictly reject numeric-typed securityId / candidateRef BEFORE CLI
    if (
      typeof params.callerSecurityId === 'number' ||
      typeof params.callerCandidateRef === 'number'
    ) {
      return {
        ok: false,
        errorCode: 'BOSS_SECURITY_ID_CONFLICT',
        errorMessage:
          'BOSS securityId / candidateRef 必须为非纯数字字符串令牌，禁止传入数值类型；请改传字符串 uid 由宿主从缓存自动托管。'
      }
    }
    const rawSec = typeof params.callerSecurityId === 'string' ? params.callerSecurityId.trim() : ''
    const rawRef =
      typeof params.callerCandidateRef === 'string' ? params.callerCandidateRef.trim() : ''
    const rawSecIsNumeric = Boolean(rawSec && /^\d+$/.test(rawSec))
    const rawRefIsNumeric = Boolean(rawRef && /^\d+$/.test(rawRef))
    const callerToken = !rawSecIsNumeric && rawSec ? rawSec : !rawRefIsNumeric && rawRef ? rawRef : ''
    const numericUid =
      (typeof params.numericUid === 'string' && /^\d+$/.test(params.numericUid.trim())
        ? params.numericUid.trim()
        : null) ??
      (rawSecIsNumeric ? rawSec : null) ??
      (rawRefIsNumeric ? rawRef : null)
    const requestedJobId = typeof params.jobId === 'string' && params.jobId.trim() ? params.jobId.trim() : ''

    const readCachedSec = (rec: Record<string, unknown> | undefined): string => {
      if (!rec) return ''
      const val = typeof rec.securityId === 'string' ? rec.securityId.trim() : ''
      return val && !/^\d+$/.test(val) ? val : ''
    }
    const readCachedUid = (rec: Record<string, unknown> | undefined): string | null =>
      rec
        ? this.extractNumericBossUidFromValues([
            rec.uid,
            rec.geekId,
            rec.userId,
            rec.rawUid,
            rec.friendId
          ])
        : null
    const readCachedJobId = (rec: Record<string, unknown> | undefined, fallbackJobId?: string): string => {
      const direct =
        typeof rec?.encryptJobId === 'string' && rec.encryptJobId.trim()
          ? rec.encryptJobId.trim()
          : typeof rec?.jobId === 'string' && rec.jobId.trim()
            ? rec.jobId.trim()
            : ''
      return direct || (fallbackJobId?.trim() ?? '')
    }

    type CacheCandidateHit = {
      record: Record<string, unknown>
      securityId: string
      uid: string | null
      jobId: string
      updatedAtMs: number
      kind: 'candidate' | 'conversation'
    }

    const collectHitsForKey = (key: string): CacheCandidateHit[] => {
      if (!key) return []
      const scoped = this.scopedCacheKey('boss', key)
      const hits: CacheCandidateHit[] = []
      const candEntry = this.bossCandidateCache.get(scoped)
      if (candEntry) {
        const sec = readCachedSec(candEntry.candidate)
        if (sec) {
          hits.push({
            record: candEntry.candidate,
            securityId: sec,
            uid: readCachedUid(candEntry.candidate),
            jobId: readCachedJobId(candEntry.candidate, candEntry.jobId),
            updatedAtMs: candEntry.updatedAtMs ?? 0,
            kind: 'candidate'
          })
        }
      }
      const convRec = this.bossConversationCache.get(scoped)
      if (convRec) {
        const sec = readCachedSec(convRec)
        if (sec) {
          hits.push({
            record: convRec,
            securityId: sec,
            uid: readCachedUid(convRec),
            jobId: readCachedJobId(convRec),
            updatedAtMs: this.bossConversationMeta.get(scoped)?.updatedAtMs ?? 0,
            kind: 'conversation'
          })
        }
      }
      hits.sort((a, b) => {
        if (b.updatedAtMs !== a.updatedAtMs) return b.updatedAtMs - a.updatedAtMs
        if (params.preferConversationCache) {
          return (b.kind === 'conversation' ? 1 : 0) - (a.kind === 'conversation' ? 1 : 0)
        }
        return (b.kind === 'candidate' ? 1 : 0) - (a.kind === 'candidate' ? 1 : 0)
      })
      return hits
    }

    // 1. Cross-candidate verification FIRST: if callerToken hits a cached record whose UID differs
    //    from caller's numericUid, ALWAYS hard-block (NEVER return Person A as Person B)!
    const tokenHits = callerToken ? collectHitsForKey(callerToken) : []
    if (numericUid && tokenHits.length > 0) {
      const conflictingHit = tokenHits.find((h) => h.uid && h.uid !== numericUid)
      const matchingUidHit = tokenHits.find((h) => h.uid === numericUid)
      if (conflictingHit && !matchingUidHit) {
        return {
          ok: false,
          errorCode: 'BOSS_SECURITY_ID_CONFLICT',
          errorMessage: `传入的 BOSS uid（${numericUid}）与 securityId 归属的缓存候选人 uid（${conflictingHit.uid}）冲突，疑似跨候选人混用令牌，已硬阻断；请核对目标候选人后重新从列表获取。`,
          callerLen: callerToken.length,
          authoritativeLen: conflictingHit.securityId.length
        }
      }
    }

    // 2. Look up authoritative record(s) for numericUid (unified freshness across recommend/search & conversations)
    const uidHits = numericUid ? collectHitsForKey(numericUid) : []
    let chosenHit: CacheCandidateHit | undefined = uidHits[0]

    // A03: When two sources cache the same UID (e.g. older recommend alias vs newer conversation alias),
    // NEVER let an exact match against an OLDER cached alias override a strictly NEWER authoritative
    // record for the same (uid, jobId)! Only select exactSameUidHit if it is at least as fresh as
    // uidHits[0], or explicitly matches a distinct requestedJobId.
    if (callerToken && uidHits.length > 0 && chosenHit) {
      const exactSameUidHit = uidHits.find((h) => h.securityId === callerToken)
      if (exactSameUidHit) {
        const sameJobAsNewest =
          !requestedJobId ||
          !exactSameUidHit.jobId ||
          !chosenHit.jobId ||
          exactSameUidHit.jobId === chosenHit.jobId
        const isAtLeastAsFresh = exactSameUidHit.updatedAtMs >= chosenHit.updatedAtMs
        const matchesDistinctRequestedJob = Boolean(
          requestedJobId &&
            exactSameUidHit.jobId &&
            exactSameUidHit.jobId === requestedJobId &&
            chosenHit.jobId !== requestedJobId
        )
        if (isAtLeastAsFresh || (!sameJobAsNewest && matchesDistinctRequestedJob)) {
          chosenHit = exactSameUidHit
        }
      }
    }

    if (!chosenHit && tokenHits.length > 0) {
      chosenHit = tokenHits[0]
    }

    let cachedRecord: Record<string, unknown> | undefined = chosenHit?.record
    let authoritativeSec = chosenHit?.securityId ?? ''
    let authoritativeJobId = chosenHit?.jobId ?? ''

    // 3. Prefix-match recovery within the active slot ONLY (>=32 char shared prefix catches tail truncation/concatenation),
    //    strictly verifying UID compatibility (never matching another candidate!).
    if (!authoritativeSec && callerToken.length >= 32) {
      const prefix = callerToken.slice(0, 32)
      const slotPrefix = `${this.resolveActiveSlotKey('boss')}::`
      const prefixMatches = new Map<string, { rec: Record<string, unknown>; uid: string | null }>()
      const inspectMap = (entries: Iterable<[string, Record<string, unknown>]>) => {
        for (const [k, rec] of entries) {
          if (!k.startsWith(slotPrefix)) continue
          const sec = readCachedSec(rec)
          if (sec && sec.length >= 32 && sec.startsWith(prefix)) {
            if (!prefixMatches.has(sec)) {
              prefixMatches.set(sec, { rec, uid: readCachedUid(rec) })
            }
          }
        }
      }
      if (params.preferConversationCache) {
        inspectMap(this.bossConversationCache.entries())
        inspectMap(
          Array.from(this.bossCandidateCache.entries(), ([k, v]) => [k, v.candidate] as [string, Record<string, unknown>])
        )
      } else {
        inspectMap(
          Array.from(this.bossCandidateCache.entries(), ([k, v]) => [k, v.candidate] as [string, Record<string, unknown>])
        )
        inspectMap(this.bossConversationCache.entries())
      }
      if (prefixMatches.size === 1) {
        const [sec, hit] = [...prefixMatches.entries()][0]!
        if (numericUid && hit.uid && hit.uid !== numericUid) {
          return {
            ok: false,
            errorCode: 'BOSS_SECURITY_ID_CONFLICT',
            errorMessage: `传入的 BOSS securityId 前缀命中了其他候选人（缓存 uid=${hit.uid}，入参 uid=${numericUid}），已拒绝跨人匹配；请核对候选人 uid 后重试。`,
            callerLen: callerToken.length,
            authoritativeLen: sec.length
          }
        }
        authoritativeSec = sec
        cachedRecord = hit.rec
        authoritativeJobId = readCachedJobId(hit.rec)
      } else if (prefixMatches.size > 1) {
        return {
          ok: false,
          errorCode: 'BOSS_SECURITY_ID_CONFLICT',
          errorMessage: `传入的 BOSS securityId（长度 ${callerToken.length}）前缀与本账号缓存中多条候选人令牌冲突，已拒绝模糊匹配；请仅传候选人数字 uid 或刷新列表。`,
          callerLen: callerToken.length
        }
      }
    }

    // Reject uncached hallucinated repeated-tail super-long tokens (e.g. 748 -> 1533 chars)
    if (!authoritativeSec && callerToken.length > 900) {
      const sample = callerToken.slice(32, 72)
      const secondIdx = sample.length === 40 ? callerToken.indexOf(sample, 100) : -1
      if (secondIdx > 0) {
        return {
          ok: false,
          errorCode: 'BOSS_SECURITY_ID_CONFLICT',
          errorMessage: `传入的 BOSS securityId 异常超长（长度 ${callerToken.length} 且含重复片段），疑似被改写/拼接，已阻止外发；请重新从推荐/搜索/会话列表刷新候选人上下文。`,
          callerLen: callerToken.length
        }
      }
    }

    if (authoritativeSec) {
      if (!callerToken) {
        return {
          ok: true,
          securityId: authoritativeSec,
          source: 'host_cache_hydrated',
          cachedRecord,
          authoritativeLen: authoritativeSec.length,
          numericUid
        }
      }
      if (callerToken === authoritativeSec) {
        return {
          ok: true,
          securityId: authoritativeSec,
          source: 'caller_verified',
          cachedRecord,
          callerLen: callerToken.length,
          authoritativeLen: authoritativeSec.length,
          numericUid
        }
      }
      const commonPrefixLen = (() => {
        const minLen = Math.min(callerToken.length, authoritativeSec.length)
        let i = 0
        while (i < minLen && callerToken[i] === authoritativeSec[i]) i += 1
        return i
      })()
      const hasRepeatedTail = (() => {
        if (callerToken.length <= 900) return false
        const sample = callerToken.slice(32, 72)
        return sample.length === 40 && callerToken.indexOf(sample, 100) > 0
      })()
      const isStructuralCorruption =
        hasRepeatedTail ||
        commonPrefixLen >= 24 ||
        (Math.min(callerToken.length, authoritativeSec.length) >= 16 &&
          (callerToken.includes(authoritativeSec) || authoritativeSec.includes(callerToken)))
      const isDifferentJobRotation = Boolean(
        requestedJobId && authoritativeJobId && requestedJobId !== authoritativeJobId && !isStructuralCorruption
      )
      if (isDifferentJobRotation) {
        return {
          ok: true,
          securityId: callerToken,
          source: 'caller_unverified',
          cachedRecord: undefined,
          callerLen: callerToken.length,
          authoritativeLen: authoritativeSec.length,
          numericUid
        }
      }
      const isOpaqueTokenCorruption =
        isStructuralCorruption ||
        authoritativeSec.length >= 64 ||
        callerToken.length >= 64
      if (!isOpaqueTokenCorruption) {
        return {
          ok: true,
          securityId: callerToken,
          source: 'caller_unverified',
          cachedRecord,
          callerLen: callerToken.length,
          authoritativeLen: authoritativeSec.length,
          numericUid
        }
      }
      if (params.mode === 'read') {
        return {
          ok: true,
          securityId: authoritativeSec,
          source: 'host_cache_corrected',
          cachedRecord,
          callerLen: callerToken.length,
          authoritativeLen: authoritativeSec.length,
          numericUid
        }
      }
      // Item #764 P1-1 #2: Authoritative host-cache override for SAME-CANDIDATE BOSS write actions!
      // Cross-candidate conflicts were already hard-blocked at Step 1 (`conflictingHit.uid !== numericUid`).
      // When the caller provided the exact `numericUid` matching our authoritative cache record for that
      // SAME candidate (`chosenHit.uid === numericUid`), prefer the host's fresh authoritative `securityId`
      // over a model-copied token that may have drifted by 1+ bytes or been truncated (0 cross-person risk!).
      if (numericUid && chosenHit?.uid === numericUid) {
        return {
          ok: true,
          securityId: authoritativeSec,
          source: 'host_cache_corrected',
          cachedRecord,
          callerLen: callerToken.length,
          authoritativeLen: authoritativeSec.length,
          numericUid
        }
      }
      return {
        ok: false,
        errorCode: 'BOSS_SECURITY_ID_CONFLICT',
        errorMessage: `传入的 BOSS securityId（长度 ${callerToken.length}）与本账号同候选人权威缓存（长度 ${authoritativeSec.length}）不一致，已拦截外发写入；请勿手工修改不透明 securityId，改用 uid 由宿主自动托管。`,
        callerLen: callerToken.length,
        authoritativeLen: authoritativeSec.length
      }
    }

    if (!callerToken && (rawSecIsNumeric || rawRefIsNumeric || (params.mode === 'read' && numericUid))) {
      if (params.mode === 'read') {
        return {
          ok: false,
          errorCode: 'BOSS_SECURITY_ID_MISSING',
          errorMessage: `BOSS 在线简历读取缺少有效不透明 securityId（不能仅靠纯数字 uid=${numericUid ?? ''} 冒充），且本账号缓存未命中；请先翻页 recommend/search/conversations 刷新该候选人上下文。`
        }
      }
      return {
        ok: true,
        securityId: null,
        source: 'none',
        cachedRecord,
        numericUid
      }
    }

    return {
      ok: true,
      securityId: callerToken || null,
      source: callerToken ? 'caller_unverified' : 'none',
      cachedRecord,
      ...(callerToken ? { callerLen: callerToken.length } : {}),
      numericUid
    }
  }

  private async hydrateBossWriteInput(
    subcommand: 'request-attachment' | 'accept-attachment' | 'send' | 'greet' | 'mark-read',
    rawInput: Record<string, unknown>,
    workspaceDir: string | undefined
  ): Promise<Record<string, unknown>> {
    await this.ensureBossDiskCacheLoaded(workspaceDir)
    const out: Record<string, unknown> = { ...rawInput }
    const targetWs = this.resolveEffectiveWorkspaceDir('boss', workspaceDir)

    const readBossConfig = async (): Promise<Record<string, unknown> | null> => {
      if (!targetWs) return null
      if (this.executor !== defaultCommandExecutor) {
        const liveWorkbench = path.resolve(os.homedir(), '.local', 'share', 'zhiyu-workbench')
        const resolvedTarget = path.resolve(targetWs)
        if (
          resolvedTarget === liveWorkbench ||
          resolvedTarget.startsWith(`${liveWorkbench}${path.sep}`)
        ) {
          return null
        }
      }
      try {
        const raw = await fs.readFile(path.join(targetWs, '招聘配置', 'boss', '当前配置.json'), 'utf8')
        const parsed = JSON.parse(raw) as unknown
        return isPlainRecord(parsed) ? parsed : null
      } catch {
        return null
      }
    }

    const pickNonEmptyStr = (values: readonly unknown[]): string | null => {
      for (const v of values) {
        if (typeof v === 'string' && v.trim()) return v.trim()
        if (typeof v === 'number' && Number.isFinite(v)) return String(v)
      }
      return null
    }

    const pickSecurityIdToken = (values: readonly unknown[]): string | null => {
      for (const v of values) {
        if (typeof v !== 'string') continue
        const s = v.trim()
        if (s && !/^\d+$/.test(s)) return s
      }
      return null
    }

    if (subcommand === 'greet') {
      const existingCand = isPlainRecord(out.candidate) ? out.candidate : null
      const lookupKeys = [
        existingCand?.securityId,
        out.securityId,
        existingCand?.uid,
        existingCand?.geekId,
        existingCand?.userId,
        existingCand?.rawUid,
        existingCand?.encryptGeekId,
        existingCand?.candidateRef,
        out.uid,
        out.geekId,
        out.userId,
        out.rawUid,
        out.encryptGeekId,
        out.candidateRef
      ]
        .map((v) => (v !== undefined && v !== null ? String(v).trim() : ''))
        .filter((s) => s.length > 0)

      let cached:
        | { candidate: Record<string, unknown>; source: 'recommend' | 'search'; jobId: string }
        | undefined
      for (const key of lookupKeys) {
        const hit = this.bossCandidateCache.get(this.scopedCacheKey('boss', key))
        if (hit) {
          cached = hit
          break
        }
      }

      const cachedCand = cached?.candidate ?? null
      const hasAnyCandFields = Boolean(
        existingCand ||
          cachedCand ||
          out.securityId ||
          out.candidateRef ||
          out.uid ||
          out.geekId ||
          out.userId ||
          out.encryptJobId ||
          out.expectId
      )

      if (hasAnyCandFields) {
        const mergedCand: Record<string, unknown> = {
          ...(cachedCand ?? {}),
          ...(existingCand ?? {})
        }
        const securityId = pickSecurityIdToken([
          existingCand?.securityId,
          out.securityId,
          cachedCand?.securityId,
          existingCand?.candidateRef,
          out.candidateRef
        ])
        if (securityId) {
          mergedCand.securityId = securityId
          // Never leave a stale conflicting `security_id` alias alongside authoritative `securityId`
          if ('security_id' in mergedCand && mergedCand.security_id !== securityId) {
            delete mergedCand.security_id
          }
        } else {
          delete mergedCand.securityId
        }

        const rawCachedSub = isPlainRecord(cachedCand?.raw) ? cachedCand.raw : null
        const rawCachedGeekCard = isPlainRecord(rawCachedSub?.geekCard)
          ? rawCachedSub.geekCard
          : null
        const numericUid = this.extractNumericBossUidFromValues([
          existingCand?.geekId,
          existingCand?.uid,
          existingCand?.rawUid,
          existingCand?.userId,
          out.geekId,
          out.uid,
          out.rawUid,
          out.userId,
          cachedCand?.geekId,
          cachedCand?.uid,
          cachedCand?.rawUid,
          cachedCand?.userId,
          rawCachedGeekCard?.geekId,
          rawCachedGeekCard?.uid,
          rawCachedSub?.geekId,
          rawCachedSub?.uid
        ])
        if (numericUid) {
          mergedCand.geekId = numericUid
          mergedCand.uid = numericUid
        } else {
          // Never leave a non-numeric securityId token in `geekId` or `uid` when we have no numeric UID
          if (typeof mergedCand.geekId === 'string' && !/^[1-9]\d*$/.test(mergedCand.geekId.trim())) {
            delete mergedCand.geekId
          }
          if (typeof mergedCand.uid === 'string' && !/^[1-9]\d*$/.test(mergedCand.uid.trim())) {
            delete mergedCand.uid
          }
        }

        const encryptJobId = pickNonEmptyStr([
          existingCand?.encryptJobId,
          out.encryptJobId,
          cachedCand?.encryptJobId,
          cached?.jobId,
          existingCand?.jobId,
          out.jobId
        ])
        if (encryptJobId) mergedCand.encryptJobId = encryptJobId

        const expectId = pickNonEmptyStr([
          existingCand?.expectId,
          out.expectId,
          cachedCand?.expectId
        ])
        if (expectId) mergedCand.expectId = expectId

        const lid = pickNonEmptyStr([existingCand?.lid, out.lid, cachedCand?.lid])
        if (lid) mergedCand.lid = lid

        const suid = pickNonEmptyStr([existingCand?.suid, out.suid, cachedCand?.suid])
        if (suid) mergedCand.suid = suid

        const encryptGeekId = pickNonEmptyStr([
          existingCand?.encryptGeekId,
          out.encryptGeekId,
          cachedCand?.encryptGeekId
        ])
        if (encryptGeekId) mergedCand.encryptGeekId = encryptGeekId

        const candName = pickNonEmptyStr([existingCand?.name, out.name, cachedCand?.name])
        if (candName) mergedCand.name = candName

        const rawGeekSource =
          existingCand?.geekSource ??
          out.geekSource ??
          existingCand?.friendSource ??
          out.friendSource ??
          cachedCand?.geekSource ??
          cachedCand?.friendSource
        if (rawGeekSource !== undefined && rawGeekSource !== null) {
          mergedCand.geekSource = Number(rawGeekSource)
        }

        if (
          out.searchChatCardCostCount !== undefined &&
          mergedCand.searchChatCardCostCount === undefined
        ) {
          mergedCand.searchChatCardCostCount = out.searchChatCardCostCount
        }

        out.candidate = mergedCand
      }

      const cand = isPlainRecord(out.candidate) ? out.candidate : null
      if (!out.source) {
        if (cached?.source) {
          out.source = cached.source
        } else if (
          out.searchChatBudgetRemaining !== undefined ||
          cand?.searchChatCardCostCount !== undefined
        ) {
          out.source = 'search'
        } else if (
          cand &&
          (cand.expectId !== undefined ||
            cand.geekSource !== undefined ||
            out.template !== undefined ||
            out.message !== undefined ||
            out.greetingText !== undefined ||
            out.jobName !== undefined ||
            out.jobTitle !== undefined)
        ) {
          out.source = 'recommend'
        }
      }

      if (out.source === 'recommend') {
        if (cand && (cand.geekSource === undefined || cand.geekSource === null)) {
          cand.geekSource = 0
        }
        const rawMsg = String(out.template ?? out.message ?? out.greetingText ?? out.text ?? '').trim()
        if (rawMsg) {
          out.template = rawMsg
        } else if (!out.template && this.executor === defaultCommandExecutor) {
          out.template = DEFAULT_BOSS_RECOMMEND_GREETING_FALLBACK
        }
        delete out.message
        delete out.greetingText
        delete out.text

        const directJobName = pickNonEmptyStr([
          out.jobName,
          out.jobTitle,
          cand?.jobName,
          cand?.positionName
        ])
        if (directJobName) {
          out.jobName = directJobName
        } else if (!out.jobName && cand) {
          const cfg = await readBossConfig()
          const roles = Array.isArray(cfg?.roles) ? (cfg.roles as Array<Record<string, unknown>>) : []
          const encryptJobId = String(cand.encryptJobId ?? out.jobId ?? '').trim()
          const roleKey = String(out.roleKey ?? '').trim()
          const matchedRole = roles.find(
            (r) =>
              (roleKey && String(r.key ?? '') === roleKey) ||
              (encryptJobId && String(r.bossJobId ?? r.jobId ?? '') === encryptJobId)
          )
          if (matchedRole && typeof matchedRole.name === 'string' && matchedRole.name.trim()) {
            out.jobName = matchedRole.name.trim()
          }
        }
        delete out.jobTitle
      } else if (out.source === 'search') {
        delete out.template
        delete out.message
        delete out.greetingText
        delete out.text
        delete out.jobTitle
        if (out.searchChatBudgetRemaining === undefined) {
          const cfg = await readBossConfig()
          const policy =
            cfg?.policy && typeof cfg.policy === 'object' && !Array.isArray(cfg.policy)
              ? (cfg.policy as Record<string, unknown>)
              : null
          if (policy) {
            const rawPolicyMode =
              typeof policy.paidSearchCardPolicy === 'string'
                ? policy.paidSearchCardPolicy.trim()
                : ''
            const rawCap = policy.paidSearchMaxCardsPerRound
            const isDisabled = rawPolicyMode === 'disabled'
            const isUnlimitedPolicy =
              !isDisabled && (rawPolicyMode === 'user-target-unlimited' || rawCap === 'unlimited')
            const isLivePlatformJobs =
              policy.jobScopeMode === 'live-platform-jobs' ||
              (policy.jobScopeMode === undefined && policy.liveJobsPaidSearchAllowed === true)
            const roles = Array.isArray(cfg?.roles)
              ? (cfg.roles as Array<Record<string, unknown>>)
              : []
            const roleKey = String(out.roleKey ?? '').trim()
            const encryptJobId = String(cand?.encryptJobId ?? out.jobId ?? '').trim()
            const matchedRole = roles.find(
              (r) =>
                (roleKey && String(r.key ?? '') === roleKey) ||
                (encryptJobId && String(r.bossJobId ?? r.jobId ?? '') === encryptJobId)
            )
            const paidSearchAuthorized = matchedRole
              ? matchedRole.paidSearchAllowed === true
              : isLivePlatformJobs
                ? policy.liveJobsPaidSearchAllowed === true
                : policy.liveJobsPaidSearchAllowed === true ||
                  roles.some((r) => r.enabled !== false && r.paidSearchAllowed === true)

            if (!isDisabled && paidSearchAuthorized) {
              if (isUnlimitedPolicy) {
                out.searchChatBudgetRemaining = 'unlimited'
              } else {
                const cap = Number(rawCap ?? 0)
                if (Number.isInteger(cap) && cap > 0) {
                  out.searchChatBudgetRemaining = cap
                }
              }
            }
          }
        }
      }

      if (cand) {
        for (const flatKey of [
          'uid',
          'rawUid',
          'userId',
          'geekId',
          'encryptGeekId',
          'securityId',
          'candidateRef',
          'encryptJobId',
          'jobId',
          'expectId',
          'lid',
          'suid',
          'geekSource',
          'friendSource',
          'name',
          'searchChatCardCostCount'
        ]) {
          delete out[flatKey]
        }
      }
      return out
    }

    if (subcommand === 'request-attachment' || subcommand === 'accept-attachment') {
      const existingCand = isPlainRecord(out.candidate) ? out.candidate : null
      const convObj = isPlainRecord(out.conversation) ? out.conversation : null
      const lookupKeys = [
        existingCand?.uid,
        existingCand?.friendId,
        existingCand?.rawUid,
        existingCand?.geekId,
        existingCand?.userId,
        existingCand?.securityId,
        existingCand?.candidateRef,
        out.uid,
        out.userId,
        out.geekId,
        out.rawUid,
        out.securityId,
        out.candidateRef,
        convObj?.uid,
        convObj?.securityId
      ]
        .map((v) => (v !== undefined && v !== null ? String(v).trim() : ''))
        .filter((s) => s.length > 0)

      // Prefer conversation cache (carries live numeric `uid` + live conversation `securityId` + `friendSource`)
      let found: Record<string, unknown> | undefined
      for (const key of lookupKeys) {
        const hit =
          this.bossConversationCache.get(this.scopedCacheKey('boss', key)) ??
          this.bossCandidateCache.get(this.scopedCacheKey('boss', key))?.candidate
        if (hit) {
          found = hit
          break
        }
      }
      const existingNumericUid = this.extractNumericBossUidFromValues([
        existingCand?.uid,
        existingCand?.friendId,
        existingCand?.rawUid,
        existingCand?.geekId,
        existingCand?.userId,
        out.uid,
        out.userId,
        out.geekId,
        convObj?.uid,
        found?.uid,
        found?.friendId,
        found?.geekId
      ])
      const existingHasNumericUid = Boolean(existingNumericUid)
      let hydratedSecurityId = pickSecurityIdToken([
        existingCand?.securityId,
        out.securityId,
        convObj?.securityId,
        found?.securityId,
        existingCand?.candidateRef,
        out.candidateRef
      ])

      // Tier 1 (0 network): check already-loaded bossHistoryCache for this candidate's invite/chat messages
      if (!hydratedSecurityId && existingNumericUid) {
        const cachedHistory = this.bossHistoryCache.get(this.scopedCacheKey('boss', existingNumericUid))
        if (cachedHistory && cachedHistory.length > 0) {
          const fromHistory = extractBossSecurityIdFromMessages(cachedHistory)
          if (fromHistory) {
            hydratedSecurityId = fromHistory
            this.upsertBossConversationSecurityId(existingNumericUid, fromHistory, undefined, workspaceDir)
            found = this.bossConversationCache.get(this.scopedCacheKey('boss', existingNumericUid)) ?? found
          }
        }
      }

      // Tier 2 (0 network): read-only fallback lookup from local boss-ledger.sqlite
      if (!hydratedSecurityId && existingNumericUid) {
        const fromLedger = await this.lookupBossSecurityIdFromLedger(workspaceDir, existingNumericUid)
        if (fromLedger) {
          hydratedSecurityId = fromLedger
          this.upsertBossConversationSecurityId(existingNumericUid, fromLedger, undefined, workspaceDir)
          found = this.bossConversationCache.get(this.scopedCacheKey('boss', existingNumericUid)) ?? found
        }
      }

      const allowNetworkFallback =
        this.executor === defaultCommandExecutor || this.enableBossAttachmentNetworkFallback
      if (
        (!found || !existingHasNumericUid || !hydratedSecurityId) &&
        lookupKeys.length > 0 &&
        allowNetworkFallback
      ) {
        // Tier 3 (1 targeted lightweight call): pull single-candidate chat history to extract live securityId
        if (!hydratedSecurityId && existingNumericUid) {
          const rawSrc =
            existingCand?.friendSource ??
            out.friendSource ??
            convObj?.friendSource ??
            found?.friendSource ??
            existingCand?.geekSource ??
            out.geekSource ??
            found?.geekSource ??
            0
          const friendSrc = Number.isInteger(Number(rawSrc)) ? Number(rawSrc) : 0
          await this.channelHistory('boss', {
            uid: existingNumericUid,
            input: { friendSource: friendSrc },
            skipAutoMarkRead: true,
            workspaceDir
          })
          const hitAfterHistory = this.bossConversationCache.get(
            this.scopedCacheKey('boss', existingNumericUid)
          )
          if (hitAfterHistory) {
            found = hitAfterHistory
            const secFromHit = pickNonEmptyStr([hitAfterHistory.securityId])
            if (secFromHit && !/^\d+$/.test(secFromHit)) {
              hydratedSecurityId = secFromHit
            }
          }
        }

        // Tier 4 (bounded paginated conversations fallback, max 6 pages / 600 threads; breaks immediately on hit)
        if (!found || !existingHasNumericUid || !hydratedSecurityId) {
          const PAGE_SIZE = 100
          const MAX_OFFSET = 500
          for (let offset = 0; offset <= MAX_OFFSET; offset += PAGE_SIZE) {
            const convRes = await this.channelConversations('boss', {
              pageSize: PAGE_SIZE,
              input: { offset },
              workspaceDir
            })
            for (const key of lookupKeys) {
              const hit = this.bossConversationCache.get(this.scopedCacheKey('boss', key))
              if (hit) {
                found = hit
                const secFromHit = pickNonEmptyStr([hit.securityId])
                if (secFromHit && !/^\d+$/.test(secFromHit)) {
                  hydratedSecurityId = secFromHit
                }
                break
              }
            }
            const hasUidNow = Boolean(
              existingNumericUid ||
                this.extractNumericBossUidFromValues([found?.uid, found?.friendId, found?.geekId])
            )
            if (found && hasUidNow && hydratedSecurityId) break
            if (!convRes.ok) break
            const convList = Array.isArray(convRes.data?.conversations)
              ? convRes.data.conversations
              : []
            if (convList.length < PAGE_SIZE || convRes.data?.hasMore === false) break
          }
        }
      }

      const hasAnyFields = Boolean(existingCand || convObj || found || lookupKeys.length > 0)
      if (hasAnyFields) {
        const mergedCand: Record<string, unknown> = {
          ...(found ?? {}),
          ...(convObj ?? {}),
          ...(existingCand ?? {})
        }
        // BOSS adapter.mjs `numericBossConversationUid` reads `uid`/`friendId`/`rawUid` (NOT `geekId`!)
        const numericUid = this.extractNumericBossUidFromValues([
          existingCand?.uid,
          existingCand?.friendId,
          existingCand?.rawUid,
          existingCand?.raw_uid,
          existingCand?.geekId,
          existingCand?.userId,
          out.uid,
          out.rawUid,
          out.geekId,
          out.userId,
          convObj?.uid,
          found?.uid,
          found?.friendId,
          found?.rawUid,
          found?.geekId
        ])
        if (numericUid) {
          mergedCand.uid = numericUid
        }
        const securityId = pickSecurityIdToken([
          existingCand?.securityId,
          out.securityId,
          convObj?.securityId,
          found?.securityId,
          hydratedSecurityId,
          existingCand?.candidateRef,
          out.candidateRef
        ])
        if (securityId) {
          mergedCand.securityId = securityId
        } else {
          delete mergedCand.securityId
        }
        const rawFriendSource =
          existingCand?.friendSource ??
          out.friendSource ??
          convObj?.friendSource ??
          found?.friendSource ??
          existingCand?.geekSource ??
          out.geekSource ??
          found?.geekSource ??
          0
        mergedCand.friendSource = Number.isInteger(Number(rawFriendSource))
          ? Number(rawFriendSource)
          : 0

        out.candidate = mergedCand
        for (const flatKey of [
          'uid',
          'rawUid',
          'userId',
          'geekId',
          'securityId',
          'candidateRef',
          'friendSource',
          'geekSource',
          'conversation'
        ]) {
          delete out[flatKey]
        }
      }
      return out
    }

    if (subcommand === 'send' || subcommand === 'mark-read') {
      const existingConv = isPlainRecord(out.conversation) ? out.conversation : null
      const existingCand = isPlainRecord(out.candidate) ? out.candidate : null
      const lookupKeys = [
        existingConv?.uid,
        existingCand?.uid,
        out.uid,
        out.userId,
        out.geekId,
        out.candidateRef,
        out.securityId,
        existingCand?.securityId
      ]
        .map((v) => (v !== undefined && v !== null ? String(v).trim() : ''))
        .filter((s) => s.length > 0)

      let cachedConv: Record<string, unknown> | undefined
      for (const key of lookupKeys) {
        const hit = this.bossConversationCache.get(this.scopedCacheKey('boss', key))
        if (hit) {
          cachedConv = hit
          break
        }
      }

      const resolvedNumericUid = this.resolveBossNumericUid(
        [existingConv?.uid, existingCand?.uid, out.uid, out.userId, out.geekId],
        [out.candidateRef, out.securityId, existingCand?.securityId]
      )
      const fallbackUid = pickNonEmptyStr([
        existingConv?.uid,
        existingCand?.uid,
        out.uid,
        out.candidateRef
      ])
      const finalUid = resolvedNumericUid ?? fallbackUid

      if (existingConv || finalUid) {
        const rawFriendSource =
          existingConv?.friendSource ??
          out.friendSource ??
          existingCand?.friendSource ??
          cachedConv?.friendSource ??
          existingCand?.geekSource ??
          out.geekSource ??
          0
        const friendSource = Number.isInteger(Number(rawFriendSource))
          ? Number(rawFriendSource)
          : 0
        out.conversation = {
          ...(existingConv ?? {}),
          ...(finalUid ? { uid: finalUid } : {}),
          friendSource
        }
        for (const flatKey of [
          'uid',
          'userId',
          'geekId',
          'candidateRef',
          'securityId',
          'friendSource',
          'geekSource',
          'candidate'
        ]) {
          delete out[flatKey]
        }
      }
      if (subcommand === 'mark-read' && this.executor === defaultCommandExecutor) {
        const convObj =
          out.conversation && typeof out.conversation === 'object' && !Array.isArray(out.conversation)
            ? (out.conversation as Record<string, unknown>)
            : null
        const peerUid = String(convObj?.uid ?? '').trim()
        const friendSource = Number(convObj?.friendSource ?? 0)
        if (/^\d+$/.test(peerUid) && !out.handledEvidence) {
          const cfg = await readBossConfig()
          const workspaceId = typeof cfg?.workspaceId === 'string' ? cfg.workspaceId.trim() : ''
          const accObj =
            cfg?.account && typeof cfg.account === 'object'
              ? (cfg.account as Record<string, unknown>)
              : null
          const expectedUserId = String(accObj?.expectedUserId ?? '').trim()
          const pathsObj =
            cfg?.paths && typeof cfg.paths === 'object'
              ? (cfg.paths as Record<string, unknown>)
              : null
          const dataRootRel =
            typeof pathsObj?.dataRoot === 'string' && pathsObj.dataRoot.trim()
              ? pathsObj.dataRoot.trim()
              : path.join('招聘档案', 'boss')

          let throughMessageId = ''
          if (Array.isArray(out.messageIds) && out.messageIds.length === 1 && /^\d+$/.test(String(out.messageIds[0]))) {
            throughMessageId = String(out.messageIds[0])
          } else if (expectedUserId) {
            let messages = this.bossHistoryCache.get(this.scopedCacheKey('boss', peerUid))
            if (!messages) {
              const histRes = await this.channelHistory('boss', {
                uid: peerUid,
                workspaceDir,
                skipAutoMarkRead: true
              })
              if (histRes.ok && Array.isArray(histRes.data?.messages)) {
                messages = histRes.data.messages as Array<Record<string, unknown>>
              }
            }
            if (Array.isArray(messages)) {
              let best = 0n
              for (const m of messages) {
                const fromUid = String((m.from as Record<string, unknown> | undefined)?.uid ?? '')
                const toUid = String((m.to as Record<string, unknown> | undefined)?.uid ?? '')
                if (fromUid !== peerUid || toUid !== expectedUserId) continue
                const rawMid = m.mid ?? m.msgId ?? m.messageId
                if (typeof rawMid === 'number' && !Number.isSafeInteger(rawMid)) continue
                const s = String(rawMid ?? '')
                if (/^[1-9]\d*$/.test(s) && BigInt(s) > best) {
                  best = BigInt(s)
                }
              }
              if (best > 0n) throughMessageId = String(best)
            }
          }

          if (workspaceId && expectedUserId && throughMessageId) {
            const activeSlotKey = this.resolveActiveSlotKey('boss')
            const slotSafe = activeSlotKey.replace(/[^a-zA-Z0-9._-]+/g, '-').slice(0, 32) || 'boss-default'
            const relDir = path.join(dataRootRel, 'runs', '_dsh-handled-read')
            const absDir = path.resolve(targetWs, relDir)
            await fs.mkdir(absDir, { recursive: true, mode: 0o700 }).catch(() => undefined)
            const relFile = path.join(relDir, `handled-${slotSafe}-${peerUid}-${throughMessageId}.json`)
            const absFile = path.resolve(targetWs, relFile)
            const reason = String(out.reason ?? '已阅读并处理候选人最新来信').trim() || '已阅读并处理候选人最新来信'
            await fs.writeFile(
              absFile,
              `${JSON.stringify(
                {
                  slotKey: activeSlotKey,
                  workspaceId,
                  accountId: expectedUserId,
                  uid: peerUid,
                  friendSource: Number.isInteger(friendSource) ? friendSource : 0,
                  throughMessageId,
                  status: 'handled',
                  reason,
                  handledAt: new Date().toISOString()
                },
                null,
                2
              )}\n`,
              { encoding: 'utf8', mode: 0o600 }
            )
            out.messageIds = [throughMessageId]
            out.handledEvidence = relFile
            delete out.reason
          }
        }
      }
      return out
    }

    return out
  }

  private async hydrateZhilianContactInput(
    subcommand: 'request-attachment' | 'send' | 'greet' | 'mark-read',
    rawInput: Record<string, unknown>,
    effectiveRequestId: string | undefined,
    workspaceDir: string | undefined
  ): Promise<HydrateZhilianContactResult> {
    // Stay untouched under mocked test executors (preserving CLI argument contract unit tests)
    if (this.executor !== defaultCommandExecutor) {
      return { ok: true, payload: rawInput }
    }

    const targetWs = this.resolveEffectiveWorkspaceDir('zhilian', workspaceDir)
    const slotKey = this.resolveActiveSlotKey('zhilian')

    // Backward compatibility: preserve full explicit Zhilian contact payloads when both sourceFile & reviewFile exist on disk
    const explicitSourceFile = typeof rawInput.sourceFile === 'string' ? rawInput.sourceFile.trim() : ''
    const explicitReviewFile = typeof rawInput.reviewFile === 'string' ? rawInput.reviewFile.trim() : ''
    let staleSourceFileDetected = false
    if (explicitSourceFile && explicitReviewFile) {
      const explicitSourceAbs = this.resolveWorkspaceFilePath(targetWs, explicitSourceFile)
      const explicitReviewAbs = this.resolveWorkspaceFilePath(targetWs, explicitReviewFile)
      const [sourceExists, reviewExists] = await Promise.all([
        this.isExistingRegularFile(explicitSourceAbs),
        this.isExistingRegularFile(explicitReviewAbs)
      ])
      const explicitIdxValid =
        rawInput.sourceIndex === undefined ||
        (typeof rawInput.sourceIndex === 'number' &&
          Number.isInteger(rawInput.sourceIndex) &&
          rawInput.sourceIndex >= 0)
      if (sourceExists && reviewExists && explicitIdxValid) {
        if ('_archivedGreetRecovery' in rawInput) {
          const { _archivedGreetRecovery: _stripRecovery, ...cleanRaw } = rawInput
          void _stripRecovery
          return { ok: true, payload: cleanRaw }
        }
        return { ok: true, payload: rawInput }
      }
      if (!sourceExists) {
        staleSourceFileDetected = true
      }
    }

    const candObj =
      rawInput.candidate && typeof rawInput.candidate === 'object' && !Array.isArray(rawInput.candidate)
        ? (rawInput.candidate as Record<string, unknown>)
        : null
    const rawExplicitUidCandidates = [
      candObj?.userMasterId,
      rawInput.userMasterId,
      candObj?.userId,
      rawInput.userId,
      rawInput.uid,
      candObj?.uid
    ]
      .map((v) => (v !== undefined && v !== null ? String(v).trim() : ''))
      .filter(Boolean)
    const explicitNumericUid = rawExplicitUidCandidates.find((v) => /^\d+$/.test(v)) ?? ''
    const explicitUid = explicitNumericUid || (rawExplicitUidCandidates[0] ?? '')
    const resumeRef = String(
      rawInput.resumeNumber ??
        candObj?.resumeNumber ??
        rawInput.candidateRef ??
        candObj?.candidateRef ??
        (!explicitNumericUid && explicitUid ? explicitUid : '')
    ).trim()
    let uid = explicitNumericUid || explicitUid || resumeRef

    const buildBlockedResult = (
      missingFields: string[],
      extraDiagnostics: Record<string, unknown> = {}
    ): HydrateZhilianContactResult => {
      const candidateLabel = [explicitUid, resumeRef].filter(Boolean).join(' / ') || '未指定候选人'
      if (subcommand === 'greet') {
        const staleNote = staleSourceFileDetected
          ? '（检测到原缓存或入参指向的寻源产物文件已从磁盘删除，已自动失效并尝试本地产物兜底恢复，仍未找到有效记录）'
          : ''
        const remediation =
          '请勿重复调用 recruit_channel_greet 重试；请先对该岗位执行一次推荐池（recruit_channel_recommend）或搜索（recruit_channel_search）刷新该候选人的寻源上下文后再发起打招呼。'
        return {
          ok: false,
          errorCode: 'ZHILIAN_GREET_CONTEXT_MISSING',
          errorMessage: `智联打招呼前置寻源上下文缺失（缺少有效 ${missingFields.join(' / ')}）：当前候选人（${candidateLabel}）的智联寻源上下文在内存缓存、持久化缓存与本地寻源产物目录中均未命中${staleNote}，常见于桌面端重启后或原寻源产物已清理。已由插件直接拦截（未启动 CLI）。${remediation}`,
          remediation,
          missingFields,
          diagnostics: {
            slotKey,
            uid: uid || null,
            candidateRef: resumeRef || null,
            staleSourceFileDetected,
            ...extraDiagnostics
          }
        }
      }
      const remediation =
        '请勿以相同参数重复重试；请先调用 recruit_channel_conversations 刷新智联会话列表后再发起操作。'
      return {
        ok: false,
        errorCode: 'ZHILIAN_CONTACT_CONTEXT_MISSING',
        errorMessage: `智联沟通前置上下文缺失（缺少有效 ${missingFields.join(' / ')}）：当前候选人（${candidateLabel}）未能匹配到有效的会话或账号上下文。已由插件直接拦截（未启动 CLI）。${remediation}`,
        remediation,
        missingFields,
        diagnostics: {
          slotKey,
          uid: uid || null,
          candidateRef: resumeRef || null,
          staleSourceFileDetected,
          ...extraDiagnostics
        }
      }
    }

    if (!uid) {
      return buildBlockedResult(['uid', 'sourceFile', 'sourceIndex', 'jobNumber'])
    }

    // Build all lookup keys for candidate matching (including resumeNumber <-> uid aliases)
    const candidateKeys = new Set<string>()
    for (const rawKey of [
      explicitUid,
      resumeRef,
      rawInput.candidateRef,
      candObj?.userId,
      candObj?.userMasterId,
      candObj?.uid,
      candObj?.resumeNumber,
      candObj?.candidateRef
    ]) {
      if (rawKey !== undefined && rawKey !== null && String(rawKey).trim()) {
        const cleaned = String(rawKey).trim()
        candidateKeys.add(cleaned)
        const mappedUid = this.zhilianResumeToUidCache.get(this.scopedCacheKey('zhilian', cleaned))
        if (mappedUid) candidateKeys.add(mappedUid)
      }
    }

    const preferredSource =
      rawInput.source === 'recommend' || rawInput.source === 'search' ? rawInput.source : undefined

    // Step 1 (Local-only, 0 CLI calls for greet): resolve & verify sourceFile + sourceIndex + jobNumber
    let sourceFile = explicitSourceFile
    let sourceIndex =
      typeof rawInput.sourceIndex === 'number' && Number.isInteger(rawInput.sourceIndex)
        ? rawInput.sourceIndex
        : -1
    let jobNumber = String(
      rawInput.jobNumber ?? rawInput.jobId ?? candObj?.jobNumber ?? candObj?.jobId ?? ''
    ).trim()

    // Validate explicit sourceFile if caller provided one without reviewFile
    if (sourceFile) {
      const explicitAbs = this.resolveWorkspaceFilePath(targetWs, sourceFile)
      if (!(await this.isExistingRegularFile(explicitAbs))) {
        staleSourceFileDetected = true
        sourceFile = ''
        sourceIndex = -1
      } else if (subcommand === 'greet' && sourceIndex >= 0) {
        // Verify index bounds AND candidate identity match if it's a standard sourcing JSON with list[]
        try {
          const parsed = JSON.parse(await fs.readFile(explicitAbs, 'utf8')) as unknown
          if (isPlainRecord(parsed)) {
            const { list, jobNumber: fileJob } = extractZhilianSourcingListAndJob(parsed)
            if (list.length > 0 && sourceIndex >= list.length) {
              staleSourceFileDetected = true
              sourceFile = ''
              sourceIndex = -1
            } else if (list.length > 0) {
              const extractedAtIdx = extractZhilianSourcingCandidateIds(list[sourceIndex])
              const idxMatched = extractedAtIdx.keys.some((k) => candidateKeys.has(k))
              const numericConflict =
                Boolean(explicitNumericUid) &&
                Boolean(extractedAtIdx.uid) &&
                explicitNumericUid !== extractedAtIdx.uid &&
                !extractedAtIdx.keys.includes(explicitNumericUid)
              if (!idxMatched || numericConflict) {
                // Explicit sourceFile/sourceIndex points to a different candidate — discard and re-resolve
                staleSourceFileDetected = true
                sourceFile = ''
                sourceIndex = -1
              } else {
                if (!jobNumber && fileJob) {
                  jobNumber = fileJob
                }
                if (extractedAtIdx.uid) {
                  // Authoritative sourcing userMasterId/userId (matches upstream contact.mjs:184)
                  uid = extractedAtIdx.uid
                }
              }
            } else if (!jobNumber && fileJob) {
              jobNumber = fileJob
            }
          }
        } catch {
          staleSourceFileDetected = true
          sourceFile = ''
          sourceIndex = -1
        }
      }
    }

    if (!sourceFile || sourceIndex < 0) {
      if (subcommand === 'greet') {
        // 1a. Hydrate disk-persisted sourcing cache into memory (slot-isolated)
        await this.ensureZhilianSourcingDiskCacheLoaded(workspaceDir)

        // 1b. Look up in memory/persisted cache across all candidate keys & verify file exists on disk
        const cacheHits: ZhilianSourcingCacheEntry[] = []
        const seenHitFiles = new Set<string>()
        for (const key of candidateKeys) {
          const hit = this.zhilianSourcingCache.get(this.scopedCacheKey('zhilian', key))
          if (!hit) continue
          const sig = `${hit.sourceFile}#${hit.sourceIndex}`
          if (seenHitFiles.has(sig)) continue
          seenHitFiles.add(sig)
          cacheHits.push(hit)
        }
        cacheHits.sort((a, b) => {
          if (preferredSource) {
            const aPref = a.api === preferredSource ? 0 : 1
            const bPref = b.api === preferredSource ? 0 : 1
            if (aPref !== bPref) return aPref - bPref
          }
          return Date.parse(b.updatedAt) - Date.parse(a.updatedAt)
        })

        let cacheMutated = false
        for (const hit of cacheHits) {
          const verified = await this.verifyZhilianSourcingFileEntry(
            targetWs,
            candidateKeys,
            hit,
            jobNumber || undefined
          )
          if (verified.valid) {
            const numericConflict =
              Boolean(explicitNumericUid) &&
              Boolean(verified.uid) &&
              explicitNumericUid !== verified.uid &&
              !verified.keys.includes(explicitNumericUid)
            if (numericConflict) {
              continue
            }
            sourceFile = verified.sourceFile
            sourceIndex = verified.sourceIndex
            if (!jobNumber) jobNumber = verified.jobNumber
            // Authoritative sourcing userMasterId/userId ALWAYS overrides non-numeric resumeNumber passed in uid/userId
            if (verified.uid) uid = verified.uid
            break
          }
          if (verified.reason === 'missing_file' || verified.reason === 'invalid_json') {
            staleSourceFileDetected = true
            if (this.invalidateZhilianSourcingEntriesForSourceFile(hit.sourceFile)) {
              cacheMutated = true
            }
          }
        }

        // 1c. Cold-cache / pre-upgrade legacy fallback: bounded read-only scan of slot's sourcing artifacts on disk
        if (!sourceFile || sourceIndex < 0 || !jobNumber) {
          const recovered = await this.recoverZhilianSourcingContextFromDisk(
            targetWs,
            workspaceDir,
            candidateKeys,
            {
              preferredApi: preferredSource,
              preferredJobNumber: jobNumber || undefined
            }
          )
          if (recovered) {
            const numericConflict =
              Boolean(explicitNumericUid) &&
              Boolean(recovered.uid) &&
              explicitNumericUid !== recovered.uid &&
              !recovered.keys.includes(explicitNumericUid)
            if (!numericConflict) {
              sourceFile = recovered.sourceFile
              sourceIndex = recovered.sourceIndex
              if (!jobNumber) jobNumber = recovered.jobNumber
              if (recovered.uid) uid = recovered.uid
            }
            cacheMutated = false // recoverZhilianSourcingContextFromDisk already persisted
          }
        }

        // 1d. Cross-round archived-resume recovery fallback (Item #764 P1-1 #3):
        // ONLY runs when `tools.ts` attached a verified `_archivedGreetRecovery` backed by a real
        // slot-scoped archived online resume in TalentPoolStore (NEVER from raw unverified caller args!).
        if (
          (!sourceFile || sourceIndex < 0 || !jobNumber) &&
          isPlainRecord(rawInput._archivedGreetRecovery)
        ) {
          const archivedCtx = rawInput._archivedGreetRecovery as Record<string, unknown>
          const recUid = String(archivedCtx.uid ?? '').trim()
          const recResumeNum = String(archivedCtx.resumeNumber ?? '').trim()
          const recJobNum = String(archivedCtx.jobNumber ?? jobNumber ?? '').trim()
          let recAccountId = String(archivedCtx.accountId ?? '').trim()
          if (!recAccountId) {
            try {
              const cfgRaw = await fs.readFile(
                path.join(targetWs, '招聘配置', 'zhilian', '当前配置.json'),
                'utf8'
              )
              const cfgParsed = JSON.parse(cfgRaw) as Record<string, unknown>
              const accObj = isPlainRecord(cfgParsed.account) ? cfgParsed.account : null
              recAccountId = String(
                cfgParsed.accountId ?? accObj?.expectedUserId ?? accObj?.userId ?? ''
              ).trim()
            } catch {
              // ignore missing config
            }
          }
          if (!recAccountId) {
            const whoRes = await this.channelWhoami('zhilian', workspaceDir).catch(() => null)
            const ident =
              whoRes?.data?.identity && typeof whoRes.data.identity === 'object'
                ? (whoRes.data.identity as Record<string, unknown>)
                : null
            recAccountId = String(
              ident?.userId ?? whoRes?.data?.accountId ?? whoRes?.data?.userId ?? ''
            ).trim()
          }
          if (
            recUid &&
            /^\d+$/.test(recUid) &&
            recResumeNum &&
            !/^\d+$/.test(recResumeNum) &&
            recJobNum &&
            recAccountId
          ) {
            const artifactRelDir = this.zhilianArtifactRelDir(targetWs)
            const artifactAbsDir = path.join(targetWs, artifactRelDir)
            const hashKey = createHash('sha256')
              .update(`${slotKey}:${recJobNum}:${recUid}:${recResumeNum}`)
              .digest('hex')
              .slice(0, 12)
            const synthRel = path.join(artifactRelDir, `recommend-recovered-${hashKey}.json`)
            const synthAbs = path.join(targetWs, synthRel)
            const synthCand: Record<string, unknown> = {
              userMasterId: recUid,
              userId: recUid,
              resumeNumber: recResumeNum,
              jobNumber: recJobNum,
              language: String(archivedCtx?.resumeLanguage || '1'),
              resumeLanguage: String(archivedCtx?.resumeLanguage || '1'),
              ...(typeof archivedCtx?.resumeK === 'string' && archivedCtx.resumeK
                ? { k: archivedCtx.resumeK, resumeK: archivedCtx.resumeK }
                : {}),
              ...(typeof archivedCtx?.resumeT === 'string' && archivedCtx.resumeT
                ? { t: archivedCtx.resumeT, resumeT: archivedCtx.resumeT }
                : {}),
              ...(typeof archivedCtx?.resumeVersion === 'string' && archivedCtx.resumeVersion
                ? { resumeVersion: archivedCtx.resumeVersion }
                : {})
            }
            const synthPayload = {
              api: 'recommend',
              recoveredFromArchive: true,
              identity: { userId: recAccountId },
              request: { scope: { jobNumber: recJobNum } },
              response: { data: { list: [synthCand] } }
            }
            try {
              await fs.mkdir(artifactAbsDir, { recursive: true, mode: 0o700 })
              await fs.writeFile(synthAbs, `${JSON.stringify(synthPayload, null, 2)}\n`, {
                encoding: 'utf8',
                mode: 0o600
              })
              sourceFile = synthRel
              sourceIndex = 0
              jobNumber = recJobNum
              uid = recUid
              const recoveredEntry: ZhilianSourcingCacheEntry = {
                sourceFile: synthRel,
                sourceIndex: 0,
                jobNumber: recJobNum,
                api: 'recommend',
                uid: recUid,
                resumeNumber: recResumeNum,
                updatedAt: new Date().toISOString()
              }
              this.zhilianSourcingCache.set(this.scopedCacheKey('zhilian', recUid), recoveredEntry)
              this.zhilianSourcingCache.set(
                this.scopedCacheKey('zhilian', recResumeNum),
                recoveredEntry
              )
              await this.persistZhilianSourcingDiskCache(workspaceDir)
            } catch {
              // Fall through cleanly to ZHILIAN_GREET_CONTEXT_MISSING if disk write fails
            }
          }
        }

        if (cacheMutated) {
          await this.persistZhilianSourcingDiskCache(workspaceDir)
        }
      } else {
        if (!explicitNumericUid) {
          for (const key of candidateKeys) {
            const mapped = this.zhilianResumeToUidCache.get(this.scopedCacheKey('zhilian', key))
            if (mapped && /^\d+$/.test(mapped)) {
              uid = mapped
              break
            }
          }
        }
        const findZhilianConvHit = () => {
          const direct = this.zhilianConversationCache.get(this.scopedCacheKey('zhilian', uid))
          if (direct) return direct
          for (const key of candidateKeys) {
            const byAlias = this.zhilianConversationCache.get(this.scopedCacheKey('zhilian', key))
            if (byAlias) return byAlias
          }
          return undefined
        }
        let hit = findZhilianConvHit()
        if (hit && !(await this.isExistingRegularFile(this.resolveWorkspaceFilePath(targetWs, hit.sourceFile)))) {
          staleSourceFileDetected = true
          this.zhilianConversationCache.delete(this.scopedCacheKey('zhilian', uid))
          hit = undefined
        }
        if (!hit) {
          await this.channelConversations('zhilian', {
            action: 'list',
            tab: '全部',
            page: 1,
            pageSize: 50,
            workspaceDir
          })
          hit = findZhilianConvHit()
        }
        if (!hit) {
          await this.channelConversations('zhilian', {
            action: 'list',
            unread: true,
            page: 1,
            pageSize: 50,
            workspaceDir
          })
          hit = findZhilianConvHit()
        }
        if (hit && (await this.isExistingRegularFile(this.resolveWorkspaceFilePath(targetWs, hit.sourceFile)))) {
          sourceFile = hit.sourceFile
          sourceIndex = hit.sourceIndex
          if (!jobNumber) jobNumber = hit.jobNumber
        }
      }
    }

    if (!sourceFile || sourceIndex < 0 || !jobNumber) {
      const missingFields: string[] = []
      if (!sourceFile) missingFields.push('sourceFile')
      if (sourceIndex < 0) missingFields.push('sourceIndex')
      if (!jobNumber) missingFields.push('jobNumber')
      return buildBlockedResult(missingFields, {
        requestedJobId: jobNumber || null,
        requestedSource: preferredSource ?? null
      })
    }

    // Step 2: Read optional workspace config for accountId, contactLedger & legacy roleInputs (ZERO mandatory static dependency!)
    let accountId = typeof rawInput.accountId === 'string' ? rawInput.accountId.trim() : ''
    let contactLedgerRel = path.join('招聘档案', 'zhilian', '沟通台账.json')
    let fraction = 0.3
    let parsedCfg: Record<string, unknown> | null = null
    try {
      const cfgRaw = await fs.readFile(
        path.join(targetWs, '招聘配置', 'zhilian', '当前配置.json'),
        'utf8'
      )
      const parsed = JSON.parse(cfgRaw) as unknown
      if (isPlainRecord(parsed)) {
        parsedCfg = parsed
        if (!accountId && parsed.accountId) accountId = String(parsed.accountId).trim()
        const pathsObj = isPlainRecord(parsed.paths) ? parsed.paths : null
        if (typeof pathsObj?.contactLedger === 'string' && pathsObj.contactLedger.trim()) {
          contactLedgerRel = pathsObj.contactLedger.trim()
        }
        const policyObj = isPlainRecord(parsed.policy) ? parsed.policy : null
        if (
          typeof policyObj?.fraction === 'number' &&
          policyObj.fraction > 0 &&
          policyObj.fraction <= 0.3
        ) {
          fraction = policyObj.fraction
        }
      }
    } catch {
      // Fallback to live whoami below — zero mandatory 当前配置.json dependency
    }
    if (!accountId) {
      const whoRes = await this.channelWhoami('zhilian', workspaceDir)
      const ident =
        whoRes.data?.identity && typeof whoRes.data.identity === 'object'
          ? (whoRes.data.identity as Record<string, unknown>)
          : null
      accountId = String(ident?.userId ?? whoRes.data?.accountId ?? whoRes.data?.userId ?? '').trim()
    }
    if (!accountId) {
      return buildBlockedResult(['accountId'], {
        sourceFile,
        sourceIndex,
        jobNumber
      })
    }

    // Ensure contact ledger JSON exists inside workspace
    const contactLedgerAbs = path.resolve(targetWs, contactLedgerRel)
    await fs.mkdir(path.dirname(contactLedgerAbs), { recursive: true, mode: 0o700 }).catch(() => undefined)
    try {
      await fs.access(contactLedgerAbs)
    } catch {
      await fs.writeFile(
        contactLedgerAbs,
        `${JSON.stringify({ platform: 'zhilian', records: [], updatedAt: new Date().toISOString() }, null, 2)}\n`,
        { encoding: 'utf8', mode: 0o600 }
      )
    }

    // Resolve evidence & candidate reply fingerprints (for follow-up / mark-read)
    let evidenceFile =
      this.zhilianResumeFileCache.get(this.scopedCacheKey('zhilian', uid)) ??
      (resumeRef
        ? this.zhilianResumeFileCache.get(this.scopedCacheKey('zhilian', resumeRef))
        : undefined) ??
      sourceFile
    if (
      evidenceFile !== sourceFile &&
      !(await this.isExistingRegularFile(this.resolveWorkspaceFilePath(targetWs, evidenceFile)))
    ) {
      evidenceFile = sourceFile
    }
    let reviewedCandidateReplyFingerprints: string[] = []

    if (subcommand !== 'greet') {
      const cachedHist = this.zhilianHistoryCache.get(this.scopedCacheKey('zhilian', uid))
      const isFreshHistory =
        cachedHist !== undefined && Date.now() - cachedHist.cachedAt < 15_000
      if (!isFreshHistory) {
        await this.channelHistory('zhilian', { uid, workspaceDir, skipAutoMarkRead: true })
      }
      const hist = this.zhilianHistoryCache.get(this.scopedCacheKey('zhilian', uid))
      if (hist) {
        evidenceFile = hist.historyFile
        reviewedCandidateReplyFingerprints = hist.messages
          .filter((m) => {
            if (String(m.from) !== uid) return false
            if (String(m.text || '').trim()) return true
            let payload: Record<string, unknown> | null = null
            try {
              payload = JSON.parse(String(m.content || '{}')) as Record<string, unknown>
            } catch {
              return Boolean(m.content)
            }
            const t = Number(payload?.type)
            return Boolean(m.content) && ![169, 343, 177].includes(t)
          })
          .map((m) =>
            createHash('sha256')
              .update(
                JSON.stringify({
                  from: String(m.from),
                  time: m.time,
                  text: m.text || '',
                  content: m.content || ''
                })
              )
              .digest('hex')
          )
      }
    }

    const actionRelDir = path.join('招聘档案', 'zhilian', 'runs', '_dsh-actions')
    await fs.mkdir(path.join(targetWs, actionRelDir), { recursive: true, mode: 0o700 }).catch(() => undefined)
    const token = (effectiveRequestId || randomUUID().slice(0, 12)).replace(/[^a-zA-Z0-9_-]/g, '_')

    const rawRecruitmentType =
      typeof rawInput.recruitmentType === 'string'
        ? rawInput.recruitmentType.trim().toLowerCase()
        : ''
    const explicitRecruitmentType: 'social' | 'campus' | 'internship' | 'any' | undefined =
      rawRecruitmentType === 'social' ||
      rawRecruitmentType === 'campus' ||
      rawRecruitmentType === 'internship' ||
      rawRecruitmentType === 'any'
        ? rawRecruitmentType
        : undefined

    const roleInputsObj = isPlainRecord(parsedCfg?.roleInputs) ? parsedCfg.roleInputs : null
    const resolveRoleRequirementsOnDisk = async (
      candidateRoleKey: string
    ): Promise<{ requirementsFile: string; requirementsSha256: string } | null> => {
      if (!candidateRoleKey || candidateRoleKey === 'dsh-direct' || !roleInputsObj) return null
      const entry = isPlainRecord(roleInputsObj[candidateRoleKey])
        ? roleInputsObj[candidateRoleKey]
        : null
      const reqRel =
        typeof entry?.requirementsFile === 'string' ? entry.requirementsFile.trim() : ''
      if (!reqRel) return null
      const reqAbs = this.resolveWorkspaceFilePath(targetWs, reqRel)
      if (!(await this.isExistingRegularFile(reqAbs))) return null
      const content = await fs.readFile(reqAbs)
      const sha256 = createHash('sha256').update(content).digest('hex')
      return { requirementsFile: reqRel, requirementsSha256: sha256 }
    }

    const explicitRoleKey =
      typeof rawInput.roleKey === 'string' && rawInput.roleKey.trim()
        ? rawInput.roleKey.trim()
        : ''

    let roleKey = explicitRoleKey || 'dsh-direct'
    let hydratedRequirements: { requirementsFile: string; requirementsSha256: string } | null = null

    if (explicitRoleKey) {
      hydratedRequirements = await resolveRoleRequirementsOnDisk(explicitRoleKey)
    } else if (jobNumber && roleInputsObj) {
      // Optional legacy Codex workspace binding: ONLY hydrate if rolesFile exists, maps jobNumber -> roleKey,
      // AND cfg.roleInputs[roleKey].requirementsFile exists on disk. Never fail if rolesFile is absent or unlisted!
      const mappedRoleKey = await lookupOptionalZhilianRoleKeyFromConfig(
        targetWs,
        parsedCfg,
        jobNumber
      )
      if (mappedRoleKey) {
        const mappedReq = await resolveRoleRequirementsOnDisk(mappedRoleKey)
        if (mappedReq) {
          roleKey = mappedRoleKey
          hydratedRequirements = mappedReq
        }
      }
    }

    const explicitRequirementsFile =
      typeof rawInput.requirementsFile === 'string' && rawInput.requirementsFile.trim()
        ? rawInput.requirementsFile.trim()
        : ''
    const explicitRequirementsSha256 =
      typeof rawInput.requirementsSha256 === 'string' && rawInput.requirementsSha256.trim()
        ? rawInput.requirementsSha256.trim()
        : ''

    let finalRequirementsFile = explicitRequirementsFile || hydratedRequirements?.requirementsFile || ''
    let finalRequirementsSha256 =
      explicitRequirementsSha256 || hydratedRequirements?.requirementsSha256 || ''
    if (finalRequirementsFile && !finalRequirementsSha256) {
      const reqAbs = this.resolveWorkspaceFilePath(targetWs, finalRequirementsFile)
      if (await this.isExistingRegularFile(reqAbs)) {
        const content = await fs.readFile(reqAbs)
        finalRequirementsSha256 = createHash('sha256').update(content).digest('hex')
      } else if (!explicitRequirementsFile) {
        finalRequirementsFile = ''
      }
    }

    const explicitExperienceEvidenceVerified =
      typeof rawInput.experienceEvidenceVerified === 'boolean'
        ? rawInput.experienceEvidenceVerified
        : undefined
    const experienceEvidenceVerified =
      explicitExperienceEvidenceVerified ??
      (finalRequirementsFile && finalRequirementsSha256 ? true : undefined)

    const reviewRel = path.join(actionRelDir, `review-${token}.json`)
    const reviewPayload: Record<string, unknown> = {
      accountId,
      uid,
      jobNumber,
      roleKey,
      ...(explicitRecruitmentType ? { recruitmentType: explicitRecruitmentType } : {}),
      ...(finalRequirementsFile ? { requirementsFile: finalRequirementsFile } : {}),
      ...(finalRequirementsSha256 ? { requirementsSha256: finalRequirementsSha256 } : {}),
      ...(experienceEvidenceVerified !== undefined ? { experienceEvidenceVerified } : {}),
      outreachApproved:
        typeof rawInput.outreachApproved === 'boolean' ? rawInput.outreachApproved : true,
      socialExperienceVerified:
        typeof rawInput.socialExperienceVerified === 'boolean'
          ? rawInput.socialExperienceVerified
          : true,
      technicalFitVerified:
        typeof rawInput.technicalFitVerified === 'boolean' ? rawInput.technicalFitVerified : true,
      intentNotRefused:
        typeof rawInput.intentNotRefused === 'boolean' ? rawInput.intentNotRefused : true,
      undergraduateVerified:
        typeof rawInput.undergraduateVerified === 'boolean'
          ? rawInput.undergraduateVerified
          : true,
      followupApproved:
        typeof rawInput.followupApproved === 'boolean' ? rawInput.followupApproved : true,
      readAcknowledged:
        typeof rawInput.readAcknowledged === 'boolean' ? rawInput.readAcknowledged : true,
      reviewedCandidateReplyFingerprints,
      evidence: [evidenceFile],
      reviewedAt: new Date().toISOString()
    }
    await fs.writeFile(
      path.join(targetWs, reviewRel),
      `${JSON.stringify(reviewPayload, null, 2)}\n`,
      { encoding: 'utf8', mode: 0o600 }
    )

    let roundBudgetRel: string | undefined =
      typeof rawInput.roundBudgetFile === 'string' ? rawInput.roundBudgetFile.trim() : undefined
    if (subcommand === 'greet' && !roundBudgetRel) {
      const quotaRes = await this.channelQuota('zhilian', { workspaceDir })
      const rawFetchedAt = (quotaRes.data as Record<string, unknown> | null | undefined)?.fetchedAt
      const trimmedFetchedAt = typeof rawFetchedAt === 'string' ? rawFetchedAt.trim() : ''
      const parsedFetchedAtMs = trimmedFetchedAt ? Date.parse(trimmedFetchedAt) : Number.NaN
      const baselineAt =
        trimmedFetchedAt && Number.isFinite(parsedFetchedAtMs) && parsedFetchedAtMs > 0
          ? trimmedFetchedAt
          : new Date().toISOString()
      const scenes = (
        Array.isArray(quotaRes.data?.scenes)
          ? quotaRes.data.scenes
          : Array.isArray((quotaRes.data as Record<string, unknown> | null)?.items)
            ? (quotaRes.data as Record<string, unknown>).items
            : []
      ) as Array<{ scene?: string; total?: number; used?: number; unused?: number }>
      const datePart = new Date().toISOString().slice(0, 10).replace(/-/g, '')
      const defaultRunId = `dsh-${datePart}`
      roundBudgetRel = path.join(actionRelDir, `budget-${token}.json`)
      const byScene = new Map(scenes.map((s) => [String(s.scene ?? ''), s]))
      const recNames = [
        'talent',
        'chat',
        'registrationShareReward',
        'freeTalentWhite',
        'freelyChat',
        'aiProxyChat'
      ]
      const searchNames = [
        'searchChat',
        'chat',
        'registrationShareReward',
        'freeTalentWhite',
        'freelyChat',
        'aiProxyChat'
      ]
      const unionNames = [...new Set([...recNames, ...searchNames])]
      const sumPool = (names: string[]) =>
        names.reduce(
          (acc, k) => {
            const s = byScene.get(k)
            const total = Number(s?.total ?? 0)
            const used = Number(s?.used ?? 0)
            const unused = Number(s?.unused ?? Math.max(0, total - used))
            return {
              total: acc.total + (Number.isFinite(total) ? total : 0),
              used: acc.used + (Number.isFinite(used) ? used : 0),
              remaining: acc.remaining + (Number.isFinite(unused) ? unused : 0)
            }
          },
          { total: 0, used: 0, remaining: 0 }
        )
      const hasAllCommScenes = unionNames.every((k) => {
        const s = byScene.get(k)
        return (
          s &&
          Number.isFinite(Number(s.total)) &&
          Number.isFinite(Number(s.used)) &&
          Number.isFinite(Number(s.unused))
        )
      })
      const channels = {
        recommend: sumPool(recNames),
        search: sumPool(searchNames),
        union: sumPool(unionNames)
      }
      const communicationUnitCap = Math.min(60, Math.floor(channels.union.total * fraction))
      const v3ChannelCaps = {
        recommend: Math.floor(channels.recommend.total * fraction),
        search: Math.floor(channels.search.total * fraction)
      }
      const v2ChannelCaps = {
        recommend: Math.min(60, v3ChannelCaps.recommend),
        search: Math.min(60, v3ChannelCaps.search)
      }
      // Item #771 P0: Switch from `page-channel-v2` (whose `checkChannels` cross-checks BOTH
      // recommend & search caps regardless of `source`, falsely blocking `source="recommend"`
      // with `ROUND_BUDGET_LIMIT` whenever `search=0, talent>0`) to `source-channel-v3`
      // (`checkSourceChannels` checks ONLY the active `source` channel while preserving full
      // coin & receipt verification). Bind `runId` strictly to `effectiveRequestId` (`requestId`
      // must start with `${runId}-`) and verify zero prior ledger collision for that prefix.
      const isExistingSearchCard = rawInput.paymentMode === 'existing-search-card'
      const existingAccountGreetRequestIds: string[] = []
      if (hasAllCommScenes && !isExistingSearchCard) {
        try {
          const ledgerRaw = await fs.readFile(contactLedgerAbs, 'utf8')
          const ledgerParsed = JSON.parse(ledgerRaw) as {
            records?: Array<{ accountId?: unknown; action?: unknown; requestId?: unknown }>
          }
          if (Array.isArray(ledgerParsed.records)) {
            for (const rec of ledgerParsed.records) {
              if (
                String(rec?.accountId ?? '') === accountId &&
                rec?.action === 'greet' &&
                typeof rec?.requestId === 'string' &&
                rec.requestId.trim()
              ) {
                existingAccountGreetRequestIds.push(rec.requestId.trim())
              }
            }
          }
        } catch {
          // Empty or freshly initialized ledger -> no colliding prior greet records
        }
      }
      let v3RunId: string | null = null
      if (hasAllCommScenes && !isExistingSearchCard) {
        const cleanReqId = typeof effectiveRequestId === 'string' ? effectiveRequestId.trim() : ''
        if (!cleanReqId) {
          v3RunId = `${defaultRunId}-${randomUUID().replace(/-/g, '').slice(0, 8)}`
        } else {
          const lastDashIdx = cleanReqId.lastIndexOf('-')
          if (lastDashIdx > 0 && lastDashIdx < cleanReqId.length - 1) {
            const candidateRunId = cleanReqId.slice(0, lastDashIdx)
            const hasCollision = existingAccountGreetRequestIds.some((rid) =>
              rid.startsWith(`${candidateRunId}-`)
            )
            if (!hasCollision) {
              v3RunId = candidateRunId
            }
          }
        }
      }
      const canUseLegacyV2Fallback =
        hasAllCommScenes &&
        !isExistingSearchCard &&
        v2ChannelCaps.recommend >= 15 &&
        v2ChannelCaps.search >= 15 &&
        channels.recommend.remaining >= 15 &&
        channels.search.remaining >= 15
      const budgetPayload =
        hasAllCommScenes && !isExistingSearchCard && v3RunId
          ? {
              platform: 'zhilian',
              accountId,
              runId: v3RunId,
              baselineAt,
              fraction,
              baseline: scenes,
              accountingMode: 'source-channel-v3',
              channels,
              channelCaps: v3ChannelCaps,
              contactLedgerFile: contactLedgerRel,
              sceneCaps: {},
              reportToWorkbench: true
            }
          : canUseLegacyV2Fallback
            ? {
                platform: 'zhilian',
                accountId,
                runId: defaultRunId,
                baselineAt,
                fraction,
                baseline: scenes,
                accountingMode: 'page-channel-v2',
                channels,
                channelCaps: v2ChannelCaps,
                communicationUnitCap,
                sceneCaps: {},
                reportToWorkbench: true
              }
            : {
                platform: 'zhilian',
                accountId,
                runId: defaultRunId,
                fraction,
                baseline: scenes,
                baselineAt
              }
      await fs.writeFile(
        path.join(targetWs, roundBudgetRel),
        `${JSON.stringify(budgetPayload, null, 2)}\n`,
        { encoding: 'utf8', mode: 0o600 }
      )
    }

    const zhilianAction = subcommand === 'send' ? 'send-message' : subcommand
    let message = String(rawInput.message ?? rawInput.greetingText ?? rawInput.text ?? '').trim()
    if (subcommand === 'request-attachment' && message.length < 12) {
      message = '您好，方便发一份您的附件简历吗？方便进一步评估岗位匹配度，谢谢！'
    } else if (subcommand === 'greet' && message.length < 12) {
      message = DEFAULT_ZHILIAN_GREETING_FALLBACK
    }

    return {
      ok: true,
      payload: {
        action: zhilianAction,
        accountId,
        uid,
        jobNumber,
        roleKey,
        ...(explicitRecruitmentType ? { recruitmentType: explicitRecruitmentType } : {}),
        sourceFile,
        sourceIndex,
        reviewFile: reviewRel,
        contactLedgerFile: contactLedgerRel,
        ...(roundBudgetRel ? { roundBudgetFile: roundBudgetRel } : {}),
        ...(subcommand !== 'mark-read' ? { message } : {}),
        ...(rawInput.paymentMode ? { paymentMode: rawInput.paymentMode } : {}),
        ...(rawInput.existingSearchCardAuthorized === true
          ? { existingSearchCardAuthorized: true }
          : {})
      }
    }
  }

  constructor(options: NodeCliRunnerOptions) {
    this.nodeBinaryPath = options.nodeBinaryPath || 'node'
    this.recruitingSkillsPath = options.recruitingSkillsPath
    this.hrWorkspace = options.hrWorkspace
    this.sessionFilePath = options.sessionFilePath
    if (options.sessionFilePath) {
      this.platformSessionPaths.set('liepin', options.sessionFilePath)
    }
    if (options.platformSessionPaths) {
      for (const [p, fp] of Object.entries(options.platformSessionPaths)) {
        if (fp) this.platformSessionPaths.set(p as PlatformId, fp)
      }
    }
    this.hasCustomDefaultTimeout = options.defaultTimeoutMs !== undefined
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? 120_000
    this.explicitMaxTimeoutMs = options.maxTimeoutMs
    this.gracefulKillMs = options.gracefulKillMs ?? DEFAULT_GRACEFUL_KILL_MS
    this.minReadIntervalMs = options.minReadIntervalMs ?? 0
    this.executor = options.executor ?? defaultCommandExecutor
    this.autoMarkReadEnabled = options.autoMarkRead ?? this.executor === defaultCommandExecutor
    this.autoMarkReadDedupMs = options.autoMarkReadDedupMs ?? 15_000
    this.autoMarkReadTimeoutMs = options.autoMarkReadTimeoutMs ?? DEFAULT_AUTO_MARK_READ_TIMEOUT_MS
    this.autoMarkReadFailureThreshold =
      options.autoMarkReadFailureThreshold ?? DEFAULT_AUTO_MARK_READ_FAILURE_THRESHOLD
    this.autoMarkReadBackoffMs = options.autoMarkReadBackoffMs ?? DEFAULT_AUTO_MARK_READ_BACKOFF_MS
    this.autoReconcileEnabled = options.autoReconcile ?? this.executor === defaultCommandExecutor
    this.autoReconcileDelayMs =
      typeof options.autoReconcileDelayMs === 'number' && options.autoReconcileDelayMs >= 0
        ? options.autoReconcileDelayMs
        : DEFAULT_AUTO_RECONCILE_DELAY_MS
    this.platformStateRoot = options.platformStateRoot ?? null
    this.isPidAlive = options.isPidAlive ?? defaultIsPidAlive
    this.tier1AutoReconcileEnabled =
      options.tier1AutoReconcileNotSent ??
      (this.executor === defaultCommandExecutor || options.platformStateRoot !== undefined)
    this.sleepFn =
      options.sleep ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)))
    this.beforeExecuteSlotHook = options.beforeExecuteSlot
    this.isPlatformDisabledFn = options.isPlatformDisabled
    this.getDisabledPlatformsFn = options.getDisabledPlatforms
    this.enableBossAttachmentNetworkFallback = options.enableBossAttachmentNetworkFallback === true
    this.now = options.now ?? (() => Date.now())
  }

  setBeforeExecuteSlotHook(
    hook?: (platform: PlatformId, slotKey: ChannelSlotKey, subcommand: string) => Promise<void> | void
  ): void {
    this.beforeExecuteSlotHook = hook
  }

  setBeforeSpawnSlotHook(
    hook?: (platform: PlatformId, slotKey: ChannelSlotKey, subcommand: string) => Promise<void> | void
  ): void {
    this.beforeSpawnSlotHook = hook
  }

  isAutoMarkReadEnabled(): boolean {
    return this.autoMarkReadEnabled
  }

  getAutoReconcileTelemetry(): {
    autoReconciledNotSentCount: number
    recentEvents: ReadonlyArray<{
      at: string
      platform: PlatformId
      requestId: string
      operation: string
      reasonCode: string
      settled: boolean
      historyComplete: boolean
      historyCount: number
    }>
  } {
    return {
      autoReconciledNotSentCount: this.autoReconciledNotSentCount,
      recentEvents: [...this.autoReconcileAuditLog]
    }
  }

  private resolvePlatformStateDir(platform: PlatformId): string {
    const activeSlot = this.resolveActiveSlot(platform)
    if (activeSlot?.stateRoot?.trim()) {
      return path.resolve(expandHomeDir(activeSlot.stateRoot))
    }
    const baseRoot = this.platformStateRoot
      ? path.resolve(expandHomeDir(this.platformStateRoot))
      : path.join(os.homedir(), '.local', 'state')
    const baseOpDir = path.join(baseRoot, `${platform}-operations`)
    const slotId = activeSlot?.accountId?.trim()
    if (slotId && slotId !== DEFAULT_ACCOUNT_SLOT_ID) {
      return path.join(baseOpDir, 'slots', slotId)
    }
    return baseOpDir
  }

  /**
   * Resolves Zhilian's effective `stateRoot` (matching `account-state.mjs:resolveAccountState`,
   * including explicit slot `stateRoot` and optional `account-state-bindings.json`), returning
   * `null` fail-closed whenever bindings are corrupt/ambiguous.
   */
  private async resolveZhilianEffectiveStateDir(targetWs: string): Promise<string | null> {
    const activeSlot = this.resolveActiveSlot('zhilian')
    const baseStateDir = this.resolvePlatformStateDir('zhilian')
    if (activeSlot?.stateRoot?.trim() || (activeSlot?.accountId && activeSlot.accountId !== DEFAULT_ACCOUNT_SLOT_ID)) {
      return baseStateDir
    }
    const bindingsPath = path.join(baseStateDir, 'account-state-bindings.json')
    try {
      const bStat = await fs.lstat(bindingsPath)
      if (!bStat.isFile() || bStat.isSymbolicLink()) return null
      const parsed = JSON.parse(await fs.readFile(bindingsPath, 'utf8')) as unknown
      if (!isPlainRecord(parsed) || parsed.version !== 1 || !Array.isArray(parsed.accounts)) {
        return null
      }
      let expectedAccountId = ''
      let expectedWorkspaceId = ''
      try {
        const cfgRaw = await fs.readFile(
          path.join(targetWs, '招聘配置', 'zhilian', '当前配置.json'),
          'utf8'
        )
        const cfg = JSON.parse(cfgRaw) as unknown
        if (isPlainRecord(cfg)) {
          if (cfg.accountId !== undefined && cfg.accountId !== null) {
            expectedAccountId = String(cfg.accountId).trim()
          }
          if (typeof cfg.workspaceId === 'string') {
            expectedWorkspaceId = cfg.workspaceId.trim()
          }
        }
      } catch {
        // Workspace config absent
      }
      const matches = parsed.accounts.filter(
        (b): b is Record<string, unknown> =>
          isPlainRecord(b) && expectedAccountId.length > 0 && String(b.accountId) === expectedAccountId
      )
      if (matches.length === 0) return baseStateDir
      if (matches.length !== 1) return null
      const binding = matches[0]!
      const boundDir = typeof binding.directory === 'string' ? binding.directory : ''
      const boundWsRoot = typeof binding.workspaceRoot === 'string' ? binding.workspaceRoot : ''
      if (!boundDir || !path.isAbsolute(boundDir) || !expectedWorkspaceId || binding.workspaceId !== expectedWorkspaceId) {
        return null
      }
      const realTargetWs = await fs.realpath(targetWs)
      if (realTargetWs !== boundWsRoot) return null
      const dirStat = await fs.lstat(boundDir)
      if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) return null
      return boundDir
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return baseStateDir
      return null
    }
  }

  /**
   * P1-D: Zhilian retains immutable `failed_no_effect` / `rejected_no_change` files in
   * `zhilian-operations/.../requests/<requestId>.json` and uses `wx` exclusive creation on retry,
   * which would trigger `OUTPUT_EXISTS` if the same `--request-id` is reused.
   *
   * Strictly FAIL-CLOSED: mints a fresh retry `requestId` (`<base>-r-<8hex>`) ONLY when the
   * existing `requests/<explicitRequestId>.json` (and any sibling `<base>-r-*.json` retry files)
   * are positively proven terminal zero-write (`failed_no_effect` with `notSent: true` or
   * `rejected_no_change`), no `account.lock` / search-card checkout / ledger write / outbound-intent
   * ID record exists for `explicitRequestId`, and all referenced receipt files verify cleanly.
   * Returns `null` (keep original ID / fail closed) on confirmed, submitted_or_unknown, unknown,
   * rejected, unreadable, malformed, symlink, or any ambiguity.
   */
  private async resolveZhilianZeroWriteRetryRequestId(params: {
    explicitRequestId: string
    subcommand: string
    targetWs: string
  }): Promise<string | null> {
    const { explicitRequestId, subcommand, targetWs } = params
    if (!/^[a-zA-Z0-9_-]{8,100}$/.test(explicitRequestId)) return null
    const slotKey = this.resolveActiveSlotKey('zhilian')
    if (await hasOutboundIntentIdRecord(this.hrWorkspace, slotKey, subcommand, explicitRequestId)) {
      return null
    }
    const stateDir = await this.resolveZhilianEffectiveStateDir(targetWs)
    if (!stateDir) return null
    try {
      const sStat = await fs.lstat(stateDir)
      if (!sStat.isDirectory() || sStat.isSymbolicLink()) return null
    } catch {
      return null
    }
    const requestsDir = path.join(stateDir, 'requests')
    try {
      const rStat = await fs.lstat(requestsDir)
      if (!rStat.isDirectory() || rStat.isSymbolicLink()) return null
    } catch {
      return null
    }
    const intentFile = path.join(requestsDir, `${explicitRequestId}.json`)
    if (path.dirname(path.resolve(intentFile)) !== path.resolve(requestsDir)) return null
    try {
      const iStat = await fs.lstat(intentFile)
      if (!iStat.isFile() || iStat.isSymbolicLink()) return null
      const realReqDir = await fs.realpath(requestsDir)
      const realIntentFile = await fs.realpath(intentFile)
      if (path.dirname(realIntentFile) !== realReqDir) return null
    } catch {
      // No existing request file (or unreadable) -> do not mint
      return null
    }

    const retrySuffix = `-r-${randomUUID().slice(0, 8)}`
    const safeBase = explicitRequestId.slice(0, 100 - retrySuffix.length)
    const siblingPrefix = `${safeBase}-r-`
    const checkoutPrefix = `${explicitRequestId}.search-card-`

    // Refuse if account.lock exists and is unreadable/symlink or references this requestId / any sibling retry
    const lockFile = path.join(stateDir, 'account.lock')
    try {
      const lStat = await fs.lstat(lockFile)
      if (!lStat.isFile() || lStat.isSymbolicLink()) return null
      const lockParsed = JSON.parse(await fs.readFile(lockFile, 'utf8')) as unknown
      if (!isPlainRecord(lockParsed)) return null
      if (
        lockParsed.requestId === explicitRequestId ||
        (typeof lockParsed.requestId === 'string' && lockParsed.requestId.startsWith(siblingPrefix))
      ) {
        return null
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') return null
    }

    const allowedRoots = [targetWs, this.hrWorkspace, stateDir]
    const provenZeroWrite = await isProvenZhilianZeroWriteRequestFile(
      intentFile,
      allowedRoots,
      explicitRequestId
    )
    if (!provenZeroWrite) return null

    // Verify no search-card checkout evidence files and no non-zero-write sibling retry requests exist
    try {
      const entries = await fs.readdir(requestsDir)
      for (const entry of entries) {
        if (entry.startsWith(checkoutPrefix)) return null
        if (entry.startsWith(siblingPrefix) && entry.includes('.search-card-')) return null
        if (entry.startsWith(siblingPrefix) && entry.endsWith('.json')) {
          const siblingId = entry.slice(0, -'.json'.length)
          if (!/^[a-zA-Z0-9_-]{8,100}$/.test(siblingId)) return null
          const siblingProven = await isProvenZhilianZeroWriteRequestFile(
            path.join(requestsDir, entry),
            allowedRoots,
            siblingId
          )
          if (!siblingProven) return null
        }
      }
    } catch {
      return null
    }

    // Verify contact-ledger.json (if present) has no non-zero-write record for this requestId or sibling retry
    let contactLedgerRel = path.join('招聘档案', 'zhilian', 'contact-ledger.json')
    try {
      const cfgRaw = await fs.readFile(
        path.join(targetWs, '招聘配置', 'zhilian', '当前配置.json'),
        'utf8'
      )
      const cfg = JSON.parse(cfgRaw) as unknown
      if (
        isPlainRecord(cfg) &&
        isPlainRecord(cfg.paths) &&
        typeof cfg.paths.contactLedger === 'string' &&
        cfg.paths.contactLedger.trim()
      ) {
        contactLedgerRel = cfg.paths.contactLedger.trim()
      }
    } catch {
      // Use canonical default contactLedger path
    }
    const ledgerPath = path.isAbsolute(contactLedgerRel)
      ? contactLedgerRel
      : path.join(targetWs, contactLedgerRel)
    try {
      const ledgerStat = await fs.lstat(ledgerPath)
      if (!ledgerStat.isFile() || ledgerStat.isSymbolicLink()) return null
      const ledgerParsed = JSON.parse(await fs.readFile(ledgerPath, 'utf8')) as unknown
      if (!isPlainRecord(ledgerParsed) || !Array.isArray(ledgerParsed.records)) return null
      for (const rec of ledgerParsed.records) {
        if (!isPlainRecord(rec)) continue
        const matchesRequest =
          rec.requestId === explicitRequestId ||
          (typeof rec.requestId === 'string' && rec.requestId.startsWith(siblingPrefix))
        if (!matchesRequest) continue
        if (hasZhilianZeroWriteContradiction(rec)) return null
        const recStatus = typeof rec.status === 'string' ? rec.status.trim().toLowerCase() : ''
        if (recStatus !== 'failed_no_effect' && recStatus !== 'rejected_no_change') {
          return null
        }
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') return null
    }

    return `${safeBase}${retrySuffix}`
  }

  private extractBossUidFromRequestId(requestId: string): string | null {
    const m = /^boss-(?:greet|send|send-message|request-attachment|accept-attachment)-([1-9]\d{4,15})(?:-|$)/i.exec(
      requestId.trim()
    )
    return m ? m[1]! : null
  }

  /**
   * Item #313 + Item #336 Tier-1 Safe Auto-Reconcile across all 4 platforms (`boss`, `zhilian`, `liepin`, `51job`).
   * Strictly 100% FAIL-CLOSED:
   * - NEVER heals if risk hold / auth lost / `platform-stop.json` exists;
   * - NEVER heals if `pidAlive === true` (or ANY active PID lock exists on the slot);
   * - NEVER heals if `hasSubmission === true` (any `.submission.json` / submitted state);
   * - NEVER heals if `unreadable === true` (corrupt/unreadable lock, intent, or receipt);
   * - NEVER auto-retries / NEVER resends!
   *
   * Two strictly proven offline/verified paths:
   * - Path A (Item #336 Zero-Network Pre-Submission Offline Heal, all 4 platforms):
   *   When a dead lock / unresolved entry is 100% proven never submitted (`pidAlive === false &&
   *   hasSubmission === false && unreadable === false && provenPreSubmission === true`, including
   *   BOSS `state === "missing-receipt"` where ONLY `account.lock` + `.intent.json` exist with zero
   *   `.submission.json` and zero `.receipt.json`, or Zhilian/Liepin/51job `prepared`/`missing-receipt`),
   *   executes offline `--settle confirmed-not-sent --execute` (BOSS) or offline lock archive +
   *   prepared-intent settlement (Zhilian/Liepin/51job) with ZERO network calls and ZERO resend!
   * - Path B (Item #313 BOSS Ambiguous Fetch-Failed History-Verified Heal):
   *   When BOSS exits with exitCode=4 unknown state on a network blip without `.submission.json`,
   *   verifies single serial read-only history (`historyComplete === true && count === 0`) before
   *   invoking official `--settle confirmed-not-sent --execute`.
   */
  private async tryTier1SafeAutoReconcileNotSent(params: {
    platform: PlatformId
    writeRes: CliExecutionResult<Record<string, unknown>>
    effectiveRequestId?: string
    currentTargetUid?: string | null
    currentFriendSource?: number
    workspaceDir?: string
    isAmbiguousUnknownSubmission?: boolean
  }): Promise<
    | {
        healed: true
        requestId: string
        operation: string
        archivedPath: string | null
        offlinePreSubmissionHeal: boolean
      }
    | { healed: false; refuseReason: string }
  > {
    const {
      platform,
      writeRes,
      effectiveRequestId,
      currentTargetUid,
      currentFriendSource,
      workspaceDir,
      isAmbiguousUnknownSubmission = false
    } = params
    if (writeRes.signal.isRiskBlocked || writeRes.signal.isAuthLost) {
      return { healed: false, refuseReason: 'RISK_OR_AUTH_HOLD' }
    }

    const platformStateDir = this.resolvePlatformStateDir(platform)

    // Precondition 1: Refuse immediately if `platform-stop.json` exists
    const stopFilePath = path.join(platformStateDir, 'platform-stop.json')
    try {
      await fs.lstat(stopFilePath)
      return { healed: false, refuseReason: 'PLATFORM_STOP_PRESENT' }
    } catch {
      // No platform-stop.json -> continue
    }

    // Precondition 2 & 3: Silently self-heal non-write junk locks (`reconcile.lock`, dead `pacing_mutex`,
    // dead `mark-read`) first, then inspect remaining locks and intents on disk (scoped to active slot workspace)
    const effectiveWorkspaceDir = this.resolveEffectiveWorkspaceDir(platform, workspaceDir)
    const preHeal = await autoHealZeroSideEffectSlotLocks(platformStateDir, {
      platform,
      workspaceDir: effectiveWorkspaceDir,
      now: this.now,
      isPidAlive: this.isPidAlive,
      archivedBy: 'dsh-layer1-tier1-junk-self-heal',
      nonWriteJunkOnly: true
    }).catch(() => null)
    const inspected =
      preHeal?.inspection ??
      (await inspectSlotLocksAndIntents(platformStateDir, {
        platform,
        workspaceDir: effectiveWorkspaceDir,
        now: this.now,
        isPidAlive: this.isPidAlive
      }).catch(() => null))
    if (!inspected) {
      return { healed: false, refuseReason: 'LOCK_INSPECTION_UNAVAILABLE' }
    }
    if (inspected.activePidLocks.length > 0) {
      return { healed: false, refuseReason: 'ACTIVE_PID_LOCK_PRESENT' }
    }

    const targetLock =
      (effectiveRequestId
        ? inspected.staleLocks.find((l) => l.requestId === effectiveRequestId)
        : undefined) ??
      inspected.staleLocks[0] ??
      null
    const targetOrphanIntent = !targetLock
      ? ((effectiveRequestId
          ? inspected.unresolvedIntents.find((i) => i.requestId === effectiveRequestId)
          : undefined) ??
        inspected.unresolvedIntents[0] ??
        null)
      : null

    if (!targetLock && !targetOrphanIntent) {
      return { healed: false, refuseReason: 'NO_ELIGIBLE_DEAD_LOCK' }
    }
    if (targetLock) {
      if (!targetLock.requestId) {
        return { healed: false, refuseReason: 'NO_ELIGIBLE_DEAD_LOCK' }
      }
      if (targetLock.pidAlive !== false) {
        return { healed: false, refuseReason: 'PID_NOT_PROVEN_DEAD' }
      }
      if (targetLock.hasSubmission !== false) {
        return { healed: false, refuseReason: 'HAS_SUBMISSION_TRUE' }
      }
      if (targetLock.unreadable === true) {
        return { healed: false, refuseReason: 'UNREADABLE_LOCK_OR_JOURNAL' }
      }
    }

    const targetRequestId = (targetLock?.requestId ?? targetOrphanIntent?.requestId)!
    const targetOperation = targetLock?.operation || targetOrphanIntent?.operation || 'greet'

    // Double-check matching unresolved intent also has `hasSubmission === false` and `unreadable === false`
    const matchingIntent =
      targetOrphanIntent ??
      inspected.allUnresolvedIntents.find((i) => i.requestId === targetRequestId) ??
      null
    if (matchingIntent && matchingIntent.hasSubmission === true) {
      return { healed: false, refuseReason: 'INTENT_HAS_SUBMISSION_TRUE' }
    }
    if (matchingIntent && matchingIntent.unreadable === true) {
      return { healed: false, refuseReason: 'UNREADABLE_INTENT_OR_RECEIPT' }
    }

    const isProvenPreSubmission = Boolean(
      (targetLock && targetLock.provenPreSubmission === true) ||
        (!targetLock && matchingIntent?.provenPreSubmission === true) ||
        (targetLock &&
          targetLock.pidAlive === false &&
          !targetLock.hasSubmission &&
          !targetLock.unreadable &&
          matchingIntent?.provenPreSubmission === true &&
          !matchingIntent.hasSubmission &&
          !matchingIntent.unreadable)
    )

    const isTimeoutOrLockFailure =
      writeRes.errorCode === 'CLI_TIMEOUT' ||
      writeRes.errorCode === 'CLI_ABORTED' ||
      isWriteLockErrorCode(writeRes.errorCode, writeRes.errorMessage)

    // Path A (Item #336): Zero-network offline heal for proven pre-submission dead locks (`missing-receipt` / `prepared`)
    // across all 4 platforms. For BOSS `exitCode === 4` ambiguous post-dispatch `FETCH_FAILED` (neither timeout nor
    // pre-existing write lock), retain Path B's read-only `channelHistory` verification for extra caution.
    const canHealOfflineZeroNetwork =
      isProvenPreSubmission &&
      (platform !== 'boss' || isTimeoutOrLockFailure || !isAmbiguousUnknownSubmission)

    if (canHealOfflineZeroNetwork) {
      const verifiedAt = new Date(this.now()).toISOString()
      const receiptState = targetLock?.receiptState ?? matchingIntent?.receiptState ?? 'missing-receipt'
      const settleReason =
        `Tier-1 safe offline auto-reconcile: pidAlive=false, hasSubmission=false, state=${receiptState}, unreadable=false (zero network, no retry)`
      const settleEvidence: Record<string, unknown> = {
        source: 'dsh-tier1-safe-auto-reconcile',
        disposition: 'confirmed-not-sent',
        platform,
        requestId: targetRequestId,
        operation: targetOperation,
        pidAlive: false,
        hasSubmission: false,
        receiptState,
        unreadable: false,
        provenPreSubmission: true,
        offlinePreSubmissionHeal: true,
        noRetryConfirmed: true,
        verifiedAt
      }

      if (platform === 'boss') {
        const settleRes = await this.channelReconcile('boss', {
          requestId: targetRequestId,
          settle: 'confirmed-not-sent',
          reason: settleReason,
          evidence: settleEvidence,
          execute: true,
          workspaceDir
        }).catch(() => null)
        if (!settleRes?.ok) {
          return { healed: false, refuseReason: 'SETTLE_EXECUTION_FAILED' }
        }
      } else if (platform === 'zhilian') {
        const settleRes = await this.channelReconcile('zhilian', {
          requestId: targetRequestId,
          settle: 'confirmed-not-sent',
          reason: settleReason,
          execute: true,
          workspaceDir
        }).catch(() => null)
        if (!settleRes?.ok) {
          return { healed: false, refuseReason: 'SETTLE_EXECUTION_FAILED' }
        }
      }

      let archivedPath: string | null = null
      if (targetLock) {
        archivedPath = await archiveLockFileToResolved(targetLock.lockPath, {
          requestId: targetRequestId,
          operation: targetOperation,
          pid: targetLock.pid,
          pidAlive: false,
          hasSubmission: false,
          reason: `${settleReason} [tier1_auto_reconcile:requestId=${targetRequestId}]`,
          archivedBy: 'dsh-tier1-safe-auto-reconcile'
        })
      }

      if (platform !== 'boss' && matchingIntent) {
        const settledOnDisk = await settlePreSubmissionIntentOfflineOnDisk(platform, matchingIntent, {
          reason: settleReason,
          archivedBy: 'dsh-tier1-safe-auto-reconcile',
          now: this.now
        })
        if (!settledOnDisk && !archivedPath) {
          return { healed: false, refuseReason: 'OFFLINE_INTENT_SETTLE_FAILED' }
        }
      }

      this.autoReconciledNotSentCount += 1
      this.autoReconcileAuditLog.push({
        at: verifiedAt,
        platform,
        requestId: targetRequestId,
        operation: targetOperation,
        reasonCode: 'TIER1_AUTO_RECONCILED_NOT_SENT',
        settled: true,
        historyComplete: true,
        historyCount: 0
      })
      if (this.autoReconcileAuditLog.length > 100) {
        this.autoReconcileAuditLog.splice(0, this.autoReconcileAuditLog.length - 100)
      }

      return {
        healed: true,
        requestId: targetRequestId,
        operation: targetOperation,
        archivedPath,
        offlinePreSubmissionHeal: true
      }
    }

    // Path B (Item #313): BOSS ambiguous `FETCH_FAILED` history-verified Tier-1 auto-reconcile
    if (platform !== 'boss' || !targetLock) {
      return { healed: false, refuseReason: 'NOT_PROVEN_PRE_SUBMISSION' }
    }

    // Precondition 4a: Resolve numeric target UID (never guess non-numeric IDs)
    const cachedTarget = this.bossWriteTargetByRequestId.get(
      this.scopedCacheKey('boss', targetRequestId)
    )
    const targetUid =
      (targetRequestId === effectiveRequestId && currentTargetUid ? currentTargetUid : null) ??
      cachedTarget?.uid ??
      this.extractBossUidFromRequestId(targetRequestId)
    if (!targetUid || !/^[1-9]\d*$/.test(targetUid)) {
      return { healed: false, refuseReason: 'TARGET_UID_UNKNOWN' }
    }
    const friendSource =
      targetRequestId === effectiveRequestId && currentFriendSource !== undefined
        ? currentFriendSource
        : (cachedTarget?.friendSource ?? 0)

    // Precondition 4b: Verify read-only history proves empty (`historyComplete === true && count === 0 && messages.length === 0`)
    const scopedUid = this.scopedCacheKey('boss', targetUid)
    const recentProof = this.bossRecentHistoryProof.get(scopedUid)
    const nowMs = this.now()
    let provenEmpty = Boolean(
      recentProof &&
        nowMs - recentProof.observedAt >= 0 &&
        nowMs - recentProof.observedAt <= 120_000 &&
        recentProof.historyComplete === true &&
        recentProof.count === 0
    )

    if (!provenEmpty) {
      const histRes = await this.channelHistory('boss', {
        uid: targetUid,
        workspaceDir,
        skipAutoMarkRead: true,
        input: { src: friendSource, maxPages: 5 }
      }).catch(() => null)
      const histData = histRes?.data
      const histComplete = histData?.historyComplete === true
      const messages = Array.isArray(histData?.messages) ? histData.messages : null
      const reportedCount =
        histData?.count !== undefined && histData?.count !== null ? Number(histData.count) : 0
      if (
        !histRes?.ok ||
        !histComplete ||
        !messages ||
        messages.length !== 0 ||
        !Number.isFinite(reportedCount) ||
        reportedCount !== 0
      ) {
        return { healed: false, refuseReason: 'HISTORY_NOT_PROVEN_EMPTY' }
      }
      provenEmpty = true
    }

    if (!provenEmpty) {
      return { healed: false, refuseReason: 'HISTORY_NOT_PROVEN_EMPTY' }
    }

    // Precondition 5: Call official offline `reconcile --settle confirmed-not-sent --execute` with 0600 evidence JSON.
    // NEVER auto-retry / NEVER resend to this candidate!
    const verifiedAt = new Date(this.now()).toISOString()
    const settleReason =
      'Tier-1 safe auto-reconcile: pidAlive=false, hasSubmission=false, read-only historyComplete=true count=0 (no retry)'
    const settleEvidence: Record<string, unknown> = {
      source: 'dsh-tier1-safe-auto-reconcile',
      disposition: 'confirmed-not-sent',
      requestId: targetRequestId,
      operation: targetOperation,
      pidAlive: false,
      hasSubmission: false,
      historyComplete: true,
      historyCount: 0,
      noRetryConfirmed: true,
      verifiedAt
    }
    const settleRes = await this.channelReconcile('boss', {
      requestId: targetRequestId,
      settle: 'confirmed-not-sent',
      reason: settleReason,
      evidence: settleEvidence,
      execute: true,
      workspaceDir
    }).catch(() => null)

    if (!settleRes?.ok) {
      return { healed: false, refuseReason: 'SETTLE_EXECUTION_FAILED' }
    }

    const archivedPath = await archiveLockFileToResolved(targetLock.lockPath, {
      requestId: targetRequestId,
      operation: targetOperation,
      pid: targetLock.pid,
      pidAlive: false,
      hasSubmission: false,
      reason: `${settleReason} [tier1_auto_reconcile:requestId=${targetRequestId}]`,
      archivedBy: 'dsh-tier1-safe-auto-reconcile'
    })

    this.autoReconciledNotSentCount += 1
    this.autoReconcileAuditLog.push({
      at: verifiedAt,
      platform: 'boss',
      requestId: targetRequestId,
      operation: targetOperation,
      reasonCode: 'TIER1_AUTO_RECONCILED_NOT_SENT',
      settled: true,
      historyComplete: true,
      historyCount: 0
    })
    if (this.autoReconcileAuditLog.length > 100) {
      this.autoReconcileAuditLog.splice(0, this.autoReconcileAuditLog.length - 100)
    }

    return {
      healed: true,
      requestId: targetRequestId,
      operation: targetOperation,
      archivedPath,
      offlinePreSubmissionHeal: false
    }
  }

  getAutoMarkReadBackoffState(
    platform: PlatformId,
    accountId?: string
  ): { consecutiveFailures: number; pausedUntil: number; isPaused: boolean } {
    const slotKey = accountId
      ? makeChannelSlotKey(platform, accountId)
      : this.resolveActiveSlotKey(platform)
    const entry = this.autoMarkReadFailureState.get(slotKey)
    if (!entry) {
      return { consecutiveFailures: 0, pausedUntil: 0, isPaused: false }
    }
    const nowMs = this.now()
    if (entry.pausedUntil > 0 && entry.pausedUntil <= nowMs) {
      this.autoMarkReadFailureState.delete(slotKey)
      return { consecutiveFailures: 0, pausedUntil: 0, isPaused: false }
    }
    return {
      consecutiveFailures: entry.consecutiveFailures,
      pausedUntil: entry.pausedUntil,
      isPaused: entry.pausedUntil > nowMs
    }
  }

  private resolveConversationMarkReadTarget(
    platform: PlatformId,
    hints: {
      candidateRef?: string
      uid?: string
      sessionId?: string
      jobId?: string
      input?: Record<string, unknown>
      data?: Record<string, unknown> | null
    }
  ): { targetId: string; markInput: Record<string, unknown> } | null {
    const inp = hints.input ?? {}
    const data = hints.data ?? null
    const firstNonEmpty = (values: unknown[]): string => {
      for (const v of values) {
        if (typeof v === 'string' && v.trim()) return v.trim()
        if (typeof v === 'number' && Number.isFinite(v)) return String(v)
      }
      return ''
    }
    const asRec = (v: unknown): Record<string, unknown> | null =>
      v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null

    const inpCand = asRec(inp.candidate)
    const inpConv = asRec(inp.conversation)
    const dataCand = asRec(data?.candidate)

    if (platform === 'liepin') {
      const targetRef = firstNonEmpty([
        hints.candidateRef,
        inp.candidateRef,
        inpCand?.candidateRef,
        data?.candidateRef,
        dataCand?.candidateRef,
        inp.uid,
        hints.uid
      ])
      if (!targetRef) return null
      return {
        targetId: targetRef,
        markInput: { candidateRef: targetRef }
      }
    }

    if (platform === 'boss') {
      const rawCandidates = [
        hints.uid,
        inp.uid,
        inpConv?.uid,
        inpCand?.uid,
        inpCand?.friendId,
        inpCand?.rawUid,
        inpCand?.geekId,
        data?.uid,
        hints.candidateRef,
        inp.candidateRef,
        inp.securityId,
        inpCand?.securityId
      ]
      let resolvedUid = ''
      for (const val of rawCandidates) {
        const s = firstNonEmpty([val])
        if (!s) continue
        if (/^\d+$/.test(s)) {
          resolvedUid = s
          break
        }
        const convHit = this.bossConversationCache.get(this.scopedCacheKey('boss', s))
        const candHit = this.bossCandidateCache.get(this.scopedCacheKey('boss', s))?.candidate
        const numericFromCache = firstNonEmpty([
          convHit?.uid,
          convHit?.friendId,
          candHit?.uid,
          candHit?.geekId,
          candHit?.rawUid
        ])
        if (/^\d+$/.test(numericFromCache)) {
          resolvedUid = numericFromCache
          break
        }
      }
      if (!resolvedUid) {
        // Fallback for mock tests using non-numeric uid strings (e.g. "boss-u-1")
        resolvedUid = firstNonEmpty([
          hints.uid,
          inp.uid,
          inpConv?.uid,
          inpCand?.uid,
          hints.candidateRef,
          inp.candidateRef
        ])
      }
      if (!resolvedUid) return null
      return {
        targetId: resolvedUid,
        markInput: { uid: resolvedUid }
      }
    }

    if (platform === 'zhilian') {
      // A04: Only accept plausible Zhilian chat UIDs (1-15 digits, positive integer), rejecting
      // 32-digit synthetic numeric archive/export keys, and detect conflicts between chat sources!
      const isPlausibleChatUid = (v: unknown): string => {
        if (typeof v === 'number' && Number.isSafeInteger(v) && v > 0) {
          const s = String(v)
          return /^[1-9]\d{0,14}$/.test(s) ? s : ''
        }
        if (typeof v === 'string') {
          const t = v.trim()
          return /^[1-9]\d{0,14}$/.test(t) ? t : ''
        }
        return ''
      }
      const attachmentId = firstNonEmpty([
        inp.attachmentIdText,
        inp.attachmentId,
        inp.attachmentMessageId,
        data?.attachmentId
      ])
      const resumeRef = firstNonEmpty([
        inp.resumeNumber,
        inpCand?.resumeNumber,
        hints.candidateRef,
        inp.candidateRef
      ])
      const sessionId = firstNonEmpty([hints.sessionId, inp.sessionId, data?.sessionId])
      const resolveChatUidFromCache = (v: string | undefined): string => {
        if (!v) return ''
        const hit = this.zhilianResumeToUidCache.get(this.scopedCacheKey('zhilian', v)) ?? ''
        return isPlausibleChatUid(hit)
      }
      const attResolved = attachmentId
        ? isPlausibleChatUid(
            this.zhilianAttachmentUidMap.get(this.scopedCacheKey('zhilian', attachmentId))
          )
        : ''
      const cacheEvidencedUids = [
        attResolved,
        resolveChatUidFromCache(resumeRef),
        resolveChatUidFromCache(sessionId),
        resolveChatUidFromCache(hints.uid)
      ].filter(Boolean)
      const directChatFieldUids = [
        inpCand?.userMasterId,
        inpCand?.userId,
        inp.userId,
        data?.userId,
        data?.uid,
        hints.uid,
        inp.uid
      ]
        .map(isPlausibleChatUid)
        .filter(Boolean)

      const distinctCacheUids = new Set(cacheEvidencedUids)
      const distinctDirectUids = new Set(directChatFieldUids)
      // If multiple chat-evidenced sources disagree -> conflict -> skip mark-read safely!
      if (distinctCacheUids.size > 1 || distinctDirectUids.size > 1) {
        return null
      }
      const primaryCacheUid = cacheEvidencedUids[0] ?? ''
      const primaryDirectUid = directChatFieldUids[0] ?? ''
      if (primaryCacheUid && primaryDirectUid && primaryCacheUid !== primaryDirectUid) {
        return null
      }
      // P0-05 / A04: NEVER accept raw 32-digit numeric strings or unverified archive keys as chat UID!
      const resolvedUid = primaryCacheUid || primaryDirectUid
      if (!resolvedUid) return null
      const jobNumber = firstNonEmpty([
        inp.jobNumber,
        hints.jobId,
        inp.jobId,
        inpCand?.jobNumber,
        this.zhilianConversationCache.get(this.scopedCacheKey('zhilian', resolvedUid))?.jobNumber
      ])
      return {
        targetId: resolvedUid,
        markInput: {
          uid: resolvedUid,
          ...(jobNumber ? { jobNumber } : {})
        }
      }
    }

    // 51job
    const target51 = firstNonEmpty([
      hints.candidateRef,
      inp.candidateRef,
      hints.uid,
      inp.uid,
      data?.candidateRef
    ])
    return target51 ? { targetId: target51, markInput: {} } : null
  }

  private attachAutoMarkReadOutcome(
    primaryResult: CliExecutionResult<Record<string, unknown>>,
    outcome: AutoMarkReadOutcome
  ): CliExecutionResult<Record<string, unknown>> {
    const baseData =
      primaryResult.data &&
      typeof primaryResult.data === 'object' &&
      !Array.isArray(primaryResult.data)
        ? (primaryResult.data as Record<string, unknown>)
        : {}
    return {
      ...primaryResult,
      data: {
        ...baseData,
        autoMarkRead: outcome
      }
    }
  }

  private isReplayedOrDuplicateResult(data: Record<string, unknown> | null | undefined): boolean {
    if (!data) return false
    if (data.replayed === true || data.duplicatePrevented === true) return true
    for (const key of ['receipt', 'result', 'action'] as const) {
      const nested = data[key]
      if (isPlainRecord(nested) && (nested.replayed === true || nested.duplicatePrevented === true)) {
        return true
      }
    }
    return false
  }

  private hasConfirmedUnreadInboundMessages(
    platform: PlatformId,
    action: 'history' | 'attachments' | 'download' | 'request-attachment' | 'accept-attachment' | 'send',
    data: Record<string, unknown> | null | undefined,
    targetId: string
  ): { confirmed: boolean; skippedReason?: AutoMarkReadOutcome['skippedReason'] } {
    if (!data) {
      return { confirmed: false, skippedReason: 'no_unread_inbound_messages' }
    }
    // Explicit zero-unread / no-unread signal always skips
    if (
      data.unreadCount === 0 ||
      data.unread === 0 ||
      data.hasUnread === false ||
      data.hasUnreadInbound === false
    ) {
      return { confirmed: false, skippedReason: 'no_unread_inbound_messages' }
    }
    // Explicit positive unread signal confirms immediately
    if (
      (typeof data.unreadCount === 'number' && data.unreadCount > 0) ||
      (typeof data.unread === 'number' && data.unread > 0) ||
      data.hasUnread === true ||
      data.hasUnreadInbound === true
    ) {
      return { confirmed: true }
    }

    if (action === 'history') {
      const rawMessages = Array.isArray(data.messages)
        ? data.messages
        : Array.isArray(data.items)
          ? data.items
          : null
      if (rawMessages !== null) {
        if (rawMessages.length === 0) {
          return { confirmed: false, skippedReason: 'no_messages_in_history' }
        }
        const isOutboundMessage = (m: Record<string, unknown>): boolean => {
          if (m.isSelf === true || m.fromSelf === true || m.isMe === true) return true
          const dir = typeof m.direction === 'string' ? m.direction.trim().toLowerCase() : ''
          if (dir === 'outbound' || dir === 'out' || dir === 'sent') return true
          const sender = String(m.senderRole ?? m.sender ?? m.from ?? '').trim().toLowerCase()
          if (sender === 'self' || sender === 'me' || sender === 'hr' || sender === 'recruiter') {
            return true
          }
          if (platform === 'boss' && isPlainRecord(m.from) && m.from.uid !== undefined) {
            return String(m.from.uid) !== targetId
          }
          return false
        }
        const isExplicitlyRead = (m: Record<string, unknown>): boolean =>
          m.read === true || m.isRead === true || m.unread === false

        const candidateInbound = rawMessages.filter(
          (item): item is Record<string, unknown> => isPlainRecord(item) && !isOutboundMessage(item)
        )
        if (candidateInbound.length === 0) {
          return { confirmed: false, skippedReason: 'no_inbound_message_to_mark' }
        }
        const hasUnreadInbound = candidateInbound.some((m) => !isExplicitlyRead(m))
        if (!hasUnreadInbound) {
          return { confirmed: false, skippedReason: 'no_unread_inbound_messages' }
        }
        return { confirmed: true }
      }
      // Also consult BOSS / Zhilian history caches if available
      if (platform === 'zhilian') {
        const cached = this.zhilianHistoryCache.get(this.scopedCacheKey('zhilian', targetId))
        if (cached && cached.messages.length === 0) {
          return { confirmed: false, skippedReason: 'no_messages_in_history' }
        }
      }
      if (platform === 'boss' && this.bossHistoryCache.has(this.scopedCacheKey('boss', targetId))) {
        const cachedMsgs = this.bossHistoryCache.get(this.scopedCacheKey('boss', targetId)) ?? []
        const hasInboundFromPeer = cachedMsgs.some(
          (m) => String((m.from as Record<string, unknown> | undefined)?.uid ?? '') === targetId
        )
        if (!hasInboundFromPeer) {
          return { confirmed: false, skippedReason: 'no_inbound_message_to_mark' }
        }
      }
      return { confirmed: false, skippedReason: 'no_unread_inbound_messages' }
    }

    if (action === 'download' || action === 'send') {
      // Downloading an inbound candidate attachment or replying cleanly after unread inbound
      // confirms inbound candidate activity unless the payload explicitly reports empty history.
      if (Array.isArray(data.messages) && data.messages.length === 0) {
        return { confirmed: false, skippedReason: 'no_unread_inbound_messages' }
      }
      return { confirmed: true }
    }

    return { confirmed: false, skippedReason: 'non_inbound_read_skipped' }
  }

  /**
   * Public helper used by host tools to run safe post-verification mark-read AFTER
   * attachment SHA-256 verification and InboxReconcileStore update complete.
   */
  async maybeAutoMarkReadAfterVerifiedAction(
    platform: PlatformId,
    primaryResult: CliExecutionResult<Record<string, unknown>>,
    hints: {
      action: 'download' | 'send'
      candidateRef?: string
      uid?: string
      sessionId?: string
      jobId?: string
      input?: Record<string, unknown>
      workspaceDir?: string
      skipAutoMarkRead?: boolean
      markReadAfterCleanSend?: boolean
    }
  ): Promise<CliExecutionResult<Record<string, unknown>>> {
    return this.autoMarkConversationReadAfterChatAction(platform, primaryResult, hints)
  }

  private async autoMarkConversationReadAfterChatAction(
    platform: PlatformId,
    primaryResult: CliExecutionResult<Record<string, unknown>>,
    hints: {
      action: 'history' | 'attachments' | 'download' | 'request-attachment' | 'accept-attachment' | 'send'
      candidateRef?: string
      uid?: string
      sessionId?: string
      jobId?: string
      input?: Record<string, unknown>
      workspaceDir?: string
      skipAutoMarkRead?: boolean
      markReadAfterCleanSend?: boolean
    }
  ): Promise<CliExecutionResult<Record<string, unknown>>> {
    if (!primaryResult.ok || hints.skipAutoMarkRead === true || !this.autoMarkReadEnabled) {
      return primaryResult
    }

    const target = this.resolveConversationMarkReadTarget(platform, {
      candidateRef: hints.candidateRef,
      uid: hints.uid,
      sessionId: hints.sessionId,
      jobId: hints.jobId,
      input: hints.input,
      data: primaryResult.data
    })

    const activeSlotKey = this.resolveActiveSlotKey(platform)
    // Item #290 P0-3 Gate 1: NEVER trigger autoMarkRead when result is replayed or duplicatePrevented!
    if (this.isReplayedOrDuplicateResult(primaryResult.data)) {
      return this.attachAutoMarkReadOutcome(primaryResult, {
        attempted: false,
        ok: true,
        platform,
        ...(target ? { targetId: target.targetId } : {}),
        skippedReason: 'replayed_or_duplicate'
      })
    }

    // Item #558 R3 boundary: NEVER auto-mark-read when upstream explicitly reports
    // `deliveryConfirmed === false` or `acceptedOnly === true` (acceptance != delivery).
    if (
      primaryResult.data?.deliveryConfirmed === false ||
      primaryResult.data?.acceptedOnly === true
    ) {
      return this.attachAutoMarkReadOutcome(primaryResult, {
        attempted: false,
        ok: true,
        platform,
        ...(target ? { targetId: target.targetId } : {}),
        skippedReason: 'delivery_unconfirmed'
      })
    }

    // Upstream command already confirmed mark-read in-band (e.g. Zhilian send/request-attachment, BOSS send-message)
    if (
      primaryResult.data?.markReadConfirmed === true ||
      primaryResult.data?.readOk === true
    ) {
      if (target) {
        this.lastAutoMarkReadAt.set(`${activeSlotKey}:${target.targetId}`, this.now())
      }
      return this.attachAutoMarkReadOutcome(primaryResult, {
        attempted: false,
        ok: true,
        platform,
        ...(target ? { targetId: target.targetId } : {}),
        alreadyConfirmedByCommand: true
      })
    }

    if (platform === '51job') {
      return this.attachAutoMarkReadOutcome(primaryResult, {
        attempted: false,
        ok: false,
        platform: '51job',
        ...(target ? { targetId: target.targetId } : {}),
        skippedReason: '51job_cli_unsupported'
      })
    }

    // Item #404 P0: Read-only `history` MUST NEVER prematurely clear unread badges!
    if (hints.action === 'history') {
      return this.attachAutoMarkReadOutcome(primaryResult, {
        attempted: false,
        ok: true,
        platform,
        ...(target ? { targetId: target.targetId } : {}),
        skippedReason: 'history_read_does_not_mark_read'
      })
    }

    // Item #404 P0: BOSS `accept-attachment` precedes `download` — NEVER clear unread before download & archive!
    if (hints.action === 'accept-attachment') {
      return this.attachAutoMarkReadOutcome(primaryResult, {
        attempted: false,
        ok: true,
        platform,
        ...(target ? { targetId: target.targetId } : {}),
        skippedReason: 'accept_attachment_pending_download'
      })
    }

    // Item #290 + #404 Gate 2: NEVER trigger autoMarkRead automatically after outbound write commands (`request-attachment`, `send` without clean inbound closure, `greet`)!
    // Preserves E-290-02 (`channelSend` without verified inbound closure returns `outbound_write_skipped`).
    if (
      hints.action === 'request-attachment' ||
      (hints.action === 'send' && hints.markReadAfterCleanSend !== true)
    ) {
      return this.attachAutoMarkReadOutcome(primaryResult, {
        attempted: false,
        ok: true,
        platform,
        ...(target ? { targetId: target.targetId } : {}),
        skippedReason: 'outbound_write_skipped'
      })
    }

    // Item #404 Gate 3: ONLY allow autoMarkRead after verified `download` (or explicitly verified clean text-only `send`)
    if (
      hints.action !== 'download' &&
      !(hints.action === 'send' && hints.markReadAfterCleanSend === true)
    ) {
      return this.attachAutoMarkReadOutcome(primaryResult, {
        attempted: false,
        ok: true,
        platform,
        ...(target ? { targetId: target.targetId } : {}),
        skippedReason: 'non_inbound_read_skipped'
      })
    }

    if (!target) {
      return this.attachAutoMarkReadOutcome(primaryResult, {
        attempted: false,
        ok: false,
        platform,
        skippedReason: 'missing_target'
      })
    }

    // Item #404 P0: Block autoMarkRead if unresolved attachments or unanswered questions remain in this thread
    if (this.autoMarkReadThreadGuard) {
      const activeAccountId = this.slotContext.getStore()?.accountId ?? 'default'
      const guardDecision = await this.autoMarkReadThreadGuard({
        platform,
        accountId: activeAccountId,
        targetId: target.targetId,
        action: hints.action
      })
      if (!guardDecision.allowed) {
        return this.attachAutoMarkReadOutcome(primaryResult, {
          attempted: false,
          ok: true,
          platform,
          targetId: target.targetId,
          skippedReason: 'pending_items_remain_in_thread'
        })
      }
    }

    // Item #290 P0-3 Gate 4: Confirm unread inbound messages from candidate before spawning mark-read!
    const unreadCheck = this.hasConfirmedUnreadInboundMessages(
      platform,
      hints.action,
      primaryResult.data,
      target.targetId
    )
    if (!unreadCheck.confirmed) {
      return this.attachAutoMarkReadOutcome(primaryResult, {
        attempted: false,
        ok: true,
        platform,
        targetId: target.targetId,
        skippedReason: unreadCheck.skippedReason ?? 'no_unread_inbound_messages'
      })
    }

    // Skip cleanly on Liepin if another action is already queued on this slot mutex so we never add extra HTTP contention
    if (platform === 'liepin' && (this.platformQueueCounts.get(activeSlotKey) ?? 0) > 1) {
      return this.attachAutoMarkReadOutcome(primaryResult, {
        attempted: false,
        ok: true,
        platform,
        targetId: target.targetId,
        skippedReason: 'slot_busy_skipped'
      })
    }

    const dedupKey = `${activeSlotKey}:${target.targetId}`
    if (this.inAutoMarkReadKeys.has(dedupKey)) {
      return primaryResult
    }

    const nowMs = this.now()
    const failureState = this.autoMarkReadFailureState.get(activeSlotKey)
    if (failureState && failureState.pausedUntil > nowMs) {
      return this.attachAutoMarkReadOutcome(primaryResult, {
        attempted: false,
        ok: false,
        platform,
        targetId: target.targetId,
        skippedReason: 'backoff_paused'
      })
    }
    if (failureState && failureState.pausedUntil > 0 && failureState.pausedUntil <= nowMs) {
      this.autoMarkReadFailureState.delete(activeSlotKey)
    }

    const lastMarkedAt = this.lastAutoMarkReadAt.get(dedupKey)
    if (
      lastMarkedAt !== undefined &&
      this.autoMarkReadDedupMs > 0 &&
      nowMs - lastMarkedAt < this.autoMarkReadDedupMs
    ) {
      return this.attachAutoMarkReadOutcome(primaryResult, {
        attempted: false,
        ok: true,
        platform,
        targetId: target.targetId,
        skippedReason: 'recently_marked_read'
      })
    }

    const recordAutoMarkReadFailure = (code?: string | null): void => {
      const current = this.autoMarkReadFailureState.get(activeSlotKey) ?? {
        consecutiveFailures: 0,
        pausedUntil: 0
      }
      const nextFailures = current.consecutiveFailures + 1
      const failNowMs = this.now()
      const pausedUntil =
        this.autoMarkReadFailureThreshold > 0 &&
        nextFailures >= this.autoMarkReadFailureThreshold
          ? failNowMs + this.autoMarkReadBackoffMs
          : 0
      this.autoMarkReadFailureState.set(activeSlotKey, {
        consecutiveFailures: nextFailures,
        pausedUntil
      })
      if (pausedUntil > 0) {
        console.warn(
          `[recruiting] autoMarkRead paused on ${activeSlotKey} for ${Math.round(this.autoMarkReadBackoffMs / 1000)}s after ${nextFailures} consecutive failures (lastCode=${code || 'UNKNOWN'})`
        )
      }
    }

    const isBackoffCountableFailure = (res: CliExecutionResult<Record<string, unknown>>): boolean => {
      if (res.errorCode === 'CAPABILITY_UNAVAILABLE') return false
      if (res.data?.outcome === 'blocked') return false
      const upper = (res.errorCode ?? '').toUpperCase()
      if (
        upper === 'CONVERSATION_EVIDENCE_REQUIRED' ||
        upper === 'HANDLED_EVIDENCE_REQUIRED'
      ) {
        return false
      }
      return true
    }

    this.inAutoMarkReadKeys.add(dedupKey)
    try {
      const mrRes = await this.channelMarkRead(platform, {
        execute: true,
        input: {
          ...target.markInput,
          reason: `处理会话自动标记已读（${hints.action}）`
        },
        workspaceDir: hints.workspaceDir,
        timeoutMs: this.autoMarkReadTimeoutMs,
        isAutoMarkRead: true
      })
      if (mrRes.ok) {
        this.autoMarkReadFailureState.delete(activeSlotKey)
        this.lastAutoMarkReadAt.set(dedupKey, this.now())
        return this.attachAutoMarkReadOutcome(primaryResult, {
          attempted: true,
          ok: true,
          platform,
          targetId: target.targetId
        })
      }
      if (isBackoffCountableFailure(mrRes)) {
        recordAutoMarkReadFailure(mrRes.errorCode)
      }
      return this.attachAutoMarkReadOutcome(primaryResult, {
        attempted: true,
        ok: false,
        platform,
        targetId: target.targetId,
        errorCode: mrRes.errorCode,
        errorMessage: mrRes.errorMessage
      })
    } catch (err) {
      recordAutoMarkReadFailure('AUTO_MARK_READ_ERROR')
      return this.attachAutoMarkReadOutcome(primaryResult, {
        attempted: true,
        ok: false,
        platform,
        targetId: target.targetId,
        errorCode: 'AUTO_MARK_READ_ERROR',
        errorMessage: err instanceof Error ? err.message : String(err)
      })
    } finally {
      this.inAutoMarkReadKeys.delete(dedupKey)
    }
  }

  updateConfig(
    patch: Partial<
      Pick<
        NodeCliRunnerOptions,
        | 'nodeBinaryPath'
        | 'recruitingSkillsPath'
        | 'hrWorkspace'
        | 'sessionFilePath'
        | 'platformSessionPaths'
      >
    >
  ): void {
    if (patch.nodeBinaryPath !== undefined) {
      this.nodeBinaryPath = patch.nodeBinaryPath || 'node'
    }
    if (patch.recruitingSkillsPath !== undefined) {
      this.recruitingSkillsPath = patch.recruitingSkillsPath
    }
    if (patch.hrWorkspace !== undefined) {
      this.hrWorkspace = patch.hrWorkspace
    }
    if (patch.sessionFilePath !== undefined) {
      this.sessionFilePath = patch.sessionFilePath
      if (patch.sessionFilePath) {
        this.platformSessionPaths.set('liepin', patch.sessionFilePath)
      }
    }
    if (patch.platformSessionPaths) {
      for (const [p, fp] of Object.entries(patch.platformSessionPaths)) {
        if (fp) this.platformSessionPaths.set(p as PlatformId, fp)
      }
    }
  }

  setPlatformSessionPath(platform: PlatformId, filePath: string, accountId?: string): void {
    const resolved = path.resolve(expandHomeDir(filePath))
    const slotKey = makeChannelSlotKey(platform, accountId)
    this.slotSessionPaths.set(slotKey, resolved)
    if (!accountId || accountId === DEFAULT_ACCOUNT_SLOT_ID) {
      this.platformSessionPaths.set(platform, resolved)
      if (platform === 'liepin') {
        this.sessionFilePath = resolved
      }
    }
  }

  getPlatformSessionPath(platform: PlatformId, accountId?: string): string | undefined {
    const slotKey = makeChannelSlotKey(platform, accountId)
    return (
      this.slotSessionPaths.get(slotKey) ??
      (!accountId || accountId === DEFAULT_ACCOUNT_SLOT_ID
        ? this.platformSessionPaths.get(platform)
        : undefined)
    )
  }

  getRecruitingSkillsPath(): string {
    return this.recruitingSkillsPath
  }

  abortActive(platformOrSlot?: PlatformId | ChannelSlotKey, accountId?: string): void {
    if (platformOrSlot) {
      const slotKey: ChannelSlotKey = platformOrSlot.includes(':')
        ? (platformOrSlot as ChannelSlotKey)
        : makeChannelSlotKey(platformOrSlot as PlatformId, accountId)
      const ctrl = this.activeAbortControllers.get(slotKey)
      ctrl?.abort()
      this.activeAbortControllers.delete(slotKey)
      return
    }
    for (const [k, ctrl] of this.activeAbortControllers.entries()) {
      ctrl.abort()
      this.activeAbortControllers.delete(k)
    }
  }

  async resolveCliEntryPath(platform: PlatformId = 'liepin'): Promise<string> {
    const envVar = PLATFORM_BIN_ENV_VARS[platform]
    const envOverride = (process.env[envVar] || '').trim()
    if (envOverride) {
      return path.resolve(expandHomeDir(envOverride))
    }
    const candidates = [
      path.join(
        this.recruitingSkillsPath,
        'packages',
        platform,
        'bin',
        `recruit-${platform}.mjs`
      ),
      ...(platform === 'liepin'
        ? [path.join(this.recruitingSkillsPath, 'packages', 'liepin', 'scripts', 'cli.mjs')]
        : [])
    ]
    for (const candidate of candidates) {
      try {
        await fs.access(candidate)
        return candidate
      } catch {
        // Try next candidate
      }
    }
    return candidates[0]
  }

  private resolveWhoamiTimeoutMs(): number {
    // Exempt from #204's 300s/360s static platform floor: 45s idle baseline dynamically renewed
    // on stderr `action_pacing` / `human_break` progress events up to WHOAMI_MAX_TIMEOUT_MS (240s).
    if (this.hasCustomDefaultTimeout) return this.defaultTimeoutMs
    return Math.min(this.defaultTimeoutMs, DEFAULT_WHOAMI_TIMEOUT_MS)
  }

  async whoami(): Promise<CliExecutionResult<LiepinWhoamiData>> {
    return this.runLiepinCommand<LiepinWhoamiData>(['whoami'], {
      timeoutMs: this.resolveWhoamiTimeoutMs()
    })
  }

  async quota(): Promise<CliExecutionResult<LiepinQuotaData>> {
    return this.runLiepinCommand<LiepinQuotaData>(['quota'])
  }

  async jobs(
    options: { onlineOnly?: boolean; workspaceDir?: string; timeoutMs?: number } = {}
  ): Promise<CliExecutionResult<LiepinJobsData>> {
    return this.channelJobs('liepin', options)
  }

  async workspaceInit(workspaceDir?: string): Promise<CliExecutionResult<LiepinWorkspaceInitData>> {
    return this.runLiepinCommand<LiepinWorkspaceInitData>(['workspace', 'init'], {
      workspaceDir
    })
  }

  async workspaceBind(
    inputFilePath: string,
    workspaceDir?: string
  ): Promise<CliExecutionResult<Record<string, unknown>>> {
    return this.runLiepinCommand<Record<string, unknown>>(
      ['workspace', 'bind', '--input', inputFilePath],
      { workspaceDir }
    )
  }

  async workspaceClearHold(
    note: string,
    workspaceDir?: string,
    options: {
      humanVerified?: boolean
      accountId?: string | null
      disallowRiskUpgrade?: boolean
      expectedStopHash?: string | null
    } = {}
  ): Promise<CliExecutionResult<Record<string, unknown>>> {
    const args = ['workspace', 'clear-hold', '--note', note]
    if (options.humanVerified === true) args.push('--human-verified')
    args.push('--execute')
    return this.runLiepinCommand<Record<string, unknown>>(args, {
      workspaceDir,
      humanVerifiedClearHold: options.humanVerified === true
    })
  }

  async doctor(workspaceDir?: string): Promise<CliExecutionResult<LiepinDoctorData>> {
    const res = await this.runLiepinCommand<Record<string, unknown>>(['doctor'], {
      workspaceDir
    })
    const payload = parseLastJsonObject(res.rawStdout) ?? parseLastJsonObject(res.rawStderr)
    const parsed = parseLiepinDoctorData(payload ?? res.data)
    return {
      ...res,
      data: parsed
    }
  }

  async reconcile(params: {
    requestId: string
    messageId?: string
    jobNumber?: string
    settle?: 'confirmed-not-sent' | 'confirmed-sent' | 'confirmed-accepted' | 'abandoned-no-retry'
    reason?: string
    execute?: boolean
    workspaceDir?: string
  }): Promise<CliExecutionResult<Record<string, unknown>>> {
    return this.channelReconcile('liepin', params)
  }

  async jobDoctor(jobId?: string): Promise<CliExecutionResult<Record<string, unknown>>> {
    const args = ['job', 'doctor']
    if (jobId) args.push('--job-id', jobId)
    return this.runLiepinCommand<Record<string, unknown>>(args)
  }

  async recommend(params: {
    jobId: string
    input?: Record<string, unknown>
    resume?: boolean
    workspaceDir?: string
  }): Promise<CliExecutionResult<Record<string, unknown>>> {
    if (params.input && Object.keys(params.input).length > 0) {
      return withTempJsonInputFile('dsh-lp-recommend', params.input, (filePath) => {
        const args = ['recommend', '--job-id', params.jobId, '--input', filePath]
        if (params.resume === true) args.push('--resume')
        return this.runLiepinCommand<Record<string, unknown>>(args, {
          workspaceDir: params.workspaceDir
        })
      })
    }
    const args = ['recommend', '--job-id', params.jobId]
    if (params.resume === true) args.push('--resume')
    return this.runLiepinCommand<Record<string, unknown>>(args, {
      workspaceDir: params.workspaceDir
    })
  }

  async search(params: {
    jobId: string
    input: Record<string, unknown>
    resume?: boolean
    workspaceDir?: string
  }): Promise<CliExecutionResult<Record<string, unknown>>> {
    return withTempJsonInputFile('dsh-lp-search', params.input, (filePath) => {
      const args = ['search', '--job-id', params.jobId, '--input', filePath]
      if (params.resume === true) args.push('--resume')
      return this.runLiepinCommand<Record<string, unknown>>(args, {
        workspaceDir: params.workspaceDir
      })
    })
  }

  async ledgerCursors(
    params: {
      jobId?: string
      channel?: 'recommend' | 'search'
      reset?: boolean
      workspaceDir?: string
    } = {}
  ): Promise<CliExecutionResult<Record<string, unknown>>> {
    const args = ['ledger', 'cursors']
    if (params.jobId) args.push('--job-id', params.jobId)
    if (params.channel) args.push('--channel', params.channel)
    if (params.reset === true) args.push('--reset')
    return this.runLiepinCommand<Record<string, unknown>>(args, {
      workspaceDir: params.workspaceDir
    })
  }

  async resume(params: {
    input: Record<string, unknown>
    execute?: boolean
    workspaceDir?: string
  }): Promise<CliExecutionResult<Record<string, unknown>>> {
    return withTempJsonInputFile('dsh-lp-resume', params.input, (filePath) => {
      const args = ['resume', '--input', filePath]
      if (params.execute) args.push('--execute')
      return this.runLiepinCommand<Record<string, unknown>>(args, {
        workspaceDir: params.workspaceDir
      })
    })
  }

  async attachments(
    params: {
      candidateRef?: string
      attachmentMessageId?: string
      workspaceDir?: string
      skipAutoMarkRead?: boolean
    } = {}
  ): Promise<CliExecutionResult<Record<string, unknown>>> {
    const args = ['attachments']
    if (params.candidateRef) {
      args.push('--candidate-ref', params.candidateRef)
    }
    if (params.attachmentMessageId) {
      args.push('--attachment-message-id', params.attachmentMessageId)
    }
    const res = await this.runLiepinCommand<Record<string, unknown>>(args, {
      workspaceDir: params.workspaceDir
    })
    if (params.candidateRef?.trim()) {
      return this.autoMarkConversationReadAfterChatAction('liepin', res, {
        action: 'attachments',
        candidateRef: params.candidateRef,
        workspaceDir: params.workspaceDir,
        skipAutoMarkRead: params.skipAutoMarkRead
      })
    }
    return res
  }

  async download(params: {
    input: Record<string, unknown>
    execute?: boolean
    workspaceDir?: string
    skipAutoMarkRead?: boolean
  }): Promise<CliExecutionResult<Record<string, unknown>>> {
    const res = await withTempJsonInputFile('dsh-lp-download', params.input, (filePath) => {
      const args = ['download', '--input', filePath]
      if (params.execute) args.push('--execute')
      return this.runLiepinCommand<Record<string, unknown>>(args, {
        workspaceDir: params.workspaceDir
      })
    })
    if (params.execute === true) {
      return this.autoMarkConversationReadAfterChatAction('liepin', res, {
        action: 'download',
        input: params.input,
        workspaceDir: params.workspaceDir,
        skipAutoMarkRead: params.skipAutoMarkRead
      })
    }
    return res
  }

  async channelWhoami(
    platform: PlatformId,
    workspaceDir?: string,
    options: { internalRecoveryProbe?: boolean; probeSessionStop?: boolean } = {}
  ): Promise<CliExecutionResult<LiepinWhoamiData>> {
    const useProbeSessionStop =
      (platform === 'zhilian' || platform === 'boss') && options.probeSessionStop === true
    const args = useProbeSessionStop ? ['whoami', '--probe-session-stop'] : ['whoami']
    const res = await this.runChannelCommand<LiepinWhoamiData>(platform, args, {
      workspaceDir,
      timeoutMs: this.resolveWhoamiTimeoutMs(),
      internalRecoveryProbe: options.internalRecoveryProbe
    })
    if (useProbeSessionStop && !res.ok) {
      const combinedErr = `${res.errorCode ?? ''} ${res.errorMessage ?? ''} ${res.rawStderr ?? ''} ${res.rawStdout ?? ''}`
      const isUnknownOption = /UNKNOWN_OPTION|unknown option|unrecognized option|unknown flag/i.test(
        combinedErr
      )
      const isBossStopPrecheckBlock =
        platform === 'boss' &&
        /BOSS_PLATFORM_PAUSED/i.test(combinedErr) &&
        /BOSS_SESSION_INVALID/i.test(combinedErr)
      if (isUnknownOption || isBossStopPrecheckBlock) {
        // Item #558 e6457 / P0-01: Legacy CLI lacks `--probe-session-stop` support (cannot verify
        // session-expiry stop without pre-deleting `platform-stop.json`). NEVER silently fall back
        // to plain `whoami` or unlink `platform-stop.json`; return an explicit fail-closed result!
        const platLabel = platform === 'boss' ? 'BOSS直聘' : '智联招聘'
        return {
          ...res,
          ok: false,
          errorCode: 'RECOVERY_PROBE_UNSUPPORTED',
          errorMessage:
            `${platLabel}当前运行组件尚不支持在不删除停机记录的情况下进行登录核验，已保留原有保护状态，请联系管理员升级组件后再核验。`
        }
      }
    }
    if (res.ok) {
      const authCheck = validateAuthoritativeWhoamiPayload(platform, res.data, {
        requireNonEmptyIdentity: platform === 'boss'
      })
      if (!authCheck.ok) {
        const errCode = authCheck.reasonCode ?? (platform === 'boss' ? 'BOSS_IDENTITY_UNVERIFIED' : 'SESSION_EXPIRED')
        const errMsg = authCheck.detail ?? '平台身份核验未通过权威一致性校验。'
        return {
          ...res,
          ok: false,
          category: authCheck.isRiskBlocked ? 'risk_blocked' : 'auth_required',
          errorCode: errCode,
          errorMessage: errMsg,
          signal: {
            ...res.signal,
            category: authCheck.isRiskBlocked ? 'risk_blocked' : 'auth_required',
            kind: 'risk_or_auth',
            isRiskBlocked: authCheck.isRiskBlocked,
            isAuthLost: authCheck.isAuthLost,
            retryable: false,
            code: errCode,
            chineseReason: errMsg
          }
        }
      }
    }
    return res
  }

  private resolvePlatformTimeoutMs(platform: PlatformId, bossFloorMs: number): number | undefined {
    if (platform !== 'boss') return undefined
    if (this.hasCustomDefaultTimeout) return this.defaultTimeoutMs
    return Math.max(this.defaultTimeoutMs, bossFloorMs)
  }

  private resolveEffectiveTimeoutBudget(
    platform: PlatformId,
    subArgs: string[],
    explicitTimeoutMs?: number,
    options: { strictTimeoutCap?: boolean; isAutoMarkRead?: boolean } = {}
  ): { timeoutMs: number; maxTimeoutMs: number } {
    if (options.strictTimeoutCap && explicitTimeoutMs !== undefined) {
      const bounded = Math.max(1_000, explicitTimeoutMs)
      return { timeoutMs: bounded, maxTimeoutMs: bounded }
    }
    if (options.isAutoMarkRead && explicitTimeoutMs !== undefined) {
      const bounded = Math.max(1_000, explicitTimeoutMs)
      const ceiling = AUTO_MARK_READ_PACING_PLATFORMS.has(platform)
        ? Math.max(bounded, AUTO_MARK_READ_PACING_MAX_TIMEOUT_MS)
        : bounded
      return { timeoutMs: bounded, maxTimeoutMs: ceiling }
    }

    const first = (subArgs[0] ?? '').trim().toLowerCase()
    const ceilingFloor = first === 'whoami' ? WHOAMI_MAX_TIMEOUT_MS : PLATFORM_MAX_TIMEOUT_MS[platform]

    if (this.hasCustomDefaultTimeout) {
      const base = explicitTimeoutMs ?? this.defaultTimeoutMs
      const maxTimeoutMs =
        this.explicitMaxTimeoutMs !== undefined
          ? Math.max(base, this.explicitMaxTimeoutMs)
          : Math.max(base, ceilingFloor)
      return { timeoutMs: base, maxTimeoutMs }
    }

    // Explicitly exempt `whoami` from #204's 300s (liepin) / 360s (51job) / 120s static floors:
    // keep a 45s idle baseline so a stuck network/DNS probe fails fast without holding account.lock,
    // while allowing stderr `action_pacing`/`human_break` progress events to renew up to 240s.
    if (first === 'whoami') {
      const timeoutMs = explicitTimeoutMs ?? DEFAULT_WHOAMI_TIMEOUT_MS
      const maxTimeoutMs =
        this.explicitMaxTimeoutMs !== undefined
          ? Math.max(timeoutMs, this.explicitMaxTimeoutMs)
          : Math.max(timeoutMs, WHOAMI_MAX_TIMEOUT_MS)
      return { timeoutMs, maxTimeoutMs }
    }

    let platformFloorMs = this.defaultTimeoutMs
    if (platform === 'liepin') {
      platformFloorMs = 300_000
    } else if (platform === '51job') {
      platformFloorMs = 360_000
    } else if (platform === 'boss') {
      platformFloorMs = PACED_WRITE_SUBCOMMANDS.has(first)
        ? DEFAULT_PACED_WRITE_TIMEOUT_MS
        : this.defaultTimeoutMs
    } else if (platform === 'zhilian') {
      platformFloorMs = PACED_WRITE_SUBCOMMANDS.has(first)
        ? DEFAULT_PACED_WRITE_TIMEOUT_MS
        : ZHILIAN_PACED_WRITE_OR_MULTI_SUBCOMMANDS.has(first)
          ? 180_000
          : 120_000
    }

    const timeoutMs = Math.max(this.defaultTimeoutMs, explicitTimeoutMs ?? 0, platformFloorMs)
    const maxTimeoutMs =
      this.explicitMaxTimeoutMs !== undefined
        ? Math.max(timeoutMs, this.explicitMaxTimeoutMs)
        : Math.max(timeoutMs, ceilingFloor)
    return { timeoutMs, maxTimeoutMs }
  }

  async channelQuota(
    platform: PlatformId,
    options: { candidateRef?: string; workspaceDir?: string } = {}
  ): Promise<CliExecutionResult<LiepinQuotaData>> {
    const args = ['quota']
    if (platform === '51job' && options.candidateRef) {
      args.push('--candidate-ref', options.candidateRef)
    }
    const res = await this.runChannelCommand<LiepinQuotaData>(platform, args, {
      workspaceDir: options.workspaceDir,
      timeoutMs: this.resolvePlatformTimeoutMs(platform, 180_000)
    })
    if (res.ok && res.data) {
      const targetWs = this.resolveEffectiveWorkspaceDir(platform, options.workspaceDir)
      const activeSlotKey = this.resolveActiveSlotKey(platform)
      const entry = { res, atMs: Date.now() }
      this.lastChannelQuotaByScope.set(`${activeSlotKey}::${targetWs}`, entry)
      this.lastChannelQuotaByScope.set(activeSlotKey, entry)
    }
    return res
  }

  getLastChannelQuota(
    platform: PlatformId,
    workspaceDir?: string,
    slotKey?: ChannelSlotKey
  ): { res: CliExecutionResult<LiepinQuotaData>; atMs: number } | null {
    const effectiveSlotKey = slotKey ?? this.resolveActiveSlotKey(platform)
    const targetWs = this.resolveEffectiveWorkspaceDir(platform, workspaceDir)
    return (
      this.lastChannelQuotaByScope.get(`${effectiveSlotKey}::${targetWs}`) ??
      this.lastChannelQuotaByScope.get(effectiveSlotKey) ??
      null
    )
  }

  private buildOnlineJobsTimeoutOptions(explicitTimeoutMs?: number): {
    timeoutMs: number
    maxTimeoutMs: number
    strictTimeoutCap: boolean
  } {
    const resolved =
      explicitTimeoutMs !== undefined
        ? Math.max(1, explicitTimeoutMs)
        : this.hasCustomDefaultTimeout
          ? this.defaultTimeoutMs
          : Math.min(this.defaultTimeoutMs, DEFAULT_ONLINE_JOBS_SYNC_TIMEOUT_MS)
    return {
      timeoutMs: resolved,
      maxTimeoutMs: resolved,
      strictTimeoutCap: resolved >= 1_000
    }
  }

  async channelJobs(
    platform: PlatformId,
    options: {
      page?: number
      states?: string
      onlineOnly?: boolean
      workspaceDir?: string
      timeoutMs?: number
      boundedTimeout?: boolean
    } = {}
  ): Promise<CliExecutionResult<LiepinJobsData>> {
    const supportsOnlineOnlyFlag = platform === 'boss' || platform === 'liepin'
    const passOnlineOnly = supportsOnlineOnlyFlag && options.onlineOnly === true
    const buildArgs = (withOnlineOnly: boolean): string[] => {
      const args = ['jobs']
      if (platform === 'zhilian') {
        if (options.page !== undefined) args.push('--page', String(options.page))
        if (options.states) args.push('--states', options.states)
      }
      if (withOnlineOnly) {
        args.push('--online-only')
      }
      return args
    }
    const useBoundedTimeout = passOnlineOnly || options.boundedTimeout === true
    const runOpts = useBoundedTimeout
      ? {
          workspaceDir: options.workspaceDir,
          ...this.buildOnlineJobsTimeoutOptions(options.timeoutMs)
        }
      : {
          workspaceDir: options.workspaceDir,
          timeoutMs: options.timeoutMs ?? this.resolvePlatformTimeoutMs(platform, 300_000)
        }
    const res = await this.runChannelCommand<LiepinJobsData>(
      platform,
      buildArgs(passOnlineOnly),
      runOpts
    )
    if (passOnlineOnly && isUnsupportedOnlineOnlyOptionError(res)) {
      return this.runChannelCommand<LiepinJobsData>(platform, buildArgs(false), runOpts)
    }
    return res
  }

  /**
   * Strictly read-only single-job JD fetcher (whitelisted 3 read-only subcommands only).
   * Always runs under `RECRUITING_DISALLOW_BOT_JOB_WRITE=1`; NEVER invokes any job write command.
   */
  async channelJobDescription(
    platform: PlatformId,
    options: {
      jobId: string
      workspaceDir?: string
      timeoutMs?: number
    }
  ): Promise<CliExecutionResult<Record<string, unknown>>> {
    const cleanJobId = options.jobId.trim()
    if (!cleanJobId) {
      throw new Error('JOB_ID_REQUIRED_FOR_DESCRIPTION: 必须提供单个在招岗位 jobId。')
    }
    let args: string[]
    if (platform === 'boss') {
      args = ['job', 'description', '--job-id', cleanJobId]
    } else if (platform === 'zhilian') {
      args = ['job', 'detail', '--job-number', cleanJobId]
    } else if (platform === 'liepin') {
      args = ['job', 'template', '--job-id', cleanJobId]
    } else {
      const msg = '前程无忧当前只读详情接口暂未透出 JD 正文字段（Phase 2 将通过双仓联动补齐）。'
      return {
        ok: false,
        exitCode: 0,
        category: 'business_error',
        data: null,
        errorCode: 'PLATFORM_JD_TEXT_NOT_YET_SUPPORTED',
        errorMessage: msg,
        rawStdout: '',
        rawStderr: msg,
        signal: {
          exitCode: 0,
          category: 'business_error',
          kind: 'business_error',
          isRiskBlocked: false,
          isAuthLost: false,
          retryable: false,
          code: 'PLATFORM_JD_TEXT_NOT_YET_SUPPORTED',
          chineseReason: msg
        },
        durationMs: 0,
        subcommand: 'job detail'
      }
    }
    return this.runChannelCommand<Record<string, unknown>>(platform, args, {
      workspaceDir: options.workspaceDir,
      timeoutMs: options.timeoutMs ?? (platform === 'liepin' ? 60_000 : 30_000),
      strictTimeoutCap: options.timeoutMs !== undefined
    })
  }

  /**
   * Fetches all currently published/online jobs for a platform:
   * - BOSS / Liepin: passes `--online-only` by default (skipping historical closed-job buckets) with
   *   bounded timeout (default 120s) and automatic single fallback retry without `--online-only` when
   *   talking to older CLI binaries that reject the flag.
   * - Zhilian: explicitly passes `--states RELEASED` and paginates `page = 1..maxPages` (default 10, pageSize=20),
   *   stopping on `<20` items or 0 new job IDs, and marking `truncated: true` if maxPages is exhausted on a full page.
   * - 51job: delegates to its native `jobs` command with bounded timeout (filtered Fail-Closed by `extractLivePlatformJobs`).
   */
  async channelJobsAllOnline(
    platform: PlatformId,
    options: {
      workspaceDir?: string
      maxPages?: number
      onlineOnly?: boolean
      timeoutMs?: number
    } = {}
  ): Promise<CliExecutionResult<LiepinJobsData & { pagesRead?: number; truncated?: boolean }>> {
    if (platform === 'boss' || platform === 'liepin') {
      return this.channelJobs(platform, {
        workspaceDir: options.workspaceDir,
        onlineOnly: options.onlineOnly ?? true,
        timeoutMs: options.timeoutMs,
        boundedTimeout: true
      })
    }
    if (platform !== 'zhilian') {
      return this.channelJobs(platform, {
        workspaceDir: options.workspaceDir,
        timeoutMs: options.timeoutMs,
        boundedTimeout: true
      })
    }

    const maxPages = Math.max(1, Math.min(25, Math.trunc(options.maxPages ?? 10)))
    const pageSize = 20
    const mergedItems: Array<Record<string, unknown>> = []
    const seenIds = new Set<string>()
    let firstResult: CliExecutionResult<LiepinJobsData> | null = null
    let lastResult: CliExecutionResult<LiepinJobsData> | null = null
    let pagesRead = 0
    let truncated = false

    const extractPageRows = (data: unknown): Array<Record<string, unknown>> => {
      if (Array.isArray(data)) {
        return data.filter((item): item is Record<string, unknown> => isPlainRecord(item))
      }
      if (!isPlainRecord(data)) return []
      const nestedData = isPlainRecord(data.data) ? data.data : null
      const nestedResp = isPlainRecord(data.response) ? data.response : null
      const nestedDataResp = nestedData && isPlainRecord(nestedData.response) ? nestedData.response : null
      const candidates = [
        data.items,
        data.jobs,
        data.list,
        data.data,
        nestedData?.items,
        nestedData?.jobs,
        nestedData?.list,
        nestedResp?.data,
        nestedResp?.items,
        nestedDataResp?.data,
        nestedDataResp?.items
      ]
      for (const src of candidates) {
        if (Array.isArray(src)) {
          return src.filter((item): item is Record<string, unknown> => isPlainRecord(item))
        }
      }
      return []
    }

    const rowStableId = (row: Record<string, unknown>, idx: number, page: number): string => {
      for (const key of ['jobNumber', 'jobId', 'id', 'positionId', 'job_id'] as const) {
        const val = row[key]
        if (typeof val === 'string' && val.trim()) return val.trim()
        if (typeof val === 'number' && Number.isFinite(val)) return String(val)
      }
      const title =
        typeof row.jobTitle === 'string'
          ? row.jobTitle
          : typeof row.jobName === 'string'
            ? row.jobName
            : typeof row.title === 'string'
              ? row.title
              : ''
      return title.trim() ? `title:${title.trim().toLowerCase()}` : `page:${page}:idx:${idx}`
    }

    for (let page = 1; page <= maxPages; page += 1) {
      const res = await this.channelJobs('zhilian', {
        page,
        states: 'RELEASED',
        workspaceDir: options.workspaceDir,
        timeoutMs: options.timeoutMs,
        boundedTimeout: true
      })
      if (!firstResult) firstResult = res
      lastResult = res
      if (!res.ok) {
        if (page === 1) {
          return res
        }
        // Page 2+ failed transiently: preserve page 1..N-1 jobs and mark truncated so we NEVER falsely offline remaining jobs
        truncated = true
        break
      }
      pagesRead += 1
      const rows = extractPageRows(res.data)
      let added = 0
      for (let i = 0; i < rows.length; i += 1) {
        const row = rows[i]!
        const id = rowStableId(row, i, page)
        if (seenIds.has(id)) continue
        seenIds.add(id)
        mergedItems.push(row)
        added += 1
      }
      if (rows.length < pageSize || added === 0) {
        break
      }
      if (page === maxPages) {
        truncated = true
      }
    }

    const base = firstResult ?? lastResult!
    return {
      ...base,
      ok: true,
      data: {
        ...(isPlainRecord(base.data) ? base.data : {}),
        items: mergedItems,
        jobs: mergedItems,
        pagesRead,
        truncated,
        request: { states: ['RELEASED'] }
      }
    }
  }

  async channelDoctor(
    platform: PlatformId,
    workspaceDir?: string,
    options: { internalRecoveryProbe?: boolean } = {}
  ): Promise<CliExecutionResult<LiepinDoctorData>> {
    const res = await this.runChannelCommand<Record<string, unknown>>(platform, ['doctor'], {
      workspaceDir,
      internalRecoveryProbe: options.internalRecoveryProbe
    })
    const payload = parseLastJsonObject(res.rawStdout) ?? parseLastJsonObject(res.rawStderr)
    const parsed = parseLiepinDoctorData(payload ?? res.data)
    return {
      ...res,
      data: parsed
    }
  }

  async channelWorkspaceInit(
    platform: PlatformId,
    workspaceDir?: string
  ): Promise<CliExecutionResult<LiepinWorkspaceInitData>> {
    return this.runChannelCommand<LiepinWorkspaceInitData>(platform, ['workspace', 'init'], {
      workspaceDir
    })
  }

  async channelWorkspaceInitLedger(
    platform: PlatformId,
    workspaceDir?: string
  ): Promise<CliExecutionResult<Record<string, unknown>>> {
    return this.runChannelCommand<Record<string, unknown>>(
      platform,
      ['workspace', 'init-ledger'],
      { workspaceDir }
    )
  }

  async channelLedgerMigrate(
    platform: PlatformId,
    workspaceDir?: string
  ): Promise<CliExecutionResult<Record<string, unknown>>> {
    return this.runChannelCommand<Record<string, unknown>>(platform, ['ledger', 'migrate'], {
      workspaceDir
    })
  }

  async channelWorkspaceBind(
    platform: PlatformId,
    inputFilePath: string,
    workspaceDir?: string
  ): Promise<CliExecutionResult<Record<string, unknown>>> {
    return this.runChannelCommand<Record<string, unknown>>(
      platform,
      ['workspace', 'bind', '--input', inputFilePath],
      { workspaceDir }
    )
  }

  async channelWorkspaceClearHold(
    platform: PlatformId,
    note: string,
    workspaceDir?: string,
    options: {
      humanVerified?: boolean
      accountId?: string | null
      disallowRiskUpgrade?: boolean
      expectedStopHash?: string | null
    } = {}
  ): Promise<CliExecutionResult<Record<string, unknown>>> {
    const trimmedAccountId =
      typeof options.accountId === 'string' && options.accountId.trim()
        ? options.accountId.trim()
        : null
    const trimmedExpectedStopHash =
      typeof options.expectedStopHash === 'string' &&
      /^[0-9a-f]{64}$/i.test(options.expectedStopHash.trim())
        ? options.expectedStopHash.trim().toLowerCase()
        : null
    const clearHoldArgs = ['workspace', 'clear-hold', '--note', note]
    if (options.humanVerified === true) clearHoldArgs.push('--human-verified')
    if (platform === 'zhilian' && trimmedAccountId) {
      clearHoldArgs.push('--account-id', trimmedAccountId)
    }
    if (platform === 'zhilian' && options.disallowRiskUpgrade === true) {
      clearHoldArgs.push('--disallow-risk-upgrade')
    }
    if (platform === 'zhilian' && trimmedExpectedStopHash) {
      clearHoldArgs.push('--expected-stop-hash', trimmedExpectedStopHash)
    }
    clearHoldArgs.push('--execute')
    const res = await this.runChannelCommand<Record<string, unknown>>(platform, clearHoldArgs, {
      workspaceDir,
      humanVerifiedClearHold: options.humanVerified === true
    })
    if (
      !res.ok &&
      (platform === 'boss' || platform === 'zhilian') &&
      /unknown|unsupported|invalid\s+subcommand|unrecognized|not\s+found|usage:/i.test(
        `${res.errorCode ?? ''} ${res.errorMessage ?? ''} ${res.rawStderr} ${res.rawStdout}`
      )
    ) {
      const clearStopArgs = ['workspace', 'clear-stop', '--note', note]
      if (options.humanVerified === true) clearStopArgs.push('--human-verified')
      if (platform === 'zhilian' && trimmedAccountId) {
        clearStopArgs.push('--account-id', trimmedAccountId)
      }
      if (platform === 'zhilian' && options.disallowRiskUpgrade === true) {
        clearStopArgs.push('--disallow-risk-upgrade')
      }
      if (platform === 'zhilian' && trimmedExpectedStopHash) {
        clearStopArgs.push('--expected-stop-hash', trimmedExpectedStopHash)
      }
      clearStopArgs.push('--execute')
      return this.runChannelCommand<Record<string, unknown>>(platform, clearStopArgs, {
        workspaceDir,
        humanVerifiedClearHold: options.humanVerified === true
      })
    }
    return res
  }

  async channelSearchSchema(
    platform: PlatformId,
    workspaceDir?: string
  ): Promise<CliExecutionResult<Record<string, unknown>>> {
    return this.runChannelCommand<Record<string, unknown>>(platform, ['search', 'schema'], {
      workspaceDir,
      skipWorkspaceFlag: true
    })
  }

  async channelRecommend(
    platform: PlatformId,
    params: {
      jobId: string
      input?: Record<string, unknown>
      continuation?: string
      limit?: number
      maxPages?: number
      startPage?: number
      pageNo?: number
      resume?: boolean
      workspaceDir?: string
    }
  ): Promise<CliExecutionResult<Record<string, unknown>>> {
    if (platform === 'liepin') {
      const payload: Record<string, unknown> = { ...(params.input ?? {}) }
      if (params.continuation) payload.continuation = params.continuation
      if (params.limit !== undefined) payload.limit = params.limit
      return this.recommend({
        jobId: params.jobId,
        ...(Object.keys(payload).length > 0 ? { input: payload } : {}),
        ...(params.resume === true ? { resume: true } : {}),
        workspaceDir: params.workspaceDir
      })
    }

    if (platform === 'boss') {
      const args = ['recommend', '--job-id', params.jobId]
      if (params.limit !== undefined) args.push('--limit', String(params.limit))
      if (params.maxPages !== undefined) args.push('--max-pages', String(params.maxPages))
      if (params.startPage !== undefined) args.push('--start-page', String(params.startPage))
      if (params.resume === true) args.push('--resume')
      const bossTimeoutMs = this.resolvePlatformTimeoutMs('boss', 180_000)
      const normalizedBossInput = normalizeBossChannelInput(params.input)
      const res =
        normalizedBossInput && Object.keys(normalizedBossInput).length > 0
          ? await withTempJsonInputFile('dsh-boss-recommend', normalizedBossInput, (filePath) =>
              this.runChannelCommand<Record<string, unknown>>(
                'boss',
                [...args, '--input', filePath],
                { workspaceDir: params.workspaceDir, timeoutMs: bossTimeoutMs }
              )
            )
          : await this.runChannelCommand<Record<string, unknown>>('boss', args, {
              workspaceDir: params.workspaceDir,
              timeoutMs: bossTimeoutMs
            })
      if (res.ok) this.indexBossReadResult('recommend', res.data, params.jobId, params.workspaceDir)
      return res
    }

    if (platform === 'zhilian') {
      const zhilianInput = normalizeZhilianChannelInput('recommend', params.input, {
        jobNumber: params.jobId,
        pageNo: params.pageNo ?? 0,
        pageSize: 20,
        explicitTopLevelLimit: params.limit
      })
      const res = await withTempJsonInputFile('dsh-zl-recommend', zhilianInput, (filePath) =>
        this.runChannelCommand<Record<string, unknown>>(
          'zhilian',
          ['recommend', '--input', filePath],
          { workspaceDir: params.workspaceDir }
        )
      )
      if (res.ok) {
        const artifactRel = await this.persistZhilianArtifact(
          params.workspaceDir,
          'recommend',
          res.data,
          {
            jobNumber: params.jobId
          }
        )
        if (
          artifactRel &&
          res.data &&
          typeof res.data === 'object' &&
          !Array.isArray(res.data) &&
          !(res.data as Record<string, unknown>).artifactPath &&
          !(res.data as Record<string, unknown>).saved
        ) {
          ;(res.data as Record<string, unknown>).artifactPath = artifactRel
        }
      }
      return res
    }

    // 51job
    const payload = normalize51jobChannelInput('recommend', params.input, {
      continuation: params.continuation,
      limit: params.limit
    })
    if (Object.keys(payload).length > 0) {
      return withTempJsonInputFile('dsh-51-recommend', payload, (filePath) => {
        const args = ['recommend', '--job-id', params.jobId, '--input', filePath]
        if (params.resume === true) args.push('--resume')
        return this.runChannelCommand<Record<string, unknown>>('51job', args, {
          workspaceDir: params.workspaceDir
        })
      })
    }
    const args = ['recommend', '--job-id', params.jobId]
    if (params.resume === true) args.push('--resume')
    return this.runChannelCommand<Record<string, unknown>>('51job', args, {
      workspaceDir: params.workspaceDir
    })
  }

  async channelSearch(
    platform: PlatformId,
    params: {
      jobId?: string
      keyword?: string
      input?: Record<string, unknown>
      limit?: number
      maxPages?: number
      startPage?: number
      pageNo?: number
      resume?: boolean
      schemaOnly?: boolean
      workspaceDir?: string
    }
  ): Promise<CliExecutionResult<Record<string, unknown>>> {
    if (params.schemaOnly) {
      return this.channelSearchSchema(platform, params.workspaceDir)
    }
    const jobId = (params.jobId ?? '').trim()

    if (platform === 'liepin') {
      const mergedLiepinInput: Record<string, unknown> = { ...(params.input ?? {}) }
      if (typeof mergedLiepinInput.keyword === 'string') {
        if (!mergedLiepinInput.keywords && mergedLiepinInput.keyword.trim()) {
          mergedLiepinInput.keywords = mergedLiepinInput.keyword.trim()
        }
        delete mergedLiepinInput.keyword
      }
      if (typeof mergedLiepinInput.query === 'string') {
        if (!mergedLiepinInput.keywords && mergedLiepinInput.query.trim()) {
          mergedLiepinInput.keywords = mergedLiepinInput.query.trim()
        }
        delete mergedLiepinInput.query
      }
      if (params.keyword?.trim() && !mergedLiepinInput.keywords) {
        mergedLiepinInput.keywords = params.keyword.trim()
      }
      if (
        !params.resume &&
        mergedLiepinInput.curPage === undefined &&
        mergedLiepinInput.continuation === undefined &&
        mergedLiepinInput.keywords
      ) {
        mergedLiepinInput.curPage = 0
      }
      return this.search({
        jobId,
        input: mergedLiepinInput,
        resume: params.resume,
        workspaceDir: params.workspaceDir
      })
    }

    if (platform === 'boss') {
      const args = ['search', '--job-id', jobId]
      const kw =
        params.keyword?.trim() ||
        (typeof params.input?.keyword === 'string' ? params.input.keyword.trim() : '') ||
        (typeof params.input?.keywords === 'string' ? params.input.keywords.trim() : '')
      if (kw) args.push('--keyword', kw)
      if (params.limit !== undefined) args.push('--limit', String(params.limit))
      if (params.maxPages !== undefined) args.push('--max-pages', String(params.maxPages))
      if (params.startPage !== undefined) args.push('--start-page', String(params.startPage))
      if (params.resume === true) args.push('--resume')
      const bossTimeoutMs = this.resolvePlatformTimeoutMs('boss', 180_000)
      const normalizedBossInput = normalizeBossChannelInput(params.input)
      const res =
        normalizedBossInput && Object.keys(normalizedBossInput).length > 0
          ? await withTempJsonInputFile('dsh-boss-search', normalizedBossInput, (filePath) =>
              this.runChannelCommand<Record<string, unknown>>(
                'boss',
                [...args, '--input', filePath],
                { workspaceDir: params.workspaceDir, timeoutMs: bossTimeoutMs }
              )
            )
          : await this.runChannelCommand<Record<string, unknown>>('boss', args, {
              workspaceDir: params.workspaceDir,
              timeoutMs: bossTimeoutMs
            })
      if (res.ok) this.indexBossReadResult('search', res.data, jobId, params.workspaceDir)
      return res
    }

    if (platform === 'zhilian') {
      const hostControlCheck = resolveAndValidateZhilianSearchControls({
        jobId: params.jobId,
        resume: params.resume,
        input: params.input
      })
      if (!hostControlCheck.ok) {
        const signal = classifyPlatformSignal(
          'zhilian',
          `${hostControlCheck.code}: ${hostControlCheck.message}`,
          1,
          {
            ok: false,
            error: {
              code: hostControlCheck.code,
              message: hostControlCheck.message,
              details: hostControlCheck.details
            }
          },
          'search'
        )
        return {
          ok: false,
          exitCode: 1,
          category: 'business_error',
          data: {
            ok: false,
            error: {
              code: hostControlCheck.code,
              message: hostControlCheck.message,
              details: hostControlCheck.details
            }
          },
          errorCode: hostControlCheck.code,
          errorMessage: hostControlCheck.message,
          rawStdout: '',
          rawStderr: hostControlCheck.message,
          signal,
          durationMs: 0,
          subcommand: 'search'
        }
      }
      const effectiveZhilianJobId = hostControlCheck.jobId ?? jobId
      const effectiveZhilianResume = hostControlCheck.resume ?? params.resume
      const sanitizedZhilianInput = hostControlCheck.cleanedInput
      const rawKeyword =
        params.keyword ??
        (typeof sanitizedZhilianInput?.keyword === 'string'
          ? sanitizedZhilianInput.keyword
          : typeof sanitizedZhilianInput?.query === 'string'
            ? sanitizedZhilianInput.query
            : typeof (sanitizedZhilianInput?.filters as Record<string, unknown> | undefined)?.keyword === 'string'
              ? String((sanitizedZhilianInput?.filters as Record<string, unknown>).keyword)
              : '')
      const kwSanitization = sanitizeZhilianSearchKeyword(rawKeyword)
      const baseNormalized = normalizeZhilianChannelInput('search', sanitizedZhilianInput, {
        jobNumber: effectiveZhilianJobId,
        pageNo: params.pageNo ?? 1,
        pageSize: 50,
        keyword: params.keyword,
        explicitTopLevelLimit: params.limit
      })
      const filterValidation = validateNormalizedZhilianSearchFilters(baseNormalized)
      if (!filterValidation.ok) {
        const signal = classifyPlatformSignal(
          'zhilian',
          `${filterValidation.code}: ${filterValidation.message}`,
          1,
          {
            ok: false,
            error: {
              code: filterValidation.code,
              message: filterValidation.message,
              details: filterValidation.details
            }
          },
          'search'
        )
        return {
          ok: false,
          exitCode: 1,
          category: 'business_error',
          data: {
            ok: false,
            error: {
              code: filterValidation.code,
              message: filterValidation.message,
              details: filterValidation.details
            }
          },
          errorCode: filterValidation.code,
          errorMessage: filterValidation.message,
          rawStdout: '',
          rawStderr: filterValidation.message,
          signal,
          durationMs: 0,
          subcommand: 'search'
        }
      }
      // P0-07: Compute ONE authoritative effectivePageSize used identically for CLI request,
      // cursor persistence, response metadata, and exhaustion calculation!
      const effectivePageSize =
        typeof baseNormalized.pageSize === 'number' &&
        Number.isFinite(baseNormalized.pageSize) &&
        baseNormalized.pageSize >= 1
          ? Math.trunc(baseNormalized.pageSize)
          : 50
      const filtersObj =
        baseNormalized.filters && typeof baseNormalized.filters === 'object'
          ? (baseNormalized.filters as Record<string, unknown>)
          : {}
      const sortInfo = normalizeZhilianSearchSort(filtersObj.sort)
      const sortMode = sortInfo.canonicalKey
      const complementarySort = sortInfo.complementaryKey
      const streamKey = this.scopedCacheKey(
        'zhilian',
        JSON.stringify([
          effectiveZhilianJobId,
          String(baseNormalized.keyword ?? ''),
          Object.keys(filtersObj)
            .sort()
            .map((k) => [k, k === 'sort' ? sortMode : filtersObj[k]])
        ])
      )
      const prevCursor = this.zhilianSearchCursors.get(streamKey)
      let effectivePageNo = params.pageNo ?? 1
      if (effectiveZhilianResume === true && params.pageNo === undefined && prevCursor) {
        const prevFetchedOffset = prevCursor.fetchedOffset ?? prevCursor.lastPage * prevCursor.pageSize
        const prevPageBoundEnd = prevCursor.lastPage * prevCursor.pageSize
        const stillHasUnfetchedTotal =
          prevCursor.totalCount !== null && prevPageBoundEnd < prevCursor.totalCount
        // B01: Explicit platform terminal state (`platform_hard_end`, e.g. explicit `hasMore: false`
        // or empty page) ALWAYS takes strict priority over stale `totalCount` estimates!
        const treatAsHardExhausted =
          prevCursor.hardExhausted &&
          (prevCursor.exhaustedReason === 'platform_hard_end' || !stillHasUnfetchedTotal)
        if (treatAsHardExhausted) {
          const exhaustedTip = `当前条件（词「${String(baseNormalized.keyword ?? '')}」· ${sortInfo.displayLabel}/${sortMode}）已硬见底（累计 ${prevCursor.lastPage} 页 / total=${prevCursor.totalCount ?? 0}），无需继续翻页；请补跑互补排序通道（sort: "${complementarySort}"，即${sortInfo.complementaryDisplayLabel}）并按 uid 去重，若双排序均已硬见底则切换下一个独立特殊经验短词。`
          const exhaustedPayload: Record<string, unknown> = {
            platform: 'zhilian',
            items: [],
            count: 0,
            pageNo: prevCursor.lastPage,
            pageSize: effectivePageSize,
            totalCount: prevCursor.totalCount,
            foundTotal: prevCursor.foundTotal,
            hasMore: false,
            exhausted: true,
            hardExhausted: true,
            hit1000Cap: prevCursor.hit1000Cap,
            sortMode,
            complementarySort,
            searchTip: exhaustedTip
          }
          return {
            ok: true,
            exitCode: 0,
            category: 'success',
            data: exhaustedPayload,
            errorCode: null,
            errorMessage: null,
            rawStdout: JSON.stringify(exhaustedPayload),
            rawStderr: '',
            signal: {
              exitCode: 0,
              category: 'success',
              kind: 'none',
              isRiskBlocked: false,
              isAuthLost: false,
              code: 'OK',
              chineseReason: '已翻至平台硬见底'
            },
            durationMs: 0
          }
        }
        // When pageSize changes mid-stream, convert via fetchedOffset so zero candidates are skipped!
        effectivePageNo =
          prevCursor.pageSize === effectivePageSize
            ? prevCursor.lastPage + 1
            : Math.floor(prevFetchedOffset / effectivePageSize) + 1
      }
      const zhilianInput: Record<string, unknown> = {
        ...baseNormalized,
        pageNo: effectivePageNo,
        pageSize: effectivePageSize
      }
      const res = await withTempJsonInputFile('dsh-zl-search', zhilianInput, (filePath) =>
        this.runChannelCommand<Record<string, unknown>>(
          'zhilian',
          ['search', '--input', filePath],
          { workspaceDir: params.workspaceDir }
        )
      )
      if (res.ok) {
        const artifactRel = await this.persistZhilianArtifact(
          params.workspaceDir,
          'search',
          res.data,
          {
            jobNumber: jobId
          }
        )
        if (res.data && typeof res.data === 'object' && !Array.isArray(res.data)) {
          const dataRec = res.data as Record<string, unknown>
          if (artifactRel && !dataRec.artifactPath && !dataRec.saved) {
            dataRec.artifactPath = artifactRel
          }
          const respData =
            dataRec.response &&
            typeof dataRec.response === 'object' &&
            (dataRec.response as Record<string, unknown>).data &&
            typeof (dataRec.response as Record<string, unknown>).data === 'object'
              ? ((dataRec.response as Record<string, unknown>).data as Record<string, unknown>)
              : dataRec
          const rawTotalVal = respData.total ?? respData.totalCount ?? dataRec.totalCount
          const rawFoundVal = respData.foundTotal ?? dataRec.foundTotal
          const totalCount =
            rawTotalVal !== undefined && rawTotalVal !== null && rawTotalVal !== '' && Number.isFinite(Number(rawTotalVal))
              ? Number(rawTotalVal)
              : null
          const foundTotal =
            rawFoundVal !== undefined && rawFoundVal !== null && rawFoundVal !== '' && Number.isFinite(Number(rawFoundVal))
              ? Number(rawFoundVal)
              : null
          const rawList = Array.isArray(respData.list)
            ? respData.list
            : Array.isArray(dataRec.items)
              ? dataRec.items
              : []
          const explicitPlatformHasMore =
            typeof respData.hasMore === 'boolean'
              ? respData.hasMore
              : typeof dataRec.hasMore === 'boolean'
                ? dataRec.hasMore
                : null
          const offsetEnd = (effectivePageNo - 1) * effectivePageSize + rawList.length
          const pageBoundEnd = effectivePageNo * effectivePageSize
          const exhaustedReason: 'platform_hard_end' | 'inferred_end' | null =
            rawList.length === 0 || explicitPlatformHasMore === false
              ? 'platform_hard_end'
              : explicitPlatformHasMore === true
                ? null
                : totalCount !== null && pageBoundEnd >= totalCount
                  ? 'inferred_end'
                  : null
          const hardExhausted = exhaustedReason !== null
          const hasMore = !hardExhausted
          const hit1000Cap =
            (foundTotal !== null && foundTotal > 1000) || (totalCount !== null && totalCount >= 1000)

          this.zhilianSearchCursors.set(streamKey, {
            lastPage: effectivePageNo,
            pageSize: effectivePageSize,
            fetchedOffset: Math.max(prevCursor?.fetchedOffset ?? 0, offsetEnd),
            totalCount,
            foundTotal,
            hardExhausted,
            exhaustedReason,
            hit1000Cap,
            sortMode
          })

          dataRec.pageNo = effectivePageNo
          dataRec.pageSize = effectivePageSize
          if (totalCount !== null) dataRec.totalCount = totalCount
          if (foundTotal !== null) dataRec.foundTotal = foundTotal
          dataRec.hasMore = hasMore
          dataRec.exhausted = hardExhausted
          dataRec.hardExhausted = hardExhausted
          dataRec.hit1000Cap = hit1000Cap
          dataRec.sortMode = sortMode
          dataRec.complementarySort = complementarySort

          const tips: string[] = []
          if (kwSanitization.changed) {
            const parts: string[] = [
              `已自动按全岗位通用智联策略精简为单一特殊经验短词：「${kwSanitization.original}」→「${kwSanitization.keyword}」`
            ]
            if (kwSanitization.strippedMetaTokens.length > 0) {
              parts.push(`已剔除应走结构化 filters 的元词/泛词：${kwSanitization.strippedMetaTokens.join('、')}`)
            }
            if (kwSanitization.deferredKeywords.length > 0) {
              parts.push(
                `其余副词（${kwSanitization.deferredKeywords.join('、')}）请待当前词双排序硬见底后逐个单独检索`
              )
            }
            tips.push(parts.join('；'))
            dataRec.keywordOptimization = {
              original: kwSanitization.original,
              applied: kwSanitization.keyword,
              strippedMetaTokens: kwSanitization.strippedMetaTokens,
              deferredKeywords: kwSanitization.deferredKeywords
            }
          }
          if (hit1000Cap) {
            tips.push(
              `当前通道触顶智联 1000 条展示上限（foundTotal=${foundTotal ?? '≥1000'}），请优先按校准台硬门槛（如离职状态 careerStatuses / 学历 educations）→ 工作年限 → 活跃时间（30/180/不限）切片拆成 <1000 子池逐片扫到硬见底，避免丢失 1000 名后人选或大池空转。`
            )
          }
          if (hardExhausted) {
            tips.push(
              `当前通道（${sortInfo.displayLabel}/${sortMode}）已真正翻到平台硬见底（第 ${effectivePageNo} 页 / total=${totalCount ?? rawList.length}）。若尚未跑互补排序通道，请以同一关键词调用 sort: "${complementarySort}"（${sortInfo.complementaryDisplayLabel}）补捞约 40% 跨专业人选并按 uid 去重；双通道均硬见底后再切下一个单一特殊经验短词。`
            )
          } else {
            tips.push(
              `当前第 ${effectivePageNo} 页（${sortInfo.displayLabel}/${sortMode}，total=${totalCount ?? '未知'}），尚未硬见底；严禁因中间几页相关性低提前停翻，传 resume: true 继续翻至 hardExhausted=true。`
            )
          }
          dataRec.searchTip = tips.join(' | ')
        }
      }
      return res
    }

    // 51job
    const payload = normalize51jobChannelInput('search', params.input, {
      keyword: params.keyword,
      limit: params.limit
    })
    return withTempJsonInputFile('dsh-51-search', payload, (filePath) => {
      const args = ['search', '--job-id', jobId, '--input', filePath]
      if (params.resume === true) args.push('--resume')
      return this.runChannelCommand<Record<string, unknown>>('51job', args, {
        workspaceDir: params.workspaceDir
      })
    })
  }

  async channelResume(
    platform: PlatformId,
    params: {
      input?: Record<string, unknown>
      candidateRef?: string
      jobId?: string
      requestId?: string
      execute?: boolean
      workspaceDir?: string
    }
  ): Promise<CliExecutionResult<Record<string, unknown>>> {
    if (platform === 'liepin') {
      const effectiveRequestId =
        params.requestId?.trim() ||
        (typeof params.input?.requestId === 'string' && params.input.requestId.trim()
          ? params.input.requestId.trim()
          : params.execute === true
            ? `req_${randomUUID()}`
            : undefined)
      const payload: Record<string, unknown> = {
        ...(params.input ?? {}),
        ...(params.candidateRef ? { candidateRef: params.candidateRef } : {}),
        ...(params.jobId ? { jobId: params.jobId } : {}),
        ...(effectiveRequestId ? { requestId: effectiveRequestId } : {})
      }
      return this.resume({
        input: payload,
        execute: params.execute,
        workspaceDir: params.workspaceDir
      })
    }

    if (platform === 'boss') {
      await this.ensureBossDiskCacheLoaded(params.workspaceDir)
      const rawInput = params.input ?? {}
      // BOSS operations.mjs expects `{ candidate: { securityId, ... } }`
      let candidateObj: Record<string, unknown> =
        rawInput.candidate && typeof rawInput.candidate === 'object' && !Array.isArray(rawInput.candidate)
          ? { ...(rawInput.candidate as Record<string, unknown>) }
          : {
              ...rawInput,
              ...(params.candidateRef && !rawInput.securityId
                ? { securityId: params.candidateRef }
                : {})
            }
      if (params.jobId && !candidateObj.encryptJobId) {
        candidateObj.encryptJobId = params.jobId
      }
      const isBlank = (v: unknown): boolean =>
        v === undefined || v === null || (typeof v === 'string' && v.trim() === '')
      const callerNumericUid = this.extractNumericBossUidFromValues([
        candidateObj.uid,
        candidateObj.geekId,
        candidateObj.userId,
        candidateObj.rawUid,
        rawInput.uid,
        rawInput.geekId,
        rawInput.userId,
        candidateObj.securityId,
        params.candidateRef
      ])
      const tokenCheck = this.resolveAuthoritativeBossSecurityId({
        numericUid: callerNumericUid,
        callerSecurityId:
          candidateObj.securityId !== undefined ? candidateObj.securityId : rawInput.securityId,
        callerCandidateRef: params.candidateRef ?? null,
        jobId:
          params.jobId ??
          (typeof candidateObj.encryptJobId === 'string' ? candidateObj.encryptJobId : null),
        mode: 'read',
        preferConversationCache: false
      })
      if (!tokenCheck.ok) {
        const signal = classifyPlatformSignal(
          'boss',
          `${tokenCheck.errorCode}: ${tokenCheck.errorMessage}`,
          1,
          {
            ok: false,
            error: {
              code: tokenCheck.errorCode,
              message: tokenCheck.errorMessage
            }
          },
          'resume'
        )
        return {
          ok: false,
          exitCode: 1,
          category: 'business_error',
          data: {
            retryable: false,
            errorCode: tokenCheck.errorCode,
            ...(tokenCheck.callerLen !== undefined ? { callerLen: tokenCheck.callerLen } : {}),
            ...(tokenCheck.authoritativeLen !== undefined
              ? { authoritativeLen: tokenCheck.authoritativeLen }
              : {})
          },
          errorCode: tokenCheck.errorCode,
          errorMessage: tokenCheck.errorMessage,
          rawStdout: '',
          rawStderr: tokenCheck.errorMessage,
          signal,
          durationMs: 0,
          subcommand: 'resume'
        }
      }

      const cached =
        tokenCheck.cachedRecord ??
        (() => {
          const lookupKeys = [
            tokenCheck.securityId,
            callerNumericUid,
            params.candidateRef,
            candidateObj.securityId,
            candidateObj.encryptGeekId,
            candidateObj.encryptUid,
            candidateObj.uid,
            candidateObj.geekId,
            rawInput.securityId,
            rawInput.encryptGeekId,
            rawInput.uid
          ]
            .map((v) => (v !== undefined && v !== null ? String(v).trim() : ''))
            .filter(Boolean)
          for (const key of lookupKeys) {
            const hit =
              this.bossCandidateCache.get(this.scopedCacheKey('boss', key))?.candidate ??
              this.bossConversationCache.get(this.scopedCacheKey('boss', key))
            if (hit) return hit
          }
          return undefined
        })()
      if (cached) {
        const nonEmptyCaller: Record<string, unknown> = {}
        for (const [k, v] of Object.entries(candidateObj)) {
          if (k === 'securityId') continue
          if (!isBlank(v)) nonEmptyCaller[k] = v
        }
        candidateObj = { ...cached, ...nonEmptyCaller }
      }
      if (tokenCheck.securityId) {
        candidateObj.securityId = tokenCheck.securityId
      } else if (
        typeof candidateObj.securityId === 'string' &&
        /^\d+$/.test(candidateObj.securityId.trim())
      ) {
        delete candidateObj.securityId
      }
      if (!candidateObj.securityId) {
        const missingMsg = `BOSS 在线简历读取缺少有效不透明 securityId（不能以空引用或纯数字 uid=${callerNumericUid ?? ''} 发起请求）；请先从推荐/搜索/会话列表刷新候选人上下文。`
        const signal = classifyPlatformSignal(
          'boss',
          `BOSS_SECURITY_ID_MISSING: ${missingMsg}`,
          1,
          { ok: false, error: { code: 'BOSS_SECURITY_ID_MISSING', message: missingMsg } },
          'resume'
        )
        return {
          ok: false,
          exitCode: 1,
          category: 'business_error',
          data: { retryable: false, errorCode: 'BOSS_SECURITY_ID_MISSING' },
          errorCode: 'BOSS_SECURITY_ID_MISSING',
          errorMessage: missingMsg,
          rawStdout: '',
          rawStderr: missingMsg,
          signal,
          durationMs: 0,
          subcommand: 'resume'
        }
      }
      if (callerNumericUid && isBlank(candidateObj.uid)) {
        candidateObj.uid = callerNumericUid
      }

      const bossInput = { candidate: candidateObj }
      const res = await withTempJsonInputFile('dsh-boss-resume', bossInput, (filePath) =>
        this.runChannelCommand<Record<string, unknown>>('boss', ['resume', '--input', filePath], {
          workspaceDir: params.workspaceDir,
          timeoutMs: this.resolvePlatformTimeoutMs('boss', 180_000)
        })
      )
      if (isPlainRecord(res.data)) {
        const resData = res.data as Record<string, unknown>
        const resolvedSec =
          typeof candidateObj.securityId === 'string' ? candidateObj.securityId.trim() : null
        const returnedNumericUid = this.extractNumericBossUidFromValues([
          isPlainRecord(resData.resume) && isPlainRecord(resData.resume.geekBaseInfo)
            ? (resData.resume.geekBaseInfo as Record<string, unknown>).userId
            : null,
          isPlainRecord(resData.resume) && isPlainRecord(resData.resume.geekBaseInfo)
            ? (resData.resume.geekBaseInfo as Record<string, unknown>).geekId
            : null,
          isPlainRecord(resData.resume) ? (resData.resume as Record<string, unknown>).uid : null,
          isPlainRecord(resData.resume) ? (resData.resume as Record<string, unknown>).userId : null,
          resData.uid,
          resData.userId,
          resData.geekId
        ])
        const expectedNumericUid =
          callerNumericUid ??
          this.extractNumericBossUidFromValues([candidateObj.uid, candidateObj.geekId]) ??
          null
        const expectedJobId =
          typeof candidateObj.encryptJobId === 'string' && candidateObj.encryptJobId.trim()
            ? candidateObj.encryptJobId.trim()
            : typeof candidateObj.jobId === 'string' && candidateObj.jobId.trim()
              ? candidateObj.jobId.trim()
              : null
        const returnedJobId = (() => {
          const resumeRec = isPlainRecord(resData.resume)
            ? (resData.resume as Record<string, unknown>)
            : null
          const raw =
            resumeRec?.encryptJobId ??
            resumeRec?.jobId ??
            resData.encryptJobId ??
            resData.jobId ??
            null
          return typeof raw === 'string' && raw.trim() ? raw.trim() : null
        })()

        // A03: Cold-cache / unverified response identity verification!
        // If requested candidate UID (or jobId) explicitly conflicts with the returned resume's
        // numeric identity, HARD-REJECT before caching, archiving, or follow-up actions!
        if (
          res.ok &&
          expectedNumericUid &&
          returnedNumericUid &&
          expectedNumericUid !== returnedNumericUid
        ) {
          const msg = `读取到的 BOSS 在线简历数字身份 uid=${returnedNumericUid} 与请求目标 uid=${expectedNumericUid} 冲突（疑似冷缓存或跨候选人错配），已阻断缓存、归档与后续操作。`
          return {
            ok: false,
            exitCode: 1,
            category: 'business_error',
            data: {
              ok: false,
              errorCode: 'BOSS_RESUME_IDENTITY_MISMATCH',
              identityStatus: 'conflict',
              expectedUid: expectedNumericUid,
              returnedUid: returnedNumericUid
            },
            errorCode: 'BOSS_RESUME_IDENTITY_MISMATCH',
            errorMessage: msg,
            rawStdout: res.rawStdout,
            rawStderr: res.rawStderr,
            signal: {
              exitCode: 1,
              category: 'business_error',
              kind: 'business_error',
              isRiskBlocked: false,
              isAuthLost: false,
              retryable: false,
              code: 'BOSS_RESUME_IDENTITY_MISMATCH',
              chineseReason: msg
            },
            durationMs: res.durationMs,
            subcommand: 'resume'
          }
        }
        if (res.ok && expectedJobId && returnedJobId && expectedJobId !== returnedJobId) {
          const msg = `读取到的 BOSS 在线简历岗位标识（${returnedJobId}）与请求目标岗位（${expectedJobId}）不一致，已阻断缓存、归档与后续操作。`
          return {
            ok: false,
            exitCode: 1,
            category: 'business_error',
            data: {
              ok: false,
              errorCode: 'BOSS_RESUME_JOB_MISMATCH',
              identityStatus: 'conflict',
              expectedJobId,
              returnedJobId
            },
            errorCode: 'BOSS_RESUME_JOB_MISMATCH',
            errorMessage: msg,
            rawStdout: res.rawStdout,
            rawStderr: res.rawStderr,
            signal: {
              exitCode: 1,
              category: 'business_error',
              kind: 'business_error',
              isRiskBlocked: false,
              isAuthLost: false,
              retryable: false,
              code: 'BOSS_RESUME_JOB_MISMATCH',
              chineseReason: msg
            },
            durationMs: res.durationMs,
            subcommand: 'resume'
          }
        }

        const resolvedUidStr = returnedNumericUid ?? expectedNumericUid ?? null
        const identityStatus: 'verified' | 'unverified' =
          (expectedNumericUid && returnedNumericUid && expectedNumericUid === returnedNumericUid) ||
          tokenCheck.source === 'caller_verified' ||
          tokenCheck.source === 'host_cache_hydrated' ||
          tokenCheck.source === 'host_cache_corrected'
            ? 'verified'
            : 'unverified'

        // P0-04 / A03: Propagate the SINGLE verified/corrected candidate identity downstream so archiving
        // and follow-up actions NEVER re-read raw/hallucinated caller params or re-index dirty aliases!
        resData.resolvedCandidate = {
          identityStatus,
          ...(resolvedUidStr ? { uid: resolvedUidStr, numericUid: resolvedUidStr } : {}),
          ...(resolvedSec ? { securityId: resolvedSec, candidateRef: resolvedSec } : {}),
          ...(typeof candidateObj.encryptJobId === 'string' && candidateObj.encryptJobId.trim()
            ? { encryptJobId: candidateObj.encryptJobId.trim() }
            : {}),
          ...(typeof candidateObj.encryptGeekId === 'string' && candidateObj.encryptGeekId.trim()
            ? { encryptGeekId: candidateObj.encryptGeekId.trim() }
            : {}),
          ...(typeof candidateObj.geekSource === 'number'
            ? { geekSource: candidateObj.geekSource }
            : {}),
          ...(typeof candidateObj.friendSource === 'number'
            ? { friendSource: candidateObj.friendSource }
            : {})
        }
        if (resolvedSec) {
          resData.securityId = resolvedSec
          resData.candidateRef = resolvedSec
        }
        if (resolvedUidStr && !resData.uid) {
          resData.uid = resolvedUidStr
        }
        if (tokenCheck.source === 'host_cache_corrected') {
          resData.tokenResolution = {
            source: 'host_cache_corrected',
            callerLen: tokenCheck.callerLen,
            authoritativeLen: tokenCheck.authoritativeLen
          }
        }
      }
      if (res.ok) {
        // NEVER include unverified/corrupted params.candidateRef in indexBossResumeResult lookupHints!
        const safeLookupHints = [
          ...(tokenCheck.source === 'caller_verified' ? [params.candidateRef] : []),
          candidateObj.securityId,
          candidateObj.uid,
          candidateObj.geekId,
          candidateObj.encryptGeekId
        ]
        this.indexBossResumeResult(safeLookupHints, res.data, params.workspaceDir)
      }
      return res
    }

    if (platform === 'zhilian') {
      // Strictly whitelist `recruit-zhilian api list` resume parameters (prevents UNKNOWN_INPUT_FIELD)
      const raw = params.input ?? {}
      const zhilianInput: Record<string, unknown> = {}
      const allowedResumeKeys = [
        'jobNumber',
        'resumeNumber',
        'resumeLanguage',
        'resumeK',
        'resumeT',
        'context',
        'sourceEvidence',
        'sourceIndex'
      ] as const
      for (const k of allowedResumeKeys) {
        if (raw[k] !== undefined) zhilianInput[k] = raw[k]
      }
      // Normalize protocol aliases (k -> resumeK, t -> resumeT, language -> resumeLanguage)
      const isBlank = (v: unknown): boolean =>
        v === undefined || v === null || (typeof v === 'string' && v.trim() === '')
      if (isBlank(zhilianInput.resumeK) && !isBlank(raw.k)) {
        zhilianInput.resumeK = String(raw.k).trim()
      }
      if (isBlank(zhilianInput.resumeT) && !isBlank(raw.t)) {
        zhilianInput.resumeT = String(raw.t).trim()
      }
      if (isBlank(zhilianInput.jobNumber)) {
        const jn = params.jobId?.trim() || (typeof raw.jobId === 'string' ? raw.jobId.trim() : '')
        if (jn) zhilianInput.jobNumber = jn
      }
      if (isBlank(zhilianInput.resumeNumber)) {
        const rn =
          params.candidateRef?.trim() ||
          (typeof raw.candidateRef === 'string' ? raw.candidateRef.trim() : '')
        if (rn) zhilianInput.resumeNumber = rn
      }
      if (isBlank(zhilianInput.resumeLanguage) && !isBlank(raw.language)) {
        zhilianInput.resumeLanguage = raw.language
      }

      // Layer 2 Defense-in-Depth Auto-Hydration:
      // Whenever resumeK / resumeT / resumeLanguage / jobNumber / resumeNumber / context is missing
      // (non-IM context), automatically hydrate from in-memory + disk-persisted sourcing cache
      // or raw `_dsh-artifacts/` search/recommend JSONs (survives DSH restarts).
      const explicitContext =
        typeof zhilianInput.context === 'string' ? zhilianInput.context.trim() : ''
      const needsZhilianHydration =
        explicitContext !== 'im' &&
        (isBlank(zhilianInput.resumeK) ||
          isBlank(zhilianInput.resumeT) ||
          isBlank(zhilianInput.resumeLanguage) ||
          isBlank(zhilianInput.jobNumber) ||
          isBlank(zhilianInput.resumeNumber) ||
          isBlank(explicitContext))

      if (needsZhilianHydration) {
        await this.ensureZhilianSourcingDiskCacheLoaded(params.workspaceDir)
        const targetWs = this.resolveEffectiveWorkspaceDir('zhilian', params.workspaceDir)
        const lookupKeys = new Set<string>()
        for (const rawKey of [
          zhilianInput.resumeNumber,
          params.candidateRef,
          raw.candidateRef,
          raw.uid,
          raw.userId,
          raw.userMasterId
        ]) {
          if (rawKey !== undefined && rawKey !== null && String(rawKey).trim()) {
            const cleaned = String(rawKey).trim()
            lookupKeys.add(cleaned)
            const mappedUid = this.zhilianResumeToUidCache.get(
              this.scopedCacheKey('zhilian', cleaned)
            )
            if (mappedUid) lookupKeys.add(mappedUid)
          }
        }

        let hydrated: {
          uid?: string
          resumeNumber?: string
          resumeLanguage?: string
          resumeK?: string
          resumeT?: string
          jobNumber?: string
          api?: 'recommend' | 'search'
        } | null = null

        for (const key of lookupKeys) {
          const hit = this.zhilianSourcingCache.get(this.scopedCacheKey('zhilian', key))
          if (!hit) continue
          if (hit.resumeK && hit.resumeT) {
            hydrated = hit
            break
          }
          // Pre-Item #313 cache entry lacking resumeK/resumeT: reload tokens from sourceFile on disk
          if (hit.sourceFile) {
            const verified = await this.verifyZhilianSourcingFileEntry(
              targetWs,
              lookupKeys,
              hit,
              typeof zhilianInput.jobNumber === 'string' ? zhilianInput.jobNumber : undefined
            )
            if (verified.valid) {
              const enriched: ZhilianSourcingCacheEntry = {
                ...hit,
                uid: verified.uid || hit.uid,
                resumeNumber: verified.resumeNumber || hit.resumeNumber,
                resumeLanguage: verified.resumeLanguage || hit.resumeLanguage,
                resumeK: verified.resumeK || hit.resumeK,
                resumeT: verified.resumeT || hit.resumeT,
                resumeVersion: verified.resumeVersion || hit.resumeVersion,
                jobNumber: verified.jobNumber || hit.jobNumber,
                api: verified.api
              }
              for (const wk of new Set([...lookupKeys, ...verified.keys])) {
                this.zhilianSourcingCache.set(this.scopedCacheKey('zhilian', wk), enriched)
              }
              hydrated = enriched
              if (enriched.resumeK && enriched.resumeT) break
            }
          } else {
            hydrated = hit
          }
        }

        if ((!hydrated || !hydrated.resumeK || !hydrated.resumeT) && lookupKeys.size > 0) {
          const preferredApi =
            explicitContext === 'search' || explicitContext === 'recommend'
              ? explicitContext
              : undefined
          const preferredJobNumber =
            typeof zhilianInput.jobNumber === 'string' && zhilianInput.jobNumber.trim()
              ? zhilianInput.jobNumber.trim()
              : undefined
          const recovered = await this.recoverZhilianSourcingContextFromDisk(
            targetWs,
            params.workspaceDir,
            lookupKeys,
            { preferredApi, preferredJobNumber }
          )
          if (recovered) {
            hydrated = {
              uid: recovered.uid || hydrated?.uid,
              resumeNumber: recovered.resumeNumber || hydrated?.resumeNumber,
              resumeLanguage: recovered.resumeLanguage || hydrated?.resumeLanguage,
              resumeK: recovered.resumeK || hydrated?.resumeK,
              resumeT: recovered.resumeT || hydrated?.resumeT,
              jobNumber: recovered.jobNumber || hydrated?.jobNumber,
              api: recovered.api
            }
          }
        }

        if (hydrated) {
          if (
            isBlank(zhilianInput.resumeNumber) ||
            (hydrated.resumeNumber &&
              hydrated.uid &&
              String(zhilianInput.resumeNumber).trim() === hydrated.uid &&
              hydrated.resumeNumber !== hydrated.uid)
          ) {
            if (hydrated.resumeNumber) zhilianInput.resumeNumber = hydrated.resumeNumber
          }
          if (isBlank(zhilianInput.jobNumber) && hydrated.jobNumber) {
            zhilianInput.jobNumber = hydrated.jobNumber
          }
          if (isBlank(zhilianInput.resumeK) && hydrated.resumeK) {
            zhilianInput.resumeK = hydrated.resumeK
          }
          if (isBlank(zhilianInput.resumeT) && hydrated.resumeT) {
            zhilianInput.resumeT = hydrated.resumeT
          }
          if (isBlank(zhilianInput.resumeLanguage) && hydrated.resumeLanguage) {
            zhilianInput.resumeLanguage = hydrated.resumeLanguage
          }
          if (isBlank(explicitContext) && hydrated.api) {
            zhilianInput.context = hydrated.api
          }
        }
      }

      const currentImResumeNumber =
        typeof zhilianInput.resumeNumber === 'string'
          ? zhilianInput.resumeNumber.trim()
          : zhilianInput.resumeNumber !== undefined && zhilianInput.resumeNumber !== null
            ? String(zhilianInput.resumeNumber).trim()
            : ''
      const isNumericImResumeNumber =
        currentImResumeNumber !== '' && /^\d+$/.test(currentImResumeNumber)
      const needsZhilianImHydration =
        explicitContext === 'im' && (isBlank(currentImResumeNumber) || isNumericImResumeNumber)

      if (needsZhilianImHydration) {
        const imLookupKeys = new Set<string>()
        for (const rawKey of [
          currentImResumeNumber,
          params.candidateRef,
          raw.candidateRef,
          raw.uid,
          raw.userId,
          raw.userMasterId,
          raw.sessionId,
          raw.conversationId
        ]) {
          if (rawKey !== undefined && rawKey !== null && String(rawKey).trim()) {
            const cleaned = String(rawKey).trim()
            imLookupKeys.add(cleaned)
            const mappedUid = this.zhilianResumeToUidCache.get(
              this.scopedCacheKey('zhilian', cleaned)
            )
            if (mappedUid) imLookupKeys.add(mappedUid)
          }
        }

        let convHydrated: {
          jobNumber: string
          resumeNumber?: string
          resumeLanguage?: string
        } | null = null

        for (const key of imLookupKeys) {
          const hit = this.zhilianConversationCache.get(this.scopedCacheKey('zhilian', key))
          if (hit?.resumeNumber && !/^\d+$/.test(hit.resumeNumber)) {
            convHydrated = hit
            break
          }
        }

        if (!convHydrated && imLookupKeys.size > 0) {
          const targetWs = this.resolveEffectiveWorkspaceDir('zhilian', params.workspaceDir)
          const preferredJobNumber =
            typeof zhilianInput.jobNumber === 'string' && zhilianInput.jobNumber.trim()
              ? zhilianInput.jobNumber.trim()
              : undefined
          convHydrated = await this.recoverZhilianConversationContextFromDisk(
            targetWs,
            imLookupKeys,
            { preferredJobNumber }
          )
        }

        if (convHydrated?.resumeNumber && !/^\d+$/.test(convHydrated.resumeNumber)) {
          zhilianInput.resumeNumber = convHydrated.resumeNumber
          if (isBlank(zhilianInput.resumeLanguage) && convHydrated.resumeLanguage) {
            zhilianInput.resumeLanguage = convHydrated.resumeLanguage
          }
          if (isBlank(zhilianInput.jobNumber) && convHydrated.jobNumber) {
            zhilianInput.jobNumber = convHydrated.jobNumber
          }
        }
      }

      if (isBlank(zhilianInput.resumeLanguage) && !isBlank(zhilianInput.resumeNumber)) {
        zhilianInput.resumeLanguage = '1'
      }

      const res = await withTempJsonInputFile('dsh-zl-resume', zhilianInput, (filePath) =>
        this.runChannelCommand<Record<string, unknown>>(
          'zhilian',
          ['resume', '--input', filePath],
          { workspaceDir: params.workspaceDir }
        )
      )
      if (res.ok) {
        await this.persistZhilianArtifact(params.workspaceDir, 'resume', res.data, {
          candidateRef: String(zhilianInput.resumeNumber ?? params.candidateRef ?? ''),
          jobNumber: String(zhilianInput.jobNumber ?? params.jobId ?? '')
        })
        const resolvedRN =
          typeof zhilianInput.resumeNumber === 'string' ? zhilianInput.resumeNumber.trim() : ''
        if (isPlainRecord(res.data) && resolvedRN && !/^\d+$/.test(resolvedRN)) {
          ;(res.data as Record<string, unknown>).resolvedResumeRoute = {
            resumeNumber: resolvedRN,
            jobNumber: String(zhilianInput.jobNumber ?? ''),
            resumeLanguage: String(zhilianInput.resumeLanguage ?? '1'),
            ...(typeof zhilianInput.context === 'string' && zhilianInput.context
              ? { context: zhilianInput.context }
              : {})
          }
        }
      }
      return res
    }

    // 51job: single-candidate `resume` ONLY (NEVER `resume-batch`)
    const hasInputObj = Boolean(params.input && Object.keys(params.input).length > 0)
    const effective51ReqId =
      params.requestId?.trim() ||
      (typeof params.input?.requestId === 'string' && params.input.requestId.trim()
        ? params.input.requestId.trim()
        : params.execute === true
          ? `req_${randomUUID()}`
          : undefined)
    const buildArgs = (inputFile?: string) => {
      const args = ['resume']
      if (inputFile) args.push('--input', inputFile)
      if (effective51ReqId && !params.input?.requestId) args.push('--request-id', effective51ReqId)
      if (params.jobId) args.push('--job-id', params.jobId)
      if (params.candidateRef) args.push('--candidate-ref', params.candidateRef)
      if (params.execute === true) args.push('--execute')
      return args
    }
    if (hasInputObj) {
      return withTempJsonInputFile('dsh-51-resume', params.input!, (filePath) =>
        this.runChannelCommand<Record<string, unknown>>('51job', buildArgs(filePath), {
          workspaceDir: params.workspaceDir
        })
      )
    }
    return this.runChannelCommand<Record<string, unknown>>('51job', buildArgs(), {
      workspaceDir: params.workspaceDir
    })
  }

  async channelAttachments(
    platform: PlatformId,
    params: {
      mode?: 'attachments' | 'conversations'
      candidateRef?: string
      uid?: string
      jobId?: string
      attachmentMessageId?: string
      src?: number
      limit?: number
      offset?: number
      maxPages?: number
      input?: Record<string, unknown>
      downloadInput?: Record<string, unknown>
      executeDownload?: boolean
      workspaceDir?: string
      skipAutoMarkRead?: boolean
    } = {}
  ): Promise<CliExecutionResult<Record<string, unknown>>> {
    if (params.mode === 'conversations') {
      if (platform === 'boss') {
        const args = ['conversations']
        if (params.jobId) args.push('--job-id', params.jobId)
        if (params.limit !== undefined) args.push('--limit', String(params.limit))
        if (params.offset !== undefined) args.push('--offset', String(params.offset))
        return this.runChannelCommand<Record<string, unknown>>('boss', args, {
          workspaceDir: params.workspaceDir,
          timeoutMs: this.resolvePlatformTimeoutMs('boss', 180_000)
        })
      }
      if (platform === 'zhilian') {
        if (params.input && Object.keys(params.input).length > 0) {
          return withTempJsonInputFile('dsh-zl-conv', params.input, (filePath) =>
            this.runChannelCommand<Record<string, unknown>>(
              'zhilian',
              ['conversations', '--input', filePath],
              { workspaceDir: params.workspaceDir }
            )
          )
        }
        return this.runChannelCommand<Record<string, unknown>>('zhilian', ['conversations'], {
          workspaceDir: params.workspaceDir
        })
      }
      if (platform === '51job') {
        const args = ['conversations']
        if (params.jobId) args.push('--job-id', params.jobId)
        if (params.input && Object.keys(params.input).length > 0) {
          return withTempJsonInputFile('dsh-51-conv', params.input, (filePath) =>
            this.runChannelCommand<Record<string, unknown>>(
              '51job',
              [...args, '--input', filePath],
              { workspaceDir: params.workspaceDir }
            )
          )
        }
        return this.runChannelCommand<Record<string, unknown>>('51job', args, {
          workspaceDir: params.workspaceDir
        })
      }
      return this.channelConversations('liepin', {
        jobId: params.jobId,
        input: params.input,
        workspaceDir: params.workspaceDir
      })
    }

    if (platform === 'liepin') {
      const infoRes = await this.attachments({
        candidateRef: params.candidateRef,
        attachmentMessageId: params.attachmentMessageId,
        workspaceDir: params.workspaceDir,
        skipAutoMarkRead: params.skipAutoMarkRead
      })
      if (!infoRes.ok || !params.downloadInput) return infoRes
      return this.download({
        input: params.downloadInput,
        execute: params.executeDownload,
        workspaceDir: params.workspaceDir,
        skipAutoMarkRead: params.skipAutoMarkRead
      })
    }

    if (platform === 'boss') {
      await this.ensureBossDiskCacheLoaded(params.workspaceDir)
      const rawInp = params.input ?? {}
      const rawCand = isPlainRecord(rawInp.candidate) ? rawInp.candidate : null
      const rawConv = isPlainRecord(rawInp.conversation) ? rawInp.conversation : null
      const resolvedUid = this.resolveBossNumericUid(
        [params.uid, rawInp.uid, rawInp.userId, rawCand?.uid, rawConv?.uid],
        [params.candidateRef, rawInp.candidateRef, rawInp.securityId, rawCand?.securityId]
      )
      const targetUid = resolvedUid ?? (params.uid ?? params.candidateRef ?? '').trim()
      const args = ['attachments']
      if (targetUid) args.push('--uid', targetUid)
      const effectiveSrc = params.src ?? rawInp.src ?? rawInp.friendSource ?? rawCand?.friendSource
      if (effectiveSrc !== undefined) args.push('--src', String(effectiveSrc))
      if (params.maxPages !== undefined) args.push('--max-pages', String(params.maxPages))
      const res = await this.runChannelCommand<Record<string, unknown>>('boss', args, {
        workspaceDir: params.workspaceDir,
        timeoutMs: this.resolvePlatformTimeoutMs('boss', 180_000)
      })
      if (res.ok && targetUid && Array.isArray(res.data?.messages)) {
        const msgs = res.data.messages as Array<Record<string, unknown>>
        this.bossHistoryCache.set(this.scopedCacheKey('boss', targetUid), msgs)
        this.bossRecentHistoryProof.set(this.scopedCacheKey('boss', targetUid), {
          historyComplete: res.data?.historyComplete === true,
          count: msgs.length,
          observedAt: this.now()
        })
        const secId =
          extractBossSecurityIdFromMessages(msgs) ??
          extractBossSecurityIdFromPayload(res.data)
        if (secId) {
          const parsedSrc =
            effectiveSrc !== undefined && Number.isInteger(Number(effectiveSrc))
              ? Number(effectiveSrc)
              : undefined
          this.upsertBossConversationSecurityId(
            targetUid,
            secId,
            { friendSource: parsedSrc },
            params.workspaceDir
          )
        }
      }
      return this.autoMarkConversationReadAfterChatAction('boss', res, {
        action: 'attachments',
        uid: targetUid || undefined,
        candidateRef: params.candidateRef,
        input: params.input,
        workspaceDir: params.workspaceDir,
        skipAutoMarkRead: params.skipAutoMarkRead
      })
    }

    if (platform === 'zhilian') {
      // Strictly whitelist `attachment-info` params: ['jobNumber', 'resumeNumber', 'language', 'attachmentId']
      // AND persist unredacted `--out` evidence file so subsequent `zhilian download` can verify signed URL.
      const raw = params.input ?? {}
      const payload: Record<string, unknown> = {}
      let jobNumber =
        (typeof raw.jobNumber === 'string' && raw.jobNumber.trim()) ||
        params.jobId?.trim() ||
        (typeof raw.jobId === 'string' && raw.jobId.trim()) ||
        ''
      let resumeNumber =
        (typeof raw.resumeNumber === 'string' && raw.resumeNumber.trim()) ||
        params.candidateRef?.trim() ||
        (typeof raw.candidateRef === 'string' && raw.candidateRef.trim()) ||
        ''
      let language = raw.language ?? raw.resumeLanguage
      const attIdAliasEntries: Array<{ source: string; raw: unknown }> = [
        { source: 'input.attachmentIdText', raw: raw.attachmentIdText },
        { source: 'input.attachmentId', raw: raw.attachmentId },
        { source: 'attachmentMessageId', raw: params.attachmentMessageId },
        { source: 'input.attachmentMessageId', raw: raw.attachmentMessageId }
      ].filter((entry) => entry.raw !== undefined && entry.raw !== null && String(entry.raw).trim() !== '')
      for (const entry of attIdAliasEntries) {
        if (typeof entry.raw === 'number' && !Number.isSafeInteger(entry.raw)) {
          const msg = `智联 ${entry.source} 传入了超出 JS 安全整数范围的数值（已损失精度）。必须原样传递字符串形式的 attachmentIdText，严禁转成 number。`
          const signal = classifyPlatformSignal(
            'zhilian',
            `INVALID_ATTACHMENT_ID: ${msg}`,
            1,
            { ok: false, error: { code: 'INVALID_ATTACHMENT_ID', message: msg } },
            'attachments'
          )
          return {
            ok: false,
            exitCode: 1,
            category: 'business_error',
            data: { ok: false, error: { code: 'INVALID_ATTACHMENT_ID', message: msg } },
            errorCode: 'INVALID_ATTACHMENT_ID',
            errorMessage: msg,
            rawStdout: '',
            rawStderr: msg,
            signal,
            durationMs: 0,
            subcommand: 'attachments'
          }
        }
      }
      const distinctAttIdStrings = [
        ...new Set(attIdAliasEntries.map((entry) => String(entry.raw).trim()).filter(Boolean))
      ]
      if (distinctAttIdStrings.length > 1) {
        const msg = `智联附件标识冲突：attachmentIdText / attachmentId / attachmentMessageId 存在不一致的值，已拒绝执行。`
        const signal = classifyPlatformSignal(
          'zhilian',
          `ATTACHMENT_ID_CONFLICT: ${msg}`,
          1,
          { ok: false, error: { code: 'ATTACHMENT_ID_CONFLICT', message: msg } },
          'attachments'
        )
        return {
          ok: false,
          exitCode: 1,
          category: 'business_error',
          data: { ok: false, error: { code: 'ATTACHMENT_ID_CONFLICT', message: msg } },
          errorCode: 'ATTACHMENT_ID_CONFLICT',
          errorMessage: msg,
          rawStdout: '',
          rawStderr: msg,
          signal,
          durationMs: 0,
          subcommand: 'attachments'
        }
      }
      const attachmentId = distinctAttIdStrings[0]

      // Auto-hydrate missing or bare-numeric Zhilian attachment route from same-account conversation cache
      if (!jobNumber || !resumeNumber || /^\d+$/.test(resumeNumber) || language === undefined) {
        const lookupKeys = [
          params.uid,
          typeof raw.uid === 'string' ? raw.uid : undefined,
          typeof raw.userId === 'string' ? raw.userId : undefined,
          resumeNumber,
          params.candidateRef
        ]
          .map((v) => (typeof v === 'string' ? v.trim() : ''))
          .filter(Boolean)
        for (const k of lookupKeys) {
          const hit = this.zhilianConversationCache.get(this.scopedCacheKey('zhilian', k))
          if (hit) {
            if (!jobNumber && hit.jobNumber) jobNumber = hit.jobNumber
            if ((!resumeNumber || /^\d+$/.test(resumeNumber)) && hit.resumeNumber && !/^\d+$/.test(hit.resumeNumber)) {
              resumeNumber = hit.resumeNumber
            }
            if (language === undefined && hit.resumeLanguage) language = hit.resumeLanguage
            break
          }
        }
      }
      if (jobNumber) payload.jobNumber = jobNumber
      if (resumeNumber) payload.resumeNumber = resumeNumber
      if (language !== undefined) payload.language = language
      if (attachmentId !== undefined) payload.attachmentId = String(attachmentId)

      const missingAttachmentFields: string[] = []
      if (!jobNumber) missingAttachmentFields.push('jobNumber')
      if (!resumeNumber || /^\d+$/.test(resumeNumber)) missingAttachmentFields.push('resumeNumber')
      if (language === undefined) missingAttachmentFields.push('language')
      if (attachmentId === undefined || String(attachmentId).trim() === '') {
        missingAttachmentFields.push('attachmentId')
      }
      if (missingAttachmentFields.length > 0) {
        const msg = `智联附件信息查询缺少必需字段（一次列出全部缺项）：${missingAttachmentFields.join(', ')}。请先调 recruit_channel_history 核对当前账号会话中候选人发送的 type 177 卡片，取 jobNumber、resumeNumber（非纯数字加密简历号）、language 和原样字符串 attachmentIdText（映射为 attachmentId）后一次补齐；不得用 uid、简历号或在线导出任务号代替。`
        const signal = classifyPlatformSignal(
          'zhilian',
          `INVALID_ARGUMENT: ${msg}`,
          1,
          {
            ok: false,
            error: {
              code: 'INVALID_ARGUMENT',
              message: msg,
              details: { missingFields: missingAttachmentFields }
            }
          },
          'attachments'
        )
        return {
          ok: false,
          exitCode: 1,
          category: 'business_error',
          data: {
            retryable: false,
            errorCode: 'INVALID_ARGUMENT',
            details: { missingFields: missingAttachmentFields }
          },
          errorCode: 'INVALID_ARGUMENT',
          errorMessage: msg,
          rawStdout: '',
          rawStderr: msg,
          signal,
          durationMs: 0,
          subcommand: 'attachments'
        }
      }
      const cleanAttachmentIdStr = String(attachmentId).trim()
      const uidAliases = new Set<string>(
        [
          params.uid,
          raw.uid,
          raw.userId,
          raw.candidateUid,
          resumeNumber
            ? this.zhilianResumeToUidCache.get(this.scopedCacheKey('zhilian', resumeNumber))
            : undefined
        ]
          .filter((v): v is string | number => typeof v === 'string' || (typeof v === 'number' && Number.isSafeInteger(v)))
          .map((v) => String(v).trim())
          .filter(Boolean)
      )
      const isInvalidAttachmentId =
        !/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(cleanAttachmentIdStr) ||
        /^(?:null|undefined|0+)$/i.test(cleanAttachmentIdStr) ||
        cleanAttachmentIdStr === resumeNumber ||
        cleanAttachmentIdStr === jobNumber ||
        uidAliases.has(cleanAttachmentIdStr)
      if (isInvalidAttachmentId) {
        const msg = `智联 attachmentId 格式无效（不得使用 uid、resumeNumber 或在线导出任务号代替）。请先调 recruit_channel_history 核对候选人 type 177 卡片并原样传递 attachmentIdText 字符串。`
        const signal = classifyPlatformSignal(
          'zhilian',
          `INVALID_ATTACHMENT_ID: ${msg}`,
          1,
          { ok: false, error: { code: 'INVALID_ATTACHMENT_ID', message: msg } },
          'attachments'
        )
        return {
          ok: false,
          exitCode: 1,
          category: 'business_error',
          data: { ok: false, error: { code: 'INVALID_ATTACHMENT_ID', message: msg } },
          errorCode: 'INVALID_ATTACHMENT_ID',
          errorMessage: msg,
          rawStdout: '',
          rawStderr: msg,
          signal,
          durationMs: 0,
          subcommand: 'attachments'
        }
      }
      payload.attachmentId = cleanAttachmentIdStr

      const targetWs = this.resolveEffectiveWorkspaceDir('zhilian', params.workspaceDir)
      const evidenceDir = path.join(targetWs, '招聘档案', 'zhilian', 'runs', '_dsh-evidence')
      if (this.executor === defaultCommandExecutor) {
        await fs.mkdir(evidenceDir, { recursive: true, mode: 0o700 }).catch(() => undefined)
      }
      const evidenceFile = path.join(evidenceDir, `att-${randomUUID()}.json`)

      const res = await withTempJsonInputFile('dsh-zl-att', payload, (filePath) =>
        this.runChannelCommand<Record<string, unknown>>(
          'zhilian',
          ['attachments', '--input', filePath, '--out', evidenceFile],
          { workspaceDir: params.workspaceDir }
        )
      )
      if (res.ok) {
        const resolvedUid =
          params.uid?.trim() ||
          (typeof raw.uid === 'string' && raw.uid.trim()) ||
          (typeof raw.userId === 'string' && raw.userId.trim()) ||
          (resumeNumber
            ? this.zhilianResumeToUidCache.get(this.scopedCacheKey('zhilian', resumeNumber))
            : undefined) ||
          ''
        if (payload.attachmentId) {
          this.zhilianAttachmentEvidenceMap.set(
            this.scopedCacheKey('zhilian', String(payload.attachmentId)),
            evidenceFile
          )
          if (resolvedUid) {
            this.zhilianAttachmentUidMap.set(
              this.scopedCacheKey('zhilian', String(payload.attachmentId)),
              resolvedUid
            )
          }
        }
        const enriched: CliExecutionResult<Record<string, unknown>> = {
          ...res,
          data: {
            ...(res.data ?? {}),
            sourceEvidence: evidenceFile,
            ...(payload.attachmentId ? { attachmentId: String(payload.attachmentId) } : {})
          }
        }
        return this.autoMarkConversationReadAfterChatAction('zhilian', enriched, {
          action: 'attachments',
          uid: resolvedUid || undefined,
          candidateRef: resumeNumber || params.candidateRef,
          jobId: jobNumber || params.jobId,
          input: raw,
          workspaceDir: params.workspaceDir,
          skipAutoMarkRead: params.skipAutoMarkRead
        })
      }
      return res
    }

    // 51job
    const args = ['attachments']
    if (params.candidateRef) args.push('--candidate-ref', params.candidateRef)
    const res51 = await this.runChannelCommand<Record<string, unknown>>('51job', args, {
      workspaceDir: params.workspaceDir
    })
    return this.autoMarkConversationReadAfterChatAction('51job', res51, {
      action: 'attachments',
      candidateRef: params.candidateRef,
      uid: params.uid,
      input: params.input,
      workspaceDir: params.workspaceDir,
      skipAutoMarkRead: params.skipAutoMarkRead
    })
  }

  async channelCursors(
    platform: PlatformId,
    params: {
      jobId?: string
      channel?: 'recommend' | 'search'
      reset?: boolean
      workspaceDir?: string
    } = {}
  ): Promise<CliExecutionResult<Record<string, unknown>>> {
    if (platform === 'liepin') {
      return this.ledgerCursors(params)
    }
    const args = ['ledger', 'cursors']
    if (params.jobId) {
      args.push(platform === 'zhilian' ? '--job-number' : '--job-id', params.jobId)
    }
    if (params.channel) {
      args.push('--channel', params.channel)
    }
    if (params.reset === true) {
      args.push('--reset')
      if (platform === 'boss' || platform === 'zhilian') {
        args.push('--execute')
      }
    }
    return this.runChannelCommand<Record<string, unknown>>(platform, args, {
      workspaceDir: params.workspaceDir
    })
  }

  getLastCliActivityAt(platform: PlatformId | null): number | null {
    if (!platform) {
      let latest: number | null = null
      for (const ts of this.lastCliActivityAt.values()) {
        if (latest === null || ts > latest) latest = ts
      }
      return latest
    }
    return this.lastCliActivityAt.get(platform) ?? null
  }

  getActiveCliCount(platform: PlatformId): number {
    return this.activeCliCounts.get(platform) ?? 0
  }

  private async hasFreshInboxBaseline(
    platform: 'boss' | 'zhilian',
    workspaceDir?: string,
    stateDir?: string
  ): Promise<boolean> {
    const DAY_MS = 24 * 60 * 60_000
    const now = Date.now()
    const targetWs = this.resolveEffectiveWorkspaceDir(platform, workspaceDir)
    const scopeKey = this.scopedCacheKey(platform, targetWs)
    const memAt = this.lastInboxBaselineAt.get(scopeKey)
    if (memAt !== undefined && now - memAt < DAY_MS) return true
    const inboxDir = path.join(targetWs, '招聘档案', platform, 'inbox')
    try {
      const entries = await fs.readdir(inboxDir)
      for (const name of entries) {
        if (!name.endsWith('.json')) continue
        const st = await fs.stat(path.join(inboxDir, name)).catch(() => null)
        if (st && st.isFile() && now - st.mtimeMs < DAY_MS) {
          this.lastInboxBaselineAt.set(scopeKey, st.mtimeMs)
          return true
        }
      }
    } catch {
      // No inbox baseline directory yet
    }
    // Check Phase 2A persistent 0600 sidecar watermark files across restarts:
    // BOSS: <stateDir>/account-sessions/<hash>.inbox-watermark.json
    // Zhilian: <stateDir>/<hash>.inbox-watermark.json
    if (stateDir?.trim()) {
      const resolvedState = path.resolve(expandHomeDir(stateDir.trim()))
      const wmDir =
        platform === 'boss' ? path.join(resolvedState, 'account-sessions') : resolvedState
      try {
        const entries = await fs.readdir(wmDir)
        for (const name of entries) {
          if (!name.endsWith('.inbox-watermark.json')) continue
          const st = await fs.stat(path.join(wmDir, name)).catch(() => null)
          if (st && st.isFile() && now - st.mtimeMs < DAY_MS) {
            this.lastInboxBaselineAt.set(scopeKey, st.mtimeMs)
            return true
          }
        }
      } catch {
        // No sidecar watermark directory yet
      }
    }
    return false
  }

  private isIncrementalFlagUnsupportedError(res: CliExecutionResult<Record<string, unknown>>): boolean {
    if (res.ok) return false
    const combined = `${res.errorCode ?? ''} ${res.errorMessage ?? ''} ${res.rawStderr ?? ''} ${res.rawStdout ?? ''}`
    return /--incremental|--full|--max-hydrate|UNKNOWN_OPTION|INVALID_ARGUMENT|未知选项|不支持.*incremental|unknown option/i.test(
      combined
    )
  }

  async channelInbox(
    platform: PlatformId,
    params: ChannelInboxParams = {}
  ): Promise<CliExecutionResult<Record<string, unknown>>> {
    if (platform === 'boss') {
      // `recruit-boss inbox` strictly requires `--out <newFile>` inside BOSS `dataRoot` (`招聘档案/boss/...`)
      const targetWs = this.resolveEffectiveWorkspaceDir('boss', params.workspaceDir)
      const outDir = path.join(targetWs, '招聘档案', 'boss', 'runs', '_dsh-inbox')
      await fs.mkdir(outDir, { recursive: true, mode: 0o700 }).catch(() => undefined)
      const outFile = path.join(outDir, `inbox-${randomUUID()}.json`)
      const baseArgs = ['inbox', '--out', outFile]
      if (params.jobId?.trim()) baseArgs.push('--job-id', params.jobId.trim())
      if (params.before?.trim()) baseArgs.push('--before', params.before.trim())
      const shouldUseIncremental =
        params.full === true
          ? false
          : params.incremental === true
            ? true
            : params.incremental === false
              ? false
              : await this.hasFreshInboxBaseline('boss', params.workspaceDir, params.stateDir)
      const args = [...baseArgs]
      let usedModeFlag = false
      if (params.full === true) {
        args.push('--full')
        usedModeFlag = true
      } else if (shouldUseIncremental) {
        args.push('--incremental')
        if (
          typeof params.maxHydrate === 'number' &&
          Number.isInteger(params.maxHydrate) &&
          params.maxHydrate >= 1 &&
          params.maxHydrate <= 1000
        ) {
          args.push('--max-hydrate', String(params.maxHydrate))
        }
        usedModeFlag = true
      }
      let usedIncremental = shouldUseIncremental
      try {
        let res = await this.runChannelCommand<Record<string, unknown>>('boss', args, {
          workspaceDir: params.workspaceDir,
          timeoutMs: this.resolvePlatformTimeoutMs('boss', 300_000)
        })
        if (usedModeFlag && this.isIncrementalFlagUnsupportedError(res)) {
          usedIncremental = false
          res = await this.runChannelCommand<Record<string, unknown>>('boss', baseArgs, {
            workspaceDir: params.workspaceDir,
            timeoutMs: this.resolvePlatformTimeoutMs('boss', 300_000)
          })
        }
        // B06: NEVER flip explicit business failures (`READ_INCOMPLETE` / `data.ok === false` /
        // `nonAuthFailure`) into `ok: true, PARTIAL_OK` or write a fresh inbox baseline!
        const isExplicitBossInboxFailure =
          res.errorCode === 'READ_INCOMPLETE' ||
          res.signal?.code === 'READ_INCOMPLETE' ||
          (res.data && typeof res.data === 'object' && (res.data as Record<string, unknown>).ok === false) ||
          (res.data &&
            typeof res.data === 'object' &&
            (res.data as Record<string, unknown>).nonAuthFailure === true)
        const isPartialBossInbox =
          !isExplicitBossInboxFailure &&
          (res.signal?.code === 'PARTIAL_OK' ||
            res.errorCode === 'INBOX_INCOMPLETE' ||
            res.errorCode === 'RESULT_INCOMPLETE') &&
          Boolean(res.data && typeof res.data === 'object')
        if (isExplicitBossInboxFailure) {
          return {
            ...res,
            ok: false,
            data: {
              ...(res.data && typeof res.data === 'object' ? res.data : {}),
              partial: true,
              partialInbox: true,
              complete: false,
              negativeSelfHealAllowed: false
            }
          }
        }
        if (res.ok || isPartialBossInbox) {
          if (res.ok && !isPartialBossInbox) {
            this.lastInboxBaselineAt.set(this.scopedCacheKey('boss', targetWs), Date.now())
          }
          const isBossPaginatedTruncation = (payloadObj?: Record<string, unknown> | null): boolean => {
            const cat = String(
              payloadObj?.truncationCategory ?? payloadObj?.category ?? res.data?.category ?? ''
            )
              .trim()
              .toLowerCase()
            const hasDegradedUnread = Boolean(
              (typeof payloadObj?.unknownUnreadSessions === 'number' &&
                payloadObj.unknownUnreadSessions > 0) ||
                (typeof res.data?.unknownUnreadSessions === 'number' &&
                  res.data.unknownUnreadSessions > 0) ||
                payloadObj?.partialUnread === true ||
                res.data?.partialUnread === true ||
                Boolean(payloadObj?.nativeUnreadFallbackReason) ||
                Boolean(res.data?.nativeUnreadFallbackReason)
            )
            if (hasDegradedUnread) return false
            return Boolean(
              res.signal?.partialCategory === 'paginated_truncation' ||
                cat === 'paginated_truncation' ||
                payloadObj?.paginatedTruncation === true ||
                res.data?.paginatedTruncation === true
            )
          }
          const normalizedRes: CliExecutionResult<Record<string, unknown>> = !res.ok && isPartialBossInbox
            ? {
                ...res,
                ok: true,
                category: 'success',
                errorCode: null,
                errorMessage: null,
                signal: {
                  exitCode: 2,
                  category: 'success',
                  kind: 'none',
                  isRiskBlocked: false,
                  isAuthLost: false,
                  code: 'PARTIAL_OK',
                  ...(res.signal?.partialCategory === 'paginated_truncation'
                    ? { partialCategory: 'paginated_truncation' as const }
                    : {}),
                  chineseReason:
                    res.signal?.partialCategory === 'paginated_truncation'
                      ? '已按当轮分页上限完成收件快照对账'
                      : '已返回部分收件快照（存在未核验未读计数会话）'
                }
              }
            : res
          try {
            const rawSnapshot = await fs.readFile(outFile, 'utf8')
            const snapshot = JSON.parse(rawSnapshot) as Record<string, unknown>
            if (snapshot && typeof snapshot === 'object') {
              this.indexBossInboxSnapshot(snapshot, params.workspaceDir)
              const effectiveIncremental =
                typeof snapshot.incremental === 'boolean'
                  ? snapshot.incremental
                  : typeof res.data?.incremental === 'boolean'
                    ? res.data.incremental
                    : usedIncremental
              const bossPagTrunc = isBossPaginatedTruncation(snapshot)
              return {
                ...normalizedRes,
                data: {
                  ...(res.data ?? {}),
                  ...snapshot,
                  ...(isPartialBossInbox ? { partialInbox: true, complete: false } : {}),
                  ...(bossPagTrunc
                    ? { paginatedTruncation: true, truncationCategory: 'paginated_truncation' }
                    : {}),
                  incremental: effectiveIncremental
                }
              }
            }
          } catch {
            // Keep stdout summary if snapshot file wasn't written (e.g. mocked executor in tests)
          }
          if (res.data && typeof res.data === 'object') {
            this.indexBossInboxSnapshot(res.data, params.workspaceDir)
            const bossPagTrunc = isBossPaginatedTruncation(res.data)
            return {
              ...normalizedRes,
              data: {
                ...res.data,
                ...(isPartialBossInbox ? { partialInbox: true, complete: false } : {}),
                ...(bossPagTrunc
                  ? { paginatedTruncation: true, truncationCategory: 'paginated_truncation' }
                  : {}),
                incremental:
                  typeof res.data.incremental === 'boolean' ? res.data.incremental : usedIncremental
              }
            }
          }
        }
        return res
      } finally {
        await fs.rm(outFile, { force: true }).catch(() => undefined)
        // Item #733: Avoid leaving empty `runs/_dsh-inbox/` behind when `boss-ledger.sqlite`
        // does not exist yet (which otherwise causes `recruit-boss workspace init-ledger` to fail
        // with "数据目录已有其他内容，先核历史，不能空初始化"). `rmdir` is strictly a no-op if non-empty.
        const bossDataRoot = path.join(targetWs, '招聘档案', 'boss')
        const hasLedger = await fs
          .access(path.join(bossDataRoot, 'boss-ledger.sqlite'))
          .then(() => true, () => false)
        if (!hasLedger) {
          await fs.rmdir(outDir).catch(() => undefined)
          await fs.rmdir(path.dirname(outDir)).catch(() => undefined)
        }
      }
    }

    const tagCsv = joinCsvFilterValues(params.tag, params.tags)
    const contactCsv = joinCsvFilterValues(params.contact, params.contacts)
    const chatStatusCsv = joinCsvFilterValues(undefined, params.chatStatus)
    const baseArgs = ['inbox']
    let usedIncremental = false
    let usedModeFlag = false
    if (platform === 'zhilian') {
      if (params.tab?.trim()) baseArgs.push('--tab', params.tab.trim())
      if (tagCsv) baseArgs.push('--tag', tagCsv)
      if (params.customLabel?.trim()) baseArgs.push('--custom-label', params.customLabel.trim())
      if (params.jobId?.trim()) baseArgs.push('--job-id', params.jobId.trim())
      if (contactCsv) baseArgs.push('--contact', contactCsv)
      if (params.messageTime?.trim()) baseArgs.push('--message-time', params.messageTime.trim())
      if (chatStatusCsv) baseArgs.push('--chat-status', chatStatusCsv)
      if (params.before?.trim()) baseArgs.push('--before', params.before.trim())
      if (Array.isArray(params.pendingUserIds) && params.pendingUserIds.length > 0) {
        const cleanPendingUids = params.pendingUserIds
          .map((u) => String(u ?? '').trim())
          .filter((u) => /^[a-zA-Z0-9_-]{1,64}$/.test(u))
          .slice(0, 50)
        if (cleanPendingUids.length > 0) {
          baseArgs.push('--pending-user-ids', cleanPendingUids.join(','))
        }
      }
      if (typeof params.maxPages === 'number' && Number.isInteger(params.maxPages) && params.maxPages >= 1) {
        baseArgs.push('--max-pages', String(Math.min(10, params.maxPages)))
      }
      usedIncremental =
        params.full === true
          ? false
          : params.incremental === true
            ? true
            : params.incremental === false
              ? false
              : await this.hasFreshInboxBaseline('zhilian', params.workspaceDir, params.stateDir)
    }
    const args = [...baseArgs]
    if (platform === 'zhilian') {
      if (params.full === true) {
        args.push('--full')
        usedModeFlag = true
      } else if (usedIncremental) {
        args.push('--incremental')
        usedModeFlag = true
      }
    }
    // Note: `liepin` and `51job` `inbox` are `available: false` and reject `--job-id` before returning CAPABILITY_UNAVAILABLE.
    let res = await this.runChannelCommand<Record<string, unknown>>(platform, args, {
      workspaceDir: params.workspaceDir,
      timeoutMs: this.resolvePlatformTimeoutMs(platform, 180_000)
    })
    if (platform === 'zhilian' && usedModeFlag && this.isIncrementalFlagUnsupportedError(res)) {
      usedIncremental = false
      res = await this.runChannelCommand<Record<string, unknown>>('zhilian', baseArgs, {
        workspaceDir: params.workspaceDir,
        timeoutMs: this.resolvePlatformTimeoutMs('zhilian', 180_000)
      })
    }
    // B06: NEVER flip explicit business failures (`READ_INCOMPLETE` / `data.ok === false` /
    // `nonAuthFailure`) into `ok: true, PARTIAL_OK` or write a fresh inbox baseline!
    const isExplicitZhilianInboxFailure =
      platform === 'zhilian' &&
      (res.errorCode === 'READ_INCOMPLETE' ||
        res.signal?.code === 'READ_INCOMPLETE' ||
        (res.data &&
          typeof res.data === 'object' &&
          (res.data as Record<string, unknown>).ok === false) ||
        (res.data &&
          typeof res.data === 'object' &&
          (res.data as Record<string, unknown>).nonAuthFailure === true))
    if (isExplicitZhilianInboxFailure) {
      return {
        ...res,
        ok: false,
        data: {
          ...(res.data && typeof res.data === 'object' ? res.data : {}),
          partial: true,
          partialInbox: true,
          complete: false,
          negativeSelfHealAllowed: false
        }
      }
    }
    const rawDataPartialSignal = Boolean(
      res.data &&
        typeof res.data === 'object' &&
        ((res.data as Record<string, unknown>).partial === true ||
          (res.data as Record<string, unknown>).complete === false ||
          (res.data as Record<string, unknown>).hasMore === true ||
          (res.data as Record<string, unknown>).code === 'COMMUNICATION_REVIEW_REQUIRED')
    )
    const isPartialZhilianInbox =
      platform === 'zhilian' &&
      (res.signal?.code === 'PARTIAL_OK' ||
        res.errorCode === 'INBOX_INCOMPLETE' ||
        res.errorCode === 'RESULT_INCOMPLETE' ||
        res.errorCode === 'COMMUNICATION_REVIEW_REQUIRED' ||
        rawDataPartialSignal) &&
      Boolean(res.data && typeof res.data === 'object')
    if (platform === 'zhilian' && (res.ok || isPartialZhilianInbox)) {
      if (res.ok && !isPartialZhilianInbox) {
        this.lastInboxBaselineAt.set(
          this.scopedCacheKey(
            'zhilian',
            this.resolveEffectiveWorkspaceDir('zhilian', params.workspaceDir)
          ),
          Date.now()
        )
      }
      const normalizedRes: CliExecutionResult<Record<string, unknown>> = !res.ok && isPartialZhilianInbox
        ? {
            ...res,
            ok: true,
            category: 'success',
            errorCode: null,
            errorMessage: null,
            signal: {
              exitCode: 2,
              category: 'success',
              kind: 'none',
              isRiskBlocked: false,
              isAuthLost: false,
              code: 'PARTIAL_OK',
              chineseReason: '已返回部分收件快照（达到分页上限，可按游标续翻）'
            }
          }
        : res
      if (res.data && typeof res.data === 'object') {
        let mergedData: Record<string, unknown> = { ...res.data }
        // Item #558 Round 2 Sec 3: Prefer actual `report` file (e.g. `-retry-N`) or `saved` snapshot
        // over stitching old filenames; read strictly non-symlink files inside workspace/state root.
        const savedPath = typeof res.data.saved === 'string' ? res.data.saved.trim() : ''
        const reportPath = typeof res.data.report === 'string' ? res.data.report.trim() : ''
        const candidateJsonPath = savedPath || reportPath
        if (candidateJsonPath && !Array.isArray(res.data.items)) {
          try {
            const st = await fs.lstat(candidateJsonPath)
            if (!st.isSymbolicLink() && st.isFile()) {
              const rawSnapshot = await fs.readFile(candidateJsonPath, 'utf8')
              const snapshot = JSON.parse(rawSnapshot) as Record<string, unknown>
              if (snapshot && typeof snapshot === 'object') {
                mergedData = {
                  ...res.data,
                  ...snapshot,
                  ...(savedPath ? { saved: savedPath } : {}),
                  ...(reportPath ? { report: reportPath } : {})
                }
              }
            }
          } catch {
            // Keep stdout summary if saved/report file isn't readable (e.g. mocked executor in tests)
          }
        }
        const mergedItems = Array.isArray(mergedData.items) ? mergedData.items : []
        const hasZhilianItemIssueOrNullUnread = mergedItems.some((rawRow) => {
          if (!rawRow || typeof rawRow !== 'object') return false
          const rec = rawRow as Record<string, unknown>
          return Boolean(
            rec.unreadCount === null ||
              (typeof rec.unreadCount === 'number' && rec.unreadCount < 0) ||
              rec.sessionConflict === true ||
              rec.reviewAction === 'VERIFY_SESSION' ||
              rec.verifyAttachment === true ||
              rec.reviewAction === 'VERIFY_ATTACHMENT' ||
              rec.reviewAction === 'VERIFY_ORIGINAL_REQUEST' ||
              (Array.isArray(rec.pendingEvidence) && rec.pendingEvidence.length > 0)
          )
        })
        const mergedTruncCat = String(mergedData.truncationCategory ?? mergedData.category ?? '')
          .trim()
          .toLowerCase()
        const hasNextPageByOrigin = Boolean(
          mergedData.nextPageByOrigin &&
            typeof mergedData.nextPageByOrigin === 'object' &&
            !Array.isArray(mergedData.nextPageByOrigin) &&
            Object.keys(mergedData.nextPageByOrigin as Record<string, unknown>).length > 0
        )
        const hasPositivePagesFetched =
          typeof mergedData.pagesFetched === 'number' &&
          Number.isFinite(mergedData.pagesFetched) &&
          mergedData.pagesFetched > 0
        const hasZeroPagesFetched =
          typeof mergedData.pagesFetched === 'number' && mergedData.pagesFetched === 0
        const hasZhilianDegradedOrFailure = Boolean(
          mergedData.ok === false ||
            mergedData.nonAuthFailure === true ||
            hasZeroPagesFetched ||
            res.signal?.isAuthLost ||
            res.signal?.isRiskBlocked ||
            res.errorCode === 'READ_INCOMPLETE' ||
            res.signal?.code === 'READ_INCOMPLETE' ||
            res.errorCode === 'COMMUNICATION_REVIEW_REQUIRED' ||
            mergedData.code === 'COMMUNICATION_REVIEW_REQUIRED' ||
            mergedData.code === 'READ_INCOMPLETE' ||
            mergedData.requiresOriginalRequestReview === true ||
            mergedData.reviewAction === 'VERIFY_ORIGINAL_REQUEST' ||
            mergedData.nextAction === 'VERIFY_ORIGINAL_REQUEST' ||
            (Array.isArray(mergedData.pendingEvidence) && mergedData.pendingEvidence.length > 0) ||
            (typeof mergedData.unknownUnreadSessions === 'number' &&
              mergedData.unknownUnreadSessions > 0) ||
            mergedData.partialUnread === true ||
            mergedData.unreadState === 'unverified_fallback' ||
            mergedData.unreadState === 'partial_unread' ||
            (typeof mergedData.nativeUnreadFallbackReason === 'string' &&
              mergedData.nativeUnreadFallbackReason.trim().length > 0) ||
            mergedTruncCat === 'partial_read_incomplete' ||
            hasZhilianItemIssueOrNullUnread
        )
        // Item #771 P1: Upstream `recruit-zhilian inbox` (`dispatch.mjs:1424-1447`) returns
        // `status: 'partial'`, `error.code: 'INBOX_INCOMPLETE'` on normal page-cap/watermark
        // pagination truncation without `paginatedTruncation: true` or `category: 'paginated_truncation'`.
        // Classify as benign pagination truncation ONLY when zero auth/network/review/unverified
        // errors occurred AND positive pagination/list evidence exists.
        const zlPagTrunc = Boolean(
          !hasZhilianDegradedOrFailure &&
            (res.signal?.partialCategory === 'paginated_truncation' ||
              mergedTruncCat === 'paginated_truncation' ||
              mergedData.paginatedTruncation === true ||
              mergedData.hasMore === true ||
              hasNextPageByOrigin ||
              mergedData.stoppedAtWatermark === true ||
              ((res.errorCode === 'INBOX_INCOMPLETE' || res.signal?.code === 'PARTIAL_OK') &&
                (hasPositivePagesFetched || mergedItems.length > 0)))
        )
        const finalNormalizedRes: CliExecutionResult<Record<string, unknown>> =
          zlPagTrunc && normalizedRes.signal && !normalizedRes.signal.partialCategory
            ? {
                ...normalizedRes,
                signal: {
                  ...normalizedRes.signal,
                  partialCategory: 'paginated_truncation'
                }
              }
            : normalizedRes
        return {
          ...finalNormalizedRes,
          data: {
            ...mergedData,
            ...(isPartialZhilianInbox ? { partialInbox: true, complete: false } : {}),
            ...(zlPagTrunc
              ? { paginatedTruncation: true, truncationCategory: 'paginated_truncation' }
              : {}),
            incremental:
              typeof mergedData.incremental === 'boolean' ? mergedData.incremental : usedIncremental
          }
        }
      }
    }
    return res
  }

  async channelConversationsSchema(
    platform: PlatformId,
    workspaceDir?: string
  ): Promise<CliExecutionResult<Record<string, unknown>>> {
    return this.runChannelCommand<Record<string, unknown>>(platform, ['conversations', 'schema'], {
      workspaceDir,
      skipWorkspaceFlag: platform === 'zhilian' || platform === 'boss' || platform === '51job'
    })
  }

  async channelConversations(
    platform: PlatformId,
    params: ChannelConversationsParams = {}
  ): Promise<CliExecutionResult<Record<string, unknown>>> {
    const action: ChannelConversationsAction = params.action ?? 'list'
    if (platform !== 'zhilian' && action !== 'list') {
      const label = platform === 'boss' ? 'BOSS直聘' : platform === 'liepin' ? '猎聘' : '前程无忧'
      const msg =
        platform === 'boss'
          ? `BOSS直聘 CLI 仅支持 conversations 列表查询（action="list"），不支持 "${action}"；查找单人聊天请先用 action="list" 或直接用 recruit_channel_history。`
          : `${label} CLI 仅支持 conversations 列表查询（action="list"），不支持 "${action}" 子命令。`
      const signal = classifyPlatformSignal(platform, `CAPABILITY_UNAVAILABLE: ${msg}`, 3, {
        ok: false,
        error: { code: 'CAPABILITY_UNAVAILABLE', message: msg }
      })
      return {
        ok: false,
        exitCode: 3,
        category: signal.category,
        data: null,
        errorCode: 'CAPABILITY_UNAVAILABLE',
        errorMessage: msg,
        rawStdout: '',
        rawStderr: msg,
        signal,
        durationMs: 0
      }
    }
    if (action === 'schema') {
      return this.channelConversationsSchema(platform, params.workspaceDir)
    }
    if (action === 'filters') {
      return this.runChannelCommand<Record<string, unknown>>(
        platform,
        ['conversations', 'filters'],
        {
          workspaceDir: params.workspaceDir,
          timeoutMs: this.resolvePlatformTimeoutMs(platform, 180_000)
        }
      )
    }

    // Platform-strict flag routing (matches each CLI's exact `conversations --help` contract)
    if (platform === 'boss') {
      const args = ['conversations']
      if (params.jobId?.trim()) args.push('--job-id', params.jobId.trim())
      const rawLimit =
        params.pageSize ??
        (typeof params.input?.limit === 'number' ? params.input.limit : undefined)
      if (rawLimit !== undefined) args.push('--limit', String(rawLimit))
      const rawOffset =
        typeof params.input?.offset === 'number'
          ? params.input.offset
          : params.page !== undefined && params.page > 1 && rawLimit !== undefined
            ? (params.page - 1) * rawLimit
            : undefined
      if (rawOffset !== undefined) args.push('--offset', String(rawOffset))
      const res = await this.runChannelCommand<Record<string, unknown>>('boss', args, {
        workspaceDir: params.workspaceDir,
        timeoutMs: this.resolvePlatformTimeoutMs('boss', 180_000)
      })
      if (res.ok) this.indexBossReadResult('conversations', res.data, params.jobId, params.workspaceDir)
      return res
    }

    if (platform === 'liepin' || platform === '51job') {
      const args = ['conversations']
      if (params.jobId?.trim()) args.push('--job-id', params.jobId.trim())
      const hasInput = Boolean(params.input && Object.keys(params.input).length > 0)
      if (hasInput && params.input) {
        return withTempJsonInputFile(`dsh-${platform}-conv`, params.input, (filePath) =>
          this.runChannelCommand<Record<string, unknown>>(
            platform,
            [...args, '--input', filePath],
            { workspaceDir: params.workspaceDir }
          )
        )
      }
      return this.runChannelCommand<Record<string, unknown>>(platform, args, {
        workspaceDir: params.workspaceDir
      })
    }

    // zhilian: full companion subcommands (`list` / `count` / `search` / `quick-greetings`) & flags
    const tagCsv = joinCsvFilterValues(params.tag, params.tags)
    const contactCsv = joinCsvFilterValues(params.contact, params.contacts)
    const chatStatusCsv = joinCsvFilterValues(undefined, params.chatStatus)

    const buildArgs = (inputFile?: string): string[] => {
      const args: string[] = action === 'list' ? ['conversations'] : ['conversations', action]
      if (inputFile) args.push('--input', inputFile)

      if (action === 'list' || action === 'count') {
        if (params.tab?.trim()) args.push('--tab', params.tab.trim())
        if (tagCsv) args.push('--tag', tagCsv)
        if (params.customLabel?.trim()) args.push('--custom-label', params.customLabel.trim())
        if (params.unread === true) args.push('--unread')
        if (params.jobId?.trim()) args.push('--job-id', params.jobId.trim())
        if (action === 'list' && params.keyword?.trim()) {
          args.push('--keyword', params.keyword.trim())
        }
        if (params.messageType?.trim()) args.push('--message-type', params.messageType.trim())
        if (contactCsv) args.push('--contact', contactCsv)
        if (params.messageTime?.trim()) args.push('--message-time', params.messageTime.trim())
        if (chatStatusCsv) args.push('--chat-status', chatStatusCsv)
        if (action === 'list') {
          if (params.page !== undefined) args.push('--page', String(params.page))
          if (params.pageSize !== undefined) args.push('--page-size', String(params.pageSize))
        }
      } else if (action === 'search') {
        if (params.keyword?.trim()) args.push('--keyword', params.keyword.trim())
        if (params.dimension?.trim()) args.push('--dimension', params.dimension.trim())
        if (params.page !== undefined) args.push('--page', String(params.page))
        if (params.pageSize !== undefined) args.push('--page-size', String(params.pageSize))
      } else if (action === 'quick-greetings') {
        if (params.jobId?.trim()) args.push('--job-id', params.jobId.trim())
        if (params.days !== undefined) args.push('--days', String(params.days))
        if (params.pageSize !== undefined) args.push('--page-size', String(params.pageSize))
      }

      return args
    }

    const hasInput = Boolean(params.input && Object.keys(params.input).length > 0)
    const res =
      hasInput && params.input
        ? await withTempJsonInputFile('dsh-zhilian-conv', params.input, (filePath) =>
            this.runChannelCommand<Record<string, unknown>>('zhilian', buildArgs(filePath), {
              workspaceDir: params.workspaceDir
            })
          )
        : await this.runChannelCommand<Record<string, unknown>>('zhilian', buildArgs(), {
            workspaceDir: params.workspaceDir
          })
    if (res.ok && action === 'list') {
      if (
        res.data &&
        typeof res.data === 'object' &&
        res.signal?.partialCategory === 'paginated_truncation'
      ) {
        res.data = {
          ...res.data,
          paginatedTruncation: true,
          truncationCategory: 'paginated_truncation'
        }
      }
      await this.persistZhilianArtifact(params.workspaceDir, 'conversations', res.data)
    }
    return res
  }

  async channelHistory(
    platform: PlatformId,
    params: {
      input?: Record<string, unknown>
      candidateRef?: string
      uid?: string
      sessionId?: string
      workspaceDir?: string
      skipAutoMarkRead?: boolean
    } = {}
  ): Promise<CliExecutionResult<Record<string, unknown>>> {
    // BOSS `history` accepts ONLY `--uid`, `--src`, `--max-pages` (NO `--input`)
    if (platform === 'boss') {
      await this.ensureBossDiskCacheLoaded(params.workspaceDir)
      const rawInp = params.input ?? {}
      const rawCand = isPlainRecord(rawInp.candidate) ? rawInp.candidate : null
      const rawConv = isPlainRecord(rawInp.conversation) ? rawInp.conversation : null
      const resolvedUid = this.resolveBossNumericUid(
        [params.uid, rawInp.uid, rawInp.userId, rawCand?.uid, rawConv?.uid],
        [params.candidateRef, rawInp.candidateRef, rawInp.securityId, rawCand?.securityId]
      )
      const uidSrcCheck = validateBossPeerUidAndFriendSource({
        topUid: params.uid,
        inputUid: rawInp.uid ?? rawInp.userId ?? rawCand?.uid ?? rawConv?.uid,
        candidateRefFallback: params.candidateRef,
        resolvedUid,
        topSrc: rawInp.src,
        inputFriendSource: rawInp.friendSource,
        extraFriendSources: [rawConv?.friendSource, rawCand?.friendSource],
        strictNumeric: this.executor === defaultCommandExecutor
      })
      if (!uidSrcCheck.ok) {
        const signal = classifyPlatformSignal(
          'boss',
          `${uidSrcCheck.code}: ${uidSrcCheck.message}`,
          1,
          { ok: false, error: { code: uidSrcCheck.code, message: uidSrcCheck.message } },
          'history'
        )
        return {
          ok: false,
          exitCode: 1,
          category: 'business_error',
          data: { ok: false, error: { code: uidSrcCheck.code, message: uidSrcCheck.message } },
          errorCode: uidSrcCheck.code,
          errorMessage: uidSrcCheck.message,
          rawStdout: '',
          rawStderr: uidSrcCheck.message,
          signal,
          durationMs: 0,
          subcommand: 'history'
        }
      }
      const targetUid = uidSrcCheck.uid
      const args = ['history']
      if (targetUid) args.push('--uid', targetUid)
      const effectiveSrc = uidSrcCheck.src
      if (effectiveSrc !== undefined) args.push('--src', String(effectiveSrc))
      if (rawInp.maxPages !== undefined) {
        args.push('--max-pages', String(rawInp.maxPages))
      }
      const res = await this.runChannelCommand<Record<string, unknown>>('boss', args, {
        workspaceDir: params.workspaceDir,
        timeoutMs: this.resolvePlatformTimeoutMs('boss', 120_000)
      })
      if (res.ok && targetUid && Array.isArray(res.data?.messages)) {
        const msgs = res.data.messages as Array<Record<string, unknown>>
        this.bossHistoryCache.set(this.scopedCacheKey('boss', targetUid), msgs)
        this.bossRecentHistoryProof.set(this.scopedCacheKey('boss', targetUid), {
          historyComplete: res.data?.historyComplete === true,
          count: msgs.length,
          observedAt: this.now()
        })
        const secId =
          extractBossSecurityIdFromMessages(msgs) ??
          extractBossSecurityIdFromPayload(res.data)
        if (secId) {
          const parsedSrc =
            effectiveSrc !== undefined && Number.isInteger(Number(effectiveSrc))
              ? Number(effectiveSrc)
              : undefined
          this.upsertBossConversationSecurityId(
            targetUid,
            secId,
            { friendSource: parsedSrc },
            params.workspaceDir
          )
        }
      }
      return this.autoMarkConversationReadAfterChatAction('boss', res, {
        action: 'history',
        uid: targetUid || undefined,
        candidateRef: params.candidateRef,
        input: params.input,
        workspaceDir: params.workspaceDir,
        skipAutoMarkRead: params.skipAutoMarkRead
      })
    }

    // Zhilian `history` strictly accepts `['userId', 'sessionType', 'endTime']` (rejects `uid` as UNKNOWN_INPUT_FIELD)
    if (platform === 'zhilian') {
      const topUid = params.uid?.trim() || ''
      const inpUserId = typeof params.input?.userId === 'string' ? params.input.userId.trim() : ''
      const inpUid = typeof params.input?.uid === 'string' ? params.input.uid.trim() : ''
      const distinctUids = [...new Set([topUid, inpUserId, inpUid].filter(Boolean))]
      if (distinctUids.length > 1) {
        const msg = '智联 history 目标候选人标识冲突（顶层 uid 与 input.userId/uid 不一致），已拒绝执行。'
        const signal = classifyPlatformSignal(
          'zhilian',
          `TARGET_UID_CONFLICT: ${msg}`,
          1,
          { ok: false, error: { code: 'TARGET_UID_CONFLICT', message: msg } },
          'history'
        )
        return {
          ok: false,
          exitCode: 1,
          category: 'business_error',
          data: { ok: false, error: { code: 'TARGET_UID_CONFLICT', message: msg } },
          errorCode: 'TARGET_UID_CONFLICT',
          errorMessage: msg,
          rawStdout: '',
          rawStderr: msg,
          signal,
          durationMs: 0,
          subcommand: 'history'
        }
      }
      const zlInput: Record<string, unknown> = {}
      const userId =
        topUid ||
        inpUserId ||
        inpUid ||
        params.candidateRef?.trim() ||
        ''
      if (userId) zlInput.userId = userId
      if (typeof params.input?.sessionType === 'string' && params.input.sessionType.trim()) {
        zlInput.sessionType = params.input.sessionType.trim()
      }
      if (params.input?.endTime !== undefined) {
        zlInput.endTime = params.input.endTime
      }
      const res = await withTempJsonInputFile('dsh-zhilian-hist', zlInput, (filePath) =>
        this.runChannelCommand<Record<string, unknown>>('zhilian', ['history', '--input', filePath], {
          workspaceDir: params.workspaceDir
        })
      )
      if (res.ok && userId) {
        await this.persistZhilianArtifact(params.workspaceDir, 'history', res.data, { uid: userId })
      }
      return this.autoMarkConversationReadAfterChatAction('zhilian', res, {
        action: 'history',
        uid: userId || undefined,
        candidateRef: params.candidateRef,
        sessionId: params.sessionId,
        input: params.input,
        workspaceDir: params.workspaceDir,
        skipAutoMarkRead: params.skipAutoMarkRead
      })
    }

    // liepin / 51job: support `--candidate-ref` + optional `--input`
    const args = ['history']
    if (params.candidateRef?.trim()) args.push('--candidate-ref', params.candidateRef.trim())
    const mergedInput: Record<string, unknown> = { ...(params.input ?? {}) }
    if (params.sessionId && !mergedInput.sessionId) {
      mergedInput.sessionId = params.sessionId
    }
    const res =
      Object.keys(mergedInput).length > 0
        ? await withTempJsonInputFile(`dsh-${platform}-hist`, mergedInput, (filePath) =>
            this.runChannelCommand<Record<string, unknown>>(
              platform,
              [...args, '--input', filePath],
              { workspaceDir: params.workspaceDir }
            )
          )
        : await this.runChannelCommand<Record<string, unknown>>(platform, args, {
            workspaceDir: params.workspaceDir
          })
    return this.autoMarkConversationReadAfterChatAction(platform, res, {
      action: 'history',
      candidateRef: params.candidateRef,
      uid: params.uid,
      sessionId: params.sessionId,
      input: mergedInput,
      workspaceDir: params.workspaceDir,
      skipAutoMarkRead: params.skipAutoMarkRead
    })
  }

  async channelDownload(
    platform: PlatformId,
    params: {
      input?: Record<string, unknown>
      candidateRef?: string
      uid?: string
      out?: string
      execute?: boolean
      workspaceDir?: string
      skipAutoMarkRead?: boolean
      /** Item #720 R5-P1-2: Canonical equivalence set of explicitly linked UIDs/aliases for the SAME candidate (from persistent TalentPool/Union-Find) so warm-cache checks recognize linked search UID ↔ numeric IM UID as one candidate while rejecting genuinely distinct candidates. */
      linkedCandidateUids?: readonly string[]
    } = {}
  ): Promise<CliExecutionResult<Record<string, unknown>>> {
    const raw = params.input ?? {}
    const targetWs = this.resolveEffectiveWorkspaceDir(platform, params.workspaceDir)

    // BOSS `download`: `--uid VALUE [--src N] [--max-pages N] [--attachment-index N] --download-out FILE` (NO `--input`, NO `--execute`)
    if (platform === 'boss') {
      await this.ensureBossDiskCacheLoaded(params.workspaceDir)
      const rawCand = isPlainRecord(raw.candidate) ? raw.candidate : null
      const rawConv = isPlainRecord(raw.conversation) ? raw.conversation : null
      const resolvedUid = this.resolveBossNumericUid(
        [params.uid, raw.uid, raw.userId, rawCand?.uid, rawConv?.uid],
        [params.candidateRef, raw.candidateRef, raw.securityId, rawCand?.securityId]
      )
      const uidSrcCheck = validateBossPeerUidAndFriendSource({
        topUid: params.uid,
        inputUid: raw.uid ?? raw.userId ?? rawCand?.uid ?? rawConv?.uid,
        candidateRefFallback: params.candidateRef,
        resolvedUid,
        topSrc: raw.src,
        inputFriendSource: raw.friendSource,
        extraFriendSources: [rawConv?.friendSource, rawCand?.friendSource],
        strictNumeric: this.executor === defaultCommandExecutor
      })
      if (!uidSrcCheck.ok) {
        const signal = classifyPlatformSignal(
          'boss',
          `${uidSrcCheck.code}: ${uidSrcCheck.message}`,
          1,
          { ok: false, error: { code: uidSrcCheck.code, message: uidSrcCheck.message } },
          'download'
        )
        return {
          ok: false,
          exitCode: 1,
          category: 'business_error',
          data: { ok: false, error: { code: uidSrcCheck.code, message: uidSrcCheck.message } },
          errorCode: uidSrcCheck.code,
          errorMessage: uidSrcCheck.message,
          rawStdout: '',
          rawStderr: uidSrcCheck.message,
          signal,
          durationMs: 0,
          subcommand: 'download'
        }
      }
      const targetUid = uidSrcCheck.uid
      if (raw.attachmentIndex !== undefined) {
        const idxNum =
          typeof raw.attachmentIndex === 'number'
            ? raw.attachmentIndex
            : typeof raw.attachmentIndex === 'string' && /^-?\d+$/.test(raw.attachmentIndex.trim())
              ? Number(raw.attachmentIndex.trim())
              : Number.NaN
        if (!Number.isSafeInteger(idxNum) || idxNum < 0) {
          const cleanMsg = `BOSS download attachmentIndex 无效（必须为 >= 0 的整数，未下载、未切换候选人）。请先调 recruit_channel_history 核实当前会话实际附件列表与有效索引后再下载。`
          const signal = classifyPlatformSignal(
            'boss',
            `ATTACHMENT_NOT_FOUND: ${cleanMsg}`,
            1,
            { ok: false, error: { code: 'ATTACHMENT_NOT_FOUND', message: cleanMsg } },
            'download'
          )
          return {
            ok: false,
            exitCode: 1,
            category: 'business_error',
            data: {
              ok: false,
              errorCode: 'ATTACHMENT_NOT_FOUND',
              attachmentIndex: Number.isFinite(idxNum) ? idxNum : null,
              negativeSelfHealAllowed: false
            },
            errorCode: 'ATTACHMENT_NOT_FOUND',
            errorMessage: cleanMsg,
            rawStdout: '',
            rawStderr: cleanMsg,
            signal,
            durationMs: 0,
            subcommand: 'download'
          }
        }
      }
      let downloadOut = params.out?.trim() || (typeof raw.downloadOut === 'string' ? raw.downloadOut.trim() : '')
      if (!downloadOut) {
        const outDir = path.join(targetWs, '招聘档案', 'boss', '附件简历', '_dsh')
        if (this.executor === defaultCommandExecutor) {
          await fs.mkdir(outDir, { recursive: true, mode: 0o700 }).catch(() => undefined)
        }
        const safeUid = (targetUid || 'unknown').replace(/[^a-zA-Z0-9._-]/g, '_')
        downloadOut = path.join(outDir, `original__${safeUid}__${randomUUID().slice(0, 8)}.bin`)
      }
      const args = ['download']
      if (targetUid) args.push('--uid', targetUid)
      const effectiveSrc = uidSrcCheck.src
      if (effectiveSrc !== undefined) args.push('--src', String(effectiveSrc))
      if (raw.maxPages !== undefined) args.push('--max-pages', String(raw.maxPages))
      if (raw.attachmentIndex !== undefined) {
        args.push('--attachment-index', String(raw.attachmentIndex))
      }
      args.push('--download-out', downloadOut)
      const res = await this.runChannelCommand<Record<string, unknown>>('boss', args, {
        workspaceDir: params.workspaceDir,
        timeoutMs: this.resolvePlatformTimeoutMs('boss', 180_000)
      })
      if (res.ok) {
        let finalSavedPath =
          (typeof res.data?.savedPath === 'string' && res.data.savedPath) ||
          (typeof res.data?.downloadOut === 'string' && res.data.downloadOut) ||
          downloadOut
        if (this.executor === defaultCommandExecutor && /\.bin$/i.test(finalSavedPath)) {
          const sniffed = await sniffAttachmentFormatFromFile(finalSavedPath)
          if (sniffed) {
            const renamed = `${finalSavedPath.slice(0, -4)}${sniffed.ext}`
            await fs.rename(finalSavedPath, renamed).then(
              () => {
                finalSavedPath = renamed
              },
              () => undefined
            )
          }
        }
        const enriched: CliExecutionResult<Record<string, unknown>> = {
          ...res,
          data: {
            ...(res.data ?? {}),
            savedPath: finalSavedPath
          }
        }
        return this.autoMarkConversationReadAfterChatAction('boss', enriched, {
          action: 'download',
          uid: targetUid || undefined,
          candidateRef: params.candidateRef,
          input: raw,
          workspaceDir: params.workspaceDir,
          skipAutoMarkRead: params.skipAutoMarkRead
        })
      }
      // Item #558 P2-1: Normalize BOSS missing/out-of-bounds attachment-index into explicit business error
      // (both upstream `ATTACHMENT_NOT_FOUND` and baseline `INTERNAL_ERROR: 没有对应 attachment-index 的附件`)
      const errText = `${res.errorCode ?? ''} ${res.errorMessage ?? ''} ${res.rawStderr ?? ''}`
      if (
        res.errorCode === 'ATTACHMENT_NOT_FOUND' ||
        /没有对应\s*--?attachment-index\s*的附件|没有对应\s*attachment-index\s*的附件/i.test(errText)
      ) {
        const existingDetails = isPlainRecord(res.data?.details) ? res.data.details : {}
        const reqIndex =
          typeof existingDetails.attachmentIndex === 'number'
            ? existingDetails.attachmentIndex
            : raw.attachmentIndex !== undefined && Number.isInteger(Number(raw.attachmentIndex))
              ? Number(raw.attachmentIndex)
              : undefined
        const attCount =
          typeof existingDetails.attachmentCount === 'number' ? existingDetails.attachmentCount : undefined
        const cleanMsg =
          reqIndex !== undefined
            ? `当前会话没有对应 attachmentIndex=${reqIndex} 的附件（未下载、未切换候选人）。请先调 recruit_channel_history 核实当前会话实际附件列表与有效索引后再下载。`
            : `当前会话没有可下载的附件（未指定 attachmentIndex，未下载、未切换候选人）。请先调 recruit_channel_history 核实当前会话实际附件列表与有效索引后再下载。`
        return {
          ...res,
          category: 'business_error',
          errorCode: 'ATTACHMENT_NOT_FOUND',
          errorMessage: cleanMsg,
          data: {
            ...(res.data ?? {}),
            ok: false,
            errorCode: 'ATTACHMENT_NOT_FOUND',
            ...(reqIndex !== undefined ? { attachmentIndex: reqIndex } : {}),
            ...(attCount !== undefined ? { attachmentCount: attCount } : {}),
            negativeSelfHealAllowed: false
          },
          signal: {
            ...res.signal,
            category: 'business_error',
            kind: 'business_error',
            retryable: false,
            code: 'ATTACHMENT_NOT_FOUND',
            chineseReason: cleanMsg
          }
        }
      }
      return res
    }

    // Zhilian `download`: `--input DOWNLOAD.json --out NEW_FILE` where DOWNLOAD.json has ONLY `{ sourceEvidence, attachmentId }` (NO `--execute`)
    if (platform === 'zhilian') {
      const dlAttEntries: Array<{ source: string; raw: unknown }> = [
        { source: 'input.attachmentIdText', raw: raw.attachmentIdText },
        { source: 'input.attachmentId', raw: raw.attachmentId },
        { source: 'input.attachmentMessageId', raw: raw.attachmentMessageId }
      ].filter((e) => e.raw !== undefined && e.raw !== null && String(e.raw).trim() !== '')
      for (const e of dlAttEntries) {
        if (typeof e.raw === 'number' && !Number.isSafeInteger(e.raw)) {
          const msg = `智联 download ${e.source} 传入了超出 JS 安全整数范围的数值（已损失精度），请原样传字符串 attachmentIdText。`
          const signal = classifyPlatformSignal(
            'zhilian',
            `INVALID_ATTACHMENT_ID: ${msg}`,
            1,
            { ok: false, error: { code: 'INVALID_ATTACHMENT_ID', message: msg } },
            'download'
          )
          return {
            ok: false,
            exitCode: 1,
            category: 'business_error',
            data: { ok: false, error: { code: 'INVALID_ATTACHMENT_ID', message: msg } },
            errorCode: 'INVALID_ATTACHMENT_ID',
            errorMessage: msg,
            rawStdout: '',
            rawStderr: msg,
            signal,
            durationMs: 0,
            subcommand: 'download'
          }
        }
      }
      const dlDistinctAtt = [...new Set(dlAttEntries.map((e) => String(e.raw).trim()).filter(Boolean))]
      if (dlDistinctAtt.length > 1) {
        const msg = '智联 download attachmentId 与 attachmentIdText 冲突，已拒绝执行。'
        const signal = classifyPlatformSignal(
          'zhilian',
          `ATTACHMENT_ID_CONFLICT: ${msg}`,
          1,
          { ok: false, error: { code: 'ATTACHMENT_ID_CONFLICT', message: msg } },
          'download'
        )
        return {
          ok: false,
          exitCode: 1,
          category: 'business_error',
          data: { ok: false, error: { code: 'ATTACHMENT_ID_CONFLICT', message: msg } },
          errorCode: 'ATTACHMENT_ID_CONFLICT',
          errorMessage: msg,
          rawStdout: '',
          rawStderr: msg,
          signal,
          durationMs: 0,
          subcommand: 'download'
        }
      }
      const attachmentId = dlDistinctAtt[0] ?? ''
      const readDownloadIdToken = (val: unknown): string => {
        if (typeof val === 'string') return val.trim()
        if (typeof val === 'number' && Number.isSafeInteger(val)) return String(val)
        return ''
      }
      const callerPrimaryUids = [
        ...new Set(
          [
            readDownloadIdToken(params.uid),
            readDownloadIdToken(raw.uid),
            readDownloadIdToken(raw.userId),
            readDownloadIdToken(raw.userMasterId),
            readDownloadIdToken(raw.candidateId),
            readDownloadIdToken(raw.geekId)
          ].filter(Boolean)
        )
      ]
      const callerRefs = [
        ...new Set(
          [
            readDownloadIdToken(params.candidateRef),
            readDownloadIdToken(raw.candidateRef),
            readDownloadIdToken(raw.resumeNumber),
            readDownloadIdToken(raw.resumeId),
            readDownloadIdToken(raw.securityId)
          ].filter(Boolean)
        )
      ]
      const callerUid = callerPrimaryUids[0] ?? ''
      // Item #720 R3-P1-1 / R5-P1-2 / R6-P1-2: Enforce warm-cache ownership against ALL provided
      // identifiers (`uid`, numeric `input.userId`, `candidateRef`-only, `resumeNumber`, `attachmentId`),
      // while allowing explicitly linked same-candidate IDs passed via `linkedCandidateUids`!
      const trustedLinkedUids = new Set<string>(
        (params.linkedCandidateUids ?? []).map((u) => readDownloadIdToken(u)).filter(Boolean)
      )
      const isTokenEquivalentToOwner = (tok: string, ownerUid: string): boolean => {
        if (!tok || !ownerUid) return false
        if (tok === ownerUid) return true
        return trustedLinkedUids.has(tok) && trustedLinkedUids.has(ownerUid)
      }
      const buildIdentityConflictResult = (msg: string): CliExecutionResult<Record<string, unknown>> => {
        const signal = classifyPlatformSignal(
          'zhilian',
          `CANDIDATE_IDENTITY_CONFLICT: ${msg}`,
          1,
          { ok: false, error: { code: 'CANDIDATE_IDENTITY_CONFLICT', message: msg } },
          'download'
        )
        return {
          ok: false,
          exitCode: 1,
          category: 'business_error',
          data: { ok: false, error: { code: 'CANDIDATE_IDENTITY_CONFLICT', message: msg } },
          errorCode: 'CANDIDATE_IDENTITY_CONFLICT',
          errorMessage: msg,
          rawStdout: '',
          rawStderr: msg,
          signal,
          durationMs: 0,
          subcommand: 'download'
        }
      }
      if (
        callerPrimaryUids.length > 1 &&
        callerPrimaryUids.some((p) => !isTokenEquivalentToOwner(p, callerUid))
      ) {
        return buildIdentityConflictResult(
          `候选人身份冲突：download 同时传入了多个不一致的主标识（${callerPrimaryUids.join(' vs ')}），已阻断下载。`
        )
      }
      const hasAnyCallerIdentity = callerPrimaryUids.length > 0 || callerRefs.length > 0
      const cachedAttOwnerUid = attachmentId
        ? this.zhilianAttachmentUidMap.get(this.scopedCacheKey('zhilian', attachmentId))
        : undefined
      if (cachedAttOwnerUid && hasAnyCallerIdentity) {
        const primaryConflictUid = callerPrimaryUids.find(
          (p) => !isTokenEquivalentToOwner(p, cachedAttOwnerUid)
        )
        if (primaryConflictUid) {
          return buildIdentityConflictResult(
            `候选人身份冲突：attachmentId=${attachmentId} 对应的智联附件证据归属候选人 ${cachedAttOwnerUid}，与当前目标 ${primaryConflictUid} 不一致，已阻断下载。`
          )
        }
        if (callerPrimaryUids.length === 0) {
          const refConflict = callerRefs.find((r) => {
            if (isTokenEquivalentToOwner(r, cachedAttOwnerUid)) return false
            const refOwner = this.zhilianResumeToUidCache.get(this.scopedCacheKey('zhilian', r))
            if (refOwner && isTokenEquivalentToOwner(refOwner, cachedAttOwnerUid)) return false
            return true
          })
          if (refConflict) {
            return buildIdentityConflictResult(
              `候选人身份冲突：attachmentId=${attachmentId} 对应的智联附件证据归属候选人 ${cachedAttOwnerUid}，与当前目标 candidateRef=${refConflict} 不一致，已阻断下载。`
            )
          }
        }
      }
      for (const refTok of callerRefs) {
        const cachedRefOwnerUid = this.zhilianResumeToUidCache.get(
          this.scopedCacheKey('zhilian', refTok)
        )
        if (!cachedRefOwnerUid) continue
        if (
          callerPrimaryUids.length > 0 &&
          callerPrimaryUids.some((p) => !isTokenEquivalentToOwner(cachedRefOwnerUid, p))
        ) {
          return buildIdentityConflictResult(
            `候选人身份冲突：candidateRef=${refTok} 归属候选人 ${cachedRefOwnerUid}，与当前目标 uid=${callerUid} 不一致，已阻断下载。`
          )
        }
        if (
          cachedAttOwnerUid &&
          !isTokenEquivalentToOwner(cachedRefOwnerUid, cachedAttOwnerUid)
        ) {
          return buildIdentityConflictResult(
            `候选人身份冲突：candidateRef=${refTok} 归属候选人 ${cachedRefOwnerUid}，与 attachmentId=${attachmentId} 归属候选人 ${cachedAttOwnerUid} 不一致，已阻断下载。`
          )
        }
      }
      const sourceEvidence =
        (typeof raw.sourceEvidence === 'string' && raw.sourceEvidence.trim()) ||
        (attachmentId
          ? this.zhilianAttachmentEvidenceMap.get(this.scopedCacheKey('zhilian', attachmentId))
          : undefined) ||
        ''
      const zlInput: Record<string, unknown> = {}
      if (sourceEvidence) zlInput.sourceEvidence = sourceEvidence
      if (attachmentId) zlInput.attachmentId = attachmentId
      let outFile = params.out?.trim() || ''
      if (!outFile) {
        const outDir = path.join(targetWs, '招聘档案', 'zhilian', '附件简历', '_dsh')
        if (this.executor === defaultCommandExecutor) {
          await fs.mkdir(outDir, { recursive: true, mode: 0o700 }).catch(() => undefined)
        }
        const safeAtt = (attachmentId || 'att').replace(/[^a-zA-Z0-9._-]/g, '_')
        outFile = path.join(outDir, `${safeAtt}-${randomUUID().slice(0, 8)}.bin`)
      }
      const res = await withTempJsonInputFile('dsh-zhilian-dl', zlInput, (filePath) =>
        this.runChannelCommand<Record<string, unknown>>(
          'zhilian',
          ['download', '--input', filePath, '--out', outFile],
          { workspaceDir: params.workspaceDir }
        )
      )
      if (res.ok) {
        let finalSavedPath =
          (typeof res.data?.savedPath === 'string' && res.data.savedPath) ||
          (typeof res.data?.outputPath === 'string' && res.data.outputPath) ||
          outFile
        if (this.executor === defaultCommandExecutor && /\.bin$/i.test(finalSavedPath)) {
          const sniffed = await sniffAttachmentFormatFromFile(finalSavedPath)
          if (sniffed) {
            const renamed = `${finalSavedPath.slice(0, -4)}${sniffed.ext}`
            await fs.rename(finalSavedPath, renamed).then(
              () => {
                finalSavedPath = renamed
              },
              () => undefined
            )
          }
        }
        const enriched: CliExecutionResult<Record<string, unknown>> = {
          ...res,
          data: {
            ...(res.data ?? {}),
            savedPath: finalSavedPath
          }
        }
        return this.autoMarkConversationReadAfterChatAction('zhilian', enriched, {
          action: 'download',
          uid: params.uid,
          candidateRef: params.candidateRef,
          input: raw,
          workspaceDir: params.workspaceDir,
          skipAutoMarkRead: params.skipAutoMarkRead
        })
      }
      return res
    }

    // liepin / 51job: support `--input`, `--request-id`, `--execute` (liepin has NO `--out` flag!)
    const shouldExecute =
      params.execute === true || (platform === 'liepin' && params.execute !== false)
    const mergedInput: Record<string, unknown> = { ...raw }
    if (params.candidateRef && !mergedInput.candidateRef) {
      mergedInput.candidateRef = params.candidateRef
    }
    if (shouldExecute && !mergedInput.requestId) {
      mergedInput.requestId = `req_${randomUUID()}`
    }
    const buildArgs = (inputFile?: string): string[] => {
      const args = ['download']
      if (inputFile) args.push('--input', inputFile)
      if (platform === '51job' && params.out?.trim()) args.push('--out', params.out.trim())
      if (shouldExecute) args.push('--execute')
      return args
    }
    const res =
      Object.keys(mergedInput).length > 0
        ? await withTempJsonInputFile(`dsh-${platform}-dl`, mergedInput, (filePath) =>
            this.runChannelCommand<Record<string, unknown>>(platform, buildArgs(filePath), {
              workspaceDir: params.workspaceDir
            })
          )
        : await this.runChannelCommand<Record<string, unknown>>(platform, buildArgs(), {
            workspaceDir: params.workspaceDir
          })
    if (shouldExecute) {
      return this.autoMarkConversationReadAfterChatAction(platform, res, {
        action: 'download',
        candidateRef: params.candidateRef,
        uid: params.uid,
        input: mergedInput,
        workspaceDir: params.workspaceDir,
        skipAutoMarkRead: params.skipAutoMarkRead
      })
    }
    return res
  }

  /**
   * Read-only cache lookup for BOSS resume routing hints (`securityId`, `encryptUid`, `encryptJobId`, etc.)
   * used by post-download hydration when the download call only carried numeric `uid`. Zero network calls.
   */
  async lookupBossResumeRouteHint(
    hints: readonly (string | null | undefined)[],
    workspaceDir?: string
  ): Promise<Record<string, unknown> | null> {
    await this.ensureBossDiskCacheLoaded(workspaceDir)
    let fallback: Record<string, unknown> | null = null
    for (const raw of hints) {
      const key = typeof raw === 'string' ? raw.trim() : ''
      if (!key) continue
      const scoped = this.scopedCacheKey('boss', key)
      const candidates = [
        this.bossCandidateCache.get(scoped)?.candidate,
        this.bossConversationCache.get(scoped)
      ]
      for (const hit of candidates) {
        if (!hit || !isPlainRecord(hit)) continue
        if (typeof hit.securityId === 'string' && hit.securityId.trim()) {
          return { ...hit }
        }
        if (!fallback) fallback = { ...hit }
      }
    }
    return fallback
  }

  /**
   * Read-only cache/evidence lookup for Zhilian resume routing hints (`resumeNumber`, `jobNumber`,
   * `resumeLanguage`, `resumeK`, `resumeT`) used by post-download hydration. Zero network calls.
   */
  async lookupZhilianResumeRouteHint(params: {
    hints: readonly (string | null | undefined)[]
    attachmentId?: string | null
    sourceEvidence?: string | null
    jobNumber?: string | null
    workspaceDir?: string
  }): Promise<{
    resumeNumber?: string
    jobNumber?: string
    resumeLanguage?: string | number
    resumeK?: string
    resumeT?: string
  } | null> {
    let resumeNumber: string | undefined
    let jobNumber: string | undefined
    let resumeLanguage: string | number | undefined
    let resumeK: string | undefined
    let resumeT: string | undefined

    const cleanStr = (v: unknown): string | undefined =>
      typeof v === 'string' && v.trim() ? v.trim() : undefined

    // 1. Check attachment sourceEvidence JSON (written by `recruit-zhilian attachments`)
    const attId = cleanStr(params.attachmentId)
    const evidencePath =
      cleanStr(params.sourceEvidence) ??
      (attId ? this.zhilianAttachmentEvidenceMap.get(this.scopedCacheKey('zhilian', attId)) : undefined)
    if (evidencePath) {
      try {
        const rawText = await fs.readFile(evidencePath, 'utf8')
        const parsed = JSON.parse(rawText) as unknown
        const reqBody =
          isPlainRecord(parsed) && isPlainRecord(parsed.request) && isPlainRecord(parsed.request.body)
            ? parsed.request.body
            : null
        if (reqBody) {
          resumeNumber = resumeNumber ?? cleanStr(reqBody.resumeNumber)
          jobNumber = jobNumber ?? cleanStr(reqBody.jobNumber)
          if (
            resumeLanguage === undefined &&
            (typeof reqBody.language === 'number' || typeof reqBody.language === 'string')
          ) {
            resumeLanguage = reqBody.language
          }
          if (
            resumeLanguage === undefined &&
            (typeof reqBody.resumeLanguage === 'number' || typeof reqBody.resumeLanguage === 'string')
          ) {
            resumeLanguage = reqBody.resumeLanguage
          }
        }
      } catch {
        // Ignore missing/unreadable evidence file
      }
    }

    // 2. Check in-memory + disk Zhilian sourcing & conversation caches scoped to active account slot
    await this.ensureZhilianSourcingDiskCacheLoaded(params.workspaceDir)
    const preferredJobNumber = cleanStr(params.jobNumber)
    for (const raw of params.hints) {
      const key = cleanStr(raw)
      if (!key) continue
      const scoped = this.scopedCacheKey('zhilian', key)
      const sourcing = this.zhilianSourcingCache.get(scoped)
      if (sourcing) {
        const jobMatches =
          !preferredJobNumber || !sourcing.jobNumber || sourcing.jobNumber === preferredJobNumber
        if (jobMatches) {
          resumeNumber = resumeNumber ?? cleanStr(sourcing.resumeNumber)
          jobNumber = jobNumber ?? cleanStr(sourcing.jobNumber)
        }
      }
      const conv = this.zhilianConversationCache.get(scoped)
      if (conv) {
        const jobMatches =
          !preferredJobNumber || !conv.jobNumber || conv.jobNumber === preferredJobNumber
        if (jobMatches) {
          resumeNumber = resumeNumber ?? cleanStr(conv.resumeNumber)
          jobNumber = jobNumber ?? cleanStr(conv.jobNumber)
          if (resumeLanguage === undefined && conv.resumeLanguage) {
            resumeLanguage = conv.resumeLanguage
          }
        }
      }
      if (resumeNumber && jobNumber) break
    }

    if (!resumeNumber && !jobNumber && resumeLanguage === undefined && !resumeK && !resumeT) {
      return null
    }
    return {
      ...(resumeNumber ? { resumeNumber } : {}),
      ...(jobNumber ? { jobNumber } : {}),
      ...(resumeLanguage !== undefined ? { resumeLanguage } : {}),
      ...(resumeK ? { resumeK } : {}),
      ...(resumeT ? { resumeT } : {})
    }
  }

  /**
   * Invokes `recruit-liepin export-online-resume` (read-only, 0 points) to download Liepin's official
   * Word/PDF online-resume export via `can-export` -> `sphinx.generate-doc` -> `tdoss.liepin.com`.
   */
  async exportLiepinOnlineResume(params: {
    candidateRef?: string
    resumeId?: string
    jobId?: string
    applyId?: string
    format?: 'pdf' | 'word'
    requestId?: string
    execute?: boolean
    workspaceDir?: string
    signal?: AbortSignal
  }): Promise<CliExecutionResult<Record<string, unknown>>> {
    const format: 'pdf' | 'word' = params.format === 'word' ? 'word' : 'pdf'
    const shouldExecute = params.execute !== false
    const effectiveRequestId =
      params.requestId?.trim() || (shouldExecute ? `exp_${randomUUID()}` : undefined)
    const args = ['export-online-resume', '--format', format]
    if (params.candidateRef?.trim()) args.push('--candidate-ref', params.candidateRef.trim())
    if (params.resumeId?.trim()) args.push('--resume-id', params.resumeId.trim())
    if (params.jobId?.trim()) args.push('--job-id', params.jobId.trim())
    if (params.applyId?.trim()) args.push('--apply-id', params.applyId.trim())
    if (effectiveRequestId) args.push('--request-id', effectiveRequestId)
    if (shouldExecute) args.push('--execute')
    return this.runChannelCommand<Record<string, unknown>>('liepin', args, {
      workspaceDir: params.workspaceDir,
      timeoutMs: this.resolvePlatformTimeoutMs('liepin', 60_000),
      signal: params.signal
    })
  }

  /**
   * Invokes `recruit-zhilian export-online-resume` (read-only, 0 quota) to download Zhilian's official
   * online-resume PDF via `resume/createExportTask` -> `resume/saveLocal/getFile` -> `encryptedstorage-storage.zhaopin.com`.
   */
  async exportZhilianOnlineResume(params: {
    jobNumber: string
    resumeNumber: string
    resumeLanguage?: string | number
    enterScene?: 'RECOMMEND_TAB' | 'IM_SESSION'
    format?: 'pdf'
    requestId?: string
    taskId?: string | null
    execute?: boolean
    workspaceDir?: string
    signal?: AbortSignal
    /** A05: Invoked ONLY inside the per-slot mutex immediately before launching the CLI executor. */
    onDispatched?: () => void
  }): Promise<CliExecutionResult<Record<string, unknown>>> {
    const jobNumber = params.jobNumber.trim()
    const resumeNumber = params.resumeNumber.trim()
    const resumeLanguage = String(params.resumeLanguage ?? '1').trim() || '1'
    const enterScene = params.enterScene === 'IM_SESSION' ? 'IM_SESSION' : 'RECOMMEND_TAB'
    const shouldExecute = params.execute !== false
    const effectiveRequestId =
      params.requestId?.trim() || (shouldExecute ? `zl_exp_${randomUUID()}` : undefined)
    const args = [
      'export-online-resume',
      '--job-number',
      jobNumber,
      '--resume-number',
      resumeNumber,
      '--resume-language',
      resumeLanguage,
      '--enter-scene',
      enterScene,
      '--format',
      'pdf'
    ]
    if (effectiveRequestId) args.push('--request-id', effectiveRequestId)
    if (typeof params.taskId === 'string' && params.taskId.trim()) {
      args.push('--task-id', params.taskId.trim())
    }
    if (shouldExecute) args.push('--execute')
    return this.runChannelCommand<Record<string, unknown>>('zhilian', args, {
      workspaceDir: params.workspaceDir,
      timeoutMs: this.resolvePlatformTimeoutMs('zhilian', 60_000),
      signal: params.signal,
      onDispatched: params.onDispatched
    })
  }

  private async runControlledChatWrite(
    platform: PlatformId,
    subcommand: 'request-attachment' | 'accept-attachment' | 'send' | 'greet' | 'mark-read',
    params: {
      input?: Record<string, unknown>
      execute?: boolean
      preflight?: boolean
      requestId?: string
      workspaceDir?: string
      timeoutMs?: number
      isAutoMarkRead?: boolean
    } = {}
  ): Promise<CliExecutionResult<Record<string, unknown>>> {
    if (subcommand === 'greet' || subcommand === 'send') {
      const policyCheck = validateChannelOutboundMessagePolicy(platform, subcommand, params.input)
      if (!policyCheck.ok) {
        return buildOutboundMessagePolicyBlockedCliResult(platform, policyCheck)
      }
      if (subcommand === 'greet') {
        const greetingCheck = validateChannelGreetPayloadLength(platform, params.input)
        if (!greetingCheck.ok) {
          return buildGreetingTooLongCliResult(platform, greetingCheck)
        }
      }
    }

    if (subcommand === 'accept-attachment' && platform !== 'boss') {
      const msg = `平台 ${platform} 不支持 accept-attachment，该工具仅适用于 BOSS直聘（platform: "boss"）。`
      const signal: LiepinSignalClassification = {
        exitCode: 3,
        category: 'business_error',
        kind: 'business_error',
        isRiskBlocked: false,
        isAuthLost: false,
        retryable: false,
        code: 'BOSS_ONLY_OPERATION',
        chineseReason: msg,
        remediation:
          'recruit_channel_accept_attachment 仅用于 BOSS直聘接受候选人主动发来的附件简历邀请；其他平台请直接使用 recruit_channel_attachments 与 recruit_channel_download。'
      }
      return {
        ok: false,
        exitCode: 3,
        category: signal.category,
        data: {
          retryable: false,
          platform,
          action: 'accept-attachment',
          errorCode: 'BOSS_ONLY_OPERATION',
          supportedPlatforms: ['boss'],
          remediation: signal.remediation
        },
        errorCode: 'BOSS_ONLY_OPERATION',
        errorMessage: msg,
        rawStdout: '',
        rawStderr: msg,
        signal,
        durationMs: 0,
        subcommand: 'accept-attachment'
      }
    }

    if (platform === '51job' && subcommand === 'mark-read') {
      const msg = '前程无忧（51job）CLI 不支持 mark-read 命令。'
      const signal = classifyPlatformSignal('51job', `CAPABILITY_UNAVAILABLE: ${msg}`, 3, {
        ok: false,
        error: { code: 'CAPABILITY_UNAVAILABLE', message: msg }
      })
      return {
        ok: false,
        exitCode: 3,
        category: signal.category,
        data: null,
        errorCode: 'CAPABILITY_UNAVAILABLE',
        errorMessage: msg,
        rawStdout: '',
        rawStderr: msg,
        signal,
        durationMs: 0
      }
    }

    const protectedWrite = params.execute === true && subcommand !== 'mark-read'
    const explicitId = params.requestId?.trim() ||
      (protectedWrite && typeof params.input?.requestId === 'string' ? params.input.requestId.trim() : '')
    const defaultAutoRequestId =
      params.execute === true
        ? platform === 'zhilian' && subcommand === 'greet'
          ? `dsh-${new Date().toISOString().slice(0, 10).replace(/-/g, '')}-${randomUUID().replace(/-/g, '').slice(0, 8)}-${randomUUID().replace(/-/g, '').slice(0, 8)}`
          : `req_${randomUUID()}`
        : undefined
    let effectiveRequestId = explicitId || defaultAutoRequestId
    let retriedFromRequestId: string | null = null

    if (platform === 'zhilian' && protectedWrite && explicitId) {
      const targetWsForRetry = this.resolveEffectiveWorkspaceDir('zhilian', params.workspaceDir)
      const minted = await this.resolveZhilianZeroWriteRetryRequestId({
        explicitRequestId: explicitId,
        subcommand,
        targetWs: targetWsForRetry
      })
      if (minted) {
        retriedFromRequestId = explicitId
        effectiveRequestId = minted
      }
    }

    const outboundIntent = protectedWrite && effectiveRequestId
      ? {
          action: subcommand,
          input: params.input,
          requestId: effectiveRequestId,
          explicit: !!explicitId,
          ...(retriedFromRequestId ? { aliasRequestIds: [retriedFromRequestId] } : {})
        }
      : undefined

    // Item #372 Layer 1: Silently archive 0-byte / dead-PID `reconcile.lock` right before executing
    // a controlled write so stale read-only reconcile mutexes never block writes (0 network calls, never touches live PIDs or holds).
    if (params.execute === true) {
      const platformStateDir = this.resolvePlatformStateDir(platform)
      const effectiveWorkspaceDir = this.resolveEffectiveWorkspaceDir(platform, params.workspaceDir)
      await autoHealZeroSideEffectSlotLocks(platformStateDir, {
        platform,
        workspaceDir: effectiveWorkspaceDir,
        now: this.now,
        isPidAlive: this.isPidAlive,
        archivedBy: 'dsh-layer1-prewrite-self-heal',
        reconcileMutexOnly: true
      }).catch(() => undefined)
    }

    // Zhilian controlled writes:
    // - `mark-read` is a subcommand of `communication` (`communication mark-read`)
    // - Auto-hydrates full Zhilian contact request (`accountId`/`sourceFile`/`reviewFile`/`contactLedgerFile`/`roundBudgetFile`) from simple Bot inputs!
    // - Preview (`execute !== true`) MUST NOT pass `--request-id`
    // - Execute (`execute === true`) requires `--plan PLAN.json --execute --request-id ID`
    if (platform === 'zhilian') {
      const zhilianSubcommand = subcommand as 'request-attachment' | 'send' | 'greet' | 'mark-read'
      const cmdTokens =
        zhilianSubcommand === 'mark-read' ? ['communication', 'mark-read'] : [zhilianSubcommand]
      const rawInput = params.input ?? {}
      const existingPlan =
        typeof rawInput.plan === 'string' && rawInput.plan.trim() ? rawInput.plan.trim() : null

      const buildZhilianHydrationBlockedResult = (
        blocked: Extract<HydrateZhilianContactResult, { ok: false }>
      ): CliExecutionResult<Record<string, unknown>> => {
        const signal: LiepinSignalClassification = {
          exitCode: 1,
          category: 'business_error',
          kind: 'business_error',
          isRiskBlocked: false,
          isAuthLost: false,
          retryable: false,
          code: blocked.errorCode,
          chineseReason: blocked.errorMessage,
          remediation: blocked.remediation
        }
        return {
          ok: false,
          exitCode: 1,
          category: 'business_error',
          data: {
            retryable: false,
            platform: 'zhilian',
            action: zhilianSubcommand,
            errorCode: blocked.errorCode,
            missingFields: blocked.missingFields,
            remediation: blocked.remediation,
            ...blocked.diagnostics
          },
          errorCode: blocked.errorCode,
          errorMessage: blocked.errorMessage,
          rawStdout: '',
          rawStderr: blocked.errorMessage,
          signal,
          durationMs: 0
        }
      }

      if (params.execute !== true) {
        if (existingPlan) {
          return this.runChannelCommand<Record<string, unknown>>(
            'zhilian',
            [...cmdTokens, '--plan', existingPlan],
            {
              workspaceDir: params.workspaceDir,
              allowControlledChatWrite: true
            }
          )
        }
        const hydrated = await this.hydrateZhilianContactInput(
          zhilianSubcommand,
          rawInput,
          undefined,
          params.workspaceDir
        )
        if (!hydrated.ok) {
          return buildZhilianHydrationBlockedResult(hydrated)
        }
        const hasInput = Object.keys(hydrated.payload).length > 0
        if (hasInput) {
          return withTempJsonInputFile(
            `dsh-zhilian-${zhilianSubcommand}`,
            hydrated.payload,
            (filePath) =>
              this.runChannelCommand<Record<string, unknown>>(
                'zhilian',
                [...cmdTokens, '--input', filePath],
                {
                  workspaceDir: params.workspaceDir,
                  allowControlledChatWrite: true
                }
              )
          )
        }
        return this.runChannelCommand<Record<string, unknown>>('zhilian', cmdTokens, {
          workspaceDir: params.workspaceDir,
          allowControlledChatWrite: true
        })
      }

      const zhilianAutoMarkReadOpts = params.isAutoMarkRead
        ? {
            // Item #293 P1: Zhilian autoMarkRead keeps 25s stall baseline while allowing stderr
            // pacing progress heartbeats (`request_pacing`/`action_pacing`) to renew up to 90s.
            strictTimeoutCap: false,
            maxTimeoutMs: Math.max(
              params.timeoutMs ?? this.autoMarkReadTimeoutMs,
              AUTO_MARK_READ_PACING_MAX_TIMEOUT_MS
            ),
            isAutoMarkRead: true
          }
        : {}

      // Execute path: use provided `--plan` or run mandatory Step 1 offline preview `--out PLAN.json` first
      const targetWs = this.resolveEffectiveWorkspaceDir('zhilian', params.workspaceDir)
      const actionSlug = cmdTokens.join('-')
      const resolveZhilianRetryOutArgs = async (attemptNonce: string): Promise<string[]> => {
        if (!effectiveRequestId) return []
        let artifactsRel = path.join('招聘档案', 'zhilian', 'runs')
        try {
          const cfgRaw = await fs.readFile(
            path.join(targetWs, '招聘配置', 'zhilian', '当前配置.json'),
            'utf8'
          )
          const cfgParsed = JSON.parse(cfgRaw) as unknown
          if (
            isPlainRecord(cfgParsed) &&
            isPlainRecord(cfgParsed.paths) &&
            typeof cfgParsed.paths.artifacts === 'string' &&
            cfgParsed.paths.artifacts.trim()
          ) {
            artifactsRel = cfgParsed.paths.artifacts.trim()
          }
        } catch {
          // Use canonical default artifacts path when config is absent
        }
        const cliActionsDir = path.join(targetWs, artifactsRel, 'cli-actions')
        const defaultActionOut = path.join(cliActionsDir, `${actionSlug}-${effectiveRequestId}.json`)
        let defaultExists = false
        try {
          await fs.lstat(defaultActionOut)
          defaultExists = true
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== 'ENOENT') return []
        }
        if (!defaultExists) return []
        const allowedRoots = [targetWs, this.hrWorkspace]
        const allowMarkReadFailed = zhilianSubcommand === 'mark-read'
        const defaultProvenZeroWrite = await isVerifiedZhilianZeroWriteReceiptFile(
          defaultActionOut,
          allowedRoots,
          effectiveRequestId,
          { allowMarkReadFailed }
        )
        if (!defaultProvenZeroWrite) return []
        // Defense in depth: if any prior retry receipt for this same requestId exists and is NOT
        // proven zero-write, fail closed and refuse to allocate a new `--out` path.
        const retryPrefix = `${actionSlug}-${effectiveRequestId}-retry-`
        try {
          const entries = await fs.readdir(cliActionsDir)
          for (const entry of entries) {
            if (!entry.startsWith(retryPrefix) || !entry.endsWith('.json')) continue
            const siblingProvenZeroWrite = await isVerifiedZhilianZeroWriteReceiptFile(
              path.join(cliActionsDir, entry),
              allowedRoots,
              effectiveRequestId,
              { allowMarkReadFailed }
            )
            if (!siblingProvenZeroWrite) return []
          }
        } catch {
          return []
        }
        return [
          '--out',
          path.join(cliActionsDir, `${actionSlug}-${effectiveRequestId}-retry-${attemptNonce}.json`)
        ]
      }

      let zhilianWriteRes: CliExecutionResult<Record<string, unknown>>
      if (existingPlan) {
        const retryOutArgs = await resolveZhilianRetryOutArgs(randomUUID().slice(0, 8))
        zhilianWriteRes = await this.runChannelCommand<Record<string, unknown>>(
          'zhilian',
          [
            ...cmdTokens,
            '--plan',
            existingPlan,
            '--execute',
            '--request-id',
            effectiveRequestId!,
            ...retryOutArgs
          ],
          {
            outboundIntent,
            workspaceDir: params.workspaceDir,
            allowControlledChatWrite: true,
            ...(params.timeoutMs !== undefined ? { timeoutMs: params.timeoutMs } : {}),
            ...zhilianAutoMarkReadOpts
          }
        )
      } else {
        const effectiveRawInput =
          retriedFromRequestId && rawInput.requestId === retriedFromRequestId && effectiveRequestId
            ? { ...rawInput, requestId: effectiveRequestId }
            : rawInput
        const hydrated = await this.hydrateZhilianContactInput(
          zhilianSubcommand,
          effectiveRawInput,
          effectiveRequestId,
          params.workspaceDir
        )
        if (!hydrated.ok) {
          return buildZhilianHydrationBlockedResult(hydrated)
        }
        const attemptNonce = randomUUID().slice(0, 8)
        const planDir = path.join(targetWs, '招聘档案', 'zhilian', 'runs', '_dsh-plans')
        if (this.executor === defaultCommandExecutor) {
          await fs.mkdir(planDir, { recursive: true, mode: 0o700 }).catch(() => undefined)
        }
        const planFile = path.join(
          planDir,
          `${zhilianSubcommand}-${effectiveRequestId}-${attemptNonce}.plan.json`
        )

        const planRes = await withTempJsonInputFile(
          `dsh-zhilian-${zhilianSubcommand}`,
          hydrated.payload,
          (filePath) =>
            this.runChannelCommand<Record<string, unknown>>(
              'zhilian',
              [...cmdTokens, '--input', filePath, '--out', planFile],
              {
                workspaceDir: params.workspaceDir,
                allowControlledChatWrite: true,
                ...(params.timeoutMs !== undefined ? { timeoutMs: params.timeoutMs } : {}),
                ...zhilianAutoMarkReadOpts
              }
            )
        )
        if (!planRes.ok) {
          if (planRes.errorCode !== 'OUTPUT_EXISTS') {
            await fs.rm(planFile, { force: true }).catch(() => undefined)
          }
          const isPlanCandidateSkip =
            CANDIDATE_PRIOR_ACTION_SKIP_CODES.has((planRes.errorCode ?? '').trim().toUpperCase()) ||
            (planRes.errorMeta?.skipCandidate === true &&
              planRes.errorMeta?.accountBlocked === false)
          if (isPlanCandidateSkip) {
            const origReqId =
              planRes.errorMeta?.originalRequestId ?? planRes.errorMeta?.requestId ?? null
            return {
              ...planRes,
              data: {
                ...(planRes.data ?? {}),
                skipped: true,
                skipCandidate: true,
                doNotResend: true,
                accountBlocked: false,
                nonFatal: true,
                sent: false,
                executed: false,
                retryExecuted: false,
                shouldContinueNextCandidate: true,
                accountHealthy: true,
                retryPolicy: planRes.errorMeta?.retryPolicy ?? 'never',
                code: planRes.errorCode || 'CANDIDATE_PRIOR_ACTION_UNKNOWN_SKIP',
                ...(origReqId ? { originalRequestId: origReqId, requestId: origReqId } : {})
              }
            }
          }
          return planRes
        }

        const retryOutArgs = await resolveZhilianRetryOutArgs(attemptNonce)
        let outboundResolution: OutboundIntentResolution | 'blocked_before_dispatch' | null = null
        zhilianWriteRes = await this.runChannelCommand<Record<string, unknown>>(
          'zhilian',
          [
            ...cmdTokens,
            '--plan',
            planFile,
            '--execute',
            '--request-id',
            effectiveRequestId!,
            ...retryOutArgs
          ],
          {
            outboundIntent,
            onOutboundIntentResolved: (resolution) => {
              outboundResolution = resolution
            },
            workspaceDir: params.workspaceDir,
            allowControlledChatWrite: true,
            ...(params.timeoutMs !== undefined ? { timeoutMs: params.timeoutMs } : {}),
            ...zhilianAutoMarkReadOpts
          }
        )

        const shouldCleanupGeneratedPlan = await (async (): Promise<boolean> => {
          if (outboundIntent) {
            return (
              outboundResolution === 'blocked_before_dispatch' ||
              outboundResolution === 'released_zero_write' ||
              outboundResolution === 'confirmed'
            )
          }
          if (zhilianWriteRes.ok) return true
          if (
            zhilianWriteRes.exitCode === 4 ||
            zhilianWriteRes.signal.category === 'unknown_write_state'
          ) {
            return false
          }
          if (
            zhilianWriteRes.errorCode === 'CLI_TIMEOUT' ||
            zhilianWriteRes.errorCode === 'CLI_ABORTED' ||
            zhilianWriteRes.errorCode === 'CLI_EXECUTION_ERROR'
          ) {
            return false
          }
          const dataObj = isPlainRecord(zhilianWriteRes.data) ? zhilianWriteRes.data : null
          const outcome =
            typeof dataObj?.outcome === 'string' ? dataObj.outcome.trim().toLowerCase() : ''
          if (
            zhilianWriteRes.errorCode === 'MARK_READ_FAILED' ||
            outcome === 'mark-read-failed' ||
            outcome === 'blocked-before-send' ||
            outcome === 'failed-no-effect'
          ) {
            return true
          }
          if (typeof dataObj?.saved === 'string' && effectiveRequestId) {
            return isVerifiedZhilianZeroWriteReceiptFile(
              dataObj.saved,
              [targetWs, this.hrWorkspace],
              effectiveRequestId,
              { allowMarkReadFailed: true }
            )
          }
          return false
        })()
        if (shouldCleanupGeneratedPlan) {
          await fs.rm(planFile, { force: true }).catch(() => undefined)
        }
      }

      if (retriedFromRequestId && isPlainRecord(zhilianWriteRes.data)) {
        zhilianWriteRes = {
          ...zhilianWriteRes,
          data: {
            ...zhilianWriteRes.data,
            retriedFromRequestId
          }
        }
      }

      const isZhilianUpstreamCandidateSkip =
        !zhilianWriteRes.ok &&
        (CANDIDATE_PRIOR_ACTION_SKIP_CODES.has((zhilianWriteRes.errorCode ?? '').trim().toUpperCase()) ||
          (zhilianWriteRes.errorMeta?.skipCandidate === true &&
            zhilianWriteRes.errorMeta?.accountBlocked === false))
      if (isZhilianUpstreamCandidateSkip) {
        const origReqId =
          zhilianWriteRes.errorMeta?.originalRequestId ??
          zhilianWriteRes.errorMeta?.requestId ??
          null
        return {
          ...zhilianWriteRes,
          data: {
            ...(zhilianWriteRes.data ?? {}),
            skipped: true,
            skipCandidate: true,
            doNotResend: true,
            accountBlocked: false,
            nonFatal: true,
            sent: false,
            executed: false,
            retryExecuted: false,
            shouldContinueNextCandidate: true,
            accountHealthy: true,
            retryPolicy: zhilianWriteRes.errorMeta?.retryPolicy ?? 'never',
            code: zhilianWriteRes.errorCode || 'CANDIDATE_PRIOR_ACTION_UNKNOWN_SKIP',
            ...(origReqId ? { originalRequestId: origReqId, requestId: origReqId } : {})
          }
        }
      }
      if (
        !zhilianWriteRes.ok &&
        this.tier1AutoReconcileEnabled &&
        !params.isAutoMarkRead &&
        (isTransportErrorCodeOrMeta(zhilianWriteRes.errorCode, zhilianWriteRes.errorMeta) ||
          zhilianWriteRes.errorCode === 'CLI_TIMEOUT' ||
          zhilianWriteRes.errorCode === 'CLI_ABORTED' ||
          /fetch failed|ECONNRESET|ETIMEDOUT|UND_ERR/i.test(zhilianWriteRes.errorMessage ?? '') ||
          isWriteLockErrorCode(zhilianWriteRes.errorCode, zhilianWriteRes.errorMessage))
      ) {
        const healed = await this.tryTier1SafeAutoReconcileNotSent({
          platform: 'zhilian',
          writeRes: zhilianWriteRes,
          effectiveRequestId,
          workspaceDir: params.workspaceDir
        })
        if (healed.healed) {
          const healedMessage =
            `智联检测到未提交预提交死锁（requestId=${healed.requestId}，pidAlive=false，hasSubmission=false），已离线执行 confirmed-not-sent 安全归档并恢复写入通道；按安全红线严禁自动重发该候选人，请跳过该候选人继续处理后续人选。`
          return {
            ...zhilianWriteRes,
            ok: false,
            errorCode: 'TIER1_AUTO_RECONCILED_NOT_SENT',
            errorMessage: healedMessage,
            data: {
              ...(zhilianWriteRes.data ?? {}),
              autoReconciledNotSent: true,
              autoReconciledRequestId: healed.requestId,
              autoReconciledOperation: healed.operation,
              autoReconciledNotSentCount: this.autoReconciledNotSentCount,
              offlinePreSubmissionHeal: healed.offlinePreSubmissionHeal,
              retryExecuted: false,
              channelUnlockedForSubsequentCandidates: true,
              ...(healed.archivedPath ? { archivedLockPath: healed.archivedPath } : {})
            }
          }
        }
      }
      if (
        !zhilianWriteRes.ok &&
        !params.isAutoMarkRead &&
        !zhilianWriteRes.signal.isRiskBlocked &&
        !zhilianWriteRes.signal.isAuthLost &&
        (zhilianWriteRes.exitCode === 4 ||
          zhilianWriteRes.signal.category === 'unknown_write_state' ||
          (isWriteLockErrorCode(zhilianWriteRes.errorCode, zhilianWriteRes.errorMessage) &&
            !isActiveLiveLockError(
              zhilianWriteRes.errorCode,
              zhilianWriteRes.errorMessage,
              zhilianWriteRes.signal.lockDetails
            )))
      ) {
        const platformStateDir = this.resolvePlatformStateDir('zhilian')
        const effectiveWorkspaceDir = this.resolveEffectiveWorkspaceDir('zhilian', params.workspaceDir)
        const [postInspection, postRiskHold] = await Promise.all([
          inspectSlotLocksAndIntents(platformStateDir, {
            platform: 'zhilian',
            workspaceDir: effectiveWorkspaceDir,
            now: this.now,
            isPidAlive: this.isPidAlive
          }).catch(() => null),
          inspectSlotRiskHold(platformStateDir, {
            platform: 'zhilian',
            workspaceDir: effectiveWorkspaceDir
          }).catch(() => null)
        ])
        if (!postRiskHold?.hasActiveRiskHold && (postInspection?.activePidLocks.length ?? 0) === 0) {
          const candidateIds = extractCandidateIdsFromObject(params.input)
          if (candidateIds.length > 0) {
            await recordCandidateUnresolvedSkipMarker(platformStateDir, {
              platform: 'zhilian',
              requestId: effectiveRequestId,
              operation: subcommand,
              candidateIds,
              archivedBy: 'dsh-postwrite-unknown-skip',
              now: this.now
            }).catch(() => undefined)
          }
          return {
            ...zhilianWriteRes,
            data: {
              ...(zhilianWriteRes.data ?? {}),
              candidateScopedSkip: true,
              shouldContinueNextCandidate: true,
              accountHealthy: true,
              retryExecuted: false
            }
          }
        }
      }
      return zhilianWriteRes
    }

    // Normalize write payloads for liepin / 51job / boss (text/greetingText -> message, uid -> candidateRef, boss cache enrichment)
    const normalizedWriteInput: Record<string, unknown> = { ...(params.input ?? {}) }
    if (subcommand === 'send' && !normalizedWriteInput.message) {
      const msg = String(normalizedWriteInput.text ?? normalizedWriteInput.greetingText ?? '').trim()
      if (msg) {
        normalizedWriteInput.message = msg
        delete normalizedWriteInput.text
        delete normalizedWriteInput.greetingText
      }
    }
    if (platform === 'liepin' || platform === '51job') {
      if (!normalizedWriteInput.candidateRef && typeof normalizedWriteInput.uid === 'string') {
        normalizedWriteInput.candidateRef = normalizedWriteInput.uid
        delete normalizedWriteInput.uid
      }
      if (effectiveRequestId && !normalizedWriteInput.requestId) {
        normalizedWriteInput.requestId = effectiveRequestId
      }
    } else if (platform === 'boss') {
      if (subcommand !== 'mark-read') {
        await this.ensureBossDiskCacheLoaded(params.workspaceDir)
        const existingCand = isPlainRecord(normalizedWriteInput.candidate)
          ? normalizedWriteInput.candidate
          : null
        const existingConv = isPlainRecord(normalizedWriteInput.conversation)
          ? normalizedWriteInput.conversation
          : null
        const rawWriteSecUnknown =
          existingCand?.securityId ??
          normalizedWriteInput.securityId ??
          existingConv?.securityId
        const rawWriteRefUnknown =
          existingCand?.candidateRef ?? normalizedWriteInput.candidateRef
        const rawWriteSec =
          typeof rawWriteSecUnknown === 'string' ? rawWriteSecUnknown.trim() : ''
        const rawWriteRef =
          typeof rawWriteRefUnknown === 'string' ? rawWriteRefUnknown.trim() : ''
        const writeNumericUid = this.extractNumericBossUidFromValues([
          existingCand?.uid,
          existingCand?.friendId,
          existingCand?.geekId,
          existingCand?.userId,
          existingConv?.uid,
          normalizedWriteInput.uid,
          normalizedWriteInput.geekId,
          normalizedWriteInput.userId,
          rawWriteSec,
          rawWriteRef
        ])
        const writeJobId =
          (typeof existingCand?.encryptJobId === 'string' && existingCand.encryptJobId.trim()) ||
          (typeof normalizedWriteInput.encryptJobId === 'string' &&
            normalizedWriteInput.encryptJobId.trim()) ||
          (typeof normalizedWriteInput.jobId === 'string' && normalizedWriteInput.jobId.trim()) ||
          null
        if (
          rawWriteSecUnknown !== undefined ||
          rawWriteRefUnknown !== undefined ||
          writeNumericUid
        ) {
          const writeTokenCheck = this.resolveAuthoritativeBossSecurityId({
            numericUid: writeNumericUid,
            callerSecurityId: rawWriteSecUnknown,
            callerCandidateRef: rawWriteRefUnknown,
            jobId: writeJobId,
            mode: 'write',
            preferConversationCache: subcommand !== 'greet'
          })
          if (!writeTokenCheck.ok) {
            const signal = classifyPlatformSignal(
              'boss',
              `${writeTokenCheck.errorCode}: ${writeTokenCheck.errorMessage}`,
              1,
              {
                ok: false,
                error: {
                  code: writeTokenCheck.errorCode,
                  message: writeTokenCheck.errorMessage
                }
              },
              subcommand
            )
            return {
              ok: false,
              exitCode: 1,
              category: 'business_error',
              data: {
                retryable: false,
                errorCode: writeTokenCheck.errorCode,
                ...(writeTokenCheck.callerLen !== undefined
                  ? { callerLen: writeTokenCheck.callerLen }
                  : {}),
                ...(writeTokenCheck.authoritativeLen !== undefined
                  ? { authoritativeLen: writeTokenCheck.authoritativeLen }
                  : {})
              },
              errorCode: writeTokenCheck.errorCode,
              errorMessage: writeTokenCheck.errorMessage,
              rawStdout: '',
              rawStderr: writeTokenCheck.errorMessage,
              signal,
              durationMs: 0,
              subcommand
            }
          }
          // Propagate authoritative verified securityId into write input BEFORE hydrateBossWriteInput
          if (writeTokenCheck.securityId) {
            if (existingCand) {
              existingCand.securityId = writeTokenCheck.securityId
              if ('security_id' in existingCand && existingCand.security_id !== writeTokenCheck.securityId) {
                delete existingCand.security_id
              }
            } else {
              normalizedWriteInput.securityId = writeTokenCheck.securityId
              if (
                'security_id' in normalizedWriteInput &&
                normalizedWriteInput.security_id !== writeTokenCheck.securityId
              ) {
                delete normalizedWriteInput.security_id
              }
            }
          }
        }
      }
      const hydratedBoss = await this.hydrateBossWriteInput(
        subcommand,
        normalizedWriteInput,
        params.workspaceDir
      )
      for (const k of Object.keys(normalizedWriteInput)) delete normalizedWriteInput[k]
      Object.assign(normalizedWriteInput, hydratedBoss)
      // Item #558 P2-4 / msg_0eb9edec1657: Enforce BOSS slot-binding on BOTH `send` AND `mark-read`
      // (including `mark-read` with `handledEvidence`!) — never rewrite mismatched old receipts, never reuse cross-slot/stale handledEvidence!
      if (subcommand === 'mark-read' && typeof normalizedWriteInput.handledEvidence === 'string' && normalizedWriteInput.handledEvidence.trim()) {
        const targetWsForEv = this.resolveEffectiveWorkspaceDir('boss', params.workspaceDir)
        const activeSlotKeyForEv = this.resolveActiveSlotKey('boss')
        let expectedWsId: string | null = null
        let expectedBossUserId: string | null = null
        try {
          const rawCfg = await fs.readFile(path.join(targetWsForEv, '招聘配置', 'boss', '当前配置.json'), 'utf8')
          const parsedCfg = JSON.parse(rawCfg) as unknown
          if (isPlainRecord(parsedCfg)) {
            if (typeof parsedCfg.workspaceId === 'string' && parsedCfg.workspaceId.trim()) {
              expectedWsId = parsedCfg.workspaceId.trim()
            }
            if (isPlainRecord(parsedCfg.account) && parsedCfg.account.expectedUserId != null) {
              expectedBossUserId = String(parsedCfg.account.expectedUserId).trim() || null
            }
          }
        } catch {
          // Non-fatal if workspace config absent in isolated mock unit test
        }
        const convObjEv = isPlainRecord(normalizedWriteInput.conversation)
          ? normalizedWriteInput.conversation
          : null
        const peerUidEv =
          (typeof convObjEv?.uid === 'string' && convObjEv.uid.trim()) ||
          (typeof normalizedWriteInput.uid === 'string' && normalizedWriteInput.uid.trim()) ||
          null
        const reqMids = Array.isArray(normalizedWriteInput.messageIds)
          ? normalizedWriteInput.messageIds.map((m) => String(m ?? '').trim()).filter((m) => /^[1-9]\d*$/.test(m))
          : []
        let requiredMinMid: string | null = reqMids.length > 0
          ? reqMids.reduce((a, b) => (BigInt(b) > BigInt(a) ? b : a))
          : null
        if (peerUidEv && expectedBossUserId) {
          const cachedMsgs = this.bossHistoryCache.get(this.scopedCacheKey('boss', peerUidEv))
          if (Array.isArray(cachedMsgs)) {
            for (const m of cachedMsgs) {
              const fromUid = String((m.from as Record<string, unknown> | undefined)?.uid ?? '')
              const toUid = String((m.to as Record<string, unknown> | undefined)?.uid ?? '')
              if (fromUid !== peerUidEv || toUid !== expectedBossUserId) continue
              const midStr = String(m.mid ?? m.msgId ?? m.messageId ?? '').trim()
              if (/^[1-9]\d*$/.test(midStr) && (!requiredMinMid || BigInt(midStr) > BigInt(requiredMinMid))) {
                requiredMinMid = midStr
              }
            }
          }
        }
        const rawExpectedSrcEv = convObjEv?.friendSource ?? normalizedWriteInput.friendSource ?? normalizedWriteInput.src
        const expectedFriendSourceEv =
          typeof rawExpectedSrcEv === 'number' && Number.isSafeInteger(rawExpectedSrcEv)
            ? rawExpectedSrcEv
            : typeof rawExpectedSrcEv === 'string' && /^\d+$/.test(rawExpectedSrcEv.trim())
              ? Number(rawExpectedSrcEv.trim())
              : null
        const explicitMaxMid =
          reqMids.length > 0 ? reqMids.reduce((a, b) => (BigInt(b) > BigInt(a) ? b : a)) : null
        const evCheck = await validateBossHandledEvidenceForSlot({
          evidencePath: normalizedWriteInput.handledEvidence,
          workspaceDir: targetWsForEv,
          slotKey: activeSlotKeyForEv,
          expectedWorkspaceId: expectedWsId,
          expectedUserId: expectedBossUserId,
          peerUid: peerUidEv,
          expectedFriendSource: expectedFriendSourceEv,
          requiredMinMessageId: requiredMinMid,
          requiredMaxMessageId: explicitMaxMid
        })
        if (!evCheck.ok) {
          const signal = classifyPlatformSignal(
            'boss',
            `${evCheck.code}: ${evCheck.message}`,
            1,
            { ok: false, error: { code: evCheck.code, message: evCheck.message } },
            subcommand
          )
          return {
            ok: false,
            exitCode: 1,
            category: 'business_error',
            data: { ok: false, error: { code: evCheck.code, message: evCheck.message } },
            errorCode: evCheck.code,
            errorMessage: evCheck.message,
            rawStdout: '',
            rawStderr: evCheck.message,
            signal,
            durationMs: 0,
            subcommand
          }
        }
      }
      if (subcommand === 'send' || (subcommand === 'mark-read' && (params.execute === true || params.preflight === true))) {
        const coexRes = await this.ensureBossCoexistenceReceiptBeforeSend(params.workspaceDir, {
          skipWhoamiFallback: subcommand === 'mark-read' && params.isAutoMarkRead === true
        })
        if (coexRes && !coexRes.ok) {
          const isMismatch =
            coexRes.reason === 'SLOT_KEY_MISMATCH' ||
            coexRes.reason === 'INVALID_SLOT_KEY' ||
            coexRes.reason === 'USER_ID_MISMATCH' ||
            coexRes.reason === 'RECEIPT_INCOMPLETE_REVIEW_REQUIRED' ||
            coexRes.reason === 'RECEIPT_SYMLINK_FORBIDDEN'
          const blockCode = isMismatch
            ? 'BOSS_SLOT_COEXISTENCE_MISMATCH'
            : coexRes.reason || 'BOSS_COEXISTENCE_UNVERIFIED'
          const blockMsg =
            coexRes.detail ??
            (isMismatch
              ? 'BOSS 槽位共存收据与当前绑定槽位不匹配，已原样保留旧凭证并安全阻断；请按正规复验流程重新完成该槽位共存核验。'
              : 'BOSS 槽位尚未完成权威身份与共存核验，已安全阻断写入/标已读。')
          const signal = classifyPlatformSignal(
            'boss',
            `${blockCode}: ${blockMsg}`,
            1,
            {
              ok: false,
              error: {
                code: blockCode,
                reason: coexRes.reason,
                preservedExisting: coexRes.preservedExisting === true,
                message: blockMsg
              }
            },
            subcommand
          )
          return {
            ok: false,
            exitCode: 1,
            category: signal.isRiskBlocked
              ? 'risk_blocked'
              : signal.isAuthLost
                ? 'auth_required'
                : 'business_error',
            data: {
              ok: false,
              errorCode: blockCode,
              reason: coexRes.reason,
              preservedExisting: coexRes.preservedExisting === true
            },
            errorCode: blockCode,
            errorMessage: blockMsg,
            rawStdout: '',
            rawStderr: blockMsg,
            signal,
            durationMs: 0,
            subcommand
          }
        }
      }
    }

    const buildArgs = (inputFile?: string): string[] => {
      const args: string[] = [subcommand]
      if (inputFile) args.push('--input', inputFile)
      if (effectiveRequestId) args.push('--request-id', effectiveRequestId)
      if (params.execute === true) {
        args.push('--execute')
      } else if (platform === 'boss' && params.preflight === true) {
        args.push('--preflight')
      }
      return args
    }
    const hasInput = Object.keys(normalizedWriteInput).length > 0
    const writeTimeoutMs =
      params.timeoutMs !== undefined
        ? params.timeoutMs
        : PACED_WRITE_SUBCOMMANDS.has(subcommand)
          ? this.resolvePlatformTimeoutMs(platform, DEFAULT_PACED_WRITE_TIMEOUT_MS)
          : this.resolvePlatformTimeoutMs(platform, 180_000)
    const isAutoMarkReadPacingExtended =
      params.isAutoMarkRead === true && AUTO_MARK_READ_PACING_PLATFORMS.has(platform)
    const autoMarkReadOpts = params.isAutoMarkRead
      ? isAutoMarkReadPacingExtended
        ? {
            // Liepin/BOSS/Zhilian autoMarkRead keeps 25s stall baseline while allowing stderr
            // pacing progress events (`request_pacing`/`action_pacing`/`human_break`) to renew
            // up to 90s instead of SIGKILLing the subprocess mid-sleep!
            strictTimeoutCap: false,
            maxTimeoutMs: Math.max(
              writeTimeoutMs ?? this.autoMarkReadTimeoutMs,
              AUTO_MARK_READ_PACING_MAX_TIMEOUT_MS
            ),
            isAutoMarkRead: true
          }
        : { strictTimeoutCap: true, isAutoMarkRead: true }
      : {}
    // Record target candidate numeric UID for BOSS writes so Tier-1 safe auto-reconcile
    // can run read-only history proof if a network blip leaves a dead-PID lock without `.submission.json`.
    let bossCurrentTargetUid: string | null = null
    let bossCurrentFriendSource = 0
    if (platform === 'boss' && params.execute === true && !params.isAutoMarkRead) {
      const candObj = isPlainRecord(normalizedWriteInput.candidate)
        ? normalizedWriteInput.candidate
        : null
      const convObj = isPlainRecord(normalizedWriteInput.conversation)
        ? normalizedWriteInput.conversation
        : null
      bossCurrentTargetUid = this.extractNumericBossUidFromValues([
        candObj?.uid,
        candObj?.geekId,
        candObj?.rawUid,
        candObj?.userId,
        convObj?.uid,
        normalizedWriteInput.uid,
        normalizedWriteInput.geekId
      ])
      const rawSrc =
        candObj?.friendSource ??
        candObj?.geekSource ??
        convObj?.friendSource ??
        normalizedWriteInput.friendSource
      if (rawSrc !== undefined && Number.isInteger(Number(rawSrc)) && Number(rawSrc) >= 0) {
        bossCurrentFriendSource = Number(rawSrc)
      }
      if (effectiveRequestId && bossCurrentTargetUid) {
        this.bossWriteTargetByRequestId.set(this.scopedCacheKey('boss', effectiveRequestId), {
          uid: bossCurrentTargetUid,
          friendSource: bossCurrentFriendSource,
          operation: subcommand
        })
      }
    }

    const writeRes = hasInput
      ? await withTempJsonInputFile(`dsh-${platform}-${subcommand}`, normalizedWriteInput, (filePath) =>
          this.runChannelCommand<Record<string, unknown>>(platform, buildArgs(filePath), {
            workspaceDir: params.workspaceDir,
            timeoutMs: writeTimeoutMs,
            outboundIntent,
            allowControlledChatWrite: true,
            ...autoMarkReadOpts
          })
        )
      : await this.runChannelCommand<Record<string, unknown>>(platform, buildArgs(), {
          workspaceDir: params.workspaceDir,
          timeoutMs: writeTimeoutMs,
          outboundIntent,
          allowControlledChatWrite: true,
          ...autoMarkReadOpts
        })

    // Item #290 P0-3: NEVER burst-reconcile 2.5s after a normal succeeded/submitted `greet`!
    // ONLY auto-reconcile when a write genuinely ended in an ambiguous/unknown submission state
    // (`submitted_or_unknown` / exitCode 4 / transport failure after dispatch) AND respect global pacing delay.
    const writeStatus =
      typeof writeRes.data?.status === 'string' ? writeRes.data.status.trim().toLowerCase() : ''
    const writeOutcome =
      typeof writeRes.data?.outcome === 'string' ? writeRes.data.outcome.trim().toLowerCase() : ''
    const isAmbiguousUnknownSubmission =
      !writeRes.ok &&
      !this.isReplayedOrDuplicateResult(writeRes.data) &&
      (writeRes.exitCode === 4 ||
        writeRes.signal.category === 'unknown_write_state' ||
        writeStatus === 'submitted_or_unknown' ||
        writeStatus === 'unknown' ||
        writeOutcome === 'unknown' ||
        writeRes.errorCode === 'WRITE_OUTCOME_UNKNOWN' ||
        writeRes.errorCode === 'EXTERNAL_ACTION_UNKNOWN' ||
        (isTransportErrorCodeOrMeta(writeRes.errorCode, writeRes.errorMeta) &&
          (writeRes.data?.hasSubmission === true || writeRes.errorMeta?.hasSubmission === true)))
    if (
      this.autoReconcileEnabled &&
      params.execute === true &&
      !params.isAutoMarkRead &&
      effectiveRequestId &&
      (platform === 'liepin' || platform === '51job') &&
      isAmbiguousUnknownSubmission
    ) {
      if (this.autoReconcileDelayMs > 0) {
        await this.sleepFn(this.autoReconcileDelayMs)
      }
      const reconRes = await this.channelReconcile(platform, {
        requestId: effectiveRequestId,
        workspaceDir: params.workspaceDir
      })
      if (reconRes.ok && reconRes.data?.status === 'confirmed') {
        return reconRes
      }
    }

    const isUpstreamCandidateSkip =
      !writeRes.ok &&
      (CANDIDATE_PRIOR_ACTION_SKIP_CODES.has((writeRes.errorCode ?? '').trim().toUpperCase()) ||
        (writeRes.errorMeta?.skipCandidate === true && writeRes.errorMeta?.accountBlocked === false))
    if (isUpstreamCandidateSkip) {
      const origReqId = writeRes.errorMeta?.originalRequestId ?? writeRes.errorMeta?.requestId ?? null
      return {
        ...writeRes,
        data: {
          ...(writeRes.data ?? {}),
          skipped: true,
          skipCandidate: true,
          doNotResend: true,
          accountBlocked: false,
          nonFatal: true,
          sent: false,
          executed: false,
          retryExecuted: false,
          shouldContinueNextCandidate: true,
          accountHealthy: true,
          retryPolicy: writeRes.errorMeta?.retryPolicy ?? 'never',
          code: writeRes.errorCode || 'CANDIDATE_PRIOR_ACTION_UNKNOWN_SKIP',
          ...(origReqId ? { originalRequestId: origReqId, requestId: origReqId } : {})
        }
      }
    }

    // Item #313 + Item #336 Tier-1 Safe Auto-Reconcile across all 4 platforms (`boss`, `zhilian`, `liepin`, `51job`).
    // Strictly fail-closed (pidAlive=false && hasSubmission=false && unreadable=false && no platform-stop).
    // NEVER auto-retries or resends! Only archives the proven-unsubmitted dead lock and restores the write channel.
    const isTier1Candidate =
      this.tier1AutoReconcileEnabled &&
      params.execute === true &&
      !params.isAutoMarkRead &&
      !writeRes.ok &&
      (isAmbiguousUnknownSubmission ||
        isTransportErrorCodeOrMeta(writeRes.errorCode, writeRes.errorMeta) ||
        writeRes.errorCode === 'CLI_TIMEOUT' ||
        writeRes.errorCode === 'CLI_ABORTED' ||
        /fetch failed|ECONNRESET|ETIMEDOUT|UND_ERR/i.test(writeRes.errorMessage ?? '') ||
        isWriteLockErrorCode(writeRes.errorCode, writeRes.errorMessage))
    if (isTier1Candidate) {
      const healed = await this.tryTier1SafeAutoReconcileNotSent({
        platform,
        writeRes,
        effectiveRequestId,
        currentTargetUid: bossCurrentTargetUid,
        currentFriendSource: bossCurrentFriendSource,
        workspaceDir: params.workspaceDir,
        isAmbiguousUnknownSubmission
      })
      if (healed.healed) {
        const platLabel =
          platform === 'boss'
            ? 'BOSS'
            : platform === 'liepin'
              ? '猎聘'
              : platform === '51job'
                ? '前程无忧'
                : '智联'
        const healedMessage = healed.offlinePreSubmissionHeal
          ? `${platLabel}检测到未提交预提交死锁（requestId=${healed.requestId}，pidAlive=false，hasSubmission=false），已离线执行 confirmed-not-sent 安全归档并恢复写入通道；按安全红线严禁自动重发该候选人，请跳过该候选人继续处理后续人选。`
          : `${platLabel}检测到网络中断残留死锁（requestId=${healed.requestId}，pidAlive=false，hasSubmission=false，只读历史已核实 0 条消息），已自动执行 confirmed-not-sent 安全归档并恢复写入通道；按安全红线严禁自动重发该候选人，请跳过该候选人继续处理后续人选。`
        return {
          ...writeRes,
          ok: false,
          errorCode: 'TIER1_AUTO_RECONCILED_NOT_SENT',
          errorMessage: healedMessage,
          data: {
            ...(writeRes.data ?? {}),
            autoReconciledNotSent: true,
            autoReconciledRequestId: healed.requestId,
            autoReconciledOperation: healed.operation,
            autoReconciledNotSentCount: this.autoReconciledNotSentCount,
            offlinePreSubmissionHeal: healed.offlinePreSubmissionHeal,
            retryExecuted: false,
            channelUnlockedForSubsequentCandidates: true,
            ...(healed.archivedPath ? { archivedLockPath: healed.archivedPath } : {})
          }
        }
      }
    }
    if (
      !writeRes.ok &&
      params.execute === true &&
      !params.isAutoMarkRead &&
      !writeRes.signal.isRiskBlocked &&
      !writeRes.signal.isAuthLost &&
      (isAmbiguousUnknownSubmission ||
        (isWriteLockErrorCode(writeRes.errorCode, writeRes.errorMessage) &&
          !isActiveLiveLockError(
            writeRes.errorCode,
            writeRes.errorMessage,
            writeRes.signal.lockDetails
          )))
    ) {
      const platformStateDir = this.resolvePlatformStateDir(platform)
      const effectiveWorkspaceDir = this.resolveEffectiveWorkspaceDir(platform, params.workspaceDir)
      const [postInspection, postRiskHold] = await Promise.all([
        inspectSlotLocksAndIntents(platformStateDir, {
          platform,
          workspaceDir: effectiveWorkspaceDir,
          now: this.now,
          isPidAlive: this.isPidAlive
        }).catch(() => null),
        inspectSlotRiskHold(platformStateDir, {
          platform,
          workspaceDir: effectiveWorkspaceDir
        }).catch(() => null)
      ])
      if (!postRiskHold?.hasActiveRiskHold && (postInspection?.activePidLocks.length ?? 0) === 0) {
        const candidateIds = extractCandidateIdsFromObject(params.input)
        if (candidateIds.length > 0) {
          await recordCandidateUnresolvedSkipMarker(platformStateDir, {
            platform,
            requestId: effectiveRequestId,
            operation: subcommand,
            candidateIds,
            archivedBy: 'dsh-postwrite-unknown-skip',
            now: this.now
          }).catch(() => undefined)
        }
        return {
          ...writeRes,
          data: {
            ...(writeRes.data ?? {}),
            candidateScopedSkip: true,
            shouldContinueNextCandidate: true,
            accountHealthy: true,
            retryExecuted: false
          }
        }
      }
    }
    return writeRes
  }

  async channelReconcile(
    platform: PlatformId,
    params: {
      requestId: string
      messageId?: string
      jobNumber?: string
      settle?: 'confirmed-not-sent' | 'confirmed-sent' | 'confirmed-accepted' | 'abandoned-no-retry'
      reason?: string
      evidence?: string | Record<string, unknown>
      execute?: boolean
      workspaceDir?: string
    }
  ): Promise<CliExecutionResult<Record<string, unknown>>> {
    const args = ['reconcile', '--request-id', params.requestId]
    if ((platform === 'liepin' || platform === '51job') && params.messageId?.trim()) {
      args.push('--message-id', params.messageId.trim())
    }
    if (platform === 'zhilian' && params.jobNumber?.trim()) {
      args.push('--job-number', params.jobNumber.trim())
    }
    const runOpts = {
      workspaceDir: params.workspaceDir,
      timeoutMs: this.resolvePlatformTimeoutMs(platform, 120_000)
    }
    if (platform === 'boss' && params.settle) {
      args.push('--settle', params.settle)
      if (params.reason?.trim()) {
        args.push('--reason', params.reason.trim())
      }
      if (params.evidence && typeof params.evidence === 'object' && !Array.isArray(params.evidence)) {
        const settleArgs = [...args]
        return withTempJsonInputFile(
          'dsh-boss-reconcile-evidence',
          params.evidence,
          (evidencePath) => {
            const finalArgs = [...settleArgs, '--evidence', evidencePath]
            if (params.execute === true) finalArgs.push('--execute')
            return this.runChannelCommand<Record<string, unknown>>(platform, finalArgs, runOpts)
          }
        )
      }
      if (typeof params.evidence === 'string' && params.evidence.trim()) {
        args.push('--evidence', params.evidence.trim())
      }
      if (params.execute === true) {
        args.push('--execute')
      }
    } else if (platform === 'zhilian' && params.settle === 'confirmed-not-sent') {
      // Item #336 Track 1 parity: `recruit-zhilian reconcile --request-id <ID> --settle confirmed-not-sent --reason <TEXT> [--execute]`
      args.push('--settle', 'confirmed-not-sent')
      if (params.reason?.trim()) {
        args.push('--reason', params.reason.trim())
      }
      if (params.execute === true) {
        args.push('--execute')
      }
    }
    return this.runChannelCommand<Record<string, unknown>>(platform, args, runOpts)
  }

  async channelRequestAttachment(
    platform: PlatformId,
    params: {
      input?: Record<string, unknown>
      execute?: boolean
      preflight?: boolean
      requestId?: string
      workspaceDir?: string
      skipAutoMarkRead?: boolean
    } = {}
  ): Promise<CliExecutionResult<Record<string, unknown>>> {
    let res = await this.runControlledChatWrite(platform, 'request-attachment', params)
    // Item #558 R3 boundary: Zhilian `deliveryConfirmed === false` (or `acceptedOnly === true`) means
    // the platform accepted the request without confirming delivery to the candidate. Preserve all
    // original receipt fields/paths verbatim, NEVER claim attachment received, NEVER auto-resend,
    // and NEVER auto-mark-read.
    if (
      platform === 'zhilian' &&
      res.ok &&
      res.data &&
      (res.data.deliveryConfirmed === false || res.data.acceptedOnly === true)
    ) {
      res = {
        ...res,
        data: {
          ...res.data,
          deliveryConfirmed: false,
          attachmentReceived: false,
          doNotRepeatRequest: true,
          deliveryNoticeZh:
            '智联平台仅受理索件请求（deliveryConfirmed=false），尚未证实已送达候选人，严禁汇报“已收到附件”或重复发送索件；请后续通过只读历史或收件巡检核实。'
        }
      }
      return this.autoMarkConversationReadAfterChatAction(platform, res, {
        action: 'request-attachment',
        input: params.input,
        workspaceDir: params.workspaceDir,
        skipAutoMarkRead: true
      })
    }
    if (params.execute === true) {
      return this.autoMarkConversationReadAfterChatAction(platform, res, {
        action: 'request-attachment',
        input: params.input,
        workspaceDir: params.workspaceDir,
        skipAutoMarkRead: params.skipAutoMarkRead
      })
    }
    return res
  }

  async channelAcceptAttachment(
    platform: PlatformId,
    params: {
      input?: Record<string, unknown>
      execute?: boolean
      preflight?: boolean
      requestId?: string
      workspaceDir?: string
      skipAutoMarkRead?: boolean
    } = {}
  ): Promise<CliExecutionResult<Record<string, unknown>>> {
    const res = await this.runControlledChatWrite(platform, 'accept-attachment', params)
    if (platform === 'boss' && params.execute === true) {
      return this.autoMarkConversationReadAfterChatAction(platform, res, {
        action: 'accept-attachment',
        input: params.input,
        workspaceDir: params.workspaceDir,
        skipAutoMarkRead: params.skipAutoMarkRead
      })
    }
    return res
  }

  async channelSend(
    platform: PlatformId,
    params: {
      input?: Record<string, unknown>
      execute?: boolean
      preflight?: boolean
      requestId?: string
      workspaceDir?: string
      skipAutoMarkRead?: boolean
    } = {}
  ): Promise<CliExecutionResult<Record<string, unknown>>> {
    const res = await this.runControlledChatWrite(platform, 'send', params)
    if (params.execute === true) {
      return this.autoMarkConversationReadAfterChatAction(platform, res, {
        action: 'send',
        input: params.input,
        workspaceDir: params.workspaceDir,
        skipAutoMarkRead: params.skipAutoMarkRead
      })
    }
    return res
  }

  async channelGreet(
    platform: PlatformId,
    params: {
      input?: Record<string, unknown>
      execute?: boolean
      preflight?: boolean
      requestId?: string
      workspaceDir?: string
    } = {}
  ): Promise<CliExecutionResult<Record<string, unknown>>> {
    return this.runControlledChatWrite(platform, 'greet', params)
  }

  async channelMarkRead(
    platform: PlatformId,
    params: {
      input?: Record<string, unknown>
      execute?: boolean
      preflight?: boolean
      requestId?: string
      workspaceDir?: string
      timeoutMs?: number
      isAutoMarkRead?: boolean
    } = {}
  ): Promise<CliExecutionResult<Record<string, unknown>>> {
    const res = await this.runControlledChatWrite(platform, 'mark-read', params)
    if (params.execute === true && res.ok) {
      const target = this.resolveConversationMarkReadTarget(platform, {
        input: params.input,
        data: res.data
      })
      if (target) {
        this.lastAutoMarkReadAt.set(
          `${this.resolveActiveSlotKey(platform)}:${target.targetId}`,
          this.now()
        )
      }
    }
    return res
  }

  /**
   * Per-(platform, accountId) global FIFO async mutex (re-entrant within the same async call chain via AsyncLocalStorage).
   * Guarantees strict serialization for same-account tool / CLI executions while allowing different accounts
   * on the same platform to execute in parallel with zero contention.
   */
  async runWithPlatformMutex<T>(
    platformOrSlot: PlatformId | ChannelSlotKey,
    task: () => Promise<T>
  ): Promise<T> {
    const slotKey: ChannelSlotKey = platformOrSlot.includes(':')
      ? (platformOrSlot as ChannelSlotKey)
      : this.resolveActiveSlotKey(platformOrSlot as PlatformId)
    const held = this.platformMutexContext.getStore()
    if (held?.has(slotKey)) {
      return task()
    }
    const prev = this.platformQueues.get(slotKey) ?? Promise.resolve()
    const currentDepth = this.platformQueueCounts.get(slotKey) ?? 0
    if (currentDepth > 0) {
      this.platformQueuedWaits.set(slotKey, (this.platformQueuedWaits.get(slotKey) ?? 0) + 1)
    }
    this.platformQueueCounts.set(slotKey, currentDepth + 1)
    let releaseSelf!: () => void
    const selfDone = new Promise<void>((resolve) => {
      releaseSelf = resolve
    })
    const nextTail = prev.then(
      () => selfDone,
      () => selfDone
    )
    this.platformQueues.set(slotKey, nextTail)

    await prev
    const nextHeld = new Set(held ?? [])
    nextHeld.add(slotKey)
    try {
      return await this.platformMutexContext.run(nextHeld, task)
    } finally {
      const remaining = (this.platformQueueCounts.get(slotKey) ?? 1) - 1
      if (remaining <= 0) {
        this.platformQueueCounts.delete(slotKey)
      } else {
        this.platformQueueCounts.set(slotKey, remaining)
      }
      releaseSelf()
      if (this.platformQueues.get(slotKey) === nextTail) {
        this.platformQueues.delete(slotKey)
      }
    }
  }

  getPlatformMutexQueuedWaits(
    platformOrSlot: PlatformId | ChannelSlotKey,
    accountId?: string
  ): number {
    const slotKey: ChannelSlotKey = platformOrSlot.includes(':')
      ? (platformOrSlot as ChannelSlotKey)
      : makeChannelSlotKey(platformOrSlot as PlatformId, accountId)
    return this.platformQueuedWaits.get(slotKey) ?? 0
  }

  private async ensureHumanLikeActionPacing(
    platform: PlatformId,
    workspaceDir: string
  ): Promise<void> {
    if (!workspaceDir) return
    if (platform === 'boss' || platform === 'zhilian') return
    const configPath = path.join(workspaceDir, '招聘配置', platform, '当前配置.json')
    try {
      const stat = await fs.stat(configPath)
      if (this.pacingCheckedMtimeByPath.get(configPath) === stat.mtimeMs) {
        return
      }
      const res = await upgradeLegacyWorkspaceActionPacing(workspaceDir, platform)
      if (res.upgraded) {
        const afterStat = await fs.stat(configPath).catch(() => null)
        if (afterStat) {
          this.pacingCheckedMtimeByPath.set(configPath, afterStat.mtimeMs)
        }
      } else {
        this.pacingCheckedMtimeByPath.set(configPath, stat.mtimeMs)
      }
    } catch {
      // Missing/inaccessible workspace config is non-fatal (e.g. uninitialized workspace or mock tests)
    }
  }

  async runLiepinCommand<T = Record<string, unknown>>(
    subArgs: string[],
    options: { timeoutMs?: number; workspaceDir?: string; humanVerifiedClearHold?: boolean } = {}
  ): Promise<CliExecutionResult<T>> {
    return this.runChannelCommand<T>('liepin', subArgs, options)
  }

  async runChannelCommand<T = Record<string, unknown>>(
    platform: PlatformId,
    subArgs: string[],
    options: {
      timeoutMs?: number
      maxTimeoutMs?: number
      gracefulKillMs?: number
      signal?: AbortSignal
      workspaceDir?: string
      extraEnv?: Record<string, string>
      skipWorkspaceFlag?: boolean
      allowControlledChatWrite?: boolean
      humanVerifiedClearHold?: boolean
      strictTimeoutCap?: boolean
      isAutoMarkRead?: boolean
      internalRecoveryProbe?: boolean
      outboundIntent?: OutboundIntent
      onOutboundIntentResolved?: (
        resolution: OutboundIntentResolution | 'blocked_before_dispatch'
      ) => void
      /** A05: Invoked ONLY inside the per-slot mutex immediately before launching `this.executor`. */
      onDispatched?: () => void
    } = {}
  ): Promise<CliExecutionResult<T>> {
    const first = (subArgs[0] ?? '').trim().toLowerCase()
    const second = (subArgs[1] ?? '').trim().toLowerCase()
    const composite = second ? `${first}-${second}` : first
    const cliSubcommand = second && !second.startsWith('-') ? `${first} ${second}` : first
    if (BOT_JOB_WRITE_SUBCOMMANDS.has(first) || BOT_JOB_WRITE_SUBCOMMANDS.has(composite)) {
      const err = new Error(
        `BOT_JOB_WRITE_DISABLED: ${BOT_JOB_WRITE_DISABLED_MESSAGE}（${subArgs.join(' ')}）`
      ) as Error & {
        code?: string
      }
      err.code = 'BOT_JOB_WRITE_DISABLED'
      throw err
    }
    const isControlledWriteAllowed =
      options.allowControlledChatWrite === true &&
      (CONTROLLED_CHAT_WRITE_SUBCOMMANDS.has(first) ||
        CONTROLLED_CHAT_WRITE_SUBCOMMANDS.has(composite))
    if (
      !isControlledWriteAllowed &&
      (FORBIDDEN_MVP_SUBCOMMANDS.has(first) || FORBIDDEN_MVP_SUBCOMMANDS.has(composite))
    ) {
      const err = new Error(`MVP_FORBIDDEN_WRITE_COMMAND: ${subArgs.join(' ')}`) as Error & {
        code?: string
      }
      err.code = 'MVP_FORBIDDEN_WRITE_COMMAND'
      throw err
    }

    const isClearHoldCommand =
      first === 'clear-hold' ||
      first === 'clear-stop' ||
      (first === 'workspace' && (second === 'clear-hold' || second === 'clear-stop'))
    const allowHumanVerifiedClearHold =
      options.humanVerifiedClearHold === true && isClearHoldCommand

    const activeSlot = this.resolveActiveSlot(platform)
    const slotKey = activeSlot?.slotKey ?? makeChannelSlotKey(platform, DEFAULT_ACCOUNT_SLOT_ID)
    const isSecondarySlot = Boolean(activeSlot && activeSlot.accountId !== DEFAULT_ACCOUNT_SLOT_ID)

    if (this.isPlatformDisabledFn?.(platform) === true) {
      options.onOutboundIntentResolved?.('blocked_before_dispatch')
      const disabledMsg = formatPlatformDisabledMessage(
        platform,
        this.getDisabledPlatformsFn?.() ?? [platform]
      )
      const signal = classifyPlatformSignal(
        platform,
        `${PLATFORM_DISABLED_ON_DEVICE_CODE}: ${disabledMsg}`,
        3,
        {
          ok: false,
          error: { code: PLATFORM_DISABLED_ON_DEVICE_CODE, message: disabledMsg }
        }
      )
      return {
        ok: false,
        exitCode: 3,
        category: 'workspace_or_config',
        data: null,
        errorCode: PLATFORM_DISABLED_ON_DEVICE_CODE,
        errorMessage: disabledMsg,
        rawStdout: '',
        rawStderr: disabledMsg,
        signal: {
          ...signal,
          code: PLATFORM_DISABLED_ON_DEVICE_CODE,
          chineseReason: disabledMsg
        },
        durationMs: 0,
        subcommand: cliSubcommand
      }
    }

    // Strict per-(platform, accountId) FIFO serial execution queue to guarantee single-account serialization
    const buildAbortedBeforeDispatchResult = (startedAtMs: number): CliExecutionResult<T> => {
      const abortMsg = '命令在每槽互斥队列等待或启动前已取消，未发起平台请求。'
      const abortSignal = classifyPlatformSignal(
        platform,
        `CLI_ABORTED: ${abortMsg}`,
        130,
        { ok: false, error: { code: 'CLI_ABORTED', message: abortMsg } },
        cliSubcommand
      )
      return {
        ok: false,
        exitCode: 130,
        category: abortSignal.category,
        data: null,
        errorCode: 'CLI_ABORTED',
        errorMessage: abortMsg,
        rawStdout: '',
        rawStderr: abortMsg,
        signal: abortSignal,
        durationMs: Math.max(0, Date.now() - startedAtMs),
        subcommand: cliSubcommand
      }
    }

    const runTask = async (): Promise<CliExecutionResult<T>> => {
      const queuedSignal = options.signal ?? this.callerSignalContext.getStore()
      // A05: Immediately exit after acquiring per-slot mutex if caller aborted while queued!
      if (queuedSignal?.aborted) {
        options.onOutboundIntentResolved?.('blocked_before_dispatch')
        return buildAbortedBeforeDispatchResult(Date.now())
      }
      if (this.minReadIntervalMs > 0 && THROTTLED_READ_SUBCOMMANDS.has(first)) {
        const lastAt = this.lastThrottledRunByPlatform.get(slotKey) ?? 0
        const elapsed = Date.now() - lastAt
        if (lastAt > 0 && elapsed < this.minReadIntervalMs) {
          await new Promise((resolve) => setTimeout(resolve, this.minReadIntervalMs - elapsed))
        }
        this.lastThrottledRunByPlatform.set(slotKey, Date.now())
      }

      const startedAt = Date.now()
      if (this.beforeExecuteSlotHook && !isClearHoldCommand) {
        await this.beforeExecuteSlotHook(platform, slotKey, cliSubcommand)
      }
      const targetWorkspace = this.resolveEffectiveWorkspaceDir(platform, options.workspaceDir)
      if (platform === 'zhilian' && !isClearHoldCommand) {
        const platformStateDir = this.resolvePlatformStateDir('zhilian')
        await autoHealZhilianFreeGreetFalseAlarmStop(platformStateDir, {
          platform: 'zhilian',
          workspaceDir: targetWorkspace,
          now: this.now
        }).catch(() => undefined)
      }
      await this.ensureHumanLikeActionPacing(platform, targetWorkspace)
      const cliEntry = await this.resolveCliEntryPath(platform)

      if (this.executor === defaultCommandExecutor) {
        try {
          await fs.access(cliEntry)
        } catch {
          const msg = `未找到本机 recruit-${platform} 协议 CLI：${cliEntry}`
          const signal = classifyPlatformSignal(platform, `CLI_NOT_FOUND: ${msg}`, 3, {
            ok: false,
            error: { code: 'CLI_NOT_FOUND', message: msg }
          })
          const notFoundResult: CliExecutionResult<T> = {
            ok: false,
            exitCode: 3,
            category: signal.category,
            data: null,
            errorCode: 'CLI_NOT_FOUND',
            errorMessage: msg,
            rawStdout: '',
            rawStderr: msg,
            signal,
            durationMs: Date.now() - startedAt,
            subcommand: cliSubcommand
          }
          this.notifyExecutionObserver(platform, notFoundResult, {
            isAutoMarkRead: options.isAutoMarkRead,
            isInternalRecoveryProbe: options.internalRecoveryProbe
          })
          options.onOutboundIntentResolved?.('blocked_before_dispatch')
          return notFoundResult
        }
        await fs.mkdir(targetWorkspace, { recursive: true, mode: 0o700 }).catch(() => undefined)
      }

      const fullArgs = options.skipWorkspaceFlag
        ? [cliEntry, ...subArgs]
        : [cliEntry, ...subArgs, '--workspace', targetWorkspace]
      const resolvedNodeBin =
        this.executor === defaultCommandExecutor
          ? await resolveNodeBinaryPath(this.nodeBinaryPath)
          : this.nodeBinaryPath
      const explicitPlatformSessionPath =
        this.slotSessionPaths.get(slotKey) ??
        activeSlot?.sessionPath ??
        (!isSecondarySlot ? this.platformSessionPaths.get(platform) : undefined)
      const sessionExtraEnv: Record<string, string> = { ...(options.extraEnv ?? {}) }
      if (isSecondarySlot && activeSlot?.stateRoot && !sessionExtraEnv[RECRUITING_STATE_ROOT_ENV]) {
        sessionExtraEnv[RECRUITING_STATE_ROOT_ENV] = activeSlot.stateRoot
      }
      if (platform === 'boss') {
        // Item #558 P2-4: ALWAYS pass bound RECRUITING_SLOT_KEY=boss:<accountId> on EVERY BOSS CLI invocation
        // (both primary default and secondary slots). Pass explicit RECRUITING_STATE_ROOT whenever the slot defines
        // an isolated stateRoot (all secondary slots + explicit stateRoot slots); primary default without explicit
        // stateRoot relies on its canonical default `~/.local/state/boss-operations` root (preserving E-MA-01/07).
        if (!sessionExtraEnv[RECRUITING_SLOT_KEY_ENV]) {
          sessionExtraEnv[RECRUITING_SLOT_KEY_ENV] = slotKey
        }
        let bossSessionPath = explicitPlatformSessionPath
        if (!bossSessionPath && !isSecondarySlot && !process.env.BOSS_SESSION_CACHE) {
          const fallbackBoss = defaultPlatformSessionPath('boss')
          try {
            await fs.access(fallbackBoss)
            bossSessionPath = fallbackBoss
          } catch {
            // Do not override workspace `runtime.sessionCache` with a nonexistent fallback file
          }
        }
        if (bossSessionPath && !sessionExtraEnv.BOSS_SESSION_CACHE) {
          sessionExtraEnv.BOSS_SESSION_CACHE = bossSessionPath
        }
        const resolvedBossStateRoot = activeSlot?.stateRoot
          ? path.resolve(expandHomeDir(activeSlot.stateRoot))
          : bossSessionPath
            ? path.dirname(path.resolve(expandHomeDir(bossSessionPath)))
            : this.platformStateRoot
              ? path.join(path.resolve(expandHomeDir(this.platformStateRoot)), 'boss-operations')
              : undefined
        if (resolvedBossStateRoot && !sessionExtraEnv[RECRUITING_STATE_ROOT_ENV]) {
          sessionExtraEnv[RECRUITING_STATE_ROOT_ENV] = resolvedBossStateRoot
        }
      } else if (platform === 'zhilian' && explicitPlatformSessionPath) {
        if (!sessionExtraEnv.ZHILIAN_SESSION_CACHE) {
          sessionExtraEnv.ZHILIAN_SESSION_CACHE = explicitPlatformSessionPath
        }
      } else if (platform === '51job' && explicitPlatformSessionPath) {
        if (!sessionExtraEnv.FIFTYONEJOB_SESSION_FILE) {
          sessionExtraEnv.FIFTYONEJOB_SESSION_FILE = explicitPlatformSessionPath
        }
      }

      const env = buildEnhancedProcessEnv({
        baseEnv: process.env,
        nodeBinaryPath: resolvedNodeBin,
        hrWorkspace: targetWorkspace,
        sessionFilePath:
          platform === 'liepin'
            ? (explicitPlatformSessionPath ?? (!isSecondarySlot ? this.sessionFilePath : undefined))
            : undefined,
        extraEnv: sessionExtraEnv
      })
      if (
        !isSecondarySlot &&
        !activeSlot?.stateRoot &&
        !sessionExtraEnv[RECRUITING_STATE_ROOT_ENV] &&
        !options.extraEnv?.[RECRUITING_STATE_ROOT_ENV]
      ) {
        delete env[RECRUITING_STATE_ROOT_ENV]
      }

      // Hardening 1: Always force RECRUITING_DISALLOW_BOT_CLEAR_HOLD=1 and RECRUITING_DISALLOW_BOT_JOB_WRITE=1
      // on Bot CLI subprocesses. Only the dedicated HR UI recovery chain ("已确认账号正常，解除暂停并重试")
      // may pass humanVerifiedClearHold=true to carry RECRUITING_HUMAN_VERIFIED_CLEAR_HOLD=1 for clear-hold/clear-stop.
      env[RECRUITING_DISALLOW_BOT_JOB_WRITE_ENV] = '1'
      if (allowHumanVerifiedClearHold) {
        delete env[RECRUITING_DISALLOW_BOT_CLEAR_HOLD_ENV]
        env[RECRUITING_HUMAN_VERIFIED_CLEAR_HOLD_ENV] = '1'
      } else {
        env[RECRUITING_DISALLOW_BOT_CLEAR_HOLD_ENV] = '1'
        delete env[RECRUITING_HUMAN_VERIFIED_CLEAR_HOLD_ENV]
      }

      const callerSignal = options.signal ?? this.callerSignalContext.getStore()
      const abortController = new AbortController()
      this.activeAbortControllers.set(slotKey, abortController)
      const effectiveSignal = callerSignal
        ? AbortSignal.any([abortController.signal, callerSignal])
        : abortController.signal
      const budget = this.resolveEffectiveTimeoutBudget(platform, subArgs, options.timeoutMs, {
        strictTimeoutCap: options.strictTimeoutCap,
        isAutoMarkRead: options.isAutoMarkRead
      })
      const effectiveMaxTimeoutMs =
        options.maxTimeoutMs !== undefined
          ? Math.max(budget.timeoutMs, options.maxTimeoutMs)
          : budget.maxTimeoutMs
      const effectiveGracefulKillMs = options.gracefulKillMs ?? this.gracefulKillMs

      // Item #540 P0-3: Final pre-spawn cooldown/clearing gate right before executor invocation
      // after all async prep (auto-heal, pacing, CLI path resolution) so queued/retried commands
      // can NEVER enter the CLI subprocess during clearing or post-clear cooldown.
      if (!isClearHoldCommand) {
        if (this.beforeSpawnSlotHook) {
          await this.beforeSpawnSlotHook(platform, slotKey, cliSubcommand)
        } else if (this.beforeExecuteSlotHook) {
          await this.beforeExecuteSlotHook(platform, slotKey, cliSubcommand)
        }
      }

      // A05: Re-check abort signal right before launching executor; invoke `onDispatched()` ONLY here!
      if (effectiveSignal.aborted) {
        if (this.activeAbortControllers.get(slotKey) === abortController) {
          this.activeAbortControllers.delete(slotKey)
        }
        options.onOutboundIntentResolved?.('blocked_before_dispatch')
        return buildAbortedBeforeDispatchResult(startedAt)
      }

      this.activeCliCounts.set(platform, (this.activeCliCounts.get(platform) ?? 0) + 1)
      let claim: OutboundIntentClaim | undefined
      let claimDispatched = false
      try {
        claim = options.outboundIntent
          ? await claimOutboundIntent(this.hrWorkspace, slotKey, options.outboundIntent)
          : undefined
        if (claim) {
          try {
            // The fsync above can yield. Re-check both independent gates at the final boundary.
            if (this.beforeSpawnSlotHook) await this.beforeSpawnSlotHook(platform, slotKey, cliSubcommand)
            assertTurnMayDispatch()
            if (effectiveSignal.aborted) {
              await claim.abandon()
              options.onOutboundIntentResolved?.('blocked_before_dispatch')
              return buildAbortedBeforeDispatchResult(startedAt)
            }
          } catch (error) {
            await claim.abandon()
            throw error
          }
        }
        claimDispatched = true
        this.lastCliActivityAt.set(platform, Date.now())
        options.onDispatched?.()
        const res = await this.executor({
          binary: resolvedNodeBin,
          args: fullArgs,
          cwd: targetWorkspace,
          env,
          timeoutMs: budget.timeoutMs,
          maxTimeoutMs: effectiveMaxTimeoutMs,
          gracefulKillMs: effectiveGracefulKillMs,
          signal: effectiveSignal
        })

        const payload =
          parseLastJsonObject(res.stdout) ??
          parseLastJsonObject(res.stderr, { ignoreProgressEvents: true })
        const combined = `${res.stdout}\n${res.stderr}`
        const signal = classifyPlatformSignal(
          platform,
          combined,
          res.exitCode,
          payload,
          cliSubcommand
        )
        const { code, message, details, errorMeta, lockDetails } = extractErrorFields(payload)
        const ok = signal.category === 'success'
        const resolvedErrorCode = ok ? null : code || signal.code
        // P1-10: Explicit allowlisted structured error details mapped across data=null,
        // data=undefined, AND non-null object data without leaking raw stderr/credentials!
        const allowlistedErrorDetails: Record<string, unknown> = {}
        if (errorMeta?.field) {
          allowlistedErrorDetails.field = errorMeta.field
        }
        if (errorMeta?.unsupportedFields && errorMeta.unsupportedFields.length > 0) {
          allowlistedErrorDetails.unsupportedFields = errorMeta.unsupportedFields
        }
        if (errorMeta?.unknownFields && errorMeta.unknownFields.length > 0) {
          allowlistedErrorDetails.unknownFields = errorMeta.unknownFields
        }
        if (errorMeta?.allowedFields && errorMeta.allowedFields.length > 0) {
          allowlistedErrorDetails.allowedFields = errorMeta.allowedFields
        }
        if (errorMeta?.missingFields && errorMeta.missingFields.length > 0) {
          allowlistedErrorDetails.missingFields = errorMeta.missingFields
        }
        if (errorMeta?.collisionWarning) {
          allowlistedErrorDetails.collisionWarning = errorMeta.collisionWarning
        }
        if (errorMeta?.stopCategory) {
          allowlistedErrorDetails.stopCategory = errorMeta.stopCategory
        }
        if (errorMeta?.observedStopHash) {
          allowlistedErrorDetails.observedStopHash = errorMeta.observedStopHash
        }
        if (errorMeta?.previousStopHash) {
          allowlistedErrorDetails.previousStopHash = errorMeta.previousStopHash
        }
        if (typeof errorMeta?.stopEscalated === 'boolean') {
          allowlistedErrorDetails.stopEscalated = errorMeta.stopEscalated
        }
        if (errorMeta?.eventId) {
          allowlistedErrorDetails.eventId = errorMeta.eventId
        }
        if (typeof errorMeta?.diagnosticsUnavailable === 'boolean') {
          allowlistedErrorDetails.diagnosticsUnavailable = errorMeta.diagnosticsUnavailable
        }
        if (errorMeta?.diagnosticsError) {
          allowlistedErrorDetails.diagnosticsError = errorMeta.diagnosticsError
        }
        if (errorMeta?.taskId) {
          allowlistedErrorDetails.taskId = errorMeta.taskId
        }
        if (errorMeta?.exportState) {
          allowlistedErrorDetails.exportState = errorMeta.exportState
        }
        if (typeof errorMeta?.accepted === 'boolean') {
          allowlistedErrorDetails.accepted = errorMeta.accepted
        }
        if (typeof errorMeta?.attempts === 'number') {
          allowlistedErrorDetails.attempts = errorMeta.attempts
        }
        if (errorMeta?.lastState) {
          allowlistedErrorDetails.lastState = errorMeta.lastState
        }
        const hasAllowlistedDetails = Object.keys(allowlistedErrorDetails).length > 0
        const hasPayloadData = payload?.data !== undefined && payload?.data !== null
        const fallbackErrorData =
          !ok &&
          !hasPayloadData &&
          (signal.retryable === false || lockDetails || hasAllowlistedDetails)
            ? {
                ...(signal.retryable === false ? { retryable: false } : {}),
                errorCode: resolvedErrorCode,
                ...(signal.remediation ? { remediation: signal.remediation } : {}),
                ...(lockDetails ? { lockDetails } : {}),
                ...(hasAllowlistedDetails
                  ? { details: allowlistedErrorDetails }
                  : details !== undefined && lockDetails
                    ? { details }
                    : {})
              }
            : null
        const resolvedData: unknown = (() => {
          if (hasPayloadData) {
            if (isPlainRecord(payload?.data)) {
              const baseObj = payload.data as Record<string, unknown>
              const patch: Record<string, unknown> = {}
              if (!ok && hasAllowlistedDetails) {
                const existingDetails = isPlainRecord(baseObj.details) ? baseObj.details : {}
                patch.details = { ...existingDetails, ...allowlistedErrorDetails }
              }
              if (!ok && signal.code === 'READ_INCOMPLETE') {
                patch.partial = true
                patch.negativeSelfHealAllowed = false
              }
              return Object.keys(patch).length > 0 ? { ...baseObj, ...patch } : baseObj
            }
            return payload!.data
          }
          return ok ? payload : fallbackErrorData
        })()
        const transportTag =
          !ok && isTransportErrorCodeOrMeta(resolvedErrorCode, errorMeta)
            ? formatSanitizedTransportTag(errorMeta)
            : null
        const rawErrorMsg = ok ? null : redactSecrets(message || signal.chineseReason)
        const enrichedErrorMessage =
          rawErrorMsg && transportTag && !rawErrorMsg.includes(transportTag)
            ? `${rawErrorMsg} ${transportTag}`
            : rawErrorMsg

        const execResult: CliExecutionResult<T> = {
          ok,
          exitCode: res.exitCode,
          category: signal.category,
          data: resolvedData as T | null,
          errorCode: resolvedErrorCode,
          errorMessage: enrichedErrorMessage,
          rawStdout: redactSecrets(res.stdout),
          rawStderr: redactSecrets(res.stderr),
          signal,
          durationMs: Date.now() - startedAt,
          subcommand: cliSubcommand,
          ...(!ok && errorMeta ? { errorMeta } : {})
        }
        const resolution = claim
          ? await claim
              .observe({
                platform,
                ok: execResult.ok,
                exitCode: execResult.exitCode,
                signalCategory: execResult.signal.category,
                errorCode: execResult.errorCode,
                payload,
                data: execResult.data,
                workspaceDir: targetWorkspace
              })
              .catch(() => 'dispatched_unverified' as const)
          : undefined
        if (resolution) {
          options.onOutboundIntentResolved?.(resolution)
        }
        if (!execResult.ok) {
          this.notifyExecutionObserver(platform, execResult, {
            isAutoMarkRead: options.isAutoMarkRead,
            isInternalRecoveryProbe: options.internalRecoveryProbe
          })
        }
        return execResult
      } catch (err) {
        if (claim && claimDispatched) {
          await claim.markUnverified().catch(() => undefined)
          options.onOutboundIntentResolved?.('dispatched_unverified')
        } else if (options.outboundIntent) {
          options.onOutboundIntentResolved?.('blocked_before_dispatch')
        }
        const errorObj = err as Error & { code?: string }
        const isEnoent = errorObj.code === 'ENOENT'
        const normalizedCode = isEnoent ? 'NODE_NOT_FOUND' : errorObj.code || 'CLI_EXECUTION_ERROR'
        if (normalizedCode === 'RETRY_DUPLICATE_OUTBOUND_BLOCKED') this.onDuplicateOutbound?.()
        const elapsedMs = Math.max(0, Date.now() - startedAt)
        const catchErrorMeta: CliErrorMeta | undefined =
          normalizedCode === 'CLI_TIMEOUT' || normalizedCode === 'CLI_ABORTED'
            ? {
                transportCategory: normalizedCode === 'CLI_ABORTED' ? 'aborted' : 'timeout',
                causeCode: normalizedCode,
                elapsedMs,
                timeoutMs: Math.max(0, Math.round(budget.timeoutMs)),
                stage: 'subprocess'
              }
            : undefined
        const message = redactSecrets(errorObj.message || normalizedCode)
        const signal = classifyPlatformSignal(platform, `${normalizedCode}: ${message}`, 1, {
          ok: false,
          error: {
            code: normalizedCode,
            message,
            ...(catchErrorMeta ? { details: catchErrorMeta } : {})
          }
        })
        const catchTag = formatSanitizedTransportTag(catchErrorMeta)
        const baseCatchMsg = signal.chineseReason || message
        const errMessage =
          catchTag && !baseCatchMsg.includes(catchTag) ? `${baseCatchMsg} ${catchTag}` : baseCatchMsg
        const errResult: CliExecutionResult<T> = {
          ok: false,
          exitCode: 1,
          category: signal.category,
          data: null,
          errorCode: normalizedCode,
          errorMessage: errMessage,
          rawStdout: '',
          rawStderr: message,
          signal,
          durationMs: elapsedMs,
          subcommand: cliSubcommand,
          ...(catchErrorMeta ? { errorMeta: catchErrorMeta } : {})
        }
        this.notifyExecutionObserver(platform, errResult, {
          isAutoMarkRead: options.isAutoMarkRead,
          isInternalRecoveryProbe: options.internalRecoveryProbe
        })
        return errResult
      } finally {
        const nextCount = Math.max(0, (this.activeCliCounts.get(platform) ?? 1) - 1)
        if (nextCount === 0) this.activeCliCounts.delete(platform)
        else this.activeCliCounts.set(platform, nextCount)
        this.lastCliActivityAt.set(platform, Date.now())
        if (this.activeAbortControllers.get(slotKey) === abortController) {
          this.activeAbortControllers.delete(slotKey)
        }
      }
    }

    return this.runWithPlatformMutex(slotKey, runTask)
  }
}

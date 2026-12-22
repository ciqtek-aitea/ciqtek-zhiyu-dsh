import { createHash, randomUUID } from 'node:crypto'
import type { Stats } from 'node:fs'
import fs from 'node:fs/promises'
import path from 'node:path'

/**
 * Pinned SHA-256 allowlist for BOSS `chat-mqtt.mjs` protocol implementations that have
 * been live-verified for session coexistence under DSH single-lane slot isolation.
 *
 * Fail-closed invariant: if a future `recruiting-skills` upgrade modifies `chat-mqtt.mjs`
 * and changes its SHA-256, auto-provisioning MUST fail closed until the new protocol code
 * is explicitly live-verified and added here.
 */
export const VERIFIED_BOSS_CHAT_MQTT_SHA256_ALLOWLIST: ReadonlySet<string> = new Set<string>([
  '8c664ac7a55d01c5c95e1ed2b1e87c574945bf2c697a89cfc0d552dd4027e918'
])

export const BASELINE_BOSS_COEXISTENCE_REQUEST_ID = 'boss-coex-verify-1796781355528-2513c053'
export const BOSS_CHAT_COEXISTENCE_FILENAME = 'chat-coexistence-verification.json'

export type BossCoexistenceBlockReason =
  | 'INVALID_USER_ID'
  | 'USER_ID_MISMATCH'
  | 'INVALID_SLOT_KEY'
  | 'SLOT_KEY_MISMATCH'
  | 'INVALID_STATE_ROOT'
  | 'PROTOCOL_SOURCE_UNAVAILABLE'
  | 'PROTOCOL_HASH_NOT_ALLOWLISTED'
  | 'PLATFORM_STOP_PRESENT'
  | 'ACCOUNT_LOCK_PRESENT'
  | 'RECEIPT_SYMLINK_FORBIDDEN'
  | 'RECEIPT_INCOMPLETE_REVIEW_REQUIRED'
  | 'RECEIPT_CONCURRENT_MODIFICATION'
  | 'LEGACY_BRIDGE_BASELINE_UNSUPPORTED'
  | 'WHOAMI_CLIENT_UNAVAILABLE'
  | 'BOSS_COEXISTENCE_UNVERIFIED'
  | 'BOSS_IDENTITY_UNVERIFIED'
  | 'BOSS_SESSION_INVALID'
  | 'ACCOUNT_IDENTITY_MISSING'
  | 'ACCOUNT_IDENTITY_CONFLICT'
  | 'LOGIN_IDENTITY_MISMATCH'
  | 'SESSION_EXPIRED'
  | 'BOSS_RISK_CONFIRMATION_REQUIRED'
  | 'WRITE_FAILED'

const BOSS_SLOT_KEY_RE = /^boss:[A-Za-z0-9][A-Za-z0-9._-]*$/

export function isValidBossSlotKey(value: unknown): value is string {
  return typeof value === 'string' && BOSS_SLOT_KEY_RE.test(value)
}

export interface BossCoexistenceReceiptEvaluation {
  kind: 'live_slot_verified' | 'dsh_protocol_baseline_allowlist' | 'incomplete' | 'invalid'
  allowSend: boolean
  allowMarkRead: boolean
  liveSlotVerified: boolean
  liveSlotSelfTested: boolean
  preserveExisting: boolean
  preserveOriginal: boolean
  missingFields: string[]
}

export type EnsureBossCoexistenceResult =
  | {
      ok: true
      status: 'already_valid' | 'provisioned'
      filePath: string
      userId: string
      protocolSourceSha256: string
      allowSend: boolean
      allowMarkRead: boolean
      liveSlotVerified: boolean
    }
  | {
      ok: false
      status: 'blocked'
      reason: BossCoexistenceBlockReason
      filePath?: string
      actualSha256?: string
      detail?: string
      preservedExisting?: boolean
      allowSend?: boolean
      allowMarkRead?: boolean
      liveSlotVerified?: boolean
      missingFields?: string[]
    }

export interface EnsureBossCoexistenceParams {
  stateRoot: string
  userId: string
  expectedUserId?: string | null
  recruitingSkillsPath: string
  slotKey?: string
  /** Item #558 P2-4: When true (required for all DSH host callers), refuses missing or invalid `slotKey` fail-closed. */
  requireExplicitSlotKey?: boolean
  allowlist?: ReadonlySet<string>
  receiptMode?: 'auto' | 'baseline_allowlist' | 'legacy_compat'
  now?: () => number
  /** Internal test seam invoked right before atomic non-overwriting install to verify race safety. */
  onBeforeAtomicInstall?: () => Promise<void>
}

/**
 * Inspects the active `packages/boss/scripts/bridge.mjs` to determine whether upstream
 * natively recognizes the honest `verificationKind: "dsh_protocol_baseline_allowlist"`
 * receipt schema (without requiring legacy `effectConfirmed`/`historyConfirmed`/`markReadVerified` shims).
 */
export async function supportsProtocolBaselineAllowlistReceipt(
  recruitingSkillsPath: string
): Promise<boolean> {
  const skillsRoot = recruitingSkillsPath.trim()
  if (!skillsRoot) return false
  try {
    const bridgePath = path.join(skillsRoot, 'packages', 'boss', 'scripts', 'bridge.mjs')
    const content = await fs.readFile(bridgePath, 'utf8')
    return content.includes('dsh_protocol_baseline_allowlist')
  } catch {
    return false
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value))
}

function isValidNumericBossUserId(value: string): boolean {
  return /^[1-9]\d*$/.test(value)
}

function isSafeAbsoluteDir(raw: string): boolean {
  const trimmed = raw.trim()
  if (!trimmed || trimmed.includes('\0') || !path.isAbsolute(trimmed)) return false
  const segments = trimmed.split(/[\\/]+/)
  if (segments.includes('..')) return false
  return path.resolve(trimmed) !== path.parse(path.resolve(trimmed)).root
}

async function pathExistsLstat(filePath: string): Promise<Stats | null> {
  try {
    return await fs.lstat(filePath)
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return null
    throw err
  }
}

export async function computeBossChatMqttProtocolHash(
  recruitingSkillsPath: string
): Promise<
  | { ok: true; sha256: string; filePath: string }
  | { ok: false; detail: string }
> {
  const skillsRoot = recruitingSkillsPath.trim()
  if (!skillsRoot) {
    return { ok: false, detail: 'recruitingSkillsPath is empty' }
  }
  const protocolDir = path.join(skillsRoot, 'packages', 'boss', 'protocol')
  const mqttFile = path.join(protocolDir, 'scripts', 'boss', 'lib', 'chat-mqtt.mjs')
  try {
    const stat = await fs.lstat(mqttFile)
    if (!stat.isFile() || stat.isSymbolicLink()) {
      return { ok: false, detail: 'chat-mqtt.mjs is not a regular file' }
    }
    const [realProtocolDir, realMqttFile] = await Promise.all([
      fs.realpath(protocolDir),
      fs.realpath(mqttFile)
    ])
    const rel = path.relative(realProtocolDir, realMqttFile)
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
      return { ok: false, detail: 'chat-mqtt.mjs escaped bundled protocol directory' }
    }
    const content = await fs.readFile(realMqttFile)
    const sha256 = createHash('sha256').update(content).digest('hex')
    return { ok: true, sha256, filePath: realMqttFile }
  } catch (err) {
    return {
      ok: false,
      detail: err instanceof Error ? err.message : String(err)
    }
  }
}

function isNonEmptyTokenString(value: unknown): boolean {
  if (typeof value !== 'string' || value.length === 0 || value !== value.trim()) return false
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code <= 0x20 || code === 0x7f) return false
  }
  return true
}

function isValidIsoTimestamp(value: unknown): boolean {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value === value.trim() &&
    Number.isFinite(Date.parse(value))
  )
}

/**
 * Shared strict validation contract aligned 1:1 with upstream `packages/boss/scripts/bridge.mjs:validateChatCoexistenceReceipt`.
 * Strictly separates "preserve existing receipt on disk" from "allow send / allow markRead / liveSlotVerified".
 */
export function evaluateBossCoexistenceReceipt(
  data: unknown,
  userId: string,
  protocolSourceSha256: string,
  expectedSlotKey?: string,
  options?: { strictSlotKey?: boolean }
): BossCoexistenceReceiptEvaluation {
  if (!isPlainRecord(data)) {
    return {
      kind: 'invalid',
      allowSend: false,
      allowMarkRead: false,
      liveSlotVerified: false,
      liveSlotSelfTested: false,
      preserveExisting: false,
      preserveOriginal: false,
      missingFields: ['root_object']
    }
  }
  // Item #558 P2-4: 1:1 parity with upstream `bridge.mjs:validateChatCoexistenceReceipt`.
  // The host owns the slot; never infer a slot from path or silently fall back when slot binding is enforced.
  // Only legacy standalone installations with NEITHER expectedSlotKey NOR receipt.slotKey bypass slotKey check.
  const hasReceiptSlotKey = Object.prototype.hasOwnProperty.call(data, 'slotKey')
  const enforceSlotKey =
    expectedSlotKey !== undefined || (options?.strictSlotKey === true && hasReceiptSlotKey)
  if (enforceSlotKey) {
    if (!isValidBossSlotKey(expectedSlotKey) || data.slotKey !== expectedSlotKey) {
      return {
        kind: 'incomplete',
        allowSend: false,
        allowMarkRead: false,
        liveSlotVerified: false,
        liveSlotSelfTested: false,
        preserveExisting: true,
        preserveOriginal: true,
        missingFields: ['slotKey']
      }
    }
  }
  // B10: Match upstream `bridge.mjs:validateChatCoexistenceReceipt` 1:1 — NEVER `.trim()`
  // `userId`, `verificationKind`, `protocolSourceSha256`, `verifiedAt`, or request IDs into acceptance!
  const fileUserId =
    typeof data.userId === 'string'
      ? data.userId === data.userId.trim()
        ? data.userId
        : ''
      : typeof data.userId === 'number' && Number.isSafeInteger(data.userId) && data.userId > 0
        ? String(data.userId)
        : ''
  const fileSha = typeof data.protocolSourceSha256 === 'string' ? data.protocolSourceSha256 : ''
  const expectedHashValid =
    typeof protocolSourceSha256 === 'string' && /^[a-f0-9]{64}$/i.test(protocolSourceSha256)
  const rawKind = data.verificationKind
  const verifiedAtOk = isValidIsoTimestamp(data.verifiedAt)

  // Honest baseline allowlist receipt — matches Track 1 bridge.mjs:133-168 1:1
  if (rawKind === 'dsh_protocol_baseline_allowlist') {
    const missing: string[] = []
    if (!isValidNumericBossUserId(fileUserId) || fileUserId !== userId) missing.push('userId')
    if (!expectedHashValid || fileSha !== protocolSourceSha256) missing.push('protocolSourceSha256')
    if (data.liveSlotSelfTested === true) missing.push('contradictory_live_slot_flag')
    if (data.protocolBaselineAllowed !== true) missing.push('protocolBaselineAllowed')
    if (data.dshSingleLaneIsolated !== true) missing.push('dshSingleLaneIsolated')
    if (!isNonEmptyTokenString(data.baselineVerifiedRequestId)) missing.push('baselineVerifiedRequestId')
    if (data.platformStopAbsent !== true) missing.push('platformStopAbsent')
    if (data.accountLockAbsent !== true) missing.push('accountLockAbsent')
    if (!verifiedAtOk) missing.push('verifiedAt')
    if (missing.length === 0) {
      return {
        kind: 'dsh_protocol_baseline_allowlist',
        allowSend: true,
        allowMarkRead: true,
        liveSlotVerified: false,
        liveSlotSelfTested: false,
        preserveExisting: true,
        preserveOriginal: true,
        missingFields: []
      }
    }
    return {
      kind: 'incomplete',
      allowSend: false,
      allowMarkRead: false,
      liveSlotVerified: false,
      liveSlotSelfTested: false,
      preserveExisting: true,
      preserveOriginal: true,
      missingFields: missing
    }
  }

  // Unsupported or whitespace-padded verificationKind fails closed while preserving original file on disk!
  if (rawKind !== undefined && rawKind !== 'live_slot_verified') {
    return {
      kind: 'invalid',
      allowSend: false,
      allowMarkRead: false,
      liveSlotVerified: false,
      liveSlotSelfTested: false,
      preserveExisting: true,
      preserveOriginal: true,
      missingFields: ['unsupported_verification_kind']
    }
  }

  // Genuine live-slot-verified receipt (explicit `live_slot_verified` or legacy pre-530 live receipt)
  // Matches Track 1 bridge.mjs:170-200 1:1
  if (data.liveSlotSelfTested === false) {
    return {
      kind: 'incomplete',
      allowSend: false,
      allowMarkRead: false,
      liveSlotVerified: false,
      liveSlotSelfTested: false,
      preserveExisting: true,
      preserveOriginal: true,
      missingFields: ['contradictory_live_slot_flag']
    }
  }

  const missingSend: string[] = []
  const missingMarkRead: string[] = []
  const idMatch = isValidNumericBossUserId(fileUserId) && fileUserId === userId
  const shaMatch = expectedHashValid && fileSha === protocolSourceSha256
  if (!idMatch) missingSend.push('userId')
  if (!shaMatch) missingSend.push('protocolSourceSha256')
  if (data.platformStopAbsent !== true) missingSend.push('platformStopAbsent')
  if (data.accountLockAbsent !== true) missingSend.push('accountLockAbsent')
  if (!verifiedAtOk) missingSend.push('verifiedAt')
  const baseEvidenceOk =
    idMatch && shaMatch && data.platformStopAbsent === true && data.accountLockAbsent === true && verifiedAtOk

  if (data.verified !== true) missingSend.push('verified')
  if (!isNonEmptyTokenString(data.requestId)) missingSend.push('requestId')
  if (data.effectConfirmed !== true) missingSend.push('effectConfirmed')
  if (data.historyConfirmed !== true) missingSend.push('historyConfirmed')
  if (data.postWhoamiOk !== true) missingSend.push('postWhoamiOk')

  if (data.markReadVerified !== true) missingMarkRead.push('markReadVerified')
  if (!isNonEmptyTokenString(data.markReadRequestId)) missingMarkRead.push('markReadRequestId')
  if (data.markReadBusinessOk !== true) missingMarkRead.push('markReadBusinessOk')

  const sendVerified = baseEvidenceOk && missingSend.length === 0
  const markReadVerified = baseEvidenceOk && missingMarkRead.length === 0
  if (sendVerified && markReadVerified) {
    return {
      kind: 'live_slot_verified',
      allowSend: true,
      allowMarkRead: true,
      liveSlotVerified: true,
      liveSlotSelfTested: true,
      preserveExisting: true,
      preserveOriginal: true,
      missingFields: []
    }
  }

  return {
    kind: 'incomplete',
    allowSend: sendVerified,
    allowMarkRead: markReadVerified,
    liveSlotVerified: sendVerified,
    liveSlotSelfTested: sendVerified,
    preserveExisting: true,
    preserveOriginal: true,
    missingFields: [...missingSend, ...missingMarkRead]
  }
}

/**
 * Ensures `<stateRoot>/chat-coexistence-verification.json` exists with strict 0600 permissions
 * for a verified BOSS account slot (`default` or `slots/slot-N`), ONLY when:
 *  1. `userId` is pure numeric (and matches `expectedUserId` if provided),
 *  2. bundled `chat-mqtt.mjs` SHA-256 strictly matches `VERIFIED_BOSS_CHAT_MQTT_SHA256_ALLOWLIST`,
 *  3. neither `platform-stop.json` nor `account.lock` exists in `stateRoot`, and
 *  4. target path is NOT a symlink (never overwrites symlinks, never modifies an already-valid receipt).
 */
export async function ensureBossChatCoexistenceReceiptForSlot(
  params: EnsureBossCoexistenceParams
): Promise<EnsureBossCoexistenceResult> {
  const cleanUserId = String(params.userId ?? '').trim()
  if (!isValidNumericBossUserId(cleanUserId)) {
    return { ok: false, status: 'blocked', reason: 'INVALID_USER_ID' }
  }
  const cleanExpected = params.expectedUserId !== undefined && params.expectedUserId !== null
    ? String(params.expectedUserId).trim()
    : ''
  if (cleanExpected && cleanExpected !== cleanUserId) {
    return {
      ok: false,
      status: 'blocked',
      reason: 'USER_ID_MISMATCH',
      detail: `expectedUserId=${cleanExpected} !== userId=${cleanUserId}`
    }
  }

  if (!isSafeAbsoluteDir(params.stateRoot)) {
    return { ok: false, status: 'blocked', reason: 'INVALID_STATE_ROOT' }
  }
  if (params.slotKey !== undefined && !isValidBossSlotKey(params.slotKey)) {
    return {
      ok: false,
      status: 'blocked',
      reason: 'INVALID_SLOT_KEY',
      detail: `非法 BOSS 槽位标识 slotKey=${String(params.slotKey)}，必须形如 boss:<accountId>（如 boss:default 或 boss:slot-2）。`
    }
  }
  if (params.requireExplicitSlotKey === true && !isValidBossSlotKey(params.slotKey)) {
    return {
      ok: false,
      status: 'blocked',
      reason: 'INVALID_SLOT_KEY',
      detail: '缺少显式绑定的 BOSS 槽位标识（RECRUITING_SLOT_KEY=boss:<accountId>），已 fail-closed 拒绝签发或授权共存收据。'
    }
  }
  const resolvedStateRoot = path.resolve(params.stateRoot.trim())
  const receiptPath = path.join(resolvedStateRoot, BOSS_CHAT_COEXISTENCE_FILENAME)

  const hashRes = await computeBossChatMqttProtocolHash(params.recruitingSkillsPath)
  if (!hashRes.ok) {
    return {
      ok: false,
      status: 'blocked',
      reason: 'PROTOCOL_SOURCE_UNAVAILABLE',
      filePath: receiptPath,
      detail: hashRes.detail
    }
  }

  const allowlist = params.allowlist ?? VERIFIED_BOSS_CHAT_MQTT_SHA256_ALLOWLIST
  if (!allowlist.has(hashRes.sha256)) {
    return {
      ok: false,
      status: 'blocked',
      reason: 'PROTOCOL_HASH_NOT_ALLOWLISTED',
      filePath: receiptPath,
      actualSha256: hashRes.sha256,
      detail: `BOSS chat-mqtt.mjs SHA-256 (${hashRes.sha256}) 不在已实测白名单内，已 fail-closed 拒绝自动装配。`
    }
  }

  // Check stateRoot safety preconditions (refuse symlink stateRoot, platform-stop.json, account.lock)
  try {
    const rootStat = await pathExistsLstat(resolvedStateRoot)
    if (rootStat) {
      if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
        return {
          ok: false,
          status: 'blocked',
          reason: 'INVALID_STATE_ROOT',
          filePath: receiptPath
        }
      }
      const [stopStat, lockStat] = await Promise.all([
        pathExistsLstat(path.join(resolvedStateRoot, 'platform-stop.json')),
        pathExistsLstat(path.join(resolvedStateRoot, 'account.lock'))
      ])
      if (stopStat) {
        return {
          ok: false,
          status: 'blocked',
          reason: 'PLATFORM_STOP_PRESENT',
          filePath: receiptPath
        }
      }
      if (lockStat) {
        return {
          ok: false,
          status: 'blocked',
          reason: 'ACCOUNT_LOCK_PRESENT',
          filePath: receiptPath
        }
      }
    }

    const requestedMode = params.receiptMode ?? 'auto'
    const bridgeSupportsBaseline =
      requestedMode === 'baseline_allowlist'
        ? true
        : requestedMode === 'legacy_compat'
          ? false
          : await supportsProtocolBaselineAllowlistReceipt(params.recruitingSkillsPath)

    // Snapshot file identity before validation so concurrent live receipts arriving mid-flight are NEVER clobbered
    const existingStat = await pathExistsLstat(receiptPath)
    let existingRawContent: string | null = null
    if (existingStat) {
      if (existingStat.isSymbolicLink()) {
        return {
          ok: false,
          status: 'blocked',
          reason: 'RECEIPT_SYMLINK_FORBIDDEN',
          filePath: receiptPath,
          allowSend: false,
          allowMarkRead: false,
          liveSlotVerified: false
        }
      }
      const modeOk = process.platform === 'win32' || (existingStat.mode & 0o077) === 0
      if (existingStat.isFile()) {
        try {
          existingRawContent = await fs.readFile(receiptPath, 'utf8')
          const parsed = JSON.parse(existingRawContent) as unknown
          const evaluation = evaluateBossCoexistenceReceipt(
            parsed,
            cleanUserId,
            hashRes.sha256,
            params.slotKey,
            { strictSlotKey: params.requireExplicitSlotKey === true }
          )
          if (evaluation.allowSend && evaluation.allowMarkRead && modeOk) {
            // If legacy bridge doesn't recognize baseline_allowlist, only a genuine live_slot_verified receipt passes!
            if (evaluation.kind === 'dsh_protocol_baseline_allowlist' && !bridgeSupportsBaseline) {
              return {
                ok: false,
                status: 'blocked',
                reason: 'LEGACY_BRIDGE_BASELINE_UNSUPPORTED',
                filePath: receiptPath,
                preservedExisting: true,
                allowSend: false,
                allowMarkRead: false,
                liveSlotVerified: false,
                detail:
                  '当前生效的 BOSS bridge 不支持 dsh_protocol_baseline_allowlist 收据，禁止补造实测字段；请升级 recruiting-skills 或提供同槽实测收据。'
              }
            }
            return {
              ok: true,
              status: 'already_valid',
              filePath: receiptPath,
              userId: cleanUserId,
              protocolSourceSha256: hashRes.sha256,
              allowSend: evaluation.allowSend,
              allowMarkRead: evaluation.allowMarkRead,
              liveSlotVerified: evaluation.liveSlotVerified
            }
          }
          // Item #558 P2-4: Cross-slot or unilateral missing slotKey mismatch MUST preserve original
          // receipt on disk and fail closed with actionable remediation (NEVER rewrite old receipt!).
          if (evaluation.preserveExisting && evaluation.missingFields.includes('slotKey')) {
            const actualSlot =
              typeof (parsed as Record<string, unknown>)?.slotKey === 'string'
                ? String((parsed as Record<string, unknown>).slotKey)
                : '(未写入 slotKey)'
            return {
              ok: false,
              status: 'blocked',
              reason: 'SLOT_KEY_MISMATCH',
              filePath: receiptPath,
              preservedExisting: true,
              allowSend: false,
              allowMarkRead: false,
              liveSlotVerified: false,
              missingFields: ['slotKey'],
              detail: `已有共存收据槽位不匹配（文件记录=${actualSlot}，当前槽位=${params.slotKey ?? '未提供'}），已原样保留旧凭证并安全阻断；严禁改写旧凭证，请确认无风控与写锁后按既有正规复验流程归档旧收据并在当前槽位重新核验。`
            }
          }
          // P1-07: Separate "preserve existing file" from "allow execution":
          // Malformed or incomplete receipt on disk is PRESERVED for manual review & BLOCKED (never returned as already_valid, never silently overwritten!).
          if (evaluation.preserveExisting) {
            return {
              ok: false,
              status: 'blocked',
              reason: 'RECEIPT_INCOMPLETE_REVIEW_REQUIRED',
              filePath: receiptPath,
              preservedExisting: true,
              allowSend: false,
              allowMarkRead: false,
              liveSlotVerified: false,
              missingFields: evaluation.missingFields,
              detail: `已有共存收据字段不完整或归属/权限不符（缺少/不符: ${evaluation.missingFields.join(', ') || 'mode_0600'}），已保留原件并阻断运行，请人工复核。`
            }
          }
        } catch {
          // Unparseable JSON receipt on disk: preserve file and block for audit rather than silently overwriting!
          return {
            ok: false,
            status: 'blocked',
            reason: 'RECEIPT_INCOMPLETE_REVIEW_REQUIRED',
            filePath: receiptPath,
            preservedExisting: true,
            allowSend: false,
            allowMarkRead: false,
            liveSlotVerified: false,
            missingFields: ['valid_json'],
            detail: '已有共存收据 JSON 损坏，已保留原件并阻断运行，请人工复核。'
          }
        }
      }
    }

    // P1-07: NEVER fabricate liveSlotVerified/effectConfirmed/historyConfirmed/markReadVerified in legacy_compat mode!
    if (!bridgeSupportsBaseline) {
      return {
        ok: false,
        status: 'blocked',
        reason: 'LEGACY_BRIDGE_BASELINE_UNSUPPORTED',
        filePath: receiptPath,
        allowSend: false,
        allowMarkRead: false,
        liveSlotVerified: false,
        detail:
          '当前 BOSS bridge 仅接受实测收据且不支持 dsh_protocol_baseline_allowlist，已 fail-closed 拒绝补造实测证据；请升级 recruiting-skills 或完成同槽实测。'
      }
    }

    await fs.mkdir(resolvedStateRoot, { recursive: true, mode: 0o700 })
    if (process.platform !== 'win32') {
      await fs.chmod(resolvedStateRoot, 0o700).catch(() => undefined)
    }

    const nowIso = new Date((params.now ?? Date.now)()).toISOString()
    const slotKey = (params.slotKey?.trim() || 'boss:default').slice(0, 64)
    const slotSafe = slotKey.replace(/[^a-zA-Z0-9._-]+/g, '-').slice(0, 32) || 'boss-default'
    const shortHash = hashRes.sha256.slice(0, 12)

    const payload: Record<string, unknown> = {
      userId: cleanUserId,
      protocolSourceSha256: hashRes.sha256,
      verificationKind: 'dsh_protocol_baseline_allowlist',
      protocolBaselineAllowed: true,
      dshSingleLaneIsolated: true,
      liveSlotSelfTested: false,
      liveSlotVerified: false,
      requestId: `dsh-coex-${slotSafe}-${cleanUserId}-${shortHash}`,
      postWhoamiOk: true,
      platformStopAbsent: true,
      accountLockAbsent: true,
      verifiedAt: nowIso,
      provisioningMode: 'dsh-verified-protocol-allowlist',
      baselineVerifiedRequestId: BASELINE_BOSS_COEXISTENCE_REQUEST_ID,
      liveEvidence: {
        slotSendSelfTested: false,
        slotHistoryReadbackSelfTested: false,
        slotMarkReadSelfTested: false,
        baselineRequestId: BASELINE_BOSS_COEXISTENCE_REQUEST_ID
      },
      slotKey
    }

    const serializedPayload = `${JSON.stringify(payload, null, 2)}\n`
    const tmpPath = path.join(
      resolvedStateRoot,
      `.${BOSS_CHAT_COEXISTENCE_FILENAME}.${randomUUID()}.tmp`
    )
    const handleConcurrentTargetExists = async (): Promise<EnsureBossCoexistenceResult> => {
      const concurrentStat = await pathExistsLstat(receiptPath)
      if (concurrentStat?.isSymbolicLink()) {
        return {
          ok: false,
          status: 'blocked',
          reason: 'RECEIPT_SYMLINK_FORBIDDEN',
          filePath: receiptPath,
          allowSend: false,
          allowMarkRead: false,
          liveSlotVerified: false
        }
      }
      const concurrentModeOk =
        !concurrentStat || process.platform === 'win32' || (concurrentStat.mode & 0o077) === 0
      if (concurrentStat?.isFile()) {
        try {
          const concurrentRaw = await fs.readFile(receiptPath, 'utf8')
          const concurrentEval = evaluateBossCoexistenceReceipt(
            JSON.parse(concurrentRaw) as unknown,
            cleanUserId,
            hashRes.sha256,
            params.slotKey,
            { strictSlotKey: params.requireExplicitSlotKey === true }
          )
          if (concurrentEval.allowSend && concurrentEval.allowMarkRead && concurrentModeOk) {
            return {
              ok: true,
              status: 'already_valid',
              filePath: receiptPath,
              userId: cleanUserId,
              protocolSourceSha256: hashRes.sha256,
              allowSend: concurrentEval.allowSend,
              allowMarkRead: concurrentEval.allowMarkRead,
              liveSlotVerified: concurrentEval.liveSlotVerified
            }
          }
        } catch {
          // Fall through to blocked concurrent modification preserving original on disk
        }
      }
      return {
        ok: false,
        status: 'blocked',
        reason: 'RECEIPT_CONCURRENT_MODIFICATION',
        filePath: receiptPath,
        preservedExisting: true,
        allowSend: false,
        allowMarkRead: false,
        liveSlotVerified: false,
        detail: '写入共存收据时目标文件已存在（并发写入），已保留原件并停止覆盖。'
      }
    }

    try {
      await fs.writeFile(tmpPath, serializedPayload, {
        encoding: 'utf8',
        mode: 0o600,
        flag: 'wx'
      })
      if (process.platform !== 'win32') {
        await fs.chmod(tmpPath, 0o600)
      }
      if (params.onBeforeAtomicInstall) {
        await params.onBeforeAtomicInstall()
      }
      // B10: Atomic non-overwriting install (`fs.link` fails atomically with EEXIST without
      // touching any concurrent live receipt written right before install!). NEVER use
      // check-then-rename for baseline provisioning.
      try {
        await fs.link(tmpPath, receiptPath)
      } catch (linkErr) {
        const code = (linkErr as NodeJS.ErrnoException)?.code
        if (code === 'EEXIST') {
          return await handleConcurrentTargetExists()
        }
        if (code === 'ENOTSUP' || code === 'EPERM' || code === 'EXDEV') {
          try {
            await fs.writeFile(receiptPath, serializedPayload, {
              encoding: 'utf8',
              mode: 0o600,
              flag: 'wx'
            })
            if (process.platform !== 'win32') {
              await fs.chmod(receiptPath, 0o600)
            }
          } catch (wxErr) {
            if ((wxErr as NodeJS.ErrnoException)?.code === 'EEXIST') {
              return await handleConcurrentTargetExists()
            }
            throw wxErr
          }
        } else {
          throw linkErr
        }
      }
    } finally {
      await fs.unlink(tmpPath).catch(() => undefined)
    }

    return {
      ok: true,
      status: 'provisioned',
      filePath: receiptPath,
      userId: cleanUserId,
      protocolSourceSha256: hashRes.sha256,
      allowSend: true,
      allowMarkRead: true,
      liveSlotVerified: false
    }
  } catch (err) {
    return {
      ok: false,
      status: 'blocked',
      reason: 'WRITE_FAILED',
      filePath: receiptPath,
      detail: err instanceof Error ? err.message : String(err)
    }
  }
}

export interface ExistingBossCoexistenceCheck {
  exists: boolean
  ok: boolean
  reason?:
    | 'SLOT_KEY_MISMATCH'
    | 'INVALID_SLOT_KEY'
    | 'USER_ID_MISMATCH'
    | 'RECEIPT_INCOMPLETE_REVIEW_REQUIRED'
    | 'RECEIPT_SYMLINK_FORBIDDEN'
  detail?: string
  filePath: string
}

/**
 * Item #558 Section 5: Pure read-only check of any on-disk `chat-coexistence-verification.json`
 * for slotKey / userId / symlink / JSON integrity WITHOUT requiring `chat-mqtt.mjs` to be present
 * and WITHOUT modifying or creating the file.
 */
export async function inspectExistingBossCoexistenceReceiptForSlot(params: {
  stateRoot: string
  slotKey?: string | null
  expectedUserId?: string | null
}): Promise<ExistingBossCoexistenceCheck> {
  const resolvedStateRoot = path.resolve(params.stateRoot.trim())
  const receiptPath = path.join(resolvedStateRoot, BOSS_CHAT_COEXISTENCE_FILENAME)
  const stat = await pathExistsLstat(receiptPath)
  if (!stat) {
    return { exists: false, ok: true, filePath: receiptPath }
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    return {
      exists: true,
      ok: false,
      reason: 'RECEIPT_SYMLINK_FORBIDDEN',
      detail: 'BOSS 共存收据文件为符号链接或非普通文件，已阻断运行并保留原件。',
      filePath: receiptPath
    }
  }
  const cleanSlotKey = typeof params.slotKey === 'string' ? params.slotKey.trim() : ''
  if (cleanSlotKey && !isValidBossSlotKey(cleanSlotKey)) {
    return {
      exists: true,
      ok: false,
      reason: 'INVALID_SLOT_KEY',
      detail: `当前槽位标识无效（${cleanSlotKey}），已保留原共存收据并阻断。`,
      filePath: receiptPath
    }
  }
  let parsed: Record<string, unknown> | null = null
  try {
    const raw = await fs.readFile(receiptPath, 'utf8')
    const obj = JSON.parse(raw) as unknown
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
      throw new Error('not_object')
    }
    parsed = obj as Record<string, unknown>
  } catch {
    return {
      exists: true,
      ok: false,
      reason: 'RECEIPT_INCOMPLETE_REVIEW_REQUIRED',
      detail: '已有 BOSS 共存收据 JSON 损坏，已原样保留并阻断运行。',
      filePath: receiptPath
    }
  }
  const fileSlotKey = typeof parsed.slotKey === 'string' ? parsed.slotKey.trim() : ''
  if (cleanSlotKey && (!fileSlotKey || fileSlotKey !== cleanSlotKey)) {
    return {
      exists: true,
      ok: false,
      reason: 'SLOT_KEY_MISMATCH',
      detail: `已有 BOSS 共存收据槽位不匹配（文件=${fileSlotKey || '(未写入 slotKey)'}，当前槽位=${cleanSlotKey}），已原样保留旧凭证并阻断；请走正规复验流程重新核验。`,
      filePath: receiptPath
    }
  }
  const cleanExpectedUserId =
    params.expectedUserId !== undefined && params.expectedUserId !== null
      ? String(params.expectedUserId).trim()
      : ''
  const fileUserId = parsed.userId != null ? String(parsed.userId).trim() : ''
  if (cleanExpectedUserId && (!fileUserId || fileUserId !== cleanExpectedUserId)) {
    return {
      exists: true,
      ok: false,
      reason: 'USER_ID_MISMATCH',
      detail: `已有 BOSS 共存收据账号归属不匹配，已原样保留旧凭证并阻断运行。`,
      filePath: receiptPath
    }
  }
  return { exists: true, ok: true, filePath: receiptPath }
}

export type ReverifyBossCoexistenceResult = EnsureBossCoexistenceResult & {
  archivedReceiptPath?: string | null
  auditRecordPath?: string | null
  previousSlotKey?: string | null
}

/**
 * Explicit, audited re-verification entry point for a BOSS slot whose on-disk
 * `chat-coexistence-verification.json` is mismatched (e.g. legacy missing `slotKey` or
 * secondary slot mis-bound to `boss:default`).
 *
 * Security invariants:
 * - Ordinary `send`/`mark-read` NEVER call this; only the explicit re-verification flow may invoke it.
 * - Strictly requires valid explicit `slotKey=boss:<accountId>`, numeric `userId === expectedUserId`,
 *   allowlisted `chat-mqtt.mjs` SHA-256, baseline-capable bridge, NO symlink, NO `platform-stop.json`,
 *   and NO `account.lock`.
 * - Byte-for-byte archives any existing mismatched receipt into `<stateRoot>/resolved/` with 0600
 *   permissions PLUS an immutable audit record BEFORE issuing the fresh slot-bound receipt.
 * - NEVER forges `liveSlotSelfTested: true` and NEVER touches sibling slots.
 */
export async function reverifyBossChatCoexistenceReceiptForSlot(
  params: EnsureBossCoexistenceParams & { reason?: string; actor?: string }
): Promise<ReverifyBossCoexistenceResult> {
  const cleanUserId = String(params.userId ?? '').trim()
  if (!isValidNumericBossUserId(cleanUserId)) {
    return { ok: false, status: 'blocked', reason: 'INVALID_USER_ID' }
  }
  const cleanExpected =
    params.expectedUserId !== undefined && params.expectedUserId !== null
      ? String(params.expectedUserId).trim()
      : ''
  if (cleanExpected && cleanExpected !== cleanUserId) {
    return {
      ok: false,
      status: 'blocked',
      reason: 'USER_ID_MISMATCH',
      detail: `expectedUserId=${cleanExpected} !== userId=${cleanUserId}`
    }
  }
  if (!isValidBossSlotKey(params.slotKey)) {
    return {
      ok: false,
      status: 'blocked',
      reason: 'INVALID_SLOT_KEY',
      detail: '正规复验必须提供显式合法槽位 RECRUITING_SLOT_KEY=boss:<accountId>。'
    }
  }
  if (!isSafeAbsoluteDir(params.stateRoot)) {
    return { ok: false, status: 'blocked', reason: 'INVALID_STATE_ROOT' }
  }

  // First check normal ensure path: if already valid or absent (and all preconditions pass), completes directly!
  const initial = await ensureBossChatCoexistenceReceiptForSlot({
    ...params,
    requireExplicitSlotKey: true
  })
  if (initial.ok) {
    return initial
  }
  // Only mismatched/incomplete receipts may proceed to audited archive-and-reverify;
  // risk holds, locks, symlinks, hash mismatches, and legacy unsupported bridges stay strictly blocked!
  if (
    initial.reason !== 'SLOT_KEY_MISMATCH' &&
    initial.reason !== 'RECEIPT_INCOMPLETE_REVIEW_REQUIRED'
  ) {
    return initial
  }

  const resolvedStateRoot = path.resolve(params.stateRoot.trim())
  const receiptPath = path.join(resolvedStateRoot, BOSS_CHAT_COEXISTENCE_FILENAME)

  // Verify bridge supports honest baseline allowlist BEFORE archiving the old file!
  const requestedMode = params.receiptMode ?? 'auto'
  const bridgeSupportsBaseline =
    requestedMode === 'baseline_allowlist'
      ? true
      : requestedMode === 'legacy_compat'
        ? false
        : await supportsProtocolBaselineAllowlistReceipt(params.recruitingSkillsPath)
  if (!bridgeSupportsBaseline) {
    return {
      ok: false,
      status: 'blocked',
      reason: 'LEGACY_BRIDGE_BASELINE_UNSUPPORTED',
      filePath: receiptPath,
      preservedExisting: true,
      detail: '当前 BOSS bridge 不支持基准共存收据，已保留旧凭证并拒绝复验替换。'
    }
  }

  try {
    const existingStat = await pathExistsLstat(receiptPath)
    if (!existingStat || existingStat.isSymbolicLink() || !existingStat.isFile()) {
      return {
        ok: false,
        status: 'blocked',
        reason: existingStat?.isSymbolicLink() ? 'RECEIPT_SYMLINK_FORBIDDEN' : 'WRITE_FAILED',
        filePath: receiptPath
      }
    }
    const rawOld = await fs.readFile(receiptPath, 'utf8')
    let previousSlotKey: string | null = null
    try {
      const parsedOld = JSON.parse(rawOld) as Record<string, unknown> | null
      if (parsedOld && typeof parsedOld.slotKey === 'string' && parsedOld.slotKey.trim()) {
        previousSlotKey = parsedOld.slotKey.trim()
      }
    } catch {
      previousSlotKey = null
    }

    const nowIso = (params.now ? new Date(params.now()) : new Date()).toISOString()
    const stamp = nowIso.replace(/[:.]/g, '-')
    const resolvedDir = path.join(resolvedStateRoot, 'resolved')
    await fs.mkdir(resolvedDir, { recursive: true, mode: 0o700 })
    if (process.platform !== 'win32') {
      await fs.chmod(resolvedDir, 0o700).catch(() => undefined)
    }
    const archivedReceiptPath = path.join(
      resolvedDir,
      `chat-coexistence-verification.archived-${stamp}-${randomUUID().slice(0, 6)}.json`
    )
    const auditRecordPath = path.join(
      resolvedDir,
      `chat-coexistence-reverify-audit-${stamp}-${randomUUID().slice(0, 6)}.json`
    )

    // Step 1: Byte-for-byte archive original receipt (wx + 0600) BEFORE removing old file
    await fs.writeFile(archivedReceiptPath, rawOld, { encoding: 'utf8', mode: 0o600, flag: 'wx' })
    if (process.platform !== 'win32') {
      await fs.chmod(archivedReceiptPath, 0o600).catch(() => undefined)
    }

    // Step 2: Remove old mismatched file and invoke canonical ensure path to issue fresh slot-bound receipt
    await fs.unlink(receiptPath)
    const reissued = await ensureBossChatCoexistenceReceiptForSlot({
      ...params,
      requireExplicitSlotKey: true
    })
    if (!reissued.ok) {
      // Best-effort restore archived original if reissue unexpectedly blocked
      await fs.writeFile(receiptPath, rawOld, { encoding: 'utf8', mode: 0o600, flag: 'wx' }).catch(() => undefined)
      return {
        ...reissued,
        archivedReceiptPath,
        previousSlotKey
      }
    }

    // Step 3: Write immutable audit record documenting archive + re-verification
    const auditPayload = {
      schemaVersion: 1,
      reverifiedAt: nowIso,
      actor: params.actor ?? 'dsh-host-reverify',
      reason: params.reason ?? 'slot_key_mismatch_reverify',
      slotKey: params.slotKey,
      previousSlotKey,
      archivedReceiptPath,
      newReceiptPath: receiptPath,
      protocolSourceSha256: reissued.protocolSourceSha256 ?? null,
      liveSlotVerified: reissued.liveSlotVerified === true
    }
    await fs.writeFile(auditRecordPath, `${JSON.stringify(auditPayload, null, 2)}\n`, {
      encoding: 'utf8',
      mode: 0o600,
      flag: 'wx'
    })
    if (process.platform !== 'win32') {
      await fs.chmod(auditRecordPath, 0o600).catch(() => undefined)
    }

    return {
      ...reissued,
      archivedReceiptPath,
      auditRecordPath,
      previousSlotKey
    }
  } catch (err) {
    return {
      ok: false,
      status: 'blocked',
      reason: 'WRITE_FAILED',
      filePath: receiptPath,
      detail: err instanceof Error ? err.message : String(err)
    }
  }
}

export interface AuthoritativeWhoamiValidationOptions {
  expectedUserId?: string | null
  requireNonEmptyIdentity?: boolean
  requireNumericBossUserId?: boolean
}

export interface AuthoritativeWhoamiValidationResult {
  ok: boolean
  accountId: string | null
  accountName: string | null
  companyId: string | null
  companyName: string | null
  reasonCode:
    | 'ACCOUNT_IDENTITY_MISSING'
    | 'ACCOUNT_IDENTITY_CONFLICT'
    | 'BOSS_IDENTITY_UNVERIFIED'
    | 'BOSS_SESSION_INVALID'
    | 'SESSION_EXPIRED'
    | 'BOSS_RISK_CONFIRMATION_REQUIRED'
    | 'LOGIN_IDENTITY_MISMATCH'
    | null
  detail: string | null
  isAuthLost: boolean
  isRiskBlocked: boolean
}

function deniesAuthoritativeSuccess(value: unknown): boolean {
  if (value === false || value === 0) return true
  if (typeof value === 'string') {
    const trimmed = value.trim().toLowerCase()
    if (trimmed === 'false' || trimmed === '0') return true
  }
  return false
}

function hasWhoamiRestrictionFlag(platform: string, obj: Record<string, unknown>): boolean {
  for (const [key, value] of Object.entries(obj)) {
    const isRiskKey =
      /^(?:risk|riskHold|onHold|platformStopPresent)$/i.test(key) ||
      (platform === 'boss'
        ? /captcha|challenge|verifyRequired|needVerify|restricted|banned|rateLimited/i.test(key)
        : /^(?:captcha|challenge|verifyRequired|needVerify|restricted|banned|rateLimited)$/i.test(key))
    if (!isRiskKey) continue
    if (
      value !== false &&
      value !== 0 &&
      value !== '0' &&
      value !== '' &&
      value !== null &&
      value !== undefined
    ) {
      return true
    }
  }
  return false
}

function pickFirstStringField(
  containers: Array<Record<string, unknown>>,
  keys: readonly string[]
): string | null {
  for (const container of containers) {
    for (const key of keys) {
      const val = container[key]
      if (typeof val === 'string' && val.trim().length > 0) return val.trim()
      if (typeof val === 'number' && Number.isFinite(val)) return String(val)
    }
  }
  return null
}

/**
 * Unified fail-closed authoritative `whoami` payload validator shared by CLI runner,
 * coordinator sync/reverify/AI-entry, and coexistence issuance (Item #558).
 */
export function validateAuthoritativeWhoamiPayload(
  platform: string,
  rawData: unknown,
  options: AuthoritativeWhoamiValidationOptions = {}
): AuthoritativeWhoamiValidationResult {
  const isBoss = platform === 'boss'
  const fail = (
    reasonCode: NonNullable<AuthoritativeWhoamiValidationResult['reasonCode']>,
    detail: string,
    flags: { isAuthLost?: boolean; isRiskBlocked?: boolean } = {}
  ): AuthoritativeWhoamiValidationResult => ({
    ok: false,
    accountId: null,
    accountName: null,
    companyId: null,
    companyName: null,
    reasonCode,
    detail,
    isAuthLost: flags.isAuthLost === true,
    isRiskBlocked: flags.isRiskBlocked === true
  })

  if (!isPlainRecord(rawData)) {
    return fail(
      'ACCOUNT_IDENTITY_MISSING',
      `${isBoss ? 'BOSS直聘' : '平台'}身份核验返回为空或结构异常，已拒绝本次操作并保留原有状态。`,
      { isAuthLost: true }
    )
  }

  const root = rawData
  const identitySub = isPlainRecord(root.identity) ? root.identity : null
  const userSub = isPlainRecord(root.user) ? root.user : null
  const rawSub = isPlainRecord(root.raw) ? root.raw : null
  const zpDataSub = isPlainRecord(root.zpData)
    ? root.zpData
    : isPlainRecord(rawSub?.zpData)
      ? (rawSub.zpData as Record<string, unknown>)
      : null
  const probedStopSub = isPlainRecord(root.probedSessionStop) ? root.probedSessionStop : null

  const allContainers = [root, identitySub, userSub, rawSub, zpDataSub].filter(
    (c): c is Record<string, unknown> => Boolean(c)
  )

  for (const container of allContainers) {
    if (hasWhoamiRestrictionFlag(platform, container)) {
      return fail(
        'BOSS_RISK_CONFIRMATION_REQUIRED',
        `${isBoss ? 'BOSS直聘' : '平台'}身份核验返回风控/验证限制信号，已拒绝提交并保留暂停状态。`,
        { isRiskBlocked: true }
      )
    }
  }

  const rawStopCategory = pickFirstStringField(
    probedStopSub ? [root, probedStopSub] : [root],
    ['stopCategory']
  )?.toLowerCase()
  if (rawStopCategory && rawStopCategory !== 'session_expired') {
    return fail(
      'BOSS_RISK_CONFIRMATION_REQUIRED',
      `${isBoss ? 'BOSS直聘' : '平台'}停机分类为非会话过期（${rawStopCategory}），已拒绝自动恢复并保留暂停状态。`,
      { isRiskBlocked: true }
    )
  }

  for (const container of allContainers) {
    if (
      deniesAuthoritativeSuccess(container.isLoggedIn) ||
      deniesAuthoritativeSuccess(container.loggedIn) ||
      deniesAuthoritativeSuccess(container.authenticated)
    ) {
      return fail(
        isBoss ? 'BOSS_SESSION_INVALID' : 'SESSION_EXPIRED',
        `${isBoss ? 'BOSS直聘' : '平台'}身份核验明确返回未登录状态，已拒绝提交或替换既有凭证。`,
        { isAuthLost: true }
      )
    }
    if (
      deniesAuthoritativeSuccess(container.success) ||
      deniesAuthoritativeSuccess(container.isSuccess) ||
      deniesAuthoritativeSuccess(container.ok) ||
      deniesAuthoritativeSuccess(container.businessOk) ||
      container.blocked === true ||
      (typeof container.status === 'string' && container.status.trim().toLowerCase() === 'blocked')
    ) {
      return fail(
        isBoss ? 'BOSS_IDENTITY_UNVERIFIED' : 'SESSION_EXPIRED',
        `${isBoss ? 'BOSS直聘' : '平台'}身份核验未通过权威成功校验，已拒绝提交并保留原有状态。`,
        { isAuthLost: true }
      )
    }
    if (isBoss && container.code !== undefined && container.code !== null && container.code !== '') {
      const numCode = Number(container.code)
      if (!Number.isFinite(numCode) || numCode !== 0) {
        return fail(
          'BOSS_SESSION_INVALID',
          `BOSS直聘身份核验业务码异常（code=${String(container.code)}），已拒绝提交并保留原有状态。`,
          { isAuthLost: true }
        )
      }
    }
  }

  const idContainers = [root, identitySub, userSub, ...(isBoss && zpDataSub ? [zpDataSub] : [])].filter(
    (c): c is Record<string, unknown> => Boolean(c)
  )
  const idKeys = ['accountId', 'userId', 'id', 'uid', 'hruid'] as const
  const distinctIds = new Set<string>()
  let hasExplicitInvalidId = false

  for (const container of idContainers) {
    for (const key of idKeys) {
      if (!Object.prototype.hasOwnProperty.call(container, key)) continue
      const val = container[key]
      if (val === undefined) continue
      if (val === null) {
        if (isBoss) hasExplicitInvalidId = true
        continue
      }
      if (typeof val === 'number') {
        if (!Number.isFinite(val) || (isBoss && !Number.isSafeInteger(val))) {
          hasExplicitInvalidId = true
          continue
        }
        distinctIds.add(String(val))
        continue
      }
      if (typeof val === 'string') {
        const trimmed = val.trim()
        if (!trimmed) {
          if (isBoss) hasExplicitInvalidId = true
          continue
        }
        distinctIds.add(trimmed)
        continue
      }
      if (isBoss) hasExplicitInvalidId = true
    }
  }

  if (distinctIds.size > 1 || hasExplicitInvalidId) {
    return fail(
      'ACCOUNT_IDENTITY_CONFLICT',
      `${isBoss ? 'BOSS直聘' : '平台'}身份核验返回矛盾或无效的账号标识（id / userId 不一致），已拒绝提交并保留原有凭证与状态。`,
      { isAuthLost: true }
    )
  }

  const accountId = distinctIds.size === 1 ? [...distinctIds][0]! : null
  const expected =
    typeof options.expectedUserId === 'string' && options.expectedUserId.trim().length > 0
      ? options.expectedUserId.trim()
      : null

  if (options.requireNumericBossUserId && isBoss) {
    if (!accountId || !isValidNumericBossUserId(accountId)) {
      return fail(
        'BOSS_IDENTITY_UNVERIFIED',
        'BOSS直聘身份核验未返回有效的数字账号标识，已拒绝共存复验并保留原有凭证。',
        { isAuthLost: true }
      )
    }
  }

  if ((options.requireNonEmptyIdentity || expected) && !accountId) {
    return fail(
      'ACCOUNT_IDENTITY_MISSING',
      `${isBoss ? 'BOSS直聘' : '平台'}身份核验未返回有效账号身份，已拒绝提交并保留原有状态。`,
      { isAuthLost: true }
    )
  }

  if (expected && accountId && accountId !== expected) {
    return fail(
      'LOGIN_IDENTITY_MISMATCH',
      `${isBoss ? 'BOSS直聘' : '平台'}当前核验账号与本槽位绑定账号不一致，已拒绝覆盖本地状态与既有凭证。`,
      { isAuthLost: false }
    )
  }

  const nameContainers = [root, identitySub, userSub, zpDataSub].filter(
    (c): c is Record<string, unknown> => Boolean(c)
  )
  const accountName = pickFirstStringField(nameContainers, [
    'accountName',
    'userName',
    'name',
    'user',
    'hruser'
  ])
  const companyId = pickFirstStringField(nameContainers, [
    'companyId',
    'orgId',
    'ctmid',
    'bossComId',
    'comId'
  ])
  const companyName = pickFirstStringField(nameContainers, ['companyName', 'orgName', 'company'])

  return {
    ok: true,
    accountId,
    accountName,
    companyId,
    companyName,
    reasonCode: null,
    detail: null,
    isAuthLost: false,
    isRiskBlocked: false
  }
}

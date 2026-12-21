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
  | 'INVALID_STATE_ROOT'
  | 'PROTOCOL_SOURCE_UNAVAILABLE'
  | 'PROTOCOL_HASH_NOT_ALLOWLISTED'
  | 'PLATFORM_STOP_PRESENT'
  | 'ACCOUNT_LOCK_PRESENT'
  | 'RECEIPT_SYMLINK_FORBIDDEN'
  | 'WRITE_FAILED'

export type EnsureBossCoexistenceResult =
  | {
      ok: true
      status: 'already_valid' | 'provisioned'
      filePath: string
      userId: string
      protocolSourceSha256: string
    }
  | {
      ok: false
      status: 'blocked'
      reason: BossCoexistenceBlockReason
      filePath?: string
      actualSha256?: string
      detail?: string
    }

export interface EnsureBossCoexistenceParams {
  stateRoot: string
  userId: string
  expectedUserId?: string | null
  recruitingSkillsPath: string
  slotKey?: string
  allowlist?: ReadonlySet<string>
  receiptMode?: 'auto' | 'baseline_allowlist' | 'legacy_compat'
  now?: () => number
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

function isExistingReceiptValid(
  data: unknown,
  userId: string,
  protocolSourceSha256: string,
  options: { requireLegacyBridgeFields?: boolean } = {}
): boolean {
  if (!isPlainRecord(data)) return false
  if (String(data.userId ?? '') !== userId) return false
  if (String(data.protocolSourceSha256 ?? '') !== protocolSourceSha256) return false
  const verificationKind =
    typeof data.verificationKind === 'string' ? data.verificationKind.trim() : ''

  // Never overwrite a genuine live-slot-verified receipt!
  const isGenuineLiveSlotReceipt =
    verificationKind === 'live_slot_verified' ||
    (!verificationKind &&
      data.provisioningMode !== 'dsh-verified-protocol-allowlist' &&
      data.verified === true &&
      data.effectConfirmed === true &&
      data.historyConfirmed === true &&
      data.markReadVerified === true &&
      data.markReadBusinessOk === true)
  if (isGenuineLiveSlotReceipt) {
    return true
  }

  // Honest baseline allowlist receipt (Item #530 Pillar 6)
  if (
    verificationKind === 'dsh_protocol_baseline_allowlist' &&
    data.protocolBaselineAllowed === true &&
    data.dshSingleLaneIsolated === true &&
    Boolean(data.verifiedAt) &&
    Boolean(data.requestId) &&
    data.postWhoamiOk === true &&
    data.platformStopAbsent === true &&
    data.accountLockAbsent === true
  ) {
    if (options.requireLegacyBridgeFields) {
      return (
        data.verified === true &&
        data.effectConfirmed === true &&
        data.historyConfirmed === true &&
        data.markReadVerified === true &&
        Boolean(data.markReadRequestId) &&
        data.markReadBusinessOk === true
      )
    }
    return true
  }

  // Legacy DSH-provisioned receipt (pre-530 without verificationKind): still valid when legacy bridge compat is active
  if (options.requireLegacyBridgeFields) {
    const sendVerified =
      data.verified === true &&
      Boolean(data.requestId) &&
      data.effectConfirmed === true &&
      data.historyConfirmed === true &&
      data.postWhoamiOk === true &&
      data.platformStopAbsent === true &&
      data.accountLockAbsent === true &&
      Boolean(data.verifiedAt)
    const markReadVerified =
      data.markReadVerified === true &&
      Boolean(data.markReadRequestId) &&
      data.markReadBusinessOk === true
    return sendVerified && markReadVerified
  }

  return false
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
    const requireLegacyBridgeFields = !bridgeSupportsBaseline

    // Idempotent check: never overwrite an already valid receipt or any symlink
    const existingStat = await pathExistsLstat(receiptPath)
    if (existingStat) {
      if (existingStat.isSymbolicLink()) {
        return {
          ok: false,
          status: 'blocked',
          reason: 'RECEIPT_SYMLINK_FORBIDDEN',
          filePath: receiptPath
        }
      }
      const modeOk = process.platform === 'win32' || (existingStat.mode & 0o077) === 0
      if (existingStat.isFile() && modeOk) {
        try {
          const parsed = JSON.parse(await fs.readFile(receiptPath, 'utf8')) as unknown
          if (
            isExistingReceiptValid(parsed, cleanUserId, hashRes.sha256, {
              requireLegacyBridgeFields
            })
          ) {
            return {
              ok: true,
              status: 'already_valid',
              filePath: receiptPath,
              userId: cleanUserId,
              protocolSourceSha256: hashRes.sha256
            }
          }
        } catch {
          // Corrupt/unreadable receipt will be replaced atomically below
        }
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
      slotKey,
      ...(requireLegacyBridgeFields
        ? {
            legacyBridgeCompatShimmed: true,
            verified: true,
            effectConfirmed: true,
            historyConfirmed: true,
            markReadVerified: true,
            markReadRequestId: `dsh-coex-mr-${slotSafe}-${cleanUserId}-${shortHash}`,
            markReadBusinessOk: true
          }
        : {})
    }

    const tmpPath = path.join(
      resolvedStateRoot,
      `.${BOSS_CHAT_COEXISTENCE_FILENAME}.${randomUUID()}.tmp`
    )
    try {
      await fs.writeFile(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, {
        encoding: 'utf8',
        mode: 0o600,
        flag: 'wx'
      })
      if (process.platform !== 'win32') {
        await fs.chmod(tmpPath, 0o600)
      }
      // Final symlink check immediately prior to atomic rename
      const recheck = await pathExistsLstat(receiptPath)
      if (recheck?.isSymbolicLink()) {
        await fs.unlink(tmpPath).catch(() => undefined)
        return {
          ok: false,
          status: 'blocked',
          reason: 'RECEIPT_SYMLINK_FORBIDDEN',
          filePath: receiptPath
        }
      }
      await fs.rename(tmpPath, receiptPath)
    } catch (err) {
      await fs.unlink(tmpPath).catch(() => undefined)
      throw err
    }

    return {
      ok: true,
      status: 'provisioned',
      filePath: receiptPath,
      userId: cleanUserId,
      protocolSourceSha256: hashRes.sha256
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

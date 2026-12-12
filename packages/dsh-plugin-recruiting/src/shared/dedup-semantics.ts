import type {
  CrossPlatformDuplicateConfidence,
  CrossPlatformDuplicateMatchBy,
  PlatformId
} from './types.js'

const MASKED_NAME_PATTERN =
  /^(?:[\u4e00-\u9fa5]{1,2}(?:先生|女士|小姐|同学|老师|某)|未知|匿名|求职者|候选人)$/i

/**
 * Returns true only for positive numeric platform IDs (explicitly rejecting `"0"`, `0`, negative,
 * or non-digit tokens such as ephemeral BOSS `securityId` strings).
 */
export function isValidPositiveNumericId(value: unknown): boolean {
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && value > 0
  }
  if (typeof value === 'string') {
    const trimmed = value.trim()
    return /^[1-9]\d*$/.test(trimmed)
  }
  return false
}

/**
 * Deduplicates and normalizes a candidate's historical alias identifiers while stripping
 * blank strings and the sentinel `"0"`.
 */
export function mergeAliasLists(
  ...sources: ReadonlyArray<string | ReadonlyArray<string | null | undefined> | null | undefined>
): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  const pushOne = (raw: string | null | undefined) => {
    if (typeof raw !== 'string') return
    const trimmed = raw.trim()
    if (!trimmed || trimmed === '0') return
    if (seen.has(trimmed)) return
    seen.add(trimmed)
    out.push(trimmed)
  }
  for (const src of sources) {
    if (!src) continue
    if (typeof src === 'string') {
      pushOne(src)
    } else {
      for (const item of src) pushOne(item)
    }
  }
  return out
}

/**
 * Beisen-aligned unmasked full-name predicate:
 * rejects empty names, length < 2, masked asterisks/crosses (`*`, `＊`, `X`, `×`),
 * surname-only placeholders (`张先生`, `李女士`, `王同学`, `赵某`), and generic placeholders.
 */
export function isUnmaskedFullName(name: string | null | undefined): boolean {
  if (typeof name !== 'string') return false
  const trimmed = name.trim()
  if (trimmed.length < 2) return false
  if (/[*＊X×]/.test(trimmed)) return false
  if (MASKED_NAME_PATTERN.test(trimmed)) return false
  return true
}

export function normalizeCandidateNameForDedup(name: string | null | undefined): string | null {
  if (!isUnmaskedFullName(name)) return null
  return name!.trim().toLowerCase().replace(/\s+/g, '')
}

/**
 * Returns true ONLY when BOTH names are valid unmasked full names and they differ.
 * Masked surnames (e.g. `张先生`), empty values, or UID placeholders return `false`.
 */
export function namesExplicitlyConflict(
  a: string | null | undefined,
  b: string | null | undefined
): boolean {
  const na = normalizeCandidateNameForDedup(a)
  const nb = normalizeCandidateNameForDedup(b)
  return Boolean(na && nb && na !== nb)
}

function classifyStableUidNamespace(platform: PlatformId | undefined, uid: string): string | null {
  const trimmed = uid.trim()
  if (!trimmed || trimmed === '0') return null
  if (trimmed.startsWith('user:')) return 'liepin_canonical_user'
  if (trimmed.startsWith('lp_')) return 'liepin_lp_ref'
  if (trimmed.startsWith('51job:account:')) return 'job51_account'
  if (trimmed.startsWith('51job:')) return 'job51_prefixed'
  if (isValidPositiveNumericId(trimmed)) return 'positive_numeric'
  if (
    platform === 'boss' &&
    trimmed.length >= 16 &&
    trimmed.length <= 48 &&
    /^[A-Za-z0-9_-]+$/.test(trimmed)
  ) {
    return 'boss_encrypt_geek'
  }
  return null
}

/**
 * Returns true ONLY when two distinct non-empty UIDs belong to the SAME stable identity namespace
 * on a platform (e.g. two distinct `user:*`, two distinct positive numeric IDs, two distinct
 * `51job:account:*`, or two distinct BOSS `encryptGeekId`s), protecting against accidental merges
 * when unrelated candidates share a blank template PDF or synthetic test payload.
 *
 * Intentionally returns `false` across different namespaces (e.g. Zhilian `numeric userId` vs
 * `resumeNumber`, 32-char vs 33-char Zhilian resumeNumber, BOSS `0`/748-char `securityId` vs
 * `encryptGeekId`/`userId`).
 */
export function sameNamespaceExplicitUidsConflict(
  platform: PlatformId | undefined,
  uidA: string | null | undefined,
  uidB: string | null | undefined
): boolean {
  const a = typeof uidA === 'string' ? uidA.trim() : ''
  const b = typeof uidB === 'string' ? uidB.trim() : ''
  if (!a || !b || a === b) return false
  const nsA = classifyStableUidNamespace(platform, a)
  const nsB = classifyStableUidNamespace(platform, b)
  return Boolean(nsA && nsB && nsA === nsB)
}

export interface CrossPlatformCandidateFingerprint {
  platform: PlatformId
  uid: string
  name: string | null | undefined
  phoneHash?: string | null
  emailHash?: string | null
  attachmentSha256?: string | null
}

export interface CrossPlatformPairEvaluation {
  confidence: CrossPlatformDuplicateConfidence
  matchBy: CrossPlatformDuplicateMatchBy[]
}

/**
 * Evaluates whether two candidates from DIFFERENT platforms represent a cross-platform duplicate
 * under Beisen-aligned rules (never merges across platforms — reminder & pre-push guard only):
 * - `confirmed`: identical non-reversible `phoneHash`, `emailHash`, or verified `attachmentSha256`
 *   (appends `'name'` to `matchBy` when unmasked full names also match).
 * - `name_only`: no matching contact hash, NO conflicting contact hash on either phone or email,
 *   and identical unmasked full name (`isUnmaskedFullName`).
 */
export function evaluateCrossPlatformPair(
  a: CrossPlatformCandidateFingerprint,
  b: CrossPlatformCandidateFingerprint
): CrossPlatformPairEvaluation | null {
  if (a.platform === b.platform) return null

  const aPhone = a.phoneHash?.trim().toLowerCase() || null
  const bPhone = b.phoneHash?.trim().toLowerCase() || null
  const aEmail = a.emailHash?.trim().toLowerCase() || null
  const bEmail = b.emailHash?.trim().toLowerCase() || null
  const aAtt = a.attachmentSha256?.trim().toLowerCase() || null
  const bAtt = b.attachmentSha256?.trim().toLowerCase() || null

  const contactMatchReasons: CrossPlatformDuplicateMatchBy[] = []
  if (aPhone && bPhone && aPhone === bPhone) contactMatchReasons.push('phone')
  if (aEmail && bEmail && aEmail === bEmail) contactMatchReasons.push('email')
  if (aAtt && bAtt && aAtt === bAtt && !namesExplicitlyConflict(a.name, b.name)) {
    contactMatchReasons.push('attachment')
  }

  const aNormName = normalizeCandidateNameForDedup(a.name)
  const bNormName = normalizeCandidateNameForDedup(b.name)
  const nameMatched = Boolean(aNormName && bNormName && aNormName === bNormName)

  if (contactMatchReasons.length > 0) {
    return {
      confidence: 'confirmed',
      matchBy: nameMatched ? [...contactMatchReasons, 'name'] : contactMatchReasons
    }
  }

  const phoneConflict = Boolean(aPhone && bPhone && aPhone !== bPhone)
  const emailConflict = Boolean(aEmail && bEmail && aEmail !== bEmail)
  if (phoneConflict || emailConflict) return null

  if (nameMatched) {
    return {
      confidence: 'name_only',
      matchBy: ['name']
    }
  }

  return null
}

export function formatCrossPlatformMatchByLabels(
  matchBy: readonly CrossPlatformDuplicateMatchBy[]
): string[] {
  const map: Record<CrossPlatformDuplicateMatchBy, string> = {
    phone: '同手机',
    email: '同邮箱',
    attachment: '同简历',
    name: '同名'
  }
  return [...new Set(matchBy)].map((m) => map[m])
}

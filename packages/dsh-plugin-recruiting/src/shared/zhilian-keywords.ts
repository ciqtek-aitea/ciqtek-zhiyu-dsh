/**
 * Shared zero-dependency Zhilian single-short-keyword audit, one-click cleanup,
 * and non-destructive read-time expansion utilities.
 *
 * Strictly scoped to Zhilian (`zhilian`): BOSS / Liepin / 51job allow multi-word
 * search queries and MUST NOT be split by these helpers.
 */

export const ZHILIAN_KEYWORD_META_NOISE: ReadonlySet<string> = new Set([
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

export const ZHILIAN_KEYWORD_GENERIC_ROLE_FILLERS: ReadonlySet<string> = new Set([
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

export type ZhilianKeywordIssueReason =
  | 'multi_word_space'
  | 'multi_word_slash'
  | 'meta_noise'
  | 'generic_filler'

export interface ZhilianKeywordIssue {
  original: string
  reasons: ZhilianKeywordIssueReason[]
  suggestedTokens: string[]
  strippedMetaTokens: string[]
}

export interface ZhilianKeywordAuditResult {
  hasIssues: boolean
  issues: ZhilianKeywordIssue[]
  /** Deduped, order-preserved single short tokens (<= 30 items, each <= 60 chars). */
  cleanedKeywords: string[]
}

export interface ZhilianReadExpansionResult {
  /** Single-short-token queue ready for Zhilian search (deduped, order-preserved, <= 30). */
  keywords: string[]
  /** True when raw stored keywords contained multi-word/meta phrases expanded at read-time. */
  expandedFromLegacyMultiWord: boolean
  originalCount: number
}

const ASCII_COMPOUND_SLASH_RE = /^[A-Za-z0-9+#.-]{1,6}\/[A-Za-z0-9+#.-]{1,6}$/
const GRADUATION_COHORT_NOISE_RE = /^(?:20)?2[4-9]届(?:硕|博|本|硕士|博士|本科|应届|应届生)?$/

/**
 * Returns true for intact technical slash tokens like `C/C++`, `CP/MAS`, `UI/UX`,
 * `AC/DC`, `I/O`, `TCP/IP` that must NEVER be split on `/`.
 */
export function isZhilianCompoundSlashToken(token: string): boolean {
  return ASCII_COMPOUND_SLASH_RE.test(token.trim())
}

function isZhilianMetaNoiseToken(token: string): boolean {
  const clean = token.trim()
  if (!clean) return true
  const lower = clean.toLowerCase()
  return (
    ZHILIAN_KEYWORD_META_NOISE.has(clean) ||
    ZHILIAN_KEYWORD_META_NOISE.has(lower) ||
    GRADUATION_COHORT_NOISE_RE.test(clean)
  )
}

function splitNonWhitespaceSlashParts(token: string): { parts: string[]; splitBySlash: boolean } {
  const clean = token.trim()
  if (!clean) return { parts: [], splitBySlash: false }
  if (!/[/／]/.test(clean) || isZhilianCompoundSlashToken(clean)) {
    return { parts: [clean], splitBySlash: false }
  }
  const parts = clean
    .split(/[/／]+/)
    .map((p) => p.trim())
    .filter(Boolean)
  if (parts.length <= 1) {
    return { parts: parts.length === 1 ? parts : [clean], splitBySlash: false }
  }
  return { parts, splitBySlash: true }
}

/**
 * Splits a single stored Zhilian keyword entry into atomic single short tokens,
 * reporting whether whitespace/slash multi-word separators or meta-noise/fillers were detected.
 */
export function inspectSingleZhilianKeywordEntry(rawEntry: string): {
  tokens: string[]
  strippedMetaTokens: string[]
  reasons: ZhilianKeywordIssueReason[]
} {
  const original = String(rawEntry ?? '').trim()
  if (!original) {
    return { tokens: [], strippedMetaTokens: [], reasons: [] }
  }

  const reasons = new Set<ZhilianKeywordIssueReason>()
  const primaryParts = original
    .split(/(?:[\s、，,；;|]+|\s+\+\s+)+/)
    .map((p) => p.trim())
    .filter(Boolean)

  if (primaryParts.length > 1) {
    reasons.add('multi_word_space')
  }

  const expandedParts: string[] = []
  for (const part of primaryParts) {
    const { parts, splitBySlash } = splitNonWhitespaceSlashParts(part)
    if (splitBySlash) {
      reasons.add('multi_word_slash')
    }
    expandedParts.push(...parts)
  }

  if (expandedParts.length === 1) {
    const only = expandedParts[0]!
    if (isZhilianMetaNoiseToken(only)) {
      reasons.add('meta_noise')
      return { tokens: [], strippedMetaTokens: [only], reasons: [...reasons] }
    }
    if (ZHILIAN_KEYWORD_GENERIC_ROLE_FILLERS.has(only)) {
      reasons.add('generic_filler')
      return { tokens: [only], strippedMetaTokens: [], reasons: [...reasons] }
    }
    return { tokens: [only], strippedMetaTokens: [], reasons: [...reasons] }
  }

  const strippedMetaTokens: string[] = []
  const cleanedTokens: string[] = []
  for (const token of expandedParts) {
    if (isZhilianMetaNoiseToken(token)) {
      reasons.add('meta_noise')
      strippedMetaTokens.push(token)
      continue
    }
    const normalized =
      token.length >= 4 && token.endsWith('方向') ? token.slice(0, -2) : token
    if (normalized !== token) {
      reasons.add('generic_filler')
      strippedMetaTokens.push('方向')
    }
    if (normalized) cleanedTokens.push(normalized)
  }

  const afterMeta = cleanedTokens.length > 0 ? cleanedTokens : []
  const concreteTokens: string[] = []
  for (const token of afterMeta) {
    if (afterMeta.length > 1 && ZHILIAN_KEYWORD_GENERIC_ROLE_FILLERS.has(token)) {
      reasons.add('generic_filler')
      strippedMetaTokens.push(token)
    } else {
      concreteTokens.push(token)
    }
  }

  const finalTokens = concreteTokens.length > 0 ? concreteTokens : afterMeta
  const deduped: string[] = []
  const seen = new Set<string>()
  for (const t of finalTokens) {
    const key = t.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    deduped.push(t.slice(0, 60))
  }

  return {
    tokens: deduped,
    strippedMetaTokens: [...new Set(strippedMetaTokens)],
    reasons: [...reasons]
  }
}

/**
 * Audits a Zhilian `platformKeywords.zhilian` array and produces a deduped,
 * order-preserved single-short-keyword replacement list for CalibrationDiffDrawer.
 */
export function inspectZhilianKeywords(keywords: readonly string[]): ZhilianKeywordAuditResult {
  const issues: ZhilianKeywordIssue[] = []
  const cleanedKeywords: string[] = []
  const seen = new Set<string>()

  for (const raw of keywords) {
    const original = String(raw ?? '').trim()
    if (!original) continue
    const inspected = inspectSingleZhilianKeywordEntry(original)
    if (inspected.reasons.length > 0) {
      issues.push({
        original,
        reasons: inspected.reasons,
        suggestedTokens: inspected.tokens,
        strippedMetaTokens: inspected.strippedMetaTokens
      })
    }
    for (const token of inspected.tokens) {
      const key = token.toLowerCase()
      if (seen.has(key)) continue
      seen.add(key)
      cleanedKeywords.push(token)
      if (cleanedKeywords.length >= 30) break
    }
  }

  return {
    hasIssues: issues.length > 0,
    issues,
    cleanedKeywords: cleanedKeywords.slice(0, 30)
  }
}

/**
 * Non-destructive read-time expansion for legacy multi-word Zhilian keyword lists
 * (never mutates `job-prompts.json` on disk).
 */
export function expandZhilianKeywordsForRead(
  keywords: readonly string[] | null | undefined
): ZhilianReadExpansionResult {
  if (!Array.isArray(keywords) || keywords.length === 0) {
    return {
      keywords: [],
      expandedFromLegacyMultiWord: false,
      originalCount: 0
    }
  }

  const cleanedInput = keywords.map((k) => String(k ?? '').trim()).filter(Boolean)
  const audit = inspectZhilianKeywords(cleanedInput)
  const hasMultiWordOrMeta = audit.issues.some(
    (issue) =>
      issue.reasons.includes('multi_word_space') ||
      issue.reasons.includes('multi_word_slash') ||
      issue.reasons.includes('meta_noise')
  )
  if (!hasMultiWordOrMeta) {
    const deduped: string[] = []
    const seen = new Set<string>()
    for (const k of cleanedInput) {
      const key = k.toLowerCase()
      if (seen.has(key)) continue
      seen.add(key)
      deduped.push(k.slice(0, 60))
      if (deduped.length >= 30) break
    }
    return {
      keywords: deduped,
      expandedFromLegacyMultiWord: false,
      originalCount: cleanedInput.length
    }
  }

  // Fallback to cleaned single tokens (or original trimmed first tokens if everything was noise)
  const effective = audit.cleanedKeywords.length > 0 ? audit.cleanedKeywords : cleanedInput.slice(0, 30)
  return {
    keywords: effective,
    expandedFromLegacyMultiWord: true,
    originalCount: cleanedInput.length
  }
}

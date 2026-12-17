import { normalizeDisabledPlatforms } from './channels.js'
import type {
  HistoricalStandardEntry,
  HistoricalStandardRecommendation,
  PlatformId,
  PlatformKeywordsMap
} from './types.js'

export interface NormalizedRoleCore {
  /** Cleaned lowercase title with brackets/salary/city/recruit-noise/seniority removed. */
  core: string
  /** Further stripped of generic role suffixes (工程师/研发工程师/专员/岗位/engineer...). */
  strippedStem: string
  /** Extracted seniority tier if present (e.g. 'senior' | 'junior' | 'mid' | 'lead' | null). */
  seniorityTier: string | null
  /** Lowercased raw title used for keyword-overlap probing. */
  rawLower: string
}

const BRACKET_RE = /[（(][^）)]{0,40}[）)]|【[^】]{0,40}】|\[[^\]]{0,40}\]/g
const SALARY_RE =
  /\d+(?:\.\d+)?\s*[-~至到]\s*\d+(?:\.\d+)?\s*[kKwW万千]?(?:\s*[·*xX]\s*\d+薪?)?|\d+(?:\.\d+)?\s*[kKwW万]\+?/g
const NOISE_TAGS_RE =
  /急聘|急招|高薪|社招|社会招聘|校招|校园招聘|应届(?:毕业生|生)?|实习生?|全职|兼职|202\d届|双休|五险一金|包吃住|国企|上市公司|独角兽|高新技术/gi
const CITY_NOISE_RE =
  /(?:^|[\s\-_/·、，,])(?:合肥|上海|北京|深圳|杭州|南京|苏州|成都|武汉|西安|广州|无锡|宁波|青岛|重庆|天津|长沙|郑州|济南|厦门|福州|高新区|经开区|滨湖区|蜀山区|包河区)(?:市|区)?(?=$|[\s\-_/·、，,]|[\u4e00-\u9fa5a-z0-9])/gi
const GENERIC_SUFFIX_RE =
  /(?:研发工程师|开发工程师|测试工程师|应用工程师|工艺工程师|系统工程师|算法工程师|设计工程师|工程师|开发|研发|专员|岗位|岗|engineer|developer|specialist)$/i

const SENIORITY_PATTERNS: ReadonlyArray<{ tier: string; regex: RegExp }> = [
  { tier: 'lead', regex: /(?:首席|专家|总监|架构师|负责人|principal|staff|lead|director)/gi },
  { tier: 'senior', regex: /(?:资深|高级|主管|经理|senior|sr\.?|p[7-9]|t[7-9]|l[6-8])/gi },
  { tier: 'mid', regex: /(?:中级|p[5-6]|t[5-6]|l[4-5])/gi },
  { tier: 'junior', regex: /(?:初级|助理|junior|jr\.?|p[3-4]|t[3-4]|l[2-3])/gi }
]

const ROMAN_LEVEL_TAIL_RE = /\s*(?:iii|ii|i)$/i
const PUNCT_SEP_RE = /[\s\-_/\\|·•、，,。.;；:：!！?？'"`~]+/g

/**
 * Deterministic 0-Token role title normalizer for historical standard matching.
 */
export function normalizeRoleCore(rawTitle: string): NormalizedRoleCore {
  const nfkc = String(rawTitle ?? '').normalize('NFKC').trim()
  const rawLower = nfkc.toLowerCase()
  if (!rawLower) {
    return { core: '', strippedStem: '', seniorityTier: null, rawLower: '' }
  }

  let working = rawLower
    .replace(BRACKET_RE, ' ')
    .replace(SALARY_RE, ' ')
    .replace(NOISE_TAGS_RE, ' ')
    .replace(CITY_NOISE_RE, ' ')

  let seniorityTier: string | null = null
  for (const { tier, regex } of SENIORITY_PATTERNS) {
    regex.lastIndex = 0
    if (regex.test(working)) {
      if (!seniorityTier) seniorityTier = tier
      regex.lastIndex = 0
      working = working.replace(regex, ' ')
    }
  }

  working = working
    .replace(ROMAN_LEVEL_TAIL_RE, '')
    .replace(PUNCT_SEP_RE, ' ')
    .trim()

  const core = working.replace(/\s+/g, '')
  const strippedStem = core.replace(GENERIC_SUFFIX_RE, '').trim() || core

  return {
    core,
    strippedStem,
    seniorityTier,
    rawLower
  }
}

/**
 * Extracts multi-granularity tokens: ASCII/alphanumeric technical tokens (e.g. c++, fpga, stm32, linux)
 * plus CJK character bigrams (with single-character fallback for 1-char stems).
 */
export function tokenizeRoleCore(core: string): Set<string> {
  const tokens = new Set<string>()
  if (!core) return tokens

  const asciiMatches = core.match(/[a-z0-9]+(?:[+#.][a-z0-9]*)*/gi)
  if (asciiMatches) {
    for (const tok of asciiMatches) {
      const clean = tok.toLowerCase().trim()
      if (clean.length > 0) tokens.add(clean)
    }
  }

  const cjkRuns = core.match(/[\u4e00-\u9fa5]+/g)
  if (cjkRuns) {
    for (const run of cjkRuns) {
      if (run.length === 1) {
        tokens.add(run)
      } else {
        for (let i = 0; i < run.length - 1; i += 1) {
          tokens.add(run.slice(i, i + 2))
        }
      }
    }
  }

  return tokens
}

function collectFlatKeywords(keywords?: PlatformKeywordsMap): string[] {
  if (!keywords) return []
  const seen = new Set<string>()
  const out: string[] = []
  for (const list of Object.values(keywords)) {
    if (!Array.isArray(list)) continue
    for (const raw of list) {
      const clean = String(raw ?? '').normalize('NFKC').trim().toLowerCase()
      if (clean.length < 2 || seen.has(clean)) continue
      seen.add(clean)
      out.push(clean)
    }
  }
  return out
}

function computeDiceAndOverlap(
  a: ReadonlySet<string>,
  b: ReadonlySet<string>
): { dice: number; matched: string[] } {
  if (a.size === 0 || b.size === 0) {
    return { dice: 0, matched: [] }
  }
  const matched: string[] = []
  for (const tok of a) {
    if (b.has(tok)) matched.push(tok)
  }
  const dice = (2 * matched.length) / (a.size + b.size)
  return { dice, matched }
}

/**
 * Computes a deterministic 0..100 similarity score between a target live job title
 * and a historical standard entry (0 Token, <1ms per candidate).
 */
export function computeRoleSimilarity(
  targetTitle: string,
  entry: Pick<HistoricalStandardEntry, 'jobTitle' | 'platformKeywords'>
): { similarity: number; matchedTokens: string[]; reason: string } {
  const targetNorm = normalizeRoleCore(targetTitle)
  const histNorm = normalizeRoleCore(entry.jobTitle)

  if (!targetNorm.core || !histNorm.core) {
    return { similarity: 0, matchedTokens: [], reason: '' }
  }

  const targetTokens = tokenizeRoleCore(targetNorm.strippedStem)
  const histTokens = tokenizeRoleCore(histNorm.strippedStem)
  const fullTargetTokens = tokenizeRoleCore(targetNorm.core)
  const fullHistTokens = tokenizeRoleCore(histNorm.core)

  const stemStats = computeDiceAndOverlap(targetTokens, histTokens)
  const fullStats = computeDiceAndOverlap(fullTargetTokens, fullHistTokens)
  const dice = Math.max(stemStats.dice, fullStats.dice)
  const matchedTokens =
    stemStats.matched.length >= fullStats.matched.length ? stemStats.matched : fullStats.matched

  let coreScore = 0
  const exactCore =
    targetNorm.core === histNorm.core ||
    (targetNorm.strippedStem.length >= 2 && targetNorm.strippedStem === histNorm.strippedStem)

  if (exactCore) {
    coreScore = 1.0
  } else if (
    targetNorm.strippedStem.length >= 2 &&
    histNorm.strippedStem.length >= 2 &&
    (targetNorm.strippedStem.includes(histNorm.strippedStem) ||
      histNorm.strippedStem.includes(targetNorm.strippedStem))
  ) {
    coreScore =
      Math.min(targetNorm.strippedStem.length, histNorm.strippedStem.length) /
      Math.max(targetNorm.strippedStem.length, histNorm.strippedStem.length)
  }

  // Keyword overlap bonus (helps cross-platform synonym titles like 电镜应用 vs 扫描电镜技术支持)
  const flatKeywords = collectFlatKeywords(entry.platformKeywords)
  const matchedKeywords: string[] = []
  for (const kw of flatKeywords) {
    if (targetNorm.rawLower.includes(kw) || targetNorm.core.includes(kw)) {
      matchedKeywords.push(kw)
    }
  }
  const kwBonus = Math.min(0.1, matchedKeywords.length * 0.05)

  let rawScore = (0.65 * dice + 0.3 * coreScore + kwBonus) * 100
  if (exactCore) {
    const sameTier =
      targetNorm.seniorityTier === histNorm.seniorityTier ||
      (!targetNorm.seniorityTier && !histNorm.seniorityTier)
    rawScore = Math.max(rawScore, sameTier ? 95 : 90)
  }

  const similarity = Math.max(0, Math.min(100, Math.round(rawScore)))
  const allMatched = [...new Set([...matchedTokens, ...matchedKeywords])].slice(0, 6)

  const reason = exactCore
    ? targetNorm.seniorityTier !== histNorm.seniorityTier
      ? '核心岗位主干完全一致（仅职级/后缀差异）'
      : '核心岗位名称高度一致'
    : matchedKeywords.length > 0
      ? `匹配核心词与检索词：${allMatched.slice(0, 3).join(' / ')}`
      : allMatched.length > 0
        ? `核心岗位词重叠：${allMatched.slice(0, 3).join(' / ')}`
        : '岗位方向相近'

  return {
    similarity,
    matchedTokens: allMatched,
    reason
  }
}

export interface RecommendHistoricalStandardsParams {
  targetTitle: string
  historicalStandards: readonly HistoricalStandardEntry[]
  disabledPlatforms?: readonly PlatformId[]
  limit?: number
  minSimilarity?: number
}

/**
 * Pure deterministic local Top-N historical standard recommender (0 Token, <5ms).
 * Never fabricates Zhiyu stats; respects `disabledPlatforms`; deterministic tie-breakers.
 */
export function recommendHistoricalStandards(
  params: RecommendHistoricalStandardsParams
): HistoricalStandardRecommendation[] {
  const {
    targetTitle,
    historicalStandards,
    disabledPlatforms = [],
    limit = 3,
    minSimilarity = 35
  } = params

  const cleanTitle = targetTitle.trim()
  if (!cleanTitle || historicalStandards.length === 0) return []

  const disabledSet = new Set<PlatformId>(normalizeDisabledPlatforms(disabledPlatforms))
  const scored: HistoricalStandardRecommendation[] = []

  for (const entry of historicalStandards) {
    if (!entry.prompt || entry.prompt.trim().length === 0) continue
    if (entry.platform !== 'all' && disabledSet.has(entry.platform)) continue

    const { similarity, matchedTokens, reason } = computeRoleSimilarity(cleanTitle, entry)
    if (similarity < minSimilarity) continue

    scored.push({
      entry,
      similarity,
      matchedTokens,
      reason
    })
  }

  scored.sort((a, b) => {
    // 1. Similarity descending
    if (b.similarity !== a.similarity) return b.similarity - a.similarity

    // 2. Calibrated status preferred
    const aCal = a.entry.calibrationStatus === 'calibrated' ? 1 : 0
    const bCal = b.entry.calibrationStatus === 'calibrated' ? 1 : 0
    if (bCal !== aCal) return bCal - aCal

    // 3. Real Zhiyu interview pass rate (only when real pushedCount > 0; never fabricated)
    const aHasZy = Boolean(a.entry.zhiyuStats && a.entry.zhiyuStats.pushedCount > 0)
    const bHasZy = Boolean(b.entry.zhiyuStats && b.entry.zhiyuStats.pushedCount > 0)
    if (aHasZy !== bHasZy) return bHasZy ? 1 : -1
    if (aHasZy && bHasZy) {
      const rateDiff = b.entry.zhiyuStats!.interviewRate - a.entry.zhiyuStats!.interviewRate
      if (rateDiff !== 0) return rateDiff
    }

    // 4. Updated timestamp descending
    const aTs = Date.parse(a.entry.updatedAt) || 0
    const bTs = Date.parse(b.entry.updatedAt) || 0
    if (bTs !== aTs) return bTs - aTs

    // 5. Deterministic lexicographic tie-breaker
    return a.entry.jobKey.localeCompare(b.entry.jobKey)
  })

  return scored.slice(0, Math.max(0, Math.trunc(limit)))
}

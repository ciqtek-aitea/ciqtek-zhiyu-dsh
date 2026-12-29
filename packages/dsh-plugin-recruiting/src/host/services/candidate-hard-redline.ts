import type { ArchivedOriginalResume, CandidateDecision, PlatformId } from '../../shared/types.js'

export const CANDIDATE_HARD_REDLINE_VIOLATION_CODE = 'CANDIDATE_HARD_REDLINE_VIOLATION' as const
export const REVIEW_DECISION_CONTRADICTION_CODE = 'REVIEW_DECISION_CONTRADICTION' as const
export const JOB_PROMPT_MISSING_HIGH_RISK_CODE = 'JOB_PROMPT_MISSING_HIGH_RISK' as const

export const MIN_SUBSTANTIVE_RESUME_CHARS = 200

export type HardRedlineViolationType =
  | 'empty_shell_resume'
  | 'age_limit_exceeded'
  | 'employed_excluded'
  | 'student_or_fresh_grad_excluded'
  | 'excluded_company_matched'
  | 'education_below_minimum'

export type MinEducationRequirement = 'doctor' | 'master' | 'bachelor'
export type CandidateEducationLevel = 'doctor' | 'master' | 'bachelor' | 'associate' | 'high_school'

export interface HardRedlineViolation {
  type: HardRedlineViolationType
  rule: string
  observed: string
  message: string
}

export interface ParsedJobHardRedlines {
  /** Reject when candidate age > maxAgeInclusive (e.g. `≤35岁` / `不超过35岁`). */
  maxAgeInclusive: number | null
  /** Reject when candidate age >= maxAgeExclusive (e.g. `满39岁一律不打` / `38岁以下`). */
  maxAgeExclusive: number | null
  /** Reject when candidate is explicitly employed and NOT resigned. */
  requireResignedOnly: boolean
  /** Reject when candidate is explicitly a current student or fresh graduate (NEVER true for campus jobs). */
  excludeStudentsAndFreshGrads: boolean
  /** True if job prompt explicitly restricts hiring to a specific city/local area. */
  requiresCityRestriction: boolean
  /** True when the role title or prompt marks this as a campus / fresh-grad / internship track. */
  isCampusRole: boolean
  /** Explicit minimum education floor parsed from Calibration Studio prompt (null when absent/ambiguous). */
  minEducation: MinEducationRequirement | null
  /** Generic excluded companies configured by HR in Calibration Studio (zero hardcoded company names). */
  excludedCompanies: string[]
}

export interface ExtractedCandidateHardFacts {
  effectiveCharCount: number
  hasWorkOrProjectExperience: boolean
  age: number | null
  employmentStatus: 'employed' | 'resigned' | 'student_or_fresh' | 'unknown'
  isCurrentStudentOrFreshGrad: boolean
  gradYearHint: number | null
  workYearsHint: number | null
  highestEducation: CandidateEducationLevel | null
  companyNames: string[]
}

export interface EvaluateHardRedlinesResult {
  allowed: boolean
  code?: typeof CANDIDATE_HARD_REDLINE_VIOLATION_CODE
  violations: HardRedlineViolation[]
  facts: ExtractedCandidateHardFacts
  rules: ParsedJobHardRedlines
  message?: string
}

export interface ReviewDecisionContradiction {
  uid: string
  name: string
  decision: CandidateDecision
  score: number
  greeted: boolean
  reason: string
}

export interface JobPromptMissingHighRiskAlert {
  code: typeof JOB_PROMPT_MISSING_HIGH_RISK_CODE
  platform: PlatformId | 'all'
  jobId: string | null
  jobTitle: string | null
  message: string
}

const NEGATED_RESIGNED_RULE_RE = /不限在职|在职[、/与和]?离职均?可|在职离职不限/
const REQUIRE_RESIGNED_ONLY_RE =
  /(?:仅招|只招|必须|要求|限定?)(?:已)?离职|排除在职|在职(?:人员|候选人)?(?:一律|坚决|严禁|禁止|全部)?(?:不打|不联系|排除|淘汰|不考虑|不招|拒绝)|(?:不招|不看|不要|严禁打)在职/

const CAMPUS_JOB_MARKER_RE = /(?:校招|校园招聘|应届生?专场|实习生?岗|20?2[6-9]届校招)/
const EXPLICIT_EXCLUDE_STUDENT_RE =
  /(?:排除|不招|不看|不要|严禁打招呼?|一律不打|不考虑|拒绝)[^。\n；;]{0,12}(?:应届|在校生?|在读|实习生?|校招)|(?:应届生?|在校生?|在读(?:硕士|博士|本科|研究生)?)[^。\n；;]{0,8}(?:一律|坚决|严禁|禁止|全部)?(?:不打|不联系|排除|淘汰|不考虑|不招|拒绝)|(?:仅招|只招)社招|社招[^。\n；;]{0,14}(?:排除|不招|不要|不考虑|不看)[^。\n；;]{0,8}(?:应届|在校)/

const EXPLICIT_CITY_RESTRICTION_RE =
  /(?:仅限|只招|必须|要求)[^。\n；;]{0,8}(?:本地|同城|合肥|北京|上海|深圳|广州|杭州|南京|苏州|武汉|成都|西安|常驻|现居)|不接受(?:跨城|异地|外地)|限(?:合肥|本地|同城)/

const NEGATED_EDUCATION_RE = /(?:学历不限|不限学历|大专及以上|专科及以上|中专及以上)/
const REQUIRE_DOCTOR_RE =
  /(?:仅招|只招|限招?|必须|硬门槛[^。\n；;]{0,12}|学历(?:要求)?[：:]\s*)博士(?:学历|研究生|及以上)?|博士(?:学历|研究生)?起步|非博士(?:不招|不考虑|排除|不打)/
const REQUIRE_MASTER_RE =
  /(?:仅招|只招|限招?|必须|硬门槛[^。\n；;]{0,12}|学历(?:要求)?[：:]\s*)(?:统招|全日制)?(?:硕士|研究生)(?:及以上|以上|学历)?|(?:硕士|研究生)及以上|本科(?:以下|学历)?(?:不招|不考虑|排除|淘汰|不打)|仅(?:限|招)硕博|硕博(?:及以上|学历)/
const REQUIRE_BACHELOR_RE =
  /(?:仅招|只招|限招?|必须|硬门槛[^。\n；;]{0,12}|学历(?:要求)?[：:]\s*)(?:统招|全日制)?本科(?:及以上|以上|学历)?|本科及以上|大专(?:及以下|学历)?(?:不招|不考虑|排除|淘汰|不打)/

const EXCLUDED_COMPANIES_LINE_RE =
  /(?:【?(?:硬)?排除公司(?:（[^）]*）)?】?|排除(?:关联|竞对|以下)?公司|关联公司(?:排除|避让|黑名单|不挖)|竞对(?:黑名单|排除)|屏蔽公司|禁止挖猎(?:公司)?|不挖(?:公司)?|避开(?:公司)?)[：:]\s*([^\n。；;]+)/g

const EDUCATION_RANK: Readonly<Record<CandidateEducationLevel, number>> = {
  high_school: 1,
  associate: 2,
  bachelor: 3,
  master: 4,
  doctor: 5
}

const EDUCATION_LABEL_CN: Readonly<Record<CandidateEducationLevel, string>> = {
  high_school: '高中/中专',
  associate: '大专',
  bachelor: '本科',
  master: '硕士',
  doctor: '博士'
}

function normalizeCompanyToken(raw: string): string {
  return raw
    .trim()
    .replace(/^[「『"'(（【[]+|[」』"')）】\]]+$/g, '')
    .replace(/(?:股份)?有限公司|有限责任公司|科技公司$/g, '')
    .replace(/\s+/g, '')
    .toLowerCase()
}

function parseExcludedCompaniesFromPrompt(
  promptText: string,
  structuredExcluded?: readonly string[] | null
): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  const pushClean = (raw: string) => {
    const clean = raw
      .replace(/^[\s\-•·*]+/, '')
      .replace(/（[^）]*）|\([^)]*\)/g, '')
      .trim()
      .slice(0, 60)
    if (clean.length < 2) return
    if (/^(?:无|暂无|不限|none|null|n\/a|等)$/i.test(clean)) return
    const norm = normalizeCompanyToken(clean)
    if (norm.length < 2 || seen.has(norm)) return
    seen.add(norm)
    out.push(clean)
  }

  if (Array.isArray(structuredExcluded)) {
    for (const item of structuredExcluded) {
      if (typeof item === 'string') pushClean(item)
    }
  }
  for (const m of promptText.matchAll(EXCLUDED_COMPANIES_LINE_RE)) {
    const rawSegment = (m[1] ?? '').trim()
    if (!rawSegment) continue
    for (const part of rawSegment.split(/[、,，/／|｜\s]+/)) {
      pushClean(part)
    }
  }
  return out.slice(0, 50)
}

const NEGATED_AGE_RULE_RE = /年龄不限|不限年龄/
const AGE_REJECT_VERB_GROUP =
  '(?:不打(?:招呼)?|禁打|不联系|排除|淘汰|不考虑|不予考虑|拒绝|不招|拦截|严禁|禁止|否决|一票否决|过滤|跳过|不可|不推|不推荐)'
const AGE_EXCLUSIVE_AFTER_RE = new RegExp(
  `年?满\\s*(\\d{2})\\s*周?岁(?:及以上|以上)?[^。\\n；;]{0,14}${AGE_REJECT_VERB_GROUP}|(\\d{2})\\s*周?岁及以上[^。\\n；;]{0,14}${AGE_REJECT_VERB_GROUP}|(?:>=|≥)\\s*(\\d{2})\\s*周?岁[^。\\n；;]{0,14}${AGE_REJECT_VERB_GROUP}`,
  'g'
)
const AGE_EXCLUSIVE_BEFORE_RE = new RegExp(
  `${AGE_REJECT_VERB_GROUP}[^。\\n；;]{0,10}(?:年?满\\s*(\\d{2})\\s*周?岁|(\\d{2})\\s*周?岁及以上|(?:>=|≥)\\s*(\\d{2})\\s*周?岁)`,
  'g'
)
const AGE_INCLUSIVE_AFTER_RE = new RegExp(
  `(?:超过|大于|高于)\\s*(\\d{2})\\s*周?岁[^。\\n；;]{0,14}${AGE_REJECT_VERB_GROUP}|(\\d{2})\\s*周?岁以上[^。\\n；;]{0,14}${AGE_REJECT_VERB_GROUP}`,
  'g'
)
const AGE_INCLUSIVE_BEFORE_RE = new RegExp(
  `${AGE_REJECT_VERB_GROUP}[^。\\n；;]{0,10}(?:(?:超过|大于|高于)\\s*(\\d{2})\\s*周?岁|(\\d{2})\\s*周?岁以上)`,
  'g'
)
const AGE_UNSAFE_PREFIX_RE =
  /(?:孩子|儿子|女儿|父亲|母亲|父母|家属|要求|限|不超过|不大于|小于|大于|超过|高于|年满|满|≤|<=|<|>|>=|≥)\s*$/
const AGE_UNSAFE_SUFFIX_RE = /^(?:以下|以上|以内|及以下|及以上|封顶|左右|起|下|上)/

function parseSafeAge(raw: string | undefined): number | null {
  if (!raw) return null
  const n = Number.parseInt(raw, 10)
  return Number.isInteger(n) && n >= 18 && n <= 75 ? n : null
}

function computeAgeFromBirthDate(
  birthYear: number,
  birthMonth: number | null,
  birthDay: number | null,
  nowMs: number
): number | null {
  const now = new Date(nowMs)
  const currentYear = now.getUTCFullYear()
  const currentMonth = now.getUTCMonth() + 1
  const currentDay = now.getUTCDate()
  if (!Number.isInteger(birthYear) || birthYear < 1945 || birthYear > currentYear - 16) {
    return null
  }
  let computed = currentYear - birthYear
  if (birthMonth !== null && Number.isInteger(birthMonth) && birthMonth >= 1 && birthMonth <= 12) {
    if (
      currentMonth < birthMonth ||
      (currentMonth === birthMonth &&
        birthDay !== null &&
        Number.isInteger(birthDay) &&
        birthDay >= 1 &&
        birthDay <= 31 &&
        currentDay < birthDay)
    ) {
      computed -= 1
    }
  }
  return parseSafeAge(String(computed))
}

function parseAgeFromBirthString(raw: unknown, nowMs: number): number | null {
  if (typeof raw === 'number' && Number.isInteger(raw) && raw >= 1945 && raw <= 2015) {
    return computeAgeFromBirthDate(raw, null, null, nowMs)
  }
  if (typeof raw !== 'string') return null
  const clean = raw.trim()
  if (!clean) return null
  const m = /(19[4-9]\d|200\d)(?:[年./-](\d{1,2})(?:[月./-](\d{1,2}))?)?/.exec(clean)
  if (!m) return null
  const y = Number.parseInt(m[1]!, 10)
  const mo = m[2] ? Number.parseInt(m[2], 10) : null
  const d = m[3] ? Number.parseInt(m[3], 10) : null
  return computeAgeFromBirthDate(y, mo, d, nowMs)
}

/**
 * Deterministically parses explicit hard-redline rules from a Calibration Studio `jobPrompt`
 * (and optional `jobTitle` + `excludedCompanies`). Ambiguous or absent constraints stay
 * `null`/`false`/`[]` so unknown jobs or campus roles are never falsely blocked.
 */
export function parseJobPromptHardRedlines(
  promptText?: string | null,
  jobTitle?: string | null,
  structuredExcludedCompanies?: readonly string[] | null
): ParsedJobHardRedlines {
  const text = (promptText ?? '').trim()
  const title = (jobTitle ?? '').trim()
  const excludedCompanies = parseExcludedCompaniesFromPrompt(text, structuredExcludedCompanies)
  const isCampusRole = CAMPUS_JOB_MARKER_RE.test(title) || /校招专场|校园招聘|应届生?专场|实习生?岗/.test(text)
  if (!text && excludedCompanies.length === 0) {
    return {
      maxAgeInclusive: null,
      maxAgeExclusive: null,
      requireResignedOnly: false,
      excludeStudentsAndFreshGrads: false,
      requiresCityRestriction: false,
      isCampusRole,
      minEducation: null,
      excludedCompanies: []
    }
  }

  let maxAgeInclusive: number | null = null
  let maxAgeExclusive: number | null = null

  const updateExclusive = (val: number | null) => {
    if (val === null) return
    maxAgeExclusive = maxAgeExclusive === null ? val : Math.min(maxAgeExclusive, val)
  }
  const updateInclusive = (val: number | null) => {
    if (val === null) return
    maxAgeInclusive = maxAgeInclusive === null ? val : Math.min(maxAgeInclusive, val)
  }

  if (!NEGATED_AGE_RULE_RE.test(text)) {
    // Pattern 1: "年满 39 岁一律拦截" / "满 39 岁一律不打" / "39岁及以上一律拦截/排除/不考虑" -> age >= N blocked
    for (const m of text.matchAll(AGE_EXCLUSIVE_AFTER_RE)) {
      updateExclusive(parseSafeAge(m[1] ?? m[2] ?? m[3]))
    }
    for (const m of text.matchAll(AGE_EXCLUSIVE_BEFORE_RE)) {
      updateExclusive(parseSafeAge(m[1] ?? m[2] ?? m[3]))
    }

    // Pattern 2: "超过 38 岁不打/拦截" / "38岁以上一律拦截" -> age > N blocked
    for (const m of text.matchAll(AGE_INCLUSIVE_AFTER_RE)) {
      updateInclusive(parseSafeAge(m[1] ?? m[2]))
    }
    for (const m of text.matchAll(AGE_INCLUSIVE_BEFORE_RE)) {
      updateInclusive(parseSafeAge(m[1] ?? m[2]))
    }

    // Pattern 3: "≤35岁" / "<=35岁" / "不超过38岁" / "不大于38岁" / "35岁以内" / "35岁及以下" / "年龄上限38岁" -> age > N blocked
    for (const m of text.matchAll(
      /(?:≤|<=|不超过|不大于|年龄上限[：:\s]*|最大年龄[：:\s]*|最高年龄[：:\s]*)\s*(\d{2})\s*周?岁?|(\d{2})\s*周?岁(?:及以下|以内|封顶)/g
    )) {
      updateInclusive(parseSafeAge(m[1] ?? m[2]))
    }

    // Pattern 4: "38岁以下" / "<38岁" / "小于38岁" / "未满39岁" -> age >= N blocked (unless preceded by "不限")
    for (const m of text.matchAll(/(?:(?:<|小于|未满)\s*(\d{2})\s*周?岁|(\d{2})\s*周?岁以下)/g)) {
      const startIdx = m.index ?? 0
      const prefix = text.slice(Math.max(0, startIdx - 6), startIdx)
      if (/不限|以上|及/.test(prefix)) continue
      updateExclusive(parseSafeAge(m[1] ?? m[2]))
    }

    // Pattern 5: "年龄要求：25-35岁" / "年龄25~38岁" -> age > upper blocked
    for (const m of text.matchAll(/年龄[^。\n；;]{0,10}\d{2}\s*[-~至—]\s*(\d{2})\s*周?岁/g)) {
      updateInclusive(parseSafeAge(m[1]))
    }
  }

  const requireResignedOnly =
    !NEGATED_RESIGNED_RULE_RE.test(text) && REQUIRE_RESIGNED_ONLY_RE.test(text)

  const hasExplicitStudentExclusion = EXPLICIT_EXCLUDE_STUDENT_RE.test(text)
  const excludeStudentsAndFreshGrads =
    !(CAMPUS_JOB_MARKER_RE.test(title) && !hasExplicitStudentExclusion) && hasExplicitStudentExclusion

  const requiresCityRestriction = EXPLICIT_CITY_RESTRICTION_RE.test(text)

  let minEducation: MinEducationRequirement | null = null
  if (!NEGATED_EDUCATION_RE.test(text)) {
    if (REQUIRE_DOCTOR_RE.test(text)) {
      minEducation = 'doctor'
    } else if (REQUIRE_MASTER_RE.test(text)) {
      minEducation = 'master'
    } else if (REQUIRE_BACHELOR_RE.test(text)) {
      minEducation = 'bachelor'
    }
  }

  return {
    maxAgeInclusive,
    maxAgeExclusive,
    requireResignedOnly,
    excludeStudentsAndFreshGrads,
    requiresCityRestriction,
    isCampusRole,
    minEducation,
    excludedCompanies
  }
}

const EMPTY_SECTION_VALUE_RE = /^(?:无|暂无|无经历|暂无经历|无工作经历|无项目经历|none|null|n\/a|-|--|—)$/i

function hasSubstantiveArrayEntries(
  items: ReadonlyArray<Record<string, unknown>> | undefined
): boolean {
  if (!Array.isArray(items) || items.length === 0) return false
  for (const item of items) {
    if (!item || typeof item !== 'object') continue
    const joined = Object.values(item)
      .filter((v) => typeof v === 'string' && v.trim().length > 0)
      .map((v) => String(v).trim())
      .join(' ')
    if (joined.length >= 12 && !EMPTY_SECTION_VALUE_RE.test(joined)) {
      return true
    }
  }
  return false
}

function hasSubstantiveWorkOrProjectText(fullText: string): boolean {
  if (!fullText) return false
  // Explicit dated experience range with body content (e.g. `2021.07-至今 某公司 研发工程师 ...`)
  if (/(?:19|20)\d{2}[./-]\d{1,2}\s*[-~至—]\s*(?:(?:19|20)\d{2}[./-]\d{1,2}|至今|现在)[^\n]{8,}/.test(fullText)) {
    return true
  }
  // Explicit multi-year R&D / work experience narrative (e.g. `工作经历：5 年精密仪器与量子测控研发经验...`)
  if (/\d+\s*年(?:以上)?[^\n。]{2,30}(?:经验|工作|研发|开发|工程|设计|项目)/.test(fullText)) {
    return true
  }
  // Named work/project section carrying non-placeholder body (>= 20 chars)
  const sectionMatches = fullText.matchAll(
    /(?:【(?:工作经历|项目经历|实习经历|科研经历)】|(?:工作经历|项目经历|实习经历|科研经历)[：:])\s*([^\n【]{1,200})/g
  )
  for (const m of sectionMatches) {
    const body = (m[1] ?? '').trim()
    if (body.length >= 18 && !EMPTY_SECTION_VALUE_RE.test(body)) {
      return true
    }
  }
  return false
}

export type CandidateRedlineResumeInput = Pick<ArchivedOriginalResume, 'fullText'> & {
  charCount?: number
  structured?: Partial<Omit<ArchivedOriginalResume['structured'], 'baseInfo'>> & {
    baseInfo?: Partial<ArchivedOriginalResume['structured']['baseInfo']>
  }
}

/**
 * Extracts deterministic candidate facts (effective char count, work/project presence, explicit age,
 * employment status, student/fresh-grad status) from an archived full online resume.
 * Ambiguous/missing attributes return `null`/`'unknown'` so callers never false-reject.
 */
export function extractCandidateHardFactsFromResume(
  resume: CandidateRedlineResumeInput | null | undefined,
  nowMs: number = Date.now()
): ExtractedCandidateHardFacts {
  const fullText = (resume?.fullText ?? '').trim()
  const effectiveCharCount = fullText.replace(/\s+/g, '').length
  const structured = resume?.structured

  const hasWorkOrProjectExperience =
    hasSubstantiveArrayEntries(
      structured?.workExperiences as ReadonlyArray<Record<string, unknown>> | undefined
    ) ||
    hasSubstantiveArrayEntries(
      structured?.projectExperiences as ReadonlyArray<Record<string, unknown>> | undefined
    ) ||
    hasSubstantiveWorkOrProjectText(fullText)

  // 1. Explicit age extraction (structured baseInfo.age/birthday first, then clear resume header markers)
  let age: number | null = null
  const rawBaseRec = structured?.baseInfo as Record<string, unknown> | undefined
  const rawBaseAge = structured?.baseInfo?.age
  if (typeof rawBaseAge === 'number' && Number.isInteger(rawBaseAge) && rawBaseAge >= 18 && rawBaseAge <= 75) {
    age = rawBaseAge
  } else if (typeof rawBaseAge === 'string') {
    const m = /(\d{2})/.exec(rawBaseAge)
    age = parseSafeAge(m?.[1])
  }
  if (age === null && rawBaseRec) {
    for (const k of ['birthday', 'birthDate', 'birth', 'birthYear']) {
      const fromBirth = parseAgeFromBirthString(rawBaseRec[k], nowMs)
      if (fromBirth !== null) {
        age = fromBirth
        break
      }
    }
  }
  if (age === null && fullText) {
    const ageHeaderScope = fullText.slice(0, 1500)
    const explicitAgeLabel = /年龄[：:\s]*(\d{2})(?:\s*周?岁)?(?=$|[\s|｜·•、,/，。；：:）)】\]男女])/.exec(
      ageHeaderScope
    )
    if (explicitAgeLabel) {
      age = parseSafeAge(explicitAgeLabel[1])
    }
    if (age === null) {
      const headerAgeRe =
        /(?:^|[\n\r\s|｜·•、,/，；：:（(【[男女])(\d{2})\s*周?岁(?=$|[\n\r\s|｜·•、,/，。；：:）)】\]男女本硕博大专中专高中0-9])/g
      for (const m of ageHeaderScope.matchAll(headerAgeRe)) {
        const matchIdx = m.index ?? 0
        const prefix = ageHeaderScope.slice(Math.max(0, matchIdx - 10), matchIdx)
        const suffix = ageHeaderScope.slice(matchIdx + m[0].length, matchIdx + m[0].length + 6)
        if (AGE_UNSAFE_PREFIX_RE.test(prefix) || AGE_UNSAFE_SUFFIX_RE.test(suffix)) {
          continue
        }
        const candidateAge = parseSafeAge(m[1])
        if (candidateAge !== null) {
          age = candidateAge
          break
        }
      }
    }
    if (age === null) {
      const birthMatch =
        /(?:出生(?:日期|年月|年份)?|生日)[：:\s]*(19[4-9]\d|200\d)(?:[年./-](\d{1,2})(?:[月./-](\d{1,2}))?)?/.exec(
          ageHeaderScope
        ) ??
        /(19[4-9]\d|200\d)\s*年(?:\s*(\d{1,2})\s*月)?\s*出生/.exec(ageHeaderScope) ??
        /生于\s*(19[4-9]\d|200\d)\s*年(?:\s*(\d{1,2})\s*月)?/.exec(ageHeaderScope)
      if (birthMatch) {
        const y = Number.parseInt(birthMatch[1]!, 10)
        const mo = birthMatch[2] ? Number.parseInt(birthMatch[2], 10) : null
        const d = birthMatch[3] ? Number.parseInt(birthMatch[3], 10) : null
        age = computeAgeFromBirthDate(y, mo, d, nowMs)
      }
    }
  }

  // 2. Work years hint (helps avoid misclassifying senior engineers in part-time MBA as fresh students)
  let workYearsHint: number | null = null
  const rawWorkYears = structured?.baseInfo?.workYears
  if (typeof rawWorkYears === 'string') {
    const ym = /(\d{1,2})\s*年/.exec(rawWorkYears)
    if (ym) workYearsHint = Number.parseInt(ym[1]!, 10)
    else if (/应届|在校|无工作经验|0年/.test(rawWorkYears)) workYearsHint = 0
  }
  if (workYearsHint === null && fullText) {
    const ym = /(?:工作经验|工作年限)[：:]\s*(\d{1,2})\s*年|[\s|·、,/](\d{1,2})\s*年(?:工作)?经验/.exec(
      fullText
    )
    if (ym) {
      workYearsHint = Number.parseInt((ym[1] ?? ym[2])!, 10)
    } else if (/(?:无工作经验|应届毕业生|应届生|在校生|工作经验[：:]\s*(?:应届|0年|无))/.test(fullText)) {
      workYearsHint = 0
    }
  }

  // 3. Employment & student/fresh-grad status extraction
  const statusCorpus = [
    structured?.baseInfo?.workStatus ?? '',
    structured?.baseInfo?.workYears ?? '',
    fullText.slice(0, 1200)
  ]
    .filter(Boolean)
    .join('\n')

  let employmentStatus: ExtractedCandidateHardFacts['employmentStatus'] = 'unknown'
  const explicitResigned =
    /(?:求职状态|当前状态|在职状态)?[：:]?\s*(?:离职[-—·、/\s]*(?:随时到岗|正在找工作|寻找机会|看机会)?|已离职|目前离职|待业)/.test(
      statusCorpus
    )
  const explicitEmployed =
    !explicitResigned &&
    /(?:求职状态|当前状态|在职状态)[：:]\s*在职|在职[-—·、/\s]*(?:暂不考虑|考虑机会|月内到岗|看看新机会|看机会|寻找新机会|急寻新工作)/.test(
      statusCorpus
    )

  const currentYear = new Date(nowMs).getUTCFullYear()
  const currentMonth = new Date(nowMs).getUTCMonth() + 1

  let gradYearHint: number | null = null
  const gradClassMatch = /(?:20)?(2[5-9]|3[0-5])\s*届/.exec(statusCorpus)
  if (gradClassMatch) {
    gradYearHint = 2000 + Number.parseInt(gradClassMatch[1]!, 10)
  }

  const hasExplicitStudentLabel =
    /(?:求职状态|当前状态|在职状态)[：:]\s*(?:在校|应届)|在校[-—·、/\s]*(?:暂不考虑|考虑机会|寻实习|找工作|学生|在读|月内到岗)|(?:^|[\s|·、,/（(])(?:在校生|在校学生|在读硕士|在读博士|在读本科|在读研究生|应届毕业生|应届生)(?=$|[\s|·、,/）)，。；;])/.test(
      statusCorpus
    )
  const isFutureGradWithoutSeniorWork = Boolean(
    gradYearHint !== null &&
      (gradYearHint > currentYear || (gradYearHint === currentYear && currentMonth <= 8)) &&
      (workYearsHint === null || workYearsHint < 2)
  )

  const isCurrentStudentOrFreshGrad = Boolean(
    (hasExplicitStudentLabel && (workYearsHint === null || workYearsHint < 2)) ||
      isFutureGradWithoutSeniorWork
  )

  if (isCurrentStudentOrFreshGrad) {
    employmentStatus = 'student_or_fresh'
  } else if (explicitResigned) {
    employmentStatus = 'resigned'
  } else if (explicitEmployed) {
    employmentStatus = 'employed'
  }

  // 4. Highest education extraction (structured education fields first, then clear resume header/edu markers)
  const classifyEduLevel = (raw?: string | null): CandidateEducationLevel | null => {
    const s = String(raw ?? '').trim()
    if (!s) return null
    if (/博士|Ph\.?D\b/i.test(s)) return 'doctor'
    if (/硕士|研究生|MBA|EMBA|Master/i.test(s)) return 'master'
    if (/本科|学士|Bachelor/i.test(s)) return 'bachelor'
    if (/大专|专科|高职/.test(s)) return 'associate'
    if (/中专|高中|职高|技校/.test(s)) return 'high_school'
    return null
  }
  let highestEducation: CandidateEducationLevel | null = null
  const bumpEdu = (lvl: CandidateEducationLevel | null) => {
    if (!lvl) return
    if (!highestEducation || EDUCATION_RANK[lvl] > EDUCATION_RANK[highestEducation]) {
      highestEducation = lvl
    }
  }
  const baseRec = structured?.baseInfo as Record<string, unknown> | undefined
  bumpEdu(classifyEduLevel(typeof baseRec?.education === 'string' ? baseRec.education : undefined))
  bumpEdu(classifyEduLevel(typeof baseRec?.degree === 'string' ? baseRec.degree : undefined))
  const eduEntries = (structured as Record<string, unknown> | undefined)?.educations ??
    (structured as Record<string, unknown> | undefined)?.educationExperiences ??
    (structured as Record<string, unknown> | undefined)?.eduList
  if (Array.isArray(eduEntries)) {
    for (const entry of eduEntries) {
      if (!entry || typeof entry !== 'object') continue
      const rec = entry as Record<string, unknown>
      for (const k of ['degree', 'education', 'educationLevel', 'level', 'title']) {
        if (typeof rec[k] === 'string') bumpEdu(classifyEduLevel(rec[k] as string))
      }
    }
  }
  if (!highestEducation && fullText) {
    const eduHeaderScope = fullText.slice(0, 1500)
    const explicitEduLine =
      /(?:最高学历|学历)[：:]\s*(博士|硕士|研究生|MBA|EMBA|本科|大专|专科|中专|高中)/.exec(
        eduHeaderScope
      )
    if (explicitEduLine) {
      bumpEdu(classifyEduLevel(explicitEduLine[1]))
    } else {
      const eduSectionMatch =
        /(?:【教育经历】|【教育背景】|教育经历[：:]|教育背景[：:])([\s\S]{0,600})/.exec(fullText)
      const scanText = eduSectionMatch ? eduSectionMatch[1]! : eduHeaderScope
      for (const m of scanText.matchAll(
        /(?:^|[\s|·、,/（(])(博士|硕士|研究生|MBA|EMBA|本科|大专|专科|中专|高中)(?=$|[\s|·、,/）)，。；;])/g
      )) {
        bumpEdu(classifyEduLevel(m[1]))
      }
    }
  }

  // 5. Company names extraction from structured work experiences + baseInfo (for generic excludedCompanies matching)
  const companyNames: string[] = []
  const seenCompanies = new Set<string>()
  const pushCompany = (val: unknown) => {
    if (typeof val !== 'string') return
    const clean = val.trim()
    if (clean.length < 2) return
    const key = clean.toLowerCase()
    if (seenCompanies.has(key)) return
    seenCompanies.add(key)
    companyNames.push(clean)
  }
  if (baseRec) {
    pushCompany(baseRec.company)
    pushCompany(baseRec.currentCompany)
    pushCompany(baseRec.companyName)
  }
  const workEntries =
    structured?.workExperiences ??
    ((structured as Record<string, unknown> | undefined)?.workList as
      | ReadonlyArray<Record<string, unknown>>
      | undefined)
  if (Array.isArray(workEntries)) {
    for (const w of workEntries) {
      if (!w || typeof w !== 'object') continue
      const rec = w as unknown as Record<string, unknown>
      pushCompany(rec.company)
      pushCompany(rec.companyName)
      pushCompany(rec.orgName)
    }
  }

  return {
    effectiveCharCount,
    hasWorkOrProjectExperience,
    age,
    employmentStatus,
    isCurrentStudentOrFreshGrad,
    gradYearHint,
    workYearsHint,
    highestEducation,
    companyNames
  }
}

export function evaluateCandidateGreetHardRedlines(params: {
  resume: CandidateRedlineResumeInput | null | undefined
  jobPromptText?: string | null
  jobTitle?: string | null
  excludedCompanies?: readonly string[] | null
  hasVerifiedOriginalAttachment?: boolean
  nowMs?: number
}): EvaluateHardRedlinesResult {
  const rules = parseJobPromptHardRedlines(
    params.jobPromptText,
    params.jobTitle,
    params.excludedCompanies
  )
  const facts = extractCandidateHardFactsFromResume(params.resume, params.nowMs)
  const violations: HardRedlineViolation[] = []

  // 1. Minimum resume length guard against empty-shell resumes (<200 effective chars & no work/project experience)
  if (
    params.resume &&
    params.hasVerifiedOriginalAttachment !== true &&
    facts.effectiveCharCount < MIN_SUBSTANTIVE_RESUME_CHARS &&
    !facts.hasWorkOrProjectExperience
  ) {
    violations.push({
      type: 'empty_shell_resume',
      rule: `完整在线简历有效字数须 >= ${MIN_SUBSTANTIVE_RESUME_CHARS} 字或具备真实工作/项目经历`,
      observed: `有效字数 ${facts.effectiveCharCount} 字且无工作/项目经历`,
      message: `空壳简历拦截：候选人在线简历仅 ${facts.effectiveCharCount} 有效字符且无工作/项目经历，严禁盲打招呼。`
    })
  }

  // 2. Explicit maximum age cap (ONLY when candidate age is explicitly known in resume)
  if (facts.age !== null) {
    if (rules.maxAgeExclusive !== null && facts.age >= rules.maxAgeExclusive) {
      violations.push({
        type: 'age_limit_exceeded',
        rule: `年龄硬红线（< ${rules.maxAgeExclusive} 岁）`,
        observed: `${facts.age} 岁`,
        message: `超龄硬红线拦截：候选人年龄 ${facts.age} 岁，违反校准台年龄上限（满 ${rules.maxAgeExclusive} 岁不打 / ${rules.maxAgeExclusive} 岁以下）。`
      })
    } else if (rules.maxAgeInclusive !== null && facts.age > rules.maxAgeInclusive) {
      violations.push({
        type: 'age_limit_exceeded',
        rule: `年龄硬红线（<= ${rules.maxAgeInclusive} 岁）`,
        observed: `${facts.age} 岁`,
        message: `超龄硬红线拦截：候选人年龄 ${facts.age} 岁，超过校准台年龄上限（≤ ${rules.maxAgeInclusive} 岁）。`
      })
    }
  }

  // 3. Explicit resigned-only / exclude-employed rule (unknown employment status is NEVER blocked)
  if (rules.requireResignedOnly && facts.employmentStatus === 'employed') {
    violations.push({
      type: 'employed_excluded',
      rule: '岗位硬红线：仅招已离职 / 排除在职人员',
      observed: '简历明确标示在职状态',
      message: '在职排除硬红线拦截：校准台明确要求仅招已离职/排除在职，而候选人简历标示为在职状态，禁止打招呼。'
    })
  }

  // 4. Explicit social-only / exclude-students-and-fresh-grads rule (campus/unregistered jobs NEVER blocked)
  if (rules.excludeStudentsAndFreshGrads && facts.isCurrentStudentOrFreshGrad) {
    const gradNote = facts.gradYearHint ? `（${facts.gradYearHint}届）` : ''
    violations.push({
      type: 'student_or_fresh_grad_excluded',
      rule: '岗位硬红线：社招排除在校生与应届生',
      observed: `简历明确标示在校生/应届生${gradNote}`,
      message: `社招排除在校/应届硬红线拦截：校准台明确排除在校生与应届生，候选人为在校/应届背景${gradNote}，禁止打招呼。`
    })
  }

  // 5. Generic Calibration Studio excludedCompanies rule (strictly tenant-neutral, zero hardcoded company names)
  if (rules.excludedCompanies.length > 0 && params.resume) {
    const fullTextNormalized = (params.resume.fullText ?? '').replace(/\s+/g, '').toLowerCase()
    const normalizedCandCompanies = facts.companyNames.map((c) => ({
      raw: c,
      norm: normalizeCompanyToken(c)
    }))
    for (const excluded of rules.excludedCompanies) {
      const normExcl = normalizeCompanyToken(excluded)
      if (normExcl.length < 2) continue
      const matchedStructured = normalizedCandCompanies.find(
        (c) => c.norm.length >= 2 && (c.norm.includes(normExcl) || normExcl.includes(c.norm))
      )
      const matchedInText = !matchedStructured && normExcl.length >= 3 && fullTextNormalized.includes(normExcl)
      if (matchedStructured || matchedInText) {
        const observedName = matchedStructured ? matchedStructured.raw : excluded
        violations.push({
          type: 'excluded_company_matched',
          rule: `校准台通用排除公司红线：${excluded}`,
          observed: `候选人履历命中排除公司「${observedName}」`,
          message: `排除公司硬红线拦截：候选人履历命中校准台配置的排除公司「${excluded}」，禁止打招呼。`
        })
        break
      }
    }
  }

  // 6. Explicit minimum education floor (ONLY when candidate's highest education is explicitly known & strictly lower)
  if (rules.minEducation !== null && facts.highestEducation !== null) {
    if (EDUCATION_RANK[facts.highestEducation] < EDUCATION_RANK[rules.minEducation]) {
      const reqLabel = EDUCATION_LABEL_CN[rules.minEducation]
      const obsLabel = EDUCATION_LABEL_CN[facts.highestEducation]
      violations.push({
        type: 'education_below_minimum',
        rule: `学历硬红线：要求${reqLabel}及以上`,
        observed: `简历最高学历为${obsLabel}`,
        message: `学历硬红线拦截：校准台明确要求${reqLabel}及以上，候选人最高学历为${obsLabel}，禁止为凑数放水打招呼。`
      })
    }
  }

  if (violations.length === 0) {
    return { allowed: true, violations, facts, rules }
  }

  return {
    allowed: false,
    code: CANDIDATE_HARD_REDLINE_VIOLATION_CODE,
    violations,
    facts,
    rules,
    message: `代码级硬红线守门拦截（${CANDIDATE_HARD_REDLINE_VIOLATION_CODE}，0 网络外发）：${violations
      .map((v) => v.message)
      .join(' ')}请直接跳过该候选人继续评估下一位，严禁绕过红线强行打招呼。`
  }
}

/**
 * Prevents contradictory review saves where a candidate who was already greeted (`greeted=true`)
 * or scored highly (`score >= 75`) is paradoxically labeled `decision="reject"`.
 */
export function findReviewDecisionContradictions(
  candidates: ReadonlyArray<{
    uid: string
    name: string
    decision: CandidateDecision
    score: number
    greeted?: boolean
  }>
): ReviewDecisionContradiction[] {
  const contradictions: ReviewDecisionContradiction[] = []
  for (const cand of candidates) {
    if (cand.decision !== 'reject') continue
    const isGreeted = cand.greeted === true
    const isHighScore = typeof cand.score === 'number' && Number.isFinite(cand.score) && cand.score >= 75
    if (isGreeted || isHighScore) {
      const reasons: string[] = []
      if (isGreeted) reasons.push('已打招呼(greeted=true)')
      if (isHighScore) reasons.push(`高评分(${cand.score}分>=75)`)
      contradictions.push({
        uid: cand.uid,
        name: cand.name,
        decision: cand.decision,
        score: cand.score,
        greeted: isGreeted,
        reason: `${cand.name}(${cand.uid}) ${reasons.join('且')} 却被标为 decision="reject"`
      })
    }
  }
  return contradictions
}

export function buildJobPromptMissingHighRiskAlert(
  platform: PlatformId | 'all',
  jobId?: string | null,
  jobTitle?: string | null
): JobPromptMissingHighRiskAlert {
  const targetLabel = jobTitle?.trim() || jobId?.trim() || '当前岗位'
  return {
    code: JOB_PROMPT_MISSING_HIGH_RISK_CODE,
    platform,
    jobId: jobId?.trim() || null,
    jobTitle: jobTitle?.trim() || null,
    message: `【高风险告警 ${JOB_PROMPT_MISSING_HIGH_RISK_CODE}】「${targetLabel}」在校准台（job-prompts.json）完全缺失画像与硬红线！请严格按岗位明确要求逐条核对、严禁跨行业或凭直觉宽泛打招呼，并在本轮汇报末尾明确提醒 HR 尽快补充校准台岗位画像。`
  }
}

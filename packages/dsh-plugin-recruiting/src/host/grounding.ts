import {
  mergeCandidateHandoffProfile,
  mergeCommunicationConfirmations,
  sanitizeCommunicationConfirmationsDetailed
} from '../shared/communication-confirmations.js'
import type {
  CandidateAttachment,
  CandidateDecision,
  CandidateEvidence,
  CandidatePushState,
  ReviewCandidate,
  ReviewRoundFile
} from '../shared/types.js'

function normalizeWhitespace(input: string): string {
  return input.replace(/\s+/g, ' ').trim()
}

/**
 * Verifies that `sourceQuote` appears verbatim (exact or whitespace-normalized)
 * inside the candidate's raw resume text.
 */
export function verifySourceQuoteInText(sourceQuote: string, resumeText: string): boolean {
  const quote = sourceQuote.trim()
  if (!quote || !resumeText) return false
  if (resumeText.includes(quote)) return true
  const normQuote = normalizeWhitespace(quote)
  const normResume = normalizeWhitespace(resumeText)
  return Boolean(normQuote.length >= 4 && normResume.includes(normQuote))
}

function hasEducationSchoolMention(text: string): boolean {
  return /(?:大学|学院|大学本科|985|211|双一流|中科大|哈工大|华中科大|东南大学|清北|清华|北大|浙大|上交|复旦|西电|合工大|南理工)/.test(
    text
  )
}

function hasExperienceYearsMention(text: string): boolean {
  return /(?:\d+\s*年(?:以上)?(?:经验|工作|研发|开发)|20\d{2}\s*[./-]\s*(?:20\d{2}|至今|现在))/.test(
    text
  )
}

export interface GroundingCandidateResult {
  candidate: ReviewCandidate
  strippedQuotes: number
  strippedCommunicationConfirmations: number
  missingHardRequirements: string[]
  downgradedFromRecommend: boolean
}

export interface GroundingRoundResult {
  candidates: ReviewCandidate[]
  totalQuotesChecked: number
  totalQuotesMatched: number
  totalStrippedQuotes: number
  totalStrippedCommunicationConfirmations: number
  downgradedUids: string[]
}

export function buildCandidateGroundingCorpus(candidate: Partial<ReviewCandidate>): string {
  const parts: string[] = []
  if (candidate.rawResumeText) parts.push(candidate.rawResumeText)
  if (candidate.resumeBlocks?.length) {
    for (const block of candidate.resumeBlocks) {
      parts.push(`${block.period} ${block.org} ${block.detail}`)
    }
  }
  if (candidate.education) parts.push(candidate.education)
  if (candidate.experienceYears) parts.push(candidate.experienceYears)
  if (candidate.currentTitle) parts.push(candidate.currentTitle)
  if (candidate.company) parts.push(candidate.company)
  return parts.filter(Boolean).join('\n')
}

function preserveAttachmentMetadata(
  incoming: CandidateAttachment | undefined,
  existing: CandidateAttachment | undefined
): CandidateAttachment {
  const fallbackNone: CandidateAttachment = {
    kind: 'none',
    verified: false,
    localPath: null,
    sha256: null,
    filename: null
  }

  // Never lose a previously verified original attachment during re-screening!
  if (existing && existing.kind === 'original_attachment' && existing.verified) {
    if (!incoming || incoming.kind !== 'original_attachment' || !incoming.verified) {
      return { ...existing }
    }
    return {
      ...existing,
      ...incoming,
      localPath: incoming.localPath ?? existing.localPath,
      sha256: incoming.sha256 ?? existing.sha256,
      filename: incoming.filename ?? existing.filename
    }
  }

  return incoming ? { ...incoming } : fallbackNone
}

function preservePushState(
  incoming: CandidatePushState | undefined,
  existing: CandidatePushState | undefined
): CandidatePushState {
  const defaultState: CandidatePushState = {
    status: 'not_pushed',
    requestId: null,
    batchId: null
  }
  // Never overwrite an active/locked/succeeded push state from an AI review save!
  if (
    existing &&
    (existing.status === 'succeeded' ||
      existing.status === 'unknown' ||
      existing.status === 'pushing')
  ) {
    return { ...existing }
  }
  return incoming ? { ...incoming } : (existing ? { ...existing } : defaultState)
}

/**
 * Enforces verbatim `sourceQuote` grounding, anti-hallucination missing-requirement gap placement,
 * and preservation of verified attachment metadata & push locks when saving or re-screening a round.
 */
export function enforceCandidateGrounding(
  incoming: ReviewCandidate,
  jobRequirements = '',
  existing?: ReviewCandidate
): GroundingCandidateResult {
  const mergedResumeText = incoming.rawResumeText ?? existing?.rawResumeText
  const mergedResumeBlocks = incoming.resumeBlocks ?? existing?.resumeBlocks
  const mergedEducation = incoming.education ?? existing?.education
  const mergedExperience = incoming.experienceYears ?? existing?.experienceYears
  const mergedTitle = incoming.currentTitle ?? existing?.currentTitle
  const mergedCompany = incoming.company ?? existing?.company
  const mergedCity = incoming.city ?? existing?.city
  const mergedSalary = incoming.salary ?? existing?.salary

  const corpus = buildCandidateGroundingCorpus({
    rawResumeText: mergedResumeText,
    resumeBlocks: mergedResumeBlocks,
    education: mergedEducation,
    experienceYears: mergedExperience,
    currentTitle: mergedTitle,
    company: mergedCompany
  })

  const validEvidence: CandidateEvidence[] = []
  let strippedQuotes = 0

  for (const ev of incoming.evidence) {
    if (!corpus) {
      // No raw resume text available at all -> cannot ground quote
      strippedQuotes += 1
      continue
    }
    if (verifySourceQuoteInText(ev.sourceQuote, corpus)) {
      validEvidence.push(ev)
    } else {
      strippedQuotes += 1
    }
  }

  const gaps = [...incoming.gaps]
  const addGapIfMissing = (pattern: RegExp, gapText: string) => {
    if (!gaps.some((g) => pattern.test(g))) {
      gaps.push(gapText)
    }
  }

  if (strippedQuotes > 0) {
    addGapIfMissing(
      /未锚定|原文核实|未在简历原文/,
      '部分 AI 引文未在简历原文中逐字命中，已自动剔除待人工核实'
    )
  }

  // Independent channel for chat-confirmed facts: NEVER inject into resume corpus,
  // sanitize & strip missing-quote/PII-only fabrications, and monotonically merge existing.
  const sanitizedIncomingConfirmations = sanitizeCommunicationConfirmationsDetailed(
    incoming.communicationConfirmations,
    { defaultPlatform: incoming.platform ?? existing?.platform }
  )
  const strippedCommunicationConfirmations = sanitizedIncomingConfirmations.strippedCount
  if (strippedCommunicationConfirmations > 0) {
    addGapIfMissing(
      /站内沟通补证|候选人原话/,
      '部分站内沟通补证缺少候选人原话摘录或仅含敏感联系方式，已自动剔除待人工核实'
    )
  }
  const mergedConfirmations = mergeCommunicationConfirmations(
    existing?.communicationConfirmations,
    sanitizedIncomingConfirmations.items,
    { defaultPlatform: incoming.platform ?? existing?.platform }
  )
  const mergedHandoffProfile = mergeCandidateHandoffProfile(
    existing?.handoffProfile,
    incoming.handoffProfile
  )

  const missingHardRequirements: string[] = []
  const jdRequiresSchool = /(?:211|985|本科院校|双一流|学历)/.test(jobRequirements)
  const jdRequiresYears = /(?:\d+\s*年(?:以上)?(?:工作|研发|开发)?经验|工作年限)/.test(
    jobRequirements
  )

  const missingSchool = jdRequiresSchool && !hasEducationSchoolMention(corpus)
  const missingYears = jdRequiresYears && !hasExperienceYearsMention(corpus)

  if (missingSchool) {
    missingHardRequirements.push('education_school')
    addGapIfMissing(/本科|院校|学校|学历/, '简历未体现本科毕业院校（211/985 待核实）')
  }
  if (missingYears) {
    missingHardRequirements.push('experience_years')
    addGapIfMissing(/年限|经验/, '简历未体现具体工作年限（待人工核实）')
  }

  let decision: CandidateDecision = incoming.decision
  let score = Math.round(Math.min(100, Math.max(0, incoming.score)))
  let downgradedFromRecommend = false

  if ((missingSchool || missingYears) && decision === 'recommend') {
    decision = 'review'
    score = Math.min(score, 78)
    downgradedFromRecommend = true
  }

  const {
    communicationConfirmations: _incomingConfirmations,
    handoffProfile: _incomingHandoffProfile,
    ...incomingRest
  } = incoming

  const candidate: ReviewCandidate = {
    ...incomingRest,
    decision,
    score,
    evidence: validEvidence,
    gaps,
    attachment: preserveAttachmentMetadata(incoming.attachment, existing?.attachment),
    pushState: preservePushState(incoming.pushState, existing?.pushState),
    ...(mergedTitle !== undefined ? { currentTitle: mergedTitle } : {}),
    ...(mergedCompany !== undefined ? { company: mergedCompany } : {}),
    ...(mergedSalary !== undefined ? { salary: mergedSalary } : {}),
    ...(mergedExperience !== undefined ? { experienceYears: mergedExperience } : {}),
    ...(mergedEducation !== undefined ? { education: mergedEducation } : {}),
    ...(mergedCity !== undefined ? { city: mergedCity } : {}),
    ...(mergedResumeText !== undefined ? { rawResumeText: mergedResumeText } : {}),
    ...(mergedResumeBlocks !== undefined ? { resumeBlocks: mergedResumeBlocks } : {}),
    ...(mergedConfirmations.length > 0 ? { communicationConfirmations: mergedConfirmations } : {}),
    ...(mergedHandoffProfile ? { handoffProfile: mergedHandoffProfile } : {})
  }

  return {
    candidate,
    strippedQuotes,
    strippedCommunicationConfirmations,
    missingHardRequirements,
    downgradedFromRecommend
  }
}

export function enforceRoundGrounding(
  incomingCandidates: readonly ReviewCandidate[],
  jobRequirements = '',
  existingRound?: ReviewRoundFile | null
): GroundingRoundResult {
  const existingMap = new Map<string, ReviewCandidate>()
  if (existingRound) {
    for (const c of existingRound.candidates) {
      existingMap.set(c.uid, c)
    }
  }

  const normalized: ReviewCandidate[] = []
  let totalQuotesChecked = 0
  let totalQuotesMatched = 0
  let totalStrippedQuotes = 0
  let totalStrippedCommunicationConfirmations = 0
  const downgradedUids: string[] = []

  for (const incoming of incomingCandidates) {
    const existing = existingMap.get(incoming.uid)
    const checked = enforceCandidateGrounding(incoming, jobRequirements, existing)
    totalQuotesChecked += incoming.evidence.length
    totalQuotesMatched += checked.candidate.evidence.length
    totalStrippedQuotes += checked.strippedQuotes
    totalStrippedCommunicationConfirmations += checked.strippedCommunicationConfirmations
    if (checked.downgradedFromRecommend) {
      downgradedUids.push(checked.candidate.uid)
    }
    normalized.push(checked.candidate)
  }

  return {
    candidates: normalized,
    totalQuotesChecked,
    totalQuotesMatched,
    totalStrippedQuotes,
    totalStrippedCommunicationConfirmations,
    downgradedUids
  }
}

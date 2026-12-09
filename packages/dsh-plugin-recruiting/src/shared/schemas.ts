import { z } from 'zod'
export { DEFAULT_CHANNEL_REGISTRY, getChannelDescriptor } from './channels.js'

export const platformIdSchema = z.enum(['liepin', 'boss', 'zhilian', '51job'])

export const channelAvailabilitySchema = z.enum(['enabled', 'planned'])

export const channelControlStateSchema = z.enum([
  'logged_out',
  'human_gui',
  'syncing_to_ai',
  'ai_running',
  'pausing_ai',
  'intervention_required'
])

export const channelDescriptorSchema = z.object({
  platform: platformIdSchema,
  label: z.string().min(1),
  shortLabel: z.string().min(1),
  partition: z.string().regex(/^persist:dsh-recruit-(liepin|boss|zhilian|51job)$/),
  allowedDomains: z.array(z.string().min(1)).min(1),
  availability: channelAvailabilitySchema,
  homeUrl: z.string().url(),
  loginUrl: z.string().url(),
  description: z.string().min(1)
})

export const browserCookieSnapshotSchema = z.object({
  name: z.string().min(1),
  value: z.string(),
  domain: z.string().optional(),
  hostOnly: z.boolean().optional(),
  path: z.string().optional(),
  secure: z.boolean().optional(),
  httpOnly: z.boolean().optional(),
  session: z.boolean().optional(),
  expirationDate: z.number().optional(),
  partitionKey: z
    .union([
      z.string(),
      z
        .object({
          topLevelSite: z.string().optional(),
          hasCrossSiteAncestor: z.boolean().optional()
        })
        .passthrough()
    ])
    .nullable()
    .optional(),
  partitioned: z.boolean().optional(),
  partitionKeyOpaque: z.boolean().optional(),
  firstPartyDomain: z.string().optional()
})

export const browserSessionSnapshotSchema = z.object({
  cookies: z.array(browserCookieSnapshotSchema),
  userAgent: z.string(),
  url: z.string()
})

export const candidateEvidenceSchema = z.object({
  claim: z.string().min(1),
  sourceQuote: z.string().min(1)
})

export const candidateAttachmentSchema = z.object({
  kind: z.enum(['original_attachment', 'none']),
  verified: z.boolean(),
  localPath: z.string().min(1).nullable(),
  sha256: z
    .string()
    .regex(/^[a-f0-9]{64}$/i)
    .nullable(),
  filename: z.string().min(1).nullable(),
  reason: z.string().nullable().optional(),
  sizeLabel: z.string().nullable().optional(),
  sourceUrl: z.string().nullable().optional()
})

export const candidatePushStateSchema = z.object({
  status: z.enum(['not_pushed', 'pushing', 'succeeded', 'unknown', 'failed']),
  requestId: z.string().min(1).nullable(),
  batchId: z.string().min(1).nullable(),
  reconciledAt: z.string().nullable().optional(),
  lastError: z.string().nullable().optional()
})

export const candidateResumeBlockSchema = z.object({
  period: z.string(),
  org: z.string(),
  detail: z.string()
})

export const humanCalibrationVerdictSchema = z.enum([
  'unreviewed',
  'aligned',
  'false_positive',
  'false_negative'
])

export const sourcingChannelSchema = z.enum(['recommend', 'search', 'im'])

export function normalizeSourcingChannel(raw: unknown): 'recommend' | 'search' | 'im' | null {
  if (typeof raw !== 'string') return null
  const val = raw.trim().toLowerCase()
  if (!val) return null
  if (
    val === 'recommend' ||
    val === 'recommend_tab' ||
    val === 'recommend_list' ||
    val === 'recommend_pool' ||
    val === 'talent' ||
    val === 'recommendation' ||
    val === '推荐' ||
    val === '推荐池' ||
    val.includes('recommend')
  ) {
    return 'recommend'
  }
  if (
    val === 'search' ||
    val === 'search_tab' ||
    val === 'search_list' ||
    val === 'search_chat' ||
    val === 'keyword_search' ||
    val === '搜索' ||
    val === '条件搜索' ||
    val.includes('search')
  ) {
    return 'search'
  }
  if (
    val === 'im' ||
    val === 'im_session_detail' ||
    val === 'im_chat' ||
    val === 'im_inbox' ||
    val === 'chat' ||
    val === 'inbox' ||
    val === 'conversation' ||
    val === 'conversations' ||
    val === 'unread' ||
    val === 'greeting' ||
    val === 'proactive' ||
    val === '沟通' ||
    val === '主动沟通' ||
    val === '收件箱' ||
    val.startsWith('im_') ||
    val.includes('session_detail') ||
    val.includes('conversation') ||
    val.includes('inbox')
  ) {
    return 'im'
  }
  return null
}

export function extractSourcingChannelFromResumePayload(
  payload: unknown
): 'recommend' | 'search' | 'im' | null {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null
  const obj = payload as Record<string, unknown>
  const asObj = (v: unknown): Record<string, unknown> | null =>
    v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null

  const reqObj = asObj(obj.request)
  const reqBody = asObj(reqObj?.body)
  const dataObj = asObj(obj.data)
  const dataReqBody = asObj(asObj(dataObj?.request)?.body)
  const rdvObj = asObj(obj.resumeDetailVo)
  const rdvReqBody = asObj(asObj(rdvObj?.request)?.body)

  const candidates: unknown[] = [
    obj.sourcingChannel,
    obj.enterScene,
    obj.context,
    obj.channel,
    obj.origin,
    reqBody?.enterScene,
    reqBody?.scene,
    reqBody?.source,
    reqObj?.context,
    reqObj?.channel,
    reqObj?.source,
    dataReqBody?.enterScene,
    dataReqBody?.scene,
    dataObj?.enterScene,
    dataObj?.context,
    dataObj?.channel,
    rdvReqBody?.enterScene,
    rdvReqBody?.scene,
    obj.source,
    dataObj?.source
  ]

  for (const cand of candidates) {
    const normalized = normalizeSourcingChannel(cand)
    if (normalized) return normalized
  }
  return null
}

export function inferSourcingChannelFromIdentifier(
  raw: string | null | undefined
): 'recommend' | 'search' | 'im' | null {
  if (!raw) return null
  const text = raw.trim()
  if (!text) return null
  const direct = normalizeSourcingChannel(text)
  if (direct) return direct
  const lower = text.toLowerCase()
  if (
    /(?:^|[-_/:\s])(unread|inbox|im|chat|conversation|greeting|attach)(?:$|[-_/:\s])/.test(lower) ||
    /(未读|主动沟通|沟通|收件|打招呼)/.test(text)
  ) {
    return 'im'
  }
  if (/(?:^|[-_/:\s])search(?:$|[-_/:\s])/.test(lower) || /搜索/.test(text)) {
    return 'search'
  }
  if (/(?:^|[-_/:\s])(recommend|rec)(?:$|[-_/:\s])/.test(lower) || /推荐池?/.test(text)) {
    return 'recommend'
  }
  return null
}

export const jobCalibrationStatusSchema = z.enum(['draft', 'calibrating', 'calibrated'])

export const platformKeywordsMapSchema = z
  .object({
    liepin: z.array(z.string().trim().min(1).max(60)).max(30).optional(),
    boss: z.array(z.string().trim().min(1).max(60)).max(30).optional(),
    zhilian: z.array(z.string().trim().min(1).max(60)).max(30).optional(),
    '51job': z.array(z.string().trim().min(1).max(60)).max(30).optional()
  })
  .optional()

export const reviewCandidateSchema = z.object({
  uid: z.string().min(1),
  name: z.string().min(1),
  decision: z.enum(['recommend', 'review', 'reject']),
  score: z.number().min(0).max(100),
  summary: z.string(),
  evidence: z.array(candidateEvidenceSchema),
  gaps: z.array(z.string()),
  draftReason: z.string(),
  aiDecision: z.enum(['recommend', 'review', 'reject']).optional(),
  humanVerdict: humanCalibrationVerdictSchema.optional(),
  calibrationNote: z.string().max(1_000).optional(),
  sourcingChannel: sourcingChannelSchema.nullable().optional(),
  attachment: candidateAttachmentSchema,
  pushState: candidatePushStateSchema,
  sourceEvidence: z.string().optional(),
  currentTitle: z.string().optional(),
  company: z.string().optional(),
  salary: z.string().optional(),
  experienceYears: z.string().optional(),
  education: z.string().optional(),
  city: z.string().optional(),
  rawResumeText: z.string().optional(),
  resumeBlocks: z.array(candidateResumeBlockSchema).optional(),
  hasArchivedOriginalResume: z.boolean().optional(),
  originalResumeSha256: z.string().nullable().optional(),
  originalResumeCharCount: z.number().int().nonnegative().nullable().optional(),
  originalResumeArchivedAt: z.string().nullable().optional()
})

export const jobContextSchema = z.object({
  key: z.string().min(1),
  title: z.string().min(1),
  requirements: z.string().optional(),
  recruitmentType: z.enum(['social', 'campus', 'unknown']).optional()
})

export const reviewRoundFileSchema = z.object({
  schemaVersion: z.literal(1),
  platform: platformIdSchema,
  roundId: z.string().min(1).max(120),
  jobContext: jobContextSchema,
  updatedAt: z.string().min(1),
  candidates: z.array(reviewCandidateSchema)
})

export const pushTransactionSchema = z.object({
  requestId: z.string().min(1).max(160),
  platform: platformIdSchema,
  roundId: z.string().min(1),
  sourceBatchId: z.string().min(1),
  sourceRunId: z.string().min(1),
  title: z.string().min(1),
  account: z.string().min(1),
  candidateUids: z.array(z.string().min(1)).min(1),
  reviewerIds: z.array(z.string().min(1)).min(1),
  materialIds: z.record(z.string(), z.string()),
  status: z.enum(['pending', 'pushing', 'succeeded', 'unknown', 'failed']),
  batchId: z.string().min(1).nullable(),
  locked: z.boolean(),
  createdAt: z.string().min(1),
  updatedAt: z.string().min(1),
  reconciledAt: z.string().nullable(),
  lastError: z.string().nullable()
})

export const zhiyuReviewerSchema = z.object({
  userId: z.string().min(1),
  name: z.string().min(1),
  department: z.string(),
  title: z.string(),
  employeeNo: z.string(),
  status: z.string().optional()
})

export const zhiyuAuthStatusSchema = z.object({
  authenticated: z.boolean(),
  origin: z.string().url(),
  userId: z.string().nullable(),
  userName: z.string().nullable(),
  agentId: z.string().nullable(),
  role: z.enum(['admin', 'member']).nullable(),
  expiresAt: z.string().nullable(),
  tokenPreview: z.string().nullable(),
  error: z.string().nullable()
})

export const diagnosticItemSchema = z.object({
  id: z.enum(['node', 'liepin_cli', 'zhiyu', 'liepin']),
  label: z.string().min(1),
  status: z.enum(['pass', 'warn', 'fail']),
  summary: z.string(),
  detail: z.string().optional(),
  remediation: z.string().optional()
})

export const diagnosticReportSchema = z.object({
  checkedAt: z.string().min(1),
  allPassed: z.boolean(),
  items: z.array(diagnosticItemSchema)
})

export const recruitingPluginConfigSchema = z.object({
  zhiyuOrigin: z.string().url(),
  hrWorkspace: z.string().min(1),
  recruitingSkillsPath: z.string(),
  nodeBinaryPath: z.string(),
  attachmentPolicy: z.literal('original-attachment-only'),
  theme: z.enum(['system', 'light', 'dark']),
  defaultCandidateLimit: z.number().int().min(5).max(30),
  deviceId: z.string().min(1),
  deviceName: z.string().min(1),
  liepinSessionPath: z.string().min(1),
  dispatcherSummaryOnly: z.boolean().default(true)
})

export const jobPromptPlatformSchema = z.enum(['liepin', 'boss', 'zhilian', '51job', 'all'])

export const jobPromptLifecycleStatusSchema = z.enum(['active', 'offline', 'unknown'])

export const archivedJobSnapshotSchema = z.object({
  jobKey: z.string().min(1).max(200),
  platform: jobPromptPlatformSchema,
  jobId: z.string().min(1).nullable().default(null),
  jobTitle: z.string().min(1).max(200),
  jobStatus: z.enum(['active', 'offline']),
  firstSeenAt: z.string().min(1),
  lastSeenOnlineAt: z.string().min(1)
})

export const jobPromptRevisionSchema = z.object({
  version: z.number().int().min(1),
  prompt: z.string().max(20_000),
  platformKeywords: platformKeywordsMapSchema,
  summary: z.string().max(500),
  feedbackCount: z.number().int().nonnegative().default(0),
  createdAt: z.string().min(1)
})

export const jobPromptRecordSchema = z.object({
  jobKey: z.string().min(1).max(200),
  platform: jobPromptPlatformSchema,
  jobId: z.string().min(1).nullable(),
  jobTitle: z.string().min(1).max(200),
  prompt: z.string().max(20_000),
  updatedAt: z.string().min(1),
  jobStatus: jobPromptLifecycleStatusSchema.optional().default('unknown'),
  lastSeenOnlineAt: z.string().nullable().optional().default(null),
  platformKeywords: platformKeywordsMapSchema,
  calibrationStatus: jobCalibrationStatusSchema.optional(),
  version: z.number().int().min(1).optional(),
  revisions: z.array(jobPromptRevisionSchema).max(25).optional(),
  calibratedAt: z.string().nullable().optional()
})

export const jobPromptFileSchema = z.object({
  version: z.literal(1),
  updatedAt: z.string().min(1),
  items: z.array(jobPromptRecordSchema),
  archivedJobs: z.array(archivedJobSnapshotSchema).optional().default([])
})

export const upsertJobPromptInputSchema = z.object({
  platform: jobPromptPlatformSchema.default('liepin'),
  jobId: z
    .union([z.string().trim().min(1).max(120), z.literal(''), z.null()])
    .optional()
    .transform((v) => (typeof v === 'string' && v.trim() ? v.trim() : null)),
  jobTitle: z.string().trim().min(1, '岗位名称不能为空').max(200),
  prompt: z.string().max(20_000, '岗位提示词长度不能超过 20,000 字'),
  platformKeywords: platformKeywordsMapSchema,
  calibrationStatus: jobCalibrationStatusSchema.optional(),
  revisionSummary: z.string().trim().max(500).optional(),
  feedbackCount: z.number().int().nonnegative().optional()
})

export const rollbackJobPromptInputSchema = z.object({
  version: z.number().int().min(1)
})

export const calibrationFeedbackItemSchema = z.object({
  uid: z.string().min(1).max(200),
  name: z.string().max(80).optional(),
  currentTitle: z.string().max(120).optional(),
  company: z.string().max(120).optional(),
  experienceYears: z.string().max(40).optional(),
  aiDecision: z.enum(['recommend', 'review', 'reject']),
  humanVerdict: z.enum(['aligned', 'false_positive', 'false_negative']),
  calibrationNote: z.string().max(600).default(''),
  summarySnippet: z.string().max(400).optional()
})

export const calibrateJobPromptInputSchema = z.object({
  jobKey: z.string().trim().max(200).nullable().optional(),
  jobTitle: z.string().trim().min(1, '岗位名称不能为空').max(200),
  currentPrompt: z.string().max(20_000, '当前提示词长度不能超过 20,000 字').default(''),
  currentPlatformKeywords: platformKeywordsMapSchema,
  feedbackItems: z.array(calibrationFeedbackItemSchema).max(20).default([]),
  extraHint: z.string().max(1_000, '补充说明长度不能超过 1,000 字').optional().default('')
})

export const generateJobPromptInputSchema = z.object({
  jobTitle: z.string().trim().min(1, '岗位名称不能为空').max(200),
  jobId: z
    .union([z.string().trim().min(1).max(120), z.literal(''), z.null()])
    .optional()
    .transform((v) => (typeof v === 'string' && v.trim() ? v.trim() : null)),
  platform: jobPromptPlatformSchema.optional().default('liepin'),
  currentPrompt: z.string().max(20_000, '已有提示词长度不能超过 20,000 字').optional().default(''),
  extraHint: z.string().max(1_000, '补充侧重点长度不能超过 1,000 字').optional().default('')
})

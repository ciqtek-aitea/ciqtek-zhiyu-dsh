import { z } from 'zod'
export {
  ACCOUNT_SLOT_ID_PATTERN,
  BEISEN_CHANNEL_DESCRIPTOR,
  DEFAULT_ACCOUNT_SLOT_ID,
  DEFAULT_CHANNEL_REGISTRY,
  MAX_CHANNEL_ACCOUNT_SLOTS,
  RECRUIT_PERSISTENT_PARTITION_PATTERN,
  RECRUIT_REMOVABLE_SLOT_PARTITION_PATTERN,
  RESERVED_ACCOUNT_SLOT_IDS,
  buildChannelSlotPartition,
  createDefaultAccountSlotConfig,
  getBeisenChannelDescriptor,
  getChannelDescriptor,
  isRemovableSlotPartition,
  isValidAccountSlotId,
  isValidSecondaryAccountSlotId,
  makeChannelSlotKey,
  nextSecondaryAccountSlotId,
  normalizeChannelAccountSlots,
  normalizeSlotId,
  parseChannelSlotKey,
  resolveRecruitSnapshotDomainForPartition
} from './channels.js'

import { isValidAccountSlotId, MAX_CHANNEL_ACCOUNT_SLOTS } from './channels.js'
import {
  COMMUNICATION_PLATFORMS,
  COMMUNICATION_TOPICS,
  MAX_COMMUNICATION_CONFIRMATIONS
} from './communication-confirmations.js'

export {
  COMMUNICATION_PLATFORMS,
  COMMUNICATION_PLATFORM_LABELS,
  COMMUNICATION_TOPICS,
  COMMUNICATION_TOPIC_LABELS,
  MAX_COMMUNICATION_CONFIRMATIONS
} from './communication-confirmations.js'

export const communicationConfirmationTopicSchema = z.enum(COMMUNICATION_TOPICS)

export const communicationConfirmationPlatformSchema = z.enum(COMMUNICATION_PLATFORMS)

export const communicationConfirmationSchema = z.object({
  topic: communicationConfirmationTopicSchema,
  label: z.string().trim().min(1, '站内沟通补证 label 不能为空').max(40),
  conclusion: z.string().trim().min(1, '站内沟通补证 conclusion 不能为空').max(200),
  candidateQuote: z
    .string()
    .trim()
    .min(2, '站内沟通补证必须提供候选人站内原话摘录 candidateQuote（至少 2 字，严禁脑补或留空）')
    .max(300),
  verifiedAt: z.string().trim().max(40).optional(),
  platform: communicationConfirmationPlatformSchema.optional()
})

export const candidateHandoffProfileSchema = z.object({
  employment: z.string().trim().max(120).optional(),
  salary: z.string().trim().max(120).optional(),
  availability: z.string().trim().max(120).optional(),
  location: z.string().trim().max(80).optional(),
  contactStatus: z.string().trim().max(160).optional(),
  tags: z.array(z.string().trim().min(1).max(40)).max(12).optional()
})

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

export const desktopBrowserBeisenIdentitySchema = z.object({
  tenantId: z.number().int().positive().nullable(),
  operatorUserId: z.number().int().positive().nullable(),
  operatorName: z.string().trim().min(1).max(120).nullable().optional(),
  rule: z.array(z.number().int()).max(16).nullable().optional(),
  hookOverride: z.boolean().optional()
})

export const browserSessionSnapshotSchema = z.object({
  cookies: z.array(browserCookieSnapshotSchema),
  userAgent: z.string(),
  url: z.string(),
  beisenIdentity: desktopBrowserBeisenIdentitySchema.optional()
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

export const candidatePushModeSchema = z.enum(['manual', 'auto'])

export const pushMaterialSourceKindSchema = z.enum([
  'original_attachment',
  'platform_online_export'
])

export const onlineResumeExportSourceSchema = z.enum([
  'liepin_sphinx_generate_doc',
  'zhilian_official_save_local'
])

export const reviewCandidateOnlineResumeExportSchema = z.object({
  kind: z.literal('platform_online_export'),
  format: z.enum(['pdf', 'word']),
  verified: z.boolean(),
  sha256: z.string().min(1).nullable(),
  filename: z.string().min(1).nullable(),
  sizeBytes: z.number().int().nonnegative().nullable().optional(),
  source: onlineResumeExportSourceSchema.nullable().optional(),
  archivedAt: z.string().nullable().optional(),
  localPath: z.string().min(1).nullable().optional()
})

export const candidatePushStateSchema = z.object({
  status: z.enum(['not_pushed', 'pushing', 'succeeded', 'unknown', 'failed']),
  requestId: z.string().min(1).nullable(),
  batchId: z.string().min(1).nullable(),
  pushedAt: z.string().nullable().optional(),
  reconciledAt: z.string().nullable().optional(),
  lastError: z.string().nullable().optional(),
  pushMode: candidatePushModeSchema.nullable().optional(),
  fileSourceKind: pushMaterialSourceKindSchema.nullable().optional(),
  autoPushedAt: z.string().nullable().optional(),
  autoPushAttemptedAt: z.string().nullable().optional(),
  autoPushError: z.string().nullable().optional(),
  autoPushErrorCode: z.string().nullable().optional(),
  pushedJobKey: z.string().nullable().optional(),
  pushedJobTitle: z.string().nullable().optional(),
  pushedAccountId: z.string().nullable().optional(),
  pushedRoundId: z.string().nullable().optional(),
  pushedOrderNo: z.string().nullable().optional()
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
  calibrationNoteSource: z.enum(['hr_manual']).nullable().optional(),
  sourcingChannel: sourcingChannelSchema.nullable().optional(),
  accountId: z.string().max(40).nullable().optional(),
  accountLabel: z.string().max(80).nullable().optional(),
  attachment: candidateAttachmentSchema,
  onlineResumeExport: reviewCandidateOnlineResumeExportSchema.nullable().optional(),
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
  communicationConfirmations: z
    .array(communicationConfirmationSchema)
    .max(MAX_COMMUNICATION_CONFIRMATIONS)
    .optional(),
  handoffProfile: candidateHandoffProfileSchema.optional(),
  hasArchivedOriginalResume: z.boolean().optional(),
  originalResumeSha256: z.string().nullable().optional(),
  originalResumeCharCount: z.number().int().nonnegative().nullable().optional(),
  originalResumeArchivedAt: z.string().nullable().optional(),
  roundId: z.string().max(120).nullable().optional(),
  jobKey: z.string().max(200).nullable().optional(),
  jobTitle: z.string().max(200).nullable().optional(),
  jobTitleSource: z.enum(['candidate', 'batch_inferred', 'unattributed']).nullable().optional(),
  batchDisplayJobTitle: z.string().max(200).nullable().optional(),
  platform: platformIdSchema.optional()
})

export const jobContextSchema = z.object({
  key: z.string().min(1),
  title: z.string().min(1),
  requirements: z.string().optional(),
  recruitmentType: z.enum(['social', 'campus', 'unknown']).optional(),
  jobPromptKey: z.string().min(1).max(200).optional(),
  jobPromptVersion: z.number().int().min(1).optional(),
  jobPromptUpdatedAt: z.string().min(1).optional(),
  jobPromptCalibrationStatus: z.enum(['draft', 'calibrating', 'calibrated']).optional()
})

export const reviewRoundFileSchema = z.object({
  schemaVersion: z.literal(1),
  platform: platformIdSchema,
  roundId: z.string().min(1).max(120),
  jobContext: jobContextSchema,
  updatedAt: z.string().min(1),
  candidates: z.array(reviewCandidateSchema)
})

export const pushTransactionBatchContextSnapshotSchema = z.object({
  key: z.string().min(1).max(200),
  title: z.string().min(1).max(200),
  recruitmentType: z.string().min(1).max(64).nullable().optional()
})

export const pushTransactionSchema = z.object({
  requestId: z.string().min(1).max(160),
  platform: platformIdSchema,
  accountId: z.string().min(1).max(64).nullable().optional(),
  roundId: z.string().min(1),
  sourceBatchId: z.string().min(1),
  sourceRunId: z.string().min(1),
  appendTo: z.string().min(1).nullable().optional(),
  revisionReason: z.string().min(1).nullable().optional(),
  isCrossJob: z.boolean().optional(),
  sourceJobTitle: z.string().min(1).max(200).nullable().optional(),
  recommendedJobTitle: z.string().min(1).max(200).nullable().optional(),
  effectiveJobContextKey: z.string().min(1).max(200).nullable().optional(),
  batchContextSnapshot: pushTransactionBatchContextSnapshotSchema.nullable().optional(),
  pushMode: candidatePushModeSchema.nullable().optional(),
  autoPushJobKey: z.string().min(1).max(200).nullable().optional(),
  title: z.string().min(1),
  account: z.string().min(1),
  candidateUids: z.array(z.string().min(1)).min(1),
  reviewerIds: z.array(z.string().min(1)).min(1),
  materialIds: z.record(z.string(), z.string()),
  materialSourceKinds: z.record(z.string(), pushMaterialSourceKindSchema).optional(),
  status: z.enum(['pending', 'pushing', 'succeeded', 'unknown', 'failed']),
  batchId: z.string().min(1).nullable(),
  locked: z.boolean(),
  createdAt: z.string().min(1),
  updatedAt: z.string().min(1),
  pushedAt: z.string().nullable().optional(),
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

export const zhiyuReviewerProfileSnapshotSchema = z.object({
  userId: z.string().trim().min(1).max(120),
  name: z.string().trim().min(1).max(120),
  department: z.string().max(160).optional().default(''),
  title: z.string().max(160).optional().default(''),
  employeeNo: z.string().max(64).optional().default('')
})

export const recentReviewerRecordSchema = z.object({
  userId: z.string().min(1).max(120),
  name: z.string().min(1).max(120),
  department: z.string().max(160),
  title: z.string().max(160),
  employeeNo: z.string().max(64),
  lastUsedAt: z.string().min(1),
  useCount: z.number().int().positive()
})

export const recentReviewersFileSchema = z.object({
  version: z.literal(1),
  updatedAt: z.string().min(1),
  items: z.array(recentReviewerRecordSchema).max(50)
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

export const channelAccountSlotConfigSchema = z.object({
  accountId: z.string().trim().min(1).max(24).refine(isValidAccountSlotId, {
    message: '不合法的账号槽位 ID（仅允许 default 或小写字母/数字/连字符且不含保留词）'
  }),
  label: z.string().trim().min(1).max(40),
  labelCustomized: z.boolean().optional(),
  isDefault: z.boolean().optional(),
  createdAt: z.string().min(1)
})

export const channelAccountsConfigMapSchema = z
  .object({
    liepin: z.array(channelAccountSlotConfigSchema).max(MAX_CHANNEL_ACCOUNT_SLOTS).optional(),
    boss: z.array(channelAccountSlotConfigSchema).max(MAX_CHANNEL_ACCOUNT_SLOTS).optional(),
    zhilian: z.array(channelAccountSlotConfigSchema).max(MAX_CHANNEL_ACCOUNT_SLOTS).optional(),
    '51job': z.array(channelAccountSlotConfigSchema).max(MAX_CHANNEL_ACCOUNT_SLOTS).optional()
  })
  .optional()

export const beisenOpenApiModeSchema = z.enum(['proxy', 'direct'])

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
  dispatcherSummaryOnly: z.boolean().default(true),
  blockerDesktopNotify: z.boolean().default(true),
  disabledPlatforms: z.array(platformIdSchema).default([]),
  autoOpenBotsOnStartup: z.boolean().default(true),
  beisenOpenApiMode: beisenOpenApiModeSchema.default('proxy'),
  tenantBrandName: z.string().trim().min(1).max(80).optional(),
  enableCommission: z.boolean().optional(),
  enableBeisen: z.boolean().optional(),
  channelAccounts: channelAccountsConfigMapSchema
})

export const jobPromptPlatformSchema = z.enum(['liepin', 'boss', 'zhilian', '51job', 'all'])

export const jobPromptLifecycleStatusSchema = z.enum(['active', 'offline', 'unknown'])

export const liveJobRecruitmentTypeSchema = z.enum([
  'social',
  'campus',
  'internship',
  'any',
  'unknown'
])

export const archivedJobSnapshotSchema = z.object({
  jobKey: z.string().min(1).max(200),
  platform: jobPromptPlatformSchema,
  jobId: z.string().min(1).nullable().default(null),
  encryptJobId: z.string().min(1).max(160).nullable().optional(),
  aliasJobIds: z.array(z.string().min(1).max(160)).max(20).optional(),
  jobTitle: z.string().min(1).max(200),
  jobStatus: z.enum(['active', 'offline']),
  firstSeenAt: z.string().min(1),
  lastSeenOnlineAt: z.string().min(1),
  accountId: z.string().max(40).nullable().optional(),
  accountLabel: z.string().max(80).nullable().optional(),
  accountName: z.string().max(120).nullable().optional(),
  recruitmentType: liveJobRecruitmentTypeSchema.optional(),
  jobTypeCode: z.string().max(64).nullable().optional(),
  roleKey: z.string().max(120).nullable().optional()
})

export const jobPromptRevisionSchema = z.object({
  version: z.number().int().min(1),
  prompt: z.string().max(20_000),
  platformKeywords: platformKeywordsMapSchema,
  summary: z.string().max(500),
  feedbackCount: z.number().int().nonnegative().default(0),
  createdAt: z.string().min(1)
})

export const jobAutoPushReviewerSnapshotSchema = z.object({
  userId: z.string().trim().min(1).max(120),
  name: z.string().trim().min(1).max(120),
  department: z.string().max(160).optional().default(''),
  title: z.string().max(160).optional().default(''),
  employeeNo: z.string().max(64).optional().default('')
})

export const jobAutoPushConfigSchema = z.object({
  enabled: z.boolean(),
  enabledAt: z.string().nullable().optional().default(null),
  recommendedJobTitle: z
    .union([z.string().trim().min(1).max(200), z.literal(''), z.null()])
    .optional()
    .transform((v) => (typeof v === 'string' && v.trim() ? v.trim() : null)),
  recommendedJobKey: z
    .union([z.string().trim().min(1).max(200), z.literal(''), z.null()])
    .optional()
    .refine(
      (v) =>
        !v ||
        (!v.includes('\0') && !v.includes('..') && !v.includes('/') && !v.includes('\\')),
      { message: 'recommendedJobKey 包含非法路径字符' }
    )
    .transform((v) => (typeof v === 'string' && v.trim() ? v.trim() : null)),
  reviewerIds: z.array(z.string().trim().min(1).max(120)).max(20).default([]),
  reviewerProfiles: z.array(jobAutoPushReviewerSnapshotSchema).max(20).default([]),
  updatedAt: z.string().min(1).optional()
})

export const jobAutoPushConfigInputSchema = jobAutoPushConfigSchema.refine(
  (cfg) => !cfg.enabled || cfg.reviewerIds.length >= 1,
  {
    message: '开启自动推知遇至少需要绑定 1 位知遇业务面试官'
  }
)

export const jobPromptBoundFromSchema = z.object({
  jobKey: z.string().min(1).max(200),
  jobTitle: z.string().min(1).max(200),
  platform: jobPromptPlatformSchema,
  accountId: z.string().max(40).nullable().optional(),
  version: z.number().int().min(1),
  boundAt: z.string().min(1)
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
  excludedCompanies: z.array(z.string().trim().min(2).max(60)).max(50).optional(),
  linkedPlatformJobIds: z
    .union([
      z.array(z.string().trim().min(1).max(160)).max(50),
      z.object({
        liepin: z.array(z.string().trim().min(1).max(160)).max(50).optional(),
        boss: z.array(z.string().trim().min(1).max(160)).max(50).optional(),
        zhilian: z.array(z.string().trim().min(1).max(160)).max(50).optional(),
        '51job': z.array(z.string().trim().min(1).max(160)).max(50).optional()
      })
    ])
    .optional(),
  calibrationStatus: jobCalibrationStatusSchema.optional(),
  version: z.number().int().min(1).optional(),
  revisions: z.array(jobPromptRevisionSchema).max(25).optional(),
  calibratedAt: z.string().nullable().optional(),
  handedOverAt: z.string().nullable().optional(),
  autoPushConfig: jobAutoPushConfigSchema
    .transform((cfg) => ({
      ...cfg,
      updatedAt: cfg.updatedAt ?? new Date(0).toISOString()
    }))
    .nullable()
    .optional(),
  boundFrom: jobPromptBoundFromSchema.nullable().optional(),
  accountId: z.string().max(40).nullable().optional(),
  accountLabel: z.string().max(80).nullable().optional(),
  accountName: z.string().max(120).nullable().optional()
})

export const bindFromHistoryInputSchema = z.object({
  sourceJobKey: z
    .string()
    .trim()
    .min(1, '源历史标准 jobKey 不能为空')
    .max(200)
    .refine(
      (v) => !v.includes('\0') && !v.includes('..') && !v.includes('/') && !v.includes('\\'),
      { message: 'sourceJobKey 包含非法字符' }
    ),
  targetJobKey: z
    .union([z.string().trim().min(1).max(200), z.literal(''), z.null()])
    .optional()
    .refine(
      (v) =>
        !v ||
        (!v.includes('\0') && !v.includes('..') && !v.includes('/') && !v.includes('\\')),
      { message: 'targetJobKey 包含非法字符' }
    )
    .transform((v) => (typeof v === 'string' && v.trim() ? v.trim() : null)),
  targetPlatform: jobPromptPlatformSchema.default('liepin'),
  targetJobId: z
    .union([z.string().trim().min(1).max(120), z.literal(''), z.null()])
    .optional()
    .transform((v) => (typeof v === 'string' && v.trim() ? v.trim() : null)),
  targetJobTitle: z.string().trim().min(1, '目标岗位名称不能为空').max(200),
  targetAccountId: z
    .union([z.string().trim().min(1).max(40), z.literal(''), z.null()])
    .optional()
    .transform((v) => (typeof v === 'string' && v.trim() ? v.trim() : null)),
  targetAccountLabel: z
    .union([z.string().trim().min(1).max(80), z.literal(''), z.null()])
    .optional()
    .transform((v) => (typeof v === 'string' && v.trim() ? v.trim() : null)),
  targetAccountName: z
    .union([z.string().trim().min(1).max(120), z.literal(''), z.null()])
    .optional()
    .transform((v) => (typeof v === 'string' && v.trim() ? v.trim() : null)),
  confirmOverwrite: z.boolean().optional().default(false)
})

export const zhiyuScreeningStatusSchema = z.enum(['interview', 'hold', 'reject', 'pending'])

export const zhiyuSyncResultsInputSchema = z.object({
  force: z.boolean().optional().default(false),
  jobTitle: z.string().trim().max(200).optional(),
  batchIds: z.array(z.string().trim().min(1).max(160)).max(50).optional(),
  maxBatches: z.number().int().min(1).max(50).optional()
})

export const slotOnlineJobsSyncMetaSchema = z.object({
  syncedAt: z.string().min(1),
  complete: z.boolean(),
  activeJobCount: z.number().int().nonnegative()
})

export const jobPromptFileSchema = z.object({
  version: z.literal(1),
  updatedAt: z.string().min(1),
  items: z.array(jobPromptRecordSchema),
  archivedJobs: z.array(archivedJobSnapshotSchema).optional().default([]),
  slotSyncMeta: z.record(z.string(), slotOnlineJobsSyncMetaSchema).optional().default({})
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
  excludedCompanies: z.array(z.string().trim().min(2).max(60)).max(50).optional(),
  confirmShrink: z.boolean().optional(),
  expectedVersion: z.number().int().min(0).optional(),
  calibrationStatus: jobCalibrationStatusSchema.optional(),
  revisionSummary: z.string().trim().max(500).optional(),
  feedbackCount: z.number().int().nonnegative().optional(),
  handedOverAt: z.string().nullable().optional(),
  autoPushConfig: jobAutoPushConfigInputSchema.nullable().optional(),
  accountId: z
    .union([z.string().trim().min(1).max(40), z.literal(''), z.null()])
    .optional()
    .transform((v) => (typeof v === 'string' && v.trim() ? v.trim() : null)),
  accountLabel: z
    .union([z.string().trim().min(1).max(80), z.literal(''), z.null()])
    .optional()
    .transform((v) => (typeof v === 'string' && v.trim() ? v.trim() : null)),
  accountName: z
    .union([z.string().trim().min(1).max(120), z.literal(''), z.null()])
    .optional()
    .transform((v) => (typeof v === 'string' && v.trim() ? v.trim() : null))
})

export const mobileUpsertJobPromptInputSchema = upsertJobPromptInputSchema
  .omit({
    autoPushConfig: true,
    handedOverAt: true
  })
  .extend({
    prompt: z
      .string()
      .max(20_000, '岗位提示词长度不能超过 20,000 字')
      .refine((v) => v.trim().length > 0, { message: '岗位筛选条件正文不能为空' })
  })

export const rollbackJobPromptInputSchema = z.object({
  version: z.number().int().min(1),
  expectedVersion: z.number().int().min(1).optional()
})

export const calibrationFeedbackItemSchema = z.object({
  uid: z.string().min(1).max(200),
  name: z.string().max(80).optional(),
  jobTitle: z.string().trim().max(200).optional(),
  jobKey: z.string().trim().max(200).nullable().optional(),
  platform: platformIdSchema.optional(),
  accountId: z.string().trim().max(40).nullable().optional(),
  currentTitle: z.string().max(120).optional(),
  company: z.string().max(120).optional(),
  experienceYears: z.string().max(40).optional(),
  aiDecision: z.enum(['recommend', 'review', 'reject']),
  humanVerdict: z.enum(['aligned', 'false_positive', 'false_negative']),
  calibrationNote: z.string().max(600).default(''),
  noteOrigin: z.enum(['hr_manual', 'legacy_copied_ai', 'none']).optional(),
  summarySnippet: z.string().max(400).optional(),
  aiReason: z.string().max(400).optional(),
  source: z.enum(['hr_calibration', 'zhiyu_business_reject']).optional(),
  reviewerName: z.string().max(80).optional(),
  zhiyuBatchId: z.string().max(160).optional()
})

export const calibrateJobPromptInputSchema = z.object({
  jobKey: z.string().trim().max(200).nullable().optional(),
  jobTitle: z.string().trim().min(1, '岗位名称不能为空').max(200),
  platform: jobPromptPlatformSchema.optional(),
  accountId: z.string().trim().max(40).nullable().optional(),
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
  accountId: z
    .union([z.string().trim().min(1).max(64), z.literal(''), z.null()])
    .optional()
    .transform((v) => (typeof v === 'string' && v.trim() ? v.trim() : null)),
  currentPrompt: z.string().max(20_000, '已有提示词长度不能超过 20,000 字').optional().default(''),
  extraHint: z.string().max(1_000, '补充侧重点长度不能超过 1,000 字').optional().default(''),
  refreshLiveJd: z.boolean().optional()
})

/* ============================================================================
   Beisen Phase 1: Personal Web Partition, Dual-Engine Status & Interview Loop
   ============================================================================ */

export const beisenBrowserChannelIdSchema = z.literal('beisen')

export const browserPartitionChannelIdSchema = z.enum([
  'liepin',
  'boss',
  'zhilian',
  '51job',
  'beisen'
])

export const beisenChannelDescriptorSchema = z.object({
  channel: beisenBrowserChannelIdSchema,
  label: z.literal('北森'),
  shortLabel: z.literal('北森'),
  partition: z.literal('persist:dsh-recruit-beisen'),
  allowedDomains: z.tuple([z.literal('italent.cn')]),
  availability: channelAvailabilitySchema,
  homeUrl: z.literal('https://www.italent.cn/'),
  loginUrl: z.literal('https://www.italent.cn/Login'),
  description: z.string().min(1)
})

export const beisenGuidSchema = z
  .string()
  .trim()
  .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i, '必须为合法 GUID')

export const beisenAsiaShanghaiDateTimeSchema = z
  .string()
  .trim()
  .regex(
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/,
    '必须使用 Asia/Shanghai 裸格式 YYYY-MM-DDTHH:mm:ss（严禁包含 Z 或时区偏移）'
  )

export const beisenPersonalWebStateSchema = z.enum([
  'online',
  'expired',
  'logged_out',
  'quark_drift'
])

export const beisenPersonalWebErrorCodeSchema = z.enum([
  'BEISEN_WEB_AUTH_EXPIRED',
  'BEISEN_WEB_IDENTITY_MISMATCH',
  'BEISEN_WEB_QUARK_DRIFT',
  'BEISEN_WEB_AUTO_NEXT_PHASE_BLOCKED',
  'BEISEN_WEB_AMBIGUOUS_SCREENER',
  'BEISEN_WEB_DUPLICATE_BLOCKED',
  'BEISEN_WEB_OUTCOME_UNKNOWN',
  'BEISEN_WEB_PREFLIGHT_FAILED'
])

export const beisenPersonalWebStatusSchema = z.object({
  state: beisenPersonalWebStateSchema,
  verified: z.boolean(),
  busy: z.boolean(),
  tenantId: z.number().int().positive().nullable(),
  operatorUserId: z.number().int().positive().nullable(),
  operatorName: z.string().min(1).nullable(),
  cookieCount: z.number().int().nonnegative(),
  lastSyncedAt: z.string().min(1).nullable(),
  lastVerifiedAt: z.string().min(1).nullable(),
  errorCode: z.string().min(1).nullable(),
  remediation: z.string().min(1).nullable()
})

export const beisenOpenApiHealthStateSchema = z.enum([
  'unknown',
  'healthy',
  'auth_failed',
  'ip_blocked',
  'error'
])

export const beisenOpenApiProxyHealthStateSchema = z.enum([
  'unknown',
  'healthy',
  'auth_required',
  'permission_denied',
  'connector_disabled',
  'upstream_401',
  'upstream_403_ip_or_perm',
  'unreachable',
  'error'
])

export const beisenOpenApiHealthDetailSchema = z.object({
  state: z.union([beisenOpenApiProxyHealthStateSchema, beisenOpenApiHealthStateSchema]),
  code: z.string().min(1).nullable().optional(),
  message: z.string().min(1).nullable().optional(),
  checkedAt: z.string().min(1).nullable().optional(),
  verified: z.boolean().optional()
})

export const beisenDualStatusResponseSchema = z.object({
  configured: z.boolean(),
  registryReady: z.boolean(),
  envFilePath: z.string(),
  baseUrl: z.string().url(),
  endpointCount: z.number().int().nonnegative(),
  workflows: z.record(z.string(), z.number().int().nonnegative()),
  hitlProtectedActions: z.array(z.string()),
  hardBlockedActions: z.array(z.string()),
  transportMode: beisenOpenApiModeSchema.optional(),
  openApiHealth: beisenOpenApiHealthStateSchema.optional(),
  openApiHealthDetail: beisenOpenApiHealthDetailSchema.optional(),
  proxyUserName: z.string().min(1).nullable().optional(),
  openApiLastErrorCode: z.string().min(1).nullable().optional(),
  openApiLastErrorSummary: z.string().min(1).nullable().optional(),
  openApiLastCheckedAt: z.string().min(1).nullable().optional(),
  tenantHints: z.object({
    timezone: z.string().min(1),
    dateTimeFormat: z.string().min(1),
    defaultApplicantInterviewTemplateCode: z.string().min(1),
    defaultVideoWay: z.number().int().nonnegative().optional(),
    defaultVideoWayName: z.string().min(1).optional(),
    verifiedOfferTypeId: z.string().optional()
  }),
  personalWeb: beisenPersonalWebStatusSchema
})

export const beisenWebSyncRequestSchema = z.object({
  snapshot: browserSessionSnapshotSchema,
  beisenIdentity: desktopBrowserBeisenIdentitySchema.optional(),
  verifyLive: z.boolean().optional().default(true)
})

export const BeisenWebSyncRequestSchema = beisenWebSyncRequestSchema

export const beisenWebVerifyRequestSchema = z.object({}).passthrough()

export const beisenStatusSsePayloadSchema = z.object({
  personalWeb: beisenPersonalWebStatusSchema,
  openApiConfigured: z.boolean(),
  transportMode: beisenOpenApiModeSchema.optional(),
  openApiHealth: beisenOpenApiHealthStateSchema.optional(),
  openApiHealthDetail: beisenOpenApiHealthDetailSchema.optional(),
  proxyUserName: z.string().min(1).nullable().optional(),
  openApiLastErrorCode: z.string().min(1).nullable().optional(),
  openApiLastErrorSummary: z.string().min(1).nullable().optional(),
  openApiLastCheckedAt: z.string().min(1).nullable().optional(),
  updatedAt: z.string().min(1)
})

export const beisenInterviewEvaluationConclusionSchema = z.enum([
  'pass',
  'reject',
  'pending',
  'unknown'
])

export const beisenInterviewInterviewerEvaluationSchema = z.object({
  interviewerId: z.union([z.string(), z.number()]).nullable(),
  interviewerName: z.string().nullable(),
  conclusion: beisenInterviewEvaluationConclusionSchema,
  score: z.union([z.number(), z.string()]).nullable(),
  commentSummary: z.string().nullable(),
  submittedAt: z.string().nullable(),
  hasAttachmentFile: z.boolean(),
  attachmentSummaries: z.array(z.string())
})

export const beisenInterviewRoundSummarySchema = z.object({
  interviewId: z.union([z.string(), z.number()]).nullable(),
  interviewArrangementId: z.union([z.string(), z.number()]).nullable(),
  interviewScheduleId: z.union([z.string(), z.number()]).nullable(),
  round: z.union([z.number(), z.string()]).nullable(),
  startTime: z.string().nullable(),
  endTime: z.string().nullable(),
  interviewWay: z.string().nullable(),
  status: z.string().nullable(),
  applicantReplyStatus: z.string().nullable(),
  signStatus: z.string().nullable(),
  evaluations: z.array(beisenInterviewInterviewerEvaluationSchema),
  pendingEvaluationInterviewers: z.array(z.string())
})

export const beisenInterviewSummarySchema = z.object({
  applyId: z.string().min(1),
  candidateName: z.string().nullable(),
  jobTitle: z.string().nullable(),
  checkedAt: z.string().min(1),
  overallConclusion: beisenInterviewEvaluationConclusionSchema,
  rounds: z.array(beisenInterviewRoundSummarySchema),
  allEvaluationsSubmitted: z.boolean(),
  nextStepPrompt: z.string().nullable()
})

export const beisenInterviewWatchStateSchema = z.enum([
  'pending',
  'completed',
  'expired',
  'canceled'
])

export const beisenInterviewWatchRecordSchema = z.object({
  watchId: z.string().min(1),
  applyId: beisenGuidSchema,
  candidateName: z.string().nullable(),
  jobTitle: z.string().nullable(),
  interviewEndTime: beisenAsiaShanghaiDateTimeSchema,
  firstCheckAt: z.string().min(1),
  secondCheckAt: z.string().min(1).nullable(),
  checkCount: z.number().int().min(0).max(2),
  state: beisenInterviewWatchStateSchema,
  lastSummaryDigest: z.string().nullable(),
  updatedAt: z.string().min(1)
})

export const beisenOfferTypeSchema = z.enum(['social', 'campus', 'intern', 'parttime'])

export const beisenOfferTier2ActionSchema = z.enum([
  'submit_approval',
  'revoke_approval',
  'urge_approval',
  'transfer_approval',
  'send_offer',
  'resend_offer',
  'void_offer',
  'transfer_offer_status',
  'enter_official_hire'
])

function parseWrappedJsonObject(raw: unknown): unknown {
  let current: unknown = raw
  for (let depth = 0; depth < 2; depth += 1) {
    if (typeof current !== 'string') break
    const trimmed = current.trim()
    if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
      try {
        current = JSON.parse(trimmed) as unknown
      } catch {
        break
      }
    } else {
      break
    }
  }
  return current
}

const optionalAcceptAttachmentJsonObjectField = z.preprocess((raw) => {
  if (raw === undefined || raw === null) return undefined
  if (typeof raw === 'string' && !raw.trim()) return undefined
  const parsed = parseWrappedJsonObject(raw)
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    return parsed
  }
  return raw
}, z.record(z.string(), z.unknown()).optional())

const optionalAcceptAttachmentIdStringField = z
  .union([z.string(), z.number().finite()])
  .transform((v) => String(v).trim())
  .pipe(z.string().min(1))
  .optional()

export const channelAcceptAttachmentInputSchema = z.object({
  platform: platformIdSchema.optional().default('boss'),
  account: z.string().trim().min(1).max(80).optional(),
  input: optionalAcceptAttachmentJsonObjectField,
  candidate: optionalAcceptAttachmentJsonObjectField,
  conversation: optionalAcceptAttachmentJsonObjectField,
  uid: optionalAcceptAttachmentIdStringField,
  candidateRef: z.string().trim().min(1).optional(),
  securityId: z.string().trim().min(1).optional(),
  friendSource: z.number().int().min(0).max(100).optional(),
  geekSource: z.number().int().min(0).max(100).optional(),
  preflight: z.boolean().optional().default(false),
  execute: z.boolean().optional().default(false),
  requestId: z
    .string()
    .trim()
    .min(1)
    .max(120)
    .regex(/^[A-Za-z0-9._-]+$/, 'requestId 仅支持 1-120 位字母、数字、点、横线或下划线')
    .optional()
})

export type ChannelAcceptAttachmentInput = z.infer<typeof channelAcceptAttachmentInputSchema>

/* ============================================================================
   Item #347: Beisen Mavens+ AI Phone HTTP API Request Schemas
   ============================================================================ */

export const beisenPhoneScenarioSchema = z.enum(['self_reservation_call', 'intention_call'])

export const beisenPhoneTimeSlotSchema = z.object({
  startTime: z.string().trim().min(1, 'startTime 不能为空').max(64),
  endTime: z.string().trim().min(1, 'endTime 不能为空').max(64)
})

export const beisenPhonePreflightSlotsBodySchema = z.object({
  interviewerUserId: z.number().int().positive('interviewerUserId 必须为正整数'),
  durationMinutes: z.number().int().min(15).max(240).optional().default(60),
  daysAhead: z.number().int().min(1).max(14).optional().default(7)
})

export const beisenPhoneReadbackBodySchema = z
  .object({
    allowFetchResult: z.boolean().optional().default(true)
  })
  .default({ allowFetchResult: true })

export const beisenPhonePreviewBodySchema = z.object({
  scenario: beisenPhoneScenarioSchema.optional().default('self_reservation_call'),
  applyId: z.string().trim().max(128).optional(),
  applyIds: z.array(z.string().trim().max(128)).optional(),
  mobile: z.string().trim().max(40).optional(),
  phone: z.string().trim().max(40).optional(),
  candidateName: z.string().trim().max(80).optional(),
  phoneMasked: z.string().trim().max(40).optional(),
  jobId: z.string().trim().max(128).optional(),
  jobTitle: z.string().trim().max(200).optional(),
  interviewerUserId: z.number().int().positive().optional(),
  interviewerName: z.string().trim().max(80).optional(),
  interviewTypeName: z.string().trim().max(80).optional(),
  interviewWayId: z.number().int().min(1).max(20).optional(),
  videoWay: z.number().int().min(1).max(20).optional(),
  durationMinutes: z.number().int().min(15).max(240).optional(),
  reservableTimes: z.array(beisenPhoneTimeSlotSchema).max(30).optional(),
  templateId: z.string().trim().max(128).optional(),
  templateName: z.string().trim().max(200).optional(),
  extraInstruction: z.string().trim().max(500).optional(),
  skipLivePreflight: z.boolean().optional()
})

export const beisenPhoneExecuteBodySchema = beisenPhonePreviewBodySchema.extend({
  operationId: z.string().trim().min(8).max(100).optional(),
  confirmToken: z.string().trim().min(1).max(200).optional(),
  confirmedByUser: z.boolean().optional()
})

export const beisenPhoneContinueBodySchema = z.object({
  operationId: z.string().trim().min(8).max(100).optional(),
  taskId: z.string().trim().max(128).optional(),
  conversationId: z.string().trim().max(128).optional(),
  continueToken: z.string().trim().min(1).max(200).optional(),
  confirmedByUser: z.boolean().optional(),
  answers: z
    .array(
      z.object({
        question: z.string().min(1).max(500),
        answer: z.string().min(1).max(500)
      })
    )
    .max(20)
    .optional(),
  replyText: z.string().trim().max(500).optional()
})

export const beisenPhoneCancelBodySchema = z.object({
  taskId: z.string().trim().max(128).optional(),
  conversationId: z.string().trim().max(128).optional(),
  continueToken: z.string().trim().max(200).optional()
})

import type {
  CandidateHandoffProfile,
  CommunicationConfirmation,
  CommunicationConfirmationPlatform,
  CommunicationConfirmationTopic
} from './communication-confirmations.js'

export type {
  CandidateHandoffProfile,
  CommunicationConfirmation,
  CommunicationConfirmationPlatform,
  CommunicationConfirmationTopic
}

export type PlatformId = 'liepin' | 'boss' | 'zhilian' | '51job'

export const DEFAULT_ACCOUNT_SLOT_ID = 'default' as const
export const MAX_CHANNEL_ACCOUNT_SLOTS = 5 as const

export type ChannelSlotKey = `${PlatformId}:${string}`

export interface ChannelAccountSlotConfig {
  accountId: string
  label: string
  /** True once HR explicitly sets/renames the remark; false/undefined lets UI auto-display real login name. */
  labelCustomized?: boolean
  isDefault?: boolean
  createdAt: string
}

export type ChannelAccountsConfigMap = Partial<Record<PlatformId, ChannelAccountSlotConfig[]>>

export interface ResolvedChannelAccountSlot {
  platform: PlatformId
  accountId: string
  slotKey: ChannelSlotKey
  label: string
  labelCustomized?: boolean
  isDefault: boolean
  createdAt: string
  partition: string
  workspaceDir: string
  sessionPath: string
  /** Undefined for `default` primary slot (never injects RECRUITING_STATE_ROOT). */
  stateRoot?: string
}

export type ChannelAvailability = 'enabled' | 'planned'

export type ChannelControlState =
  | 'logged_out'
  | 'human_gui'
  | 'syncing_to_ai'
  | 'ai_running'
  | 'pausing_ai'
  | 'intervention_required'

export type ChannelLockMode =
  | 'idle'
  | 'auto_turn'
  | 'manual_ai'
  | 'manual_human_takeover'

export const ZHIYU_BROWSER_PARTITION = 'persist:dsh-recruit-zhiyu' as const

export type BeisenBrowserChannelId = 'beisen'

export const BEISEN_BROWSER_PARTITION = 'persist:dsh-recruit-beisen' as const

/**
 * Physically isolated Chromium storage partition for the Sales Commission Platform
 * (`https://commission.ciqtek.com`). Deliberately separate from `RecruitingBrowserPartition`,
 * `PlatformId`, and `RECRUIT_SNAPSHOT_PARTITION_DOMAINS` (never snapshotted, never locked by
 * recruiting AI mutex).
 */
export const COMMISSION_BROWSER_PARTITION = 'persist:dsh-commission' as const

export type BrowserPartitionChannelId = PlatformId | BeisenBrowserChannelId

export type RecruitingBrowserPartition =
  | typeof ZHIYU_BROWSER_PARTITION
  | typeof BEISEN_BROWSER_PARTITION
  | `persist:dsh-recruit-${PlatformId}`
  | `persist:dsh-recruit-${PlatformId}-${string}`

export interface ChannelDescriptor {
  platform: PlatformId
  label: string
  shortLabel: string
  partition: `persist:dsh-recruit-${PlatformId}`
  allowedDomains: readonly string[]
  availability: ChannelAvailability
  homeUrl: string
  loginUrl: string
  description: string
}

export interface BeisenChannelDescriptor {
  readonly channel: BeisenBrowserChannelId
  readonly label: '北森'
  readonly shortLabel: '北森'
  readonly partition: typeof BEISEN_BROWSER_PARTITION
  readonly allowedDomains: readonly ['italent.cn']
  readonly availability: ChannelAvailability
  readonly homeUrl: 'https://www.italent.cn/'
  readonly loginUrl: 'https://www.italent.cn/Login'
  readonly description: string
}

export interface ChannelQuotaSummary {
  chatCredits: number | null
  resumeViewCredits: number | null
  activeJobCount: number | null
  communicationRemaining?: number | null
  searchChatRemaining?: number | null
  freelyChatRemaining?: number | null
  talentRemaining?: number | null
  rawSummary: string | null
  checkedAt: string
}

export type BossPaidSearchPolicyMode = 'disabled' | 'fixed-cap' | 'user-target-unlimited'

export interface BossPaidSearchApprovalMeta {
  authorized: boolean
  authorizedAt?: string | null
  authorizedBy?: string | null
  userApprovalQuote?: string | null
  revokedAt?: string | null
  revokeReason?: string | null
}

export interface BossPaidSearchPolicyInfo {
  authorized: boolean
  policyMode: BossPaidSearchPolicyMode
  accountId: string
  accountLabel: string
  searchChatCardsRemaining: number | null
  communicationRemaining: number | null
  balanceStatus: 'verified' | 'unavailable'
  balanceVerifiedAt: string | null
  recommendedFallbackTool: 'recruit_channel_recommend'
  forbiddenUiMyth: string
  unlockInstruction: string
  actionCueZh: string
}

export interface BossSearchChatSummary {
  accountId: string
  accountLabel: string
  communicationRemaining: number | null
  searchChatCardsRemaining: number | null
  authorized: boolean
  policyMode: BossPaidSearchPolicyMode
  summaryZh: string
}

export type OfflineJobArchiveState = 'unasked' | 'asked_once' | 'archived_muted' | 'keep_following'

export interface CrossJobBacklogJobItem {
  jobId: string
  jobTitle: string
  pendingDownloadCount: number
  pendingAcceptCount: number
  pendingReplyCount: number
  totalUnresolved: number
  jobStatusUnknown?: boolean
  archiveState?: OfflineJobArchiveState
}

export interface CrossJobBacklogNotice {
  platform: 'boss' | 'zhilian'
  accountId: string
  accountLabel: string
  hasNotice: boolean
  activeLiveJobsBacklog: {
    totalJobs: number
    pendingDownloadCount: number
    pendingAcceptCount: number
    pendingReplyCount: number
    topJobs: CrossJobBacklogJobItem[]
  }
  offlineJobsBacklog: {
    totalUnaskedJobs: number
    pendingDownloadCount: number
    pendingAcceptCount: number
    pendingReplyCount: number
    topUnaskedJobs: CrossJobBacklogJobItem[]
  }
  mutedOfflineJobCount: number
  proactiveReminderZh: string | null
}

export interface NeverReconciledSlotSummary {
  platform: 'boss' | 'zhilian'
  accountId: string
  accountLabel: string
}

export type ChannelInterventionKind = 'risk_or_auth' | 'workspace_or_config'

/** Sanitized upstream platform diagnostic metadata (strictly zero-PII, zero-secret). */
export interface ChannelUpstreamErrorDetails {
  httpStatus?: number | null
  endpoint?: string | null
  flag?: number | string | boolean | null
  businessCode?: string | number | null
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
}

export interface UnresolvedRequestSummaryItem {
  requestId: string
  operation: string | null
  startedAt: string | null
  finishedAt?: string | null
  hasSubmission: boolean
  status: string | null
}

export interface ChannelWorkspaceWarning {
  code: string
  message: string
  remediation?: string
  canClearStop?: boolean
  isRiskHold?: boolean
  isProtectiveCooldown?: boolean
  cooldownUntil?: string | null
  upstreamDetails?: ChannelUpstreamErrorDetails | null
  stopReasonSummary?: string
  stopObservedAt?: string | null
  canReconcileStaleLock?: boolean
  lockOperation?: string | null
  lockRequestId?: string | null
  lockPidAlive?: boolean | null
  lockHasSubmission?: boolean | null
  unresolvedCount?: number
  oldestUnresolvedAt?: string | null
  newestUnresolvedAt?: string | null
  unresolvedSummary?: UnresolvedRequestSummaryItem[]
  hasActiveLockFile?: boolean
}

export type StaleLockConfirmDisposition =
  | 'confirmed-not-sent'
  | 'confirmed-sent'
  | 'abandoned-no-retry'
  | 'confirmed_not_sent'
  | 'confirmed_sent'
  | 'abandoned_no_retry'

export type ClearDeadLockDisposition =
  | 'auto_from_audit'
  | 'confirmed_sent'
  | 'confirmed_not_sent'
  | 'abandoned_no_retry'

export type ClearDeadLockResolvedDisposition =
  | 'confirmed_sent'
  | 'confirmed_not_sent'
  | 'abandoned_no_retry'

export interface LocalRequestAuditProof {
  provenSent: boolean
  source: 'request_audit_jsonl' | 'boss_journal' | 'account_session_state' | 'none'
  matchedBy: 'request_id' | 'endpoint_timestamp_window' | 'journal_receipt' | 'none'
  endpoint: string | null
  httpStatus: number | null
  businessCode: number | string | null
  outcome: string | null
  auditRequestId: string | null
  at: string | null
  auditFile: string | null
}

export interface ChannelClearDeadLockResult {
  ok: boolean
  action: 'settled_offline' | 'no_dead_lock' | 'settle_failed' | 'disambiguation_required'
  cleared: boolean
  networkCalls: 0
  platform: PlatformId
  accountId: string
  slotKey: ChannelSlotKey
  accountLabel: string | null
  accountName: string | null
  requestId: string | null
  operation: string | null
  requestedDisposition: ClearDeadLockDisposition
  resolvedDisposition: ClearDeadLockResolvedDisposition | null
  settlementMethod: 'cli_offline' | 'host_offline_atomic' | 'none'
  noRetryConfirmed: boolean
  reasonCode: string
  message: string
  backupDir: string | null
  backedUpFiles: string[]
  archivedLockPath: string | null
  auditRecordPath: string | null
  auditProof: LocalRequestAuditProof | null
  riskHoldPresent: boolean
  riskHoldUntouched: boolean
  riskHoldDetails: string | null
  clearedLocks: number
  clearedIntents: number
  clearedSqliteActions: number
  remainingUnresolved: number
  remainingUnresolvedCount: number
  readyToWork: boolean
  sqliteIntegrityOk: boolean
  candidates?: Array<{
    accountId: string
    slotKey: ChannelSlotKey
    label: string
    accountName: string | null
    requestId: string | null
    operation: string | null
    hasSubmission: boolean
  }>
}

export interface ChannelReconcileStaleLockEvidence {
  requestId: string | null
  operation: string | null
  pidAlive: boolean | null
  hasSubmission: boolean
  confirmed: boolean | null
  historyCount: number | null
  canConfirmSettle: boolean
  recommendedDisposition: StaleLockConfirmDisposition | null
}

export interface ChannelReconcileStaleLockResult {
  action:
    | 'no_stale_lock'
    | 'settled_offline'
    | 'settled_confirmed'
    | 'read_only_reconcile_only'
    | 'settle_failed'
    | 'settle_unsupported'
  cleared: boolean
  refusedAutoClear: boolean
  needsConfirmation?: boolean
  reasonCode: string
  message: string
  platform: PlatformId
  accountId: string
  lock?: {
    displayPath?: string
    requestId: string | null
    operation: string | null
    pid: number | null
    pidAlive: boolean | null
    hasSubmission: boolean
    receiptOutcome: string | null
    intentStatus: string | null
    receiptState?: string | null
    unreadable?: boolean
    provenPreSubmission?: boolean
  } | null
  confirmed?: boolean | null
  historyCount?: number | null
  canConfirmSettle?: boolean
  recommendedDisposition?: StaleLockConfirmDisposition | null
  confirmDisposition?: StaleLockConfirmDisposition | null
  evidence?: ChannelReconcileStaleLockEvidence | null
  archivedPath?: string | null
  reconcileOk?: boolean
  reconcileErrorCode?: string | null
  reconcileErrorMessage?: string | null
  verification?: Record<string, unknown> | null
  unresolvedCount?: number
  oldestUnresolvedAt?: string | null
  newestUnresolvedAt?: string | null
  unresolvedSummary?: UnresolvedRequestSummaryItem[]
  hasActiveLockFile?: boolean
  canAbandonHistorical?: boolean
  settledRequestIds?: string[]
  failedSettlements?: Array<{
    requestId: string
    errorCode: string | null
    errorMessage: string | null
  }>
  remainingUnresolvedCount?: number
  status: ChannelSessionStatus
}

export interface ChannelSessionStatus {
  platform: PlatformId
  /** Slot ID within the platform ('default' | 'slot-2' | ...). */
  slotId?: string
  /** Composite key `${platform}:${slotId}`. */
  slotKey?: ChannelSlotKey
  /** User-configurable remark label for this slot. */
  accountLabel?: string
  /** Electron persistent partition for this slot. */
  partition?: string
  /** Whether this slot is the platform's default slot. */
  isDefault?: boolean
  state: ChannelControlState
  accountName: string | null
  accountId: string | null
  companyName: string | null
  quotaSummary: ChannelQuotaSummary | null
  interventionKind?: ChannelInterventionKind | null
  interventionReason: string | null
  interventionCode: string | null
  interventionDetails?: ChannelUpstreamErrorDetails | null
  postClearCooldownUntil?: string | null
  handoverCooldownUntil?: string | null
  safetyCooldownUntil?: string | null
  workspaceWarning?: ChannelWorkspaceWarning | null
  aiStartedAt: string | null
  lastSyncedAt: string | null
  officialViewLocked: boolean
  protocolAllowed: boolean
  sessionTurnActive: boolean
  activeActionLabel?: string | null
  activeToolName?: string | null
  lockMode?: ChannelLockMode
  /** Monotonically increasing per-slot snapshot version to prevent out-of-order UI rollbacks. */
  statusVersion?: number
  /** Unique host process/coordinator instance ID so client resets version watermarks after host restart. */
  serverInstanceId?: string
  updatedAt: string
}

export interface SlotAiReadiness {
  aiCanExecute: boolean
  aiReadyToTakeover: boolean
  blockedByHuman: boolean
  blockedReason: string | null
  stateMeaning: string
}

export type AccountBotBindingState = 'active' | 'parked' | 'deleted'

export type AccountBotScopeMode = 'strict' | 'primary_compat'

export type RemoveAccountBotAction = 'park' | 'delete'

export interface AccountBotBindingRecord {
  slotKey: ChannelSlotKey
  platform: PlatformId
  accountId: string
  botId: string
  handle: string
  lastSyncedBotName: string | null
  lastKnownAccountName: string | null
  customNameLocked: boolean
  scopeMode: AccountBotScopeMode
  state: AccountBotBindingState
  boundAt: string
  updatedAt: string
  parkedAt?: string | null
  deletedAt?: string | null
}

export interface RetiredBotHandleEntry {
  slotKey: ChannelSlotKey
  platform: PlatformId
  accountId: string
  botId: string
  retiredAt: string
}

export interface AccountBotBindingsFile {
  schemaVersion: 1
  updatedAt: string
  bindings: Record<string, AccountBotBindingRecord>
  retiredHandles: Record<string, RetiredBotHandleEntry>
}

export interface AccountSlotBotSummary {
  botId: string
  handle: string
  name: string
  status: 'bound' | 'parked' | 'unbound'
  customNameLocked: boolean
  scopeMode: AccountBotScopeMode
  /** Explicitly separated custom Bot display name vs live executing platform account identity. */
  botDisplayName?: string | null
  /** Live verified executing account name (`null` when offline/unconfirmed; NEVER falls back to historical name). */
  activeAccountName?: string | null
  /** Last previously observed account name kept strictly separate from live `activeAccountName`. */
  lastKnownAccountName?: string | null
  activeAccountId?: string | null
  displayNameMatchesActiveAccount?: boolean | null
}

export interface ChannelAccountSlotStatusView {
  platform: PlatformId
  accountId: string
  slotKey: ChannelSlotKey
  label: string
  labelCustomized?: boolean
  isDefault: boolean
  createdAt: string
  partition: string
  state: ChannelControlState
  accountName: string | null
  remoteAccountId: string | null
  companyName: string | null
  isAiRunning: boolean
  hasHold: boolean
  aiCanExecute?: boolean
  aiReadyToTakeover?: boolean
  blockedByHuman?: boolean
  blockedReason?: string | null
  stateMeaning?: string
  syncedJobCount?: number
  bot?: AccountSlotBotSummary | null
  status: ChannelSessionStatus
}

export interface ChannelAccountsListResponse {
  byPlatform: Record<PlatformId, ChannelAccountSlotStatusView[]>
  slots: ChannelAccountSlotStatusView[]
  serverInstanceId?: string
  snapshotSeq?: number
}

/** Read-only configured account slot projection shared across Desktop APIs and Mobile Bridge. */
export type ConfiguredAccountLoginState = 'logged_in' | 'logged_out' | 'unknown'
export type ConfiguredAccountWriteBlockKind =
  | 'stale_lock'
  | 'active_lock'
  | 'unresolved_intent'
  | 'unknown_read_error'
  | 'risk_hold'
  | 'none'
export type ConfiguredAccountHealthStatus =
  | 'healthy'
  | 'write_blocked'
  | 'risk_hold'
  | 'logged_out'
  | 'unknown'

export interface ConfiguredAccountProjection {
  platform: PlatformId
  accountId: string
  accountLabel: string
  labelCustomized?: boolean
  accountName: string | null
  /** Deterministic resolved display name (`accountName > accountLabel > 主账号/accountId`, disambiguated on homonyms). */
  displayName: string
  isDefault: boolean
  state: ChannelControlState
  /** Item #558 P1-4: Strictly separates login state from schedulability & write-lock blocks. */
  loginState?: ConfiguredAccountLoginState
  /** Item #558 P1-4: True ONLY when logged in with zero risk holds and zero write blocks. */
  schedulable?: boolean
  riskHold?: boolean
  riskCode?: string | null
  writeBlocked?: boolean
  writeBlockKind?: ConfiguredAccountWriteBlockKind
  writeBlockCode?: string | null
  writeBlockReason?: string | null
  requiresManualReview?: boolean
  healthStatus?: ConfiguredAccountHealthStatus
}

export type ConfiguredAccountsByPlatform = Partial<Record<PlatformId, ConfiguredAccountProjection[]>>

export interface BrowserCookieSnapshot {
  name: string
  value: string
  domain?: string
  hostOnly?: boolean
  path?: string
  secure?: boolean
  httpOnly?: boolean
  session?: boolean
  expirationDate?: number
  partitionKey?:
    | string
    | {
        topLevelSite?: string
        hasCrossSiteAncestor?: boolean
        [key: string]: unknown
      }
    | null
  partitioned?: boolean
  partitionKeyOpaque?: boolean
  firstPartyDomain?: string
}

export interface DesktopBrowserBeisenIdentity {
  readonly tenantId: number | null
  readonly operatorUserId: number | null
  readonly operatorName?: string | null
  readonly rule?: readonly number[] | null
  readonly hookOverride?: boolean
}

export interface BrowserSessionSnapshot {
  cookies: readonly BrowserCookieSnapshot[]
  userAgent: string
  url: string
  beisenIdentity?: DesktopBrowserBeisenIdentity
}

export interface CandidateEvidence {
  claim: string
  sourceQuote: string
}

export interface CandidateAttachment {
  kind: 'original_attachment' | 'none'
  verified: boolean
  localPath: string | null
  sha256: string | null
  filename: string | null
  reason?: string | null
  sizeLabel?: string | null
  sourceUrl?: string | null
  archivedAt?: string | null
  attachmentId?: string | null
  attachmentMessageId?: string | null
  attachmentIndex?: number | null
  attachmentSentAt?: string | null
}

export type CandidatePushStatus =
  | 'not_pushed'
  | 'pushing'
  | 'succeeded'
  | 'unknown'
  | 'failed'

export type CandidatePushMode = 'manual' | 'auto'

export type PushMaterialSourceKind = 'original_attachment' | 'platform_online_export'

export type OnlineResumeExportSource =
  | 'liepin_sphinx_generate_doc'
  | 'zhilian_official_save_local'

export interface ReviewCandidateOnlineResumeExport {
  kind: 'platform_online_export'
  format: LiepinOnlineExportFormat
  verified: boolean
  sha256: string | null
  filename: string | null
  sizeBytes?: number | null
  source?: OnlineResumeExportSource | null
  archivedAt?: string | null
  localPath?: string | null
}

export interface CandidatePushState {
  status: CandidatePushStatus
  requestId: string | null
  batchId: string | null
  pushedAt?: string | null
  reconciledAt?: string | null
  lastError?: string | null
  pushMode?: CandidatePushMode | null
  fileSourceKind?: PushMaterialSourceKind | null
  autoPushedAt?: string | null
  autoPushAttemptedAt?: string | null
  autoPushError?: string | null
  autoPushErrorCode?: string | null
  /** Original job key at push time so later job switches NEVER hijack historical push attribution. */
  pushedJobKey?: string | null
  /** Original job title at push time so later job switches NEVER hijack historical push attribution. */
  pushedJobTitle?: string | null
  /** Original account slot ID at push time. */
  pushedAccountId?: string | null
  /** Original review roundId at push time. */
  pushedRoundId?: string | null
  /** Optional external/platform push order number for audit correlation. */
  pushedOrderNo?: string | null
}

export type CandidateDecision = 'recommend' | 'review' | 'reject'

export type SourcingChannel = 'recommend' | 'search' | 'im'

export type HumanCalibrationVerdict =
  | 'unreviewed'
  | 'aligned'
  | 'false_positive'
  | 'false_negative'

export type JobCalibrationStatus = 'draft' | 'calibrating' | 'calibrated'

export type PlatformKeywordsMap = Partial<Record<PlatformId, string[]>>

export interface CandidateResumeBlock {
  period: string
  org: string
  detail: string
}

export type CrossPlatformDuplicateMatchBy = 'phone' | 'email' | 'attachment' | 'name'

export type CrossPlatformDuplicateConfidence = 'confirmed' | 'name_only'

export interface CrossPlatformDuplicateMatch {
  platform: PlatformId
  uid: string
  name: string
  batchId: string | null
  batchNumber: number | null
  jobTitle: string | null
  pushStatus: CandidatePushStatus
  confidence: CrossPlatformDuplicateConfidence
  matchBy: CrossPlatformDuplicateMatchBy[]
}

export interface CrossPlatformAlreadyPushedWarning {
  uid: string
  name: string
  platform: PlatformId
  peerPlatform: PlatformId
  peerUid: string
  peerName: string
  peerPushStatus: CandidatePushStatus
  peerBatchId: string | null
  confidence: CrossPlatformDuplicateConfidence
  matchBy: CrossPlatformDuplicateMatchBy[]
}

export interface InBatchDuplicateWarning {
  keptUid: string
  keptPlatform: PlatformId
  keptName: string
  duplicateUid: string
  duplicatePlatform: PlatformId
  duplicateName: string
  confidence: CrossPlatformDuplicateConfidence
  matchBy: CrossPlatformDuplicateMatchBy[]
  autoDeduplicated: boolean
  skippedReason: 'CROSS_PLATFORM_DUPLICATE_IN_BATCH' | null
}

export interface CrossPlatformPushDuplicateSummary {
  alreadyPushedOnPlatforms: CrossPlatformAlreadyPushedWarning[]
  inBatchDuplicates: InBatchDuplicateWarning[]
  nameOnlyWarnings: CrossPlatformAlreadyPushedWarning[]
}

export interface ReviewCandidate {
  uid: string
  name: string
  decision: CandidateDecision
  score: number
  summary: string
  evidence: CandidateEvidence[]
  gaps: string[]
  draftReason: string
  aiDecision?: CandidateDecision
  humanVerdict?: HumanCalibrationVerdict
  calibrationNote?: string
  calibrationNoteSource?: CalibrationNoteSource | null
  attachment: CandidateAttachment
  onlineResumeExport?: ReviewCandidateOnlineResumeExport | null
  pushState: CandidatePushState
  sourceEvidence?: string
  currentTitle?: string
  company?: string
  salary?: string
  experienceYears?: string
  education?: string
  city?: string
  rawResumeText?: string
  resumeBlocks?: CandidateResumeBlock[]
  communicationConfirmations?: CommunicationConfirmation[]
  handoffProfile?: CandidateHandoffProfile
  hasArchivedOriginalResume?: boolean
  originalResumeSha256?: string | null
  originalResumeCharCount?: number | null
  originalResumeArchivedAt?: string | null
  roundId?: string | null
  jobKey?: string | null
  jobTitle?: string | null
  jobTitleSource?: 'candidate' | 'batch_inferred' | 'unattributed' | null
  batchDisplayJobTitle?: string | null
  platform?: PlatformId
  accountId?: string | null
  accountLabel?: string | null
  accountName?: string | null
  accountDisplayName?: string | null
  sourcingChannel?: SourcingChannel | null
  greeted?: boolean
  greetedAt?: string | null
  greetedAccountId?: string | null
  greetedAccountLabel?: string | null
  humanJudgment?: 'suitable' | 'unsuitable' | 'unreviewed'
  evaluationCount?: number
  batchId?: string | null
  batchNumber?: number | null
  capturedAt?: string | null
  occurrenceCount?: number
  occurrenceIndex?: number
  priorBatchNumbers?: number[]
  crossPlatformDuplicates?: CrossPlatformDuplicateMatch[]
  zhiyuScreening?: CandidateZhiyuScreeningSnapshot | null
}

export type CaptureBatchSource = 'ai_turn' | 'review_round' | 'legacy_inferred'

export type CaptureBatchStatus = 'running' | 'completed'

export type CaptureBatchActivityStage =
  | 'searching'
  | 'browsing'
  | 'capturing_resumes'
  | 'checking_attachments'
  | 'saving_review'
  | 'running'

export interface CaptureBatchChangeEvent {
  type: 'batch_update'
  updatedAt: string
  runningCount: number
  batchId?: string | null
  platform?: PlatformId
  accountId?: string | null
  activityStage?: CaptureBatchActivityStage | null
}

export interface CaptureBatchMember {
  uid: string
  capturedAt: string
  roundId: string | null
  jobKey: string | null
  jobTitle: string | null
  decision: CandidateDecision | null
  score: number | null
  summary: string | null
  evidence: CandidateEvidence[]
  gaps: string[]
  draftReason: string | null
  aiDecision?: CandidateDecision | null
  humanVerdict?: HumanCalibrationVerdict | null
  calibrationNote?: string | null
  calibrationNoteSource?: CalibrationNoteSource | null
  communicationConfirmations?: CommunicationConfirmation[]
  handoffProfile?: CandidateHandoffProfile
  sourcingChannel?: SourcingChannel | null
  greeted?: boolean
  greetedAt?: string | null
  hasArchivedOriginalResume: boolean
  attachmentVerified: boolean
  accountId?: string | null
  accountLabel?: string | null
}

export interface CaptureBatchRecord {
  batchId: string
  platform: PlatformId
  accountId?: string | null
  accountLabel?: string | null
  jobKey: string | null
  jobTitle: string | null
  roundId: string | null
  sessionId: string | null
  turnId: string | null
  source: CaptureBatchSource
  createdAt: string
  updatedAt: string
  members: CaptureBatchMember[]
}

export interface CaptureBatchView {
  batchId: string
  batchNumber: number
  platform: PlatformId
  accountId?: string | null
  accountLabel?: string | null
  accountName?: string | null
  accountDisplayName?: string | null
  jobTitle: string | null
  roundId: string | null
  source: CaptureBatchSource
  createdAt: string
  updatedAt: string
  candidateCount: number
  isLatest: boolean
  status?: CaptureBatchStatus
  activityStage?: CaptureBatchActivityStage | null
  activityLabel?: string | null
  candidates: ReviewCandidate[]
}

export interface RecommendedJobOption {
  jobTitle: string
  jobKey?: string | null
  jobStatus?: 'active' | 'offline' | 'unknown'
  hasPrompt?: boolean
  source?: string
}

export interface CaptureBatchListResponse {
  batches: CaptureBatchView[]
  totalUniqueCandidates: number
  totalBatchEntries: number
  unreviewedCount?: number
  humanCounts?: {
    suitable: number
    unsuitable: number
    unreviewed: number
  }
  jobs?: string[]
  recommendedJobOptions?: RecommendedJobOption[]
  configuredAccounts?: ConfiguredAccountsByPlatform
  zhiyuLastSyncAt?: string | null
  zhiyuDegradedError?: ZhiyuSyncDegradedError | null
}

export interface JobContext {
  key: string
  title: string
  requirements?: string
  recruitmentType?: 'social' | 'campus' | 'unknown'
  /** Authoritative Calibration Studio record key resolved when this review round was saved (optional, backward-compatible). */
  jobPromptKey?: string
  /** Authoritative Calibration Studio prompt version resolved when this review round was saved. */
  jobPromptVersion?: number
  /** Authoritative Calibration Studio prompt updatedAt timestamp resolved when this review round was saved. */
  jobPromptUpdatedAt?: string
  /** Authoritative Calibration Studio calibration status resolved when this review round was saved. */
  jobPromptCalibrationStatus?: JobCalibrationStatus
}

export interface ReviewRoundFile {
  schemaVersion: 1
  platform: PlatformId
  roundId: string
  jobContext: JobContext
  updatedAt: string
  candidates: ReviewCandidate[]
}

export interface RoundSummary {
  roundId: string
  platform: PlatformId
  jobTitle: string
  jobKey: string
  updatedAt: string
  candidateCount: number
  recommendCount: number
  verifiedAttachmentCount: number
  pushedCount: number
  unknownCount: number
}

export type PushTransactionStatus =
  | 'pending'
  | 'pushing'
  | 'succeeded'
  | 'unknown'
  | 'failed'

export interface PushTransactionBatchContextSnapshot {
  key: string
  title: string
  recruitmentType?: string | null
}

export interface PushTransaction {
  requestId: string
  platform: PlatformId
  accountId?: string | null
  roundId: string
  sourceBatchId: string
  sourceRunId: string
  appendTo?: string | null
  revisionReason?: string | null
  isCrossJob?: boolean
  sourceJobTitle?: string | null
  recommendedJobTitle?: string | null
  effectiveJobContextKey?: string | null
  batchContextSnapshot?: PushTransactionBatchContextSnapshot | null
  pushMode?: CandidatePushMode | null
  autoPushJobKey?: string | null
  title: string
  account: string
  candidateUids: string[]
  reviewerIds: string[]
  materialIds: Record<string, string>
  materialSourceKinds?: Record<string, PushMaterialSourceKind>
  status: PushTransactionStatus
  batchId: string | null
  locked: boolean
  createdAt: string
  updatedAt: string
  pushedAt?: string | null
  reconciledAt: string | null
  lastError: string | null
}

export interface ZhiyuAuthStatus {
  authenticated: boolean
  origin: string
  userId: string | null
  userName: string | null
  agentId: string | null
  role: 'admin' | 'member' | null
  expiresAt: string | null
  tokenPreview: string | null
  error: string | null
}

export interface ZhiyuDeviceAuthStartResult {
  deviceCode: string
  userCode: string
  expiresAt: string
  interval: number
  verificationUri: string
}

export type ZhiyuDevicePollStatus =
  | 'pending'
  | 'slow_down'
  | 'denied'
  | 'expired'
  | 'consumed'
  | 'approved'

export interface ZhiyuDeviceAuthPollResult {
  status: ZhiyuDevicePollStatus
  authStatus?: ZhiyuAuthStatus
}

export interface ZhiyuReviewer {
  userId: string
  name: string
  department: string
  title: string
  employeeNo: string
  status?: string
}

export interface RecentReviewerRecord {
  userId: string
  name: string
  department: string
  title: string
  employeeNo: string
  lastUsedAt: string
  useCount: number
}

export interface ZhiyuBatchSummary {
  batchId: string
  sourceBatchId?: string
  sourceRunId?: string
  requestId?: string
  platform: PlatformId | 'demo'
  title: string
  createdAt?: string
  candidateCount?: number
  status?: string
  url?: string
}

export interface UploaderDeviceInfo {
  id: string
  computerName: string
  hostname: string
  username: string
  os: string
}

export type DiagnosticCheckId =
  | 'node'
  | 'liepin_cli'
  | 'zhiyu'
  | 'liepin'
  | 'boss'
  | 'zhilian'
  | '51job'
  | 'round_efficiency_telemetry'
  | 'blocker_watcher_epoch_hygiene'
  | 'cold_start_turn_guard'
  | 'process_contention_guard'
  | 'role_tool_diagnostics'

export interface DiagnosticItem {
  id: DiagnosticCheckId
  label: string
  status: 'pass' | 'warn' | 'fail'
  summary: string
  detail?: string
  remediation?: string
}

export interface RedactedRoleToolDiagnostic {
  readonly sessionHash: string
  readonly role: string
  readonly restrictSupported: boolean
  readonly applied: boolean
  readonly denyCount: number
  readonly mergedExistingDenyCount: number
  readonly reason: string
  readonly updatedAt: string
}

export interface DiagnosticReport {
  checkedAt: string
  allPassed: boolean
  items: DiagnosticItem[]
  /** Item #558 P2-6: Redacted per-role tool pruning diagnostics (short hashed sessionId only, zero PII/credentials). */
  roleToolDiagnostics?: RedactedRoleToolDiagnostic[]
}

export interface OpenAttachmentPreview {
  filename: string
  mimeType: string
  sha256: string
  sizeBytes: number
  dataUrl?: string
  localPath: string
}

export interface RecruitingPluginConfig {
  zhiyuOrigin: string
  hrWorkspace: string
  recruitingSkillsPath: string
  nodeBinaryPath: string
  attachmentPolicy: 'original-attachment-only'
  theme: 'system' | 'light' | 'dark'
  defaultCandidateLimit: number
  deviceId: string
  deviceName: string
  liepinSessionPath: string
  /** 是否强制由招聘总控 @zp 统一汇总回复（开启后禁止专员直接气泡回复用户，默认 true） */
  dispatcherSummaryOnly: boolean
  /** 当 DSH 窗口失焦且存在 @zp 活跃卡点提醒时，是否弹出 macOS 原生系统通知（默认 true） */
  blockerDesktopNotify?: boolean
  /** 本机按配置隐藏/暂未开放的招聘平台（默认 [] = 四平台全开放） */
  disabledPlatforms?: PlatformId[]
  /** 客户端冷启动处于空对话页时，是否自动打开 Bots 统一工作台面板一次（默认 true） */
  autoOpenBotsOnStartup?: boolean
  /** 北森官方 OpenAPI 传输模式：'proxy' 走知遇云端零密钥托管代理（默认），'direct' 仅过渡期本机直连回退 */
  beisenOpenApiMode?: BeisenOpenApiMode
  /** 可选租户品牌名（外部租户默认「知遇 AI 招聘」） */
  tenantBrandName?: string
  /** 是否启用销售提成域（未显式设置时仅 zhiyu.ciqtek.com 默认 true，外部域名默认 false） */
  enableCommission?: boolean
  /** 是否启用北森双引擎与 AI 电话域（未显式设置时仅 zhiyu.ciqtek.com 默认 true，外部域名默认 false） */
  enableBeisen?: boolean
  /** 四平台多账号槽位配置（缺失时自动无损映射为每平台唯一 default 主槽位） */
  channelAccounts?: ChannelAccountsConfigMap
}

export interface NormalizedCookie {
  name: string
  value: string
  domain: string
  path: string
  hostOnly: boolean
  secure: boolean
  httpOnly: boolean
  expiresAt?: number
  partitionKey?: {
    topLevelSite: 'https://liepin.com'
    hasCrossSiteAncestor: false
  }
}

export interface LiepinSessionFileData {
  schemaVersion: 1
  platform: 'liepin'
  source: 'desktop-browser-oneway'
  updatedAt: string
  userAgent: string
  cookieJar: NormalizedCookie[]
}

export interface BossSessionFileData {
  source: 'dsh-browser-oneway-sync'
  updatedAt: string
  cookie: string
  userAgent: string
  hasBst: boolean
}

export interface ZhilianSessionFileData {
  source: 'dsh-browser-oneway-sync'
  updatedAt: string
  userAgent: string
  cookies: {
    at: string
    rt: string
    'x-zp-device-id': string
    'x-zp-device-sn': string
    'x-zp-client-id'?: string
    cookieHeader: string
  }
}

export interface FiftyOneJobNormalizedCookie {
  name: string
  value: string
  domain: string
  path: string
  hostOnly: boolean
  secure: boolean
  httpOnly: boolean
  expiresAt?: number
}

export interface FiftyOneJobSessionFileData {
  schemaVersion: 1
  platform: '51job'
  source: 'dsh-browser-oneway-sync'
  updatedAt: string
  verifiedAt?: string
  userAgent: string
  cookies: FiftyOneJobNormalizedCookie[]
  ehireToken?: string
  jwtToken?: string
  hruid?: string
  ctmid?: string
  hruser?: string
  identity?: {
    accountId: string
    companyId: string
    name: string | null
  }
  expiresAt?: number
  [key: string]: unknown
}

export interface PreExecuteGuardDecision {
  allowed: boolean
  code: string
  reason: string
  remediation?: string
  acquiredLock: boolean
  platform?: PlatformId
  accountId?: string
  slotKey?: ChannelSlotKey
  release?: () => Promise<void>
}

export interface TalentPoolEvaluationRecord {
  roundId: string
  platform: PlatformId
  jobKey: string | null
  jobTitle: string | null
  jobTitleSource?: 'candidate' | 'batch_inferred' | 'unattributed'
  jobRequirements?: string
  jobPromptKey?: string
  jobPromptVersion?: number
  jobPromptUpdatedAt?: string
  jobPromptCalibrationStatus?: JobCalibrationStatus
  decision: CandidateDecision
  score: number
  summary: string
  evidence: CandidateEvidence[]
  gaps: string[]
  draftReason: string
  aiDecision?: CandidateDecision
  humanVerdict?: HumanCalibrationVerdict
  calibrationNote?: string
  calibrationNoteSource?: CalibrationNoteSource | null
  communicationConfirmations?: CommunicationConfirmation[]
  sourcingChannel?: SourcingChannel | null
  pushState: CandidatePushState
  evaluatedAt: string
}

export type LiepinOnlineExportFormat = 'pdf' | 'word'

export const DEFAULT_LIEPIN_ONLINE_EXPORT_FORMAT: LiepinOnlineExportFormat = 'pdf'

export interface CandidateUnlockedContact {
  phone?: string | null
  email?: string | null
  wechat?: string | null
  phoneVerified?: boolean | null
  emailVerified?: boolean | null
  mobileType?: number | null
  source: 'platform_online_resume'
  capturedAt: string
}

export interface TalentPoolOnlineResumeExport {
  kind: 'platform_online_export'
  format: LiepinOnlineExportFormat
  verified: boolean
  filename: string | null
  localPath: string | null
  archivedPath: string | null
  sha256: string | null
  sizeBytes: number | null
  mimeType: string | null
  source: OnlineResumeExportSource
  archivedAt: string | null
  sourceResumeSha256: string | null
  containsContactInfo?: boolean | null
}

export interface TalentPoolArchivedAttachmentVersion {
  attachmentId?: string | null
  messageId?: string | null
  attachmentIndex?: number | null
  filename: string
  archivedPath: string
  sha256: string
  sizeBytes: number
  mimeType: string
  sentAt?: string | null
  archivedAt: string
}

export interface TalentPoolArchivedAttachment {
  kind: 'original_attachment' | 'none'
  verified: boolean
  localPath: string | null
  archivedPath: string | null
  sha256: string | null
  filename: string | null
  mimeType: string | null
  sizeBytes: number | null
  archivedAt: string | null
  attachmentIds?: string[]
  archivedVersions?: TalentPoolArchivedAttachmentVersion[]
  reason?: string | null
}

export interface OriginalResumeSection {
  id: string
  title: string
  text: string
  itemCount?: number
  sha256?: string
}

export interface OriginalResumeBaseInfo {
  name: string | null
  sex: string | null
  age: string | null
  city: string | null
  company: string | null
  title: string | null
  industry: string | null
  salary: string | null
  workYears: string | null
  workStatus: string | null
  refreshDate: string | null
  phone?: string | null
  email?: string | null
  wechat?: string | null
  phoneVerified?: boolean | null
  emailVerified?: boolean | null
  mobileType?: number | null
}

export interface OriginalResumeJobWant {
  titles: string[]
  industries: string[]
  cities: string[]
  salary: string | null
  labels: string[]
}

export interface OriginalResumeEduItem {
  school: string
  major: string | null
  degree: string | null
  period: string | null
  duration: string | null
  tags: string[]
  tips: string | null
  isFullTime: boolean | null
}

export interface OriginalResumeWorkItem {
  company: string
  title: string | null
  period: string | null
  duration: string | null
  industry: string | null
  companyScale: string | null
  companyKind: string | null
  workType: string | null
  subordinate: string | null
  duty: string
  tips: string | null
}

export interface OriginalResumeProjectItem {
  name: string
  role: string | null
  company: string | null
  period: string | null
  duration: string | null
  descr: string
  duty: string | null
  achievement: string | null
  tips: string | null
}

export interface OriginalResumeStructured {
  baseInfo: OriginalResumeBaseInfo
  jobWants: OriginalResumeJobWant[]
  eduExperiences: OriginalResumeEduItem[]
  workExperiences: OriginalResumeWorkItem[]
  projectExperiences: OriginalResumeProjectItem[]
  languages: string[]
  tags: string[]
  selfDescr: string | null
  additionalInfo: string | null
  credentialNames: string[]
  researchExperiences: string[]
  paperAchievements: string[]
  brights: string[]
  risks: string[]
  intentionSummary: string | null
}

export interface ArchivedOriginalResume {
  schemaVersion: 1
  uid: string
  platform: PlatformId
  candidateRef: string | null
  candidateId: string | null
  resumeId: string | null
  jobId: string | null
  requestId: string | null
  archivedAt: string
  source: string
  responseSha256: string
  charCount: number
  fullText: string
  sections: OriginalResumeSection[]
  structured: OriginalResumeStructured
  resumeDetailVo: Record<string, unknown> | null
  intentionVo: Record<string, unknown> | null
  resumeBrightRiskVo: Record<string, unknown> | null
  completeness: Record<string, unknown> | null
}

export interface CandidateFollowUpHandle {
  candidateRef?: string | null
  jobId?: string | null
  boss?: {
    numericUid?: string | null
    securityId?: string | null
    friendSource?: number | null
  }
  zhilian?: {
    userId?: string | null
    resumeNumber?: string | null
    jobNumber?: string | null
  }
}

export interface TalentPoolCandidateProfile {
  schemaVersion: 1
  uid: string
  platform: PlatformId
  accountId?: string | null
  accountLabel?: string | null
  candidateRef: string | null
  candidateId: string | null
  resumeId: string | null
  encodeUsercId: string | null
  /** Historical aliases (e.g. rotated BOSS securityId / encryptGeekId / Zhilian resumeNumber & userId). */
  aliases?: string[]
  /** Non-reversible SHA-256 of normalized unmasked phone (never plaintext PII). */
  phoneHash?: string | null
  /** Non-reversible SHA-256 of normalized lowercased email (never plaintext PII). */
  emailHash?: string | null
  name: string
  city: string | null
  education: string | null
  experienceYears: string | null
  currentTitle: string | null
  company: string | null
  salary: string | null
  latestDecision: CandidateDecision | null
  latestScore: number | null
  latestJobKey?: string | null
  latestJobTitle: string | null
  latestJobTitleSource?: 'candidate' | 'batch_inferred' | 'unattributed' | null
  latestRoundId: string | null
  latestSummary: string | null
  latestDraftReason: string | null
  latestAiDecision?: CandidateDecision | null
  latestHumanVerdict?: HumanCalibrationVerdict | null
  latestCalibrationNote?: string | null
  latestCalibrationNoteSource?: CalibrationNoteSource | null
  communicationConfirmations?: CommunicationConfirmation[]
  handoffProfile?: CandidateHandoffProfile
  sourcingChannel?: SourcingChannel | null
  greeted?: boolean
  greetedAt?: string | null
  greetedAccountId?: string | null
  greetedAccountLabel?: string | null
  contactMeta?: CandidateFollowUpHandle | null
  latestPushState: CandidatePushState | null
  zhiyuScreening?: CandidateZhiyuScreeningSnapshot | null
  evaluationCount: number
  evaluations: TalentPoolEvaluationRecord[]
  hasOriginalResume: boolean
  originalResumeSha256: string | null
  originalResumeCharCount: number | null
  originalResumeArchivedAt: string | null
  unlockedContact?: CandidateUnlockedContact | null
  onlineResumeExport?: TalentPoolOnlineResumeExport | null
  attachment: TalentPoolArchivedAttachment
  firstSeenAt: string
  lastEvaluatedAt: string
  updatedAt: string
}

export interface TalentPoolIndexEntry {
  uid: string
  dirName: string
  platform: PlatformId
  accountId?: string | null
  accountLabel?: string | null
  candidateRef: string | null
  candidateId: string | null
  resumeId: string | null
  /** Historical aliases for same-platform dedup & lookup. */
  aliases?: string[]
  /** Non-reversible SHA-256 of normalized unmasked phone (STRICTLY ZERO plaintext PII in index.json). */
  phoneHash?: string | null
  /** Non-reversible SHA-256 of normalized lowercased email (STRICTLY ZERO plaintext PII in index.json). */
  emailHash?: string | null
  name: string
  city: string | null
  education: string | null
  experienceYears: string | null
  currentTitle: string | null
  company: string | null
  salary?: string | null
  latestDecision: CandidateDecision | null
  latestScore: number | null
  latestJobKey?: string | null
  latestJobTitle: string | null
  latestJobTitleSource?: 'candidate' | 'batch_inferred' | 'unattributed' | null
  latestRoundId: string | null
  latestSummary: string | null
  latestEvidence?: CandidateEvidence[]
  latestGaps?: string[]
  latestDraftReason?: string | null
  latestAiDecision?: CandidateDecision | null
  latestHumanVerdict?: HumanCalibrationVerdict | null
  latestCalibrationNote?: string | null
  latestCalibrationNoteSource?: CalibrationNoteSource | null
  communicationConfirmationCount?: number
  communicationConfirmations?: CommunicationConfirmation[]
  handoffProfile?: CandidateHandoffProfile
  humanJudgment?: 'suitable' | 'unsuitable' | 'unreviewed'
  sourcingChannel?: SourcingChannel | null
  greeted?: boolean
  greetedAt?: string | null
  greetedAccountId?: string | null
  greetedAccountLabel?: string | null
  contactMeta?: CandidateFollowUpHandle | null
  latestPushState?: CandidatePushState | null
  /** Distinct trusted job titles observed across this candidate's historical evaluations (preserves multi-job history in index.json). */
  evaluatedJobTitles?: string[]
  /** Historical pushed batch attributions observed across evaluations (prevents single-job flattening on job switch). */
  pushedJobHistory?: Array<{
    batchId: string
    jobTitle?: string | null
    jobKey?: string | null
    accountId?: string | null
    roundId?: string | null
    pushedAt?: string | null
  }>
  zhiyuScreening?: CandidateZhiyuScreeningSnapshot | null
  evaluationCount: number
  hasOriginalResume: boolean
  originalResumeSha256: string | null
  originalResumeCharCount: number | null
  originalResumeArchivedAt: string | null
  /** Boolean-only contact presence flags (strictly zero plaintext PII in index.json / bulk lists). */
  hasUnlockedPhone?: boolean
  hasUnlockedEmail?: boolean
  hasOnlineResumeExport?: boolean
  onlineResumeExportFormat?: LiepinOnlineExportFormat | null
  onlineResumeExportSha256?: string | null
  onlineResumeExportFilename?: string | null
  onlineResumeExportSource?: OnlineResumeExportSource | null
  onlineResumeExportSizeBytes?: number | null
  onlineResumeExportArchivedAt?: string | null
  attachmentVerified: boolean
  attachmentFilename: string | null
  attachmentSha256: string | null
  attachmentLocalPath?: string | null
  attachmentSizeBytes?: number | null
  attachmentReason?: string | null
  attachmentArchivedAt?: string | null
  attachmentIds?: string[]
  archivedVersions?: TalentPoolArchivedAttachmentVersion[]
  latestPushStatus: CandidatePushStatus | null
  firstSeenAt: string
  lastEvaluatedAt: string
  updatedAt: string
}

export interface TalentPoolJobCount {
  jobTitle: string
  count: number
}

export interface TalentPoolStats {
  totalCount: number
  withOriginalResumeCount: number
  withAttachmentCount: number
  decisionCounts: {
    recommend: number
    review: number
    reject: number
    unreviewed: number
  }
  jobCounts?: TalentPoolJobCount[]
}

export interface TalentPoolListResponse {
  items: TalentPoolIndexEntry[]
  stats: TalentPoolStats
  syncedAt: string | null
}

export interface TalentPoolCandidateDetail {
  profile: TalentPoolCandidateProfile
  originalResume: ArchivedOriginalResume | null
  zhiyuScreening?: CandidateZhiyuScreeningSnapshot | null
  /**
   * Transient, strictly local authenticated HR desktop-only allowlisted zhaopin contact/action URLs
   * extracted on demand from an archived Zhilian official PDF. NEVER persisted to disk or exposed to Bot tools.
   */
  onlineExportContactUrls?: string[]
}

export interface TalentPoolSyncResult {
  syncedAt: string
  ledgerFound: boolean
  ledgerResumesArchived: number
  roundsScanned: number
  candidatesUpdated: number
  totalInPool: number
}

export type JobPromptPlatform = PlatformId | 'all'

export type JobPromptLifecycleStatus = 'active' | 'offline' | 'unknown'

export type LiveJobRecruitmentType = 'social' | 'campus' | 'internship' | 'any' | 'unknown'

export interface ArchivedJobSnapshot {
  jobKey: string
  platform: JobPromptPlatform
  jobId: string | null
  encryptJobId?: string | null
  aliasJobIds?: string[]
  jobTitle: string
  jobStatus: 'active' | 'offline'
  firstSeenAt: string
  lastSeenOnlineAt: string
  accountId?: string | null
  accountLabel?: string | null
  accountName?: string | null
  accountDisplayName?: string | null
  recruitmentType?: LiveJobRecruitmentType
  jobTypeCode?: string | null
  roleKey?: string | null
}

export interface JobPromptRevision {
  version: number
  prompt: string
  platformKeywords?: PlatformKeywordsMap
  summary: string
  feedbackCount: number
  createdAt: string
}

export interface JobAutoPushReviewerSnapshot {
  userId: string
  name: string
  department: string
  title: string
  employeeNo: string
}

export interface JobAutoPushConfig {
  enabled: boolean
  /** Server-stamped ISO watermark when enabled turned ON; historical attachments archived before this are NEVER auto-pushed. */
  enabledAt: string | null
  /** Optional Zhiyu target job title override; null/empty means using the JD's own jobTitle. */
  recommendedJobTitle?: string | null
  recommendedJobKey?: string | null
  reviewerIds: string[]
  reviewerProfiles: JobAutoPushReviewerSnapshot[]
  updatedAt: string
}

export type AutoPushSkippedReason =
  | 'FORBIDDEN_SESSION_CONTEXT'
  | 'JOB_NOT_FOUND'
  | 'JOB_NOT_FINALIZED'
  | 'AUTO_PUSH_DISABLED'
  | 'NO_DEFAULT_REVIEWERS'
  | 'MISSING_VERIFIED_ATTACHMENT'
  | 'HISTORICAL_ATTACHMENT_BEFORE_WATERMARK'
  | 'HUMAN_VETOED_UNSUITABLE'
  | 'AI_REJECTED'
  | 'HARD_REDLINE_VIOLATION'
  | 'UNRATED_INBOUND_NEEDS_AI_SCREEN'
  | 'ALREADY_PUSHED'
  | 'CROSS_PLATFORM_ALREADY_PUSHED'
  | 'PUSH_IN_PROGRESS'
  | 'PUSH_LOCKED_UNKNOWN'
  | 'RECENT_AUTO_PUSH_FAILED'

export interface AutoPushAttemptResult {
  attempted: boolean
  status: 'succeeded' | 'failed' | 'unknown' | 'skipped'
  uid: string
  platform: PlatformId
  skippedReason?: AutoPushSkippedReason | null
  jobKey?: string | null
  jobTitle?: string | null
  recommendedJobTitle?: string | null
  reviewerIds?: string[]
  reviewerNames?: string[]
  requestId?: string | null
  batchId?: string | null
  batchUrl?: string | null
  autoPushedAt?: string | null
  errorCode?: string | null
  errorMessage?: string | null
  nextAction?: string | null
  /** True when the host already succeeded or locked/in-flight so the Bot MUST NOT call `recruit_zhiyu_push` again. */
  doNotCallZhiyuPushAgain: boolean
}

export interface JobPromptBoundFrom {
  jobKey: string
  jobTitle: string
  platform: JobPromptPlatform
  accountId?: string | null
  version: number
  boundAt: string
}

export interface HistoricalStandardZhiyuStats {
  pushedCount: number
  interviewCount: number
  rejectCount: number
  holdCount: number
  pendingCount: number
  /** Integer 0..100 computed as Math.round(interviewCount / pushedCount * 100). */
  interviewRate: number
}

export interface HistoricalStandardEntry {
  jobKey: string
  platform: JobPromptPlatform
  jobId: string | null
  jobTitle: string
  prompt: string
  platformKeywords?: PlatformKeywordsMap
  calibrationStatus: JobCalibrationStatus
  version: number
  updatedAt: string
  lastSeenOnlineAt: string | null
  accountId?: string | null
  accountLabel?: string | null
  accountName?: string | null
  accountDisplayName?: string | null
  /** Strictly null when no real Zhiyu pushed outcomes exist for this historical job. */
  zhiyuStats: HistoricalStandardZhiyuStats | null
}

export interface HistoricalStandardRecommendation {
  entry: HistoricalStandardEntry
  /** Deterministic 0..100 integer similarity score (0 Token, local algorithm). */
  similarity: number
  matchedTokens: string[]
  reason: string
}

export interface BindFromHistoryInput {
  sourceJobKey: string
  targetJobKey?: string | null
  targetPlatform: JobPromptPlatform
  targetJobId?: string | null
  targetJobTitle: string
  targetAccountId?: string | null
  targetAccountLabel?: string | null
  targetAccountName?: string | null
  confirmOverwrite?: boolean
}

export interface BindFromHistoryOverwritePreview {
  requiresOverwriteConfirm: true
  targetJobKey: string
  existingVersion: number
  existingUpdatedAt: string
  existingPromptPreview: string
  sourceJobKey: string
  sourceJobTitle: string
  sourcePlatform: JobPromptPlatform
  sourceVersion: number
}

export interface BindFromHistoryResult {
  item: JobPromptRecord
  overwroteExisting: boolean
  previousRevisionVersion: number | null
  boundFrom: JobPromptBoundFrom
}

export type ZhiyuScreeningStatus = 'interview' | 'hold' | 'reject' | 'pending'

export type ZhiyuCandidateMatchMethod =
  | 'uid_exact'
  | 'material_id'
  | 'batch_unique_name'
  | 'singleton_batch'

export interface ZhiyuReviewerFeedbackItem {
  reviewId?: string | null
  reviewerId?: string | null
  reviewerName: string
  status: ZhiyuScreeningStatus
  role?: string | null
  /** PII-sanitized (phone/email redacted), clipped to 500 chars. */
  note: string | null
  updatedAt: string | null
}

export interface CandidateZhiyuScreeningSnapshot {
  batchId: string
  batchTitle?: string | null
  batchUrl: string | null
  /** Attribution metadata recorded at push/sync time so same-UID cross-account or job-switched candidates never collide. */
  platform?: PlatformId | null
  accountId?: string | null
  sourceJobKey?: string | null
  sourceJobTitle?: string | null
  recommendedJobTitle?: string | null
  candidateUid?: string | null
  candidateName?: string | null
  aggregatedStatus: ZhiyuScreeningStatus
  reviewerCount: number
  primaryReviewerName: string | null
  primaryNote: string | null
  latestUpdatedAt: string | null
  reviewers: ZhiyuReviewerFeedbackItem[]
  syncedAt: string
  matchMethod: ZhiyuCandidateMatchMethod
}

export type ZhiyuSyncDegradedErrorCode =
  | 'ZHIYU_AUTH_REQUIRED'
  | 'ZHIYU_PERMISSION_DENIED'
  | 'ZHIYU_NETWORK_ERROR'
  | 'ZHIYU_SYNC_FAILED'

export interface ZhiyuSyncDegradedError {
  code: ZhiyuSyncDegradedErrorCode
  status: number | null
  message: string
  remediation: string
  at: string
}

export interface ZhiyuRejectFeedbackSample {
  uid: string
  platform: PlatformId
  accountId?: string | null
  jobKey?: string | null
  jobTitle?: string
  name: string
  currentTitle?: string
  company?: string
  experienceYears?: string
  aiDecision: CandidateDecision
  reviewerName: string
  note: string
  batchId: string
  updatedAt: string | null
  summarySnippet?: string
}

export interface ScopedZhiyuConversionBreakdown {
  platform: PlatformId
  accountId: string
  pushedCount: number
  interviewCount: number
  rejectCount: number
  holdCount: number
  pendingCount: number
  interviewRate: number | null
  topRejectReasons: Array<{ reason: string; count: number }>
}

export interface JobZhiyuConversionSummary {
  jobTitle: string
  normJobTitle: string
  pushedCount: number
  interviewCount: number
  rejectCount: number
  holdCount: number
  pendingCount: number
  /** Integer 0..100 when pushedCount > 0, else null. */
  interviewRate: number | null
  topRejectReasons: Array<{ reason: string; count: number }>
  rejectFeedbackSamples: ZhiyuRejectFeedbackSample[]
  /** Per-(platform, accountId) conversion breakdown so account-filtered workbench views never leak other accounts' counts or reasons. */
  scopedBreakdowns?: ScopedZhiyuConversionBreakdown[]
}

export interface ZhiyuSyncResultsRequest {
  force?: boolean
  jobTitle?: string
  batchIds?: string[]
  maxBatches?: number
}

export interface ZhiyuSyncResultsResponse {
  synced: boolean
  skippedByTtl: boolean
  degraded: boolean
  degradedError: ZhiyuSyncDegradedError | null
  cachedSnapshotAvailable: boolean
  lastSyncAt: string | null
  fetchedBatches: number
  updatedCandidates: number
  totalTrackedBatches: number
  forbiddenBatchIds?: string[]
  ambiguousSkippedCount?: number
  summariesByJob: JobZhiyuConversionSummary[]
}

export interface ZhiyuResultsSummaryResponse {
  lastSyncAt: string | null
  degradedError: ZhiyuSyncDegradedError | null
  totals: {
    pushed: number
    interview: number
    reject: number
    hold: number
    pending: number
    interviewRate: number | null
  }
  jobs: JobZhiyuConversionSummary[]
}

export interface JobPromptRecord {
  jobKey: string
  platform: JobPromptPlatform
  jobId: string | null
  jobTitle: string
  prompt: string
  updatedAt: string
  jobStatus?: JobPromptLifecycleStatus
  lastSeenOnlineAt?: string | null
  platformKeywords?: PlatformKeywordsMap
  /** Tenant-neutral generic list of excluded/restricted companies maintained by HR in Calibration Studio. */
  excludedCompanies?: string[]
  /** Optional platform jobId links attached to unified or platform prompts (used for jobId -> jobTitle reverse lookup). */
  linkedPlatformJobIds?: Partial<Record<PlatformId, string[]>> | string[]
  calibrationStatus?: JobCalibrationStatus
  version?: number
  revisions?: JobPromptRevision[]
  calibratedAt?: string | null
  handedOverAt?: string | null
  autoPushConfig?: JobAutoPushConfig | null
  boundFrom?: JobPromptBoundFrom | null
  accountId?: string | null
  accountLabel?: string | null
  accountName?: string | null
  accountDisplayName?: string | null
  /** Master prompt before per-platform keyword assembly (populated on resolveForJob). */
  masterPrompt?: string
  /** Assembled prompt combining masterPrompt + target platform search keywords. */
  assembledPrompt?: string
  /** Read-time expanded single-short-keyword queue when Zhilian legacy multi-word entries exist (non-destructive). */
  zhilianSearchKeywords?: string[]
}

export interface CalibrationKeywordNotice {
  matched: false
  usedKeyword: string | null
  jobKey: string
  jobTitle: string
  jobPromptVersion: number
  configuredKeywords: string[]
  totalConfiguredCount: number
  messageZh: string
}

export type AvailableJobSource = 'saved' | 'talent_pool' | 'live_liepin' | 'live_platform' | 'archived'

export interface AvailableJobOption {
  jobKey: string
  platform: JobPromptPlatform
  jobId: string | null
  jobTitle: string
  hasPrompt: boolean
  source: AvailableJobSource
  updatedAt: string | null
  jobStatus?: JobPromptLifecycleStatus
  lastSeenOnlineAt?: string | null
  calibrationStatus?: JobCalibrationStatus
  version?: number
  autoPushEnabled?: boolean
  boundFrom?: JobPromptBoundFrom | null
  accountId?: string | null
  accountLabel?: string | null
  accountName?: string | null
  accountDisplayName?: string | null
  recruitmentType?: LiveJobRecruitmentType
  jobTypeCode?: string | null
  roleKey?: string | null
}

export interface JobPromptResolveResult {
  hasPrompt: boolean
  matched: JobPromptRecord | null
}

export interface JobPromptPlatformSyncItem {
  platform: PlatformId
  accountId?: string | null
  accountLabel?: string | null
  accountName?: string | null
  status: 'synced' | 'skipped' | 'failed'
  jobCount?: number
  reason?: string | null
}

export interface JobPromptListResponse {
  items: JobPromptRecord[]
  availableJobs: AvailableJobOption[]
  historicalStandards?: HistoricalStandardEntry[]
  archivedJobs?: ArchivedJobSnapshot[]
  activeJobCount?: number
  historicalStandardCount?: number
  matched: JobPromptRecord | null
  hasPrompt: boolean
  liveSyncError?: string | null
  liveSyncSummary?: string | null
  syncResults?: JobPromptPlatformSyncItem[]
  configuredAccounts?: ConfiguredAccountsByPlatform
}

export interface LiveJobDescriptionSourceSummary {
  applied: boolean
  source: 'channel_live' | 'beisen_fallback' | 'none'
  platform: PlatformId | null
  accountId: string | null
  jobId: string | null
  jobTitle: string | null
  cached: boolean
  fetchedAt: string | null
  summaryZh: string
  fallbackReason?: string | null
}

export interface JobPromptGenerateRequest {
  jobTitle: string
  jobId?: string | null
  platform?: JobPromptPlatform
  accountId?: string | null
  currentPrompt?: string
  extraHint?: string
  refreshLiveJd?: boolean
}

export interface JobPromptGenerateResponse {
  prompt: string
  mode: 'create' | 'polish'
  provider: string
  model: string
  usedCandidateContextCount: number
  jdSource?: LiveJobDescriptionSourceSummary
}

export type CalibrationNoteSource = 'hr_manual'

export type CalibrationNoteOrigin = 'hr_manual' | 'legacy_copied_ai' | 'none'

export interface CalibrationTargetRef {
  entryKey?: string | null
  jobKey?: string | null
  jobTitle?: string | null
  platform?: PlatformId | 'all' | null
  accountId?: string | null
}

export interface CalibrationTargetSnapshot {
  targetJobKey: string
  calibrationJobKey?: string | null
  normalizedTitle: string
  effectivePlatform: PlatformId | 'all'
  effectiveAccountId: string | null
  baseVersion: number
  mode: 'manual' | 'existing'
  entryKey: string | null
}

export interface CalibrationFeedbackItem {
  uid: string
  name?: string
  jobTitle?: string
  jobKey?: string | null
  platform?: PlatformId
  accountId?: string | null
  currentTitle?: string
  company?: string
  experienceYears?: string
  aiDecision: CandidateDecision
  humanVerdict: Exclude<HumanCalibrationVerdict, 'unreviewed'>
  calibrationNote: string
  noteOrigin?: CalibrationNoteOrigin
  summarySnippet?: string
  aiReason?: string
  source?: 'hr_calibration' | 'zhiyu_business_reject'
  reviewerName?: string
  zhiyuBatchId?: string
}

export interface JobPromptCalibrateRequest {
  jobKey?: string | null
  jobTitle: string
  platform?: PlatformId | 'all'
  accountId?: string | null
  currentPrompt: string
  currentPlatformKeywords?: PlatformKeywordsMap
  feedbackItems: CalibrationFeedbackItem[]
  extraHint?: string
}

export interface JobPromptCalibrateResponse {
  revisedPrompt: string
  changeSummary: string[]
  suggestedPlatformKeywords?: PlatformKeywordsMap
  usedFeedbackCount: number
  provider: string
  model: string
  jobKey?: string | null
  jobTitle?: string | null
  targetSnapshot?: CalibrationTargetSnapshot | null
}

// ============================================================================
// Sales Commission Specialist (Stage 2: Dedicated File Workspace + Dual Lights + Skill Hot-Update)
// ============================================================================

export type CommissionConnectionTone = 'green' | 'amber' | 'red'

export type CommissionPlatformConnectionState =
  | 'connected'
  | 'expiring_soon'
  | 'expired'
  | 'revoked'
  | 'forbidden_non_hr'
  | 'disconnected'
  | 'runtime_missing'
  | 'error'

export type CommissionHorizonConnectionState =
  | 'connected'
  | 'expiring_soon'
  | 'expired'
  | 'disconnected'
  | 'runtime_missing'
  | 'error'

export interface CommissionPythonRuntimeView {
  available: boolean
  mode: 'uv' | 'python' | 'missing'
  command: string | null
  pythonVersion: string | null
  hasKeyring: boolean
  detail: string
}

export interface CommissionAuthFlowView {
  flowId: string
  state: 'pending' | 'approved' | 'expired' | 'forbidden_non_hr' | 'canceled' | 'error'
  code: string
  approveUrl: string
  expiresAt: string
  owner?: string | null
  tokenExpiresAt?: string | null
  message?: string | null
}

export interface CommissionHorizonLoginFlowView {
  flowId: string
  state: 'pending' | 'approved' | 'canceled' | 'error'
  startedAt: string
  message?: string | null
}

export interface CommissionPlatformStatusView {
  origin: string
  state: CommissionPlatformConnectionState
  tone: CommissionConnectionTone
  connected: boolean
  ownerName: string | null
  userId: string | null
  role: string | null
  deviceId: string | null
  departments: string[]
  expiresAt: string | null
  daysRemaining: number | null
  authorizedAt: string | null
  remoteVerified: boolean
  remoteError: string | null
  message: string
  activeAuthFlow: CommissionAuthFlowView | null
}

export interface CommissionHorizonStatusView {
  origin: string
  clientId: string
  state: CommissionHorizonConnectionState
  tone: CommissionConnectionTone
  connected: boolean
  scriptInstalled: boolean
  absoluteExpiresAt: string | null
  accessExpiresAt: number | null
  daysRemaining: number | null
  persistent: boolean
  message: string
  activeLoginFlow: CommissionHorizonLoginFlowView | null
}

export interface CommissionSkillBundleStatusView {
  skillName: string
  installDir: string
  installed: boolean
  localVersion: string | null
  localSha256: string | null
  localFileCount: number | null
  installedAt: string | null
  remoteAvailable: boolean | null
  remoteVersion: string | null
  remoteSha256: string | null
  remoteSizeBytes: number | null
  remoteFileCount: number | null
  updateAvailable: boolean
  updating: boolean
  checkError: string | null
}

export interface CommissionWorkspaceIsolationView {
  workspaceDir: string
  recruitingWorkspaceDir: string
  workspaceExists: boolean
  agentsMdExists: boolean
  cordisWorkdirConfigured: boolean
  activeSessionWorkspaceDir: string | null
  sessionStillInRecruitingWorkspace: boolean
  restartRequired: boolean
  botFound: boolean
  botId: string | null
  botHandle: string | null
  botName: string | null
  botTeam: string | null
  recruitingToolsDenied: boolean
  deniedRecruitingToolCount: number
  totalRecruitingToolCount: number
  skillLinked: boolean
}

export interface CommissionKeychainGuardView {
  blocked: boolean
  code: string | null
  reason: string | null
  trippedAt: string | null
  retryAfter: string | null
}

export interface CommissionStatusResponse {
  checkedAt: string
  runtime: CommissionPythonRuntimeView
  workspace: CommissionWorkspaceIsolationView
  platform: CommissionPlatformStatusView
  horizon: CommissionHorizonStatusView
  skill: CommissionSkillBundleStatusView
  keychainGuard?: CommissionKeychainGuardView
  fromCache?: boolean
}

export interface CommissionSkillUpdateResult {
  ok: boolean
  skillName: string
  version: string | null
  sha256: string
  sizeBytes: number
  fileCount: number
  installDir: string
  installedAt: string
  previousVersion: string | null
  previousSha256: string | null
  botSkillLinked: boolean
}

export interface CommissionBotEnsureResult {
  ok: boolean
  action: 'created' | 'upgraded'
  botId: string
  handle: string
  name: string
  workspaceDir: string
  cordisWorkdirUpdated: boolean
  restartRequired: boolean
  deniedToolCount: number
  skillLinked: boolean
}

export interface MobileRelayDeviceView {
  id: string
  name: string
  createdAt: number
  lastSeenAt: number | null
}

export interface MobileRelayStatusView {
  configured: boolean
  online: boolean
  mode: 'relay-gateway' | 'unconfigured'
  hostId: string | null
  publicBaseUrl: string | null
  gatewayEndpoint: string | null
  computerName: string
  devices: MobileRelayDeviceView[]
  activePairing: { expiresAt: number } | null
  checkedAt: string
  message: string
}

export interface MobileRelayPairResponse {
  ok: true
  pairUrl: string
  svg: string
  expiresAt: number
  hostId: string
  computerName: string
  gatewayEndpoint: string
}

/* ============================================================================
   Beisen Phase 1: Personal Web Partition, Dual-Engine Status & Interview Loop
   ============================================================================ */

export interface BeisenNormalizedCookie {
  name: string
  value: string
  domain: string
  path: string
  hostOnly: boolean
  secure: boolean
  httpOnly: boolean
  expiresAt?: number
  partitionKey?: {
    topLevelSite: 'https://italent.cn' | 'https://cloud.italent.cn'
    hasCrossSiteAncestor: false
  }
}

export interface BeisenWebSessionFileData {
  readonly schemaVersion: 1
  readonly source: 'dsh_desktop_webview'
  readonly hostFingerprint: string
  readonly updatedAt: string
  readonly origin: 'https://cloud.italent.cn'
  readonly userAgent: string
  readonly referer: string
  readonly identity: {
    readonly tenantId: number | null
    readonly operatorUserId: number | null
    readonly operatorName: string | null
  }
  readonly quarkRuntimeCheck: {
    readonly rule: readonly number[] | null
    readonly hookOverride: boolean
  }
  readonly cookies: readonly BeisenNormalizedCookie[]
  readonly sha256: string
}

export type BeisenPersonalWebState = 'online' | 'expired' | 'logged_out' | 'quark_drift'

export type BeisenPersonalWebErrorCode =
  | 'BEISEN_WEB_AUTH_EXPIRED'
  | 'BEISEN_WEB_IDENTITY_MISMATCH'
  | 'BEISEN_WEB_QUARK_DRIFT'
  | 'BEISEN_WEB_AUTO_NEXT_PHASE_BLOCKED'
  | 'BEISEN_WEB_AMBIGUOUS_SCREENER'
  | 'BEISEN_WEB_DUPLICATE_BLOCKED'
  | 'BEISEN_WEB_OUTCOME_UNKNOWN'
  | 'BEISEN_WEB_PREFLIGHT_FAILED'
  | 'BEISEN_OFFER_TIER2_CONFIRM_REQUIRED'
  | 'BEISEN_OFFER_CONFIRM_HASH_MISMATCH'
  | 'BEISEN_OFFER_APPROVAL_NOT_PASSED'
  | 'BEISEN_OFFER_SCHOOL_FK_INVALID'
  | 'BEISEN_OFFER_DELETE_NON_DRAFT_BLOCKED'

export type BeisenOfferTypeKey = 'social' | 'campus' | 'intern' | 'parttime'

export type BeisenOfferTier2Action =
  | 'submit_approval'
  | 'revoke_approval'
  | 'urge_approval'
  | 'transfer_approval'
  | 'send_offer'
  | 'resend_offer'
  | 'void_offer'
  | 'transfer_offer_status'
  | 'enter_official_hire'

export interface BeisenPersonalWebStatus {
  state: BeisenPersonalWebState
  verified: boolean
  busy: boolean
  tenantId: number | null
  operatorUserId: number | null
  operatorName: string | null
  cookieCount: number
  lastSyncedAt: string | null
  lastVerifiedAt: string | null
  errorCode: BeisenPersonalWebErrorCode | string | null
  remediation: string | null
}

export type BeisenOpenApiMode = 'proxy' | 'direct'

export type BeisenOpenApiHealthState =
  | 'unknown'
  | 'healthy'
  | 'auth_failed'
  | 'ip_blocked'
  | 'error'

export type BeisenOpenApiProxyHealthState =
  | 'unknown'
  | 'healthy'
  | 'auth_required'
  | 'permission_denied'
  | 'connector_disabled'
  | 'upstream_401'
  | 'upstream_403_ip_or_perm'
  | 'unreachable'
  | 'error'

export interface BeisenOpenApiHealthDetail {
  state: BeisenOpenApiProxyHealthState | BeisenOpenApiHealthState
  code?: string | null
  message?: string | null
  checkedAt?: string | null
  verified?: boolean
}

export interface BeisenDualStatusResponse {
  configured: boolean
  registryReady: boolean
  envFilePath: string
  baseUrl: string
  endpointCount: number
  workflows: Record<string, number>
  hitlProtectedActions: string[]
  hardBlockedActions: string[]
  transportMode?: BeisenOpenApiMode
  openApiHealth?: BeisenOpenApiHealthState
  openApiHealthDetail?: BeisenOpenApiHealthDetail
  proxyUserName?: string | null
  openApiLastErrorCode?: string | null
  openApiLastErrorSummary?: string | null
  openApiLastCheckedAt?: string | null
  tenantHints: {
    timezone: string
    dateTimeFormat: string
    defaultApplicantInterviewTemplateCode: string
    defaultVideoWay?: number
    defaultVideoWayName?: string
    verifiedOfferTypeId?: string
  }
  personalWeb: BeisenPersonalWebStatus
}

export interface BeisenWebSyncRequest {
  snapshot: BrowserSessionSnapshot
  beisenIdentity?: DesktopBrowserBeisenIdentity
  verifyLive?: boolean
}

export interface BeisenWebSyncResponse {
  ok: boolean
  synced: boolean
  cookieCount: number
  personalWeb: BeisenPersonalWebStatus
}

export interface BeisenWebVerifyResponse {
  ok: boolean
  personalWeb: BeisenPersonalWebStatus
}

export interface BeisenStatusSsePayload {
  personalWeb: BeisenPersonalWebStatus
  openApiConfigured: boolean
  transportMode?: BeisenOpenApiMode
  openApiHealth?: BeisenOpenApiHealthState
  openApiHealthDetail?: BeisenOpenApiHealthDetail
  proxyUserName?: string | null
  openApiLastErrorCode?: string | null
  openApiLastErrorSummary?: string | null
  openApiLastCheckedAt?: string | null
  updatedAt: string
}

export interface BeisenScreenerCandidate {
  userId: number
  name: string
  department: string | null
  accountHint: string | null
}

export interface BeisenScreenerSearchResult {
  ok: boolean
  exactMatches: BeisenScreenerCandidate[]
  candidates: BeisenScreenerCandidate[]
  uniqueScreener: BeisenScreenerCandidate | null
  ambiguous: boolean
  errorCode: BeisenPersonalWebErrorCode | string | null
  remediation: string | null
}

export type BeisenScreeningLedgerStatus = 'outcome_unknown' | 'response_received'

export interface BeisenScreeningLedgerRecord {
  operationId: string
  attemptedAt: string
  tenantId: number
  applyId: string
  screenerUserId: number
  status: BeisenScreeningLedgerStatus
  mode: 'dsh_beisen_web_protocol'
  maximumAttempts: 1
  http?: number
  businessCode?: number | string | null
  totalCount?: number | null
  successCount?: number | null
  updatedAt?: string
}

export type BeisenInterviewEvaluationConclusion = 'pass' | 'reject' | 'pending' | 'unknown'

export interface BeisenInterviewInterviewerEvaluation {
  interviewerId: string | number | null
  interviewerName: string | null
  conclusion: BeisenInterviewEvaluationConclusion
  score: number | string | null
  commentSummary: string | null
  submittedAt: string | null
  hasAttachmentFile: boolean
  attachmentSummaries: string[]
}

export interface BeisenInterviewRoundSummary {
  interviewId: string | number | null
  interviewArrangementId: string | number | null
  interviewScheduleId: string | number | null
  round: number | string | null
  startTime: string | null
  endTime: string | null
  interviewWay: string | null
  status: string | null
  applicantReplyStatus: string | null
  signStatus: string | null
  evaluations: BeisenInterviewInterviewerEvaluation[]
  pendingEvaluationInterviewers: string[]
}

export interface BeisenInterviewSummary {
  applyId: string
  candidateName: string | null
  jobTitle: string | null
  checkedAt: string
  overallConclusion: BeisenInterviewEvaluationConclusion
  rounds: BeisenInterviewRoundSummary[]
  allEvaluationsSubmitted: boolean
  nextStepPrompt: string | null
}

export type BeisenInterviewWatchState = 'pending' | 'completed' | 'expired' | 'canceled'

export interface BeisenInterviewWatchRecord {
  watchId: string
  applyId: string
  candidateName: string | null
  jobTitle: string | null
  interviewEndTime: string
  firstCheckAt: string
  secondCheckAt: string | null
  checkCount: number
  state: BeisenInterviewWatchState
  lastSummaryDigest: string | null
  updatedAt: string
}

export type BlockerSourceKind =
  | 'ticket_blocked'
  | 'ticket_question'
  | 'ticket_failed'
  | 'ticket_retry_warning'
  | 'ticket_stalled'
  | 'ticket_silent_text'
  | 'tool_blocker'
  | 'platform_stop'
  | 'write_lock_stuck'
  | 'auto_push_failed'
  | 'calibration_gate_blocked'

export type BlockerSeverity = 'urgent' | 'action_required'

export type BlockerTargetView =
  | 'liepin'
  | 'boss'
  | 'zhilian'
  | '51job'
  | 'beisen'
  | 'zhiyu'
  | 'calibration'

export type BlockerDeliveryMode =
  | 'native_healthy'
  | 'watcher_injected'
  | 'ui_fallback_only'
  | 'pending'

export interface BlockerAlertItem {
  alertId: string
  fingerprint: string
  source: BlockerSourceKind
  severity: BlockerSeverity
  platform: PlatformId | 'beisen' | 'zhiyu' | null
  accountSlotId?: string | null
  accountLabel?: string | null
  specialistHandle?: string | null
  ticketId?: string | null
  errorCode?: string | null
  title: string
  summary: string
  recommendedAction: string
  targetView?: BlockerTargetView | null
  occurredAt: string
  acknowledgedAt?: string | null
  resolvedAt?: string | null
  zpNotifiedAt?: string | null
  zpDeliveryMode: BlockerDeliveryMode
}

export type BlockerSseEvent =
  | {
      type: 'blocker_alert'
      alert: BlockerAlertItem
    }
  | {
      type: 'blocker_resolved'
      alertId: string
      fingerprint: string
      resolvedAt: string
    }

/* ============================================================================
   Item #347: Beisen Mavens+ AI Phone Dual-End Workbench & Auto-Readback Types
   ============================================================================ */

export type BeisenPhoneScenarioType = 'self_reservation_call' | 'intention_call'

export type BeisenPhoneUiStatus = 'calling' | 'connected' | 'unreached' | 'unknown' | 'failed'

export type BeisenPhonePollerState = 'watching' | 'settled' | 'timed_out'

export type BeisenPhoneReadbackSource =
  | 'history_cache'
  | 'view_result_prompt'
  | 'async_status_only'

export interface BeisenPhoneTimeSlotDto {
  readonly startTime: string
  readonly endTime: string
}

export interface BeisenPhoneSlotVerification {
  readonly status: 'matched' | 'mismatch' | 'unverifiable' | 'not_applicable'
  readonly selectedSlotRaw: string | null
  readonly matchedSlot: BeisenPhoneTimeSlotDto | null
  readonly offeredSlots: readonly BeisenPhoneTimeSlotDto[]
  readonly reason: string | null
}

export interface BeisenPhoneCitationItem {
  readonly id: number
  readonly source: string
  readonly quote: string
}

export interface BeisenPhoneCounts {
  readonly all: number
  readonly calling: number
  readonly connected: number
  readonly unreached: number
  readonly unknown: number
}

export interface BeisenPhoneCallListItem {
  /** Stable primary key: operationId if locally tracked, else `mavens:<taskId>` */
  readonly id: string
  readonly operationId: string | null
  readonly taskId: string | null
  readonly conversationId: string | null
  readonly asyncTaskId: string | null
  readonly applyId: string | null
  readonly candidateName: string
  readonly phoneMasked: string | null
  readonly jobId: string | null
  readonly jobTitle: string | null
  readonly scenario: BeisenPhoneScenarioType
  readonly scenarioLabel: string
  readonly templateId: string | null
  readonly templateName: string | null
  readonly interviewerName: string | null
  readonly interviewerUserId: number | null
  readonly interviewWayLabel: string | null
  readonly uiStatus: BeisenPhoneUiStatus
  readonly logicalStatus: string | null
  readonly ledgerStatus: string | null
  readonly pollerState: BeisenPhonePollerState | null
  readonly calledAt: string
  readonly endedAt: string | null
  readonly durationLabel: string | null
  readonly shortConclusion: string
  readonly selectedSlot: string | null
  readonly slotMismatch: boolean
  readonly slotVerification: BeisenPhoneSlotVerification
  readonly intentionLevel: string | null
  readonly summaryText: string | null
  readonly rawAssistantText: string | null
  readonly citations: readonly BeisenPhoneCitationItem[]
  readonly readbackSource: BeisenPhoneReadbackSource | null
  readonly cacheHit: boolean
  readonly pushedToBeisenAt: string | null
  readonly retryAllowed: false
  readonly totalDials: 0 | 1
  readonly errorCode: string | null
  readonly errorMessage: string | null
}

export interface BeisenPhoneAuditTrace {
  readonly operationId: string | null
  readonly taskId: string | null
  readonly conversationId: string | null
  readonly asyncTaskId: string | null
  readonly intentHashPrefix: string | null
  readonly ledgerPathBasename: string | null
  readonly writesPerformed: number
  readonly pollerAttempts: number
  readonly pollStartedAt: string | null
  readonly lastPolledAt: string | null
  readonly notifiedAt: string | null
  readonly notifiedChannel: 'beisen_passive' | 'beisen_followup' | 'sse_only' | null
}

export interface BeisenPhoneWorkbenchStatusResponse {
  readonly ok: boolean
  readonly loggedIn: boolean
  readonly aiRecruiterAccessible: boolean
  readonly operatorName: string | null
  readonly tenantId: number | null
  readonly withinCallingWindow: boolean
  readonly currentAsiaShanghaiTime: string
  readonly callingWindowLabel: string
  readonly counts: BeisenPhoneCounts
  readonly activePollingCount: number
  readonly syncedAt: string
  readonly errorCode: string | null
  readonly remediation: string | null
}

export interface BeisenPhoneCallsListResponse {
  readonly items: BeisenPhoneCallListItem[]
  readonly counts: BeisenPhoneCounts
  readonly withinCallingWindow: boolean
  readonly currentAsiaShanghaiTime: string
  readonly beisenLoggedIn: boolean
  readonly syncedAt: string
  readonly degradedReason: string | null
}

export interface BeisenPhoneCallDetailResponse {
  readonly item: BeisenPhoneCallListItem
  readonly auditTrace: BeisenPhoneAuditTrace
}

export interface BeisenPhoneCallReadbackResponse {
  readonly item: BeisenPhoneCallListItem
  readonly source: BeisenPhoneReadbackSource
  readonly writesPerformed: number
  readonly slotMismatch: boolean
  readonly notifiedNow: boolean
}

export interface BeisenPhoneActiveCallRef {
  readonly id: string
  readonly operationId: string
  readonly taskId: string | null
  readonly asyncTaskId: string | null
  readonly status: string
  readonly calledAt: string
}

export interface BeisenPhoneApplicantPreflightItem {
  readonly applyId: string
  readonly applicantId: string | null
  readonly candidateCode: string | null
  readonly candidateName: string
  readonly phoneMasked: string | null
  readonly jobId: string | null
  readonly jobCode: string | null
  readonly jobTitle: string | null
  readonly stageName: string | null
  readonly activeCall: BeisenPhoneActiveCallRef | null
}

export interface BeisenPhoneApplicantsPreflightResponse {
  readonly items: BeisenPhoneApplicantPreflightItem[]
  readonly source: 'beisen_web_apply_list' | 'local_fallback'
  readonly partialFieldNote: string | null
}

export interface BeisenPhoneInterviewersPreflightResponse {
  readonly ok: boolean
  readonly ambiguous: boolean
  readonly candidates: BeisenScreenerCandidate[]
  readonly exactMatches: BeisenScreenerCandidate[]
  readonly uniqueInterviewer: BeisenScreenerCandidate | null
  readonly remediation: string | null
}

export interface BeisenPhonePreflightSlotOption {
  readonly startTime: string
  readonly endTime: string
  readonly displayLabel: string
  readonly dayLabel: string
}

export interface BeisenPhoneSlotsPreflightResponse {
  readonly slots: BeisenPhonePreflightSlotOption[]
  readonly source: 'beisen_calendar' | 'workday_template_fallback'
  readonly maxSelectable: number
  readonly fallbackNotice: string | null
}

export interface BeisenPhoneTemplateOption {
  readonly templateId: string
  readonly templateName: string
  readonly categoryLabel: string
  readonly previewText: string | null
}

export interface BeisenPhoneTemplatesPreflightResponse {
  readonly templates: BeisenPhoneTemplateOption[]
  readonly source: 'local_cache' | 'history_cache' | 'live_probe'
  readonly syncedAt: string
  readonly emptyReason: string | null
}

export interface BeisenPhoneCallActionResponse {
  readonly ok: boolean
  readonly action: 'preview' | 'execute' | 'continue' | 'cancel'
  readonly status:
    | 'preview_ready'
    | 'initiated'
    | 'needs_confirmation'
    | 'cancelled'
    | 'outcome_unknown'
    | 'blocked'
    | 'failed'
  readonly retryAllowed: boolean
  readonly operationId: string | null
  readonly suggestedOperationId?: string | null
  readonly idempotentReplay?: boolean
  readonly confirmToken: string | null
  readonly confirmExpiresAt: string | null
  readonly continueToken: string | null
  readonly confirmationMode: 'ask_user_question' | 'plain_text' | null
  readonly confirmationCard: string | null
  readonly questions: unknown
  readonly taskId: string | null
  readonly conversationId: string | null
  readonly asyncTaskId: string | null
  readonly asyncTaskStatus: string | null
  readonly assistantMessage: string | null
  readonly preflightSummary: Record<string, unknown> | null
  readonly blockedCode: string | null
  readonly blockedReason: string | null
  readonly existingCall?: BeisenPhoneActiveCallRef | null
  readonly callItem?: BeisenPhoneCallListItem | null
}

export interface BeisenPhoneSnapshotSsePayload {
  readonly counts: BeisenPhoneCounts
  readonly activePollingCount: number
  readonly withinCallingWindow: boolean
  readonly updatedAt: string
}

export interface BeisenPhoneUpdateSsePayload {
  readonly reason: 'initiated' | 'poll_tick' | 'readback_completed' | 'poll_timeout' | 'manual_readback'
  readonly call: BeisenPhoneCallListItem
  readonly counts: BeisenPhoneCounts
  readonly activePollingCount: number
  readonly updatedAt: string
}

export type GuideReadinessSubsystem =
  | 'channels'
  | 'zhiyu'
  | 'beisen'
  | 'mobile'
  | 'commission'

export interface GuidePlatformReadinessItem {
  readonly platform: PlatformId
  readonly label: string
  readonly totalSlots: number
  readonly onlineSlots: number
  readonly loggedIn: boolean
  readonly needsAttention: boolean
}

export interface RecruitingGuideReadinessResponse {
  readonly enabledPlatforms: PlatformId[]
  readonly disabledPlatforms: PlatformId[]
  readonly platforms: {
    readonly ready: boolean
    readonly loggedInPlatformCount: number
    readonly enabledPlatformCount: number
    readonly totalOnlineAccounts: number
    readonly totalConfiguredAccounts: number
    readonly items: GuidePlatformReadinessItem[]
  }
  readonly zhiyu: {
    readonly ready: boolean
    readonly expired: boolean
  }
  readonly beisen: {
    readonly ready: boolean
    readonly personalWebReady: boolean
    readonly personalWebState: BeisenPersonalWebState
    readonly openApiReady: boolean
  }
  readonly mobile: {
    readonly ready: boolean
    readonly pairedDeviceCount: number
    readonly relayConfigured: boolean
  }
  readonly commissionVisible: boolean
  readonly enableBeisen?: boolean
  readonly degradedSubsystems: GuideReadinessSubsystem[]
  readonly checkedAt: string
}

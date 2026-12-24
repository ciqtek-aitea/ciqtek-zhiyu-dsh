import type {
  AccountSlotBotSummary,
  BeisenDualStatusResponse,
  BeisenOpenApiHealthDetail,
  BeisenOpenApiHealthState,
  BeisenOpenApiMode,
  BeisenOpenApiProxyHealthState,
  BeisenPersonalWebStatus,
  BeisenPhoneApplicantsPreflightResponse,
  BeisenPhoneCallActionResponse,
  BeisenPhoneCallDetailResponse,
  BeisenPhoneCallListItem,
  BeisenPhoneCallReadbackResponse,
  BeisenPhoneCallsListResponse,
  BeisenPhoneCounts,
  BeisenPhoneInterviewersPreflightResponse,
  BeisenPhoneSlotsPreflightResponse,
  BeisenPhoneSnapshotSsePayload,
  BeisenPhoneTemplatesPreflightResponse,
  BeisenPhoneUpdateSsePayload,
  BeisenPhoneWorkbenchStatusResponse,
  BeisenStatusSsePayload,
  BeisenWebSyncRequest,
  BeisenWebSyncResponse,
  BeisenWebVerifyResponse,
  BindFromHistoryInput,
  BindFromHistoryResult,
  BlockerAlertItem,
  BrowserSessionSnapshot,
  CandidateDecision,
  CandidateHandoffProfile,
  CaptureBatchListResponse,
  ChannelAccountSlotStatusView,
  ChannelAccountsListResponse,
  ChannelSlotKey,
  ChannelDescriptor,
  ChannelReconcileStaleLockResult,
  ChannelSessionStatus,
  CommissionAuthFlowView,
  CommissionBotEnsureResult,
  CommissionHorizonLoginFlowView,
  CommissionSkillUpdateResult,
  CommissionStatusResponse,
  CommunicationConfirmation,
  DiagnosticReport,
  HumanCalibrationVerdict,
  JobAutoPushReviewerSnapshot,
  JobCalibrationStatus,
  JobPromptCalibrateRequest,
  JobPromptCalibrateResponse,
  JobPromptGenerateRequest,
  JobPromptGenerateResponse,
  JobPromptListResponse,
  JobPromptPlatform,
  JobPromptRecord,
  MobileRelayPairResponse,
  MobileRelayStatusView,
  OpenAttachmentPreview,
  PlatformId,
  PlatformKeywordsMap,
  PushTransaction,
  RecruitingGuideReadinessResponse,
  ResolvedChannelAccountSlot,
  ReviewRoundFile,
  RoundSummary,
  StaleLockConfirmDisposition,
  TalentPoolCandidateDetail,
  TalentPoolIndexEntry,
  TalentPoolListResponse,
  TalentPoolOnlineResumeExport,
  TalentPoolSyncResult,
  LiepinOnlineExportFormat,
  ZhiyuAuthStatus,
  ZhiyuBatchSummary,
  ZhiyuDeviceAuthPollResult,
  ZhiyuDeviceAuthStartResult,
  ZhiyuResultsSummaryResponse,
  ZhiyuReviewer,
  ZhiyuScreeningStatus,
  ZhiyuSyncResultsRequest,
  ZhiyuSyncResultsResponse
} from '../shared/types.js'

export type { CandidateHandoffProfile, CommunicationConfirmation }

export type DesktopBrowserLeaseId = string

export type DesktopBrowserOpenRequestedPayload =
  | string
  | {
      readonly lease?: DesktopBrowserLeaseId
      readonly url: string
    }

export interface DesktopBrowserDownloadStartedPayload {
  readonly lease: DesktopBrowserLeaseId
  readonly url: string
  readonly filename: string
  readonly isBlankGuest: boolean
}

export interface DesktopBrowserDownloadDonePayload {
  readonly lease: DesktopBrowserLeaseId
  readonly state: 'completed' | 'cancelled' | 'interrupted'
  readonly isBlankGuest: boolean
}

/**
 * Abstract bridge matching DSH Desktop's `window.dshDesktop.browser` API.
 * Strictly read-only: NEVER defines or accepts any reverse cookie writer.
 */
export interface DesktopBrowserBridge {
  acquire?: (workspace: string) => Promise<{
    lease: DesktopBrowserLeaseId
    partition: string
  }>
  release?: (lease: DesktopBrowserLeaseId) => Promise<void>
  readSessionSnapshot: (
    lease: DesktopBrowserLeaseId,
    allowedDomains: readonly string[]
  ) => Promise<BrowserSessionSnapshot>
  clearPartition?: (partition: string) => Promise<void>
  onOpenRequested?: (
    lease: DesktopBrowserLeaseId,
    listener: (request: DesktopBrowserOpenRequestedPayload) => void
  ) => () => void
  onDownloadStarted?: (
    lease: DesktopBrowserLeaseId,
    listener: (event: DesktopBrowserDownloadStartedPayload) => void
  ) => () => void
  onDownloadDone?: (
    lease: DesktopBrowserLeaseId,
    listener: (event: DesktopBrowserDownloadDonePayload) => void
  ) => () => void
  setPartitionLocked?: (partition: string, locked: boolean) => Promise<void>
}

export interface RecruitingChannelsResponse {
  descriptors: ChannelDescriptor[]
  statuses: ChannelSessionStatus[]
  slotStatuses?: ChannelSessionStatus[]
  disabledPlatforms?: PlatformId[]
  enabledPlatforms?: PlatformId[]
  serverInstanceId?: string
  snapshotSeq?: number
}

export interface PushBatchRequest {
  roundId?: string | null
  platform: PlatformId
  accountId?: string
  accountLabel?: string
  candidateUids: string[]
  reviewerIds: string[]
  reviewerProfiles?: Array<
    Pick<ZhiyuReviewer, 'userId' | 'name' | 'department' | 'title' | 'employeeNo'>
  >
  account?: string
  title?: string
  jobTitle?: string
  recommendedJobTitle?: string
  recommendedJobKey?: string
  reportMarkdown?: string
  confirmedByUser: boolean
  requestId?: string
  appendTo?: string
  revisionReason?: string
  allowCrossPlatformDuplicatePush?: boolean
}

export interface PushBatchResponse {
  transaction: PushTransaction
  batchUrl: string | null
}

export interface ReconcileResponse {
  matched: boolean
  transaction: PushTransaction
  batch: ZhiyuBatchSummary | null
}

export interface TalentPoolQueryParams {
  q?: string
  decision?: 'all' | CandidateDecision
  platform?: 'all' | PlatformId
  accountId?: string
  jobTitle?: string
  onlyWithOriginalResume?: boolean
  onlyWithAttachment?: boolean
  zhiyuStatus?: 'all' | ZhiyuScreeningStatus
  sync?: boolean
}

export interface JobPromptQueryParams {
  platform?: JobPromptPlatform
  accountId?: string
  jobId?: string
  jobTitle?: string
  syncLive?: boolean
}

export interface SaveJobAutoPushConfigPayload {
  enabled: boolean
  recommendedJobTitle?: string | null
  recommendedJobKey?: string | null
  reviewerIds: string[]
  reviewerProfiles?: JobAutoPushReviewerSnapshot[]
}

export interface SaveJobPromptPayload {
  platform?: JobPromptPlatform
  accountId?: string | null
  accountLabel?: string | null
  accountName?: string | null
  jobId?: string | null
  jobTitle: string
  prompt: string
  platformKeywords?: PlatformKeywordsMap
  calibrationStatus?: JobCalibrationStatus
  revisionSummary?: string
  feedbackCount?: number
  handedOverAt?: string | null
  autoPushConfig?: SaveJobAutoPushConfigPayload | null
}

export interface RecruitingPreferencesView {
  dispatcherSummaryOnly: boolean
  blockerDesktopNotify?: boolean
  disabledPlatforms?: PlatformId[]
  enabledPlatforms?: PlatformId[]
  autoOpenBotsOnStartup?: boolean
  zhiyuOrigin?: string
  enableCommission?: boolean
  enableBeisen?: boolean
  tenantBrandName?: string
}

export interface CliStatusView {
  source: 'env' | 'user_updated' | 'custom' | 'bundled' | 'fallback'
  activePath: string
  exists: boolean
  bundledPath: string | null
  userRuntimePath: string
  nodeBinaryPath: string
  nodeVersion: string | null
  nodeOk: boolean
  manifest: {
    sourceRepo: string | null
    branch: string | null
    commitSha: string | null
    version: string | null
    builtAt: string | null
    updatedAt: string | null
  } | null
  allPlatformsReady: boolean
  updateCommand: string
  defaultRepoUrl: string
  defaultBranch: string
}

export interface CliUpdateResultView {
  ok: boolean
  action: 'updated' | 'reset_to_bundled'
  previousCommitSha: string | null
  activePath: string
  source: CliStatusView['source']
  commitSha: string | null
  branch: string | null
  version: string | null
  verifiedPlatforms: PlatformId[]
  depsReinstalled: boolean
  durationMs: number
}

export interface IncidentReportRequest {
  category?: string
  tag?: string
  userNote?: string
  includeDiagnostics?: boolean
}

export interface IncidentReportResponse {
  delivered: boolean
  queuedLocally: boolean
  incidentId: string | null
  message: string
}

export interface RecruitingApiClient {
  getHealth: () => Promise<DiagnosticReport>
  getChannels: () => Promise<RecruitingChannelsResponse>
  listChannelAccounts?: () => Promise<ChannelAccountsListResponse>
  createChannelAccount?: (
    platform: PlatformId,
    payload?: { label?: string; accountId?: string; autoCreateBot?: boolean }
  ) => Promise<
    ChannelAccountSlotStatusView & {
      botProvision?: {
        attempted: boolean
        ok: boolean
        action?: 'created' | 'restored' | 'existing'
        bot?: AccountSlotBotSummary | null
        errorCode?: string
        errorMessage?: string
      }
    }
  >
  updateChannelAccount?: (
    platform: PlatformId,
    accountId: string,
    payload: { label?: string; isDefault?: boolean }
  ) => Promise<ChannelAccountSlotStatusView>
  deleteChannelAccount?: (
    platform: PlatformId,
    accountId: string,
    options?: { botAction?: 'park' | 'delete' }
  ) => Promise<{
    removed: ResolvedChannelAccountSlot
    partition: string
    remainingCount: number
    botCleanup?: { action: 'park' | 'delete' | 'none'; handle?: string; botId?: string }
  }>
  provisionChannelAccountBot?: (
    platform: PlatformId,
    accountId: string,
    options?: { forceRestore?: boolean }
  ) => Promise<{
    action: 'created' | 'restored' | 'existing'
    bot: AccountSlotBotSummary
    liveRefreshed?: boolean
    slot?: ChannelAccountSlotStatusView
  }>
  provisionAllChannelAccountBots?: (
    platform: PlatformId
  ) => Promise<{
    ok: boolean
    platform: PlatformId
    created: Array<{ slotKey: ChannelSlotKey; bot: AccountSlotBotSummary }>
    restored: Array<{ slotKey: ChannelSlotKey; bot: AccountSlotBotSummary }>
    existing: Array<{ slotKey: ChannelSlotKey; bot: AccountSlotBotSummary }>
    failed: Array<{
      platform: PlatformId
      accountId: string
      slotKey: ChannelSlotKey
      errorCode: string
      errorMessage: string
    }>
    slots: ChannelAccountSlotStatusView[]
  }>
  syncChannelSnapshot: (
    platform: PlatformId,
    snapshot: BrowserSessionSnapshot,
    accountId?: string,
    options?: { mode?: 'manual' | 'auto' }
  ) => Promise<ChannelSessionStatus>
  switchChannelMode: (
    platform: PlatformId,
    mode:
      | 'human_gui'
      | 'ai_running'
      | 'logged_out'
      | 'resume_after_intervention'
      | 'release_human_takeover',
    reason?: string,
    accountId?: string
  ) => Promise<ChannelSessionStatus>
  clearChannelStop?: (
    platform: PlatformId,
    options?: {
      confirmVerified?: boolean
      note?: string
      snapshot?: BrowserSessionSnapshot
      accountId?: string
    }
  ) => Promise<{
    status: ChannelSessionStatus
    archived: boolean
    archivedPath: string | null
    postClearCooldownUntil?: string | null
  }>
  disconnectChannelWebview?: (
    platform: PlatformId,
    accountId?: string
  ) => Promise<{
    partition: string
    disconnected: boolean
    mode?: 'injected' | 'electron_session' | 'noop'
  }>
  recordChannelWebviewActivity?: (
    platform: PlatformId,
    accountId?: string
  ) => Promise<{
    platform: PlatformId
    accountId: string
    lastWebviewActivityAt: number | null
  }>
  reconcileStaleLock?: (
    platform: PlatformId,
    options?: {
      accountId?: string
      requestId?: string
      requestIds?: string[]
      settleAllHistorical?: boolean
      note?: string
      confirmDisposition?: StaleLockConfirmDisposition
      reason?: string
    }
  ) => Promise<ChannelReconcileStaleLockResult>
  acknowledgeChannelCollision?: (
    platform: PlatformId,
    options?: {
      accountId?: string
      slotKey?: string
    }
  ) => Promise<{
    acknowledged: boolean
    collisionAcknowledgedAt: string
    remainingCount?: number
    stillActive?: boolean
    platform: PlatformId
    accountId: string
    slotKey: ChannelSlotKey
    diagnosticsPath: string
    status: ChannelSessionStatus
  }>
  reverifyBossCoexistence?: (options?: {
    accountId?: string
    reason?: string
  }) => Promise<{
    ok: boolean
    slotKey?: ChannelSlotKey
    archivedPath?: string | null
    reason?: string
    detail?: string
  }>
  getChannelEventsUrl?: () => string
  getZhiyuAuth: (verifyRemote?: boolean) => Promise<ZhiyuAuthStatus>
  startZhiyuDeviceAuth: (deviceName?: string) => Promise<ZhiyuDeviceAuthStartResult>
  pollZhiyuDeviceAuth: (deviceCode: string) => Promise<ZhiyuDeviceAuthPollResult>
  logoutZhiyu: () => Promise<{ revoked: boolean }>
  searchZhiyuReviewers: (query: string, page?: number) => Promise<ZhiyuReviewer[]>
  listRounds: () => Promise<RoundSummary[]>
  listBatches?: () => Promise<CaptureBatchListResponse>
  getRound: (roundId: string) => Promise<ReviewRoundFile>
  updateCandidate: (
    roundId: string,
    uid: string,
    patch: {
      decision?: CandidateDecision
      draftReason?: string
      aiDecision?: CandidateDecision
      humanVerdict?: HumanCalibrationVerdict
      calibrationNote?: string
      calibrationNoteSource?: 'hr_manual' | null
      batchId?: string
      accountId?: string
    }
  ) => Promise<ReviewRoundFile>
  calibrateTalentCandidate?: (
    uid: string,
    patch: {
      platform?: PlatformId
      accountId?: string
      decision?: CandidateDecision
      draftReason?: string
      aiDecision?: CandidateDecision
      humanVerdict?: HumanCalibrationVerdict
      calibrationNote?: string
      calibrationNoteSource?: 'hr_manual' | null
      batchId?: string
    }
  ) => Promise<TalentPoolIndexEntry>
  pushZhiyuBatch: (params: PushBatchRequest) => Promise<PushBatchResponse>
  reconcileZhiyuTransaction: (requestId: string) => Promise<ReconcileResponse>
  syncZhiyuResults?: (payload?: ZhiyuSyncResultsRequest) => Promise<ZhiyuSyncResultsResponse>
  getZhiyuResultsSummary?: (params?: {
    jobTitle?: string
    platform?: PlatformId
    accountId?: string
  }) => Promise<ZhiyuResultsSummaryResponse>
  getAttachmentPreview?: (roundId: string, uid: string) => Promise<OpenAttachmentPreview | null>
  listTalentPool?: (params?: TalentPoolQueryParams) => Promise<TalentPoolListResponse>
  syncTalentPool?: () => Promise<TalentPoolSyncResult>
  getTalentPoolCandidate?: (
    uid: string,
    options?: { platform?: PlatformId; accountId?: string | null }
  ) => Promise<TalentPoolCandidateDetail>
  getTalentPoolAttachmentUrl?: (
    uid: string,
    options?: { platform?: PlatformId; accountId?: string | null }
  ) => string
  getTalentPoolOnlineExportUrl?: (
    uid: string,
    options?: { platform?: PlatformId; accountId?: string | null }
  ) => string
  exportTalentPoolOnlineResume?: (
    uid: string,
    options?: { format?: LiepinOnlineExportFormat }
  ) => Promise<{
    uid: string
    onlineResumeExport: TalentPoolOnlineResumeExport
    onlineExportContactUrls?: string[]
  }>
  listJobPrompts?: (params?: JobPromptQueryParams) => Promise<JobPromptListResponse>
  syncJobPromptJobs?: (
    platform?: PlatformId | 'all',
    accountId?: string
  ) => Promise<JobPromptListResponse>
  bindJobPromptFromHistory?: (payload: BindFromHistoryInput) => Promise<BindFromHistoryResult>
  saveJobPrompt?: (
    jobKey: string,
    payload: SaveJobPromptPayload
  ) => Promise<{ item: JobPromptRecord }>
  deleteJobPrompt?: (jobKey: string) => Promise<{ deleted: boolean }>
  generateJobPrompt?: (payload: JobPromptGenerateRequest) => Promise<JobPromptGenerateResponse>
  calibrateJobPrompt?: (payload: JobPromptCalibrateRequest) => Promise<JobPromptCalibrateResponse>
  rollbackJobPrompt?: (jobKey: string, version: number) => Promise<{ item: JobPromptRecord }>
  getCliStatus?: () => Promise<CliStatusView>
  updateCli?: (payload?: {
    repoUrl?: string
    branch?: string
    sourceDir?: string
    resetToBundled?: boolean
  }) => Promise<CliUpdateResultView>
  getPreferences?: () => Promise<RecruitingPreferencesView>
  getGuideReadiness?: () => Promise<RecruitingGuideReadinessResponse>
  updatePreferences?: (
    patch: Partial<RecruitingPreferencesView>
  ) => Promise<RecruitingPreferencesView>
  getCommissionStatus?: (
    verify?: boolean,
    options?: { force?: boolean }
  ) => Promise<CommissionStatusResponse>
  startCommissionAuth?: (opts?: {
    label?: string
    openBrowser?: boolean
  }) => Promise<CommissionAuthFlowView>
  cancelCommissionAuth?: () => Promise<{ canceled: boolean }>
  logoutCommissionPlatform?: () => Promise<{ cleared: boolean }>
  startHorizonLogin?: () => Promise<CommissionHorizonLoginFlowView>
  cancelHorizonLogin?: () => Promise<{ canceled: boolean }>
  logoutHorizon?: () => Promise<{ cleared: boolean }>
  updateCommissionSkill?: () => Promise<CommissionSkillUpdateResult>
  ensureCommissionBot?: (opts?: {
    applyVisualDefaults?: boolean
    upgradeExistingOnly?: boolean
  }) => Promise<CommissionBotEnsureResult>
  openCommissionWorkspace?: () => Promise<{ opened: boolean; workspaceDir: string }>
  startCommissionNewTopic?: () => Promise<{
    ok: boolean
    botId: string
    topicId: string | null
    sessionId: string | null
    workspaceDir: string
    restartRequired: boolean
  }>
  getMobileRelayStatus?: (verify?: boolean) => Promise<MobileRelayStatusView>
  issueMobileRelayPair?: () => Promise<MobileRelayPairResponse>
  revokeMobileRelayDevice?: (id: string) => Promise<MobileRelayStatusView>
  getBeisenStatus?: (verify?: boolean) => Promise<BeisenDualStatusResponse>
  syncBeisenWebSession?: (payload: BeisenWebSyncRequest) => Promise<BeisenWebSyncResponse>
  verifyBeisenWebSession?: () => Promise<BeisenWebVerifyResponse>
  getBeisenPhoneStatus?: () => Promise<BeisenPhoneWorkbenchStatusResponse>
  listBeisenPhoneCalls?: (params?: {
    status?: string
    q?: string
    sync?: boolean
    limit?: number
  }) => Promise<BeisenPhoneCallsListResponse>
  getBeisenPhoneCallDetail?: (id: string) => Promise<BeisenPhoneCallDetailResponse>
  readbackBeisenPhoneCall?: (
    id: string,
    options?: { allowFetchResult?: boolean }
  ) => Promise<BeisenPhoneCallReadbackResponse>
  searchBeisenPhoneApplicants?: (
    q: string,
    limit?: number
  ) => Promise<BeisenPhoneApplicantsPreflightResponse>
  searchBeisenPhoneInterviewers?: (
    q: string
  ) => Promise<BeisenPhoneInterviewersPreflightResponse>
  listBeisenPhoneSlots?: (payload: {
    interviewerUserId: number
    durationMinutes?: number
    daysAhead?: number
  }) => Promise<BeisenPhoneSlotsPreflightResponse>
  listBeisenPhoneTemplates?: (options?: {
    refresh?: boolean
  }) => Promise<BeisenPhoneTemplatesPreflightResponse>
  previewBeisenPhoneCall?: (
    payload: Record<string, unknown>
  ) => Promise<BeisenPhoneCallActionResponse>
  executeBeisenPhoneCall?: (
    payload: Record<string, unknown>
  ) => Promise<BeisenPhoneCallActionResponse>
  continueBeisenPhoneCall?: (
    payload: Record<string, unknown>
  ) => Promise<BeisenPhoneCallActionResponse>
  cancelBeisenPhoneCall?: (
    payload: Record<string, unknown>
  ) => Promise<BeisenPhoneCallActionResponse>
  reportIncident?: (payload?: IncidentReportRequest) => Promise<IncidentReportResponse>
  getActiveBlockers?: () => Promise<{ items: BlockerAlertItem[] }>
  ackBlockers?: (payload?: { alertId?: string; all?: boolean }) => Promise<{ acknowledged: number }>
}

export function parseBeisenStatusSsePayload(raw: string): BeisenStatusSsePayload | null {
  try {
    const parsed = JSON.parse(raw || '{}') as Partial<BeisenStatusSsePayload> | null
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    const pw = parsed.personalWeb as Partial<BeisenPersonalWebStatus> | undefined
    if (!pw || typeof pw !== 'object' || Array.isArray(pw)) return null
    if (
      pw.state !== 'online' &&
      pw.state !== 'expired' &&
      pw.state !== 'logged_out' &&
      pw.state !== 'quark_drift'
    ) {
      return null
    }
    const validOpenApiHealth: BeisenOpenApiHealthState | undefined =
      parsed.openApiHealth === 'unknown' ||
      parsed.openApiHealth === 'healthy' ||
      parsed.openApiHealth === 'auth_failed' ||
      parsed.openApiHealth === 'ip_blocked' ||
      parsed.openApiHealth === 'error'
        ? parsed.openApiHealth
        : undefined
    const validTransportMode: BeisenOpenApiMode | undefined =
      parsed.transportMode === 'proxy' || parsed.transportMode === 'direct'
        ? parsed.transportMode
        : undefined
    const rawDetail = parsed.openApiHealthDetail as Partial<BeisenOpenApiHealthDetail> | undefined
    const validDetailStates = new Set<string>([
      'unknown',
      'healthy',
      'auth_failed',
      'ip_blocked',
      'error',
      'auth_required',
      'permission_denied',
      'connector_disabled',
      'upstream_401',
      'upstream_403_ip_or_perm',
      'unreachable'
    ])
    const validOpenApiHealthDetail: BeisenOpenApiHealthDetail | undefined =
      rawDetail &&
      typeof rawDetail === 'object' &&
      !Array.isArray(rawDetail) &&
      typeof rawDetail.state === 'string' &&
      validDetailStates.has(rawDetail.state)
        ? {
            state: rawDetail.state as BeisenOpenApiProxyHealthState | BeisenOpenApiHealthState,
            ...(rawDetail.code !== undefined
              ? {
                  code:
                    typeof rawDetail.code === 'string' && rawDetail.code.trim()
                      ? rawDetail.code.trim()
                      : null
                }
              : {}),
            ...(rawDetail.message !== undefined
              ? {
                  message:
                    typeof rawDetail.message === 'string' && rawDetail.message.trim()
                      ? rawDetail.message.trim()
                      : null
                }
              : {}),
            ...(rawDetail.checkedAt !== undefined
              ? {
                  checkedAt:
                    typeof rawDetail.checkedAt === 'string' && rawDetail.checkedAt.trim()
                      ? rawDetail.checkedAt.trim()
                      : null
                }
              : {}),
            ...(typeof rawDetail.verified === 'boolean' ? { verified: rawDetail.verified } : {})
          }
        : undefined
    return {
      personalWeb: {
        state: pw.state,
        verified: Boolean(pw.verified),
        busy: Boolean(pw.busy),
        tenantId: typeof pw.tenantId === 'number' ? pw.tenantId : null,
        operatorUserId: typeof pw.operatorUserId === 'number' ? pw.operatorUserId : null,
        operatorName: typeof pw.operatorName === 'string' && pw.operatorName.trim() ? pw.operatorName.trim() : null,
        cookieCount: typeof pw.cookieCount === 'number' && Number.isFinite(pw.cookieCount) ? pw.cookieCount : 0,
        lastSyncedAt: typeof pw.lastSyncedAt === 'string' ? pw.lastSyncedAt : null,
        lastVerifiedAt: typeof pw.lastVerifiedAt === 'string' ? pw.lastVerifiedAt : null,
        errorCode: typeof pw.errorCode === 'string' ? pw.errorCode : null,
        remediation: typeof pw.remediation === 'string' ? pw.remediation : null
      },
      openApiConfigured: Boolean(parsed.openApiConfigured),
      ...(validTransportMode !== undefined ? { transportMode: validTransportMode } : {}),
      ...(validOpenApiHealth !== undefined ? { openApiHealth: validOpenApiHealth } : {}),
      ...(validOpenApiHealthDetail !== undefined
        ? { openApiHealthDetail: validOpenApiHealthDetail }
        : {}),
      ...(parsed.proxyUserName !== undefined
        ? {
            proxyUserName:
              typeof parsed.proxyUserName === 'string' && parsed.proxyUserName.trim()
                ? parsed.proxyUserName.trim()
                : null
          }
        : {}),
      ...(parsed.openApiLastErrorCode !== undefined
        ? {
            openApiLastErrorCode:
              typeof parsed.openApiLastErrorCode === 'string' && parsed.openApiLastErrorCode.trim()
                ? parsed.openApiLastErrorCode.trim()
                : null
          }
        : {}),
      ...(parsed.openApiLastErrorSummary !== undefined
        ? {
            openApiLastErrorSummary:
              typeof parsed.openApiLastErrorSummary === 'string' && parsed.openApiLastErrorSummary.trim()
                ? parsed.openApiLastErrorSummary.trim()
                : null
          }
        : {}),
      ...(parsed.openApiLastCheckedAt !== undefined
        ? {
            openApiLastCheckedAt:
              typeof parsed.openApiLastCheckedAt === 'string' && parsed.openApiLastCheckedAt.trim()
                ? parsed.openApiLastCheckedAt.trim()
                : null
          }
        : {}),
      updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : new Date().toISOString()
    }
  } catch {
    return null
  }
}

export function parseBeisenPhoneCounts(raw: unknown): BeisenPhoneCounts | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const r = raw as Record<string, unknown>
  const num = (k: string) => (typeof r[k] === 'number' && Number.isFinite(r[k]) ? (r[k] as number) : 0)
  return {
    all: num('all'),
    calling: num('calling'),
    connected: num('connected'),
    unreached: num('unreached'),
    unknown: num('unknown')
  }
}

export function parseBeisenPhoneSnapshotSsePayload(
  raw: string
): BeisenPhoneSnapshotSsePayload | null {
  try {
    const parsed = JSON.parse(raw || '{}') as Partial<BeisenPhoneSnapshotSsePayload> | null
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    const counts = parseBeisenPhoneCounts(parsed.counts)
    if (!counts) return null
    return {
      counts,
      activePollingCount:
        typeof parsed.activePollingCount === 'number' && Number.isFinite(parsed.activePollingCount)
          ? parsed.activePollingCount
          : 0,
      withinCallingWindow: Boolean(parsed.withinCallingWindow),
      updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : new Date().toISOString()
    }
  } catch {
    return null
  }
}

export function parseBeisenPhoneUpdateSsePayload(
  raw: string
): BeisenPhoneUpdateSsePayload | null {
  try {
    const parsed = JSON.parse(raw || '{}') as Partial<BeisenPhoneUpdateSsePayload> | null
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    const counts = parseBeisenPhoneCounts(parsed.counts)
    if (!counts || !parsed.call || typeof parsed.call !== 'object') return null
    const reason: BeisenPhoneUpdateSsePayload['reason'] =
      parsed.reason === 'initiated' ||
      parsed.reason === 'poll_tick' ||
      parsed.reason === 'readback_completed' ||
      parsed.reason === 'poll_timeout' ||
      parsed.reason === 'manual_readback'
        ? parsed.reason
        : 'poll_tick'
    return {
      reason,
      call: parsed.call as BeisenPhoneCallListItem,
      counts,
      activePollingCount:
        typeof parsed.activePollingCount === 'number' && Number.isFinite(parsed.activePollingCount)
          ? parsed.activePollingCount
          : 0,
      updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : new Date().toISOString()
    }
  } catch {
    return null
  }
}

export const DEFAULT_API_FETCH_TIMEOUT_MS = 25_000
export const LONG_API_FETCH_TIMEOUT_MS = 120_000
export const LIVE_JOBS_SYNC_FETCH_TIMEOUT_MS = 180_000

async function fetchJsonEnvelope<T>(
  fetchImpl: typeof globalThis.fetch,
  url: string,
  init?: RequestInit,
  options?: { timeoutMs?: number; timeoutMessage?: string; timeoutCode?: string }
): Promise<T> {
  const timeoutMs =
    options?.timeoutMs !== undefined ? options.timeoutMs : DEFAULT_API_FETCH_TIMEOUT_MS
  let timeoutId: ReturnType<typeof setTimeout> | null = null
  let timedOut = false
  let controller: AbortController | null = null
  let externalSignal: AbortSignal | null | undefined = init?.signal
  let onExternalAbort: (() => void) | null = null
  let effectiveSignal: AbortSignal | undefined = init?.signal ?? undefined

  if (typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0) {
    controller = new AbortController()
    if (externalSignal) {
      if (externalSignal.aborted) {
        controller.abort(externalSignal.reason)
      } else {
        onExternalAbort = () => controller?.abort(externalSignal?.reason)
        externalSignal.addEventListener('abort', onExternalAbort, { once: true })
      }
    }
    timeoutId = setTimeout(() => {
      timedOut = true
      controller?.abort()
    }, timeoutMs)
    effectiveSignal = controller.signal
  }

  let res: Response
  let payload: {
    ok?: boolean
    data?: T
    error?: {
      code?: string
      message?: string
      exitCode?: number
      remediation?: string | null
      details?: Record<string, unknown>
    }
  }
  try {
    res = await fetchImpl(url, {
      ...init,
      ...(effectiveSignal ? { signal: effectiveSignal } : {}),
      headers: {
        Accept: 'application/json',
        ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
        ...(init?.headers ?? {})
      }
    })
    payload = (await res.json()) as typeof payload
  } catch (err) {
    if (timedOut) {
      const timeoutErr = new Error(
        options?.timeoutMessage ||
          '请求本地招聘服务超时（可能正在处理耗时任务或服务无响应），请点击重试。'
      ) as Error & { code?: string }
      timeoutErr.code = options?.timeoutCode || 'REQUEST_TIMEOUT'
      throw timeoutErr
    }
    throw err
  } finally {
    if (timeoutId !== null) clearTimeout(timeoutId)
    if (externalSignal && onExternalAbort) {
      externalSignal.removeEventListener('abort', onExternalAbort)
    }
    externalSignal = null
  }
  if (!res.ok || payload.ok === false) {
    const err = new Error(payload.error?.message || `HTTP ${res.status}`) as Error & {
      code?: string
      status?: number
      exitCode?: number
      remediation?: string | null
      details?: Record<string, unknown>
    }
    err.code = payload.error?.code || 'HTTP_ERROR'
    err.status = res.status
    err.exitCode = payload.error?.exitCode
    err.remediation = payload.error?.remediation ?? null
    err.details = payload.error?.details
    throw err
  }
  return payload.data as T
}

export function createFetchRecruitingApiClient(
  baseUrl = '',
  fetchImpl: typeof globalThis.fetch = globalThis.fetch.bind(globalThis),
  options: { liveSyncTimeoutMs?: number; defaultTimeoutMs?: number } = {}
): RecruitingApiClient {
  const prefix = baseUrl.replace(/\/+$/, '')
  const liveSyncTimeoutMs = options.liveSyncTimeoutMs ?? LIVE_JOBS_SYNC_FETCH_TIMEOUT_MS
  const defaultTimeoutMs = options.defaultTimeoutMs ?? DEFAULT_API_FETCH_TIMEOUT_MS
  const longTimeoutMs = Math.max(defaultTimeoutMs, LONG_API_FETCH_TIMEOUT_MS)
  const callApi = <T>(
    url: string,
    init?: RequestInit,
    reqOptions?: { timeoutMs?: number; timeoutMessage?: string; timeoutCode?: string }
  ) =>
    fetchJsonEnvelope<T>(fetchImpl, url, init, {
      timeoutMs: defaultTimeoutMs,
      ...reqOptions
    })

  return {
    getHealth: () => callApi<DiagnosticReport>(`${prefix}/api/recruiting/health`),
    getChannels: () => callApi<RecruitingChannelsResponse>(`${prefix}/api/recruiting/channels`),
    listChannelAccounts: () =>
      callApi<ChannelAccountsListResponse>(`${prefix}/api/recruiting/channels/accounts`),
    createChannelAccount: async (platform, payload = {}) => {
      const res = await fetchImpl(
        `${prefix}/api/recruiting/channels/${encodeURIComponent(platform)}/accounts`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify(payload)
        }
      )
      const json = (await res.json().catch(() => ({}))) as {
        ok?: boolean
        data?: ChannelAccountSlotStatusView
        slot?: ChannelAccountSlotStatusView
        botProvision?: {
          attempted: boolean
          ok: boolean
          action?: 'created' | 'restored' | 'existing'
          bot?: AccountSlotBotSummary | null
          errorCode?: string
          errorMessage?: string
        }
        error?: { message?: string }
      }
      if (!res.ok || json.ok === false) {
        throw new Error(json.error?.message || `HTTP ${res.status}`)
      }
      const view = (json.data ?? json.slot) as ChannelAccountSlotStatusView
      return json.botProvision ? { ...view, botProvision: json.botProvision } : view
    },
    updateChannelAccount: (platform, accountId, payload) =>
      fetchJsonEnvelope<ChannelAccountSlotStatusView>(
        fetchImpl,
        `${prefix}/api/recruiting/channels/${encodeURIComponent(platform)}/accounts/${encodeURIComponent(accountId)}`,
        {
          method: 'PATCH',
          body: JSON.stringify(payload)
        }
      ),
    deleteChannelAccount: (platform, accountId, options) => {
      const qs = options?.botAction ? `?botAction=${encodeURIComponent(options.botAction)}` : ''
      return fetchJsonEnvelope<{
        removed: ResolvedChannelAccountSlot
        partition: string
        remainingCount: number
        botCleanup?: { action: 'park' | 'delete' | 'none'; handle?: string; botId?: string }
      }>(
        fetchImpl,
        `${prefix}/api/recruiting/channels/${encodeURIComponent(platform)}/accounts/${encodeURIComponent(accountId)}${qs}`,
        {
          method: 'DELETE'
        }
      )
    },
    provisionChannelAccountBot: (platform, accountId, options = {}) =>
      fetchJsonEnvelope<{
        action: 'created' | 'restored' | 'existing'
        bot: AccountSlotBotSummary
        liveRefreshed?: boolean
        slot?: ChannelAccountSlotStatusView
      }>(
        fetchImpl,
        `${prefix}/api/recruiting/channels/${encodeURIComponent(platform)}/accounts/${encodeURIComponent(accountId)}/bot`,
        {
          method: 'POST',
          body: JSON.stringify(options)
        }
      ),
    provisionAllChannelAccountBots: (platform) =>
      fetchJsonEnvelope<{
        ok: boolean
        platform: PlatformId
        created: Array<{ slotKey: ChannelSlotKey; bot: AccountSlotBotSummary }>
        restored: Array<{ slotKey: ChannelSlotKey; bot: AccountSlotBotSummary }>
        existing: Array<{ slotKey: ChannelSlotKey; bot: AccountSlotBotSummary }>
        failed: Array<{
          platform: PlatformId
          accountId: string
          slotKey: ChannelSlotKey
          errorCode: string
          errorMessage: string
        }>
        slots: ChannelAccountSlotStatusView[]
      }>(
        fetchImpl,
        `${prefix}/api/recruiting/channels/${encodeURIComponent(platform)}/accounts/provision-bots`,
        {
          method: 'POST',
          body: JSON.stringify({})
        }
      ),
    syncChannelSnapshot: (platform, snapshot, accountId, options) => {
      const qs = new URLSearchParams()
      if (accountId && accountId !== 'default') qs.set('accountId', accountId)
      if (options?.mode === 'auto') qs.set('source', 'auto')
      const querySuffix = qs.toString() ? `?${qs.toString()}` : ''
      return fetchJsonEnvelope<ChannelSessionStatus>(
        fetchImpl,
        `${prefix}/api/recruiting/channels/${encodeURIComponent(platform)}/sync-snapshot${querySuffix}`,
        {
          method: 'POST',
          body: JSON.stringify(
            accountId && accountId !== 'default' ? { ...snapshot, accountId } : snapshot
          )
        }
      )
    },
    switchChannelMode: (platform, mode, reason, accountId) =>
      fetchJsonEnvelope<ChannelSessionStatus>(
        fetchImpl,
        `${prefix}/api/recruiting/channels/${encodeURIComponent(platform)}/mode`,
        {
          method: 'POST',
          body: JSON.stringify({
            mode,
            ...(reason ? { reason } : {}),
            ...(accountId && accountId !== 'default' ? { accountId } : {})
          })
        }
      ),
    clearChannelStop: (platform, options = {}) =>
      fetchJsonEnvelope<{
        status: ChannelSessionStatus
        archived: boolean
        archivedPath: string | null
        postClearCooldownUntil?: string | null
      }>(
        fetchImpl,
        `${prefix}/api/recruiting/channels/${encodeURIComponent(platform)}/clear-stop`,
        {
          method: 'POST',
          body: JSON.stringify({ confirmVerified: true, ...options })
        }
      ),
    disconnectChannelWebview: (platform, accountId) =>
      fetchJsonEnvelope<{
        partition: string
        disconnected: boolean
        mode?: 'injected' | 'electron_session' | 'noop'
      }>(
        fetchImpl,
        `${prefix}/api/recruiting/channels/${encodeURIComponent(platform)}/disconnect-webview`,
        {
          method: 'POST',
          body: JSON.stringify(accountId && accountId !== 'default' ? { accountId } : {})
        }
      ),
    recordChannelWebviewActivity: (platform, accountId) =>
      fetchJsonEnvelope<{
        platform: PlatformId
        accountId: string
        lastWebviewActivityAt: number | null
      }>(
        fetchImpl,
        `${prefix}/api/recruiting/channels/${encodeURIComponent(platform)}/webview-activity`,
        {
          method: 'POST',
          body: JSON.stringify(accountId && accountId !== 'default' ? { accountId } : {})
        }
      ),
    reconcileStaleLock: (platform, options = {}) =>
      fetchJsonEnvelope<ChannelReconcileStaleLockResult>(
        fetchImpl,
        `${prefix}/api/recruiting/channels/${encodeURIComponent(platform)}/reconcile-stale-lock`,
        {
          method: 'POST',
          body: JSON.stringify(options)
        }
      ),
    acknowledgeChannelCollision: (platform, options = {}) =>
      fetchJsonEnvelope<{
        acknowledged: boolean
        collisionAcknowledgedAt: string
        platform: PlatformId
        accountId: string
        slotKey: ChannelSlotKey
        diagnosticsPath: string
        status: ChannelSessionStatus
      }>(
        fetchImpl,
        `${prefix}/api/recruiting/channels/${encodeURIComponent(platform)}/acknowledge-collision`,
        {
          method: 'POST',
          body: JSON.stringify(options)
        }
      ),
    reverifyBossCoexistence: (options = {}) =>
      fetchJsonEnvelope<{
        ok: boolean
        slotKey?: ChannelSlotKey
        archivedPath?: string | null
        reason?: string
        detail?: string
      }>(fetchImpl, `${prefix}/api/recruiting/channels/boss/reverify-coexistence`, {
        method: 'POST',
        body: JSON.stringify(options)
      }),
    getChannelEventsUrl: () => `${prefix}/api/recruiting/channels/events`,
    getZhiyuAuth: (verifyRemote = false) =>
      fetchJsonEnvelope<ZhiyuAuthStatus>(
        fetchImpl,
        `${prefix}/api/recruiting/zhiyu/auth${verifyRemote ? '?verify=1' : ''}`
      ),
    startZhiyuDeviceAuth: (deviceName) =>
      fetchJsonEnvelope<ZhiyuDeviceAuthStartResult>(
        fetchImpl,
        `${prefix}/api/recruiting/zhiyu/auth/start`,
        {
          method: 'POST',
          body: JSON.stringify(deviceName ? { deviceName } : {})
        }
      ),
    pollZhiyuDeviceAuth: (deviceCode) =>
      fetchJsonEnvelope<ZhiyuDeviceAuthPollResult>(
        fetchImpl,
        `${prefix}/api/recruiting/zhiyu/auth/poll`,
        {
          method: 'POST',
          body: JSON.stringify({ deviceCode })
        }
      ),
    logoutZhiyu: () =>
      fetchJsonEnvelope<{ revoked: boolean }>(
        fetchImpl,
        `${prefix}/api/recruiting/zhiyu/auth/logout`,
        { method: 'POST', body: '{}' }
      ),
    searchZhiyuReviewers: async (query, page = 1) => {
      const data = await fetchJsonEnvelope<{ reviewers: ZhiyuReviewer[] }>(
        fetchImpl,
        `${prefix}/api/recruiting/zhiyu/reviewers?q=${encodeURIComponent(query)}&page=${page}`
      )
      return data.reviewers
    },
    listRounds: async () => {
      const data = await callApi<{ rounds: RoundSummary[] }>(`${prefix}/api/recruiting/rounds`)
      return data.rounds
    },
    listBatches: () => callApi<CaptureBatchListResponse>(`${prefix}/api/recruiting/batches`),
    getRound: (roundId) =>
      callApi<ReviewRoundFile>(`${prefix}/api/recruiting/rounds/${encodeURIComponent(roundId)}`),
    updateCandidate: (roundId, uid, patch) =>
      fetchJsonEnvelope<ReviewRoundFile>(
        fetchImpl,
        `${prefix}/api/recruiting/rounds/${encodeURIComponent(roundId)}/candidates/${encodeURIComponent(uid)}`,
        {
          method: 'PATCH',
          body: JSON.stringify(patch)
        }
      ),
    calibrateTalentCandidate: (uid, patch) =>
      fetchJsonEnvelope<TalentPoolIndexEntry>(
        fetchImpl,
        `${prefix}/api/recruiting/talent-pool/${encodeURIComponent(uid)}/calibration`,
        {
          method: 'PATCH',
          body: JSON.stringify(patch)
        }
      ),
    pushZhiyuBatch: (params) =>
      callApi<PushBatchResponse>(
        `${prefix}/api/recruiting/zhiyu/push`,
        {
          method: 'POST',
          body: JSON.stringify(params)
        },
        { timeoutMs: longTimeoutMs }
      ),
    reconcileZhiyuTransaction: (requestId) =>
      callApi<ReconcileResponse>(`${prefix}/api/recruiting/zhiyu/reconcile`, {
        method: 'POST',
        body: JSON.stringify({ requestId })
      }),
    syncZhiyuResults: (payload = {}) =>
      callApi<ZhiyuSyncResultsResponse>(
        `${prefix}/api/recruiting/zhiyu/sync-results`,
        {
          method: 'POST',
          body: JSON.stringify(payload)
        },
        { timeoutMs: longTimeoutMs }
      ),
    getZhiyuResultsSummary: (params = {}) => {
      const qs = new URLSearchParams()
      if (params.jobTitle && params.jobTitle.trim()) qs.set('jobTitle', params.jobTitle.trim())
      if (params.platform) qs.set('platform', params.platform)
      if (params.accountId && params.accountId.trim()) qs.set('accountId', params.accountId.trim())
      const suffix = qs.toString() ? `?${qs.toString()}` : ''
      return fetchJsonEnvelope<ZhiyuResultsSummaryResponse>(
        fetchImpl,
        `${prefix}/api/recruiting/zhiyu/results-summary${suffix}`
      )
    },
    listTalentPool: (params = {}) => {
      const qs = new URLSearchParams()
      if (params.q && params.q.trim()) qs.set('q', params.q.trim())
      if (params.decision && params.decision !== 'all') qs.set('decision', params.decision)
      if (params.platform && params.platform !== 'all') qs.set('platform', params.platform)
      if (params.accountId && params.accountId.trim()) qs.set('accountId', params.accountId.trim())
      if (params.jobTitle && params.jobTitle !== 'all') qs.set('jobTitle', params.jobTitle)
      if (params.onlyWithOriginalResume) qs.set('onlyWithOriginalResume', '1')
      if (params.onlyWithAttachment) qs.set('onlyWithAttachment', '1')
      if (params.zhiyuStatus && params.zhiyuStatus !== 'all') {
        qs.set('zhiyuStatus', params.zhiyuStatus)
      }
      if (params.sync) qs.set('sync', '1')
      const suffix = qs.toString() ? `?${qs.toString()}` : ''
      return callApi<TalentPoolListResponse>(`${prefix}/api/recruiting/talent-pool${suffix}`, undefined, {
        timeoutMs: params.sync ? longTimeoutMs : defaultTimeoutMs
      })
    },
    syncTalentPool: () =>
      callApi<TalentPoolSyncResult>(
        `${prefix}/api/recruiting/talent-pool/sync`,
        {
          method: 'POST',
          body: '{}'
        },
        { timeoutMs: longTimeoutMs }
      ),
    getTalentPoolCandidate: (uid, options) => {
      const qs = new URLSearchParams()
      if (options?.platform) qs.set('platform', options.platform)
      if (options?.accountId && options.accountId.trim()) {
        qs.set('accountId', options.accountId.trim())
      }
      const suffix = qs.toString() ? `?${qs.toString()}` : ''
      return callApi<TalentPoolCandidateDetail>(
        `${prefix}/api/recruiting/talent-pool/${encodeURIComponent(uid)}${suffix}`
      )
    },
    getTalentPoolAttachmentUrl: (uid, options) => {
      const qs = new URLSearchParams()
      if (options?.platform) qs.set('platform', options.platform)
      if (options?.accountId && options.accountId.trim()) {
        qs.set('accountId', options.accountId.trim())
      }
      const suffix = qs.toString() ? `?${qs.toString()}` : ''
      return `${prefix}/api/recruiting/talent-pool/${encodeURIComponent(uid)}/attachment${suffix}`
    },
    getTalentPoolOnlineExportUrl: (uid, options) => {
      const qs = new URLSearchParams()
      if (options?.platform) qs.set('platform', options.platform)
      if (options?.accountId && options.accountId.trim()) {
        qs.set('accountId', options.accountId.trim())
      }
      const suffix = qs.toString() ? `?${qs.toString()}` : ''
      return `${prefix}/api/recruiting/talent-pool/${encodeURIComponent(uid)}/online-export${suffix}`
    },
    exportTalentPoolOnlineResume: (uid, options = {}) =>
      callApi<{
        uid: string
        onlineResumeExport: TalentPoolOnlineResumeExport
        onlineExportContactUrls?: string[]
      }>(
        `${prefix}/api/recruiting/talent-pool/${encodeURIComponent(uid)}/export-online-resume`,
        {
          method: 'POST',
          body: JSON.stringify(options.format ? { format: options.format } : {})
        },
        { timeoutMs: longTimeoutMs }
      ),
    listJobPrompts: (params = {}) => {
      const qs = new URLSearchParams()
      if (params.platform) qs.set('platform', params.platform)
      if (params.accountId && params.accountId.trim()) qs.set('accountId', params.accountId.trim())
      if (params.jobId && params.jobId.trim()) qs.set('jobId', params.jobId.trim())
      if (params.jobTitle && params.jobTitle.trim()) qs.set('jobTitle', params.jobTitle.trim())
      if (params.syncLive) qs.set('syncLive', '1')
      const suffix = qs.toString() ? `?${qs.toString()}` : ''
      return callApi<JobPromptListResponse>(
        `${prefix}/api/recruiting/job-prompts${suffix}`,
        undefined,
        params.syncLive
          ? {
              timeoutMs: liveSyncTimeoutMs,
              timeoutCode: 'LIVE_SYNC_TIMEOUT',
              timeoutMessage: '同步在招职位请求超时，已自动刷新本地已同步的岗位列表。'
            }
          : undefined
      )
    },
    syncJobPromptJobs: (platform = 'all', accountId) =>
      callApi<JobPromptListResponse>(
        `${prefix}/api/recruiting/job-prompts/sync-jobs`,
        {
          method: 'POST',
          body: JSON.stringify({
            platform,
            ...(accountId && accountId.trim() ? { accountId: accountId.trim() } : {})
          })
        },
        {
          timeoutMs: liveSyncTimeoutMs,
          timeoutCode: 'LIVE_SYNC_TIMEOUT',
          timeoutMessage: '同步在招职位请求超时，已自动刷新本地已同步的岗位列表。'
        }
      ),
    bindJobPromptFromHistory: (payload) =>
      fetchJsonEnvelope<BindFromHistoryResult>(
        fetchImpl,
        `${prefix}/api/recruiting/job-prompts/bind-from-history`,
        {
          method: 'POST',
          body: JSON.stringify(payload)
        }
      ),
    saveJobPrompt: (jobKey, payload) =>
      fetchJsonEnvelope<{ item: JobPromptRecord }>(
        fetchImpl,
        `${prefix}/api/recruiting/job-prompts/${encodeURIComponent(jobKey)}`,
        {
          method: 'PUT',
          body: JSON.stringify(payload)
        }
      ),
    deleteJobPrompt: (jobKey) =>
      fetchJsonEnvelope<{ deleted: boolean }>(
        fetchImpl,
        `${prefix}/api/recruiting/job-prompts/${encodeURIComponent(jobKey)}`,
        {
          method: 'DELETE'
        }
      ),
    generateJobPrompt: (payload) =>
      callApi<JobPromptGenerateResponse>(
        `${prefix}/api/recruiting/job-prompts/generate`,
        {
          method: 'POST',
          body: JSON.stringify(payload)
        },
        { timeoutMs: longTimeoutMs }
      ),
    calibrateJobPrompt: (payload) =>
      callApi<JobPromptCalibrateResponse>(
        `${prefix}/api/recruiting/job-prompts/calibrate`,
        {
          method: 'POST',
          body: JSON.stringify(payload)
        },
        { timeoutMs: longTimeoutMs }
      ),
    rollbackJobPrompt: (jobKey, version) =>
      fetchJsonEnvelope<{ item: JobPromptRecord }>(
        fetchImpl,
        `${prefix}/api/recruiting/job-prompts/${encodeURIComponent(jobKey)}/rollback`,
        {
          method: 'POST',
          body: JSON.stringify({ version })
        }
      ),
    getCliStatus: () =>
      fetchJsonEnvelope<CliStatusView>(fetchImpl, `${prefix}/api/recruiting/cli/status`),
    updateCli: (payload = {}) =>
      callApi<CliUpdateResultView>(
        `${prefix}/api/recruiting/cli/update`,
        {
          method: 'POST',
          body: JSON.stringify(payload)
        },
        { timeoutMs: liveSyncTimeoutMs }
      ),
    getPreferences: () =>
      fetchJsonEnvelope<RecruitingPreferencesView>(
        fetchImpl,
        `${prefix}/api/recruiting/preferences`
      ),
    getGuideReadiness: () =>
      fetchJsonEnvelope<RecruitingGuideReadinessResponse>(
        fetchImpl,
        `${prefix}/api/recruiting/guide/readiness`
      ),
    updatePreferences: (patch) =>
      fetchJsonEnvelope<RecruitingPreferencesView>(
        fetchImpl,
        `${prefix}/api/recruiting/preferences`,
        {
          method: 'PATCH',
          body: JSON.stringify(patch)
        }
      ),
    getCommissionStatus: (verify = true, options?: { force?: boolean }) =>
      callApi<CommissionStatusResponse>(
        `${prefix}/api/recruiting/commission/status?verify=${verify ? '1' : '0'}${options?.force ? '&force=1' : ''}`
      ),
    startCommissionAuth: (opts = {}) =>
      fetchJsonEnvelope<CommissionAuthFlowView>(
        fetchImpl,
        `${prefix}/api/recruiting/commission/auth/start`,
        {
          method: 'POST',
          body: JSON.stringify(opts)
        }
      ),
    cancelCommissionAuth: () =>
      fetchJsonEnvelope<{ canceled: boolean }>(
        fetchImpl,
        `${prefix}/api/recruiting/commission/auth/cancel`,
        { method: 'POST', body: JSON.stringify({}) }
      ),
    logoutCommissionPlatform: () =>
      fetchJsonEnvelope<{ cleared: boolean }>(
        fetchImpl,
        `${prefix}/api/recruiting/commission/auth/logout`,
        { method: 'POST', body: JSON.stringify({}) }
      ),
    startHorizonLogin: () =>
      fetchJsonEnvelope<CommissionHorizonLoginFlowView>(
        fetchImpl,
        `${prefix}/api/recruiting/commission/horizon/login`,
        { method: 'POST', body: JSON.stringify({}) }
      ),
    cancelHorizonLogin: () =>
      fetchJsonEnvelope<{ canceled: boolean }>(
        fetchImpl,
        `${prefix}/api/recruiting/commission/horizon/cancel`,
        { method: 'POST', body: JSON.stringify({}) }
      ),
    logoutHorizon: () =>
      fetchJsonEnvelope<{ cleared: boolean }>(
        fetchImpl,
        `${prefix}/api/recruiting/commission/horizon/logout`,
        { method: 'POST', body: JSON.stringify({}) }
      ),
    updateCommissionSkill: () =>
      callApi<CommissionSkillUpdateResult>(
        `${prefix}/api/recruiting/commission/skill/update`,
        { method: 'POST', body: JSON.stringify({}) },
        { timeoutMs: longTimeoutMs }
      ),
    ensureCommissionBot: (opts = {}) =>
      fetchJsonEnvelope<CommissionBotEnsureResult>(
        fetchImpl,
        `${prefix}/api/recruiting/commission/bot/ensure`,
        {
          method: 'POST',
          body: JSON.stringify(opts)
        }
      ),
    openCommissionWorkspace: () =>
      fetchJsonEnvelope<{ opened: boolean; workspaceDir: string }>(
        fetchImpl,
        `${prefix}/api/recruiting/commission/workspace/open`,
        { method: 'POST', body: JSON.stringify({}) }
      ),
    startCommissionNewTopic: () =>
      fetchJsonEnvelope<{
        ok: boolean
        botId: string
        topicId: string | null
        sessionId: string | null
        workspaceDir: string
        restartRequired: boolean
      }>(fetchImpl, `${prefix}/api/recruiting/commission/workspace/new-topic`, {
        method: 'POST',
        body: JSON.stringify({})
      }),
    getMobileRelayStatus: (verify = true) =>
      fetchJsonEnvelope<MobileRelayStatusView>(
        fetchImpl,
        `${prefix}/api/recruiting/mobile-relay/status?verify=${verify ? '1' : '0'}`
      ),
    issueMobileRelayPair: () =>
      fetchJsonEnvelope<MobileRelayPairResponse>(
        fetchImpl,
        `${prefix}/api/recruiting/mobile-relay/pair`,
        {
          method: 'POST',
          body: JSON.stringify({})
        }
      ),
    revokeMobileRelayDevice: (id) =>
      fetchJsonEnvelope<MobileRelayStatusView>(
        fetchImpl,
        `${prefix}/api/recruiting/mobile-relay/revoke`,
        {
          method: 'POST',
          body: JSON.stringify({ id })
        }
      ),
    getBeisenStatus: (verify = false) =>
      fetchJsonEnvelope<BeisenDualStatusResponse>(
        fetchImpl,
        `${prefix}/api/recruiting/beisen/status${verify ? '?verify=1' : ''}`
      ),
    syncBeisenWebSession: (payload) =>
      fetchJsonEnvelope<BeisenWebSyncResponse>(
        fetchImpl,
        `${prefix}/api/recruiting/beisen/web/sync`,
        {
          method: 'POST',
          body: JSON.stringify(payload)
        }
      ),
    verifyBeisenWebSession: () =>
      fetchJsonEnvelope<BeisenWebVerifyResponse>(
        fetchImpl,
        `${prefix}/api/recruiting/beisen/web/verify`,
        {
          method: 'POST',
          body: '{}'
        }
      ),
    getBeisenPhoneStatus: () =>
      fetchJsonEnvelope<BeisenPhoneWorkbenchStatusResponse>(
        fetchImpl,
        `${prefix}/api/recruiting/beisen/phone/status`
      ),
    listBeisenPhoneCalls: (params = {}) => {
      const qs = new URLSearchParams()
      if (params.status && params.status !== 'all') qs.set('status', params.status)
      if (params.q && params.q.trim()) qs.set('q', params.q.trim())
      if (params.sync === false) qs.set('sync', '0')
      if (params.limit !== undefined) qs.set('limit', String(params.limit))
      const suffix = qs.toString() ? `?${qs.toString()}` : ''
      return fetchJsonEnvelope<BeisenPhoneCallsListResponse>(
        fetchImpl,
        `${prefix}/api/recruiting/beisen/phone/calls${suffix}`
      )
    },
    getBeisenPhoneCallDetail: (id) =>
      fetchJsonEnvelope<BeisenPhoneCallDetailResponse>(
        fetchImpl,
        `${prefix}/api/recruiting/beisen/phone/calls/${encodeURIComponent(id)}`
      ),
    readbackBeisenPhoneCall: (id, options = {}) =>
      fetchJsonEnvelope<BeisenPhoneCallReadbackResponse>(
        fetchImpl,
        `${prefix}/api/recruiting/beisen/phone/calls/${encodeURIComponent(id)}/readback`,
        {
          method: 'POST',
          body: JSON.stringify({ allowFetchResult: options.allowFetchResult !== false })
        }
      ),
    searchBeisenPhoneApplicants: (q, limit = 15) => {
      const qs = new URLSearchParams()
      if (q.trim()) qs.set('q', q.trim())
      qs.set('limit', String(limit))
      return fetchJsonEnvelope<BeisenPhoneApplicantsPreflightResponse>(
        fetchImpl,
        `${prefix}/api/recruiting/beisen/phone/preflight/applicants?${qs.toString()}`
      )
    },
    searchBeisenPhoneInterviewers: (q) => {
      const qs = new URLSearchParams({ q: q.trim() })
      return fetchJsonEnvelope<BeisenPhoneInterviewersPreflightResponse>(
        fetchImpl,
        `${prefix}/api/recruiting/beisen/phone/preflight/interviewers?${qs.toString()}`
      )
    },
    listBeisenPhoneSlots: (payload) =>
      fetchJsonEnvelope<BeisenPhoneSlotsPreflightResponse>(
        fetchImpl,
        `${prefix}/api/recruiting/beisen/phone/preflight/slots`,
        {
          method: 'POST',
          body: JSON.stringify(payload)
        }
      ),
    listBeisenPhoneTemplates: (options = {}) => {
      const suffix = options.refresh ? '?refresh=1' : ''
      return fetchJsonEnvelope<BeisenPhoneTemplatesPreflightResponse>(
        fetchImpl,
        `${prefix}/api/recruiting/beisen/phone/preflight/templates${suffix}`
      )
    },
    previewBeisenPhoneCall: (payload) =>
      fetchJsonEnvelope<BeisenPhoneCallActionResponse>(
        fetchImpl,
        `${prefix}/api/recruiting/beisen/phone/calls/preview`,
        {
          method: 'POST',
          body: JSON.stringify(payload)
        }
      ),
    executeBeisenPhoneCall: (payload) =>
      fetchJsonEnvelope<BeisenPhoneCallActionResponse>(
        fetchImpl,
        `${prefix}/api/recruiting/beisen/phone/calls/execute`,
        {
          method: 'POST',
          body: JSON.stringify(payload)
        }
      ),
    continueBeisenPhoneCall: (payload) =>
      fetchJsonEnvelope<BeisenPhoneCallActionResponse>(
        fetchImpl,
        `${prefix}/api/recruiting/beisen/phone/calls/continue`,
        {
          method: 'POST',
          body: JSON.stringify(payload)
        }
      ),
    cancelBeisenPhoneCall: (payload) =>
      fetchJsonEnvelope<BeisenPhoneCallActionResponse>(
        fetchImpl,
        `${prefix}/api/recruiting/beisen/phone/calls/cancel`,
        {
          method: 'POST',
          body: JSON.stringify(payload)
        }
      ),
    reportIncident: (payload = {}) =>
      callApi<IncidentReportResponse>(
        `${prefix}/api/recruiting/incidents/report`,
        {
          method: 'POST',
          body: JSON.stringify(payload)
        },
        { timeoutMs: longTimeoutMs }
      ),
    getActiveBlockers: () =>
      fetchJsonEnvelope<{ items: BlockerAlertItem[] }>(
        fetchImpl,
        `${prefix}/api/recruiting/blockers/active`
      ),
    ackBlockers: (payload = {}) =>
      fetchJsonEnvelope<{ acknowledged: number }>(
        fetchImpl,
        `${prefix}/api/recruiting/blockers/ack`,
        {
          method: 'POST',
          body: JSON.stringify(payload)
        }
      )
  }
}

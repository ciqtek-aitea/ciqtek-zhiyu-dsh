import path from 'node:path'
import type { BeisenOpenApiMode, PreExecuteGuardDecision } from '../shared/types.js'
import { evaluatePreExecuteGuard } from './guard-policy.js'
import {
  createNodeHttpHandler,
  createRecruitingHttpRouter,
  type RecruitingHttpRouter
} from './http-api.js'
import { CaptureBatchStore } from './services/capture-batch-store.js'
import { AutoZhiyuPushService } from './services/auto-zhiyu-push-service.js'
import { CalibrationManageService } from './services/calibration-manage-service.js'
import { LocalLedgerAggregator } from './services/local-ledger-aggregator.js'
import { ZhiyuQueryService } from './services/zhiyu-query-service.js'
import { BeisenWorkflowService } from './services/beisen-service.js'
import {
  BeisenMavensPhoneService,
  type BeisenMavensPhoneServiceOptions
} from './services/beisen-mavens-phone-service.js'
import {
  BeisenPhoneAutoPoller,
  type BeisenPhoneAutoPollerOptions
} from './services/beisen-phone-poller.js'
import {
  BeisenPhonePreflightService,
  type BeisenPhonePreflightServiceOptions
} from './services/beisen-phone-preflight-service.js'
import {
  BotVisibilityReconciler,
  type BotVisibilityReconcilerOptions
} from './services/bot-visibility-reconciler.js'
import {
  AccountBotService,
  type AccountBotServiceOptions
} from './services/account-bot-service.js'
import { DingTalkHmService } from './services/dingtalk-hm-service.js'
import {
  ChannelSessionCoordinator,
  createPlatformProtocolClient
} from './services/channel-coordinator.js'
import { CliRuntimeManager } from './services/cli-runtime-manager.js'
import {
  CommissionRuntimeManager,
  type CommissionRuntimeManagerOptions
} from './services/commission-runtime.js'
import {
  ColdStartTurnWatchdog,
  type ColdStartTurnWatchdogOptions
} from './services/cold-start-turn-guard.js'
import { ConfigStore } from './services/config-store.js'
import { runRecruitingDiagnostics } from './services/diagnostics.js'
import {
  JobPromptGenerator,
  type CustomJobPromptGeneratorFn,
  type DshAgentsServiceLike,
  type DshLlmServiceLike,
  type DshSettingsServiceLike
} from './services/job-prompt-generator.js'
import { IncidentReporter, type IncidentReporterOptions } from './services/incident-reporter.js'
import {
  SpecialistBlockerWatcher,
  type DshSessionControllerLike,
  type SpecialistBlockerWatcherOptions
} from './services/specialist-blocker-watcher.js'
import {
  BlockerAckStore,
  PlatformMuteStore
} from './services/platform-mute-store.js'
import { JobPromptStore } from './services/job-prompt-store.js'
import { LiveJobDescriptionService } from './services/live-job-description-service.js'
import { MobileRelayService } from './services/mobile-relay-service.js'
import {
  NodeCliRunner,
  defaultPlatformSessionPath,
  parseLastJsonObject,
  type CommandExecutor
} from './services/node-cli-runner.js'
import { RecruitingMobileBridge } from './services/recruiting-mobile-bridge.js'
import type { RoleToolApplicationDiagnostic } from './services/role-tool-profile.js'
import {
  RoundHygieneSupervisor,
  type RoundHygieneSupervisorOptions
} from './services/round-hygiene-supervisor.js'
import {
  ScheduleRetrySupervisor,
  type ScheduleRetrySupervisorDeps
} from './services/schedule-retry-supervisor.js'
import {
  RoundProgressTracker,
  type RoundProgressTrackerOptions
} from './services/round-progress-tracker.js'
import { JobRotationStore } from './services/job-rotation-store.js'
import {
  InboxReconcileStore,
  type InboxReconcileStoreOptions
} from './services/inbox-reconcile-store.js'
import { SecretStore, type SecretStoreOptions } from './services/secret-store.js'
import { TalentPoolStore } from './services/talent-pool-store.js'
import { ZhiyuClient } from './services/zhiyu-client.js'
import { ZhiyuFeedbackSyncService } from './services/zhiyu-feedback-sync-service.js'
import { ZhiyuPushService } from './services/zhiyu-push-service.js'
import { createRecruitingToolRegistry, type RecruitingToolRegistry } from './tools.js'

export * from './grounding.js'
export * from './guard-policy.js'
export * from './tools.js'
export * from './http-api.js'
export * from './dsh-plugin.js'
export * from './services/secret-store.js'
export * from './services/safe-temp-dir.js'
export * from './services/config-store.js'
export * from './services/job-prompt-store.js'
export * from './services/job-prompt-generator.js'
export * from './services/zhiyu-feedback-sync-service.js'
export * from './services/talent-pool-store.js'
export * from './services/capture-batch-store.js'
export * from './services/shell-resume-ingestor.js'
export * from './services/zhilian-city-codes.js'
export * from './services/zhilian-export-quota.js'
export * from './services/liepin-cookie-bridge.js'
export * from './services/node-cli-runner.js'
export * from './services/cli-runtime-manager.js'
export * from './services/commission-isolation.js'
export * from './services/commission-runtime.js'
export * from './services/beisen-service.js'
export * from './services/dingtalk-hm-service.js'
export * from './services/json-tool-arg.js'
export * from './services/beisen-mavens-phone-service.js'
export * from './services/beisen-phone-preflight-service.js'
export * from './services/beisen-phone-poller.js'
export * from './services/bot-visibility-reconciler.js'
export * from './services/beisen-offer-protocol-service.js'
export * from './services/mobile-relay-service.js'
export * from './services/incident-reporter.js'
export * from './services/specialist-blocker-watcher.js'
export * from './services/recruiting-mobile-bridge.js'
export * from './services/qr-svg.js'
export * from './services/account-resolver.js'
export * from './services/channel-coordinator.js'
export * from './services/zhiyu-client.js'
export * from './services/zhiyu-push-service.js'
export * from './services/diagnostics.js'
export {
  DEFAULT_ZHILIAN_401_COLLISION_THRESHOLD_24H,
  MULTI_ACCOUNT_STATE_DIR_COLLISION_CODE,
  MULTI_DEVICE_COLLISION_SUSPECTED_CODE,
  PLATFORM_STATE_AUXILIARY_FILENAMES,
  ZHILIAN_COMMUNICATION_SCENES,
  ZHILIAN_ERROR_CIRCUIT_OPEN_CODE,
  ZHILIAN_FREE_GREET_FALSE_ALARM_CODE,
  ZHILIAN_FREE_GREET_FALSE_ALARM_CODES,
  ZHILIAN_FREE_GREET_FALSE_ALARM_SOURCE,
  ZHILIAN_SEARCH_CARD_FALSE_ALARM_CODE,
  autoHealZhilianFreeGreetFalseAlarmStop,
  backupDeadLockArtifacts,
  inspectLocalRequestAuditProof,
  inspectSlotRiskHold,
  inspectZhilianHealthSignals,
  settleDeadWriteLockOfflineOnDisk,
  type AutoHealZhilianFreeGreetStopResult,
  type SlotRiskHoldInspectionResult,
  type ZhilianErrorCircuitSignal,
  type ZhilianHealthSignals,
  type ZhilianMultiAccountCollisionSignal,
  type ZhilianMultiDeviceCollisionSignal
} from './services/lock-inspector.js'
export * from './services/compact-card-projector.js'
export * from './services/inbox-reconcile-store.js'
export * from './services/inbox-reconciler.js'
export * from './services/round-progress-tracker.js'
export * from './services/candidate-hard-redline.js'
export * from './services/calibration-truth-gate.js'
export * from './services/zp-gate-visibility.js'
export * from './services/channel-job-id-guard.js'
export * from './services/inbox-stale-settler.js'
export * from './services/search-slice-planner.js'
export * from './services/inbox-job-attributor.js'
export * from './services/attachment-summary-sanitizer.js'
export * from './services/schedule-retry-supervisor.js'
export * from './services/job-rotation-store.js'
export * from './services/round-hygiene-supervisor.js'
export * from './services/local-ledger-aggregator.js'
export * from './services/calibration-manage-service.js'
export * from './services/zhiyu-query-service.js'
export * from './services/boss-coexistence-receipt.js'
export * from './services/cold-start-turn-guard.js'
export * from './services/process-contention-guard.js'
export * from './services/role-tool-profile.js'
export * from './services/platform-mute-store.js'
export * from './services/memory-hygiene-guard.js'
export * from './services/auto-relogin-guard.js'
export * from './services/inbox-attachment-auto-drainer.js'
export * from './services/prompt-budget-composer.js'

export interface CreateRecruitingHostPluginOptions {
  hrWorkspace?: string
  recruitingSkillsPath?: string
  liepinSessionPath?: string
  platformSessionPaths?: Partial<Record<'liepin' | 'boss' | 'zhilian' | '51job', string>>
  /** Optional override for ~/.local/state (used in tests/evals to isolate platform & slot state roots). */
  platformStateRoot?: string
  /** Optional injectable PID liveness checker (used in deterministic lock-recovery tests/evals). */
  isPidAlive?: (pid: number) => boolean
  zhiyuOrigin?: string
  nodeBinaryPath?: string
  minReadIntervalMs?: number
  forbiddenRoots?: readonly string[]
  secretStore?: SecretStore
  secretStoreOptions?: SecretStoreOptions
  fetchImpl?: typeof globalThis.fetch
  skip51jobTokenExchange?: boolean
  cliExecutor?: CommandExecutor
  /** Optional override for post-action autoMarkRead (defaults to true for real CLI, false for injected cliExecutor). */
  autoMarkRead?: boolean
  getLlm?: () => DshLlmServiceLike | null | undefined
  getSettings?: () => DshSettingsServiceLike | null | undefined
  getAgents?: () => DshAgentsServiceLike | null | undefined
  getSessionController?: () => DshSessionControllerLike | null | undefined
  jobPromptCustomGenerator?: CustomJobPromptGeneratorFn
  jobPromptGenerateTimeoutMs?: number
  commissionOptions?: CommissionRuntimeManagerOptions
  /** Skip starting the loopback mobile calibration bridge in Cordis `apply()` (default false). */
  skipMobileBridge?: boolean
  /** Custom directory for `recruiting-mobile.json` and `mobile-calibration-audit.jsonl` (defaults to `<hrWorkspace>/.workbench`). */
  mobileBridgeWorkbenchDir?: string
  /** Optional overrides for `IncidentReporter` (e.g. custom fetch/tickets path in tests). */
  incidentReporterOptions?: Partial<Omit<IncidentReporterOptions, 'configStore'>>
  /** Optional overrides for `SpecialistBlockerWatcher` (e.g. custom botsCacheDir/deliver callback in tests). */
  blockerWatcherOptions?: Partial<Omit<SpecialistBlockerWatcherOptions, 'configStore'>>
  /** Optional overrides for `BotVisibilityReconciler` (e.g. custom botsJsonPath in tests). */
  botVisibilityOptions?: Partial<Omit<BotVisibilityReconcilerOptions, 'configStore'>>
  /** Optional overrides for `AccountBotService` (e.g. custom botsJsonPath/bindingsPath/fetchImpl in tests). */
  accountBotOptions?: Partial<
    Omit<AccountBotServiceOptions, 'configStore' | 'coordinator' | 'domainResolver'>
  >
  /** Optional overrides for `RoundProgressTracker`. */
  roundProgressOptions?: Partial<Omit<RoundProgressTrackerOptions, 'workbenchDir'>>
  /** Optional overrides for `InboxReconcileStore` (e.g. custom clock/limits in tests). */
  inboxReconcileOptions?: Partial<Omit<InboxReconcileStoreOptions, 'workbenchDir'>>
  /** Soft-block scheduled/automated sourcing turns until `recruit_channel_inbox` ran in current round (default true). */
  enforceInboxFirstOnScheduledTurns?: boolean
  /** Step 1: Enforce Calibration Studio truth gate before active sourcing/greet (defaults to true in production / real CLI). */
  enforceCalibrationTruthGate?: boolean
  /** Optional overrides for `ScheduleRetrySupervisor` (Step 5 pure-network 0-step delayed retry). */
  scheduleRetryOptions?: Partial<
    Pick<
      ScheduleRetrySupervisorDeps,
      'now' | 'delayMs' | 'nextRunSuppressWindowMs' | 'computeJitterMs' | 'setTimer' | 'clearTimer'
    >
  >
  /** Optional injectable soft timeout in ms for Zhilian online PDF export (default 45_000). */
  onlineExportSoftTimeoutMs?: number
  /** Optional overrides for `RoundHygieneSupervisor` (e.g. custom botsCacheDir/fetchImpl in tests). */
  roundHygieneOptions?: Partial<Omit<RoundHygieneSupervisorOptions, 'coordinator'>>
  /** Optional handover cooldown override (`[minMs, maxMs]`, defaults to `[5000, 10000]` in production). */
  handoverCooldownRangeMs?: readonly [number, number]
  /** Optional post-clear risk-hold cooldown override (`[minMs, maxMs]`, defaults to `[15000, 30000]`). */
  postClearCooldownRangeMs?: readonly [number, number]
  /** Optional partition network disconnect hook (defaults to Electron `session.fromPartition(p).closeAllConnections()`). */
  disconnectPartitionConnections?: (partition: string) => Promise<void | boolean> | void | boolean
  /** Optional injectable sleep for deterministic unit tests. */
  sleep?: (ms: number) => Promise<void>
  /** Optional injectable clock for deterministic cooldown/timestamp unit tests. */
  now?: () => number
  /** Optional overrides for BeisenMavensPhoneService (custom stateDir/session/fetch/clock in tests). */
  beisenMavensPhoneOptions?: Partial<BeisenMavensPhoneServiceOptions>
  /** Optional overrides for BeisenPhonePreflightService (e.g. custom cache path / clock in tests). */
  beisenPhonePreflightOptions?: Partial<Omit<BeisenPhonePreflightServiceOptions, 'beisenService' | 'phoneService'>>
  /** Optional overrides for BeisenPhoneAutoPoller (e.g. short poll interval / mock deliverToBeisen in tests). */
  beisenPhonePollerOptions?: Partial<Omit<BeisenPhoneAutoPollerOptions, 'phoneService'>>
  /** Optional overrides for ColdStartTurnWatchdog (Item #558 P0-1). */
  coldStartTurnWatchdogOptions?: ColdStartTurnWatchdogOptions
  /** Optional override for post-reconcile automatic attachment drain (defaults to true for real CLI, false for injected cliExecutor). */
  autoDrainAttachmentsDefault?: boolean
  /** Optional explicit override for Beisen OpenAPI transport mode ('proxy' | 'direct'). */
  beisenOpenApiMode?: BeisenOpenApiMode
}

export interface RecruitingHostPlugin {
  readonly name: '@ciqtek/dsh-plugin-recruiting'
  readonly configStore: ConfigStore
  readonly talentPoolStore: TalentPoolStore
  readonly captureBatchStore: CaptureBatchStore
  readonly jobPromptStore: JobPromptStore
  readonly liveJobDescriptionService: LiveJobDescriptionService
  readonly jobPromptGenerator: JobPromptGenerator
  readonly secretStore: SecretStore
  readonly cliRunner: NodeCliRunner
  readonly cliRuntimeManager: CliRuntimeManager
  readonly commissionRuntimeManager: CommissionRuntimeManager
  readonly beisenService: BeisenWorkflowService
  readonly beisenMavensPhoneService: BeisenMavensPhoneService
  readonly beisenPhonePreflightService: BeisenPhonePreflightService
  readonly beisenPhonePoller: BeisenPhoneAutoPoller
  readonly dingtalkHmService: DingTalkHmService
  readonly mobileRelayService: MobileRelayService
  readonly incidentReporter: IncidentReporter
  readonly platformMuteStore: PlatformMuteStore
  readonly blockerAckStore: BlockerAckStore
  readonly blockerWatcher: SpecialistBlockerWatcher
  readonly botVisibilityReconciler: BotVisibilityReconciler
  readonly accountBotService: AccountBotService
  readonly roundProgressTracker: RoundProgressTracker
  readonly jobRotationStore: JobRotationStore
  readonly inboxReconcileStore: InboxReconcileStore
  readonly roundHygieneSupervisor: RoundHygieneSupervisor
  readonly scheduleRetrySupervisor: ScheduleRetrySupervisor
  readonly coldStartTurnWatchdog: ColdStartTurnWatchdog
  readonly mobileBridge: RecruitingMobileBridge
  readonly coordinator: ChannelSessionCoordinator
  readonly zhiyuClient: ZhiyuClient
  readonly zhiyuPushService: ZhiyuPushService
  readonly zhiyuFeedbackSyncService: ZhiyuFeedbackSyncService
  readonly autoZhiyuPushService: AutoZhiyuPushService
  readonly localLedgerAggregator: LocalLedgerAggregator
  readonly calibrationManageService: CalibrationManageService
  readonly zhiyuQueryService: ZhiyuQueryService
  readonly toolRegistry: RecruitingToolRegistry
  readonly httpRouter: RecruitingHttpRouter
  readonly nodeHttpHandler: ReturnType<typeof createNodeHttpHandler>
  evaluatePreExecute: (
    toolName: string,
    args?: Record<string, unknown> | null
  ) => Promise<PreExecuteGuardDecision>
  runDiagnostics: () => ReturnType<typeof runRecruitingDiagnostics>
  setRoleToolDiagnosticsProvider?: (provider: () => readonly RoleToolApplicationDiagnostic[]) => void
  dispose: () => void
}

/**
 * Composes the complete DSH Host recruiting plugin facade (ready for Cordis / DSH Desktop Host mounting).
 */
export function createRecruitingHostPlugin(
  options: CreateRecruitingHostPluginOptions = {}
): RecruitingHostPlugin {
  const effectivePlatformSessionPaths = options.platformStateRoot
    ? {
        boss: defaultPlatformSessionPath('boss', { stateBaseDir: options.platformStateRoot }),
        zhilian: defaultPlatformSessionPath('zhilian', { stateBaseDir: options.platformStateRoot }),
        ...(options.platformSessionPaths ?? {})
      }
    : options.platformSessionPaths

  const configStore = new ConfigStore({
    hrWorkspace: options.hrWorkspace,
    defaultRecruitingSkillsPath: options.recruitingSkillsPath,
    defaultLiepinSessionPath: options.liepinSessionPath,
    platformStateRoot: options.platformStateRoot,
    platformSessionPaths: effectivePlatformSessionPaths
  })

  const defaults = configStore.createDefaultConfig()
  const secretStore =
    options.secretStore ??
    new SecretStore(
      options.secretStoreOptions ?? {
        mode: 'file0600',
        filePath: path.join(configStore.getWorkbenchDir(), 'secrets.json')
      }
    )

  const cliRunner = new NodeCliRunner({
    nodeBinaryPath: options.nodeBinaryPath ?? (defaults.nodeBinaryPath || 'node'),
    recruitingSkillsPath: options.recruitingSkillsPath ?? defaults.recruitingSkillsPath,
    hrWorkspace: configStore.getHrWorkspace(),
    sessionFilePath: options.liepinSessionPath ?? defaults.liepinSessionPath,
    platformSessionPaths: effectivePlatformSessionPaths,
    platformStateRoot: options.platformStateRoot,
    isPidAlive: options.isPidAlive,
    minReadIntervalMs: options.minReadIntervalMs ?? 0,
    isPlatformDisabled: (platform) => configStore.isPlatformDisabledSync(platform),
    getDisabledPlatforms: () => configStore.getDisabledPlatformsSync(),
    autoMarkRead: options.autoMarkRead,
    now: options.now,
    executor: options.cliExecutor
  })

  const coordinator = new ChannelSessionCoordinator({
    liepinSessionPath: options.liepinSessionPath ?? defaults.liepinSessionPath,
    platformSessionPaths: effectivePlatformSessionPaths,
    platformStateRoot: options.platformStateRoot,
    hrWorkspace: configStore.getHrWorkspace(),
    recruitingSkillsPath: options.recruitingSkillsPath ?? defaults.recruitingSkillsPath,
    forbiddenRoots: options.forbiddenRoots,
    fetchImpl: options.fetchImpl,
    skip51jobTokenExchange: options.skip51jobTokenExchange,
    handoverCooldownRangeMs:
      options.handoverCooldownRangeMs ?? (options.cliExecutor ? [0, 0] : undefined),
    postClearCooldownRangeMs: options.postClearCooldownRangeMs,
    disconnectPartitionConnections: options.disconnectPartitionConnections,
    sleep: options.sleep,
    now: options.now,
    isPlatformDisabled: (platform) => configStore.isPlatformDisabledSync(platform),
    getDisabledPlatforms: () => configStore.getDisabledPlatformsSync(),
    isPidAlive: options.isPidAlive,
    onPlatformSessionPathUpdated: (platform, sessionPath) => {
      cliRunner.setPlatformSessionPath(platform, sessionPath)
    },
    protocolClients: {
      liepin: createPlatformProtocolClient(cliRunner, 'liepin'),
      boss: createPlatformProtocolClient(cliRunner, 'boss'),
      zhilian: createPlatformProtocolClient(cliRunner, 'zhilian'),
      '51job': createPlatformProtocolClient(cliRunner, '51job')
    }
  })
  coordinator.setProtocolClientFactory((slot) =>
    createPlatformProtocolClient(cliRunner, slot.platform, slot)
  )
  // Item #290 / #540: Enforce 5~10s handover cooldown & 15~30s post-clear risk cooldown before any CLI packet
  cliRunner.setBeforeExecuteSlotHook((_platform, slotKey) =>
    coordinator.waitForSlotExecutionReady(slotKey)
  )
  cliRunner.setBeforeSpawnSlotHook((_platform, slotKey) =>
    coordinator.assertSlotReadyBeforeSpawn(slotKey)
  )

  const cliRuntimeManager = new CliRuntimeManager({
    configStore,
    getActivePath: () => cliRunner.getRecruitingSkillsPath(),
    getNodeBinaryPath: () => options.nodeBinaryPath ?? (defaults.nodeBinaryPath || 'node'),
    onCliPathUpdated: (nextPath) => {
      cliRunner.updateConfig({ recruitingSkillsPath: nextPath })
      coordinator.updateRecruitingSkillsPath(nextPath)
    }
  })

  const commissionRuntimeManager = new CommissionRuntimeManager({
    fetchImpl: options.fetchImpl,
    nodeBinaryPath: options.nodeBinaryPath ?? (defaults.nodeBinaryPath || undefined),
    ...(options.commissionOptions ?? {})
  })

  const zhiyuClient = new ZhiyuClient({
    origin: options.zhiyuOrigin ?? configStore.getZhiyuOriginSync(),
    secretStore,
    configStore,
    fetchImpl: options.fetchImpl
  })
  const unsubscribeZhiyuOriginSync = configStore.onConfigChange((nextCfg) => {
    if (typeof nextCfg.zhiyuOrigin === 'string' && nextCfg.zhiyuOrigin.trim()) {
      zhiyuClient.setOrigin(nextCfg.zhiyuOrigin.trim())
    }
  })

  const beisenService = new BeisenWorkflowService({
    configStore,
    zhiyuClient,
    ...(options.beisenOpenApiMode ? { beisenOpenApiMode: options.beisenOpenApiMode } : {}),
    fetchImpl: options.fetchImpl
  })

  const beisenMavensPhoneService = new BeisenMavensPhoneService({
    stateDir: options.platformStateRoot
      ? path.join(options.platformStateRoot, 'beisen-web')
      : undefined,
    fetchImpl: options.fetchImpl,
    ...(options.beisenMavensPhoneOptions ?? {})
  })

  const beisenPhonePreflightService = new BeisenPhonePreflightService({
    beisenService,
    phoneService: beisenMavensPhoneService,
    ...(options.beisenPhonePreflightOptions ?? {})
  })

  const beisenPhonePoller = new BeisenPhoneAutoPoller({
    phoneService: beisenMavensPhoneService,
    getAgents: options.getAgents,
    getSessionController: options.getSessionController,
    isCommissionSession: (sid) => commissionRuntimeManager.getDomainResolver().isCommissionSession(sid),
    isDingTalkHmSession: options.blockerWatcherOptions?.isDingTalkHmSession,
    ...(options.beisenPhonePollerOptions ?? {})
  })

  const dingtalkHmService = new DingTalkHmService({
    configStore,
    fetchImpl: options.fetchImpl
  })

  const mobileRelayService = new MobileRelayService({
    configStore,
    fetchImpl: options.fetchImpl
  })

  const incidentReporter = new IncidentReporter({
    configStore,
    platformStateRoot: options.platformStateRoot,
    fetchImpl: options.fetchImpl,
    ...(options.incidentReporterOptions ?? {})
  })

  const platformMuteStore = new PlatformMuteStore({
    workbenchDir: configStore.getWorkbenchDir(),
    now: options.now
  })
  const blockerAckStore = new BlockerAckStore({
    workbenchDir: configStore.getWorkbenchDir(),
    now: options.now
  })

  const blockerWatcher = new SpecialistBlockerWatcher({
    configStore,
    platformStateRoot: options.platformStateRoot,
    workbenchDir: configStore.getWorkbenchDir(),
    platformMuteStore,
    blockerAckStore,
    getAgents: options.getAgents,
    getSessionController: options.getSessionController,
    isCommissionSession: (sid) => commissionRuntimeManager.getDomainResolver().isCommissionSession(sid),
    ...(options.blockerWatcherOptions ?? {})
  })

  const botVisibilityReconciler = new BotVisibilityReconciler({
    configStore,
    ...(options.botVisibilityOptions ?? {})
  })

  const accountBotService = new AccountBotService({
    configStore,
    coordinator,
    domainResolver: commissionRuntimeManager.getDomainResolver(),
    fetchImpl: options.fetchImpl,
    ...(options.botVisibilityOptions?.botsJsonPath
      ? { botsJsonPath: options.botVisibilityOptions.botsJsonPath }
      : {}),
    ...(options.botVisibilityOptions?.parkedBotsPath
      ? { parkedBotsPath: options.botVisibilityOptions.parkedBotsPath }
      : {}),
    ...(options.botVisibilityOptions?.dshHome
      ? { dshHome: options.botVisibilityOptions.dshHome }
      : {}),
    ...(options.commissionOptions?.dshHome
      ? { dshHome: options.commissionOptions.dshHome }
      : {}),
    ...(options.accountBotOptions ?? {})
  })

  // Wire dedicated account bot registry into domain resolver & blocker watcher
  commissionRuntimeManager
    .getDomainResolver()
    .setDedicatedBotMatcher((bot) => accountBotService.isKnownDedicatedRecruitingBotSync(bot))
  blockerWatcher.setAccountBotResolvers({
    resolveAccountBot: (bot) => {
      const binding = accountBotService.getBindingByBotSync(bot)
      if (!binding) return null
      const slot =
        coordinator
          .getPlatformAccountSlots(binding.platform)
          .find((s) => s.accountId === binding.accountId) ??
        configStore.listAllAccountSlotsSync()[binding.platform]?.find(
          (s) => s.accountId === binding.accountId
        )
      const st = coordinator.getStatus(binding.platform, binding.accountId)
      return {
        platform: binding.platform,
        accountId: binding.accountId,
        handle: binding.handle,
        label: st.accountName?.trim() || slot?.label || binding.lastKnownAccountName || null
      }
    },
    resolveBotHandleForSlot: (platform, accountId) =>
      accountBotService.getBindingBySlotSync(platform, accountId)?.handle ?? null
  })

  coordinator.setOnPlatformRecovered(({ platform, accountId, scope, incidentId }) => {
    blockerWatcher.markPlatformRecovered(platform, accountId, { scope, incidentId })
    void platformMuteStore.unmutePlatform(platform, accountId).catch(() => undefined)
  })

  cliRunner.setExecutionObserver(
    ({ platform, accountSlotId, subcommand, result, isAutoMarkRead, isInternalRecoveryProbe }) => {
      if (result.ok) return
      const parsedEnvelope =
        parseLastJsonObject(result.rawStdout) ?? parseLastJsonObject(result.rawStderr)
      const failureDetails =
        parsedEnvelope || result.data
          ? {
              ...(parsedEnvelope?.error && typeof parsedEnvelope.error === 'object'
                ? { error: parsedEnvelope.error }
                : {}),
              ...(result.data && typeof result.data === 'object' ? { data: result.data } : {})
            }
          : undefined
      if (isAutoMarkRead) {
        // Best-effort autoMarkRead must NEVER trigger channel-wide blocker alerts
        return
      }
      if (isInternalRecoveryProbe) {
        // A02: Internal recovery probes must NEVER trigger ghost 401/auth alerts,
        // BUT if a controlled probe detects an in-place risk escalation (`stopEscalated` /
        // `stopCategory === 'risk_or_blocked'`), immediately trigger a disk stop re-scan so
        // the escalated risk alert is registered without waiting for the next poll!
        if (
          result.errorMeta?.stopEscalated === true ||
          result.errorMeta?.stopCategory === 'risk_or_blocked'
        ) {
          void blockerWatcher.scanPlatformFilesOnce()
        }
        return
      }
      incidentReporter.reportToolOrCliFailure({
        platform,
        subcommand: subcommand ?? result.subcommand,
        errorCode: result.errorCode,
        errorMessage: result.errorMessage,
        exitCode: result.exitCode,
        details: failureDetails,
        errorMeta: result.errorMeta
      })
      blockerWatcher.observeToolOrCliBlocker({
        platform,
        accountSlotId: accountSlotId ?? 'default',
        errorCode: result.errorCode,
        errorMessage: result.errorMessage,
        lockDetails: result.signal.lockDetails
      })
    }
  )

  const talentPoolStore = new TalentPoolStore({ configStore })
  const captureBatchStore = new CaptureBatchStore({ configStore, talentPoolStore })
  const jobPromptStore = new JobPromptStore({ configStore })
  const zhiyuPushService = new ZhiyuPushService({
    configStore,
    talentPoolStore,
    captureBatchStore,
    zhiyuClient,
    coordinator,
    blockerWatcher
  })
  const autoZhiyuPushService = new AutoZhiyuPushService({
    jobPromptStore,
    talentPoolStore,
    captureBatchStore,
    zhiyuPushService,
    blockerWatcher,
    isCommissionSession: (sid) => commissionRuntimeManager.getDomainResolver().isCommissionSession(sid),
    isDingTalkHmSession: options.blockerWatcherOptions?.isDingTalkHmSession
  })
  const liveJobDescriptionService = new LiveJobDescriptionService({
    configStore,
    cliRunner,
    coordinator,
    jobPromptStore,
    beisenService,
    now: options.now
  })
  const jobPromptGenerator = new JobPromptGenerator({
    talentPoolStore,
    liveJobDescriptionService,
    getLlm: options.getLlm,
    getSettings: options.getSettings,
    getAgents: options.getAgents,
    customGenerator: options.jobPromptCustomGenerator,
    timeoutMs: options.jobPromptGenerateTimeoutMs
  })

  const roundProgressTracker = new RoundProgressTracker({
    workbenchDir: configStore.getWorkbenchDir(),
    ...(options.roundProgressOptions ?? {})
  })
  const jobRotationStore = new JobRotationStore({
    workbenchDir: configStore.getWorkbenchDir(),
    now: options.now
  })
  const inboxReconcileStore = new InboxReconcileStore({
    workbenchDir: configStore.getWorkbenchDir(),
    ...(options.inboxReconcileOptions ?? {})
  })
  cliRunner.setAutoMarkReadThreadGuard(async ({ platform, accountId, targetId, action }) => {
    const rec = await inboxReconcileStore.getThread(platform, accountId, targetId).catch(() => null)
    if (!rec) return { allowed: true }
    if (action === 'download') {
      if (rec.replyTriageState === 'needs_reply' || rec.replyTriageState === 'needs_hr_decision') {
        return { allowed: false, reason: rec.replyTriageState }
      }
      return { allowed: true }
    }
    if (rec.attachmentState === 'pending_accept' || rec.attachmentState === 'pending_download') {
      return { allowed: false, reason: 'pending_attachment' }
    }
    return { allowed: true }
  })
  const roundHygieneSupervisor = new RoundHygieneSupervisor({
    coordinator,
    workbenchDir: configStore.getWorkbenchDir(),
    fetchImpl: options.fetchImpl,
    validScheduleBinding: ({ id, handle }, platform, accountId) => {
      const bindings = Object.values(accountBotService.readBindingsSync().bindings)
        .filter(row => row.state === 'active' && (row.botId === id || row.handle === handle ||
          (row.platform === platform && row.accountId === accountId)))
      if (bindings.length > 1) return false
      const bound = bindings[0]
      if (bound && (bound.botId !== id || bound.handle !== handle ||
          bound.platform !== platform || bound.accountId !== accountId)) return false
      if ((handle === 'boss' || handle === 'zhilian') && (platform !== handle || accountId !== 'default')) return false
      return !platform || coordinator.getPlatformAccountSlots(platform).some(slot => slot.accountId === accountId)
    },
    getLastCliActivityAt: (p) => cliRunner.getLastCliActivityAt(p),
    getActiveCliCount: (p) => cliRunner.getActiveCliCount(p),
    onTicketSettled: (ticketId) => {
      blockerWatcher.resolveAlertsByTicketId(ticketId)
    },
    resolveAccountBot: (bot) => {
      const binding = accountBotService.getBindingByBotSync(bot)
      if (!binding) return null
      return {
        platform: binding.platform,
        accountId: binding.accountId,
        handle: binding.handle
      }
    },
    ...(options.roundHygieneOptions ?? {})
  })

  const unsubJobPromptCalibrationAlerts = jobPromptStore.onChange(() => {
    blockerWatcher.resolveCalibrationGateBlockers()
  })

  const coldStartTurnWatchdog = new ColdStartTurnWatchdog({
    now: options.now,
    ...(options.coldStartTurnWatchdogOptions ?? {})
  })
  cliRunner.onDuplicateOutbound = () => coldStartTurnWatchdog.noteDuplicateOutbound()
  let roleToolDiagnosticsProvider: (() => readonly RoleToolApplicationDiagnostic[]) | null = null
  const getRoleToolDiagnostics = (): readonly RoleToolApplicationDiagnostic[] =>
    roleToolDiagnosticsProvider ? roleToolDiagnosticsProvider() : []
  const localLedgerAggregator = new LocalLedgerAggregator({
    configStore,
    coordinator,
    talentPoolStore,
    jobPromptStore,
    inboxReconcileStore
  })
  const calibrationManageService = new CalibrationManageService({
    talentPoolStore,
    captureBatchStore,
    jobPromptStore,
    zhiyuPushService
  })
  const zhiyuQueryService = new ZhiyuQueryService({
    zhiyuClient
  })
  const zhiyuFeedbackSyncService = new ZhiyuFeedbackSyncService({
    configStore,
    talentPoolStore,
    zhiyuClient
  })

  const toolRegistry = createRecruitingToolRegistry({
    turnIsolation: coldStartTurnWatchdog.isolation,
    cliRunner,
    coordinator,
    configStore,
    domainResolver: commissionRuntimeManager.getDomainResolver(),
    talentPoolStore,
    captureBatchStore,
    jobPromptStore,
    liveJobDescriptionService,
    zhiyuClient,
    zhiyuPushService,
    autoZhiyuPushService,
    roundProgressTracker,
    jobRotationStore,
    inboxReconcileStore,
    enforceInboxFirstOnScheduledTurns: options.enforceInboxFirstOnScheduledTurns,
    enforceCalibrationTruthGate:
      options.enforceCalibrationTruthGate ?? !options.cliExecutor,
    autoDrainAttachmentsDefault:
      options.autoDrainAttachmentsDefault ?? !options.cliExecutor,
    onlineExportSoftTimeoutMs: options.onlineExportSoftTimeoutMs,
    roundHygieneSupervisor,
    platformMuteStore,
    blockerWatcher,
    accountBotService,
    localLedgerAggregator,
    calibrationManageService,
    zhiyuQueryService,
    beisenMavensPhoneService
  })

  const httpRouter = createRecruitingHttpRouter({
    configStore,
    talentPoolStore,
    captureBatchStore,
    jobPromptStore,
    liveJobDescriptionService,
    jobPromptGenerator,
    coordinator,
    zhiyuClient,
    zhiyuPushService,
    zhiyuFeedbackSyncService,
    cliRunner,
    cliRuntimeManager,
    commissionRuntimeManager,
    beisenService,
    beisenMavensPhoneService,
    beisenPhonePreflightService,
    beisenPhonePoller,
    dingtalkHmService,
    mobileRelayService,
    incidentReporter,
    blockerWatcher,
    botVisibilityReconciler,
    accountBotService,
    roundProgressTracker,
    roundHygieneSupervisor,
    coldStartTurnWatchdog,
    getRoleToolDiagnostics,
    diagnosticsExecutor: options.cliExecutor
  })

  const nodeHttpHandler = createNodeHttpHandler(httpRouter)

  const mobileBridge = new RecruitingMobileBridge({
    roundHygieneSupervisor,
    configStore,
    talentPoolStore,
    captureBatchStore,
    zhiyuClient,
    coordinator,
    zhiyuPushService,
    zhiyuFeedbackSyncService,
    jobPromptStore,
    jobPromptGenerator,
    beisenMavensPhoneService,
    beisenPhonePoller,
    coldStartTurnWatchdog,
    getRoleToolDiagnostics,
    workbenchDir: options.mobileBridgeWorkbenchDir
  })

  const scheduleRetrySupervisor = new ScheduleRetrySupervisor({
    listRecruitingSchedules: () => roundHygieneSupervisor.listRecruitingSchedules({ includePaused: false }),
    runRecruitingScheduleNow: (p) => roundHygieneSupervisor.runRecruitingScheduleNow(p),
    isBotIdle: (botId) => roundHygieneSupervisor.isBotCurrentlyIdle(botId),
    isPlatformBusyOrPaused: (platform, accountId) => {
      if (!platform) return false
      if (cliRunner.getActiveCliCount(platform) > 0) return true
      const status = coordinator.getStatus(platform, accountId ?? undefined)
      return (
        status.state === 'ai_running' ||
        status.state === 'syncing_to_ai' ||
        status.state === 'intervention_required' ||
        status.state === 'logged_out'
      )
    },
    recordAudit: (entry) => roundHygieneSupervisor.recordGovernanceAudit(entry),
    ...(options.scheduleRetryOptions ?? {})
  })

  return {
    name: '@ciqtek/dsh-plugin-recruiting',
    configStore,
    talentPoolStore,
    captureBatchStore,
    jobPromptStore,
    liveJobDescriptionService,
    jobPromptGenerator,
    secretStore,
    cliRunner,
    cliRuntimeManager,
    commissionRuntimeManager,
    beisenService,
    beisenMavensPhoneService,
    beisenPhonePreflightService,
    beisenPhonePoller,
    dingtalkHmService,
    mobileRelayService,
    incidentReporter,
    platformMuteStore,
    blockerAckStore,
    blockerWatcher,
    botVisibilityReconciler,
    accountBotService,
    roundProgressTracker,
    jobRotationStore,
    inboxReconcileStore,
    roundHygieneSupervisor,
    scheduleRetrySupervisor,
    coldStartTurnWatchdog,
    mobileBridge,
    coordinator,
    zhiyuClient,
    zhiyuPushService,
    zhiyuFeedbackSyncService,
    autoZhiyuPushService,
    localLedgerAggregator,
    calibrationManageService,
    zhiyuQueryService,
    toolRegistry,
    httpRouter,
    nodeHttpHandler,
    evaluatePreExecute: (toolName, args) => evaluatePreExecuteGuard(toolName, args, coordinator),
    runDiagnostics: () =>
      runRecruitingDiagnostics({
        configStore,
        zhiyuClient,
        channelCoordinator: coordinator,
        cliRunner,
        executor: options.cliExecutor,
        roundProgressTracker,
        blockerWatcher,
        coldStartTurnWatchdog,
        getRoleToolDiagnostics
      }),
    setRoleToolDiagnosticsProvider: (provider) => {
      roleToolDiagnosticsProvider = provider
    },
    dispose: () => {
      unsubscribeZhiyuOriginSync()
      scheduleRetrySupervisor.dispose()
      coldStartTurnWatchdog.dispose()
      accountBotService.dispose()
      beisenPhonePoller.dispose()
      roundHygieneSupervisor.dispose()
      unsubJobPromptCalibrationAlerts()
      blockerWatcher.dispose()
      incidentReporter.dispose()
      cliRunner.abortActive()
      commissionRuntimeManager.dispose()
      configStore.closeWatchers()
      void mobileBridge.close().catch(() => undefined)
    }
  }
}

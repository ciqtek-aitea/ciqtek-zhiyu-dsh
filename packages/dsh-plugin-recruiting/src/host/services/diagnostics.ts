import fs from 'node:fs/promises'
import { getEnabledPlatforms, normalizeDisabledPlatforms } from '../../shared/channels.js'
import type { DiagnosticItem, DiagnosticReport, PlatformId } from '../../shared/types.js'
import {
  inspectPlatformStopFile,
  type ChannelSessionCoordinator
} from './channel-coordinator.js'
import type { ConfigStore } from './config-store.js'
import {
  MULTI_DEVICE_COLLISION_SUSPECTED_CODE,
  ZHILIAN_ERROR_CIRCUIT_OPEN_CODE,
  formatLockTelemetrySummary,
  inspectSlotLocksAndIntents,
  inspectZhilianHealthSignals,
  isSelfHealingPacingLockReport,
  isWriteLockErrorCode
} from './lock-inspector.js'
import {
  defaultCommandExecutor,
  detectNodeVersion,
  type CommandExecutor,
  type NodeCliRunner
} from './node-cli-runner.js'
import type { ColdStartTurnWatchdog } from './cold-start-turn-guard.js'
import {
  detectDshProfileContention,
  type ProcessContentionReport
} from './process-contention-guard.js'
import {
  redactRoleToolDiagnostics,
  type RoleToolApplicationDiagnostic
} from './role-tool-profile.js'
import type { RoundProgressTracker } from './round-progress-tracker.js'
import type { SpecialistBlockerWatcher } from './specialist-blocker-watcher.js'
import type { ZhiyuClient } from './zhiyu-client.js'

const PLATFORM_DIAG_LABELS: Record<PlatformId, string> = {
  liepin: '猎聘',
  boss: 'BOSS直聘',
  zhilian: '智联招聘',
  '51job': '前程无忧'
}

const OTHER_PLATFORMS: readonly Exclude<PlatformId, 'liepin'>[] = ['boss', 'zhilian', '51job']

export interface DiagnosticsDependencies {
  configStore: ConfigStore
  zhiyuClient: ZhiyuClient
  channelCoordinator: ChannelSessionCoordinator
  cliRunner?: NodeCliRunner
  executor?: CommandExecutor
  roundProgressTracker?: RoundProgressTracker
  blockerWatcher?: SpecialistBlockerWatcher
  coldStartTurnWatchdog?: ColdStartTurnWatchdog
  detectProfileContention?: () => Promise<ProcessContentionReport>
  getRoleToolDiagnostics?: () => readonly RoleToolApplicationDiagnostic[]
}

async function detectRecruitingCli(
  cliRunner: NodeCliRunner | undefined,
  probePlatform: PlatformId
): Promise<{ ok: boolean; path: string | null; probePlatform: PlatformId; error?: string }> {
  if (!cliRunner) {
    return {
      ok: false,
      path: null,
      probePlatform,
      error: `未配置 recruit-${probePlatform} CLI 执行器`
    }
  }
  const entry = await cliRunner.resolveCliEntryPath(probePlatform)
  try {
    await fs.access(entry)
    return { ok: true, path: entry, probePlatform }
  } catch {
    return {
      ok: false,
      path: entry,
      probePlatform,
      error: `未找到 recruit-${probePlatform} 协议 CLI 入口：${entry}`
    }
  }
}

export async function runRecruitingDiagnostics(
  deps: DiagnosticsDependencies
): Promise<DiagnosticReport> {
  const executor = deps.executor ?? defaultCommandExecutor
  const config = await deps.configStore.getConfig()
  const disabledPlatforms = new Set<PlatformId>(normalizeDisabledPlatforms(config.disabledPlatforms))
  const enabledPlatforms = getEnabledPlatforms(config.disabledPlatforms)
  const cliProbePlatform: PlatformId = enabledPlatforms[0] ?? 'boss'
  const liepinEnabled = !disabledPlatforms.has('liepin')
  const enabledOtherPlatforms = OTHER_PLATFORMS.filter((p) => !disabledPlatforms.has(p))

  const [nodeCheck, cliCheck, zhiyuAuth] = await Promise.all([
    detectNodeVersion(config.nodeBinaryPath || 'node', executor),
    detectRecruitingCli(deps.cliRunner, cliProbePlatform),
    deps.zhiyuClient.getAuthStatus(false)
  ])

  const stateRootOverride = deps.channelCoordinator.getPlatformStateRoot()

  let liepinItem: DiagnosticItem | null = null
  if (liepinEnabled) {
    const workspaceReady = nodeCheck.ok
      ? await deps.channelCoordinator
          .ensureLiepinWorkspaceReady(config.hrWorkspace, { autoBindIfSessionPresent: false })
          .catch(() => null)
      : null

    const liepinSlotDir = deps.channelCoordinator.getSlotStateDir('liepin')
    const liepinWorkspaceDir =
      deps.channelCoordinator.getSlotWorkspaceDir?.('liepin:default') ?? config.hrWorkspace
    const [liepinLocks, liepinStop] = await Promise.all([
      inspectSlotLocksAndIntents(liepinSlotDir, {
        platform: 'liepin',
        workspaceDir: liepinWorkspaceDir
      }).catch(() => null),
      inspectPlatformStopFile('liepin', stateRootOverride).catch(() => null)
    ])

    const liepinStatus = deps.channelCoordinator.getStatus('liepin')
    const liepinWarning = liepinStatus.workspaceWarning
    const wsErrorMessage = workspaceReady?.errorMessage || liepinWarning?.message || null
    const wsRemediation = workspaceReady?.remediation || liepinWarning?.remediation
    const liepinStaleLock = liepinLocks?.staleLocks[0] ?? null
    const liepinUnresolvedList = liepinLocks?.unresolvedIntents ?? []
    const liepinUnresolved = liepinUnresolvedList[0] ?? null

    const liepinDiagStatus: DiagnosticItem['status'] =
      liepinStatus.state === 'intervention_required' ||
      Boolean(liepinStaleLock) ||
      Boolean(liepinUnresolved) ||
      Boolean(liepinStop)
        ? 'fail'
        : wsErrorMessage
          ? 'warn'
          : liepinStatus.state === 'human_gui' || liepinStatus.state === 'ai_running'
            ? 'pass'
            : 'warn'

    const liepinSummary =
      liepinStaleLock
        ? `检测到残留写锁（${formatLockTelemetrySummary(liepinStaleLock)}）`
        : liepinUnresolved
          ? `存在 ${liepinUnresolvedList.length} 条历史未决写入记录（当前无活跃写锁；首个操作=${liepinUnresolved.operation || '未知'}，requestId=${liepinUnresolved.requestId}）`
          : liepinStop
            ? `存在平台安全暂停记录（${liepinStop.summary}）`
            : liepinStatus.state === 'intervention_required'
              ? liepinStatus.interventionReason || '待人工介入处理风控或掉线'
              : wsErrorMessage
                ? `工作区/环境待处理：${wsErrorMessage}`
                : liepinStatus.state === 'human_gui'
                  ? `已就绪 · 人工模式 (${liepinStatus.accountName || '已登录'})`
                  : liepinStatus.state === 'ai_running'
                    ? `已就绪 · AI 托管中 (${liepinStatus.accountName || '已登录'})`
                    : workspaceReady?.configured
                      ? '工作区已初始化，待在猎聘 Tab 扫码登录并同步'
                      : '未登录猎聘内置浏览器'

    const liepinRemediation =
      liepinDiagStatus === 'pass'
        ? undefined
        : liepinStaleLock || liepinUnresolved
          ? '只读诊断不会清除写锁；请前往左侧「猎聘」页点击「核对并安全清理残留锁」执行受控核验或只读 reconcile。'
          : liepinStop
            ? '请前往左侧「猎聘」页确认官网状态正常后点击「已确认账号正常，解除暂停并重试」。'
            : wsRemediation ||
              '请打开右侧「招聘渠道浏览器」猎聘 Tab 完成扫码登录并点击「单向同步登录态」。'

    liepinItem = {
      id: 'liepin',
      label: '猎聘会话与互斥通道',
      status: liepinDiagStatus,
      summary: liepinSummary,
      remediation: liepinRemediation
    }
  }

  const extraPlatformItems: DiagnosticItem[] = await Promise.all(
    enabledOtherPlatforms.map(async (platform): Promise<DiagnosticItem> => {
      const label = PLATFORM_DIAG_LABELS[platform]
      const status = deps.channelCoordinator.getStatus(platform)
      const slotDir = deps.channelCoordinator.getSlotStateDir(platform)
      const slotWorkspaceDir =
        deps.channelCoordinator.getSlotWorkspaceDir?.(`${platform}:default`) ?? config.hrWorkspace
      const [lockInspection, stopInspection, doctorRes, zhilianHealth] = await Promise.all([
        inspectSlotLocksAndIntents(slotDir, { platform, workspaceDir: slotWorkspaceDir }).catch(
          () => null
        ),
        inspectPlatformStopFile(platform, stateRootOverride).catch(() => null),
        nodeCheck.ok && deps.cliRunner
          ? deps.cliRunner.channelDoctor(platform, config.hrWorkspace).catch(() => null)
          : Promise.resolve(null),
        platform === 'zhilian'
          ? inspectZhilianHealthSignals(slotDir).catch(() => null)
          : Promise.resolve(null)
      ])

      const staleLock = lockInspection?.staleLocks[0] ?? null
      const unresolvedIntentsList = lockInspection?.unresolvedIntents ?? []
      const unresolvedIntent = unresolvedIntentsList[0] ?? null
      const doctorIssues = doctorRes?.data?.issues ?? []
      const lockOrStopDoctorIssue =
        doctorIssues.find(
          (i) =>
            (isWriteLockErrorCode(i.code, i.message) &&
              !(
                !staleLock &&
                !unresolvedIntent &&
                isSelfHealingPacingLockReport(i.code, i.message)
              )) ||
            /PLATFORM_STOPPED|PLATFORM_PAUSED|ACCOUNT_ON_HOLD/i.test(i.code)
        ) ?? null
      const doctorPlatformStop = doctorRes?.data?.platformStop?.present
        ? doctorRes.data.platformStop
        : null
      const isLoggedIn = status.state === 'human_gui' || status.state === 'ai_running'

      if (staleLock) {
        return {
          id: platform,
          label: `${label}会话与写锁状态`,
          status: 'fail',
          summary: `检测到残留写锁（${formatLockTelemetrySummary(staleLock)}）`,
          remediation: `只读诊断不会清除写锁；请前往左侧「${label}」页点击「核对并安全清理残留锁」执行受控核验或只读 reconcile。`
        }
      }

      if (unresolvedIntent) {
        return {
          id: platform,
          label: `${label}会话与写锁状态`,
          status: 'fail',
          summary: `存在 ${unresolvedIntentsList.length} 条历史未决写入记录（当前无活跃写锁；首个操作=${unresolvedIntent.operation || '未知'}，requestId=${unresolvedIntent.requestId}，hasSubmission=${unresolvedIntent.hasSubmission}）`,
          remediation: `只读诊断不会清除未决记录；请前往左侧「${label}」页点击「核对历史未决记录」查看清单并执行受控结案。`
        }
      }

      if (stopInspection || doctorPlatformStop) {
        return {
          id: platform,
          label: `${label}会话与写锁状态`,
          status: 'fail',
          summary: `存在平台安全暂停记录（${stopInspection?.summary || doctorPlatformStop?.message || doctorPlatformStop?.code || 'PLATFORM_STOPPED'}）`,
          remediation: `请前往左侧「${label}」页确认官网状态正常后点击「已确认账号正常，解除暂停并重试」。`
        }
      }

      if (lockOrStopDoctorIssue) {
        const isLockIssue = isWriteLockErrorCode(
          lockOrStopDoctorIssue.code,
          lockOrStopDoctorIssue.message
        )
        return {
          id: platform,
          label: `${label}会话与写锁状态`,
          status: 'fail',
          summary: `${lockOrStopDoctorIssue.code}：${lockOrStopDoctorIssue.message}`,
          remediation: isLockIssue
            ? `只读诊断不会清除写锁；请前往左侧「${label}」页点击「核对并安全清理残留锁」执行只读 reconcile 或安全结案。`
            : `请前往左侧「${label}」页核查连接状态或解除平台暂停。`
        }
      }

      if (status.state === 'intervention_required') {
        return {
          id: platform,
          label: `${label}会话与写锁状态`,
          status: 'fail',
          summary: status.interventionReason || '待人工介入处理风控或掉线',
          remediation: `请前往左侧「${label}」页完成安全验证或重新扫码登录。`
        }
      }

      const doctorHealthIssue =
        platform === 'zhilian'
          ? (doctorIssues.find((i) =>
              /MULTI_DEVICE_COLLISION_SUSPECTED|ZHILIAN_ERROR_CIRCUIT_OPEN/i.test(i.code)
            ) ?? null)
          : null

      if (platform === 'zhilian' && (zhilianHealth?.multiDeviceCollision || doctorHealthIssue?.code === MULTI_DEVICE_COLLISION_SUSPECTED_CODE)) {
        const collision = zhilianHealth?.multiDeviceCollision
        return {
          id: platform,
          label: `${label}会话与写锁状态`,
          status: 'warn',
          summary: `${MULTI_DEVICE_COLLISION_SUSPECTED_CODE}：${collision?.message || doctorHealthIssue?.message || '24 小时内检测到多次 401 强制踢线，疑似多设备登录碰撞'}`,
          remediation:
            collision?.remediation ||
            '请立即排查是否在其他电脑/手机/旧脚本登录同一智联账号，保持一机一号专用。'
        }
      }

      if (platform === 'zhilian' && (zhilianHealth?.errorCircuitOpen || doctorHealthIssue?.code === ZHILIAN_ERROR_CIRCUIT_OPEN_CODE)) {
        const circuit = zhilianHealth?.errorCircuitOpen
        return {
          id: platform,
          label: `${label}会话与写锁状态`,
          status: 'warn',
          summary: `${ZHILIAN_ERROR_CIRCUIT_OPEN_CODE}：${circuit?.message || doctorHealthIssue?.message || '智联连续错误保护熔断已开启'}`,
          remediation:
            circuit?.remediation ||
            '当前为防封连续错误保护熔断，无需人工解封；请等待冷却窗口结束后自动恢复。'
        }
      }

      if (status.workspaceWarning) {
        return {
          id: platform,
          label: `${label}会话与写锁状态`,
          status: 'warn',
          summary: `工作区/环境待处理：${status.workspaceWarning.message}`,
          remediation:
            status.workspaceWarning.remediation ||
            `请前往左侧「${label}」页核查登录态与工作区状态。`
        }
      }

      if (isLoggedIn) {
        const modeLabel = status.state === 'ai_running' ? 'AI 托管中' : '人工模式'
        return {
          id: platform,
          label: `${label}会话与写锁状态`,
          status: 'pass',
          summary: `已就绪 · ${modeLabel} (${status.accountName || '已登录'}) · 无残留写锁`
        }
      }

      const suppressedCount = lockInspection?.suppressedMarkReadLocks.length ?? 0
      return {
        id: platform,
        label: `${label}会话与写锁状态`,
        status: 'pass',
        summary:
          suppressedCount > 0
            ? `未登录 · 无阻断写锁（存在 ${suppressedCount} 条可自动清理的死进程 mark-read 记录）`
            : '未登录 · 无残留写锁与急停记录'
      }
    })
  )

  const items: DiagnosticItem[] = [
    {
      id: 'node',
      label: 'Node 24+ 运行时',
      status: nodeCheck.ok ? 'pass' : 'fail',
      summary: nodeCheck.ok
        ? `已就绪 (${nodeCheck.version})`
        : nodeCheck.error || '未检测到 Node >= 24',
      remediation: nodeCheck.ok
        ? undefined
        : '请安装 Node.js >= 24（支持 node:sqlite），或在插件配置中指定 nodeBinaryPath。'
    },
    {
      id: 'liepin_cli',
      label: `recruit-${cliCheck.probePlatform} 协议 CLI`,
      status: cliCheck.ok ? 'pass' : 'fail',
      summary: cliCheck.ok
        ? `已就绪 (${cliCheck.path})`
        : cliCheck.error || `未检测到 recruit-${cliCheck.probePlatform} 协议 CLI`,
      remediation: cliCheck.ok
        ? undefined
        : `请确认 recruitingSkillsPath 指向包含 packages/${cliCheck.probePlatform}/bin/recruit-${cliCheck.probePlatform}.mjs 的目录。`
    },
    {
      id: 'zhiyu',
      label: '知遇设备码授权',
      status: zhiyuAuth.authenticated ? 'pass' : 'warn',
      summary: zhiyuAuth.authenticated
        ? `已授权 (${zhiyuAuth.userName || zhiyuAuth.userId} · ${zhiyuAuth.tokenPreview || '0600 私有凭证'})`
        : zhiyuAuth.error || '尚未完成知遇设备码授权',
      remediation: zhiyuAuth.authenticated
        ? undefined
        : '请打开「知遇平台」Tab 登录 OneID 后点击「设备码授权」。'
    },
    ...(liepinItem ? [liepinItem] : []),
    ...extraPlatformItems
  ]

  if (deps.roundProgressTracker) {
    const telem = await deps.roundProgressTracker.readRecentTelemetry(50).catch(() => null)
    const trackerDiag = deps.roundProgressTracker.getDiagnosticsSummary()
    const ao = trackerDiag.actionOutcomes
    const outcomesText = `主动作成功 ${ao.primarySucceeded}/失败 ${ao.primaryFailed} · 附属标已读 ${ao.sideEffectAutoMarkReadSucceeded}/跳过 ${ao.sideEffectAutoMarkReadSkipped} · 附属导出成功 ${ao.sideEffectOnlineExportCompleted}/延后 ${ao.sideEffectOnlineExportDeferred}/失败 ${ao.sideEffectOnlineExportFailed}`
    if (telem && telem.summary.totalRounds > 0) {
      items.push({
        id: 'round_efficiency_telemetry',
        label: '寻聘轮次效率遥测',
        status: 'pass',
        summary: `近 ${telem.summary.totalRounds} 轮平均打招呼 ${telem.summary.avgGreetsPerRound} 人/轮 · 命中率 ${Math.round(telem.summary.avgHitRate * 100)}% · 平均耗时 ${telem.summary.avgWallSec}s · 零网络拦截无效查附件 ${telem.summary.totalInvalidAttachBlocked} 次 · 活跃投递 ${trackerDiag.activeDeliveriesCount} / 待评估未展示新卡 ${trackerDiag.totalUnshownFreshCards} · ${outcomesText}`
      })
    } else if (
      ao.primarySucceeded +
        ao.primaryFailed +
        ao.sideEffectAutoMarkReadSucceeded +
        ao.sideEffectAutoMarkReadSkipped +
        ao.sideEffectOnlineExportCompleted +
        ao.sideEffectOnlineExportDeferred +
        ao.sideEffectOnlineExportFailed >
      0
    ) {
      items.push({
        id: 'round_efficiency_telemetry',
        label: '寻聘轮次效率遥测',
        status: 'pass',
        summary: `活跃投递 ${trackerDiag.activeDeliveriesCount} / 待评估未展示新卡 ${trackerDiag.totalUnshownFreshCards} · ${outcomesText}`
      })
    }
  }

  if (deps.blockerWatcher) {
    const watcherDiag = deps.blockerWatcher.getDiagnosticsSummary()
    const authEpochEntries = Object.entries(watcherDiag.authEpochBySlot ?? {})
      .map(([k, v]) => `${k}#a${v}`)
      .join(', ')
    const riskEpochEntries = Object.entries(watcherDiag.riskEpochBySlot ?? {})
      .map(([k, v]) => `${k}#r${v}`)
      .join(', ')
    if (
      watcherDiag.suppressedStaleGraceCount > 0 ||
      watcherDiag.activeAlertsCount > 0 ||
      watcherDiag.pendingGraceTimersCount > 0
    ) {
      const epochSummary = [
        authEpochEntries ? `auth代次[${authEpochEntries}]` : '',
        riskEpochEntries ? `risk代次[${riskEpochEntries}]` : ''
      ]
        .filter(Boolean)
        .join(' · ')
      items.push({
        id: 'blocker_watcher_epoch_hygiene',
        label: '告警代次与活跃卡点观测',
        // P2-02: Separate active alert status from pass! Active alerts MUST surface as `warn`!
        status: watcherDiag.activeAlertsCount > 0 ? 'warn' : 'pass',
        summary: `活跃卡点 ${watcherDiag.activeAlertsCount} 条 · 待触发宽限计时器 ${watcherDiag.pendingGraceTimersCount} 个 · 已抑制过期恢复幽灵告警 ${watcherDiag.suppressedStaleGraceCount} 次${epochSummary ? ` · ${epochSummary}` : ''}`
      })
    }
  }

  if (deps.coldStartTurnWatchdog) {
    const csDiag = deps.coldStartTurnWatchdog.getDiagnosticsSummary()
    if (csDiag.timedOutCount > 0 || csDiag.tccBlockedCount > 0 || csDiag.activePreStepTurns > 0) {
      const latest = csDiag.recentIncidents[csDiag.recentIncidents.length - 1]
      items.push({
        id: 'cold_start_turn_guard',
        label: '冷启动会话初始化与 TCC 守卫',
        status: csDiag.tccBlockedCount > 0 || csDiag.timedOutCount > 0 ? 'warn' : 'pass',
        summary: `当前等待首步 ${csDiag.activePreStepTurns} · 超时 ${csDiag.timedOutCount} 次 · 隔离待终止 ${csDiag.pendingTerminationCount} 轮（TCC 阻塞 ${csDiag.tccBlockedCount} 次）· 并发初始化去重 ${csDiag.concurrentInitDeduplicatedCount} 次 · 阻止重试重复外发 ${csDiag.suppressedDuplicateRetries} 次${latest ? ` · 最近事件=${latest.code}` : ''}`,
        remediation: latest?.remediation
      })
    }
  }

  const contentionDetector = deps.detectProfileContention ?? (() => detectDshProfileContention())
  const contentionReport = await contentionDetector().catch(() => null)
  if (contentionReport?.hasContention) {
    items.push({
      id: 'process_contention_guard',
      label: 'DSH 进程与会话写锁竞争巡检',
      status: 'warn',
      summary: contentionReport.summary,
      remediation: contentionReport.remediation
    })
  }

  const redactedRoleTools = deps.getRoleToolDiagnostics
    ? redactRoleToolDiagnostics(deps.getRoleToolDiagnostics())
    : undefined
  if (redactedRoleTools && redactedRoleTools.length > 0) {
    const appliedCount = redactedRoleTools.filter((d) => d.applied).length
    const commissionCount = redactedRoleTools.filter((d) => d.role === 'commission').length
    const commissionAllApplied = redactedRoleTools
      .filter((d) => d.role === 'commission')
      .every((d) => d.applied && d.denyCount >= 59)
    items.push({
      id: 'role_tool_diagnostics',
      label: '角色工具裁剪与隔离诊断（已脱敏）',
      status: commissionCount > 0 && !commissionAllApplied ? 'warn' : 'pass',
      summary: `已观测 ${redactedRoleTools.length} 个会话角色（裁剪生效 ${appliedCount}/${redactedRoleTools.length}${commissionCount > 0 ? `，@xs 隔离 ${commissionAllApplied ? '59/59 正常' : '待核查'}` : ''}）`
    })
  }

  return {
    checkedAt: new Date().toISOString(),
    allPassed: items.every((item) => item.status === 'pass'),
    items,
    ...(redactedRoleTools ? { roleToolDiagnostics: redactedRoleTools } : {})
  }
}

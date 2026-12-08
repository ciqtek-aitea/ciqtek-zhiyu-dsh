import fs from 'node:fs/promises'
import type { DiagnosticItem, DiagnosticReport } from '../../shared/types.js'
import type { ChannelSessionCoordinator } from './channel-coordinator.js'
import type { ConfigStore } from './config-store.js'
import {
  defaultCommandExecutor,
  detectNodeVersion,
  type CommandExecutor,
  type NodeCliRunner
} from './node-cli-runner.js'
import type { ZhiyuClient } from './zhiyu-client.js'

export interface DiagnosticsDependencies {
  configStore: ConfigStore
  zhiyuClient: ZhiyuClient
  channelCoordinator: ChannelSessionCoordinator
  cliRunner?: NodeCliRunner
  executor?: CommandExecutor
}

async function detectLiepinCli(
  cliRunner?: NodeCliRunner
): Promise<{ ok: boolean; path: string | null; error?: string }> {
  if (!cliRunner) {
    return {
      ok: false,
      path: null,
      error: '未配置 recruit-liepin CLI 执行器'
    }
  }
  const entry = await cliRunner.resolveCliEntryPath()
  try {
    await fs.access(entry)
    return { ok: true, path: entry }
  } catch {
    return {
      ok: false,
      path: entry,
      error: `未找到 recruit-liepin 协议 CLI 入口：${entry}`
    }
  }
}

export async function runRecruitingDiagnostics(
  deps: DiagnosticsDependencies
): Promise<DiagnosticReport> {
  const executor = deps.executor ?? defaultCommandExecutor
  const config = await deps.configStore.getConfig()

  const [nodeCheck, cliCheck, zhiyuAuth] = await Promise.all([
    detectNodeVersion(config.nodeBinaryPath || 'node', executor),
    detectLiepinCli(deps.cliRunner),
    deps.zhiyuClient.getAuthStatus(false)
  ])

  const workspaceReady = nodeCheck.ok
    ? await deps.channelCoordinator
        .ensureLiepinWorkspaceReady(config.hrWorkspace, { autoBindIfSessionPresent: false })
        .catch(() => null)
    : null

  const liepinStatus = deps.channelCoordinator.getStatus('liepin')
  const liepinWarning = liepinStatus.workspaceWarning
  const wsErrorMessage = workspaceReady?.errorMessage || liepinWarning?.message || null
  const wsRemediation = workspaceReady?.remediation || liepinWarning?.remediation

  const liepinDiagStatus: DiagnosticItem['status'] =
    liepinStatus.state === 'intervention_required'
      ? 'fail'
      : wsErrorMessage
        ? 'warn'
        : liepinStatus.state === 'human_gui' || liepinStatus.state === 'ai_running'
          ? 'pass'
          : 'warn'

  const liepinSummary =
    liepinStatus.state === 'intervention_required'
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
      : wsRemediation ||
        '请打开右侧「招聘渠道浏览器」猎聘 Tab 完成扫码登录并点击「单向同步登录态」。'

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
      label: 'recruit-liepin 协议 CLI',
      status: cliCheck.ok ? 'pass' : 'fail',
      summary: cliCheck.ok
        ? `已就绪 (${cliCheck.path})`
        : cliCheck.error || '未检测到 recruit-liepin 协议 CLI',
      remediation: cliCheck.ok
        ? undefined
        : '请确认 recruitingSkillsPath 指向包含 packages/liepin/bin/recruit-liepin.mjs 的目录。'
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
    {
      id: 'liepin',
      label: '猎聘会话与互斥通道',
      status: liepinDiagStatus,
      summary: liepinSummary,
      remediation: liepinRemediation
    }
  ]

  return {
    checkedAt: new Date().toISOString(),
    allPassed: items.every((item) => item.status === 'pass'),
    items
  }
}

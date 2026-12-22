import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

export const DSH_PROFILE_CONTENTION_DETECTED_CODE = 'DSH_PROFILE_CONTENTION_DETECTED'

export interface DetectedDshProcessEntry {
  readonly pid: number
  readonly ppid: number
  readonly profile: string | null
  readonly port: number | null
  readonly kind: 'desktop_host' | 'competing_profile' | 'ds_bot'
  readonly commandSummary: string
}

export interface ProcessContentionReport {
  readonly checkedAt: string
  readonly hasContention: boolean
  readonly code: string | null
  readonly currentPid: number
  readonly expectedProfile: string
  readonly competingProfiles: readonly DetectedDshProcessEntry[]
  readonly duplicateDesktopHosts: readonly DetectedDshProcessEntry[]
  readonly summary: string
  readonly remediation?: string
}

export interface DetectDshProfileContentionOptions {
  readonly currentPid?: number
  readonly expectedProfile?: string
  readonly listProcesses?: () => Promise<string>
  readonly now?: () => number
}

function extractFlagValue(command: string, flag: string): string | null {
  const re = new RegExp(`(?:^|\\s)${flag}(?:=|\\s+)([^\\s"']+)`, 'i')
  const match = re.exec(command)
  return match?.[1]?.trim() || null
}

function sanitizeCommandSummary(command: string): string {
  // Never leak tokens, env values, or home paths — keep only executable role + profile/port flags
  const lower = command.toLowerCase()
  const parts: string[] = []
  if (lower.includes('dsh-desktop-host')) parts.push('dsh-desktop-host')
  else if (/\bds-bot\b/i.test(command)) parts.push('ds-bot')
  else parts.push('dsh-host')
  const profile = extractFlagValue(command, '--profile')
  if (profile) parts.push(`--profile=${profile}`)
  const port = extractFlagValue(command, '--port')
  if (port && /^\d+$/.test(port)) parts.push(`--port=${port}`)
  return parts.join(' ')
}

/**
 * Pure parser for `ps -axo pid=,ppid=,command=` output identifying DSH host/bot processes
 * that share `~/.dsh/storages/schedule.json` & `~/.dsh/sessions/`.
 */
export function parseDshHostProcessList(
  psOutput: string,
  options: { currentPid?: number; expectedProfile?: string } = {}
): {
  desktopHosts: DetectedDshProcessEntry[]
  competingProfiles: DetectedDshProcessEntry[]
} {
  const expectedProfile = (options.expectedProfile ?? 'desktop').trim().toLowerCase()
  const desktopHosts: DetectedDshProcessEntry[] = []
  const competingProfiles: DetectedDshProcessEntry[] = []

  for (const rawLine of psOutput.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line) continue
    const m = /^(\d+)\s+(\d+)\s+(.+)$/.exec(line)
    if (!m) continue
    const pid = Number(m[1])
    const ppid = Number(m[2])
    const cmd = m[3].trim()
    if (!Number.isInteger(pid) || pid <= 0) continue

    const isDshHost =
      /dsh-desktop-host/i.test(cmd) ||
      (/(?:^|\s|\/)ds-bot(?:\s|$)/i.test(cmd) && /--profile/i.test(cmd))
    if (!isDshHost) continue
    // Ignore transient grep/shell wrappers
    if (/^\s*(?:grep|rg|pgrep)\b/i.test(cmd)) continue

    const rawProfile = extractFlagValue(cmd, '--profile')
    const profile = rawProfile ? rawProfile.toLowerCase() : null
    const rawPort = extractFlagValue(cmd, '--port')
    const port = rawPort && /^\d+$/.test(rawPort) ? Number(rawPort) : null
    const isDsBot = /(?:^|\s|\/)ds-bot(?:\s|$)/i.test(cmd)

    if (profile && profile !== expectedProfile) {
      competingProfiles.push({
        pid,
        ppid,
        profile,
        port,
        kind: isDsBot ? 'ds_bot' : 'competing_profile',
        commandSummary: sanitizeCommandSummary(cmd)
      })
    } else if (!profile && isDsBot) {
      competingProfiles.push({
        pid,
        ppid,
        profile: 'unknown',
        port,
        kind: 'ds_bot',
        commandSummary: sanitizeCommandSummary(cmd)
      })
    } else if (profile === expectedProfile || (!profile && /dsh-desktop-host/i.test(cmd))) {
      desktopHosts.push({
        pid,
        ppid,
        profile: profile ?? expectedProfile,
        port,
        kind: 'desktop_host',
        commandSummary: sanitizeCommandSummary(cmd)
      })
    }
  }

  return { desktopHosts, competingProfiles }
}

async function defaultListProcesses(): Promise<string> {
  if (process.platform === 'win32') return ''
  const { stdout } = await execFileAsync('ps', ['-axo', 'pid=,ppid=,command='], {
    timeout: 2_000,
    maxBuffer: 2 * 1024 * 1024
  })
  return stdout
}

/**
 * Read-only detection of competing DSH profile instances (e.g. legacy `dsbot-trial`) or duplicate
 * `desktop` hosts sharing `~/.dsh`. Strictly observational: NEVER terminates processes automatically.
 */
export async function detectDshProfileContention(
  options: DetectDshProfileContentionOptions = {}
): Promise<ProcessContentionReport> {
  const nowMs = (options.now ?? Date.now)()
  const currentPid = options.currentPid ?? process.pid
  const expectedProfile = (options.expectedProfile ?? 'desktop').trim().toLowerCase()
  const listFn = options.listProcesses ?? defaultListProcesses

  let psOutput = ''
  try {
    psOutput = await listFn()
  } catch {
    return {
      checkedAt: new Date(nowMs).toISOString(),
      hasContention: false,
      code: 'DSH_PROFILE_CHECK_UNAVAILABLE',
      currentPid,
      expectedProfile,
      competingProfiles: [],
      duplicateDesktopHosts: [],
      summary: '进程竞争只读巡检跳过（无法枚举本机进程列表）。'
    }
  }

  const parsed = parseDshHostProcessList(psOutput, { currentPid, expectedProfile })
  // Exclude parent/child helper pairs where ppid is another listed desktop host PID
  const desktopPidSet = new Set(parsed.desktopHosts.map((e) => e.pid))
  const topLevelDesktopHosts = parsed.desktopHosts.filter((e) => !desktopPidSet.has(e.ppid))
  const duplicateDesktopHosts = topLevelDesktopHosts.length > 1 ? topLevelDesktopHosts : []
  const competingProfiles = parsed.competingProfiles
  const hasContention = competingProfiles.length > 0 || duplicateDesktopHosts.length > 0

  const parts: string[] = []
  if (competingProfiles.length > 0) {
    const desc = competingProfiles
      .map((p) => `${p.profile ?? 'unknown'}(pid=${p.pid}${p.port ? `,port=${p.port}` : ''})`)
      .join(', ')
    parts.push(`检测到 ${competingProfiles.length} 个竞争 DSH 实例 [${desc}] 与主进程共享 ~/.dsh 会话与定时任务锁`)
  }
  if (duplicateDesktopHosts.length > 0) {
    const desc = duplicateDesktopHosts.map((p) => `pid=${p.pid}`).join(', ')
    parts.push(`检测到 ${duplicateDesktopHosts.length} 个重复 ${expectedProfile} 宿主进程 [${desc}]`)
  }

  return {
    checkedAt: new Date(nowMs).toISOString(),
    hasContention,
    code: hasContention ? DSH_PROFILE_CONTENTION_DETECTED_CODE : null,
    currentPid,
    expectedProfile,
    competingProfiles,
    duplicateDesktopHosts,
    summary: hasContention
      ? parts.join('；')
      : `未发现同机竞争 DSH profile 或重复 ${expectedProfile} 宿主实例。`,
    remediation: hasContention
      ? '请先确认竞争实例无活跃 CLI 任务、无未决外发写锁后，使用正常退出信号（SIGTERM）清理废弃实例，严禁按 PID 盲杀或使用 kill -9，也不要停止生产主进程。'
      : undefined
  }
}

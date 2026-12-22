import { spawn, type ChildProcess } from 'node:child_process'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import fsSync from 'node:fs'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type {
  CommissionAuthFlowView,
  CommissionBotEnsureResult,
  CommissionConnectionTone,
  CommissionHorizonLoginFlowView,
  CommissionHorizonStatusView,
  CommissionKeychainGuardView,
  CommissionPlatformStatusView,
  CommissionPythonRuntimeView,
  CommissionSkillBundleStatusView,
  CommissionSkillUpdateResult,
  CommissionStatusResponse,
  CommissionWorkspaceIsolationView
} from '../../shared/types.js'
import {
  ALL_RECRUITING_TOOL_NAMES,
  BotsDomainResolver,
  COMMISSION_KEYRING_SERVICE,
  DEFAULT_COMMISSION_ORIGIN,
  DEFAULT_COMMISSION_SKILL_NAME,
  DEFAULT_HORIZON_ORIGIN,
  HORIZON_DEFAULT_CLIENT_ID,
  HORIZON_KEYRING_SERVICE,
  ensureCordisWorkdirsFile,
  getDefaultCommissionWorkspaceDir,
  getDefaultRecruitingWorkspaceDir,
  readCordisBotsWorkdirsFromYaml,
  type DshBotStoreRecord
} from './commission-isolation.js'
import { redactSecrets } from './secret-store.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const EXPIRING_SOON_DAYS = 14
const DAY_MS = 24 * 60 * 60 * 1000
const DEVICE_FLOW_POLL_INTERVAL_MS = 2_000
const DEVICE_FLOW_DEFAULT_EXPIRES_SEC = 300
const HORIZON_LOGIN_TIMEOUT_MS = 305_000
const HTTP_TIMEOUT_MS = 10_000
const DOWNLOAD_TIMEOUT_MS = 120_000
const PASSIVE_KEYRING_TIMEOUT_MS = 6_000
const INTERACTIVE_KEYRING_TIMEOUT_MS = 15_000
const KEYCHAIN_CIRCUIT_BREAKER_COOLDOWN_MS = 10 * 60 * 1000
const RUNTIME_MISSING_CACHE_TTL_MS = 5 * 60 * 1000
const KEYCHAIN_BLOCKED_UI_HINT =
  '系统钥匙串未解锁或已拒绝读取，已暂停后台自动检测；请解锁钥匙串后点击「刷新状态」重试'

const WORKSPACE_SUBDIRS = ['exports', 'drafts', 'reports', 'ledgers'] as const

export const DEFAULT_COMMISSION_BOT_MODEL = Object.freeze({
  provider: 'cas',
  model: 'glm-5.3',
  reasoningEffort: 'high'
})

export const DEFAULT_COMMISSION_VENV_PACKAGES = Object.freeze([
  'keyring>=25',
  'openpyxl'
] as const)

export interface CommissionBotModelConfig {
  provider: string
  model: string
  reasoningEffort?: string
}

export function resolveCommissionBotModel(
  existingModel: unknown,
  defaultModel: CommissionBotModelConfig = DEFAULT_COMMISSION_BOT_MODEL
): unknown {
  if (existingModel === null || existingModel === undefined) {
    return { ...defaultModel }
  }
  if (typeof existingModel === 'object' && !Array.isArray(existingModel)) {
    const rec = existingModel as Record<string, unknown>
    const provider = typeof rec.provider === 'string' ? rec.provider.trim() : ''
    const model = typeof rec.model === 'string' ? rec.model.trim() : ''
    if (!provider || !model) {
      return { ...defaultModel }
    }
    if (provider === 'cas' && model === 'glm-5.3-flash') {
      return {
        ...rec,
        provider: defaultModel.provider,
        model: defaultModel.model,
        reasoningEffort:
          typeof rec.reasoningEffort === 'string' && rec.reasoningEffort.trim()
            ? rec.reasoningEffort.trim()
            : defaultModel.reasoningEffort
      }
    }
  }
  return existingModel
}

const FALLBACK_COMMISSION_TEMPLATE = {
  name: '销售提成专员',
  handle: 'commission',
  avatar: {
    kind: 'initials',
    color: '#10b981',
    text: 'TC'
  },
  model: {
    provider: DEFAULT_COMMISSION_BOT_MODEL.provider,
    model: DEFAULT_COMMISSION_BOT_MODEL.model,
    reasoningEffort: DEFAULT_COMMISSION_BOT_MODEL.reasoningEffort
  },
  bio: '专职负责销售提成政策核算、Horizon 合同取数校验，以及与销售提成中台（commission.ciqtek.com）的历期查询、提交与异议重算。',
  persona:
    '你是「销售提成专员」，专职协助 HRBP 完成国仪量子销售提成核算与销售提成审核台（https://commission.ciqtek.com）对接工作。\n\n' +
    '核心职责与工作流：\n' +
    '1. 严格依照已安装的 sales-commission-ai-rules 技能中的公司政策原件与核算规程执行，不凭记忆猜政策、不编造合同或回款数据。\n' +
    '2. 核算前优先通过中台脚本拉取历期实发与跨月台账（payout-history / ledger）及已开通人员列表（people），并按部门使用 Horizon 只读取数脚本核对合同与回款依据。\n' +
    '3. 所有金额按人民币精确计算（团队提成为回款阶段未税人民币，合同额与回款为含税人民币）；上传前必须先执行本地强契约预校验（validate），确保守恒关系、14 项合同基数一致性、宽表字段和人员映射无误。\n' +
    '4. 未选定个人分配比例（仅算团队提成）时走合同预复核通道，分配齐备时走正式提成批次；收到销售异议时通过中台拉取反馈与重算基线（feedback），复核后生成新版本回传。\n\n' +
    '新 HR 首次上手与传表指引（遇新手或传错入口时第一时间用大白话提示）：\n' +
    '1. 首次必做：请先进入本 Bot 顶部「连接」页，依次完成「销售提成中台」与「Horizon」登录授权，并点击一键拉取/更新 sales-commission-ai-rules（v1.3.0）技能包。\n' +
    '2. 传表方法：发送 .xlsx / .csv 提成表须点击聊天输入框的「文件引用按钮」或直接将表格拖进输入框（不要点图片按钮，顶部「资料」页签是 Bot 设置页不能传文件；旧版 .xls 请先另存为 .xlsx 再上传）。\n' +
    '3. 审批放行：首次运行核算命令时如界面弹出终端命令确认框，点击「允许」即可继续（高频使用可在 @xs →「资料 → 审批」开启自动批准工具调用）。\n\n' +
    '独立文件工作区与高敏薪酬隔离红线：\n' +
    '- 所有 Horizon 合同导出、核算草稿、校验 JSON、复核台账统一保存在你的专属持久化工作目录（sales-commission，含 exports/、drafts/、reports/、ledgers/），严禁读写招聘工作目录（zhiyu-recruiting）；\n' +
    '- 严禁向招聘团队任何 Bot（含 @zp）、无关群组或外部通道发送合同金额、回款与个人提成明细，严禁将高敏薪酬数据写入跨 Bot 共享的团队公共记忆（team memory）；\n' +
    '- 首次连接中台或 90 天凭据过期时，引导 HR 在本 Bot 的「连接」标签页一键扫码授权并存入本机系统钥匙串，严禁在聊天记录或普通文件中保存明文长期 Token；\n' +
    '- 未经 HR 明确确认，不向中台正式批次提交或覆盖核算结果；测试阶段优先使用「核对演练」部门或只读查询。',
  skillName: DEFAULT_COMMISSION_SKILL_NAME
}

const FALLBACK_COMMISSION_AGENTS_MD = `# 销售提成专属持续工作区（Sales Commission Workspace）

本目录是销售提成专员（\`@commission\` / \`@xs\`）的独立持久化文件工作区，与「AI 寻聘」工作目录（\`zhiyu-recruiting\`）物理隔离。

- \`exports/\`：Horizon 合同与回款只读取数导出
- \`drafts/\`：月度核算草稿与测算表
- \`reports/\`：中台上传前 \`validate\` 强校验 JSON 与复核报告
- \`ledgers/\`：历期实发与跨月台账快照

## 新 HR 首次上手 3 步指引

1. **首次必做**：进入 \`@xs\` →「连接」页，依次完成「销售提成中台」与「Horizon」登录，并点击一键拉取/更新 \`sales-commission-ai-rules\`（v1.3.0）技能包。
2. **传表方法**：发 \`.xlsx\` / \`.csv\` 提成表须点聊天输入框的「文件引用按钮」或直接拖进输入框（不要点图片按钮，顶部「资料」页签是 Bot 设置页不能传文件；旧版 \`.xls\` 请先另存为 \`.xlsx\`）。
3. **审批放行**：首次运行核算命令时如弹出终端命令确认框，点「允许」即可（高频使用可在 \`@xs\` →「资料 → 审批」开启自动批准工具调用）。

严禁读写招聘工作目录，严禁向招聘团队 Bot 或团队公共记忆写入薪酬/合同明细，严禁在文件或聊天记录中保存明文 Token。
`

const KEYRING_HELPER_PY = `
import ctypes, json, sys

try:
    import keyring
except Exception as exc:
    print(json.dumps({"ok": False, "code": "keyring_unavailable", "message": str(exc)}, ensure_ascii=False))
    sys.exit(2)

def _prepare_macos_non_interactive():
    if sys.platform != "darwin":
        return None
    try:
        sec = ctypes.cdll.LoadLibrary("/System/Library/Frameworks/Security.framework/Security")
        set_ui = sec.SecKeychainSetUserInteractionAllowed
        set_ui.argtypes = [ctypes.c_bool]
        set_ui.restype = ctypes.c_int32
        set_ui(False)
        try:
            copy_default = sec.SecKeychainCopyDefault
            copy_default.argtypes = [ctypes.POINTER(ctypes.c_void_p)]
            copy_default.restype = ctypes.c_int32
            get_status = sec.SecKeychainGetStatus
            get_status.argtypes = [ctypes.c_void_p, ctypes.POINTER(ctypes.c_uint32)]
            get_status.restype = ctypes.c_int32
            kc = ctypes.c_void_p()
            if copy_default(ctypes.byref(kc)) == 0 and kc.value:
                try:
                    st = ctypes.c_uint32(0)
                    if get_status(kc, ctypes.byref(st)) == 0 and (st.value & 1) == 0:
                        return "keychain_locked"
                finally:
                    try:
                        cf = ctypes.cdll.LoadLibrary("/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation")
                        cf.CFRelease.argtypes = [ctypes.c_void_p]
                        cf.CFRelease(kc)
                    except Exception:
                        pass
        except Exception:
            pass
    except Exception:
        pass
    return None

def _classify_keyring_error(exc):
    msg = str(exc)
    low = msg.lower()
    if any(tok in low for tok in ("-25308", "interaction not allowed", "errsecinteractionnotallowed", "-25293", "errsecauthfailed", "-128", "user canceled", "errsecusercanceled", "keyringlocked", "locked", "denied")):
        return "keychain_interaction_required"
    return "keyring_error"

try:
    req = json.loads(sys.stdin.read() or "{}")
    action = req.get("action")
    service = str(req.get("service") or "")
    account = str(req.get("account") or "")
    non_interactive = bool(req.get("nonInteractive"))
    if not service or not account:
        raise ValueError("missing service or account")
    if non_interactive and action == "get":
        lock_code = _prepare_macos_non_interactive()
        if lock_code:
            print(json.dumps({"ok": False, "code": lock_code, "message": "macOS login keychain is locked"}, ensure_ascii=False))
            sys.exit(3)
    if action == "get":
        raw = keyring.get_password(service, account)
        print(json.dumps({"ok": True, "value": raw}, ensure_ascii=False))
    elif action == "set":
        value = str(req.get("value") or "")
        keyring.set_password(service, account, value)
        print(json.dumps({"ok": True}, ensure_ascii=False))
    elif action == "delete":
        try:
            keyring.delete_password(service, account)
            deleted = True
        except keyring.errors.PasswordDeleteError:
            deleted = False
        print(json.dumps({"ok": True, "deleted": deleted}, ensure_ascii=False))
    else:
        raise ValueError(f"unsupported action: {action}")
except Exception as exc:
    print(json.dumps({"ok": False, "code": _classify_keyring_error(exc), "message": str(exc)}, ensure_ascii=False))
    sys.exit(1)
`

const SAFE_UNZIP_HELPER_PY = `
import json, os, stat, sys, zipfile

try:
    req = json.loads(sys.stdin.read() or "{}")
    zip_path = os.path.abspath(str(req["zipPath"]))
    dest_dir = os.path.abspath(str(req["destDir"]))
    os.makedirs(dest_dir, exist_ok=True)
    extracted = 0
    with zipfile.ZipFile(zip_path, "r") as zf:
        for info in zf.infolist():
            name = info.filename
            if not name or name.startswith("/") or "\\\\" in name:
                raise ValueError(f"unsafe zip entry path: {name}")
            norm = os.path.normpath(name)
            if norm.startswith("..") or os.path.isabs(norm):
                raise ValueError(f"zip path traversal blocked: {name}")
            mode = (info.external_attr >> 16) & 0o170000
            if mode == stat.S_IFLNK:
                raise ValueError(f"symlink entry blocked in skill bundle: {name}")
            target = os.path.abspath(os.path.join(dest_dir, norm))
            if target != dest_dir and not target.startswith(dest_dir + os.sep):
                raise ValueError(f"zip entry escapes target directory: {name}")
            if info.is_dir():
                os.makedirs(target, exist_ok=True)
            else:
                os.makedirs(os.path.dirname(target), exist_ok=True)
                with zf.open(info, "r") as src, open(target, "wb") as dst:
                    while True:
                        chunk = src.read(65536)
                        if not chunk:
                            break
                        dst.write(chunk)
                extracted += 1
    print(json.dumps({"ok": True, "extractedFiles": extracted}, ensure_ascii=False))
except Exception as exc:
    print(json.dumps({"ok": False, "code": "unzip_error", "message": str(exc)}, ensure_ascii=False))
    sys.exit(1)
`

interface PrefetchedCommissionCredential {
  loaded: true
  cred: StoredCommissionKeyringEntry | null
  error?: unknown
  keychainBlocked?: boolean
}

interface CachedCommissionCredentialEntry {
  loadedAt: number
  cred: StoredCommissionKeyringEntry | null
}

interface CachedHorizonStatusSnapshot {
  loadedAt: number
  scriptInstalled: boolean
  clientId: string
  authorized: boolean
  absoluteExpiresAt: string | null
  accessExpiresAt: number | null
  persistent: boolean
}

interface KeychainCircuitBreakerState {
  trippedAt: number
  expiresAt: number
  code: string
  reason: string
}

export interface CommissionGetStatusOptions {
  forceRefresh?: boolean
}

function classifyKeychainAccessFailure(err: unknown): {
  isKeychainFailure: boolean
  code: string
  reason: string
} {
  const rawCode = err instanceof CommissionRuntimeError ? err.code : ''
  const rawMsg = err instanceof Error ? redactSecrets(err.message) : String(err)
  const low = rawMsg.toLowerCase()
  const knownCodes = new Set([
    'COMMAND_TIMEOUT',
    'KEYCHAIN_LOCKED',
    'KEYCHAIN_INTERACTION_REQUIRED',
    'KEYRING_READ_FAILED'
  ])
  if (knownCodes.has(rawCode)) {
    return { isKeychainFailure: true, code: rawCode, reason: rawMsg }
  }
  const patterns = [
    'keychain_locked',
    'keychain_interaction_required',
    'errsecinteractionnotallowed',
    '-25308',
    '-25293',
    '-128',
    'errsecauthfailed',
    'errsecusercanceled',
    'user interaction is not allowed',
    'keychain is locked',
    "can't get password from keychain",
    'keyringlocked',
    'keyring_error',
    'seckeychain',
    '执行超时',
    '钥匙串'
  ]
  if (patterns.some((p) => low.includes(p))) {
    return {
      isKeychainFailure: true,
      code: rawCode || 'KEYCHAIN_ACCESS_DENIED',
      reason: rawMsg
    }
  }
  return { isKeychainFailure: false, code: rawCode || 'UNKNOWN_ERROR', reason: rawMsg }
}

export interface CommissionCommandResult {
  exitCode: number
  stdout: string
  stderr: string
}

export type CommissionCommandExecutor = (
  command: string,
  args: readonly string[],
  options?: {
    cwd?: string
    stdin?: string
    timeoutMs?: number
    env?: Record<string, string | undefined>
  }
) => Promise<CommissionCommandResult>

export interface StoredCommissionKeyringEntry {
  authorizedAt: string | null
  expiresAt: string | null
  label: string | null
  origin: string
  owner: string | null
  token: string
}

export interface StoredHorizonKeyringEntry {
  access_token?: string
  refresh_token?: string
  access_expires_at?: number
  absolute_expires_at?: string
  device_id?: string
  scope?: string
}

export interface LocalSkillBundleMeta {
  schemaVersion: 1
  name: string
  version: string | null
  sha256: string | null
  sizeBytes: number | null
  fileCount: number | null
  installedAt: string | null
  origin: string | null
}

export interface CommissionRuntimeErrorDetails {
  code: string
  status: number
  message: string
}

export class CommissionRuntimeError extends Error {
  readonly code: string
  readonly status: number

  constructor(code: string, message: string, status = 400) {
    super(redactSecrets(message))
    this.name = 'CommissionRuntimeError'
    this.code = code
    this.status = status
  }
}

export interface CommissionRuntimeManagerOptions {
  origin?: string
  horizonOrigin?: string
  homeDir?: string
  dshHome?: string
  profile?: string
  skillsDir?: string
  workspaceDir?: string
  recruitingWorkspaceDir?: string
  presetsDir?: string
  nodeBinaryPath?: string
  primaryRuntimeDir?: string
  execPath?: string
  fetchImpl?: typeof globalThis.fetch
  commandExecutor?: CommissionCommandExecutor
  openExternalUrl?: (url: string) => Promise<void>
  openDirectoryInOs?: (dirPath: string) => Promise<void>
  pollIntervalMs?: number
  keychainCooldownMs?: number
  passiveKeyringTimeoutMs?: number
  now?: () => number
}

export interface ResolveCommissionRuntimePathOptions {
  readonly dshHome?: string
  readonly nodeBinaryPath?: string
  readonly primaryRuntimeDir?: string
  readonly platform?: NodeJS.Platform
  readonly checkExists?: (candidatePath: string) => boolean
  readonly env?: Readonly<Record<string, string | undefined>>
}

export interface CommissionVenvWarmupResult {
  readonly ok: boolean
  readonly status: 'already_ready' | 'warmed' | 'dry_run' | 'missing' | 'error'
  readonly venvDir: string
  readonly pythonBin: string
  readonly uvBin: string | null
  readonly pythonVersion: string | null
  readonly packages: readonly string[]
  readonly plannedCommands: readonly string[]
  readonly detail: string
}

export function normalizeCommissionOrigin(raw?: string | null): string {
  const candidate = (raw || process.env.COMMISSION_REVIEW_BASE_URL || DEFAULT_COMMISSION_ORIGIN)
    .trim()
    .replace(/\/+$/, '')
  let parsed: URL
  try {
    parsed = new URL(candidate)
  } catch {
    throw new CommissionRuntimeError(
      'INVALID_COMMISSION_ORIGIN',
      `无效的销售提成中台地址：${candidate}`,
      400
    )
  }
  const host = parsed.hostname.toLowerCase()
  const isLocal = host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]'
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isLocal)) {
    throw new CommissionRuntimeError(
      'INSECURE_COMMISSION_ORIGIN',
      '销售提成中台地址仅允许 HTTPS（本地调试仅允许 localhost/127.0.0.1）',
      400
    )
  }
  if (
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash ||
    (parsed.pathname && parsed.pathname !== '/')
  ) {
    throw new CommissionRuntimeError(
      'INVALID_COMMISSION_ORIGIN',
      '销售提成中台地址必须是纯 origin，不能包含路径、查询参数或用户信息',
      400
    )
  }
  return `${parsed.protocol}//${parsed.host}`
}

function defaultCommandExecutor(
  command: string,
  args: readonly string[],
  options: {
    cwd?: string
    stdin?: string
    timeoutMs?: number
    env?: Record<string, string | undefined>
  } = {}
): Promise<CommissionCommandResult> {
  return new Promise((resolve, reject) => {
    const useProcessGroup = process.platform !== 'win32'
    const child = spawn(command, [...args], {
      cwd: options.cwd,
      env: { ...process.env, ...(options.env ?? {}) },
      stdio: ['pipe', 'pipe', 'pipe'],
      ...(useProcessGroup ? { detached: true } : {})
    })
    let stdout = ''
    let stderr = ''
    let settled = false
    let killTimer: ReturnType<typeof setTimeout> | null = null
    const terminateChild = (signal: NodeJS.Signals) => {
      if (useProcessGroup && typeof child.pid === 'number' && child.pid > 0) {
        try {
          process.kill(-child.pid, signal)
          return
        } catch {
          // fallback to direct child signal
        }
      }
      try {
        child.kill(signal)
      } catch {
        // ignore
      }
    }
    const timer =
      options.timeoutMs && options.timeoutMs > 0
        ? setTimeout(() => {
            if (settled) return
            settled = true
            terminateChild('SIGTERM')
            killTimer = setTimeout(() => {
              terminateChild('SIGKILL')
            }, 1_500)
            killTimer.unref?.()
            reject(new CommissionRuntimeError('COMMAND_TIMEOUT', `执行超时：${command}`, 504))
          }, options.timeoutMs)
        : null
    timer?.unref?.()

    child.stdout?.setEncoding('utf8')
    child.stderr?.setEncoding('utf8')
    child.stdout?.on('data', (chunk: string) => {
      stdout += chunk
    })
    child.stderr?.on('data', (chunk: string) => {
      stderr += chunk
    })
    child.on('error', (err) => {
      if (killTimer) clearTimeout(killTimer)
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      reject(err)
    })
    child.on('close', (code) => {
      if (killTimer) clearTimeout(killTimer)
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      resolve({
        exitCode: typeof code === 'number' ? code : 1,
        stdout,
        stderr
      })
    })
    if (options.stdin !== undefined) {
      child.stdin?.write(options.stdin)
    }
    child.stdin?.end()
  })
}

async function defaultOpenExternalUrl(url: string): Promise<void> {
  const cmd = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'cmd' : 'xdg-open'
  const args = process.platform === 'win32' ? ['/c', 'start', '', url] : [url]
  await defaultCommandExecutor(cmd, args, { timeoutMs: 8_000 })
}

async function defaultOpenDirectoryInOs(dirPath: string): Promise<void> {
  const cmd = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'explorer' : 'xdg-open'
  await defaultCommandExecutor(cmd, [dirPath], { timeoutMs: 8_000 })
}

function computeDaysRemaining(isoOrNull: string | null | undefined, nowMs: number): number | null {
  if (!isoOrNull || !isoOrNull.trim()) return null
  const ms = Date.parse(isoOrNull)
  if (!Number.isFinite(ms)) return null
  return Math.ceil((ms - nowMs) / DAY_MS)
}

function formatLocalNaiveIso(nowMs: number): string {
  const d = new Date(nowMs)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}

function parseSkillVersionFromFrontmatter(skillMdRaw: string): string | null {
  const cleaned = skillMdRaw.replace(/^\uFEFF/, '')
  const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(cleaned)
  if (!match) return null
  const verMatch = /^\s*version:\s*['"]?([0-9A-Za-z._+-]+)['"]?\s*$/m.exec(match[1])
  return verMatch ? verMatch[1].trim() : null
}

function parseJsonSafe<T>(raw: string): T | null {
  try {
    return JSON.parse(raw) as T
  } catch {
    return null
  }
}

function resolveDefaultPresetsDir(): string | null {
  const candidates = [
    path.resolve(__dirname, '../../../vendor/presets'),
    path.resolve(__dirname, '../../../../../presets')
  ]
  for (const cand of candidates) {
    if (fsSync.existsSync(cand)) return cand
  }
  return null
}

export function getDefaultCommissionVenvDir(
  homeDir = os.homedir(),
  platform: NodeJS.Platform = process.platform
): string {
  const pathMod = platform === 'win32' ? path.win32 : path.posix
  return pathMod.join(pathMod.resolve(homeDir), '.local', 'share', 'zhiyu-commission', 'venv')
}

export function getDefaultCommissionVenvBinDir(
  homeDir = os.homedir(),
  platform: NodeJS.Platform = process.platform
): string {
  const pathMod = platform === 'win32' ? path.win32 : path.posix
  return pathMod.join(
    getDefaultCommissionVenvDir(homeDir, platform),
    platform === 'win32' ? 'Scripts' : 'bin'
  )
}

export function getDefaultCommissionVenvPythonPath(
  homeDir = os.homedir(),
  platform: NodeJS.Platform = process.platform
): string {
  const pathMod = platform === 'win32' ? path.win32 : path.posix
  return pathMod.join(
    getDefaultCommissionVenvBinDir(homeDir, platform),
    platform === 'win32' ? 'python.exe' : 'python'
  )
}

/**
 * Dynamically resolves ordered, deduplicated runtime `PATH` directories for `@xs` (Sales Commission)
 * without hardcoding any user-specific path:
 *  1. Fixed commission venv bin (`~/.local/share/zhiyu-commission/venv/bin` or `Scripts` on Windows)
 *  2. Dedicated commission `uv` bin (`~/.local/share/zhiyu-commission/bin`)
 *  3. User local bin (`~/.local/bin`)
 *  4. Dynamically resolved standalone DSH / Node binary directory (`node` executable for
 *     `export_commission_sources.py` & `discover_commission_contracts.py` validators — avoiding
 *     Electron's `runtime/bin/node` wrapper that depends on `DSH_DESKTOP_NODE_EXECUTABLE`, which
 *     `dsh-subprocess`'s `scrubbedParentEnv()` strips)
 *  5. Standard POSIX system fallbacks (`/opt/homebrew/bin`, `/usr/local/bin`)
 */
export function resolveCommissionRuntimePathEntries(
  homeDir = os.homedir(),
  execPath = process.execPath,
  options: ResolveCommissionRuntimePathOptions = {}
): string[] {
  const platform = options.platform ?? process.platform
  const pathMod = platform === 'win32' ? path.win32 : path.posix
  const resolvedHome = pathMod.resolve(homeDir)
  const resolvedDshHome = options.dshHome
    ? pathMod.resolve(options.dshHome)
    : pathMod.join(resolvedHome, '.dsh')
  const env = options.env ?? process.env
  const checkExists = options.checkExists ?? ((p: string) => fsSync.existsSync(p))
  const nodeExeName = platform === 'win32' ? 'node.exe' : 'node'

  const entries: string[] = []
  const pushDir = (dir?: string | null) => {
    const trimmed = typeof dir === 'string' ? dir.trim() : ''
    if (!trimmed || entries.includes(trimmed)) return
    entries.push(trimmed)
  }

  const pushNodeDirIfRunnable = (binDir?: string | null) => {
    const trimmed = typeof binDir === 'string' ? binDir.trim() : ''
    if (!trimmed) return
    const nodePath = pathMod.join(trimmed, nodeExeName)
    if (checkExists(nodePath)) {
      pushDir(trimmed)
    }
  }

  // 1. Dedicated fixed Python venv (highest priority so `python3` / `python` resolves to venv when present)
  const envPyBin = env.DSH_COMMISSION_PYTHON_BIN?.trim()
  if (envPyBin && pathMod.isAbsolute(envPyBin)) {
    pushDir(pathMod.dirname(envPyBin))
  }
  pushDir(getDefaultCommissionVenvBinDir(resolvedHome, platform))

  // 2. Dedicated commission `uv` bin directory
  const envUvBin = env.DSH_COMMISSION_UV_BIN?.trim()
  if (envUvBin && pathMod.isAbsolute(envUvBin)) {
    pushDir(pathMod.dirname(envUvBin))
  }
  pushDir(pathMod.join(resolvedHome, '.local', 'share', 'zhiyu-commission', 'bin'))
  pushDir(pathMod.join(resolvedHome, '.local', 'bin'))

  // 3. Dynamically resolved standalone Node binary directory
  const configuredNode = options.nodeBinaryPath?.trim()
  if (configuredNode && configuredNode !== 'node' && pathMod.isAbsolute(configuredNode)) {
    if (checkExists(configuredNode)) {
      pushDir(pathMod.dirname(configuredNode))
    }
  }

  const primaryRuntimeDir = (options.primaryRuntimeDir ?? env.DSH_PRIMARY_RUNTIME ?? '').trim()
  if (primaryRuntimeDir) {
    pushNodeDirIfRunnable(pathMod.join(primaryRuntimeDir, 'dependencies', 'node', 'bin'))
  }

  const cleanedExec = typeof execPath === 'string' ? execPath.trim() : ''
  if (cleanedExec) {
    const execDir = pathMod.dirname(cleanedExec)
    const execBase = pathMod.basename(cleanedExec).toLowerCase()
    const isElectronBundleExec =
      execBase.includes('electron') ||
      execBase.includes('deepseek harness') ||
      execDir.endsWith('/Contents/MacOS') ||
      execDir.endsWith('\\Contents\\MacOS')
    if (isElectronBundleExec) {
      // Derive embedded standalone Node 24 from `<App>.app/Contents/MacOS/<Binary>` dynamically
      const bundleNodeBin = pathMod.resolve(
        execDir,
        '..',
        'Resources',
        'runtime',
        'primary-runtime',
        'dependencies',
        'node',
        'bin'
      )
      pushNodeDirIfRunnable(bundleNodeBin)
    } else if (/^node(?:\.exe)?$/i.test(execBase)) {
      pushDir(execDir)
    } else {
      pushNodeDirIfRunnable(execDir)
    }
  }

  pushNodeDirIfRunnable(
    pathMod.join(resolvedDshHome, 'dsh-runtimes', 'dsh-primary-runtime', 'dependencies', 'node', 'bin')
  )

  if (platform === 'darwin') {
    pushNodeDirIfRunnable(
      '/Applications/DeepSeek Harness.app/Contents/Resources/runtime/primary-runtime/dependencies/node/bin'
    )
  }

  if (platform !== 'win32') {
    pushDir('/opt/homebrew/bin')
    pushDir('/usr/local/bin')
  }

  return entries
}

export function mergeCommissionRuntimePath(
  existingPath: string | undefined,
  priorityEntries: readonly string[],
  delimiter = path.delimiter
): string {
  const merged: string[] = []
  const pushUnique = (seg: string) => {
    const trimmed = seg.trim()
    if (!trimmed || merged.includes(trimmed)) return
    merged.push(trimmed)
  }
  for (const entry of priorityEntries) {
    pushUnique(entry)
  }
  if (existingPath) {
    for (const seg of existingPath.split(delimiter)) {
      pushUnique(seg)
    }
  }
  return merged.join(delimiter)
}

export function ensureCommissionRuntimeProcessPath(
  options: ResolveCommissionRuntimePathOptions & {
    readonly homeDir?: string
    readonly execPath?: string
    readonly targetEnv?: Record<string, string | undefined>
  } = {}
): { changed: boolean; entries: string[]; path: string } {
  const targetEnv = options.targetEnv ?? process.env
  const platform = options.platform ?? process.platform
  const delimiter = platform === 'win32' ? ';' : ':'
  const entries = resolveCommissionRuntimePathEntries(
    options.homeDir ?? os.homedir(),
    options.execPath ?? process.execPath,
    {
      dshHome: options.dshHome,
      nodeBinaryPath: options.nodeBinaryPath,
      primaryRuntimeDir: options.primaryRuntimeDir,
      platform,
      checkExists: options.checkExists,
      env: options.env ?? targetEnv
    }
  )
  const prevPath = targetEnv.PATH ?? ''
  const nextPath = mergeCommissionRuntimePath(prevPath, entries, delimiter)
  const changed = nextPath !== prevPath
  if (changed) {
    targetEnv.PATH = nextPath
  }
  return { changed, entries, path: nextPath }
}

function buildPythonPathEnv(
  homeDir: string,
  options: ResolveCommissionRuntimePathOptions & { execPath?: string } = {}
): Record<string, string | undefined> {
  const entries = resolveCommissionRuntimePathEntries(
    homeDir,
    options.execPath ?? process.execPath,
    options
  )
  const existing = (options.env ?? process.env).PATH || ''
  return {
    PATH: mergeCommissionRuntimePath(existing, entries)
  }
}

export class CommissionRuntimeManager {
  private readonly origin: string
  private readonly horizonOrigin: string
  private readonly homeDir: string
  private readonly dshHome: string
  private readonly profile: string
  private readonly skillsDir: string
  private readonly workspaceDir: string
  private readonly recruitingWorkspaceDir: string
  private readonly presetsDir: string | null
  private readonly nodeBinaryPath?: string
  private readonly primaryRuntimeDir?: string
  private readonly execPath: string
  private readonly fetchImpl: typeof globalThis.fetch
  private readonly commandExecutor: CommissionCommandExecutor
  private readonly openExternalUrl: (url: string) => Promise<void>
  private readonly openDirectoryInOs: (dirPath: string) => Promise<void>
  private readonly pollIntervalMs: number
  private readonly keychainCooldownMs: number
  private readonly passiveKeyringTimeoutMs: number
  private readonly now: () => number
  private readonly domainResolver: BotsDomainResolver

  private cachedRuntime: { checkedAt: number; view: CommissionPythonRuntimeView } | null = null
  private runtimeDetectInFlight: Promise<CommissionPythonRuntimeView> | null = null
  private cachedCommissionCred: CachedCommissionCredentialEntry | null = null
  private commissionCredInFlight: Promise<StoredCommissionKeyringEntry | null> | null = null
  private cachedHorizonSnapshot: CachedHorizonStatusSnapshot | null = null
  private horizonProbeInFlight: Promise<CachedHorizonStatusSnapshot> | null = null
  private keychainBreaker: KeychainCircuitBreakerState | null = null
  private statusInFlight = new Map<string, Promise<CommissionStatusResponse>>()
  private activeAuthFlow: CommissionAuthFlowView | null = null
  private activeAuthAbort: AbortController | null = null
  private activeHorizonFlow: CommissionHorizonLoginFlowView | null = null
  private activeHorizonChild: ChildProcess | null = null
  private skillUpdateInFlight: Promise<CommissionSkillUpdateResult> | null = null
  private cordisWorkdirModifiedAtRuntime = false

  constructor(options: CommissionRuntimeManagerOptions = {}) {
    this.origin = normalizeCommissionOrigin(options.origin)
    this.horizonOrigin = (options.horizonOrigin || DEFAULT_HORIZON_ORIGIN).replace(/\/+$/, '')
    this.homeDir = path.resolve(options.homeDir ?? os.homedir())
    this.dshHome = path.resolve(options.dshHome ?? path.join(this.homeDir, '.dsh'))
    this.profile = options.profile ?? 'desktop'
    this.skillsDir = path.resolve(options.skillsDir ?? path.join(this.dshHome, 'skills'))
    this.workspaceDir = path.resolve(
      options.workspaceDir ?? getDefaultCommissionWorkspaceDir(this.homeDir)
    )
    this.recruitingWorkspaceDir = path.resolve(
      options.recruitingWorkspaceDir ?? getDefaultRecruitingWorkspaceDir(this.homeDir)
    )
    this.presetsDir = options.presetsDir ?? resolveDefaultPresetsDir()
    this.nodeBinaryPath = options.nodeBinaryPath
    this.primaryRuntimeDir = options.primaryRuntimeDir
    this.execPath = options.execPath ?? process.execPath
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis)
    this.commandExecutor = options.commandExecutor ?? defaultCommandExecutor
    this.openExternalUrl = options.openExternalUrl ?? defaultOpenExternalUrl
    this.openDirectoryInOs = options.openDirectoryInOs ?? defaultOpenDirectoryInOs
    this.pollIntervalMs = Math.max(20, options.pollIntervalMs ?? DEVICE_FLOW_POLL_INTERVAL_MS)
    this.keychainCooldownMs = Math.max(
      1_000,
      options.keychainCooldownMs ?? KEYCHAIN_CIRCUIT_BREAKER_COOLDOWN_MS
    )
    this.passiveKeyringTimeoutMs = Math.max(
      500,
      options.passiveKeyringTimeoutMs ?? PASSIVE_KEYRING_TIMEOUT_MS
    )
    this.now = options.now ?? Date.now
    this.domainResolver = new BotsDomainResolver({ dshHome: this.dshHome })
  }

  private getActiveKeychainBreaker(nowMs = this.now()): KeychainCircuitBreakerState | null {
    if (!this.keychainBreaker) return null
    if (nowMs >= this.keychainBreaker.expiresAt) {
      this.keychainBreaker = null
      return null
    }
    return this.keychainBreaker
  }

  private tripKeychainBreaker(code: string, reason: string): void {
    const nowMs = this.now()
    this.keychainBreaker = {
      trippedAt: nowMs,
      expiresAt: nowMs + this.keychainCooldownMs,
      code,
      reason: redactSecrets(reason)
    }
  }

  private clearKeychainBreaker(): void {
    this.keychainBreaker = null
  }

  private invalidateCredentialCache(
    options: {
      commission?: boolean
      horizon?: boolean
      runtime?: boolean
      clearBreaker?: boolean
    } = {}
  ): void {
    if (options.commission !== false) {
      this.cachedCommissionCred = null
    }
    if (options.horizon !== false) {
      this.cachedHorizonSnapshot = null
    }
    if (options.runtime) {
      this.cachedRuntime = null
    }
    if (options.clearBreaker !== false) {
      this.keychainBreaker = null
    }
  }

  private buildKeychainGuardView(nowMs = this.now()): CommissionKeychainGuardView {
    const breaker = this.getActiveKeychainBreaker(nowMs)
    if (!breaker) {
      return {
        blocked: false,
        code: null,
        reason: null,
        trippedAt: null,
        retryAfter: null
      }
    }
    return {
      blocked: true,
      code: breaker.code,
      reason: breaker.reason,
      trippedAt: new Date(breaker.trippedAt).toISOString(),
      retryAfter: new Date(breaker.expiresAt).toISOString()
    }
  }

  getDomainResolver(): BotsDomainResolver {
    return this.domainResolver
  }

  getOrigin(): string {
    return this.origin
  }

  getWorkspaceDir(): string {
    return this.workspaceDir
  }

  getSkillInstallDir(): string {
    return path.join(this.skillsDir, DEFAULT_COMMISSION_SKILL_NAME)
  }

  getCordisPatchPath(): string {
    return path.join(this.dshHome, 'profiles', this.profile, 'cordis.patch.yml')
  }

  getVenvDir(): string {
    return getDefaultCommissionVenvDir(this.homeDir)
  }

  getVenvPythonPath(): string {
    return getDefaultCommissionVenvPythonPath(this.homeDir)
  }

  getRuntimePathEntries(): string[] {
    return resolveCommissionRuntimePathEntries(this.homeDir, this.execPath, {
      dshHome: this.dshHome,
      nodeBinaryPath: this.nodeBinaryPath,
      primaryRuntimeDir: this.primaryRuntimeDir
    })
  }

  private getRuntimePathEnv(): Record<string, string | undefined> {
    return buildPythonPathEnv(this.homeDir, {
      dshHome: this.dshHome,
      nodeBinaryPath: this.nodeBinaryPath,
      primaryRuntimeDir: this.primaryRuntimeDir,
      execPath: this.execPath
    })
  }

  ensureProcessRuntimePath(
    targetEnv: Record<string, string | undefined> = process.env
  ): { changed: boolean; entries: string[]; path: string } {
    return ensureCommissionRuntimeProcessPath({
      homeDir: this.homeDir,
      dshHome: this.dshHome,
      execPath: this.execPath,
      nodeBinaryPath: this.nodeBinaryPath,
      primaryRuntimeDir: this.primaryRuntimeDir,
      targetEnv
    })
  }

  private resolveUvBinaryPath(): string | null {
    const pluginVendorUv = path.resolve(__dirname, '../../../vendor/commission-runtime/uv')
    const uvCandidates = [
      process.env.DSH_COMMISSION_UV_BIN,
      path.join(this.homeDir, '.local', 'share', 'zhiyu-commission', 'bin', 'uv'),
      pluginVendorUv,
      path.join(this.homeDir, '.local', 'bin', 'uv'),
      '/opt/homebrew/bin/uv',
      '/usr/local/bin/uv'
    ].filter((v): v is string => Boolean(v && v.trim()))
    for (const cand of uvCandidates) {
      if (fsSync.existsSync(cand)) return cand
    }
    return null
  }

  async warmupVenv(
    options: {
      dryRun?: boolean
      checkOnly?: boolean
      force?: boolean
      packages?: readonly string[]
    } = {}
  ): Promise<CommissionVenvWarmupResult> {
    const venvDir = this.getVenvDir()
    const pythonBin = this.getVenvPythonPath()
    const uvBin = this.resolveUvBinaryPath()
    const packages =
      options.packages && options.packages.length > 0
        ? [...options.packages]
        : [...DEFAULT_COMMISSION_VENV_PACKAGES]
    const env = this.getRuntimePathEnv()
    const uvLabel = uvBin ?? 'uv'
    const plannedCommands = [
      `${uvLabel} venv --python >=3.12 --allow-existing ${venvDir}`,
      `${uvLabel} pip install --python ${pythonBin} ${packages.join(' ')}`
    ]

    const probeReady = async (): Promise<string | null> => {
      if (!fsSync.existsSync(pythonBin)) return null
      try {
        const res = await this.commandExecutor(
          pythonBin,
          [
            '-c',
            'import sys, keyring, openpyxl; assert sys.version_info >= (3, 12); print(f"{sys.version_info.major}.{sys.version_info.minor}.{sys.version_info.micro}")'
          ],
          { timeoutMs: 10_000, env }
        )
        if (res.exitCode === 0) {
          return res.stdout.trim().split(/\r?\n/).pop()?.trim() || '3.12+'
        }
      } catch {
        // not ready
      }
      return null
    }

    if (options.dryRun) {
      const readyVer = await probeReady()
      return {
        ok: true,
        status: 'dry_run',
        venvDir,
        pythonBin,
        uvBin,
        pythonVersion: readyVer,
        packages,
        plannedCommands,
        detail: readyVer
          ? `[dry-run] 固定 venv 已就绪（Python ${readyVer}），无需重建`
          : `[dry-run] 将使用 ${uvLabel} 预热固定 venv（${venvDir}）`
      }
    }

    const existingVer = !options.force ? await probeReady() : null
    if (existingVer) {
      return {
        ok: true,
        status: 'already_ready',
        venvDir,
        pythonBin,
        uvBin,
        pythonVersion: existingVer,
        packages,
        plannedCommands: [],
        detail: `固定 venv 已就绪（Python ${existingVer} + ${packages.join(', ')}）`
      }
    }

    if (options.checkOnly) {
      return {
        ok: false,
        status: 'missing',
        venvDir,
        pythonBin,
        uvBin,
        pythonVersion: null,
        packages,
        plannedCommands,
        detail: uvBin
          ? `固定 venv 尚未预热或缺少依赖（${packages.join(', ')}），可执行 warmup-commission-venv.mjs 预热`
          : '未找到 uv 可执行文件且固定 venv 尚未就绪'
      }
    }

    const effectiveUv = uvBin ?? 'uv'
    await fs.mkdir(path.dirname(venvDir), { recursive: true })
    if (options.force || !fsSync.existsSync(pythonBin)) {
      const venvRes = await this.commandExecutor(
        effectiveUv,
        ['venv', '--python', '>=3.12', '--allow-existing', venvDir],
        { timeoutMs: 120_000, env }
      )
      if (venvRes.exitCode !== 0) {
        return {
          ok: false,
          status: 'error',
          venvDir,
          pythonBin,
          uvBin: effectiveUv,
          pythonVersion: null,
          packages,
          plannedCommands,
          detail: redactSecrets(
            venvRes.stderr.trim() || venvRes.stdout.trim() || `uv venv failed (exit ${venvRes.exitCode})`
          )
        }
      }
    }

    const installRes = await this.commandExecutor(
      effectiveUv,
      ['pip', 'install', '--python', pythonBin, ...packages],
      { timeoutMs: 120_000, env }
    )
    if (installRes.exitCode !== 0) {
      return {
        ok: false,
        status: 'error',
        venvDir,
        pythonBin,
        uvBin: effectiveUv,
        pythonVersion: null,
        packages,
        plannedCommands,
        detail: redactSecrets(
          installRes.stderr.trim() ||
            installRes.stdout.trim() ||
            `uv pip install failed (exit ${installRes.exitCode})`
        )
      }
    }

    this.cachedRuntime = null
    const finalVer = await probeReady()
    return {
      ok: Boolean(finalVer),
      status: finalVer ? 'warmed' : 'error',
      venvDir,
      pythonBin,
      uvBin: effectiveUv,
      pythonVersion: finalVer,
      packages,
      plannedCommands,
      detail: finalVer
        ? `已完成固定 venv 预热（Python ${finalVer} + ${packages.join(', ')}）`
        : 'venv 安装命令已执行，但校验导入 keyring / openpyxl 失败'
    }
  }

  dispose(): void {
    this.cancelPlatformAuth()
    this.cancelHorizonLogin()
  }

  // --------------------------------------------------------------------------
  // 1. Shared Python 3.12+ / uv (`keyring>=25`) Runtime Detection
  // --------------------------------------------------------------------------

  async detectPythonRuntime(force = false): Promise<CommissionPythonRuntimeView> {
    const nowMs = this.now()
    if (!force && this.cachedRuntime) {
      if (
        this.cachedRuntime.view.available ||
        nowMs - this.cachedRuntime.checkedAt < RUNTIME_MISSING_CACHE_TTL_MS
      ) {
        return this.cachedRuntime.view
      }
    }

    if (this.runtimeDetectInFlight) {
      if (!force) {
        return this.runtimeDetectInFlight
      }
      await this.runtimeDetectInFlight.catch(() => undefined)
    }

    const run = this.probePythonRuntime()
    this.runtimeDetectInFlight = run
    try {
      return await run
    } finally {
      if (this.runtimeDetectInFlight === run) {
        this.runtimeDetectInFlight = null
      }
    }
  }

  private async probePythonRuntime(): Promise<CommissionPythonRuntimeView> {
    const nowMs = this.now()
    const env = this.getRuntimePathEnv()
    const probePythonBinary = async (pyCmd: string): Promise<CommissionPythonRuntimeView | null> => {
      if (pyCmd !== 'python3.12' && pyCmd !== 'python3' && !fsSync.existsSync(pyCmd)) return null
      try {
        const res = await this.commandExecutor(
          pyCmd,
          [
            '-c',
            'import sys, keyring; assert sys.version_info >= (3, 12); print(f"{sys.version_info.major}.{sys.version_info.minor}.{sys.version_info.micro}")'
          ],
          { timeoutMs: 8_000, env }
        )
        if (res.exitCode === 0) {
          const ver = res.stdout.trim().split(/\r?\n/).pop()?.trim() || '3.12+'
          const view: CommissionPythonRuntimeView = {
            available: true,
            mode: 'python',
            command: pyCmd,
            pythonVersion: ver,
            hasKeyring: true,
            detail: `使用固定 Python ${ver} + keyring 运行时`
          }
          this.cachedRuntime = { checkedAt: nowMs, view }
          return view
        }
      } catch {
        // try next candidate
      }
      return null
    }

    // Prefer dedicated fixed commission Python binaries first (avoids ephemeral uv build/venv binary ACL churn on macOS).
    const dedicatedPyCandidates = [
      process.env.DSH_COMMISSION_PYTHON_BIN,
      path.join(this.homeDir, '.local', 'share', 'zhiyu-commission', 'venv', 'bin', 'python')
    ].filter((v): v is string => Boolean(v && v.trim()))

    for (const pyCmd of dedicatedPyCandidates) {
      const hit = await probePythonBinary(pyCmd)
      if (hit) return hit
    }

    const pluginVendorUv = path.resolve(__dirname, '../../../vendor/commission-runtime/uv')
    const uvCandidates = [
      process.env.DSH_COMMISSION_UV_BIN,
      path.join(this.homeDir, '.local', 'share', 'zhiyu-commission', 'bin', 'uv'),
      pluginVendorUv,
      path.join(this.homeDir, '.local', 'bin', 'uv'),
      '/opt/homebrew/bin/uv',
      '/usr/local/bin/uv',
      'uv'
    ].filter((v): v is string => Boolean(v && v.trim()))

    for (const uvCmd of uvCandidates) {
      if (uvCmd !== 'uv' && !fsSync.existsSync(uvCmd)) continue
      try {
        const res = await this.commandExecutor(
          uvCmd,
          [
            'run',
            '--no-project',
            '--python',
            '>=3.12',
            '--with',
            'keyring>=25',
            'python',
            '-c',
            'import sys, keyring; print(f"{sys.version_info.major}.{sys.version_info.minor}.{sys.version_info.micro}")'
          ],
          { timeoutMs: 25_000, env }
        )
        if (res.exitCode === 0) {
          const ver = res.stdout.trim().split(/\r?\n/).pop()?.trim() || '3.12+'
          const view: CommissionPythonRuntimeView = {
            available: true,
            mode: 'uv',
            command: uvCmd,
            pythonVersion: ver,
            hasKeyring: true,
            detail: `使用共享 uv 运行时（Python ${ver} + keyring），与提成技能共用同一系统钥匙串授权`
          }
          this.cachedRuntime = { checkedAt: nowMs, view }
          return view
        }
      } catch {
        // try next candidate
      }
    }

    const fallbackPyCandidates = [
      path.join(this.homeDir, '.local', 'bin', 'python3.12'),
      '/opt/homebrew/bin/python3.12',
      '/usr/local/bin/python3.12',
      'python3.12',
      'python3'
    ].filter((v): v is string => Boolean(v && v.trim()))

    for (const pyCmd of fallbackPyCandidates) {
      const hit = await probePythonBinary(pyCmd)
      if (hit) return hit
    }

    const missing: CommissionPythonRuntimeView = {
      available: false,
      mode: 'missing',
      command: null,
      pythonVersion: null,
      hasKeyring: false,
      detail: '未检测到 Python 3.12+（含 keyring>=25）或 uv 运行时；请安装 uv 或使用新版 HR 安装包初始化'
    }
    this.cachedRuntime = { checkedAt: nowMs, view: missing }
    return missing
  }

  private async runInlinePython(
    runtime: CommissionPythonRuntimeView,
    scriptSource: string,
    stdinPayload: unknown,
    timeoutMs = 15_000
  ): Promise<CommissionCommandResult> {
    if (!runtime.available || !runtime.command) {
      throw new CommissionRuntimeError('PYTHON_RUNTIME_MISSING', runtime.detail, 503)
    }
    const env = this.getRuntimePathEnv()
    const stdin = JSON.stringify(stdinPayload)
    if (runtime.mode === 'uv') {
      return this.commandExecutor(
        runtime.command,
        [
          'run',
          '--no-project',
          '--python',
          '>=3.12',
          '--with',
          'keyring>=25',
          'python',
          '-c',
          scriptSource
        ],
        { stdin, timeoutMs, env }
      )
    }
    return this.commandExecutor(runtime.command, ['-c', scriptSource], { stdin, timeoutMs, env })
  }

  private async runSkillScript(
    runtime: CommissionPythonRuntimeView,
    scriptPath: string,
    args: readonly string[],
    timeoutMs = 15_000
  ): Promise<CommissionCommandResult> {
    if (!runtime.available || !runtime.command) {
      throw new CommissionRuntimeError('PYTHON_RUNTIME_MISSING', runtime.detail, 503)
    }
    const env = this.getRuntimePathEnv()
    const cwd = path.dirname(scriptPath)
    if (runtime.mode === 'uv') {
      return this.commandExecutor(
        runtime.command,
        ['run', '--no-project', '--script', scriptPath, ...args],
        { cwd, timeoutMs, env }
      )
    }
    return this.commandExecutor(runtime.command, [scriptPath, ...args], { cwd, timeoutMs, env })
  }

  // --------------------------------------------------------------------------
  // 2. macOS Keychain Bridge (shared binary ACL via Python `keyring`)
  // --------------------------------------------------------------------------

  private async keyringGet(
    runtime: CommissionPythonRuntimeView,
    service: string,
    account: string,
    options: { nonInteractive?: boolean; timeoutMs?: number } = {}
  ): Promise<string | null> {
    const nonInteractive = Boolean(options.nonInteractive)
    const timeoutMs =
      options.timeoutMs ??
      (nonInteractive ? this.passiveKeyringTimeoutMs : INTERACTIVE_KEYRING_TIMEOUT_MS)
    const res = await this.runInlinePython(
      runtime,
      KEYRING_HELPER_PY,
      {
        action: 'get',
        service,
        account,
        nonInteractive
      },
      timeoutMs
    )
    const parsed = parseJsonSafe<{
      ok?: boolean
      code?: string
      value?: string | null
      message?: string
    }>(res.stdout.trim())
    if (res.exitCode !== 0 || !parsed?.ok) {
      const errCode =
        parsed?.code === 'keychain_locked'
          ? 'KEYCHAIN_LOCKED'
          : parsed?.code === 'keychain_interaction_required'
            ? 'KEYCHAIN_INTERACTION_REQUIRED'
            : 'KEYRING_READ_FAILED'
      throw new CommissionRuntimeError(
        errCode,
        `读取系统钥匙串失败：${parsed?.message || res.stderr.trim() || `exit ${res.exitCode}`}`,
        errCode === 'KEYRING_READ_FAILED' ? 500 : 423
      )
    }
    return typeof parsed.value === 'string' && parsed.value.length > 0 ? parsed.value : null
  }

  private async keyringSet(
    runtime: CommissionPythonRuntimeView,
    service: string,
    account: string,
    value: string
  ): Promise<void> {
    const res = await this.runInlinePython(runtime, KEYRING_HELPER_PY, {
      action: 'set',
      service,
      account,
      value
    })
    const parsed = parseJsonSafe<{ ok?: boolean; message?: string }>(res.stdout.trim())
    if (res.exitCode !== 0 || !parsed?.ok) {
      throw new CommissionRuntimeError(
        'KEYRING_WRITE_FAILED',
        `写入系统钥匙串失败：${parsed?.message || res.stderr.trim() || `exit ${res.exitCode}`}`,
        500
      )
    }
  }

  private async keyringDelete(
    runtime: CommissionPythonRuntimeView,
    service: string,
    account: string
  ): Promise<boolean> {
    const res = await this.runInlinePython(runtime, KEYRING_HELPER_PY, {
      action: 'delete',
      service,
      account
    })
    const parsed = parseJsonSafe<{ ok?: boolean; deleted?: boolean; message?: string }>(
      res.stdout.trim()
    )
    if (res.exitCode !== 0 || !parsed?.ok) {
      throw new CommissionRuntimeError(
        'KEYRING_DELETE_FAILED',
        `清理系统钥匙串失败：${parsed?.message || res.stderr.trim() || `exit ${res.exitCode}`}`,
        500
      )
    }
    return Boolean(parsed.deleted)
  }

  private async readCommissionCredential(
    runtime: CommissionPythonRuntimeView,
    options: { interactive?: boolean; forceRefresh?: boolean } = {}
  ): Promise<StoredCommissionKeyringEntry | null> {
    const envToken = process.env.COMMISSION_AGENT_TOKEN?.trim()
    if (envToken) {
      return {
        authorizedAt: null,
        expiresAt: null,
        label: 'env',
        origin: this.origin,
        owner: null,
        token: envToken
      }
    }

    const interactive = Boolean(options.interactive)
    const forceRefresh = Boolean(options.forceRefresh)

    if (!forceRefresh && this.cachedCommissionCred) {
      return this.cachedCommissionCred.cred
    }

    if (!interactive && !forceRefresh) {
      const breaker = this.getActiveKeychainBreaker()
      if (breaker) {
        throw new CommissionRuntimeError(breaker.code, breaker.reason, 423)
      }
    }

    if (this.commissionCredInFlight) {
      if (!forceRefresh) {
        return this.commissionCredInFlight
      }
      await this.commissionCredInFlight.catch(() => undefined)
    }

    const probe = (async (): Promise<StoredCommissionKeyringEntry | null> => {
      try {
        const raw = await this.keyringGet(runtime, COMMISSION_KEYRING_SERVICE, this.origin, {
          nonInteractive: !interactive
        })
        let entry: StoredCommissionKeyringEntry | null = null
        if (raw) {
          const parsed = parseJsonSafe<Record<string, unknown>>(raw)
          if (parsed && typeof parsed.token === 'string' && parsed.token.trim()) {
            entry = {
              authorizedAt: typeof parsed.authorizedAt === 'string' ? parsed.authorizedAt : null,
              expiresAt: typeof parsed.expiresAt === 'string' ? parsed.expiresAt : null,
              label: typeof parsed.label === 'string' ? parsed.label : null,
              origin: typeof parsed.origin === 'string' ? parsed.origin : this.origin,
              owner: typeof parsed.owner === 'string' ? parsed.owner : null,
              token: parsed.token.trim()
            }
          } else if (raw.trim().length >= 16 && !raw.trim().startsWith('{')) {
            // Defensive fallback if an older/external tool stored a raw token string
            entry = {
              authorizedAt: null,
              expiresAt: null,
              label: null,
              origin: this.origin,
              owner: null,
              token: raw.trim()
            }
          }
        }
        this.cachedCommissionCred = { loadedAt: this.now(), cred: entry }
        return entry
      } catch (err) {
        const failure = classifyKeychainAccessFailure(err)
        if (failure.isKeychainFailure) {
          this.tripKeychainBreaker(failure.code, failure.reason)
        }
        throw err
      }
    })()

    this.commissionCredInFlight = probe
    try {
      return await probe
    } finally {
      if (this.commissionCredInFlight === probe) {
        this.commissionCredInFlight = null
      }
    }
  }

  private async writeCommissionCredential(
    runtime: CommissionPythonRuntimeView,
    entry: { token: string; owner: string | null; expiresAt: string | null; label?: string }
  ): Promise<void> {
    this.clearKeychainBreaker()
    const hostname = os.hostname().slice(0, 36)
    const payload = {
      authorizedAt: formatLocalNaiveIso(this.now()),
      expiresAt: entry.expiresAt ?? null,
      label: entry.label || `${hostname} · HR桌面端销售提成专员`,
      origin: this.origin,
      owner: entry.owner ?? '',
      token: entry.token
    }
    // Sorted keys + compact UTF-8 JSON matching `commission_platform.py` byte-for-byte
    const serialized = JSON.stringify(payload)
    await this.keyringSet(runtime, COMMISSION_KEYRING_SERVICE, this.origin, serialized)
    this.invalidateCredentialCache({ commission: true, horizon: false, clearBreaker: true })
  }

  // --------------------------------------------------------------------------
  // 3. Dedicated Persistent Workspace (`~/Documents/deepseek-harness/sales-commission`)
  // --------------------------------------------------------------------------

  async ensureWorkspaceDirectory(): Promise<{
    workspaceDir: string
    createdAgentsMd: boolean
  }> {
    await fs.mkdir(this.workspaceDir, { recursive: true })
    for (const sub of WORKSPACE_SUBDIRS) {
      await fs.mkdir(path.join(this.workspaceDir, sub), { recursive: true })
    }
    const agentsPath = path.join(this.workspaceDir, 'AGENTS.md')
    let createdAgentsMd = false
    if (!fsSync.existsSync(agentsPath)) {
      let content = FALLBACK_COMMISSION_AGENTS_MD
      if (this.presetsDir) {
        const templatePath = path.join(this.presetsDir, 'sales-commission', 'AGENTS.md')
        if (fsSync.existsSync(templatePath)) {
          content = await fs.readFile(templatePath, 'utf8')
        }
      }
      await fs.writeFile(agentsPath, content, 'utf8')
      createdAgentsMd = true
    }
    return {
      workspaceDir: this.workspaceDir,
      createdAgentsMd
    }
  }

  private readWorkspaceOfSession(sessionId: string | null | undefined): string | null {
    if (!sessionId) return null
    const wsPath = path.join(this.dshHome, 'storages', 'workspace.json')
    if (!fsSync.existsSync(wsPath)) return null
    try {
      type WorkspaceEntry = {
        path?: string
        dir?: string
        sessionIds?: Array<string>
        sessions?: Array<string | { id?: string }>
      }
      const parsed = JSON.parse(fsSync.readFileSync(wsPath, 'utf8')) as {
        tables?: { workspaces?: WorkspaceEntry[] | Record<string, WorkspaceEntry> }
        workspaces?: WorkspaceEntry[] | Record<string, WorkspaceEntry>
      }
      const rawWorkspaces = parsed?.tables?.workspaces ?? parsed?.workspaces ?? parsed
      const list: WorkspaceEntry[] = Array.isArray(rawWorkspaces)
        ? (rawWorkspaces as WorkspaceEntry[])
        : rawWorkspaces && typeof rawWorkspaces === 'object'
          ? Object.values(rawWorkspaces as Record<string, WorkspaceEntry>)
          : []
      for (const ws of list) {
        if (!ws || typeof ws !== 'object') continue
        const idList = Array.isArray(ws.sessionIds) ? ws.sessionIds : []
        if (idList.includes(sessionId)) {
          return typeof ws.path === 'string' ? ws.path : typeof ws.dir === 'string' ? ws.dir : null
        }
        const sessions = Array.isArray(ws.sessions) ? ws.sessions : []
        const hit = sessions.some((s) =>
          typeof s === 'string' ? s === sessionId : s?.id === sessionId
        )
        if (hit) {
          return typeof ws.path === 'string' ? ws.path : typeof ws.dir === 'string' ? ws.dir : null
        }
      }
    } catch {
      return null
    }
    return null
  }

  getWorkspaceIsolationStatus(): CommissionWorkspaceIsolationView {
    this.domainResolver.invalidate()
    const bot = this.domainResolver.findPrimaryCommissionBot()
    const workspaceExists = fsSync.existsSync(this.workspaceDir)
    const agentsMdExists = fsSync.existsSync(path.join(this.workspaceDir, 'AGENTS.md'))

    const patchPath = this.getCordisPatchPath()
    const workdirs = fsSync.existsSync(patchPath)
      ? readCordisBotsWorkdirsFromYaml(fsSync.readFileSync(patchPath, 'utf8'))
      : {}
    const botHandle = bot?.handle?.trim() || null
    const expectedHandles = botHandle ? [botHandle, 'commission'] : ['commission']
    const cordisWorkdirConfigured = expectedHandles.every((h) => {
      const mapped = workdirs[h]
      return Boolean(mapped && path.resolve(mapped) === this.workspaceDir)
    })

    const activeSessionWorkspaceDir = this.readWorkspaceOfSession(bot?.sessionId)
    const sessionStillInRecruitingWorkspace = Boolean(
      activeSessionWorkspaceDir &&
        [this.recruitingWorkspaceDir, path.join(this.homeDir, 'Documents', 'deepseek-harness', 'zhiyu-recruiting')].includes(path.resolve(activeSessionWorkspaceDir))
    )

    const denyList = Array.isArray(bot?.tools)
      ? []
      : Array.isArray(bot?.tools?.deny)
        ? bot.tools.deny.map(String)
        : []
    const denySet = new Set(denyList)
    const deniedRecruitingToolCount = ALL_RECRUITING_TOOL_NAMES.filter((t) =>
      denySet.has(t)
    ).length
    const recruitingToolsDenied =
      Boolean(bot) && deniedRecruitingToolCount === ALL_RECRUITING_TOOL_NAMES.length

    const skills = Array.isArray(bot?.skills) ? bot.skills : []
    const skillLinked = skills.some(
      (s) => String(s?.name ?? '').trim() === DEFAULT_COMMISSION_SKILL_NAME && s?.enabled !== false
    )

    return {
      workspaceDir: this.workspaceDir,
      recruitingWorkspaceDir: this.recruitingWorkspaceDir,
      workspaceExists,
      agentsMdExists,
      cordisWorkdirConfigured,
      activeSessionWorkspaceDir,
      sessionStillInRecruitingWorkspace,
      restartRequired: this.cordisWorkdirModifiedAtRuntime,
      botFound: Boolean(bot),
      botId: bot?.id ?? null,
      botHandle,
      botName: bot?.name ?? null,
      botTeam: typeof bot?.team === 'string' && bot.team.trim() ? bot.team.trim() : null,
      recruitingToolsDenied,
      deniedRecruitingToolCount,
      totalRecruitingToolCount: ALL_RECRUITING_TOOL_NAMES.length,
      skillLinked
    }
  }

  async openWorkspaceInFinder(): Promise<{ opened: boolean; workspaceDir: string }> {
    await this.ensureWorkspaceDirectory()
    await this.openDirectoryInOs(this.workspaceDir)
    return { opened: true, workspaceDir: this.workspaceDir }
  }

  // --------------------------------------------------------------------------
  // 4. Commission Platform (`https://commission.ciqtek.com`) Status & Device Auth
  // --------------------------------------------------------------------------

  private async fetchPlatformJson(
    apiPath: string,
    options: {
      method?: 'GET' | 'POST'
      token?: string
      body?: Record<string, unknown>
      timeoutMs?: number
      signal?: AbortSignal
    } = {}
  ): Promise<{ status: number; ok: boolean; json: Record<string, unknown> | null; rawText: string }> {
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), options.timeoutMs ?? HTTP_TIMEOUT_MS)
    timeout.unref?.()
    const onExternalAbort = () => controller.abort()
    options.signal?.addEventListener('abort', onExternalAbort, { once: true })

    try {
      const headers: Record<string, string> = {
        Accept: 'application/json'
      }
      if (options.token) {
        headers.Authorization = `Bearer ${options.token}`
      }
      if (options.body !== undefined) {
        headers['Content-Type'] = 'application/json'
      }
      // Deliberately NO `Origin` header — commission-review rejects foreign Origins with 403!
      const res = await this.fetchImpl(`${this.origin}${apiPath}`, {
        method: options.method ?? 'GET',
        headers,
        ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
        signal: controller.signal
      })
      const rawText = await res.text()
      const parsed = parseJsonSafe<Record<string, unknown>>(rawText)
      return {
        status: res.status,
        ok: res.ok,
        json: parsed,
        rawText
      }
    } finally {
      clearTimeout(timeout)
      options.signal?.removeEventListener('abort', onExternalAbort)
    }
  }

  async getPlatformStatus(
    runtime: CommissionPythonRuntimeView,
    verifyRemote = true,
    prefetchedCred?: PrefetchedCommissionCredential
  ): Promise<CommissionPlatformStatusView> {
    if (!runtime.available) {
      return {
        origin: this.origin,
        state: 'runtime_missing',
        tone: 'red',
        connected: false,
        ownerName: null,
        userId: null,
        role: null,
        deviceId: null,
        departments: [],
        expiresAt: null,
        daysRemaining: null,
        authorizedAt: null,
        remoteVerified: false,
        remoteError: runtime.detail,
        message: runtime.detail,
        activeAuthFlow: this.activeAuthFlow
      }
    }

    let cred: StoredCommissionKeyringEntry | null = null
    try {
      if (prefetchedCred?.loaded) {
        if (prefetchedCred.error !== undefined) {
          throw prefetchedCred.error
        }
        cred = prefetchedCred.cred
      } else {
        cred = await this.readCommissionCredential(runtime)
      }
    } catch (err) {
      const failure = classifyKeychainAccessFailure(err)
      const isBlocked = Boolean(prefetchedCred?.keychainBlocked) || failure.isKeychainFailure
      return {
        origin: this.origin,
        state: 'error',
        tone: isBlocked ? 'amber' : 'red',
        connected: false,
        ownerName: null,
        userId: null,
        role: null,
        deviceId: null,
        departments: [],
        expiresAt: null,
        daysRemaining: null,
        authorizedAt: null,
        remoteVerified: false,
        remoteError: failure.reason,
        message: isBlocked ? KEYCHAIN_BLOCKED_UI_HINT : `读取系统钥匙串失败：${failure.reason}`,
        activeAuthFlow: this.activeAuthFlow
      }
    }

    if (!cred) {
      return {
        origin: this.origin,
        state: 'disconnected',
        tone: 'red',
        connected: false,
        ownerName: null,
        userId: null,
        role: null,
        deviceId: null,
        departments: [],
        expiresAt: null,
        daysRemaining: null,
        authorizedAt: null,
        remoteVerified: false,
        remoteError: null,
        message: '尚未连接销售提成中台，点击「去连接」使用本人 HR 账号扫码授权（90 天有效）',
        activeAuthFlow: this.activeAuthFlow
      }
    }

    const nowMs = this.now()
    if (!verifyRemote) {
      const days = computeDaysRemaining(cred.expiresAt, nowMs)
      const isExpired = days !== null && days <= 0
      const isExpiring = !isExpired && days !== null && days <= EXPIRING_SOON_DAYS
      const tone: CommissionConnectionTone = isExpired ? 'red' : isExpiring ? 'amber' : 'green'
      return {
        origin: this.origin,
        state: isExpired ? 'expired' : isExpiring ? 'expiring_soon' : 'connected',
        tone,
        connected: !isExpired,
        ownerName: cred.owner,
        userId: null,
        role: 'hr',
        deviceId: null,
        departments: [],
        expiresAt: cred.expiresAt,
        daysRemaining: days,
        authorizedAt: cred.authorizedAt,
        remoteVerified: false,
        remoteError: null,
        message: isExpired
          ? '本地 90 天凭据已到期，请点击「重新授权」'
          : isExpiring
            ? `已连接（${cred.owner || 'HR'}），凭据将于 ${days} 天内到期，建议及时续签`
            : `已连接（${cred.owner || 'HR'}）`,
        activeAuthFlow: this.activeAuthFlow
      }
    }

    try {
      const res = await this.fetchPlatformJson('/api/agent/identity', {
        method: 'GET',
        token: cred.token
      })
      if (res.ok && res.json) {
        const ownerName =
          (typeof res.json.name === 'string' && res.json.name.trim()) || cred.owner || null
        const userId = typeof res.json.id === 'string' ? res.json.id : null
        const role = typeof res.json.role === 'string' ? res.json.role : null
        const deviceId = typeof res.json.device === 'string' ? res.json.device : null
        const departments = Array.isArray(res.json.departments)
          ? res.json.departments.map((d) => String(d).trim()).filter(Boolean)
          : []
        const hasServerExpiresAt = Object.prototype.hasOwnProperty.call(res.json, 'expiresAt')
        const expiresAt = hasServerExpiresAt
          ? typeof res.json.expiresAt === 'string' && res.json.expiresAt.trim()
            ? res.json.expiresAt.trim()
            : res.json.expiresAt === null
              ? null
              : cred.expiresAt || null
          : cred.expiresAt || null
        const days = computeDaysRemaining(expiresAt, nowMs)
        const isExpired = days !== null && days <= 0
        const isExpiring = !isExpired && days !== null && days <= EXPIRING_SOON_DAYS
        const tone: CommissionConnectionTone = isExpired ? 'red' : isExpiring ? 'amber' : 'green'
        return {
          origin: this.origin,
          state: isExpired ? 'expired' : isExpiring ? 'expiring_soon' : 'connected',
          tone,
          connected: !isExpired,
          ownerName,
          userId,
          role,
          deviceId,
          departments,
          expiresAt,
          daysRemaining: days,
          authorizedAt: cred.authorizedAt,
          remoteVerified: true,
          remoteError: null,
          message: isExpired
            ? '90 天授权已到期，请点击「重新授权」'
            : isExpiring
              ? `已连接（${ownerName || 'HR'}），剩余 ${days} 天到期，建议尽快续签`
              : `已连接（${ownerName || 'HR'}${days !== null ? ` · 剩余 ${days} 天` : ''}）`,
          activeAuthFlow: this.activeAuthFlow
        }
      }

      const errCode = typeof res.json?.error === 'string' ? res.json.error : ''
      const errMsg =
        (typeof res.json?.message === 'string' && res.json.message) || errCode || `HTTP ${res.status}`

      if (res.status === 401 && errCode === 'token_expired') {
        return {
          origin: this.origin,
          state: 'expired',
          tone: 'red',
          connected: false,
          ownerName: cred.owner,
          userId: null,
          role: null,
          deviceId: null,
          departments: [],
          expiresAt: cred.expiresAt,
          daysRemaining: 0,
          authorizedAt: cred.authorizedAt,
          remoteVerified: true,
          remoteError: errMsg,
          message: '中台 90 天授权已过期，请点击「重新授权」完成扫码续签',
          activeAuthFlow: this.activeAuthFlow
        }
      }

      if (res.status === 403) {
        return {
          origin: this.origin,
          state: 'forbidden_non_hr',
          tone: 'red',
          connected: false,
          ownerName: cred.owner,
          userId: null,
          role: null,
          deviceId: null,
          departments: [],
          expiresAt: cred.expiresAt,
          daysRemaining: computeDaysRemaining(cred.expiresAt, nowMs),
          authorizedAt: cred.authorizedAt,
          remoteVerified: true,
          remoteError: errMsg,
          message: '当前账号未开通销售提成中台 HR 权限或未完成本人 OneID 授权，请联系管理员开通',
          activeAuthFlow: this.activeAuthFlow
        }
      }

      return {
        origin: this.origin,
        state: 'revoked',
        tone: 'red',
        connected: false,
        ownerName: cred.owner,
        userId: null,
        role: null,
        deviceId: null,
        departments: [],
        expiresAt: cred.expiresAt,
        daysRemaining: computeDaysRemaining(cred.expiresAt, nowMs),
        authorizedAt: cred.authorizedAt,
        remoteVerified: true,
        remoteError: errMsg,
        message: '中台凭据已失效或被撤销，请点击「重新授权」',
        activeAuthFlow: this.activeAuthFlow
      }
    } catch (err) {
      const days = computeDaysRemaining(cred.expiresAt, nowMs)
      const netMsg = err instanceof Error ? redactSecrets(err.message) : String(err)
      return {
        origin: this.origin,
        state: days !== null && days <= 0 ? 'expired' : 'connected',
        tone: 'amber',
        connected: days === null || days > 0,
        ownerName: cred.owner,
        userId: null,
        role: 'hr',
        deviceId: null,
        departments: [],
        expiresAt: cred.expiresAt,
        daysRemaining: days,
        authorizedAt: cred.authorizedAt,
        remoteVerified: false,
        remoteError: netMsg,
        message: `已读取本地钥匙串凭据，但暂无法连通中台验活（${netMsg}）`,
        activeAuthFlow: this.activeAuthFlow
      }
    }
  }

  async startPlatformAuth(
    options: { label?: string; openBrowser?: boolean } = {}
  ): Promise<CommissionAuthFlowView> {
    this.clearKeychainBreaker()
    const runtime = await this.detectPythonRuntime()
    if (!runtime.available) {
      throw new CommissionRuntimeError('PYTHON_RUNTIME_MISSING', runtime.detail, 503)
    }

    this.cancelPlatformAuth()

    const rawLabel = (options.label || `${os.hostname().slice(0, 36)} · HR桌面端销售提成专员`).trim()
    const label = rawLabel.slice(0, 64)
    const startRes = await this.fetchPlatformJson('/api/device/start', {
      method: 'POST',
      body: { label }
    })

    if (startRes.status === 429) {
      throw new CommissionRuntimeError(
        'DEVICE_FLOW_RATE_LIMITED',
        '当前待确认授权请求较多，请稍后重试',
        429
      )
    }
    if (!startRes.ok || !startRes.json) {
      const msg =
        (typeof startRes.json?.message === 'string' && startRes.json.message) ||
        (typeof startRes.json?.error === 'string' && startRes.json.error) ||
        `发起设备授权失败（HTTP ${startRes.status}）`
      throw new CommissionRuntimeError('DEVICE_START_FAILED', msg, startRes.status || 502)
    }

    const device = typeof startRes.json.device === 'string' ? startRes.json.device.trim() : ''
    const code = typeof startRes.json.code === 'string' ? startRes.json.code.trim() : ''
    const expiresIn =
      typeof startRes.json.expiresIn === 'number' && startRes.json.expiresIn > 0
        ? startRes.json.expiresIn
        : DEVICE_FLOW_DEFAULT_EXPIRES_SEC

    if (!device || !code) {
      throw new CommissionRuntimeError('DEVICE_START_INVALID', '中台未返回有效的设备授权码', 502)
    }

    const expiresAtMs = this.now() + expiresIn * 1000
    const approveUrl = `${this.origin}/#agents?code=${encodeURIComponent(code)}`
    const flow: CommissionAuthFlowView = {
      flowId: randomUUID(),
      state: 'pending',
      code,
      approveUrl,
      expiresAt: new Date(expiresAtMs).toISOString(),
      message: '请在浏览器使用已开通提成中台 HR 权限的钉钉扫码登录，并点击「确认绑定此设备」'
    }

    const abort = new AbortController()
    this.activeAuthFlow = flow
    this.activeAuthAbort = abort

    if (options.openBrowser !== false) {
      void this.openExternalUrl(approveUrl).catch(() => undefined)
    }

    void this.pollPlatformAuthLoop(flow, device, expiresAtMs, label, runtime, abort.signal)
    return flow
  }

  private async pollPlatformAuthLoop(
    flow: CommissionAuthFlowView,
    deviceSecret: string,
    expiresAtMs: number,
    label: string,
    runtime: CommissionPythonRuntimeView,
    signal: AbortSignal
  ): Promise<void> {
    const sleep = (ms: number) =>
      new Promise<void>((resolve) => {
        if (signal.aborted) {
          resolve()
          return
        }
        const timer = setTimeout(resolve, ms)
        timer.unref?.()
        signal.addEventListener(
          'abort',
          () => {
            clearTimeout(timer)
            resolve()
          },
          { once: true }
        )
      })

    while (!signal.aborted && this.now() < expiresAtMs) {
      await sleep(this.pollIntervalMs)
      if (signal.aborted) break

      try {
        const pollRes = await this.fetchPlatformJson('/api/device/poll', {
          method: 'POST',
          body: { device: deviceSecret },
          signal
        })

        if (signal.aborted) break

        if (pollRes.ok && pollRes.json?.state === 'approved') {
          const token = typeof pollRes.json.token === 'string' ? pollRes.json.token.trim() : ''
          const owner = typeof pollRes.json.owner === 'string' ? pollRes.json.owner.trim() : null
          const tokenExpiresAt =
            typeof pollRes.json.expiresAt === 'string' ? pollRes.json.expiresAt.trim() : null
          if (!token) {
            this.updateActiveAuthFlow(flow.flowId, {
              state: 'error',
              message: '中台授权确认成功但未返回凭据，请重试'
            })
            return
          }
          await this.writeCommissionCredential(runtime, {
            token,
            owner,
            expiresAt: tokenExpiresAt,
            label
          })
          this.updateActiveAuthFlow(flow.flowId, {
            state: 'approved',
            owner,
            tokenExpiresAt,
            message: `已成功绑定 ${owner || 'HR'} 账号并安全写入本机系统钥匙串`
          })
          return
        }

        if (pollRes.status === 410) {
          this.updateActiveAuthFlow(flow.flowId, {
            state: 'expired',
            message: '设备授权码已过期（5 分钟有效），请重新发起授权'
          })
          return
        }

        if (pollRes.status === 403) {
          this.updateActiveAuthFlow(flow.flowId, {
            state: 'forbidden_non_hr',
            message: '当前登录账号未开通销售提成中台 HR 权限或已停用，请联系管理员开通'
          })
          return
        }
      } catch (err) {
        if (signal.aborted) break
        // Transient network hiccup: keep polling until deadline
        const msg = err instanceof Error ? redactSecrets(err.message) : String(err)
        this.updateActiveAuthFlow(flow.flowId, {
          message: `等待浏览器确认中（上次网络波动：${msg}）`
        })
      }
    }

    if (!signal.aborted && this.activeAuthFlow?.flowId === flow.flowId && flow.state === 'pending') {
      this.updateActiveAuthFlow(flow.flowId, {
        state: 'expired',
        message: '等待浏览器确认超时（5 分钟），请重新点击「去连接」'
      })
    }
  }

  private updateActiveAuthFlow(flowId: string, patch: Partial<CommissionAuthFlowView>): void {
    if (!this.activeAuthFlow || this.activeAuthFlow.flowId !== flowId) return
    this.activeAuthFlow = { ...this.activeAuthFlow, ...patch }
  }

  cancelPlatformAuth(): { canceled: boolean } {
    if (this.activeAuthAbort) {
      this.activeAuthAbort.abort()
      this.activeAuthAbort = null
    }
    if (this.activeAuthFlow && this.activeAuthFlow.state === 'pending') {
      this.activeAuthFlow = {
        ...this.activeAuthFlow,
        state: 'canceled',
        message: '已取消本次中台扫码授权'
      }
      return { canceled: true }
    }
    return { canceled: false }
  }

  async logoutPlatform(): Promise<{ cleared: boolean }> {
    this.cancelPlatformAuth()
    this.clearKeychainBreaker()
    const runtime = await this.detectPythonRuntime()
    if (!runtime.available) {
      throw new CommissionRuntimeError('PYTHON_RUNTIME_MISSING', runtime.detail, 503)
    }
    const deleted = await this.keyringDelete(runtime, COMMISSION_KEYRING_SERVICE, this.origin)
    this.invalidateCredentialCache({ commission: true, horizon: false, clearBreaker: true })
    this.activeAuthFlow = null
    return { cleared: deleted }
  }

  // --------------------------------------------------------------------------
  // 5. Horizon (`horizon_runtime.py`) Read-Only Status & One-Click Loopback OAuth
  // --------------------------------------------------------------------------

  private getHorizonScriptPaths(): {
    scriptPath: string
    manifestPath: string
    exists: boolean
    clientId: string
  } {
    const scriptsDir = path.join(this.getSkillInstallDir(), 'scripts')
    const scriptPath = path.join(scriptsDir, 'horizon_runtime.py')
    const manifestPath = path.join(scriptsDir, 'horizon_runtime.manifest.json')
    const exists = fsSync.existsSync(scriptPath) && fsSync.existsSync(manifestPath)
    let clientId = HORIZON_DEFAULT_CLIENT_ID
    if (fsSync.existsSync(manifestPath)) {
      try {
        const manifest = JSON.parse(fsSync.readFileSync(manifestPath, 'utf8')) as {
          client_id?: string
        }
        if (typeof manifest.client_id === 'string' && manifest.client_id.trim()) {
          clientId = manifest.client_id.trim()
        }
      } catch {
        // keep default
      }
    }
    return { scriptPath, manifestPath, exists, clientId }
  }

  private buildHorizonStatusFromSnapshot(
    snapshot: CachedHorizonStatusSnapshot,
    nowMs: number
  ): CommissionHorizonStatusView {
    if (!snapshot.authorized) {
      return {
        origin: this.horizonOrigin,
        clientId: snapshot.clientId,
        state: 'disconnected',
        tone: 'red',
        connected: false,
        scriptInstalled: snapshot.scriptInstalled,
        absoluteExpiresAt: null,
        accessExpiresAt: null,
        daysRemaining: null,
        persistent: false,
        message: snapshot.scriptInstalled
          ? '尚未连接 Horizon，点击「连接 Horizon」完成授权后即可只读取数'
          : '尚未连接 Horizon（请先授权销售提成中台并拉取一体化技能包后再连接）',
        activeLoginFlow: this.activeHorizonFlow
      }
    }

    // Per contract: evaluate overall authorization strictly by `absolute_expires_at`
    // (short-lived `access_expires_at` auto-refreshes on next business call).
    const days = computeDaysRemaining(snapshot.absoluteExpiresAt, nowMs)
    const isExpired = days !== null && days <= 0
    const isExpiring = !isExpired && days !== null && days <= EXPIRING_SOON_DAYS
    const tone: CommissionConnectionTone = isExpired ? 'red' : isExpiring ? 'amber' : 'green'

    return {
      origin: this.horizonOrigin,
      clientId: snapshot.clientId,
      state: isExpired ? 'expired' : isExpiring ? 'expiring_soon' : 'connected',
      tone,
      connected: !isExpired,
      scriptInstalled: snapshot.scriptInstalled,
      absoluteExpiresAt: snapshot.absoluteExpiresAt,
      accessExpiresAt: snapshot.accessExpiresAt,
      daysRemaining: days,
      persistent: snapshot.persistent,
      message: isExpired
        ? 'Horizon 授权已到期，请点击「重新授权」'
        : isExpiring
          ? `Horizon 已连接，授权将于 ${days} 天内到期，建议及时续签`
          : `Horizon 已连接${days !== null ? `（剩余 ${days} 天）` : ''}`,
      activeLoginFlow: this.activeHorizonFlow
    }
  }

  private buildHorizonKeychainBlockedStatus(
    horizonPaths: ReturnType<CommissionRuntimeManager['getHorizonScriptPaths']>
  ): CommissionHorizonStatusView {
    return {
      origin: this.horizonOrigin,
      clientId: horizonPaths.clientId,
      state: 'error',
      tone: 'amber',
      connected: false,
      scriptInstalled: horizonPaths.exists,
      absoluteExpiresAt: null,
      accessExpiresAt: null,
      daysRemaining: null,
      persistent: false,
      message: KEYCHAIN_BLOCKED_UI_HINT,
      activeLoginFlow: this.activeHorizonFlow
    }
  }

  async getHorizonStatus(
    runtime: CommissionPythonRuntimeView,
    options: { interactive?: boolean; forceRefresh?: boolean } = {}
  ): Promise<CommissionHorizonStatusView> {
    const horizonPaths = this.getHorizonScriptPaths()
    if (!runtime.available) {
      return {
        origin: this.horizonOrigin,
        clientId: horizonPaths.clientId,
        state: 'runtime_missing',
        tone: 'red',
        connected: false,
        scriptInstalled: horizonPaths.exists,
        absoluteExpiresAt: null,
        accessExpiresAt: null,
        daysRemaining: null,
        persistent: false,
        message: runtime.detail,
        activeLoginFlow: this.activeHorizonFlow
      }
    }

    const nowMs = this.now()
    const interactive = Boolean(options.interactive)
    const forceRefresh = Boolean(options.forceRefresh)

    if (
      !forceRefresh &&
      this.cachedHorizonSnapshot &&
      this.cachedHorizonSnapshot.scriptInstalled === horizonPaths.exists &&
      this.cachedHorizonSnapshot.clientId === horizonPaths.clientId
    ) {
      return this.buildHorizonStatusFromSnapshot(this.cachedHorizonSnapshot, nowMs)
    }

    if (!interactive && !forceRefresh && this.getActiveKeychainBreaker(nowMs)) {
      return this.buildHorizonKeychainBlockedStatus(horizonPaths)
    }

    if (this.horizonProbeInFlight) {
      if (!forceRefresh) {
        try {
          const snap = await this.horizonProbeInFlight
          return this.buildHorizonStatusFromSnapshot(snap, this.now())
        } catch (err) {
          const failure = classifyKeychainAccessFailure(err)
          return failure.isKeychainFailure
            ? this.buildHorizonKeychainBlockedStatus(horizonPaths)
            : {
                origin: this.horizonOrigin,
                clientId: horizonPaths.clientId,
                state: 'error',
                tone: 'red',
                connected: false,
                scriptInstalled: horizonPaths.exists,
                absoluteExpiresAt: null,
                accessExpiresAt: null,
                daysRemaining: null,
                persistent: false,
                message: `Horizon 连接态检查异常：${failure.reason}`,
                activeLoginFlow: this.activeHorizonFlow
              }
        }
      }
      await this.horizonProbeInFlight.catch(() => undefined)
    }

    const timeoutMs = interactive ? INTERACTIVE_KEYRING_TIMEOUT_MS : this.passiveKeyringTimeoutMs
    const probe = (async (): Promise<CachedHorizonStatusSnapshot> => {
      let authorized = false
      let absoluteExpiresAt: string | null = null
      let accessExpiresAt: number | null = null
      let persistent = false

      if (horizonPaths.exists) {
        // Strictly invoke unmodified `horizon_runtime.py auth status` (pure local keyring read, 0 network)
        const res = await this.runSkillScript(
          runtime,
          horizonPaths.scriptPath,
          ['auth', 'status'],
          timeoutMs
        )
        const parsed = parseJsonSafe<{
          status?: string
          authorized?: boolean
          absolute_expires_at?: string
          access_expires_at?: number
          persistent?: boolean
          code?: string
          message?: string
        }>(res.stdout.trim())
        if (res.exitCode !== 0 || parsed?.status === 'error') {
          throw new CommissionRuntimeError(
            parsed?.code || 'HORIZON_STATUS_ERROR',
            parsed?.message || res.stderr.trim() || `Horizon 状态检查失败（exit ${res.exitCode}）`,
            500
          )
        }
        authorized = Boolean(parsed?.authorized)
        absoluteExpiresAt =
          typeof parsed?.absolute_expires_at === 'string' && parsed.absolute_expires_at.trim()
            ? parsed.absolute_expires_at.trim()
            : null
        accessExpiresAt =
          typeof parsed?.access_expires_at === 'number' && parsed.access_expires_at > 0
            ? parsed.access_expires_at
            : null
        persistent = Boolean(parsed?.persistent)
      } else {
        // Fallback read-only keyring inspection when Skill bundle is not yet downloaded
        const raw = await this.keyringGet(runtime, HORIZON_KEYRING_SERVICE, horizonPaths.clientId, {
          nonInteractive: !interactive,
          timeoutMs
        })
        if (raw) {
          const parsed = parseJsonSafe<StoredHorizonKeyringEntry>(raw)
          if (parsed && (parsed.access_token || parsed.refresh_token)) {
            authorized = true
            absoluteExpiresAt =
              typeof parsed.absolute_expires_at === 'string' && parsed.absolute_expires_at.trim()
                ? parsed.absolute_expires_at.trim()
                : null
            accessExpiresAt =
              typeof parsed.access_expires_at === 'number' && parsed.access_expires_at > 0
                ? parsed.access_expires_at
                : null
            persistent = true
          }
        }
      }

      const snapshot: CachedHorizonStatusSnapshot = {
        loadedAt: this.now(),
        scriptInstalled: horizonPaths.exists,
        clientId: horizonPaths.clientId,
        authorized,
        absoluteExpiresAt,
        accessExpiresAt,
        persistent
      }
      this.cachedHorizonSnapshot = snapshot
      return snapshot
    })()

    this.horizonProbeInFlight = probe
    try {
      const snapshot = await probe
      return this.buildHorizonStatusFromSnapshot(snapshot, this.now())
    } catch (err) {
      const failure = classifyKeychainAccessFailure(err)
      if (failure.isKeychainFailure) {
        this.tripKeychainBreaker(failure.code, failure.reason)
        return this.buildHorizonKeychainBlockedStatus(horizonPaths)
      }
      return {
        origin: this.horizonOrigin,
        clientId: horizonPaths.clientId,
        state: 'error',
        tone: 'red',
        connected: false,
        scriptInstalled: horizonPaths.exists,
        absoluteExpiresAt: null,
        accessExpiresAt: null,
        daysRemaining: null,
        persistent: false,
        message: `Horizon 连接态检查异常：${failure.reason}`,
        activeLoginFlow: this.activeHorizonFlow
      }
    } finally {
      if (this.horizonProbeInFlight === probe) {
        this.horizonProbeInFlight = null
      }
    }
  }

  async startHorizonLogin(): Promise<CommissionHorizonLoginFlowView> {
    this.clearKeychainBreaker()
    const runtime = await this.detectPythonRuntime()
    if (!runtime.available || !runtime.command) {
      throw new CommissionRuntimeError('PYTHON_RUNTIME_MISSING', runtime.detail, 503)
    }
    const horizonPaths = this.getHorizonScriptPaths()
    if (!horizonPaths.exists) {
      throw new CommissionRuntimeError(
        'COMMISSION_SKILL_NOT_INSTALLED',
        '请先完成「销售提成中台」HR 授权并点击「立即拉取技能包」，再连接 Horizon',
        409
      )
    }

    if (this.activeHorizonFlow?.state === 'pending') {
      return this.activeHorizonFlow
    }

    const flow: CommissionHorizonLoginFlowView = {
      flowId: randomUUID(),
      state: 'pending',
      startedAt: new Date(this.now()).toISOString(),
      message: '已唤起浏览器打开 Horizon 授权页，请在浏览器完成登录后返回'
    }
    this.activeHorizonFlow = flow

    // If a custom commandExecutor was injected (unit tests), run through it asynchronously
    if (this.commandExecutor !== defaultCommandExecutor) {
      void this.runSkillScript(
        runtime,
        horizonPaths.scriptPath,
        ['auth', 'login'],
        HORIZON_LOGIN_TIMEOUT_MS
      )
        .then((res) => {
          if (this.activeHorizonFlow?.flowId !== flow.flowId) return
          const parsed = parseJsonSafe<{ status?: string; message?: string }>(res.stdout.trim())
          if (res.exitCode === 0 && parsed?.status !== 'error') {
            this.invalidateCredentialCache({ commission: false, horizon: true, clearBreaker: true })
            this.activeHorizonFlow = {
              ...flow,
              state: 'approved',
              message: 'Horizon 授权成功并已安全写入系统钥匙串'
            }
          } else {
            this.activeHorizonFlow = {
              ...flow,
              state: 'error',
              message: redactSecrets(
                parsed?.message || res.stderr.trim() || `Horizon 授权失败（exit ${res.exitCode}）`
              )
            }
          }
        })
        .catch((err) => {
          if (this.activeHorizonFlow?.flowId !== flow.flowId) return
          this.activeHorizonFlow = {
            ...flow,
            state: 'error',
            message: err instanceof Error ? redactSecrets(err.message) : String(err)
          }
        })
      return flow
    }

    const env = { ...process.env, ...this.getRuntimePathEnv() }
    const cwd = path.dirname(horizonPaths.scriptPath)
    const args =
      runtime.mode === 'uv'
        ? ['run', '--no-project', '--script', horizonPaths.scriptPath, 'auth', 'login']
        : [horizonPaths.scriptPath, 'auth', 'login']

    const child = spawn(runtime.command, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] })
    this.activeHorizonChild = child
    let stdout = ''
    let stderr = ''
    child.stdout?.setEncoding('utf8')
    child.stderr?.setEncoding('utf8')
    child.stdout?.on('data', (c: string) => {
      stdout += c
    })
    child.stderr?.on('data', (c: string) => {
      stderr += c
    })

    const timeout = setTimeout(() => {
      try {
        child.kill('SIGTERM')
      } catch {
        // ignore
      }
    }, HORIZON_LOGIN_TIMEOUT_MS)
    timeout.unref?.()

    child.on('close', (code) => {
      clearTimeout(timeout)
      if (this.activeHorizonChild === child) {
        this.activeHorizonChild = null
      }
      if (this.activeHorizonFlow?.flowId !== flow.flowId || this.activeHorizonFlow.state === 'canceled') {
        return
      }
      const parsed = parseJsonSafe<{ status?: string; message?: string }>(stdout.trim())
      if (code === 0 && parsed?.status !== 'error') {
        this.invalidateCredentialCache({ commission: false, horizon: true, clearBreaker: true })
        this.activeHorizonFlow = {
          ...flow,
          state: 'approved',
          message: 'Horizon 授权成功并已安全写入本机系统钥匙串'
        }
      } else {
        this.activeHorizonFlow = {
          ...flow,
          state: 'error',
          message: redactSecrets(
            parsed?.message || stderr.trim() || `Horizon 授权未完成（exit ${code ?? 1}）`
          )
        }
      }
    })
    child.on('error', (err) => {
      clearTimeout(timeout)
      if (this.activeHorizonChild === child) {
        this.activeHorizonChild = null
      }
      if (this.activeHorizonFlow?.flowId !== flow.flowId) return
      this.activeHorizonFlow = {
        ...flow,
        state: 'error',
        message: redactSecrets(err.message)
      }
    })

    return flow
  }

  cancelHorizonLogin(): { canceled: boolean } {
    if (this.activeHorizonChild) {
      try {
        this.activeHorizonChild.kill('SIGTERM')
      } catch {
        // ignore
      }
      this.activeHorizonChild = null
    }
    if (this.activeHorizonFlow && this.activeHorizonFlow.state === 'pending') {
      this.activeHorizonFlow = {
        ...this.activeHorizonFlow,
        state: 'canceled',
        message: '已取消 Horizon 授权'
      }
      return { canceled: true }
    }
    return { canceled: false }
  }

  async logoutHorizon(): Promise<{ cleared: boolean }> {
    this.cancelHorizonLogin()
    this.clearKeychainBreaker()
    const runtime = await this.detectPythonRuntime()
    if (!runtime.available) {
      throw new CommissionRuntimeError('PYTHON_RUNTIME_MISSING', runtime.detail, 503)
    }
    const horizonPaths = this.getHorizonScriptPaths()
    if (horizonPaths.exists) {
      const res = await this.runSkillScript(runtime, horizonPaths.scriptPath, ['auth', 'logout'])
      if (res.exitCode !== 0) {
        throw new CommissionRuntimeError(
          'HORIZON_LOGOUT_FAILED',
          res.stderr.trim() || res.stdout.trim() || `退出 Horizon 失败（exit ${res.exitCode}）`,
          500
        )
      }
      this.invalidateCredentialCache({ commission: false, horizon: true, clearBreaker: true })
      this.activeHorizonFlow = null
      return { cleared: true }
    }
    const deleted = await this.keyringDelete(runtime, HORIZON_KEYRING_SERVICE, horizonPaths.clientId)
    this.invalidateCredentialCache({ commission: false, horizon: true, clearBreaker: true })
    this.activeHorizonFlow = null
    return { cleared: deleted }
  }

  // --------------------------------------------------------------------------
  // 6. Authenticated Skill Bundle Hot-Update (`sales-commission-ai-rules`)
  // --------------------------------------------------------------------------

  private readLocalSkillState(): {
    installed: boolean
    version: string | null
    sha256: string | null
    fileCount: number | null
    installedAt: string | null
  } {
    const installDir = this.getSkillInstallDir()
    const skillMdPath = path.join(installDir, 'SKILL.md')
    if (!fsSync.existsSync(skillMdPath)) {
      return { installed: false, version: null, sha256: null, fileCount: null, installedAt: null }
    }

    let meta: Partial<LocalSkillBundleMeta> | null = null
    const metaPath = path.join(installDir, '.bundle-meta.json')
    if (fsSync.existsSync(metaPath)) {
      try {
        meta = JSON.parse(fsSync.readFileSync(metaPath, 'utf8')) as Partial<LocalSkillBundleMeta>
      } catch {
        meta = null
      }
    }

    let frontmatterVersion: string | null = null
    try {
      frontmatterVersion = parseSkillVersionFromFrontmatter(fsSync.readFileSync(skillMdPath, 'utf8'))
    } catch {
      frontmatterVersion = null
    }

    return {
      installed: true,
      version:
        (typeof meta?.version === 'string' && meta.version.trim()) || frontmatterVersion || null,
      sha256: typeof meta?.sha256 === 'string' && meta.sha256.trim() ? meta.sha256.trim() : null,
      fileCount: typeof meta?.fileCount === 'number' ? meta.fileCount : null,
      installedAt: typeof meta?.installedAt === 'string' ? meta.installedAt : null
    }
  }

  async getSkillBundleStatus(
    runtime: CommissionPythonRuntimeView,
    verifyRemote = true,
    prefetchedCred?: PrefetchedCommissionCredential
  ): Promise<CommissionSkillBundleStatusView> {
    const installDir = this.getSkillInstallDir()
    const local = this.readLocalSkillState()
    const base: CommissionSkillBundleStatusView = {
      skillName: DEFAULT_COMMISSION_SKILL_NAME,
      installDir,
      installed: local.installed,
      localVersion: local.version,
      localSha256: local.sha256,
      localFileCount: local.fileCount,
      installedAt: local.installedAt,
      remoteAvailable: null,
      remoteVersion: null,
      remoteSha256: null,
      remoteSizeBytes: null,
      remoteFileCount: null,
      updateAvailable: false,
      updating: Boolean(this.skillUpdateInFlight),
      checkError: null
    }

    if (!verifyRemote || !runtime.available) {
      return base
    }

    let cred: StoredCommissionKeyringEntry | null = null
    try {
      if (prefetchedCred?.loaded) {
        if (prefetchedCred.error !== undefined) {
          return base
        }
        cred = prefetchedCred.cred
      } else {
        cred = await this.readCommissionCredential(runtime)
      }
    } catch {
      return base
    }
    if (!cred) {
      return base
    }

    try {
      const res = await this.fetchPlatformJson('/api/skill-bundle/meta', {
        method: 'GET',
        token: cred.token
      })
      if (res.ok && res.json) {
        const remoteAvailable = res.json.available === true
        const remoteVersion = typeof res.json.version === 'string' ? res.json.version.trim() : null
        const remoteSha256 =
          typeof res.json.sha256 === 'string' ? res.json.sha256.trim().toLowerCase() : null
        const remoteSizeBytes =
          typeof res.json.sizeBytes === 'number' ? res.json.sizeBytes : null
        const remoteFileCount =
          typeof res.json.fileCount === 'number' ? res.json.fileCount : null
        const normalizedLocalVer = local.version?.trim().replace(/^v/i, '') || null
        const normalizedRemoteVer = remoteVersion?.trim().replace(/^v/i, '') || null
        const versionMatchesWithoutLocalSha =
          !local.sha256 &&
          Boolean(normalizedLocalVer && normalizedRemoteVer) &&
          normalizedLocalVer === normalizedRemoteVer
        const updateAvailable =
          remoteAvailable &&
          Boolean(remoteSha256) &&
          (!local.installed ||
            (local.sha256
              ? local.sha256.toLowerCase() !== remoteSha256
              : !versionMatchesWithoutLocalSha))

        return {
          ...base,
          remoteAvailable,
          remoteVersion,
          remoteSha256,
          remoteSizeBytes,
          remoteFileCount,
          updateAvailable
        }
      }
      if (res.status === 401) {
        return { ...base, checkError: '中台凭据已过期或失效，重新授权后即可检查技能包更新' }
      }
      if (res.status === 403) {
        return { ...base, checkError: '当前账号无提成中台 HR 权限，无法拉取政策技能包' }
      }
      return { ...base, checkError: `检查更新失败（HTTP ${res.status}）` }
    } catch (err) {
      return {
        ...base,
        checkError: err instanceof Error ? redactSecrets(err.message) : String(err)
      }
    }
  }

  async updateSkillBundle(): Promise<CommissionSkillUpdateResult> {
    if (this.skillUpdateInFlight) {
      return this.skillUpdateInFlight
    }
    const run = this.executeSkillBundleUpdate()
    this.skillUpdateInFlight = run
    try {
      return await run
    } finally {
      if (this.skillUpdateInFlight === run) {
        this.skillUpdateInFlight = null
      }
    }
  }

  private async executeSkillBundleUpdate(): Promise<CommissionSkillUpdateResult> {
    this.clearKeychainBreaker()
    const runtime = await this.detectPythonRuntime()
    if (!runtime.available) {
      throw new CommissionRuntimeError('PYTHON_RUNTIME_MISSING', runtime.detail, 503)
    }

    const cred = await this.readCommissionCredential(runtime, { interactive: true })
    if (!cred) {
      throw new CommissionRuntimeError(
        'COMMISSION_AUTH_REQUIRED',
        '请先完成「销售提成中台（OneID）」HR 账号授权后再拉取一体化技能包',
        401
      )
    }

    const prevLocal = this.readLocalSkillState()

    // 1. Fetch remote metadata with HR Bearer token (never query string, never Origin header)
    const metaRes = await this.fetchPlatformJson('/api/skill-bundle/meta', {
      method: 'GET',
      token: cred.token
    })
    if (metaRes.status === 401) {
      throw new CommissionRuntimeError(
        'COMMISSION_AUTH_EXPIRED',
        '销售提成中台凭据已过期或失效，请重新授权后再更新技能包',
        401
      )
    }
    if (metaRes.status === 403) {
      throw new CommissionRuntimeError(
        'COMMISSION_FORBIDDEN_NON_HR',
        '当前账号未开通销售提成中台 HR 权限，禁止拉取公司提成政策包，请联系管理员开通',
        403
      )
    }
    if (!metaRes.ok || !metaRes.json) {
      throw new CommissionRuntimeError(
        'SKILL_META_FAILED',
        `获取中台技能包元数据失败（HTTP ${metaRes.status}）`,
        502
      )
    }
    if (metaRes.json.available !== true) {
      throw new CommissionRuntimeError(
        'SKILL_BUNDLE_UNAVAILABLE',
        '销售提成中台当前未就绪一体化技能包，请联系中台管理员',
        503
      )
    }

    const expectedMetaSha =
      typeof metaRes.json.sha256 === 'string' ? metaRes.json.sha256.trim().toLowerCase() : ''
    const remoteVersion =
      typeof metaRes.json.version === 'string' ? metaRes.json.version.trim() : null
    const downloadPath =
      typeof metaRes.json.downloadPath === 'string' && metaRes.json.downloadPath.startsWith('/')
        ? metaRes.json.downloadPath
        : '/api/skill-bundle/download'

    // 2. Download authenticated ZIP stream
    const controller = new AbortController()
    const dlTimer = setTimeout(() => controller.abort(), DOWNLOAD_TIMEOUT_MS)
    dlTimer.unref?.()

    let zipBuffer: Buffer
    let headerSha256: string
    try {
      const dlRes = await this.fetchImpl(`${this.origin}${downloadPath}`, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${cred.token}`,
          Accept: 'application/zip'
        },
        signal: controller.signal
      })
      if (dlRes.status === 401) {
        throw new CommissionRuntimeError(
          'COMMISSION_AUTH_EXPIRED',
          '中台凭据已过期或失效，请重新授权后再下载技能包',
          401
        )
      }
      if (dlRes.status === 403) {
        throw new CommissionRuntimeError(
          'COMMISSION_FORBIDDEN_NON_HR',
          '当前账号未开通销售提成中台 HR 权限，禁止下载政策技能包',
          403
        )
      }
      if (!dlRes.ok) {
        throw new CommissionRuntimeError(
          'SKILL_DOWNLOAD_FAILED',
          `下载技能包失败（HTTP ${dlRes.status}）`,
          502
        )
      }
      headerSha256 = (dlRes.headers.get('x-bundle-sha256') || '').trim().toLowerCase()
      const arrayBuf = await dlRes.arrayBuffer()
      zipBuffer = Buffer.from(arrayBuf)
    } finally {
      clearTimeout(dlTimer)
    }

    // 3. Strict SHA-256 verification against BOTH `X-Bundle-SHA256` header AND `meta.sha256`
    if (!/^[0-9a-f]{64}$/.test(headerSha256)) {
      throw new CommissionRuntimeError(
        'SKILL_BUNDLE_SHA256_MISSING',
        '中台下载响应缺少有效的 X-Bundle-SHA256 校验头，已中止安装',
        502
      )
    }
    const actualSha256 = createHash('sha256').update(zipBuffer).digest('hex').toLowerCase()
    if (actualSha256 !== headerSha256) {
      throw new CommissionRuntimeError(
        'SKILL_BUNDLE_SHA256_MISMATCH',
        `技能包 SHA-256 校验失败（响应头 ${headerSha256.slice(0, 12)} ≠ 实际 ${actualSha256.slice(0, 12)}），已丢弃`,
        422
      )
    }
    if (expectedMetaSha && actualSha256 !== expectedMetaSha) {
      throw new CommissionRuntimeError(
        'SKILL_BUNDLE_SHA256_MISMATCH',
        `技能包 SHA-256 与中台元数据不一致（元数据 ${expectedMetaSha.slice(0, 12)} ≠ 实际 ${actualSha256.slice(0, 12)}），已丢弃`,
        422
      )
    }

    // 4. Safe extraction + integrity checks in staging directory
    await fs.mkdir(this.skillsDir, { recursive: true })
    const rand = randomBytes(6).toString('hex')
    const stagingDir = path.join(this.skillsDir, `.commission-staging-${rand}`)
    const zipPath = path.join(stagingDir, 'bundle.zip')
    const extractDir = path.join(stagingDir, 'extracted')
    const installDir = this.getSkillInstallDir()
    const backupDir = path.join(this.skillsDir, `.commission-prev-${rand}`)

    try {
      await fs.mkdir(extractDir, { recursive: true })
      await fs.writeFile(zipPath, zipBuffer)

      const unzipRes = await this.runInlinePython(
        runtime,
        SAFE_UNZIP_HELPER_PY,
        { zipPath, destDir: extractDir },
        30_000
      )
      const unzipJson = parseJsonSafe<{
        ok?: boolean
        extractedFiles?: number
        message?: string
      }>(unzipRes.stdout.trim())
      if (unzipRes.exitCode !== 0 || !unzipJson?.ok) {
        throw new CommissionRuntimeError(
          'SKILL_BUNDLE_UNZIP_FAILED',
          `技能包安全解压失败：${unzipJson?.message || unzipRes.stderr.trim() || `exit ${unzipRes.exitCode}`}`,
          422
        )
      }

      const stagedSkillDir = path.join(extractDir, DEFAULT_COMMISSION_SKILL_NAME)
      const requiredRelPaths = [
        'SKILL.md',
        path.join('scripts', 'commission_platform.py'),
        path.join('scripts', 'horizon_runtime.py'),
        path.join('scripts', 'horizon_runtime.manifest.json')
      ]
      for (const rel of requiredRelPaths) {
        if (!fsSync.existsSync(path.join(stagedSkillDir, rel))) {
          throw new CommissionRuntimeError(
            'SKILL_BUNDLE_INCOMPLETE',
            `技能包结构不完整，缺少必要文件：${rel}`,
            422
          )
        }
      }

      // Verify Horizon runtime self-integrity hash matches manifest
      const manifestRaw = await fs.readFile(
        path.join(stagedSkillDir, 'scripts', 'horizon_runtime.manifest.json'),
        'utf8'
      )
      const manifest = parseJsonSafe<{ runtime_sha256?: string }>(manifestRaw)
      if (manifest?.runtime_sha256) {
        const horizonBytes = await fs.readFile(
          path.join(stagedSkillDir, 'scripts', 'horizon_runtime.py')
        )
        const horizonHash = createHash('sha256').update(horizonBytes).digest('hex').toLowerCase()
        if (horizonHash !== manifest.runtime_sha256.trim().toLowerCase()) {
          throw new CommissionRuntimeError(
            'HORIZON_RUNTIME_SHA256_MISMATCH',
            '技能包内 horizon_runtime.py 与 manifest 校验和不匹配，已拒绝安装',
            422
          )
        }
      }

      const installedAt = new Date(this.now()).toISOString()
      const skillMdText = await fs.readFile(path.join(stagedSkillDir, 'SKILL.md'), 'utf8')
      const resolvedVersion = remoteVersion || parseSkillVersionFromFrontmatter(skillMdText)
      const fileCount =
        typeof metaRes.json.fileCount === 'number'
          ? metaRes.json.fileCount
          : Number(unzipJson.extractedFiles ?? 0)

      const sidecarMeta: LocalSkillBundleMeta = {
        schemaVersion: 1,
        name: DEFAULT_COMMISSION_SKILL_NAME,
        version: resolvedVersion,
        sha256: actualSha256,
        sizeBytes: zipBuffer.byteLength,
        fileCount,
        installedAt,
        origin: this.origin
      }
      await fs.writeFile(
        path.join(stagedSkillDir, '.bundle-meta.json'),
        `${JSON.stringify(sidecarMeta, null, 2)}\n`,
        'utf8'
      )

      // 5. Atomic swap with automatic rollback on failure
      let backedUp = false
      try {
        if (fsSync.existsSync(installDir)) {
          await fs.rename(installDir, backupDir)
          backedUp = true
        }
        await fs.rename(stagedSkillDir, installDir)
      } catch (swapErr) {
        if (backedUp && fsSync.existsSync(backupDir) && !fsSync.existsSync(installDir)) {
          await fs.rename(backupDir, installDir).catch(() => undefined)
        }
        throw swapErr
      } finally {
        if (fsSync.existsSync(backupDir)) {
          await fs.rm(backupDir, { recursive: true, force: true }).catch(() => undefined)
        }
      }

      // 6. Best-effort link skill onto existing Commission Bot if present
      this.invalidateCredentialCache({ commission: false, horizon: true, clearBreaker: true })
      let botSkillLinked = false
      const existingBot = this.domainResolver.findPrimaryCommissionBot()
      if (existingBot) {
        try {
          await this.ensureCommissionBot({ upgradeExistingOnly: true })
          botSkillLinked = true
        } catch {
          botSkillLinked = false
        }
      }

      return {
        ok: true,
        skillName: DEFAULT_COMMISSION_SKILL_NAME,
        version: resolvedVersion,
        sha256: actualSha256,
        sizeBytes: zipBuffer.byteLength,
        fileCount,
        installDir,
        installedAt,
        previousVersion: prevLocal.version,
        previousSha256: prevLocal.sha256,
        botSkillLinked
      }
    } finally {
      await fs.rm(stagingDir, { recursive: true, force: true }).catch(() => undefined)
    }
  }

  // --------------------------------------------------------------------------
  // 7. Built-in「销售提成专员」Bot Template & Smooth Upgrade (Zero-Mod dsh-bots)
  // --------------------------------------------------------------------------

  private loadCommissionPresetTemplate() {
    if (this.presetsDir) {
      const presetPath = path.join(this.presetsDir, 'commission-bot.json')
      if (fsSync.existsSync(presetPath)) {
        try {
          const parsed = JSON.parse(fsSync.readFileSync(presetPath, 'utf8')) as {
            template?: Partial<typeof FALLBACK_COMMISSION_TEMPLATE>
          }
          if (parsed?.template?.handle && parsed?.template?.persona) {
            return {
              ...FALLBACK_COMMISSION_TEMPLATE,
              ...parsed.template,
              avatar: parsed.template.avatar ?? FALLBACK_COMMISSION_TEMPLATE.avatar,
              model: parsed.template.model ?? FALLBACK_COMMISSION_TEMPLATE.model
            }
          }
        } catch {
          // fallback
        }
      }
    }
    return FALLBACK_COMMISSION_TEMPLATE
  }

  private readBotsLoopbackAuth(): { baseUrl: string; token: string } | null {
    const candidates = [
      path.join(this.dshHome, 'cache', 'bots', 'mobile.json'),
      path.join(this.dshHome, 'profiles', this.profile, 'cache', 'bots', 'mobile.json')
    ]
    for (const p of candidates) {
      if (!fsSync.existsSync(p)) continue
      try {
        const cfg = JSON.parse(fsSync.readFileSync(p, 'utf8')) as {
          port?: number
          token?: string
        }
        if (cfg.port && cfg.token) {
          return {
            baseUrl: `http://127.0.0.1:${cfg.port}/__dsh_bots`,
            token: cfg.token
          }
        }
      } catch {
        // continue
      }
    }
    return null
  }

  private async botsLoopbackRequest(
    apiPath: string,
    body?: Record<string, unknown>
  ): Promise<Record<string, unknown> | null> {
    const auth = this.readBotsLoopbackAuth()
    if (!auth) return null
    try {
      const res = await this.fetchImpl(`${auth.baseUrl}${apiPath}`, {
        method: body ? 'POST' : 'GET',
        headers: {
          Authorization: `Bearer ${auth.token}`,
          Accept: 'application/json',
          ...(body ? { 'Content-Type': 'application/json' } : {})
        },
        ...(body ? { body: JSON.stringify(body) } : {})
      })
      if (!res.ok) return null
      return (await res.json()) as Record<string, unknown>
    } catch {
      return null
    }
  }

  async ensureCommissionBot(
    options: {
      applyVisualDefaults?: boolean
      upgradeExistingOnly?: boolean
    } = {}
  ): Promise<CommissionBotEnsureResult> {
    const tpl = this.loadCommissionPresetTemplate()
    await this.ensureWorkspaceDirectory()

    this.domainResolver.invalidate()
    const existing = this.domainResolver.findPrimaryCommissionBot()
    if (options.upgradeExistingOnly && !existing) {
      throw new CommissionRuntimeError('COMMISSION_BOT_NOT_FOUND', '尚未创建销售提成专员 Bot', 404)
    }

    const existingDeny = existing
      ? Array.isArray(existing.tools)
        ? []
        : Array.isArray(existing.tools?.deny)
          ? existing.tools.deny.map(String)
          : []
      : []
    const existingRouterAllow = existing
      ? Array.isArray(existing.tools)
        ? []
        : Array.isArray(existing.tools?.routerAllow)
          ? existing.tools.routerAllow.map(String)
          : []
      : []
    const mergedDeny = [...new Set([...existingDeny, ...ALL_RECRUITING_TOOL_NAMES])]

    const existingSkills = Array.isArray(existing?.skills) ? [...existing.skills] : []
    const hasSkillLink = existingSkills.some(
      (s) => String(s?.name ?? '').trim() === tpl.skillName
    )
    const nextSkills = hasSkillLink
      ? existingSkills.map((s) =>
          String(s?.name ?? '').trim() === tpl.skillName ? { ...s, enabled: true } : s
        )
      : [
          ...existingSkills,
          {
            id: `dsh-${tpl.skillName}`,
            name: tpl.skillName,
            source: 'dsh',
            enabled: true
          }
        ]

    const targetHandle = existing?.handle?.trim() || tpl.handle
    const workdirEntries: Record<string, string> = {
      [tpl.handle]: this.workspaceDir,
      xs: this.workspaceDir,
      [targetHandle]: this.workspaceDir
    }
    const cordisRes = await ensureCordisWorkdirsFile(
      this.getCordisPatchPath(),
      workdirEntries,
      this.recruitingWorkspaceDir
    )
    if (cordisRes.changed) {
      this.cordisWorkdirModifiedAtRuntime = true
    }

    const nextModel = resolveCommissionBotModel(existing?.model, tpl.model)

    const botPayload: Record<string, unknown> = existing
      ? {
          id: existing.id,
          name: existing.name || tpl.name,
          handle: targetHandle,
          bio: existing.bio || tpl.bio,
          persona: existing.persona || tpl.persona,
          avatar: options.applyVisualDefaults
            ? tpl.avatar
            : existing.avatar ?? tpl.avatar,
          model: nextModel,
          team: null,
          skills: nextSkills,
          tools: {
            deny: mergedDeny,
            ...(existingRouterAllow.length > 0 ? { routerAllow: existingRouterAllow } : {})
          }
        }
      : {
          name: tpl.name,
          handle: tpl.handle,
          bio: tpl.bio,
          persona: tpl.persona,
          avatar: tpl.avatar,
          model: nextModel,
          skills: nextSkills,
          tools: {
            deny: mergedDeny
          }
        }

    // Prefer live `@kadaliao/dsh-bots` loopback `/__dsh_bots/save` so running UI refreshes immediately
    const liveSaved = await this.botsLoopbackRequest('/save', { bot: botPayload })
    let savedBotId = existing?.id ?? ''
    let savedHandle = targetHandle
    let savedName = String(botPayload.name)

    if (liveSaved?.ok && liveSaved.bot && typeof liveSaved.bot === 'object') {
      const b = liveSaved.bot as Record<string, unknown>
      savedBotId = typeof b.id === 'string' ? b.id : savedBotId
      savedHandle = typeof b.handle === 'string' ? b.handle : savedHandle
      savedName = typeof b.name === 'string' ? b.name : savedName
    } else {
      // Offline / unit-test fallback: write directly to `<dshHome>/cache/bots/bots.json`
      const cacheDir = path.join(this.dshHome, 'cache', 'bots')
      const botsJsonPath = path.join(cacheDir, 'bots.json')
      await fs.mkdir(cacheDir, { recursive: true, mode: 0o700 })
      let doc: { version: number; bots: DshBotStoreRecord[] } = { version: 0, bots: [] }
      if (fsSync.existsSync(botsJsonPath)) {
        try {
          const parsed = JSON.parse(await fs.readFile(botsJsonPath, 'utf8')) as {
            version?: number
            bots?: DshBotStoreRecord[]
          }
          doc = {
            version: Number(parsed?.version) || 0,
            bots: Array.isArray(parsed?.bots) ? parsed.bots : []
          }
        } catch {
          doc = { version: 0, bots: [] }
        }
      }
      const nowMs = this.now()
      if (existing) {
        savedBotId = existing.id
        doc.bots = doc.bots.map((item) =>
          item.id === existing.id
            ? {
                ...item,
                name: savedName,
                handle: savedHandle,
                bio: String(botPayload.bio),
                persona: String(botPayload.persona),
                avatar: botPayload.avatar as DshBotStoreRecord['avatar'],
                model: nextModel,
                team: undefined,
                skills: nextSkills,
                tools: {
                  deny: mergedDeny,
                  ...(existingRouterAllow.length > 0 ? { routerAllow: existingRouterAllow } : {})
                },
                updatedAt: nowMs
              }
            : item
        )
      } else {
        savedBotId = `bot-${randomUUID().replace(/-/g, '').slice(0, 12)}`
        doc.bots.push({
          id: savedBotId,
          name: tpl.name,
          handle: tpl.handle,
          role: 'bot',
          avatar: tpl.avatar,
          bio: tpl.bio,
          persona: tpl.persona,
          skills: nextSkills,
          connections: [],
          apps: [],
          tools: { deny: mergedDeny },
          model: nextModel,
          sessionId: null,
          createdAt: nowMs,
          updatedAt: nowMs,
          createdBy: 'system'
        })
      }
      doc.version += 1
      await fs.writeFile(botsJsonPath, `${JSON.stringify(doc, null, 2)}\n`, {
        encoding: 'utf8',
        mode: 0o600
      })
    }

    this.domainResolver.invalidate()

    return {
      ok: true,
      action: existing ? 'upgraded' : 'created',
      botId: savedBotId,
      handle: savedHandle,
      name: savedName,
      workspaceDir: this.workspaceDir,
      cordisWorkdirUpdated: cordisRes.changed,
      restartRequired: this.cordisWorkdirModifiedAtRuntime,
      deniedToolCount: ALL_RECRUITING_TOOL_NAMES.length,
      skillLinked: true
    }
  }

  async startNewWorkspaceTopic(): Promise<{
    ok: boolean
    botId: string
    topicId: string | null
    sessionId: string | null
    workspaceDir: string
    restartRequired: boolean
  }> {
    await this.ensureWorkspaceDirectory()
    this.domainResolver.invalidate()
    const bot = this.domainResolver.findPrimaryCommissionBot()
    if (!bot) {
      throw new CommissionRuntimeError('COMMISSION_BOT_NOT_FOUND', '请先创建销售提成专员 Bot', 404)
    }

    const res = await this.botsLoopbackRequest('/topic/new', {
      botId: bot.id,
      title: '销售提成专属工作区'
    })
    if (!res?.ok) {
      throw new CommissionRuntimeError(
        'TOPIC_CREATE_FAILED',
        '无法通知 Bots 服务开启新话题，请手动在「销售提成专员」对话顶部点击「新话题」',
        502
      )
    }
    const topic = (res.topic && typeof res.topic === 'object' ? res.topic : null) as Record<
      string,
      unknown
    > | null
    return {
      ok: true,
      botId: bot.id,
      topicId: typeof topic?.id === 'string' ? topic.id : null,
      sessionId: typeof topic?.sessionId === 'string' ? topic.sessionId : null,
      workspaceDir: this.workspaceDir,
      restartRequired: this.cordisWorkdirModifiedAtRuntime
    }
  }

  // --------------------------------------------------------------------------
  // 8. Unified Status Snapshot (`GET /api/recruiting/commission/status`)
  // --------------------------------------------------------------------------

  async getStatus(
    verifyRemote = true,
    options: CommissionGetStatusOptions = {}
  ): Promise<CommissionStatusResponse> {
    const forceRefresh = Boolean(options.forceRefresh)
    const flightKey = `${verifyRemote ? 'verify' : 'local'}:${forceRefresh ? 'force' : 'passive'}`
    const existingFlight = this.statusInFlight.get(flightKey)
    if (existingFlight) {
      return existingFlight
    }

    const run = this.computeStatus(verifyRemote, forceRefresh)
    this.statusInFlight.set(flightKey, run)
    try {
      return await run
    } finally {
      if (this.statusInFlight.get(flightKey) === run) {
        this.statusInFlight.delete(flightKey)
      }
    }
  }

  private async computeStatus(
    verifyRemote: boolean,
    forceRefresh: boolean
  ): Promise<CommissionStatusResponse> {
    if (forceRefresh) {
      // Wait for any in-flight passive probes to settle before starting fresh forced probes so
      // overlapping uv/python3.12 subprocesses can never pile up.
      const pendingProbes: Array<Promise<unknown>> = []
      if (this.runtimeDetectInFlight) pendingProbes.push(this.runtimeDetectInFlight)
      if (this.commissionCredInFlight) pendingProbes.push(this.commissionCredInFlight)
      if (this.horizonProbeInFlight) pendingProbes.push(this.horizonProbeInFlight)
      if (pendingProbes.length > 0) {
        await Promise.allSettled(pendingProbes)
      }
      this.invalidateCredentialCache({
        commission: true,
        horizon: true,
        runtime: true,
        clearBreaker: true
      })
    }

    const nowMs = this.now()
    const envToken = process.env.COMMISSION_AGENT_TOKEN?.trim()
    const activeBreaker = !forceRefresh ? this.getActiveKeychainBreaker(nowMs) : null

    // Fast-path when the keychain circuit breaker is open and we have no cached commission credential:
    // return a clean non-blocking degraded status immediately with ZERO subprocess spawns.
    if (activeBreaker && !this.cachedCommissionCred && !envToken) {
      const runtime: CommissionPythonRuntimeView = this.cachedRuntime?.view ?? {
        available: true,
        mode: 'uv',
        command: null,
        pythonVersion: null,
        hasKeyring: true,
        detail: KEYCHAIN_BLOCKED_UI_HINT
      }
      const horizonPaths = this.getHorizonScriptPaths()
      const platform: CommissionPlatformStatusView = {
        origin: this.origin,
        state: 'error',
        tone: 'amber',
        connected: false,
        ownerName: null,
        userId: null,
        role: null,
        deviceId: null,
        departments: [],
        expiresAt: null,
        daysRemaining: null,
        authorizedAt: null,
        remoteVerified: false,
        remoteError: activeBreaker.reason,
        message: KEYCHAIN_BLOCKED_UI_HINT,
        activeAuthFlow: this.activeAuthFlow
      }
      const horizon = this.buildHorizonKeychainBlockedStatus(horizonPaths)
      const skill = await this.getSkillBundleStatus(runtime, false)
      const workspace = this.getWorkspaceIsolationStatus()
      return {
        checkedAt: new Date(nowMs).toISOString(),
        runtime,
        workspace,
        platform,
        horizon,
        skill,
        keychainGuard: this.buildKeychainGuardView(nowMs),
        fromCache: true
      }
    }

    const hadCachedCred = !forceRefresh && Boolean(this.cachedCommissionCred || envToken)
    const horizonPaths = this.getHorizonScriptPaths()
    const hadCachedHorizon =
      !forceRefresh &&
      Boolean(
        this.cachedHorizonSnapshot &&
          this.cachedHorizonSnapshot.scriptInstalled === horizonPaths.exists &&
          this.cachedHorizonSnapshot.clientId === horizonPaths.clientId
      )

    const runtime = await this.detectPythonRuntime(forceRefresh)
    // Read the commission keyring credential ONCE and share it between platform verification
    // and skill-bundle metadata lookup to avoid redundant concurrent `uv` subprocess spawns.
    let prefetchedCred: PrefetchedCommissionCredential | undefined
    if (runtime.available) {
      try {
        const cred = await this.readCommissionCredential(runtime, {
          interactive: forceRefresh,
          forceRefresh
        })
        prefetchedCred = { loaded: true, cred }
      } catch (error) {
        const failure = classifyKeychainAccessFailure(error)
        prefetchedCred = {
          loaded: true,
          cred: null,
          error,
          keychainBlocked: failure.isKeychainFailure
        }
      }
    }

    const breakerTrippedByCommission = Boolean(this.getActiveKeychainBreaker(this.now()))
    const [platform, horizon, skill] = await Promise.all([
      this.getPlatformStatus(runtime, verifyRemote, prefetchedCred),
      breakerTrippedByCommission && !hadCachedHorizon
        ? Promise.resolve(this.buildHorizonKeychainBlockedStatus(horizonPaths))
        : this.getHorizonStatus(runtime, {
            interactive: forceRefresh,
            forceRefresh
          }),
      this.getSkillBundleStatus(runtime, verifyRemote, prefetchedCred)
    ])
    const workspace = this.getWorkspaceIsolationStatus()
    const finalNow = this.now()

    return {
      checkedAt: new Date(finalNow).toISOString(),
      runtime,
      workspace,
      platform,
      horizon,
      skill,
      keychainGuard: this.buildKeychainGuardView(finalNow),
      fromCache: hadCachedCred && (hadCachedHorizon || breakerTrippedByCommission)
    }
  }
}

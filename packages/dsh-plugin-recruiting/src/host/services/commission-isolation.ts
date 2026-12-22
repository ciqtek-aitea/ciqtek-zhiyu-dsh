import fsSync from 'node:fs'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

export const DEFAULT_COMMISSION_ORIGIN = 'https://commission.ciqtek.com'
export const DEFAULT_HORIZON_ORIGIN = 'https://horizon.ciqtek.com'
export const DEFAULT_COMMISSION_SKILL_NAME = 'sales-commission-ai-rules'
export const DEFAULT_COMMISSION_WORKSPACE_DIR_NAME = 'sales-commission'
export const COMMISSION_KEYRING_SERVICE = 'com.ciqtek.commission-review.agent-token'
export const HORIZON_KEYRING_SERVICE = 'com.ciqtek.horizon.agent-oauth'
export const HORIZON_DEFAULT_CLIENT_ID = 'horizon-skill-codex'

export const COMMISSION_BOT_HANDLES = new Set(['commission', 'xs'])
export const RECRUITING_BOT_HANDLES = new Set([
  'zp',
  'liepin',
  'boss',
  'zhilian',
  'job51',
  'beisen'
])

export const DEDICATED_RECRUITING_HANDLE_RE = /^(?:boss|zhilian|liepin|job51)-[a-z0-9][a-z0-9-]{0,30}$/

/**
 * Exhaustive list of all 59 `recruit_*` tools exposed by `@ciqtek/dsh-plugin-recruiting`.
 * Used to populate `bot.tools.deny` on Commission Bot(s) so `@kadaliao/dsh-bots` natively
 * enforces tool isolation per session via `actx.tools.restrict({ deny })`.
 */
export const ALL_RECRUITING_TOOL_NAMES: readonly string[] = [
  'recruit_liepin_whoami',
  'recruit_liepin_jobs',
  'recruit_liepin_quota',
  'recruit_liepin_recommend',
  'recruit_liepin_search',
  'recruit_liepin_resume',
  'recruit_liepin_attachments',
  'recruit_liepin_cursors',
  'recruit_round_save_review',
  'recruit_job_prompt_get',
  'recruit_workbench_import_resumes',
  'recruit_channel_accounts',
  'recruit_account_bot_provision',
  'recruit_channel_whoami',
  'recruit_channel_jobs',
  'recruit_channel_quota',
  'recruit_channel_recommend',
  'recruit_channel_search',
  'recruit_channel_inbox',
  'recruit_channel_conversations',
  'recruit_channel_history',
  'recruit_channel_resume',
  'recruit_channel_attachments',
  'recruit_channel_download',
  'recruit_channel_cursors',
  'recruit_channel_request_attachment',
  'recruit_channel_accept_attachment',
  'recruit_channel_send',
  'recruit_channel_greet',
  'recruit_channel_mark_read',
  'recruit_channel_clear_dead_lock',
  'recruit_channel_handover_control',
  'recruit_ops_control',
  'recruit_local_ledger_summary',
  'recruit_local_candidate_lookup',
  'recruit_calibration_manage',
  'recruit_zhiyu_query',
  'recruit_cli_update',
  'recruit_beisen_list_actions',
  'recruit_beisen_describe',
  'recruit_beisen_call',
  'recruit_beisen_web_status',
  'recruit_beisen_web_search_screener',
  'recruit_beisen_web_screen_candidate',
  'recruit_beisen_offer_meta',
  'recruit_beisen_offer_list',
  'recruit_beisen_offer_draft',
  'recruit_beisen_offer_preview',
  'recruit_beisen_offer_action',
  'recruit_beisen_interview_summary',
  'recruit_beisen_phone_status',
  'recruit_beisen_phone_readback',
  'recruit_beisen_phone_call',
  'recruit_dingtalk_ask_hm',
  'recruit_job_prompt_save',
  'recruit_zhiyu_reviewers',
  'recruit_zhiyu_push',
  'recruit_calibration_list',
  'recruit_calibration_get'
]

export type BotBusinessDomain = 'commission' | 'recruiting' | 'unknown'

export interface DshBotStoreRecord {
  id: string
  name?: string
  handle?: string
  role?: string
  team?: string | null
  sessionId?: string | null
  bio?: string
  persona?: string
  avatar?: { kind?: string; color?: string; text?: string; url?: string }
  skills?: Array<{
    id?: string
    name?: string
    source?: string
    enabled?: boolean
    description?: string
    content?: string
    linked?: boolean
    resourceBase?: string
  }>
  connections?: unknown[]
  apps?: unknown[]
  tools?: { deny?: string[]; routerAllow?: string[] } | string[]
  model?: unknown
  autoApprove?: boolean
  createdAt?: number
  updatedAt?: number
  createdBy?: string
}

export function getDefaultCommissionWorkspaceDir(homeDir = os.homedir()): string {
  return path.join(homeDir, 'Documents', 'deepseek-harness', DEFAULT_COMMISSION_WORKSPACE_DIR_NAME)
}

export function getDefaultRecruitingWorkspaceDir(homeDir = os.homedir()): string {
  return path.join(homeDir, '.local', 'share', 'zhiyu-workbench', 'agent-workdir')
}

export function isCommissionBotRecord(bot: DshBotStoreRecord | null | undefined): boolean {
  if (!bot) return false
  const handle = String(bot.handle ?? '')
    .trim()
    .replace(/^@+/, '')
    .toLowerCase()
  if (COMMISSION_BOT_HANDLES.has(handle)) return true
  const skills = Array.isArray(bot.skills) ? bot.skills : []
  if (skills.some((s) => String(s?.name ?? '').trim() === DEFAULT_COMMISSION_SKILL_NAME)) {
    return true
  }
  const name = String(bot.name ?? '')
  if (name.includes('销售提成')) return true
  const persona = String(bot.persona ?? '')
  if (persona.includes(DEFAULT_COMMISSION_SKILL_NAME) || persona.includes('commission.ciqtek.com')) {
    return true
  }
  return false
}

export function isRecruitingBotRecord(
  bot: DshBotStoreRecord | null | undefined,
  isKnownDedicatedBot?: (b: Pick<DshBotStoreRecord, 'id' | 'handle'>) => boolean
): boolean {
  if (!bot || isCommissionBotRecord(bot)) return false
  const handle = String(bot.handle ?? '')
    .trim()
    .replace(/^@+/, '')
    .toLowerCase()
  if (RECRUITING_BOT_HANDLES.has(handle) || DEDICATED_RECRUITING_HANDLE_RE.test(handle)) return true
  if (isKnownDedicatedBot?.(bot)) return true
  if (bot.role === 'primary') return true
  const name = String(bot.name ?? '')
  if (/招聘|猎聘|智联|BOSS|前程无忧|51job|北森|知遇/i.test(name)) return true
  return false
}

export function isDispatcherBotRecord(bot: DshBotStoreRecord | null | undefined): boolean {
  if (!bot || isCommissionBotRecord(bot)) return false
  const handle = String(bot.handle ?? '')
    .trim()
    .replace(/^@+/, '')
    .toLowerCase()
  if (handle === 'zp') return true
  if (bot.role === 'primary' && isRecruitingBotRecord(bot)) return true
  return false
}

export function classifyBotDomain(
  bot: DshBotStoreRecord | null | undefined,
  isKnownDedicatedBot?: (b: Pick<DshBotStoreRecord, 'id' | 'handle'>) => boolean
): BotBusinessDomain {
  if (!bot) return 'unknown'
  if (isCommissionBotRecord(bot)) return 'commission'
  if (isRecruitingBotRecord(bot, isKnownDedicatedBot)) return 'recruiting'
  return 'unknown'
}

interface CachedJsonFile<T> {
  mtimeMs: number
  data: T | null
}

/**
 * Lightweight, read-only session-to-bot domain resolver over `@kadaliao/dsh-bots`'s store files
 * (`~/.dsh/cache/bots/{bots,topics,tickets,discussions}.json`).
 *
 * Uses `statSync().mtimeMs` caching so lookups during `session/event`, `agent/created`, and
 * `tools/pre-execute` cost microseconds and never mutate `@kadaliao/dsh-bots` state.
 */
export class BotsDomainResolver {
  private readonly botsCacheDir: string
  private readonly fileCache = new Map<string, CachedJsonFile<unknown>>()
  private dedicatedBotMatcher?: (bot: Pick<DshBotStoreRecord, 'id' | 'handle'>) => boolean

  constructor(options: { dshHome?: string; botsCacheDir?: string } = {}) {
    const dshHome = options.dshHome ?? path.join(os.homedir(), '.dsh')
    this.botsCacheDir = options.botsCacheDir ?? path.join(dshHome, 'cache', 'bots')
  }

  setDedicatedBotMatcher(
    matcher?: (bot: Pick<DshBotStoreRecord, 'id' | 'handle'>) => boolean
  ): void {
    this.dedicatedBotMatcher = matcher
  }

  getBotsCacheDir(): string {
    return this.botsCacheDir
  }

  invalidate(): void {
    this.fileCache.clear()
  }

  private readJsonCached<T>(fileName: string): T | null {
    const filePath = path.join(this.botsCacheDir, fileName)
    try {
      const stat = fsSync.statSync(filePath)
      const cached = this.fileCache.get(filePath)
      if (cached && cached.mtimeMs === stat.mtimeMs) {
        return cached.data as T | null
      }
      const raw = fsSync.readFileSync(filePath, 'utf8')
      const parsed = JSON.parse(raw) as T
      this.fileCache.set(filePath, { mtimeMs: stat.mtimeMs, data: parsed })
      return parsed
    } catch {
      this.fileCache.delete(filePath)
      return null
    }
  }

  listBots(): DshBotStoreRecord[] {
    const doc = this.readJsonCached<{ bots?: DshBotStoreRecord[] }>('bots.json')
    return Array.isArray(doc?.bots) ? doc.bots : []
  }

  findCommissionBots(): DshBotStoreRecord[] {
    return this.listBots().filter((b) => isCommissionBotRecord(b))
  }

  findPrimaryCommissionBot(): DshBotStoreRecord | null {
    const all = this.findCommissionBots()
    if (all.length === 0) return null
    return (
      all.find((b) => String(b.handle ?? '').toLowerCase() === 'commission') ??
      all.find((b) => String(b.handle ?? '').toLowerCase() === 'xs') ??
      all[0] ??
      null
    )
  }

  findBotById(botId: string | null | undefined): DshBotStoreRecord | null {
    if (!botId) return null
    return this.listBots().find((b) => b.id === botId) ?? null
  }

  findBotByTarget(rawTarget: string | null | undefined): DshBotStoreRecord | null {
    if (!rawTarget) return null
    const clean = rawTarget.trim()
    if (!clean) return null
    const handle = clean.replace(/^@+/, '').toLowerCase()
    const bots = this.listBots()
    return (
      bots.find((b) => String(b.handle ?? '').trim().toLowerCase() === handle) ??
      bots.find((b) => b.id === clean) ??
      bots.find((b) => String(b.name ?? '').trim() === clean) ??
      null
    )
  }

  resolveBotForSession(sessionId: string | null | undefined): DshBotStoreRecord | null {
    if (!sessionId) return null
    const bots = this.listBots()
    const direct = bots.find((b) => b.sessionId === sessionId)
    if (direct) return direct

    const findByBotId = (botId: unknown): DshBotStoreRecord | null =>
      typeof botId === 'string' && botId ? bots.find((b) => b.id === botId) ?? null : null

    // Check topics.json — supports both real DSH Bots schema
    // `{ bots: { [botId]: { current?: { sessionId }, history?: [{ sessionId }] } } }`
    // and flat array/object shapes.
    const topicsDoc = this.readJsonCached<unknown>('topics.json')
    if (topicsDoc && typeof topicsDoc === 'object' && !Array.isArray(topicsDoc)) {
      const botsMap = (topicsDoc as { bots?: Record<string, unknown> }).bots
      if (botsMap && typeof botsMap === 'object') {
        for (const [botId, entry] of Object.entries(botsMap)) {
          if (!entry || typeof entry !== 'object') continue
          const rec = entry as {
            current?: { sessionId?: unknown }
            history?: Array<{ sessionId?: unknown }>
            archived?: Array<{ sessionId?: unknown }>
          }
          if (rec.current?.sessionId === sessionId) {
            const hit = findByBotId(botId)
            if (hit) return hit
          }
          const past = [
            ...(Array.isArray(rec.history) ? rec.history : []),
            ...(Array.isArray(rec.archived) ? rec.archived : [])
          ]
          if (past.some((t) => t?.sessionId === sessionId)) {
            const hit = findByBotId(botId)
            if (hit) return hit
          }
        }
      }
    }
    const topicItems = extractArrayItems(topicsDoc, 'topics')
    for (const item of topicItems) {
      if (item.sessionId === sessionId) {
        const hit = findByBotId(item.botId)
        if (hit) return hit
      }
    }

    // Check discussions.json
    const discussionsDoc = this.readJsonCached<unknown>('discussions.json')
    const discussionItems = extractArrayItems(discussionsDoc, 'discussions')
    for (const item of discussionItems) {
      if (item.sessionId === sessionId) {
        const hit = findByBotId(item.botId)
        if (hit) return hit
      }
    }

    // Check tickets.json
    const ticketsDoc = this.readJsonCached<unknown>('tickets.json')
    const ticketItems = extractArrayItems(ticketsDoc, 'tickets')
    for (const item of ticketItems) {
      if (item.sessionId === sessionId) {
        const hit = findByBotId(item.botId)
        if (hit) return hit
      }
    }

    return null
  }

  resolveSessionDomain(sessionId: string | null | undefined): BotBusinessDomain {
    const bot = this.resolveBotForSession(sessionId)
    return classifyBotDomain(bot, this.dedicatedBotMatcher)
  }

  isCommissionSession(sessionId: string | null | undefined): boolean {
    return this.resolveSessionDomain(sessionId) === 'commission'
  }

  isDispatcherSession(sessionId: string | null | undefined): boolean {
    const bot = this.resolveBotForSession(sessionId)
    return isDispatcherBotRecord(bot)
  }

  /**
   * Inspects `tickets.json` to determine whether `sessionId` is a worker/ticket session
   * and whether that ticket originated from a scheduled/automated trigger.
   */
  inspectSessionTicketOrigin(sessionId: string | null | undefined): {
    isTicketSession: boolean
    isScheduleOriginated: boolean
    via: string | null
    requesterKind: string | null
    botHandle: string | null
  } {
    const none = {
      isTicketSession: false,
      isScheduleOriginated: false,
      via: null,
      requesterKind: null,
      botHandle: null
    }
    if (!sessionId) return none
    const ticketsDoc = this.readJsonCached<unknown>('tickets.json')
    const ticketItems = extractArrayItems(ticketsDoc, 'tickets')
    for (const item of ticketItems) {
      if (item.sessionId !== sessionId) continue
      const originObj =
        item.origin && typeof item.origin === 'object' && !Array.isArray(item.origin)
          ? (item.origin as Record<string, unknown>)
          : null
      const requesterObj =
        item.requester && typeof item.requester === 'object' && !Array.isArray(item.requester)
          ? (item.requester as Record<string, unknown>)
          : null
      const via = typeof originObj?.via === 'string' ? originObj.via.trim() : null
      const requesterKind =
        typeof requesterObj?.kind === 'string' ? requesterObj.kind.trim() : null
      const scheduleRe = /^(?:schedule|scheduled|cron|timer|watchdog|background|auto|automation)$/i
      const isScheduleOriginated = Boolean(
        (via && scheduleRe.test(via)) ||
          (requesterKind && scheduleRe.test(requesterKind)) ||
          item.fromSchedule === true ||
          (typeof item.scheduleId === 'string' && item.scheduleId.trim().length > 0)
      )
      const bot = typeof item.botId === 'string' ? this.findBotById(item.botId) : null
      return {
        isTicketSession: true,
        isScheduleOriginated,
        via,
        requesterKind,
        botHandle: bot?.handle ? String(bot.handle).replace(/^@+/, '').toLowerCase() : null
      }
    }
    return none
  }

  resolveTargetDomain(rawTarget: string | null | undefined): BotBusinessDomain {
    if (!rawTarget) return 'unknown'
    const clean = rawTarget.trim()
    if (!clean) return 'unknown'
    const handle = clean.replace(/^@+/, '').toLowerCase()
    if (COMMISSION_BOT_HANDLES.has(handle) || clean.includes('销售提成')) {
      return 'commission'
    }
    if (
      RECRUITING_BOT_HANDLES.has(handle) ||
      DEDICATED_RECRUITING_HANDLE_RE.test(handle) ||
      clean === '招聘总控'
    ) {
      return 'recruiting'
    }
    const bot = this.findBotByTarget(clean)
    return classifyBotDomain(bot, this.dedicatedBotMatcher)
  }
}

function extractArrayItems(doc: unknown, key: string): Array<Record<string, unknown>> {
  if (!doc) return []
  if (Array.isArray(doc)) {
    return doc.filter((x): x is Record<string, unknown> => Boolean(x && typeof x === 'object'))
  }
  if (typeof doc === 'object') {
    const obj = doc as Record<string, unknown>
    if (Array.isArray(obj[key])) {
      return (obj[key] as unknown[]).filter(
        (x): x is Record<string, unknown> => Boolean(x && typeof x === 'object')
      )
    }
    return Object.values(obj).filter(
      (x): x is Record<string, unknown> => Boolean(x && typeof x === 'object')
    )
  }
  return []
}

/**
 * Hard cross-domain dispatch & message isolation guard for `bot_send_message`:
 * - Recruiting bots (including `@zp`) are strictly forbidden from messaging/dispatching to Commission Bot(s).
 * - Commission Bot(s) are strictly forbidden from messaging/sending sensitive compensation data to Recruiting bots.
 */
export function evaluateCrossDomainBotMessageGuard(
  toolName: string,
  args: Record<string, unknown> | undefined,
  callerDomain: BotBusinessDomain,
  resolveTargetDomain: (rawTarget: string) => BotBusinessDomain
): { allowed: true } | { allowed: false; code: string; reason: string } {
  if (toolName !== 'bot_send_message' || !args) {
    return { allowed: true }
  }
  const toRaw = typeof args.to === 'string' ? args.to.trim() : ''
  if (!toRaw) {
    return { allowed: true }
  }
  const targetDomain = resolveTargetDomain(toRaw)

  if (callerDomain === 'commission' && targetDomain === 'recruiting') {
    return {
      allowed: false,
      code: 'COMMISSION_CROSS_DOMAIN_BLOCKED',
      reason:
        '高敏薪酬隔离红线：销售提成专员禁止向招聘团队（含 @zp 及各招聘专员）发送消息或泄露合同/提成数据。'
    }
  }

  if (callerDomain !== 'commission' && targetDomain === 'commission') {
    return {
      allowed: false,
      code: 'COMMISSION_CROSS_DOMAIN_BLOCKED',
      reason:
        '高敏薪酬隔离红线：「销售提成专员」属于独立隔离域，不由招聘总控 @zp 或招聘团队调度；请引导 HR 直接切换到「销售提成专员」对话处理。'
    }
  }

  return { allowed: true }
}

/**
 * Concise isolation reminder injected ONLY into Commission Bot sessions (replaces the 3.5KB recruiting prompt).
 */
export function buildCommissionIsolationSystemPrompt(workspaceDir: string): string {
  return [
    '## 销售提成专属工作区与高敏薪酬隔离守则',
    `1. 你的专属持久化文件工作区为 \`${workspaceDir}\`（与 AI 寻聘目录 \`zhiyu-recruiting\` 完全物理隔离）；所有 Horizon 导出、核算草稿、校验 JSON 与对账报告请保存在本目录内。`,
    '2. 严禁读写 `zhiyu-recruiting` 目录，严禁向招聘团队任何 Bot（含 `@zp`）发送消息或把合同金额、回款与个人提成写入跨 Bot 共享的团队公共记忆（team memory）。',
    '3. 中台（`https://commission.ciqtek.com`）与 Horizon 凭据仅存本机系统钥匙串；首次使用或凭据过期时，引导 HR 在本 Bot「连接」标签页依次完成「销售提成中台」与「Horizon」登录，并一键拉取/更新 `sales-commission-ai-rules`（v1.3.0）技能包。',
    '4. 传表与审批自助引导：HR 需发送 `.xlsx` / `.csv` 提成表时，明确提示点击聊天输入框的「文件引用按钮」或直接拖进输入框（不要点图片按钮，顶部「资料」页签是 Bot 设置页不能传文件；旧版 `.xls` 须先另存为 `.xlsx`）；首次运行核算命令如弹出终端命令确认框，提示点击「允许」即可（高频使用可在「资料 → 审批」开启自动批准工具调用）。',
    '5. 运行环境已自动注入 `PATH`（优先 `~/.local/share/zhiyu-commission/venv/bin`、`~/.local/share/zhiyu-commission/bin` 中的 `uv` 以及 DSH 内置独立 `node`）；执行技能脚本时直接调用即可，无需让 HR 手动安装 Node.js 或 Python。'
  ].join('\n')
}

function escapeYamlScalar(value: string): string {
  if (/^[A-Za-z0-9_./:-]+$/.test(value)) {
    return value
  }
  return JSON.stringify(value)
}

/**
 * Pure YAML transformer that idempotently writes per-handle `workdirs` under the
 * `@kadaliao/dsh-bots` entry in `cordis.patch.yml` without disturbing existing config lines.
 */
export function upsertCordisBotsWorkdirsYaml(
  rawYaml: string,
  entries: Readonly<Record<string, string>>,
  defaultRecruitingWorkdir?: string
): { content: string; changed: boolean } {
  const normalizedEntries = Object.entries(entries)
    .map(([k, v]) => [k.trim().replace(/^@+/, ''), v.trim()] as const)
    .filter(([k, v]) => Boolean(k && v))

  if (normalizedEntries.length === 0) {
    return { content: rawYaml, changed: false }
  }

  const normalizedRaw = rawYaml.replace(/\r\n/g, '\n')
  if (!normalizedRaw.includes('@kadaliao/dsh-bots')) {
    const recruitingDir = defaultRecruitingWorkdir ?? getDefaultRecruitingWorkspaceDir()
    const workdirLines = normalizedEntries.map(([k, v]) => `      ${k}: ${escapeYamlScalar(v)}`)
    const entryBlock = [
      '- id: bots',
      '  name: "@kadaliao/dsh-bots"',
      '  config:',
      '    enabled: true',
      `    workdir: ${escapeYamlScalar(recruitingDir)}`,
      '    workdirs:',
      ...workdirLines,
      ''
    ].join('\n')
    const trimmed = normalizedRaw.trim()
    const next =
      !trimmed || trimmed === '[]' ? entryBlock : `${normalizedRaw.trimEnd()}\n${entryBlock}`
    return { content: next, changed: next !== normalizedRaw }
  }

  const lines = normalizedRaw.split('\n')
  // Locate the list item (`- ...`) that contains `@kadaliao/dsh-bots`
  const botsNameIdx = lines.findIndex((line) => line.includes('@kadaliao/dsh-bots'))
  if (botsNameIdx < 0) {
    return { content: rawYaml, changed: false }
  }

  let blockStart = botsNameIdx
  while (blockStart > 0 && !/^\s*-\s/.test(lines[blockStart])) {
    blockStart -= 1
  }
  const blockIndent = (/^(\s*)/.exec(lines[blockStart])?.[1] ?? '').length

  let blockEnd = lines.length
  for (let i = blockStart + 1; i < lines.length; i += 1) {
    const line = lines[i]
    if (!line.trim()) continue
    const indent = (/^(\s*)/.exec(line)?.[1] ?? '').length
    if (indent <= blockIndent && /^\s*-\s/.test(line)) {
      blockEnd = i
      break
    }
  }

  const block = lines.slice(blockStart, blockEnd)
  const configIdx = block.findIndex((l) => /^\s+config:\s*$/.test(l))
  if (configIdx < 0) {
    const configIndent = ' '.repeat(blockIndent + 2)
    const propIndent = ' '.repeat(blockIndent + 4)
    const entryIndent = ' '.repeat(blockIndent + 6)
    const insertLines = [
      `${configIndent}config:`,
      `${propIndent}workdirs:`,
      ...normalizedEntries.map(([k, v]) => `${entryIndent}${k}: ${escapeYamlScalar(v)}`)
    ]
    const updatedBlock = [...block, ...insertLines]
    const next = [...lines.slice(0, blockStart), ...updatedBlock, ...lines.slice(blockEnd)].join(
      '\n'
    )
    return { content: next, changed: next !== normalizedRaw }
  }

  const configIndentLen = (/^(\s*)/.exec(block[configIdx])?.[1] ?? '').length
  let configEnd = block.length
  for (let i = configIdx + 1; i < block.length; i += 1) {
    const line = block[i]
    if (!line.trim()) continue
    const indent = (/^(\s*)/.exec(line)?.[1] ?? '').length
    if (indent <= configIndentLen) {
      configEnd = i
      break
    }
  }

  const workdirsIdxRel = block
    .slice(configIdx + 1, configEnd)
    .findIndex((l) => /^\s+workdirs:\s*(?:\{\s*\})?\s*$/.test(l))

  let updatedBlock: string[]
  if (workdirsIdxRel < 0) {
    const propIndent = ' '.repeat(configIndentLen + 2)
    const entryIndent = ' '.repeat(configIndentLen + 4)
    const insertLines = [
      `${propIndent}workdirs:`,
      ...normalizedEntries.map(([k, v]) => `${entryIndent}${k}: ${escapeYamlScalar(v)}`)
    ]
    updatedBlock = [...block.slice(0, configEnd), ...insertLines, ...block.slice(configEnd)]
  } else {
    const workdirsIdx = configIdx + 1 + workdirsIdxRel
    const workdirsIndentLen = (/^(\s*)/.exec(block[workdirsIdx])?.[1] ?? '').length
    const entryIndent = ' '.repeat(workdirsIndentLen + 2)

    let workdirsEnd = configEnd
    for (let i = workdirsIdx + 1; i < configEnd; i += 1) {
      const line = block[i]
      if (!line.trim()) continue
      const indent = (/^(\s*)/.exec(line)?.[1] ?? '').length
      if (indent <= workdirsIndentLen) {
        workdirsEnd = i
        break
      }
    }

    const existingMap = new Map<string, string>()
    const existingOrder: string[] = []
    for (let i = workdirsIdx + 1; i < workdirsEnd; i += 1) {
      const m = /^\s*([^:\s#]+)\s*:\s*(.*?)\s*$/.exec(block[i])
      if (m) {
        const key = m[1].replace(/^['"]|['"]$/g, '')
        existingMap.set(key, m[2])
        if (!existingOrder.includes(key)) existingOrder.push(key)
      }
    }

    for (const [k, v] of normalizedEntries) {
      existingMap.set(k, escapeYamlScalar(v))
      if (!existingOrder.includes(k)) existingOrder.push(k)
    }

    const rebuilt = [
      `${' '.repeat(workdirsIndentLen)}workdirs:`,
      ...existingOrder.map((k) => `${entryIndent}${k}: ${existingMap.get(k) ?? ''}`)
    ]
    updatedBlock = [...block.slice(0, workdirsIdx), ...rebuilt, ...block.slice(workdirsEnd)]
  }

  const next = [...lines.slice(0, blockStart), ...updatedBlock, ...lines.slice(blockEnd)].join('\n')
  return { content: next, changed: next !== normalizedRaw }
}

export function readCordisBotsWorkdirsFromYaml(rawYaml: string): Record<string, string> {
  const result: Record<string, string> = {}
  const lines = rawYaml.replace(/\r\n/g, '\n').split('\n')
  const botsNameIdx = lines.findIndex((line) => line.includes('@kadaliao/dsh-bots'))
  if (botsNameIdx < 0) return result

  let blockStart = botsNameIdx
  while (blockStart > 0 && !/^\s*-\s/.test(lines[blockStart])) {
    blockStart -= 1
  }
  const blockIndent = (/^(\s*)/.exec(lines[blockStart])?.[1] ?? '').length
  let blockEnd = lines.length
  for (let i = blockStart + 1; i < lines.length; i += 1) {
    const line = lines[i]
    if (!line.trim()) continue
    const indent = (/^(\s*)/.exec(line)?.[1] ?? '').length
    if (indent <= blockIndent && /^\s*-\s/.test(line)) {
      blockEnd = i
      break
    }
  }
  const block = lines.slice(blockStart, blockEnd)
  const workdirsIdx = block.findIndex((l) => /^\s+workdirs:\s*$/.test(l))
  if (workdirsIdx < 0) return result
  const workdirsIndentLen = (/^(\s*)/.exec(block[workdirsIdx])?.[1] ?? '').length
  for (let i = workdirsIdx + 1; i < block.length; i += 1) {
    const line = block[i]
    if (!line.trim()) continue
    const indent = (/^(\s*)/.exec(line)?.[1] ?? '').length
    if (indent <= workdirsIndentLen) break
    const m = /^\s*([^:\s#]+)\s*:\s*(.*?)\s*$/.exec(line)
    if (m) {
      const k = m[1].replace(/^['"]|['"]$/g, '')
      const v = m[2].replace(/^['"]|['"]$/g, '')
      result[k] = v
    }
  }
  return result
}

export async function ensureCordisWorkdirsFile(
  patchPath: string,
  entries: Readonly<Record<string, string>>,
  defaultRecruitingWorkdir?: string
): Promise<{ changed: boolean; workdirs: Record<string, string> }> {
  await fs.mkdir(path.dirname(patchPath), { recursive: true })
  const raw = fsSync.existsSync(patchPath) ? await fs.readFile(patchPath, 'utf8') : ''
  const { content, changed } = upsertCordisBotsWorkdirsYaml(raw, entries, defaultRecruitingWorkdir)
  if (changed) {
    await fs.writeFile(patchPath, content.endsWith('\n') ? content : `${content}\n`, {
      encoding: 'utf8',
      mode: 0o600
    })
  }
  return {
    changed,
    workdirs: readCordisBotsWorkdirsFromYaml(content)
  }
}

import { randomUUID } from 'node:crypto'
import fsSync from 'node:fs'
import fs from 'node:fs/promises'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { ConfigStore } from './config-store.js'
import { redactSecrets } from './secret-store.js'

const DEFAULT_DINGTALK_API_BASE = 'https://api.dingtalk.com'
const DEFAULT_COOLDOWN_MS = 10 * 60 * 1000
const MAX_CUSTOM_TITLE_CHARS = 80

export const DINGTALK_SCENES = [
  'jd_clarify',
  'interview_schedule',
  'screening_reminder',
  'general_notice'
] as const

export type DingTalkScene = (typeof DINGTALK_SCENES)[number]

export const DEFAULT_DINGTALK_SCENE: DingTalkScene = 'jd_clarify'

export function isDingTalkScene(value: unknown): value is DingTalkScene {
  return typeof value === 'string' && (DINGTALK_SCENES as readonly string[]).includes(value)
}

function getSceneDisplayLabel(scene: DingTalkScene): string {
  switch (scene) {
    case 'jd_clarify':
      return '招聘需求确认'
    case 'interview_schedule':
      return '面试时间协调'
    case 'screening_reminder':
      return '简历筛选进度提醒'
    case 'general_notice':
      return '招聘协作通知'
  }
}

function sanitizeCustomTitle(raw?: string): string {
  const collapsed = String(raw ?? '')
    .replace(/[\r\n]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (!collapsed) return ''
  return collapsed.slice(0, MAX_CUSTOM_TITLE_CHARS).trim()
}

export interface DingTalkHmServiceOptions {
  configStore: ConfigStore
  envFilePath?: string
  dbPath?: string
  envOverride?: NodeJS.ProcessEnv
  fetchImpl?: typeof globalThis.fetch
  apiBase?: string
  cooldownMs?: number
}

export interface DingTalkHmStatus {
  configured: boolean
  envFilePath: string
  dbPath: string
  apiBase: string
  robotCodeConfigured: boolean
  allowedStaffCount: number
  allowedConversationCount: number
  openAskCount: number
}

export interface DingTalkAskHmInput {
  targetType: 'dm' | 'group'
  staffIds?: string[]
  openConversationId?: string
  jobTitle: string
  scene?: DingTalkScene
  questions?: string[]
  message?: string
  customTitle?: string
  contextSummary?: string
  topicRootId?: string
  execute?: boolean
  force?: boolean
}

export interface DingTalkAskHmResult {
  ok: boolean
  mode: 'preview' | 'sent' | 'cooldown_blocked' | 'allowlist_blocked'
  scene: DingTalkScene
  askId: string
  channelKey: string
  targetType: 'dm' | 'group'
  targetIds: string[]
  jobTitle: string
  title: string
  markdown: string
  processQueryKeys?: string[]
  blockedReason?: string
  cooldownRemainingSec?: number
  checkedAt: string
}

function parseDotEnv(raw: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const cleaned = trimmed.startsWith('export ') ? trimmed.slice(7).trim() : trimmed
    const eq = cleaned.indexOf('=')
    if (eq <= 0) continue
    const key = cleaned.slice(0, eq).trim()
    let val = cleaned.slice(eq + 1).trim()
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1)
    }
    if (key) out[key] = val
  }
  return out
}

function parseCsvSet(raw?: string): Set<string> {
  return new Set(
    String(raw ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
  )
}

export function formatDingTalkSceneMarkdown(params: {
  scene?: DingTalkScene
  jobTitle: string
  questions?: string[]
  message?: string
  customTitle?: string
  contextSummary?: string
  askId: string
}): { title: string; markdown: string } {
  const scene: DingTalkScene = params.scene ?? DEFAULT_DINGTALK_SCENE
  const jobTitle = params.jobTitle.trim()
  const contextSummary = params.contextSummary?.trim() ?? ''
  const message = params.message?.trim() ?? ''
  const questions = (params.questions ?? []).map((q) => q.trim()).filter(Boolean)
  const customTitle = sanitizeCustomTitle(params.customTitle)

  if (scene === 'jd_clarify') {
    const title = `招聘需求确认：${jobTitle}`
    const lines = [
      `### 招聘需求确认｜${jobTitle}`,
      '',
      ...(contextSummary ? [`> ${contextSummary}`, ''] : []),
      ...(message ? [message, ''] : []),
      ...(questions.length > 0
        ? [
            '为帮助招聘团队更精准寻访，请确认以下关键问题：',
            ...questions.map((q, idx) => `${idx + 1}. ${q}`),
            ''
          ]
        : []),
      '直接回复本消息（群内请 `@AI寻聘bot`）即可，确认后将自动同步至岗位画像校准台。',
      '',
      `<sub>追踪编号：${params.askId}</sub>`
    ]
    return { title, markdown: lines.join('\n') }
  }

  let defaultPrefix: string
  let footer: string
  if (scene === 'interview_schedule') {
    defaultPrefix = '面试时间协调'
    footer = '方便时请直接回复可用时间段，我会同步给招聘负责人安排。'
  } else if (scene === 'screening_reminder') {
    defaultPrefix = '简历筛选进度提醒'
    footer = '方便时请回复当前筛选进展或需要补充的信息，我会同步给招聘负责人。'
  } else {
    defaultPrefix = '招聘协作通知'
    footer = '如需反馈，直接回复本消息即可。'
  }

  const heading = customTitle || `${defaultPrefix}｜${jobTitle}`
  const title = customTitle || `${defaultPrefix}：${jobTitle}`
  const lines = [
    `### ${heading}`,
    '',
    ...(contextSummary ? [`> ${contextSummary}`, ''] : []),
    ...(message ? [message, ''] : []),
    ...(questions.length > 0 ? [...questions.map((q, idx) => `${idx + 1}. ${q}`), ''] : []),
    footer,
    '',
    `<sub>追踪编号：${params.askId}</sub>`
  ]
  return { title, markdown: lines.join('\n') }
}

export function formatHmClarificationMarkdown(params: {
  jobTitle: string
  questions: string[]
  contextSummary?: string
  askId: string
}): { title: string; markdown: string } {
  return formatDingTalkSceneMarkdown({
    scene: 'jd_clarify',
    jobTitle: params.jobTitle,
    questions: params.questions,
    contextSummary: params.contextSummary,
    askId: params.askId
  })
}

export class DingTalkHmService {
  private readonly configStore: ConfigStore
  private readonly envFilePath: string
  private readonly dbPath: string
  private readonly envOverride?: NodeJS.ProcessEnv
  private readonly fetchImpl?: typeof globalThis.fetch
  private readonly apiBase: string
  private readonly cooldownMs: number
  private cachedToken: string | null = null
  private tokenExpiresAt = 0

  constructor(options: DingTalkHmServiceOptions) {
    this.configStore = options.configStore
    this.envFilePath =
      options.envFilePath ?? path.join(this.configStore.getWorkbenchDir(), 'dingtalk-bridge.env')
    this.dbPath =
      options.dbPath ?? path.join(this.configStore.getWorkbenchDir(), 'dingtalk-bridge.sqlite')
    this.envOverride = options.envOverride
    this.fetchImpl = options.fetchImpl
    this.apiBase = (options.apiBase || DEFAULT_DINGTALK_API_BASE).replace(/\/+$/, '')
    this.cooldownMs = options.cooldownMs ?? DEFAULT_COOLDOWN_MS
  }

  private async resolveEnv(): Promise<NodeJS.ProcessEnv> {
    const baseEnv = this.envOverride ?? process.env
    let fileEnv: Record<string, string> = {}
    try {
      const raw = await fs.readFile(this.envFilePath, 'utf8')
      fileEnv = parseDotEnv(raw)
    } catch {
      fileEnv = {}
    }
    const merged: NodeJS.ProcessEnv = { ...baseEnv }
    for (const key of [
      'DINGTALK_CLIENT_ID',
      'DINGTALK_CLIENT_SECRET',
      'DINGTALK_ROBOT_CODE',
      'DINGTALK_ALLOWED_STAFF_IDS',
      'DINGTALK_ALLOWED_CONVERSATION_IDS'
    ]) {
      if (!merged[key] && fileEnv[key]) {
        merged[key] = fileEnv[key]
      }
    }
    return merged
  }

  private withDb<T>(fn: (db: DatabaseSync) => T): T {
    fsSync.mkdirSync(path.dirname(this.dbPath), { recursive: true, mode: 0o700 })
    const db = new DatabaseSync(this.dbPath)
    try {
      db.exec('PRAGMA journal_mode = WAL;')
      db.exec(`
        CREATE TABLE IF NOT EXISTS dingtalk_outbound_asks (
          ask_id TEXT PRIMARY KEY,
          channel_key TEXT NOT NULL,
          target_type TEXT NOT NULL,
          target_id TEXT NOT NULL,
          job_title TEXT NOT NULL,
          scene TEXT NOT NULL DEFAULT 'jd_clarify',
          questions_json TEXT NOT NULL,
          topic_root_id TEXT NOT NULL DEFAULT '',
          sent_at INTEGER NOT NULL,
          replied_at INTEGER,
          status TEXT NOT NULL DEFAULT 'open'
        );
        CREATE INDEX IF NOT EXISTS idx_asks_channel ON dingtalk_outbound_asks(channel_key, status, sent_at DESC);
      `)
      const cols = db.prepare('PRAGMA table_info(dingtalk_outbound_asks)').all() as Array<{
        name?: string
      }>
      if (!cols.some((c) => c.name === 'scene')) {
        db.exec(
          "ALTER TABLE dingtalk_outbound_asks ADD COLUMN scene TEXT NOT NULL DEFAULT 'jd_clarify';"
        )
      }
      db.exec(
        'CREATE INDEX IF NOT EXISTS idx_asks_channel_scene ON dingtalk_outbound_asks(channel_key, scene, job_title, sent_at DESC);'
      )
      return fn(db)
    } finally {
      db.close()
    }
  }

  private redact(text: string, env: NodeJS.ProcessEnv): string {
    let out = redactSecrets(text)
    for (const secret of [env.DINGTALK_CLIENT_ID, env.DINGTALK_CLIENT_SECRET, this.cachedToken]) {
      const clean = (secret ?? '').trim()
      if (clean.length >= 6) {
        out = out.split(clean).join('[REDACTED]')
      }
    }
    return out
  }

  async getStatus(): Promise<DingTalkHmStatus> {
    const env = await this.resolveEnv()
    const allowedStaff = parseCsvSet(env.DINGTALK_ALLOWED_STAFF_IDS)
    const allowedConvs = parseCsvSet(env.DINGTALK_ALLOWED_CONVERSATION_IDS)
    let openAskCount = 0
    try {
      openAskCount = this.withDb((db) => {
        const row = db
          .prepare(`SELECT COUNT(*) AS cnt FROM dingtalk_outbound_asks WHERE status = 'open'`)
          .get() as { cnt?: number } | undefined
        return Number(row?.cnt ?? 0)
      })
    } catch {
      openAskCount = 0
    }
    const clientId = (env.DINGTALK_CLIENT_ID ?? '').trim()
    const clientSecret = (env.DINGTALK_CLIENT_SECRET ?? '').trim()
    const robotCode = (env.DINGTALK_ROBOT_CODE ?? clientId).trim()
    return {
      configured: Boolean(clientId && clientSecret),
      envFilePath: this.envFilePath,
      dbPath: this.dbPath,
      apiBase: this.apiBase,
      robotCodeConfigured: Boolean(robotCode),
      allowedStaffCount: allowedStaff.size,
      allowedConversationCount: allowedConvs.size,
      openAskCount
    }
  }

  private async getAccessToken(env: NodeJS.ProcessEnv): Promise<string> {
    const now = Date.now()
    if (this.cachedToken && now < this.tokenExpiresAt - 60_000) {
      return this.cachedToken
    }
    const clientId = (env.DINGTALK_CLIENT_ID ?? '').trim()
    const clientSecret = (env.DINGTALK_CLIENT_SECRET ?? '').trim()
    if (!clientId || !clientSecret) {
      throw new Error(
        `DINGTALK_CREDENTIALS_MISSING: 未检测到钉钉应用凭据（请配置环境变量 DINGTALK_CLIENT_ID/DINGTALK_CLIENT_SECRET 或 ${this.envFilePath}）。`
      )
    }
    const fetchFn = this.fetchImpl ?? globalThis.fetch
    const res = await fetchFn(`${this.apiBase}/v1.0/oauth2/accessToken`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ appKey: clientId, appSecret: clientSecret })
    })
    const txt = await res.text()
    let data: Record<string, unknown> = {}
    try {
      data = JSON.parse(txt) as Record<string, unknown>
    } catch {
      data = {}
    }
    if (!res.ok || !data.accessToken) {
      throw new Error(
        this.redact(
          `DINGTALK_TOKEN_FAILED (${res.status}): ${String(data.message ?? txt.slice(0, 200))}`,
          env
        )
      )
    }
    this.cachedToken = String(data.accessToken)
    const expireSec = Number(data.expireIn) || 7200
    this.tokenExpiresAt = now + expireSec * 1000
    return this.cachedToken
  }

  async askHiringManager(input: DingTalkAskHmInput): Promise<DingTalkAskHmResult> {
    const checkedAt = new Date().toISOString()
    if (input.scene !== undefined && !isDingTalkScene(input.scene)) {
      throw new Error(
        `DINGTALK_ASK_SCENE_INVALID: scene 必须为 ${DINGTALK_SCENES.join(' | ')} 之一`
      )
    }
    const scene: DingTalkScene = input.scene ?? DEFAULT_DINGTALK_SCENE
    const jobTitle = input.jobTitle.trim()
    if (!jobTitle) {
      throw new Error('DINGTALK_ASK_JOB_REQUIRED: jobTitle 不能为空')
    }
    const questions = (input.questions ?? []).map((q) => q.trim()).filter(Boolean)
    const message = (input.message ?? '').trim()
    const contextSummary = (input.contextSummary ?? '').trim()
    const customTitle = sanitizeCustomTitle(input.customTitle)
    if (questions.length === 0 && !message && !contextSummary) {
      throw new Error(
        'DINGTALK_ASK_CONTENT_REQUIRED: 至少提供 questions、message 或 contextSummary 中的一项内容'
      )
    }

    const targetIds =
      input.targetType === 'dm'
        ? (input.staffIds ?? []).map((s) => s.trim()).filter(Boolean)
        : [String(input.openConversationId ?? '').trim()].filter(Boolean)
    if (targetIds.length === 0) {
      throw new Error(
        input.targetType === 'dm'
          ? 'DINGTALK_ASK_STAFF_REQUIRED: 单聊发送必须提供至少一个 staffId'
          : 'DINGTALK_ASK_CONVERSATION_REQUIRED: 群聊发送必须提供 openConversationId'
      )
    }

    const primaryTarget = targetIds[0]!
    const channelKey =
      input.targetType === 'group' ? `group:${primaryTarget}` : `dm:${primaryTarget}`
    const askId = `ask-${randomUUID().slice(0, 8)}`
    const { title, markdown } = formatDingTalkSceneMarkdown({
      scene,
      jobTitle,
      questions,
      message: message || undefined,
      customTitle: customTitle || undefined,
      contextSummary: contextSummary || undefined,
      askId
    })

    const env = await this.resolveEnv()

    // 1. Optional allowlist check
    const allowedStaff = parseCsvSet(env.DINGTALK_ALLOWED_STAFF_IDS)
    const allowedConvs = parseCsvSet(env.DINGTALK_ALLOWED_CONVERSATION_IDS)
    if (input.targetType === 'dm' && allowedStaff.size > 0) {
      const unauthorized = targetIds.filter((id) => !allowedStaff.has(id))
      if (unauthorized.length > 0) {
        return {
          ok: false,
          mode: 'allowlist_blocked',
          scene,
          askId,
          channelKey,
          targetType: input.targetType,
          targetIds,
          jobTitle,
          title,
          markdown,
          blockedReason: `目标 staffId（${unauthorized.join(', ')}）不在允许白名单 DINGTALK_ALLOWED_STAFF_IDS 中。`,
          checkedAt
        }
      }
    }
    if (input.targetType === 'group' && allowedConvs.size > 0 && !allowedConvs.has(primaryTarget)) {
      return {
        ok: false,
        mode: 'allowlist_blocked',
        scene,
        askId,
        channelKey,
        targetType: input.targetType,
        targetIds,
        jobTitle,
        title,
        markdown,
        blockedReason: `目标群会话 ${primaryTarget} 不在允许白名单 DINGTALK_ALLOWED_CONVERSATION_IDS 中。`,
        checkedAt
      }
    }

    // 2. Preview mode (default execute=false -> 0 network calls)
    if (input.execute !== true) {
      return {
        ok: true,
        mode: 'preview',
        scene,
        askId,
        channelKey,
        targetType: input.targetType,
        targetIds,
        jobTitle,
        title,
        markdown,
        checkedAt
      }
    }

    // 3. Anti-spam cooldown check (10m per channelKey + scene + jobTitle unless force=true)
    const nowMs = Date.now()
    if (input.force !== true && this.cooldownMs > 0) {
      const recent = this.withDb((db) => {
        const row = db
          .prepare(
            `SELECT ask_id, sent_at FROM dingtalk_outbound_asks
             WHERE channel_key = ? AND scene = ? AND job_title = ? AND sent_at >= ?
             ORDER BY sent_at DESC LIMIT 1`
          )
          .get(channelKey, scene, jobTitle, nowMs - this.cooldownMs) as
          | { ask_id?: string; sent_at?: number }
          | undefined
        return row
      })
      if (recent?.sent_at) {
        const remSec = Math.max(1, Math.ceil((recent.sent_at + this.cooldownMs - nowMs) / 1000))
        return {
          ok: false,
          mode: 'cooldown_blocked',
          scene,
          askId,
          channelKey,
          targetType: input.targetType,
          targetIds,
          jobTitle,
          title,
          markdown,
          cooldownRemainingSec: remSec,
          blockedReason: `距离上次向同一对象发送岗位「${jobTitle}」（${getSceneDisplayLabel(scene)}）不足冷却窗口（剩余约 ${remSec} 秒，上次编号 ${recent.ask_id}）；如确需立即补发请传 force: true。`,
          checkedAt
        }
      }
    }

    // 4. Live DingTalk OpenAPI send
    const token = await this.getAccessToken(env)
    const robotCode = (env.DINGTALK_ROBOT_CODE ?? env.DINGTALK_CLIENT_ID ?? '').trim()
    const fetchFn = this.fetchImpl ?? globalThis.fetch

    const endpoint =
      input.targetType === 'dm'
        ? `${this.apiBase}/v1.0/robot/oToMessages/batchSend`
        : `${this.apiBase}/v1.0/robot/groupMessages/send`
    const payload =
      input.targetType === 'dm'
        ? {
            robotCode,
            userIds: targetIds,
            msgKey: 'sampleMarkdown',
            msgParam: JSON.stringify({ title, text: markdown })
          }
        : {
            robotCode,
            openConversationId: primaryTarget,
            msgKey: 'sampleMarkdown',
            msgParam: JSON.stringify({ title, text: markdown })
          }

    const res = await fetchFn(endpoint, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-acs-dingtalk-access-token': token
      },
      body: JSON.stringify(payload)
    })
    const txt = await res.text()
    let data: Record<string, unknown> = {}
    try {
      data = JSON.parse(txt) as Record<string, unknown>
    } catch {
      data = {}
    }
    if (!res.ok) {
      throw new Error(
        this.redact(
          `DINGTALK_SEND_FAILED (${res.status}): ${String(data.message ?? txt.slice(0, 200))}`,
          env
        )
      )
    }

    // 5. Persist outbound ask so replies re-attach to this job, scene & @zp topic
    const topicRootId = (input.topicRootId ?? '').trim()
    const trackedItems =
      questions.length > 0 ? questions : [message || contextSummary].filter(Boolean)
    this.withDb((db) => {
      const stmt = db.prepare(
        `INSERT INTO dingtalk_outbound_asks
          (ask_id, channel_key, target_type, target_id, job_title, scene, questions_json, topic_root_id, sent_at, status)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'open')`
      )
      for (const tid of targetIds) {
        const ck = input.targetType === 'group' ? `group:${tid}` : `dm:${tid}`
        stmt.run(
          targetIds.length === 1 ? askId : `${askId}-${tid}`,
          ck,
          input.targetType,
          tid,
          jobTitle,
          scene,
          JSON.stringify(trackedItems),
          topicRootId,
          nowMs
        )
      }
    })

    const processQueryKeys = data.processQueryKey ? [String(data.processQueryKey)] : []
    return {
      ok: true,
      mode: 'sent',
      scene,
      askId,
      channelKey,
      targetType: input.targetType,
      targetIds,
      jobTitle,
      title,
      markdown,
      processQueryKeys,
      checkedAt
    }
  }
}

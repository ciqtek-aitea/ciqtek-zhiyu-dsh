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
  relayEnvFilePath?: string
  dbPath?: string
  envOverride?: NodeJS.ProcessEnv
  fetchImpl?: typeof globalThis.fetch
  apiBase?: string
  cooldownMs?: number
}

export interface DingTalkRecipientCandidate {
  name: string
  employeeNo: string
  department: string
  title: string
  staffId: string
}

export interface DingTalkHmStatus {
  configured: boolean
  hubMode?: 'cloud' | 'local'
  streamConnected?: boolean
  oneidDirectoryConfigured?: boolean
  hostId?: string | null
  envFilePath: string
  dbPath: string
  apiBase: string
  robotCodeConfigured: boolean
  allowedStaffCount: number
  allowedConversationCount: number
  openAskCount: number
  pendingDeliveryCount?: number
}

export interface DingTalkAskHmInput {
  targetType: 'dm' | 'group'
  staffIds?: string[]
  recipientQuery?: string
  openConversationId?: string
  jobTitle: string
  scene?: DingTalkScene
  questions?: string[]
  message?: string
  customTitle?: string
  contextSummary?: string
  topicRootId?: string
  hrLabel?: string
  execute?: boolean
  force?: boolean
}

export interface DingTalkUnboundRecipient {
  name: string
  employeeNo: string
  department: string
  title: string
  status?: string
}

export interface DingTalkAskHmResult {
  ok: boolean
  mode:
    | 'preview'
    | 'sent'
    | 'cooldown_blocked'
    | 'allowlist_blocked'
    | 'recipient_disambiguation_required'
    | 'recipient_not_found'
    | 'recipient_dingtalk_unbound'
  scene: DingTalkScene
  askId: string
  channelKey: string
  targetType: 'dm' | 'group'
  targetIds: string[]
  jobTitle: string
  title: string
  markdown: string
  processQueryKeys?: string[]
  candidates?: DingTalkRecipientCandidate[]
  unboundRecipients?: DingTalkUnboundRecipient[]
  resolvedRecipient?: DingTalkRecipientCandidate
  truncated?: boolean
  disambiguationReason?: string
  blockedReason?: string
  cooldownRemainingSec?: number
  checkedAt: string
}

interface RelayHubConfig {
  publicBaseUrl: string
  hostId: string
  hostSecret: string
}

function normalizeHubPublicBaseUrl(rawUrl: string, hostId: string): string {
  let base = rawUrl.trim().replace(/\/+$/, '')
  const cleanHostId = hostId.trim()
  if (!base || !cleanHostId) return base
  const escapedHostId = cleanHostId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const suffixRe = new RegExp(`(?:/h/${escapedHostId})+$`, 'i')
  base = base.replace(suffixRe, '').replace(/\/+$/, '')
  return base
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

function dedupeStringsPreserveOrder(items: readonly string[]): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const raw of items) {
    const clean = String(raw ?? '').trim()
    if (!clean || seen.has(clean)) continue
    seen.add(clean)
    out.push(clean)
  }
  return out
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
  private readonly relayEnvFilePath: string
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
    this.relayEnvFilePath =
      options.relayEnvFilePath ??
      path.join(this.configStore.getWorkbenchDir(), 'dshbots-relay.env')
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
      'DINGTALK_ALLOWED_CONVERSATION_IDS',
      'DINGTALK_FORCE_LOCAL'
    ]) {
      if (!merged[key] && fileEnv[key]) {
        merged[key] = fileEnv[key]
      }
    }
    return merged
  }

  private async resolveRelayHubConfig(env: NodeJS.ProcessEnv): Promise<RelayHubConfig | null> {
    if ((env.DINGTALK_FORCE_LOCAL ?? '').trim() === '1') {
      return null
    }
    let relayFileEnv: Record<string, string> = {}
    try {
      const raw = await fs.readFile(this.relayEnvFilePath, 'utf8')
      relayFileEnv = parseDotEnv(raw)
    } catch {
      relayFileEnv = {}
    }
    const hostId = (relayFileEnv.TUNNEL_HOST_ID ?? '').trim().toLowerCase()
    const rawBase = (relayFileEnv.TUNNEL_PUBLIC_BASE_URL ?? '').trim()
    const hostSecret = (relayFileEnv.TUNNEL_HOST_SECRET ?? '').trim()
    if (!hostId || !rawBase || !hostSecret) {
      return null
    }
    const publicBaseUrl = normalizeHubPublicBaseUrl(rawBase, hostId)
    if (!publicBaseUrl) return null
    return { publicBaseUrl, hostId, hostSecret }
  }

  private withDb<T>(fn: (db: DatabaseSync) => T): T {
    fsSync.mkdirSync(path.dirname(this.dbPath), { recursive: true, mode: 0o700 })
    const db = new DatabaseSync(this.dbPath)
    try {
      db.exec('PRAGMA journal_mode = WAL;')
      db.exec('PRAGMA busy_timeout = 5000;')
      db.exec(`
        CREATE TABLE IF NOT EXISTS dingtalk_counters (
          name TEXT PRIMARY KEY,
          value INTEGER NOT NULL
        );
        INSERT OR IGNORE INTO dingtalk_counters (name, value) VALUES ('outbound_ask_sent_seq', 0);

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
          sent_seq INTEGER NOT NULL DEFAULT 0,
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
      if (!cols.some((c) => c.name === 'sent_seq')) {
        db.exec(
          'ALTER TABLE dingtalk_outbound_asks ADD COLUMN sent_seq INTEGER NOT NULL DEFAULT 0;'
        )
      }
      // Backfill monotonic sent_seq for any existing open/replied rows missing it (P1-R3-11)
      const missingSeq = db
        .prepare(
          `SELECT ask_id FROM dingtalk_outbound_asks
           WHERE status IN ('open', 'replied') AND sent_seq = 0
           ORDER BY sent_at ASC, rowid ASC`
        )
        .all() as Array<{ ask_id?: string }>
      if (missingSeq.length > 0) {
        db.exec('BEGIN IMMEDIATE')
        try {
          const maxRow = db
            .prepare('SELECT COALESCE(MAX(sent_seq), 0) AS m FROM dingtalk_outbound_asks')
            .get() as { m?: number } | undefined
          const curRow = db
            .prepare(`SELECT value FROM dingtalk_counters WHERE name = 'outbound_ask_sent_seq'`)
            .get() as { value?: number } | undefined
          let seq = Math.max(Number(maxRow?.m ?? 0), Number(curRow?.value ?? 0))
          const upd = db.prepare('UPDATE dingtalk_outbound_asks SET sent_seq = ? WHERE ask_id = ?')
          for (const r of missingSeq) {
            if (!r.ask_id) continue
            seq += 1
            upd.run(seq, r.ask_id)
          }
          db.prepare(
            `UPDATE dingtalk_counters SET value = ? WHERE name = 'outbound_ask_sent_seq'`
          ).run(seq)
          db.exec('COMMIT')
        } catch (err) {
          try {
            db.exec('ROLLBACK')
          } catch {
            // ignore
          }
          throw err
        }
      }
      db.exec(
        'CREATE INDEX IF NOT EXISTS idx_asks_channel_scene ON dingtalk_outbound_asks(channel_key, scene, job_title, sent_at DESC);'
      )
      return fn(db)
    } finally {
      db.close()
    }
  }

  private redact(text: string, env: NodeJS.ProcessEnv, extraSecrets: string[] = []): string {
    let out = redactSecrets(text)
    for (const secret of [
      env.DINGTALK_CLIENT_ID,
      env.DINGTALK_CLIENT_SECRET,
      this.cachedToken,
      ...extraSecrets
    ]) {
      const clean = (secret ?? '').trim()
      if (clean.length >= 6) {
        out = out.split(clean).join('[REDACTED]')
      }
    }
    return out
  }

  async getStatus(): Promise<DingTalkHmStatus> {
    const env = await this.resolveEnv()
    const relay = await this.resolveRelayHubConfig(env)
    if (relay) {
      const fetchFn = this.fetchImpl ?? globalThis.fetch
      try {
        const res = await fetchFn(`${relay.publicBaseUrl}/dingtalk/status`, {
          method: 'GET',
          headers: {
            accept: 'application/json',
            authorization: `Bearer ${relay.hostId}:${relay.hostSecret}`
          }
        })
        const txt = await res.text()
        let data: Record<string, unknown> = {}
        try {
          data = JSON.parse(txt) as Record<string, unknown>
        } catch {
          data = {}
        }
        const ok = res.ok && data.ok === true
        return {
          configured: ok && data.configured === true,
          hubMode: 'cloud',
          streamConnected: ok && data.streamConnected === true,
          oneidDirectoryConfigured: ok && data.oneidDirectoryConfigured === true,
          hostId: relay.hostId,
          envFilePath: this.relayEnvFilePath,
          dbPath: this.dbPath,
          apiBase: relay.publicBaseUrl,
          robotCodeConfigured: ok && data.configured === true,
          allowedStaffCount: 0,
          allowedConversationCount: 0,
          openAskCount: Number(data.openAskCount ?? 0),
          pendingDeliveryCount: Number(data.pendingDeliveryCount ?? 0)
        }
      } catch {
        return {
          configured: false,
          hubMode: 'cloud',
          streamConnected: false,
          oneidDirectoryConfigured: false,
          hostId: relay.hostId,
          envFilePath: this.relayEnvFilePath,
          dbPath: this.dbPath,
          apiBase: relay.publicBaseUrl,
          robotCodeConfigured: false,
          allowedStaffCount: 0,
          allowedConversationCount: 0,
          openAskCount: 0,
          pendingDeliveryCount: 0
        }
      }
    }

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
      hubMode: 'local',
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
    const recipientQuery = (input.recipientQuery ?? '').trim()
    if (questions.length === 0 && !message && !contextSummary) {
      throw new Error(
        'DINGTALK_ASK_CONTENT_REQUIRED: 至少提供 questions、message 或 contextSummary 中的一项内容'
      )
    }

    const targetIds =
      input.targetType === 'dm'
        ? dedupeStringsPreserveOrder(input.staffIds ?? [])
        : dedupeStringsPreserveOrder([String(input.openConversationId ?? '')])
    if (input.targetType === 'dm' && targetIds.length === 0 && !recipientQuery) {
      throw new Error('DINGTALK_ASK_STAFF_REQUIRED: 单聊发送必须提供 staffIds 或 recipientQuery')
    }
    if (input.targetType === 'group' && targetIds.length === 0) {
      throw new Error('DINGTALK_ASK_CONVERSATION_REQUIRED: 群聊发送必须提供 openConversationId')
    }

    const env = await this.resolveEnv()
    const relay = await this.resolveRelayHubConfig(env)

    // Cloud DingTalk Hub mode (default on all HR Macs with dshbots-relay.env unless DINGTALK_FORCE_LOCAL=1)
    if (relay) {
      const fetchFn = this.fetchImpl ?? globalThis.fetch
      const res = await fetchFn(`${relay.publicBaseUrl}/dingtalk/send`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json',
          authorization: `Bearer ${relay.hostId}:${relay.hostSecret}`
        },
        body: JSON.stringify({
          targetType: input.targetType,
          ...(targetIds.length > 0 && input.targetType === 'dm' ? { staffIds: targetIds } : {}),
          ...(recipientQuery ? { recipientQuery } : {}),
          ...(input.targetType === 'group' ? { openConversationId: targetIds[0] } : {}),
          jobTitle,
          scene,
          ...(questions.length > 0 ? { questions } : {}),
          ...(message ? { message } : {}),
          ...(customTitle ? { customTitle } : {}),
          ...(contextSummary ? { contextSummary } : {}),
          ...(input.topicRootId ? { topicRootId: input.topicRootId.trim() } : {}),
          ...(input.hrLabel ? { hrLabel: input.hrLabel.trim() } : {}),
          execute: input.execute === true,
          force: input.force === true
        })
      })
      const txt = await res.text()
      let data: Record<string, unknown> = {}
      try {
        data = JSON.parse(txt) as Record<string, unknown>
      } catch {
        data = {}
      }
      if (res.status === 404 && data.mode === 'recipient_not_found') {
        return {
          ok: false,
          mode: 'recipient_not_found',
          scene,
          askId: String(data.askId ?? `ask-${randomUUID().slice(0, 8)}`),
          channelKey: '',
          targetType: input.targetType,
          targetIds: [],
          jobTitle,
          title: '',
          markdown: '',
          ...(typeof data.truncated === 'boolean' ? { truncated: data.truncated } : {}),
          blockedReason: String(
            data.blockedReason ?? data.message ?? `未在通讯录中找到「${recipientQuery}」`
          ),
          checkedAt: String(data.checkedAt ?? checkedAt)
        }
      }
      if (res.status === 422 && data.mode === 'recipient_dingtalk_unbound') {
        return {
          ok: false,
          mode: 'recipient_dingtalk_unbound',
          scene,
          askId: String(data.askId ?? `ask-${randomUUID().slice(0, 8)}`),
          channelKey: '',
          targetType: input.targetType,
          targetIds: [],
          jobTitle,
          title: '',
          markdown: '',
          ...(Array.isArray(data.unboundRecipients)
            ? { unboundRecipients: data.unboundRecipients as DingTalkUnboundRecipient[] }
            : {}),
          blockedReason: String(
            data.blockedReason ??
              data.message ??
              `精确匹配「${recipientQuery}」未绑定钉钉账号或已停用`
          ),
          checkedAt: String(data.checkedAt ?? checkedAt)
        }
      }
      if (!res.ok) {
        const code = String(data.code ?? `DINGTALK_CLOUD_SEND_FAILED_${res.status}`)
        const reason = String(data.message ?? data.reason ?? txt.slice(0, 200))
        throw new Error(this.redact(`${code}: ${reason}`, env, [relay.hostSecret]))
      }
      return {
        ok: Boolean(data.ok),
        mode: (data.mode as DingTalkAskHmResult['mode']) ?? (input.execute === true ? 'sent' : 'preview'),
        scene: isDingTalkScene(data.scene) ? data.scene : scene,
        askId: String(data.askId ?? `ask-${randomUUID().slice(0, 8)}`),
        channelKey: String(data.channelKey ?? ''),
        targetType: input.targetType,
        targetIds: Array.isArray(data.targetIds) ? data.targetIds.map(String) : targetIds,
        jobTitle: String(data.jobTitle ?? jobTitle),
        title: String(data.title ?? ''),
        markdown: String(data.markdown ?? ''),
        ...(Array.isArray(data.processQueryKeys)
          ? { processQueryKeys: data.processQueryKeys.map(String) }
          : {}),
        ...(Array.isArray(data.candidates)
          ? { candidates: data.candidates as DingTalkRecipientCandidate[] }
          : {}),
        ...(Array.isArray(data.unboundRecipients)
          ? { unboundRecipients: data.unboundRecipients as DingTalkUnboundRecipient[] }
          : {}),
        ...(data.resolvedRecipient && typeof data.resolvedRecipient === 'object'
          ? { resolvedRecipient: data.resolvedRecipient as DingTalkRecipientCandidate }
          : {}),
        ...(typeof data.truncated === 'boolean' ? { truncated: data.truncated } : {}),
        ...(typeof data.disambiguationReason === 'string'
          ? { disambiguationReason: data.disambiguationReason }
          : {}),
        ...(typeof data.blockedReason === 'string' ? { blockedReason: data.blockedReason } : {}),
        ...(typeof data.cooldownRemainingSec === 'number'
          ? { cooldownRemainingSec: data.cooldownRemainingSec }
          : {}),
        checkedAt: String(data.checkedAt ?? checkedAt)
      }
    }

    if (input.targetType === 'dm' && targetIds.length === 0) {
      throw new Error(
        'DINGTALK_RECIPIENT_LOOKUP_REQUIRES_CLOUD_HUB: 当前为本地直连模式，按姓名/工号查人（recipientQuery）需启用云端中枢（dshbots-relay.env）；请直接提供 staffIds。'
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

    // 3. Atomic per-recipient anti-spam cooldown reservation (BEGIN IMMEDIATE, P1-11)
    const nowMs = Date.now()
    const topicRootId = (input.topicRootId ?? '').trim()
    const trackedItems =
      questions.length > 0 ? questions : [message || contextSummary].filter(Boolean)
    const reservationEntries = targetIds.map((tid) => ({
      tid,
      ck: input.targetType === 'group' ? `group:${tid}` : `dm:${tid}`,
      rowAskId: targetIds.length === 1 ? askId : `${askId}-${tid}`
    }))

    const reservation = this.withDb((db) => {
      db.exec('BEGIN IMMEDIATE')
      try {
        if (input.force !== true && this.cooldownMs > 0) {
          const checkStmt = db.prepare(
            `SELECT ask_id, sent_at FROM dingtalk_outbound_asks
             WHERE channel_key = ? AND scene = ? AND job_title = ?
               AND status IN ('sending', 'open', 'replied')
               AND sent_at >= ?
             ORDER BY sent_at DESC LIMIT 1`
          )
          for (const entry of reservationEntries) {
            const recent = checkStmt.get(
              entry.ck,
              scene,
              jobTitle,
              nowMs - this.cooldownMs
            ) as { ask_id?: string; sent_at?: number } | undefined
            if (recent?.sent_at) {
              db.exec('ROLLBACK')
              return {
                ok: false as const,
                blockedRecipient: entry.tid,
                blockedChannelKey: entry.ck,
                recentAskId: String(recent.ask_id ?? ''),
                remainingMs: Math.max(0, recent.sent_at + this.cooldownMs - nowMs)
              }
            }
          }
        }
        const insertStmt = db.prepare(
          `INSERT INTO dingtalk_outbound_asks
            (ask_id, channel_key, target_type, target_id, job_title, scene, questions_json, topic_root_id, sent_at, sent_seq, status)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 'sending')`
        )
        const questionsJson = JSON.stringify(trackedItems)
        for (const entry of reservationEntries) {
          insertStmt.run(
            entry.rowAskId,
            entry.ck,
            input.targetType,
            entry.tid,
            jobTitle,
            scene,
            questionsJson,
            topicRootId,
            nowMs
          )
        }
        db.exec('COMMIT')
        return {
          ok: true as const,
          reservedAskIds: reservationEntries.map((e) => e.rowAskId)
        }
      } catch (err) {
        try {
          db.exec('ROLLBACK')
        } catch {
          // ignore rollback failure
        }
        throw err
      }
    })

    if (!reservation.ok) {
      const remSec = Math.max(1, Math.ceil(reservation.remainingMs / 1000))
      return {
        ok: false,
        mode: 'cooldown_blocked',
        scene,
        askId,
        channelKey: reservation.blockedChannelKey,
        targetType: input.targetType,
        targetIds,
        jobTitle,
        title,
        markdown,
        cooldownRemainingSec: remSec,
        blockedReason: `距离上次向 ${reservation.blockedRecipient} 发送岗位「${jobTitle}」（${getSceneDisplayLabel(scene)}）不足冷却窗口（剩余约 ${remSec} 秒，上次编号 ${reservation.recentAskId}）；如确需立即补发请传 force: true。`,
        checkedAt
      }
    }

    const releaseReservedSlots = () => {
      this.withDb((db) => {
        db.exec('BEGIN IMMEDIATE')
        try {
          const stmt = db.prepare(
            `DELETE FROM dingtalk_outbound_asks WHERE ask_id = ? AND status = 'sending'`
          )
          for (const id of reservation.reservedAskIds) {
            stmt.run(id)
          }
          db.exec('COMMIT')
        } catch (err) {
          try {
            db.exec('ROLLBACK')
          } catch {
            // ignore
          }
          throw err
        }
      })
    }

    // 4. Live DingTalk OpenAPI send
    let token: string
    try {
      token = await this.getAccessToken(env)
    } catch (err) {
      // Token failure happened strictly before calling send API -> safe to release slot
      releaseReservedSlots()
      throw err
    }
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

    // Network/timeout outcome is uncertain -> let error propagate while retaining `'sending'` cooldown reservation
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
      // Release reservation ONLY when explicit 4xx (except 408/429) proves message was NOT sent
      const definitelyNotSent =
        res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429
      if (definitelyNotSent) {
        releaseReservedSlots()
      }
      throw new Error(
        this.redact(
          `DINGTALK_SEND_FAILED (${res.status}): ${String(data.message ?? txt.slice(0, 200))}`,
          env
        )
      )
    }

    // 5. Promote reserved outbound asks to `'open'` and atomically allocate monotonic `sent_seq` (P1-R3-11)
    this.withDb((db) => {
      db.exec('BEGIN IMMEDIATE')
      try {
        const incCounter = db.prepare(
          `UPDATE dingtalk_counters SET value = value + 1 WHERE name = 'outbound_ask_sent_seq'`
        )
        const getCounter = db.prepare(
          `SELECT value FROM dingtalk_counters WHERE name = 'outbound_ask_sent_seq'`
        )
        const stmt = db.prepare(
          `UPDATE dingtalk_outbound_asks SET status = 'open', sent_seq = ? WHERE ask_id = ? AND status = 'sending'`
        )
        for (const id of reservation.reservedAskIds) {
          incCounter.run()
          const cRow = getCounter.get() as { value?: number } | undefined
          const nextSeq = Number(cRow?.value ?? 1)
          stmt.run(nextSeq, id)
        }
        db.exec('COMMIT')
      } catch (err) {
        try {
          db.exec('ROLLBACK')
        } catch {
          // ignore
        }
        throw err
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

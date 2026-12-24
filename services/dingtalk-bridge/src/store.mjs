import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'

export const DINGTALK_SCENES = [
  'jd_clarify',
  'interview_schedule',
  'screening_reminder',
  'general_notice'
]
export const DEFAULT_DINGTALK_SCENE = 'jd_clarify'
const VALID_DINGTALK_SCENES = new Set(DINGTALK_SCENES)

export function normalizeStoredDingTalkScene(raw, fallback = DEFAULT_DINGTALK_SCENE) {
  const clean = String(raw ?? '').trim()
  if (!clean) return fallback
  return VALID_DINGTALK_SCENES.has(clean) ? clean : 'general_notice'
}

export class DingTalkBridgeStore {
  /**
   * @param {{ dbPath?: string }} options
   */
  constructor(options = {}) {
    const dbPath = options.dbPath || ':memory:'
    if (dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true, mode: 0o700 })
    }
    this.dbPath = dbPath
    this.db = new DatabaseSync(dbPath)
    this.db.exec('PRAGMA journal_mode = WAL;')
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS dingtalk_sessions (
        channel_key TEXT PRIMARY KEY,
        conversation_type TEXT NOT NULL,
        conversation_id TEXT NOT NULL,
        hm_staff_id TEXT NOT NULL DEFAULT '',
        hm_name TEXT NOT NULL DEFAULT '',
        zp_bot_id TEXT NOT NULL DEFAULT '',
        topic_root_id TEXT NOT NULL DEFAULT '',
        job_title TEXT NOT NULL DEFAULT '',
        scene TEXT NOT NULL DEFAULT 'jd_clarify',
        status TEXT NOT NULL DEFAULT 'active',
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS dingtalk_dedup (
        msg_id TEXT PRIMARY KEY,
        received_at INTEGER NOT NULL
      );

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
    this._ensureSceneColumn('dingtalk_sessions')
    this._ensureSceneColumn('dingtalk_outbound_asks')
    this.db.exec(
      'CREATE INDEX IF NOT EXISTS idx_asks_channel_scene ON dingtalk_outbound_asks(channel_key, scene, job_title, sent_at DESC);'
    )
  }

  _ensureSceneColumn(tableName) {
    const cols = this.db.prepare(`PRAGMA table_info(${tableName})`).all()
    if (!cols.some((c) => c.name === 'scene')) {
      this.db.exec(
        `ALTER TABLE ${tableName} ADD COLUMN scene TEXT NOT NULL DEFAULT 'jd_clarify';`
      )
    }
  }

  /**
   * Atomically claim an incoming DingTalk msgId. Returns true if new, false if duplicate.
   * @param {string} msgId
   * @param {number} [nowMs]
   */
  tryClaimMessage(msgId, nowMs = Date.now()) {
    const clean = String(msgId || '').trim()
    if (!clean) return true
    const res = this.db
      .prepare('INSERT OR IGNORE INTO dingtalk_dedup (msg_id, received_at) VALUES (?, ?)')
      .run(clean, nowMs)
    return Number(res.changes) > 0
  }

  /**
   * Prune dedup records older than maxAgeMs (default 7 days).
   */
  pruneDedup(maxAgeMs = 7 * 24 * 60 * 60 * 1000, nowMs = Date.now()) {
    this.db.prepare('DELETE FROM dingtalk_dedup WHERE received_at < ?').run(nowMs - maxAgeMs)
  }

  /**
   * @param {string} channelKey
   */
  getSession(channelKey) {
    const row = this.db
      .prepare('SELECT * FROM dingtalk_sessions WHERE channel_key = ?')
      .get(channelKey)
    if (!row) return null
    return {
      channelKey: String(row.channel_key),
      conversationType: String(row.conversation_type),
      conversationId: String(row.conversation_id),
      hmStaffId: String(row.hm_staff_id || ''),
      hmName: String(row.hm_name || ''),
      zpBotId: String(row.zp_bot_id || ''),
      topicRootId: String(row.topic_root_id || ''),
      jobTitle: String(row.job_title || ''),
      scene: normalizeStoredDingTalkScene(row.scene),
      status: String(row.status || 'active'),
      updatedAt: Number(row.updated_at || 0)
    }
  }

  /**
   * @param {{
   *   channelKey: string,
   *   conversationType: 'dm' | 'group',
   *   conversationId: string,
   *   hmStaffId?: string,
   *   hmName?: string,
   *   zpBotId?: string,
   *   topicRootId?: string,
   *   jobTitle?: string,
   *   scene?: string,
   *   status?: string
   * }} session
   */
  upsertSession(session, nowMs = Date.now()) {
    const prev = this.getSession(session.channelKey)
    const resolvedScene = normalizeStoredDingTalkScene(
      session.scene ?? prev?.scene,
      DEFAULT_DINGTALK_SCENE
    )
    this.db
      .prepare(
        `INSERT INTO dingtalk_sessions
          (channel_key, conversation_type, conversation_id, hm_staff_id, hm_name, zp_bot_id, topic_root_id, job_title, scene, status, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(channel_key) DO UPDATE SET
          conversation_type = excluded.conversation_type,
          conversation_id = excluded.conversation_id,
          hm_staff_id = CASE WHEN excluded.hm_staff_id != '' THEN excluded.hm_staff_id ELSE dingtalk_sessions.hm_staff_id END,
          hm_name = CASE WHEN excluded.hm_name != '' THEN excluded.hm_name ELSE dingtalk_sessions.hm_name END,
          zp_bot_id = CASE WHEN excluded.zp_bot_id != '' THEN excluded.zp_bot_id ELSE dingtalk_sessions.zp_bot_id END,
          topic_root_id = CASE WHEN excluded.topic_root_id != '' THEN excluded.topic_root_id ELSE dingtalk_sessions.topic_root_id END,
          job_title = CASE WHEN excluded.job_title != '' THEN excluded.job_title ELSE dingtalk_sessions.job_title END,
          scene = CASE WHEN excluded.scene != '' THEN excluded.scene ELSE dingtalk_sessions.scene END,
          status = excluded.status,
          updated_at = excluded.updated_at`
      )
      .run(
        session.channelKey,
        session.conversationType || prev?.conversationType || 'dm',
        session.conversationId || prev?.conversationId || '',
        session.hmStaffId ?? prev?.hmStaffId ?? '',
        session.hmName ?? prev?.hmName ?? '',
        session.zpBotId ?? prev?.zpBotId ?? '',
        session.topicRootId ?? prev?.topicRootId ?? '',
        session.jobTitle ?? prev?.jobTitle ?? '',
        resolvedScene,
        session.status ?? prev?.status ?? 'active',
        nowMs
      )
    return this.getSession(session.channelKey)
  }

  /**
   * Record a Bot-initiated proactive ask so subsequent HM replies re-attach to the right job, scene & topic.
   */
  recordOutboundAsk(ask, nowMs = Date.now()) {
    const resolvedScene = normalizeStoredDingTalkScene(ask.scene, DEFAULT_DINGTALK_SCENE)
    this.db
      .prepare(
        `INSERT INTO dingtalk_outbound_asks
          (ask_id, channel_key, target_type, target_id, job_title, scene, questions_json, topic_root_id, sent_at, status)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'open')`
      )
      .run(
        ask.askId,
        ask.channelKey,
        ask.targetType,
        ask.targetId,
        ask.jobTitle,
        resolvedScene,
        JSON.stringify(ask.questions || []),
        ask.topicRootId || '',
        nowMs
      )
  }

  /**
   * Check whether an open ask for the same target, scene & job was sent within cooldownMs.
   */
  getRecentAskForCooldown(
    channelKey,
    jobTitle,
    cooldownMs = 10 * 60 * 1000,
    nowMs = Date.now(),
    scene = null
  ) {
    const row = scene
      ? this.db
          .prepare(
            `SELECT * FROM dingtalk_outbound_asks
             WHERE channel_key = ? AND scene = ? AND job_title = ? AND sent_at >= ?
             ORDER BY sent_at DESC LIMIT 1`
          )
          .get(channelKey, normalizeStoredDingTalkScene(scene), jobTitle, nowMs - cooldownMs)
      : this.db
          .prepare(
            `SELECT * FROM dingtalk_outbound_asks
             WHERE channel_key = ? AND job_title = ? AND sent_at >= ?
             ORDER BY sent_at DESC LIMIT 1`
          )
          .get(channelKey, jobTitle, nowMs - cooldownMs)
    if (!row) return null
    return {
      askId: String(row.ask_id),
      scene: normalizeStoredDingTalkScene(row.scene),
      sentAt: Number(row.sent_at),
      remainingMs: Math.max(0, Number(row.sent_at) + cooldownMs - nowMs)
    }
  }

  /**
   * Find latest open outbound ask for a channel so a reply automatically carries its context & scene.
   */
  findLatestOpenAsk(channelKey) {
    const row = this.db
      .prepare(
        `SELECT * FROM dingtalk_outbound_asks
         WHERE channel_key = ? AND status = 'open'
         ORDER BY sent_at DESC LIMIT 1`
      )
      .get(channelKey)
    if (!row) return null
    let questions = []
    try {
      questions = JSON.parse(String(row.questions_json || '[]'))
    } catch {
      questions = []
    }
    return {
      askId: String(row.ask_id),
      channelKey: String(row.channel_key),
      targetType: String(row.target_type),
      targetId: String(row.target_id),
      jobTitle: String(row.job_title),
      scene: normalizeStoredDingTalkScene(row.scene),
      questions,
      topicRootId: String(row.topic_root_id || ''),
      sentAt: Number(row.sent_at)
    }
  }

  markAskReplied(askId, nowMs = Date.now()) {
    this.db
      .prepare(`UPDATE dingtalk_outbound_asks SET status = 'replied', replied_at = ? WHERE ask_id = ?`)
      .run(nowMs, askId)
  }

  listSessions(limit = 50) {
    return this.db
      .prepare('SELECT * FROM dingtalk_sessions ORDER BY updated_at DESC LIMIT ?')
      .all(limit)
      .map((row) => ({
        channelKey: String(row.channel_key),
        conversationType: String(row.conversation_type),
        hmName: String(row.hm_name || ''),
        jobTitle: String(row.job_title || ''),
        scene: normalizeStoredDingTalkScene(row.scene),
        topicRootId: String(row.topic_root_id || ''),
        updatedAt: Number(row.updated_at || 0)
      }))
  }

  close() {
    this.db.close()
  }
}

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
      CREATE TABLE IF NOT EXISTS dingtalk_counters (
        name TEXT PRIMARY KEY,
        value INTEGER NOT NULL
      );
      INSERT OR IGNORE INTO dingtalk_counters (name, value) VALUES ('outbound_ask_sent_seq', 0);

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
        active_ask_id TEXT NOT NULL DEFAULT '',
        confirmed_ask_rowid INTEGER NOT NULL DEFAULT 0,
        confirmed_sent_seq INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'active',
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS dingtalk_speaker_sessions (
        channel_key TEXT NOT NULL,
        sender_staff_id TEXT NOT NULL,
        conversation_type TEXT NOT NULL,
        conversation_id TEXT NOT NULL,
        hm_name TEXT NOT NULL DEFAULT '',
        zp_bot_id TEXT NOT NULL DEFAULT '',
        topic_root_id TEXT NOT NULL DEFAULT '',
        job_title TEXT NOT NULL DEFAULT '',
        scene TEXT NOT NULL DEFAULT 'jd_clarify',
        active_ask_id TEXT NOT NULL DEFAULT '',
        confirmed_sent_seq INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'active',
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (channel_key, sender_staff_id)
      );

      CREATE TABLE IF NOT EXISTS dingtalk_topics (
        channel_key TEXT NOT NULL,
        scene TEXT NOT NULL,
        job_title TEXT NOT NULL DEFAULT '',
        topic_root_id TEXT NOT NULL,
        zp_bot_id TEXT NOT NULL DEFAULT '',
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (channel_key, scene, job_title)
      );

      CREATE TABLE IF NOT EXISTS dingtalk_disambiguation_pending (
        channel_key TEXT NOT NULL,
        sender_staff_id TEXT NOT NULL,
        sender_name TEXT NOT NULL DEFAULT '',
        messages_json TEXT NOT NULL,
        options_json TEXT NOT NULL,
        displayed_max_sent_seq INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        PRIMARY KEY (channel_key, sender_staff_id)
      );

      CREATE TABLE IF NOT EXISTS dingtalk_dedup (
        msg_id TEXT PRIMARY KEY,
        received_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS dingtalk_inbound_events (
        inbound_seq INTEGER PRIMARY KEY AUTOINCREMENT,
        msg_id TEXT NOT NULL UNIQUE,
        channel_key TEXT NOT NULL,
        sender_staff_id TEXT NOT NULL DEFAULT '',
        msg_json TEXT NOT NULL,
        delivery_id TEXT NOT NULL DEFAULT '',
        merged_text TEXT NOT NULL DEFAULT '',
        effective_sender_staff_id TEXT NOT NULL DEFAULT '',
        effective_sender_name TEXT NOT NULL DEFAULT '',
        resolved_ask_id TEXT NOT NULL DEFAULT '',
        resolved_scene TEXT NOT NULL DEFAULT '',
        resolved_job_title TEXT NOT NULL DEFAULT '',
        resolved_topic_root_id TEXT NOT NULL DEFAULT '',
        confirmed_sent_seq INTEGER NOT NULL DEFAULT 0,
        envelope_text TEXT NOT NULL DEFAULT '',
        bot_id TEXT NOT NULL DEFAULT '',
        using_existing_topic INTEGER NOT NULL DEFAULT 0,
        pre_post_tail_msg_id TEXT NOT NULL DEFAULT '',
        sent_msg_id TEXT NOT NULL DEFAULT '',
        sent_thread TEXT NOT NULL DEFAULT '',
        sent_pending_on_post INTEGER NOT NULL DEFAULT 0,
        excluded_reply_ids_json TEXT NOT NULL DEFAULT '[]',
        reply_msg_id TEXT NOT NULL DEFAULT '',
        reply_text TEXT NOT NULL DEFAULT '',
        ai_card_track_id TEXT NOT NULL DEFAULT '',
        received_at INTEGER NOT NULL,
        processed_at INTEGER,
        next_retry_at INTEGER NOT NULL DEFAULT 0,
        attempts INTEGER NOT NULL DEFAULT 0,
        last_error TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'received'
      );
      CREATE INDEX IF NOT EXISTS idx_bridge_inbound_channel ON dingtalk_inbound_events(channel_key, status, inbound_seq ASC);

      CREATE TABLE IF NOT EXISTS dingtalk_bridge_pending_prompts (
        prompt_id TEXT PRIMARY KEY,
        inbound_seq INTEGER NOT NULL DEFAULT 0,
        channel_key TEXT NOT NULL,
        sender_staff_id TEXT NOT NULL DEFAULT '',
        msg_json TEXT NOT NULL,
        title TEXT NOT NULL DEFAULT 'AI寻聘bot',
        markdown TEXT NOT NULL,
        terminal_event_status TEXT NOT NULL DEFAULT 'processed',
        created_at INTEGER NOT NULL,
        next_retry_at INTEGER NOT NULL DEFAULT 0,
        attempts INTEGER NOT NULL DEFAULT 0,
        max_attempts INTEGER NOT NULL DEFAULT 20,
        last_error TEXT NOT NULL DEFAULT '',
        delivered_at INTEGER,
        status TEXT NOT NULL DEFAULT 'awaiting_prompt_ack'
      );
      CREATE INDEX IF NOT EXISTS idx_bridge_prompts_status ON dingtalk_bridge_pending_prompts(status, next_retry_at ASC, created_at ASC);

      CREATE TABLE IF NOT EXISTS dingtalk_bridge_main_timeline_leases (
        bot_id TEXT PRIMARY KEY,
        owner_delivery_id TEXT NOT NULL,
        state TEXT NOT NULL DEFAULT 'active',
        sent_msg_id TEXT NOT NULL DEFAULT '',
        sent_thread TEXT NOT NULL DEFAULT '',
        acquired_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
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
        sent_seq INTEGER NOT NULL DEFAULT 0,
        replied_at INTEGER,
        status TEXT NOT NULL DEFAULT 'open'
      );
      CREATE INDEX IF NOT EXISTS idx_asks_channel ON dingtalk_outbound_asks(channel_key, status, sent_at DESC);
    `)
    this._ensureColumn('dingtalk_sessions', 'scene', "TEXT NOT NULL DEFAULT 'jd_clarify'")
    this._ensureColumn('dingtalk_sessions', 'active_ask_id', "TEXT NOT NULL DEFAULT ''")
    this._ensureColumn('dingtalk_sessions', 'confirmed_ask_rowid', 'INTEGER NOT NULL DEFAULT 0')
    this._ensureColumn('dingtalk_sessions', 'confirmed_sent_seq', 'INTEGER NOT NULL DEFAULT 0')
    this._ensureColumn('dingtalk_outbound_asks', 'scene', "TEXT NOT NULL DEFAULT 'jd_clarify'")
    this._ensureColumn('dingtalk_outbound_asks', 'sent_seq', 'INTEGER NOT NULL DEFAULT 0')
    this._ensureColumn('dingtalk_disambiguation_pending', 'displayed_max_sent_seq', 'INTEGER NOT NULL DEFAULT 0')
    this._ensureColumn('dingtalk_inbound_events', 'delivery_id', "TEXT NOT NULL DEFAULT ''")
    this._ensureColumn('dingtalk_inbound_events', 'merged_text', "TEXT NOT NULL DEFAULT ''")
    this._ensureColumn('dingtalk_inbound_events', 'effective_sender_staff_id', "TEXT NOT NULL DEFAULT ''")
    this._ensureColumn('dingtalk_inbound_events', 'effective_sender_name', "TEXT NOT NULL DEFAULT ''")
    this._ensureColumn('dingtalk_inbound_events', 'resolved_ask_id', "TEXT NOT NULL DEFAULT ''")
    this._ensureColumn('dingtalk_inbound_events', 'resolved_scene', "TEXT NOT NULL DEFAULT ''")
    this._ensureColumn('dingtalk_inbound_events', 'resolved_job_title', "TEXT NOT NULL DEFAULT ''")
    this._ensureColumn('dingtalk_inbound_events', 'resolved_topic_root_id', "TEXT NOT NULL DEFAULT ''")
    this._ensureColumn('dingtalk_inbound_events', 'confirmed_sent_seq', 'INTEGER NOT NULL DEFAULT 0')
    this._ensureColumn('dingtalk_inbound_events', 'envelope_text', "TEXT NOT NULL DEFAULT ''")
    this._ensureColumn('dingtalk_inbound_events', 'bot_id', "TEXT NOT NULL DEFAULT ''")
    this._ensureColumn('dingtalk_inbound_events', 'using_existing_topic', 'INTEGER NOT NULL DEFAULT 0')
    this._ensureColumn('dingtalk_inbound_events', 'pre_post_tail_msg_id', "TEXT NOT NULL DEFAULT ''")
    this._ensureColumn('dingtalk_inbound_events', 'sent_msg_id', "TEXT NOT NULL DEFAULT ''")
    this._ensureColumn('dingtalk_inbound_events', 'sent_thread', "TEXT NOT NULL DEFAULT ''")
    this._ensureColumn('dingtalk_inbound_events', 'sent_pending_on_post', 'INTEGER NOT NULL DEFAULT 0')
    this._ensureColumn('dingtalk_inbound_events', 'excluded_reply_ids_json', "TEXT NOT NULL DEFAULT '[]'")
    this._ensureColumn('dingtalk_inbound_events', 'reply_msg_id', "TEXT NOT NULL DEFAULT ''")
    this._ensureColumn('dingtalk_inbound_events', 'reply_text', "TEXT NOT NULL DEFAULT ''")
    this._ensureColumn('dingtalk_inbound_events', 'ai_card_track_id', "TEXT NOT NULL DEFAULT ''")
    this._backfillSentSeq()
    this._backfillDisambiguationSentSeq()
    this.db.exec(
      'CREATE INDEX IF NOT EXISTS idx_asks_channel_scene ON dingtalk_outbound_asks(channel_key, scene, job_title, sent_at DESC);'
    )
  }

  _backfillDisambiguationSentSeq() {
    const rows = this.db
      .prepare(
        `SELECT channel_key, sender_staff_id, options_json, displayed_max_sent_seq
         FROM dingtalk_disambiguation_pending
         WHERE status = 'pending' AND displayed_max_sent_seq = 0`
      )
      .all()
    if (rows.length === 0) return
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const getAskSeq = this.db.prepare('SELECT sent_seq FROM dingtalk_outbound_asks WHERE ask_id = ?')
      const upd = this.db.prepare(
        `UPDATE dingtalk_disambiguation_pending
         SET options_json = ?, displayed_max_sent_seq = ?
         WHERE channel_key = ? AND sender_staff_id = ?`
      )
      for (const row of rows) {
        let options = []
        try {
          options = JSON.parse(String(row.options_json || '[]'))
        } catch {
          continue
        }
        if (!Array.isArray(options) || options.length === 0) continue
        let maxSeq = 0
        const enriched = options.map((opt) => {
          const existing = Number(opt?.sentSeq || 0)
          const dbRow = opt?.askId ? getAskSeq.get(String(opt.askId)) : null
          const resolved = Math.max(existing, Number(dbRow?.sent_seq || 0))
          if (resolved > maxSeq) maxSeq = resolved
          return { ...opt, sentSeq: resolved }
        })
        if (maxSeq > 0) {
          upd.run(JSON.stringify(enriched), maxSeq, row.channel_key, row.sender_staff_id)
        }
      }
      this.db.exec('COMMIT')
    } catch (err) {
      try {
        this.db.exec('ROLLBACK')
      } catch {}
      throw err
    }
  }

  _nextSentSeqInTx() {
    this.db.exec(`INSERT OR IGNORE INTO dingtalk_counters (name, value) VALUES ('outbound_ask_sent_seq', 0);`)
    this.db
      .prepare(`UPDATE dingtalk_counters SET value = value + 1 WHERE name = 'outbound_ask_sent_seq'`)
      .run()
    const row = this.db
      .prepare(`SELECT value FROM dingtalk_counters WHERE name = 'outbound_ask_sent_seq'`)
      .get()
    return Number(row?.value ?? 1)
  }

  _backfillSentSeq() {
    const missing = this.db
      .prepare(
        `SELECT rowid, ask_id FROM dingtalk_outbound_asks
         WHERE status IN ('open', 'replied') AND sent_seq = 0
         ORDER BY sent_at ASC, rowid ASC`
      )
      .all()
    if (missing.length === 0) return
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const maxExisting = Number(
        this.db.prepare('SELECT COALESCE(MAX(sent_seq), 0) AS m FROM dingtalk_outbound_asks').get()?.m ?? 0
      )
      const curCounter = Number(
        this.db.prepare(`SELECT value FROM dingtalk_counters WHERE name = 'outbound_ask_sent_seq'`).get()?.value ?? 0
      )
      let seq = Math.max(maxExisting, curCounter)
      const upd = this.db.prepare('UPDATE dingtalk_outbound_asks SET sent_seq = ? WHERE ask_id = ?')
      for (const r of missing) {
        seq += 1
        upd.run(seq, r.ask_id)
      }
      this.db
        .prepare(`UPDATE dingtalk_counters SET value = ? WHERE name = 'outbound_ask_sent_seq'`)
        .run(seq)
      this.db.exec('COMMIT')
    } catch (err) {
      try {
        this.db.exec('ROLLBACK')
      } catch {}
      throw err
    }
  }

  _ensureColumn(tableName, colName, definition) {
    const cols = this.db.prepare(`PRAGMA table_info(${tableName})`).all()
    if (!cols.some((c) => c.name === colName)) {
      this.db.exec(`ALTER TABLE ${tableName} ADD COLUMN ${colName} ${definition};`)
    }
  }

  /**
   * P1-R4-10: Persist incoming DingTalk callback atomically BEFORE sending Stream ACK!
   * Deduplicates against both `dingtalk_inbound_events` and legacy `dingtalk_dedup`.
   */
  recordInboundEvent(msg, nowMs = Date.now()) {
    const cleanMsgId = String(msg?.msgId || '').trim() || `anon-${nowMs}-${Math.random().toString(16).slice(2, 10)}`
    const channelKey = String(msg?.channelKey || '')
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const existing = this.db
        .prepare('SELECT inbound_seq, status FROM dingtalk_inbound_events WHERE msg_id = ?')
        .get(cleanMsgId)
      if (existing) {
        this.db.exec('COMMIT')
        return { duplicate: true, inboundSeq: Number(existing.inbound_seq), status: String(existing.status) }
      }
      const legacyDup = this.db
        .prepare('SELECT msg_id FROM dingtalk_dedup WHERE msg_id = ?')
        .get(cleanMsgId)
      if (legacyDup) {
        this.db.exec('COMMIT')
        return { duplicate: true, inboundSeq: 0, status: 'processed' }
      }
      const info = this.db
        .prepare(
          `INSERT INTO dingtalk_inbound_events
            (msg_id, channel_key, sender_staff_id, msg_json, received_at, next_retry_at, attempts, last_error, status)
           VALUES (?, ?, ?, ?, ?, 0, 0, '', 'received')`
        )
        .run(
          cleanMsgId,
          channelKey,
          String(msg?.hmStaffId || ''),
          JSON.stringify(msg || {}),
          nowMs
        )
      this.db
        .prepare('INSERT OR IGNORE INTO dingtalk_dedup (msg_id, received_at) VALUES (?, ?)')
        .run(cleanMsgId, nowMs)
      this.db.exec('COMMIT')
      return { duplicate: false, inboundSeq: Number(info.lastInsertRowid), status: 'received' }
    } catch (err) {
      try {
        this.db.exec('ROLLBACK')
      } catch {}
      throw err
    }
  }

  _mapInboundEventRow(row) {
    if (!row) return null
    let msg = {}
    try {
      msg = JSON.parse(String(row.msg_json || '{}'))
    } catch {
      msg = {}
    }
    let excludedReplyIds = []
    try {
      const parsed = JSON.parse(String(row.excluded_reply_ids_json || '[]'))
      if (Array.isArray(parsed)) excludedReplyIds = parsed.map(String).filter(Boolean)
    } catch {
      excludedReplyIds = []
    }
    return {
      inboundSeq: Number(row.inbound_seq),
      msgId: String(row.msg_id),
      channelKey: String(row.channel_key),
      senderStaffId: String(row.sender_staff_id || ''),
      msg,
      deliveryId: String(row.delivery_id || ''),
      mergedText: String(row.merged_text || ''),
      effectiveSenderStaffId: String(row.effective_sender_staff_id || ''),
      effectiveSenderName: String(row.effective_sender_name || ''),
      resolvedAskId: String(row.resolved_ask_id || ''),
      resolvedScene: String(row.resolved_scene || ''),
      resolvedJobTitle: String(row.resolved_job_title || ''),
      resolvedTopicRootId: String(row.resolved_topic_root_id || ''),
      confirmedSentSeq: Number(row.confirmed_sent_seq || 0),
      envelopeText: String(row.envelope_text || ''),
      botId: String(row.bot_id || ''),
      usingExistingTopic: Number(row.using_existing_topic || 0) === 1,
      prePostTailMsgId: String(row.pre_post_tail_msg_id || ''),
      sentMsgId: String(row.sent_msg_id || ''),
      sentThread: String(row.sent_thread || ''),
      sentPendingOnPost: Number(row.sent_pending_on_post || 0) === 1,
      excludedReplyIds,
      replyMsgId: String(row.reply_msg_id || ''),
      replyText: String(row.reply_text || ''),
      aiCardTrackId: String(row.ai_card_track_id || ''),
      receivedAt: Number(row.received_at || 0),
      nextRetryAt: Number(row.next_retry_at || 0),
      attempts: Number(row.attempts || 0),
      lastError: String(row.last_error || ''),
      status: String(row.status || 'received')
    }
  }

  getInboundEvent(inboundSeq) {
    const row = this.db
      .prepare('SELECT * FROM dingtalk_inbound_events WHERE inbound_seq = ?')
      .get(Number(inboundSeq))
    return this._mapInboundEventRow(row)
  }

  getOldestPendingInboundEvent(channelKey, nowMs = Date.now(), { ignoreBackoff = false } = {}) {
    const row = this.db
      .prepare(
        `SELECT * FROM dingtalk_inbound_events
         WHERE channel_key = ?
           AND status IN ('received', 'pending_retry', 'pending_post', 'posting_unknown', 'awaiting_reply', 'awaiting_dingtalk_ack')
         ORDER BY inbound_seq ASC LIMIT 1`
      )
      .get(channelKey)
    if (!row) return null
    if (!ignoreBackoff && row.status !== 'received' && Number(row.next_retry_at || 0) > nowMs) {
      return null
    }
    return this._mapInboundEventRow(row)
  }

  listChannelsWithPendingInboundEvents() {
    return this.db
      .prepare(
        `SELECT channel_key, MIN(inbound_seq) AS first_seq
         FROM dingtalk_inbound_events
         WHERE status IN ('received', 'pending_retry', 'pending_post', 'posting_unknown', 'awaiting_reply', 'awaiting_dingtalk_ack')
         GROUP BY channel_key
         ORDER BY first_seq ASC`
      )
      .all()
      .map((r) => String(r.channel_key))
  }

  _mapMainTimelineLease(row) {
    if (!row) return null
    return {
      botId: String(row.bot_id),
      ownerDeliveryId: String(row.owner_delivery_id),
      state: String(row.state || 'active'),
      sentMsgId: String(row.sent_msg_id || ''),
      sentThread: String(row.sent_thread || ''),
      acquiredAt: Number(row.acquired_at || 0),
      updatedAt: Number(row.updated_at || 0)
    }
  }

  getMainTimelineLease(botId) {
    return this._mapMainTimelineLease(
      this.db.prepare('SELECT * FROM dingtalk_bridge_main_timeline_leases WHERE bot_id = ?').get(String(botId || ''))
    )
  }

  tryAcquireMainTimelineLease(botId, ownerDeliveryId, nowMs = Date.now()) {
    const b = String(botId || '').trim()
    const owner = String(ownerDeliveryId || '').trim()
    if (!b || !owner) return { acquired: false, lease: null }
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const existing = this.getMainTimelineLease(b)
      if (existing) {
        if (existing.ownerDeliveryId === owner) {
          this.db
            .prepare('UPDATE dingtalk_bridge_main_timeline_leases SET state = \'active\', updated_at = ? WHERE bot_id = ?')
            .run(nowMs, b)
          this.db.exec('COMMIT')
          return { acquired: true, lease: this.getMainTimelineLease(b) }
        }
        this.db.exec('COMMIT')
        return { acquired: false, lease: existing }
      }
      this.db
        .prepare(
          `INSERT INTO dingtalk_bridge_main_timeline_leases
            (bot_id, owner_delivery_id, state, sent_msg_id, sent_thread, acquired_at, updated_at)
           VALUES (?, ?, 'active', '', '', ?, ?)`
        )
        .run(b, owner, nowMs, nowMs)
      this.db.exec('COMMIT')
      return { acquired: true, lease: this.getMainTimelineLease(b) }
    } catch (err) {
      try {
        this.db.exec('ROLLBACK')
      } catch {}
      throw err
    }
  }

  updateMainTimelineLeaseMeta(botId, ownerDeliveryId, { sentMsgId = '', sentThread = '' } = {}, nowMs = Date.now()) {
    const b = String(botId || '').trim()
    if (!b) return
    this.db
      .prepare(
        `UPDATE dingtalk_bridge_main_timeline_leases
         SET sent_msg_id = CASE WHEN ? != '' THEN ? ELSE sent_msg_id END,
             sent_thread = CASE WHEN ? != '' THEN ? ELSE sent_thread END,
             updated_at = ?
         WHERE bot_id = ? AND (? = '' OR owner_delivery_id = ?)`
      )
      .run(
        String(sentMsgId || ''),
        String(sentMsgId || ''),
        String(sentThread || ''),
        String(sentThread || ''),
        nowMs,
        b,
        String(ownerDeliveryId || ''),
        String(ownerDeliveryId || '')
      )
  }

  markMainTimelineLeaseDraining(botId, ownerDeliveryId = '', { sentMsgId = '', sentThread = '' } = {}, nowMs = Date.now()) {
    const b = String(botId || '').trim()
    if (!b) return
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const cur = this.getMainTimelineLease(b)
      if (!cur) {
        this.db
          .prepare(
            `INSERT INTO dingtalk_bridge_main_timeline_leases
              (bot_id, owner_delivery_id, state, sent_msg_id, sent_thread, acquired_at, updated_at)
             VALUES (?, ?, 'draining', ?, ?, ?, ?)`
          )
          .run(b, String(ownerDeliveryId || 'unknown'), String(sentMsgId || ''), String(sentThread || ''), nowMs, nowMs)
      } else if (!ownerDeliveryId || cur.ownerDeliveryId === ownerDeliveryId) {
        this.db
          .prepare(
            `UPDATE dingtalk_bridge_main_timeline_leases
             SET state = 'draining',
                 sent_msg_id = CASE WHEN ? != '' THEN ? ELSE sent_msg_id END,
                 sent_thread = CASE WHEN ? != '' THEN ? ELSE sent_thread END,
                 updated_at = ?
             WHERE bot_id = ?`
          )
          .run(
            String(sentMsgId || ''),
            String(sentMsgId || ''),
            String(sentThread || ''),
            String(sentThread || ''),
            nowMs,
            b
          )
      }
      this.db.exec('COMMIT')
    } catch (err) {
      try {
        this.db.exec('ROLLBACK')
      } catch {}
      throw err
    }
  }

  releaseMainTimelineLease(botId, ownerDeliveryId = '') {
    const b = String(botId || '').trim()
    if (!b) return
    this.db
      .prepare('DELETE FROM dingtalk_bridge_main_timeline_leases WHERE bot_id = ? AND (? = \'\' OR owner_delivery_id = ?)')
      .run(b, String(ownerDeliveryId || ''), String(ownerDeliveryId || ''))
  }

  listDrainingMainTimelineLeases() {
    return this.db
      .prepare('SELECT * FROM dingtalk_bridge_main_timeline_leases WHERE state = \'draining\'')
      .all()
      .map((r) => this._mapMainTimelineLease(r))
  }

  markInboundEventStatus(
    inboundSeq,
    status,
    { lastError = '', nextRetryAt = 0, incrementAttempts = false, nowMs = Date.now() } = {}
  ) {
    if (!inboundSeq || inboundSeq <= 0) return
    const activeStatuses = new Set([
      'received',
      'pending_retry',
      'pending_post',
      'posting_unknown',
      'awaiting_reply',
      'awaiting_dingtalk_ack'
    ])
    this.db
      .prepare(
        `UPDATE dingtalk_inbound_events
         SET status = ?,
             last_error = ?,
             next_retry_at = ?,
             attempts = attempts + ?,
             processed_at = CASE WHEN ? = 1 THEN processed_at ELSE ? END
         WHERE inbound_seq = ?`
      )
      .run(
        String(status),
        String(lastError || '').slice(0, 300),
        Number(nextRetryAt || 0),
        incrementAttempts ? 1 : 0,
        activeStatuses.has(String(status)) ? 1 : 0,
        nowMs,
        Number(inboundSeq)
      )
  }

  /**
   * P1-R5-04: Atomically commit disambiguation/routing resolution into `pending_post`
   * AND clear `dingtalk_disambiguation_pending` in the same `BEGIN IMMEDIATE` transaction
   * so busy retries NEVER re-prompt or lose merged text!
   */
  commitInboundRoutingAtomic({
    inboundSeq,
    deliveryId,
    mergedText,
    effectiveSenderStaffId,
    effectiveSenderName,
    resolvedAskId = '',
    resolvedScene,
    resolvedJobTitle = '',
    resolvedTopicRootId = '',
    confirmedSentSeq = 0,
    envelopeText,
    botId = '',
    clearDisambiguationFor = null
  }) {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      this.db
        .prepare(
          `UPDATE dingtalk_inbound_events
           SET delivery_id = ?,
               merged_text = ?,
               effective_sender_staff_id = ?,
               effective_sender_name = ?,
               resolved_ask_id = ?,
               resolved_scene = ?,
               resolved_job_title = ?,
               resolved_topic_root_id = ?,
               confirmed_sent_seq = ?,
               envelope_text = ?,
               bot_id = CASE WHEN ? != '' THEN ? ELSE bot_id END,
               using_existing_topic = ?,
               status = 'pending_post',
               next_retry_at = 0,
               last_error = ''
           WHERE inbound_seq = ?`
        )
        .run(
          String(deliveryId || ''),
          String(mergedText || ''),
          String(effectiveSenderStaffId || ''),
          String(effectiveSenderName || ''),
          String(resolvedAskId || ''),
          normalizeStoredDingTalkScene(resolvedScene, DEFAULT_DINGTALK_SCENE),
          String(resolvedJobTitle || ''),
          String(resolvedTopicRootId || ''),
          Number(confirmedSentSeq || 0),
          String(envelopeText || ''),
          String(botId || ''),
          String(botId || ''),
          resolvedTopicRootId ? 1 : 0,
          Number(inboundSeq)
        )
      if (clearDisambiguationFor?.channelKey) {
        const sk = String(clearDisambiguationFor.senderStaffId || 'unknown').trim() || 'unknown'
        this.db
          .prepare(
            'DELETE FROM dingtalk_disambiguation_pending WHERE channel_key = ? AND sender_staff_id = ?'
          )
          .run(clearDisambiguationFor.channelKey, sk)
      }
      this.db.exec('COMMIT')
      return this.getInboundEvent(inboundSeq)
    } catch (err) {
      try {
        this.db.exec('ROLLBACK')
      } catch {}
      throw err
    }
  }

  setInboundAiCardTrackId(inboundSeq, aiCardTrackId) {
    if (!inboundSeq || !aiCardTrackId) return
    this.db
      .prepare('UPDATE dingtalk_inbound_events SET ai_card_track_id = ? WHERE inbound_seq = ?')
      .run(String(aiCardTrackId), Number(inboundSeq))
  }

  markInboundPostingUnknown(
    inboundSeq,
    { botId = '', topicRootId = '', usingExistingTopic = false, prePostTailMsgId = '', excludedReplyIds = [] }
  ) {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const existing = this.getInboundEvent(inboundSeq)
      const merged = [...new Set([...(existing?.excludedReplyIds || []), ...excludedReplyIds.map(String).filter(Boolean)])]
      this.db
        .prepare(
          `UPDATE dingtalk_inbound_events
           SET status = 'posting_unknown',
               bot_id = CASE WHEN ? != '' THEN ? ELSE bot_id END,
               resolved_topic_root_id = CASE WHEN ? != '' THEN ? ELSE resolved_topic_root_id END,
               using_existing_topic = ?,
               pre_post_tail_msg_id = CASE WHEN ? != '' THEN ? ELSE pre_post_tail_msg_id END,
               excluded_reply_ids_json = ?,
               last_error = ''
           WHERE inbound_seq = ?`
        )
        .run(
          String(botId || ''),
          String(botId || ''),
          String(topicRootId || ''),
          String(topicRootId || ''),
          usingExistingTopic ? 1 : 0,
          String(prePostTailMsgId || ''),
          String(prePostTailMsgId || ''),
          JSON.stringify(merged),
          Number(inboundSeq)
        )
      this.db.exec('COMMIT')
    } catch (err) {
      try {
        this.db.exec('ROLLBACK')
      } catch {}
      throw err
    }
  }

  revertInboundToPendingPost(inboundSeq) {
    this.db
      .prepare(
        `UPDATE dingtalk_inbound_events
         SET status = 'pending_post', last_error = ''
         WHERE inbound_seq = ? AND status = 'posting_unknown'`
      )
      .run(Number(inboundSeq))
  }

  markInboundSentToBot(
    inboundSeq,
    { botId = '', sentMsgId, sentThread = '', topicRootId = '', usingExistingTopic = false, sentPendingOnPost = false }
  ) {
    this.db
      .prepare(
        `UPDATE dingtalk_inbound_events
         SET status = 'awaiting_reply',
             bot_id = CASE WHEN ? != '' THEN ? ELSE bot_id END,
             sent_msg_id = ?,
             sent_thread = ?,
             resolved_topic_root_id = CASE WHEN ? != '' THEN ? ELSE resolved_topic_root_id END,
             using_existing_topic = ?,
             sent_pending_on_post = CASE WHEN ? = 1 THEN 1 ELSE sent_pending_on_post END,
             next_retry_at = 0,
             last_error = ''
         WHERE inbound_seq = ?`
      )
      .run(
        String(botId || ''),
        String(botId || ''),
        String(sentMsgId || ''),
        String(sentThread || ''),
        String(topicRootId || ''),
        String(topicRootId || ''),
        usingExistingTopic ? 1 : 0,
        !usingExistingTopic && sentPendingOnPost ? 1 : 0,
        Number(inboundSeq)
      )
  }

  mergeInboundExcludedReplyIds(inboundSeq, newIds) {
    const clean = [...new Set((newIds || []).map(String).filter(Boolean))]
    if (clean.length === 0) return []
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const ev = this.getInboundEvent(inboundSeq)
      const merged = [...new Set([...(ev?.excludedReplyIds || []), ...clean])]
      this.db
        .prepare('UPDATE dingtalk_inbound_events SET excluded_reply_ids_json = ? WHERE inbound_seq = ?')
        .run(JSON.stringify(merged), Number(inboundSeq))
      this.db.exec('COMMIT')
      return merged
    } catch (err) {
      try {
        this.db.exec('ROLLBACK')
      } catch {}
      throw err
    }
  }

  setInboundExcludedReplyIds(inboundSeq, ids) {
    const clean = [...new Set((ids || []).map(String).filter(Boolean))]
    this.db
      .prepare('UPDATE dingtalk_inbound_events SET excluded_reply_ids_json = ? WHERE inbound_seq = ?')
      .run(JSON.stringify(clean), Number(inboundSeq))
  }

  markInboundAwaitingDingTalkAck(inboundSeq, { botId = '', topicRootId = '', replyMsgId = '', replyText = '' }) {
    this.db
      .prepare(
        `UPDATE dingtalk_inbound_events
         SET status = 'awaiting_dingtalk_ack',
             bot_id = CASE WHEN ? != '' THEN ? ELSE bot_id END,
             resolved_topic_root_id = CASE WHEN ? != '' THEN ? ELSE resolved_topic_root_id END,
             reply_msg_id = ?,
             reply_text = ?,
             next_retry_at = 0,
             last_error = ''
         WHERE inbound_seq = ?`
      )
      .run(
        String(botId || ''),
        String(botId || ''),
        String(topicRootId || ''),
        String(topicRootId || ''),
        String(replyMsgId || ''),
        String(replyText || ''),
        Number(inboundSeq)
      )
  }

  markInboundDelivered(inboundSeq, nowMs = Date.now()) {
    this.db
      .prepare(
        `UPDATE dingtalk_inbound_events
         SET status = 'delivered', processed_at = ?, next_retry_at = 0, last_error = ''
         WHERE inbound_seq = ?`
      )
      .run(nowMs, Number(inboundSeq))
  }

  /**
   * P1-R5-07: Persist control/disambiguation prompt atomically alongside deduplicated disambiguation state!
   */
  enqueueControlPromptAtomic({
    inboundSeq = 0,
    msg,
    title = 'AI寻聘bot',
    markdown,
    terminalEventStatus = 'processed',
    disambiguationSave = null,
    clearDisambiguation = null,
    maxAttempts = 20,
    nowMs = Date.now()
  }) {
    const senderKey = String(msg?.hmStaffId || 'unknown').trim() || 'unknown'
    const promptId = `bprm-${nowMs}-${Math.random().toString(16).slice(2, 10)}`
    this.db.exec('BEGIN IMMEDIATE')
    try {
      if (inboundSeq > 0) {
        const existing = this.db
          .prepare('SELECT prompt_id FROM dingtalk_bridge_pending_prompts WHERE inbound_seq = ? LIMIT 1')
          .get(Number(inboundSeq))
        if (existing) {
          this.db.exec('COMMIT')
          return { alreadyQueued: true, promptId: String(existing.prompt_id) }
        }
      }

      if (disambiguationSave) {
        const sk = String(disambiguationSave.senderStaffId || senderKey).trim() || 'unknown'
        // P1-R5-07: Deduplicate buffered messages by msgId so retries NEVER duplicate the same text!
        const seenMsgIds = new Set()
        const dedupedMessages = []
        for (const entry of disambiguationSave.messages || []) {
          const mid = String(entry?.msgId || '').trim()
          if (mid && seenMsgIds.has(mid)) continue
          if (mid) seenMsgIds.add(mid)
          dedupedMessages.push(entry)
        }
        const computedMax = Math.max(
          Number(disambiguationSave.displayedMaxSentSeq || 0),
          ...(Array.isArray(disambiguationSave.options)
            ? disambiguationSave.options.map((o) => Number(o?.sentSeq || 0))
            : [0])
        )
        this.db
          .prepare(
            `INSERT INTO dingtalk_disambiguation_pending
              (channel_key, sender_staff_id, sender_name, messages_json, options_json, displayed_max_sent_seq, created_at, expires_at, status)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending')
             ON CONFLICT(channel_key, sender_staff_id) DO UPDATE SET
               sender_name = CASE WHEN excluded.sender_name != '' THEN excluded.sender_name ELSE dingtalk_disambiguation_pending.sender_name END,
               messages_json = excluded.messages_json,
               options_json = excluded.options_json,
               displayed_max_sent_seq = excluded.displayed_max_sent_seq,
               created_at = excluded.created_at,
               expires_at = excluded.expires_at,
               status = 'pending'`
          )
          .run(
            disambiguationSave.channelKey,
            sk,
            String(disambiguationSave.senderName || ''),
            JSON.stringify(dedupedMessages),
            JSON.stringify(disambiguationSave.options || []),
            computedMax,
            nowMs,
            nowMs + Number(disambiguationSave.ttlMs || 30 * 60_000)
          )
      }
      if (clearDisambiguation?.channelKey) {
        const sk = String(clearDisambiguation.senderStaffId || senderKey).trim() || 'unknown'
        this.db
          .prepare(
            'DELETE FROM dingtalk_disambiguation_pending WHERE channel_key = ? AND sender_staff_id = ?'
          )
          .run(clearDisambiguation.channelKey, sk)
      }

      this.db
        .prepare(
          `INSERT INTO dingtalk_bridge_pending_prompts
            (prompt_id, inbound_seq, channel_key, sender_staff_id, msg_json, title, markdown, terminal_event_status, created_at, next_retry_at, attempts, max_attempts, last_error, status)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, '', 'awaiting_prompt_ack')`
        )
        .run(
          promptId,
          Number(inboundSeq || 0),
          String(msg?.channelKey || ''),
          senderKey,
          JSON.stringify(msg || {}),
          String(title || 'AI寻聘bot'),
          String(markdown || ''),
          String(terminalEventStatus || 'processed'),
          nowMs,
          Number(maxAttempts || 20)
        )
      if (inboundSeq > 0) {
        this.db
          .prepare(
            `UPDATE dingtalk_inbound_events
             SET status = 'awaiting_prompt_ack', processed_at = ?
             WHERE inbound_seq = ?`
          )
          .run(nowMs, Number(inboundSeq))
      }
      this.db.exec('COMMIT')
      return { alreadyQueued: false, promptId }
    } catch (err) {
      try {
        this.db.exec('ROLLBACK')
      } catch {}
      throw err
    }
  }

  listPendingPrompts(nowMs = Date.now(), { ignoreBackoff = false } = {}) {
    const rows = this.db
      .prepare(
        `SELECT * FROM dingtalk_bridge_pending_prompts
         WHERE status = 'awaiting_prompt_ack'
         ORDER BY created_at ASC`
      )
      .all()
    return rows
      .filter((r) => ignoreBackoff || Number(r.next_retry_at || 0) <= nowMs)
      .map((r) => {
        let msg = {}
        try {
          msg = JSON.parse(String(r.msg_json || '{}'))
        } catch {
          msg = {}
        }
        return {
          promptId: String(r.prompt_id),
          inboundSeq: Number(r.inbound_seq || 0),
          channelKey: String(r.channel_key),
          senderStaffId: String(r.sender_staff_id || ''),
          msg,
          title: String(r.title || 'AI寻聘bot'),
          markdown: String(r.markdown || ''),
          terminalEventStatus: String(r.terminal_event_status || 'processed'),
          attempts: Number(r.attempts || 0),
          maxAttempts: Number(r.max_attempts || 20),
          status: String(r.status || 'awaiting_prompt_ack')
        }
      })
  }

  markPromptCompleted(promptId, nowMs = Date.now()) {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const row = this.db
        .prepare('SELECT inbound_seq, terminal_event_status FROM dingtalk_bridge_pending_prompts WHERE prompt_id = ?')
        .get(promptId)
      this.db
        .prepare(
          `UPDATE dingtalk_bridge_pending_prompts
           SET status = 'completed', delivered_at = ?, last_error = '', attempts = attempts + 1
           WHERE prompt_id = ?`
        )
        .run(nowMs, promptId)
      if (row && Number(row.inbound_seq) > 0) {
        this.db
          .prepare(
            `UPDATE dingtalk_inbound_events
             SET status = ?, processed_at = ?
             WHERE inbound_seq = ? AND status = 'awaiting_prompt_ack'`
          )
          .run(String(row.terminal_event_status || 'processed'), nowMs, Number(row.inbound_seq))
      }
      this.db.exec('COMMIT')
    } catch (err) {
      try {
        this.db.exec('ROLLBACK')
      } catch {}
      throw err
    }
  }

  recordPromptError(promptId, errMsg, { nextRetryAt = 0, maxAttempts = 20 } = {}) {
    const row = this.db
      .prepare('SELECT attempts, max_attempts FROM dingtalk_bridge_pending_prompts WHERE prompt_id = ?')
      .get(promptId)
    const nextAttempts = Number(row?.attempts || 0) + 1
    const limit = Number(row?.max_attempts || maxAttempts)
    const nextStatus = nextAttempts >= limit ? 'failed_prompt_retry_exhausted' : 'awaiting_prompt_ack'
    this.db
      .prepare(
        `UPDATE dingtalk_bridge_pending_prompts
         SET attempts = ?, last_error = ?, next_retry_at = ?, status = ?
         WHERE prompt_id = ?`
      )
      .run(nextAttempts, String(errMsg || '').slice(0, 300), Number(nextRetryAt || 0), nextStatus, promptId)
    return { attempts: nextAttempts, status: nextStatus }
  }

  countPendingPrompts() {
    const row = this.db
      .prepare(`SELECT COUNT(*) AS cnt FROM dingtalk_bridge_pending_prompts WHERE status = 'awaiting_prompt_ack'`)
      .get()
    return Number(row?.cnt ?? 0)
  }

  countPendingInboundEvents() {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM dingtalk_inbound_events
         WHERE status IN ('received', 'pending_retry', 'pending_post', 'posting_unknown', 'awaiting_reply', 'awaiting_dingtalk_ack')`
      )
      .get()
    return Number(row?.cnt ?? 0)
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
      activeAskId: String(row.active_ask_id || ''),
      confirmedAskRowId: Number(row.confirmed_ask_rowid || 0),
      confirmedSentSeq: Number(row.confirmed_sent_seq || 0),
      status: String(row.status || 'active'),
      updatedAt: Number(row.updated_at || 0)
    }
  }

  getSpeakerSession(channelKey, senderStaffId) {
    const senderKey = String(senderStaffId || 'unknown').trim() || 'unknown'
    const row = this.db
      .prepare(
        `SELECT * FROM dingtalk_speaker_sessions WHERE channel_key = ? AND sender_staff_id = ?`
      )
      .get(channelKey, senderKey)
    if (!row) return null
    return {
      channelKey: String(row.channel_key),
      senderStaffId: String(row.sender_staff_id),
      conversationType: String(row.conversation_type),
      conversationId: String(row.conversation_id),
      hmStaffId: String(row.sender_staff_id),
      hmName: String(row.hm_name || ''),
      zpBotId: String(row.zp_bot_id || ''),
      topicRootId: String(row.topic_root_id || ''),
      jobTitle: String(row.job_title || ''),
      scene: normalizeStoredDingTalkScene(row.scene),
      activeAskId: String(row.active_ask_id || ''),
      confirmedSentSeq: Number(row.confirmed_sent_seq || 0),
      status: String(row.status || 'active'),
      updatedAt: Number(row.updated_at || 0)
    }
  }

  upsertSpeakerSession(session, nowMs = Date.now()) {
    const senderKey = String(session.senderStaffId || session.hmStaffId || 'unknown').trim() || 'unknown'
    const prev = this.getSpeakerSession(session.channelKey, senderKey)
    const resolvedScene = normalizeStoredDingTalkScene(
      session.scene ?? prev?.scene,
      DEFAULT_DINGTALK_SCENE
    )
    const resolvedConfirmedSentSeq = Math.max(
      Number(prev?.confirmedSentSeq || 0),
      Number(session.confirmedSentSeq || 0)
    )
    const resolvedActiveAskId =
      session.activeAskId !== undefined ? String(session.activeAskId || '') : prev?.activeAskId || ''
    const resolvedJobTitle =
      session.jobTitle !== undefined ? String(session.jobTitle || '') : prev?.jobTitle || ''
    const resolvedTopicRootId =
      session.topicRootId !== undefined
        ? String(session.topicRootId || '')
        : prev?.topicRootId || ''

    this.db
      .prepare(
        `INSERT INTO dingtalk_speaker_sessions
          (channel_key, sender_staff_id, conversation_type, conversation_id, hm_name, zp_bot_id, topic_root_id, job_title, scene, active_ask_id, confirmed_sent_seq, status, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(channel_key, sender_staff_id) DO UPDATE SET
          conversation_type = excluded.conversation_type,
          conversation_id = excluded.conversation_id,
          hm_name = CASE WHEN excluded.hm_name != '' THEN excluded.hm_name ELSE dingtalk_speaker_sessions.hm_name END,
          zp_bot_id = CASE WHEN excluded.zp_bot_id != '' THEN excluded.zp_bot_id ELSE dingtalk_speaker_sessions.zp_bot_id END,
          topic_root_id = excluded.topic_root_id,
          job_title = excluded.job_title,
          scene = excluded.scene,
          active_ask_id = excluded.active_ask_id,
          confirmed_sent_seq = excluded.confirmed_sent_seq,
          status = excluded.status,
          updated_at = excluded.updated_at`
      )
      .run(
        session.channelKey,
        senderKey,
        session.conversationType || prev?.conversationType || 'dm',
        session.conversationId || prev?.conversationId || '',
        session.hmName ?? prev?.hmName ?? '',
        session.zpBotId ?? prev?.zpBotId ?? '',
        resolvedTopicRootId,
        resolvedJobTitle,
        resolvedScene,
        resolvedActiveAskId,
        resolvedConfirmedSentSeq,
        session.status ?? prev?.status ?? 'active',
        nowMs
      )
    return this.getSpeakerSession(session.channelKey, senderKey)
  }

  getScopedTopic(channelKey, scene, jobTitle = '') {
    const row = this.db
      .prepare(
        `SELECT topic_root_id, zp_bot_id, updated_at FROM dingtalk_topics
         WHERE channel_key = ? AND scene = ? AND job_title = ?`
      )
      .get(channelKey, normalizeStoredDingTalkScene(scene), String(jobTitle || ''))
    if (!row) return null
    return {
      topicRootId: String(row.topic_root_id || ''),
      zpBotId: String(row.zp_bot_id || ''),
      updatedAt: Number(row.updated_at || 0)
    }
  }

  upsertScopedTopic({ channelKey, scene, jobTitle = '', topicRootId, zpBotId = '' }, nowMs = Date.now()) {
    if (!topicRootId) return
    this.db
      .prepare(
        `INSERT INTO dingtalk_topics (channel_key, scene, job_title, topic_root_id, zp_bot_id, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(channel_key, scene, job_title) DO UPDATE SET
           topic_root_id = excluded.topic_root_id,
           zp_bot_id = CASE WHEN excluded.zp_bot_id != '' THEN excluded.zp_bot_id ELSE dingtalk_topics.zp_bot_id END,
           updated_at = excluded.updated_at`
      )
      .run(
        channelKey,
        normalizeStoredDingTalkScene(scene),
        String(jobTitle || ''),
        String(topicRootId),
        String(zpBotId || ''),
        nowMs
      )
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
   *   activeAskId?: string,
   *   confirmedAskRowId?: number,
   *   status?: string
   * }} session
   */
  upsertSession(session, nowMs = Date.now()) {
    const prev = this.getSession(session.channelKey)
    const resolvedScene = normalizeStoredDingTalkScene(
      session.scene ?? prev?.scene,
      DEFAULT_DINGTALK_SCENE
    )
    const resolvedConfirmedRowId = Math.max(
      Number(prev?.confirmedAskRowId || 0),
      Number(session.confirmedAskRowId || 0)
    )
    const resolvedConfirmedSentSeq = Math.max(
      Number(prev?.confirmedSentSeq || 0),
      Number(session.confirmedSentSeq || 0)
    )
    const resolvedActiveAskId =
      session.activeAskId !== undefined ? String(session.activeAskId || '') : prev?.activeAskId || ''
    const resolvedJobTitle =
      session.jobTitle !== undefined ? String(session.jobTitle || '') : prev?.jobTitle || ''
    const resolvedTopicRootId =
      session.topicRootId !== undefined
        ? String(session.topicRootId || '')
        : prev?.topicRootId || ''

    this.db
      .prepare(
        `INSERT INTO dingtalk_sessions
          (channel_key, conversation_type, conversation_id, hm_staff_id, hm_name, zp_bot_id, topic_root_id, job_title, scene, active_ask_id, confirmed_ask_rowid, confirmed_sent_seq, status, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(channel_key) DO UPDATE SET
          conversation_type = excluded.conversation_type,
          conversation_id = excluded.conversation_id,
          hm_staff_id = CASE WHEN excluded.hm_staff_id != '' THEN excluded.hm_staff_id ELSE dingtalk_sessions.hm_staff_id END,
          hm_name = CASE WHEN excluded.hm_name != '' THEN excluded.hm_name ELSE dingtalk_sessions.hm_name END,
          zp_bot_id = CASE WHEN excluded.zp_bot_id != '' THEN excluded.zp_bot_id ELSE dingtalk_sessions.zp_bot_id END,
          topic_root_id = excluded.topic_root_id,
          job_title = excluded.job_title,
          scene = excluded.scene,
          active_ask_id = excluded.active_ask_id,
          confirmed_ask_rowid = excluded.confirmed_ask_rowid,
          confirmed_sent_seq = excluded.confirmed_sent_seq,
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
        resolvedTopicRootId,
        resolvedJobTitle,
        resolvedScene,
        resolvedActiveAskId,
        resolvedConfirmedRowId,
        resolvedConfirmedSentSeq,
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
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const sentSeq = this._nextSentSeqInTx()
      this.db
        .prepare(
          `INSERT INTO dingtalk_outbound_asks
            (ask_id, channel_key, target_type, target_id, job_title, scene, questions_json, topic_root_id, sent_at, sent_seq, status)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open')`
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
          nowMs,
          sentSeq
        )
      this.db.exec('COMMIT')
      return sentSeq
    } catch (err) {
      try {
        this.db.exec('ROLLBACK')
      } catch {}
      throw err
    }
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

  getAskById(askId) {
    const row = this.db
      .prepare('SELECT rowid, * FROM dingtalk_outbound_asks WHERE ask_id = ?')
      .get(String(askId || ''))
    if (!row) return null
    let questions = []
    try {
      questions = JSON.parse(String(row.questions_json || '[]'))
    } catch {
      questions = []
    }
    return {
      rowId: Number(row.rowid || 0),
      askId: String(row.ask_id),
      channelKey: String(row.channel_key),
      targetType: String(row.target_type),
      targetId: String(row.target_id),
      jobTitle: String(row.job_title),
      scene: normalizeStoredDingTalkScene(row.scene),
      questions,
      topicRootId: String(row.topic_root_id || ''),
      sentAt: Number(row.sent_at),
      sentSeq: Number(row.sent_seq || 0),
      status: String(row.status || 'open')
    }
  }

  /**
   * Find open outbound asks for a channel strictly newer than `minSentSeqExclusive`.
   */
  listOpenAsksByChannel(channelKey, minSentSeqExclusive = 0) {
    const rows = this.db
      .prepare(
        `SELECT rowid, * FROM dingtalk_outbound_asks
         WHERE channel_key = ? AND status = 'open' AND sent_seq > ?
         ORDER BY sent_seq DESC, rowid DESC`
      )
      .all(channelKey, Number(minSentSeqExclusive) || 0)
    return rows.map((row) => {
      let questions = []
      try {
        questions = JSON.parse(String(row.questions_json || '[]'))
      } catch {
        questions = []
      }
      return {
        rowId: Number(row.rowid || 0),
        askId: String(row.ask_id),
        channelKey: String(row.channel_key),
        targetType: String(row.target_type),
        targetId: String(row.target_id),
        jobTitle: String(row.job_title),
        scene: normalizeStoredDingTalkScene(row.scene),
        questions,
        topicRootId: String(row.topic_root_id || ''),
        sentAt: Number(row.sent_at),
        sentSeq: Number(row.sent_seq || 0),
        status: String(row.status || 'open')
      }
    })
  }

  saveDisambiguation(
    channelKey,
    senderStaffId,
    senderName,
    messages,
    options,
    ttlMs = 30 * 60_000,
    nowMs = Date.now(),
    displayedMaxSentSeq = 0
  ) {
    const senderKey = String(senderStaffId || 'unknown').trim() || 'unknown'
    const computedMax = Math.max(
      Number(displayedMaxSentSeq || 0),
      ...(Array.isArray(options) ? options.map((o) => Number(o?.sentSeq || 0)) : [0])
    )
    this.db
      .prepare(
        `INSERT INTO dingtalk_disambiguation_pending
          (channel_key, sender_staff_id, sender_name, messages_json, options_json, displayed_max_sent_seq, created_at, expires_at, status)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending')
         ON CONFLICT(channel_key, sender_staff_id) DO UPDATE SET
           sender_name = CASE WHEN excluded.sender_name != '' THEN excluded.sender_name ELSE dingtalk_disambiguation_pending.sender_name END,
           messages_json = excluded.messages_json,
           options_json = excluded.options_json,
           displayed_max_sent_seq = excluded.displayed_max_sent_seq,
           created_at = excluded.created_at,
           expires_at = excluded.expires_at,
           status = 'pending'`
      )
      .run(
        channelKey,
        senderKey,
        String(senderName || ''),
        JSON.stringify(messages),
        JSON.stringify(options),
        computedMax,
        nowMs,
        nowMs + ttlMs
      )
  }

  getDisambiguationState(channelKey, senderStaffId, nowMs = Date.now()) {
    const senderKey = String(senderStaffId || 'unknown').trim() || 'unknown'
    const row = this.db
      .prepare(
        `SELECT * FROM dingtalk_disambiguation_pending WHERE channel_key = ? AND sender_staff_id = ?`
      )
      .get(channelKey, senderKey)
    if (!row) return { state: 'none', record: null }
    if (String(row.status) === 'expired' || Number(row.expires_at) < nowMs) {
      if (String(row.status) !== 'expired') {
        this.db
          .prepare(
            `UPDATE dingtalk_disambiguation_pending SET status = 'expired'
             WHERE channel_key = ? AND sender_staff_id = ?`
          )
          .run(channelKey, senderKey)
      }
      return { state: 'expired', record: null }
    }
    try {
      const options = JSON.parse(String(row.options_json || '[]'))
      const computedMax = Math.max(
        Number(row.displayed_max_sent_seq || 0),
        ...(Array.isArray(options) ? options.map((o) => Number(o?.sentSeq || 0)) : [0])
      )
      return {
        state: 'active',
        record: {
          channelKey: String(row.channel_key),
          senderStaffId: String(row.sender_staff_id),
          senderName: String(row.sender_name || ''),
          messages: JSON.parse(String(row.messages_json || '[]')),
          options,
          displayedMaxSentSeq: computedMax,
          createdAt: Number(row.created_at),
          expiresAt: Number(row.expires_at)
        }
      }
    } catch {
      this.clearDisambiguation(channelKey, senderKey)
      return { state: 'none', record: null }
    }
  }

  clearDisambiguation(channelKey, senderStaffId) {
    const senderKey = String(senderStaffId || 'unknown').trim() || 'unknown'
    this.db
      .prepare(
        'DELETE FROM dingtalk_disambiguation_pending WHERE channel_key = ? AND sender_staff_id = ?'
      )
      .run(channelKey, senderKey)
  }

  /**
   * Find latest open outbound ask for a channel so a reply automatically carries its context & scene.
   */
  findLatestOpenAsk(channelKey) {
    return this.listOpenAsksByChannel(channelKey, 0)[0] ?? null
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

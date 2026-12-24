import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { WebSocket } from 'ws';
import {
  DINGTALK_BOT_CALLBACK_TOPIC,
  DingTalkOpenApiClient,
  redactDingTalkSecrets,
} from './dingtalk-api.mjs';
import {
  DEFAULT_DINGTALK_SCENE,
  DINGTALK_SCENES,
  buildHmSecurityEnvelope,
  extractDingTalkCallbackMessage,
  formatDingTalkSceneMarkdown,
  getDingTalkSceneLabel,
  isDingTalkScene,
  normalizeStoredDingTalkScene,
  selectAttributableBotReplies,
} from './dingtalk-envelope.mjs';
import { OneIdDirectoryClient } from './oneid-directory.mjs';
import { parseAgentAuth } from './protocol.mjs';

export { selectAttributableBotReplies };

const DEFAULT_COOLDOWN_MS = 10 * 60_000;
const DEFAULT_DISAMBIGUATION_TTL_MS = 30 * 60_000;
const DEFAULT_RETRY_INTERVAL_MS = 5_000;
const DEFAULT_RETRY_BASE_DELAY_MS = 3_000;
const DEFAULT_RETRY_MAX_DELAY_MS = 60_000;
const DEFAULT_MAX_DELIVERY_ATTEMPTS = 20;
const DEFAULT_OFFLINE_MAX_AGE_MS = 24 * 60 * 60_000;
const DEFAULT_CLAIM_LEASE_MS = 5 * 60_000;
const MAX_HUB_BODY_BYTES = 64 * 1024;
const EXPLICIT_ASK_CODE_GLOBAL_RE =
  /(?<![a-z0-9_-])(?:(ask-[a-f0-9]{6,16}(?:-[a-z0-9_-]{1,32})?)|#([a-f0-9]{6,16}))(?![a-z0-9_-])/gi;
const DISAMBIGUATION_CHOICE_RE = /^(?:回复|选择|选|#)?\s*(\d{1,2})(?:[.。、:\s]+(.*))?$/s;
const BARE_CHOICE_REPLY_RE = /^(?:回复|选择|选|#)?\s*\d{1,2}[.。、\s]*$/;

function sendJson(res, status, body) {
  if (res.headersSent) return;
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  res.end(JSON.stringify(body));
}

function readJsonBody(req, limit = MAX_HUB_BODY_BYTES) {
  return new Promise((resolve) => {
    const chunks = [];
    let size = 0;
    let tooLarge = false;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        tooLarge = true;
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (tooLarge) return resolve({ tooLarge: true });
      if (chunks.length === 0) return resolve({ ok: true, body: {} });
      try {
        resolve({ ok: true, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) });
      } catch {
        resolve({ ok: false });
      }
    });
    req.on('error', () => resolve({ ok: false }));
  });
}

function parseCsvSet(raw, toLower = false) {
  const list = Array.isArray(raw)
    ? raw
    : String(raw ?? '')
        .split(',')
        .map((s) => s.trim());
  const out = new Set();
  for (const item of list) {
    const clean = String(item ?? '').trim();
    if (!clean) continue;
    out.add(toLower ? clean.toLowerCase() : clean);
  }
  return out;
}

function dedupeStringsPreserveOrder(items) {
  const out = [];
  const seen = new Set();
  for (const raw of Array.isArray(items) ? items : []) {
    const clean = String(raw ?? '').trim();
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
  }
  return out;
}

/**
 * Extract all unique explicit ask tracking codes (`ask-<hex>` or `#<hex>`) from a reply text.
 * Canonicalizes `#<hex>` to `ask-<hex>` so duplicate forms of the same code collapse cleanly.
 */
export function extractExplicitAskCodes(text) {
  const raw = String(text ?? '');
  const codes = [];
  const seen = new Set();
  for (const m of raw.matchAll(EXPLICIT_ASK_CODE_GLOBAL_RE)) {
    const normalized = (m[1] ? m[1] : `ask-${m[2]}`).toLowerCase();
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    codes.push(normalized);
  }
  return codes;
}

/**
 * Central SQLite store for the Cloud DingTalk Hub (`/state/dingtalk-bridge.sqlite`).
 * Supports lossless idempotent migration from legacy single-host, `1710716`, and `b269dad` schemas.
 */
export class DingTalkHubStore {
  constructor(options = {}) {
    const dbPath = options.dbPath || ':memory:';
    if (dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true, mode: 0o700 });
    }
    this.dbPath = dbPath;
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA busy_timeout = 5000;');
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
        host_id TEXT NOT NULL DEFAULT '',
        active_ask_id TEXT NOT NULL DEFAULT '',
        confirmed_ask_rowid INTEGER NOT NULL DEFAULT 0,
        confirmed_sent_seq INTEGER NOT NULL DEFAULT 0,
        last_confirmed_at INTEGER NOT NULL DEFAULT 0,
        last_inbound_seq INTEGER NOT NULL DEFAULT 0,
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
        host_id TEXT NOT NULL DEFAULT '',
        active_ask_id TEXT NOT NULL DEFAULT '',
        confirmed_sent_seq INTEGER NOT NULL DEFAULT 0,
        last_confirmed_at INTEGER NOT NULL DEFAULT 0,
        last_inbound_seq INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'active',
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (channel_key, sender_staff_id)
      );

      CREATE TABLE IF NOT EXISTS dingtalk_topics (
        host_id TEXT NOT NULL DEFAULT '',
        channel_key TEXT NOT NULL,
        scene TEXT NOT NULL,
        job_title TEXT NOT NULL DEFAULT '',
        topic_root_id TEXT NOT NULL,
        zp_bot_id TEXT NOT NULL DEFAULT '',
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (host_id, channel_key, scene, job_title)
      );

      CREATE TABLE IF NOT EXISTS dingtalk_main_timeline_barriers (
        host_id TEXT NOT NULL,
        bot_id TEXT NOT NULL,
        blocking_sent_msg_id TEXT NOT NULL,
        blocking_delivery_id TEXT NOT NULL DEFAULT '',
        blocking_thread TEXT NOT NULL DEFAULT '',
        recorded_at INTEGER NOT NULL,
        PRIMARY KEY (host_id, bot_id)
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
        ask_horizon_sent_seq INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'received',
        received_at INTEGER NOT NULL,
        processed_at INTEGER
      );

      CREATE TABLE IF NOT EXISTS dingtalk_outbound_asks (
        ask_id TEXT PRIMARY KEY,
        host_id TEXT NOT NULL DEFAULT '',
        hr_label TEXT NOT NULL DEFAULT '',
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

      CREATE TABLE IF NOT EXISTS dingtalk_pending_deliveries (
        delivery_id TEXT PRIMARY KEY,
        inbound_seq INTEGER NOT NULL DEFAULT 0,
        host_id TEXT NOT NULL,
        channel_key TEXT NOT NULL,
        msg_id TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        envelope_text TEXT NOT NULL,
        scene TEXT NOT NULL DEFAULT 'general_notice',
        job_title TEXT NOT NULL DEFAULT '',
        topic_root_id TEXT NOT NULL DEFAULT '',
        ask_id TEXT NOT NULL DEFAULT '',
        bot_id TEXT NOT NULL DEFAULT '',
        sent_msg_id TEXT NOT NULL DEFAULT '',
        sent_thread TEXT NOT NULL DEFAULT '',
        using_existing_topic INTEGER NOT NULL DEFAULT 0,
        require_explicit_reply_to INTEGER NOT NULL DEFAULT 0,
        reply_msg_id TEXT NOT NULL DEFAULT '',
        reply_text TEXT NOT NULL DEFAULT '',
        offline_notified INTEGER NOT NULL DEFAULT 0,
        claim_token TEXT NOT NULL DEFAULT '',
        claimed_at INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        next_retry_at INTEGER NOT NULL DEFAULT 0,
        attempts INTEGER NOT NULL DEFAULT 0,
        max_attempts INTEGER NOT NULL DEFAULT ${DEFAULT_MAX_DELIVERY_ATTEMPTS},
        last_error TEXT NOT NULL DEFAULT '',
        delivered_at INTEGER,
        status TEXT NOT NULL DEFAULT 'pending'
      );

      CREATE TABLE IF NOT EXISTS dingtalk_pending_prompts (
        prompt_id TEXT PRIMARY KEY,
        inbound_seq INTEGER NOT NULL DEFAULT 0,
        channel_key TEXT NOT NULL,
        msg_json TEXT NOT NULL,
        title TEXT NOT NULL DEFAULT 'AI寻聘bot',
        markdown TEXT NOT NULL,
        prompt_kind TEXT NOT NULL DEFAULT 'control_prompt',
        terminal_event_status TEXT NOT NULL DEFAULT 'processed',
        claim_token TEXT NOT NULL DEFAULT '',
        claimed_at INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        next_retry_at INTEGER NOT NULL DEFAULT 0,
        attempts INTEGER NOT NULL DEFAULT 0,
        max_attempts INTEGER NOT NULL DEFAULT ${DEFAULT_MAX_DELIVERY_ATTEMPTS},
        last_error TEXT NOT NULL DEFAULT '',
        delivered_at INTEGER,
        status TEXT NOT NULL DEFAULT 'awaiting_prompt_ack'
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
    `);

    // Idempotent column migrations across all historical schema versions
    this._ensureColumn('dingtalk_sessions', 'scene', "TEXT NOT NULL DEFAULT 'jd_clarify'");
    this._ensureColumn('dingtalk_sessions', 'host_id', "TEXT NOT NULL DEFAULT ''");
    this._ensureColumn('dingtalk_sessions', 'active_ask_id', "TEXT NOT NULL DEFAULT ''");
    this._ensureColumn('dingtalk_sessions', 'confirmed_ask_rowid', 'INTEGER NOT NULL DEFAULT 0');
    this._ensureColumn('dingtalk_sessions', 'confirmed_sent_seq', 'INTEGER NOT NULL DEFAULT 0');
    this._ensureColumn('dingtalk_sessions', 'last_confirmed_at', 'INTEGER NOT NULL DEFAULT 0');
    this._ensureColumn('dingtalk_sessions', 'last_inbound_seq', 'INTEGER NOT NULL DEFAULT 0');

    this._ensureColumn('dingtalk_inbound_events', 'ask_horizon_sent_seq', 'INTEGER NOT NULL DEFAULT 0');

    this._ensureColumn('dingtalk_outbound_asks', 'scene', "TEXT NOT NULL DEFAULT 'jd_clarify'");
    this._ensureColumn('dingtalk_outbound_asks', 'host_id', "TEXT NOT NULL DEFAULT ''");
    this._ensureColumn('dingtalk_outbound_asks', 'hr_label', "TEXT NOT NULL DEFAULT ''");
    this._ensureColumn('dingtalk_outbound_asks', 'sent_seq', 'INTEGER NOT NULL DEFAULT 0');

    this._ensureColumn('dingtalk_pending_deliveries', 'inbound_seq', 'INTEGER NOT NULL DEFAULT 0');
    this._ensureColumn('dingtalk_pending_deliveries', 'bot_id', "TEXT NOT NULL DEFAULT ''");
    this._ensureColumn('dingtalk_pending_deliveries', 'sent_msg_id', "TEXT NOT NULL DEFAULT ''");
    this._ensureColumn('dingtalk_pending_deliveries', 'sent_thread', "TEXT NOT NULL DEFAULT ''");
    this._ensureColumn(
      'dingtalk_pending_deliveries',
      'using_existing_topic',
      'INTEGER NOT NULL DEFAULT 0',
    );
    this._ensureColumn(
      'dingtalk_pending_deliveries',
      'require_explicit_reply_to',
      'INTEGER NOT NULL DEFAULT 0',
    );
    this._ensureColumn('dingtalk_pending_deliveries', 'reply_msg_id', "TEXT NOT NULL DEFAULT ''");
    this._ensureColumn('dingtalk_pending_deliveries', 'reply_text', "TEXT NOT NULL DEFAULT ''");
    this._ensureColumn(
      'dingtalk_pending_deliveries',
      'offline_notified',
      'INTEGER NOT NULL DEFAULT 0',
    );
    this._ensureColumn('dingtalk_pending_deliveries', 'claim_token', "TEXT NOT NULL DEFAULT ''");
    this._ensureColumn('dingtalk_pending_deliveries', 'claimed_at', 'INTEGER NOT NULL DEFAULT 0');
    this._ensureColumn('dingtalk_pending_deliveries', 'next_retry_at', 'INTEGER NOT NULL DEFAULT 0');
    this._ensureColumn(
      'dingtalk_pending_deliveries',
      'max_attempts',
      `INTEGER NOT NULL DEFAULT ${DEFAULT_MAX_DELIVERY_ATTEMPTS}`,
    );

    // P1-R2-12: Rebuild 3-column standalone `dingtalk-bridge` `dingtalk_topics` cleanly to 4-column PK
    this._migrateTopicsTableIfNeeded();
    // P1-R2-11: Losslessly migrate `1710716` `dingtalk_disambiguation_pending` preserving messages/options/sender
    this._migrateDisambiguationTableIfNeeded();
    // P1-R2-07: Backfill monotonic `sent_seq` for migrated `open`/`replied` asks missing `sent_seq`
    this._backfillAskSentSeqIfNeeded();
    this.recoverInterruptedDeliveries();

    this.db.exec(`
      CREATE INDEX IF NOT EXISTS idx_asks_channel ON dingtalk_outbound_asks(channel_key, status, sent_seq DESC);
      CREATE INDEX IF NOT EXISTS idx_asks_host_cooldown ON dingtalk_outbound_asks(host_id, channel_key, scene, job_title, sent_at DESC);
      CREATE INDEX IF NOT EXISTS idx_pending_host ON dingtalk_pending_deliveries(host_id, status, inbound_seq ASC, created_at ASC);
      CREATE INDEX IF NOT EXISTS idx_pending_queue ON dingtalk_pending_deliveries(host_id, channel_key, status, inbound_seq ASC);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_pending_unique_inbound_seq ON dingtalk_pending_deliveries(inbound_seq) WHERE inbound_seq > 0;
      CREATE INDEX IF NOT EXISTS idx_prompts_status ON dingtalk_pending_prompts(status, next_retry_at ASC, created_at ASC);
      CREATE INDEX IF NOT EXISTS idx_inbound_status ON dingtalk_inbound_events(status, inbound_seq ASC);
    `);
  }

  _ensureColumn(tableName, colName, definition) {
    const cols = this.db.prepare(`PRAGMA table_info(${tableName})`).all();
    if (!cols.some((c) => c.name === colName)) {
      this.db.exec(`ALTER TABLE ${tableName} ADD COLUMN ${colName} ${definition};`);
    }
  }

  /**
   * P1-R2-12: Rebuild legacy 3-column `dingtalk_topics` (e.g. from standalone `dingtalk-bridge`)
   * into the 4-column `(host_id, channel_key, scene, job_title)` PK schema losslessly.
   */
  _migrateTopicsTableIfNeeded() {
    const cols = this.db.prepare('PRAGMA table_info(dingtalk_topics)').all();
    const hasHostId = cols.some((c) => c.name === 'host_id');
    const pkCols = cols
      .filter((c) => Number(c.pk) > 0)
      .sort((a, b) => Number(a.pk) - Number(b.pk))
      .map((c) => String(c.name));
    const expectedPk = ['host_id', 'channel_key', 'scene', 'job_title'];
    const pkMatches =
      pkCols.length === expectedPk.length && pkCols.every((name, idx) => name === expectedPk[idx]);
    if (hasHostId && pkMatches) return;

    this.db.exec('BEGIN IMMEDIATE');
    try {
      const existingRows = this.db.prepare('SELECT * FROM dingtalk_topics').all();
      this.db.exec(`
        CREATE TABLE dingtalk_topics_v2 (
          host_id TEXT NOT NULL DEFAULT '',
          channel_key TEXT NOT NULL,
          scene TEXT NOT NULL,
          job_title TEXT NOT NULL DEFAULT '',
          topic_root_id TEXT NOT NULL,
          zp_bot_id TEXT NOT NULL DEFAULT '',
          updated_at INTEGER NOT NULL,
          PRIMARY KEY (host_id, channel_key, scene, job_title)
        );
      `);
      const ins = this.db.prepare(
        `INSERT OR REPLACE INTO dingtalk_topics_v2
          (host_id, channel_key, scene, job_title, topic_root_id, zp_bot_id, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const row of existingRows) {
        ins.run(
          hasHostId ? String(row.host_id || '').toLowerCase() : '',
          String(row.channel_key || ''),
          normalizeStoredDingTalkScene(row.scene),
          String(row.job_title || ''),
          String(row.topic_root_id || ''),
          String(row.zp_bot_id || ''),
          Number(row.updated_at || Date.now()),
        );
      }
      this.db.exec('DROP TABLE dingtalk_topics;');
      this.db.exec('ALTER TABLE dingtalk_topics_v2 RENAME TO dingtalk_topics;');
      this.db.exec('COMMIT');
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {}
      throw err;
    }
  }

  /**
   * P1-R2-11: Losslessly migrate legacy `1710716` single-PK `dingtalk_disambiguation_pending`
   * preserving original message text, sender identity, options, and timestamps.
   */
  _migrateDisambiguationTableIfNeeded() {
    const cols = this.db.prepare('PRAGMA table_info(dingtalk_disambiguation_pending)').all();
    const hasSender = cols.some((c) => c.name === 'sender_staff_id');
    if (hasSender) {
      this._ensureColumn(
        'dingtalk_disambiguation_pending',
        'displayed_max_sent_seq',
        'INTEGER NOT NULL DEFAULT 0',
      );
      return;
    }

    this.db.exec('BEGIN IMMEDIATE');
    try {
      const legacyRows = this.db.prepare('SELECT * FROM dingtalk_disambiguation_pending').all();
      this.db.exec(`
        CREATE TABLE dingtalk_disambiguation_pending_v2 (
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
      `);
      const ins = this.db.prepare(
        `INSERT OR REPLACE INTO dingtalk_disambiguation_pending_v2
          (channel_key, sender_staff_id, sender_name, messages_json, options_json, displayed_max_sent_seq, created_at, expires_at, status)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending')`,
      );
      for (const row of legacyRows) {
        let msg = {};
        try {
          msg = JSON.parse(String(row.msg_json || '{}'));
        } catch {
          msg = {};
        }
        let options = [];
        try {
          options = JSON.parse(String(row.options_json || '[]'));
        } catch {
          options = [];
        }
        const channelKey = String(row.channel_key || '');
        const inferredStaffId =
          String(msg.hmStaffId || msg.senderStaffId || '').trim() ||
          (channelKey.startsWith('dm:') ? channelKey.slice(3) : 'unknown');
        const senderName = String(msg.hmName || msg.senderNick || '').trim();
        const messages = msg.text
          ? [
              {
                text: String(msg.text),
                msgId: String(msg.msgId || ''),
                receivedAt: Number(row.created_at || Date.now()),
              },
            ]
          : [];
        ins.run(
          channelKey,
          inferredStaffId,
          senderName,
          JSON.stringify(messages),
          JSON.stringify(Array.isArray(options) ? options : []),
          0,
          Number(row.created_at || Date.now()),
          Number(row.expires_at || Date.now() + DEFAULT_DISAMBIGUATION_TTL_MS),
        );
      }
      this.db.exec('DROP TABLE dingtalk_disambiguation_pending;');
      this.db.exec(
        'ALTER TABLE dingtalk_disambiguation_pending_v2 RENAME TO dingtalk_disambiguation_pending;',
      );
      this.db.exec('COMMIT');
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {}
      throw err;
    }
  }

  _nextAskSentSeqInTx() {
    this.db.exec(
      `INSERT OR IGNORE INTO dingtalk_counters (name, value) VALUES ('outbound_ask_sent_seq', 0);`,
    );
    this.db
      .prepare(`UPDATE dingtalk_counters SET value = value + 1 WHERE name = 'outbound_ask_sent_seq'`)
      .run();
    const row = this.db
      .prepare(`SELECT value FROM dingtalk_counters WHERE name = 'outbound_ask_sent_seq'`)
      .get();
    return Number(row?.value ?? 1);
  }

  _backfillAskSentSeqIfNeeded() {
    const missing = this.db
      .prepare(
        `SELECT rowid, ask_id FROM dingtalk_outbound_asks
         WHERE status IN ('open', 'replied') AND sent_seq = 0
         ORDER BY sent_at ASC, rowid ASC`,
      )
      .all();
    if (missing.length === 0) return;

    this.db.exec('BEGIN IMMEDIATE');
    try {
      const maxExisting = Number(
        this.db
          .prepare(`SELECT COALESCE(MAX(sent_seq), 0) AS m FROM dingtalk_outbound_asks`)
          .get()?.m ?? 0,
      );
      const curCounter = Number(
        this.db
          .prepare(`SELECT value FROM dingtalk_counters WHERE name = 'outbound_ask_sent_seq'`)
          .get()?.value ?? 0,
      );
      let seq = Math.max(maxExisting, curCounter);
      const upd = this.db.prepare(`UPDATE dingtalk_outbound_asks SET sent_seq = ? WHERE ask_id = ?`);
      for (const row of missing) {
        seq += 1;
        upd.run(seq, row.ask_id);
      }
      this.db
        .prepare(`UPDATE dingtalk_counters SET value = ? WHERE name = 'outbound_ask_sent_seq'`)
        .run(seq);
      // Sync any legacy confirmed_ask_rowid onto confirmed_sent_seq
      this.db.exec(`
        UPDATE dingtalk_sessions
        SET confirmed_sent_seq = COALESCE(
          (SELECT MAX(sent_seq) FROM dingtalk_outbound_asks a
           WHERE a.channel_key = dingtalk_sessions.channel_key
             AND a.rowid <= dingtalk_sessions.confirmed_ask_rowid),
          confirmed_sent_seq
        )
        WHERE confirmed_ask_rowid > 0 AND confirmed_sent_seq = 0;
      `);
      this.db.exec('COMMIT');
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {}
      throw err;
    }
  }

  /**
   * Clear stale in-memory leases after crash; preserve `posting_unknown`, `awaiting_reply`,
   * `awaiting_dingtalk_ack`, and `awaiting_prompt_ack` checkpoints cleanly!
   */
  recoverInterruptedDeliveries() {
    this.db.exec(`
      UPDATE dingtalk_pending_deliveries
      SET claim_token = '',
          claimed_at = 0,
          status = CASE
            WHEN status = 'delivering' AND reply_text != '' THEN 'awaiting_dingtalk_ack'
            WHEN status = 'delivering' AND sent_msg_id != '' THEN 'awaiting_reply'
            WHEN status = 'delivering' THEN 'pending'
            ELSE status
          END,
          next_retry_at = CASE
            WHEN status IN ('pending', 'posting_unknown', 'awaiting_reply', 'awaiting_dingtalk_ack', 'delivering') THEN 0
            ELSE next_retry_at
          END
      WHERE claim_token != '' OR status = 'delivering';

      UPDATE dingtalk_pending_prompts
      SET claim_token = '', claimed_at = 0
      WHERE claim_token != '';
    `);
  }

  /**
   * Atomically backfill empty `host_id` rows from legacy single-host SQLite DBs.
   */
  migrateLegacyHostId(legacyHostId) {
    const target = String(legacyHostId || '').trim().toLowerCase();
    if (!target) return { asksUpdated: 0, sessionsUpdated: 0, topicsUpdated: 0 };
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const asksUpdated = Number(
        this.db
          .prepare(`UPDATE dingtalk_outbound_asks SET host_id = ? WHERE host_id = ''`)
          .run(target).changes,
      );
      const sessionsUpdated = Number(
        this.db
          .prepare(`UPDATE dingtalk_sessions SET host_id = ? WHERE host_id = ''`)
          .run(target).changes,
      );
      this.db
        .prepare(`UPDATE dingtalk_speaker_sessions SET host_id = ? WHERE host_id = ''`)
        .run(target);

      const legacyTopics = this.db
        .prepare(`SELECT * FROM dingtalk_topics WHERE host_id = ''`)
        .all();
      let topicsUpdated = 0;
      for (const row of legacyTopics) {
        this.db
          .prepare(
            `INSERT OR IGNORE INTO dingtalk_topics (host_id, channel_key, scene, job_title, topic_root_id, zp_bot_id, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            target,
            row.channel_key,
            row.scene,
            row.job_title,
            row.topic_root_id,
            row.zp_bot_id,
            row.updated_at,
          );
        this.db
          .prepare(
            `DELETE FROM dingtalk_topics WHERE host_id = '' AND channel_key = ? AND scene = ? AND job_title = ?`,
          )
          .run(row.channel_key, row.scene, row.job_title);
        topicsUpdated += 1;
      }
      this.db.exec('COMMIT');
      return { asksUpdated, sessionsUpdated, topicsUpdated };
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {}
      throw err;
    }
  }

  // --- Main-timeline unresolved-turn barrier (P0-R2-01) ---

  getMainTimelineBarrier(hostId, botId) {
    const row = this.db
      .prepare(`SELECT * FROM dingtalk_main_timeline_barriers WHERE host_id = ? AND bot_id = ?`)
      .get(String(hostId || '').trim().toLowerCase(), String(botId || ''));
    if (!row) return null;
    return {
      hostId: String(row.host_id),
      botId: String(row.bot_id),
      blockingSentMsgId: String(row.blocking_sent_msg_id),
      blockingDeliveryId: String(row.blocking_delivery_id || ''),
      blockingThread: String(row.blocking_thread || ''),
      recordedAt: Number(row.recorded_at || 0),
    };
  }

  setMainTimelineBarrier(
    { hostId, botId, blockingSentMsgId, blockingDeliveryId = '', blockingThread = '' },
    nowMs = Date.now(),
  ) {
    if (!hostId || !botId || !blockingSentMsgId) return;
    this.db
      .prepare(
        `INSERT INTO dingtalk_main_timeline_barriers
          (host_id, bot_id, blocking_sent_msg_id, blocking_delivery_id, blocking_thread, recorded_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(host_id, bot_id) DO UPDATE SET
           blocking_sent_msg_id = excluded.blocking_sent_msg_id,
           blocking_delivery_id = excluded.blocking_delivery_id,
           blocking_thread = excluded.blocking_thread,
           recorded_at = excluded.recorded_at`,
      )
      .run(
        String(hostId).trim().toLowerCase(),
        String(botId),
        String(blockingSentMsgId),
        String(blockingDeliveryId || ''),
        String(blockingThread || ''),
        nowMs,
      );
  }

  clearMainTimelineBarrier(hostId, botId, expectedBlockingSentMsgId = null) {
    if (expectedBlockingSentMsgId) {
      this.db
        .prepare(
          `DELETE FROM dingtalk_main_timeline_barriers
           WHERE host_id = ? AND bot_id = ? AND blocking_sent_msg_id = ?`,
        )
        .run(
          String(hostId || '').trim().toLowerCase(),
          String(botId || ''),
          String(expectedBlockingSentMsgId),
        );
      return;
    }
    this.db
      .prepare(`DELETE FROM dingtalk_main_timeline_barriers WHERE host_id = ? AND bot_id = ?`)
      .run(String(hostId || '').trim().toLowerCase(), String(botId || ''));
  }

  /**
   * Persist an incoming callback event BEFORE ACKing DingTalk Stream, AND freeze
   * `ask_horizon_sent_seq` at receipt time (P1-R2-06).
   */
  recordInboundEvent(msg, nowMs = Date.now()) {
    const cleanMsgId = String(msg?.msgId || '').trim() || `anon-${randomUUID()}`;
    const channelKey = String(msg?.channelKey || '');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const existingEvent = this.db
        .prepare(
          'SELECT inbound_seq, status, ask_horizon_sent_seq FROM dingtalk_inbound_events WHERE msg_id = ?',
        )
        .get(cleanMsgId);
      if (existingEvent) {
        this.db.exec('COMMIT');
        return {
          duplicate: true,
          inboundSeq: Number(existingEvent.inbound_seq),
          askHorizonSentSeq: Number(existingEvent.ask_horizon_sent_seq || 0),
          status: String(existingEvent.status),
        };
      }
      const legacyDup = this.db
        .prepare('SELECT msg_id FROM dingtalk_dedup WHERE msg_id = ?')
        .get(cleanMsgId);
      if (legacyDup) {
        this.db.exec('COMMIT');
        return { duplicate: true, inboundSeq: 0, askHorizonSentSeq: 0, status: 'processed' };
      }

      // Freeze ask horizon at receipt time T1 so asks sent at T2 > T1 NEVER hijack T1! (P1-R2-06)
      const horizonRow = this.db
        .prepare(
          `SELECT COALESCE(MAX(sent_seq), 0) AS max_seq
           FROM dingtalk_outbound_asks
           WHERE channel_key = ? AND sent_seq > 0`,
        )
        .get(channelKey);
      const askHorizonSentSeq = Number(horizonRow?.max_seq ?? 0);

      const info = this.db
        .prepare(
          `INSERT INTO dingtalk_inbound_events
            (msg_id, channel_key, sender_staff_id, msg_json, ask_horizon_sent_seq, status, received_at)
           VALUES (?, ?, ?, ?, ?, 'received', ?)`,
        )
        .run(
          cleanMsgId,
          channelKey,
          String(msg?.hmStaffId || ''),
          JSON.stringify(msg || {}),
          askHorizonSentSeq,
          nowMs,
        );
      this.db
        .prepare('INSERT OR IGNORE INTO dingtalk_dedup (msg_id, received_at) VALUES (?, ?)')
        .run(cleanMsgId, nowMs);
      this.db.exec('COMMIT');
      return {
        duplicate: false,
        inboundSeq: Number(info.lastInsertRowid),
        askHorizonSentSeq,
        status: 'received',
      };
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {}
      throw err;
    }
  }

  getInboundEvent(inboundSeq) {
    if (!inboundSeq) return null;
    const row = this.db
      .prepare('SELECT * FROM dingtalk_inbound_events WHERE inbound_seq = ?')
      .get(inboundSeq);
    if (!row) return null;
    let msg = {};
    try {
      msg = JSON.parse(String(row.msg_json || '{}'));
    } catch {
      msg = {};
    }
    return {
      inboundSeq: Number(row.inbound_seq),
      msgId: String(row.msg_id),
      channelKey: String(row.channel_key),
      askHorizonSentSeq: Number(row.ask_horizon_sent_seq || 0),
      status: String(row.status),
      msg,
      receivedAt: Number(row.received_at),
    };
  }

  markInboundEventProcessed(inboundSeq, status = 'processed', nowMs = Date.now()) {
    if (!inboundSeq) return;
    this.db
      .prepare(
        `UPDATE dingtalk_inbound_events SET status = ?, processed_at = ? WHERE inbound_seq = ?`,
      )
      .run(status, nowMs, inboundSeq);
  }

  listUnprocessedInboundEvents() {
    return this.db
      .prepare(
        `SELECT * FROM dingtalk_inbound_events WHERE status = 'received' ORDER BY inbound_seq ASC`,
      )
      .all()
      .map((row) => {
        let msg = {};
        try {
          msg = JSON.parse(String(row.msg_json || '{}'));
        } catch {
          msg = {};
        }
        return {
          inboundSeq: Number(row.inbound_seq),
          msgId: String(row.msg_id),
          askHorizonSentSeq: Number(row.ask_horizon_sent_seq || 0),
          msg,
          receivedAt: Number(row.received_at),
        };
      });
  }

  tryClaimMessage(msgId, nowMs = Date.now()) {
    const clean = String(msgId || '').trim();
    if (!clean) return true;
    const res = this.db
      .prepare('INSERT OR IGNORE INTO dingtalk_dedup (msg_id, received_at) VALUES (?, ?)')
      .run(clean, nowMs);
    return Number(res.changes) > 0;
  }

  _mapAskRow(row) {
    if (!row) return null;
    let questions = [];
    try {
      questions = JSON.parse(String(row.questions_json || '[]'));
    } catch {
      questions = [];
    }
    return {
      rowId: Number(row.rowid ?? row._rowid_ ?? 0),
      askId: String(row.ask_id),
      hostId: String(row.host_id || '').toLowerCase(),
      hrLabel: String(row.hr_label || ''),
      channelKey: String(row.channel_key),
      targetType: String(row.target_type),
      targetId: String(row.target_id),
      jobTitle: String(row.job_title),
      scene: normalizeStoredDingTalkScene(row.scene),
      questions,
      topicRootId: String(row.topic_root_id || ''),
      sentAt: Number(row.sent_at),
      sentSeq: Number(row.sent_seq || 0),
      status: String(row.status || 'open'),
    };
  }

  recordOutboundAsk(ask, nowMs = Date.now()) {
    const scene = normalizeStoredDingTalkScene(ask.scene, DEFAULT_DINGTALK_SCENE);
    const status = ask.status || 'open';
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const sentSeq = status === 'open' || status === 'replied' ? this._nextAskSentSeqInTx() : 0;
      this.db
        .prepare(
          `INSERT INTO dingtalk_outbound_asks
            (ask_id, host_id, hr_label, channel_key, target_type, target_id, job_title, scene, questions_json, topic_root_id, sent_at, sent_seq, status)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          ask.askId,
          String(ask.hostId || '').trim().toLowerCase(),
          String(ask.hrLabel || '').trim(),
          ask.channelKey,
          ask.targetType,
          ask.targetId,
          ask.jobTitle,
          scene,
          JSON.stringify(ask.questions || []),
          ask.topicRootId || '',
          nowMs,
          sentSeq,
          status,
        );
      this.db.exec('COMMIT');
      return sentSeq;
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {}
      throw err;
    }
  }

  /**
   * Atomically verify per-recipient cooldown across ALL deduplicated targets AND reserve
   * `status='sending', sent_seq=0` rows inside a single `BEGIN IMMEDIATE` transaction.
   * `sent_seq` is NOT assigned until `finalizeOutboundAskReservation` succeeds (P1-R2-07).
   */
  reserveOutboundAskBatch({
    askId,
    hostId,
    hrLabel,
    targetType,
    targetIds,
    jobTitle,
    scene,
    questions,
    topicRootId,
    cooldownMs,
    force = false,
    nowMs = Date.now(),
  }) {
    const normHost = String(hostId || '').trim().toLowerCase();
    const normScene = normalizeStoredDingTalkScene(scene, DEFAULT_DINGTALK_SCENE);
    const deduped = dedupeStringsPreserveOrder(targetIds);
    const entries = deduped.map((tid) => ({
      tid,
      channelKey: targetType === 'group' ? `group:${tid}` : `dm:${tid}`,
      rowAskId: deduped.length === 1 ? askId : `${askId}-${tid}`,
    }));

    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (!force && cooldownMs > 0) {
        const checkStmt = this.db.prepare(
          `SELECT ask_id, sent_at, status FROM dingtalk_outbound_asks
           WHERE (host_id = ? OR host_id = '')
             AND channel_key = ?
             AND scene = ?
             AND job_title = ?
             AND status IN ('sending', 'open', 'replied')
             AND sent_at >= ?
           ORDER BY sent_at DESC LIMIT 1`,
        );
        for (const entry of entries) {
          const recent = checkStmt.get(
            normHost,
            entry.channelKey,
            normScene,
            jobTitle,
            nowMs - cooldownMs,
          );
          if (recent) {
            this.db.exec('ROLLBACK');
            return {
              ok: false,
              blockedRecipient: entry.tid,
              blockedChannelKey: entry.channelKey,
              recentAskId: String(recent.ask_id),
              remainingMs: Math.max(0, Number(recent.sent_at) + cooldownMs - nowMs),
            };
          }
        }
      }

      const insertStmt = this.db.prepare(
        `INSERT INTO dingtalk_outbound_asks
          (ask_id, host_id, hr_label, channel_key, target_type, target_id, job_title, scene, questions_json, topic_root_id, sent_at, sent_seq, status)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 'sending')`,
      );
      const questionsJson = JSON.stringify(questions || []);
      for (const entry of entries) {
        insertStmt.run(
          entry.rowAskId,
          normHost,
          String(hrLabel || '').trim(),
          entry.channelKey,
          targetType,
          entry.tid,
          jobTitle,
          normScene,
          questionsJson,
          topicRootId || '',
          nowMs,
        );
      }
      this.db.exec('COMMIT');
      return {
        ok: true,
        reservedAskIds: entries.map((e) => e.rowAskId),
        entries,
      };
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {}
      throw err;
    }
  }

  /**
   * Promote `'sending'` -> `'open'` and allocate fresh monotonic `sent_seq` at actual send completion (P1-R2-07).
   */
  finalizeOutboundAskReservation(reservedAskIds) {
    if (!Array.isArray(reservedAskIds) || reservedAskIds.length === 0) return [];
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const stmt = this.db.prepare(
        `UPDATE dingtalk_outbound_asks SET status = 'open', sent_seq = ? WHERE ask_id = ? AND status = 'sending'`,
      );
      const assigned = [];
      for (const id of reservedAskIds) {
        const sentSeq = this._nextAskSentSeqInTx();
        const res = stmt.run(sentSeq, id);
        if (Number(res.changes) > 0) assigned.push({ askId: id, sentSeq });
      }
      this.db.exec('COMMIT');
      return assigned;
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {}
      throw err;
    }
  }

  releaseOutboundAskReservation(reservedAskIds) {
    if (!Array.isArray(reservedAskIds) || reservedAskIds.length === 0) return;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const stmt = this.db.prepare(
        `DELETE FROM dingtalk_outbound_asks WHERE ask_id = ? AND status = 'sending'`,
      );
      for (const id of reservedAskIds) {
        stmt.run(id);
      }
      this.db.exec('COMMIT');
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {}
      throw err;
    }
  }

  getAskById(askId) {
    const clean = String(askId || '').trim();
    if (!clean) return null;
    const row = this.db
      .prepare('SELECT rowid, * FROM dingtalk_outbound_asks WHERE ask_id = ?')
      .get(clean);
    return this._mapAskRow(row);
  }

  getRecentAskForCooldown(hostId, channelKey, scene, jobTitle, cooldownMs, nowMs = Date.now()) {
    const row = this.db
      .prepare(
        `SELECT ask_id, sent_at FROM dingtalk_outbound_asks
         WHERE (host_id = ? OR host_id = '')
           AND channel_key = ?
           AND scene = ?
           AND job_title = ?
           AND status IN ('sending', 'open', 'replied')
           AND sent_at >= ?
         ORDER BY sent_at DESC LIMIT 1`,
      )
      .get(
        String(hostId || '').trim().toLowerCase(),
        channelKey,
        normalizeStoredDingTalkScene(scene),
        jobTitle,
        nowMs - cooldownMs,
      );
    if (!row) return null;
    return {
      askId: String(row.ask_id),
      sentAt: Number(row.sent_at),
      remainingMs: Math.max(0, Number(row.sent_at) + cooldownMs - nowMs),
    };
  }

  findAsksByCodeForChannel(channelKey, rawCode) {
    const clean = String(rawCode || '').trim().toLowerCase();
    if (!clean) return [];
    const normalizedAskId = clean.startsWith('ask-') ? clean : `ask-${clean}`;
    const rows = this.db
      .prepare(
        `SELECT rowid, * FROM dingtalk_outbound_asks
         WHERE channel_key = ? AND (LOWER(ask_id) = ? OR LOWER(ask_id) LIKE ?)
         ORDER BY sent_seq DESC, rowid DESC`,
      )
      .all(channelKey, normalizedAskId, `${normalizedAskId}-%`);
    return rows.map((r) => this._mapAskRow(r)).filter(Boolean);
  }

  findAskByCodeForChannel(channelKey, rawCode) {
    return this.findAsksByCodeForChannel(channelKey, rawCode)[0] ?? null;
  }

  /**
   * List open asks strictly ordered by `sent_seq DESC`, bounded by:
   * - `minSentSeqExclusive`: excludes historical backlog already shown/confirmed (`sent_seq > min`)
   * - `maxSentSeqInclusive`: freezes ask horizon at inbound receipt time T1 (`sent_seq <= max`, P1-R2-06)
   */
  listOpenAsksByChannel(channelKey, minSentSeqExclusive = 0, maxSentSeqInclusive = null) {
    const minVal = Number(minSentSeqExclusive) || 0;
    const hasMax =
      maxSentSeqInclusive !== null &&
      maxSentSeqInclusive !== undefined &&
      Number.isFinite(Number(maxSentSeqInclusive));
    const rows = hasMax
      ? this.db
          .prepare(
            `SELECT rowid, * FROM dingtalk_outbound_asks
             WHERE channel_key = ? AND status = 'open' AND sent_seq > ? AND sent_seq <= ?
             ORDER BY sent_seq DESC, rowid DESC`,
          )
          .all(channelKey, minVal, Number(maxSentSeqInclusive))
      : this.db
          .prepare(
            `SELECT rowid, * FROM dingtalk_outbound_asks
             WHERE channel_key = ? AND status = 'open' AND sent_seq > ?
             ORDER BY sent_seq DESC, rowid DESC`,
          )
          .all(channelKey, minVal);
    return rows.map((r) => this._mapAskRow(r)).filter(Boolean);
  }

  markAskReplied(askId, nowMs = Date.now()) {
    this.db
      .prepare(
        `UPDATE dingtalk_outbound_asks SET status = 'replied', replied_at = ? WHERE ask_id = ?`,
      )
      .run(nowMs, askId);
  }

  countOpenAsks(hostId = null) {
    const row = hostId
      ? this.db
          .prepare(
            `SELECT COUNT(*) AS cnt FROM dingtalk_outbound_asks WHERE status = 'open' AND host_id = ?`,
          )
          .get(String(hostId).toLowerCase())
      : this.db
          .prepare(`SELECT COUNT(*) AS cnt FROM dingtalk_outbound_asks WHERE status = 'open'`)
          .get();
    return Number(row?.cnt ?? 0);
  }

  getScopedTopic(hostId, channelKey, scene, jobTitle = '') {
    const row = this.db
      .prepare(
        `SELECT topic_root_id, zp_bot_id, updated_at FROM dingtalk_topics
         WHERE host_id = ? AND channel_key = ? AND scene = ? AND job_title = ?`,
      )
      .get(
        String(hostId || '').trim().toLowerCase(),
        channelKey,
        normalizeStoredDingTalkScene(scene),
        String(jobTitle || ''),
      );
    if (!row) return null;
    return {
      topicRootId: String(row.topic_root_id || ''),
      zpBotId: String(row.zp_bot_id || ''),
      updatedAt: Number(row.updated_at || 0),
    };
  }

  upsertScopedTopic(
    { hostId, channelKey, scene, jobTitle = '', topicRootId, zpBotId = '' },
    nowMs = Date.now(),
  ) {
    if (!topicRootId) return;
    this.db
      .prepare(
        `INSERT INTO dingtalk_topics (host_id, channel_key, scene, job_title, topic_root_id, zp_bot_id, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(host_id, channel_key, scene, job_title) DO UPDATE SET
           topic_root_id = excluded.topic_root_id,
           zp_bot_id = CASE WHEN excluded.zp_bot_id != '' THEN excluded.zp_bot_id ELSE dingtalk_topics.zp_bot_id END,
           updated_at = excluded.updated_at`,
      )
      .run(
        String(hostId || '').trim().toLowerCase(),
        channelKey,
        normalizeStoredDingTalkScene(scene),
        String(jobTitle || ''),
        String(topicRootId),
        String(zpBotId || ''),
        nowMs,
      );
  }

  getSession(channelKey) {
    const row = this.db
      .prepare('SELECT * FROM dingtalk_sessions WHERE channel_key = ?')
      .get(channelKey);
    if (!row) return null;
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
      hostId: String(row.host_id || '').toLowerCase(),
      activeAskId: String(row.active_ask_id || ''),
      confirmedAskRowId: Number(row.confirmed_ask_rowid || 0),
      confirmedSentSeq: Number(row.confirmed_sent_seq || 0),
      lastConfirmedAt: Number(row.last_confirmed_at || 0),
      lastInboundSeq: Number(row.last_inbound_seq || 0),
      status: String(row.status || 'active'),
      updatedAt: Number(row.updated_at || 0),
    };
  }

  getSpeakerSession(channelKey, senderStaffId) {
    const senderKey = String(senderStaffId || 'unknown').trim() || 'unknown';
    const row = this.db
      .prepare(
        'SELECT * FROM dingtalk_speaker_sessions WHERE channel_key = ? AND sender_staff_id = ?',
      )
      .get(channelKey, senderKey);
    if (!row) return null;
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
      hostId: String(row.host_id || '').toLowerCase(),
      activeAskId: String(row.active_ask_id || ''),
      confirmedSentSeq: Number(row.confirmed_sent_seq || 0),
      lastConfirmedAt: Number(row.last_confirmed_at || 0),
      lastInboundSeq: Number(row.last_inbound_seq || 0),
      status: String(row.status || 'active'),
      updatedAt: Number(row.updated_at || 0),
    };
  }

  /**
   * Strict monotonic session update (P1-08 & P1-R2-11):
   * When `prev.lastInboundSeq > 0`, ONLY updates if `incomingSeq > 0 && incomingSeq >= prev.lastInboundSeq`!
   * Legacy migrated deliveries with `inbound_seq = 0` NEVER overwrite newer sessions!
   */
  _upsertSessionInTx(session, nowMs = Date.now()) {
    const prev = this.getSession(session.channelKey);
    const incomingSeq = Number(session.inboundSeq ?? 0);
    if (prev && prev.lastInboundSeq > 0 && (incomingSeq <= 0 || incomingSeq < prev.lastInboundSeq)) {
      return prev;
    }

    const resolvedScene = normalizeStoredDingTalkScene(
      session.scene ?? prev?.scene,
      DEFAULT_DINGTALK_SCENE,
    );
    const resolvedHostId = String(session.hostId ?? prev?.hostId ?? '').trim().toLowerCase();
    const resolvedConfirmedSentSeq = Math.max(
      Number(prev?.confirmedSentSeq || 0),
      Number(session.confirmedSentSeq || 0),
    );
    const resolvedLastConfirmedAt = Math.max(
      Number(prev?.lastConfirmedAt || 0),
      Number(session.lastConfirmedAt || 0),
    );
    const resolvedLastInboundSeq = Math.max(Number(prev?.lastInboundSeq || 0), incomingSeq);
    const resolvedActiveAskId =
      session.activeAskId !== undefined ? String(session.activeAskId || '') : prev?.activeAskId || '';
    const resolvedJobTitle =
      session.jobTitle !== undefined ? String(session.jobTitle || '') : prev?.jobTitle || '';
    const resolvedTopicRootId =
      session.topicRootId !== undefined
        ? String(session.topicRootId || '')
        : prev?.topicRootId || '';

    this.db
      .prepare(
        `INSERT INTO dingtalk_sessions
          (channel_key, conversation_type, conversation_id, hm_staff_id, hm_name, zp_bot_id, topic_root_id, job_title, scene, host_id, active_ask_id, confirmed_ask_rowid, confirmed_sent_seq, last_confirmed_at, last_inbound_seq, status, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(channel_key) DO UPDATE SET
          conversation_type = excluded.conversation_type,
          conversation_id = excluded.conversation_id,
          hm_staff_id = CASE WHEN excluded.hm_staff_id != '' THEN excluded.hm_staff_id ELSE dingtalk_sessions.hm_staff_id END,
          hm_name = CASE WHEN excluded.hm_name != '' THEN excluded.hm_name ELSE dingtalk_sessions.hm_name END,
          zp_bot_id = CASE WHEN excluded.zp_bot_id != '' THEN excluded.zp_bot_id ELSE dingtalk_sessions.zp_bot_id END,
          topic_root_id = excluded.topic_root_id,
          job_title = excluded.job_title,
          scene = excluded.scene,
          host_id = CASE WHEN excluded.host_id != '' THEN excluded.host_id ELSE dingtalk_sessions.host_id END,
          active_ask_id = excluded.active_ask_id,
          confirmed_sent_seq = excluded.confirmed_sent_seq,
          last_confirmed_at = excluded.last_confirmed_at,
          last_inbound_seq = excluded.last_inbound_seq,
          status = excluded.status,
          updated_at = excluded.updated_at`,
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
        resolvedHostId,
        resolvedActiveAskId,
        Number(prev?.confirmedAskRowId || 0),
        resolvedConfirmedSentSeq,
        resolvedLastConfirmedAt,
        resolvedLastInboundSeq,
        session.status ?? prev?.status ?? 'active',
        nowMs,
      );
    return this.getSession(session.channelKey);
  }

  _upsertSpeakerSessionInTx(session, nowMs = Date.now()) {
    const senderKey = String(session.senderStaffId || session.hmStaffId || 'unknown').trim() || 'unknown';
    const prev = this.getSpeakerSession(session.channelKey, senderKey);
    const incomingSeq = Number(session.inboundSeq ?? 0);
    if (prev && prev.lastInboundSeq > 0 && (incomingSeq <= 0 || incomingSeq < prev.lastInboundSeq)) {
      return prev;
    }

    const resolvedScene = normalizeStoredDingTalkScene(
      session.scene ?? prev?.scene,
      DEFAULT_DINGTALK_SCENE,
    );
    const resolvedHostId = String(session.hostId ?? prev?.hostId ?? '').trim().toLowerCase();
    const resolvedConfirmedSentSeq = Math.max(
      Number(prev?.confirmedSentSeq || 0),
      Number(session.confirmedSentSeq || 0),
    );
    const resolvedLastConfirmedAt = Math.max(
      Number(prev?.lastConfirmedAt || 0),
      Number(session.lastConfirmedAt || 0),
    );
    const resolvedLastInboundSeq = Math.max(Number(prev?.lastInboundSeq || 0), incomingSeq);
    const resolvedActiveAskId =
      session.activeAskId !== undefined ? String(session.activeAskId || '') : prev?.activeAskId || '';
    const resolvedJobTitle =
      session.jobTitle !== undefined ? String(session.jobTitle || '') : prev?.jobTitle || '';
    const resolvedTopicRootId =
      session.topicRootId !== undefined
        ? String(session.topicRootId || '')
        : prev?.topicRootId || '';

    this.db
      .prepare(
        `INSERT INTO dingtalk_speaker_sessions
          (channel_key, sender_staff_id, conversation_type, conversation_id, hm_name, zp_bot_id, topic_root_id, job_title, scene, host_id, active_ask_id, confirmed_sent_seq, last_confirmed_at, last_inbound_seq, status, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(channel_key, sender_staff_id) DO UPDATE SET
          conversation_type = excluded.conversation_type,
          conversation_id = excluded.conversation_id,
          hm_name = CASE WHEN excluded.hm_name != '' THEN excluded.hm_name ELSE dingtalk_speaker_sessions.hm_name END,
          zp_bot_id = CASE WHEN excluded.zp_bot_id != '' THEN excluded.zp_bot_id ELSE dingtalk_speaker_sessions.zp_bot_id END,
          topic_root_id = excluded.topic_root_id,
          job_title = excluded.job_title,
          scene = excluded.scene,
          host_id = CASE WHEN excluded.host_id != '' THEN excluded.host_id ELSE dingtalk_speaker_sessions.host_id END,
          active_ask_id = excluded.active_ask_id,
          confirmed_sent_seq = excluded.confirmed_sent_seq,
          last_confirmed_at = excluded.last_confirmed_at,
          last_inbound_seq = excluded.last_inbound_seq,
          status = excluded.status,
          updated_at = excluded.updated_at`,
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
        resolvedHostId,
        resolvedActiveAskId,
        resolvedConfirmedSentSeq,
        resolvedLastConfirmedAt,
        resolvedLastInboundSeq,
        session.status ?? prev?.status ?? 'active',
        nowMs,
      );
    return this.getSpeakerSession(session.channelKey, senderKey);
  }

  upsertSession(session, nowMs = Date.now()) {
    const out = this._upsertSessionInTx(session, nowMs);
    if (session.hmStaffId || session.senderStaffId) {
      this._upsertSpeakerSessionInTx(session, nowMs);
    }
    return out;
  }

  upsertSpeakerSession(session, nowMs = Date.now()) {
    const out = this._upsertSpeakerSessionInTx(session, nowMs);
    // Keep channel-level dingtalk_sessions synced for DMs (and legacy compatibility)
    if (session.conversationType !== 'group') {
      this._upsertSessionInTx(session, nowMs);
    }
    return out;
  }

  saveDisambiguation(
    channelKey,
    senderStaffId,
    senderName,
    messages,
    options,
    ttlMs = DEFAULT_DISAMBIGUATION_TTL_MS,
    nowMs = Date.now(),
    displayedMaxSentSeq = 0,
  ) {
    const senderKey = String(senderStaffId || 'unknown').trim() || 'unknown';
    const computedMax = Math.max(
      Number(displayedMaxSentSeq || 0),
      ...(Array.isArray(options) ? options.map((o) => Number(o?.sentSeq || 0)) : [0]),
    );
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
           status = 'pending'`,
      )
      .run(
        channelKey,
        senderKey,
        String(senderName || ''),
        JSON.stringify(messages),
        JSON.stringify(options),
        computedMax,
        nowMs,
        nowMs + ttlMs,
      );
  }

  getDisambiguationState(channelKey, senderStaffId, nowMs = Date.now()) {
    const senderKey = String(senderStaffId || 'unknown').trim() || 'unknown';
    const row = this.db
      .prepare(
        `SELECT * FROM dingtalk_disambiguation_pending WHERE channel_key = ? AND sender_staff_id = ?`,
      )
      .get(channelKey, senderKey);
    if (!row) return { state: 'none', record: null };
    if (String(row.status) === 'expired' || Number(row.expires_at) < nowMs) {
      if (String(row.status) !== 'expired') {
        this.db
          .prepare(
            `UPDATE dingtalk_disambiguation_pending SET status = 'expired'
             WHERE channel_key = ? AND sender_staff_id = ?`,
          )
          .run(channelKey, senderKey);
      }
      return { state: 'expired', record: null };
    }
    try {
      const messages = JSON.parse(String(row.messages_json || '[]'));
      const options = JSON.parse(String(row.options_json || '[]'));
      const computedMax = Math.max(
        Number(row.displayed_max_sent_seq || 0),
        ...(Array.isArray(options) ? options.map((o) => Number(o?.sentSeq || 0)) : [0]),
      );
      return {
        state: 'active',
        record: {
          channelKey: String(row.channel_key),
          senderStaffId: String(row.sender_staff_id),
          senderName: String(row.sender_name || ''),
          messages: Array.isArray(messages) ? messages : [],
          options: Array.isArray(options) ? options : [],
          displayedMaxSentSeq: computedMax,
          createdAt: Number(row.created_at),
          expiresAt: Number(row.expires_at),
        },
      };
    } catch {
      this.clearDisambiguation(channelKey, senderKey);
      return { state: 'none', record: null };
    }
  }

  hasOtherSenderDisambiguation(channelKey, senderStaffId, nowMs = Date.now()) {
    const senderKey = String(senderStaffId || 'unknown').trim() || 'unknown';
    const row = this.db
      .prepare(
        `SELECT 1 AS hit FROM dingtalk_disambiguation_pending
         WHERE channel_key = ? AND sender_staff_id != ? AND status = 'pending' AND expires_at >= ?
         LIMIT 1`,
      )
      .get(channelKey, senderKey, nowMs);
    return Boolean(row?.hit);
  }

  clearDisambiguation(channelKey, senderStaffId = null) {
    if (senderStaffId !== null && senderStaffId !== undefined) {
      const senderKey = String(senderStaffId || 'unknown').trim() || 'unknown';
      this.db
        .prepare(
          'DELETE FROM dingtalk_disambiguation_pending WHERE channel_key = ? AND sender_staff_id = ?',
        )
        .run(channelKey, senderKey);
      return;
    }
    this.db
      .prepare('DELETE FROM dingtalk_disambiguation_pending WHERE channel_key = ?')
      .run(channelKey);
  }

  // --- Durable Control-Plane Prompts (P1-R2-13) ---

  _mapPromptRow(row) {
    if (!row) return null;
    let msg = {};
    try {
      msg = JSON.parse(String(row.msg_json || '{}'));
    } catch {
      msg = {};
    }
    return {
      promptId: String(row.prompt_id),
      inboundSeq: Number(row.inbound_seq || 0),
      channelKey: String(row.channel_key),
      msg,
      title: String(row.title || 'AI寻聘bot'),
      markdown: String(row.markdown || ''),
      promptKind: String(row.prompt_kind || 'control_prompt'),
      terminalEventStatus: String(row.terminal_event_status || 'processed'),
      claimToken: String(row.claim_token || ''),
      claimedAt: Number(row.claimed_at || 0),
      createdAt: Number(row.created_at || 0),
      nextRetryAt: Number(row.next_retry_at || 0),
      attempts: Number(row.attempts || 0),
      maxAttempts: Number(row.max_attempts || DEFAULT_MAX_DELIVERY_ATTEMPTS),
      lastError: String(row.last_error || ''),
      status: String(row.status || 'awaiting_prompt_ack'),
    };
  }

  /**
   * Atomically persist a control-plane prompt (plus optional disambiguation snapshot) and mark
   * `dingtalk_inbound_events.status = 'awaiting_prompt_ack'` in ONE transaction (P1-R2-13).
   */
  enqueueControlPromptAtomic({
    inboundSeq = 0,
    msg,
    title = 'AI寻聘bot',
    markdown,
    promptKind = 'control_prompt',
    terminalEventStatus = 'processed',
    disambiguationSave = null,
    clearDisambiguation = null,
    maxAttempts = DEFAULT_MAX_DELIVERY_ATTEMPTS,
    nowMs = Date.now(),
  }) {
    const promptId = `prm-${randomUUID().slice(0, 12)}`;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (inboundSeq > 0) {
        const existing = this.db
          .prepare(`SELECT prompt_id FROM dingtalk_pending_prompts WHERE inbound_seq = ? LIMIT 1`)
          .get(inboundSeq);
        if (existing) {
          this.db.exec('COMMIT');
          return { alreadyQueued: true, promptId: String(existing.prompt_id) };
        }
      }

      if (disambiguationSave) {
        this.saveDisambiguation(
          disambiguationSave.channelKey,
          disambiguationSave.senderStaffId,
          disambiguationSave.senderName,
          disambiguationSave.messages,
          disambiguationSave.options,
          disambiguationSave.ttlMs,
          nowMs,
          disambiguationSave.displayedMaxSentSeq,
        );
      }
      if (clearDisambiguation) {
        this.clearDisambiguation(clearDisambiguation.channelKey, clearDisambiguation.senderStaffId);
      }

      this.db
        .prepare(
          `INSERT INTO dingtalk_pending_prompts
            (prompt_id, inbound_seq, channel_key, msg_json, title, markdown, prompt_kind, terminal_event_status, created_at, next_retry_at, attempts, max_attempts, last_error, status)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, '', 'awaiting_prompt_ack')`,
        )
        .run(
          promptId,
          Number(inboundSeq || 0),
          String(msg?.channelKey || ''),
          JSON.stringify(msg || {}),
          String(title || 'AI寻聘bot'),
          String(markdown || ''),
          String(promptKind || 'control_prompt'),
          String(terminalEventStatus || 'processed'),
          nowMs,
          Number(maxAttempts || DEFAULT_MAX_DELIVERY_ATTEMPTS),
        );

      if (inboundSeq > 0) {
        this.db
          .prepare(
            `UPDATE dingtalk_inbound_events SET status = 'awaiting_prompt_ack', processed_at = ? WHERE inbound_seq = ?`,
          )
          .run(nowMs, inboundSeq);
      }
      this.db.exec('COMMIT');
      return { alreadyQueued: false, promptId };
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {}
      throw err;
    }
  }

  tryClaimPrompt(promptId, claimToken, nowMs = Date.now(), { ignoreBackoff = false, leaseMs = DEFAULT_CLAIM_LEASE_MS } = {}) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const row = this.db
        .prepare(
          `SELECT * FROM dingtalk_pending_prompts WHERE prompt_id = ? AND status = 'awaiting_prompt_ack'`,
        )
        .get(promptId);
      if (!row) {
        this.db.exec('COMMIT');
        return null;
      }
      if (row.claim_token && Number(row.claimed_at || 0) + leaseMs > nowMs) {
        this.db.exec('COMMIT');
        return null;
      }
      if (!ignoreBackoff && Number(row.next_retry_at || 0) > nowMs) {
        this.db.exec('COMMIT');
        return null;
      }
      this.db
        .prepare(
          `UPDATE dingtalk_pending_prompts SET claim_token = ?, claimed_at = ? WHERE prompt_id = ?`,
        )
        .run(claimToken, nowMs, promptId);
      this.db.exec('COMMIT');
      return this._mapPromptRow({ ...row, claim_token: claimToken, claimed_at: nowMs });
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {}
      throw err;
    }
  }

  releasePromptClaim(promptId, claimToken) {
    this.db
      .prepare(
        `UPDATE dingtalk_pending_prompts SET claim_token = '', claimed_at = 0
         WHERE prompt_id = ? AND claim_token = ?`,
      )
      .run(promptId, claimToken);
  }

  listPendingPrompts() {
    return this.db
      .prepare(
        `SELECT * FROM dingtalk_pending_prompts
         WHERE status = 'awaiting_prompt_ack'
         ORDER BY created_at ASC`,
      )
      .all()
      .map((r) => this._mapPromptRow(r))
      .filter(Boolean);
  }

  markPromptCompleted(promptId, nowMs = Date.now()) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const row = this.db
        .prepare('SELECT inbound_seq, terminal_event_status FROM dingtalk_pending_prompts WHERE prompt_id = ?')
        .get(promptId);
      this.db
        .prepare(
          `UPDATE dingtalk_pending_prompts
           SET status = 'completed', delivered_at = ?, last_error = '', attempts = attempts + 1, claim_token = '', claimed_at = 0
           WHERE prompt_id = ?`,
        )
        .run(nowMs, promptId);
      if (row && Number(row.inbound_seq) > 0) {
        this.db
          .prepare(
            `UPDATE dingtalk_inbound_events SET status = ?, processed_at = ? WHERE inbound_seq = ?`,
          )
          .run(String(row.terminal_event_status || 'processed'), nowMs, Number(row.inbound_seq));
      }
      this.db.exec('COMMIT');
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {}
      throw err;
    }
  }

  recordPromptAttemptError(promptId, errMsg, { nextRetryAt = 0, maxAttempts = DEFAULT_MAX_DELIVERY_ATTEMPTS } = {}) {
    const row = this.db
      .prepare('SELECT attempts, max_attempts, inbound_seq FROM dingtalk_pending_prompts WHERE prompt_id = ?')
      .get(promptId);
    const nextAttempts = Number(row?.attempts || 0) + 1;
    const limit = Number(row?.max_attempts || maxAttempts);
    const exhausted = nextAttempts >= limit;
    const nextStatus = exhausted ? 'failed_prompt_retry_exhausted' : 'awaiting_prompt_ack';
    this.db
      .prepare(
        `UPDATE dingtalk_pending_prompts
         SET attempts = ?, last_error = ?, next_retry_at = ?, status = ?, claim_token = '', claimed_at = 0
         WHERE prompt_id = ?`,
      )
      .run(nextAttempts, String(errMsg || '').slice(0, 300), Number(nextRetryAt || 0), nextStatus, promptId);
    return { attempts: nextAttempts, status: nextStatus };
  }

  countPendingPrompts() {
    const row = this.db
      .prepare(`SELECT COUNT(*) AS cnt FROM dingtalk_pending_prompts WHERE status = 'awaiting_prompt_ack'`)
      .get();
    return Number(row?.cnt ?? 0);
  }

  // --- Durable Delivery Queue (P1-R2-02, P1-R2-03, P1-R2-04, P1-R2-09) ---

  _mapDeliveryRow(row) {
    if (!row) return null;
    let msg = {};
    try {
      msg = JSON.parse(String(row.payload_json || '{}'));
    } catch {
      msg = {};
    }
    return {
      deliveryId: String(row.delivery_id),
      inboundSeq: Number(row.inbound_seq || 0),
      hostId: String(row.host_id),
      channelKey: String(row.channel_key),
      msgId: String(row.msg_id || ''),
      msg,
      envelopeText: String(row.envelope_text),
      scene: normalizeStoredDingTalkScene(row.scene, 'general_notice'),
      jobTitle: String(row.job_title || ''),
      topicRootId: String(row.topic_root_id || ''),
      askId: String(row.ask_id || ''),
      botId: String(row.bot_id || ''),
      sentMsgId: String(row.sent_msg_id || ''),
      sentThread: String(row.sent_thread || ''),
      usingExistingTopic: Number(row.using_existing_topic || 0) === 1,
      requireExplicitReplyTo: Number(row.require_explicit_reply_to || 0) === 1,
      replyMsgId: String(row.reply_msg_id || ''),
      replyText: String(row.reply_text || ''),
      offlineNotified: Number(row.offline_notified || 0) === 1,
      claimToken: String(row.claim_token || ''),
      claimedAt: Number(row.claimed_at || 0),
      createdAt: Number(row.created_at),
      nextRetryAt: Number(row.next_retry_at || 0),
      attempts: Number(row.attempts || 0),
      maxAttempts: Number(row.max_attempts || DEFAULT_MAX_DELIVERY_ATTEMPTS),
      lastError: String(row.last_error || ''),
      status: String(row.status || 'pending'),
    };
  }

  enqueuePendingDelivery(record, nowMs = Date.now()) {
    const deliveryId = record.deliveryId || `dlv-${randomUUID().slice(0, 12)}`;
    const seq = Number(record.inboundSeq || 0);
    this.db
      .prepare(
        `INSERT INTO dingtalk_pending_deliveries
          (delivery_id, inbound_seq, host_id, channel_key, msg_id, payload_json, envelope_text, scene, job_title, topic_root_id, ask_id, created_at, next_retry_at, attempts, max_attempts, last_error, status)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, '', 'pending')`,
      )
      .run(
        deliveryId,
        seq,
        String(record.hostId || '').trim().toLowerCase(),
        record.channelKey,
        record.msgId || '',
        JSON.stringify(record.msg || {}),
        record.envelopeText,
        normalizeStoredDingTalkScene(record.scene, 'general_notice'),
        record.jobTitle || '',
        record.topicRootId || '',
        record.askId || '',
        nowMs,
        Number(record.maxAttempts || DEFAULT_MAX_DELIVERY_ATTEMPTS),
      );
    return deliveryId;
  }

  /**
   * P1-R2-02 & P1-R2-09: Atomically claim `dingtalk_inbound_events` + upsert speaker/channel session
   * + optionally clear disambiguation + insert unique `dingtalk_pending_deliveries` + mark inbound event `'queued'`
   * in ONE `BEGIN IMMEDIATE` transaction!
   */
  enqueueDeliveryFromInboundEvent({
    inboundSeq,
    deliveryRecord,
    speakerSession,
    clearDisambiguationFor = null,
    nowMs = Date.now(),
  }) {
    const seq = Number(inboundSeq || 0);
    const deliveryId = deliveryRecord.deliveryId || `dlv-${randomUUID().slice(0, 12)}`;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (seq > 0) {
        const existingDelivery = this.db
          .prepare(`SELECT delivery_id FROM dingtalk_pending_deliveries WHERE inbound_seq = ? LIMIT 1`)
          .get(seq);
        if (existingDelivery) {
          this.db
            .prepare(
              `UPDATE dingtalk_inbound_events SET status = 'queued', processed_at = ? WHERE inbound_seq = ? AND status = 'received'`,
            )
            .run(nowMs, seq);
          this.db.exec('COMMIT');
          return { alreadyQueued: true, deliveryId: String(existingDelivery.delivery_id) };
        }
        const ev = this.db
          .prepare('SELECT status FROM dingtalk_inbound_events WHERE inbound_seq = ?')
          .get(seq);
        if (ev && String(ev.status) !== 'received') {
          this.db.exec('COMMIT');
          return { alreadyQueued: true, deliveryId: '' };
        }
      }

      if (speakerSession) {
        this._upsertSpeakerSessionInTx(speakerSession, nowMs);
        if (speakerSession.conversationType !== 'group') {
          this._upsertSessionInTx(speakerSession, nowMs);
        }
      }
      if (clearDisambiguationFor) {
        this.clearDisambiguation(
          clearDisambiguationFor.channelKey,
          clearDisambiguationFor.senderStaffId,
        );
      }

      this.db
        .prepare(
          `INSERT INTO dingtalk_pending_deliveries
            (delivery_id, inbound_seq, host_id, channel_key, msg_id, payload_json, envelope_text, scene, job_title, topic_root_id, ask_id, created_at, next_retry_at, attempts, max_attempts, last_error, status)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, '', 'pending')`,
        )
        .run(
          deliveryId,
          seq,
          String(deliveryRecord.hostId || '').trim().toLowerCase(),
          deliveryRecord.channelKey,
          deliveryRecord.msgId || '',
          JSON.stringify(deliveryRecord.msg || {}),
          deliveryRecord.envelopeText,
          normalizeStoredDingTalkScene(deliveryRecord.scene, 'general_notice'),
          deliveryRecord.jobTitle || '',
          deliveryRecord.topicRootId || '',
          deliveryRecord.askId || '',
          nowMs,
          Number(deliveryRecord.maxAttempts || DEFAULT_MAX_DELIVERY_ATTEMPTS),
        );

      if (seq > 0) {
        this.db
          .prepare(
            `UPDATE dingtalk_inbound_events SET status = 'queued', processed_at = ? WHERE inbound_seq = ?`,
          )
          .run(nowMs, seq);
      }
      this.db.exec('COMMIT');
      return { alreadyQueued: false, deliveryId };
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {}
      throw err;
    }
  }

  getDelivery(deliveryId) {
    const row = this.db
      .prepare('SELECT * FROM dingtalk_pending_deliveries WHERE delivery_id = ?')
      .get(deliveryId);
    return this._mapDeliveryRow(row);
  }

  getHeadActiveDelivery(hostId, channelKey) {
    const row = this.db
      .prepare(
        `SELECT * FROM dingtalk_pending_deliveries
         WHERE host_id = ? AND channel_key = ?
           AND status IN ('pending', 'posting_unknown', 'awaiting_reply', 'awaiting_dingtalk_ack')
         ORDER BY inbound_seq ASC, created_at ASC, rowid ASC
         LIMIT 1`,
      )
      .get(String(hostId || '').trim().toLowerCase(), channelKey);
    return this._mapDeliveryRow(row);
  }

  /**
   * P1-R2-02: Atomically claim ONLY the FIFO head of `(hostId, channelKey)` with a live lease.
   */
  tryClaimHeadDelivery(
    hostId,
    channelKey,
    claimToken,
    nowMs = Date.now(),
    { ignoreBackoff = false, leaseMs = DEFAULT_CLAIM_LEASE_MS } = {},
  ) {
    const normHost = String(hostId || '').trim().toLowerCase();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const row = this.db
        .prepare(
          `SELECT * FROM dingtalk_pending_deliveries
           WHERE host_id = ? AND channel_key = ?
             AND status IN ('pending', 'posting_unknown', 'awaiting_reply', 'awaiting_dingtalk_ack')
           ORDER BY inbound_seq ASC, created_at ASC, rowid ASC
           LIMIT 1`,
        )
        .get(normHost, channelKey);
      if (!row) {
        this.db.exec('COMMIT');
        return { state: 'empty', delivery: null };
      }
      if (row.claim_token && Number(row.claimed_at || 0) + leaseMs > nowMs) {
        this.db.exec('COMMIT');
        return { state: 'busy', delivery: this._mapDeliveryRow(row) };
      }
      if (!ignoreBackoff && Number(row.next_retry_at || 0) > nowMs) {
        this.db.exec('COMMIT');
        return { state: 'backoff', delivery: this._mapDeliveryRow(row) };
      }
      this.db
        .prepare(
          `UPDATE dingtalk_pending_deliveries SET claim_token = ?, claimed_at = ? WHERE delivery_id = ?`,
        )
        .run(claimToken, nowMs, row.delivery_id);
      this.db.exec('COMMIT');
      return {
        state: 'claimed',
        delivery: this._mapDeliveryRow({ ...row, claim_token: claimToken, claimed_at: nowMs }),
      };
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {}
      throw err;
    }
  }

  releaseDeliveryClaim(deliveryId, claimToken) {
    this.db
      .prepare(
        `UPDATE dingtalk_pending_deliveries SET claim_token = '', claimed_at = 0
         WHERE delivery_id = ? AND claim_token = ?`,
      )
      .run(deliveryId, claimToken);
  }

  listPendingDeliveriesForHost(hostId) {
    return this.db
      .prepare(
        `SELECT * FROM dingtalk_pending_deliveries
         WHERE host_id = ?
           AND status IN ('pending', 'posting_unknown', 'awaiting_reply', 'awaiting_dingtalk_ack')
         ORDER BY inbound_seq ASC, created_at ASC, rowid ASC`,
      )
      .all(String(hostId || '').trim().toLowerCase())
      .map((row) => this._mapDeliveryRow(row))
      .filter(Boolean);
  }

  listActiveHostChannelPairs(hostId = null) {
    const rows = hostId
      ? this.db
          .prepare(
            `SELECT DISTINCT host_id, channel_key FROM dingtalk_pending_deliveries
             WHERE host_id = ?
               AND status IN ('pending', 'posting_unknown', 'awaiting_reply', 'awaiting_dingtalk_ack')`,
          )
          .all(String(hostId).trim().toLowerCase())
      : this.db
          .prepare(
            `SELECT DISTINCT host_id, channel_key FROM dingtalk_pending_deliveries
             WHERE status IN ('pending', 'posting_unknown', 'awaiting_reply', 'awaiting_dingtalk_ack')`,
          )
          .all();
    return rows.map((r) => ({ hostId: String(r.host_id), channelKey: String(r.channel_key) }));
  }

  resetRetryTimestampsForHost(hostId) {
    this.db
      .prepare(
        `UPDATE dingtalk_pending_deliveries
         SET next_retry_at = 0
         WHERE host_id = ? AND status IN ('pending', 'posting_unknown', 'awaiting_reply', 'awaiting_dingtalk_ack')`,
      )
      .run(String(hostId || '').trim().toLowerCase());
  }

  requeueExpiredDeliveries(hostId) {
    const res = this.db
      .prepare(
        `UPDATE dingtalk_pending_deliveries
         SET status = CASE WHEN sent_msg_id != '' THEN 'awaiting_reply' ELSE 'pending' END,
             next_retry_at = 0,
             last_error = ''
         WHERE host_id = ? AND status = 'expired_offline'`,
      )
      .run(String(hostId || '').trim().toLowerCase());
    return Number(res.changes || 0);
  }

  markDeliveryOfflineNotified(deliveryId) {
    this.db
      .prepare(`UPDATE dingtalk_pending_deliveries SET offline_notified = 1 WHERE delivery_id = ?`)
      .run(deliveryId);
  }

  markDeliveryPostingUnknown(deliveryId, { botId = '', topicRootId = '', usingExistingTopic = false }) {
    this.db
      .prepare(
        `UPDATE dingtalk_pending_deliveries
         SET status = 'posting_unknown',
             bot_id = CASE WHEN ? != '' THEN ? ELSE bot_id END,
             topic_root_id = CASE WHEN ? != '' THEN ? ELSE topic_root_id END,
             using_existing_topic = ?,
             last_error = ''
         WHERE delivery_id = ?`,
      )
      .run(
        String(botId || ''),
        String(botId || ''),
        String(topicRootId || ''),
        String(topicRootId || ''),
        usingExistingTopic ? 1 : 0,
        deliveryId,
      );
  }

  revertDeliveryToPending(deliveryId) {
    this.db
      .prepare(
        `UPDATE dingtalk_pending_deliveries
         SET status = 'pending', last_error = ''
         WHERE delivery_id = ? AND status = 'posting_unknown'`,
      )
      .run(deliveryId);
  }

  markDeliverySentToBot(
    deliveryId,
    { botId, sentMsgId, sentThread = '', topicRootId, usingExistingTopic, requireExplicitReplyTo = false },
  ) {
    this.db
      .prepare(
        `UPDATE dingtalk_pending_deliveries
         SET status = 'awaiting_reply',
             bot_id = ?,
             sent_msg_id = ?,
             sent_thread = ?,
             topic_root_id = ?,
             using_existing_topic = ?,
             require_explicit_reply_to = CASE WHEN ? = 1 THEN 1 ELSE require_explicit_reply_to END,
             last_error = '',
             next_retry_at = 0
         WHERE delivery_id = ?`,
      )
      .run(
        String(botId || ''),
        String(sentMsgId || ''),
        String(sentThread || ''),
        String(topicRootId || ''),
        usingExistingTopic ? 1 : 0,
        requireExplicitReplyTo ? 1 : 0,
        deliveryId,
      );
  }

  markDeliveryAwaitingDingTalkAck(deliveryId, { replyMsgId = '', replyText }) {
    this.db
      .prepare(
        `UPDATE dingtalk_pending_deliveries
         SET status = 'awaiting_dingtalk_ack',
             reply_msg_id = ?,
             reply_text = ?,
             last_error = '',
             next_retry_at = 0
         WHERE delivery_id = ?`,
      )
      .run(String(replyMsgId || ''), String(replyText || ''), deliveryId);
  }

  markDeliveryCompleted(deliveryId, nowMs = Date.now()) {
    this.db
      .prepare(
        `UPDATE dingtalk_pending_deliveries
         SET status = 'completed', delivered_at = ?, last_error = '', attempts = attempts + 1, claim_token = '', claimed_at = 0
         WHERE delivery_id = ?`,
      )
      .run(nowMs, deliveryId);
  }

  markDeliveryDelivered(deliveryId, nowMs = Date.now()) {
    this.markDeliveryCompleted(deliveryId, nowMs);
  }

  /**
   * P1-R2-03: Environment waits (offline host, old agent, DSH 503, timeline barrier) NEVER increment `attempts`!
   * Transitions to `expired_offline` ONLY after `offlineMaxAgeMs` (default 24h).
   */
  recordDeliveryWait(
    deliveryId,
    errCode,
    { nextRetryAt = 0, nowMs = Date.now(), offlineMaxAgeMs = DEFAULT_OFFLINE_MAX_AGE_MS } = {},
  ) {
    const current = this.getDelivery(deliveryId);
    const expired =
      Boolean(current) &&
      offlineMaxAgeMs > 0 &&
      nowMs - Number(current.createdAt || nowMs) >= offlineMaxAgeMs;
    const nextStatus = expired ? 'expired_offline' : current?.status || 'pending';
    this.db
      .prepare(
        `UPDATE dingtalk_pending_deliveries
         SET last_error = ?, next_retry_at = ?, status = ?
         WHERE delivery_id = ?`,
      )
      .run(String(errCode || '').slice(0, 300), Number(nextRetryAt || 0), nextStatus, deliveryId);
    return { attempts: current?.attempts || 0, status: nextStatus };
  }

  recordDeliveryAttemptError(
    deliveryId,
    errMsg,
    { nextRetryAt = 0, maxAttempts = DEFAULT_MAX_DELIVERY_ATTEMPTS } = {},
  ) {
    const current = this.getDelivery(deliveryId);
    const nextAttempts = (current?.attempts || 0) + 1;
    const limit = current?.maxAttempts || maxAttempts;
    const nextStatus = nextAttempts >= limit ? 'failed_permanent' : current?.status || 'pending';
    this.db
      .prepare(
        `UPDATE dingtalk_pending_deliveries
         SET attempts = ?, last_error = ?, next_retry_at = ?, status = ?
         WHERE delivery_id = ?`,
      )
      .run(
        nextAttempts,
        String(errMsg || '').slice(0, 300),
        Number(nextRetryAt || 0),
        nextStatus,
        deliveryId,
      );
    return { attempts: nextAttempts, status: nextStatus };
  }

  countPendingDeliveries(hostId = null) {
    const row = hostId
      ? this.db
          .prepare(
            `SELECT COUNT(*) AS cnt FROM dingtalk_pending_deliveries
             WHERE status IN ('pending', 'posting_unknown', 'awaiting_reply', 'awaiting_dingtalk_ack') AND host_id = ?`,
          )
          .get(String(hostId).toLowerCase())
      : this.db
          .prepare(
            `SELECT COUNT(*) AS cnt FROM dingtalk_pending_deliveries
             WHERE status IN ('pending', 'posting_unknown', 'awaiting_reply', 'awaiting_dingtalk_ack')`,
          )
          .get();
    return Number(row?.cnt ?? 0);
  }

  close() {
    this.db.close();
  }
}

/**
 * Drives a target HR Mac's local `@zp` strictly through the gateway's authenticated
 * `internal_dsh_req` WSS frame (zero mobile pairing tokens needed on gateway).
 *
 * Concurrency & Attribution Invariants (P0-01, P0-R2-01, P1-07, P1-R2-04):
 * - Serializes Turn-1 (main-timeline) calls per `(hostId, botId)`.
 * - Enforces `sentMsg.pending` pre-start exclusion + persistent unresolved-turn barrier
 *   (`requireExplicitReplyTo`) so a late reply from a timed-out turn NEVER leaks into the next turn!
 * - Supports `findPostedDeliveryMessage` to reconcile `posting_unknown` with ZERO duplicate POST!
 */
export class TunnelDshBotsClient {
  constructor({
    dispatchInternalDshRequest,
    targetHandle = 'zp',
    pollIntervalMs = 500,
    replyTimeoutMs = 180_000,
  }) {
    this.dispatchInternalDshRequest = dispatchInternalDshRequest;
    this.targetHandle = String(targetHandle || 'zp').trim();
    this.pollIntervalMs = Number(pollIntervalMs) || 500;
    this.replyTimeoutMs = Number(replyTimeoutMs) || 180_000;
    /** @type {Map<string, string>} */
    this.botIdByHost = new Map();
    /** @type {Map<string, Promise<void>>} */
    this.mainTimelineLocks = new Map();
  }

  async withMainTimelineLock(hostId, botId, fn) {
    const lockKey = `${String(hostId).toLowerCase()}::${String(botId)}`;
    const prev = this.mainTimelineLocks.get(lockKey) ?? Promise.resolve();
    let release;
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    const chained = prev.catch(() => undefined).then(() => gate);
    this.mainTimelineLocks.set(lockKey, chained);
    await prev.catch(() => undefined);
    try {
      return await fn();
    } finally {
      release();
      if (this.mainTimelineLocks.get(lockKey) === chained) {
        this.mainTimelineLocks.delete(lockKey);
      }
    }
  }

  async apiCall(hostId, method, relPath, bodyObj = null) {
    const cleanRel = relPath.replace(/^\/+/, '');
    const res = await this.dispatchInternalDshRequest(hostId, {
      method,
      path: `/__dsh_bots/${cleanRel}`,
      body: bodyObj !== null ? JSON.stringify(bodyObj) : undefined,
    });
    let data = {};
    try {
      data = res.body ? JSON.parse(res.body) : {};
    } catch {
      data = {};
    }
    if (res.status < 200 || res.status >= 300 || data.ok === false) {
      const err = new Error(
        `TUNNEL_DSH_${method}_FAILED (${res.status} /__dsh_bots/${cleanRel}): ${data.reason || String(res.body || '').slice(0, 160)}`,
      );
      err.status = res.status;
      err.code = res.status === 503 ? 'HOST_OFFLINE' : 'TUNNEL_DSH_ERROR';
      throw err;
    }
    return data;
  }

  async resolveTargetBotId(hostId, forceRefresh = false) {
    if (!forceRefresh && this.botIdByHost.has(hostId)) {
      return this.botIdByHost.get(hostId);
    }
    const state = await this.apiCall(hostId, 'GET', 'state');
    const bots = Array.isArray(state.bots) ? state.bots : [];
    const matched =
      bots.find((b) => String(b.handle || '').toLowerCase() === this.targetHandle.toLowerCase()) ??
      bots.find((b) => b.role === 'primary');
    if (!matched?.id) {
      throw new Error(`DSH_BOT_NOT_FOUND: host=${hostId} 未找到 @${this.targetHandle} 或主调度 Bot`);
    }
    const id = String(matched.id);
    this.botIdByHost.set(hostId, id);
    return id;
  }

  async isBotRunning(hostId, botId) {
    try {
      const state = await this.apiCall(hostId, 'GET', 'state');
      const bots = Array.isArray(state.bots) ? state.bots : [];
      const bot = bots.find((b) => String(b.id) === String(botId));
      return bot?.status === 'running' || bot?.status === 'working';
    } catch {
      return false;
    }
  }

  /**
   * P0-R2-01: Check whether a previously timed-out Turn-1 main-timeline message has now settled
   * (its late reply already landed AND bot is idle), so the barrier can be safely cleared!
   */
  async probeMainTimelineBarrier({ hostId, botId, blockingSentMsgId, blockingThread = '' }) {
    const [view, running] = await Promise.all([
      this.apiCall(hostId, 'GET', `messages?bot=${encodeURIComponent(botId)}&limit=50`),
      this.isBotRunning(hostId, botId),
    ]);
    const items = Array.isArray(view.items) ? view.items : [];
    const attribution = selectAttributableBotReplies({
      items,
      resolvedBotId: botId,
      sentMsgId: blockingSentMsgId,
      sentThread: blockingThread,
      effectiveRootId: blockingSentMsgId,
      usingExistingTopic: false,
    });
    const settled =
      !running &&
      !attribution.sentPending &&
      (attribution.replies.length > 0 || !attribution.sentFound);
    return { settled, running, hasLateReply: attribution.replies.length > 0 };
  }

  /**
   * P1-R2-04: Reconcile `posting_unknown` by inspecting `/__dsh_bots/messages` for `[DINGTALK_DELIVERY_ID:<deliveryId>]`
   * BEFORE ever allowing a retry POST!
   */
  async findPostedDeliveryMessage({ hostId, botId, topicRootId = '', usingExistingTopic = false, deliveryId }) {
    const needle = `[DINGTALK_DELIVERY_ID:${deliveryId}]`;
    const matchIn = (items) =>
      (Array.isArray(items) ? items : []).find(
        (m) =>
          m &&
          (m.from === 'user' || m.kind === 'user') &&
          typeof m.text === 'string' &&
          m.text.includes(needle),
      ) || null;

    if (usingExistingTopic && topicRootId) {
      const topicView = await this.apiCall(
        hostId,
        'GET',
        `messages?bot=${encodeURIComponent(botId)}&topic=${encodeURIComponent(topicRootId)}&limit=100`,
      );
      const found = matchIn(topicView.items);
      if (found) return found;
    }
    const mainView = await this.apiCall(
      hostId,
      'GET',
      `messages?bot=${encodeURIComponent(botId)}&limit=100`,
    );
    return matchIn(mainView.items);
  }

  async postMessage({ hostId, text, topicRootId = '', botId = '' }) {
    const resolvedBotId = botId || (await this.resolveTargetBotId(hostId));
    const usingExistingTopic = Boolean(topicRootId);
    const sendRes = await this.apiCall(hostId, 'POST', 'send', {
      to: resolvedBotId,
      text,
      ...(usingExistingTopic ? { replyTo: topicRootId } : {}),
    });
    const sentMsgId = String(sendRes.message?.id || '');
    if (!sentMsgId) {
      const err = new Error(`DSH_BOT_SEND_MISSING_ID: host=${hostId} /__dsh_bots/send 未返回消息 ID`);
      err.code = 'DSH_BOT_SEND_MISSING_ID';
      throw err;
    }
    const sentThread = String(sendRes.message?.thread || '');
    const effectiveRootId = topicRootId || sentMsgId;
    return {
      botId: resolvedBotId,
      sentMsgId,
      sentThread,
      topicRootId: effectiveRootId,
      usingExistingTopic,
    };
  }

  async waitForReply({
    hostId,
    botId,
    sentMsgId,
    sentThread = '',
    topicRootId = '',
    usingExistingTopic = false,
    requireExplicitReplyTo = false,
    timeoutMs,
    onProgress,
  }) {
    const resolvedBotId = botId || (await this.resolveTargetBotId(hostId));
    const effectiveRootId = topicRootId || sentMsgId;
    const deadline = Date.now() + (timeoutMs ?? this.replyTimeoutMs);
    let latestBotMessage = null;
    let lastStreamedText = '';
    let idleStableChecks = 0;
    const ignoredReplyIds = new Set();

    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, this.pollIntervalMs));
      const qs = usingExistingTopic
        ? `messages?bot=${encodeURIComponent(resolvedBotId)}&topic=${encodeURIComponent(effectiveRootId)}&limit=100`
        : `messages?bot=${encodeURIComponent(resolvedBotId)}&limit=50`;
      let view = await this.apiCall(hostId, 'GET', qs);
      let items = Array.isArray(view.items) ? view.items : [];
      let fellBackToMainTimeline = false;

      if (usingExistingTopic && !items.some((m) => String(m?.id || '') === sentMsgId)) {
        const mainView = await this.apiCall(
          hostId,
          'GET',
          `messages?bot=${encodeURIComponent(resolvedBotId)}&limit=50`,
        );
        const mainItems = Array.isArray(mainView.items) ? mainView.items : [];
        if (mainItems.some((m) => String(m?.id || '') === sentMsgId)) {
          view = mainView;
          items = mainItems;
          fellBackToMainTimeline = true;
        }
      }

      const attribution = selectAttributableBotReplies({
        items,
        resolvedBotId,
        sentMsgId,
        sentThread,
        effectiveRootId,
        usingExistingTopic,
        fellBackToMainTimeline,
        ignoredReplyIds,
        requireExplicitReplyTo,
      });

      // Permanently exclude any unlinked reply observed while `sentMsg.pending === true`! (P0-R2-01)
      for (const preId of attribution.preStartReplyIds) {
        ignoredReplyIds.add(preId);
      }

      if (attribution.replies.length > 0) {
        latestBotMessage = attribution.replies[attribution.replies.length - 1];
        const currentText = String(latestBotMessage.text || '').trim();
        if (typeof onProgress === 'function' && currentText && currentText !== lastStreamedText) {
          lastStreamedText = currentText;
          await Promise.resolve(onProgress({ text: currentText })).catch(() => undefined);
        }
      }

      const threadInfo =
        usingExistingTopic && effectiveRootId ? view.threads?.[effectiveRootId] : null;
      const stillAnswering =
        attribution.sentPending ||
        (threadInfo
          ? Boolean(threadInfo.answering || threadInfo.running)
          : await this.isBotRunning(hostId, resolvedBotId));

      if (latestBotMessage && !stillAnswering) {
        idleStableChecks += 1;
        if (idleStableChecks >= 1) {
          return {
            ok: true,
            botId: resolvedBotId,
            topicRootId: effectiveRootId,
            sentMessageId: sentMsgId,
            replyMessageId: String(latestBotMessage.id || ''),
            replyText: String(latestBotMessage.text || '').trim(),
          };
        }
      } else if (!latestBotMessage && attribution.interruptedByNextUser && !stillAnswering) {
        const err = new Error(
          `DSH_BOT_REPLY_UNATTRIBUTABLE: host=${hostId} 无法安全归属 @${this.targetHandle} 回复（主时间线已被其他消息打断），已拦截以防串投`,
        );
        err.code = 'DSH_BOT_REPLY_UNATTRIBUTABLE';
        throw err;
      } else {
        idleStableChecks = 0;
      }
    }

    if (latestBotMessage) {
      return {
        ok: true,
        timedOut: true,
        botId: resolvedBotId,
        topicRootId: effectiveRootId,
        sentMessageId: sentMsgId,
        replyMessageId: String(latestBotMessage.id || ''),
        replyText: String(latestBotMessage.text || '').trim(),
      };
    }
    const err = new Error(`DSH_BOT_REPLY_TIMEOUT: 等待 host=${hostId} @${this.targetHandle} 回复超时`);
    err.code = 'DSH_BOT_REPLY_TIMEOUT';
    throw err;
  }

  async sendAndWaitForReply({ hostId, text, topicRootId = '', botId = '', timeoutMs, onProgress }) {
    const resolvedBotId = botId || (await this.resolveTargetBotId(hostId));
    const run = async () => {
      const posted = await this.postMessage({
        hostId,
        text,
        topicRootId,
        botId: resolvedBotId,
      });
      return await this.waitForReply({
        hostId,
        botId: posted.botId,
        sentMsgId: posted.sentMsgId,
        sentThread: posted.sentThread,
        topicRootId: posted.topicRootId,
        usingExistingTopic: posted.usingExistingTopic,
        timeoutMs,
        onProgress,
      });
    };
    if (!topicRootId) {
      return await this.withMainTimelineLock(hostId, resolvedBotId, run);
    }
    return await run();
  }
}

/**
 * Create the multi-HR Cloud DingTalk Hub hosted inside `dshbots-relay-gateway`.
 */
export function createDingTalkHub({
  hostStore,
  isHostOnline,
  hostSupportsInternalDsh = null,
  dispatchInternalDshRequest,
  dbPath = ':memory:',
  clientId = '',
  clientSecret = '',
  robotCode = '',
  apiBase = undefined,
  allowedHosts = [],
  defaultHostId = '',
  legacyHostId = '',
  allowedStaffIds = [],
  allowedConversationIds = [],
  aiCardTemplateId = '',
  aiCardKey = 'msgContent',
  zpHandle = 'zp',
  cooldownMs = DEFAULT_COOLDOWN_MS,
  disambiguationTtlMs = DEFAULT_DISAMBIGUATION_TTL_MS,
  pollIntervalMs = 500,
  replyTimeoutMs = 180_000,
  retryIntervalMs = DEFAULT_RETRY_INTERVAL_MS,
  retryBaseDelayMs = DEFAULT_RETRY_BASE_DELAY_MS,
  retryMaxDelayMs = DEFAULT_RETRY_MAX_DELAY_MS,
  maxDeliveryAttempts = DEFAULT_MAX_DELIVERY_ATTEMPTS,
  offlineMaxAgeMs = DEFAULT_OFFLINE_MAX_AGE_MS,
  claimLeaseMs = DEFAULT_CLAIM_LEASE_MS,
  oneidDirectory = null,
  oneidDirectoryConfig = null,
  dingtalkApi: injectedApi = null,
  fetchImpl = globalThis.fetch,
  wsFactory = (url) => new WebSocket(url),
  now = () => Date.now(),
  logger = console,
}) {
  const store = new DingTalkHubStore({ dbPath });
  const allowedHostSet = parseCsvSet(allowedHosts, true);
  const normalizedDefaultHostId = String(defaultHostId || '').trim().toLowerCase();
  const normalizedLegacyHostId = String(legacyHostId || '').trim().toLowerCase();
  const allowedStaffSet = parseCsvSet(allowedStaffIds, false);
  const allowedConvSet = parseCsvSet(allowedConversationIds, false);
  const normalizedCardTemplateId = String(aiCardTemplateId || '').trim();
  const normalizedCardKey = String(aiCardKey || 'msgContent').trim();

  // P1-10 & P1-R2-12: Explicit atomic backfill of legacy empty `host_id` rows after schema migration
  if (normalizedLegacyHostId) {
    if (allowedHostSet.has(normalizedLegacyHostId)) {
      const migrated = store.migrateLegacyHostId(normalizedLegacyHostId);
      if (migrated.asksUpdated || migrated.sessionsUpdated || migrated.topicsUpdated) {
        logger?.info?.(
          `[dingtalk-hub] migrated legacy empty host_id -> ${normalizedLegacyHostId} (asks=${migrated.asksUpdated}, sessions=${migrated.sessionsUpdated}, topics=${migrated.topicsUpdated})`,
        );
      }
    } else {
      logger?.warn?.(
        `[dingtalk-hub] DINGTALK_HUB_LEGACY_HOST_ID=${normalizedLegacyHostId} is not in DINGTALK_HUB_ALLOWED_HOSTS; skipping backfill`,
      );
    }
  }

  const checkHostSupportsInternalDsh =
    typeof hostSupportsInternalDsh === 'function' ? hostSupportsInternalDsh : isHostOnline;

  const dingtalkApi =
    injectedApi ??
    new DingTalkOpenApiClient({
      clientId,
      clientSecret,
      robotCode: robotCode || clientId,
      apiBase,
      fetchImpl,
    });

  const directoryClient =
    oneidDirectory ??
    (oneidDirectoryConfig?.issuer &&
    oneidDirectoryConfig?.clientId &&
    oneidDirectoryConfig?.clientSecret
      ? new OneIdDirectoryClient({
          ...oneidDirectoryConfig,
          fetchImpl,
          now,
        })
      : null);

  const tunnelBots = new TunnelDshBotsClient({
    dispatchInternalDshRequest,
    targetHandle: zpHandle,
    pollIntervalMs,
    replyTimeoutMs,
  });

  let ws = null;
  let stopped = false;
  let connected = false;
  let reconnectAttempt = 0;
  let reconnectTimer = null;
  let retryTimer = null;
  let retryTickActive = false;

  const stats = {
    connectedAt: null,
    receivedCount: 0,
    dedupDroppedCount: 0,
    repliedCount: 0,
    queuedOfflineCount: 0,
    flushedOfflineCount: 0,
    disambiguationPromptedCount: 0,
    blockedByAllowlistCount: 0,
    errorCount: 0,
  };

  /** @type {Map<string, Promise<void>>} */
  const channelQueues = new Map();
  /** @type {Map<string, Promise<void>>} */
  const deliveryQueueLocks = new Map();
  /** @type {Set<number>} */
  const inFlightInboundSeqs = new Set();

  function isDingTalkConfigured() {
    return Boolean(dingtalkApi.clientId && dingtalkApi.clientSecret);
  }

  function isChannelAllowed(msg) {
    if (allowedStaffSet.size > 0 && !allowedStaffSet.has(msg.hmStaffId)) return false;
    if (
      msg.conversationType === 'group' &&
      allowedConvSet.size > 0 &&
      !allowedConvSet.has(msg.conversationId)
    ) {
      return false;
    }
    return true;
  }

  function authenticateHubHost(req, res) {
    if (req.headers.origin !== undefined || req.headers['sec-fetch-site'] !== undefined) {
      sendJson(res, 403, { ok: false, code: 'FORBIDDEN', reason: 'forbidden' });
      return null;
    }
    const creds = parseAgentAuth(req.headers.authorization);
    const verified = creds ? hostStore.verify(creds.hostId, creds.secret) : null;
    if (!verified) {
      sendJson(res, 401, { ok: false, code: 'UNAUTHORIZED', reason: 'unauthorized' });
      return null;
    }
    // HARD SECURITY REDLINE: Fail CLOSED when DINGTALK_HUB_ALLOWED_HOSTS is empty or host is unlisted
    if (allowedHostSet.size === 0 || !allowedHostSet.has(verified.hostId)) {
      sendJson(res, 403, {
        ok: false,
        code: 'DINGTALK_HUB_HOST_FORBIDDEN',
        allowed: false,
        hostId: verified.hostId,
        reason: '当前主机未在 CIQTEK 钉钉协作白名单 DINGTALK_HUB_ALLOWED_HOSTS 中，禁止访问。',
      });
      return null;
    }
    return verified;
  }

  async function sendReplyToDingTalk(msg, title, markdown) {
    const webhookValid =
      Boolean(msg?.sessionWebhook) &&
      (!msg.sessionWebhookExpiredTime || now() < msg.sessionWebhookExpiredTime - 15_000);
    if (webhookValid && typeof dingtalkApi.replySessionWebhook === 'function') {
      try {
        await dingtalkApi.replySessionWebhook(msg.sessionWebhook, {
          title,
          markdown,
          atUserIds: msg.conversationType === 'group' && msg.hmStaffId ? [msg.hmStaffId] : [],
        });
        return;
      } catch (err) {
        logger?.warn?.(
          `[dingtalk-hub] sessionWebhook reply failed, falling back to OpenAPI: ${redactDingTalkSecrets(err?.message || String(err), dingtalkApi.getSecretsForRedaction?.() || [])}`,
        );
      }
    }
    if (msg?.conversationType === 'group') {
      await dingtalkApi.sendGroupMarkdown({
        openConversationId: msg.conversationId,
        title,
        markdown,
      });
    } else {
      await dingtalkApi.sendDirectMarkdown({
        userIds: [msg.hmStaffId],
        title,
        markdown,
      });
    }
  }

  function computeNextRetryAt(attemptsAfterError) {
    const exp = Math.min(Math.max(0, attemptsAfterError - 1), 6);
    const delay = Math.min(retryMaxDelayMs, Math.max(0, retryBaseDelayMs) * Math.pow(2, exp));
    return now() + delay;
  }

  /**
   * P1-R2-13: Persist control-plane prompt atomically FIRST, then attempt delivery.
   * On DingTalk failure, stays in `awaiting_prompt_ack` for bounded retry (NEVER marks inbound event `error`).
   */
  async function deliverControlPromptDurable({
    inboundSeq,
    msg,
    title = 'AI寻聘bot',
    markdown,
    promptKind = 'control_prompt',
    terminalEventStatus = 'processed',
    disambiguationSave = null,
    clearDisambiguation = null,
    successResult,
  }) {
    const enq = store.enqueueControlPromptAtomic({
      inboundSeq,
      msg,
      title,
      markdown,
      promptKind,
      terminalEventStatus,
      disambiguationSave,
      clearDisambiguation,
      maxAttempts: maxDeliveryAttempts,
      nowMs: now(),
    });
    const delivered = await attemptPromptDelivery(enq.promptId, { ignoreBackoff: true });
    if (delivered.delivered) {
      return successResult;
    }
    return {
      ...successResult,
      promptPendingAck: true,
      promptId: enq.promptId,
    };
  }

  async function attemptPromptDelivery(promptId, { ignoreBackoff = false } = {}) {
    if (stopped) return { delivered: false, status: 'stopped' };
    const claimToken = `pclaim-${randomUUID().slice(0, 8)}`;
    const prompt = store.tryClaimPrompt(promptId, claimToken, now(), {
      ignoreBackoff,
      leaseMs: claimLeaseMs,
    });
    if (!prompt) return { delivered: false, status: 'skipped' };

    try {
      await sendReplyToDingTalk(prompt.msg, prompt.title, prompt.markdown);
      store.markPromptCompleted(prompt.promptId, now());
      return { delivered: true, status: 'completed' };
    } catch (err) {
      stats.errorCount += 1;
      const res = store.recordPromptAttemptError(
        prompt.promptId,
        err?.message || String(err),
        {
          nextRetryAt: computeNextRetryAt(prompt.attempts + 1),
          maxAttempts: maxDeliveryAttempts,
        },
      );
      return { delivered: false, status: res.status };
    } finally {
      store.releasePromptClaim(prompt.promptId, claimToken);
    }
  }

  async function drainPendingPrompts({ ignoreBackoff = false } = {}) {
    if (stopped) return { delivered: 0 };
    const prompts = store.listPendingPrompts();
    let delivered = 0;
    for (const p of prompts) {
      const res = await attemptPromptDelivery(p.promptId, { ignoreBackoff });
      if (res.delivered) delivered += 1;
    }
    return { delivered };
  }

  function resolveScopedTopicFor(
    hostId,
    channelKey,
    scene,
    jobTitle,
    explicitTopicRootId = '',
    speakerSession = null,
  ) {
    if (explicitTopicRootId) return explicitTopicRootId;
    const scoped = store.getScopedTopic(hostId, channelKey, scene, jobTitle);
    if (scoped?.topicRootId) return scoped.topicRootId;
    const sess = speakerSession || store.getSession(channelKey);
    if (
      sess &&
      sess.hostId === hostId &&
      sess.scene === scene &&
      String(sess.jobTitle || '') === String(jobTitle || '') &&
      sess.topicRootId
    ) {
      return sess.topicRootId;
    }
    return '';
  }

  function getRoutingSessionForSpeaker(msg, senderKey) {
    const speaker = store.getSpeakerSession(msg.channelKey, senderKey);
    if (speaker) return speaker;
    // In DM, fall back to legacy channel-level session (migrated DBs); in groups, NEVER cross-read another speaker! (P1-R2-08)
    if (msg.conversationType === 'dm') {
      return store.getSession(msg.channelKey);
    }
    return null;
  }

  /**
   * Process a claimed head item of a `(hostId, channelKey)` FIFO queue through the durable
   * 5-stage state machine: `pending` -> `posting_unknown` -> `awaiting_reply` -> `awaiting_dingtalk_ack` -> `completed`.
   */
  async function processClaimedDeliveryHead(item, { isLiveAttempt = false } = {}) {
    if (stopped) return { ok: false, status: 'stopped', advance: false };
    const hostId = item.hostId;
    const msg = item.msg || {};
    const thinkingEmotion = '🤔思考中';
    const doneEmotion = '安排上👌';
    let emotionAttached = false;
    let activeCardTrackId = '';
    let cardEnteredInputing = false;
    let lastCardStreamAt = 0;

    // Stages needing host tunnel connectivity
    if (
      item.status === 'pending' ||
      item.status === 'posting_unknown' ||
      item.status === 'awaiting_reply'
    ) {
      const hostRec = hostStore.get(hostId);
      const online = Boolean(hostRec && !hostRec.disabled && isHostOnline(hostId));
      const capable = online && Boolean(checkHostSupportsInternalDsh(hostId));

      if (!online || !capable) {
        // P1-R2-03: Environment waits NEVER consume actual delivery attempt budget!
        const errCode = !online ? 'HOST_OFFLINE' : 'AGENT_CAPABILITY_UNSUPPORTED';
        const waitInfo = store.recordDeliveryWait(item.deliveryId, errCode, {
          nextRetryAt: now() + Math.min(retryMaxDelayMs, Math.max(retryBaseDelayMs, 1000)),
          nowMs: now(),
          offlineMaxAgeMs,
        });
        if (!item.offlineNotified && item.status === 'pending' && waitInfo.status !== 'expired_offline') {
          store.markDeliveryOfflineNotified(item.deliveryId);
          stats.queuedOfflineCount += 1;
          const notice = !online
            ? '已收到您的回复，招聘负责人电脑当前暂不在线，上线后将第一时间自动同步给对方处理。'
            : '已收到您的回复，招聘负责人电脑端连接组件待升级，就绪后将自动同步给对方处理。';
          await sendReplyToDingTalk(msg, 'AI寻聘bot', notice).catch(() => undefined);
        }
        return {
          ok: true,
          status:
            waitInfo.status === 'expired_offline'
              ? 'expired_offline'
              : !online
                ? 'queued_offline'
                : 'queued_agent_upgrade',
          hostId,
          deliveryId: item.deliveryId,
          advance: waitInfo.status === 'expired_offline',
        };
      }
    }

    const useLiveUx = isLiveAttempt && !item.offlineNotified && item.status === 'pending';

    if (useLiveUx && typeof dingtalkApi.replyEmotion === 'function' && msg.msgId && msg.conversationId) {
      try {
        await dingtalkApi.replyEmotion({
          openMsgId: msg.msgId,
          openConversationId: msg.conversationId,
          emotionName: thinkingEmotion,
        });
        emotionAttached = true;
      } catch {}
    }

    if (
      useLiveUx &&
      normalizedCardTemplateId &&
      typeof dingtalkApi.createAndDeliverAiCard === 'function'
    ) {
      try {
        const cardRes = await dingtalkApi.createAndDeliverAiCard({
          conversationType: msg.conversationType,
          staffId: msg.hmStaffId,
          openConversationId: msg.conversationId,
          initialText: '',
          cardTemplateId: normalizedCardTemplateId,
          cardKey: normalizedCardKey,
        });
        activeCardTrackId = cardRes.outTrackId;
      } catch {}
    }

    const cleanupLiveFailureUx = async (showCardError = false) => {
      if (emotionAttached && typeof dingtalkApi.recallEmotion === 'function') {
        await dingtalkApi
          .recallEmotion({
            openMsgId: msg.msgId,
            openConversationId: msg.conversationId,
            emotionName: thinkingEmotion,
          })
          .catch(() => undefined);
        emotionAttached = false;
      }
      if (showCardError && activeCardTrackId) {
        const errText = '处理超时或暂时中断，系统将自动重试同步。';
        await dingtalkApi
          .streamAiCard?.({
            outTrackId: activeCardTrackId,
            content: errText,
            cardKey: normalizedCardKey,
            isFinalize: true,
            isError: true,
          })
          .catch(() => undefined);
        await dingtalkApi
          .finalizeAiCard?.({
            outTrackId: activeCardTrackId,
            content: errText,
            cardKey: normalizedCardKey,
            failed: true,
          })
          .catch(() => undefined);
        activeCardTrackId = '';
      }
    };

    const onProgress = async ({ text }) => {
      if (!activeCardTrackId || typeof dingtalkApi.streamAiCard !== 'function') return;
      const cur = now();
      if (cur - lastCardStreamAt < 450) return;
      lastCardStreamAt = cur;
      if (!cardEnteredInputing && typeof dingtalkApi.markAiCardInputing === 'function') {
        cardEnteredInputing = true;
        await dingtalkApi
          .markAiCardInputing({
            outTrackId: activeCardTrackId,
            cardKey: normalizedCardKey,
            initialText: '',
          })
          .catch(() => undefined);
      }
      await dingtalkApi
        .streamAiCard({
          outTrackId: activeCardTrackId,
          content: text,
          cardKey: normalizedCardKey,
          isFinalize: false,
          isError: false,
        })
        .catch(() => undefined);
    };

    // Stages `posting_unknown` -> `pending` -> `awaiting_reply`
    let current = item;
    if (
      current.status === 'pending' ||
      current.status === 'posting_unknown' ||
      current.status === 'awaiting_reply'
    ) {
      let resolvedBotId = current.botId || '';
      let postedOnMainTimeline = false;
      let postedSentMsgId = current.sentMsgId || '';
      let postedSentThread = current.sentThread || '';

      try {
        resolvedBotId = resolvedBotId || (await tunnelBots.resolveTargetBotId(hostId));
        const senderKey = String(msg.hmStaffId || 'unknown').trim() || 'unknown';
        const speakerSess = getRoutingSessionForSpeaker(
          { channelKey: current.channelKey, conversationType: msg.conversationType || 'dm' },
          senderKey,
        );
        const effectiveTopicRoot =
          current.status === 'awaiting_reply' || current.status === 'posting_unknown'
            ? current.topicRootId
            : resolveScopedTopicFor(
                hostId,
                current.channelKey,
                current.scene,
                current.jobTitle,
                current.topicRootId,
                speakerSess,
              );
        const needsMainLock =
          current.status === 'pending' ? !effectiveTopicRoot : !current.usingExistingTopic;

        const executeBotPhase = async () => {
          // P1-R2-04: Reconcile `posting_unknown` by checking `/__dsh_bots/messages` BEFORE ever re-POSTing!
          if (current.status === 'posting_unknown') {
            const found = await tunnelBots.findPostedDeliveryMessage({
              hostId,
              botId: resolvedBotId,
              topicRootId: current.topicRootId,
              usingExistingTopic: current.usingExistingTopic,
              deliveryId: current.deliveryId,
            });
            if (found && found.id) {
              const recoveredRoot = current.usingExistingTopic
                ? current.topicRootId || String(found.id)
                : String(found.id);
              store.markDeliverySentToBot(current.deliveryId, {
                botId: resolvedBotId,
                sentMsgId: String(found.id),
                sentThread: String(found.thread || ''),
                topicRootId: recoveredRoot,
                usingExistingTopic: current.usingExistingTopic,
              });
              current = store.getDelivery(current.deliveryId);
            } else {
              // Confirmed NOT persisted in DSH -> safe to transition back to `pending`
              store.revertDeliveryToPending(current.deliveryId);
              current = store.getDelivery(current.deliveryId);
            }
          }

          // P0-R2-01: Check persistent main-timeline unresolved-turn barrier BEFORE posting or attributing Turn 1!
          let requireExplicitReplyTo = Boolean(current.requireExplicitReplyTo);
          if (needsMainLock) {
            const barrier = store.getMainTimelineBarrier(hostId, resolvedBotId);
            if (barrier && barrier.blockingDeliveryId !== current.deliveryId) {
              const probe = await tunnelBots.probeMainTimelineBarrier({
                hostId,
                botId: resolvedBotId,
                blockingSentMsgId: barrier.blockingSentMsgId,
                blockingThread: barrier.blockingThread,
              });
              if (probe.settled) {
                store.clearMainTimelineBarrier(hostId, resolvedBotId, barrier.blockingSentMsgId);
              } else if (probe.running && current.status === 'pending') {
                const waitErr = new Error(
                  `TIMELINE_BARRIER_ACTIVE: host=${hostId} 上一主时间线超时轮次仍在执行，暂缓发送以防串投`,
                );
                waitErr.code = 'TIMELINE_BARRIER_ACTIVE';
                throw waitErr;
              } else {
                // Previous timed-out turn has NOT yet produced its late reply:
                // NEVER attribute any unlinked (`!replyTo`) reply on this shared main timeline!
                requireExplicitReplyTo = true;
              }
            }
          }

          if (current.status === 'pending') {
            // Mark `posting_unknown` BEFORE sending POST so mid-POST tunnel drop reconciles cleanly (P1-R2-04)
            store.markDeliveryPostingUnknown(current.deliveryId, {
              botId: resolvedBotId,
              topicRootId: effectiveTopicRoot,
              usingExistingTopic: Boolean(effectiveTopicRoot),
            });
            current = store.getDelivery(current.deliveryId);

            let posted;
            try {
              posted = await tunnelBots.postMessage({
                hostId,
                text: current.envelopeText,
                topicRootId: effectiveTopicRoot,
                botId: resolvedBotId,
              });
            } catch (postErr) {
              // Only revert `posting_unknown` -> `pending` when DSH explicitly rejected before persisting!
              const definitePrePersistReject =
                postErr?.status === 503 ||
                (Number(postErr?.status) >= 400 && Number(postErr?.status) < 500);
              if (definitePrePersistReject) {
                store.revertDeliveryToPending(current.deliveryId);
                current = store.getDelivery(current.deliveryId);
              }
              throw postErr;
            }
            store.markDeliverySentToBot(current.deliveryId, {
              ...posted,
              requireExplicitReplyTo,
            });
            current = store.getDelivery(current.deliveryId);
          }

          postedOnMainTimeline = !current.usingExistingTopic;
          postedSentMsgId = current.sentMsgId;
          postedSentThread = current.sentThread;

          const botRes = await tunnelBots.waitForReply({
            hostId,
            botId: current.botId || resolvedBotId,
            sentMsgId: current.sentMsgId,
            sentThread: current.sentThread,
            topicRootId: current.topicRootId,
            usingExistingTopic: current.usingExistingTopic,
            requireExplicitReplyTo,
            onProgress,
          });
          return botRes;
        };

        const botRes = needsMainLock
          ? await tunnelBots.withMainTimelineLock(hostId, resolvedBotId, executeBotPhase)
          : await executeBotPhase();

        // If this Turn 1 had a barrier of its own (e.g. retried after timeout and now got its reply), clear it!
        if (postedOnMainTimeline && postedSentMsgId) {
          store.clearMainTimelineBarrier(hostId, resolvedBotId, postedSentMsgId);
        }

        // Checkpoint reply immediately before DingTalk delivery (P1-07)
        store.markDeliveryAwaitingDingTalkAck(current.deliveryId, {
          replyMsgId: botRes.replyMessageId,
          replyText: botRes.replyText,
        });
        store.upsertScopedTopic(
          {
            hostId,
            channelKey: current.channelKey,
            scene: current.scene,
            jobTitle: current.jobTitle,
            topicRootId: botRes.topicRootId,
            zpBotId: botRes.botId,
          },
          now(),
        );
        // Monotonic speaker & DM session update (P1-08, P1-R2-08, P1-R2-11)
        store.upsertSpeakerSession(
          {
            channelKey: current.channelKey,
            senderStaffId: msg.hmStaffId || 'unknown',
            conversationType: msg.conversationType || 'dm',
            conversationId: msg.conversationId || '',
            hmStaffId: msg.hmStaffId || '',
            hmName: msg.hmName || '',
            zpBotId: botRes.botId,
            topicRootId: botRes.topicRootId,
            jobTitle: current.jobTitle,
            scene: current.scene,
            hostId,
            activeAskId: current.askId || '',
            inboundSeq: current.inboundSeq,
          },
          now(),
        );
        if (current.askId) {
          store.markAskReplied(current.askId, now());
        }
        current = store.getDelivery(current.deliveryId);
      } catch (err) {
        const isUnattributable = err?.code === 'DSH_BOT_REPLY_UNATTRIBUTABLE';
        const isTimeout = err?.code === 'DSH_BOT_REPLY_TIMEOUT';
        const isTimelineBarrierWait = err?.code === 'TIMELINE_BARRIER_ACTIVE';
        const isEnvironmentWait =
          isTimelineBarrierWait ||
          err?.code === 'HOST_OFFLINE' ||
          err?.code === 'AGENT_CAPABILITY_UNSUPPORTED' ||
          err?.status === 503;

        // P0-R2-01: Record persistent unresolved-turn barrier whenever a main-timeline Turn 1 times out
        // (preserve existing earlier barrier if already active so its blocking delivery isn't masked!)
        if (isTimeout && postedOnMainTimeline && resolvedBotId && postedSentMsgId) {
          const existingBarrier = store.getMainTimelineBarrier(hostId, resolvedBotId);
          if (!existingBarrier) {
            store.setMainTimelineBarrier(
              {
                hostId,
                botId: resolvedBotId,
                blockingSentMsgId: postedSentMsgId,
                blockingDeliveryId: current.deliveryId,
                blockingThread: postedSentThread,
              },
              now(),
            );
          }
        }

        await cleanupLiveFailureUx(!isEnvironmentWait);

        if (isEnvironmentWait) {
          // P1-R2-03: Environment waits (503 / HOST_OFFLINE / barrier) NEVER consume attempt budget!
          const waitInfo = store.recordDeliveryWait(
            current.deliveryId,
            err?.code || err?.message || 'HOST_OFFLINE',
            {
              nextRetryAt: now() + Math.min(retryMaxDelayMs, Math.max(retryBaseDelayMs, 1000)),
              nowMs: now(),
              offlineMaxAgeMs,
            },
          );
          if (
            !current.offlineNotified &&
            !isTimelineBarrierWait &&
            current.status === 'pending' &&
            waitInfo.status !== 'expired_offline'
          ) {
            store.markDeliveryOfflineNotified(current.deliveryId);
            stats.queuedOfflineCount += 1;
            await sendReplyToDingTalk(
              msg,
              'AI寻聘bot',
              '已收到您的回复，招聘负责人电脑当前暂不在线或 DSH 尚未启动，就绪后将第一时间自动同步给对方处理。',
            ).catch(() => undefined);
          }
          return {
            ok: true,
            status:
              waitInfo.status === 'expired_offline'
                ? 'expired_offline'
                : isTimelineBarrierWait
                  ? 'queued_timeline_barrier'
                  : 'queued_offline',
            hostId,
            deliveryId: current.deliveryId,
            advance: waitInfo.status === 'expired_offline',
          };
        }

        const attemptInfo = store.recordDeliveryAttemptError(
          current.deliveryId,
          err?.message || String(err),
          {
            nextRetryAt: isUnattributable
              ? now() + retryMaxDelayMs
              : computeNextRetryAt(current.attempts + 1),
            maxAttempts: isUnattributable ? 1 : maxDeliveryAttempts,
          },
        );
        if (isUnattributable) {
          stats.errorCount += 1;
          return {
            ok: false,
            status: 'unattributable_blocked',
            code: 'DSH_BOT_REPLY_UNATTRIBUTABLE',
            hostId,
            deliveryId: current.deliveryId,
            advance: true,
          };
        }
        return {
          ok: false,
          status: attemptInfo.status === 'failed_permanent' ? 'failed_permanent' : 'queued_retry',
          code: err?.code,
          error: err?.message || String(err),
          hostId,
          deliveryId: current.deliveryId,
          advance: attemptInfo.status === 'failed_permanent',
        };
      }
    }

    // Stage 3: `awaiting_dingtalk_ack` -> MUST confirm DingTalk delivery (HTTP 2xx + errcode===0) BEFORE completed!
    if (current.status === 'awaiting_dingtalk_ack') {
      const replyText = current.replyText;
      try {
        let deliveredViaCard = false;
        if (activeCardTrackId && typeof dingtalkApi.streamAiCard === 'function') {
          try {
            if (!cardEnteredInputing && typeof dingtalkApi.markAiCardInputing === 'function') {
              cardEnteredInputing = true;
              await dingtalkApi.markAiCardInputing({
                outTrackId: activeCardTrackId,
                cardKey: normalizedCardKey,
                initialText: '',
              });
            }
            await dingtalkApi.streamAiCard({
              outTrackId: activeCardTrackId,
              content: replyText,
              cardKey: normalizedCardKey,
              isFinalize: true,
              isError: false,
            });
            await dingtalkApi.finalizeAiCard?.({
              outTrackId: activeCardTrackId,
              content: replyText,
              cardKey: normalizedCardKey,
              failed: false,
            });
            deliveredViaCard = true;
          } catch {}
        }
        if (!deliveredViaCard && replyText) {
          await sendReplyToDingTalk(msg, 'AI寻聘bot', replyText);
        }
      } catch (err) {
        stats.errorCount += 1;
        await cleanupLiveFailureUx(false);
        const attemptInfo = store.recordDeliveryAttemptError(
          current.deliveryId,
          `DINGTALK_REPLY_FAILED: ${err?.message || String(err)}`,
          {
            nextRetryAt: computeNextRetryAt(current.attempts + 1),
            maxAttempts: maxDeliveryAttempts,
          },
        );
        return {
          ok: false,
          status:
            attemptInfo.status === 'failed_permanent'
              ? 'failed_permanent'
              : 'awaiting_dingtalk_ack',
          error: err?.message || String(err),
          hostId,
          deliveryId: current.deliveryId,
          advance: attemptInfo.status === 'failed_permanent',
        };
      }

      store.markDeliveryCompleted(current.deliveryId, now());
      if (emotionAttached) {
        await dingtalkApi
          .recallEmotion?.({
            openMsgId: msg.msgId,
            openConversationId: msg.conversationId,
            emotionName: thinkingEmotion,
          })
          .catch(() => undefined);
        await dingtalkApi
          .replyEmotion?.({
            openMsgId: msg.msgId,
            openConversationId: msg.conversationId,
            emotionName: doneEmotion,
          })
          .catch(() => undefined);
      }
      stats.repliedCount += 1;
      if (!isLiveAttempt || current.offlineNotified) {
        stats.flushedOfflineCount += 1;
      }
      return {
        ok: true,
        status: 'delivered',
        hostId,
        scene: current.scene,
        topicRootId: current.topicRootId,
        replyMessageId: current.replyMsgId,
        deliveryId: current.deliveryId,
        advance: true,
      };
    }

    return { ok: true, status: current.status, advance: true };
  }

  /**
   * Drain a `(hostId, channelKey)` queue in strict FIFO order with atomic DB head-claim leasing (P1-08 & P1-R2-02).
   */
  async function drainHostChannelQueue(
    rawHostId,
    channelKey,
    { liveDeliveryId = '', ignoreBackoff = false } = {},
  ) {
    const hostId = String(rawHostId || '').trim().toLowerCase();
    const qKey = `${hostId}::${channelKey}`;
    const prev = deliveryQueueLocks.get(qKey) ?? Promise.resolve();
    let liveOutcome = null;
    let flushedCount = 0;

    const run = prev
      .catch(() => undefined)
      .then(async () => {
        while (!stopped) {
          const claimToken = `dclaim-${randomUUID().slice(0, 8)}`;
          const headPeek = store.getHeadActiveDelivery(hostId, channelKey);
          const isLiveHead = Boolean(liveDeliveryId && headPeek?.deliveryId === liveDeliveryId);
          const claimed = store.tryClaimHeadDelivery(hostId, channelKey, claimToken, now(), {
            ignoreBackoff: ignoreBackoff || isLiveHead,
            leaseMs: claimLeaseMs,
          });
          if (claimed.state !== 'claimed' || !claimed.delivery) {
            break;
          }

          const head = claimed.delivery;
          const isLive = Boolean(liveDeliveryId && head.deliveryId === liveDeliveryId);
          let outcome;
          try {
            outcome = await processClaimedDeliveryHead(head, { isLiveAttempt: isLive });
          } finally {
            store.releaseDeliveryClaim(head.deliveryId, claimToken);
          }

          if (isLive) {
            liveOutcome = outcome;
          }
          if (outcome.status === 'delivered') {
            flushedCount += 1;
          }
          if (!outcome.advance) {
            break;
          }
        }
      })
      .finally(() => {
        if (deliveryQueueLocks.get(qKey) === run) {
          deliveryQueueLocks.delete(qKey);
        }
      });
    deliveryQueueLocks.set(qKey, run);
    await run;

    if (liveDeliveryId && !liveOutcome) {
      return {
        ok: true,
        status: 'queued_behind_head',
        hostId,
        deliveryId: liveDeliveryId,
        flushed: flushedCount,
      };
    }
    return liveOutcome
      ? { ...liveOutcome, flushed: flushedCount }
      : { ok: true, flushed: flushedCount };
  }

  function formatDisambiguationPrompt(options, prefix = '') {
    const header =
      prefix ||
      '您当前有多个招聘协作待回复，为避免同步给错误的招聘负责人或岗位，请直接回复对应序号（如 `1`）：';
    const lines = [
      header,
      ...options.map(
        (o) => `${o.index}. ${o.jobTitle}（${o.hrLabel}）｜${getDingTalkSceneLabel(o.scene)}`,
      ),
    ];
    return lines.join('\n');
  }

  async function processIncomingMessage(msg, existingInboundSeq = 0) {
    if (!msg || !msg.text) return { ok: true, skipped: 'empty_text' };

    let inboundSeq = Number(existingInboundSeq || 0);
    let askHorizonSentSeq = null;
    if (!inboundSeq) {
      const recorded = store.recordInboundEvent(msg, now());
      if (recorded.duplicate) {
        stats.dedupDroppedCount += 1;
        return { ok: true, skipped: 'duplicate' };
      }
      inboundSeq = recorded.inboundSeq;
      askHorizonSentSeq = recorded.askHorizonSentSeq;
    } else {
      const ev = store.getInboundEvent(inboundSeq);
      if (!ev || ev.status !== 'received') {
        return { ok: true, skipped: 'already_processed' };
      }
      askHorizonSentSeq = ev.askHorizonSentSeq;
    }

    if (inFlightInboundSeqs.has(inboundSeq)) {
      return { ok: true, skipped: 'in_flight' };
    }
    inFlightInboundSeqs.add(inboundSeq);
    stats.receivedCount += 1;

    try {
      if (!isChannelAllowed(msg)) {
        stats.blockedByAllowlistCount += 1;
        return await deliverControlPromptDurable({
          inboundSeq,
          msg,
          markdown: '当前仅对已授权的招聘试点部门开放，请联系 HR 开启权限。',
          promptKind: 'allowlist_blocked',
          terminalEventStatus: 'blocked_allowlist',
          successResult: { ok: false, blocked: 'allowlist' },
        });
      }

      const senderKey = String(msg.hmStaffId || 'unknown').trim() || 'unknown';
      const existingSession = getRoutingSessionForSpeaker(msg, senderKey);
      const trimmedText = msg.text.trim();
      let targetHostId = '';
      let effectiveScene = DEFAULT_DINGTALK_SCENE;
      let effectiveTopicRoot = '';
      let selectedAsk = null;
      let effectiveUserText = msg.text;
      let effectiveMsg = msg;
      let confirmedSentSeq = Number(existingSession?.confirmedSentSeq || 0);
      let confirmedNow = false;
      let clearDisambiguationFor = null;

      // 1. Explicit ask-<hex> / #<hex> codes (P1-03 + P1-R2-09: merge buffered disambiguation & clear atomically on enqueue!)
      const explicitCodes = extractExplicitAskCodes(msg.text);
      if (explicitCodes.length >= 1) {
        if (explicitCodes.length > 1) {
          return await deliverControlPromptDurable({
            inboundSeq,
            msg,
            markdown: `检测到消息中同时包含多个追踪编号（${explicitCodes.join('、')}），为避免同步给错误的对象，请每次仅回复一个编号或分条发送。`,
            promptKind: 'explicit_code_ambiguous',
            terminalEventStatus: 'explicit_code_ambiguous',
            successResult: { ok: true, status: 'explicit_code_ambiguous', codes: explicitCodes },
          });
        }

        const code = explicitCodes[0];
        const matchedAsks = store.findAsksByCodeForChannel(msg.channelKey, code);
        if (matchedAsks.length === 0) {
          return await deliverControlPromptDurable({
            inboundSeq,
            msg,
            markdown: `未在当前会话中找到待回复的追踪编号（${code}），已暂停投递以免同步错对象；请核对编号后重试。`,
            promptKind: 'explicit_code_not_found',
            terminalEventStatus: 'explicit_code_not_found',
            successResult: { ok: true, status: 'explicit_code_not_found', code },
          });
        }
        if (matchedAsks.length > 1) {
          return await deliverControlPromptDurable({
            inboundSeq,
            msg,
            markdown: `追踪编号 ${code} 匹配到多条记录，请使用完整编号后重试。`,
            promptKind: 'explicit_code_ambiguous',
            terminalEventStatus: 'explicit_code_ambiguous',
            successResult: { ok: true, status: 'explicit_code_ambiguous', codes: [code] },
          });
        }

        const matchedAsk = matchedAsks[0];
        if (matchedAsk.status !== 'open') {
          return await deliverControlPromptDurable({
            inboundSeq,
            msg,
            markdown: `追踪编号 ${matchedAsk.askId} 已完成回复或已关闭，已暂停投递；如需补充请直接发送正文（无需附带旧编号）或联系对应 HR 重新发起。`,
            promptKind: 'explicit_code_closed',
            terminalEventStatus: 'explicit_code_closed',
            successResult: { ok: true, status: 'explicit_code_closed', askId: matchedAsk.askId },
          });
        }
        if (!matchedAsk.hostId) {
          return await deliverControlPromptDurable({
            inboundSeq,
            msg,
            markdown: `历史追踪编号 ${matchedAsk.askId} 尚未绑定归属招聘负责人，已暂停自动转交，请联系管理员完成历史数据迁移或由 HR 重新发起。`,
            promptKind: 'legacy_host_unbound',
            terminalEventStatus: 'legacy_host_unbound',
            successResult: { ok: true, status: 'legacy_host_unbound', askId: matchedAsk.askId },
          });
        }
        if (!allowedHostSet.has(matchedAsk.hostId)) {
          return await deliverControlPromptDurable({
            inboundSeq,
            msg,
            markdown: `追踪编号 ${matchedAsk.askId} 对应的接收主机当前不可用，请联系对应 HR。`,
            promptKind: 'explicit_code_forbidden_host',
            terminalEventStatus: 'explicit_code_forbidden_host',
            successResult: { ok: true, status: 'explicit_code_forbidden_host', askId: matchedAsk.askId },
          });
        }

        // P1-R2-09: If sender has buffered disambiguation messages, merge them with this explicit-code message
        // and defer clearing disambiguation into the atomic delivery enqueue transaction!
        const activeDisambig = store.getDisambiguationState(msg.channelKey, senderKey, now());
        if (activeDisambig.state === 'active' && activeDisambig.record) {
          const pending = activeDisambig.record;
          const bufferedTexts = pending.messages
            .map((entry) => String(entry?.text || '').trim())
            .filter(Boolean);
          bufferedTexts.push(trimmedText);
          effectiveUserText = bufferedTexts.join('\n').trim();
          effectiveMsg = {
            ...msg,
            hmStaffId: pending.senderStaffId || msg.hmStaffId,
            hmName: pending.senderName || msg.hmName,
          };
          confirmedSentSeq = Math.max(
            confirmedSentSeq,
            Number(pending.displayedMaxSentSeq || 0),
            Number(matchedAsk.sentSeq || 0),
          );
          clearDisambiguationFor = { channelKey: msg.channelKey, senderStaffId: senderKey };
        } else {
          confirmedSentSeq = Math.max(confirmedSentSeq, Number(matchedAsk.sentSeq || 0));
        }

        selectedAsk = matchedAsk;
        targetHostId = matchedAsk.hostId;
        effectiveScene = matchedAsk.scene;
        confirmedNow = true;
      }

      // 2. Per-sender pending disambiguation choice / supplemental buffering / expiry guard (P1-05, P1-R2-07, P1-R2-08)
      if (!targetHostId) {
        const disambigState = store.getDisambiguationState(msg.channelKey, senderKey, now());
        if (disambigState.state === 'active' && disambigState.record) {
          const pending = disambigState.record;
          const m = DISAMBIGUATION_CHOICE_RE.exec(trimmedText);
          const idx = m ? Number(m[1]) : NaN;
          if (Number.isInteger(idx) && idx >= 1 && idx <= pending.options.length) {
            const chosen = pending.options[idx - 1];
            // P1-R2-08: Re-verify from SQLite that the selected ask is STILL `status === 'open'`!
            const freshAsk = chosen?.askId ? store.getAskById(chosen.askId) : null;
            if (!freshAsk || freshAsk.status !== 'open') {
              return await deliverControlPromptDurable({
                inboundSeq,
                msg,
                markdown: `您选择的事项（${chosen?.jobTitle || chosen?.askId || '该项'}）已完成回复或已关闭，已暂停投递以免重复；如需继续请重新说明您的回复内容。`,
                promptKind: 'disambiguation_option_closed',
                terminalEventStatus: 'disambiguation_option_closed',
                clearDisambiguation: { channelKey: msg.channelKey, senderStaffId: senderKey },
                successResult: {
                  ok: true,
                  status: 'disambiguation_option_closed',
                  askId: chosen?.askId || '',
                },
              });
            }
            if (freshAsk.hostId && allowedHostSet.has(freshAsk.hostId)) {
              targetHostId = freshAsk.hostId;
              effectiveScene = freshAsk.scene;
              selectedAsk = freshAsk;
              const bufferedTexts = pending.messages
                .map((entry) => String(entry?.text || '').trim())
                .filter(Boolean);
              const trailingNote = String(m[2] || '').trim();
              if (trailingNote) bufferedTexts.push(`（补充说明：${trailingNote}）`);
              effectiveUserText = bufferedTexts.join('\n').trim() || msg.text;
              effectiveMsg = {
                ...msg,
                hmStaffId: pending.senderStaffId || msg.hmStaffId,
                hmName: pending.senderName || msg.hmName,
              };
              // P1-R2-07: ONLY mark options ACTUALLY DISPLAYED to the user as confirmed (NEVER swallow unseen ask C!)
              confirmedSentSeq = Math.max(
                confirmedSentSeq,
                Number(pending.displayedMaxSentSeq || 0),
                Number(freshAsk.sentSeq || 0),
              );
              confirmedNow = true;
              clearDisambiguationFor = { channelKey: msg.channelKey, senderStaffId: senderKey };
            }
          } else {
            // Same sender sent supplemental content while waiting for choice -> append & persist prompt durably!
            const updatedMessages = [
              ...pending.messages,
              { text: msg.text, msgId: msg.msgId, receivedAt: now() },
            ];
            return await deliverControlPromptDurable({
              inboundSeq,
              msg,
              markdown: formatDisambiguationPrompt(
                pending.options,
                '已为您暂存补充内容，请回复对应序号（如 `1`）将上述内容一并同步给对应负责人：',
              ),
              promptKind: 'disambiguation_buffered',
              terminalEventStatus: 'disambiguation_buffered',
              disambiguationSave: {
                channelKey: msg.channelKey,
                senderStaffId: senderKey,
                senderName: pending.senderName || msg.hmName,
                messages: updatedMessages,
                options: pending.options,
                ttlMs: disambiguationTtlMs,
                displayedMaxSentSeq: pending.displayedMaxSentSeq,
              },
              successResult: {
                ok: true,
                status: 'disambiguation_buffered',
                messageCount: updatedMessages.length,
                optionCount: pending.options.length,
              },
            });
          }
        } else if (BARE_CHOICE_REPLY_RE.test(trimmedText)) {
          if (disambigState.state === 'expired') {
            return await deliverControlPromptDurable({
              inboundSeq,
              msg,
              markdown: '上次选择已超时，请重新说明您的回复内容。',
              promptKind: 'disambiguation_expired',
              terminalEventStatus: 'disambiguation_expired',
              successResult: { ok: true, status: 'disambiguation_expired' },
            });
          }
          if (
            msg.conversationType === 'group' &&
            store.hasOtherSenderDisambiguation(msg.channelKey, senderKey, now())
          ) {
            return await deliverControlPromptDurable({
              inboundSeq,
              msg,
              markdown: '当前待确认的序号选择属于其他发言人，请等待原发言人确认，或直接发送您的完整回复内容。',
              promptKind: 'disambiguation_other_sender',
              terminalEventStatus: 'disambiguation_other_sender',
              successResult: { ok: true, status: 'disambiguation_other_sender' },
            });
          }
        }
      }

      // 3. New open asks strictly inside `(confirmedSentSeq, askHorizonSentSeq]` (P1-04, P1-R2-06, P1-R2-07, P1-10)
      if (!targetHostId) {
        const newOpenAsks = store.listOpenAsksByChannel(
          msg.channelKey,
          confirmedSentSeq,
          askHorizonSentSeq,
        );

        const legacyUnownedAsk = newOpenAsks.find((a) => !a.hostId);
        if (legacyUnownedAsk) {
          return await deliverControlPromptDurable({
            inboundSeq,
            msg,
            markdown:
              '存在未绑定归属招聘负责人的历史待回复记录，已暂停自动转交，请联系管理员完成迁移或由 HR 重新发起。',
            promptKind: 'legacy_host_unbound',
            terminalEventStatus: 'legacy_host_unbound',
            successResult: { ok: true, status: 'legacy_host_unbound', askId: legacyUnownedAsk.askId },
          });
        }

        const allowedNewAsks = newOpenAsks.filter((a) => allowedHostSet.has(a.hostId));
        const latestByScope = new Map();
        for (const ask of allowedNewAsks) {
          const scopeKey = `${ask.hostId}::${ask.scene}::${ask.jobTitle}`;
          if (!latestByScope.has(scopeKey)) {
            latestByScope.set(scopeKey, ask);
          }
        }

        if (latestByScope.size === 1) {
          const onlyAsk = [...latestByScope.values()][0];
          selectedAsk = onlyAsk;
          targetHostId = onlyAsk.hostId;
          effectiveScene = onlyAsk.scene;
          confirmedSentSeq = Math.max(confirmedSentSeq, Number(onlyAsk.sentSeq || 0));
          confirmedNow = true;
        } else if (latestByScope.size >= 2) {
          const optionList = [...latestByScope.values()];
          const displayedMaxSentSeq = Math.max(...optionList.map((a) => Number(a.sentSeq || 0)));
          const options = optionList.map((ask, i) => ({
            index: i + 1,
            hostId: ask.hostId,
            hrLabel: ask.hrLabel || ask.hostId,
            askId: ask.askId,
            jobTitle: ask.jobTitle,
            scene: ask.scene,
            topicRootId: ask.topicRootId,
            questions: ask.questions,
            sentSeq: ask.sentSeq,
          }));
          stats.disambiguationPromptedCount += 1;
          return await deliverControlPromptDurable({
            inboundSeq,
            msg,
            markdown: formatDisambiguationPrompt(options),
            promptKind: 'disambiguation_prompted',
            terminalEventStatus: 'disambiguation_prompted',
            disambiguationSave: {
              channelKey: msg.channelKey,
              senderStaffId: senderKey,
              senderName: msg.hmName,
              messages: [{ text: msg.text, msgId: msg.msgId, receivedAt: now() }],
              options,
              ttlMs: disambiguationTtlMs,
              displayedMaxSentSeq,
            },
            successResult: {
              ok: true,
              status: 'disambiguation_prompted',
              optionCount: options.length,
            },
          });
        }
      }

      // 4. Existing sticky confirmed speaker session (P1-04, P1-R2-08, P1-10)
      if (!targetHostId && existingSession) {
        if (!existingSession.hostId) {
          return await deliverControlPromptDurable({
            inboundSeq,
            msg,
            markdown:
              '历史会话尚未绑定归属招聘负责人，已暂停自动转交，请联系管理员完成迁移或由 HR 重新发起。',
            promptKind: 'legacy_host_unbound',
            terminalEventStatus: 'legacy_host_unbound',
            successResult: { ok: true, status: 'legacy_host_unbound' },
          });
        }
        if (allowedHostSet.has(existingSession.hostId)) {
          targetHostId = existingSession.hostId;
          effectiveScene = existingSession.scene;
        }
      }

      // 5. Configured default host fallback (fail closed with zero leak if unset)
      if (!targetHostId) {
        if (normalizedDefaultHostId && allowedHostSet.has(normalizedDefaultHostId)) {
          targetHostId = normalizedDefaultHostId;
          effectiveScene = 'general_notice';
        } else {
          return await deliverControlPromptDurable({
            inboundSeq,
            msg,
            markdown: '暂未找到关联的招聘负责人或待回复事项，请说明岗位名称或联系对应 HR 发起协作。',
            promptKind: 'unrouted',
            terminalEventStatus: 'unrouted',
            successResult: { ok: true, status: 'unrouted' },
          });
        }
      }

      const jobTitle = selectedAsk
        ? selectedAsk.jobTitle
        : existingSession?.hostId === targetHostId && existingSession?.scene === effectiveScene
          ? existingSession.jobTitle || ''
          : '';

      effectiveTopicRoot = resolveScopedTopicFor(
        targetHostId,
        msg.channelKey,
        effectiveScene,
        jobTitle,
        selectedAsk?.topicRootId || '',
        existingSession,
      );

      // Generate stable `deliveryId` BEFORE building envelope so `[DINGTALK_DELIVERY_ID:...]` reconciles mid-POST drops! (P1-R2-04)
      const deliveryId = `dlv-${randomUUID().slice(0, 12)}`;
      const envelopeText = buildHmSecurityEnvelope({
        conversationType: effectiveMsg.conversationType,
        conversationId: effectiveMsg.conversationId,
        conversationTitle: effectiveMsg.conversationTitle,
        hmName: effectiveMsg.hmName,
        hmStaffId: effectiveMsg.hmStaffId,
        userText: effectiveUserText,
        openAsk: selectedAsk,
        scene: effectiveScene,
        deliveryId,
      });

      // P1-R2-02 & P1-R2-09: Atomic single-transaction session update + disambiguation clear + delivery enqueue + event transition!
      const enqueued = store.enqueueDeliveryFromInboundEvent({
        inboundSeq,
        deliveryRecord: {
          deliveryId,
          inboundSeq,
          hostId: targetHostId,
          channelKey: msg.channelKey,
          msgId: effectiveMsg.msgId,
          msg: effectiveMsg,
          envelopeText,
          scene: effectiveScene,
          jobTitle,
          topicRootId: effectiveTopicRoot,
          askId: selectedAsk?.askId || '',
          maxAttempts: maxDeliveryAttempts,
        },
        speakerSession: {
          channelKey: msg.channelKey,
          senderStaffId: senderKey,
          conversationType: effectiveMsg.conversationType,
          conversationId: effectiveMsg.conversationId,
          hmStaffId: effectiveMsg.hmStaffId,
          hmName: effectiveMsg.hmName,
          topicRootId: effectiveTopicRoot,
          jobTitle,
          scene: effectiveScene,
          hostId: targetHostId,
          activeAskId: selectedAsk?.askId || existingSession?.activeAskId || '',
          confirmedSentSeq,
          lastConfirmedAt: confirmedNow ? now() : existingSession?.lastConfirmedAt || 0,
          inboundSeq,
        },
        clearDisambiguationFor,
        nowMs: now(),
      });

      if (!enqueued.deliveryId) {
        return { ok: true, skipped: 'already_processed' };
      }

      return await drainHostChannelQueue(targetHostId, msg.channelKey, {
        liveDeliveryId: enqueued.deliveryId,
      });
    } finally {
      inFlightInboundSeqs.delete(inboundSeq);
    }
  }

  /**
   * P1-R2-06: Persist inbound event & freeze `ask_horizon_sent_seq` synchronously at receipt time
   * BEFORE waiting behind an in-flight turn in `channelQueues`!
   */
  function enqueueIncomingMessage(msg, existingInboundSeq = 0) {
    let inboundSeq = Number(existingInboundSeq || 0);
    if (msg && msg.text && !inboundSeq) {
      const recorded = store.recordInboundEvent(msg, now());
      if (recorded.duplicate) {
        stats.dedupDroppedCount += 1;
        return Promise.resolve({ ok: true, skipped: 'duplicate' });
      }
      inboundSeq = recorded.inboundSeq;
    }

    const prev = channelQueues.get(msg.channelKey) ?? Promise.resolve();
    const next = prev
      .catch(() => undefined)
      .then(() => processIncomingMessage(msg, inboundSeq))
      .finally(() => {
        if (channelQueues.get(msg.channelKey) === next) {
          channelQueues.delete(msg.channelKey);
        }
      });
    channelQueues.set(msg.channelKey, next);
    return next;
  }

  async function processPendingDeliveries({ hostId = null, ignoreBackoff = false } = {}) {
    if (stopped) return { flushed: 0, promptsDelivered: 0 };
    // Recover any inbound events saved before crash prior to routing, skipping those actively queued/in-flight! (P1-R2-02)
    const unroutedEvents = store.listUnprocessedInboundEvents();
    for (const ev of unroutedEvents) {
      if (inFlightInboundSeqs.has(ev.inboundSeq)) continue;
      if (channelQueues.has(ev.msg?.channelKey)) continue;
      await enqueueIncomingMessage(ev.msg, ev.inboundSeq).catch(() => undefined);
    }

    const promptRes = await drainPendingPrompts({ ignoreBackoff });
    const pairs = store.listActiveHostChannelPairs(hostId);
    let flushed = 0;
    for (const pair of pairs) {
      if (!allowedHostSet.has(pair.hostId)) continue;
      const out = await drainHostChannelQueue(pair.hostId, pair.channelKey, { ignoreBackoff });
      flushed += Number(out?.flushed || 0);
    }
    return { flushed, promptsDelivered: promptRes.delivered };
  }

  async function flushPendingForHost(rawHostId) {
    const hostId = String(rawHostId || '').trim().toLowerCase();
    if (!hostId || !allowedHostSet.has(hostId)) return { flushed: 0, promptsDelivered: 0 };
    store.resetRetryTimestampsForHost(hostId);
    return await processPendingDeliveries({ hostId, ignoreBackoff: true });
  }

  // Bounded periodic retry scheduler (deliveries + durable control prompts)
  if (retryIntervalMs > 0) {
    retryTimer = setInterval(() => {
      if (stopped || retryTickActive) return;
      retryTickActive = true;
      void processPendingDeliveries({ ignoreBackoff: false })
        .catch((err) => {
          logger?.warn?.(`[dingtalk-hub] periodic retry tick failed: ${err?.message || err}`);
        })
        .finally(() => {
          retryTickActive = false;
        });
    }, retryIntervalMs);
    retryTimer.unref?.();
  }

  function sendStreamAck(socket, messageId, payload = { response: null }) {
    if (!socket || socket.readyState !== 1) return;
    socket.send(
      JSON.stringify({
        code: 200,
        headers: {
          contentType: 'application/json',
          messageId: String(messageId || ''),
        },
        message: 'OK',
        data: JSON.stringify(payload),
      }),
    );
  }

  async function handleStreamFrame(socket, raw) {
    const frame = JSON.parse(typeof raw === 'string' ? raw : raw.toString('utf8'));
    const messageId = frame?.headers?.messageId || '';
    const type = String(frame?.type || '');
    const topic = String(frame?.headers?.topic || '');

    if (type === 'SYSTEM') {
      if (topic === 'ping') {
        const opaque = frame.data ? JSON.parse(frame.data) : {};
        sendStreamAck(socket, messageId, opaque);
      } else if (topic === 'disconnect') {
        sendStreamAck(socket, messageId, {});
        socket.close();
      }
      return;
    }

    if (type === 'CALLBACK' && topic === DINGTALK_BOT_CALLBACK_TOPIC) {
      const payload = typeof frame.data === 'string' ? JSON.parse(frame.data) : frame.data;
      const msg = extractDingTalkCallbackMessage(payload);
      // P1-06 & P1-R2-06: Persist inbound event & freeze ask_horizon_sent_seq BEFORE sending Stream ACK!
      const recorded = msg.text
        ? store.recordInboundEvent(msg, now())
        : { duplicate: false, inboundSeq: 0 };
      sendStreamAck(socket, messageId, { response: null });
      if (!msg.text) return;
      if (recorded.duplicate) {
        stats.dedupDroppedCount += 1;
        return;
      }
      await enqueueIncomingMessage(msg, recorded.inboundSeq);
    }
  }

  function scheduleReconnect() {
    if (stopped || reconnectTimer || !isDingTalkConfigured()) return;
    reconnectAttempt += 1;
    const delayMs = Math.min(30_000, 1000 * Math.pow(2, Math.min(reconnectAttempt - 1, 5)));
    logger?.warn?.(`[dingtalk-hub] Stream disconnected; reconnecting in ${delayMs}ms`);
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      if (!stopped) {
        void startStream().catch((err) => {
          stats.errorCount += 1;
          logger?.error?.(
            `[dingtalk-hub] Reconnect failed: ${redactDingTalkSecrets(err?.message || String(err), dingtalkApi.getSecretsForRedaction?.() || [])}`,
          );
          scheduleReconnect();
        });
      }
    }, delayMs);
    reconnectTimer.unref?.();
  }

  async function startStream() {
    if (!isDingTalkConfigured()) return { ok: false, skipped: 'not_configured' };
    stopped = false;
    const conn = await dingtalkApi.openStreamConnection();
    const socket = wsFactory(conn.wsUrl);
    ws = socket;
    return new Promise((resolve, reject) => {
      let settled = false;
      socket.on('open', () => {
        connected = true;
        reconnectAttempt = 0;
        stats.connectedAt = new Date(now()).toISOString();
        logger?.info?.('[dingtalk-hub] DingTalk Stream WebSocket connected');
        if (!settled) {
          settled = true;
          resolve({ ok: true });
        }
      });
      socket.on('message', (raw) => {
        void handleStreamFrame(socket, raw).catch((err) => {
          stats.errorCount += 1;
          logger?.error?.(
            `[dingtalk-hub] Frame error: ${redactDingTalkSecrets(err?.message || String(err), dingtalkApi.getSecretsForRedaction?.() || [])}`,
          );
        });
      });
      socket.on('close', () => {
        connected = false;
        if (ws === socket) ws = null;
        if (!stopped) scheduleReconnect();
      });
      socket.on('error', (err) => {
        connected = false;
        stats.errorCount += 1;
        const safeErr = redactDingTalkSecrets(
          err?.message || String(err),
          dingtalkApi.getSecretsForRedaction?.() || [],
        );
        logger?.error?.(`[dingtalk-hub] WebSocket error: ${safeErr}`);
        if (!settled) {
          settled = true;
          reject(new Error(safeErr));
        }
      });
    });
  }

  function stop() {
    stopped = true;
    connected = false;
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    if (retryTimer) {
      clearInterval(retryTimer);
      retryTimer = null;
    }
    if (ws) {
      try {
        ws.close();
      } catch {}
      ws = null;
    }
    store.close();
  }

  async function handle(req, res, pathname) {
    if (pathname === '/dingtalk/status' && req.method === 'GET') {
      const verified = authenticateHubHost(req, res);
      if (!verified) return true;
      return sendJson(res, 200, {
        ok: true,
        enabled: true,
        hubMode: 'cloud',
        configured: isDingTalkConfigured(),
        streamConnected: connected,
        allowed: true,
        oneidDirectoryConfigured: Boolean(directoryClient?.isConfigured()),
        hostId: verified.hostId,
        openAskCount: store.countOpenAsks(verified.hostId),
        pendingDeliveryCount: store.countPendingDeliveries(verified.hostId),
        pendingPromptCount: store.countPendingPrompts(),
      });
    }

    if (pathname === '/dingtalk/resolve-recipient' && req.method === 'POST') {
      const verified = authenticateHubHost(req, res);
      if (!verified) return true;
      const parsed = await readJsonBody(req);
      if (parsed.tooLarge) return sendJson(res, 413, { ok: false, reason: 'payload_too_large' });
      if (!parsed.ok) return sendJson(res, 400, { ok: false, reason: 'invalid_json' });
      const query = String(parsed.body?.query ?? '').trim();
      if (!query) {
        return sendJson(res, 400, {
          ok: false,
          code: 'QUERY_REQUIRED',
          message: '请提供接收人姓名、工号或邮箱（query）',
        });
      }
      if (!directoryClient?.isConfigured()) {
        return sendJson(res, 503, {
          ok: false,
          code: 'ONEID_DIRECTORY_NOT_CONFIGURED',
          message:
            '云端中枢尚未配置 OneID 通讯录目录凭据（ONEID_DIRECTORY_CLIENT_ID/SECRET），请传 staffIds 或联系管理员配置。',
        });
      }
      try {
        const detailed =
          typeof directoryClient.searchUsersDetailed === 'function'
            ? await directoryClient.searchUsersDetailed(query)
            : {
                status: 'disambiguation_required',
                reason: 'legacy_client',
                autoSendAllowed: false,
                matches: await directoryClient.searchUsers(query),
                exactUnbound: [],
                truncated: false,
              };
        return sendJson(res, 200, {
          ok: true,
          query,
          status: detailed.status,
          autoSendAllowed: detailed.autoSendAllowed,
          truncated: Boolean(detailed.truncated),
          matches: detailed.matches.map(({ name, employeeNo, department, title, staffId }) => ({
            name,
            employeeNo,
            department,
            title,
            staffId,
          })),
          exactUnbound: (detailed.exactUnbound || []).map(
            ({ name, employeeNo, department, title, status }) => ({
              name,
              employeeNo,
              department,
              title,
              status,
            }),
          ),
        });
      } catch (err) {
        return sendJson(res, 502, {
          ok: false,
          code: err?.code || 'ONEID_DIRECTORY_QUERY_FAILED',
          message: err?.message || 'OneID 通讯录查询失败',
        });
      }
    }

    if (pathname === '/dingtalk/send' && req.method === 'POST') {
      const verified = authenticateHubHost(req, res);
      if (!verified) return true;
      const parsed = await readJsonBody(req);
      if (parsed.tooLarge) return sendJson(res, 413, { ok: false, reason: 'payload_too_large' });
      if (!parsed.ok) return sendJson(res, 400, { ok: false, reason: 'invalid_json' });

      const body = parsed.body || {};
      const checkedAt = new Date(now()).toISOString();
      const targetType = body.targetType === 'group' ? 'group' : 'dm';
      if (
        body.scene !== undefined &&
        body.scene !== null &&
        String(body.scene).trim() !== '' &&
        !isDingTalkScene(String(body.scene).trim())
      ) {
        return sendJson(res, 400, {
          ok: false,
          code: 'DINGTALK_ASK_SCENE_INVALID',
          message: `scene 必须为 ${DINGTALK_SCENES.join(' | ')} 之一`,
        });
      }
      const scene =
        body.scene && isDingTalkScene(String(body.scene).trim())
          ? String(body.scene).trim()
          : DEFAULT_DINGTALK_SCENE;
      const jobTitle = String(body.jobTitle ?? '').trim();
      if (!jobTitle) {
        return sendJson(res, 400, {
          ok: false,
          code: 'DINGTALK_ASK_JOB_REQUIRED',
          message: 'jobTitle 不能为空',
        });
      }
      const questions = Array.isArray(body.questions)
        ? body.questions.map((q) => String(q ?? '').trim()).filter(Boolean)
        : [];
      const message = String(body.message ?? '').trim();
      const contextSummary = String(body.contextSummary ?? '').trim();
      const customTitle = String(body.customTitle ?? '').trim();
      if (questions.length === 0 && !message && !contextSummary) {
        return sendJson(res, 400, {
          ok: false,
          code: 'DINGTALK_ASK_CONTENT_REQUIRED',
          message: '至少提供 questions、message 或 contextSummary 中的一项内容',
        });
      }

      let targetIds =
        targetType === 'dm'
          ? dedupeStringsPreserveOrder(Array.isArray(body.staffIds) ? body.staffIds : [])
          : dedupeStringsPreserveOrder([body.openConversationId]);

      const askId = `ask-${randomUUID().slice(0, 8)}`;
      let resolvedRecipient = null;
      const recipientQuery = String(body.recipientQuery ?? '').trim();

      if (targetType === 'dm' && targetIds.length === 0) {
        if (!recipientQuery) {
          return sendJson(res, 400, {
            ok: false,
            code: 'DINGTALK_ASK_STAFF_REQUIRED',
            message: '单聊发送必须提供 staffIds 或 recipientQuery',
          });
        }
        if (!directoryClient?.isConfigured()) {
          return sendJson(res, 503, {
            ok: false,
            code: 'ONEID_DIRECTORY_NOT_CONFIGURED',
            message:
              '云端中枢尚未配置 OneID 通讯录目录凭据（ONEID_DIRECTORY_CLIENT_ID/SECRET），无法按姓名解析 staffId。',
          });
        }
        let detailed;
        try {
          detailed =
            typeof directoryClient.searchUsersDetailed === 'function'
              ? await directoryClient.searchUsersDetailed(recipientQuery)
              : await (async () => {
                  const list = await directoryClient.searchUsers(recipientQuery);
                  return {
                    status:
                      list.length === 0
                        ? 'not_found'
                        : list.length === 1
                          ? 'unique_exact'
                          : 'disambiguation_required',
                    reason: 'legacy_client',
                    autoSendAllowed: list.length === 1,
                    matches: list,
                    exactUnbound: [],
                    truncated: false,
                  };
                })();
        } catch (err) {
          return sendJson(res, 502, {
            ok: false,
            code: err?.code || 'ONEID_DIRECTORY_QUERY_FAILED',
            message: err?.message || 'OneID 通讯录查询失败',
          });
        }

        if (detailed.status === 'exact_unbound') {
          const unboundDesc = (detailed.exactUnbound || [])
            .map((u) => `${u.name}${u.department ? `（${u.department}）` : ''}`)
            .join('、');
          return sendJson(res, 422, {
            ok: false,
            mode: 'recipient_dingtalk_unbound',
            code: 'DINGTALK_RECIPIENT_UNBOUND',
            scene,
            askId,
            channelKey: '',
            targetType,
            targetIds: [],
            jobTitle,
            title: '',
            markdown: '',
            unboundRecipients: (detailed.exactUnbound || []).map(
              ({ name, employeeNo, department, title, status }) => ({
                name,
                employeeNo,
                department,
                title,
                status,
              }),
            ),
            blockedReason: `在 CIQTEK 通讯录中找到精确匹配「${unboundDesc || recipientQuery}」，但其未绑定钉钉账号或已停用，已拦截发送以避免错发给其他近名同事。`,
            checkedAt,
          });
        }

        if (
          detailed.status === 'not_found' ||
          (!detailed.autoSendAllowed && detailed.matches.length === 0)
        ) {
          return sendJson(res, 404, {
            ok: false,
            mode: 'recipient_not_found',
            code: 'DINGTALK_RECIPIENT_NOT_FOUND',
            scene,
            askId,
            channelKey: '',
            targetType,
            targetIds: [],
            jobTitle,
            title: '',
            markdown: '',
            truncated: Boolean(detailed.truncated),
            blockedReason: detailed.truncated
              ? `通讯录查询「${recipientQuery}」结果被分页截断且未找到唯一精确匹配，请提供完整工号或精确 staffIds 重试。`
              : `未在 CIQTEK 通讯录中找到绑定钉钉账号的在职员工「${recipientQuery}」，请核对姓名或工号后重试。`,
            checkedAt,
          });
        }

        if (!detailed.autoSendAllowed || detailed.status === 'disambiguation_required') {
          const reasonHint = detailed.truncated
            ? `通讯录查询「${recipientQuery}」分页未尽，无法保证唯一性，请确认目标同事后传精确 staffIds 重试。`
            : detailed.reason === 'fuzzy_match_only' || detailed.reason === 'fuzzy_and_truncated'
              ? `未找到与「${recipientQuery}」完全一致的同事，仅命中模糊候选，请确认目标同事后传精确 staffIds 重试。`
              : `通讯录命中 ${detailed.matches.length} 位「${recipientQuery}」，请确认目标同事后传精确 staffIds 重试。`;
          return sendJson(res, 200, {
            ok: true,
            mode: 'recipient_disambiguation_required',
            scene,
            askId,
            channelKey: '',
            targetType,
            targetIds: [],
            jobTitle,
            title: '',
            markdown: '',
            truncated: Boolean(detailed.truncated),
            disambiguationReason: detailed.reason,
            candidates: detailed.matches.map(({ name, employeeNo, department, title, staffId }) => ({
              name,
              employeeNo,
              department,
              title,
              staffId,
            })),
            ...(detailed.exactUnbound?.length
              ? {
                  unboundRecipients: detailed.exactUnbound.map(
                    ({ name, employeeNo, department, title, status }) => ({
                      name,
                      employeeNo,
                      department,
                      title,
                      status,
                    }),
                  ),
                }
              : {}),
            blockedReason: reasonHint,
            checkedAt,
          });
        }

        const uniqueMatch = detailed.matches[0];
        resolvedRecipient = {
          name: uniqueMatch.name,
          employeeNo: uniqueMatch.employeeNo,
          department: uniqueMatch.department,
          title: uniqueMatch.title,
          staffId: uniqueMatch.staffId,
        };
        targetIds = [uniqueMatch.staffId];
      }

      if (targetType === 'group' && targetIds.length === 0) {
        return sendJson(res, 400, {
          ok: false,
          code: 'DINGTALK_ASK_CONVERSATION_REQUIRED',
          message: '群聊发送必须提供 openConversationId',
        });
      }

      const primaryTarget = targetIds[0];
      const channelKey = targetType === 'group' ? `group:${primaryTarget}` : `dm:${primaryTarget}`;
      const { title, markdown } = formatDingTalkSceneMarkdown({
        scene,
        jobTitle,
        questions,
        message,
        customTitle,
        contextSummary,
        askId,
      });

      if (targetType === 'dm' && allowedStaffSet.size > 0) {
        const unauthorized = targetIds.filter((id) => !allowedStaffSet.has(id));
        if (unauthorized.length > 0) {
          return sendJson(res, 200, {
            ok: false,
            mode: 'allowlist_blocked',
            scene,
            askId,
            channelKey,
            targetType,
            targetIds,
            jobTitle,
            title,
            markdown,
            ...(resolvedRecipient ? { resolvedRecipient } : {}),
            blockedReason: `目标 staffId（${unauthorized.join(', ')}）不在允许白名单 DINGTALK_ALLOWED_STAFF_IDS 中。`,
            checkedAt,
          });
        }
      }
      if (targetType === 'group' && allowedConvSet.size > 0 && !allowedConvSet.has(primaryTarget)) {
        return sendJson(res, 200, {
          ok: false,
          mode: 'allowlist_blocked',
          scene,
          askId,
          channelKey,
          targetType,
          targetIds,
          jobTitle,
          title,
          markdown,
          blockedReason: `目标群会话 ${primaryTarget} 不在允许白名单 DINGTALK_ALLOWED_CONVERSATION_IDS 中。`,
          checkedAt,
        });
      }

      if (body.execute !== true) {
        return sendJson(res, 200, {
          ok: true,
          mode: 'preview',
          scene,
          askId,
          channelKey,
          targetType,
          targetIds,
          jobTitle,
          title,
          markdown,
          ...(resolvedRecipient ? { resolvedRecipient } : {}),
          checkedAt,
        });
      }

      const nowMs = now();
      const topicRootId = String(body.topicRootId ?? '').trim();
      const hrLabel = String(body.hrLabel || verified.label || verified.hostId).trim().slice(0, 60);
      const trackedItems =
        questions.length > 0 ? questions : [message || contextSummary].filter(Boolean);

      const reservation = store.reserveOutboundAskBatch({
        askId,
        hostId: verified.hostId,
        hrLabel,
        targetType,
        targetIds,
        jobTitle,
        scene,
        questions: trackedItems,
        topicRootId,
        cooldownMs,
        force: body.force === true,
        nowMs,
      });
      if (!reservation.ok) {
        const remSec = Math.max(1, Math.ceil(reservation.remainingMs / 1000));
        return sendJson(res, 200, {
          ok: false,
          mode: 'cooldown_blocked',
          scene,
          askId,
          channelKey: reservation.blockedChannelKey || channelKey,
          targetType,
          targetIds,
          jobTitle,
          title,
          markdown,
          ...(resolvedRecipient ? { resolvedRecipient } : {}),
          cooldownRemainingSec: remSec,
          blockedReason: `距离上次向 ${reservation.blockedRecipient} 发送岗位「${jobTitle}」（${getDingTalkSceneLabel(scene)}）不足冷却窗口（剩余约 ${remSec} 秒，上次编号 ${reservation.recentAskId}）；如确需立即补发请传 force: true。`,
          checkedAt,
        });
      }

      let sendRes;
      try {
        sendRes =
          targetType === 'dm'
            ? await dingtalkApi.sendDirectMarkdown({ userIds: targetIds, title, markdown })
            : await dingtalkApi.sendGroupMarkdown({
                openConversationId: primaryTarget,
                title,
                markdown,
              });
      } catch (err) {
        if (err?.definitelyNotSent === true) {
          store.releaseOutboundAskReservation(reservation.reservedAskIds);
        }
        return sendJson(res, 502, {
          ok: false,
          code: 'DINGTALK_SEND_FAILED',
          message: redactDingTalkSecrets(
            err?.message || String(err),
            dingtalkApi.getSecretsForRedaction?.() || [],
          ),
        });
      }

      store.finalizeOutboundAskReservation(reservation.reservedAskIds);

      return sendJson(res, 200, {
        ok: true,
        mode: 'sent',
        scene,
        askId,
        channelKey,
        targetType,
        targetIds,
        jobTitle,
        title,
        markdown,
        processQueryKeys: sendRes?.processQueryKeys || [],
        ...(resolvedRecipient ? { resolvedRecipient } : {}),
        checkedAt,
      });
    }

    return false;
  }

  return {
    store,
    handle,
    startStream,
    scheduleReconnect,
    stop,
    handleStreamFrame,
    processIncomingMessage,
    enqueueIncomingMessage,
    processPendingDeliveries,
    drainPendingPrompts,
    onHostConnected(hostId) {
      return flushPendingForHost(hostId);
    },
    getHealth() {
      return {
        ok: !stopped,
        configured: isDingTalkConfigured(),
        streamConnected: connected,
        allowedHostCount: allowedHostSet.size,
        oneidDirectoryConfigured: Boolean(directoryClient?.isConfigured()),
        openAskCount: store.countOpenAsks(),
        pendingDeliveryCount: store.countPendingDeliveries(),
        pendingPromptCount: store.countPendingPrompts(),
        stats: { ...stats },
      };
    },
  };
}

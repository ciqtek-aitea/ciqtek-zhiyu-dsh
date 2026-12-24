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
  buildScopedTopicChannelKey,
  extractDingTalkCallbackMessage,
  formatDingTalkSceneMarkdown,
  getDingTalkSceneLabel,
  isDingTalkScene,
  isGroupChannel,
  normalizeStoredDingTalkScene,
  parseDisambiguationOptionPrefix,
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
const DEFAULT_MAX_ACK_ATTEMPTS = 10;
const DEFAULT_OFFLINE_MAX_AGE_MS = 24 * 60 * 60_000;
const DEFAULT_CLAIM_LEASE_MS = 5 * 60_000;
const MAX_HUB_BODY_BYTES = 64 * 1024;
const RECONCILE_WINDOW_LIMIT = 100;
const EXPLICIT_ASK_CODE_GLOBAL_RE =
  /(?<![a-z0-9_-])(?:(ask-[a-f0-9]{6,16}(?:-[a-z0-9_-]{1,32})?)|#([a-f0-9]{6,16}))(?![a-z0-9_-])/gi;

const STATUS_PROGRESS_RANK = {
  completed: 6,
  delivered: 6,
  awaiting_dingtalk_ack: 5,
  awaiting_reply: 4,
  posting_unknown: 3,
  unknown_delivery_needs_reconcile: 2,
  pending: 1,
};

const MAIN_TIMELINE_SCOPE_KEY = '__main__';
const EMPTY_TIMELINE_ANCHOR = '__empty__';

function scopeKeyForTopic(topicRootId) {
  const clean = String(topicRootId || '').trim();
  return clean ? `topic:${clean}` : MAIN_TIMELINE_SCOPE_KEY;
}

function topicRootIdFromScopeKey(scopeKey) {
  const clean = String(scopeKey || '').trim();
  return clean.startsWith('topic:') ? clean.slice(6) : '';
}

function isPermanentDingTalkDeliveryError(err) {
  if (!err) return false;
  if (err.permanent === true) return true;
  const msg = String(err?.message || err || '');
  const lower = msg.toLowerCase();
  if (
    lower.includes('rate limit') ||
    lower.includes('throttl') ||
    lower.includes('429') ||
    lower.includes('408') ||
    lower.includes('timeout') ||
    lower.includes('econn') ||
    lower.includes('etimedout') ||
    lower.includes('enotfound') ||
    lower.includes('fetch failed') ||
    lower.includes('invalid access_token') ||
    lower.includes('40014') ||
    lower.includes('42001')
  ) {
    return false;
  }
  const status = Number(err?.status ?? err?.httpStatus ?? err?.statusCode ?? 0);
  if ([400, 403, 404, 422].includes(status)) return true;
  if (/(?:http\s*|status[=:\s]*|\(|_|-|\b)(?:400|403|404|422)\b/i.test(msg)) return true;
  if (/\b(?:invalidparam|paraminvalid|bad\s*request|unprocessable)\b/i.test(msg)) return true;
  return false;
}

function isDefiniteLocalPreSendPromptError(err) {
  const code = String(err?.code || '');
  const msg = String(err?.message || '');
  return (
    code === 'DINGTALK_CREDENTIALS_MISSING' ||
    code === 'DINGTALK_SESSION_WEBHOOK_MISSING' ||
    msg.includes('DINGTALK_CREDENTIALS_MISSING')
  );
}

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
 * Supports lossless idempotent migration across legacy single-host, `1710716`, `b269dad`, and `6ce058f` schemas.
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
      INSERT OR IGNORE INTO dingtalk_counters (name, value) VALUES ('disambiguation_version', 0);
      INSERT OR IGNORE INTO dingtalk_counters (name, value) VALUES ('prompt_seq', 0);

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

      CREATE TABLE IF NOT EXISTS dingtalk_main_timeline_leases (
        host_id TEXT NOT NULL,
        bot_id TEXT NOT NULL,
        scope_key TEXT NOT NULL DEFAULT '__main__',
        owner_delivery_id TEXT NOT NULL,
        state TEXT NOT NULL DEFAULT 'active',
        baseline_msg_id TEXT NOT NULL DEFAULT '',
        sent_msg_id TEXT NOT NULL DEFAULT '',
        sent_thread TEXT NOT NULL DEFAULT '',
        acquired_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (host_id, bot_id, scope_key)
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
        received_numeric_blocked INTEGER NOT NULL DEFAULT 0,
        received_disambiguation_version INTEGER NOT NULL DEFAULT 0,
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
        created_at INTEGER NOT NULL DEFAULT 0,
        sent_at INTEGER NOT NULL,
        opened_at INTEGER NOT NULL DEFAULT 0,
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
        scope_lease_verified INTEGER NOT NULL DEFAULT 0,
        sent_pending_on_post INTEGER NOT NULL DEFAULT 0,
        saw_unattributable_reply INTEGER NOT NULL DEFAULT 0,
        confirmed_sent_seq INTEGER NOT NULL DEFAULT 0,
        pre_post_tail_msg_id TEXT NOT NULL DEFAULT '',
        posting_started_at INTEGER NOT NULL DEFAULT 0,
        excluded_reply_ids_json TEXT NOT NULL DEFAULT '[]',
        reply_msg_id TEXT NOT NULL DEFAULT '',
        reply_text TEXT NOT NULL DEFAULT '',
        offline_notified INTEGER NOT NULL DEFAULT 0,
        expired_from_status TEXT NOT NULL DEFAULT '',
        claim_token TEXT NOT NULL DEFAULT '',
        claimed_at INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        next_retry_at INTEGER NOT NULL DEFAULT 0,
        attempts INTEGER NOT NULL DEFAULT 0,
        ack_attempts INTEGER NOT NULL DEFAULT 0,
        max_attempts INTEGER NOT NULL DEFAULT ${DEFAULT_MAX_DELIVERY_ATTEMPTS},
        last_error TEXT NOT NULL DEFAULT '',
        delivered_at INTEGER,
        status TEXT NOT NULL DEFAULT 'pending'
      );

      CREATE TABLE IF NOT EXISTS dingtalk_pending_deliveries_dedup_archive (
        archive_id INTEGER PRIMARY KEY AUTOINCREMENT,
        original_delivery_id TEXT NOT NULL,
        original_inbound_seq INTEGER NOT NULL,
        host_id TEXT NOT NULL DEFAULT '',
        channel_key TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT '',
        row_json TEXT NOT NULL,
        archived_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS dingtalk_pending_prompts (
        prompt_id TEXT PRIMARY KEY,
        prompt_seq INTEGER NOT NULL DEFAULT 0,
        inbound_seq INTEGER NOT NULL DEFAULT 0,
        channel_key TEXT NOT NULL,
        sender_staff_id TEXT NOT NULL DEFAULT '',
        disambiguation_version INTEGER NOT NULL DEFAULT 0,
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
        version INTEGER NOT NULL DEFAULT 0,
        numeric_choice_blocked INTEGER NOT NULL DEFAULT 0,
        numeric_block_after_rowid INTEGER NOT NULL DEFAULT 0,
        numeric_block_after_prompt_seq INTEGER NOT NULL DEFAULT 0,
        prompt_confirmed_inbound_seq INTEGER NOT NULL DEFAULT 0,
        prompt_confirmed_at INTEGER NOT NULL DEFAULT 0,
        chosen_index INTEGER NOT NULL DEFAULT 0,
        consumed_at INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        PRIMARY KEY (channel_key, sender_staff_id)
      );
    `);

    // Idempotent column migrations across all historical schema versions (incl. standalone bridge DBs, P1-R4-09)
    this._ensureColumn('dingtalk_sessions', 'scene', "TEXT NOT NULL DEFAULT 'jd_clarify'");
    this._ensureColumn('dingtalk_sessions', 'host_id', "TEXT NOT NULL DEFAULT ''");
    this._ensureColumn('dingtalk_sessions', 'active_ask_id', "TEXT NOT NULL DEFAULT ''");
    this._ensureColumn('dingtalk_sessions', 'confirmed_ask_rowid', 'INTEGER NOT NULL DEFAULT 0');
    this._ensureColumn('dingtalk_sessions', 'confirmed_sent_seq', 'INTEGER NOT NULL DEFAULT 0');
    this._ensureColumn('dingtalk_sessions', 'last_confirmed_at', 'INTEGER NOT NULL DEFAULT 0');
    this._ensureColumn('dingtalk_sessions', 'last_inbound_seq', 'INTEGER NOT NULL DEFAULT 0');

    this._ensureColumn('dingtalk_speaker_sessions', 'host_id', "TEXT NOT NULL DEFAULT ''");
    this._ensureColumn('dingtalk_speaker_sessions', 'scene', "TEXT NOT NULL DEFAULT 'jd_clarify'");
    this._ensureColumn('dingtalk_speaker_sessions', 'active_ask_id', "TEXT NOT NULL DEFAULT ''");
    this._ensureColumn(
      'dingtalk_speaker_sessions',
      'confirmed_sent_seq',
      'INTEGER NOT NULL DEFAULT 0',
    );
    this._ensureColumn(
      'dingtalk_speaker_sessions',
      'last_confirmed_at',
      'INTEGER NOT NULL DEFAULT 0',
    );
    this._ensureColumn('dingtalk_speaker_sessions', 'last_inbound_seq', 'INTEGER NOT NULL DEFAULT 0');

    this._ensureColumn('dingtalk_inbound_events', 'sender_staff_id', "TEXT NOT NULL DEFAULT ''");
    const addedAskHorizonCol = this._ensureColumn(
      'dingtalk_inbound_events',
      'ask_horizon_sent_seq',
      'INTEGER NOT NULL DEFAULT 0',
    );
    this._ensureColumn(
      'dingtalk_inbound_events',
      'received_numeric_blocked',
      'INTEGER NOT NULL DEFAULT 0',
    );
    this._ensureColumn(
      'dingtalk_inbound_events',
      'received_disambiguation_version',
      'INTEGER NOT NULL DEFAULT 0',
    );
    this._ensureColumn('dingtalk_inbound_events', 'processed_at', 'INTEGER');

    this._ensureColumn('dingtalk_outbound_asks', 'scene', "TEXT NOT NULL DEFAULT 'jd_clarify'");
    this._ensureColumn('dingtalk_outbound_asks', 'host_id', "TEXT NOT NULL DEFAULT ''");
    this._ensureColumn('dingtalk_outbound_asks', 'hr_label', "TEXT NOT NULL DEFAULT ''");
    this._ensureColumn('dingtalk_outbound_asks', 'created_at', 'INTEGER NOT NULL DEFAULT 0');
    this._ensureColumn('dingtalk_outbound_asks', 'opened_at', 'INTEGER NOT NULL DEFAULT 0');
    this._ensureColumn('dingtalk_outbound_asks', 'sent_seq', 'INTEGER NOT NULL DEFAULT 0');

    this._ensureColumn('dingtalk_pending_deliveries', 'inbound_seq', 'INTEGER NOT NULL DEFAULT 0');
    this._ensureColumn('dingtalk_pending_deliveries', 'bot_id', "TEXT NOT NULL DEFAULT ''");
    this._ensureColumn('dingtalk_pending_deliveries', 'sent_msg_id', "TEXT NOT NULL DEFAULT ''");
    this._ensureColumn('dingtalk_pending_deliveries', 'sent_thread', "TEXT NOT NULL DEFAULT ''");
    const addedUsingExistingTopicCol = this._ensureColumn(
      'dingtalk_pending_deliveries',
      'using_existing_topic',
      'INTEGER NOT NULL DEFAULT 0',
    );
    this._ensureColumn(
      'dingtalk_pending_deliveries',
      'scope_lease_verified',
      'INTEGER NOT NULL DEFAULT 0',
    );
    this._ensureColumn(
      'dingtalk_pending_deliveries',
      'sent_pending_on_post',
      'INTEGER NOT NULL DEFAULT 0',
    );
    this._ensureColumn(
      'dingtalk_pending_deliveries',
      'saw_unattributable_reply',
      'INTEGER NOT NULL DEFAULT 0',
    );
    this._ensureColumn(
      'dingtalk_pending_deliveries',
      'confirmed_sent_seq',
      'INTEGER NOT NULL DEFAULT 0',
    );
    this._ensureColumn(
      'dingtalk_pending_deliveries',
      'require_explicit_reply_to',
      'INTEGER NOT NULL DEFAULT 0',
    );
    this._ensureColumn(
      'dingtalk_pending_deliveries',
      'pre_post_tail_msg_id',
      "TEXT NOT NULL DEFAULT ''",
    );
    this._ensureColumn(
      'dingtalk_pending_deliveries',
      'posting_started_at',
      'INTEGER NOT NULL DEFAULT 0',
    );
    this._ensureColumn(
      'dingtalk_pending_deliveries',
      'excluded_reply_ids_json',
      "TEXT NOT NULL DEFAULT '[]'",
    );
    this._ensureColumn('dingtalk_pending_deliveries', 'reply_msg_id', "TEXT NOT NULL DEFAULT ''");
    this._ensureColumn('dingtalk_pending_deliveries', 'reply_text', "TEXT NOT NULL DEFAULT ''");
    this._ensureColumn(
      'dingtalk_pending_deliveries',
      'offline_notified',
      'INTEGER NOT NULL DEFAULT 0',
    );
    this._ensureColumn(
      'dingtalk_pending_deliveries',
      'expired_from_status',
      "TEXT NOT NULL DEFAULT ''",
    );
    this._ensureColumn('dingtalk_pending_deliveries', 'claim_token', "TEXT NOT NULL DEFAULT ''");
    this._ensureColumn('dingtalk_pending_deliveries', 'claimed_at', 'INTEGER NOT NULL DEFAULT 0');
    this._ensureColumn('dingtalk_pending_deliveries', 'next_retry_at', 'INTEGER NOT NULL DEFAULT 0');
    this._ensureColumn('dingtalk_pending_deliveries', 'ack_attempts', 'INTEGER NOT NULL DEFAULT 0');
    this._ensureColumn(
      'dingtalk_pending_deliveries',
      'max_attempts',
      `INTEGER NOT NULL DEFAULT ${DEFAULT_MAX_DELIVERY_ATTEMPTS}`,
    );

    this._ensureColumn('dingtalk_pending_prompts', 'prompt_seq', 'INTEGER NOT NULL DEFAULT 0');
    this._ensureColumn('dingtalk_pending_prompts', 'sender_staff_id', "TEXT NOT NULL DEFAULT ''");
    this._ensureColumn(
      'dingtalk_pending_prompts',
      'disambiguation_version',
      'INTEGER NOT NULL DEFAULT 0',
    );

    // Ordered lossless migrations (P0-R4-03, P0-R5-02, P0-R6-01, P0-R7-01, P0-R8-01..02, P1-R2-11/12, P1-R3-04/07/08, P1-R4-04/06/07/09, P1-R5-08/09/10, P1-R6-02..10, P1-R7-02..07, P1-R8-03..07)
    this._migrateLeasesTableIfNeeded(addedUsingExistingTopicCol);
    this._migrateTopicsTableIfNeeded();
    this._migrateDisambiguationTableIfNeeded();
    this._ensureColumn(
      'dingtalk_disambiguation_pending',
      'numeric_choice_blocked',
      'INTEGER NOT NULL DEFAULT 0',
    );
    this._ensureColumn(
      'dingtalk_disambiguation_pending',
      'numeric_block_after_rowid',
      'INTEGER NOT NULL DEFAULT 0',
    );
    this._ensureColumn(
      'dingtalk_disambiguation_pending',
      'numeric_block_after_prompt_seq',
      'INTEGER NOT NULL DEFAULT 0',
    );
    this._ensureColumn(
      'dingtalk_disambiguation_pending',
      'prompt_confirmed_inbound_seq',
      'INTEGER NOT NULL DEFAULT 0',
    );
    const addedPromptConfirmedAtCol = this._ensureColumn(
      'dingtalk_disambiguation_pending',
      'prompt_confirmed_at',
      'INTEGER NOT NULL DEFAULT 0',
    );
    this._ensureColumn(
      'dingtalk_disambiguation_pending',
      'chosen_index',
      'INTEGER NOT NULL DEFAULT 0',
    );
    this._ensureColumn(
      'dingtalk_disambiguation_pending',
      'consumed_at',
      'INTEGER NOT NULL DEFAULT 0',
    );
    this._dedupePendingDeliveriesInboundSeqIfNeeded();
    this._migrateLegacyBarriersAndExplicitFlagsIfNeeded();
    this._backfillAskSentSeqIfNeeded();
    this._backfillDisambiguationSentSeqIfNeeded();
    this._migrateStandaloneBridgeInboundEventsIfNeeded();
    // P1-R8-05: Strict migration order — (1) restore sender_staff_id from msg_json, (2) backfill prompt_seq,
    // (3) audit/rebuild legacy pending prompts, (4) backfill prompt_confirmed_at ONLY when no pending prompt exists!
    this._backfillPendingPromptSendersIfNeeded();
    this._backfillPromptSeqIfNeeded();
    this._migrateLegacyPendingPromptsIfNeeded();
    this._backfillDisambiguationPromptConfirmedAtIfNeeded(addedPromptConfirmedAtCol);
    this._backfillLegacyGroupSpeakerSessionsIfNeeded();
    this._backfillInboundHorizonIfNeeded(addedAskHorizonCol);
    this.recoverInterruptedDeliveries();

    this.db.exec(`
      CREATE INDEX IF NOT EXISTS idx_asks_channel ON dingtalk_outbound_asks(channel_key, status, sent_seq DESC);
      CREATE INDEX IF NOT EXISTS idx_asks_host_cooldown ON dingtalk_outbound_asks(host_id, channel_key, scene, job_title, sent_at DESC);
      CREATE INDEX IF NOT EXISTS idx_pending_host ON dingtalk_pending_deliveries(host_id, status, inbound_seq ASC, created_at ASC);
      CREATE INDEX IF NOT EXISTS idx_pending_queue ON dingtalk_pending_deliveries(host_id, channel_key, status, inbound_seq ASC);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_pending_unique_inbound_seq ON dingtalk_pending_deliveries(inbound_seq) WHERE inbound_seq > 0;
      CREATE INDEX IF NOT EXISTS idx_prompts_status ON dingtalk_pending_prompts(status, next_retry_at ASC, created_at ASC);
      CREATE INDEX IF NOT EXISTS idx_prompts_disambig ON dingtalk_pending_prompts(channel_key, sender_staff_id, disambiguation_version, status);
      CREATE INDEX IF NOT EXISTS idx_inbound_status ON dingtalk_inbound_events(status, inbound_seq ASC);
      CREATE INDEX IF NOT EXISTS idx_inbound_channel_status ON dingtalk_inbound_events(channel_key, status, inbound_seq ASC);
    `);
  }

  _ensureColumn(tableName, colName, definition) {
    const cols = this.db.prepare(`PRAGMA table_info(${tableName})`).all();
    if (!cols.some((c) => c.name === colName)) {
      this.db.exec(`ALTER TABLE ${tableName} ADD COLUMN ${colName} ${definition};`);
      return true;
    }
    return false;
  }

  _nextCounterInTx(counterName) {
    this.db
      .prepare(`INSERT OR IGNORE INTO dingtalk_counters (name, value) VALUES (?, 0)`)
      .run(counterName);
    this.db
      .prepare(`UPDATE dingtalk_counters SET value = value + 1 WHERE name = ?`)
      .run(counterName);
    const row = this.db
      .prepare(`SELECT value FROM dingtalk_counters WHERE name = ?`)
      .get(counterName);
    return Number(row?.value ?? 1);
  }

  _nextAskSentSeqInTx() {
    return this._nextCounterInTx('outbound_ask_sent_seq');
  }

  _nextDisambiguationVersionInTx() {
    return this._nextCounterInTx('disambiguation_version');
  }

  _nextPromptSeqInTx() {
    return this._nextCounterInTx('prompt_seq');
  }

  _currentPromptSeqInTx() {
    const c = Number(
      this.db.prepare(`SELECT value FROM dingtalk_counters WHERE name = 'prompt_seq'`).get()?.value ?? 0,
    );
    const mp = Number(
      this.db.prepare(`SELECT COALESCE(MAX(prompt_seq), 0) AS mx FROM dingtalk_pending_prompts`).get()?.mx ?? 0,
    );
    return Math.max(c, mp);
  }

  _advancePromptSeqCounterInTx(minValue) {
    const target = Math.max(0, Number(minValue || 0));
    this.db
      .prepare(`INSERT OR IGNORE INTO dingtalk_counters (name, value) VALUES ('prompt_seq', 0)`)
      .run();
    this.db
      .prepare(`UPDATE dingtalk_counters SET value = MAX(value, ?) WHERE name = 'prompt_seq'`)
      .run(target);
  }

  /**
   * P1-R8-05 Step 1: Restore `sender_staff_id` on any legacy `dingtalk_pending_prompts` rows
   * (e.g. `6ce058f`) from `msg_json` / `dm:` channelKey BEFORE any prompt audit or `prompt_confirmed_at` backfill!
   */
  _backfillPendingPromptSendersIfNeeded() {
    const missingSenders = this.db
      .prepare(
        `SELECT prompt_id, channel_key, msg_json FROM dingtalk_pending_prompts
         WHERE sender_staff_id = ''`,
      )
      .all();
    if (missingSenders.length === 0) return;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const upd = this.db.prepare(
        `UPDATE dingtalk_pending_prompts SET sender_staff_id = ? WHERE prompt_id = ?`,
      );
      for (const r of missingSenders) {
        let parsed = {};
        try {
          parsed = JSON.parse(String(r.msg_json || '{}'));
        } catch {
          parsed = {};
        }
        let sk = String(parsed.hmStaffId || parsed.senderStaffId || '').trim();
        if (!sk && String(r.channel_key || '').startsWith('dm:')) {
          sk = String(r.channel_key).slice(3).trim();
        }
        upd.run(sk || 'unknown', String(r.prompt_id));
      }
      this.db.exec('COMMIT');
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {}
      throw err;
    }
  }

  /**
   * P1-R7-05: Backfill monotonic `prompt_seq` onto any existing `dingtalk_pending_prompts` rows
   * and align legacy `numeric_block_after_rowid` -> `numeric_block_after_prompt_seq` losslessly!
   */
  _backfillPromptSeqIfNeeded() {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const maxPromptSeq = Number(
        this.db.prepare('SELECT COALESCE(MAX(prompt_seq), 0) AS mx FROM dingtalk_pending_prompts').get()?.mx || 0,
      );
      const maxRowid = Number(
        this.db.prepare('SELECT COALESCE(MAX(rowid), 0) AS mx FROM dingtalk_pending_prompts').get()?.mx || 0,
      );
      const maxDisBlock = Number(
        this.db
          .prepare(
            `SELECT MAX(COALESCE(MAX(numeric_block_after_prompt_seq), 0), COALESCE(MAX(numeric_block_after_rowid), 0)) AS mx
             FROM dingtalk_disambiguation_pending`,
          )
          .get()?.mx || 0,
      );
      this.db.exec(`
        UPDATE dingtalk_disambiguation_pending
        SET numeric_block_after_prompt_seq = MAX(numeric_block_after_prompt_seq, numeric_block_after_rowid)
        WHERE numeric_block_after_rowid > 0 AND numeric_block_after_prompt_seq < numeric_block_after_rowid;
      `);

      const missing = this.db
        .prepare(
          `SELECT rowid AS _rowid, prompt_id FROM dingtalk_pending_prompts
           WHERE prompt_seq = 0
           ORDER BY rowid ASC`,
        )
        .all();
      let curMax = Math.max(
        Number(this.db.prepare(`SELECT value FROM dingtalk_counters WHERE name = 'prompt_seq'`).get()?.value || 0),
        maxPromptSeq,
      );
      if (missing.length > 0) {
        const upd = this.db.prepare(
          `UPDATE dingtalk_pending_prompts SET prompt_seq = ? WHERE prompt_id = ?`,
        );
        for (const r of missing) {
          const candidate = Math.max(Number(r._rowid || 0), curMax + 1);
          upd.run(candidate, String(r.prompt_id));
          curMax = candidate;
        }
      }
      this._advancePromptSeqCounterInTx(Math.max(curMax, maxRowid, maxDisBlock));
      this.db.exec('COMMIT');
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {}
      throw err;
    }
  }

  /**
   * P1-R8-05 Step 3: Run AFTER sender restoration AND `_migrateLegacyPendingPromptsIfNeeded()`:
   * - If ANY active disambiguation still has an unconfirmed `awaiting_prompt_ack` disambiguation prompt,
   *   keep `numeric_choice_blocked = 1` and `prompt_confirmed_at = 0`!
   * - ONLY when upgrading from a pre-Round-6 schema (`addedPromptConfirmedAtCol === true`) AND no pending
   *   prompt exists for that `(channel_key, sender_staff_id)` do we backfill `prompt_confirmed_at = created_at`.
   */
  _backfillDisambiguationPromptConfirmedAtIfNeeded(addedPromptConfirmedAtCol = false) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const activeRows = this.db
        .prepare(
          `SELECT channel_key, sender_staff_id, created_at, numeric_choice_blocked, prompt_confirmed_at
           FROM dingtalk_disambiguation_pending
           WHERE status = 'pending'`,
        )
        .all();
      if (activeRows.length === 0) {
        this.db.exec('COMMIT');
        return;
      }
      const hasPendingDisambigPrompt = this.db.prepare(
        `SELECT 1 AS hit FROM dingtalk_pending_prompts
         WHERE channel_key = ? AND sender_staff_id = ? AND status = 'awaiting_prompt_ack'
           AND (disambiguation_version > 0
                OR prompt_kind IN ('disambiguation_prompted', 'disambiguation_buffered', 'disambiguation_stale_reconfirm')
                OR terminal_event_status IN ('disambiguation_prompted', 'disambiguation_buffered', 'disambiguation_stale_reconfirm'))
         LIMIT 1`,
      );
      const markBlocked = this.db.prepare(
        `UPDATE dingtalk_disambiguation_pending
         SET numeric_choice_blocked = 1,
             prompt_confirmed_at = 0,
             prompt_confirmed_inbound_seq = 0
         WHERE channel_key = ? AND sender_staff_id = ? AND status = 'pending'`,
      );
      const markConfirmed = this.db.prepare(
        `UPDATE dingtalk_disambiguation_pending
         SET prompt_confirmed_at = CASE WHEN created_at > 0 THEN created_at ELSE 1 END
         WHERE channel_key = ? AND sender_staff_id = ? AND status = 'pending'`,
      );
      for (const row of activeRows) {
        const ck = String(row.channel_key);
        const sk = String(row.sender_staff_id);
        if (hasPendingDisambigPrompt.get(ck, sk)) {
          markBlocked.run(ck, sk);
        } else if (
          addedPromptConfirmedAtCol &&
          Number(row.numeric_choice_blocked || 0) === 0 &&
          Number(row.prompt_confirmed_at || 0) === 0
        ) {
          markConfirmed.run(ck, sk);
        }
      }
      this.db.exec('COMMIT');
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {}
      throw err;
    }
  }

  /**
   * P0-R6-01, P0-R7-01, P0-R8-01, P0-R8-02 & P1-R8-03:
   * 1. Upgrade legacy 2-key `(host_id, bot_id)` `dingtalk_main_timeline_leases` -> 3-key `(host_id, bot_id, scope_key)`.
   * 2. Enforce the unified deterministic invariant on ALL non-terminal `dingtalk_pending_deliveries`:
   *    - Effective shared-topic check: `using_existing_topic = 1 OR (topic_root_id != '' AND (sent_msg_id = '' OR topic_root_id != sent_msg_id))`
   *      (single-user main timeline `topic_root_id === sent_msg_id` has `using_existing_topic = 0` and is NEVER falsely blocked!).
   *    - For any shared-topic row with `scope_lease_verified = 0`:
   *      - `awaiting_dingtalk_ack` (or `expired_offline` with `reply_text != ''` / `expired_from_status = 'awaiting_dingtalk_ack'`)
   *        -> `status = 'unattributable_blocked'` + `topic:<root>` `draining` lease (preserves `reply_text` for manual audit, 0 auto-send!).
   *      - `posting_unknown` / `awaiting_reply` (or `expired_offline` from those stages)
   *        -> `sent_pending_on_post = 1` + `topic:<root>` `draining` lease!
   */
  _migrateLeasesTableIfNeeded(addedUsingExistingTopicCol = false) {
    const cols = this.db.prepare('PRAGMA table_info(dingtalk_main_timeline_leases)').all();
    const hasScopeKey = cols.some((c) => c.name === 'scope_key');
    const pkCols = cols
      .filter((c) => Number(c.pk) > 0)
      .sort((a, b) => Number(a.pk) - Number(b.pk))
      .map((c) => String(c.name));
    const expectedPk = ['host_id', 'bot_id', 'scope_key'];
    const pkMatches =
      pkCols.length === expectedPk.length && pkCols.every((name, idx) => name === expectedPk[idx]);
    const upgradedFromLegacyLeaseSchema = !(hasScopeKey && pkMatches);

    this.db.exec('BEGIN IMMEDIATE');
    try {
      const nowMs = Date.now();
      if (upgradedFromLegacyLeaseSchema) {
        const existingRows = this.db.prepare('SELECT * FROM dingtalk_main_timeline_leases').all();
        this.db.exec(`
          CREATE TABLE dingtalk_main_timeline_leases_v2 (
            host_id TEXT NOT NULL,
            bot_id TEXT NOT NULL,
            scope_key TEXT NOT NULL DEFAULT '__main__',
            owner_delivery_id TEXT NOT NULL,
            state TEXT NOT NULL DEFAULT 'active',
            baseline_msg_id TEXT NOT NULL DEFAULT '',
            sent_msg_id TEXT NOT NULL DEFAULT '',
            sent_thread TEXT NOT NULL DEFAULT '',
            acquired_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL,
            PRIMARY KEY (host_id, bot_id, scope_key)
          );
        `);
        const ins = this.db.prepare(
          `INSERT OR REPLACE INTO dingtalk_main_timeline_leases_v2
            (host_id, bot_id, scope_key, owner_delivery_id, state, baseline_msg_id, sent_msg_id, sent_thread, acquired_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        );
        for (const r of existingRows) {
          ins.run(
            String(r.host_id || '').trim().toLowerCase(),
            String(r.bot_id || ''),
            String(r.scope_key || MAIN_TIMELINE_SCOPE_KEY),
            String(r.owner_delivery_id || ''),
            String(r.state || 'active'),
            String(r.baseline_msg_id || ''),
            String(r.sent_msg_id || ''),
            String(r.sent_thread || ''),
            Number(r.acquired_at || nowMs),
            Number(r.updated_at || nowMs),
          );
        }
        this.db.exec(`
          DROP TABLE dingtalk_main_timeline_leases;
          ALTER TABLE dingtalk_main_timeline_leases_v2 RENAME TO dingtalk_main_timeline_leases;
        `);
      }

      if (addedUsingExistingTopicCol) {
        this.db.exec(`
          UPDATE dingtalk_pending_deliveries
          SET using_existing_topic = 1
          WHERE using_existing_topic = 0
            AND topic_root_id != ''
            AND (sent_msg_id = '' OR topic_root_id != sent_msg_id);
        `);
      }

      const unverifiedSharedTopicRows = this.db
        .prepare(
          `SELECT delivery_id, inbound_seq, host_id, bot_id, topic_root_id, sent_msg_id, sent_thread,
                  using_existing_topic, reply_text, status, expired_from_status
           FROM dingtalk_pending_deliveries
           WHERE scope_lease_verified = 0
             AND (
               status IN ('posting_unknown', 'awaiting_reply', 'awaiting_dingtalk_ack')
               OR (status IN ('expired_offline', 'delivering') AND (
                    expired_from_status IN ('posting_unknown', 'awaiting_reply', 'awaiting_dingtalk_ack')
                    OR reply_text != ''
                    OR sent_msg_id != ''
                    OR posting_started_at > 0
                  ))
             )
             AND topic_root_id != ''
             AND (
               using_existing_topic = 1
               OR sent_msg_id = ''
               OR topic_root_id != sent_msg_id
             )`,
        )
        .all();
      if (unverifiedSharedTopicRows.length > 0) {
        const markStrict = this.db.prepare(
          `UPDATE dingtalk_pending_deliveries
           SET using_existing_topic = 1,
               sent_pending_on_post = 1
           WHERE delivery_id = ?`,
        );
        const markAckBlocked = this.db.prepare(
          `UPDATE dingtalk_pending_deliveries
           SET using_existing_topic = 1,
               sent_pending_on_post = 1,
               status = 'unattributable_blocked',
               last_error = 'unverified_legacy_shared_topic_ack_blocked',
               claim_token = '',
               claimed_at = 0
           WHERE delivery_id = ?`,
        );
        const markInboundBlocked = this.db.prepare(
          `UPDATE dingtalk_inbound_events
           SET status = 'unattributable_blocked', processed_at = ?
           WHERE inbound_seq = ? AND status NOT IN ('processed', 'unattributable_blocked')`,
        );
        const findBotByTopic = this.db.prepare(
          `SELECT zp_bot_id FROM dingtalk_topics WHERE topic_root_id = ? AND zp_bot_id != '' LIMIT 1`,
        );
        const findBotBySess = this.db.prepare(
          `SELECT zp_bot_id FROM dingtalk_sessions WHERE topic_root_id = ? AND zp_bot_id != '' LIMIT 1`,
        );
        const insTopicDrain = this.db.prepare(
          `INSERT OR IGNORE INTO dingtalk_main_timeline_leases
            (host_id, bot_id, scope_key, owner_delivery_id, state, baseline_msg_id, sent_msg_id, sent_thread, acquired_at, updated_at)
           VALUES (?, ?, ?, ?, 'draining', '', ?, ?, ?, ?)`,
        );
        for (const r of unverifiedSharedTopicRows) {
          const isUnverifiedAck =
            String(r.status) === 'awaiting_dingtalk_ack' ||
            String(r.expired_from_status) === 'awaiting_dingtalk_ack' ||
            String(r.reply_text || '').trim() !== '';
          if (isUnverifiedAck) {
            markAckBlocked.run(String(r.delivery_id));
            if (Number(r.inbound_seq) > 0) {
              markInboundBlocked.run(nowMs, Number(r.inbound_seq));
            }
          } else {
            markStrict.run(String(r.delivery_id));
          }
          const h = String(r.host_id || '').trim().toLowerCase();
          const b =
            String(r.bot_id || '').trim() ||
            String(findBotByTopic.get(String(r.topic_root_id))?.zp_bot_id || '').trim() ||
            String(findBotBySess.get(String(r.topic_root_id))?.zp_bot_id || '').trim();
          if (b) {
            insTopicDrain.run(
              h,
              b,
              scopeKeyForTopic(r.topic_root_id),
              String(r.delivery_id),
              String(r.sent_msg_id || ''),
              String(r.sent_thread || ''),
              nowMs,
              nowMs,
            );
          }
        }
      }

      this.db.exec('COMMIT');
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {}
      throw err;
    }
  }

  /**
   * P1-R2-12: Rebuild legacy 3-column `dingtalk_topics` (from standalone `dingtalk-bridge`)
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
      this._ensureColumn(
        'dingtalk_disambiguation_pending',
        'version',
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
          version INTEGER NOT NULL DEFAULT 0,
          created_at INTEGER NOT NULL,
          expires_at INTEGER NOT NULL,
          status TEXT NOT NULL DEFAULT 'pending',
          PRIMARY KEY (channel_key, sender_staff_id)
        );
      `);
      const ins = this.db.prepare(
        `INSERT OR REPLACE INTO dingtalk_disambiguation_pending_v2
          (channel_key, sender_staff_id, sender_name, messages_json, options_json, displayed_max_sent_seq, version, created_at, expires_at, status)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending')`,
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
        const version = this._nextDisambiguationVersionInTx();
        ins.run(
          channelKey,
          inferredStaffId,
          senderName,
          JSON.stringify(messages),
          JSON.stringify(Array.isArray(options) ? options : []),
          0,
          version,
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

  /**
   * P1-R3-04: Deduplicate any historical duplicate non-zero `inbound_seq` rows BEFORE creating
   * `idx_pending_unique_inbound_seq`, preserving redundant rows in `dingtalk_pending_deliveries_dedup_archive`
   * and flipping their `inbound_seq` to `-rowid` so migration NEVER crashes on startup!
   */
  _dedupePendingDeliveriesInboundSeqIfNeeded() {
    const dupGroups = this.db
      .prepare(
        `SELECT inbound_seq FROM dingtalk_pending_deliveries
         WHERE inbound_seq > 0
         GROUP BY inbound_seq
         HAVING COUNT(*) > 1`,
      )
      .all();

    this.db.exec('BEGIN IMMEDIATE');
    try {
      const nowMs = Date.now();
      if (dupGroups.length > 0) {
        const archiveIns = this.db.prepare(
          `INSERT INTO dingtalk_pending_deliveries_dedup_archive
            (original_delivery_id, original_inbound_seq, host_id, channel_key, status, row_json, archived_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        );
        const demoteStmt = this.db.prepare(
          `UPDATE dingtalk_pending_deliveries
           SET inbound_seq = ?,
               status = 'deduped_migration',
               claim_token = '',
               claimed_at = 0,
               last_error = CASE WHEN last_error != '' THEN last_error || ' | deduped_migration' ELSE 'deduped_migration' END
           WHERE rowid = ?`,
        );
        for (const grp of dupGroups) {
          const rows = this.db
            .prepare(
              `SELECT rowid, * FROM dingtalk_pending_deliveries WHERE inbound_seq = ? ORDER BY rowid DESC`,
            )
            .all(Number(grp.inbound_seq));
          rows.sort((a, b) => {
            const rankDiff =
              (STATUS_PROGRESS_RANK[String(b.status)] || 0) -
              (STATUS_PROGRESS_RANK[String(a.status)] || 0);
            if (rankDiff !== 0) return rankDiff;
            return Number(b.rowid) - Number(a.rowid);
          });
          // Keep rows[0]; archive & safely demote all redundant copies
          for (let i = 1; i < rows.length; i += 1) {
            const r = rows[i];
            archiveIns.run(
              String(r.delivery_id),
              Number(r.inbound_seq),
              String(r.host_id || ''),
              String(r.channel_key || ''),
              String(r.status || ''),
              JSON.stringify(r),
              nowMs,
            );
            demoteStmt.run(-Number(r.rowid), Number(r.rowid));
          }
        }
      }

      // P1-R5-09: Clean up chained-upgrade (`b269dad -> a3e97f6 -> 401ab81`) archived/negative-seq duplicates
      // whose status remained schedulable (`pending`, `awaiting_dingtalk_ack`, etc.)!
      this.db.exec(`
        UPDATE dingtalk_pending_deliveries
        SET status = 'deduped_migration',
            claim_token = '',
            claimed_at = 0,
            last_error = CASE
              WHEN last_error LIKE '%deduped_migration%' THEN last_error
              WHEN last_error != '' THEN last_error || ' | deduped_migration'
              ELSE 'deduped_migration'
            END
        WHERE status != 'deduped_migration'
          AND (
            delivery_id IN (SELECT original_delivery_id FROM dingtalk_pending_deliveries_dedup_archive)
            OR inbound_seq < 0
          );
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
   * P0-R4-03: Migrate legacy `6ce058f` `dingtalk_main_timeline_barriers` into `draining` leases
   * AND fail-closed block any unfinished `6ce058f` deliveries marked `require_explicit_reply_to = 1`
   * so upgrading NEVER releases A's late unlinked reply into B!
   */
  _migrateLegacyBarriersAndExplicitFlagsIfNeeded() {
    const hasBarriersTable = Boolean(
      this.db
        .prepare(
          `SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'dingtalk_main_timeline_barriers'`,
        )
        .get(),
    );
    const deliveryCols = this.db.prepare('PRAGMA table_info(dingtalk_pending_deliveries)').all();
    const hasLegacyExplicitCol = deliveryCols.some((c) => c.name === 'require_explicit_reply_to');
    if (!hasBarriersTable && !hasLegacyExplicitCol) return;

    this.db.exec('BEGIN IMMEDIATE');
    try {
      const nowMs = Date.now();
      if (hasBarriersTable) {
        const barrierRows = this.db
          .prepare('SELECT * FROM dingtalk_main_timeline_barriers')
          .all();
        const insLease = this.db.prepare(
          `INSERT OR IGNORE INTO dingtalk_main_timeline_leases
            (host_id, bot_id, owner_delivery_id, state, baseline_msg_id, sent_msg_id, sent_thread, acquired_at, updated_at)
           VALUES (?, ?, ?, 'draining', '', ?, ?, ?, ?)`,
        );
        for (const b of barrierRows) {
          const h = String(b.host_id || '').trim().toLowerCase();
          const bot = String(b.bot_id || '').trim();
          if (!h || !bot) continue;
          insLease.run(
            h,
            bot,
            String(b.blocking_delivery_id || b.owner_delivery_id || `legacy-barrier-${h}`),
            String(b.blocking_sent_msg_id || ''),
            String(b.blocking_thread || ''),
            Number(b.created_at || nowMs),
            nowMs,
          );
        }
        this.db.exec('DROP TABLE dingtalk_main_timeline_barriers;');
      }

      if (hasLegacyExplicitCol) {
        // P0-R4-03 & P0-R5-02: Cover ALL non-terminal / requeueable statuses (including expired_offline & failed_permanent)!
        const flagged = this.db
          .prepare(
            `SELECT delivery_id, inbound_seq, host_id, bot_id, sent_msg_id, sent_thread, using_existing_topic
             FROM dingtalk_pending_deliveries
             WHERE require_explicit_reply_to = 1
               AND status NOT IN ('completed', 'deduped_migration', 'unattributable_blocked')`,
          )
          .all();
        const blockStmt = this.db.prepare(
          `UPDATE dingtalk_pending_deliveries
           SET status = 'unattributable_blocked',
               sent_pending_on_post = 1,
               claim_token = '',
               claimed_at = 0,
               last_error = CASE
                 WHEN last_error != '' THEN last_error || ' | migrated_legacy_require_explicit_reply_to_blocked'
                 ELSE 'migrated_legacy_require_explicit_reply_to_blocked'
               END
           WHERE delivery_id = ?`,
        );
        const blockEvStmt = this.db.prepare(
          `UPDATE dingtalk_inbound_events
           SET status = 'unattributable_blocked', processed_at = ?
           WHERE inbound_seq = ? AND status IN ('received', 'queued')`,
        );
        const ensureDrainingLease = this.db.prepare(
          `INSERT OR IGNORE INTO dingtalk_main_timeline_leases
            (host_id, bot_id, owner_delivery_id, state, baseline_msg_id, sent_msg_id, sent_thread, acquired_at, updated_at)
           VALUES (?, ?, ?, 'draining', '', ?, ?, ?, ?)`,
        );
        for (const row of flagged) {
          blockStmt.run(String(row.delivery_id));
          if (Number(row.inbound_seq) > 0) {
            blockEvStmt.run(nowMs, Number(row.inbound_seq));
          }
          if (
            Number(row.using_existing_topic || 0) === 0 &&
            String(row.host_id || '').trim() &&
            String(row.bot_id || '').trim()
          ) {
            ensureDrainingLease.run(
              String(row.host_id).trim().toLowerCase(),
              String(row.bot_id).trim(),
              String(row.delivery_id),
              String(row.sent_msg_id || ''),
              String(row.sent_thread || ''),
              nowMs,
              nowMs,
            );
          }
        }
      }
      this.db.exec('COMMIT');
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {}
      throw err;
    }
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
   * P1-R3-08: After `sent_seq` is backfilled, populate `option.sentSeq` and `displayed_max_sent_seq`
   * on migrated `1710716` / `b269dad` `dingtalk_disambiguation_pending` rows so confirming choice 2
   * does NOT leave `confirmed_sent_seq = 0` and regress back to choice 1's JD!
   */
  _backfillDisambiguationSentSeqIfNeeded() {
    const rows = this.db
      .prepare(
        `SELECT channel_key, sender_staff_id, options_json, version
         FROM dingtalk_disambiguation_pending
         WHERE status = 'pending' AND (displayed_max_sent_seq = 0 OR version = 0)`,
      )
      .all();
    if (rows.length === 0) return;

    this.db.exec('BEGIN IMMEDIATE');
    try {
      const findAskSeq = this.db.prepare(
        `SELECT sent_seq FROM dingtalk_outbound_asks WHERE ask_id = ?`,
      );
      const upd = this.db.prepare(
        `UPDATE dingtalk_disambiguation_pending
         SET options_json = ?, displayed_max_sent_seq = ?, version = ?
         WHERE channel_key = ? AND sender_staff_id = ?`,
      );
      for (const row of rows) {
        let options = [];
        try {
          options = JSON.parse(String(row.options_json || '[]'));
        } catch {
          options = [];
        }
        let maxSeq = 0;
        const enriched = (Array.isArray(options) ? options : []).map((opt) => {
          if (!opt || typeof opt !== 'object') return opt;
          let seq = Number(opt.sentSeq || 0);
          if (!seq && opt.askId) {
            const hit = findAskSeq.get(String(opt.askId));
            if (hit && Number(hit.sent_seq) > 0) {
              seq = Number(hit.sent_seq);
            }
          }
          if (seq > maxSeq) maxSeq = seq;
          return seq > 0 ? { ...opt, sentSeq: seq } : opt;
        });
        const ver = Number(row.version || 0) > 0 ? Number(row.version) : this._nextDisambiguationVersionInTx();
        upd.run(
          JSON.stringify(enriched),
          maxSeq,
          ver,
          String(row.channel_key),
          String(row.sender_staff_id),
        );
      }
      this.db.exec('COMMIT');
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {}
      throw err;
    }
  }

  /**
   * P1-R4-07 & P1-R5-10: Audit ALL `status = 'awaiting_prompt_ack'` disambiguation prompts on startup
   * (including positive versions misbound by `a3e97f6` during `6ce058f -> a3e97f6 -> 401ab81` upgrades!):
   * - If no active disambiguation exists -> supersede immediately (NEVER redeliver!).
   * - If active disambiguation exists -> keep/bind ONLY when BOTH version matches (0 or exact)
   *   AND rendered option lines match 100% verbatim; otherwise supersede stale prompt and rebuild
   *   a clean prompt bound to current active version (if no valid prompt exists yet for that version)!
   */
  _migrateLegacyPendingPromptsIfNeeded() {
    const pendingPrompts = this.db
      .prepare(
        `SELECT prompt_id, inbound_seq, channel_key, sender_staff_id, disambiguation_version, msg_json, title, markdown, prompt_kind, terminal_event_status, max_attempts
         FROM dingtalk_pending_prompts
         WHERE status = 'awaiting_prompt_ack'
           AND (disambiguation_version > 0
                OR prompt_kind IN ('disambiguation_prompted', 'disambiguation_buffered', 'disambiguation_stale_reconfirm')
                OR terminal_event_status IN ('disambiguation_prompted', 'disambiguation_buffered', 'disambiguation_stale_reconfirm'))`,
      )
      .all();
    if (pendingPrompts.length === 0) return;

    this.db.exec('BEGIN IMMEDIATE');
    try {
      const nowMs = Date.now();
      const getActiveDis = this.db.prepare(
        `SELECT version, options_json, expires_at FROM dingtalk_disambiguation_pending
         WHERE channel_key = ? AND sender_staff_id = ? AND status = 'pending'`,
      );
      const hasValidPromptForVersion = this.db.prepare(
        `SELECT prompt_id FROM dingtalk_pending_prompts
         WHERE channel_key = ? AND sender_staff_id = ? AND disambiguation_version = ?
           AND status IN ('awaiting_prompt_ack', 'completed')
         LIMIT 1`,
      );
      const bindPrompt = this.db.prepare(
        `UPDATE dingtalk_pending_prompts
         SET sender_staff_id = ?, disambiguation_version = ?
         WHERE prompt_id = ?`,
      );
      const supersedePrompt = this.db.prepare(
        `UPDATE dingtalk_pending_prompts
         SET status = 'superseded', last_error = ?, claim_token = '', claimed_at = 0
         WHERE prompt_id = ?`,
      );
      const supersedeEvent = this.db.prepare(
        `UPDATE dingtalk_inbound_events
         SET status = 'superseded', processed_at = ?
         WHERE inbound_seq = ? AND status = 'awaiting_prompt_ack'`,
      );
      const insertRebuilt = this.db.prepare(
        `INSERT INTO dingtalk_pending_prompts
          (prompt_id, prompt_seq, inbound_seq, channel_key, sender_staff_id, disambiguation_version, msg_json, title, markdown, prompt_kind, terminal_event_status, created_at, next_retry_at, attempts, max_attempts, last_error, status)
         VALUES (?, ?, 0, ?, ?, ?, ?, ?, ?, 'disambiguation_prompted', 'disambiguation_prompted', ?, 0, 0, ?, '', 'awaiting_prompt_ack')`,
      );
      const armRebuiltDisambig = this.db.prepare(
        `UPDATE dingtalk_disambiguation_pending
         SET numeric_choice_blocked = 1,
             numeric_block_after_prompt_seq = MAX(numeric_block_after_prompt_seq, ?),
             prompt_confirmed_inbound_seq = 0,
             prompt_confirmed_at = 0
         WHERE channel_key = ? AND sender_staff_id = ? AND status = 'pending' AND version = ?`,
      );

      const rebuildCandidates = [];

      for (const lp of pendingPrompts) {
        let senderKey = String(lp.sender_staff_id || '').trim();
        let parsedMsg = {};
        try {
          parsedMsg = JSON.parse(String(lp.msg_json || '{}'));
        } catch {
          parsedMsg = {};
        }
        if (!senderKey) {
          senderKey = String(parsedMsg.hmStaffId || parsedMsg.senderStaffId || '').trim();
          if (!senderKey && String(lp.channel_key || '').startsWith('dm:')) {
            senderKey = String(lp.channel_key).slice(3);
          }
          senderKey = senderKey || 'unknown';
        }
        const activeDis = getActiveDis.get(String(lp.channel_key), senderKey);
        if (!activeDis || Number(activeDis.expires_at || 0) < nowMs || Number(activeDis.version || 0) <= 0) {
          supersedePrompt.run('superseded_legacy_no_active_disambiguation', String(lp.prompt_id));
          if (Number(lp.inbound_seq) > 0) {
            supersedeEvent.run(nowMs, Number(lp.inbound_seq));
          }
          continue;
        }

        const lpVer = Number(lp.disambiguation_version || 0);
        const activeVer = Number(activeDis.version || 0);
        const versionCompatible = lpVer === 0 || lpVer === activeVer;

        let activeOptions = [];
        try {
          const parsed = JSON.parse(String(activeDis.options_json || '[]'));
          if (Array.isArray(parsed)) activeOptions = parsed;
        } catch {
          activeOptions = [];
        }
        const expectedOptionLines = activeOptions.map(
          (o, i) =>
            `${Number(o?.index || i + 1)}. ${o?.jobTitle || ''}（${o?.hrLabel || o?.hostId || ''}）｜${getDingTalkSceneLabel(o?.scene)}`,
        );
        const bridgeOptionLines = activeOptions.map(
          (o, i) =>
            `${Number(o?.index || i + 1)}. ${o?.jobTitle || ''}｜${getDingTalkSceneLabel(o?.scene)}`,
        );
        const allowBridgeFormat = activeOptions.every((o) => !String(o?.hrLabel || o?.hostId || '').trim());
        const actualOptionLines = String(lp.markdown || '')
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter((l) => /^\d+\.\s+/.test(l));
        const exactOptionsMatch =
          expectedOptionLines.length > 0 &&
          actualOptionLines.length === expectedOptionLines.length &&
          (expectedOptionLines.every((line, i) => actualOptionLines[i] === line) ||
            (allowBridgeFormat && bridgeOptionLines.every((line, i) => actualOptionLines[i] === line)));

        if (versionCompatible && exactOptionsMatch) {
          if (lpVer === 0 || String(lp.sender_staff_id || '').trim() !== senderKey) {
            bindPrompt.run(senderKey, activeVer, String(lp.prompt_id));
          }
        } else {
          supersedePrompt.run(
            versionCompatible
              ? 'superseded_legacy_options_mismatch'
              : 'superseded_legacy_version_mismatch',
            String(lp.prompt_id),
          );
          if (Number(lp.inbound_seq) > 0) {
            supersedeEvent.run(nowMs, Number(lp.inbound_seq));
          }
          if (expectedOptionLines.length > 0) {
            rebuildCandidates.push({
              channelKey: String(lp.channel_key),
              senderKey,
              activeVer,
              expectedOptionLines,
              parsedMsg,
              title: String(lp.title || 'AI寻聘bot'),
              maxAttempts: Number(lp.max_attempts || DEFAULT_MAX_DELIVERY_ATTEMPTS),
            });
          }
        }
      }

      // Rebuild clean current-version prompts AFTER all mismatched prompts have been superseded!
      for (const c of rebuildCandidates) {
        const alreadyHasCurrent = hasValidPromptForVersion.get(
          c.channelKey,
          c.senderKey,
          c.activeVer,
        );
        if (!alreadyHasCurrent) {
          const rebuiltMarkdown = [
            '您当前有多个招聘协作待回复，为避免同步给错误的招聘负责人或岗位，请直接回复对应序号（如 `1`）：',
            ...c.expectedOptionLines,
          ].join('\n');
          const rebuiltMsg = {
            ...c.parsedMsg,
            channelKey: c.channelKey,
            hmStaffId: c.parsedMsg.hmStaffId || c.senderKey,
            conversationType:
              c.parsedMsg.conversationType ||
              (c.channelKey.startsWith('group:') ? 'group' : 'dm'),
            conversationId: c.parsedMsg.conversationId || '',
          };
          const rebuiltSeq = this._nextPromptSeqInTx();
          insertRebuilt.run(
            `prm-mig-${randomUUID().slice(0, 10)}`,
            rebuiltSeq,
            c.channelKey,
            c.senderKey,
            c.activeVer,
            JSON.stringify(rebuiltMsg),
            c.title,
            rebuiltMarkdown,
            nowMs,
            c.maxAttempts,
          );
          armRebuiltDisambig.run(
            Math.max(0, rebuiltSeq - 1),
            c.channelKey,
            c.senderKey,
            c.activeVer,
          );
        }
      }
      this.db.exec('COMMIT');
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {}
      throw err;
    }
  }

  /**
   * P1-R5-08: When importing a standalone `dingtalk-bridge` SQLite DB into Cloud Hub,
   * reclaim any standalone-bridge pending events (`pending_retry`, `pending_post`, `posting_unknown`,
   * `awaiting_reply`, `awaiting_dingtalk_ack`) so ACKed messages NEVER vanish into a black hole!
   */
  _migrateStandaloneBridgeInboundEventsIfNeeded() {
    const bridgeEvents = this.db
      .prepare(
        `SELECT * FROM dingtalk_inbound_events
         WHERE status IN ('pending_retry', 'pending_post', 'posting_unknown', 'awaiting_reply', 'awaiting_dingtalk_ack')
         ORDER BY inbound_seq ASC`,
      )
      .all();
    const hasBridgePromptsTable = Boolean(
      this.db
        .prepare(
          `SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'dingtalk_bridge_pending_prompts'`,
        )
        .get(),
    );
    const hasBridgeLeasesTable = Boolean(
      this.db
        .prepare(
          `SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'dingtalk_bridge_main_timeline_leases'`,
        )
        .get(),
    );
    if (bridgeEvents.length === 0 && !hasBridgePromptsTable && !hasBridgeLeasesTable) return;

    this.db.exec('BEGIN IMMEDIATE');
    try {
      const nowMs = Date.now();
      const inboundCols = this.db.prepare('PRAGMA table_info(dingtalk_inbound_events)').all();
      const bridgeHasScopeVerifiedCol = inboundCols.some((c) => c.name === 'scope_lease_verified');

      const findAsksForChannel = this.db.prepare(
        `SELECT sent_seq, sent_at, opened_at FROM dingtalk_outbound_asks
         WHERE channel_key = ? AND sent_seq > 0`,
      );
      const resetToReceived = this.db.prepare(
        `UPDATE dingtalk_inbound_events
         SET status = 'received', ask_horizon_sent_seq = ?
         WHERE inbound_seq = ?`,
      );
      const markQueued = this.db.prepare(
        `UPDATE dingtalk_inbound_events
         SET status = 'queued'
         WHERE inbound_seq = ?`,
      );
      const markInboundBlocked = this.db.prepare(
        `UPDATE dingtalk_inbound_events
         SET status = 'unattributable_blocked', processed_at = ?
         WHERE inbound_seq = ?`,
      );
      const existingDelivery = this.db.prepare(
        `SELECT delivery_id FROM dingtalk_pending_deliveries WHERE inbound_seq = ? LIMIT 1`,
      );
      const findBotByTopic = this.db.prepare(
        `SELECT zp_bot_id FROM dingtalk_topics WHERE topic_root_id = ? AND zp_bot_id != '' LIMIT 1`,
      );
      const findBotBySess = this.db.prepare(
        `SELECT zp_bot_id FROM dingtalk_sessions WHERE topic_root_id = ? AND zp_bot_id != '' LIMIT 1`,
      );
      const insTopicDrainLease = this.db.prepare(
        `INSERT OR IGNORE INTO dingtalk_main_timeline_leases
          (host_id, bot_id, scope_key, owner_delivery_id, state, baseline_msg_id, sent_msg_id, sent_thread, acquired_at, updated_at)
         VALUES ('', ?, ?, ?, 'draining', '', ?, ?, ?, ?)`,
      );
      const insertDelivery = this.db.prepare(
        `INSERT OR IGNORE INTO dingtalk_pending_deliveries
          (delivery_id, inbound_seq, host_id, channel_key, msg_id, payload_json, envelope_text, scene, job_title, topic_root_id, ask_id, bot_id, sent_msg_id, sent_thread, using_existing_topic, scope_lease_verified, sent_pending_on_post, saw_unattributable_reply, confirmed_sent_seq, pre_post_tail_msg_id, posting_started_at, excluded_reply_ids_json, reply_msg_id, reply_text, created_at, next_retry_at, attempts, ack_attempts, max_attempts, last_error, status)
         VALUES (?, ?, '', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );

      for (const ev of bridgeEvents) {
        const seq = Number(ev.inbound_seq);
        const status = String(ev.status || '');
        const sentMsgId = String(ev.sent_msg_id || '').trim();
        const replyText = String(ev.reply_text || '').trim();
        const envelopeText = String(ev.envelope_text || '').trim();
        const hasCommittedRouting = status === 'pending_post' && Boolean(envelopeText);
        const isPostOrLater =
          status === 'posting_unknown' ||
          status === 'awaiting_reply' ||
          status === 'awaiting_dingtalk_ack' ||
          Boolean(sentMsgId) ||
          Boolean(replyText);

        if (isPostOrLater || hasCommittedRouting) {
          const confirmedSentSeq = Number(ev.confirmed_sent_seq || 0);
          const resolvedScene = normalizeStoredDingTalkScene(ev.resolved_scene, 'general_notice');
          const resolvedJobTitle = String(ev.resolved_job_title || '');
          const resolvedTopicRootId = String(ev.resolved_topic_root_id || '');
          const resolvedAskId = String(ev.resolved_ask_id || '');
          const prePostTailMsgId = String(ev.pre_post_tail_msg_id || '');
          let parsedMsg = {};
          try {
            parsedMsg = JSON.parse(String(ev.msg_json || '{}'));
          } catch {
            parsedMsg = {};
          }
          const effStaffId = String(
            ev.effective_sender_staff_id || parsedMsg.hmStaffId || ev.sender_staff_id || '',
          ).trim();
          const effName = String(ev.effective_sender_name || parsedMsg.hmName || '').trim();
          if (effStaffId) parsedMsg.hmStaffId = effStaffId;
          if (effName) parsedMsg.hmName = effName;

          const baseTargetStatus =
            replyText || status === 'awaiting_dingtalk_ack'
              ? 'awaiting_dingtalk_ack'
              : sentMsgId || status === 'awaiting_reply'
                ? 'awaiting_reply'
                : status === 'posting_unknown'
                  ? 'posting_unknown'
                  : 'pending';
          // P0-R8-01, P0-R8-02 & P1-R8-03: Unified deterministic shared-topic check!
          // Single-user main timeline (`topic_root_id === sent_msg_id` with `using_existing_topic = 0`) is NEVER misclassified!
          const effectiveUsingExistingTopic =
            Number(ev.using_existing_topic || 0) === 1 ||
            (Boolean(resolvedTopicRootId) && (!sentMsgId || resolvedTopicRootId !== sentMsgId));
          const rowScopeLeaseVerified =
            bridgeHasScopeVerifiedCol && Number(ev.scope_lease_verified || 0) === 1 ? 1 : 0;
          const isUnverifiedSharedTopic = effectiveUsingExistingTopic && rowScopeLeaseVerified === 0;
          const isUnverifiedSharedAck =
            isUnverifiedSharedTopic && baseTargetStatus === 'awaiting_dingtalk_ack';
          const isUnverifiedSharedInFlight =
            isUnverifiedSharedTopic &&
            (baseTargetStatus === 'posting_unknown' || baseTargetStatus === 'awaiting_reply');

          const targetStatus = isUnverifiedSharedAck ? 'unattributable_blocked' : baseTargetStatus;
          const dlvId = String(ev.delivery_id || '').trim() || `dlv-mig-${seq}-${randomUUID().slice(0, 8)}`;

          if (!existingDelivery.get(seq)) {
            const postingStartedAt =
              baseTargetStatus === 'posting_unknown' || sentMsgId ? Number(ev.received_at || nowMs) : 0;
            // P1-R8-06: Preserve bridge `next_retry_at`, `attempts`, `ack_attempts`, and `last_error` losslessly!
            insertDelivery.run(
              dlvId,
              seq,
              String(ev.channel_key || ''),
              String(ev.msg_id || ''),
              JSON.stringify(parsedMsg),
              envelopeText,
              resolvedScene,
              resolvedJobTitle,
              resolvedTopicRootId,
              resolvedAskId,
              String(ev.bot_id || ''),
              sentMsgId,
              String(ev.sent_thread || ''),
              effectiveUsingExistingTopic ? 1 : 0,
              rowScopeLeaseVerified,
              Number(ev.sent_pending_on_post || 0) || isUnverifiedSharedInFlight || isUnverifiedSharedAck ? 1 : 0,
              Number(ev.saw_unattributable_reply || 0) ? 1 : 0,
              confirmedSentSeq,
              prePostTailMsgId,
              postingStartedAt,
              String(ev.excluded_reply_ids_json || '[]'),
              String(ev.reply_msg_id || ''),
              replyText,
              Number(ev.received_at || nowMs),
              Number(ev.next_retry_at || 0),
              Number(ev.attempts || 0),
              Number(ev.ack_attempts || 0),
              DEFAULT_MAX_DELIVERY_ATTEMPTS,
              isUnverifiedSharedAck
                ? 'unverified_legacy_shared_topic_ack_blocked'
                : String(ev.last_error || ''),
              targetStatus,
            );
          }

          if (isUnverifiedSharedInFlight || isUnverifiedSharedAck) {
            const effBotId =
              String(ev.bot_id || '').trim() ||
              String(findBotByTopic.get(resolvedTopicRootId)?.zp_bot_id || '').trim() ||
              String(findBotBySess.get(resolvedTopicRootId)?.zp_bot_id || '').trim();
            if (effBotId && resolvedTopicRootId) {
              insTopicDrainLease.run(
                effBotId,
                scopeKeyForTopic(resolvedTopicRootId),
                dlvId,
                sentMsgId,
                String(ev.sent_thread || ''),
                Number(ev.received_at || nowMs),
                nowMs,
              );
            }
          }
          // P1-R6-08: Monotonically restore speaker/channel session & topic preserving `confirmed_sent_seq`
          // so follow-up messages after Cloud Hub import NEVER fall back to an older JD!
          if (confirmedSentSeq > 0 || resolvedAskId || resolvedTopicRootId) {
            const senderKey = effStaffId || 'unknown';
            const sessionPayload = {
              channelKey: String(ev.channel_key || ''),
              senderStaffId: senderKey,
              conversationType:
                parsedMsg.conversationType ||
                (String(ev.channel_key || '').startsWith('group:') ? 'group' : 'dm'),
              conversationId: String(parsedMsg.conversationId || ''),
              hmStaffId: effStaffId,
              hmName: effName,
              zpBotId: String(ev.bot_id || ''),
              topicRootId: resolvedTopicRootId,
              jobTitle: resolvedJobTitle,
              scene: resolvedScene,
              hostId: '',
              activeAskId: resolvedAskId,
              confirmedSentSeq,
              lastConfirmedAt: Number(ev.received_at || nowMs),
              inboundSeq: seq,
            };
            this._upsertSpeakerSessionInTx(sessionPayload, nowMs);
            if (sessionPayload.conversationType !== 'group') {
              this._upsertSessionInTx(sessionPayload, nowMs);
            }
            const importTopicKey = buildScopedTopicChannelKey(
              String(ev.channel_key || ''),
              effStaffId,
              sessionPayload.conversationType,
            );
            if (resolvedTopicRootId && importTopicKey) {
              this.db
                .prepare(
                  `INSERT OR IGNORE INTO dingtalk_topics (host_id, channel_key, scene, job_title, topic_root_id, zp_bot_id, updated_at)
                   VALUES ('', ?, ?, ?, ?, ?, ?)`,
                )
                .run(
                  importTopicKey,
                  resolvedScene,
                  resolvedJobTitle,
                  resolvedTopicRootId,
                  String(ev.bot_id || ''),
                  nowMs,
                );
            }
          }
          if (isUnverifiedSharedAck) {
            markInboundBlocked.run(nowMs, seq);
          } else {
            markQueued.run(seq);
          }
          continue;
        }

        // Not yet POSTed (`pending_retry` / `pending_post`): reclaim to `'received'` with strict horizon!
        const recAt = Number(ev.received_at || 0);
        const asks = findAsksForChannel.all(String(ev.channel_key || ''));
        let horizon = Number(ev.ask_horizon_sent_seq || 0);
        if (horizon === 0 && asks.length > 0) {
          if (recAt <= 0) {
            horizon = -1;
          } else {
            const anyMissingTs = asks.some((a) => {
              const ts = Number(a.opened_at || 0) > 0 ? Number(a.opened_at) : Number(a.sent_at || 0);
              return ts <= 0;
            });
            if (anyMissingTs) {
              horizon = -1;
            } else {
              let maxSeq = 0;
              for (const a of asks) {
                const ts = Number(a.opened_at || 0) > 0 ? Number(a.opened_at) : Number(a.sent_at || 0);
                if (ts <= recAt && Number(a.sent_seq) > maxSeq) maxSeq = Number(a.sent_seq);
              }
              horizon = maxSeq;
            }
          }
        }
        resetToReceived.run(horizon, seq);
      }

      if (hasBridgePromptsTable) {
        // P1-R7-05: Preserve continuous monotonic `prompt_seq` across bridge -> Hub migration so
        // `numeric_block_after_rowid` / `numeric_block_after_prompt_seq` thresholds NEVER deadlock at rowid=1!
        this.db.exec(`
          UPDATE dingtalk_disambiguation_pending
          SET numeric_block_after_prompt_seq = MAX(numeric_block_after_prompt_seq, numeric_block_after_rowid)
          WHERE numeric_block_after_rowid > 0 AND numeric_block_after_prompt_seq < numeric_block_after_rowid;
        `);
        const bPromptCols = this.db.prepare('PRAGMA table_info(dingtalk_bridge_pending_prompts)').all();
        const bHasPromptSeq = bPromptCols.some((c) => c.name === 'prompt_seq');
        const bMaxRowid = Number(
          this.db.prepare('SELECT COALESCE(MAX(rowid), 0) AS mx FROM dingtalk_bridge_pending_prompts').get()?.mx || 0,
        );
        const bMaxPromptSeq = bHasPromptSeq
          ? Number(
              this.db.prepare('SELECT COALESCE(MAX(prompt_seq), 0) AS mx FROM dingtalk_bridge_pending_prompts').get()?.mx || 0,
            )
          : 0;
        const maxDisBlock = Number(
          this.db
            .prepare(
              `SELECT MAX(COALESCE(MAX(numeric_block_after_prompt_seq), 0), COALESCE(MAX(numeric_block_after_rowid), 0)) AS mx
               FROM dingtalk_disambiguation_pending`,
            )
            .get()?.mx || 0,
        );
        const bridgePrompts = this.db
          .prepare(
            `SELECT rowid AS _rowid, * FROM dingtalk_bridge_pending_prompts
             WHERE status = 'awaiting_prompt_ack'
             ORDER BY rowid ASC`,
          )
          .all();
        const insPrompt = this.db.prepare(
          `INSERT OR IGNORE INTO dingtalk_pending_prompts
            (prompt_id, prompt_seq, inbound_seq, channel_key, sender_staff_id, disambiguation_version, msg_json, title, markdown, prompt_kind, terminal_event_status, created_at, next_retry_at, attempts, max_attempts, last_error, status)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, 'awaiting_prompt_ack')`,
        );
        const markPromptMig = this.db.prepare(
          `UPDATE dingtalk_bridge_pending_prompts SET status = 'migrated_to_hub' WHERE prompt_id = ?`,
        );
        let maxImportedSeq = Math.max(bMaxRowid, bMaxPromptSeq, maxDisBlock);
        for (const bp of bridgePrompts) {
          const term = String(bp.terminal_event_status || 'processed');
          const preservedSeq =
            bHasPromptSeq && Number(bp.prompt_seq || 0) > 0
              ? Number(bp.prompt_seq)
              : Number(bp._rowid || 0);
          if (preservedSeq > maxImportedSeq) maxImportedSeq = preservedSeq;
          insPrompt.run(
            String(bp.prompt_id),
            preservedSeq,
            Number(bp.inbound_seq || 0),
            String(bp.channel_key || ''),
            String(bp.sender_staff_id || ''),
            Number(bp.disambiguation_version || 0),
            String(bp.msg_json || '{}'),
            String(bp.title || 'AI寻聘bot'),
            String(bp.markdown || ''),
            String(bp.prompt_kind || term),
            term,
            Number(bp.created_at || nowMs),
            Number(bp.attempts || 0),
            Number(bp.max_attempts || DEFAULT_MAX_DELIVERY_ATTEMPTS),
            String(bp.last_error || ''),
          );
          markPromptMig.run(String(bp.prompt_id));
        }
        this._advancePromptSeqCounterInTx(maxImportedSeq);
      }

      if (hasBridgeLeasesTable) {
        const bridgeLeases = this.db
          .prepare('SELECT * FROM dingtalk_bridge_main_timeline_leases')
          .all();
        const insLease = this.db.prepare(
          `INSERT OR IGNORE INTO dingtalk_main_timeline_leases
            (host_id, bot_id, scope_key, owner_delivery_id, state, baseline_msg_id, sent_msg_id, sent_thread, acquired_at, updated_at)
           VALUES ('', ?, ?, ?, 'draining', '', ?, ?, ?, ?)`,
        );
        for (const bl of bridgeLeases) {
          if (!String(bl.bot_id || '').trim()) continue;
          insLease.run(
            String(bl.bot_id),
            String(bl.scope_key || MAIN_TIMELINE_SCOPE_KEY),
            String(bl.owner_delivery_id || 'bridge-legacy-lease'),
            String(bl.sent_msg_id || ''),
            String(bl.sent_thread || ''),
            Number(bl.acquired_at || nowMs),
            nowMs,
          );
        }
        this.db.exec('DELETE FROM dingtalk_bridge_main_timeline_leases;');
      }

      this.db.exec('COMMIT');
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {}
      throw err;
    }
  }

  /**
   * P1-R3-07 & P1-R4-06: Backfill `ask_horizon_sent_seq` ONLY when upgrading a legacy schema that lacked
   * the `ask_horizon_sent_seq` column! Already-upgraded DBs preserve legitimate `0` horizons verbatim!
   */
  _backfillInboundHorizonIfNeeded(addedAskHorizonCol) {
    if (!addedAskHorizonCol) return;
    const candidates = this.db
      .prepare(
        `SELECT inbound_seq, channel_key, received_at
         FROM dingtalk_inbound_events
         WHERE status = 'received' AND ask_horizon_sent_seq = 0`,
      )
      .all();
    if (candidates.length === 0) return;

    this.db.exec('BEGIN IMMEDIATE');
    try {
      const findAsksForChannel = this.db.prepare(
        `SELECT sent_seq, sent_at, opened_at, status
         FROM dingtalk_outbound_asks
         WHERE channel_key = ? AND sent_seq > 0`,
      );
      const upd = this.db.prepare(
        `UPDATE dingtalk_inbound_events SET ask_horizon_sent_seq = ? WHERE inbound_seq = ?`,
      );
      for (const ev of candidates) {
        const recAt = Number(ev.received_at || 0);
        const asks = findAsksForChannel.all(String(ev.channel_key));
        if (recAt <= 0) {
          if (asks.length > 0) {
            // Missing timestamp on legacy row -> fail closed (-1 sentinel), NEVER silently fall back to defaultHostId!
            upd.run(-1, Number(ev.inbound_seq));
          }
          continue;
        }
        // Fail closed (-1) if any ask lacks a reliable sent_at/opened_at timestamp so ordering vs received_at cannot be proven!
        const hasUntimestampedAsk = asks.some((a) => {
          const effectiveSentTs = Number(a.opened_at || 0) > 0 ? Number(a.opened_at) : Number(a.sent_at || 0);
          return effectiveSentTs <= 0;
        });
        if (hasUntimestampedAsk) {
          upd.run(-1, Number(ev.inbound_seq));
          continue;
        }
        let maxSeq = 0;
        for (const a of asks) {
          const effectiveSentTs = Number(a.opened_at || 0) > 0 ? Number(a.opened_at) : Number(a.sent_at || 0);
          if (effectiveSentTs <= recAt && Number(a.sent_seq) > maxSeq) {
            maxSeq = Number(a.sent_seq);
          }
        }
        if (maxSeq > 0) {
          upd.run(maxSeq, Number(ev.inbound_seq));
        }
      }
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
   * `awaiting_dingtalk_ack`, `awaiting_prompt_ack`, and `dingtalk_main_timeline_leases` cleanly!
   */
  recoverInterruptedDeliveries() {
    this.db.exec(`
      UPDATE dingtalk_pending_deliveries
      SET claim_token = '',
          claimed_at = 0,
          status = CASE
            WHEN status = 'delivering' AND reply_text != '' THEN 'awaiting_dingtalk_ack'
            WHEN status = 'delivering' AND sent_msg_id != '' THEN 'awaiting_reply'
            WHEN status = 'delivering' AND posting_started_at > 0 THEN 'posting_unknown'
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
    this.demoteOrphanActiveLeasesToDraining();
  }

  /**
   * P1-R6-06: Inspect all `state = 'active'` scope leases and transition any lease whose
   * owner delivery no longer exists or has reached a terminal state into `'draining'` so
   * the idle reconciler releases it cleanly without permanently blocking subsequent turns!
   */
  demoteOrphanActiveLeasesToDraining(nowMs = Date.now()) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const activeLeases = this.db
        .prepare(`SELECT * FROM dingtalk_main_timeline_leases WHERE state = 'active'`)
        .all();
      const findOwner = this.db.prepare(
        `SELECT status, sent_msg_id, sent_thread, posting_started_at FROM dingtalk_pending_deliveries WHERE delivery_id = ?`,
      );
      const toDraining = this.db.prepare(
        `UPDATE dingtalk_main_timeline_leases
         SET state = 'draining',
             sent_msg_id = CASE WHEN ? != '' THEN ? ELSE sent_msg_id END,
             sent_thread = CASE WHEN ? != '' THEN ? ELSE sent_thread END,
             updated_at = ?
         WHERE host_id = ? AND bot_id = ? AND scope_key = ? AND owner_delivery_id = ?`,
      );
      const delLease = this.db.prepare(
        `DELETE FROM dingtalk_main_timeline_leases
         WHERE host_id = ? AND bot_id = ? AND scope_key = ? AND owner_delivery_id = ?`,
      );
      for (const l of activeLeases) {
        const owner = findOwner.get(String(l.owner_delivery_id));
        const stillActive =
          Boolean(owner) &&
          ['pending', 'posting_unknown', 'awaiting_reply'].includes(String(owner.status));
        if (stillActive) continue;
        const neverPosted =
          Boolean(owner) &&
          !String(l.sent_msg_id || '') &&
          !String(owner.sent_msg_id || '') &&
          Number(owner.posting_started_at || 0) === 0;
        if (neverPosted) {
          delLease.run(l.host_id, l.bot_id, l.scope_key || MAIN_TIMELINE_SCOPE_KEY, l.owner_delivery_id);
        } else {
          const sm = String(owner?.sent_msg_id || l.sent_msg_id || '');
          const st = String(owner?.sent_thread || l.sent_thread || '');
          toDraining.run(
            sm,
            sm,
            st,
            st,
            nowMs,
            l.host_id,
            l.bot_id,
            l.scope_key || MAIN_TIMELINE_SCOPE_KEY,
            l.owner_delivery_id,
          );
        }
      }
      this.db.exec('COMMIT');
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {}
      throw err;
    }
  }

  /**
   * P1-R9-01: Materialize legacy `dingtalk_sessions` group rows that recorded `hm_staff_id`
   * into per-speaker `dingtalk_speaker_sessions` (`INSERT OR IGNORE`) so the original group
   * speaker keeps their host/scene/job/topic across upgrades without ever leaking to other members!
   */
  _backfillLegacyGroupSpeakerSessionsInTx() {
    this.db.exec(`
      INSERT OR IGNORE INTO dingtalk_speaker_sessions
        (channel_key, sender_staff_id, conversation_type, conversation_id, hm_name, zp_bot_id, topic_root_id, job_title, scene, host_id, active_ask_id, confirmed_sent_seq, last_confirmed_at, last_inbound_seq, status, updated_at)
      SELECT
        channel_key,
        hm_staff_id,
        conversation_type,
        conversation_id,
        hm_name,
        zp_bot_id,
        topic_root_id,
        job_title,
        scene,
        host_id,
        active_ask_id,
        confirmed_sent_seq,
        last_confirmed_at,
        last_inbound_seq,
        status,
        updated_at
      FROM dingtalk_sessions
      WHERE hm_staff_id != ''
        AND (conversation_type = 'group' OR channel_key LIKE 'group:%');
    `);
    this.db.exec(`
      INSERT OR IGNORE INTO dingtalk_topics
        (host_id, channel_key, scene, job_title, topic_root_id, zp_bot_id, updated_at)
      SELECT
        host_id,
        channel_key || '::speaker:' || hm_staff_id,
        scene,
        job_title,
        topic_root_id,
        zp_bot_id,
        updated_at
      FROM dingtalk_sessions
      WHERE hm_staff_id != ''
        AND hm_staff_id != 'unknown'
        AND topic_root_id != ''
        AND channel_key NOT LIKE '%::speaker:%'
        AND (conversation_type = 'group' OR channel_key LIKE 'group:%');
    `);
  }

  _backfillLegacyGroupSpeakerSessionsIfNeeded() {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this._backfillLegacyGroupSpeakerSessionsInTx();
      this.db.exec('COMMIT');
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {}
      throw err;
    }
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
      this._backfillLegacyGroupSpeakerSessionsInTx();
      this.db
        .prepare(`UPDATE dingtalk_pending_deliveries SET host_id = ? WHERE host_id = ''`)
        .run(target);

      const legacyLeases = this.db
        .prepare(`SELECT * FROM dingtalk_main_timeline_leases WHERE host_id = ''`)
        .all();
      for (const l of legacyLeases) {
        const sk = String(l.scope_key || MAIN_TIMELINE_SCOPE_KEY);
        this.db
          .prepare(
            `INSERT OR IGNORE INTO dingtalk_main_timeline_leases
              (host_id, bot_id, scope_key, owner_delivery_id, state, baseline_msg_id, sent_msg_id, sent_thread, acquired_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            target,
            l.bot_id,
            sk,
            l.owner_delivery_id,
            l.state,
            l.baseline_msg_id,
            l.sent_msg_id,
            l.sent_thread,
            l.acquired_at,
            l.updated_at,
          );
        this.db
          .prepare(`DELETE FROM dingtalk_main_timeline_leases WHERE host_id = '' AND bot_id = ? AND scope_key = ?`)
          .run(l.bot_id, sk);
      }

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

  // --- Persistent Timeline/Topic Scope Leases (P0-R3-01, P0-R3-02, P1-R3-03, P0-R6-01, P1-R6-06) ---

  _mapLeaseRow(row) {
    if (!row) return null;
    return {
      hostId: String(row.host_id),
      botId: String(row.bot_id),
      scopeKey: String(row.scope_key || MAIN_TIMELINE_SCOPE_KEY),
      ownerDeliveryId: String(row.owner_delivery_id),
      state: String(row.state || 'active'),
      baselineMsgId: String(row.baseline_msg_id || ''),
      sentMsgId: String(row.sent_msg_id || ''),
      sentThread: String(row.sent_thread || ''),
      acquiredAt: Number(row.acquired_at || 0),
      updatedAt: Number(row.updated_at || 0),
    };
  }

  getMainTimelineLease(hostId, botId, scopeKey = MAIN_TIMELINE_SCOPE_KEY) {
    const sk = String(scopeKey || MAIN_TIMELINE_SCOPE_KEY);
    const row = this.db
      .prepare(
        `SELECT * FROM dingtalk_main_timeline_leases WHERE host_id = ? AND bot_id = ? AND scope_key = ?`,
      )
      .get(String(hostId || '').trim().toLowerCase(), String(botId || ''), sk);
    return this._mapLeaseRow(row);
  }

  listDrainingMainTimelineLeases() {
    return this.db
      .prepare(`SELECT * FROM dingtalk_main_timeline_leases WHERE state = 'draining'`)
      .all()
      .map((r) => this._mapLeaseRow(r))
      .filter(Boolean);
  }

  /**
   * Atomically acquire or verify ownership of `(hostId, botId, scopeKey)` lease BEFORE POST.
   */
  tryAcquireMainTimelineLease(
    hostId,
    botId,
    deliveryId,
    nowMs = Date.now(),
    scopeKey = MAIN_TIMELINE_SCOPE_KEY,
  ) {
    const normHost = String(hostId || '').trim().toLowerCase();
    const normBot = String(botId || '');
    const normOwner = String(deliveryId || '');
    const sk = String(scopeKey || MAIN_TIMELINE_SCOPE_KEY);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const row = this.db
        .prepare(
          `SELECT * FROM dingtalk_main_timeline_leases WHERE host_id = ? AND bot_id = ? AND scope_key = ?`,
        )
        .get(normHost, normBot, sk);
      if (!row) {
        this.db
          .prepare(
            `INSERT INTO dingtalk_main_timeline_leases
              (host_id, bot_id, scope_key, owner_delivery_id, state, baseline_msg_id, sent_msg_id, sent_thread, acquired_at, updated_at)
             VALUES (?, ?, ?, ?, 'active', '', '', '', ?, ?)`,
          )
          .run(normHost, normBot, sk, normOwner, nowMs, nowMs);
        const created = this.db
          .prepare(
            `SELECT * FROM dingtalk_main_timeline_leases WHERE host_id = ? AND bot_id = ? AND scope_key = ?`,
          )
          .get(normHost, normBot, sk);
        this.db.exec('COMMIT');
        return { acquired: true, lease: this._mapLeaseRow(created) };
      }
      if (String(row.owner_delivery_id) === normOwner) {
        this.db.exec('COMMIT');
        return { acquired: true, lease: this._mapLeaseRow(row) };
      }
      // Another delivery owns this lease: check if owner is still active vs terminal/draining
      const ownerRow = this.db
        .prepare(
          `SELECT status, sent_msg_id, sent_thread FROM dingtalk_pending_deliveries WHERE delivery_id = ?`,
        )
        .get(String(row.owner_delivery_id));
      const ownerStillActive =
        String(row.state) === 'active' &&
        Boolean(ownerRow) &&
        ['pending', 'posting_unknown', 'awaiting_reply'].includes(String(ownerRow.status));
      if (ownerStillActive) {
        this.db.exec('COMMIT');
        return { acquired: false, reason: 'active_owner', lease: this._mapLeaseRow(row) };
      }
      // Owner is terminal or already draining -> ensure lease is marked `draining` so idle-reconciler can release it!
      if (String(row.state) !== 'draining') {
        this.db
          .prepare(
            `UPDATE dingtalk_main_timeline_leases
             SET state = 'draining',
                 sent_msg_id = CASE WHEN ? != '' THEN ? ELSE sent_msg_id END,
                 sent_thread = CASE WHEN ? != '' THEN ? ELSE sent_thread END,
                 updated_at = ?
             WHERE host_id = ? AND bot_id = ? AND scope_key = ?`,
          )
          .run(
            String(ownerRow?.sent_msg_id || ''),
            String(ownerRow?.sent_msg_id || ''),
            String(ownerRow?.sent_thread || ''),
            String(ownerRow?.sent_thread || ''),
            nowMs,
            normHost,
            normBot,
            sk,
          );
      }
      const updated = this.db
        .prepare(
          `SELECT * FROM dingtalk_main_timeline_leases WHERE host_id = ? AND bot_id = ? AND scope_key = ?`,
        )
        .get(normHost, normBot, sk);
      this.db.exec('COMMIT');
      return { acquired: false, reason: 'draining', lease: this._mapLeaseRow(updated) };
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {}
      throw err;
    }
  }

  updateMainTimelineLeaseMeta(
    hostId,
    botId,
    ownerDeliveryId,
    { baselineMsgId, sentMsgId, sentThread },
    nowMs = Date.now(),
    scopeKey = MAIN_TIMELINE_SCOPE_KEY,
  ) {
    const sk = String(scopeKey || MAIN_TIMELINE_SCOPE_KEY);
    this.db
      .prepare(
        `UPDATE dingtalk_main_timeline_leases
         SET baseline_msg_id = CASE WHEN ? != '' THEN ? ELSE baseline_msg_id END,
             sent_msg_id = CASE WHEN ? != '' THEN ? ELSE sent_msg_id END,
             sent_thread = CASE WHEN ? != '' THEN ? ELSE sent_thread END,
             updated_at = ?
         WHERE host_id = ? AND bot_id = ? AND scope_key = ? AND owner_delivery_id = ?`,
      )
      .run(
        String(baselineMsgId || ''),
        String(baselineMsgId || ''),
        String(sentMsgId || ''),
        String(sentMsgId || ''),
        String(sentThread || ''),
        String(sentThread || ''),
        nowMs,
        String(hostId || '').trim().toLowerCase(),
        String(botId || ''),
        sk,
        String(ownerDeliveryId || ''),
      );
  }

  markMainTimelineLeaseDraining(
    hostId,
    botId,
    ownerDeliveryId,
    { sentMsgId = '', sentThread = '' } = {},
    nowMs = Date.now(),
    scopeKey = MAIN_TIMELINE_SCOPE_KEY,
  ) {
    const sk = String(scopeKey || MAIN_TIMELINE_SCOPE_KEY);
    this.db
      .prepare(
        `UPDATE dingtalk_main_timeline_leases
         SET state = 'draining',
             sent_msg_id = CASE WHEN ? != '' THEN ? ELSE sent_msg_id END,
             sent_thread = CASE WHEN ? != '' THEN ? ELSE sent_thread END,
             updated_at = ?
         WHERE host_id = ? AND bot_id = ? AND scope_key = ? AND owner_delivery_id = ?`,
      )
      .run(
        String(sentMsgId || ''),
        String(sentMsgId || ''),
        String(sentThread || ''),
        String(sentThread || ''),
        nowMs,
        String(hostId || '').trim().toLowerCase(),
        String(botId || ''),
        sk,
        String(ownerDeliveryId || ''),
      );
  }

  releaseMainTimelineLease(
    hostId,
    botId,
    expectedOwnerDeliveryId = null,
    scopeKey = MAIN_TIMELINE_SCOPE_KEY,
  ) {
    const normHost = String(hostId || '').trim().toLowerCase();
    const normBot = String(botId || '');
    const sk = String(scopeKey || MAIN_TIMELINE_SCOPE_KEY);
    if (expectedOwnerDeliveryId) {
      this.db
        .prepare(
          `DELETE FROM dingtalk_main_timeline_leases
           WHERE host_id = ? AND bot_id = ? AND scope_key = ? AND owner_delivery_id = ?`,
        )
        .run(normHost, normBot, sk, String(expectedOwnerDeliveryId));
      return;
    }
    this.db
      .prepare(
        `DELETE FROM dingtalk_main_timeline_leases WHERE host_id = ? AND bot_id = ? AND scope_key = ?`,
      )
      .run(normHost, normBot, sk);
  }

  releaseDrainingAndAcquireMainTimelineLease(
    hostId,
    botId,
    expectedDrainingOwnerId,
    newOwnerId,
    nowMs = Date.now(),
    scopeKey = MAIN_TIMELINE_SCOPE_KEY,
  ) {
    const normHost = String(hostId || '').trim().toLowerCase();
    const normBot = String(botId || '');
    const sk = String(scopeKey || MAIN_TIMELINE_SCOPE_KEY);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const del = this.db
        .prepare(
          `DELETE FROM dingtalk_main_timeline_leases
           WHERE host_id = ? AND bot_id = ? AND scope_key = ? AND owner_delivery_id = ? AND state = 'draining'`,
        )
        .run(normHost, normBot, sk, String(expectedDrainingOwnerId));
      if (Number(del.changes) === 0) {
        const cur = this.db
          .prepare(
            `SELECT * FROM dingtalk_main_timeline_leases WHERE host_id = ? AND bot_id = ? AND scope_key = ?`,
          )
          .get(normHost, normBot, sk);
        if (cur && String(cur.owner_delivery_id) !== String(newOwnerId)) {
          this.db.exec('COMMIT');
          return { acquired: false, lease: this._mapLeaseRow(cur) };
        }
      }
      this.db
        .prepare(
          `INSERT OR REPLACE INTO dingtalk_main_timeline_leases
            (host_id, bot_id, scope_key, owner_delivery_id, state, baseline_msg_id, sent_msg_id, sent_thread, acquired_at, updated_at)
           VALUES (?, ?, ?, ?, 'active', '', '', '', ?, ?)`,
        )
        .run(normHost, normBot, sk, String(newOwnerId), nowMs, nowMs);
      const created = this.db
        .prepare(
          `SELECT * FROM dingtalk_main_timeline_leases WHERE host_id = ? AND bot_id = ? AND scope_key = ?`,
        )
        .get(normHost, normBot, sk);
      this.db.exec('COMMIT');
      return { acquired: true, lease: this._mapLeaseRow(created) };
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {}
      throw err;
    }
  }

  /**
   * Persist an incoming callback event BEFORE ACKing DingTalk Stream, AND freeze
   * `ask_horizon_sent_seq`, `received_numeric_blocked`, and `received_disambiguation_version`
   * at receipt time (P1-R2-06, P1-R6-02).
   */
  recordInboundEvent(msg, nowMs = Date.now(), { hasOlderInFlight = false } = {}) {
    const cleanMsgId = String(msg?.msgId || '').trim() || `anon-${randomUUID()}`;
    const channelKey = String(msg?.channelKey || '');
    const senderKey = String(msg?.hmStaffId || 'unknown').trim() || 'unknown';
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

      const horizonRow = this.db
        .prepare(
          `SELECT COALESCE(MAX(sent_seq), 0) AS max_seq
           FROM dingtalk_outbound_asks
           WHERE channel_key = ? AND sent_seq > 0`,
        )
        .get(channelKey);
      const askHorizonSentSeq = Number(horizonRow?.max_seq ?? 0);

      // P1-R6-02, P1-R7-03 & P1-R8-04: Freeze receipt-time disambiguation version & numeric-block status,
      // including recently consumed menus (`status = 'consumed'` within `expires_at`) when text begins with a menu index!
      const activeDis = this.db
        .prepare(
          `SELECT status, version, options_json, numeric_choice_blocked, prompt_confirmed_at, expires_at
           FROM dingtalk_disambiguation_pending
           WHERE channel_key = ? AND sender_staff_id = ? AND status IN ('pending', 'consumed')`,
        )
        .get(channelKey, senderKey);
      const disValidAtReceipt = Boolean(activeDis) && Number(activeDis.expires_at || 0) >= nowMs;
      const isPendingAtReceipt = disValidAtReceipt && String(activeDis.status) === 'pending';
      let isConsumedMenuRefAtReceipt = false;
      if (disValidAtReceipt && String(activeDis.status) === 'consumed') {
        let optLen = 0;
        try {
          const parsedOpts = JSON.parse(String(activeDis.options_json || '[]'));
          if (Array.isArray(parsedOpts)) optLen = parsedOpts.length;
        } catch {}
        if (optLen > 0 && parseDisambiguationOptionPrefix(msg?.text, optLen)) {
          isConsumedMenuRefAtReceipt = true;
        }
      }
      const receivedDisambigVersion =
        isPendingAtReceipt || isConsumedMenuRefAtReceipt ? Number(activeDis.version || 0) : 0;
      const receivedNumericBlocked =
        isPendingAtReceipt &&
        (Number(activeDis.numeric_choice_blocked || 0) === 1 ||
          Number(activeDis.prompt_confirmed_at || 0) <= 0 ||
          Boolean(hasOlderInFlight))
          ? 1
          : 0;

      const info = this.db
        .prepare(
          `INSERT INTO dingtalk_inbound_events
            (msg_id, channel_key, sender_staff_id, msg_json, ask_horizon_sent_seq, received_numeric_blocked, received_disambiguation_version, status, received_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, 'received', ?)`,
        )
        .run(
          cleanMsgId,
          channelKey,
          String(msg?.hmStaffId || ''),
          JSON.stringify(msg || {}),
          askHorizonSentSeq,
          receivedNumericBlocked,
          receivedDisambigVersion,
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
        receivedNumericBlocked: receivedNumericBlocked === 1,
        receivedDisambiguationVersion: receivedDisambigVersion,
        status: 'received',
      };
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {}
      throw err;
    }
  }

  _mapInboundEventRow(row) {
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
      receivedNumericBlocked: Number(row.received_numeric_blocked || 0) === 1,
      receivedDisambiguationVersion: Number(row.received_disambiguation_version || 0),
      status: String(row.status),
      msg,
      receivedAt: Number(row.received_at),
    };
  }

  getInboundEvent(inboundSeq) {
    if (!inboundSeq) return null;
    const row = this.db
      .prepare('SELECT * FROM dingtalk_inbound_events WHERE inbound_seq = ?')
      .get(inboundSeq);
    return this._mapInboundEventRow(row);
  }

  getOldestUnprocessedInboundEventForChannel(channelKey) {
    const row = this.db
      .prepare(
        `SELECT * FROM dingtalk_inbound_events
         WHERE channel_key = ? AND status = 'received'
         ORDER BY inbound_seq ASC LIMIT 1`,
      )
      .get(channelKey);
    return this._mapInboundEventRow(row);
  }

  listChannelsWithUnprocessedInboundEvents() {
    return this.db
      .prepare(
        `SELECT DISTINCT channel_key FROM dingtalk_inbound_events
         WHERE status = 'received'
         ORDER BY inbound_seq ASC`,
      )
      .all()
      .map((r) => String(r.channel_key));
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
      .map((row) => this._mapInboundEventRow(row))
      .filter(Boolean);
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
    const openedAt = status === 'open' || status === 'replied' ? nowMs : 0;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const sentSeq = status === 'open' || status === 'replied' ? this._nextAskSentSeqInTx() : 0;
      this.db
        .prepare(
          `INSERT INTO dingtalk_outbound_asks
            (ask_id, host_id, hr_label, channel_key, target_type, target_id, job_title, scene, questions_json, topic_root_id, created_at, sent_at, opened_at, sent_seq, status)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
          nowMs,
          openedAt,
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
          (ask_id, host_id, hr_label, channel_key, target_type, target_id, job_title, scene, questions_json, topic_root_id, created_at, sent_at, opened_at, sent_seq, status)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, 'sending')`,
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

  finalizeOutboundAskReservation(reservedAskIds, nowMs = Date.now()) {
    if (!Array.isArray(reservedAskIds) || reservedAskIds.length === 0) return [];
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const stmt = this.db.prepare(
        `UPDATE dingtalk_outbound_asks
         SET status = 'open', sent_seq = ?, opened_at = ?, sent_at = ?
         WHERE ask_id = ? AND status = 'sending'`,
      );
      const assigned = [];
      for (const id of reservedAskIds) {
        const sentSeq = this._nextAskSentSeqInTx();
        const res = stmt.run(sentSeq, nowMs, nowMs, id);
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
    if (session.conversationType !== 'group') {
      this._upsertSessionInTx(session, nowMs);
    }
    return out;
  }

  /**
   * P1-R3-09: Supersede all older pending disambiguation prompts for `(channelKey, senderKey)` inside the current tx!
   */
  _supersedeDisambiguationPromptsInTx(channelKey, senderKey, keepVersion = 0, nowMs = Date.now()) {
    const oldPrompts = keepVersion > 0
      ? this.db
          .prepare(
            `SELECT prompt_id, inbound_seq FROM dingtalk_pending_prompts
             WHERE channel_key = ? AND sender_staff_id = ?
               AND disambiguation_version > 0 AND disambiguation_version != ?
               AND status = 'awaiting_prompt_ack'`,
          )
          .all(channelKey, senderKey, keepVersion)
      : this.db
          .prepare(
            `SELECT prompt_id, inbound_seq FROM dingtalk_pending_prompts
             WHERE channel_key = ? AND sender_staff_id = ?
               AND disambiguation_version > 0
               AND status = 'awaiting_prompt_ack'`,
          )
          .all(channelKey, senderKey);

    const updPrompt = this.db.prepare(
      `UPDATE dingtalk_pending_prompts
       SET status = 'superseded', last_error = 'superseded_by_newer_disambiguation', claim_token = '', claimed_at = 0
       WHERE prompt_id = ?`,
    );
    const updEvent = this.db.prepare(
      `UPDATE dingtalk_inbound_events SET status = 'superseded', processed_at = ? WHERE inbound_seq = ? AND status = 'awaiting_prompt_ack'`,
    );
    for (const p of oldPrompts) {
      updPrompt.run(String(p.prompt_id));
      if (Number(p.inbound_seq) > 0) {
        updEvent.run(nowMs, Number(p.inbound_seq));
      }
    }
  }

  _saveDisambiguationInTx(
    channelKey,
    senderStaffId,
    senderName,
    messages,
    options,
    ttlMs = DEFAULT_DISAMBIGUATION_TTL_MS,
    nowMs = Date.now(),
    displayedMaxSentSeq = 0,
    preserveNumericBlock = false,
  ) {
    const senderKey = String(senderStaffId || 'unknown').trim() || 'unknown';
    const computedMax = Math.max(
      Number(displayedMaxSentSeq || 0),
      ...(Array.isArray(options) ? options.map((o) => Number(o?.sentSeq || 0)) : [0]),
    );
    // P1-R7-03 & P1-R7-05: EVERY newly created or version-bumped disambiguation starts with
    // `numeric_choice_blocked = 1`, `prompt_confirmed_at = 0`, and `numeric_block_after_prompt_seq = currentPromptSeq`
    // so bare numeric replies are strictly rejected until DingTalk confirms delivery of THIS version's card!
    let prevBlockSeq = 0;
    if (preserveNumericBlock) {
      const prevRow = this.db
        .prepare(
          `SELECT numeric_block_after_prompt_seq, numeric_block_after_rowid FROM dingtalk_disambiguation_pending
           WHERE channel_key = ? AND sender_staff_id = ? AND status = 'pending'`,
        )
        .get(channelKey, senderKey);
      prevBlockSeq = Math.max(
        Number(prevRow?.numeric_block_after_prompt_seq || 0),
        Number(prevRow?.numeric_block_after_rowid || 0),
      );
    }
    const numericBlocked = 1;
    const numericBlockAfterPromptSeq = Math.max(prevBlockSeq, this._currentPromptSeqInTx());
    const version = this._nextDisambiguationVersionInTx();
    this.db
      .prepare(
        `INSERT INTO dingtalk_disambiguation_pending
          (channel_key, sender_staff_id, sender_name, messages_json, options_json, displayed_max_sent_seq, version, numeric_choice_blocked, numeric_block_after_rowid, numeric_block_after_prompt_seq, prompt_confirmed_inbound_seq, prompt_confirmed_at, chosen_index, consumed_at, created_at, expires_at, status)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, 0, 0, 0, 0, ?, ?, 'pending')
         ON CONFLICT(channel_key, sender_staff_id) DO UPDATE SET
           sender_name = CASE WHEN excluded.sender_name != '' THEN excluded.sender_name ELSE dingtalk_disambiguation_pending.sender_name END,
           messages_json = excluded.messages_json,
           options_json = excluded.options_json,
           displayed_max_sent_seq = excluded.displayed_max_sent_seq,
           version = excluded.version,
           numeric_choice_blocked = excluded.numeric_choice_blocked,
           numeric_block_after_rowid = 0,
           numeric_block_after_prompt_seq = excluded.numeric_block_after_prompt_seq,
           prompt_confirmed_inbound_seq = 0,
           prompt_confirmed_at = 0,
           chosen_index = 0,
           consumed_at = 0,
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
        version,
        numericBlocked,
        numericBlockAfterPromptSeq,
        nowMs,
        nowMs + ttlMs,
      );
    this._supersedeDisambiguationPromptsInTx(channelKey, senderKey, version, nowMs);
    return version;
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
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const version = this._saveDisambiguationInTx(
        channelKey,
        senderStaffId,
        senderName,
        messages,
        options,
        ttlMs,
        nowMs,
        displayedMaxSentSeq,
      );
      this.db.exec('COMMIT');
      return version;
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {}
      throw err;
    }
  }

  getDisambiguationState(channelKey, senderStaffId, nowMs = Date.now()) {
    const senderKey = String(senderStaffId || 'unknown').trim() || 'unknown';
    const row = this.db
      .prepare(
        `SELECT * FROM dingtalk_disambiguation_pending WHERE channel_key = ? AND sender_staff_id = ?`,
      )
      .get(channelKey, senderKey);
    if (!row) return { state: 'none', record: null };
    // P1-R8-04: Retain recently consumed menus until `expires_at` so rapid follow-up numbered choices
    // ("2 给A的岗位要求") are intercepted instead of silently falling through to B,
    // while keeping `state: 'none'` backward compatible for callers checking active vs none!
    if (String(row.status) === 'consumed') {
      if (Number(row.expires_at) < nowMs) {
        return { state: 'none', record: null, consumedRecord: null };
      }
      try {
        const options = JSON.parse(String(row.options_json || '[]'));
        return {
          state: 'none',
          record: null,
          consumedRecord: {
            channelKey: String(row.channel_key),
            senderStaffId: String(row.sender_staff_id),
            senderName: String(row.sender_name || ''),
            options: Array.isArray(options) ? options : [],
            version: Number(row.version || 0),
            chosenIndex: Number(row.chosen_index || 0),
            consumedAt: Number(row.consumed_at || 0),
            createdAt: Number(row.created_at),
            expiresAt: Number(row.expires_at),
          },
        };
      } catch {
        return { state: 'none', record: null, consumedRecord: null };
      }
    }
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
          version: Number(row.version || 0),
          numericChoiceBlocked: Number(row.numeric_choice_blocked || 0) === 1,
          numericBlockAfterRowid: Number(row.numeric_block_after_rowid || 0),
          numericBlockAfterPromptSeq: Math.max(
            Number(row.numeric_block_after_prompt_seq || 0),
            Number(row.numeric_block_after_rowid || 0),
          ),
          promptConfirmedInboundSeq: Number(row.prompt_confirmed_inbound_seq || 0),
          promptConfirmedAt: Number(row.prompt_confirmed_at || 0),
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

  _clearDisambiguationInTx(
    channelKey,
    senderStaffId = null,
    nowMs = Date.now(),
    { consume = false, chosenIndex = 0 } = {},
  ) {
    if (senderStaffId !== null && senderStaffId !== undefined) {
      const senderKey = String(senderStaffId || 'unknown').trim() || 'unknown';
      if (consume) {
        // P1-R8-04: Soft-consume instead of physical DELETE so rapid follow-up numbered choices within `expires_at`
        // cannot silently bypass stale-menu detection!
        this.db
          .prepare(
            `UPDATE dingtalk_disambiguation_pending
             SET status = 'consumed',
                 chosen_index = ?,
                 consumed_at = ?,
                 numeric_choice_blocked = 0
             WHERE channel_key = ? AND sender_staff_id = ? AND status = 'pending'`,
          )
          .run(Number(chosenIndex || 0), nowMs, channelKey, senderKey);
      } else {
        this.db
          .prepare(
            'DELETE FROM dingtalk_disambiguation_pending WHERE channel_key = ? AND sender_staff_id = ?',
          )
          .run(channelKey, senderKey);
      }
      this._supersedeDisambiguationPromptsInTx(channelKey, senderKey, 0, nowMs);
      return;
    }
    this.db
      .prepare('DELETE FROM dingtalk_disambiguation_pending WHERE channel_key = ?')
      .run(channelKey);
  }

  clearDisambiguation(channelKey, senderStaffId = null) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this._clearDisambiguationInTx(channelKey, senderStaffId, Date.now());
      this.db.exec('COMMIT');
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {}
      throw err;
    }
  }

  // --- Durable Control-Plane Prompts (P1-R2-13 & P1-R3-09) ---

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
      promptSeq: Number(row.prompt_seq || 0),
      inboundSeq: Number(row.inbound_seq || 0),
      channelKey: String(row.channel_key),
      senderStaffId: String(row.sender_staff_id || ''),
      disambiguationVersion: Number(row.disambiguation_version || 0),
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

  enqueueControlPromptAtomic({
    inboundSeq = 0,
    msg,
    title = 'AI寻聘bot',
    markdown,
    promptKind = 'control_prompt',
    terminalEventStatus = 'processed',
    disambiguationSave = null,
    clearDisambiguation = null,
    explicitDisambiguationVersion = 0,
    maxAttempts = DEFAULT_MAX_DELIVERY_ATTEMPTS,
    nowMs = Date.now(),
  }) {
    const promptId = `prm-${randomUUID().slice(0, 12)}`;
    const senderKey = String(msg?.hmStaffId || 'unknown').trim() || 'unknown';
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

      let disambigVersion = Number(explicitDisambiguationVersion || 0);
      if (disambiguationSave) {
        disambigVersion = this._saveDisambiguationInTx(
          disambiguationSave.channelKey,
          disambiguationSave.senderStaffId,
          disambiguationSave.senderName,
          disambiguationSave.messages,
          disambiguationSave.options,
          disambiguationSave.ttlMs,
          nowMs,
          disambiguationSave.displayedMaxSentSeq,
          Boolean(disambiguationSave.preserveNumericBlock),
        );
      }
      if (clearDisambiguation) {
        this._clearDisambiguationInTx(
          clearDisambiguation.channelKey,
          clearDisambiguation.senderStaffId,
          nowMs,
        );
      }

      const promptSeq = this._nextPromptSeqInTx();
      this.db
        .prepare(
          `INSERT INTO dingtalk_pending_prompts
            (prompt_id, prompt_seq, inbound_seq, channel_key, sender_staff_id, disambiguation_version, msg_json, title, markdown, prompt_kind, terminal_event_status, created_at, next_retry_at, attempts, max_attempts, last_error, status)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, '', 'awaiting_prompt_ack')`,
        )
        .run(
          promptId,
          promptSeq,
          Number(inboundSeq || 0),
          String(msg?.channelKey || ''),
          senderKey,
          disambigVersion,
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
      return { alreadyQueued: false, promptId, disambiguationVersion: disambigVersion };
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {}
      throw err;
    }
  }

  tryClaimPrompt(
    promptId,
    claimToken,
    nowMs = Date.now(),
    { ignoreBackoff = false, leaseMs = DEFAULT_CLAIM_LEASE_MS } = {},
  ) {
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
      // P1-R3-09: Re-verify disambiguation version before claiming/sending!
      const pVer = Number(row.disambiguation_version || 0);
      if (pVer > 0) {
        const curDis = this.db
          .prepare(
            `SELECT version, status, expires_at FROM dingtalk_disambiguation_pending
             WHERE channel_key = ? AND sender_staff_id = ?`,
          )
          .get(String(row.channel_key), String(row.sender_staff_id || 'unknown'));
        const stillValid =
          curDis &&
          String(curDis.status) === 'pending' &&
          Number(curDis.expires_at) >= nowMs &&
          Number(curDis.version) === pVer;
        if (!stillValid) {
          this.db
            .prepare(
              `UPDATE dingtalk_pending_prompts
               SET status = 'superseded', last_error = 'superseded_version_mismatch', claim_token = '', claimed_at = 0
               WHERE prompt_id = ?`,
            )
            .run(promptId);
          if (Number(row.inbound_seq) > 0) {
            this.db
              .prepare(
                `UPDATE dingtalk_inbound_events SET status = 'superseded', processed_at = ? WHERE inbound_seq = ? AND status = 'awaiting_prompt_ack'`,
              )
              .run(nowMs, Number(row.inbound_seq));
          }
          this.db.exec('COMMIT');
          return null;
        }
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

  /**
   * P1-R4-08: Conditional CAS write-back for prompt completion!
   * NEVER overwrites a `'superseded'` prompt back to `'completed'`, and reports any newer active
   * disambiguation so the caller can immediately re-emit the fresh confirmation card!
   */
  markPromptCompleted(
    promptId,
    nowOrOpts = Date.now(),
  ) {
    const opts =
      typeof nowOrOpts === 'object' && nowOrOpts !== null
        ? nowOrOpts
        : { nowMs: Number(nowOrOpts) || Date.now() };
    const nowMs = Number(opts.nowMs || Date.now());
    const claimToken = String(opts.claimToken || '');
    const expectedDisambigVersion = Number(opts.expectedDisambigVersion || 0);

    this.db.exec('BEGIN IMMEDIATE');
    try {
      const row = this.db
        .prepare(
          `SELECT prompt_seq, inbound_seq, terminal_event_status, status, claim_token, channel_key, sender_staff_id, disambiguation_version
           FROM dingtalk_pending_prompts WHERE prompt_id = ?`,
        )
        .get(promptId);
      if (!row) {
        this.db.exec('COMMIT');
        return { completed: false, supersededInFlight: false, activeDisambiguation: null };
      }

      const loadCurrentActiveDis = () => {
        const curDis = this.db
          .prepare(
            `SELECT * FROM dingtalk_disambiguation_pending WHERE channel_key = ? AND sender_staff_id = ?`,
          )
          .get(String(row.channel_key), String(row.sender_staff_id || 'unknown'));
        if (!curDis || String(curDis.status) !== 'pending' || Number(curDis.expires_at) < nowMs) {
          return null;
        }
        try {
          return {
            channelKey: String(curDis.channel_key),
            senderStaffId: String(curDis.sender_staff_id),
            senderName: String(curDis.sender_name || ''),
            options: JSON.parse(String(curDis.options_json || '[]')),
            version: Number(curDis.version || 0),
          };
        } catch {
          return null;
        }
      };

      const effVer = expectedDisambigVersion || Number(row.disambiguation_version || 0);
      const curActive = effVer > 0 ? loadCurrentActiveDis() : null;
      const versionStale =
        effVer > 0 && (!curActive || Number(curActive.version || 0) !== effVer);

      if (
        String(row.status) !== 'awaiting_prompt_ack' ||
        (claimToken && String(row.claim_token || '') !== claimToken) ||
        versionStale
      ) {
        if (String(row.status) === 'awaiting_prompt_ack' && versionStale) {
          this.db
            .prepare(
              `UPDATE dingtalk_pending_prompts
               SET status = 'superseded', last_error = 'superseded_in_flight', claim_token = '', claimed_at = 0
               WHERE prompt_id = ? AND status = 'awaiting_prompt_ack'`,
            )
            .run(promptId);
          if (Number(row.inbound_seq) > 0) {
            this.db
              .prepare(
                `UPDATE dingtalk_inbound_events
                 SET status = 'superseded', processed_at = ?
                 WHERE inbound_seq = ? AND status = 'awaiting_prompt_ack'`,
              )
              .run(nowMs, Number(row.inbound_seq));
          }
        }
        // P1-R5-03: A stale B/A prompt just landed in DingTalk while a newer C/A disambiguation is active!
        // Atomically set `numeric_choice_blocked = 1` until the corrective C/A prompt is confirmed delivered!
        const newerActive =
          curActive && Number(curActive.version || 0) > effVer ? curActive : null;
        if (newerActive) {
          const curPromptSeq = this._currentPromptSeqInTx();
          this.db
            .prepare(
              `UPDATE dingtalk_disambiguation_pending
               SET numeric_choice_blocked = 1,
                   numeric_block_after_prompt_seq = MAX(numeric_block_after_prompt_seq, ?)
               WHERE channel_key = ? AND sender_staff_id = ? AND status = 'pending' AND version = ?`,
            )
            .run(curPromptSeq, String(row.channel_key), String(row.sender_staff_id || 'unknown'), Number(newerActive.version));
        }
        this.db.exec('COMMIT');
        return {
          completed: false,
          supersededInFlight: true,
          activeDisambiguation: newerActive,
        };
      }

      const upd = this.db
        .prepare(
          `UPDATE dingtalk_pending_prompts
           SET status = 'completed', delivered_at = ?, last_error = '', attempts = attempts + 1, claim_token = '', claimed_at = 0
           WHERE prompt_id = ?
             AND status = 'awaiting_prompt_ack'
             AND (? = '' OR claim_token = ?)
             AND (? = 0 OR disambiguation_version = ?)`,
        )
        .run(nowMs, promptId, claimToken, claimToken, effVer, effVer);

      if (Number(upd.changes || 0) === 0) {
        const newerActive =
          curActive && Number(curActive.version || 0) > effVer ? curActive : null;
        if (newerActive) {
          const curPromptSeq = this._currentPromptSeqInTx();
          this.db
            .prepare(
              `UPDATE dingtalk_disambiguation_pending
               SET numeric_choice_blocked = 1,
                   numeric_block_after_prompt_seq = MAX(numeric_block_after_prompt_seq, ?)
               WHERE channel_key = ? AND sender_staff_id = ? AND status = 'pending' AND version = ?`,
            )
            .run(curPromptSeq, String(row.channel_key), String(row.sender_staff_id || 'unknown'), Number(newerActive.version));
        }
        this.db.exec('COMMIT');
        return {
          completed: false,
          supersededInFlight: true,
          activeDisambiguation: newerActive,
        };
      }

      // P1-R5-03, P1-R6-02, P1-R7-03 & P1-R7-05: Latest disambiguation prompt confirmed delivered to DingTalk ->
      // compare monotonic `prompt_seq > MAX(numeric_block_after_prompt_seq, numeric_block_after_rowid)`!
      // Only when satisfied: unlock `numeric_choice_blocked = 0` AND record `prompt_confirmed_at` / `prompt_confirmed_inbound_seq`!
      if (effVer > 0) {
        const latestInboundSeq = Number(
          this.db.prepare('SELECT COALESCE(MAX(inbound_seq), 0) AS mx FROM dingtalk_inbound_events').get()?.mx || 0,
        );
        const pSeq = Number(row.prompt_seq || 0);
        this.db
          .prepare(
            `UPDATE dingtalk_disambiguation_pending
             SET prompt_confirmed_inbound_seq = CASE WHEN ? > MAX(numeric_block_after_prompt_seq, numeric_block_after_rowid) THEN MAX(prompt_confirmed_inbound_seq, ?) ELSE prompt_confirmed_inbound_seq END,
                 prompt_confirmed_at = CASE WHEN ? > MAX(numeric_block_after_prompt_seq, numeric_block_after_rowid) AND ? > prompt_confirmed_at THEN ? ELSE prompt_confirmed_at END,
                 numeric_choice_blocked = CASE WHEN ? > MAX(numeric_block_after_prompt_seq, numeric_block_after_rowid) THEN 0 ELSE numeric_choice_blocked END,
                 numeric_block_after_prompt_seq = CASE WHEN ? > MAX(numeric_block_after_prompt_seq, numeric_block_after_rowid) THEN 0 ELSE numeric_block_after_prompt_seq END,
                 numeric_block_after_rowid = CASE WHEN ? > MAX(numeric_block_after_prompt_seq, numeric_block_after_rowid) THEN 0 ELSE numeric_block_after_rowid END
             WHERE channel_key = ? AND sender_staff_id = ? AND status = 'pending' AND version = ?`,
          )
          .run(
            pSeq,
            latestInboundSeq,
            pSeq,
            nowMs,
            nowMs,
            pSeq,
            pSeq,
            pSeq,
            String(row.channel_key),
            String(row.sender_staff_id || 'unknown'),
            effVer,
          );
      }

      if (Number(row.inbound_seq) > 0) {
        this.db
          .prepare(
            `UPDATE dingtalk_inbound_events
             SET status = ?, processed_at = ?
             WHERE inbound_seq = ? AND status = 'awaiting_prompt_ack'`,
          )
          .run(String(row.terminal_event_status || 'processed'), nowMs, Number(row.inbound_seq));
      }
      this.db.exec('COMMIT');
      return { completed: true, supersededInFlight: false, activeDisambiguation: null };
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {}
      throw err;
    }
  }

  recordPromptAttemptError(
    promptId,
    errMsg,
    {
      claimToken = '',
      expectedDisambigVersion = 0,
      nextRetryAt = 0,
      maxAttempts = DEFAULT_MAX_DELIVERY_ATTEMPTS,
      nowMs = Date.now(),
      definiteLocalPreSendFailure = false,
    } = {},
  ) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const row = this.db
        .prepare(
          `SELECT inbound_seq, attempts, max_attempts, status, claim_token, channel_key, sender_staff_id, disambiguation_version
           FROM dingtalk_pending_prompts WHERE prompt_id = ?`,
        )
        .get(promptId);
      if (!row) {
        this.db.exec('COMMIT');
        return { attempts: 0, status: 'superseded', staleUnknownDelivery: false, activeDisambiguation: null };
      }

      const effVer = Number(expectedDisambigVersion || row.disambiguation_version || 0);
      let newerActive = null;
      if (effVer > 0) {
        const curDis = this.db
          .prepare(
            `SELECT * FROM dingtalk_disambiguation_pending
             WHERE channel_key = ? AND sender_staff_id = ? AND status = 'pending'`,
          )
          .get(String(row.channel_key), String(row.sender_staff_id || 'unknown'));
        if (curDis && Number(curDis.expires_at || 0) >= nowMs && Number(curDis.version || 0) > effVer) {
          try {
            newerActive = {
              channelKey: String(curDis.channel_key),
              senderStaffId: String(curDis.sender_staff_id),
              senderName: String(curDis.sender_name || ''),
              options: JSON.parse(String(curDis.options_json || '[]')),
              version: Number(curDis.version || 0),
            };
          } catch {
            newerActive = null;
          }
        }
      }

      // P1-R6-03: If a stale prompt's network send threw an unknown/timeout error AFTER being superseded
      // by a newer active disambiguation, DingTalk MAY have received the stale card!
      // Fail closed identically to late success: persist `numeric_choice_blocked = 1` + `numeric_block_after_rowid`
      // and ask caller to immediately emit a corrective card for `newerActive`!
      if (newerActive) {
        if (String(row.status) === 'awaiting_prompt_ack') {
          this.db
            .prepare(
              `UPDATE dingtalk_pending_prompts
               SET status = 'superseded', last_error = ?, claim_token = '', claimed_at = 0
               WHERE prompt_id = ?`,
            )
            .run(`superseded_in_flight_error: ${String(errMsg || '').slice(0, 200)}`, promptId);
          if (Number(row.inbound_seq) > 0) {
            this.db
              .prepare(
                `UPDATE dingtalk_inbound_events
                 SET status = 'superseded', processed_at = ?
                 WHERE inbound_seq = ? AND status = 'awaiting_prompt_ack'`,
              )
              .run(nowMs, Number(row.inbound_seq));
          }
        }
        if (!definiteLocalPreSendFailure) {
          const curPromptSeq = this._currentPromptSeqInTx();
          this.db
            .prepare(
              `UPDATE dingtalk_disambiguation_pending
               SET numeric_choice_blocked = 1,
                   numeric_block_after_prompt_seq = MAX(numeric_block_after_prompt_seq, ?)
               WHERE channel_key = ? AND sender_staff_id = ? AND status = 'pending' AND version = ?`,
            )
            .run(
              curPromptSeq,
              String(row.channel_key),
              String(row.sender_staff_id || 'unknown'),
              Number(newerActive.version),
            );
        }
        this.db.exec('COMMIT');
        return {
          attempts: Number(row.attempts || 0),
          status: 'superseded',
          staleUnknownDelivery: !definiteLocalPreSendFailure,
          activeDisambiguation: newerActive,
        };
      }

      if (String(row.status) !== 'awaiting_prompt_ack') {
        this.db.exec('COMMIT');
        return {
          attempts: Number(row.attempts || 0),
          status: String(row.status || 'superseded'),
          staleUnknownDelivery: false,
          activeDisambiguation: null,
        };
      }

      const nextAttempts = Number(row.attempts || 0) + 1;
      const limit = Number(row.max_attempts || maxAttempts);
      const nextStatus = nextAttempts >= limit ? 'failed_prompt_retry_exhausted' : 'awaiting_prompt_ack';
      const upd = this.db
        .prepare(
          `UPDATE dingtalk_pending_prompts
           SET attempts = ?, last_error = ?, next_retry_at = ?, status = ?, claim_token = '', claimed_at = 0
           WHERE prompt_id = ? AND status = 'awaiting_prompt_ack' AND (? = '' OR claim_token = ?)`,
        )
        .run(
          nextAttempts,
          String(errMsg || '').slice(0, 300),
          Number(nextRetryAt || 0),
          nextStatus,
          promptId,
          claimToken,
          claimToken,
        );
      this.db.exec('COMMIT');
      if (Number(upd.changes || 0) === 0) {
        const latest = this.db
          .prepare('SELECT status, attempts FROM dingtalk_pending_prompts WHERE prompt_id = ?')
          .get(promptId);
        return {
          attempts: Number(latest?.attempts || nextAttempts),
          status: String(latest?.status || 'superseded'),
          staleUnknownDelivery: false,
          activeDisambiguation: null,
        };
      }
      return {
        attempts: nextAttempts,
        status: nextStatus,
        staleUnknownDelivery: false,
        activeDisambiguation: null,
      };
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {}
      throw err;
    }
  }

  countPendingPrompts() {
    const row = this.db
      .prepare(`SELECT COUNT(*) AS cnt FROM dingtalk_pending_prompts WHERE status = 'awaiting_prompt_ack'`)
      .get();
    return Number(row?.cnt ?? 0);
  }

  // --- Durable Delivery Queue ---

  _mapDeliveryRow(row) {
    if (!row) return null;
    let msg = {};
    try {
      msg = JSON.parse(String(row.payload_json || '{}'));
    } catch {
      msg = {};
    }
    let excludedReplyIds = [];
    try {
      const parsed = JSON.parse(String(row.excluded_reply_ids_json || '[]'));
      if (Array.isArray(parsed)) excludedReplyIds = parsed.map(String).filter(Boolean);
    } catch {
      excludedReplyIds = [];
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
      scopeLeaseVerified: Number(row.scope_lease_verified || 0) === 1,
      sentPendingOnPost: Number(row.sent_pending_on_post || 0) === 1,
      sawUnattributableReply: Number(row.saw_unattributable_reply || 0) === 1,
      confirmedSentSeq: Number(row.confirmed_sent_seq || 0),
      requireExplicitReplyTo: Number(row.require_explicit_reply_to || 0) === 1,
      prePostTailMsgId: String(row.pre_post_tail_msg_id || ''),
      postingStartedAt: Number(row.posting_started_at || 0),
      excludedReplyIds,
      replyMsgId: String(row.reply_msg_id || ''),
      replyText: String(row.reply_text || ''),
      offlineNotified: Number(row.offline_notified || 0) === 1,
      expiredFromStatus: String(row.expired_from_status || ''),
      claimToken: String(row.claim_token || ''),
      claimedAt: Number(row.claimed_at || 0),
      createdAt: Number(row.created_at),
      nextRetryAt: Number(row.next_retry_at || 0),
      attempts: Number(row.attempts || 0),
      ackAttempts: Number(row.ack_attempts || 0),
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
          (delivery_id, inbound_seq, host_id, channel_key, msg_id, payload_json, envelope_text, scene, job_title, topic_root_id, ask_id, using_existing_topic, scope_lease_verified, confirmed_sent_seq, created_at, next_retry_at, attempts, max_attempts, last_error, status)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, 0, 0, ?, '', 'pending')`,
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
        record.topicRootId ? 1 : 0,
        Number(record.confirmedSentSeq || 0),
        nowMs,
        Number(record.maxAttempts || DEFAULT_MAX_DELIVERY_ATTEMPTS),
      );
    return deliveryId;
  }

  enqueueDeliveryFromInboundEvent({
    inboundSeq,
    deliveryRecord,
    speakerSession = null,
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
        this._clearDisambiguationInTx(
          clearDisambiguationFor.channelKey,
          clearDisambiguationFor.senderStaffId,
          nowMs,
          {
            consume: Boolean(clearDisambiguationFor.consume),
            chosenIndex: Number(clearDisambiguationFor.chosenIndex || 0),
          },
        );
      }

      this.db
        .prepare(
          `INSERT INTO dingtalk_pending_deliveries
            (delivery_id, inbound_seq, host_id, channel_key, msg_id, payload_json, envelope_text, scene, job_title, topic_root_id, ask_id, using_existing_topic, scope_lease_verified, confirmed_sent_seq, created_at, next_retry_at, attempts, max_attempts, last_error, status)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, 0, 0, ?, '', 'pending')`,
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
          deliveryRecord.topicRootId ? 1 : 0,
          Number(deliveryRecord.confirmedSentSeq || 0),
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

  /**
   * P0-R3-02: Persist excluded reply IDs atomically into `dingtalk_pending_deliveries.excluded_reply_ids_json`
   * so excluded HR internal replies NEVER resurrect across retries or restarts!
   */
  mergeDeliveryExcludedReplyIds(deliveryId, newIds) {
    const cleanIds = dedupeStringsPreserveOrder(newIds);
    if (cleanIds.length === 0) return [];
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const row = this.db
        .prepare(`SELECT excluded_reply_ids_json FROM dingtalk_pending_deliveries WHERE delivery_id = ?`)
        .get(deliveryId);
      let existing = [];
      try {
        const parsed = JSON.parse(String(row?.excluded_reply_ids_json || '[]'));
        if (Array.isArray(parsed)) existing = parsed.map(String);
      } catch {
        existing = [];
      }
      const merged = dedupeStringsPreserveOrder([...existing, ...cleanIds]);
      this.db
        .prepare(`UPDATE dingtalk_pending_deliveries SET excluded_reply_ids_json = ? WHERE delivery_id = ?`)
        .run(JSON.stringify(merged), deliveryId);
      this.db.exec('COMMIT');
      return merged;
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {}
      throw err;
    }
  }

  setDeliveryExcludedReplyIds(deliveryId, ids) {
    const cleanIds = dedupeStringsPreserveOrder(ids);
    this.db
      .prepare(`UPDATE dingtalk_pending_deliveries SET excluded_reply_ids_json = ? WHERE delivery_id = ?`)
      .run(JSON.stringify(cleanIds), deliveryId);
    return cleanIds;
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
            `SELECT host_id, channel_key, MIN(inbound_seq) AS first_seq, MIN(created_at) AS first_at
             FROM dingtalk_pending_deliveries
             WHERE host_id = ?
               AND status IN ('pending', 'posting_unknown', 'awaiting_reply', 'awaiting_dingtalk_ack')
             GROUP BY host_id, channel_key
             ORDER BY first_seq ASC, first_at ASC`,
          )
          .all(String(hostId).trim().toLowerCase())
      : this.db
          .prepare(
            `SELECT host_id, channel_key, MIN(inbound_seq) AS first_seq, MIN(created_at) AS first_at
             FROM dingtalk_pending_deliveries
             WHERE status IN ('pending', 'posting_unknown', 'awaiting_reply', 'awaiting_dingtalk_ack')
             GROUP BY host_id, channel_key
             ORDER BY first_seq ASC, first_at ASC`,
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

  /**
   * P1-R3-05 & P0-R5-02: Restore expired deliveries back to their EXACT pre-expiry stage!
   * NEVER downgrades `posting_unknown`/`awaiting_reply`/`awaiting_dingtalk_ack` back to `pending`,
   * AND NEVER requeues legacy `require_explicit_reply_to = 1` rows (blocks them terminally instead)!
   */
  requeueExpiredDeliveries(hostId) {
    const normHost = String(hostId || '').trim().toLowerCase();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      // Fail-closed guard: any expired row carrying legacy require_explicit_reply_to=1 becomes unattributable_blocked
      this.db
        .prepare(
          `UPDATE dingtalk_pending_deliveries
           SET status = 'unattributable_blocked',
               sent_pending_on_post = 1,
               claim_token = '',
               claimed_at = 0,
               last_error = CASE
                 WHEN last_error != '' THEN last_error || ' | requeue_blocked_legacy_require_explicit_reply_to'
                 ELSE 'requeue_blocked_legacy_require_explicit_reply_to'
               END
           WHERE host_id = ? AND status = 'expired_offline' AND require_explicit_reply_to = 1`,
        )
        .run(normHost);

      const res = this.db
        .prepare(
          `UPDATE dingtalk_pending_deliveries
           SET status = CASE
                 WHEN expired_from_status IN ('posting_unknown', 'awaiting_reply', 'awaiting_dingtalk_ack', 'pending') THEN expired_from_status
                 WHEN reply_text != '' THEN 'awaiting_dingtalk_ack'
                 WHEN sent_msg_id != '' THEN 'awaiting_reply'
                 WHEN posting_started_at > 0 THEN 'posting_unknown'
                 ELSE 'pending'
               END,
               expired_from_status = '',
               next_retry_at = 0,
               last_error = ''
           WHERE host_id = ? AND status = 'expired_offline' AND require_explicit_reply_to = 0`,
        )
        .run(normHost);
      this.db.exec('COMMIT');
      return Number(res.changes || 0);
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {}
      throw err;
    }
  }

  markDeliveryOfflineNotified(deliveryId) {
    this.db
      .prepare(`UPDATE dingtalk_pending_deliveries SET offline_notified = 1 WHERE delivery_id = ?`)
      .run(deliveryId);
  }

  markDeliveryPostingUnknown(
    deliveryId,
    {
      botId = '',
      topicRootId = '',
      usingExistingTopic = false,
      prePostTailMsgId = '',
      excludedReplyIds = [],
      postingStartedAt = Date.now(),
    },
  ) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const existingRow = this.db
        .prepare(`SELECT excluded_reply_ids_json FROM dingtalk_pending_deliveries WHERE delivery_id = ?`)
        .get(deliveryId);
      let prevIds = [];
      try {
        const parsed = JSON.parse(String(existingRow?.excluded_reply_ids_json || '[]'));
        if (Array.isArray(parsed)) prevIds = parsed.map(String);
      } catch {
        prevIds = [];
      }
      const mergedIds = dedupeStringsPreserveOrder([...prevIds, ...excludedReplyIds]);
      this.db
        .prepare(
          `UPDATE dingtalk_pending_deliveries
           SET status = 'posting_unknown',
               bot_id = CASE WHEN ? != '' THEN ? ELSE bot_id END,
               topic_root_id = CASE WHEN ? != '' THEN ? ELSE topic_root_id END,
               using_existing_topic = ?,
               scope_lease_verified = 1,
               pre_post_tail_msg_id = CASE WHEN ? != '' THEN ? ELSE pre_post_tail_msg_id END,
               posting_started_at = CASE WHEN ? > 0 THEN ? ELSE posting_started_at END,
               excluded_reply_ids_json = ?,
               last_error = ''
           WHERE delivery_id = ?`,
        )
        .run(
          String(botId || ''),
          String(botId || ''),
          String(topicRootId || ''),
          String(topicRootId || ''),
          usingExistingTopic ? 1 : 0,
          String(prePostTailMsgId || ''),
          String(prePostTailMsgId || ''),
          Number(postingStartedAt || 0),
          Number(postingStartedAt || 0),
          JSON.stringify(mergedIds),
          deliveryId,
        );
      this.db.exec('COMMIT');
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {}
      throw err;
    }
  }

  revertDeliveryToPending(deliveryId) {
    this.db
      .prepare(
        `UPDATE dingtalk_pending_deliveries
         SET status = 'pending', posting_started_at = 0, sent_pending_on_post = 0, last_error = ''
         WHERE delivery_id = ? AND status = 'posting_unknown'`,
      )
      .run(deliveryId);
  }

  markDeliveryUnknownNeedsReconcile(deliveryId, errMsg) {
    this.db
      .prepare(
        `UPDATE dingtalk_pending_deliveries
         SET status = 'unknown_delivery_needs_reconcile',
             last_error = ?,
             claim_token = '',
             claimed_at = 0
         WHERE delivery_id = ?`,
      )
      .run(String(errMsg || 'window_truncated').slice(0, 300), deliveryId);
  }

  markDeliveryUnattributableBlocked(deliveryId, errMsg, nowMs = Date.now()) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const row = this.db
        .prepare('SELECT inbound_seq FROM dingtalk_pending_deliveries WHERE delivery_id = ?')
        .get(deliveryId);
      this.db
        .prepare(
          `UPDATE dingtalk_pending_deliveries
           SET status = 'unattributable_blocked',
               last_error = ?,
               attempts = attempts + 1,
               claim_token = '',
               claimed_at = 0
           WHERE delivery_id = ?`,
        )
        .run(String(errMsg || 'DSH_BOT_REPLY_UNATTRIBUTABLE').slice(0, 300), deliveryId);
      if (row && Number(row.inbound_seq) > 0) {
        this.db
          .prepare(
            `UPDATE dingtalk_inbound_events
             SET status = 'unattributable_blocked', processed_at = ?
             WHERE inbound_seq = ? AND status IN ('received', 'queued')`,
          )
          .run(nowMs, Number(row.inbound_seq));
      }
      this.db.exec('COMMIT');
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {}
      throw err;
    }
  }

  markDeliverySawUnattributableReply(deliveryId) {
    this.db
      .prepare(
        `UPDATE dingtalk_pending_deliveries
         SET saw_unattributable_reply = 1
         WHERE delivery_id = ?`,
      )
      .run(deliveryId);
  }

  markDeliveryAckFailedPermanent(deliveryId, errMsg, nowMs = Date.now()) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const row = this.db
        .prepare('SELECT inbound_seq FROM dingtalk_pending_deliveries WHERE delivery_id = ?')
        .get(deliveryId);
      this.db
        .prepare(
          `UPDATE dingtalk_pending_deliveries
           SET status = 'ack_failed_permanent',
               last_error = ?,
               ack_attempts = ack_attempts + 1,
               claim_token = '',
               claimed_at = 0
           WHERE delivery_id = ?`,
        )
        .run(String(errMsg || 'DINGTALK_ACK_FAILED_PERMANENT').slice(0, 300), deliveryId);
      if (row && Number(row.inbound_seq) > 0) {
        this.db
          .prepare(
            `UPDATE dingtalk_inbound_events
             SET status = 'ack_failed_permanent', processed_at = ?
             WHERE inbound_seq = ?`,
          )
          .run(nowMs, Number(row.inbound_seq));
      }
      this.db.exec('COMMIT');
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {}
      throw err;
    }
  }

  markDeliveryBlockedAllowlist(deliveryId, nowMs = Date.now()) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const row = this.db
        .prepare('SELECT inbound_seq, sent_msg_id, sent_thread, posting_started_at FROM dingtalk_pending_deliveries WHERE delivery_id = ?')
        .get(deliveryId);
      this.db
        .prepare(
          `UPDATE dingtalk_pending_deliveries
           SET status = 'blocked_allowlist',
               last_error = 'blocked_allowlist',
               claim_token = '',
               claimed_at = 0
           WHERE delivery_id = ?`,
        )
        .run(deliveryId);
      if (row && Number(row.inbound_seq) > 0) {
        this.db
          .prepare(
            `UPDATE dingtalk_inbound_events
             SET status = 'blocked_allowlist', processed_at = ?
             WHERE inbound_seq = ?`,
          )
          .run(nowMs, Number(row.inbound_seq));
      }
      // P1-R6-06: Transition any active lease owned by this delivery to draining (or release if never POSTed)
      if (row && !String(row.sent_msg_id || '') && Number(row.posting_started_at || 0) === 0) {
        this.db
          .prepare('DELETE FROM dingtalk_main_timeline_leases WHERE owner_delivery_id = ?')
          .run(deliveryId);
      } else {
        this.db
          .prepare(
            `UPDATE dingtalk_main_timeline_leases
             SET state = 'draining', updated_at = ?
             WHERE owner_delivery_id = ? AND state = 'active'`,
          )
          .run(nowMs, deliveryId);
      }
      this.db.exec('COMMIT');
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {}
      throw err;
    }
  }

  markDeliverySentToBot(
    deliveryId,
    { botId, sentMsgId, sentThread = '', topicRootId, usingExistingTopic, sentPendingOnPost = false },
  ) {
    // P0-R6-01 & P0-R8-01..03: Persist `sent_pending_on_post = 1` symmetrically and mark `scope_lease_verified = 1`!
    this.db
      .prepare(
        `UPDATE dingtalk_pending_deliveries
         SET status = 'awaiting_reply',
             bot_id = ?,
             sent_msg_id = ?,
             sent_thread = ?,
             topic_root_id = ?,
             using_existing_topic = ?,
             scope_lease_verified = 1,
             sent_pending_on_post = CASE WHEN ? = 1 THEN 1 ELSE sent_pending_on_post END,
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
        sentPendingOnPost ? 1 : 0,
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
             ack_attempts = 0,
             last_error = '',
             next_retry_at = 0
         WHERE delivery_id = ?`,
      )
      .run(String(replyMsgId || ''), String(replyText || ''), deliveryId);
  }

  /**
   * P1-R7-06: Track DingTalk reply ACK retry attempts independently from DSH polling `attempts`
   * so transient DSH 502 retries NEVER eat into the DingTalk ACK retry budget!
   */
  recordDeliveryAckError(
    deliveryId,
    errMsg,
    { nextRetryAt = 0, maxAckAttempts = DEFAULT_MAX_ACK_ATTEMPTS, isPermanent = false, nowMs = Date.now() } = {},
  ) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const row = this.db
        .prepare('SELECT inbound_seq, ack_attempts FROM dingtalk_pending_deliveries WHERE delivery_id = ?')
        .get(deliveryId);
      const nextAckAttempts = Number(row?.ack_attempts || 0) + 1;
      const limit = Math.max(1, Number(maxAckAttempts || DEFAULT_MAX_ACK_ATTEMPTS));
      const permanent = Boolean(isPermanent) || nextAckAttempts >= limit;
      if (permanent) {
        this.db
          .prepare(
            `UPDATE dingtalk_pending_deliveries
             SET status = 'ack_failed_permanent',
                 ack_attempts = ?,
                 last_error = ?,
                 next_retry_at = 0,
                 claim_token = '',
                 claimed_at = 0
             WHERE delivery_id = ?`,
          )
          .run(nextAckAttempts, String(errMsg || 'DINGTALK_ACK_FAILED_PERMANENT').slice(0, 300), deliveryId);
        if (row && Number(row.inbound_seq) > 0) {
          this.db
            .prepare(
              `UPDATE dingtalk_inbound_events
               SET status = 'ack_failed_permanent', processed_at = ?
               WHERE inbound_seq = ?`,
            )
            .run(nowMs, Number(row.inbound_seq));
        }
      } else {
        this.db
          .prepare(
            `UPDATE dingtalk_pending_deliveries
             SET status = 'awaiting_dingtalk_ack',
                 ack_attempts = ?,
                 last_error = ?,
                 next_retry_at = ?
             WHERE delivery_id = ?`,
          )
          .run(nextAckAttempts, String(errMsg || '').slice(0, 300), Number(nextRetryAt || 0), deliveryId);
      }
      this.db.exec('COMMIT');
      return {
        ackAttempts: nextAckAttempts,
        status: permanent ? 'ack_failed_permanent' : 'awaiting_dingtalk_ack',
      };
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {}
      throw err;
    }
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
    const prevStatus = current?.status || 'pending';
    const nextStatus = expired ? 'expired_offline' : prevStatus;
    this.db
      .prepare(
        `UPDATE dingtalk_pending_deliveries
         SET last_error = ?,
             next_retry_at = ?,
             status = ?,
             expired_from_status = CASE WHEN ? = 1 THEN ? ELSE expired_from_status END
         WHERE delivery_id = ?`,
      )
      .run(
        String(errCode || '').slice(0, 300),
        Number(nextRetryAt || 0),
        nextStatus,
        expired ? 1 : 0,
        prevStatus,
        deliveryId,
      );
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
  }

  async apiCall(hostId, method, relPath, bodyObj = null) {
    const cleanRel = relPath.replace(/^\/+/, '');
    const res = await this.dispatchInternalDshRequest(hostId, {
      method,
      path: `/__dsh_bots/${cleanRel}`,
      body: bodyObj !== null ? JSON.stringify(bodyObj) : undefined,
    });
    const rawBody = typeof res.body === 'string' ? res.body : String(res.body ?? '');
    if (res.status < 200 || res.status >= 300) {
      let reason = rawBody.slice(0, 160);
      try {
        const parsedErr = rawBody ? JSON.parse(rawBody) : null;
        if (parsedErr && typeof parsedErr === 'object' && parsedErr.reason) {
          reason = String(parsedErr.reason);
        }
      } catch {}
      const err = new Error(
        `TUNNEL_DSH_${method}_FAILED (${res.status} /__dsh_bots/${cleanRel}): ${reason}`,
      );
      err.status = res.status;
      err.code = res.status === 503 ? 'HOST_OFFLINE' : 'TUNNEL_DSH_ERROR';
      throw err;
    }
    // P1-R7-07: Fail closed on HTTP 2xx non-JSON, non-object, or `{ ok: false }` responses!
    let data;
    try {
      data = JSON.parse(rawBody);
    } catch {
      const err = new Error(
        `TUNNEL_DSH_INVALID_JSON (${res.status} /__dsh_bots/${cleanRel}): ${rawBody.slice(0, 160)}`,
      );
      err.status = res.status;
      err.code = 'TUNNEL_DSH_INVALID_RESPONSE';
      throw err;
    }
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      const err = new Error(
        `TUNNEL_DSH_INVALID_PAYLOAD (${res.status} /__dsh_bots/${cleanRel}): expected JSON object`,
      );
      err.status = res.status;
      err.code = 'TUNNEL_DSH_INVALID_RESPONSE';
      throw err;
    }
    if (data.ok === false) {
      const err = new Error(
        `TUNNEL_DSH_${method}_NOT_OK (${res.status} /__dsh_bots/${cleanRel}): ${data.reason || rawBody.slice(0, 160)}`,
      );
      err.status = res.status;
      err.code = 'TUNNEL_DSH_ERROR';
      throw err;
    }
    return data;
  }

  /**
   * P1-R7-07 & P1-R8-07: Strict payload + element-level validation of `GET /__dsh_bots/messages`.
   * Rejects non-object/null elements, missing `id`/`msgId`, or missing string `text`/`content` on user/bot rows!
   */
  _extractStrictMessagesItems(view, label) {
    if (!view || typeof view !== 'object' || view.ok === false || !Array.isArray(view.items)) {
      const err = new Error(`DSH_BOTS_INVALID_MESSAGES_PAYLOAD (${label}): 缺少合法 items 数组`);
      err.code = 'DSH_BOTS_INVALID_MESSAGES_PAYLOAD';
      throw err;
    }
    for (let i = 0; i < view.items.length; i += 1) {
      const item = view.items[i];
      if (!item || typeof item !== 'object' || Array.isArray(item)) {
        const err = new Error(`DSH_BOTS_INVALID_MESSAGES_ITEM (${label}[${i}]): 消息元素非合法对象`);
        err.code = 'DSH_BOTS_INVALID_MESSAGES_PAYLOAD';
        throw err;
      }
      const itemId = String(item.id || item.msgId || '').trim();
      if (!itemId) {
        const err = new Error(`DSH_BOTS_INVALID_MESSAGES_ITEM (${label}[${i}]): 消息元素缺少合法 id`);
        err.code = 'DSH_BOTS_INVALID_MESSAGES_PAYLOAD';
        throw err;
      }
      const isSystemOrTopic =
        item.kind === 'system' || item.kind === 'topic' || item.from === 'system';
      const isUserRow = item.from === 'user' || item.kind === 'user';
      if (isUserRow || !isSystemOrTopic) {
        if (typeof item.text !== 'string' && typeof item.content !== 'string') {
          const err = new Error(
            `DSH_BOTS_INVALID_MESSAGES_ITEM (${label}[${i}]): 消息元素缺少合法文本字段`,
          );
          err.code = 'DSH_BOTS_INVALID_MESSAGES_PAYLOAD';
          throw err;
        }
      }
    }
    return view.items;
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

  /**
   * P0-R4-01 & P0-R4-02: Strict fail-closed bot state probe.
   * Throws on any HTTP error, invalid JSON, missing `bots`, or missing target bot!
   */
  async probeBotStateStrict(hostId, botId) {
    const state = await this.apiCall(hostId, 'GET', 'state');
    if (!state || typeof state !== 'object' || !Array.isArray(state.bots)) {
      const err = new Error(`DSH_BOT_STATE_INVALID: host=${hostId} /__dsh_bots/state 缺少有效 bots 列表`);
      err.code = 'DSH_BOT_STATE_INVALID';
      throw err;
    }
    const bot = state.bots.find((b) => String(b?.id || '') === String(botId));
    if (!bot) {
      const err = new Error(`DSH_BOT_STATE_MISSING: host=${hostId} 未找到目标 bot=${botId}`);
      err.code = 'DSH_BOT_STATE_MISSING';
      throw err;
    }
    const running = Boolean(
      bot.status === 'running' ||
        bot.status === 'working' ||
        bot.busy === true ||
        bot.answering === true,
    );
    return { running, bot };
  }

  /**
   * Fail-closed running check: ANY probe failure (502 / timeout / invalid JSON) treats bot as busy (`true`),
   * NEVER assuming idle on error! (P0-R4-01)
   */
  async isBotRunning(hostId, botId) {
    try {
      const probe = await this.probeBotStateStrict(hostId, botId);
      return probe.running;
    } catch {
      return true;
    }
  }

  /**
   * Snapshot the current timeline/topic BEFORE calling `POST /__dsh_bots/send`:
   * captures `prePostTailMsgId` (for P1-R3-05 window coverage proof) and ALL existing bot reply IDs
   * (for P0-R3-02 / P1-R3-03 exclusion so prior replies can never be attributed to the new turn!).
   */
  async snapshotTimelineBaseline({ hostId, botId, topicRootId = '', usingExistingTopic = false }) {
    const qs =
      usingExistingTopic && topicRootId
        ? `messages?bot=${encodeURIComponent(botId)}&topic=${encodeURIComponent(topicRootId)}&limit=${RECONCILE_WINDOW_LIMIT}`
        : `messages?bot=${encodeURIComponent(botId)}&limit=50`;
    const view = await this.apiCall(hostId, 'GET', qs);
    const items = this._extractStrictMessagesItems(view, `host=${hostId} baseline`);
    const lastItem = items.length > 0 ? items[items.length - 1] : null;
    // P1-R6-09: Distinguish provably empty pre-POST timeline (`__empty__`) from missing/unknown anchor (`''`)!
    const prePostTailMsgId = lastItem?.id ? String(lastItem.id) : EMPTY_TIMELINE_ANCHOR;
    const baselineItems = items
      .filter((m) => m && m.id)
      .map((m) => ({
        id: String(m.id),
        isBot: m.from !== 'user' && m.kind !== 'user',
      }));
    return { prePostTailMsgId, baselineItems };
  }

  /**
   * P0-R4-01, P0-R4-02 & P0-R6-01: Strict fail-closed idle probe covering BOTH main timeline (`__main__`)
   * AND shared `topicRootId` scopes!
   * Returns `idle: true` ONLY when BOTH `GET /__dsh_bots/state` explicitly confirms target `botId` is NOT running
   * AND `GET /__dsh_bots/messages` explicitly confirms the scope thread is not answering/running and has ZERO
   * `pending: true` user messages!
   */
  async probeMainTimelineIdle({ hostId, botId, sentMsgId = '', topicRootId = '' }) {
    try {
      const cleanTopic = String(topicRootId || '').trim();
      const qs = cleanTopic
        ? `messages?bot=${encodeURIComponent(botId)}&topic=${encodeURIComponent(cleanTopic)}&limit=50`
        : `messages?bot=${encodeURIComponent(botId)}&limit=50`;
      const [stateProbe, view] = await Promise.all([
        this.probeBotStateStrict(hostId, botId),
        this.apiCall(hostId, 'GET', qs),
      ]);
      if (stateProbe.running) {
        return { idle: false, running: true, sentPending: false };
      }
      const items = this._extractStrictMessagesItems(view, `host=${hostId} idle`);
      if (cleanTopic) {
        const threadInfo = view.threads?.[cleanTopic];
        if (threadInfo && (threadInfo.answering || threadInfo.running)) {
          return { idle: false, running: true, sentPending: false };
        }
      }
      const anyScopedPending = items.some((m) => {
        if (!m || typeof m !== 'object' || m.pending !== true) return false;
        if (sentMsgId && String(m.id || '') === sentMsgId) return true;
        if (cleanTopic) {
          return (
            (m.from === 'user' || m.kind === 'user') &&
            (!m.topic || String(m.topic) === cleanTopic)
          );
        }
        return !m.topic && (m.from === 'user' || m.kind === 'user');
      });
      if (anyScopedPending) {
        return { idle: false, running: false, sentPending: true };
      }
      return { idle: true, running: false, sentPending: false };
    } catch (err) {
      return {
        idle: false,
        running: true,
        sentPending: false,
        error: err?.message || String(err),
      };
    }
  }

  /**
   * P1-R2-04, P1-R3-05 & P1-R6-09: Reconcile `posting_unknown` with strict window-boundary proof!
   * Only returns `not_found_proven` when `prePostTailMsgId` is provably covered in the window
   * (or explicitly `EMPTY_TIMELINE_ANCHOR` with `< RECONCILE_WINDOW_LIMIT` items, or currently 0 items).
   * Missing/unknown `prePostTailMsgId === ''` on a non-empty timeline fails closed as `window_unprovable`!
   */
  async findPostedDeliveryMessage({
    hostId,
    botId,
    topicRootId = '',
    usingExistingTopic = false,
    deliveryId,
    prePostTailMsgId = '',
    postingStartedAt = 0,
  }) {
    const needle = `[DINGTALK_DELIVERY_ID:${deliveryId}]`;
    const matchIn = (items) =>
      (Array.isArray(items) ? items : []).find((m) => {
        if (!m || (m.from !== 'user' && m.kind !== 'user')) return false;
        const body =
          typeof m.text === 'string'
            ? m.text
            : typeof m.content === 'string'
              ? m.content
              : '';
        return body.includes(needle);
      }) || null;

    const provesCoverage = (items) => {
      if (prePostTailMsgId === EMPTY_TIMELINE_ANCHOR) {
        return items.length < RECONCILE_WINDOW_LIMIT;
      }
      if (prePostTailMsgId) {
        return items.some((m) => String(m?.id || '') === prePostTailMsgId);
      }
      // P1-R6-09: Unknown/lost pre-POST anchor on a non-empty timeline -> CANNOT prove non-delivery!
      return items.length === 0;
    };

    if (usingExistingTopic && topicRootId) {
      const topicView = await this.apiCall(
        hostId,
        'GET',
        `messages?bot=${encodeURIComponent(botId)}&topic=${encodeURIComponent(topicRootId)}&limit=${RECONCILE_WINDOW_LIMIT}`,
      );
      const topicItems = this._extractStrictMessagesItems(topicView, `host=${hostId} topic=${topicRootId}`);
      const foundInTopic = matchIn(topicItems);
      if (foundInTopic) return { outcome: 'found', message: foundInTopic };
      const topicCovered = provesCoverage(topicItems);
      const mainView = await this.apiCall(
        hostId,
        'GET',
        `messages?bot=${encodeURIComponent(botId)}&limit=${RECONCILE_WINDOW_LIMIT}`,
      );
      const mainItems = this._extractStrictMessagesItems(mainView, `host=${hostId} main`);
      const foundInMain = matchIn(mainItems);
      if (foundInMain) return { outcome: 'found', message: foundInMain };
      return topicCovered
        ? { outcome: 'not_found_proven', message: null }
        : { outcome: prePostTailMsgId ? 'window_truncated' : 'window_unprovable', message: null };
    }

    const mainView = await this.apiCall(
      hostId,
      'GET',
      `messages?bot=${encodeURIComponent(botId)}&limit=${RECONCILE_WINDOW_LIMIT}`,
    );
    const mainItems = this._extractStrictMessagesItems(mainView, `host=${hostId} main`);
    const foundInMain = matchIn(mainItems);
    if (foundInMain) return { outcome: 'found', message: foundInMain };
    if (provesCoverage(mainItems)) return { outcome: 'not_found_proven', message: null };
    return { outcome: prePostTailMsgId ? 'window_truncated' : 'window_unprovable', message: null };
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
    const sentPendingOnPost = Boolean(sendRes.message?.pending === true);
    const effectiveRootId = topicRootId || sentMsgId;
    return {
      botId: resolvedBotId,
      sentMsgId,
      sentThread,
      sentPendingOnPost,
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
    initialSawUnattributableReply = false,
    onSawUnattributableReply = null,
    initialExcludedReplyIds = [],
    onExcludeReplyIds = null,
    timeoutMs,
    onProgress,
  }) {
    const resolvedBotId = botId || (await this.resolveTargetBotId(hostId));
    const effectiveRootId = topicRootId || sentMsgId;
    const deadline = Date.now() + (timeoutMs ?? this.replyTimeoutMs);
    let latestBotMessage = null;
    let lastStreamedText = '';
    let idleStableChecks = 0;
    let idleNoReplyChecks = 0;
    let sawUnattributableReply = Boolean(initialSawUnattributableReply);
    const excludedReplyIds = new Set(dedupeStringsPreserveOrder(initialExcludedReplyIds));

    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, this.pollIntervalMs));
      const qs = usingExistingTopic
        ? `messages?bot=${encodeURIComponent(resolvedBotId)}&topic=${encodeURIComponent(effectiveRootId)}&limit=${RECONCILE_WINDOW_LIMIT}`
        : `messages?bot=${encodeURIComponent(resolvedBotId)}&limit=50`;
      let view = await this.apiCall(hostId, 'GET', qs);
      let items = this._extractStrictMessagesItems(view, `host=${hostId} poll`);
      let fellBackToMainTimeline = false;

      if (usingExistingTopic && !items.some((m) => String(m?.id || '') === sentMsgId)) {
        const mainView = await this.apiCall(
          hostId,
          'GET',
          `messages?bot=${encodeURIComponent(resolvedBotId)}&limit=50`,
        );
        const mainItems = this._extractStrictMessagesItems(mainView, `host=${hostId} poll-main`);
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
        ignoredReplyIds: excludedReplyIds,
        requireExplicitReplyTo,
      });

      // P1-R6-10: Persist the fact that an unlinked reply was blocked under `requireExplicitReplyTo`
      // so excluding its ID does NOT erase the signal when the bot later turns idle!
      if (requireExplicitReplyTo && attribution.unlinkedRepliesBlocked && !sawUnattributableReply) {
        sawUnattributableReply = true;
        if (typeof onSawUnattributableReply === 'function') {
          await Promise.resolve(onSawUnattributableReply());
        }
      }

      // P0-R3-02: Persist EVERY newly seen pre-start/pending reply ID immediately to SQLite!
      const newlyExcluded = [];
      for (const preId of attribution.preStartReplyIds) {
        if (!excludedReplyIds.has(preId)) {
          excludedReplyIds.add(preId);
          newlyExcluded.push(preId);
        }
      }
      if (newlyExcluded.length > 0 && typeof onExcludeReplyIds === 'function') {
        await Promise.resolve(onExcludeReplyIds(newlyExcluded));
      }

      // Hard streaming bottom line: NEVER stream when sentPending or when requireExplicitReplyTo blocks unlinked replies!
      if (!attribution.sentPending && attribution.replies.length > 0) {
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
            botIdleConfirmed: true,
            botId: resolvedBotId,
            topicRootId: effectiveRootId,
            sentMessageId: sentMsgId,
            replyMessageId: String(latestBotMessage.id || ''),
            replyText: String(latestBotMessage.text || '').trim(),
          };
        }
      } else if (!latestBotMessage && !stillAnswering) {
        if (attribution.interruptedByNextUser) {
          const err = new Error(
            `DSH_BOT_REPLY_UNATTRIBUTABLE: host=${hostId} 无法安全归属 @${this.targetHandle} 回复（主时间线/话题并发冲突），已拦截以防串投内部回复`,
          );
          err.code = 'DSH_BOT_REPLY_UNATTRIBUTABLE';
          throw err;
        }
        if (requireExplicitReplyTo) {
          // P1-R6-10: Confirm bot + scope strictly idle -> terminate immediately as `unattributable_blocked`
          // instead of spinning 20 retries (~60 min) holding the lease!
          const strictIdle = await this.probeMainTimelineIdle({
            hostId,
            botId: resolvedBotId,
            sentMsgId,
            topicRootId: usingExistingTopic ? effectiveRootId : '',
          });
          if (strictIdle.idle) {
            idleNoReplyChecks += 1;
            if (sawUnattributableReply || attribution.unlinkedRepliesBlocked || idleNoReplyChecks >= 2) {
              const err = new Error(
                `DSH_BOT_REPLY_UNATTRIBUTABLE: host=${hostId} @${this.targetHandle} 已转空闲但缺少显式 replyTo 归属回复，已立即终止隔离以放行后续会话`,
              );
              err.code = 'DSH_BOT_REPLY_UNATTRIBUTABLE';
              throw err;
            }
          } else {
            idleNoReplyChecks = 0;
          }
        }
        idleStableChecks = 0;
      } else {
        idleStableChecks = 0;
        idleNoReplyChecks = 0;
      }
    }

    if (latestBotMessage) {
      // P0-R4-01 & P0-R6-01: Verify bot & scope are strictly idle before caller may release lease!
      const idleCheck = await this.probeMainTimelineIdle({
        hostId,
        botId: resolvedBotId,
        sentMsgId,
        topicRootId: usingExistingTopic ? effectiveRootId : '',
      });
      return {
        ok: true,
        timedOut: true,
        botIdleConfirmed: Boolean(idleCheck.idle),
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
  maxAckAttempts = DEFAULT_MAX_ACK_ATTEMPTS,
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
  /** @type {Map<string, Promise<void>>} */
  const mainTimelineInProcLocks = new Map();

  function withMainTimelineInProcLock(hostId, botId, scopeKeyOrFn, maybeFn) {
    const scopeKey = typeof scopeKeyOrFn === 'function' ? MAIN_TIMELINE_SCOPE_KEY : String(scopeKeyOrFn || MAIN_TIMELINE_SCOPE_KEY);
    const fn = typeof scopeKeyOrFn === 'function' ? scopeKeyOrFn : maybeFn;
    const key = `${String(hostId).toLowerCase()}::${String(botId)}::${scopeKey}`;
    const prev = mainTimelineInProcLocks.get(key) ?? Promise.resolve();
    let release;
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    const chained = prev.catch(() => undefined).then(() => gate);
    mainTimelineInProcLocks.set(key, chained);
    return prev
      .catch(() => undefined)
      .then(fn)
      .finally(() => {
        release();
        if (mainTimelineInProcLocks.get(key) === chained) {
          mainTimelineInProcLocks.delete(key);
        }
      });
  }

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

  const speakerPromptLocks = new Map();
  /** @type {Map<string, Set<number>>} Track in-flight disambiguation prompt versions per speaker (P1-R5-03) */
  const inFlightDisambigPrompts = new Map();
  async function withSpeakerPromptLock(channelKey, senderStaffId, fn) {
    const key = `${String(channelKey || '')}::${String(senderStaffId || 'unknown')}`;
    const prev = speakerPromptLocks.get(key) ?? Promise.resolve();
    let release;
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    const chained = prev.catch(() => undefined).then(() => gate);
    speakerPromptLocks.set(key, chained);
    await prev.catch(() => undefined);
    try {
      return await fn();
    } finally {
      release();
      if (speakerPromptLocks.get(key) === chained) {
        speakerPromptLocks.delete(key);
      }
    }
  }

  function hasOlderInFlightDisambigPrompt(channelKey, senderStaffId, currentVersion) {
    const key = `${String(channelKey || '')}::${String(senderStaffId || 'unknown')}`;
    const set = inFlightDisambigPrompts.get(key);
    if (!set || set.size === 0) return false;
    for (const ver of set) {
      if (ver > 0 && ver < Number(currentVersion || 0)) return true;
    }
    return false;
  }

  async function attemptPromptDelivery(
    promptId,
    { ignoreBackoff = false, reemitDepth = 0, serializeSpeaker = false } = {},
  ) {
    if (stopped) return { delivered: false, status: 'stopped' };
    const runAttempt = async () => {
      const claimToken = `pclaim-${randomUUID().slice(0, 8)}`;
      const prompt = store.tryClaimPrompt(promptId, claimToken, now(), {
        ignoreBackoff,
        leaseMs: claimLeaseMs,
      });
      if (!prompt) return { delivered: false, status: 'skipped' };

      const spKey = `${String(prompt.channelKey || '')}::${String(prompt.senderStaffId || 'unknown')}`;
      const pVer = Number(prompt.disambiguationVersion || 0);
      if (pVer > 0) {
        if (!inFlightDisambigPrompts.has(spKey)) inFlightDisambigPrompts.set(spKey, new Set());
        inFlightDisambigPrompts.get(spKey).add(pVer);
      }

      try {
        await sendReplyToDingTalk(prompt.msg, prompt.title, prompt.markdown);
        const done = store.markPromptCompleted(prompt.promptId, {
          claimToken,
          expectedDisambigVersion: prompt.disambiguationVersion,
          nowMs: now(),
        });
        // P1-R4-08 & P1-R5-03: If stale B/A prompt landed in DingTalk AFTER being superseded by newer active C/A,
        // `markPromptCompleted` atomically set `numeric_choice_blocked = 1`; now immediately emit corrective C/A card!
        // `numeric_choice_blocked` stays 1 until DingTalk confirms the corrective C/A card is delivered!
        if (!done.completed && done.supersededInFlight && done.activeDisambiguation && reemitDepth < 1) {
          const latestDis = done.activeDisambiguation;
          const freshMarkdown = formatDisambiguationPrompt(
            latestDis.options,
            '提醒：您的待回复事项已更新，请以本条最新序号为准回复（如 `1`）：',
          );
          const reemitEnq = store.enqueueControlPromptAtomic({
            inboundSeq: 0,
            msg: prompt.msg,
            title: prompt.title,
            markdown: freshMarkdown,
            promptKind: 'disambiguation_prompted',
            terminalEventStatus: 'disambiguation_prompted',
            explicitDisambiguationVersion: latestDis.version,
            maxAttempts: maxDeliveryAttempts,
            nowMs: now(),
          });
          await attemptPromptDelivery(reemitEnq.promptId, {
            ignoreBackoff: true,
            reemitDepth: reemitDepth + 1,
            serializeSpeaker: false,
          });
          return { delivered: false, status: 'superseded_reemitted_latest' };
        }
        return {
          delivered: Boolean(done.completed),
          status: done.completed ? 'completed' : 'superseded',
        };
      } catch (err) {
        stats.errorCount += 1;
        const res = store.recordPromptAttemptError(prompt.promptId, err?.message || String(err), {
          claimToken,
          expectedDisambigVersion: prompt.disambiguationVersion,
          nextRetryAt: computeNextRetryAt(prompt.attempts + 1),
          maxAttempts: maxDeliveryAttempts,
          nowMs: now(),
          definiteLocalPreSendFailure: isDefiniteLocalPreSendPromptError(err),
        });
        // P1-R6-03: Unknown/network exception on a superseded stale prompt may have landed in DingTalk!
        // `recordPromptAttemptError` atomically persisted `numeric_choice_blocked = 1`; now emit corrective card!
        if (res.staleUnknownDelivery && res.activeDisambiguation && reemitDepth < 1) {
          const latestDis = res.activeDisambiguation;
          const freshMarkdown = formatDisambiguationPrompt(
            latestDis.options,
            '提醒：您的待回复事项已更新，请以本条最新序号为准回复（如 `1`）：',
          );
          const reemitEnq = store.enqueueControlPromptAtomic({
            inboundSeq: 0,
            msg: prompt.msg,
            title: prompt.title,
            markdown: freshMarkdown,
            promptKind: 'disambiguation_prompted',
            terminalEventStatus: 'disambiguation_prompted',
            explicitDisambiguationVersion: latestDis.version,
            maxAttempts: maxDeliveryAttempts,
            nowMs: now(),
          });
          await attemptPromptDelivery(reemitEnq.promptId, {
            ignoreBackoff: true,
            reemitDepth: reemitDepth + 1,
            serializeSpeaker: false,
          });
          return { delivered: false, status: 'superseded_error_reemitted_latest' };
        }
        return { delivered: false, status: res.status };
      } finally {
        if (pVer > 0) {
          const set = inFlightDisambigPrompts.get(spKey);
          if (set) {
            set.delete(pVer);
            if (set.size === 0) inFlightDisambigPrompts.delete(spKey);
          }
        }
        store.releasePromptClaim(prompt.promptId, claimToken);
      }
    };

    if (!serializeSpeaker || reemitDepth > 0) {
      return await runAttempt();
    }
    const peek = store.db
      .prepare('SELECT channel_key, sender_staff_id FROM dingtalk_pending_prompts WHERE prompt_id = ?')
      .get(promptId);
    if (!peek) return { delivered: false, status: 'skipped' };
    return await withSpeakerPromptLock(peek.channel_key, peek.sender_staff_id, runAttempt);
  }

  async function drainPendingPrompts({ ignoreBackoff = false } = {}) {
    if (stopped) return { delivered: 0 };
    const prompts = store.listPendingPrompts();
    let delivered = 0;
    for (const p of prompts) {
      const res = await attemptPromptDelivery(p.promptId, {
        ignoreBackoff,
        serializeSpeaker: true,
      });
      if (res.delivered) delivered += 1;
    }
    return { delivered };
  }

  /**
   * P1-R3-03, P0-R6-01 & P1-R6-06: Demote any orphan active leases whose owners terminated,
   * then reconcile all `draining` scope leases (`__main__` & `topic:<root>`) once strictly idle!
   */
  async function reconcileDrainingLeases() {
    store.demoteOrphanActiveLeasesToDraining(now());
    const draining = store.listDrainingMainTimelineLeases();
    let released = 0;
    for (const lease of draining) {
      const hostRec = hostStore.get(lease.hostId);
      if (!hostRec || hostRec.disabled || !isHostOnline(lease.hostId) || !checkHostSupportsInternalDsh(lease.hostId)) {
        continue;
      }
      try {
        const probe = await tunnelBots.probeMainTimelineIdle({
          hostId: lease.hostId,
          botId: lease.botId,
          sentMsgId: lease.sentMsgId,
          topicRootId: topicRootIdFromScopeKey(lease.scopeKey),
        });
        if (probe.idle) {
          store.releaseMainTimelineLease(
            lease.hostId,
            lease.botId,
            lease.ownerDeliveryId,
            lease.scopeKey,
          );
          released += 1;
        }
      } catch {}
    }
    return released;
  }

  function resolveScopedTopicFor(
    hostId,
    channelKey,
    scene,
    jobTitle,
    explicitTopicRootId = '',
    speakerSession = null,
    senderStaffId = '',
    conversationType = '',
  ) {
    if (explicitTopicRootId) return explicitTopicRootId;
    const isGroup = isGroupChannel(channelKey, conversationType);
    const effectiveSender = String(
      senderStaffId || speakerSession?.senderStaffId || speakerSession?.hmStaffId || '',
    ).trim();
    const topicChannelKey = buildScopedTopicChannelKey(channelKey, effectiveSender, conversationType);
    if (topicChannelKey) {
      const scoped = store.getScopedTopic(hostId, topicChannelKey, scene, jobTitle);
      if (scoped?.topicRootId) return scoped.topicRootId;
    }
    const sess = isGroup ? speakerSession : speakerSession || store.getSession(channelKey);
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
    const legacy = store.getSession(msg.channelKey);
    if (msg.conversationType === 'dm') {
      return legacy;
    }
    // P1-R9-01: Safe same-speaker fallback for legacy group sessions (strictly same hmStaffId; NEVER leaks to others!)
    if (
      legacy &&
      senderKey &&
      senderKey !== 'unknown' &&
      String(legacy.hmStaffId || '').trim() === senderKey
    ) {
      return legacy;
    }
    return null;
  }

  /**
   * Process a claimed FIFO head item through the durable 5-stage state machine:
   * `pending` -> `posting_unknown` -> `awaiting_reply` -> `awaiting_dingtalk_ack` -> `completed`.
   * Enforces persistent main-timeline lease (P0-R3-01), persistent excluded reply IDs (P0-R3-02),
   * draining idle-reconcile release (P1-R3-03), and window-boundary fail-closed reconcile (P1-R3-05).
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

    if (
      item.status === 'pending' ||
      item.status === 'posting_unknown' ||
      item.status === 'awaiting_reply'
    ) {
      const hostRec = hostStore.get(hostId);
      const online = Boolean(hostRec && !hostRec.disabled && isHostOnline(hostId));
      const capable = online && Boolean(checkHostSupportsInternalDsh(hostId));

      if (!online || !capable) {
        const errCode = !online ? 'HOST_OFFLINE' : 'AGENT_CAPABILITY_UNSUPPORTED';
        const waitInfo = store.recordDeliveryWait(item.deliveryId, errCode, {
          nextRetryAt: now() + Math.min(retryMaxDelayMs, Math.max(retryBaseDelayMs, 1000)),
          nowMs: now(),
          offlineMaxAgeMs,
        });
        if (waitInfo.status === 'expired_offline' && item.botId && !item.usingExistingTopic) {
          store.markMainTimelineLeaseDraining(
            hostId,
            item.botId,
            item.deliveryId,
            { sentMsgId: item.sentMsgId, sentThread: item.sentThread },
            now(),
          );
        }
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

    let current = item;
    // P1-R6-06: If channel was removed from allowlist after queuing, terminate & drain any active lease immediately!
    if (!isChannelAllowed(msg)) {
      store.markDeliveryBlockedAllowlist(current.deliveryId, now());
      return {
        ok: false,
        status: 'blocked_allowlist',
        hostId,
        deliveryId: current.deliveryId,
        advance: true,
      };
    }
    if (
      current.status === 'pending' ||
      current.status === 'posting_unknown' ||
      current.status === 'awaiting_reply'
    ) {
      let resolvedBotId = current.botId || '';
      let holdsScopeLease = false;
      let leaseScopeKey = MAIN_TIMELINE_SCOPE_KEY;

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
                senderKey,
                msg.conversationType || '',
              );
        const usingTopicScope =
          current.status === 'pending' ? Boolean(effectiveTopicRoot) : Boolean(current.usingExistingTopic);
        const scopeTopicRootId = usingTopicScope ? effectiveTopicRoot : '';
        leaseScopeKey = scopeKeyForTopic(scopeTopicRootId);

        const executeBotPhase = async () => {
          // P0-R3-01, P1-R3-03 & P0-R6-01: Acquire persistent scope lease (`__main__` OR `topic:<root>`) BEFORE POST!
          const acq = store.tryAcquireMainTimelineLease(
            hostId,
            resolvedBotId,
            current.deliveryId,
            now(),
            leaseScopeKey,
          );
          if (!acq.acquired) {
            if (acq.reason === 'draining' && acq.lease) {
              const probe = await tunnelBots.probeMainTimelineIdle({
                hostId,
                botId: resolvedBotId,
                sentMsgId: acq.lease.sentMsgId,
                topicRootId: scopeTopicRootId,
              });
              if (probe.idle) {
                const swapped = store.releaseDrainingAndAcquireMainTimelineLease(
                  hostId,
                  resolvedBotId,
                  acq.lease.ownerDeliveryId,
                  current.deliveryId,
                  now(),
                  leaseScopeKey,
                );
                if (!swapped.acquired) {
                  const busyErr = new Error(
                    `TIMELINE_LEASE_BUSY: host=${hostId} scope=${leaseScopeKey} 租约正被其他轮次占用`,
                  );
                  busyErr.code = 'TIMELINE_LEASE_BUSY';
                  throw busyErr;
                }
              } else {
                const busyErr = new Error(
                  `TIMELINE_LEASE_BUSY: host=${hostId} scope=${leaseScopeKey} 前序轮次仍在排空，暂缓发送以防串投`,
                );
                busyErr.code = 'TIMELINE_LEASE_BUSY';
                throw busyErr;
              }
            } else {
              const busyErr = new Error(
                `TIMELINE_LEASE_BUSY: host=${hostId} scope=${leaseScopeKey} 租约正被 ${acq.lease?.ownerDeliveryId || '其他轮次'} 持有`,
              );
              busyErr.code = 'TIMELINE_LEASE_BUSY';
              throw busyErr;
            }
          }
          holdsScopeLease = true;

          // P1-R2-04, P1-R3-05, P0-R5-01, P0-R6-01 & P1-R6-09: Window-bounded fail-closed reconcile of `posting_unknown`!
          if (current.status === 'posting_unknown') {
            const recon = await tunnelBots.findPostedDeliveryMessage({
              hostId,
              botId: resolvedBotId,
              topicRootId: current.topicRootId,
              usingExistingTopic: current.usingExistingTopic,
              deliveryId: current.deliveryId,
              prePostTailMsgId: current.prePostTailMsgId,
              postingStartedAt: current.postingStartedAt,
            });
            if (recon.outcome === 'found' && recon.message?.id) {
              const recoveredRoot = current.usingExistingTopic
                ? current.topicRootId || String(recon.message.id)
                : String(recon.message.id);
              // P0-R5-01 & P0-R6-01: On ANY `posting_unknown` recovery (both main timeline AND shared topicRootId),
              // the disconnect blind window means we cannot prove no concurrent turn interleaved ->
              // unconditionally persist `sentPendingOnPost = true` (strict explicit replyTo only)!
              const recoveredPendingOnPost = true;
              store.markDeliverySentToBot(current.deliveryId, {
                botId: resolvedBotId,
                sentMsgId: String(recon.message.id),
                sentThread: String(recon.message.thread || ''),
                topicRootId: recoveredRoot,
                usingExistingTopic: current.usingExistingTopic,
                sentPendingOnPost: recoveredPendingOnPost,
              });
              if (holdsScopeLease) {
                store.updateMainTimelineLeaseMeta(
                  hostId,
                  resolvedBotId,
                  current.deliveryId,
                  { sentMsgId: String(recon.message.id), sentThread: String(recon.message.thread || '') },
                  now(),
                  leaseScopeKey,
                );
              }
              current = store.getDelivery(current.deliveryId);
            } else if (recon.outcome === 'not_found_proven') {
              store.revertDeliveryToPending(current.deliveryId);
              current = store.getDelivery(current.deliveryId);
            } else {
              // Window truncated or anchor missing (`window_unprovable`) -> fail closed! NEVER double-POST! (P1-R3-05 & P1-R6-09)
              const truncErr = new Error(
                `POSTING_UNKNOWN_WINDOW_TRUNCATED: (${recon.outcome}) 无法在最近 ${RECONCILE_WINDOW_LIMIT} 条消息窗口内证明投递 ${current.deliveryId} 未发出，已阻断盲重投`,
              );
              truncErr.code = 'POSTING_UNKNOWN_WINDOW_TRUNCATED';
              throw truncErr;
            }
          }

          if (current.status === 'pending') {
            // P0-R4-02, P0-R5-01 & P0-R6-01: Unconditionally probe scope idle BEFORE EVERY POST
            // (covering both `__main__` AND shared `topicRootId`, fresh turns AND `posting_unknown -> pending` retries)!
            const prePostIdle = await tunnelBots.probeMainTimelineIdle({
              hostId,
              botId: resolvedBotId,
              topicRootId: scopeTopicRootId,
            });
            if (!prePostIdle.idle) {
              store.releaseMainTimelineLease(hostId, resolvedBotId, current.deliveryId, leaseScopeKey);
              holdsScopeLease = false;
              const busyErr = new Error(
                `BOT_MAIN_TIMELINE_BUSY: host=${hostId} scope=${leaseScopeKey} @${tunnelBots.targetHandle} 当前忙碌或状态未知，暂缓写入以防串答`,
              );
              busyErr.code = 'BOT_MAIN_TIMELINE_BUSY';
              throw busyErr;
            }

            // P0-R3-02, P1-R3-03, P1-R3-05, P0-R6-01 & P1-R6-09: Fail-closed baseline snapshot BEFORE AI card & POST!
            let prePostTailMsgId = '';
            let baselineItems = [];
            try {
              const snap = await tunnelBots.snapshotTimelineBaseline({
                hostId,
                botId: resolvedBotId,
                topicRootId: effectiveTopicRoot,
                usingExistingTopic: Boolean(effectiveTopicRoot),
              });
              prePostTailMsgId = snap.prePostTailMsgId;
              baselineItems = snap.baselineItems;
            } catch (snapErr) {
              // Nothing was POSTed yet -> release lease cleanly so retry or another turn is not deadlocked!
              if (holdsScopeLease) {
                store.releaseMainTimelineLease(hostId, resolvedBotId, current.deliveryId, leaseScopeKey);
                holdsScopeLease = false;
              }
              throw snapErr;
            }

            // Launch live emotion & AI card ONLY after lease + pre-POST idle probe + baseline snapshot confirm sendability!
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

            const existingBotReplyIds = baselineItems.filter((it) => it.isBot).map((it) => it.id);

            const postingStartedAt = now();
            store.markDeliveryPostingUnknown(current.deliveryId, {
              botId: resolvedBotId,
              topicRootId: effectiveTopicRoot,
              usingExistingTopic: Boolean(effectiveTopicRoot),
              prePostTailMsgId,
              excludedReplyIds: existingBotReplyIds,
              postingStartedAt,
            });
            if (holdsScopeLease && prePostTailMsgId) {
              store.updateMainTimelineLeaseMeta(
                hostId,
                resolvedBotId,
                current.deliveryId,
                { baselineMsgId: prePostTailMsgId },
                now(),
                leaseScopeKey,
              );
            }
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
              const definitePrePersistReject =
                postErr?.status === 503 ||
                (Number(postErr?.status) >= 400 && Number(postErr?.status) < 500);
              if (definitePrePersistReject) {
                store.revertDeliveryToPending(current.deliveryId);
                current = store.getDelivery(current.deliveryId);
                // Safe to release lease immediately if POST was definitively rejected before entering DSH!
                if (holdsScopeLease) {
                  store.releaseMainTimelineLease(hostId, resolvedBotId, current.deliveryId, leaseScopeKey);
                  holdsScopeLease = false;
                }
              }
              throw postErr;
            }
            const sentIdxInBaseline = baselineItems.findIndex((it) => it.id === posted.sentMsgId);
            if (sentIdxInBaseline >= 0) {
              // Only possible in stateless mocks where sentMsgId already existed in pre-POST GET /messages
              store.setDeliveryExcludedReplyIds(
                current.deliveryId,
                baselineItems
                  .slice(0, sentIdxInBaseline)
                  .filter((it) => it.isBot)
                  .map((it) => it.id),
              );
            }
            store.markDeliverySentToBot(current.deliveryId, posted);
            if (holdsScopeLease) {
              store.updateMainTimelineLeaseMeta(
                hostId,
                resolvedBotId,
                current.deliveryId,
                { sentMsgId: posted.sentMsgId, sentThread: posted.sentThread },
                now(),
                leaseScopeKey,
              );
            }
            current = store.getDelivery(current.deliveryId);
          }

          const botRes = await tunnelBots.waitForReply({
            hostId,
            botId: current.botId || resolvedBotId,
            sentMsgId: current.sentMsgId,
            sentThread: current.sentThread,
            topicRootId: current.topicRootId,
            usingExistingTopic: current.usingExistingTopic,
            requireExplicitReplyTo: Boolean(
              current.sentPendingOnPost || current.requireExplicitReplyTo,
            ),
            initialSawUnattributableReply: Boolean(current.sawUnattributableReply),
            onSawUnattributableReply: () => {
              store.markDeliverySawUnattributableReply(current.deliveryId);
            },
            initialExcludedReplyIds: current.excludedReplyIds,
            onExcludeReplyIds: (newIds) => {
              store.mergeDeliveryExcludedReplyIds(current.deliveryId, newIds);
            },
            onProgress,
          });
          // P0-R4-01 & P0-R6-01: Only release scope lease when bot & scope are confirmed strictly idle!
          if (holdsScopeLease) {
            if (botRes.timedOut && !botRes.botIdleConfirmed) {
              store.markMainTimelineLeaseDraining(
                hostId,
                resolvedBotId,
                current.deliveryId,
                { sentMsgId: current.sentMsgId, sentThread: current.sentThread },
                now(),
                leaseScopeKey,
              );
            } else {
              store.releaseMainTimelineLease(hostId, resolvedBotId, current.deliveryId, leaseScopeKey);
            }
            holdsScopeLease = false;
          }
          return botRes;
        };

        const botRes = await withMainTimelineInProcLock(
          hostId,
          resolvedBotId,
          leaseScopeKey,
          executeBotPhase,
        );

        if (holdsScopeLease) {
          if (botRes.timedOut && !botRes.botIdleConfirmed) {
            store.markMainTimelineLeaseDraining(
              hostId,
              resolvedBotId,
              current.deliveryId,
              { sentMsgId: current.sentMsgId, sentThread: current.sentThread },
              now(),
              leaseScopeKey,
            );
          } else {
            store.releaseMainTimelineLease(hostId, resolvedBotId, current.deliveryId, leaseScopeKey);
          }
          holdsScopeLease = false;
        }

        store.markDeliveryAwaitingDingTalkAck(current.deliveryId, {
          replyMsgId: botRes.replyMessageId,
          replyText: botRes.replyText,
        });
        const speakerTopicKey = buildScopedTopicChannelKey(
          current.channelKey,
          msg.hmStaffId || '',
          msg.conversationType || '',
        );
        if (speakerTopicKey) {
          store.upsertScopedTopic(
            {
              hostId,
              channelKey: speakerTopicKey,
              scene: current.scene,
              jobTitle: current.jobTitle,
              topicRootId: botRes.topicRootId,
              zpBotId: botRes.botId,
            },
            now(),
          );
        }
        // P1-R3-10 & P1-R6-08: Preserve `confirmedSentSeq` when updating speaker session,
        // and do NOT overwrite speaker sticky session when an unrelated explicit `#C` completes
        // while an active A/B disambiguation is still open for this speaker!
        const activeDisForSpeaker = store.getDisambiguationState(
          current.channelKey,
          msg.hmStaffId || 'unknown',
          now(),
        );
        if (activeDisForSpeaker.state !== 'active') {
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
              confirmedSentSeq: Number(current.confirmedSentSeq || 0),
              inboundSeq: current.inboundSeq,
            },
            now(),
          );
        }
        if (current.askId) {
          store.markAskReplied(current.askId, now());
        }
        current = store.getDelivery(current.deliveryId);
      } catch (err) {
        const isUnattributable = err?.code === 'DSH_BOT_REPLY_UNATTRIBUTABLE';
        const isWindowTruncated = err?.code === 'POSTING_UNKNOWN_WINDOW_TRUNCATED';
        const isLeaseBusy =
          err?.code === 'TIMELINE_LEASE_BUSY' || err?.code === 'BOT_MAIN_TIMELINE_BUSY';
        const isEnvironmentWait =
          isLeaseBusy ||
          err?.code === 'HOST_OFFLINE' ||
          err?.code === 'AGENT_CAPABILITY_UNSUPPORTED' ||
          err?.status === 503;

        await cleanupLiveFailureUx(!isEnvironmentWait);

        if (isWindowTruncated) {
          stats.errorCount += 1;
          store.markDeliveryUnknownNeedsReconcile(current.deliveryId, err?.message || 'window_truncated');
          if (holdsScopeLease) {
            store.markMainTimelineLeaseDraining(
              hostId,
              resolvedBotId,
              current.deliveryId,
              { sentMsgId: current.sentMsgId, sentThread: current.sentThread },
              now(),
              leaseScopeKey,
            );
          }
          return {
            ok: false,
            status: 'unknown_delivery_needs_reconcile',
            code: 'POSTING_UNKNOWN_WINDOW_TRUNCATED',
            hostId,
            deliveryId: current.deliveryId,
            advance: true,
          };
        }

        if (isEnvironmentWait) {
          const waitInfo = store.recordDeliveryWait(
            current.deliveryId,
            err?.code || err?.message || 'HOST_OFFLINE',
            {
              nextRetryAt: now() + Math.min(retryMaxDelayMs, Math.max(retryBaseDelayMs, 50)),
              nowMs: now(),
              offlineMaxAgeMs,
            },
          );
          if (waitInfo.status === 'expired_offline' && holdsScopeLease) {
            store.markMainTimelineLeaseDraining(
              hostId,
              resolvedBotId,
              current.deliveryId,
              { sentMsgId: current.sentMsgId, sentThread: current.sentThread },
              now(),
              leaseScopeKey,
            );
          }
          if (
            !current.offlineNotified &&
            !isLeaseBusy &&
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
                : isLeaseBusy
                  ? 'queued_timeline_lease'
                  : 'queued_offline',
            hostId,
            deliveryId: current.deliveryId,
            advance: waitInfo.status === 'expired_offline',
          };
        }

        if (isUnattributable) {
          stats.errorCount += 1;
          store.markDeliveryUnattributableBlocked(
            current.deliveryId,
            err?.message || 'DSH_BOT_REPLY_UNATTRIBUTABLE',
            now(),
          );
          if (holdsScopeLease) {
            store.markMainTimelineLeaseDraining(
              hostId,
              resolvedBotId,
              current.deliveryId,
              { sentMsgId: current.sentMsgId, sentThread: current.sentThread },
              now(),
              leaseScopeKey,
            );
          }
          return {
            ok: false,
            status: 'unattributable_blocked',
            code: 'DSH_BOT_REPLY_UNATTRIBUTABLE',
            hostId,
            deliveryId: current.deliveryId,
            advance: true,
          };
        }

        const attemptInfo = store.recordDeliveryAttemptError(
          current.deliveryId,
          err?.message || String(err),
          {
            nextRetryAt: computeNextRetryAt(current.attempts + 1),
            maxAttempts: maxDeliveryAttempts,
          },
        );
        // P1-R3-03 & P1-R6-06: Once lease owner reaches terminal failure (`failed_permanent`),
        // switch lease to `'draining'` so idle-reconciliation releases it for subsequent turns!
        // If failure happened before POST (`current.status === 'pending'`), release lease cleanly!
        if (holdsScopeLease) {
          if (current.status === 'pending') {
            store.releaseMainTimelineLease(hostId, resolvedBotId, current.deliveryId, leaseScopeKey);
          } else if (attemptInfo.status === 'failed_permanent') {
            store.markMainTimelineLeaseDraining(
              hostId,
              resolvedBotId,
              current.deliveryId,
              { sentMsgId: current.sentMsgId, sentThread: current.sentThread },
              now(),
              leaseScopeKey,
            );
          }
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
        // P1-R6-07 & P1-R7-06: Track DingTalk ACK retries via independent `ack_attempts` (NEVER DSH `attempts`!)
        const ackLimit = Math.max(1, Number(maxAckAttempts || DEFAULT_MAX_ACK_ATTEMPTS));
        const isPermanentAckErr = isPermanentDingTalkDeliveryError(err);
        const nextAckAttempt = Number(current.ackAttempts || 0) + 1;
        const ackInfo = store.recordDeliveryAckError(
          current.deliveryId,
          `${isPermanentAckErr || nextAckAttempt >= ackLimit ? 'DINGTALK_REPLY_FAILED_PERMANENT' : 'DINGTALK_REPLY_FAILED'}: ${err?.message || String(err)}`,
          {
            nextRetryAt: computeNextRetryAt(nextAckAttempt),
            maxAckAttempts: ackLimit,
            isPermanent: isPermanentAckErr,
            nowMs: now(),
          },
        );
        return {
          ok: false,
          status: ackInfo.status,
          error: err?.message || String(err),
          hostId,
          deliveryId: current.deliveryId,
          advance: ackInfo.status === 'ack_failed_permanent',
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

  /**
   * Route and enqueue a SINGLE persisted inbound event (`status === 'received'`).
   */
  async function processSingleInboundEvent(ev) {
    const msg = ev.msg;
    const inboundSeq = ev.inboundSeq;
    const askHorizonSentSeq = ev.askHorizonSentSeq;
    if (!msg || !msg.text) {
      store.markInboundEventProcessed(inboundSeq, 'empty_text', now());
      return { ok: true, skipped: 'empty_text' };
    }

    stats.receivedCount += 1;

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
    let preserveSpeakerSessionForUnrelatedExplicit = false;

    // 1. Explicit ask-<hex> / #<hex> codes (P1-03, P1-R2-09, P1-R3-10)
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

      // P1-R2-09 & P1-R3-10: Merge & clear pending disambiguation ONLY when matchedAsk belongs to pending.options!
      // If `#C` is unrelated to pending A/B, deliver ONLY `#C`'s message and keep A/B disambiguation intact!
      const activeDisambig = store.getDisambiguationState(msg.channelKey, senderKey, now());
      if (activeDisambig.state === 'active' && activeDisambig.record) {
        const pending = activeDisambig.record;
        const belongsToPending = pending.options.some(
          (opt) => String(opt?.askId || '').toLowerCase() === matchedAsk.askId.toLowerCase(),
        );
        if (belongsToPending) {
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
          const matchedOptIdx =
            pending.options.findIndex(
              (opt) => String(opt?.askId || '').toLowerCase() === matchedAsk.askId.toLowerCase(),
            ) + 1;
          clearDisambiguationFor = {
            channelKey: msg.channelKey,
            senderStaffId: senderKey,
            consume: true,
            chosenIndex: matchedOptIdx,
          };
        } else {
          // Unrelated explicit `#C`: keep pending A/B untouched and do NOT overwrite A/B watermark/session!
          preserveSpeakerSessionForUnrelatedExplicit = true;
        }
      } else {
        confirmedSentSeq = Math.max(confirmedSentSeq, Number(matchedAsk.sentSeq || 0));
      }

      selectedAsk = matchedAsk;
      targetHostId = matchedAsk.hostId;
      effectiveScene = matchedAsk.scene;
      confirmedNow = !preserveSpeakerSessionForUnrelatedExplicit;
    }

    // 2. Per-sender pending disambiguation choice / supplemental buffering / expiry guard
    if (!targetHostId) {
      const disambigState = store.getDisambiguationState(msg.channelKey, senderKey, now());
      if (disambigState.state === 'active' && disambigState.record) {
        const pending = disambigState.record;
        const parsedChoice = parseDisambiguationOptionPrefix(trimmedText, pending.options.length);
        if (parsedChoice) {
          const idx = parsedChoice.index;
          // P1-R5-03 & P1-R6-02: Block bare numeric choice whenever:
          // 1. Corrective confirmation card is still pending (`pending.numericChoiceBlocked`) or older prompt is in-flight, OR
          // 2. This numeric event was ALREADY RECEIVED while blocked (`ev.receivedNumericBlocked`), OR
          // 3. This numeric event was received BEFORE the latest prompt was confirmed delivered (`inboundSeq <= pending.promptConfirmedInboundSeq`), OR
          // 4. This numeric event was received against an older disambiguation version (`ev.receivedDisambiguationVersion !== pending.version`)!
          const staleReceivedNumeric =
            Boolean(ev.receivedNumericBlocked) ||
            (Number(pending.promptConfirmedInboundSeq || 0) > 0 &&
              inboundSeq <= Number(pending.promptConfirmedInboundSeq)) ||
            (Number(ev.receivedDisambiguationVersion || 0) > 0 &&
              Number(ev.receivedDisambiguationVersion) !== Number(pending.version || 0));
          const activelyBlockedNumeric =
            pending.numericChoiceBlocked ||
            Number(pending.promptConfirmedAt || 0) <= 0 ||
            hasOlderInFlightDisambigPrompt(msg.channelKey, senderKey, pending.version);
          if (activelyBlockedNumeric || staleReceivedNumeric) {
            let promptPendingAck = Boolean(pending.numericChoiceBlocked || Number(pending.promptConfirmedAt || 0) <= 0);
            if (activelyBlockedNumeric) {
              // Retry any pending corrective prompt for this version, or enqueue a fresh one bound to pending.version
              const existingCorrective = store.db
                .prepare(
                  `SELECT prompt_id FROM dingtalk_pending_prompts
                   WHERE channel_key = ? AND sender_staff_id = ? AND disambiguation_version = ?
                     AND status = 'awaiting_prompt_ack'
                     AND prompt_seq > ?
                   ORDER BY prompt_seq DESC LIMIT 1`,
                )
                .get(
                  msg.channelKey,
                  senderKey,
                  Number(pending.version || 0),
                  Number(pending.numericBlockAfterPromptSeq || 0),
                );
              if (existingCorrective?.prompt_id) {
                const retryOut = await attemptPromptDelivery(String(existingCorrective.prompt_id), {
                  ignoreBackoff: true,
                });
                promptPendingAck = !retryOut.delivered;
              } else {
                const freshMarkdown = formatDisambiguationPrompt(
                  pending.options,
                  '提醒：由于此前选项顺序发生变更且最新选项卡尚未送达，已暂停本次数字选择以免投错；请以本条最新序号为准重新回复（或直接回复完整 `#编号`）：',
                );
                const enq = store.enqueueControlPromptAtomic({
                  inboundSeq: 0,
                  msg,
                  title: 'AI寻聘bot',
                  markdown: freshMarkdown,
                  promptKind: 'disambiguation_prompted',
                  terminalEventStatus: 'disambiguation_prompted',
                  explicitDisambiguationVersion: pending.version,
                  maxAttempts: maxDeliveryAttempts,
                  nowMs: now(),
                });
                const sentFresh = await attemptPromptDelivery(enq.promptId, { ignoreBackoff: true });
                promptPendingAck = !sentFresh.delivered;
              }
            }
            store.markInboundEventStatus?.(inboundSeq, 'disambiguation_numeric_blocked', now());
            store.markInboundEventProcessed(inboundSeq, 'disambiguation_numeric_blocked', now());
            return {
              ok: true,
              status: 'disambiguation_numeric_blocked',
              promptPendingAck,
              version: pending.version,
            };
          }

          const chosen = pending.options[idx - 1];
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
            const trailingNote = parsedChoice.trailingText;
            if (trailingNote) bufferedTexts.push(`（补充说明：${trailingNote}）`);
            effectiveUserText = bufferedTexts.join('\n').trim() || msg.text;
            effectiveMsg = {
              ...msg,
              hmStaffId: pending.senderStaffId || msg.hmStaffId,
              hmName: pending.senderName || msg.hmName,
            };
            confirmedSentSeq = Math.max(
              confirmedSentSeq,
              Number(pending.displayedMaxSentSeq || 0),
              Number(freshAsk.sentSeq || 0),
            );
            confirmedNow = true;
            clearDisambiguationFor = {
              channelKey: msg.channelKey,
              senderStaffId: senderKey,
              consume: true,
              chosenIndex: idx,
            };
          }
        } else {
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
              preserveNumericBlock: true,
            },
            successResult: {
              ok: true,
              status: 'disambiguation_buffered',
              messageCount: updatedMessages.length,
              optionCount: pending.options.length,
            },
          });
        }
      } else if (parseDisambiguationOptionPrefix(trimmedText)?.isBare) {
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

      // P1-R7-02 & P1-R8-04: If this message was received while a disambiguation menu was active (`receivedDisambiguationVersion > 0`
      // or `receivedNumericBlocked`), OR starts with a valid option number of a recently consumed menu (within `expires_at`),
      // and carried no valid explicit `#<askId>`, NEVER silently fall through to the just-selected speaker session!
      let matchesConsumedMenuNumber = false;
      if (
        !targetHostId &&
        disambigState.consumedRecord &&
        disambigState.consumedRecord.options.length > 0 &&
        parseDisambiguationOptionPrefix(trimmedText, disambigState.consumedRecord.options.length)
      ) {
        matchesConsumedMenuNumber = true;
      }
      if (
        !targetHostId &&
        (Number(ev.receivedDisambiguationVersion || 0) > 0 ||
          Boolean(ev.receivedNumericBlocked) ||
          matchesConsumedMenuNumber)
      ) {
        const remainingOpenAsks =
          askHorizonSentSeq >= 0
            ? store.listOpenAsksByChannel(msg.channelKey, 0, askHorizonSentSeq)
            : [];
        const allowedRemaining = remainingOpenAsks.filter((a) => a.hostId && allowedHostSet.has(a.hostId));
        const remainingByScope = new Map();
        for (const ask of allowedRemaining) {
          const scopeKey = `${ask.hostId}::${ask.scene}::${ask.jobTitle}`;
          if (!remainingByScope.has(scopeKey)) {
            remainingByScope.set(scopeKey, ask);
          }
        }
        if (remainingByScope.size >= 1) {
          const optionList = [...remainingByScope.values()];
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
            markdown: formatDisambiguationPrompt(
              options,
              '上一条菜单选择已生效，本条消息暂未自动转交以免发错对象；请确认本条消息要发送的对象并回复对应序号（如 `1`）：',
            ),
            promptKind: 'disambiguation_stale_reconfirm',
            terminalEventStatus: 'disambiguation_stale_reconfirm',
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
              status: 'disambiguation_stale_reconfirm',
              optionCount: options.length,
            },
          });
        }
        return await deliverControlPromptDurable({
          inboundSeq,
          msg,
          markdown:
            '上一条菜单选择已生效，本条消息暂未自动转交以免发错对象；请说明要发送给哪位招聘负责人或岗位后重新发送。',
          promptKind: 'disambiguation_stale_reconfirm',
          terminalEventStatus: 'disambiguation_stale_reconfirm',
          successResult: {
            ok: true,
            status: 'disambiguation_stale_reconfirm',
            optionCount: 0,
          },
        });
      }
    }

    // P1-R3-07: Fail closed when a migrated legacy inbound event lacks a verifiable ask horizon!
    if (!targetHostId && askHorizonSentSeq < 0) {
      return await deliverControlPromptDurable({
        inboundSeq,
        msg,
        markdown: '该历史消息缺少收件水位信息，为避免转交错对象已暂停投递，请说明岗位名称或附带追踪编号重发。',
        promptKind: 'legacy_horizon_unknown',
        terminalEventStatus: 'legacy_horizon_unknown',
        successResult: { ok: true, status: 'legacy_horizon_unknown' },
      });
    }

    // 3. New open asks strictly inside `(confirmedSentSeq, askHorizonSentSeq]`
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

    // 4. Existing sticky confirmed speaker session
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
      senderKey,
      msg.conversationType || '',
    );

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
        confirmedSentSeq,
        maxAttempts: maxDeliveryAttempts,
      },
      speakerSession: preserveSpeakerSessionForUnrelatedExplicit
        ? null
        : {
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
  }

  /**
   * P1-R3-06: Unified strict-ascending drain loop per `channelKey`.
   * Guarantees restart-orphaned `received` event seq=1 ALWAYS processes BEFORE newly arrived seq=2!
   */
  function drainChannelInboundEvents(channelKey, { targetInboundSeq = 0 } = {}) {
    const prev = channelQueues.get(channelKey) ?? Promise.resolve();
    let targetResult = null;
    const next = prev
      .catch(() => undefined)
      .then(async () => {
        while (!stopped) {
          const oldest = store.getOldestUnprocessedInboundEventForChannel(channelKey);
          if (!oldest) break;
          const res = await processSingleInboundEvent(oldest);
          if (targetInboundSeq && oldest.inboundSeq === targetInboundSeq) {
            targetResult = res;
          }
        }
        return targetResult ?? { ok: true, skipped: 'already_processed' };
      })
      .finally(() => {
        if (channelQueues.get(channelKey) === next) {
          channelQueues.delete(channelKey);
        }
      });
    channelQueues.set(channelKey, next);
    return next;
  }

  function recordInboundWithReceiptGuards(msg) {
    const senderKey = String(msg?.hmStaffId || 'unknown').trim() || 'unknown';
    const curDis = store.getDisambiguationState(msg.channelKey, senderKey, now());
    const hasOlderInFlight =
      curDis.state === 'active' &&
      Boolean(curDis.record) &&
      hasOlderInFlightDisambigPrompt(msg.channelKey, senderKey, curDis.record.version);
    return store.recordInboundEvent(msg, now(), { hasOlderInFlight });
  }

  async function processIncomingMessage(msg, existingInboundSeq = 0) {
    if (!msg || !msg.text) return { ok: true, skipped: 'empty_text' };
    let inboundSeq = Number(existingInboundSeq || 0);
    if (!inboundSeq) {
      const recorded = recordInboundWithReceiptGuards(msg);
      if (recorded.duplicate) {
        stats.dedupDroppedCount += 1;
        return { ok: true, skipped: 'duplicate' };
      }
      inboundSeq = recorded.inboundSeq;
    }
    return await drainChannelInboundEvents(msg.channelKey, { targetInboundSeq: inboundSeq });
  }

  function enqueueIncomingMessage(msg, existingInboundSeq = 0) {
    if (!msg || !msg.text) return Promise.resolve({ ok: true, skipped: 'empty_text' });
    let inboundSeq = Number(existingInboundSeq || 0);
    if (!inboundSeq) {
      const recorded = recordInboundWithReceiptGuards(msg);
      if (recorded.duplicate) {
        stats.dedupDroppedCount += 1;
        return Promise.resolve({ ok: true, skipped: 'duplicate' });
      }
      inboundSeq = recorded.inboundSeq;
    }
    return drainChannelInboundEvents(msg.channelKey, { targetInboundSeq: inboundSeq });
  }

  async function processPendingDeliveries({ hostId = null, ignoreBackoff = false } = {}) {
    if (stopped) return { flushed: 0, promptsDelivered: 0, leasesReleased: 0 };
    // 1. Drain any unrouted `received` inbound events strictly oldest-first per channel (P1-R3-06)
    const pendingChannels = store.listChannelsWithUnprocessedInboundEvents();
    for (const ck of pendingChannels) {
      if (channelQueues.has(ck)) continue;
      await drainChannelInboundEvents(ck).catch(() => undefined);
    }

    // 2. Reconcile draining main-timeline leases so idle bots unblock queued Turn-1 DMs (P1-R3-03)
    const leasesReleased = await reconcileDrainingLeases();

    // 3. Deliver version-verified pending control prompts (P1-R2-13 & P1-R3-09)
    const promptRes = await drainPendingPrompts({ ignoreBackoff });

    // 4. Drain active host/channel FIFO delivery queues (multi-pass while progress releases main-timeline leases)
    let flushed = 0;
    const maxPasses = 8;
    for (let pass = 0; pass < maxPasses && !stopped; pass += 1) {
      const pairs = store.listActiveHostChannelPairs(hostId);
      if (pairs.length === 0) break;
      let passFlushed = 0;
      for (const pair of pairs) {
        if (!allowedHostSet.has(pair.hostId)) continue;
        const out = await drainHostChannelQueue(pair.hostId, pair.channelKey, { ignoreBackoff });
        passFlushed += Number(out?.flushed || 0);
      }
      flushed += passFlushed;
      const moreReleased = await reconcileDrainingLeases();
      if (passFlushed === 0 && moreReleased === 0) break;
    }
    return { flushed, promptsDelivered: promptRes.delivered, leasesReleased };
  }

  async function flushPendingForHost(rawHostId) {
    const hostId = String(rawHostId || '').trim().toLowerCase();
    if (!hostId || !allowedHostSet.has(hostId)) return { flushed: 0, promptsDelivered: 0, leasesReleased: 0 };
    store.resetRetryTimestampsForHost(hostId);
    return await processPendingDeliveries({ hostId, ignoreBackoff: true });
  }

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
      const recorded = msg.text
        ? recordInboundWithReceiptGuards(msg)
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

      store.finalizeOutboundAskReservation(reservation.reservedAskIds, now());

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
    reconcileDrainingLeases,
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

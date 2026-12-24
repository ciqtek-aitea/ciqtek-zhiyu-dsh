import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import {
  getDingTalkSceneLabel,
  parseDisambiguationOptionPrefix
} from '../../relay-gateway/src/dingtalk-envelope.mjs'

export const DINGTALK_SCENES = [
  'jd_clarify',
  'interview_schedule',
  'screening_reminder',
  'general_notice'
]
export const DEFAULT_DINGTALK_SCENE = 'jd_clarify'
export const MAIN_TIMELINE_SCOPE_KEY = '__main__'
export const EMPTY_TIMELINE_ANCHOR = '__empty__'
const VALID_DINGTALK_SCENES = new Set(DINGTALK_SCENES)

export function scopeKeyForTopic(topicRootId) {
  const clean = String(topicRootId || '').trim()
  return clean ? `topic:${clean}` : MAIN_TIMELINE_SCOPE_KEY
}

export function topicRootIdFromScopeKey(scopeKey) {
  const clean = String(scopeKey || '').trim()
  return clean.startsWith('topic:') ? clean.slice(6) : ''
}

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
        scope_lease_verified INTEGER NOT NULL DEFAULT 0,
        pre_post_tail_msg_id TEXT NOT NULL DEFAULT '',
        sent_msg_id TEXT NOT NULL DEFAULT '',
        sent_thread TEXT NOT NULL DEFAULT '',
        sent_pending_on_post INTEGER NOT NULL DEFAULT 0,
        saw_unattributable_reply INTEGER NOT NULL DEFAULT 0,
        excluded_reply_ids_json TEXT NOT NULL DEFAULT '[]',
        reply_msg_id TEXT NOT NULL DEFAULT '',
        reply_text TEXT NOT NULL DEFAULT '',
        ai_card_track_id TEXT NOT NULL DEFAULT '',
        received_at INTEGER NOT NULL,
        processed_at INTEGER,
        next_retry_at INTEGER NOT NULL DEFAULT 0,
        attempts INTEGER NOT NULL DEFAULT 0,
        ack_attempts INTEGER NOT NULL DEFAULT 0,
        last_error TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'received'
      );
      CREATE INDEX IF NOT EXISTS idx_bridge_inbound_channel ON dingtalk_inbound_events(channel_key, status, inbound_seq ASC);

      CREATE TABLE IF NOT EXISTS dingtalk_bridge_pending_prompts (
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
        max_attempts INTEGER NOT NULL DEFAULT 20,
        last_error TEXT NOT NULL DEFAULT '',
        delivered_at INTEGER,
        status TEXT NOT NULL DEFAULT 'awaiting_prompt_ack'
      );
      CREATE INDEX IF NOT EXISTS idx_bridge_prompts_status ON dingtalk_bridge_pending_prompts(status, next_retry_at ASC, created_at ASC);

      CREATE TABLE IF NOT EXISTS dingtalk_bridge_main_timeline_leases (
        bot_id TEXT NOT NULL,
        scope_key TEXT NOT NULL DEFAULT '__main__',
        owner_delivery_id TEXT NOT NULL,
        state TEXT NOT NULL DEFAULT 'active',
        sent_msg_id TEXT NOT NULL DEFAULT '',
        sent_thread TEXT NOT NULL DEFAULT '',
        acquired_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (bot_id, scope_key)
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
    this._ensureColumn('dingtalk_disambiguation_pending', 'version', 'INTEGER NOT NULL DEFAULT 0')
    this._ensureColumn('dingtalk_disambiguation_pending', 'numeric_choice_blocked', 'INTEGER NOT NULL DEFAULT 0')
    this._ensureColumn('dingtalk_disambiguation_pending', 'numeric_block_after_rowid', 'INTEGER NOT NULL DEFAULT 0')
    this._ensureColumn('dingtalk_disambiguation_pending', 'numeric_block_after_prompt_seq', 'INTEGER NOT NULL DEFAULT 0')
    this._ensureColumn('dingtalk_disambiguation_pending', 'prompt_confirmed_inbound_seq', 'INTEGER NOT NULL DEFAULT 0')
    const addedPromptConfirmedAtCol = this._ensureColumn(
      'dingtalk_disambiguation_pending',
      'prompt_confirmed_at',
      'INTEGER NOT NULL DEFAULT 0'
    )
    this._ensureColumn('dingtalk_disambiguation_pending', 'chosen_index', 'INTEGER NOT NULL DEFAULT 0')
    this._ensureColumn('dingtalk_disambiguation_pending', 'consumed_at', 'INTEGER NOT NULL DEFAULT 0')
    this._ensureColumn('dingtalk_bridge_pending_prompts', 'prompt_seq', 'INTEGER NOT NULL DEFAULT 0')
    this._ensureColumn('dingtalk_bridge_pending_prompts', 'disambiguation_version', 'INTEGER NOT NULL DEFAULT 0')
    this._ensureColumn('dingtalk_bridge_pending_prompts', 'prompt_kind', "TEXT NOT NULL DEFAULT 'control_prompt'")
    this._ensureColumn('dingtalk_bridge_pending_prompts', 'claim_token', "TEXT NOT NULL DEFAULT ''")
    this._ensureColumn('dingtalk_bridge_pending_prompts', 'claimed_at', 'INTEGER NOT NULL DEFAULT 0')
    const addedAskHorizonCol = this._ensureColumn(
      'dingtalk_inbound_events',
      'ask_horizon_sent_seq',
      'INTEGER NOT NULL DEFAULT 0'
    )
    this._ensureColumn('dingtalk_inbound_events', 'received_numeric_blocked', 'INTEGER NOT NULL DEFAULT 0')
    this._ensureColumn('dingtalk_inbound_events', 'received_disambiguation_version', 'INTEGER NOT NULL DEFAULT 0')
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
    const addedUsingExistingTopicCol = this._ensureColumn(
      'dingtalk_inbound_events',
      'using_existing_topic',
      'INTEGER NOT NULL DEFAULT 0'
    )
    this._ensureColumn('dingtalk_inbound_events', 'scope_lease_verified', 'INTEGER NOT NULL DEFAULT 0')
    this._ensureColumn('dingtalk_inbound_events', 'pre_post_tail_msg_id', "TEXT NOT NULL DEFAULT ''")
    this._ensureColumn('dingtalk_inbound_events', 'sent_msg_id', "TEXT NOT NULL DEFAULT ''")
    this._ensureColumn('dingtalk_inbound_events', 'sent_thread', "TEXT NOT NULL DEFAULT ''")
    this._ensureColumn('dingtalk_inbound_events', 'sent_pending_on_post', 'INTEGER NOT NULL DEFAULT 0')
    this._ensureColumn('dingtalk_inbound_events', 'saw_unattributable_reply', 'INTEGER NOT NULL DEFAULT 0')
    this._ensureColumn('dingtalk_inbound_events', 'excluded_reply_ids_json', "TEXT NOT NULL DEFAULT '[]'")
    this._ensureColumn('dingtalk_inbound_events', 'reply_msg_id', "TEXT NOT NULL DEFAULT ''")
    this._ensureColumn('dingtalk_inbound_events', 'reply_text', "TEXT NOT NULL DEFAULT ''")
    this._ensureColumn('dingtalk_inbound_events', 'ai_card_track_id', "TEXT NOT NULL DEFAULT ''")
    this._ensureColumn('dingtalk_inbound_events', 'processed_at', 'INTEGER')
    this._ensureColumn('dingtalk_inbound_events', 'ack_attempts', 'INTEGER NOT NULL DEFAULT 0')
    this._migrateBridgeLeasesTableIfNeeded(addedUsingExistingTopicCol)
    this._backfillSentSeq()
    this._backfillDisambiguationSentSeq()
    // P1-R8-05: Strict migration order — (1) restore sender_staff_id from msg_json, (2) backfill prompt_seq,
    // (3) audit/rebuild legacy pending prompts, (4) backfill prompt_confirmed_at ONLY when no pending prompt exists!
    this._backfillPendingPromptSendersIfNeeded()
    this._backfillPromptSeqIfNeeded()
    this._migrateLegacyPendingPromptsIfNeeded()
    this._backfillDisambiguationPromptConfirmedAtIfNeeded(addedPromptConfirmedAtCol)
    this._backfillLegacyGroupSpeakerSessionsIfNeeded()
    this._backfillInboundHorizonIfNeeded(addedAskHorizonCol)
    this.recoverInterruptedState()
    this.db.exec(
      'CREATE INDEX IF NOT EXISTS idx_asks_channel_scene ON dingtalk_outbound_asks(channel_key, scene, job_title, sent_at DESC);'
    )
  }

  _migrateBridgeLeasesTableIfNeeded(addedUsingExistingTopicCol = false) {
    const cols = this.db.prepare('PRAGMA table_info(dingtalk_bridge_main_timeline_leases)').all()
    const hasScopeKey = cols.some((c) => c.name === 'scope_key')
    const pkCols = cols
      .filter((c) => Number(c.pk) > 0)
      .sort((a, b) => Number(a.pk) - Number(b.pk))
      .map((c) => String(c.name))
    const expectedPk = ['bot_id', 'scope_key']
    const pkMatches =
      pkCols.length === expectedPk.length && pkCols.every((name, idx) => name === expectedPk[idx])
    const upgradedFromLegacyLeaseSchema = !(hasScopeKey && pkMatches)

    this.db.exec('BEGIN IMMEDIATE')
    try {
      const nowMs = Date.now()
      if (upgradedFromLegacyLeaseSchema) {
        const existingRows = this.db.prepare('SELECT * FROM dingtalk_bridge_main_timeline_leases').all()
        this.db.exec(`
          CREATE TABLE dingtalk_bridge_main_timeline_leases_v2 (
            bot_id TEXT NOT NULL,
            scope_key TEXT NOT NULL DEFAULT '__main__',
            owner_delivery_id TEXT NOT NULL,
            state TEXT NOT NULL DEFAULT 'active',
            sent_msg_id TEXT NOT NULL DEFAULT '',
            sent_thread TEXT NOT NULL DEFAULT '',
            acquired_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL,
            PRIMARY KEY (bot_id, scope_key)
          );
        `)
        const ins = this.db.prepare(
          `INSERT OR REPLACE INTO dingtalk_bridge_main_timeline_leases_v2
            (bot_id, scope_key, owner_delivery_id, state, sent_msg_id, sent_thread, acquired_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
        )
        for (const r of existingRows) {
          ins.run(
            String(r.bot_id || ''),
            String(r.scope_key || MAIN_TIMELINE_SCOPE_KEY),
            String(r.owner_delivery_id || ''),
            String(r.state || 'active'),
            String(r.sent_msg_id || ''),
            String(r.sent_thread || ''),
            Number(r.acquired_at || nowMs),
            Number(r.updated_at || nowMs)
          )
        }
        this.db.exec(`
          DROP TABLE dingtalk_bridge_main_timeline_leases;
          ALTER TABLE dingtalk_bridge_main_timeline_leases_v2 RENAME TO dingtalk_bridge_main_timeline_leases;
        `)
      }

      if (addedUsingExistingTopicCol) {
        this.db.exec(`
          UPDATE dingtalk_inbound_events
          SET using_existing_topic = 1
          WHERE using_existing_topic = 0
            AND resolved_topic_root_id != ''
            AND (sent_msg_id = '' OR resolved_topic_root_id != sent_msg_id);
        `)
      }

      // P0-R7-01, P0-R8-01, P0-R8-02 & P1-R8-03: Unified deterministic invariant on ALL non-terminal bridge events!
      // Single-user main timeline (`resolved_topic_root_id === sent_msg_id` with `using_existing_topic = 0`) is NEVER falsely blocked!
      const unverifiedSharedTopicRows = this.db
        .prepare(
          `SELECT inbound_seq, delivery_id, bot_id, resolved_topic_root_id, sent_msg_id, sent_thread,
                  using_existing_topic, reply_text, status
           FROM dingtalk_inbound_events
           WHERE scope_lease_verified = 0
             AND status IN ('posting_unknown', 'awaiting_reply', 'awaiting_dingtalk_ack')
             AND resolved_topic_root_id != ''
             AND (
               using_existing_topic = 1
               OR sent_msg_id = ''
               OR resolved_topic_root_id != sent_msg_id
             )`
        )
        .all()
      if (unverifiedSharedTopicRows.length > 0) {
        const markStrict = this.db.prepare(
          `UPDATE dingtalk_inbound_events
           SET using_existing_topic = 1,
               sent_pending_on_post = 1
           WHERE inbound_seq = ?`
        )
        const markAckBlocked = this.db.prepare(
          `UPDATE dingtalk_inbound_events
           SET using_existing_topic = 1,
               sent_pending_on_post = 1,
               status = 'unattributable_blocked',
               last_error = 'unverified_legacy_shared_topic_ack_blocked',
               processed_at = ?
           WHERE inbound_seq = ?`
        )
        const findBotByTopic = this.db.prepare(
          `SELECT zp_bot_id FROM dingtalk_topics WHERE topic_root_id = ? AND zp_bot_id != '' LIMIT 1`
        )
        const findBotBySess = this.db.prepare(
          `SELECT zp_bot_id FROM dingtalk_sessions WHERE topic_root_id = ? AND zp_bot_id != '' LIMIT 1`
        )
        const insTopicDrain = this.db.prepare(
          `INSERT OR IGNORE INTO dingtalk_bridge_main_timeline_leases
            (bot_id, scope_key, owner_delivery_id, state, sent_msg_id, sent_thread, acquired_at, updated_at)
           VALUES (?, ?, ?, 'draining', ?, ?, ?, ?)`
        )
        for (const r of unverifiedSharedTopicRows) {
          const tk = String(r.resolved_topic_root_id || '').trim()
          const isUnverifiedAck =
            String(r.status) === 'awaiting_dingtalk_ack' || String(r.reply_text || '').trim() !== ''
          if (isUnverifiedAck) {
            markAckBlocked.run(nowMs, Number(r.inbound_seq))
          } else {
            markStrict.run(Number(r.inbound_seq))
          }
          const b =
            String(r.bot_id || '').trim() ||
            String(findBotByTopic.get(tk)?.zp_bot_id || '').trim() ||
            String(findBotBySess.get(tk)?.zp_bot_id || '').trim()
          if (b && tk) {
            insTopicDrain.run(
              b,
              scopeKeyForTopic(tk),
              String(r.delivery_id || `seq-${r.inbound_seq}`),
              String(r.sent_msg_id || ''),
              String(r.sent_thread || ''),
              nowMs,
              nowMs
            )
          }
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

  /**
   * P1-R9-01 (Bridge symmetry): Materialize legacy `dingtalk_sessions` group rows with `hm_staff_id`
   * into per-speaker `dingtalk_speaker_sessions` (`INSERT OR IGNORE`) on startup.
   */
  _backfillLegacyGroupSpeakerSessionsIfNeeded() {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      this.db.exec(`
        INSERT OR IGNORE INTO dingtalk_speaker_sessions
          (channel_key, sender_staff_id, conversation_type, conversation_id, hm_name, zp_bot_id, topic_root_id, job_title, scene, active_ask_id, confirmed_sent_seq, status, updated_at)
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
          active_ask_id,
          confirmed_sent_seq,
          status,
          updated_at
        FROM dingtalk_sessions
        WHERE hm_staff_id != ''
          AND (conversation_type = 'group' OR channel_key LIKE 'group:%');
      `)
      this.db.exec(`
        INSERT OR IGNORE INTO dingtalk_topics
          (channel_key, scene, job_title, topic_root_id, zp_bot_id, updated_at)
        SELECT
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
      `)
      this.db.exec('COMMIT')
    } catch (err) {
      try {
        this.db.exec('ROLLBACK')
      } catch {}
      throw err
    }
  }

  _backfillInboundHorizonIfNeeded(addedAskHorizonCol) {
    if (!addedAskHorizonCol) return
    const candidates = this.db
      .prepare(
        `SELECT inbound_seq, channel_key, received_at
         FROM dingtalk_inbound_events
         WHERE status IN ('received', 'pending_retry') AND ask_horizon_sent_seq = 0`
      )
      .all()
    if (candidates.length === 0) return
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const findAsks = this.db.prepare(
        `SELECT sent_seq, sent_at FROM dingtalk_outbound_asks WHERE channel_key = ? AND sent_seq > 0`
      )
      const upd = this.db.prepare(
        `UPDATE dingtalk_inbound_events SET ask_horizon_sent_seq = ? WHERE inbound_seq = ?`
      )
      for (const ev of candidates) {
        const recAt = Number(ev.received_at || 0)
        const asks = findAsks.all(String(ev.channel_key))
        if (asks.length === 0) continue
        if (recAt <= 0 || asks.some((a) => Number(a.sent_at || 0) <= 0)) {
          upd.run(-1, Number(ev.inbound_seq))
          continue
        }
        let maxSeq = 0
        for (const a of asks) {
          if (Number(a.sent_at) <= recAt && Number(a.sent_seq) > maxSeq) {
            maxSeq = Number(a.sent_seq)
          }
        }
        upd.run(maxSeq, Number(ev.inbound_seq))
      }
      this.db.exec('COMMIT')
    } catch (err) {
      try {
        this.db.exec('ROLLBACK')
      } catch {}
      throw err
    }
  }

  recoverInterruptedState() {
    this.db.exec(`
      UPDATE dingtalk_bridge_pending_prompts
      SET claim_token = '', claimed_at = 0
      WHERE claim_token != '';
    `)
    this.demoteOrphanActiveLeasesToDraining()
  }

  _nextCounterInTx(counterName) {
    this.db
      .prepare(`INSERT OR IGNORE INTO dingtalk_counters (name, value) VALUES (?, 0)`)
      .run(counterName)
    this.db
      .prepare(`UPDATE dingtalk_counters SET value = value + 1 WHERE name = ?`)
      .run(counterName)
    const row = this.db
      .prepare(`SELECT value FROM dingtalk_counters WHERE name = ?`)
      .get(counterName)
    return Number(row?.value ?? 1)
  }

  _nextDisambiguationVersionInTx() {
    return this._nextCounterInTx('disambiguation_version')
  }

  _nextPromptSeqInTx() {
    return this._nextCounterInTx('prompt_seq')
  }

  _currentPromptSeqInTx() {
    const c = Number(
      this.db.prepare(`SELECT value FROM dingtalk_counters WHERE name = 'prompt_seq'`).get()?.value ?? 0
    )
    const mp = Number(
      this.db.prepare('SELECT COALESCE(MAX(prompt_seq), 0) AS mx FROM dingtalk_bridge_pending_prompts').get()?.mx ?? 0
    )
    return Math.max(c, mp)
  }

  _advancePromptSeqCounterInTx(minValue) {
    const target = Math.max(0, Number(minValue || 0))
    this.db
      .prepare(`INSERT OR IGNORE INTO dingtalk_counters (name, value) VALUES ('prompt_seq', 0)`)
      .run()
    this.db
      .prepare(`UPDATE dingtalk_counters SET value = MAX(value, ?) WHERE name = 'prompt_seq'`)
      .run(target)
  }

  /**
   * P1-R8-05 Step 1: Restore `sender_staff_id` on legacy `dingtalk_bridge_pending_prompts` rows
   * from `msg_json` / `dm:` channelKey BEFORE prompt audit or `prompt_confirmed_at` backfill!
   */
  _backfillPendingPromptSendersIfNeeded() {
    const missingSenders = this.db
      .prepare(
        `SELECT prompt_id, channel_key, msg_json FROM dingtalk_bridge_pending_prompts
         WHERE sender_staff_id = ''`
      )
      .all()
    if (missingSenders.length === 0) return
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const upd = this.db.prepare(
        `UPDATE dingtalk_bridge_pending_prompts SET sender_staff_id = ? WHERE prompt_id = ?`
      )
      for (const r of missingSenders) {
        let parsed = {}
        try {
          parsed = JSON.parse(String(r.msg_json || '{}'))
        } catch {
          parsed = {}
        }
        let sk = String(parsed.hmStaffId || parsed.senderStaffId || '').trim()
        if (!sk && String(r.channel_key || '').startsWith('dm:')) {
          sk = String(r.channel_key).slice(3).trim()
        }
        upd.run(sk || 'unknown', String(r.prompt_id))
      }
      this.db.exec('COMMIT')
    } catch (err) {
      try {
        this.db.exec('ROLLBACK')
      } catch {}
      throw err
    }
  }

  /**
   * P1-R7-05: Backfill monotonic `prompt_seq` onto `dingtalk_bridge_pending_prompts`
   * and align legacy `numeric_block_after_rowid` -> `numeric_block_after_prompt_seq`!
   */
  _backfillPromptSeqIfNeeded() {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const maxPromptSeq = Number(
        this.db.prepare('SELECT COALESCE(MAX(prompt_seq), 0) AS mx FROM dingtalk_bridge_pending_prompts').get()?.mx || 0
      )
      const maxRowid = Number(
        this.db.prepare('SELECT COALESCE(MAX(rowid), 0) AS mx FROM dingtalk_bridge_pending_prompts').get()?.mx || 0
      )
      const maxDisBlock = Number(
        this.db
          .prepare(
            `SELECT MAX(COALESCE(MAX(numeric_block_after_prompt_seq), 0), COALESCE(MAX(numeric_block_after_rowid), 0)) AS mx
             FROM dingtalk_disambiguation_pending`
          )
          .get()?.mx || 0
      )
      this.db.exec(`
        UPDATE dingtalk_disambiguation_pending
        SET numeric_block_after_prompt_seq = MAX(numeric_block_after_prompt_seq, numeric_block_after_rowid)
        WHERE numeric_block_after_rowid > 0 AND numeric_block_after_prompt_seq < numeric_block_after_rowid;
      `)

      const missing = this.db
        .prepare(
          `SELECT rowid AS _rowid, prompt_id FROM dingtalk_bridge_pending_prompts
           WHERE prompt_seq = 0
           ORDER BY rowid ASC`
        )
        .all()
      let curMax = Math.max(
        Number(this.db.prepare(`SELECT value FROM dingtalk_counters WHERE name = 'prompt_seq'`).get()?.value || 0),
        maxPromptSeq
      )
      if (missing.length > 0) {
        const upd = this.db.prepare(
          `UPDATE dingtalk_bridge_pending_prompts SET prompt_seq = ? WHERE prompt_id = ?`
        )
        for (const r of missing) {
          const candidate = Math.max(Number(r._rowid || 0), curMax + 1)
          upd.run(candidate, String(r.prompt_id))
          curMax = candidate
        }
      }
      this._advancePromptSeqCounterInTx(Math.max(curMax, maxRowid, maxDisBlock))
      this.db.exec('COMMIT')
    } catch (err) {
      try {
        this.db.exec('ROLLBACK')
      } catch {}
      throw err
    }
  }

  /**
   * P1-R8-05 Step 3 (Bridge symmetry): Run AFTER sender backfill & `_migrateLegacyPendingPromptsIfNeeded()`.
   */
  _backfillDisambiguationPromptConfirmedAtIfNeeded(addedPromptConfirmedAtCol = false) {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const activeRows = this.db
        .prepare(
          `SELECT channel_key, sender_staff_id, created_at, numeric_choice_blocked, prompt_confirmed_at
           FROM dingtalk_disambiguation_pending
           WHERE status = 'pending'`
        )
        .all()
      if (activeRows.length === 0) {
        this.db.exec('COMMIT')
        return
      }
      const hasPendingDisambigPrompt = this.db.prepare(
        `SELECT 1 AS hit FROM dingtalk_bridge_pending_prompts
         WHERE channel_key = ? AND sender_staff_id = ? AND status = 'awaiting_prompt_ack'
           AND (disambiguation_version > 0
                OR prompt_kind IN ('disambiguation_prompted', 'disambiguation_buffered', 'disambiguation_stale_reconfirm')
                OR terminal_event_status IN ('disambiguation_prompted', 'disambiguation_buffered', 'disambiguation_stale_reconfirm'))
         LIMIT 1`
      )
      const markBlocked = this.db.prepare(
        `UPDATE dingtalk_disambiguation_pending
         SET numeric_choice_blocked = 1,
             prompt_confirmed_at = 0,
             prompt_confirmed_inbound_seq = 0
         WHERE channel_key = ? AND sender_staff_id = ? AND status = 'pending'`
      )
      const markConfirmed = this.db.prepare(
        `UPDATE dingtalk_disambiguation_pending
         SET prompt_confirmed_at = CASE WHEN created_at > 0 THEN created_at ELSE 1 END
         WHERE channel_key = ? AND sender_staff_id = ? AND status = 'pending'`
      )
      for (const row of activeRows) {
        const ck = String(row.channel_key)
        const sk = String(row.sender_staff_id)
        if (hasPendingDisambigPrompt.get(ck, sk)) {
          markBlocked.run(ck, sk)
        } else if (
          addedPromptConfirmedAtCol &&
          Number(row.numeric_choice_blocked || 0) === 0 &&
          Number(row.prompt_confirmed_at || 0) === 0
        ) {
          markConfirmed.run(ck, sk)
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

  /**
   * P1-R7-04: Symmetric with Hub `_migrateLegacyPendingPromptsIfNeeded()`:
   * 1. Backfill positive `version >= 1` on any legacy active `dingtalk_disambiguation_pending` rows (`version = 0`).
   * 2. Audit ALL `awaiting_prompt_ack` disambiguation prompts (including legacy `version = 0` rows from `aa34055`)
   *    against active disambiguation version AND exact rendered option text & order.
   * 3. Supersede any stale/mismatched prompt and rebuild a clean current-version prompt with monotonic `prompt_seq`!
   */
  _migrateLegacyPendingPromptsIfNeeded() {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const nowMs = Date.now()
      const unversionedDis = this.db
        .prepare(
          `SELECT channel_key, sender_staff_id FROM dingtalk_disambiguation_pending
           WHERE status = 'pending' AND version = 0`
        )
        .all()
      if (unversionedDis.length > 0) {
        const updDis = this.db.prepare(
          `UPDATE dingtalk_disambiguation_pending SET version = ?
           WHERE channel_key = ? AND sender_staff_id = ?`
        )
        for (const d of unversionedDis) {
          const ver = this._nextDisambiguationVersionInTx()
          updDis.run(ver, String(d.channel_key), String(d.sender_staff_id))
        }
      }

      const pendingPrompts = this.db
        .prepare(
          `SELECT * FROM dingtalk_bridge_pending_prompts
           WHERE status = 'awaiting_prompt_ack'
             AND (disambiguation_version > 0
                  OR prompt_kind IN ('disambiguation_prompted', 'disambiguation_buffered', 'disambiguation_stale_reconfirm')
                  OR terminal_event_status IN ('disambiguation_prompted', 'disambiguation_buffered', 'disambiguation_stale_reconfirm'))`
        )
        .all()
      if (pendingPrompts.length === 0) {
        this.db.exec('COMMIT')
        return
      }

      const getActiveDis = this.db.prepare(
        `SELECT * FROM dingtalk_disambiguation_pending
         WHERE channel_key = ? AND sender_staff_id = ? AND status = 'pending'`
      )
      const hasValidPromptForVersion = this.db.prepare(
        `SELECT 1 AS hit FROM dingtalk_bridge_pending_prompts
         WHERE channel_key = ? AND sender_staff_id = ? AND disambiguation_version = ?
           AND status IN ('awaiting_prompt_ack', 'completed')
         LIMIT 1`
      )
      const bindPrompt = this.db.prepare(
        `UPDATE dingtalk_bridge_pending_prompts
         SET sender_staff_id = ?, disambiguation_version = ?
         WHERE prompt_id = ?`
      )
      const supersedePrompt = this.db.prepare(
        `UPDATE dingtalk_bridge_pending_prompts
         SET status = 'superseded', last_error = ?, claim_token = '', claimed_at = 0
         WHERE prompt_id = ?`
      )
      const supersedeEvent = this.db.prepare(
        `UPDATE dingtalk_inbound_events
         SET status = 'superseded', processed_at = ?
         WHERE inbound_seq = ? AND status = 'awaiting_prompt_ack'`
      )
      const insertRebuilt = this.db.prepare(
        `INSERT INTO dingtalk_bridge_pending_prompts
          (prompt_id, prompt_seq, inbound_seq, channel_key, sender_staff_id, disambiguation_version, msg_json, title, markdown, prompt_kind, terminal_event_status, claim_token, claimed_at, created_at, next_retry_at, attempts, max_attempts, last_error, status)
         VALUES (?, ?, 0, ?, ?, ?, ?, ?, ?, 'disambiguation_prompted', 'disambiguation_prompted', '', 0, ?, 0, 0, ?, '', 'awaiting_prompt_ack')`
      )
      const armRebuiltDisambig = this.db.prepare(
        `UPDATE dingtalk_disambiguation_pending
         SET numeric_choice_blocked = 1,
             numeric_block_after_prompt_seq = MAX(numeric_block_after_prompt_seq, ?),
             prompt_confirmed_inbound_seq = 0,
             prompt_confirmed_at = 0
         WHERE channel_key = ? AND sender_staff_id = ? AND status = 'pending' AND version = ?`
      )

      const rebuildCandidates = []

      for (const lp of pendingPrompts) {
        let senderKey = String(lp.sender_staff_id || '').trim()
        let parsedMsg = {}
        try {
          parsedMsg = JSON.parse(String(lp.msg_json || '{}'))
        } catch {
          parsedMsg = {}
        }
        if (!senderKey) {
          senderKey = String(parsedMsg.hmStaffId || parsedMsg.senderStaffId || '').trim()
          if (!senderKey && String(lp.channel_key || '').startsWith('dm:')) {
            senderKey = String(lp.channel_key).slice(3)
          }
          senderKey = senderKey || 'unknown'
        }

        const activeDis = getActiveDis.get(String(lp.channel_key), senderKey)
        if (!activeDis || Number(activeDis.expires_at || 0) < nowMs || Number(activeDis.version || 0) <= 0) {
          supersedePrompt.run('superseded_legacy_no_active_disambiguation', String(lp.prompt_id))
          if (Number(lp.inbound_seq) > 0) {
            supersedeEvent.run(nowMs, Number(lp.inbound_seq))
          }
          continue
        }

        const lpVer = Number(lp.disambiguation_version || 0)
        const activeVer = Number(activeDis.version || 0)
        const versionCompatible = lpVer === 0 || lpVer === activeVer

        let activeOptions = []
        try {
          const parsed = JSON.parse(String(activeDis.options_json || '[]'))
          if (Array.isArray(parsed)) activeOptions = parsed
        } catch {
          activeOptions = []
        }
        const expectedOptionLines = activeOptions.map(
          (o, i) => `${Number(o?.index || i + 1)}. ${o?.jobTitle || ''}｜${getDingTalkSceneLabel(o?.scene)}`
        )
        const actualOptionLines = String(lp.markdown || '')
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter((l) => /^\d+\.\s+/.test(l))
        const exactOptionsMatch =
          expectedOptionLines.length > 0 &&
          actualOptionLines.length === expectedOptionLines.length &&
          expectedOptionLines.every((line, i) => actualOptionLines[i] === line)

        if (versionCompatible && exactOptionsMatch) {
          if (lpVer === 0 || String(lp.sender_staff_id || '').trim() !== senderKey) {
            bindPrompt.run(senderKey, activeVer, String(lp.prompt_id))
          }
        } else {
          supersedePrompt.run(
            versionCompatible ? 'superseded_legacy_options_mismatch' : 'superseded_legacy_version_mismatch',
            String(lp.prompt_id)
          )
          if (Number(lp.inbound_seq) > 0) {
            supersedeEvent.run(nowMs, Number(lp.inbound_seq))
          }
          if (expectedOptionLines.length > 0) {
            rebuildCandidates.push({
              channelKey: String(lp.channel_key),
              senderKey,
              activeVer,
              expectedOptionLines,
              parsedMsg,
              title: String(lp.title || 'AI寻聘bot'),
              maxAttempts: Number(lp.max_attempts || 20)
            })
          }
        }
      }

      for (const c of rebuildCandidates) {
        if (!hasValidPromptForVersion.get(c.channelKey, c.senderKey, c.activeVer)) {
          const rebuiltMarkdown = [
            '您当前有多个待回复事项，请直接回复对应序号（如 `1`）：',
            ...c.expectedOptionLines
          ].join('\n')
          const rebuiltMsg = {
            ...c.parsedMsg,
            channelKey: c.channelKey,
            hmStaffId: c.parsedMsg.hmStaffId || c.senderKey,
            conversationType:
              c.parsedMsg.conversationType ||
              (c.channelKey.startsWith('group:') ? 'group' : 'dm'),
            conversationId: c.parsedMsg.conversationId || ''
          }
          const rebuiltSeq = this._nextPromptSeqInTx()
          insertRebuilt.run(
            `bprm-mig-${nowMs}-${Math.random().toString(16).slice(2, 10)}`,
            rebuiltSeq,
            c.channelKey,
            c.senderKey,
            c.activeVer,
            JSON.stringify(rebuiltMsg),
            c.title,
            rebuiltMarkdown,
            nowMs,
            c.maxAttempts
          )
          armRebuiltDisambig.run(
            Math.max(0, rebuiltSeq - 1),
            c.channelKey,
            c.senderKey,
            c.activeVer
          )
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
      return true
    }
    return false
  }

  /**
   * P1-R4-10, P1-R6-04 & P1-R6-05: Persist incoming DingTalk callback atomically BEFORE sending Stream ACK,
   * freezing `ask_horizon_sent_seq`, `received_numeric_blocked`, and `received_disambiguation_version`!
   */
  recordInboundEvent(msg, nowMs = Date.now(), { hasOlderInFlight = false } = {}) {
    const cleanMsgId = String(msg?.msgId || '').trim() || `anon-${nowMs}-${Math.random().toString(16).slice(2, 10)}`
    const channelKey = String(msg?.channelKey || '')
    const senderKey = String(msg?.hmStaffId || 'unknown').trim() || 'unknown'
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const existing = this.db
        .prepare('SELECT inbound_seq, status, ask_horizon_sent_seq FROM dingtalk_inbound_events WHERE msg_id = ?')
        .get(cleanMsgId)
      if (existing) {
        this.db.exec('COMMIT')
        return {
          duplicate: true,
          inboundSeq: Number(existing.inbound_seq),
          askHorizonSentSeq: Number(existing.ask_horizon_sent_seq || 0),
          status: String(existing.status)
        }
      }
      const legacyDup = this.db
        .prepare('SELECT msg_id FROM dingtalk_dedup WHERE msg_id = ?')
        .get(cleanMsgId)
      if (legacyDup) {
        this.db.exec('COMMIT')
        return { duplicate: true, inboundSeq: 0, askHorizonSentSeq: 0, status: 'processed' }
      }

      // P1-R6-05: Freeze max sent_seq visible at receipt time
      const horizonRow = this.db
        .prepare(
          `SELECT COALESCE(MAX(sent_seq), 0) AS max_seq
           FROM dingtalk_outbound_asks
           WHERE channel_key = ? AND sent_seq > 0`
        )
        .get(channelKey)
      const askHorizonSentSeq = Number(horizonRow?.max_seq ?? 0)

      // P1-R6-02, P1-R6-04, P1-R7-03 & P1-R8-04: Freeze receipt-time disambiguation version & numeric-block status,
      // including recently consumed menus (`status = 'consumed'` within `expires_at`) when text begins with a menu index!
      const activeDis = this.db
        .prepare(
          `SELECT status, version, options_json, numeric_choice_blocked, prompt_confirmed_at, expires_at
           FROM dingtalk_disambiguation_pending
           WHERE channel_key = ? AND sender_staff_id = ? AND status IN ('pending', 'consumed')`
        )
        .get(channelKey, senderKey)
      const disValidAtReceipt = Boolean(activeDis) && Number(activeDis.expires_at || 0) >= nowMs
      const isPendingAtReceipt = disValidAtReceipt && String(activeDis.status) === 'pending'
      let isConsumedMenuRefAtReceipt = false
      if (disValidAtReceipt && String(activeDis.status) === 'consumed') {
        let optLen = 0
        try {
          const parsedOpts = JSON.parse(String(activeDis.options_json || '[]'))
          if (Array.isArray(parsedOpts)) optLen = parsedOpts.length
        } catch {}
        if (optLen > 0 && parseDisambiguationOptionPrefix(msg?.text, optLen)) {
          isConsumedMenuRefAtReceipt = true
        }
      }
      const receivedDisambigVersion =
        isPendingAtReceipt || isConsumedMenuRefAtReceipt ? Number(activeDis.version || 0) : 0
      const receivedNumericBlocked =
        isPendingAtReceipt &&
        (Number(activeDis.numeric_choice_blocked || 0) === 1 ||
          Number(activeDis.prompt_confirmed_at || 0) <= 0 ||
          Boolean(hasOlderInFlight))
          ? 1
          : 0

      const info = this.db
        .prepare(
          `INSERT INTO dingtalk_inbound_events
            (msg_id, channel_key, sender_staff_id, msg_json, ask_horizon_sent_seq, received_numeric_blocked, received_disambiguation_version, received_at, next_retry_at, attempts, last_error, status)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, 0, '', 'received')`
        )
        .run(
          cleanMsgId,
          channelKey,
          String(msg?.hmStaffId || ''),
          JSON.stringify(msg || {}),
          askHorizonSentSeq,
          receivedNumericBlocked,
          receivedDisambigVersion,
          nowMs
        )
      this.db
        .prepare('INSERT OR IGNORE INTO dingtalk_dedup (msg_id, received_at) VALUES (?, ?)')
        .run(cleanMsgId, nowMs)
      this.db.exec('COMMIT')
      return {
        duplicate: false,
        inboundSeq: Number(info.lastInsertRowid),
        askHorizonSentSeq,
        receivedNumericBlocked: receivedNumericBlocked === 1,
        receivedDisambiguationVersion: receivedDisambigVersion,
        status: 'received'
      }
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
      askHorizonSentSeq: Number(row.ask_horizon_sent_seq || 0),
      receivedNumericBlocked: Number(row.received_numeric_blocked || 0) === 1,
      receivedDisambiguationVersion: Number(row.received_disambiguation_version || 0),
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
      scopeLeaseVerified: Number(row.scope_lease_verified || 0) === 1,
      prePostTailMsgId: String(row.pre_post_tail_msg_id || ''),
      sentMsgId: String(row.sent_msg_id || ''),
      sentThread: String(row.sent_thread || ''),
      sentPendingOnPost: Number(row.sent_pending_on_post || 0) === 1,
      sawUnattributableReply: Number(row.saw_unattributable_reply || 0) === 1,
      excludedReplyIds,
      replyMsgId: String(row.reply_msg_id || ''),
      replyText: String(row.reply_text || ''),
      aiCardTrackId: String(row.ai_card_track_id || ''),
      receivedAt: Number(row.received_at || 0),
      nextRetryAt: Number(row.next_retry_at || 0),
      attempts: Number(row.attempts || 0),
      ackAttempts: Number(row.ack_attempts || 0),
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
      scopeKey: String(row.scope_key || MAIN_TIMELINE_SCOPE_KEY),
      ownerDeliveryId: String(row.owner_delivery_id),
      state: String(row.state || 'active'),
      sentMsgId: String(row.sent_msg_id || ''),
      sentThread: String(row.sent_thread || ''),
      acquiredAt: Number(row.acquired_at || 0),
      updatedAt: Number(row.updated_at || 0)
    }
  }

  getMainTimelineLease(botId, scopeKey = MAIN_TIMELINE_SCOPE_KEY) {
    const sk = String(scopeKey || MAIN_TIMELINE_SCOPE_KEY)
    return this._mapMainTimelineLease(
      this.db
        .prepare('SELECT * FROM dingtalk_bridge_main_timeline_leases WHERE bot_id = ? AND scope_key = ?')
        .get(String(botId || ''), sk)
    )
  }

  /**
   * P1-R6-06: Demote any `state = 'active'` scope lease whose owner event is missing or terminal
   * into `'draining'` (or delete if never POSTed) so idle reconciliation releases it cleanly!
   */
  demoteOrphanActiveLeasesToDraining(nowMs = Date.now()) {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const activeLeases = this.db
        .prepare(`SELECT * FROM dingtalk_bridge_main_timeline_leases WHERE state = 'active'`)
        .all()
      const findOwner = this.db.prepare(
        `SELECT inbound_seq, status, sent_msg_id, sent_thread, pre_post_tail_msg_id
         FROM dingtalk_inbound_events
         WHERE delivery_id = ? OR ('seq-' || inbound_seq) = ?
         LIMIT 1`
      )
      const toDraining = this.db.prepare(
        `UPDATE dingtalk_bridge_main_timeline_leases
         SET state = 'draining',
             sent_msg_id = CASE WHEN ? != '' THEN ? ELSE sent_msg_id END,
             sent_thread = CASE WHEN ? != '' THEN ? ELSE sent_thread END,
             updated_at = ?
         WHERE bot_id = ? AND scope_key = ? AND owner_delivery_id = ?`
      )
      const delLease = this.db.prepare(
        `DELETE FROM dingtalk_bridge_main_timeline_leases
         WHERE bot_id = ? AND scope_key = ? AND owner_delivery_id = ?`
      )
      for (const l of activeLeases) {
        const owner = findOwner.get(String(l.owner_delivery_id), String(l.owner_delivery_id))
        const stillActive =
          Boolean(owner) &&
          ['pending_post', 'posting_unknown', 'awaiting_reply'].includes(String(owner.status))
        if (stillActive) continue
        const neverPosted =
          Boolean(owner) &&
          !String(l.sent_msg_id || '') &&
          !String(owner.sent_msg_id || '') &&
          !String(owner.pre_post_tail_msg_id || '')
        if (neverPosted) {
          delLease.run(l.bot_id, l.scope_key || MAIN_TIMELINE_SCOPE_KEY, l.owner_delivery_id)
        } else {
          const sm = String(owner?.sent_msg_id || l.sent_msg_id || '')
          const st = String(owner?.sent_thread || l.sent_thread || '')
          toDraining.run(
            sm,
            sm,
            st,
            st,
            nowMs,
            l.bot_id,
            l.scope_key || MAIN_TIMELINE_SCOPE_KEY,
            l.owner_delivery_id
          )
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

  _drainOrReleaseLeasesForEventInTx(inboundSeq, ev, nowMs = Date.now()) {
    const owners = []
    if (ev?.delivery_id) owners.push(String(ev.delivery_id))
    owners.push(`seq-${Number(inboundSeq)}`)
    const neverPosted =
      !String(ev?.sent_msg_id || '') && !String(ev?.pre_post_tail_msg_id || '')
    for (const owner of owners) {
      if (neverPosted) {
        this.db
          .prepare('DELETE FROM dingtalk_bridge_main_timeline_leases WHERE owner_delivery_id = ? AND sent_msg_id = \'\'')
          .run(owner)
      } else {
        this.db
          .prepare(
            `UPDATE dingtalk_bridge_main_timeline_leases
             SET state = 'draining',
                 sent_msg_id = CASE WHEN ? != '' THEN ? ELSE sent_msg_id END,
                 sent_thread = CASE WHEN ? != '' THEN ? ELSE sent_thread END,
                 updated_at = ?
             WHERE owner_delivery_id = ? AND state = 'active'`
          )
          .run(
            String(ev?.sent_msg_id || ''),
            String(ev?.sent_msg_id || ''),
            String(ev?.sent_thread || ''),
            String(ev?.sent_thread || ''),
            nowMs,
            owner
          )
      }
    }
  }

  tryAcquireMainTimelineLease(
    botId,
    ownerDeliveryId,
    nowMs = Date.now(),
    scopeKey = MAIN_TIMELINE_SCOPE_KEY
  ) {
    const b = String(botId || '').trim()
    const owner = String(ownerDeliveryId || '').trim()
    const sk = String(scopeKey || MAIN_TIMELINE_SCOPE_KEY)
    if (!b || !owner) return { acquired: false, lease: null }
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const existing = this.getMainTimelineLease(b, sk)
      if (existing) {
        if (existing.ownerDeliveryId === owner) {
          this.db
            .prepare(
              `UPDATE dingtalk_bridge_main_timeline_leases SET state = 'active', updated_at = ? WHERE bot_id = ? AND scope_key = ?`
            )
            .run(nowMs, b, sk)
          this.db.exec('COMMIT')
          return { acquired: true, lease: this.getMainTimelineLease(b, sk) }
        }
        // Check if existing owner is still active vs terminal/draining (P1-R6-06)
        const ownerRow = this.db
          .prepare(
            `SELECT status, sent_msg_id, sent_thread FROM dingtalk_inbound_events
             WHERE delivery_id = ? OR ('seq-' || inbound_seq) = ? LIMIT 1`
          )
          .get(existing.ownerDeliveryId, existing.ownerDeliveryId)
        const ownerStillActive =
          existing.state === 'active' &&
          Boolean(ownerRow) &&
          ['pending_post', 'posting_unknown', 'awaiting_reply'].includes(String(ownerRow.status))
        if (ownerStillActive) {
          this.db.exec('COMMIT')
          return { acquired: false, reason: 'active_owner', lease: existing }
        }
        if (existing.state !== 'draining') {
          this.db
            .prepare(
              `UPDATE dingtalk_bridge_main_timeline_leases
               SET state = 'draining',
                   sent_msg_id = CASE WHEN ? != '' THEN ? ELSE sent_msg_id END,
                   sent_thread = CASE WHEN ? != '' THEN ? ELSE sent_thread END,
                   updated_at = ?
               WHERE bot_id = ? AND scope_key = ?`
            )
            .run(
              String(ownerRow?.sent_msg_id || ''),
              String(ownerRow?.sent_msg_id || ''),
              String(ownerRow?.sent_thread || ''),
              String(ownerRow?.sent_thread || ''),
              nowMs,
              b,
              sk
            )
        }
        const updated = this.getMainTimelineLease(b, sk)
        this.db.exec('COMMIT')
        return { acquired: false, reason: 'draining', lease: updated }
      }
      this.db
        .prepare(
          `INSERT INTO dingtalk_bridge_main_timeline_leases
            (bot_id, scope_key, owner_delivery_id, state, sent_msg_id, sent_thread, acquired_at, updated_at)
           VALUES (?, ?, ?, 'active', '', '', ?, ?)`
        )
        .run(b, sk, owner, nowMs, nowMs)
      this.db.exec('COMMIT')
      return { acquired: true, lease: this.getMainTimelineLease(b, sk) }
    } catch (err) {
      try {
        this.db.exec('ROLLBACK')
      } catch {}
      throw err
    }
  }

  releaseDrainingAndAcquireMainTimelineLease(
    botId,
    expectedDrainingOwnerId,
    newOwnerId,
    nowMs = Date.now(),
    scopeKey = MAIN_TIMELINE_SCOPE_KEY
  ) {
    const b = String(botId || '').trim()
    const sk = String(scopeKey || MAIN_TIMELINE_SCOPE_KEY)
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const del = this.db
        .prepare(
          `DELETE FROM dingtalk_bridge_main_timeline_leases
           WHERE bot_id = ? AND scope_key = ? AND owner_delivery_id = ? AND state = 'draining'`
        )
        .run(b, sk, String(expectedDrainingOwnerId))
      if (Number(del.changes) === 0) {
        const cur = this.getMainTimelineLease(b, sk)
        if (cur && cur.ownerDeliveryId !== String(newOwnerId)) {
          this.db.exec('COMMIT')
          return { acquired: false, lease: cur }
        }
      }
      this.db
        .prepare(
          `INSERT OR REPLACE INTO dingtalk_bridge_main_timeline_leases
            (bot_id, scope_key, owner_delivery_id, state, sent_msg_id, sent_thread, acquired_at, updated_at)
           VALUES (?, ?, ?, 'active', '', '', ?, ?)`
        )
        .run(b, sk, String(newOwnerId), nowMs, nowMs)
      const created = this.getMainTimelineLease(b, sk)
      this.db.exec('COMMIT')
      return { acquired: true, lease: created }
    } catch (err) {
      try {
        this.db.exec('ROLLBACK')
      } catch {}
      throw err
    }
  }

  updateMainTimelineLeaseMeta(
    botId,
    ownerDeliveryId,
    { sentMsgId = '', sentThread = '' } = {},
    nowMs = Date.now(),
    scopeKey = MAIN_TIMELINE_SCOPE_KEY
  ) {
    const b = String(botId || '').trim()
    const sk = String(scopeKey || MAIN_TIMELINE_SCOPE_KEY)
    if (!b) return
    this.db
      .prepare(
        `UPDATE dingtalk_bridge_main_timeline_leases
         SET sent_msg_id = CASE WHEN ? != '' THEN ? ELSE sent_msg_id END,
             sent_thread = CASE WHEN ? != '' THEN ? ELSE sent_thread END,
             updated_at = ?
         WHERE bot_id = ? AND scope_key = ? AND (? = '' OR owner_delivery_id = ?)`
      )
      .run(
        String(sentMsgId || ''),
        String(sentMsgId || ''),
        String(sentThread || ''),
        String(sentThread || ''),
        nowMs,
        b,
        sk,
        String(ownerDeliveryId || ''),
        String(ownerDeliveryId || '')
      )
  }

  markMainTimelineLeaseDraining(
    botId,
    ownerDeliveryId = '',
    { sentMsgId = '', sentThread = '' } = {},
    nowMs = Date.now(),
    scopeKey = MAIN_TIMELINE_SCOPE_KEY
  ) {
    const b = String(botId || '').trim()
    const sk = String(scopeKey || MAIN_TIMELINE_SCOPE_KEY)
    if (!b) return
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const cur = this.getMainTimelineLease(b, sk)
      if (!cur) {
        this.db
          .prepare(
            `INSERT INTO dingtalk_bridge_main_timeline_leases
              (bot_id, scope_key, owner_delivery_id, state, sent_msg_id, sent_thread, acquired_at, updated_at)
             VALUES (?, ?, ?, 'draining', ?, ?, ?, ?)`
          )
          .run(
            b,
            sk,
            String(ownerDeliveryId || 'unknown'),
            String(sentMsgId || ''),
            String(sentThread || ''),
            nowMs,
            nowMs
          )
      } else if (!ownerDeliveryId || cur.ownerDeliveryId === ownerDeliveryId) {
        this.db
          .prepare(
            `UPDATE dingtalk_bridge_main_timeline_leases
             SET state = 'draining',
                 sent_msg_id = CASE WHEN ? != '' THEN ? ELSE sent_msg_id END,
                 sent_thread = CASE WHEN ? != '' THEN ? ELSE sent_thread END,
                 updated_at = ?
             WHERE bot_id = ? AND scope_key = ?`
          )
          .run(
            String(sentMsgId || ''),
            String(sentMsgId || ''),
            String(sentThread || ''),
            String(sentThread || ''),
            nowMs,
            b,
            sk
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

  releaseMainTimelineLease(botId, ownerDeliveryId = '', scopeKey = MAIN_TIMELINE_SCOPE_KEY) {
    const b = String(botId || '').trim()
    const sk = String(scopeKey || MAIN_TIMELINE_SCOPE_KEY)
    if (!b) return
    this.db
      .prepare(
        `DELETE FROM dingtalk_bridge_main_timeline_leases
         WHERE bot_id = ? AND scope_key = ? AND (? = '' OR owner_delivery_id = ?)`
      )
      .run(b, sk, String(ownerDeliveryId || ''), String(ownerDeliveryId || ''))
  }

  listDrainingMainTimelineLeases() {
    return this.db
      .prepare(`SELECT * FROM dingtalk_bridge_main_timeline_leases WHERE state = 'draining'`)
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
    const isActive = activeStatuses.has(String(status))
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const ev = this.db
        .prepare(
          'SELECT delivery_id, sent_msg_id, sent_thread, pre_post_tail_msg_id FROM dingtalk_inbound_events WHERE inbound_seq = ?'
        )
        .get(Number(inboundSeq))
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
          isActive ? 1 : 0,
          nowMs,
          Number(inboundSeq)
        )
      if (!isActive && ev) {
        this._drainOrReleaseLeasesForEventInTx(inboundSeq, ev, nowMs)
      }
      this.db.exec('COMMIT')
    } catch (err) {
      try {
        this.db.exec('ROLLBACK')
      } catch {}
      throw err
    }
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
               scope_lease_verified = 1,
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
        const nowMs = Date.now()
        if (clearDisambiguationFor.consume) {
          // P1-R8-04: Soft-consume instead of physical DELETE!
          this.db
            .prepare(
              `UPDATE dingtalk_disambiguation_pending
               SET status = 'consumed',
                   chosen_index = ?,
                   consumed_at = ?,
                   numeric_choice_blocked = 0
               WHERE channel_key = ? AND sender_staff_id = ? AND status = 'pending'`
            )
            .run(Number(clearDisambiguationFor.chosenIndex || 0), nowMs, clearDisambiguationFor.channelKey, sk)
        } else {
          this.db
            .prepare(
              'DELETE FROM dingtalk_disambiguation_pending WHERE channel_key = ? AND sender_staff_id = ?'
            )
            .run(clearDisambiguationFor.channelKey, sk)
        }
        this._supersedeDisambiguationPromptsInTx(clearDisambiguationFor.channelKey, sk, 0, nowMs)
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
               scope_lease_verified = 1,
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
         SET status = 'pending_post', sent_pending_on_post = 0, last_error = ''
         WHERE inbound_seq = ? AND status = 'posting_unknown'`
      )
      .run(Number(inboundSeq))
  }

  markInboundSawUnattributableReply(inboundSeq) {
    if (!inboundSeq || inboundSeq <= 0) return
    this.db
      .prepare('UPDATE dingtalk_inbound_events SET saw_unattributable_reply = 1 WHERE inbound_seq = ?')
      .run(Number(inboundSeq))
  }

  markInboundSentToBot(
    inboundSeq,
    { botId = '', sentMsgId, sentThread = '', topicRootId = '', usingExistingTopic = false, sentPendingOnPost = false }
  ) {
    // P0-R6-01: Persist `sent_pending_on_post = 1` symmetrically for BOTH main timeline AND shared `topicRootId`!
    this.db
      .prepare(
        `UPDATE dingtalk_inbound_events
         SET status = 'awaiting_reply',
             bot_id = CASE WHEN ? != '' THEN ? ELSE bot_id END,
             sent_msg_id = ?,
             sent_thread = ?,
             resolved_topic_root_id = CASE WHEN ? != '' THEN ? ELSE resolved_topic_root_id END,
             using_existing_topic = ?,
             scope_lease_verified = 1,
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
        sentPendingOnPost ? 1 : 0,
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
             ack_attempts = 0,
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

  /**
   * P1-R7-06: Track DingTalk reply ACK attempts independently from DSH polling `attempts`!
   */
  recordInboundAckError(
    inboundSeq,
    errMsg,
    { nextRetryAt = 0, maxAckAttempts = 5, isPermanent = false, nowMs = Date.now() } = {}
  ) {
    if (!inboundSeq || inboundSeq <= 0) {
      return { ackAttempts: 0, status: 'ack_failed_permanent' }
    }
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const ev = this.db
        .prepare(
          'SELECT delivery_id, sent_msg_id, sent_thread, pre_post_tail_msg_id, ack_attempts FROM dingtalk_inbound_events WHERE inbound_seq = ?'
        )
        .get(Number(inboundSeq))
      const nextAckAttempts = Number(ev?.ack_attempts || 0) + 1
      const limit = Math.max(1, Number(maxAckAttempts || 5))
      const permanent = Boolean(isPermanent) || nextAckAttempts >= limit
      const nextStatus = permanent ? 'ack_failed_permanent' : 'awaiting_dingtalk_ack'
      this.db
        .prepare(
          `UPDATE dingtalk_inbound_events
           SET status = ?,
               ack_attempts = ?,
               last_error = ?,
               next_retry_at = ?,
               processed_at = CASE WHEN ? = 1 THEN ? ELSE processed_at END
           WHERE inbound_seq = ?`
        )
        .run(
          nextStatus,
          nextAckAttempts,
          String(errMsg || '').slice(0, 300),
          permanent ? 0 : Number(nextRetryAt || 0),
          permanent ? 1 : 0,
          nowMs,
          Number(inboundSeq)
        )
      if (permanent && ev) {
        this._drainOrReleaseLeasesForEventInTx(inboundSeq, ev, nowMs)
      }
      this.db.exec('COMMIT')
      return { ackAttempts: nextAckAttempts, status: nextStatus }
    } catch (err) {
      try {
        this.db.exec('ROLLBACK')
      } catch {}
      throw err
    }
  }

  markInboundDelivered(inboundSeq, nowMs = Date.now()) {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const ev = this.db
        .prepare(
          'SELECT delivery_id, sent_msg_id, sent_thread, pre_post_tail_msg_id FROM dingtalk_inbound_events WHERE inbound_seq = ?'
        )
        .get(Number(inboundSeq))
      this.db
        .prepare(
          `UPDATE dingtalk_inbound_events
           SET status = 'delivered', processed_at = ?, next_retry_at = 0, last_error = ''
           WHERE inbound_seq = ?`
        )
        .run(nowMs, Number(inboundSeq))
      if (ev) {
        this._drainOrReleaseLeasesForEventInTx(inboundSeq, ev, nowMs)
      }
      this.db.exec('COMMIT')
    } catch (err) {
      try {
        this.db.exec('ROLLBACK')
      } catch {}
      throw err
    }
  }

  _supersedeDisambiguationPromptsInTx(channelKey, senderKey, keepVersion = 0, nowMs = Date.now()) {
    const oldPrompts = keepVersion > 0
      ? this.db
          .prepare(
            `SELECT prompt_id, inbound_seq FROM dingtalk_bridge_pending_prompts
             WHERE channel_key = ? AND sender_staff_id = ?
               AND disambiguation_version > 0 AND disambiguation_version != ?
               AND status = 'awaiting_prompt_ack'`
          )
          .all(channelKey, senderKey, keepVersion)
      : this.db
          .prepare(
            `SELECT prompt_id, inbound_seq FROM dingtalk_bridge_pending_prompts
             WHERE channel_key = ? AND sender_staff_id = ?
               AND disambiguation_version > 0
               AND status = 'awaiting_prompt_ack'`
          )
          .all(channelKey, senderKey)

    const updPrompt = this.db.prepare(
      `UPDATE dingtalk_bridge_pending_prompts
       SET status = 'superseded', last_error = 'superseded_by_newer_disambiguation', claim_token = '', claimed_at = 0
       WHERE prompt_id = ?`
    )
    const updEvent = this.db.prepare(
      `UPDATE dingtalk_inbound_events SET status = 'superseded', processed_at = ? WHERE inbound_seq = ? AND status = 'awaiting_prompt_ack'`
    )
    for (const p of oldPrompts) {
      updPrompt.run(String(p.prompt_id))
      if (Number(p.inbound_seq) > 0) {
        updEvent.run(nowMs, Number(p.inbound_seq))
      }
    }
  }

  /**
   * P1-R5-07 & P1-R6-04: Persist versioned control/disambiguation prompt atomically alongside
   * deduplicated disambiguation state, superseding stale prompts in the same transaction!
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
    explicitDisambiguationVersion = 0,
    maxAttempts = 20,
    nowMs = Date.now()
  }) {
    const senderKey = String(msg?.hmStaffId || 'unknown').trim() || 'unknown'
    const promptId = `bprm-${nowMs}-${Math.random().toString(16).slice(2, 10)}`
    this.db.exec('BEGIN IMMEDIATE')
    try {
      if (inboundSeq > 0) {
        const existing = this.db
          .prepare('SELECT prompt_id, disambiguation_version FROM dingtalk_bridge_pending_prompts WHERE inbound_seq = ? LIMIT 1')
          .get(Number(inboundSeq))
        if (existing) {
          this.db.exec('COMMIT')
          return {
            alreadyQueued: true,
            promptId: String(existing.prompt_id),
            disambiguationVersion: Number(existing.disambiguation_version || 0)
          }
        }
      }

      let boundVersion = Number(explicitDisambiguationVersion || 0)

      if (disambiguationSave) {
        const sk = String(disambiguationSave.senderStaffId || senderKey).trim() || 'unknown'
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
        // P1-R7-03 & P1-R7-05: EVERY newly created or version-bumped disambiguation starts with
        // `numeric_choice_blocked = 1`, `prompt_confirmed_at = 0`, and `numeric_block_after_prompt_seq = currentPromptSeq`!
        let prevBlockSeq = 0
        if (disambiguationSave.preserveNumericBlock) {
          const prevRow = this.db
            .prepare(
              `SELECT numeric_block_after_prompt_seq, numeric_block_after_rowid FROM dingtalk_disambiguation_pending
               WHERE channel_key = ? AND sender_staff_id = ? AND status = 'pending'`
            )
            .get(disambiguationSave.channelKey, sk)
          prevBlockSeq = Math.max(
            Number(prevRow?.numeric_block_after_prompt_seq || 0),
            Number(prevRow?.numeric_block_after_rowid || 0)
          )
        }
        const numericBlocked = 1
        const numericBlockAfterPromptSeq = Math.max(prevBlockSeq, this._currentPromptSeqInTx())
        boundVersion = this._nextDisambiguationVersionInTx()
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
               status = 'pending'`
          )
          .run(
            disambiguationSave.channelKey,
            sk,
            String(disambiguationSave.senderName || ''),
            JSON.stringify(dedupedMessages),
            JSON.stringify(disambiguationSave.options || []),
            computedMax,
            boundVersion,
            numericBlocked,
            numericBlockAfterPromptSeq,
            nowMs,
            nowMs + Number(disambiguationSave.ttlMs || 30 * 60_000)
          )
        this._supersedeDisambiguationPromptsInTx(disambiguationSave.channelKey, sk, boundVersion, nowMs)
      }
      if (clearDisambiguation?.channelKey) {
        const sk = String(clearDisambiguation.senderStaffId || senderKey).trim() || 'unknown'
        this.db
          .prepare(
            'DELETE FROM dingtalk_disambiguation_pending WHERE channel_key = ? AND sender_staff_id = ?'
          )
          .run(clearDisambiguation.channelKey, sk)
        this._supersedeDisambiguationPromptsInTx(clearDisambiguation.channelKey, sk, 0, nowMs)
      }

      const promptSeq = this._nextPromptSeqInTx()
      this.db
        .prepare(
          `INSERT INTO dingtalk_bridge_pending_prompts
            (prompt_id, prompt_seq, inbound_seq, channel_key, sender_staff_id, disambiguation_version, msg_json, title, markdown, prompt_kind, terminal_event_status, claim_token, claimed_at, created_at, next_retry_at, attempts, max_attempts, last_error, status)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '', 0, ?, 0, 0, ?, '', 'awaiting_prompt_ack')`
        )
        .run(
          promptId,
          promptSeq,
          Number(inboundSeq || 0),
          String(msg?.channelKey || ''),
          senderKey,
          boundVersion,
          JSON.stringify(msg || {}),
          String(title || 'AI寻聘bot'),
          String(markdown || ''),
          String(promptKind || terminalEventStatus || 'control_prompt'),
          String(terminalEventStatus || 'processed'),
          nowMs,
          Number(maxAttempts || 20)
        )
      if (inboundSeq > 0) {
        const ev = this.db
          .prepare(
            'SELECT delivery_id, sent_msg_id, sent_thread, pre_post_tail_msg_id FROM dingtalk_inbound_events WHERE inbound_seq = ?'
          )
          .get(Number(inboundSeq))
        this.db
          .prepare(
            `UPDATE dingtalk_inbound_events
             SET status = 'awaiting_prompt_ack', processed_at = ?
             WHERE inbound_seq = ?`
          )
          .run(nowMs, Number(inboundSeq))
        if (ev) {
          this._drainOrReleaseLeasesForEventInTx(inboundSeq, ev, nowMs)
        }
      }
      this.db.exec('COMMIT')
      return { alreadyQueued: false, promptId, disambiguationVersion: boundVersion }
    } catch (err) {
      try {
        this.db.exec('ROLLBACK')
      } catch {}
      throw err
    }
  }

  _mapPromptRow(r) {
    if (!r) return null
    let msg = {}
    try {
      msg = JSON.parse(String(r.msg_json || '{}'))
    } catch {
      msg = {}
    }
    return {
      promptId: String(r.prompt_id),
      promptSeq: Number(r.prompt_seq || 0),
      inboundSeq: Number(r.inbound_seq || 0),
      channelKey: String(r.channel_key),
      senderStaffId: String(r.sender_staff_id || ''),
      disambiguationVersion: Number(r.disambiguation_version || 0),
      msg,
      title: String(r.title || 'AI寻聘bot'),
      markdown: String(r.markdown || ''),
      promptKind: String(r.prompt_kind || 'control_prompt'),
      terminalEventStatus: String(r.terminal_event_status || 'processed'),
      claimToken: String(r.claim_token || ''),
      claimedAt: Number(r.claimed_at || 0),
      nextRetryAt: Number(r.next_retry_at || 0),
      attempts: Number(r.attempts || 0),
      maxAttempts: Number(r.max_attempts || 20),
      status: String(r.status || 'awaiting_prompt_ack')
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
      .map((r) => this._mapPromptRow(r))
      .filter(Boolean)
  }

  /**
   * P1-R6-04: Atomic CAS claim for pending bridge prompt, auto-superseding stale versions before sending!
   */
  tryClaimPrompt(promptId, claimToken, nowMs = Date.now(), { ignoreBackoff = false, leaseMs = 5 * 60_000 } = {}) {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const row = this.db
        .prepare('SELECT * FROM dingtalk_bridge_pending_prompts WHERE prompt_id = ?')
        .get(promptId)
      if (!row || String(row.status) !== 'awaiting_prompt_ack') {
        this.db.exec('COMMIT')
        return null
      }
      if (!ignoreBackoff && Number(row.next_retry_at || 0) > nowMs) {
        this.db.exec('COMMIT')
        return null
      }
      const ver = Number(row.disambiguation_version || 0)
      if (ver > 0) {
        const curDis = this.db
          .prepare(
            `SELECT version, status, expires_at FROM dingtalk_disambiguation_pending
             WHERE channel_key = ? AND sender_staff_id = ?`
          )
          .get(String(row.channel_key), String(row.sender_staff_id || 'unknown'))
        const stale =
          !curDis ||
          String(curDis.status) !== 'pending' ||
          Number(curDis.expires_at) < nowMs ||
          Number(curDis.version || 0) !== ver
        if (stale) {
          this.db
            .prepare(
              `UPDATE dingtalk_bridge_pending_prompts
               SET status = 'superseded', last_error = 'superseded_before_claim', claim_token = '', claimed_at = 0
               WHERE prompt_id = ?`
            )
            .run(promptId)
          if (Number(row.inbound_seq) > 0) {
            this.db
              .prepare(
                `UPDATE dingtalk_inbound_events
                 SET status = 'superseded', processed_at = ?
                 WHERE inbound_seq = ? AND status = 'awaiting_prompt_ack'`
              )
              .run(nowMs, Number(row.inbound_seq))
          }
          this.db.exec('COMMIT')
          return null
        }
      }
      const existingToken = String(row.claim_token || '')
      const existingClaimedAt = Number(row.claimed_at || 0)
      if (existingToken && existingClaimedAt > 0 && nowMs - existingClaimedAt < leaseMs) {
        this.db.exec('COMMIT')
        return null
      }
      this.db
        .prepare(
          `UPDATE dingtalk_bridge_pending_prompts
           SET claim_token = ?, claimed_at = ?
           WHERE prompt_id = ?`
        )
        .run(claimToken, nowMs, promptId)
      const claimed = this.db
        .prepare('SELECT * FROM dingtalk_bridge_pending_prompts WHERE prompt_id = ?')
        .get(promptId)
      this.db.exec('COMMIT')
      return this._mapPromptRow(claimed)
    } catch (err) {
      try {
        this.db.exec('ROLLBACK')
      } catch {}
      throw err
    }
  }

  releasePromptClaim(promptId, claimToken) {
    this.db
      .prepare(
        `UPDATE dingtalk_bridge_pending_prompts
         SET claim_token = '', claimed_at = 0
         WHERE prompt_id = ? AND claim_token = ?`
      )
      .run(promptId, claimToken)
  }

  markPromptCompleted(promptId, nowOrOpts = Date.now()) {
    const opts =
      typeof nowOrOpts === 'object' && nowOrOpts !== null
        ? nowOrOpts
        : { nowMs: Number(nowOrOpts) || Date.now() }
    const nowMs = Number(opts.nowMs || Date.now())
    const claimToken = String(opts.claimToken || '')
    const expectedDisambigVersion = Number(opts.expectedDisambigVersion || 0)

    this.db.exec('BEGIN IMMEDIATE')
    try {
      const row = this.db
        .prepare(
          `SELECT prompt_seq, inbound_seq, terminal_event_status, status, claim_token, channel_key, sender_staff_id, disambiguation_version
           FROM dingtalk_bridge_pending_prompts WHERE prompt_id = ?`
        )
        .get(promptId)
      if (!row) {
        this.db.exec('COMMIT')
        return { completed: false, supersededInFlight: false, activeDisambiguation: null }
      }

      const loadCurrentActiveDis = () => {
        const curDis = this.db
          .prepare(
            `SELECT * FROM dingtalk_disambiguation_pending WHERE channel_key = ? AND sender_staff_id = ?`
          )
          .get(String(row.channel_key), String(row.sender_staff_id || 'unknown'))
        if (!curDis || String(curDis.status) !== 'pending' || Number(curDis.expires_at) < nowMs) {
          return null
        }
        try {
          return {
            channelKey: String(curDis.channel_key),
            senderStaffId: String(curDis.sender_staff_id),
            senderName: String(curDis.sender_name || ''),
            options: JSON.parse(String(curDis.options_json || '[]')),
            version: Number(curDis.version || 0)
          }
        } catch {
          return null
        }
      }

      const effVer = expectedDisambigVersion || Number(row.disambiguation_version || 0)
      const curActive = effVer > 0 ? loadCurrentActiveDis() : null
      const versionStale = effVer > 0 && (!curActive || Number(curActive.version || 0) !== effVer)

      if (
        String(row.status) !== 'awaiting_prompt_ack' ||
        (claimToken && String(row.claim_token || '') !== claimToken) ||
        versionStale
      ) {
        if (String(row.status) === 'awaiting_prompt_ack' && versionStale) {
          this.db
            .prepare(
              `UPDATE dingtalk_bridge_pending_prompts
               SET status = 'superseded', last_error = 'superseded_in_flight', claim_token = '', claimed_at = 0
               WHERE prompt_id = ? AND status = 'awaiting_prompt_ack'`
            )
            .run(promptId)
          if (Number(row.inbound_seq) > 0) {
            this.db
              .prepare(
                `UPDATE dingtalk_inbound_events
                 SET status = 'superseded', processed_at = ?
                 WHERE inbound_seq = ? AND status = 'awaiting_prompt_ack'`
              )
              .run(nowMs, Number(row.inbound_seq))
          }
        }
        const newerActive = curActive && Number(curActive.version || 0) > effVer ? curActive : null
        if (newerActive) {
          const curPromptSeq = this._currentPromptSeqInTx()
          this.db
            .prepare(
              `UPDATE dingtalk_disambiguation_pending
               SET numeric_choice_blocked = 1,
                   numeric_block_after_prompt_seq = MAX(numeric_block_after_prompt_seq, ?)
               WHERE channel_key = ? AND sender_staff_id = ? AND status = 'pending' AND version = ?`
            )
            .run(curPromptSeq, String(row.channel_key), String(row.sender_staff_id || 'unknown'), Number(newerActive.version))
        }
        this.db.exec('COMMIT')
        return { completed: false, supersededInFlight: true, activeDisambiguation: newerActive }
      }

      const upd = this.db
        .prepare(
          `UPDATE dingtalk_bridge_pending_prompts
           SET status = 'completed', delivered_at = ?, last_error = '', attempts = attempts + 1, claim_token = '', claimed_at = 0
           WHERE prompt_id = ?
             AND status = 'awaiting_prompt_ack'
             AND (? = '' OR claim_token = ?)
             AND (? = 0 OR disambiguation_version = ?)`
        )
        .run(nowMs, promptId, claimToken, claimToken, effVer, effVer)

      if (Number(upd.changes || 0) === 0) {
        const newerActive = curActive && Number(curActive.version || 0) > effVer ? curActive : null
        if (newerActive) {
          const curPromptSeq = this._currentPromptSeqInTx()
          this.db
            .prepare(
              `UPDATE dingtalk_disambiguation_pending
               SET numeric_choice_blocked = 1,
                   numeric_block_after_prompt_seq = MAX(numeric_block_after_prompt_seq, ?)
               WHERE channel_key = ? AND sender_staff_id = ? AND status = 'pending' AND version = ?`
            )
            .run(curPromptSeq, String(row.channel_key), String(row.sender_staff_id || 'unknown'), Number(newerActive.version))
        }
        this.db.exec('COMMIT')
        return { completed: false, supersededInFlight: true, activeDisambiguation: newerActive }
      }

      if (effVer > 0) {
        const latestInboundSeq = Number(
          this.db.prepare('SELECT COALESCE(MAX(inbound_seq), 0) AS mx FROM dingtalk_inbound_events').get()?.mx || 0
        )
        const pSeq = Number(row.prompt_seq || 0)
        this.db
          .prepare(
            `UPDATE dingtalk_disambiguation_pending
             SET prompt_confirmed_inbound_seq = CASE WHEN ? > MAX(numeric_block_after_prompt_seq, numeric_block_after_rowid) THEN MAX(prompt_confirmed_inbound_seq, ?) ELSE prompt_confirmed_inbound_seq END,
                 prompt_confirmed_at = CASE WHEN ? > MAX(numeric_block_after_prompt_seq, numeric_block_after_rowid) AND ? > prompt_confirmed_at THEN ? ELSE prompt_confirmed_at END,
                 numeric_choice_blocked = CASE WHEN ? > MAX(numeric_block_after_prompt_seq, numeric_block_after_rowid) THEN 0 ELSE numeric_choice_blocked END,
                 numeric_block_after_prompt_seq = CASE WHEN ? > MAX(numeric_block_after_prompt_seq, numeric_block_after_rowid) THEN 0 ELSE numeric_block_after_prompt_seq END,
                 numeric_block_after_rowid = CASE WHEN ? > MAX(numeric_block_after_prompt_seq, numeric_block_after_rowid) THEN 0 ELSE numeric_block_after_rowid END
             WHERE channel_key = ? AND sender_staff_id = ? AND status = 'pending' AND version = ?`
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
            effVer
          )
      }

      if (Number(row.inbound_seq) > 0) {
        this.db
          .prepare(
            `UPDATE dingtalk_inbound_events
             SET status = ?, processed_at = ?
             WHERE inbound_seq = ? AND status = 'awaiting_prompt_ack'`
          )
          .run(String(row.terminal_event_status || 'processed'), nowMs, Number(row.inbound_seq))
      }
      this.db.exec('COMMIT')
      return { completed: true, supersededInFlight: false, activeDisambiguation: null }
    } catch (err) {
      try {
        this.db.exec('ROLLBACK')
      } catch {}
      throw err
    }
  }

  recordPromptError(
    promptId,
    errMsg,
    {
      claimToken = '',
      expectedDisambigVersion = 0,
      nextRetryAt = 0,
      maxAttempts = 20,
      nowMs = Date.now(),
      definiteLocalPreSendFailure = false
    } = {}
  ) {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const row = this.db
        .prepare(
          `SELECT inbound_seq, attempts, max_attempts, status, claim_token, channel_key, sender_staff_id, disambiguation_version
           FROM dingtalk_bridge_pending_prompts WHERE prompt_id = ?`
        )
        .get(promptId)
      if (!row) {
        this.db.exec('COMMIT')
        return { attempts: 0, status: 'superseded', staleUnknownDelivery: false, activeDisambiguation: null }
      }
      const effVer = Number(expectedDisambigVersion || row.disambiguation_version || 0)
      let newerActive = null
      if (effVer > 0) {
        const curDis = this.db
          .prepare(
            `SELECT * FROM dingtalk_disambiguation_pending
             WHERE channel_key = ? AND sender_staff_id = ? AND status = 'pending'`
          )
          .get(String(row.channel_key), String(row.sender_staff_id || 'unknown'))
        if (curDis && Number(curDis.expires_at || 0) >= nowMs && Number(curDis.version || 0) > effVer) {
          try {
            newerActive = {
              channelKey: String(curDis.channel_key),
              senderStaffId: String(curDis.sender_staff_id),
              senderName: String(curDis.sender_name || ''),
              options: JSON.parse(String(curDis.options_json || '[]')),
              version: Number(curDis.version || 0)
            }
          } catch {
            newerActive = null
          }
        }
      }

      if (newerActive) {
        if (String(row.status) === 'awaiting_prompt_ack') {
          this.db
            .prepare(
              `UPDATE dingtalk_bridge_pending_prompts
               SET status = 'superseded', last_error = ?, claim_token = '', claimed_at = 0
               WHERE prompt_id = ?`
            )
            .run(`superseded_in_flight_error: ${String(errMsg || '').slice(0, 200)}`, promptId)
          if (Number(row.inbound_seq) > 0) {
            this.db
              .prepare(
                `UPDATE dingtalk_inbound_events
                 SET status = 'superseded', processed_at = ?
                 WHERE inbound_seq = ? AND status = 'awaiting_prompt_ack'`
              )
              .run(nowMs, Number(row.inbound_seq))
          }
        }
        if (!definiteLocalPreSendFailure) {
          const curPromptSeq = this._currentPromptSeqInTx()
          this.db
            .prepare(
              `UPDATE dingtalk_disambiguation_pending
               SET numeric_choice_blocked = 1,
                   numeric_block_after_prompt_seq = MAX(numeric_block_after_prompt_seq, ?)
               WHERE channel_key = ? AND sender_staff_id = ? AND status = 'pending' AND version = ?`
            )
            .run(curPromptSeq, String(row.channel_key), String(row.sender_staff_id || 'unknown'), Number(newerActive.version))
        }
        this.db.exec('COMMIT')
        return {
          attempts: Number(row.attempts || 0),
          status: 'superseded',
          staleUnknownDelivery: !definiteLocalPreSendFailure,
          activeDisambiguation: newerActive
        }
      }

      if (String(row.status) !== 'awaiting_prompt_ack') {
        this.db.exec('COMMIT')
        return {
          attempts: Number(row.attempts || 0),
          status: String(row.status || 'superseded'),
          staleUnknownDelivery: false,
          activeDisambiguation: null
        }
      }

      const nextAttempts = Number(row.attempts || 0) + 1
      const limit = Number(row.max_attempts || maxAttempts)
      const nextStatus = nextAttempts >= limit ? 'failed_prompt_retry_exhausted' : 'awaiting_prompt_ack'
      this.db
        .prepare(
          `UPDATE dingtalk_bridge_pending_prompts
           SET attempts = ?, last_error = ?, next_retry_at = ?, status = ?, claim_token = '', claimed_at = 0
           WHERE prompt_id = ? AND status = 'awaiting_prompt_ack' AND (? = '' OR claim_token = ?)`
        )
        .run(
          nextAttempts,
          String(errMsg || '').slice(0, 300),
          Number(nextRetryAt || 0),
          nextStatus,
          promptId,
          claimToken,
          claimToken
        )
      this.db.exec('COMMIT')
      return {
        attempts: nextAttempts,
        status: nextStatus,
        staleUnknownDelivery: false,
        activeDisambiguation: null
      }
    } catch (err) {
      try {
        this.db.exec('ROLLBACK')
      } catch {}
      throw err
    }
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
   * Find open outbound asks for a channel strictly newer than `minSentSeqExclusive`,
   * optionally bounded above by receipt-time `maxSentSeqInclusive` (P1-R6-05)!
   */
  listOpenAsksByChannel(channelKey, minSentSeqExclusive = 0, maxSentSeqInclusive = null) {
    if (maxSentSeqInclusive !== null && maxSentSeqInclusive !== undefined && Number(maxSentSeqInclusive) < 0) {
      return []
    }
    const rows =
      maxSentSeqInclusive !== null && maxSentSeqInclusive !== undefined
        ? this.db
            .prepare(
              `SELECT rowid, * FROM dingtalk_outbound_asks
               WHERE channel_key = ? AND status = 'open' AND sent_seq > ? AND sent_seq <= ?
               ORDER BY sent_seq DESC, rowid DESC`
            )
            .all(channelKey, Number(minSentSeqExclusive) || 0, Number(maxSentSeqInclusive))
        : this.db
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
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const version = this._nextDisambiguationVersionInTx()
      const numericBlockAfterPromptSeq = this._currentPromptSeqInTx()
      this.db
        .prepare(
          `INSERT INTO dingtalk_disambiguation_pending
            (channel_key, sender_staff_id, sender_name, messages_json, options_json, displayed_max_sent_seq, version, numeric_choice_blocked, numeric_block_after_rowid, numeric_block_after_prompt_seq, prompt_confirmed_inbound_seq, prompt_confirmed_at, chosen_index, consumed_at, created_at, expires_at, status)
           VALUES (?, ?, ?, ?, ?, ?, ?, 1, 0, ?, 0, 0, 0, 0, ?, ?, 'pending')
           ON CONFLICT(channel_key, sender_staff_id) DO UPDATE SET
             sender_name = CASE WHEN excluded.sender_name != '' THEN excluded.sender_name ELSE dingtalk_disambiguation_pending.sender_name END,
             messages_json = excluded.messages_json,
             options_json = excluded.options_json,
             displayed_max_sent_seq = excluded.displayed_max_sent_seq,
             version = excluded.version,
             numeric_choice_blocked = 1,
             numeric_block_after_rowid = 0,
             numeric_block_after_prompt_seq = excluded.numeric_block_after_prompt_seq,
             prompt_confirmed_inbound_seq = 0,
             prompt_confirmed_at = 0,
             chosen_index = 0,
             consumed_at = 0,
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
          version,
          numericBlockAfterPromptSeq,
          nowMs,
          nowMs + ttlMs
        )
      this._supersedeDisambiguationPromptsInTx(channelKey, senderKey, version, nowMs)
      this.db.exec('COMMIT')
      return version
    } catch (err) {
      try {
        this.db.exec('ROLLBACK')
      } catch {}
      throw err
    }
  }

  getDisambiguationState(channelKey, senderStaffId, nowMs = Date.now()) {
    const senderKey = String(senderStaffId || 'unknown').trim() || 'unknown'
    const row = this.db
      .prepare(
        `SELECT * FROM dingtalk_disambiguation_pending WHERE channel_key = ? AND sender_staff_id = ?`
      )
      .get(channelKey, senderKey)
    if (!row) return { state: 'none', record: null }
    // P1-R8-04: Expose recently consumed menu on `consumedRecord` while keeping `state: 'none'` backward compatible!
    if (String(row.status) === 'consumed') {
      if (Number(row.expires_at) < nowMs) {
        return { state: 'none', record: null, consumedRecord: null }
      }
      try {
        const options = JSON.parse(String(row.options_json || '[]'))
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
            expiresAt: Number(row.expires_at)
          }
        }
      } catch {
        return { state: 'none', record: null, consumedRecord: null }
      }
    }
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
          version: Number(row.version || 0),
          numericChoiceBlocked: Number(row.numeric_choice_blocked || 0) === 1,
          numericBlockAfterRowid: Number(row.numeric_block_after_rowid || 0),
          numericBlockAfterPromptSeq: Math.max(
            Number(row.numeric_block_after_prompt_seq || 0),
            Number(row.numeric_block_after_rowid || 0)
          ),
          promptConfirmedInboundSeq: Number(row.prompt_confirmed_inbound_seq || 0),
          promptConfirmedAt: Number(row.prompt_confirmed_at || 0),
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
    this.db.exec('BEGIN IMMEDIATE')
    try {
      this.db
        .prepare(
          'DELETE FROM dingtalk_disambiguation_pending WHERE channel_key = ? AND sender_staff_id = ?'
        )
        .run(channelKey, senderKey)
      this._supersedeDisambiguationPromptsInTx(channelKey, senderKey, 0, Date.now())
      this.db.exec('COMMIT')
    } catch (err) {
      try {
        this.db.exec('ROLLBACK')
      } catch {}
      throw err
    }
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

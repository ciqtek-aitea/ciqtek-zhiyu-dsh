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
} from './dingtalk-envelope.mjs';
import { OneIdDirectoryClient } from './oneid-directory.mjs';
import { parseAgentAuth } from './protocol.mjs';

const DEFAULT_COOLDOWN_MS = 10 * 60_000;
const DEFAULT_DISAMBIGUATION_TTL_MS = 30 * 60_000;
const MAX_HUB_BODY_BYTES = 64 * 1024;
const EXPLICIT_ASK_CODE_RE = /\b(ask-[a-f0-9]{6,16})\b|#([a-f0-9]{6,16})\b/i;
const DISAMBIGUATION_CHOICE_RE = /^(?:回复|选择|选|#)?\s*(\d{1,2})(?:[.。、:\s]+(.*))?$/s;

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

/**
 * Central SQLite store for the Cloud DingTalk Hub (`/state/dingtalk-bridge.sqlite`).
 * Supports idempotent migration from legacy single-host schemas.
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
        host_id TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'active',
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS dingtalk_dedup (
        msg_id TEXT PRIMARY KEY,
        received_at INTEGER NOT NULL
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
        replied_at INTEGER,
        status TEXT NOT NULL DEFAULT 'open'
      );

      CREATE TABLE IF NOT EXISTS dingtalk_pending_deliveries (
        delivery_id TEXT PRIMARY KEY,
        host_id TEXT NOT NULL,
        channel_key TEXT NOT NULL,
        msg_id TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        envelope_text TEXT NOT NULL,
        scene TEXT NOT NULL DEFAULT 'general_notice',
        job_title TEXT NOT NULL DEFAULT '',
        topic_root_id TEXT NOT NULL DEFAULT '',
        ask_id TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        last_error TEXT NOT NULL DEFAULT '',
        delivered_at INTEGER,
        status TEXT NOT NULL DEFAULT 'pending'
      );

      CREATE TABLE IF NOT EXISTS dingtalk_disambiguation_pending (
        channel_key TEXT PRIMARY KEY,
        msg_json TEXT NOT NULL,
        options_json TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      );
    `);

    this._ensureColumn('dingtalk_sessions', 'scene', "TEXT NOT NULL DEFAULT 'jd_clarify'");
    this._ensureColumn('dingtalk_sessions', 'host_id', "TEXT NOT NULL DEFAULT ''");
    this._ensureColumn('dingtalk_outbound_asks', 'scene', "TEXT NOT NULL DEFAULT 'jd_clarify'");
    this._ensureColumn('dingtalk_outbound_asks', 'host_id', "TEXT NOT NULL DEFAULT ''");
    this._ensureColumn('dingtalk_outbound_asks', 'hr_label', "TEXT NOT NULL DEFAULT ''");

    this.db.exec(`
      CREATE INDEX IF NOT EXISTS idx_asks_channel ON dingtalk_outbound_asks(channel_key, status, sent_at DESC);
      CREATE INDEX IF NOT EXISTS idx_asks_host_cooldown ON dingtalk_outbound_asks(host_id, channel_key, scene, job_title, sent_at DESC);
      CREATE INDEX IF NOT EXISTS idx_pending_host ON dingtalk_pending_deliveries(host_id, status, created_at ASC);
    `);
  }

  _ensureColumn(tableName, colName, definition) {
    const cols = this.db.prepare(`PRAGMA table_info(${tableName})`).all();
    if (!cols.some((c) => c.name === colName)) {
      this.db.exec(`ALTER TABLE ${tableName} ADD COLUMN ${colName} ${definition};`);
    }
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
      status: String(row.status || 'open'),
    };
  }

  recordOutboundAsk(ask, nowMs = Date.now()) {
    const scene = normalizeStoredDingTalkScene(ask.scene, DEFAULT_DINGTALK_SCENE);
    this.db
      .prepare(
        `INSERT INTO dingtalk_outbound_asks
          (ask_id, host_id, hr_label, channel_key, target_type, target_id, job_title, scene, questions_json, topic_root_id, sent_at, status)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open')`,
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
      );
  }

  getRecentAskForCooldown(hostId, channelKey, scene, jobTitle, cooldownMs, nowMs = Date.now()) {
    const row = this.db
      .prepare(
        `SELECT ask_id, sent_at FROM dingtalk_outbound_asks
         WHERE host_id = ? AND channel_key = ? AND scene = ? AND job_title = ? AND sent_at >= ?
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

  findAskByCodeForChannel(channelKey, rawCode) {
    const clean = String(rawCode || '').trim().toLowerCase();
    if (!clean) return null;
    const normalizedAskId = clean.startsWith('ask-') ? clean : `ask-${clean}`;
    const row = this.db
      .prepare(
        `SELECT * FROM dingtalk_outbound_asks
         WHERE channel_key = ? AND (LOWER(ask_id) = ? OR LOWER(ask_id) LIKE ?)
         ORDER BY sent_at DESC LIMIT 1`,
      )
      .get(channelKey, normalizedAskId, `${normalizedAskId}-%`);
    return this._mapAskRow(row);
  }

  listOpenAsksByChannel(channelKey) {
    return this.db
      .prepare(
        `SELECT * FROM dingtalk_outbound_asks
         WHERE channel_key = ? AND status = 'open'
         ORDER BY sent_at DESC`,
      )
      .all(channelKey)
      .map((r) => this._mapAskRow(r))
      .filter(Boolean);
  }

  markAskReplied(askId, nowMs = Date.now()) {
    this.db
      .prepare(`UPDATE dingtalk_outbound_asks SET status = 'replied', replied_at = ? WHERE ask_id = ?`)
      .run(nowMs, askId);
  }

  countOpenAsks(hostId = null) {
    const row = hostId
      ? this.db
          .prepare(`SELECT COUNT(*) AS cnt FROM dingtalk_outbound_asks WHERE status = 'open' AND host_id = ?`)
          .get(String(hostId).toLowerCase())
      : this.db.prepare(`SELECT COUNT(*) AS cnt FROM dingtalk_outbound_asks WHERE status = 'open'`).get();
    return Number(row?.cnt ?? 0);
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
      status: String(row.status || 'active'),
      updatedAt: Number(row.updated_at || 0),
    };
  }

  upsertSession(session, nowMs = Date.now()) {
    const prev = this.getSession(session.channelKey);
    const resolvedScene = normalizeStoredDingTalkScene(
      session.scene ?? prev?.scene,
      DEFAULT_DINGTALK_SCENE,
    );
    const resolvedHostId = String(session.hostId ?? prev?.hostId ?? '').trim().toLowerCase();
    this.db
      .prepare(
        `INSERT INTO dingtalk_sessions
          (channel_key, conversation_type, conversation_id, hm_staff_id, hm_name, zp_bot_id, topic_root_id, job_title, scene, host_id, status, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(channel_key) DO UPDATE SET
          conversation_type = excluded.conversation_type,
          conversation_id = excluded.conversation_id,
          hm_staff_id = CASE WHEN excluded.hm_staff_id != '' THEN excluded.hm_staff_id ELSE dingtalk_sessions.hm_staff_id END,
          hm_name = CASE WHEN excluded.hm_name != '' THEN excluded.hm_name ELSE dingtalk_sessions.hm_name END,
          zp_bot_id = CASE WHEN excluded.zp_bot_id != '' THEN excluded.zp_bot_id ELSE dingtalk_sessions.zp_bot_id END,
          topic_root_id = CASE WHEN excluded.topic_root_id != '' THEN excluded.topic_root_id ELSE dingtalk_sessions.topic_root_id END,
          job_title = CASE WHEN excluded.job_title != '' THEN excluded.job_title ELSE dingtalk_sessions.job_title END,
          scene = CASE WHEN excluded.scene != '' THEN excluded.scene ELSE dingtalk_sessions.scene END,
          host_id = CASE WHEN excluded.host_id != '' THEN excluded.host_id ELSE dingtalk_sessions.host_id END,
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
        session.topicRootId ?? prev?.topicRootId ?? '',
        session.jobTitle ?? prev?.jobTitle ?? '',
        resolvedScene,
        resolvedHostId,
        session.status ?? prev?.status ?? 'active',
        nowMs,
      );
    return this.getSession(session.channelKey);
  }

  saveDisambiguation(channelKey, msg, options, ttlMs = DEFAULT_DISAMBIGUATION_TTL_MS, nowMs = Date.now()) {
    this.db
      .prepare(
        `INSERT INTO dingtalk_disambiguation_pending (channel_key, msg_json, options_json, created_at, expires_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(channel_key) DO UPDATE SET
           msg_json = excluded.msg_json,
           options_json = excluded.options_json,
           created_at = excluded.created_at,
           expires_at = excluded.expires_at`,
      )
      .run(channelKey, JSON.stringify(msg), JSON.stringify(options), nowMs, nowMs + ttlMs);
  }

  getDisambiguation(channelKey, nowMs = Date.now()) {
    const row = this.db
      .prepare('SELECT * FROM dingtalk_disambiguation_pending WHERE channel_key = ?')
      .get(channelKey);
    if (!row) return null;
    if (Number(row.expires_at) < nowMs) {
      this.clearDisambiguation(channelKey);
      return null;
    }
    try {
      return {
        channelKey: String(row.channel_key),
        msg: JSON.parse(String(row.msg_json)),
        options: JSON.parse(String(row.options_json)),
        createdAt: Number(row.created_at),
        expiresAt: Number(row.expires_at),
      };
    } catch {
      this.clearDisambiguation(channelKey);
      return null;
    }
  }

  clearDisambiguation(channelKey) {
    this.db.prepare('DELETE FROM dingtalk_disambiguation_pending WHERE channel_key = ?').run(channelKey);
  }

  enqueuePendingDelivery(record, nowMs = Date.now()) {
    const deliveryId = record.deliveryId || `dlv-${randomUUID().slice(0, 12)}`;
    this.db
      .prepare(
        `INSERT INTO dingtalk_pending_deliveries
          (delivery_id, host_id, channel_key, msg_id, payload_json, envelope_text, scene, job_title, topic_root_id, ask_id, created_at, attempts, last_error, status)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, '', 'pending')`,
      )
      .run(
        deliveryId,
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
      );
    return deliveryId;
  }

  listPendingDeliveriesForHost(hostId) {
    return this.db
      .prepare(
        `SELECT * FROM dingtalk_pending_deliveries
         WHERE host_id = ? AND status = 'pending'
         ORDER BY created_at ASC`,
      )
      .all(String(hostId || '').trim().toLowerCase())
      .map((row) => {
        let msg = {};
        try {
          msg = JSON.parse(String(row.payload_json || '{}'));
        } catch {
          msg = {};
        }
        return {
          deliveryId: String(row.delivery_id),
          hostId: String(row.host_id),
          channelKey: String(row.channel_key),
          msgId: String(row.msg_id || ''),
          msg,
          envelopeText: String(row.envelope_text),
          scene: normalizeStoredDingTalkScene(row.scene, 'general_notice'),
          jobTitle: String(row.job_title || ''),
          topicRootId: String(row.topic_root_id || ''),
          askId: String(row.ask_id || ''),
          createdAt: Number(row.created_at),
          attempts: Number(row.attempts || 0),
        };
      });
  }

  markDeliveryDelivered(deliveryId, nowMs = Date.now()) {
    this.db
      .prepare(
        `UPDATE dingtalk_pending_deliveries
         SET status = 'delivered', delivered_at = ?, attempts = attempts + 1
         WHERE delivery_id = ?`,
      )
      .run(nowMs, deliveryId);
  }

  recordDeliveryAttemptError(deliveryId, errMsg) {
    this.db
      .prepare(
        `UPDATE dingtalk_pending_deliveries
         SET attempts = attempts + 1, last_error = ?
         WHERE delivery_id = ?`,
      )
      .run(String(errMsg || '').slice(0, 300), deliveryId);
  }

  countPendingDeliveries(hostId = null) {
    const row = hostId
      ? this.db
          .prepare(
            `SELECT COUNT(*) AS cnt FROM dingtalk_pending_deliveries WHERE status = 'pending' AND host_id = ?`,
          )
          .get(String(hostId).toLowerCase())
      : this.db
          .prepare(`SELECT COUNT(*) AS cnt FROM dingtalk_pending_deliveries WHERE status = 'pending'`)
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

  async sendAndWaitForReply({ hostId, text, topicRootId = '', botId = '', timeoutMs, onProgress }) {
    const resolvedBotId = botId || (await this.resolveTargetBotId(hostId));
    const sentAtMs = Date.now();
    const usingExistingTopic = Boolean(topicRootId);
    const sendRes = await this.apiCall(hostId, 'POST', 'send', {
      to: resolvedBotId,
      text,
      ...(usingExistingTopic ? { replyTo: topicRootId } : {}),
    });
    const sentMsgId = String(sendRes.message?.id || '');
    const effectiveRootId = topicRootId || sentMsgId;

    const deadline = Date.now() + (timeoutMs ?? this.replyTimeoutMs);
    let latestBotMessage = null;
    let lastStreamedText = '';
    let idleStableChecks = 0;

    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, this.pollIntervalMs));
      const qs = usingExistingTopic
        ? `messages?bot=${encodeURIComponent(resolvedBotId)}&topic=${encodeURIComponent(effectiveRootId)}&limit=100`
        : `messages?bot=${encodeURIComponent(resolvedBotId)}&limit=50`;
      let view = await this.apiCall(hostId, 'GET', qs);
      let items = Array.isArray(view.items) ? view.items : [];
      let sentIdx = sentMsgId ? items.findIndex((m) => String(m.id) === sentMsgId) : -1;

      if (usingExistingTopic && sentMsgId && sentIdx < 0) {
        const mainView = await this.apiCall(
          hostId,
          'GET',
          `messages?bot=${encodeURIComponent(resolvedBotId)}&limit=50`,
        );
        const mainItems = Array.isArray(mainView.items) ? mainView.items : [];
        const mainIdx = mainItems.findIndex((m) => String(m.id) === sentMsgId);
        if (mainIdx >= 0) {
          view = mainView;
          items = mainItems;
          sentIdx = mainIdx;
        }
      }

      const candidates =
        sentIdx >= 0
          ? items.slice(sentIdx + 1)
          : items.filter((m) => Number(m.at || 0) >= sentAtMs - 1000);

      const botReplies = candidates.filter(
        (m) =>
          m.from !== 'user' &&
          m.kind !== 'system' &&
          m.kind !== 'topic' &&
          String(m.text || '').trim().length > 0,
      );
      if (botReplies.length > 0) {
        latestBotMessage = botReplies[botReplies.length - 1];
        const currentText = String(latestBotMessage.text || '').trim();
        if (typeof onProgress === 'function' && currentText && currentText !== lastStreamedText) {
          lastStreamedText = currentText;
          await Promise.resolve(onProgress({ text: currentText })).catch(() => undefined);
        }
      }

      const threadInfo =
        usingExistingTopic && effectiveRootId ? view.threads?.[effectiveRootId] : null;
      const stillAnswering = threadInfo
        ? Boolean(threadInfo.answering || threadInfo.running)
        : await this.isBotRunning(hostId, resolvedBotId);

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
    throw new Error(`DSH_BOT_REPLY_TIMEOUT: 等待 host=${hostId} @${this.targetHandle} 回复超时`);
  }
}

/**
 * Create the multi-HR Cloud DingTalk Hub hosted inside `dshbots-relay-gateway`.
 */
export function createDingTalkHub({
  hostStore,
  isHostOnline,
  dispatchInternalDshRequest,
  dbPath = ':memory:',
  clientId = '',
  clientSecret = '',
  robotCode = '',
  apiBase = undefined,
  allowedHosts = [],
  defaultHostId = '',
  allowedStaffIds = [],
  allowedConversationIds = [],
  aiCardTemplateId = '',
  aiCardKey = 'msgContent',
  zpHandle = 'zp',
  cooldownMs = DEFAULT_COOLDOWN_MS,
  disambiguationTtlMs = DEFAULT_DISAMBIGUATION_TTL_MS,
  pollIntervalMs = 500,
  replyTimeoutMs = 180_000,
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
  const allowedStaffSet = parseCsvSet(allowedStaffIds, false);
  const allowedConvSet = parseCsvSet(allowedConversationIds, false);
  const normalizedCardTemplateId = String(aiCardTemplateId || '').trim();
  const normalizedCardKey = String(aiCardKey || 'msgContent').trim();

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
  const hostFlushQueues = new Map();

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
      Boolean(msg.sessionWebhook) &&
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
    if (msg.conversationType === 'group') {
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

  async function deliverToHostZp({
    hostId,
    msg,
    envelopeText,
    effectiveScene,
    effectiveTopicRoot,
    jobTitle,
    openAsk,
    useLiveUx = true,
  }) {
    const hostRecord = hostStore.get(hostId);
    const online = Boolean(hostRecord && !hostRecord.disabled && isHostOnline(hostId));
    if (!online) {
      const deliveryId = store.enqueuePendingDelivery(
        {
          hostId,
          channelKey: msg.channelKey,
          msgId: msg.msgId,
          msg,
          envelopeText,
          scene: effectiveScene,
          jobTitle,
          topicRootId: effectiveTopicRoot,
          askId: openAsk?.askId || '',
        },
        now(),
      );
      stats.queuedOfflineCount += 1;
      await sendReplyToDingTalk(
        msg,
        'AI寻聘bot',
        '已收到您的回复，招聘负责人电脑当前暂不在线，上线后将第一时间自动同步给对方处理。',
      );
      return { ok: true, status: 'queued_offline', hostId, deliveryId };
    }

    const thinkingEmotion = '🤔思考中';
    const doneEmotion = '安排上👌';
    let emotionAttached = false;
    let activeCardTrackId = '';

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

    let lastCardStreamAt = 0;
    let cardEnteredInputing = false;
    let botRes;
    try {
      botRes = await tunnelBots.sendAndWaitForReply({
        hostId,
        text: envelopeText,
        topicRootId: effectiveTopicRoot,
        onProgress: async ({ text }) => {
          if (!activeCardTrackId || typeof dingtalkApi.streamAiCard !== 'function') return;
          const ts = now();
          if (ts - lastCardStreamAt < 450) return;
          lastCardStreamAt = ts;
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
        },
      });
    } catch (err) {
      if (emotionAttached && typeof dingtalkApi.recallEmotion === 'function') {
        await dingtalkApi
          .recallEmotion({
            openMsgId: msg.msgId,
            openConversationId: msg.conversationId,
            emotionName: thinkingEmotion,
          })
          .catch(() => undefined);
      }
      if (err?.code === 'HOST_OFFLINE' && useLiveUx) {
        const deliveryId = store.enqueuePendingDelivery(
          {
            hostId,
            channelKey: msg.channelKey,
            msgId: msg.msgId,
            msg,
            envelopeText,
            scene: effectiveScene,
            jobTitle,
            topicRootId: effectiveTopicRoot,
            askId: openAsk?.askId || '',
          },
          now(),
        );
        stats.queuedOfflineCount += 1;
        await sendReplyToDingTalk(
          msg,
          'AI寻聘bot',
          '已收到您的回复，招聘负责人电脑当前暂不在线，上线后将第一时间自动同步给对方处理。',
        );
        return { ok: true, status: 'queued_offline', hostId, deliveryId };
      }
      if (activeCardTrackId) {
        const errText = '处理超时或暂时中断，请稍后重试。';
        await dingtalkApi
          .streamAiCard?.({ outTrackId: activeCardTrackId, content: errText, isFinalize: true, isError: true })
          .catch(() => undefined);
        await dingtalkApi
          .finalizeAiCard?.({ outTrackId: activeCardTrackId, content: errText, failed: true })
          .catch(() => undefined);
      }
      throw err;
    }

    store.upsertSession(
      {
        channelKey: msg.channelKey,
        conversationType: msg.conversationType,
        conversationId: msg.conversationId,
        hmStaffId: msg.hmStaffId,
        hmName: msg.hmName,
        zpBotId: botRes.botId,
        topicRootId: botRes.topicRootId,
        jobTitle,
        scene: effectiveScene,
        hostId,
      },
      now(),
    );
    if (openAsk?.askId) {
      store.markAskReplied(openAsk.askId, now());
    }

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
          content: botRes.replyText,
          cardKey: normalizedCardKey,
          isFinalize: true,
          isError: false,
        });
        await dingtalkApi.finalizeAiCard?.({
          outTrackId: activeCardTrackId,
          content: botRes.replyText,
          cardKey: normalizedCardKey,
          failed: false,
        });
        deliveredViaCard = true;
      } catch {}
    }
    if (!deliveredViaCard) {
      await sendReplyToDingTalk(msg, 'AI寻聘bot', botRes.replyText);
    }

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
    return {
      ok: true,
      status: 'delivered',
      hostId,
      scene: effectiveScene,
      topicRootId: botRes.topicRootId,
      replyMessageId: botRes.replyMessageId,
    };
  }

  function formatDisambiguationPrompt(options) {
    const lines = [
      '您当前有多个招聘协作待回复，为避免同步给错误的招聘负责人，请直接回复对应序号（如 `1`）：',
      ...options.map((o) => `${o.index}. ${o.jobTitle}（${o.hrLabel}）`),
    ];
    return lines.join('\n');
  }

  async function processIncomingMessage(msg) {
    if (!msg.text) return { ok: true, skipped: 'empty_text' };

    if (!store.tryClaimMessage(msg.msgId, now())) {
      stats.dedupDroppedCount += 1;
      return { ok: true, skipped: 'duplicate' };
    }
    stats.receivedCount += 1;

    if (!isChannelAllowed(msg)) {
      stats.blockedByAllowlistCount += 1;
      await sendReplyToDingTalk(
        msg,
        'AI寻聘bot',
        '当前仅对已授权的招聘试点部门开放，请联系 HR 开启权限。',
      );
      return { ok: false, blocked: 'allowlist' };
    }

    const existingSession = store.getSession(msg.channelKey);
    let targetHostId = '';
    let effectiveScene = DEFAULT_DINGTALK_SCENE;
    let effectiveTopicRoot = '';
    let selectedAsk = null;
    let effectiveUserText = msg.text;

    // 1. Explicit ask-<hex> / #<hex> code in reply text (verified against same channelKey!)
    const codeMatch = EXPLICIT_ASK_CODE_RE.exec(msg.text);
    if (codeMatch) {
      const explicitCode = codeMatch[1] || codeMatch[2];
      const matchedAsk = store.findAskByCodeForChannel(msg.channelKey, explicitCode);
      if (matchedAsk && matchedAsk.hostId && allowedHostSet.has(matchedAsk.hostId)) {
        store.clearDisambiguation(msg.channelKey);
        selectedAsk = matchedAsk;
        targetHostId = matchedAsk.hostId;
        effectiveScene = matchedAsk.scene;
        const sameHostSession = existingSession?.hostId === targetHostId ? existingSession : null;
        const sceneChanged = Boolean(
          sameHostSession?.scene && sameHostSession.scene !== effectiveScene,
        );
        effectiveTopicRoot =
          matchedAsk.topicRootId || (sceneChanged ? '' : sameHostSession?.topicRootId || '');
      }
    }

    // 2. Pending multi-HR disambiguation choice (1, 2, ...)
    if (!targetHostId) {
      const pendingDisambig = store.getDisambiguation(msg.channelKey, now());
      if (pendingDisambig && Array.isArray(pendingDisambig.options) && pendingDisambig.options.length > 0) {
        const m = DISAMBIGUATION_CHOICE_RE.exec(msg.text.trim());
        const idx = m ? Number(m[1]) : NaN;
        if (Number.isInteger(idx) && idx >= 1 && idx <= pendingDisambig.options.length) {
          const chosen = pendingDisambig.options[idx - 1];
          store.clearDisambiguation(msg.channelKey);
          if (chosen?.hostId && allowedHostSet.has(chosen.hostId)) {
            targetHostId = chosen.hostId;
            effectiveScene = normalizeStoredDingTalkScene(chosen.scene, 'general_notice');
            selectedAsk = chosen;
            const trailingNote = String(m[2] || '').trim();
            effectiveUserText = trailingNote
              ? `${pendingDisambig.msg?.text || ''}\n（补充说明：${trailingNote}）`.trim()
              : String(pendingDisambig.msg?.text || msg.text).trim();
            const sameHostSession =
              existingSession?.hostId === targetHostId ? existingSession : null;
            const sceneChanged = Boolean(
              sameHostSession?.scene && sameHostSession.scene !== effectiveScene,
            );
            effectiveTopicRoot =
              chosen.topicRootId || (sceneChanged ? '' : sameHostSession?.topicRootId || '');
          }
        } else {
          await sendReplyToDingTalk(msg, 'AI寻聘bot', formatDisambiguationPrompt(pendingDisambig.options));
          return {
            ok: true,
            status: 'disambiguation_reprompted',
            optionCount: pendingDisambig.options.length,
          };
        }
      }
    }

    // 3. Open asks grouped by distinct allowed host_id
    if (!targetHostId) {
      const openAsks = store
        .listOpenAsksByChannel(msg.channelKey)
        .filter((a) => a.hostId && allowedHostSet.has(a.hostId));
      const latestByHost = new Map();
      for (const ask of openAsks) {
        if (!latestByHost.has(ask.hostId)) {
          latestByHost.set(ask.hostId, ask);
        }
      }
      if (latestByHost.size === 1) {
        const onlyAsk = [...latestByHost.values()][0];
        selectedAsk = onlyAsk;
        targetHostId = onlyAsk.hostId;
        effectiveScene = onlyAsk.scene;
        const sameHostSession = existingSession?.hostId === targetHostId ? existingSession : null;
        const sceneChanged = Boolean(
          sameHostSession?.scene && sameHostSession.scene !== effectiveScene,
        );
        effectiveTopicRoot =
          onlyAsk.topicRootId || (sceneChanged ? '' : sameHostSession?.topicRootId || '');
      } else if (latestByHost.size >= 2) {
        const options = [...latestByHost.values()].map((ask, i) => ({
          index: i + 1,
          hostId: ask.hostId,
          hrLabel: ask.hrLabel || ask.hostId,
          askId: ask.askId,
          jobTitle: ask.jobTitle,
          scene: ask.scene,
          topicRootId: ask.topicRootId,
          questions: ask.questions,
        }));
        store.saveDisambiguation(msg.channelKey, msg, options, disambiguationTtlMs, now());
        stats.disambiguationPromptedCount += 1;
        await sendReplyToDingTalk(msg, 'AI寻聘bot', formatDisambiguationPrompt(options));
        return {
          ok: true,
          status: 'disambiguation_prompted',
          optionCount: options.length,
        };
      }
    }

    // 4. Existing sticky session on this channelKey
    if (!targetHostId && existingSession?.hostId && allowedHostSet.has(existingSession.hostId)) {
      targetHostId = existingSession.hostId;
      effectiveScene = existingSession.scene;
      effectiveTopicRoot = existingSession.topicRootId || '';
    }

    // 5. Configured default host fallback (fail closed with zero leak if unset)
    if (!targetHostId) {
      if (normalizedDefaultHostId && allowedHostSet.has(normalizedDefaultHostId)) {
        targetHostId = normalizedDefaultHostId;
        effectiveScene = 'general_notice';
        effectiveTopicRoot = '';
      } else {
        await sendReplyToDingTalk(
          msg,
          'AI寻聘bot',
          '暂未找到关联的招聘负责人或待回复事项，请说明岗位名称或联系对应 HR 发起协作。',
        );
        return { ok: true, status: 'unrouted' };
      }
    }

    const jobTitle = selectedAsk?.jobTitle || existingSession?.jobTitle || '';
    const envelopeText = buildHmSecurityEnvelope({
      conversationType: msg.conversationType,
      conversationId: msg.conversationId,
      conversationTitle: msg.conversationTitle,
      hmName: msg.hmName,
      hmStaffId: msg.hmStaffId,
      userText: effectiveUserText,
      openAsk: selectedAsk,
      scene: effectiveScene,
    });

    return await deliverToHostZp({
      hostId: targetHostId,
      msg,
      envelopeText,
      effectiveScene,
      effectiveTopicRoot,
      jobTitle,
      openAsk: selectedAsk,
      useLiveUx: true,
    });
  }

  function enqueueIncomingMessage(msg) {
    const prev = channelQueues.get(msg.channelKey) ?? Promise.resolve();
    const next = prev
      .catch(() => undefined)
      .then(() => processIncomingMessage(msg))
      .finally(() => {
        if (channelQueues.get(msg.channelKey) === next) {
          channelQueues.delete(msg.channelKey);
        }
      });
    channelQueues.set(msg.channelKey, next);
    return next;
  }

  async function flushPendingForHost(rawHostId) {
    const hostId = String(rawHostId || '').trim().toLowerCase();
    if (!hostId || !allowedHostSet.has(hostId)) return { flushed: 0 };
    const prev = hostFlushQueues.get(hostId) ?? Promise.resolve();
    let flushed = 0;
    const run = prev
      .catch(() => undefined)
      .then(async () => {
        const pending = store.listPendingDeliveriesForHost(hostId);
        for (const item of pending) {
          if (!isHostOnline(hostId)) break;
          const hostRec = hostStore.get(hostId);
          if (!hostRec || hostRec.disabled) break;
          try {
            const existingSession = store.getSession(item.channelKey);
            const sameHostSession =
              existingSession?.hostId === hostId ? existingSession : null;
            const topicRoot =
              item.topicRootId ||
              (sameHostSession?.scene === item.scene ? sameHostSession.topicRootId : '');
            const botRes = await tunnelBots.sendAndWaitForReply({
              hostId,
              text: item.envelopeText,
              topicRootId: topicRoot,
            });
            store.markDeliveryDelivered(item.deliveryId, now());
            store.upsertSession(
              {
                channelKey: item.channelKey,
                conversationType: item.msg?.conversationType || 'dm',
                conversationId: item.msg?.conversationId || '',
                hmStaffId: item.msg?.hmStaffId || '',
                hmName: item.msg?.hmName || '',
                zpBotId: botRes.botId,
                topicRootId: botRes.topicRootId,
                jobTitle: item.jobTitle,
                scene: item.scene,
                hostId,
              },
              now(),
            );
            if (item.askId) {
              store.markAskReplied(item.askId, now());
            }
            if (botRes.replyText && item.msg?.hmStaffId) {
              await sendReplyToDingTalk(item.msg, 'AI寻聘bot', botRes.replyText).catch(() => undefined);
            }
            stats.flushedOfflineCount += 1;
            flushed += 1;
          } catch (err) {
            store.recordDeliveryAttemptError(item.deliveryId, err?.message || String(err));
            if (err?.code === 'HOST_OFFLINE') break;
          }
        }
      })
      .finally(() => {
        if (hostFlushQueues.get(hostId) === run) {
          hostFlushQueues.delete(hostId);
        }
      });
    hostFlushQueues.set(hostId, run);
    await run;
    return { flushed };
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
      sendStreamAck(socket, messageId, { response: null });
      const payload = typeof frame.data === 'string' ? JSON.parse(frame.data) : frame.data;
      const msg = extractDingTalkCallbackMessage(payload);
      await enqueueIncomingMessage(msg);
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
          message: '云端中枢尚未配置 OneID 通讯录目录凭据（ONEID_DIRECTORY_CLIENT_ID/SECRET），请传 staffIds 或联系管理员配置。',
        });
      }
      try {
        const matches = await directoryClient.searchUsers(query);
        return sendJson(res, 200, {
          ok: true,
          query,
          matches: matches.map(({ name, employeeNo, department, title, staffId }) => ({
            name,
            employeeNo,
            department,
            title,
            staffId,
          })),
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
      if (body.scene !== undefined && body.scene !== null && String(body.scene).trim() !== '' && !isDingTalkScene(String(body.scene).trim())) {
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
          ? (Array.isArray(body.staffIds) ? body.staffIds : [])
              .map((s) => String(s ?? '').trim())
              .filter(Boolean)
          : [String(body.openConversationId ?? '').trim()].filter(Boolean);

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
            message: '云端中枢尚未配置 OneID 通讯录目录凭据（ONEID_DIRECTORY_CLIENT_ID/SECRET），无法按姓名解析 staffId。',
          });
        }
        let matches;
        try {
          matches = await directoryClient.searchUsers(recipientQuery);
        } catch (err) {
          return sendJson(res, 502, {
            ok: false,
            code: err?.code || 'ONEID_DIRECTORY_QUERY_FAILED',
            message: err?.message || 'OneID 通讯录查询失败',
          });
        }
        if (matches.length === 0) {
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
            blockedReason: `未在 CIQTEK 通讯录中找到绑定钉钉账号的在职员工「${recipientQuery}」，请核对姓名或工号后重试。`,
            checkedAt,
          });
        }
        if (matches.length >= 2) {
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
            candidates: matches.map(({ name, employeeNo, department, title, staffId }) => ({
              name,
              employeeNo,
              department,
              title,
              staffId,
            })),
            blockedReason: `通讯录命中 ${matches.length} 位「${recipientQuery}」，请确认目标同事后传精确 staffIds 重试。`,
            checkedAt,
          });
        }
        resolvedRecipient = {
          name: matches[0].name,
          employeeNo: matches[0].employeeNo,
          department: matches[0].department,
          title: matches[0].title,
          staffId: matches[0].staffId,
        };
        targetIds = [matches[0].staffId];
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
      if (body.force !== true && cooldownMs > 0) {
        const recent = store.getRecentAskForCooldown(
          verified.hostId,
          channelKey,
          scene,
          jobTitle,
          cooldownMs,
          nowMs,
        );
        if (recent) {
          const remSec = Math.max(1, Math.ceil(recent.remainingMs / 1000));
          return sendJson(res, 200, {
            ok: false,
            mode: 'cooldown_blocked',
            scene,
            askId,
            channelKey,
            targetType,
            targetIds,
            jobTitle,
            title,
            markdown,
            ...(resolvedRecipient ? { resolvedRecipient } : {}),
            cooldownRemainingSec: remSec,
            blockedReason: `距离上次向同一对象发送岗位「${jobTitle}」（${getDingTalkSceneLabel(scene)}）不足冷却窗口（剩余约 ${remSec} 秒，上次编号 ${recent.askId}）；如确需立即补发请传 force: true。`,
            checkedAt,
          });
        }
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
        return sendJson(res, 502, {
          ok: false,
          code: 'DINGTALK_SEND_FAILED',
          message: redactDingTalkSecrets(
            err?.message || String(err),
            dingtalkApi.getSecretsForRedaction?.() || [],
          ),
        });
      }

      const topicRootId = String(body.topicRootId ?? '').trim();
      const hrLabel = String(body.hrLabel || verified.label || verified.hostId).trim().slice(0, 60);
      const trackedItems =
        questions.length > 0 ? questions : [message || contextSummary].filter(Boolean);
      for (const tid of targetIds) {
        const ck = targetType === 'group' ? `group:${tid}` : `dm:${tid}`;
        store.recordOutboundAsk(
          {
            askId: targetIds.length === 1 ? askId : `${askId}-${tid}`,
            hostId: verified.hostId,
            hrLabel,
            channelKey: ck,
            targetType,
            targetId: tid,
            jobTitle,
            scene,
            questions: trackedItems,
            topicRootId,
          },
          nowMs,
        );
      }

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
        stats: { ...stats },
      };
    },
  };
}

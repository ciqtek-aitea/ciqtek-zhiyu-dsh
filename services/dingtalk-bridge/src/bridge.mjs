import WebSocket from 'ws'
import { DINGTALK_BOT_CALLBACK_TOPIC, redactDingTalkSecrets } from './dingtalk-api.mjs'
import {
  buildHmSecurityEnvelope,
  buildScopedTopicChannelKey,
  extractDingTalkCallbackMessage,
  getDingTalkSceneLabel,
  isGroupChannel,
  parseDisambiguationOptionPrefix,
  sanitizeExternalUserText
} from '../../relay-gateway/src/dingtalk-envelope.mjs'
import {
  DEFAULT_DINGTALK_SCENE,
  MAIN_TIMELINE_SCOPE_KEY,
  normalizeStoredDingTalkScene,
  scopeKeyForTopic,
  topicRootIdFromScopeKey
} from './store.mjs'

function isPermanentDingTalkDeliveryError(err) {
  if (!err) return false
  if (err.permanent === true) return true
  const msg = String(err?.message || err || '')
  const lower = msg.toLowerCase()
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
    return false
  }
  const status = Number(err?.status ?? err?.httpStatus ?? err?.statusCode ?? 0)
  if ([400, 403, 404, 422].includes(status)) return true
  if (/(?:http\s*|status[=:\s]*|\(|_|-|\b)(?:400|403|404|422)\b/i.test(msg)) return true
  if (/\b(?:invalidparam|paraminvalid|bad\s*request|unprocessable)\b/i.test(msg)) return true
  return false
}

function isDefiniteLocalPreSendPromptError(err) {
  const code = String(err?.code || '')
  const msg = String(err?.message || '')
  return (
    code === 'DINGTALK_CREDENTIALS_MISSING' ||
    code === 'DINGTALK_SESSION_WEBHOOK_MISSING' ||
    msg.includes('DINGTALK_CREDENTIALS_MISSING')
  )
}

export { buildHmSecurityEnvelope, extractDingTalkCallbackMessage, sanitizeExternalUserText }

export class DingTalkHmBridge {
  /**
   * @param {{
   *   dingtalkApi: import('./dingtalk-api.mjs').DingTalkOpenApiClient,
   *   dshBotsClient: import('./dsh-bots-client.mjs').DshBotsBridgeClient,
   *   store: import('./store.mjs').DingTalkBridgeStore,
   *   allowedStaffIds?: string[],
   *   allowedConversationIds?: string[],
   *   wsFactory?: (url: string) => WebSocket,
   *   logger?: { info: (...a: unknown[]) => void, warn: (...a: unknown[]) => void, error: (...a: unknown[]) => void }
   * }} options
   */
  constructor(options) {
    this.dingtalkApi = options.dingtalkApi
    this.dshBotsClient = options.dshBotsClient
    this.store = options.store
    this.aiCardTemplateId = String(options.aiCardTemplateId || '').trim()
    this.aiCardKey = String(options.aiCardKey || 'msgContent').trim()
    this.allowedStaffIds = new Set(
      (options.allowedStaffIds || []).map((s) => String(s).trim()).filter(Boolean)
    )
    this.allowedConversationIds = new Set(
      (options.allowedConversationIds || []).map((s) => String(s).trim()).filter(Boolean)
    )
    this.wsFactory = options.wsFactory ?? ((url) => new WebSocket(url))
    this.logger = options.logger ?? console

    this.ws = null
    this.stopped = false
    this.connected = false
    this.reconnectAttempt = 0
    this.reconnectTimer = null
    this.retryIntervalMs =
      options.retryIntervalMs === undefined ? 1500 : Number(options.retryIntervalMs)
    this.retryBaseDelayMs =
      options.retryBaseDelayMs === undefined ? 500 : Number(options.retryBaseDelayMs)
    this.retryMaxDelayMs =
      options.retryMaxDelayMs === undefined ? 15_000 : Number(options.retryMaxDelayMs)
    this.maxAckAttempts =
      options.maxAckAttempts === undefined ? 10 : Math.max(1, Number(options.maxAckAttempts))
    this.claimLeaseMs =
      options.claimLeaseMs === undefined ? 5 * 60_000 : Number(options.claimLeaseMs)
    this.retryTimer = null
    this.retryTickActive = false
    this.stats = {
      connectedAt: null,
      receivedCount: 0,
      dedupDroppedCount: 0,
      repliedCount: 0,
      blockedByAllowlistCount: 0,
      errorCount: 0
    }
    /** @type {Map<string, Promise<void>>} */
    this.channelQueues = new Map()
    /** @type {Map<string, Promise<void>>} */
    this.speakerPromptLocks = new Map()
    /** @type {Map<string, Set<number>>} */
    this.inFlightDisambigPrompts = new Map()
  }

  getHealth() {
    return {
      ok: !this.stopped,
      streamConnected: this.connected,
      reconnectAttempt: this.reconnectAttempt,
      stats: { ...this.stats }
    }
  }

  isAllowed(msg) {
    if (this.allowedStaffIds.size > 0 && !this.allowedStaffIds.has(msg.hmStaffId)) {
      return false
    }
    if (
      msg.conversationType === 'group' &&
      this.allowedConversationIds.size > 0 &&
      !this.allowedConversationIds.has(msg.conversationId)
    ) {
      return false
    }
    return true
  }

  async start() {
    this.stopped = false
    this._startRetryTimer()
    await this.connectStream()
  }

  _startRetryTimer() {
    if (this.retryTimer || !(this.retryIntervalMs > 0)) return
    this.retryTimer = setInterval(() => {
      if (this.stopped || this.retryTickActive) return
      this.retryTickActive = true
      void this.processPendingInboundEvents({ ignoreBackoff: false })
        .catch((err) => {
          this.logger.warn(
            `[dingtalk-bridge] periodic inbound retry failed: ${redactDingTalkSecrets(err?.message || String(err), this.dingtalkApi.getSecretsForRedaction())}`
          )
        })
        .finally(() => {
          this.retryTickActive = false
        })
    }, this.retryIntervalMs)
    this.retryTimer.unref?.()
  }

  stop() {
    this.stopped = true
    this.connected = false
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
    if (this.retryTimer) {
      clearInterval(this.retryTimer)
      this.retryTimer = null
    }
    if (this.ws) {
      try {
        this.ws.close()
      } catch {
        // ignore
      }
      this.ws = null
    }
  }

  scheduleReconnect() {
    if (this.stopped || this.reconnectTimer) return
    this.reconnectAttempt += 1
    const delayMs = Math.min(30_000, 1000 * Math.pow(2, Math.min(this.reconnectAttempt - 1, 5)))
    this.logger.warn(`[dingtalk-bridge] Stream disconnected; reconnecting in ${delayMs}ms`)
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null
      if (!this.stopped) {
        void this.connectStream().catch((err) => {
          this.stats.errorCount += 1
          this.logger.error(
            `[dingtalk-bridge] Reconnect failed: ${redactDingTalkSecrets(err?.message || String(err), this.dingtalkApi.getSecretsForRedaction())}`
          )
          this.scheduleReconnect()
        })
      }
    }, delayMs)
    this.reconnectTimer.unref?.()
  }

  async connectStream() {
    const conn = await this.dingtalkApi.openStreamConnection()
    const ws = this.wsFactory(conn.wsUrl)
    this.ws = ws

    return new Promise((resolve, reject) => {
      let settled = false
      ws.on('open', () => {
        this.connected = true
        this.reconnectAttempt = 0
        this.stats.connectedAt = new Date().toISOString()
        this.logger.info('[dingtalk-bridge] DingTalk Stream WebSocket connected')
        if (!settled) {
          settled = true
          resolve({ ok: true })
        }
      })

      ws.on('message', (raw) => {
        void this.handleStreamFrame(ws, raw).catch((err) => {
          this.stats.errorCount += 1
          this.logger.error(
            `[dingtalk-bridge] Frame error: ${redactDingTalkSecrets(err?.message || String(err), this.dingtalkApi.getSecretsForRedaction())}`
          )
        })
      })

      ws.on('close', () => {
        this.connected = false
        if (this.ws === ws) this.ws = null
        if (!this.stopped) this.scheduleReconnect()
      })

      ws.on('error', (err) => {
        this.connected = false
        this.stats.errorCount += 1
        const safeErr = redactDingTalkSecrets(
          err?.message || String(err),
          this.dingtalkApi.getSecretsForRedaction()
        )
        this.logger.error(`[dingtalk-bridge] WebSocket error: ${safeErr}`)
        if (!settled) {
          settled = true
          reject(new Error(safeErr))
        }
      })
    })
  }

  sendStreamAck(ws, messageId, payload = { response: null }) {
    if (!ws || ws.readyState !== 1) return
    ws.send(
      JSON.stringify({
        code: 200,
        headers: {
          contentType: 'application/json',
          messageId: String(messageId || '')
        },
        message: 'OK',
        data: JSON.stringify(payload)
      })
    )
  }

  async handleStreamFrame(ws, raw) {
    const frame = JSON.parse(typeof raw === 'string' ? raw : raw.toString('utf8'))
    const messageId = frame?.headers?.messageId || ''
    const type = String(frame?.type || '')
    const topic = String(frame?.headers?.topic || '')

    if (type === 'SYSTEM') {
      if (topic === 'ping') {
        const opaque = frame.data ? JSON.parse(frame.data) : {}
        this.sendStreamAck(ws, messageId, opaque)
      } else if (topic === 'disconnect') {
        this.sendStreamAck(ws, messageId, {})
        ws.close()
      }
      return
    }

    if (type === 'CALLBACK' && topic === DINGTALK_BOT_CALLBACK_TOPIC) {
      const payload = typeof frame.data === 'string' ? JSON.parse(frame.data) : frame.data
      const msg = extractDingTalkCallbackMessage(payload)
      // P1-R4-10 & P1-R6-04/05: Persist incoming callback into SQLite BEFORE sending DingTalk Stream ACK!
      const recorded = msg.text
        ? this._recordInboundWithReceiptGuards(msg)
        : { duplicate: false, inboundSeq: 0 }
      this.sendStreamAck(ws, messageId, { response: null })
      if (!msg.text) return
      if (recorded.duplicate) {
        this.stats.dedupDroppedCount += 1
        return
      }
      await this.enqueueIncomingMessage(msg, recorded.inboundSeq)
    }
  }

  /**
   * P1-R4-10, P1-R5-04..07: Drain persisted inbound events per channelKey strictly in ascending `inbound_seq` order.
   */
  drainChannelInboundEvents(channelKey, { targetInboundSeq = 0, ignoreBackoff = false } = {}) {
    const prev = this.channelQueues.get(channelKey) ?? Promise.resolve()
    let targetResult = null
    let deliveredCount = 0
    const next = prev
      .catch(() => undefined)
      .then(async () => {
        while (!this.stopped) {
          const ev = this.store.getOldestPendingInboundEvent(channelKey, Date.now(), {
            ignoreBackoff: ignoreBackoff || Boolean(targetInboundSeq)
          })
          if (!ev) break
          const res = await this._processPersistedInboundEvent(ev)
          if (targetInboundSeq && ev.inboundSeq === targetInboundSeq) {
            targetResult = res
          }
          if (res?.delivered || (res?.ok && !res?.skipped && !res?.deferred)) {
            deliveredCount += 1
          }
          if (res?.advance === false || res?.deferred) {
            break
          }
        }
        return targetResult ?? { ok: true, delivered: deliveredCount }
      })
      .finally(() => {
        if (this.channelQueues.get(channelKey) === next) {
          this.channelQueues.delete(channelKey)
        }
      })
    this.channelQueues.set(channelKey, next)
    return next
  }

  _withSpeakerPromptLock(channelKey, senderStaffId, fn) {
    const key = `${String(channelKey || '')}::${String(senderStaffId || 'unknown')}`
    const prev = this.speakerPromptLocks.get(key) ?? Promise.resolve()
    let release
    const gate = new Promise((resolve) => {
      release = resolve
    })
    const chained = prev.catch(() => undefined).then(() => gate)
    this.speakerPromptLocks.set(key, chained)
    return prev
      .catch(() => undefined)
      .then(fn)
      .finally(() => {
        release()
        if (this.speakerPromptLocks.get(key) === chained) {
          this.speakerPromptLocks.delete(key)
        }
      })
  }

  _hasOlderInFlightDisambigPrompt(channelKey, senderStaffId, currentVersion) {
    const key = `${String(channelKey || '')}::${String(senderStaffId || 'unknown')}`
    const set = this.inFlightDisambigPrompts.get(key)
    if (!set || set.size === 0) return false
    for (const ver of set) {
      if (ver > 0 && ver < Number(currentVersion || 0)) return true
    }
    return false
  }

  _formatDisambiguationPrompt(options, prefix = '') {
    const header = prefix || '您当前有多个待回复事项，请直接回复对应序号（如 `1`）：'
    return [
      header,
      ...(options || []).map((o) => `${o.index}. ${o.jobTitle}｜${getDingTalkSceneLabel(o.scene)}`)
    ].join('\n')
  }

  _recordInboundWithReceiptGuards(msg) {
    const senderKey = String(msg?.hmStaffId || 'unknown').trim() || 'unknown'
    const curDis = this.store.getDisambiguationState(msg.channelKey, senderKey)
    const hasOlderInFlight =
      curDis.state === 'active' &&
      Boolean(curDis.record) &&
      this._hasOlderInFlightDisambigPrompt(msg.channelKey, senderKey, curDis.record.version)
    return this.store.recordInboundEvent(msg, Date.now(), { hasOlderInFlight })
  }

  async _attemptPromptDelivery(
    promptId,
    { ignoreBackoff = false, reemitDepth = 0, serializeSpeaker = false } = {}
  ) {
    if (this.stopped) return { delivered: false, status: 'stopped' }
    const runAttempt = async () => {
      const claimToken = `bpclaim-${Date.now().toString(36)}-${Math.random().toString(16).slice(2, 8)}`
      const prompt = this.store.tryClaimPrompt(promptId, claimToken, Date.now(), {
        ignoreBackoff,
        leaseMs: this.claimLeaseMs
      })
      if (!prompt) return { delivered: false, status: 'skipped' }

      const spKey = `${String(prompt.channelKey || '')}::${String(prompt.senderStaffId || 'unknown')}`
      const pVer = Number(prompt.disambiguationVersion || 0)
      if (pVer > 0) {
        if (!this.inFlightDisambigPrompts.has(spKey)) this.inFlightDisambigPrompts.set(spKey, new Set())
        this.inFlightDisambigPrompts.get(spKey).add(pVer)
      }

      try {
        await this.sendReply(prompt.msg, prompt.title, prompt.markdown)
        const done = this.store.markPromptCompleted(prompt.promptId, {
          claimToken,
          expectedDisambigVersion: prompt.disambiguationVersion,
          nowMs: Date.now()
        })
        if (!done.completed && done.supersededInFlight && done.activeDisambiguation && reemitDepth < 1) {
          const latestDis = done.activeDisambiguation
          const freshMarkdown = this._formatDisambiguationPrompt(
            latestDis.options,
            '提醒：您的待回复事项已更新，请以本条最新序号为准回复（如 `1`）：'
          )
          const reemitEnq = this.store.enqueueControlPromptAtomic({
            inboundSeq: 0,
            msg: prompt.msg,
            title: prompt.title,
            markdown: freshMarkdown,
            promptKind: 'disambiguation_prompted',
            terminalEventStatus: 'disambiguation_prompted',
            explicitDisambiguationVersion: latestDis.version,
            maxAttempts: 20,
            nowMs: Date.now()
          })
          await this._attemptPromptDelivery(reemitEnq.promptId, {
            ignoreBackoff: true,
            reemitDepth: reemitDepth + 1,
            serializeSpeaker: false
          })
          return { delivered: false, status: 'superseded_reemitted_latest' }
        }
        return {
          delivered: Boolean(done.completed),
          status: done.completed ? 'completed' : 'superseded'
        }
      } catch (err) {
        this.stats.errorCount += 1
        const expDelay = Math.min(
          this.retryMaxDelayMs,
          Math.max(this.retryBaseDelayMs, 50) * Math.pow(2, Math.min(prompt.attempts, 5))
        )
        const res = this.store.recordPromptError(prompt.promptId, err?.message || String(err), {
          claimToken,
          expectedDisambigVersion: prompt.disambiguationVersion,
          nextRetryAt: Date.now() + expDelay,
          maxAttempts: prompt.maxAttempts,
          nowMs: Date.now(),
          definiteLocalPreSendFailure: isDefiniteLocalPreSendPromptError(err)
        })
        if (res.staleUnknownDelivery && res.activeDisambiguation && reemitDepth < 1) {
          const latestDis = res.activeDisambiguation
          const freshMarkdown = this._formatDisambiguationPrompt(
            latestDis.options,
            '提醒：您的待回复事项已更新，请以本条最新序号为准回复（如 `1`）：'
          )
          const reemitEnq = this.store.enqueueControlPromptAtomic({
            inboundSeq: 0,
            msg: prompt.msg,
            title: prompt.title,
            markdown: freshMarkdown,
            promptKind: 'disambiguation_prompted',
            terminalEventStatus: 'disambiguation_prompted',
            explicitDisambiguationVersion: latestDis.version,
            maxAttempts: 20,
            nowMs: Date.now()
          })
          await this._attemptPromptDelivery(reemitEnq.promptId, {
            ignoreBackoff: true,
            reemitDepth: reemitDepth + 1,
            serializeSpeaker: false
          })
          return { delivered: false, status: 'superseded_error_reemitted_latest' }
        }
        return { delivered: false, status: res.status }
      } finally {
        if (pVer > 0) {
          const set = this.inFlightDisambigPrompts.get(spKey)
          if (set) {
            set.delete(pVer)
            if (set.size === 0) this.inFlightDisambigPrompts.delete(spKey)
          }
        }
        this.store.releasePromptClaim(prompt.promptId, claimToken)
      }
    }

    if (!serializeSpeaker || reemitDepth > 0) {
      return await runAttempt()
    }
    const peek = this.store.db
      .prepare('SELECT channel_key, sender_staff_id FROM dingtalk_bridge_pending_prompts WHERE prompt_id = ?')
      .get(promptId)
    if (!peek) return { delivered: false, status: 'skipped' }
    return await this._withSpeakerPromptLock(peek.channel_key, peek.sender_staff_id, runAttempt)
  }

  async _deliverControlPromptDurable({
    inboundSeq,
    msg,
    title = 'AI寻聘bot',
    markdown,
    promptKind = 'control_prompt',
    terminalEventStatus = 'processed',
    disambiguationSave = null,
    clearDisambiguation = null,
    successResult
  }) {
    const enq = this.store.enqueueControlPromptAtomic({
      inboundSeq,
      msg,
      title,
      markdown,
      promptKind: promptKind || terminalEventStatus,
      terminalEventStatus,
      disambiguationSave,
      clearDisambiguation,
      maxAttempts: 20,
      nowMs: Date.now()
    })
    const res = await this._attemptPromptDelivery(enq.promptId, {
      ignoreBackoff: true,
      serializeSpeaker: false
    })
    if (res.delivered) {
      return successResult
    }
    return { ...successResult, promptPendingAck: true, promptId: enq.promptId }
  }

  /**
   * P1-R4-10, P1-R5-07, P0-R6-01, P1-R6-04 & P1-R6-06: Periodic / manual recovery draining
   * versioned prompts, orphan/draining scope leases, AND pending inbound events with per-channel isolation!
   */
  async processPendingInboundEvents({ ignoreBackoff = false } = {}) {
    if (this.stopped) return { delivered: 0, promptsDelivered: 0 }
    let promptsDelivered = 0
    const prompts = this.store.listPendingPrompts(Date.now(), { ignoreBackoff })
    for (const p of prompts) {
      if (this.stopped) break
      const res = await this._attemptPromptDelivery(p.promptId, {
        ignoreBackoff,
        serializeSpeaker: true
      })
      if (res.delivered) promptsDelivered += 1
    }

    if (typeof this.store.demoteOrphanActiveLeasesToDraining === 'function') {
      this.store.demoteOrphanActiveLeasesToDraining(Date.now())
    }
    if (typeof this.store.listDrainingMainTimelineLeases === 'function' && typeof this.dshBotsClient.probeMainTimelineIdle === 'function') {
      for (const lease of this.store.listDrainingMainTimelineLeases()) {
        try {
          const probe = await this.dshBotsClient.probeMainTimelineIdle(lease.botId, lease, {
            topicRootId: topicRootIdFromScopeKey(lease.scopeKey)
          })
          if (probe.idle) {
            this.store.releaseMainTimelineLease(lease.botId, lease.ownerDeliveryId, lease.scopeKey)
          }
        } catch {}
      }
    }

    let delivered = 0
    for (let pass = 0; pass < 8 && !this.stopped; pass += 1) {
      const channels = this.store.listChannelsWithPendingInboundEvents()
      if (channels.length === 0) break
      let passDelivered = 0
      for (const ck of channels) {
        if (this.stopped) break
        if (this.channelQueues.has(ck)) continue
        try {
          const out = await this.drainChannelInboundEvents(ck, { ignoreBackoff })
          passDelivered += Number(out?.delivered || 0)
        } catch (err) {
          this.stats.errorCount += 1
          this.logger.warn(
            `[dingtalk-bridge] isolated channel ${ck} retry error: ${redactDingTalkSecrets(err?.message || String(err), this.dingtalkApi.getSecretsForRedaction())}`
          )
        }
      }
      delivered += passDelivered
      if (passDelivered === 0) break
    }
    return { delivered, promptsDelivered }
  }

  /**
   * Serialize turns per channelKey so rapid follow-up messages from the same HM stay ordered.
   */
  enqueueIncomingMessage(msg, existingInboundSeq = 0) {
    if (!msg?.text) return Promise.resolve({ ok: true, skipped: 'empty_text' })
    let inboundSeq = Number(existingInboundSeq || 0)
    if (!inboundSeq) {
      const recorded = this._recordInboundWithReceiptGuards(msg)
      if (recorded.duplicate) {
        this.stats.dedupDroppedCount += 1
        return Promise.resolve({ ok: true, skipped: 'duplicate' })
      }
      inboundSeq = recorded.inboundSeq
    }
    return this.drainChannelInboundEvents(msg.channelKey, { targetInboundSeq: inboundSeq })
  }

  async processIncomingMessage(msg, existingInboundSeq = 0) {
    if (!msg?.text) return { ok: true, skipped: 'empty_text' }
    let inboundSeq = Number(existingInboundSeq || 0)
    if (!inboundSeq) {
      const recorded = this._recordInboundWithReceiptGuards(msg)
      if (recorded.duplicate) {
        this.stats.dedupDroppedCount += 1
        return { ok: true, skipped: 'duplicate' }
      }
      inboundSeq = recorded.inboundSeq
    }
    return await this.drainChannelInboundEvents(msg.channelKey, { targetInboundSeq: inboundSeq })
  }

  async _processPersistedInboundEvent(ev) {
    const msg = ev.msg
    const inboundSeq = ev.inboundSeq
    if (!msg?.text) {
      this.store.markInboundEventStatus(inboundSeq, 'empty_text')
      return { ok: true, skipped: 'empty_text' }
    }

    if (ev.status === 'received') {
      this.stats.receivedCount += 1
    }

    // 2. Allowlist enforcement
    if (!this.isAllowed(msg)) {
      this.stats.blockedByAllowlistCount += 1
      return await this._deliverControlPromptDurable({
        inboundSeq,
        msg,
        markdown: '当前仅对已授权的招聘试点部门开放，请联系 HR 开启权限。',
        terminalEventStatus: 'blocked_allowlist',
        successResult: { ok: false, blocked: 'allowlist' }
      })
    }

    const thinkingEmotion = '🤔思考中'
    const doneEmotion = '安排上👌'
    let emotionAttached = false
    const senderKey = String(msg.hmStaffId || 'unknown').trim() || 'unknown'

    const getExistingSession = () => {
      const speakerSession =
        typeof this.store.getSpeakerSession === 'function'
          ? this.store.getSpeakerSession(msg.channelKey, senderKey)
          : null
      const legacyChannelSession = this.store.getSession(msg.channelKey)
      return (
        speakerSession ??
        (msg.conversationType === 'dm' ||
        (legacyChannelSession && legacyChannelSession.hmStaffId === senderKey)
          ? legacyChannelSession
          : null)
      )
    }

    let current = ev

    // 4. Routing & disambiguation stage: runs ONLY when event is still `received` or legacy `pending_retry` (NOT yet committed to `pending_post`!)
    // P1-R5-04: Once committed atomically to `pending_post`, retries ALWAYS reuse saved mergedText/ask/scene/topic!
    if (current.status === 'received' || current.status === 'pending_retry') {
      const existingSession = getExistingSession()
      const trimmedText = msg.text.trim()
      let openAsk = null
      let effectiveScene = existingSession?.scene || DEFAULT_DINGTALK_SCENE
      let effectiveUserText = msg.text
      let effectiveMsg = msg
      let confirmedSentSeq = Number(existingSession?.confirmedSentSeq || 0)
      let clearDisambiguationFor = null

      const disambigState = this.store.getDisambiguationState(msg.channelKey, senderKey)
      if (disambigState.state === 'active' && disambigState.record) {
        const pending = disambigState.record
        const parsedChoice = parseDisambiguationOptionPrefix(trimmedText, pending.options.length)
        if (parsedChoice) {
          const idx = parsedChoice.index
          // P1-R6-02 & P1-R6-04: Block stale/pre-confirmation bare numeric choices!
          const staleReceivedNumeric =
            Boolean(ev.receivedNumericBlocked) ||
            (Number(pending.promptConfirmedInboundSeq || 0) > 0 &&
              inboundSeq <= Number(pending.promptConfirmedInboundSeq)) ||
            (Number(ev.receivedDisambiguationVersion || 0) > 0 &&
              Number(ev.receivedDisambiguationVersion) !== Number(pending.version || 0))
          const activelyBlockedNumeric =
            pending.numericChoiceBlocked ||
            Number(pending.promptConfirmedAt || 0) <= 0 ||
            this._hasOlderInFlightDisambigPrompt(msg.channelKey, senderKey, pending.version)
          if (activelyBlockedNumeric || staleReceivedNumeric) {
            let promptPendingAck = Boolean(pending.numericChoiceBlocked || Number(pending.promptConfirmedAt || 0) <= 0)
            if (activelyBlockedNumeric) {
              const existingCorrective = this.store.db
                .prepare(
                  `SELECT prompt_id FROM dingtalk_bridge_pending_prompts
                   WHERE channel_key = ? AND sender_staff_id = ? AND disambiguation_version = ?
                     AND status = 'awaiting_prompt_ack'
                     AND prompt_seq > ?
                   ORDER BY prompt_seq DESC LIMIT 1`
                )
                .get(
                  msg.channelKey,
                  senderKey,
                  Number(pending.version || 0),
                  Number(pending.numericBlockAfterPromptSeq || 0)
                )
              if (existingCorrective?.prompt_id) {
                const retryOut = await this._attemptPromptDelivery(String(existingCorrective.prompt_id), {
                  ignoreBackoff: true
                })
                promptPendingAck = !retryOut.delivered
              } else {
                const freshMarkdown = this._formatDisambiguationPrompt(
                  pending.options,
                  '提醒：由于此前选项顺序发生变更且最新选项卡尚未送达，已暂停本次数字选择以免投错；请以本条最新序号为准重新回复：'
                )
                const enq = this.store.enqueueControlPromptAtomic({
                  inboundSeq: 0,
                  msg,
                  title: 'AI寻聘bot',
                  markdown: freshMarkdown,
                  promptKind: 'disambiguation_prompted',
                  terminalEventStatus: 'disambiguation_prompted',
                  explicitDisambiguationVersion: pending.version,
                  maxAttempts: 20,
                  nowMs: Date.now()
                })
                const sentFresh = await this._attemptPromptDelivery(enq.promptId, { ignoreBackoff: true })
                promptPendingAck = !sentFresh.delivered
              }
            }
            this.store.markInboundEventStatus(inboundSeq, 'disambiguation_numeric_blocked')
            return {
              ok: true,
              status: 'disambiguation_numeric_blocked',
              promptPendingAck,
              version: pending.version
            }
          }

          const chosen = pending.options[idx - 1]
          const freshAsk = chosen?.askId ? this.store.getAskById(chosen.askId) : null
          if (!freshAsk || freshAsk.status !== 'open') {
            return await this._deliverControlPromptDurable({
              inboundSeq,
              msg,
              markdown: `您选择的事项（${chosen?.jobTitle || chosen?.askId || '该项'}）已完成回复或已关闭，已暂停投递以免重复。`,
              terminalEventStatus: 'disambiguation_option_closed',
              clearDisambiguation: { channelKey: msg.channelKey, senderStaffId: senderKey },
              successResult: { ok: true, status: 'disambiguation_option_closed', askId: chosen?.askId || '' }
            })
          }
          openAsk = freshAsk
          effectiveScene = normalizeStoredDingTalkScene(freshAsk.scene, DEFAULT_DINGTALK_SCENE)
          const buffered = pending.messages.map((x) => String(x?.text || '').trim()).filter(Boolean)
          const trailing = parsedChoice.trailingText
          if (trailing) buffered.push(`（补充说明：${trailing}）`)
          effectiveUserText = buffered.join('\n').trim() || msg.text
          effectiveMsg = {
            ...msg,
            hmStaffId: pending.senderStaffId || msg.hmStaffId,
            hmName: pending.senderName || msg.hmName
          }
          confirmedSentSeq = Math.max(
            confirmedSentSeq,
            Number(pending.displayedMaxSentSeq || 0),
            Number(freshAsk.sentSeq || 0)
          )
          clearDisambiguationFor = {
            channelKey: msg.channelKey,
            senderStaffId: senderKey,
            consume: true,
            chosenIndex: idx
          }
        } else {
          // P1-R5-07: Deduplicate buffered messages by msgId & persist failed prompt durably!
          const updatedMessages = [
            ...pending.messages,
            { text: msg.text, msgId: msg.msgId, receivedAt: Date.now() }
          ]
          const promptLines = [
            '已为您暂存补充内容，请回复对应序号（如 `1`）将上述内容一并同步：',
            ...pending.options.map((o) => `${o.index}. ${o.jobTitle}｜${getDingTalkSceneLabel(o.scene)}`)
          ]
          return await this._deliverControlPromptDurable({
            inboundSeq,
            msg,
            markdown: promptLines.join('\n'),
            terminalEventStatus: 'disambiguation_buffered',
            disambiguationSave: {
              channelKey: msg.channelKey,
              senderStaffId: senderKey,
              senderName: pending.senderName || msg.hmName,
              messages: updatedMessages,
              options: pending.options,
              ttlMs: 30 * 60_000,
              displayedMaxSentSeq: pending.displayedMaxSentSeq,
              preserveNumericBlock: true
            },
            successResult: { ok: true, status: 'disambiguation_buffered', messageCount: updatedMessages.length }
          })
        }
      } else if (disambigState.state === 'expired' && parseDisambiguationOptionPrefix(trimmedText)?.isBare) {
        return await this._deliverControlPromptDurable({
          inboundSeq,
          msg,
          markdown: '上次选择已超时，请重新说明您的回复内容。',
          terminalEventStatus: 'disambiguation_expired',
          successResult: { ok: true, status: 'disambiguation_expired' }
        })
      } else if (
        Number(ev.receivedDisambiguationVersion || 0) > 0 ||
        Boolean(ev.receivedNumericBlocked) ||
        Boolean(
          disambigState.consumedRecord &&
            disambigState.consumedRecord.options.length > 0 &&
            parseDisambiguationOptionPrefix(trimmedText, disambigState.consumedRecord.options.length)
        )
      ) {
        // P1-R7-02: Received while a disambiguation menu was active, which has since been consumed/cleared/expired ->
        // NEVER fall back to the just-selected speaker session!
        const remainingOpenAsks =
          Number(ev.askHorizonSentSeq || 0) >= 0
            ? this.store.listOpenAsksByChannel(msg.channelKey, 0, ev.askHorizonSentSeq)
            : []
        const remainingByScope = new Map()
        for (const ask of remainingOpenAsks) {
          const scopeKey = `${ask.scene}::${ask.jobTitle}`
          if (!remainingByScope.has(scopeKey)) {
            remainingByScope.set(scopeKey, ask)
          }
        }
        if (remainingByScope.size >= 1) {
          const optionList = [...remainingByScope.values()]
          const displayedMaxSentSeq = Math.max(...optionList.map((a) => Number(a.sentSeq || 0)))
          const options = optionList.map((ask, i) => ({
            index: i + 1,
            askId: ask.askId,
            jobTitle: ask.jobTitle,
            scene: ask.scene,
            topicRootId: ask.topicRootId,
            questions: ask.questions,
            sentSeq: ask.sentSeq
          }))
          return await this._deliverControlPromptDurable({
            inboundSeq,
            msg,
            markdown: this._formatDisambiguationPrompt(
              options,
              '上一条菜单选择已生效，本条消息暂未自动转交以免发错对象；请确认本条消息要发送的对象并回复对应序号（如 `1`）：'
            ),
            terminalEventStatus: 'disambiguation_stale_reconfirm',
            disambiguationSave: {
              channelKey: msg.channelKey,
              senderStaffId: senderKey,
              senderName: msg.hmName,
              messages: [{ text: msg.text, msgId: msg.msgId, receivedAt: Date.now() }],
              options,
              ttlMs: 30 * 60_000,
              displayedMaxSentSeq
            },
            successResult: {
              ok: true,
              status: 'disambiguation_stale_reconfirm',
              optionCount: options.length
            }
          })
        }
        return await this._deliverControlPromptDurable({
          inboundSeq,
          msg,
          markdown:
            '上一条菜单选择已生效，本条消息暂未自动转交以免发错对象；请说明要发送的岗位或事项后重新发送。',
          terminalEventStatus: 'disambiguation_stale_reconfirm',
          successResult: {
            ok: true,
            status: 'disambiguation_stale_reconfirm',
            optionCount: 0
          }
        })
      } else {
        // P1-R6-05: Filter open asks strictly by receipt-time `ev.askHorizonSentSeq` so asks sent AFTER
        // this message was queued NEVER hijack a queued follow-up!
        const newOpenAsks = this.store.listOpenAsksByChannel(
          msg.channelKey,
          confirmedSentSeq,
          ev.askHorizonSentSeq
        )
        const latestByScope = new Map()
        for (const ask of newOpenAsks) {
          const scopeKey = `${ask.scene}::${ask.jobTitle}`
          if (!latestByScope.has(scopeKey)) {
            latestByScope.set(scopeKey, ask)
          }
        }
        if (latestByScope.size === 1) {
          openAsk = [...latestByScope.values()][0]
          effectiveScene = normalizeStoredDingTalkScene(openAsk.scene, DEFAULT_DINGTALK_SCENE)
          confirmedSentSeq = Math.max(confirmedSentSeq, Number(openAsk.sentSeq || 0))
        } else if (latestByScope.size >= 2) {
          const optionList = [...latestByScope.values()]
          const displayedMaxSentSeq = Math.max(...optionList.map((a) => Number(a.sentSeq || 0)))
          const options = optionList.map((ask, i) => ({
            index: i + 1,
            askId: ask.askId,
            jobTitle: ask.jobTitle,
            scene: ask.scene,
            topicRootId: ask.topicRootId,
            questions: ask.questions,
            sentSeq: ask.sentSeq
          }))
          const promptLines = [
            '您当前有多个待回复事项，请直接回复对应序号（如 `1`）：',
            ...options.map((o) => `${o.index}. ${o.jobTitle}｜${getDingTalkSceneLabel(o.scene)}`)
          ]
          return await this._deliverControlPromptDurable({
            inboundSeq,
            msg,
            markdown: promptLines.join('\n'),
            terminalEventStatus: 'disambiguation_prompted',
            disambiguationSave: {
              channelKey: msg.channelKey,
              senderStaffId: senderKey,
              senderName: msg.hmName,
              messages: [{ text: msg.text, msgId: msg.msgId, receivedAt: Date.now() }],
              options,
              ttlMs: 30 * 60_000,
              displayedMaxSentSeq
            },
            successResult: { ok: true, status: 'disambiguation_prompted', optionCount: options.length }
          })
        }
      }

      const jobTitle = openAsk
        ? openAsk.jobTitle
        : existingSession?.scene === effectiveScene
          ? existingSession.jobTitle || ''
          : ''
      const topicChannelKey = buildScopedTopicChannelKey(
        msg.channelKey,
        senderKey,
        msg.conversationType
      )
      const scopedTopic = topicChannelKey
        ? this.store.getScopedTopic(topicChannelKey, effectiveScene, jobTitle)
        : null
      const legacySameScopeTopic =
        existingSession &&
        existingSession.scene === effectiveScene &&
        String(existingSession.jobTitle || '') === String(jobTitle || '')
          ? existingSession.topicRootId || ''
          : ''
      const effectiveTopicRoot = openAsk?.topicRootId || scopedTopic?.topicRootId || legacySameScopeTopic || ''

      const deliveryId = current.deliveryId || `bdlv-${inboundSeq}-${Date.now().toString(36)}`
      const envelopeText = buildHmSecurityEnvelope({
        conversationType: effectiveMsg.conversationType,
        conversationId: effectiveMsg.conversationId,
        conversationTitle: effectiveMsg.conversationTitle,
        hmName: effectiveMsg.hmName,
        hmStaffId: effectiveMsg.hmStaffId,
        userText: effectiveUserText,
        openAsk,
        scene: effectiveScene,
        deliveryId
      })

      current = this.store.commitInboundRoutingAtomic({
        inboundSeq,
        deliveryId,
        mergedText: effectiveUserText,
        effectiveSenderStaffId: effectiveMsg.hmStaffId || senderKey,
        effectiveSenderName: effectiveMsg.hmName || msg.hmName || '',
        resolvedAskId: openAsk?.askId || '',
        resolvedScene: effectiveScene,
        resolvedJobTitle: jobTitle,
        resolvedTopicRootId: effectiveTopicRoot,
        confirmedSentSeq,
        envelopeText,
        botId: existingSession?.zpBotId || '',
        clearDisambiguationFor
      })
    }

    const effectiveScene = normalizeStoredDingTalkScene(current.resolvedScene, DEFAULT_DINGTALK_SCENE)
    const jobTitle = current.resolvedJobTitle || ''
    const effectiveMsg = {
      ...msg,
      hmStaffId: current.effectiveSenderStaffId || msg.hmStaffId,
      hmName: current.effectiveSenderName || msg.hmName
    }
    const existingSession = getExistingSession()
    let activeCardTrackId = current.aiCardTrackId || ''
    let lastCardStreamAt = 0
    let cardEnteredInputing = false

    const ensureAiCardCreated = async () => {
      if (activeCardTrackId) return activeCardTrackId
      if (!this.aiCardTemplateId || typeof this.dingtalkApi.createAndDeliverAiCard !== 'function') {
        return ''
      }
      try {
        const cardRes = await this.dingtalkApi.createAndDeliverAiCard({
          conversationType: msg.conversationType,
          staffId: msg.hmStaffId,
          openConversationId: msg.conversationId,
          initialText: '',
          cardTemplateId: this.aiCardTemplateId,
          cardKey: this.aiCardKey
        })
        activeCardTrackId = cardRes.outTrackId
        this.store.setInboundAiCardTrackId(inboundSeq, activeCardTrackId)
      } catch (err) {
        this.logger.warn(
          `[dingtalk-bridge] AI Card createAndDeliver failed, will fallback to message reply: ${redactDingTalkSecrets(err?.message || String(err), this.dingtalkApi.getSecretsForRedaction())}`
        )
      }
      return activeCardTrackId
    }

    const onProgress = async ({ text }) => {
      if (!activeCardTrackId || typeof this.dingtalkApi.streamAiCard !== 'function') return
      const now = Date.now()
      if (now - lastCardStreamAt < 450) return
      lastCardStreamAt = now
      if (!cardEnteredInputing && typeof this.dingtalkApi.markAiCardInputing === 'function') {
        cardEnteredInputing = true
        await this.dingtalkApi
          .markAiCardInputing({ outTrackId: activeCardTrackId, cardKey: this.aiCardKey, initialText: '' })
          .catch(() => undefined)
      }
      await this.dingtalkApi
        .streamAiCard({
          outTrackId: activeCardTrackId,
          content: text,
          cardKey: this.aiCardKey,
          isFinalize: false,
          isError: false
        })
        .catch(() => undefined)
    }

    // 5. Durable 4-stage Bot phase: `pending_post` -> `posting_unknown` -> `awaiting_reply` -> `awaiting_dingtalk_ack` (P1-R5-05 & P1-R5-06)
    const supportsStagedClient =
      typeof this.dshBotsClient.postMessage === 'function' &&
      typeof this.dshBotsClient.waitForReply === 'function' &&
      typeof this.dshBotsClient.acquireMainTimelineLease === 'function'

    if (
      current.status === 'pending_post' ||
      current.status === 'posting_unknown' ||
      current.status === 'awaiting_reply'
    ) {
      let resolvedBotId = current.botId || existingSession?.zpBotId || ''
      let holdsScopeLease = false
      const ownerId = current.deliveryId || `seq-${inboundSeq}`
      const usingTopicScope =
        current.status === 'pending_post'
          ? Boolean(current.resolvedTopicRootId)
          : Boolean(current.usingExistingTopic)
      const scopeTopicRootId = usingTopicScope ? current.resolvedTopicRootId : ''
      const leaseScopeKey = scopeKeyForTopic(scopeTopicRootId)

      try {
        let botRes
        if (supportsStagedClient) {
          resolvedBotId = resolvedBotId || (await this.dshBotsClient.resolveTargetBotId())
          const runStagedBotPhase = async () => {
            // P0-R6-01 & P1-R6-06: Acquire persistent SQLite scope lease (`__main__` OR `topic:<root>`) BEFORE POST!
            let acq = this.store.tryAcquireMainTimelineLease(
              resolvedBotId,
              ownerId,
              Date.now(),
              leaseScopeKey
            )
            if (!acq.acquired) {
              if ((acq.reason === 'draining' || acq.lease?.state === 'draining') && acq.lease) {
                const probe = await this.dshBotsClient.probeMainTimelineIdle(
                  resolvedBotId,
                  acq.lease,
                  { topicRootId: scopeTopicRootId }
                )
                if (probe.idle) {
                  acq = this.store.releaseDrainingAndAcquireMainTimelineLease(
                    resolvedBotId,
                    acq.lease.ownerDeliveryId,
                    ownerId,
                    Date.now(),
                    leaseScopeKey
                  )
                }
              }
              if (!acq.acquired) {
                const busyErr = new Error('TIMELINE_LEASE_BUSY')
                busyErr.code = 'TIMELINE_LEASE_BUSY'
                throw busyErr
              }
            }
            holdsScopeLease = true

            // Reconcile `posting_unknown` before ever re-POSTing (0 duplicate POST!)
            if (current.status === 'posting_unknown') {
              const recon = await this.dshBotsClient.findPostedDeliveryMessage({
                botId: resolvedBotId,
                topicRootId: current.resolvedTopicRootId,
                usingExistingTopic: current.usingExistingTopic,
                deliveryId: current.deliveryId,
                prePostTailMsgId: current.prePostTailMsgId
              })
              if (recon.outcome === 'found' && recon.message?.id) {
                const recoveredRoot = current.usingExistingTopic
                  ? current.resolvedTopicRootId || String(recon.message.id)
                  : String(recon.message.id)
                // P0-R6-01: Enforce `sentPendingOnPost = true` on ANY `posting_unknown` recovery (both main & shared topic)!
                const recoveredPending = true
                this.store.markInboundSentToBot(inboundSeq, {
                  botId: resolvedBotId,
                  sentMsgId: String(recon.message.id),
                  sentThread: String(recon.message.thread || ''),
                  topicRootId: recoveredRoot,
                  usingExistingTopic: current.usingExistingTopic,
                  sentPendingOnPost: recoveredPending
                })
                if (holdsScopeLease) {
                  this.store.updateMainTimelineLeaseMeta(
                    resolvedBotId,
                    ownerId,
                    {
                      sentMsgId: String(recon.message.id),
                      sentThread: String(recon.message.thread || '')
                    },
                    Date.now(),
                    leaseScopeKey
                  )
                }
                current = this.store.getInboundEvent(inboundSeq)
              } else if (recon.outcome === 'not_found_proven') {
                this.store.revertInboundToPendingPost(inboundSeq)
                current = this.store.getInboundEvent(inboundSeq)
              } else {
                const truncErr = new Error('POSTING_UNKNOWN_WINDOW_TRUNCATED')
                truncErr.code = 'POSTING_UNKNOWN_WINDOW_TRUNCATED'
                throw truncErr
              }
            }

            if (current.status === 'pending_post') {
              // P0-R6-01: Unconditionally probe scope idle BEFORE EVERY POST (`__main__` AND shared `topicRootId`)!
              const preIdle = await this.dshBotsClient.probeMainTimelineIdle(
                resolvedBotId,
                null,
                { topicRootId: scopeTopicRootId }
              )
              if (!preIdle.idle) {
                this.store.releaseMainTimelineLease(resolvedBotId, ownerId, leaseScopeKey)
                holdsScopeLease = false
                const busyErr = new Error('BOT_MAIN_TIMELINE_BUSY')
                busyErr.code = 'BOT_MAIN_TIMELINE_BUSY'
                throw busyErr
              }

              const snap = await this.dshBotsClient.snapshotTimelineBaseline(resolvedBotId, {
                topicRootId: current.resolvedTopicRootId,
                usingExistingTopic: Boolean(current.resolvedTopicRootId)
              })
              const baselineItems = snap.baselineItems || []
              const existingBotIds = baselineItems.filter((it) => it.isBot).map((it) => it.id)

              // P1-R5-05: Attach emotion & create AI Card ONLY after lease + pre-POST idle probe + baseline succeed!
              if (typeof this.dingtalkApi.replyEmotion === 'function' && msg.msgId && msg.conversationId) {
                try {
                  await this.dingtalkApi.replyEmotion({
                    openMsgId: msg.msgId,
                    openConversationId: msg.conversationId,
                    emotionName: thinkingEmotion
                  })
                  emotionAttached = true
                } catch {}
              }
              await ensureAiCardCreated()

              this.store.markInboundPostingUnknown(inboundSeq, {
                botId: resolvedBotId,
                topicRootId: current.resolvedTopicRootId,
                usingExistingTopic: Boolean(current.resolvedTopicRootId),
                prePostTailMsgId: snap.tailMsgId || '',
                excludedReplyIds: existingBotIds
              })
              current = this.store.getInboundEvent(inboundSeq)

              let posted
              try {
                posted = await this.dshBotsClient.postMessage({
                  text: current.envelopeText,
                  topicRootId: current.resolvedTopicRootId,
                  botId: resolvedBotId
                })
              } catch (postErr) {
                const postMsg = String(postErr?.message || '')
                if (/\(4\d\d\s/.test(postMsg)) {
                  this.store.revertInboundToPendingPost(inboundSeq)
                  if (holdsScopeLease) {
                    this.store.releaseMainTimelineLease(resolvedBotId, ownerId, leaseScopeKey)
                    holdsScopeLease = false
                  }
                }
                throw postErr
              }

              const sentIdxInBaseline = baselineItems.findIndex((it) => it.id === posted.sentMsgId)
              if (sentIdxInBaseline >= 0) {
                this.store.setInboundExcludedReplyIds(
                  inboundSeq,
                  baselineItems.slice(0, sentIdxInBaseline).filter((it) => it.isBot).map((it) => it.id)
                )
              }
              this.store.markInboundSentToBot(inboundSeq, posted)
              if (holdsScopeLease) {
                this.store.updateMainTimelineLeaseMeta(
                  resolvedBotId,
                  ownerId,
                  {
                    sentMsgId: posted.sentMsgId,
                    sentThread: posted.sentThread
                  },
                  Date.now(),
                  leaseScopeKey
                )
              }
              current = this.store.getInboundEvent(inboundSeq)
            }

            const res = await this.dshBotsClient.waitForReply({
              botId: current.botId || resolvedBotId,
              sentMsgId: current.sentMsgId,
              sentThread: current.sentThread,
              topicRootId: current.resolvedTopicRootId,
              usingExistingTopic: current.usingExistingTopic,
              requireExplicitReplyTo: Boolean(current.sentPendingOnPost),
              initialSawUnattributableReply: Boolean(current.sawUnattributableReply),
              onSawUnattributableReply: () => this.store.markInboundSawUnattributableReply(inboundSeq),
              initialExcludedReplyIds: current.excludedReplyIds,
              onExcludeReplyIds: (ids) => this.store.mergeInboundExcludedReplyIds(inboundSeq, ids),
              onProgress
            })
            if (holdsScopeLease) {
              if (res.timedOut && !res.botIdleConfirmed) {
                this.store.markMainTimelineLeaseDraining(
                  resolvedBotId,
                  ownerId,
                  {
                    sentMsgId: current.sentMsgId,
                    sentThread: current.sentThread
                  },
                  Date.now(),
                  leaseScopeKey
                )
              } else {
                this.store.releaseMainTimelineLease(resolvedBotId, ownerId, leaseScopeKey)
              }
              holdsScopeLease = false
            }
            return res
          }

          botRes =
            typeof this.dshBotsClient.withMainTimelineLock === 'function'
              ? await this.dshBotsClient.withMainTimelineLock(resolvedBotId, leaseScopeKey, runStagedBotPhase)
              : await runStagedBotPhase()
        } else {
          // Minimal mock dshBotsClient fallback (unit tests)
          if (typeof this.dingtalkApi.replyEmotion === 'function' && msg.msgId && msg.conversationId) {
            try {
              await this.dingtalkApi.replyEmotion({
                openMsgId: msg.msgId,
                openConversationId: msg.conversationId,
                emotionName: thinkingEmotion
              })
              emotionAttached = true
            } catch {}
          }
          await ensureAiCardCreated()
          botRes = await this.dshBotsClient.sendAndWaitForReply({
            text: current.envelopeText,
            topicRootId: current.resolvedTopicRootId,
            botId: resolvedBotId,
            onProgress
          })
        }

        // Persist reply & session state BEFORE DingTalk send (`awaiting_dingtalk_ack` -> `delivered` ONLY after DingTalk confirms!)
        this.store.markInboundAwaitingDingTalkAck(inboundSeq, {
          botId: botRes.botId,
          topicRootId: botRes.topicRootId,
          replyMsgId: botRes.replyMessageId,
          replyText: botRes.replyText
        })
        const speakerTopicKey = buildScopedTopicChannelKey(
          msg.channelKey,
          effectiveMsg.hmStaffId || senderKey,
          effectiveMsg.conversationType
        )
        if (speakerTopicKey) {
          this.store.upsertScopedTopic({
            channelKey: speakerTopicKey,
            scene: effectiveScene,
            jobTitle,
            topicRootId: botRes.topicRootId,
            zpBotId: botRes.botId
          })
        }
        if (typeof this.store.upsertSpeakerSession === 'function') {
          this.store.upsertSpeakerSession({
            channelKey: msg.channelKey,
            senderStaffId: effectiveMsg.hmStaffId || senderKey,
            conversationType: effectiveMsg.conversationType,
            conversationId: effectiveMsg.conversationId,
            hmName: effectiveMsg.hmName,
            zpBotId: botRes.botId,
            topicRootId: botRes.topicRootId,
            jobTitle,
            scene: effectiveScene,
            activeAskId: current.resolvedAskId || existingSession?.activeAskId || '',
            confirmedSentSeq: current.confirmedSentSeq
          })
        }
        if (!isGroupChannel(msg.channelKey, effectiveMsg.conversationType)) {
          this.store.upsertSession({
            channelKey: msg.channelKey,
            conversationType: effectiveMsg.conversationType,
            conversationId: effectiveMsg.conversationId,
            hmStaffId: effectiveMsg.hmStaffId,
            hmName: effectiveMsg.hmName,
            zpBotId: botRes.botId,
            topicRootId: botRes.topicRootId,
            jobTitle,
            scene: effectiveScene,
            activeAskId: current.resolvedAskId || existingSession?.activeAskId || '',
            confirmedSentSeq: current.confirmedSentSeq
          })
        }
        if (current.resolvedAskId) {
          this.store.markAskReplied(current.resolvedAskId)
        }
        current = this.store.getInboundEvent(inboundSeq)
      } catch (err) {
        const isBusyWait =
          err?.code === 'TIMELINE_LEASE_BUSY' || err?.code === 'BOT_MAIN_TIMELINE_BUSY'
        const isUnattributable = err?.code === 'DSH_BOT_REPLY_UNATTRIBUTABLE'
        const isWindowTruncated = err?.code === 'POSTING_UNKNOWN_WINDOW_TRUNCATED'

        if (emotionAttached && typeof this.dingtalkApi.recallEmotion === 'function') {
          await this.dingtalkApi
            .recallEmotion({
              openMsgId: msg.msgId,
              openConversationId: msg.conversationId,
              emotionName: thinkingEmotion
            })
            .catch(() => undefined)
        }

        if (isBusyWait) {
          // Keep current stage (`pending_post` / `awaiting_reply` / etc.) without burning attempts or creating cards!
          this.store.markInboundEventStatus(inboundSeq, current.status, {
            lastError: err?.code || 'TIMELINE_LEASE_BUSY',
            nextRetryAt: Date.now() + Math.min(this.retryMaxDelayMs, Math.max(this.retryBaseDelayMs, 50)),
            incrementAttempts: false
          })
          return {
            ok: true,
            status: 'queued_timeline_busy',
            code: err?.code || 'TIMELINE_LEASE_BUSY',
            inboundSeq,
            deferred: true,
            advance: false
          }
        }

        if (isWindowTruncated || isUnattributable) {
          const termStatus = isWindowTruncated
            ? 'unknown_delivery_needs_reconcile'
            : 'unattributable_blocked'
          this.store.markInboundEventStatus(inboundSeq, termStatus, {
            lastError: err?.message || err?.code || termStatus,
            incrementAttempts: true
          })
          if (holdsScopeLease) {
            this.store.markMainTimelineLeaseDraining(
              resolvedBotId,
              ownerId,
              {
                sentMsgId: current.sentMsgId,
                sentThread: current.sentThread
              },
              Date.now(),
              leaseScopeKey
            )
            holdsScopeLease = false
          }
          return { ok: false, status: termStatus, code: err?.code, inboundSeq, advance: true }
        }

        // P1-R5-06: Transient poll 502 / timeout keeps exact stage (`awaiting_reply` / `posting_unknown` / `pending_post`)
        // with exponential backoff retry (NEVER dead `error` on first transient 502!)
        const nextAttempts = Number(current.attempts || 0) + 1
        const maxAttempts = 20
        const reachedLimit = nextAttempts >= maxAttempts
        const nextStatus = reachedLimit ? 'failed_permanent' : current.status
        const expDelay = Math.min(
          this.retryMaxDelayMs,
          Math.max(this.retryBaseDelayMs, 50) * Math.pow(2, Math.min(nextAttempts - 1, 5))
        )
        this.store.markInboundEventStatus(inboundSeq, nextStatus, {
          lastError: err?.message || String(err),
          nextRetryAt: reachedLimit ? 0 : Date.now() + expDelay,
          incrementAttempts: true
        })
        if (holdsScopeLease) {
          if (current.status === 'pending_post') {
            // Never POSTed to DSH -> release lease cleanly so retry or another channel isn't blocked!
            this.store.releaseMainTimelineLease(resolvedBotId, ownerId, leaseScopeKey)
          } else if (reachedLimit) {
            // Terminal failure after POST -> switch to `'draining'` for idle-reconcile release!
            this.store.markMainTimelineLeaseDraining(
              resolvedBotId,
              ownerId,
              {
                sentMsgId: current.sentMsgId,
                sentThread: current.sentThread
              },
              Date.now(),
              leaseScopeKey
            )
          }
          holdsScopeLease = false
        }
        return {
          ok: false,
          status: nextStatus,
          code: err?.code || 'DSH_BOT_POLL_ERROR',
          error: err?.message || String(err),
          inboundSeq,
          deferred: !reachedLimit,
          advance: reachedLimit
        }
      }
    }

    // 7. Finalize live Streaming AI Card or send DingTalk reply -> mark `delivered` ONLY AFTER DingTalk confirms! (P1-R5-06)
    let deliveredViaCard = false
    try {
      if (activeCardTrackId && typeof this.dingtalkApi.streamAiCard === 'function') {
        try {
          if (!cardEnteredInputing && typeof this.dingtalkApi.markAiCardInputing === 'function') {
            cardEnteredInputing = true
            await this.dingtalkApi.markAiCardInputing({
              outTrackId: activeCardTrackId,
              cardKey: this.aiCardKey,
              initialText: ''
            })
          }
          await this.dingtalkApi.streamAiCard({
            outTrackId: activeCardTrackId,
            content: current.replyText,
            cardKey: this.aiCardKey,
            isFinalize: true,
            isError: false
          })
          if (typeof this.dingtalkApi.finalizeAiCard === 'function') {
            await this.dingtalkApi.finalizeAiCard({
              outTrackId: activeCardTrackId,
              content: current.replyText,
              cardKey: this.aiCardKey,
              failed: false
            })
          }
          deliveredViaCard = true
        } catch (err) {
          this.logger.warn(
            `[dingtalk-bridge] AI Card finalize failed, falling back to message reply: ${redactDingTalkSecrets(err?.message || String(err), this.dingtalkApi.getSecretsForRedaction())}`
          )
        }
      }
      if (!deliveredViaCard) {
        await this.sendReply(msg, 'AI寻聘bot', current.replyText)
      }
    } catch (dtErr) {
      // P1-R5-06, P1-R6-07 & P1-R7-06: Track DingTalk ACK retries via independent `ack_attempts` (NEVER DSH `attempts`!)
      this.stats.errorCount += 1
      const nextAckAttempt = Number(current.ackAttempts || 0) + 1
      const isPermanentAckErr = isPermanentDingTalkDeliveryError(dtErr)
      const expDelay = Math.min(
        this.retryMaxDelayMs,
        Math.max(this.retryBaseDelayMs, 50) * Math.pow(2, Math.min(nextAckAttempt - 1, 5))
      )
      const ackInfo = this.store.recordInboundAckError(
        inboundSeq,
        `${isPermanentAckErr || nextAckAttempt >= this.maxAckAttempts ? 'DINGTALK_REPLY_FAILED_PERMANENT' : 'DINGTALK_REPLY_FAILED'}: ${dtErr?.message || String(dtErr)}`,
        {
          nextRetryAt: Date.now() + expDelay,
          maxAckAttempts: this.maxAckAttempts,
          isPermanent: isPermanentAckErr,
          nowMs: Date.now()
        }
      )
      const permanent = ackInfo.status === 'ack_failed_permanent'
      return {
        ok: false,
        status: ackInfo.status,
        error: dtErr?.message || String(dtErr),
        inboundSeq,
        deferred: !permanent,
        advance: permanent
      }
    }

    this.store.markInboundDelivered(inboundSeq, Date.now())

    if (emotionAttached) {
      if (typeof this.dingtalkApi.recallEmotion === 'function') {
        await this.dingtalkApi
          .recallEmotion({
            openMsgId: msg.msgId,
            openConversationId: msg.conversationId,
            emotionName: thinkingEmotion
          })
          .catch(() => undefined)
      }
      if (typeof this.dingtalkApi.replyEmotion === 'function') {
        await this.dingtalkApi
          .replyEmotion({
            openMsgId: msg.msgId,
            openConversationId: msg.conversationId,
            emotionName: doneEmotion
          })
          .catch(() => undefined)
      }
    }
    this.stats.repliedCount += 1
    return {
      ok: true,
      delivered: true,
      topicRootId: current.resolvedTopicRootId,
      replyMessageId: current.replyMsgId,
      deliveredVia: deliveredViaCard ? 'ai_card' : 'message'
    }
  }

  async sendReply(msg, title, markdown) {
    const webhookValid =
      Boolean(msg.sessionWebhook) &&
      (!msg.sessionWebhookExpiredTime || Date.now() < msg.sessionWebhookExpiredTime - 15_000)
    if (webhookValid) {
      try {
        await this.dingtalkApi.replySessionWebhook(msg.sessionWebhook, {
          title,
          markdown,
          atUserIds: msg.conversationType === 'group' && msg.hmStaffId ? [msg.hmStaffId] : []
        })
        return
      } catch (err) {
        this.logger.warn(
          `[dingtalk-bridge] sessionWebhook reply failed, falling back to OpenAPI: ${redactDingTalkSecrets(err?.message || String(err), this.dingtalkApi.getSecretsForRedaction())}`
        )
      }
    }
    if (msg.conversationType === 'group') {
      await this.dingtalkApi.sendGroupMarkdown({
        openConversationId: msg.conversationId,
        title,
        markdown
      })
    } else {
      await this.dingtalkApi.sendDirectMarkdown({
        userIds: [msg.hmStaffId],
        title,
        markdown
      })
    }
  }
}

import WebSocket from 'ws'
import { DINGTALK_BOT_CALLBACK_TOPIC, redactDingTalkSecrets } from './dingtalk-api.mjs'
import {
  buildHmSecurityEnvelope,
  extractDingTalkCallbackMessage,
  getDingTalkSceneLabel,
  sanitizeExternalUserText
} from '../../relay-gateway/src/dingtalk-envelope.mjs'
import { DEFAULT_DINGTALK_SCENE, normalizeStoredDingTalkScene } from './store.mjs'

const BRIDGE_DISAMBIGUATION_CHOICE_RE = /^(?:回复|选择|选|#)?\s*(\d{1,2})(?:[.。、:\s]+(.*))?$/s
const BRIDGE_BARE_CHOICE_RE = /^(?:回复|选择|选|#)?\s*\d{1,2}[.。、\s]*$/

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
      // P1-R4-10: Persist incoming callback into SQLite BEFORE sending DingTalk Stream ACK!
      const recorded = msg.text
        ? this.store.recordInboundEvent(msg)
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
   * P1-R4-10: Drain persisted inbound events per channelKey strictly in ascending `inbound_seq` order.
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
          if (res?.status === 'queued_timeline_busy') {
            break
          }
          if (res?.ok && !res?.skipped) {
            deliveredCount += 1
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

  /**
   * P1-R4-10: Periodic / manual recovery draining all persisted pending inbound events once lease/bot becomes idle.
   */
  async processPendingInboundEvents({ ignoreBackoff = false } = {}) {
    if (this.stopped) return { delivered: 0 }
    const channels = this.store.listChannelsWithPendingInboundEvents()
    let delivered = 0
    for (const ck of channels) {
      if (this.channelQueues.has(ck)) continue
      const out = await this.drainChannelInboundEvents(ck, { ignoreBackoff })
      delivered += Number(out?.delivered || 0)
    }
    return { delivered }
  }

  /**
   * Serialize turns per channelKey so rapid follow-up messages from the same HM stay ordered.
   */
  enqueueIncomingMessage(msg, existingInboundSeq = 0) {
    if (!msg?.text) return Promise.resolve({ ok: true, skipped: 'empty_text' })
    let inboundSeq = Number(existingInboundSeq || 0)
    if (!inboundSeq) {
      const recorded = this.store.recordInboundEvent(msg)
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
      const recorded = this.store.recordInboundEvent(msg)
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
      await this.sendReply(msg, 'AI寻聘bot', '当前仅对已授权的招聘试点部门开放，请联系 HR 开启权限。')
      this.store.markInboundEventStatus(inboundSeq, 'blocked_allowlist')
      return { ok: false, blocked: 'allowlist' }
    }

    // 3. Attach real-time "🤔思考中" emotion status pill & launch live Streaming AI Card immediately
    const thinkingEmotion = '🤔思考中'
    const doneEmotion = '安排上👌'
    let emotionAttached = false
    let activeCardTrackId = ''

    if (typeof this.dingtalkApi.replyEmotion === 'function' && msg.msgId && msg.conversationId) {
      try {
        await this.dingtalkApi.replyEmotion({
          openMsgId: msg.msgId,
          openConversationId: msg.conversationId,
          emotionName: thinkingEmotion
        })
        emotionAttached = true
      } catch (err) {
        this.logger.warn(
          `[dingtalk-bridge] replyEmotion(${thinkingEmotion}) skipped: ${redactDingTalkSecrets(err?.message || String(err), this.dingtalkApi.getSecretsForRedaction())}`
        )
      }
    }

    // 4. Re-attach confirmed @zp topic or new open asks (per-speaker isolated in groups, P1-04, P1-05, P1-R2-07, P1-R2-08, P1-R3-12)
    const senderKey = String(msg.hmStaffId || 'unknown').trim() || 'unknown'
    const speakerSession =
      typeof this.store.getSpeakerSession === 'function'
        ? this.store.getSpeakerSession(msg.channelKey, senderKey)
        : null
    const legacyChannelSession = this.store.getSession(msg.channelKey)
    const existingSession =
      speakerSession ??
      (msg.conversationType === 'dm' ||
      (legacyChannelSession && legacyChannelSession.hmStaffId === senderKey)
        ? legacyChannelSession
        : null)
    const trimmedText = msg.text.trim()
    let openAsk = null
    let effectiveScene = existingSession?.scene || DEFAULT_DINGTALK_SCENE
    let effectiveUserText = msg.text
    let effectiveMsg = msg
    let confirmedSentSeq = Number(existingSession?.confirmedSentSeq || 0)

    const disambigState = this.store.getDisambiguationState(msg.channelKey, senderKey)
    if (disambigState.state === 'active' && disambigState.record) {
      const pending = disambigState.record
      const m = BRIDGE_DISAMBIGUATION_CHOICE_RE.exec(trimmedText)
      const idx = m ? Number(m[1]) : NaN
      if (Number.isInteger(idx) && idx >= 1 && idx <= pending.options.length) {
        const chosen = pending.options[idx - 1]
        const freshAsk = chosen?.askId ? this.store.getAskById(chosen.askId) : null
        this.store.clearDisambiguation(msg.channelKey, senderKey)
        if (!freshAsk || freshAsk.status !== 'open') {
          if (emotionAttached && typeof this.dingtalkApi.recallEmotion === 'function') {
            await this.dingtalkApi
              .recallEmotion({
                openMsgId: msg.msgId,
                openConversationId: msg.conversationId,
                emotionName: thinkingEmotion
              })
              .catch(() => undefined)
          }
          await this.sendReply(
            msg,
            'AI寻聘bot',
            `您选择的事项（${chosen?.jobTitle || chosen?.askId || '该项'}）已完成回复或已关闭，已暂停投递以免重复。`
          )
          this.store.markInboundEventStatus(inboundSeq, 'disambiguation_option_closed')
          return { ok: true, status: 'disambiguation_option_closed', askId: chosen?.askId || '' }
        }
        openAsk = freshAsk
        effectiveScene = normalizeStoredDingTalkScene(freshAsk.scene, DEFAULT_DINGTALK_SCENE)
        const buffered = pending.messages.map((x) => String(x?.text || '').trim()).filter(Boolean)
        const trailing = String(m[2] || '').trim()
        if (trailing) buffered.push(`（补充说明：${trailing}）`)
        effectiveUserText = buffered.join('\n').trim() || msg.text
        effectiveMsg = {
          ...msg,
          hmStaffId: pending.senderStaffId || msg.hmStaffId,
          hmName: pending.senderName || msg.hmName
        }
        // P1-R2-07: Only mark actually displayed options confirmed (NEVER swallow unseen C!)
        confirmedSentSeq = Math.max(
          confirmedSentSeq,
          Number(pending.displayedMaxSentSeq || 0),
          Number(freshAsk.sentSeq || 0)
        )
      } else {
        const updatedMessages = [
          ...pending.messages,
          { text: msg.text, msgId: msg.msgId, receivedAt: Date.now() }
        ]
        this.store.saveDisambiguation(
          msg.channelKey,
          senderKey,
          pending.senderName || msg.hmName,
          updatedMessages,
          pending.options,
          30 * 60_000,
          Date.now(),
          pending.displayedMaxSentSeq
        )
        if (emotionAttached && typeof this.dingtalkApi.recallEmotion === 'function') {
          await this.dingtalkApi
            .recallEmotion({
              openMsgId: msg.msgId,
              openConversationId: msg.conversationId,
              emotionName: thinkingEmotion
            })
            .catch(() => undefined)
        }
        const promptLines = [
          '已为您暂存补充内容，请回复对应序号（如 `1`）将上述内容一并同步：',
          ...pending.options.map((o) => `${o.index}. ${o.jobTitle}｜${getDingTalkSceneLabel(o.scene)}`)
        ]
        await this.sendReply(msg, 'AI寻聘bot', promptLines.join('\n'))
        this.store.markInboundEventStatus(inboundSeq, 'disambiguation_buffered')
        return { ok: true, status: 'disambiguation_buffered', messageCount: updatedMessages.length }
      }
    } else if (disambigState.state === 'expired' && BRIDGE_BARE_CHOICE_RE.test(trimmedText)) {
      if (emotionAttached && typeof this.dingtalkApi.recallEmotion === 'function') {
        await this.dingtalkApi
          .recallEmotion({
            openMsgId: msg.msgId,
            openConversationId: msg.conversationId,
            emotionName: thinkingEmotion
          })
          .catch(() => undefined)
      }
      await this.sendReply(msg, 'AI寻聘bot', '上次选择已超时，请重新说明您的回复内容。')
      this.store.markInboundEventStatus(inboundSeq, 'disambiguation_expired')
      return { ok: true, status: 'disambiguation_expired' }
    } else {
      const newOpenAsks = this.store.listOpenAsksByChannel(msg.channelKey, confirmedSentSeq)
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
        this.store.saveDisambiguation(
          msg.channelKey,
          senderKey,
          msg.hmName,
          [{ text: msg.text, msgId: msg.msgId, receivedAt: Date.now() }],
          options,
          30 * 60_000,
          Date.now(),
          displayedMaxSentSeq
        )
        if (emotionAttached && typeof this.dingtalkApi.recallEmotion === 'function') {
          await this.dingtalkApi
            .recallEmotion({
              openMsgId: msg.msgId,
              openConversationId: msg.conversationId,
              emotionName: thinkingEmotion
            })
            .catch(() => undefined)
        }
        const promptLines = [
          '您当前有多个待回复事项，请直接回复对应序号（如 `1`）：',
          ...options.map((o) => `${o.index}. ${o.jobTitle}｜${getDingTalkSceneLabel(o.scene)}`)
        ]
        await this.sendReply(msg, 'AI寻聘bot', promptLines.join('\n'))
        this.store.markInboundEventStatus(inboundSeq, 'disambiguation_prompted')
        return { ok: true, status: 'disambiguation_prompted', optionCount: options.length }
      }
    }

    const jobTitle = openAsk
      ? openAsk.jobTitle
      : existingSession?.scene === effectiveScene
        ? existingSession.jobTitle || ''
        : ''
    const scopedTopic = this.store.getScopedTopic(msg.channelKey, effectiveScene, jobTitle)
    const legacySameScopeTopic =
      existingSession &&
      existingSession.scene === effectiveScene &&
      String(existingSession.jobTitle || '') === String(jobTitle || '')
        ? existingSession.topicRootId || ''
        : ''
    const effectiveTopicRoot = openAsk?.topicRootId || scopedTopic?.topicRootId || legacySameScopeTopic || ''

    const envelopeText = buildHmSecurityEnvelope({
      conversationType: effectiveMsg.conversationType,
      conversationId: effectiveMsg.conversationId,
      conversationTitle: effectiveMsg.conversationTitle,
      hmName: effectiveMsg.hmName,
      hmStaffId: effectiveMsg.hmStaffId,
      userText: effectiveUserText,
      openAsk,
      scene: effectiveScene
    })

    // 5. Launch live Streaming AI Card (only after routing confirms forwarding to @zp) & stream intermediate progress
    if (this.aiCardTemplateId && typeof this.dingtalkApi.createAndDeliverAiCard === 'function') {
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
      } catch (err) {
        this.logger.warn(
          `[dingtalk-bridge] AI Card createAndDeliver failed, will fallback to message reply: ${redactDingTalkSecrets(err?.message || String(err), this.dingtalkApi.getSecretsForRedaction())}`
        )
      }
    }

    let lastCardStreamAt = 0
    let cardEnteredInputing = false
    let botRes
    try {
      botRes = await this.dshBotsClient.sendAndWaitForReply({
        text: envelopeText,
        topicRootId: effectiveTopicRoot,
        botId: existingSession?.zpBotId || '',
        onProgress: async ({ text }) => {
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
      })
    } catch (err) {
      const isBusyWait =
        err?.code === 'TIMELINE_LEASE_BUSY' || err?.code === 'BOT_MAIN_TIMELINE_BUSY'
      if (isBusyWait) {
        // P1-R4-10: Keep persisted event pending for ordered auto-retry once lease/bot becomes idle (ZERO message loss!)
        this.store.markInboundEventStatus(inboundSeq, 'pending_retry', {
          lastError: err?.code || err?.message || 'TIMELINE_LEASE_BUSY',
          nextRetryAt: Date.now() + Math.min(this.retryMaxDelayMs, Math.max(this.retryBaseDelayMs, 50)),
          incrementAttempts: false
        })
        if (emotionAttached && typeof this.dingtalkApi.recallEmotion === 'function') {
          await this.dingtalkApi
            .recallEmotion({
              openMsgId: msg.msgId,
              openConversationId: msg.conversationId,
              emotionName: thinkingEmotion
            })
            .catch(() => undefined)
        }
        return {
          ok: true,
          status: 'queued_timeline_busy',
          code: err?.code || 'TIMELINE_LEASE_BUSY',
          inboundSeq
        }
      }
      this.store.markInboundEventStatus(inboundSeq, 'error', {
        lastError: err?.message || String(err),
        incrementAttempts: true
      })
      if (activeCardTrackId) {
        const errText = '处理超时或暂时中断，请稍后重试。'
        if (typeof this.dingtalkApi.streamAiCard === 'function') {
          await this.dingtalkApi
            .streamAiCard({ outTrackId: activeCardTrackId, content: errText, isFinalize: true, isError: true })
            .catch(() => undefined)
        }
        if (typeof this.dingtalkApi.finalizeAiCard === 'function') {
          await this.dingtalkApi
            .finalizeAiCard({ outTrackId: activeCardTrackId, content: errText, failed: true })
            .catch(() => undefined)
        }
      }
      if (emotionAttached && typeof this.dingtalkApi.recallEmotion === 'function') {
        await this.dingtalkApi
          .recallEmotion({
            openMsgId: msg.msgId,
            openConversationId: msg.conversationId,
            emotionName: thinkingEmotion
          })
          .catch(() => undefined)
      }
      throw err
    }

    // 6. Persist per-speaker session mapping (P1-R3-12) + channel session + isolated topic + mark open ask replied
    this.store.markInboundEventStatus(inboundSeq, 'delivered')
    this.store.upsertScopedTopic({
      channelKey: msg.channelKey,
      scene: effectiveScene,
      jobTitle,
      topicRootId: botRes.topicRootId,
      zpBotId: botRes.botId
    })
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
        activeAskId: openAsk?.askId || existingSession?.activeAskId || '',
        confirmedSentSeq
      })
    }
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
      activeAskId: openAsk?.askId || existingSession?.activeAskId || '',
      confirmedSentSeq
    })
    if (openAsk) {
      this.store.markAskReplied(openAsk.askId)
    }

    // 7. Finalize live Streaming AI Card (ensure INPUTING -> streaming isFinalize -> FINISHED)
    let deliveredViaCard = false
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
          content: botRes.replyText,
          cardKey: this.aiCardKey,
          isFinalize: true,
          isError: false
        })
        if (typeof this.dingtalkApi.finalizeAiCard === 'function') {
          await this.dingtalkApi.finalizeAiCard({
            outTrackId: activeCardTrackId,
            content: botRes.replyText,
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
      await this.sendReply(msg, 'AI寻聘bot', botRes.replyText)
    }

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
      topicRootId: botRes.topicRootId,
      replyMessageId: botRes.replyMessageId,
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

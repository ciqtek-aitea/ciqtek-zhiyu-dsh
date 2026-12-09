import WebSocket from 'ws'
import { DINGTALK_BOT_CALLBACK_TOPIC, redactDingTalkSecrets } from './dingtalk-api.mjs'

/**
 * Build the security-tagged prompt envelope forwarded to @zp for every external DingTalk HM message.
 * Explicitly enforces the read/clarify-only boundary so external HMs can NEVER induce 4-platform writes or Beisen actions.
 */
export function buildHmSecurityEnvelope({
  conversationType,
  conversationId,
  conversationTitle,
  hmName,
  hmStaffId,
  userText,
  openAsk
}) {
  const headerLines = [
    '[DINGTALK_HM_SESSION]',
    `来源：钉钉${conversationType === 'group' ? `群聊（${conversationTitle || conversationId}）` : '单聊'}`,
    `发言人：${hmName || '用人部门同事'}（staffId=${hmStaffId || 'unknown'}）`,
    openAsk
      ? `关联主动追问：askId=${openAsk.askId} ｜ 岗位=${openAsk.jobTitle} ｜ 追问项=${(openAsk.questions || []).join('；')}`
      : '会话性质：用人部门招聘需求沟通与 JD 画像澄清',
    '【安全边界铁律（强制）】本消息来自外部用人部门钉钉会话：',
    '1. 仅允许围绕岗位需求澄清、回答疑问、整理结构化 JD 画像（硬门槛/加分项/排除项/薪资职级/目标公司），以及在用人部门明确确认后调用 `recruit_job_prompt_save` 同步至校准台。',
    '2. 若用人部门需求仍不清晰，请用简洁要点追问 2~4 个最关键问题，避免长篇大论。',
    '3. 严禁由本外部会话触发四平台寻聘打招呼/发消息、上传知遇或任何北森写操作（面试/Offer/入职）；如对方要求执行上述动作，礼貌告知需由 HR 在知遇工作台内确认执行。',
    '---',
    `用人部门原话：\n${String(userText || '').trim()}`
  ]
  return headerLines.join('\n')
}

/**
 * Extract plain user text from a DingTalk Stream robot callback payload.
 */
export function extractDingTalkCallbackMessage(payload) {
  const msgId = String(payload?.msgId || '').trim()
  const conversationType = String(payload?.conversationType) === '2' ? 'group' : 'dm'
  const conversationId = String(payload?.conversationId || '').trim()
  const conversationTitle = String(payload?.conversationTitle || '').trim()
  const hmStaffId = String(payload?.senderStaffId || payload?.senderId || '').trim()
  const hmName = String(payload?.senderNick || '').trim()
  const sessionWebhook = String(payload?.sessionWebhook || '').trim()
  const sessionWebhookExpiredTime = Number(payload?.sessionWebhookExpiredTime || 0)

  let text = ''
  if (payload?.msgtype === 'text' && payload?.text?.content) {
    text = String(payload.text.content)
  } else if (payload?.msgtype === 'richText' && Array.isArray(payload?.content?.richText)) {
    text = payload.content.richText
      .map((item) => (typeof item?.text === 'string' ? item.text : ''))
      .join(' ')
  } else if (typeof payload?.text?.content === 'string') {
    text = payload.text.content
  }
  text = text.trim()

  const channelKey =
    conversationType === 'group' ? `group:${conversationId}` : `dm:${hmStaffId || conversationId}`

  return {
    msgId,
    conversationType,
    conversationId,
    conversationTitle,
    hmStaffId,
    hmName,
    sessionWebhook,
    sessionWebhookExpiredTime,
    channelKey,
    text
  }
}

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
    await this.connectStream()
  }

  stop() {
    this.stopped = true
    this.connected = false
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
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
      // Immediate ACK prevents DingTalk redelivery timeouts while @zp thinks
      this.sendStreamAck(ws, messageId, { response: null })
      const payload = typeof frame.data === 'string' ? JSON.parse(frame.data) : frame.data
      const msg = extractDingTalkCallbackMessage(payload)
      await this.enqueueIncomingMessage(msg)
    }
  }

  /**
   * Serialize turns per channelKey so rapid follow-up messages from the same HM stay ordered.
   */
  enqueueIncomingMessage(msg) {
    const prev = this.channelQueues.get(msg.channelKey) ?? Promise.resolve()
    const next = prev
      .catch(() => undefined)
      .then(() => this.processIncomingMessage(msg))
      .finally(() => {
        if (this.channelQueues.get(msg.channelKey) === next) {
          this.channelQueues.delete(msg.channelKey)
        }
      })
    this.channelQueues.set(msg.channelKey, next)
    return next
  }

  async processIncomingMessage(msg) {
    if (!msg.text) return { ok: true, skipped: 'empty_text' }

    // 1. Idempotent dedup
    if (!this.store.tryClaimMessage(msg.msgId)) {
      this.stats.dedupDroppedCount += 1
      return { ok: true, skipped: 'duplicate' }
    }
    this.stats.receivedCount += 1

    // 2. Allowlist enforcement
    if (!this.isAllowed(msg)) {
      this.stats.blockedByAllowlistCount += 1
      await this.sendReply(msg, 'AI寻聘bot', '当前仅对已授权的招聘试点部门开放，请联系 HR 开启权限。')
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

    // 4. Re-attach existing @zp topic or open proactive ask context
    const existingSession = this.store.getSession(msg.channelKey)
    const openAsk = this.store.findLatestOpenAsk(msg.channelKey)
    const effectiveTopicRoot = existingSession?.topicRootId || openAsk?.topicRootId || ''

    const envelopeText = buildHmSecurityEnvelope({
      conversationType: msg.conversationType,
      conversationId: msg.conversationId,
      conversationTitle: msg.conversationTitle,
      hmName: msg.hmName,
      hmStaffId: msg.hmStaffId,
      userText: msg.text,
      openAsk
    })

    // 5. Forward to @zp & stream intermediate progress into live AI Card (1 -> 2 INPUTING -> streaming)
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

    // 6. Persist session mapping + mark open ask replied
    this.store.upsertSession({
      channelKey: msg.channelKey,
      conversationType: msg.conversationType,
      conversationId: msg.conversationId,
      hmStaffId: msg.hmStaffId,
      hmName: msg.hmName,
      zpBotId: botRes.botId,
      topicRootId: botRes.topicRootId,
      jobTitle: openAsk?.jobTitle || existingSession?.jobTitle || ''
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

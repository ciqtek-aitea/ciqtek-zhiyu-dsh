import { randomUUID } from 'node:crypto'

const DEFAULT_API_BASE = 'https://api.dingtalk.com'

export const DINGTALK_BOT_CALLBACK_TOPIC = '/v1.0/im/bot/messages/get'
export const DEFAULT_AI_CARD_TEMPLATE_ID = '382e4302-551d-4880-bf29-a30acfab2e71.schema'

/**
 * Redact known secret values from error messages before logging or throwing.
 * @param {string} text
 * @param {string[]} secrets
 */
export function redactDingTalkSecrets(text, secrets = []) {
  let out = String(text ?? '')
  for (const s of secrets) {
    const clean = String(s ?? '').trim()
    if (clean.length >= 6) {
      out = out.split(clean).join('[REDACTED]')
    }
  }
  return out.replace(/(access_?token|clientSecret|appSecret)["']?\s*[:=]\s*["']?[^\s"',}]+/gi, '$1=[REDACTED]')
}

/**
 * Split long Markdown replies into DingTalk-safe chunks (<= maxChars each).
 * @param {string} text
 * @param {number} [maxChars]
 */
export function splitMarkdownChunks(text, maxChars = 3600) {
  const clean = String(text ?? '').trim()
  if (!clean) return ['（暂无回复内容）']
  if (clean.length <= maxChars) return [clean]
  const chunks = []
  let rest = clean
  while (rest.length > maxChars) {
    let cut = rest.lastIndexOf('\n\n', maxChars)
    if (cut < Math.floor(maxChars * 0.4)) {
      cut = rest.lastIndexOf('\n', maxChars)
    }
    if (cut < Math.floor(maxChars * 0.4)) {
      cut = maxChars
    }
    chunks.push(rest.slice(0, cut).trim())
    rest = rest.slice(cut).trim()
  }
  if (rest) chunks.push(rest)
  return chunks
}

export class DingTalkOpenApiClient {
  /**
   * @param {{
   *   clientId: string,
   *   clientSecret: string,
   *   robotCode?: string,
   *   apiBase?: string,
   *   fetchImpl?: typeof globalThis.fetch
   * }} options
   */
  constructor(options) {
    this.clientId = String(options.clientId || '').trim()
    this.clientSecret = String(options.clientSecret || '').trim()
    this.robotCode = String(options.robotCode || this.clientId).trim()
    this.apiBase = String(options.apiBase || DEFAULT_API_BASE).replace(/\/+$/, '')
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch
    this.cachedToken = null
    this.tokenExpiresAt = 0
  }

  getSecretsForRedaction() {
    return [this.clientId, this.clientSecret, this.cachedToken].filter(Boolean)
  }

  /**
   * Parse JSON body and enforce BOTH HTTP 2xx AND DingTalk business success (`errcode === 0`, `success !== false`, no error `code`).
   */
  _parseAndCheckBusinessResponse(res, rawText, opCode, { allowEmptyBody = false, definite4xx = false } = {}) {
    const trimmed = String(rawText ?? '').trim()
    let data = {}
    let parseError = false
    if (trimmed) {
      try {
        data = JSON.parse(trimmed)
      } catch {
        data = {}
        parseError = true
      }
    } else if (!allowEmptyBody) {
      parseError = true
    }

    const hasErrCode =
      data && typeof data === 'object' && data.errcode !== undefined && Number(data.errcode) !== 0
    const hasSuccessFalse = data && typeof data === 'object' && data.success === false
    const rawCode =
      data && typeof data === 'object' && data.code !== undefined && data.code !== null
        ? String(data.code).trim()
        : ''
    const hasErrorCode =
      Boolean(rawCode) &&
      rawCode !== '0' &&
      rawCode.toLowerCase() !== 'ok' &&
      rawCode.toLowerCase() !== 'success'

    if (!res.ok || parseError || hasErrCode || hasSuccessFalse || hasErrorCode) {
      const detail =
        (data && typeof data === 'object' && (data.errmsg || data.message || data.error)) ||
        (hasErrCode ? `errcode=${data.errcode}` : '') ||
        (hasErrorCode ? `code=${rawCode}` : '') ||
        (parseError ? `invalid_json: ${trimmed.slice(0, 120)}` : trimmed.slice(0, 200))
      const err = new Error(
        redactDingTalkSecrets(
          `${opCode} (${res.status}${hasErrCode ? `/errcode=${data.errcode}` : ''}): ${detail}`,
          this.getSecretsForRedaction()
        )
      )
      err.status = res.status
      if (hasErrCode) err.errcode = Number(data.errcode)
      if (definite4xx && !res.ok && res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429) {
        err.definitelyNotSent = true
      }
      throw err
    }
    return data
  }

  async getAccessToken(forceRefresh = false) {
    const now = Date.now()
    if (!forceRefresh && this.cachedToken && now < this.tokenExpiresAt - 60_000) {
      return this.cachedToken
    }
    if (!this.clientId || !this.clientSecret) {
      const err = new Error(
        'DINGTALK_CREDENTIALS_MISSING: 缺少 DINGTALK_CLIENT_ID 或 DINGTALK_CLIENT_SECRET'
      )
      err.definitelyNotSent = true
      throw err
    }
    const res = await this.fetchImpl(`${this.apiBase}/v1.0/oauth2/accessToken`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        appKey: this.clientId,
        appSecret: this.clientSecret
      })
    })
    const bodyText = await res.text()
    let data = {}
    try {
      data = JSON.parse(bodyText)
    } catch {
      data = {}
    }
    if (!res.ok || !data.accessToken) {
      const err = new Error(
        redactDingTalkSecrets(
          `DINGTALK_TOKEN_FAILED (${res.status}): ${data.message || bodyText.slice(0, 200)}`,
          this.getSecretsForRedaction()
        )
      )
      err.status = res.status
      err.definitelyNotSent = true
      throw err
    }
    this.cachedToken = String(data.accessToken)
    const expireSec = Number(data.expireIn) || 7200
    this.tokenExpiresAt = now + expireSec * 1000
    return this.cachedToken
  }

  /**
   * Negotiate an outbound Stream WebSocket ticket (no inbound public webhook required).
   */
  async openStreamConnection() {
    if (!this.clientId || !this.clientSecret) {
      throw new Error('DINGTALK_CREDENTIALS_MISSING: 缺少 DINGTALK_CLIENT_ID 或 DINGTALK_CLIENT_SECRET')
    }
    const res = await this.fetchImpl(`${this.apiBase}/v1.0/gateway/connections/open`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json'
      },
      body: JSON.stringify({
        clientId: this.clientId,
        clientSecret: this.clientSecret,
        subscriptions: [
          {
            type: 'CALLBACK',
            topic: DINGTALK_BOT_CALLBACK_TOPIC
          }
        ],
        ua: 'ciqtek-dsh-dingtalk-bridge/0.1.0'
      })
    })
    const bodyText = await res.text()
    let data = {}
    try {
      data = JSON.parse(bodyText)
    } catch {
      data = {}
    }
    if (!res.ok || !data.endpoint || !data.ticket) {
      throw new Error(
        redactDingTalkSecrets(
          `DINGTALK_STREAM_OPEN_FAILED (${res.status}): ${data.message || bodyText.slice(0, 200)}`,
          this.getSecretsForRedaction()
        )
      )
    }
    return {
      endpoint: String(data.endpoint),
      ticket: String(data.ticket),
      wsUrl: `${String(data.endpoint)}?ticket=${encodeURIComponent(String(data.ticket))}`
    }
  }

  /**
   * Attach a real-time status emotion pill under the user's incoming message bubble
   * (e.g. "🤔思考中" while @zp is thinking, then "安排上👌" when done — OpenClaw / QoderWork UX).
   */
  async replyEmotion({
    openMsgId,
    openConversationId,
    emotionName = '🤔思考中',
    emotionId = '2659900',
    backgroundId = 'im_bg_1'
  }) {
    const msgId = String(openMsgId || '').trim()
    const convId = String(openConversationId || '').trim()
    if (!msgId || !convId) return { ok: false, skipped: 'missing_ids' }
    const token = await this.getAccessToken()
    const res = await this.fetchImpl(`${this.apiBase}/v1.0/robot/emotion/reply`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-acs-dingtalk-access-token': token
      },
      body: JSON.stringify({
        robotCode: this.robotCode,
        openMsgId: msgId,
        openConversationId: convId,
        emotionType: 2,
        emotionName,
        textEmotion: {
          emotionId,
          emotionName,
          text: emotionName,
          backgroundId
        }
      })
    })
    const txt = await res.text()
    this._parseAndCheckBusinessResponse(res, txt, 'DINGTALK_EMOTION_REPLY_FAILED', {
      allowEmptyBody: true
    })
    return { ok: true, emotionName }
  }

  /**
   * Recall a previously attached status emotion pill from a user message.
   */
  async recallEmotion({
    openMsgId,
    openConversationId,
    emotionName = '🤔思考中',
    emotionId = '2659900',
    backgroundId = 'im_bg_1'
  }) {
    const msgId = String(openMsgId || '').trim()
    const convId = String(openConversationId || '').trim()
    if (!msgId || !convId) return { ok: false, skipped: 'missing_ids' }
    const token = await this.getAccessToken()
    const res = await this.fetchImpl(`${this.apiBase}/v1.0/robot/emotion/recall`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-acs-dingtalk-access-token': token
      },
      body: JSON.stringify({
        robotCode: this.robotCode,
        openMsgId: msgId,
        openConversationId: convId,
        emotionType: 2,
        emotionName,
        textEmotion: {
          emotionId,
          emotionName,
          text: emotionName,
          backgroundId
        }
      })
    })
    const txt = await res.text()
    this._parseAndCheckBusinessResponse(res, txt, 'DINGTALK_EMOTION_RECALL_FAILED', {
      allowEmptyBody: true
    })
    return { ok: true }
  }

  /**
   * Reply directly via incoming callback's sessionWebhook (fast path for DM & group @ replies).
   * Uses clean plain-text bubble for conversational replies (like OpenClaw/QoderWork)
   * and markdown only when the reply contains rich formatting.
   */
  async replySessionWebhook(sessionWebhook, { title, markdown, atUserIds = [] }) {
    const chunks = splitMarkdownChunks(markdown)
    const results = []
    for (let i = 0; i < chunks.length; i += 1) {
      const chunkText = chunks[i]
      const hasRichMarkdown = /(^#{1,6}\s|\*\*|```|^\|.+\|$|\[.+?\]\(https?:\/\/)/m.test(chunkText)
      const chunkTitle = chunks.length > 1 ? `${title} (${i + 1}/${chunks.length})` : title
      const payload = hasRichMarkdown
        ? {
            msgtype: 'markdown',
            markdown: {
              title: chunkTitle,
              text: chunkText
            },
            ...(atUserIds.length > 0 && i === 0 ? { at: { atUserIds, isAtAll: false } } : {})
          }
        : {
            msgtype: 'text',
            text: { content: chunkText },
            ...(atUserIds.length > 0 && i === 0 ? { at: { atUserIds, isAtAll: false } } : {})
          }
      const res = await this.fetchImpl(sessionWebhook, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload)
      })
      const txt = await res.text()
      this._parseAndCheckBusinessResponse(res, txt, 'DINGTALK_WEBHOOK_REPLY_FAILED', {
        allowEmptyBody: false
      })
      results.push({ ok: true, status: res.status })
    }
    return results
  }

  /**
   * Proactively send a 1:1 DM markdown message to one or more corp staffIds.
   */
  async sendDirectMarkdown({ userIds, title, markdown }) {
    const cleanIds = [...new Set((userIds || []).map((id) => String(id).trim()).filter(Boolean))]
    if (cleanIds.length === 0) {
      const err = new Error('DINGTALK_TARGET_REQUIRED: 单聊发送必须提供至少一个 staffId')
      err.definitelyNotSent = true
      throw err
    }
    const token = await this.getAccessToken()
    const chunks = splitMarkdownChunks(markdown)
    const processQueryKeys = []
    for (let i = 0; i < chunks.length; i += 1) {
      const chunkTitle = chunks.length > 1 ? `${title} (${i + 1}/${chunks.length})` : title
      const res = await this.fetchImpl(`${this.apiBase}/v1.0/robot/oToMessages/batchSend`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-acs-dingtalk-access-token': token
        },
        body: JSON.stringify({
          robotCode: this.robotCode,
          userIds: cleanIds,
          msgKey: 'sampleMarkdown',
          msgParam: JSON.stringify({ title: chunkTitle, text: chunks[i] })
        })
      })
      const txt = await res.text()
      const data = this._parseAndCheckBusinessResponse(res, txt, 'DINGTALK_DM_SEND_FAILED', {
        allowEmptyBody: false,
        definite4xx: i === 0
      })
      if (data.processQueryKey) processQueryKeys.push(String(data.processQueryKey))
    }
    return { ok: true, processQueryKeys, chunkCount: chunks.length }
  }

  /**
   * Proactively send a group markdown message to an openConversationId.
   */
  async sendGroupMarkdown({ openConversationId, title, markdown }) {
    const convId = String(openConversationId || '').trim()
    if (!convId) {
      const err = new Error('DINGTALK_CONVERSATION_REQUIRED: 群聊发送必须提供 openConversationId')
      err.definitelyNotSent = true
      throw err
    }
    const token = await this.getAccessToken()
    const chunks = splitMarkdownChunks(markdown)
    const processQueryKeys = []
    for (let i = 0; i < chunks.length; i += 1) {
      const chunkTitle = chunks.length > 1 ? `${title} (${i + 1}/${chunks.length})` : title
      const res = await this.fetchImpl(`${this.apiBase}/v1.0/robot/groupMessages/send`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-acs-dingtalk-access-token': token
        },
        body: JSON.stringify({
          robotCode: this.robotCode,
          openConversationId: convId,
          msgKey: 'sampleMarkdown',
          msgParam: JSON.stringify({ title: chunkTitle, text: chunks[i] })
        })
      })
      const txt = await res.text()
      const data = this._parseAndCheckBusinessResponse(res, txt, 'DINGTALK_GROUP_SEND_FAILED', {
        allowEmptyBody: false,
        definite4xx: i === 0
      })
      if (data.processQueryKey) processQueryKeys.push(String(data.processQueryKey))
    }
    return { ok: true, processQueryKeys, chunkCount: chunks.length }
  }

  /**
   * Create and deliver an official DingTalk Streaming AI Card into a DM or Group chat.
   */
  async createAndDeliverAiCard({
    conversationType,
    staffId,
    openConversationId,
    initialText = '',
    cardTemplateId = DEFAULT_AI_CARD_TEMPLATE_ID,
    cardKey = 'msgContent'
  }) {
    const isGroup = conversationType === 'group'
    const openSpaceId = isGroup
      ? `dtv1.card//IM_GROUP.${String(openConversationId || '').trim()}`
      : `dtv1.card//IM_ROBOT.${String(staffId || '').trim()}`
    if (openSpaceId.endsWith('.')) {
      throw new Error('DINGTALK_CARD_SPACE_REQUIRED: 缺少投放 AI 卡片所需的 staffId 或 openConversationId')
    }
    const token = await this.getAccessToken()
    const outTrackId = `ai-card-${randomUUID()}`
    const body = {
      cardTemplateId,
      outTrackId,
      callbackType: 'STREAM',
      cardData: {
        cardParamMap: {
          config: JSON.stringify({ autoLayout: true }),
          flowStatus: '1',
          [cardKey]: String(initialText || '')
        }
      },
      openSpaceId,
      ...(isGroup
        ? {
            imGroupOpenSpaceModel: { supportForward: true },
            imGroupOpenDeliverModel: { robotCode: this.robotCode }
          }
        : {
            imRobotOpenSpaceModel: { supportForward: true },
            imRobotOpenDeliverModel: { spaceType: 'IM_ROBOT', robotCode: this.robotCode }
          })
    }
    const res = await this.fetchImpl(`${this.apiBase}/v1.0/card/instances/createAndDeliver`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-acs-dingtalk-access-token': token
      },
      body: JSON.stringify(body)
    })
    const txt = await res.text()
    this._parseAndCheckBusinessResponse(res, txt, 'DINGTALK_AI_CARD_CREATE_FAILED', {
      allowEmptyBody: false
    })
    return { ok: true, outTrackId }
  }

  /**
   * Transition an AI Card to INPUTING (flowStatus="2") so DingTalk expands the streaming Markdown slot.
   */
  async markAiCardInputing({ outTrackId, cardKey = 'msgContent', initialText = '' }) {
    const token = await this.getAccessToken()
    const res = await this.fetchImpl(`${this.apiBase}/v1.0/card/instances`, {
      method: 'PUT',
      headers: {
        'content-type': 'application/json',
        'x-acs-dingtalk-access-token': token
      },
      body: JSON.stringify({
        outTrackId,
        cardData: {
          cardParamMap: {
            config: JSON.stringify({ autoLayout: true }),
            flowStatus: '2',
            [cardKey]: String(initialText ?? '')
          }
        },
        cardUpdateOptions: { updateCardDataByKey: true }
      })
    })
    const txt = await res.text()
    this._parseAndCheckBusinessResponse(res, txt, 'DINGTALK_AI_CARD_INPUTING_FAILED', {
      allowEmptyBody: true
    })
    return { ok: true }
  }

  /**
   * Push a full-content streaming frame into an active DingTalk AI Card (typewriter UX).
   */
  async streamAiCard({ outTrackId, content, cardKey = 'msgContent', isFinalize = false, isError = false }) {
    const token = await this.getAccessToken()
    const res = await this.fetchImpl(`${this.apiBase}/v1.0/card/streaming`, {
      method: 'PUT',
      headers: {
        'content-type': 'application/json',
        'x-acs-dingtalk-access-token': token
      },
      body: JSON.stringify({
        outTrackId,
        guid: randomUUID(),
        key: cardKey,
        content: String(content ?? ''),
        isFull: true,
        isFinalize: Boolean(isFinalize),
        isError: Boolean(isError)
      })
    })
    const txt = await res.text()
    this._parseAndCheckBusinessResponse(res, txt, 'DINGTALK_AI_CARD_STREAM_FAILED', {
      allowEmptyBody: true
    })
    return { ok: true }
  }

  /**
   * Finalize an AI Card instance state (flowStatus: "3" completed, "5" failed).
   */
  async finalizeAiCard({ outTrackId, content, cardKey = 'msgContent', failed = false }) {
    const token = await this.getAccessToken()
    const res = await this.fetchImpl(`${this.apiBase}/v1.0/card/instances`, {
      method: 'PUT',
      headers: {
        'content-type': 'application/json',
        'x-acs-dingtalk-access-token': token
      },
      body: JSON.stringify({
        outTrackId,
        cardData: {
          cardParamMap: {
            config: JSON.stringify({ autoLayout: true }),
            flowStatus: failed ? '5' : '3',
            [cardKey]: String(content ?? '')
          }
        },
        cardUpdateOptions: { updateCardDataByKey: true }
      })
    })
    const txt = await res.text()
    this._parseAndCheckBusinessResponse(res, txt, 'DINGTALK_AI_CARD_FINALIZE_FAILED', {
      allowEmptyBody: true
    })
    return { ok: true }
  }
}

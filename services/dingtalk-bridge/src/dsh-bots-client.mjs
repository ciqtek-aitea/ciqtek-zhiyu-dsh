/**
 * Zero-upstream-patch HTTP client for @kadaliao/dsh-bots (`/__dsh_bots/`).
 * Routes each DingTalk HM/group conversation into an isolated thread under `@zp` via `replyTo`.
 */
export class DshBotsBridgeClient {
  /**
   * @param {{
   *   baseUrl: string,
   *   token?: string,
   *   targetHandle?: string,
   *   pollIntervalMs?: number,
   *   replyTimeoutMs?: number,
   *   fetchImpl?: typeof globalThis.fetch
   * }} options
   */
  constructor(options) {
    this.baseUrl = String(options.baseUrl || '').replace(/\/+$/, '')
    this.token = String(options.token || '').trim()
    this.targetHandle = String(options.targetHandle || 'zp').trim()
    this.pollIntervalMs = Number(options.pollIntervalMs) || 600
    this.replyTimeoutMs = Number(options.replyTimeoutMs) || 180_000
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch
    this.cachedBotId = null
  }

  buildHeaders(extra = {}) {
    return {
      accept: 'application/json',
      ...(this.token ? { authorization: `Bearer ${this.token}` } : {}),
      ...extra
    }
  }

  async apiGet(relPath) {
    if (!this.baseUrl) {
      throw new Error('DSH_BOTS_BASE_URL_MISSING: 未配置 DSH_BOTS_BASE_URL')
    }
    const res = await this.fetchImpl(`${this.baseUrl}/${relPath.replace(/^\/+/, '')}`, {
      method: 'GET',
      headers: this.buildHeaders()
    })
    const txt = await res.text()
    let data = {}
    try {
      data = JSON.parse(txt)
    } catch {
      data = {}
    }
    if (!res.ok) {
      throw new Error(`DSH_BOTS_GET_FAILED (${res.status} ${relPath}): ${txt.slice(0, 200)}`)
    }
    return data
  }

  async apiPost(relPath, body) {
    if (!this.baseUrl) {
      throw new Error('DSH_BOTS_BASE_URL_MISSING: 未配置 DSH_BOTS_BASE_URL')
    }
    const res = await this.fetchImpl(`${this.baseUrl}/${relPath.replace(/^\/+/, '')}`, {
      method: 'POST',
      headers: this.buildHeaders({ 'content-type': 'application/json' }),
      body: JSON.stringify(body ?? {})
    })
    const txt = await res.text()
    let data = {}
    try {
      data = JSON.parse(txt)
    } catch {
      data = {}
    }
    if (!res.ok || data.ok === false) {
      throw new Error(
        `DSH_BOTS_POST_FAILED (${res.status} ${relPath}): ${data.reason || txt.slice(0, 200)}`
      )
    }
    return data
  }

  /**
   * Locate `@zp` (or primary dispatcher) botId from GET /__dsh_bots/state.
   */
  async resolveTargetBotId(forceRefresh = false) {
    if (!forceRefresh && this.cachedBotId) return this.cachedBotId
    const state = await this.apiGet('state')
    const bots = Array.isArray(state.bots) ? state.bots : []
    const matched =
      bots.find((b) => String(b.handle || '').toLowerCase() === this.targetHandle.toLowerCase()) ??
      bots.find((b) => b.role === 'primary')
    if (!matched?.id) {
      throw new Error(`DSH_BOT_NOT_FOUND: 未在 DSH Bots 中找到 @${this.targetHandle} 或主调度 Bot`)
    }
    this.cachedBotId = String(matched.id)
    return this.cachedBotId
  }

  async isBotRunning(botId) {
    try {
      const state = await this.apiGet('state')
      const bots = Array.isArray(state.bots) ? state.bots : []
      const bot = bots.find((b) => String(b.id) === String(botId))
      return bot?.status === 'running' || bot?.status === 'working'
    } catch {
      return false
    }
  }

  /**
   * Send a user message into @zp (creating or continuing an isolated thread via `replyTo`),
   * then wait cleanly until @zp completes its answer.
   *
   * Note on @kadaliao/dsh-bots semantics:
   * - Turn 1 (no `replyTo`): both the user message and @zp's reply land on the bot's main timeline
   *   (`GET /messages?bot=<id>&limit=50`), NOT under `?topic=<sentMsgId>`.
   * - Turn 2+ (with `replyTo: <rootId>`): @kadaliao/dsh-bots opens a dedicated thread under `<rootId>`
   *   where replies appear in `GET /messages?bot=<id>&topic=<rootId>&limit=100`.
   *
   * @param {{ text: string, topicRootId?: string, botId?: string, timeoutMs?: number }} params
   */
  async sendAndWaitForReply({ text, topicRootId = '', botId = '', timeoutMs, onProgress }) {
    const resolvedBotId = botId || (await this.resolveTargetBotId())
    const sentAtMs = Date.now()
    const usingExistingTopic = Boolean(topicRootId)
    const sendRes = await this.apiPost('send', {
      to: resolvedBotId,
      text,
      ...(usingExistingTopic ? { replyTo: topicRootId } : {})
    })
    const sentMsgId = String(sendRes.message?.id || '')
    const effectiveRootId = topicRootId || sentMsgId

    const deadline = Date.now() + (timeoutMs ?? this.replyTimeoutMs)
    let latestBotMessage = null
    let lastStreamedText = ''
    let idleStableChecks = 0

    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, this.pollIntervalMs))
      // Only query `?topic=...` when we actually sent with `replyTo`; first turn lives on main timeline!
      const qs = usingExistingTopic
        ? `messages?bot=${encodeURIComponent(resolvedBotId)}&topic=${encodeURIComponent(effectiveRootId)}&limit=100`
        : `messages?bot=${encodeURIComponent(resolvedBotId)}&limit=50`
      let view = await this.apiGet(qs)
      let items = Array.isArray(view.items) ? view.items : []
      let sentIdx = sentMsgId ? items.findIndex((m) => String(m.id) === sentMsgId) : -1

      // Fallback to main timeline if an existing topic didn't contain sentMsgId
      if (usingExistingTopic && sentMsgId && sentIdx < 0) {
        const mainView = await this.apiGet(`messages?bot=${encodeURIComponent(resolvedBotId)}&limit=50`)
        const mainItems = Array.isArray(mainView.items) ? mainView.items : []
        const mainIdx = mainItems.findIndex((m) => String(m.id) === sentMsgId)
        if (mainIdx >= 0) {
          view = mainView
          items = mainItems
          sentIdx = mainIdx
        }
      }

      const candidates =
        sentIdx >= 0
          ? items.slice(sentIdx + 1)
          : items.filter((m) => Number(m.at || 0) >= sentAtMs - 1000)

      const botReplies = candidates.filter(
        (m) =>
          m.from !== 'user' &&
          m.kind !== 'system' &&
          m.kind !== 'topic' &&
          String(m.text || '').trim().length > 0
      )
      if (botReplies.length > 0) {
        latestBotMessage = botReplies[botReplies.length - 1]
        const currentText = String(latestBotMessage.text || '').trim()
        if (typeof onProgress === 'function' && currentText && currentText !== lastStreamedText) {
          lastStreamedText = currentText
          await Promise.resolve(onProgress({ text: currentText })).catch(() => undefined)
        }
      }

      const threadInfo = usingExistingTopic && effectiveRootId ? view.threads?.[effectiveRootId] : null
      const stillAnswering = threadInfo
        ? Boolean(threadInfo.answering || threadInfo.running)
        : await this.isBotRunning(resolvedBotId)

      if (latestBotMessage && !stillAnswering) {
        idleStableChecks += 1
        if (idleStableChecks >= 1) {
          return {
            ok: true,
            botId: resolvedBotId,
            topicRootId: effectiveRootId,
            sentMessageId: sentMsgId,
            replyMessageId: String(latestBotMessage.id || ''),
            replyText: String(latestBotMessage.text || '').trim()
          }
        }
      } else {
        idleStableChecks = 0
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
        replyText: String(latestBotMessage.text || '').trim()
      }
    }
    throw new Error(`DSH_BOT_REPLY_TIMEOUT: 等待 @${this.targetHandle} 回复超时`)
  }
}

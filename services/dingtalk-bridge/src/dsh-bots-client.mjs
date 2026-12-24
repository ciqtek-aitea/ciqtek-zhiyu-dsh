import { selectAttributableBotReplies } from '../../relay-gateway/src/dingtalk-envelope.mjs'
import { EMPTY_TIMELINE_ANCHOR, MAIN_TIMELINE_SCOPE_KEY, scopeKeyForTopic } from './store.mjs'

/**
 * Zero-upstream-patch HTTP client for @kadaliao/dsh-bots (`/__dsh_bots/`).
 * Routes each DingTalk HM/group conversation into an isolated thread under `@zp` via `replyTo`,
 * serializes Turn-1 main-timeline turns, and applies strict fail-closed reply attribution.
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
    /** @type {Map<string, Promise<void>>} */
    this.mainTimelineLocks = new Map()
    /**
     * Per-bot main-timeline Turn-1 lease (P0-R3-01 / P1-R3-03 symmetry with Cloud Hub).
     * Active while a Turn-1 send/poll is in-flight; switched to 'draining' on timeout/error
     * and released only once probeMainTimelineIdle confirms the bot is idle and sentMsg is not pending.
     * @type {Map<string, { state: 'active' | 'draining', sentMsgId: string, sentThread: string, updatedAt: number }>}
     */
    this.mainTimelineLeases = new Map()
    /**
     * Persisted in-client excluded reply IDs keyed by sentMsgId so retries never resurrect
     * HR internal replies observed while sentMsg.pending === true (P0-R3-02).
     * @type {Map<string, Set<string>>}
     */
    this.excludedRepliesBySentMsg = new Map()
  }

  async withMainTimelineLock(botId, scopeKeyOrFn, maybeFn) {
    const scopeKey =
      typeof scopeKeyOrFn === 'function'
        ? MAIN_TIMELINE_SCOPE_KEY
        : String(scopeKeyOrFn || MAIN_TIMELINE_SCOPE_KEY)
    const fn = typeof scopeKeyOrFn === 'function' ? scopeKeyOrFn : maybeFn
    const lockKey = `${String(botId || this.targetHandle)}::${scopeKey}`
    const prev = this.mainTimelineLocks.get(lockKey) ?? Promise.resolve()
    let release
    const gate = new Promise((resolve) => {
      release = resolve
    })
    const chained = prev.catch(() => undefined).then(() => gate)
    this.mainTimelineLocks.set(lockKey, chained)
    await prev.catch(() => undefined)
    try {
      return await fn()
    } finally {
      release()
      if (this.mainTimelineLocks.get(lockKey) === chained) {
        this.mainTimelineLocks.delete(lockKey)
      }
    }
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
    if (!res.ok) {
      throw new Error(`DSH_BOTS_GET_FAILED (${res.status} ${relPath}): ${txt.slice(0, 200)}`)
    }
    // P1-R7-07: Fail closed on HTTP 2xx non-JSON, non-object, or `{ ok: false }` responses!
    let data
    try {
      data = JSON.parse(txt)
    } catch {
      const err = new Error(`DSH_BOTS_INVALID_JSON (${res.status} ${relPath}): ${txt.slice(0, 200)}`)
      err.code = 'DSH_BOTS_INVALID_JSON'
      throw err
    }
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      const err = new Error(`DSH_BOTS_INVALID_PAYLOAD (${res.status} ${relPath}): expected JSON object`)
      err.code = 'DSH_BOTS_INVALID_PAYLOAD'
      throw err
    }
    if (data.ok === false) {
      const err = new Error(
        `DSH_BOTS_GET_NOT_OK (${res.status} ${relPath}): ${data.reason || txt.slice(0, 200)}`
      )
      err.code = 'DSH_BOTS_RESPONSE_NOT_OK'
      throw err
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
    if (!res.ok) {
      let reason = txt.slice(0, 200)
      try {
        const parsedErr = txt ? JSON.parse(txt) : null
        if (parsedErr && typeof parsedErr === 'object' && parsedErr.reason) {
          reason = String(parsedErr.reason)
        }
      } catch {}
      throw new Error(`DSH_BOTS_POST_FAILED (${res.status} ${relPath}): ${reason}`)
    }
    let data
    try {
      data = JSON.parse(txt)
    } catch {
      const err = new Error(`DSH_BOTS_INVALID_JSON (${res.status} ${relPath}): ${txt.slice(0, 200)}`)
      err.code = 'DSH_BOTS_INVALID_JSON'
      throw err
    }
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      const err = new Error(`DSH_BOTS_INVALID_PAYLOAD (${res.status} ${relPath}): expected JSON object`)
      err.code = 'DSH_BOTS_INVALID_PAYLOAD'
      throw err
    }
    if (data.ok === false) {
      throw new Error(
        `DSH_BOTS_POST_FAILED (${res.status} ${relPath}): ${data.reason || txt.slice(0, 200)}`
      )
    }
    return data
  }

  /**
   * P1-R7-07 & P1-R8-07: Strict payload + element-level validation of `GET /__dsh_bots/messages`.
   * Rejects non-object/null elements, missing `id`/`msgId`, or missing string `text`/`content` on user/bot rows!
   */
  _extractStrictMessagesItems(view, label) {
    if (!view || typeof view !== 'object' || view.ok === false || !Array.isArray(view.items)) {
      const err = new Error(`DSH_BOTS_INVALID_MESSAGES_PAYLOAD (${label}): 缺少合法 items 数组`)
      err.code = 'DSH_BOTS_INVALID_MESSAGES_PAYLOAD'
      throw err
    }
    for (let i = 0; i < view.items.length; i += 1) {
      const item = view.items[i]
      if (!item || typeof item !== 'object' || Array.isArray(item)) {
        const err = new Error(`DSH_BOTS_INVALID_MESSAGES_ITEM (${label}[${i}]): 消息元素非合法对象`)
        err.code = 'DSH_BOTS_INVALID_MESSAGES_PAYLOAD'
        throw err
      }
      const itemId = String(item.id || item.msgId || '').trim()
      if (!itemId) {
        const err = new Error(`DSH_BOTS_INVALID_MESSAGES_ITEM (${label}[${i}]): 消息元素缺少合法 id`)
        err.code = 'DSH_BOTS_INVALID_MESSAGES_PAYLOAD'
        throw err
      }
      const isSystemOrTopic =
        item.kind === 'system' || item.kind === 'topic' || item.from === 'system'
      const isUserRow = item.from === 'user' || item.kind === 'user'
      if (isUserRow || !isSystemOrTopic) {
        if (typeof item.text !== 'string' && typeof item.content !== 'string') {
          const err = new Error(`DSH_BOTS_INVALID_MESSAGES_ITEM (${label}[${i}]): 消息元素缺少合法文本字段`)
          err.code = 'DSH_BOTS_INVALID_MESSAGES_PAYLOAD'
          throw err
        }
      }
    }
    return view.items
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

  /**
   * P0-R4-01 & P0-R4-02: Strict fail-closed bot state probe.
   * Throws on any HTTP error, invalid JSON, missing bots array, or missing target bot!
   */
  async probeBotStateStrict(botId) {
    const state = await this.apiGet('state')
    if (!state || typeof state !== 'object' || !Array.isArray(state.bots)) {
      const err = new Error('DSH_BOT_STATE_INVALID: /__dsh_bots/state 缺少有效 bots 列表')
      err.code = 'DSH_BOT_STATE_INVALID'
      throw err
    }
    const bot = state.bots.find((b) => String(b?.id || '') === String(botId))
    if (!bot) {
      const err = new Error(`DSH_BOT_STATE_MISSING: 未找到目标 bot=${botId}`)
      err.code = 'DSH_BOT_STATE_MISSING'
      throw err
    }
    const running = Boolean(
      bot.status === 'running' ||
        bot.status === 'working' ||
        bot.busy === true ||
        bot.answering === true
    )
    return { running, bot }
  }

  /**
   * Fail-closed running check: ANY probe error (502 / timeout / invalid JSON) treats bot as busy (`true`),
   * NEVER treating an error as idle! (P0-R4-01)
   */
  async isBotRunning(botId) {
    try {
      const probe = await this.probeBotStateStrict(botId)
      return probe.running
    } catch {
      return true
    }
  }

  /**
   * Snapshot existing bot reply IDs on the main timeline prior to POST /__dsh_bots/send
   * so any pre-existing or late reply from a prior turn can never be attributed to the new turn.
   */
  async snapshotTimelineBaseline(botId, { topicRootId = '', usingExistingTopic = false } = {}) {
    const qs =
      usingExistingTopic && topicRootId
        ? `messages?bot=${encodeURIComponent(botId)}&topic=${encodeURIComponent(topicRootId)}&limit=100`
        : `messages?bot=${encodeURIComponent(botId)}&limit=100`
    const view = await this.apiGet(qs)
    const items = this._extractStrictMessagesItems(view, 'baseline')
    const baselineItems = items
      .filter((m) => m && m.id)
      .map((m) => ({
        id: String(m.id),
        isBot: String(m.from || '') === String(botId) || (m.from !== 'user' && m.kind !== 'user')
      }))
    // P1-R6-09: Distinguish provably empty pre-POST timeline (`__empty__`) from missing/unknown anchor (`''`)!
    const lastId = items.length > 0 ? String(items[items.length - 1]?.id || '') : ''
    const tailMsgId = lastId || EMPTY_TIMELINE_ANCHOR
    return { tailMsgId, baselineItems }
  }

  /**
   * P0-R4-01, P0-R4-02 & P0-R6-01: Strict fail-closed idle probe covering BOTH main timeline (`__main__`)
   * AND shared `topicRootId` scopes!
   */
  async probeMainTimelineIdle(botId, lease = null, { topicRootId = '' } = {}) {
    try {
      const cleanTopic = String(topicRootId || '').trim()
      const qs = cleanTopic
        ? `messages?bot=${encodeURIComponent(botId)}&topic=${encodeURIComponent(cleanTopic)}&limit=50`
        : `messages?bot=${encodeURIComponent(botId)}&limit=50`
      const [stateProbe, view] = await Promise.all([
        this.probeBotStateStrict(botId),
        this.apiGet(qs)
      ])
      if (stateProbe.running) {
        return { idle: false, running: true, sentPending: false }
      }
      const items = this._extractStrictMessagesItems(view, 'idle')
      if (cleanTopic) {
        const threadInfo = view.threads?.[cleanTopic]
        if (threadInfo && (threadInfo.answering || threadInfo.running)) {
          return { idle: false, running: true, sentPending: false }
        }
      }
      const anyScopedPending = items.some((m) => {
        if (!m || typeof m !== 'object' || m.pending !== true) return false
        if (lease?.sentMsgId && String(m.id || '') === String(lease.sentMsgId)) return true
        if (cleanTopic) {
          return (
            (m.from === 'user' || m.kind === 'user') &&
            (!m.topic || String(m.topic) === cleanTopic)
          )
        }
        return !m.topic && (m.from === 'user' || m.kind === 'user')
      })
      if (anyScopedPending) {
        return { idle: false, running: false, sentPending: true }
      }
      return { idle: true, running: false, sentPending: false }
    } catch (err) {
      return { idle: false, running: true, sentPending: false, error: err?.message || String(err) }
    }
  }

  /**
   * P1-R5-06 & P1-R6-09: Window-bounded fail-closed reconcile of `posting_unknown` by `[DINGTALK_DELIVERY_ID:...]`.
   */
  async findPostedDeliveryMessage({
    botId,
    topicRootId = '',
    usingExistingTopic = false,
    deliveryId,
    prePostTailMsgId = ''
  }) {
    const RECONCILE_LIMIT = 100
    const needle = `[DINGTALK_DELIVERY_ID:${deliveryId}]`
    const matchIn = (items) =>
      (Array.isArray(items) ? items : []).find((m) => {
        if (!m || (m.from !== 'user' && m.kind !== 'user')) return false
        const body =
          typeof m.text === 'string' ? m.text : typeof m.content === 'string' ? m.content : ''
        return body.includes(needle)
      }) || null

    const provesCoverage = (items) => {
      if (prePostTailMsgId === EMPTY_TIMELINE_ANCHOR) {
        return items.length < RECONCILE_LIMIT
      }
      if (prePostTailMsgId) {
        return items.some((m) => String(m?.id || '') === prePostTailMsgId)
      }
      return items.length === 0
    }

    if (usingExistingTopic && topicRootId) {
      const topicView = await this.apiGet(
        `messages?bot=${encodeURIComponent(botId)}&topic=${encodeURIComponent(topicRootId)}&limit=${RECONCILE_LIMIT}`
      )
      const topicItems = this._extractStrictMessagesItems(topicView, `topic=${topicRootId}`)
      const foundInTopic = matchIn(topicItems)
      if (foundInTopic) return { outcome: 'found', message: foundInTopic }
      const topicCovered = provesCoverage(topicItems)
      const mainView = await this.apiGet(
        `messages?bot=${encodeURIComponent(botId)}&limit=${RECONCILE_LIMIT}`
      )
      const mainItems = this._extractStrictMessagesItems(mainView, 'main')
      const foundInMain = matchIn(mainItems)
      if (foundInMain) return { outcome: 'found', message: foundInMain }
      return topicCovered
        ? { outcome: 'not_found_proven', message: null }
        : { outcome: prePostTailMsgId ? 'window_truncated' : 'window_unprovable', message: null }
    }

    const mainView = await this.apiGet(
      `messages?bot=${encodeURIComponent(botId)}&limit=${RECONCILE_LIMIT}`
    )
    const mainItems = this._extractStrictMessagesItems(mainView, 'main')
    const foundInMain = matchIn(mainItems)
    if (foundInMain) return { outcome: 'found', message: foundInMain }
    if (provesCoverage(mainItems)) return { outcome: 'not_found_proven', message: null }
    return { outcome: prePostTailMsgId ? 'window_truncated' : 'window_unprovable', message: null }
  }

  /**
   * P1-R5-05 & P1-R5-06: Modular main-timeline lease acquisition + pre-POST idle gate for Bridge 4-stage state machine.
   */
  async acquireMainTimelineLease(botId, ownerId, { checkIdleBeforePost = true } = {}) {
    const existing = this.mainTimelineLeases.get(botId)
    if (existing) {
      if (existing.ownerId === ownerId) {
        if (checkIdleBeforePost) {
          const preIdle = await this.probeMainTimelineIdle(botId, null)
          if (!preIdle.idle) {
            this.mainTimelineLeases.delete(botId)
            const err = new Error(
              `BOT_MAIN_TIMELINE_BUSY: @${this.targetHandle} 主会话当前忙碌或状态未知，暂缓写入以防串入 HR 内部对话`
            )
            err.code = 'BOT_MAIN_TIMELINE_BUSY'
            throw err
          }
        }
        return
      }
      if (existing.state === 'active') {
        const err = new Error(
          `TIMELINE_LEASE_BUSY: @${this.targetHandle} 主时间线首轮尚在处理中，拒绝并发写入以防串答`
        )
        err.code = 'TIMELINE_LEASE_BUSY'
        throw err
      }
      const probe = await this.probeMainTimelineIdle(botId, existing)
      if (!probe.idle) {
        const err = new Error(
          `TIMELINE_LEASE_BUSY: @${this.targetHandle} 主时间线前序超时轮次尚未空闲，拒绝并发写入以防串答`
        )
        err.code = 'TIMELINE_LEASE_BUSY'
        throw err
      }
      this.mainTimelineLeases.delete(botId)
    } else if (checkIdleBeforePost) {
      const preIdle = await this.probeMainTimelineIdle(botId, null)
      if (!preIdle.idle) {
        const err = new Error(
          `BOT_MAIN_TIMELINE_BUSY: @${this.targetHandle} 主会话当前忙碌或状态未知，暂缓写入以防串入 HR 内部对话`
        )
        err.code = 'BOT_MAIN_TIMELINE_BUSY'
        throw err
      }
    }
    this.mainTimelineLeases.set(botId, {
      state: 'active',
      ownerId,
      sentMsgId: '',
      sentThread: '',
      updatedAt: Date.now()
    })
  }

  updateMainTimelineLease(botId, ownerId, { sentMsgId = '', sentThread = '' } = {}) {
    const cur = this.mainTimelineLeases.get(botId)
    if (cur && (!ownerId || cur.ownerId === ownerId)) {
      this.mainTimelineLeases.set(botId, {
        ...cur,
        sentMsgId: sentMsgId || cur.sentMsgId,
        sentThread: sentThread || cur.sentThread,
        updatedAt: Date.now()
      })
    }
  }

  releaseMainTimelineLease(botId, ownerId = '') {
    const cur = this.mainTimelineLeases.get(botId)
    if (cur && (!ownerId || cur.ownerId === ownerId)) {
      this.mainTimelineLeases.delete(botId)
    }
  }

  markMainTimelineLeaseDraining(botId, ownerId = '', { sentMsgId = '', sentThread = '' } = {}) {
    const cur = this.mainTimelineLeases.get(botId)
    if (!cur || !ownerId || cur.ownerId === ownerId) {
      this.mainTimelineLeases.set(botId, {
        state: 'draining',
        ownerId: ownerId || cur?.ownerId || '',
        sentMsgId: sentMsgId || cur?.sentMsgId || '',
        sentThread: sentThread || cur?.sentThread || '',
        updatedAt: Date.now()
      })
    }
  }

  async postMessage({ text, topicRootId = '', botId = '' }) {
    const resolvedBotId = botId || (await this.resolveTargetBotId())
    const usingExistingTopic = Boolean(topicRootId)
    const sendRes = await this.apiPost('send', {
      to: resolvedBotId,
      text,
      ...(usingExistingTopic ? { replyTo: topicRootId } : {})
    })
    const sentMsgId = String(sendRes.message?.id || '')
    if (!sentMsgId) {
      const err = new Error('DSH_BOT_SEND_MISSING_ID: /__dsh_bots/send 未返回消息 ID')
      err.code = 'DSH_BOT_SEND_MISSING_ID'
      throw err
    }
    const sentThread = String(sendRes.message?.thread || '')
    // P0-R6-01: Preserve `pending: true` symmetrically for BOTH main timeline AND shared `topicRootId`!
    const sentPendingOnPost = Boolean(sendRes.message?.pending === true)
    const effectiveRootId = topicRootId || sentMsgId
    return {
      botId: resolvedBotId,
      sentMsgId,
      sentThread,
      sentPendingOnPost,
      topicRootId: effectiveRootId,
      usingExistingTopic
    }
  }

  async waitForReply({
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
    onProgress
  }) {
    const resolvedBotId = botId || (await this.resolveTargetBotId())
    const effectiveRootId = topicRootId || sentMsgId
    const deadline = Date.now() + (timeoutMs ?? this.replyTimeoutMs)
    let latestBotMessage = null
    let lastStreamedText = ''
    let idleStableChecks = 0
    let idleNoReplyChecks = 0
    let sawUnattributableReply = Boolean(initialSawUnattributableReply)
    const ignoredReplyIds = new Set([
      ...(initialExcludedReplyIds || []),
      ...(this.excludedRepliesBySentMsg.get(sentMsgId) || [])
    ])

    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, this.pollIntervalMs))
      const qs = usingExistingTopic
        ? `messages?bot=${encodeURIComponent(resolvedBotId)}&topic=${encodeURIComponent(effectiveRootId)}&limit=100`
        : `messages?bot=${encodeURIComponent(resolvedBotId)}&limit=50`
      let view = await this.apiGet(qs)
      let items = this._extractStrictMessagesItems(view, 'poll')
      let fellBackToMainTimeline = false

      if (usingExistingTopic && !items.some((m) => String(m?.id || '') === sentMsgId)) {
        const mainView = await this.apiGet(`messages?bot=${encodeURIComponent(resolvedBotId)}&limit=50`)
        const mainItems = this._extractStrictMessagesItems(mainView, 'poll-main')
        if (mainItems.some((m) => String(m?.id || '') === sentMsgId)) {
          view = mainView
          items = mainItems
          fellBackToMainTimeline = true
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
        requireExplicitReplyTo
      })

      // P1-R6-10: Persist that an unlinked reply was seen under `requireExplicitReplyTo`
      if (requireExplicitReplyTo && attribution.unlinkedRepliesBlocked && !sawUnattributableReply) {
        sawUnattributableReply = true
        if (typeof onSawUnattributableReply === 'function') {
          await Promise.resolve(onSawUnattributableReply()).catch(() => undefined)
        }
      }

      const newlyExcluded = []
      for (const preId of attribution.preStartReplyIds) {
        if (!ignoredReplyIds.has(preId)) {
          ignoredReplyIds.add(preId)
          newlyExcluded.push(preId)
        }
      }
      if (newlyExcluded.length > 0) {
        this.excludedRepliesBySentMsg.set(sentMsgId, new Set(ignoredReplyIds))
        if (typeof onExcludeReplyIds === 'function') {
          await Promise.resolve(onExcludeReplyIds(newlyExcluded)).catch(() => undefined)
        }
      }

      if (!attribution.sentPending && attribution.replies.length > 0) {
        latestBotMessage = attribution.replies[attribution.replies.length - 1]
        const currentText = String(latestBotMessage.text || '').trim()
        if (typeof onProgress === 'function' && currentText && currentText !== lastStreamedText) {
          lastStreamedText = currentText
          await Promise.resolve(onProgress({ text: currentText })).catch(() => undefined)
        }
      }

      const threadInfo = usingExistingTopic && effectiveRootId ? view.threads?.[effectiveRootId] : null
      const stillAnswering =
        attribution.sentPending ||
        (threadInfo
          ? Boolean(threadInfo.answering || threadInfo.running)
          : await this.isBotRunning(resolvedBotId))

      if (latestBotMessage && !stillAnswering) {
        idleStableChecks += 1
        if (idleStableChecks >= 1) {
          this.excludedRepliesBySentMsg.delete(sentMsgId)
          return {
            ok: true,
            botIdleConfirmed: true,
            botId: resolvedBotId,
            topicRootId: effectiveRootId,
            sentMessageId: sentMsgId,
            replyMessageId: String(latestBotMessage.id || ''),
            replyText: String(latestBotMessage.text || '').trim()
          }
        }
      } else if (!latestBotMessage && !stillAnswering) {
        if (attribution.interruptedByNextUser) {
          const err = new Error(
            `DSH_BOT_REPLY_UNATTRIBUTABLE: 无法安全归属 @${this.targetHandle} 回复（主时间线/话题并发冲突），已拦截以防串投`
          )
          err.code = 'DSH_BOT_REPLY_UNATTRIBUTABLE'
          throw err
        }
        if (requireExplicitReplyTo) {
          // P1-R6-10: Confirm bot & scope strictly idle -> terminate immediately as `unattributable_blocked`!
          const strictIdle = await this.probeMainTimelineIdle(
            resolvedBotId,
            { sentMsgId },
            { topicRootId: usingExistingTopic ? effectiveRootId : '' }
          )
          if (strictIdle.idle) {
            idleNoReplyChecks += 1
            if (sawUnattributableReply || attribution.unlinkedRepliesBlocked || idleNoReplyChecks >= 2) {
              const err = new Error(
                `DSH_BOT_REPLY_UNATTRIBUTABLE: @${this.targetHandle} 已转空闲但缺少显式 replyTo 归属回复，已立即终止隔离以放行后续会话`
              )
              err.code = 'DSH_BOT_REPLY_UNATTRIBUTABLE'
              throw err
            }
          } else {
            idleNoReplyChecks = 0
          }
        }
        idleStableChecks = 0
      } else {
        idleStableChecks = 0
        idleNoReplyChecks = 0
      }
    }

    if (latestBotMessage) {
      const idleCheck = await this.probeMainTimelineIdle(
        resolvedBotId,
        { sentMsgId },
        { topicRootId: usingExistingTopic ? effectiveRootId : '' }
      )
      this.excludedRepliesBySentMsg.delete(sentMsgId)
      return {
        ok: true,
        timedOut: true,
        botIdleConfirmed: Boolean(idleCheck.idle),
        botId: resolvedBotId,
        topicRootId: effectiveRootId,
        sentMessageId: sentMsgId,
        replyMessageId: String(latestBotMessage.id || ''),
        replyText: String(latestBotMessage.text || '').trim()
      }
    }
    const err = new Error(`DSH_BOT_REPLY_TIMEOUT: 等待 @${this.targetHandle} 回复超时`)
    err.code = 'DSH_BOT_REPLY_TIMEOUT'
    throw err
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
   * @param {{
   *   text: string,
   *   topicRootId?: string,
   *   botId?: string,
   *   timeoutMs?: number,
   *   onProgress?: (ev: { text: string }) => unknown,
   *   initialExcludedReplyIds?: Iterable<string>,
   *   onExcludeReplyIds?: (ids: string[]) => unknown
   * }} params
   */
  async sendAndWaitForReply({
    text,
    topicRootId = '',
    botId = '',
    timeoutMs,
    onProgress,
    initialExcludedReplyIds,
    onExcludeReplyIds
  }) {
    const resolvedBotId = botId || (await this.resolveTargetBotId())
    const usingExistingTopic = Boolean(topicRootId)
    const scopeKey = scopeKeyForTopic(topicRootId)
    const leaseKey = usingExistingTopic ? `${resolvedBotId}::${scopeKey}` : resolvedBotId

    const executeTurn = async () => {
      let baselineItems = []
      const existingLease = this.mainTimelineLeases.get(leaseKey)
      if (existingLease) {
        if (existingLease.state === 'active') {
          const err = new Error(
            `TIMELINE_LEASE_BUSY: @${this.targetHandle} (${scopeKey}) 尚在处理中，拒绝并发写入以防串答`
          )
          err.code = 'TIMELINE_LEASE_BUSY'
          throw err
        }
        const probe = await this.probeMainTimelineIdle(resolvedBotId, existingLease, {
          topicRootId: usingExistingTopic ? topicRootId : ''
        })
        if (!probe.idle) {
          const err = new Error(
            `TIMELINE_LEASE_BUSY: @${this.targetHandle} (${scopeKey}) 前序超时轮次尚未空闲，拒绝并发写入以防串答`
          )
          err.code = 'TIMELINE_LEASE_BUSY'
          throw err
        }
        this.mainTimelineLeases.delete(leaseKey)
      } else {
        const prePostIdle = await this.probeMainTimelineIdle(resolvedBotId, null, {
          topicRootId: usingExistingTopic ? topicRootId : ''
        })
        if (!prePostIdle.idle) {
          const err = new Error(
            `BOT_MAIN_TIMELINE_BUSY: @${this.targetHandle} (${scopeKey}) 当前忙碌或状态未知，暂缓写入以防串答`
          )
          err.code = 'BOT_MAIN_TIMELINE_BUSY'
          throw err
        }
      }
      const baseline = await this.snapshotTimelineBaseline(resolvedBotId, {
        topicRootId,
        usingExistingTopic
      })
      baselineItems = baseline.baselineItems
      this.mainTimelineLeases.set(leaseKey, {
        state: 'active',
        sentMsgId: '',
        sentThread: '',
        updatedAt: Date.now()
      })

      let sendRes
      try {
        sendRes = await this.apiPost('send', {
          to: resolvedBotId,
          text,
          ...(usingExistingTopic ? { replyTo: topicRootId } : {})
        })
      } catch (postErr) {
        const cur = this.mainTimelineLeases.get(leaseKey)
        if (cur && !cur.sentMsgId) {
          const msg = String(postErr?.message || '')
          if (/\(4\d\d\s/.test(msg)) {
            this.mainTimelineLeases.delete(leaseKey)
          } else {
            this.mainTimelineLeases.set(leaseKey, {
              ...cur,
              state: 'draining',
              updatedAt: Date.now()
            })
          }
        }
        throw postErr
      }

      const sentMsgId = String(sendRes.message?.id || '')
      if (!sentMsgId) {
        this.mainTimelineLeases.set(leaseKey, {
          state: 'draining',
          sentMsgId: '',
          sentThread: '',
          updatedAt: Date.now()
        })
        const err = new Error('DSH_BOT_SEND_MISSING_ID: /__dsh_bots/send 未返回消息 ID')
        err.code = 'DSH_BOT_SEND_MISSING_ID'
        throw err
      }
      const sentThread = String(sendRes.message?.thread || '')
      // P0-R6-01: Preserve pending=true symmetrically for BOTH main timeline AND shared topicRootId!
      const sentPendingOnPost = Boolean(sendRes.message?.pending === true)
      const effectiveRootId = topicRootId || sentMsgId

      this.mainTimelineLeases.set(leaseKey, {
        state: 'active',
        sentMsgId,
        sentThread,
        updatedAt: Date.now()
      })

      const sentIdxInBaseline = baselineItems.findIndex((it) => it.id === sentMsgId)
      const preExistingBotReplyIds =
        sentIdxInBaseline >= 0
          ? baselineItems.slice(0, sentIdxInBaseline).filter((it) => it.isBot).map((it) => it.id)
          : baselineItems.filter((it) => it.isBot).map((it) => it.id)

      const mergedInitialExcluded = [
        ...preExistingBotReplyIds,
        ...(initialExcludedReplyIds || [])
      ]
      if (mergedInitialExcluded.length > 0 && typeof onExcludeReplyIds === 'function') {
        await Promise.resolve(onExcludeReplyIds(mergedInitialExcluded)).catch(() => undefined)
      }

      try {
        const res = await this.waitForReply({
          botId: resolvedBotId,
          sentMsgId,
          sentThread,
          topicRootId: effectiveRootId,
          usingExistingTopic,
          requireExplicitReplyTo: sentPendingOnPost,
          initialExcludedReplyIds: mergedInitialExcluded,
          onExcludeReplyIds,
          timeoutMs,
          onProgress
        })
        if (res.timedOut && !res.botIdleConfirmed) {
          this.mainTimelineLeases.set(leaseKey, {
            state: 'draining',
            sentMsgId,
            sentThread,
            updatedAt: Date.now()
          })
        } else {
          this.mainTimelineLeases.delete(leaseKey)
        }
        return res
      } catch (pollErr) {
        const curLease = this.mainTimelineLeases.get(leaseKey)
        if (curLease && curLease.sentMsgId === sentMsgId) {
          this.mainTimelineLeases.set(leaseKey, {
            state: 'draining',
            sentMsgId,
            sentThread,
            updatedAt: Date.now()
          })
        }
        throw pollErr
      }
    }

    return await this.withMainTimelineLock(resolvedBotId, scopeKey, executeTurn)
  }
}

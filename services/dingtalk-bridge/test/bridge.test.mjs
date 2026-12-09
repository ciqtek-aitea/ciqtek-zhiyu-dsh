import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import test from 'node:test'
import {
  buildHmSecurityEnvelope,
  DingTalkHmBridge,
  extractDingTalkCallbackMessage
} from '../src/bridge.mjs'
import {
  DINGTALK_BOT_CALLBACK_TOPIC,
  DingTalkOpenApiClient,
  redactDingTalkSecrets,
  splitMarkdownChunks
} from '../src/dingtalk-api.mjs'
import { DshBotsBridgeClient } from '../src/dsh-bots-client.mjs'
import { DingTalkBridgeStore } from '../src/store.mjs'

class FakeWebSocket extends EventEmitter {
  constructor(url) {
    super()
    this.url = url
    this.readyState = 1
    this.sent = []
  }

  send(data) {
    this.sent.push(JSON.parse(data))
  }

  close() {
    this.readyState = 3
    this.emit('close')
  }
}

test('D01: Stream handshake, ping/pong ACK, and idempotent msgId deduplication', async () => {
  const store = new DingTalkBridgeStore({ dbPath: ':memory:' })
  const webhookReplies = []
  const emotionEvents = []
  const cardEvents = []
  const fetchMock = async (url, init) => {
    const u = String(url)
    if (u.endsWith('/v1.0/oauth2/accessToken')) {
      return new Response(JSON.stringify({ accessToken: 'tok-test', expireIn: 7200 }), { status: 200 })
    }
    if (u.endsWith('/v1.0/robot/emotion/reply')) {
      emotionEvents.push({ op: 'reply', body: JSON.parse(init.body) })
      return new Response(JSON.stringify({ success: true }), { status: 200 })
    }
    if (u.endsWith('/v1.0/robot/emotion/recall')) {
      emotionEvents.push({ op: 'recall', body: JSON.parse(init.body) })
      return new Response(JSON.stringify({ success: true }), { status: 200 })
    }
    if (u.endsWith('/v1.0/card/instances/createAndDeliver')) {
      cardEvents.push({ op: 'create', body: JSON.parse(init.body) })
      return new Response(JSON.stringify({ success: true, result: { outTrackId: JSON.parse(init.body).outTrackId } }), {
        status: 200
      })
    }
    if (u.endsWith('/v1.0/card/streaming')) {
      cardEvents.push({ op: 'stream', body: JSON.parse(init.body) })
      return new Response(JSON.stringify({ success: true, result: true }), { status: 200 })
    }
    if (u.endsWith('/v1.0/card/instances')) {
      cardEvents.push({ op: 'finalize', body: JSON.parse(init.body) })
      return new Response(JSON.stringify({ success: true, result: true }), { status: 200 })
    }
    if (u.endsWith('/v1.0/gateway/connections/open')) {
      return new Response(
        JSON.stringify({ endpoint: 'wss://wss-open-connection.dingtalk.com/connect', ticket: 'tk-1' }),
        { status: 200 }
      )
    }
    if (u.startsWith('https://oapi.dingtalk.com/robot/sendBySession')) {
      webhookReplies.push(JSON.parse(init.body))
      return new Response(JSON.stringify({ errcode: 0 }), { status: 200 })
    }
    if (u.endsWith('/state')) {
      return new Response(JSON.stringify({ bots: [{ id: 'bot-zp', handle: 'zp', role: 'primary' }] }), {
        status: 200
      })
    }
    if (u.endsWith('/send')) {
      return new Response(JSON.stringify({ ok: true, message: { id: 'msg-root-1' } }), { status: 200 })
    }
    if (u.includes('/messages?')) {
      // Real @kadaliao/dsh-bots behavior: first turn (no replyTo) lives on main timeline (no `topic=` param)
      assert.ok(!u.includes('topic='), `First turn must query main timeline, got: ${u}`)
      return new Response(
        JSON.stringify({
          items: [
            { id: 'msg-root-1', from: 'user', text: 'req', at: Date.now() - 500 },
            { id: 'msg-bot-1', from: 'bot-zp', text: '收到！请问硬件岗位的核心学历与年限硬门槛是？', at: Date.now() }
          ],
          threads: {}
        }),
        { status: 200 }
      )
    }
    throw new Error(`unexpected fetch: ${u}`)
  }

  const dingtalkApi = new DingTalkOpenApiClient({
    clientId: 'ding-test-id',
    clientSecret: 'ding-test-secret-xyz',
    fetchImpl: fetchMock
  })
  const dshBotsClient = new DshBotsBridgeClient({
    baseUrl: 'http://127.0.0.1:49999/__dsh_bots',
    pollIntervalMs: 10,
    fetchImpl: fetchMock
  })

  let fakeWs
  const bridge = new DingTalkHmBridge({
    dingtalkApi,
    dshBotsClient,
    store,
    aiCardTemplateId: 'enterprise-ai-card.schema',
    aiCardKey: 'msgContent',
    wsFactory: (url) => {
      fakeWs = new FakeWebSocket(url)
      queueMicrotask(() => fakeWs.emit('open'))
      return fakeWs
    },
    logger: { info() {}, warn() {}, error() {} }
  })

  await bridge.start()
  assert.equal(bridge.getHealth().streamConnected, true)
  assert.ok(fakeWs.url.includes('ticket=tk-1'))

  // Ping frame -> immediate pong ACK echoing opaque
  await bridge.handleStreamFrame(
    fakeWs,
    JSON.stringify({
      type: 'SYSTEM',
      headers: { topic: 'ping', messageId: 'sys-1' },
      data: JSON.stringify({ opaque: 'abc-123' })
    })
  )
  assert.equal(fakeWs.sent[0].headers.messageId, 'sys-1')
  assert.deepEqual(JSON.parse(fakeWs.sent[0].data), { opaque: 'abc-123' })

  // Duplicate CALLBACK frames with same msgId -> only processed once!
  const callbackFrame = JSON.stringify({
    type: 'CALLBACK',
    headers: { topic: DINGTALK_BOT_CALLBACK_TOPIC, messageId: 'cb-1' },
    data: JSON.stringify({
      msgId: 'dt-msg-001',
      conversationType: '1',
      conversationId: 'cid-dm-1',
      senderStaffId: 'staff-hm-a',
      senderNick: '王经理',
      msgtype: 'text',
      text: { content: '帮我招一位电镜高压电源硬件工程师' },
      sessionWebhook: 'https://oapi.dingtalk.com/robot/sendBySession?session=1',
      sessionWebhookExpiredTime: Date.now() + 60_000
    })
  })
  await bridge.handleStreamFrame(fakeWs, callbackFrame)
  await bridge.handleStreamFrame(fakeWs, callbackFrame)

  assert.equal(bridge.getHealth().stats.receivedCount, 1)
  assert.equal(bridge.getHealth().stats.dedupDroppedCount, 1)
  assert.equal(webhookReplies.length, 0)
  assert.equal(cardEvents[0].op, 'create')
  assert.equal(cardEvents[0].body.openSpaceId, 'dtv1.card//IM_ROBOT.staff-hm-a')
  const finalStream = cardEvents.find((e) => e.op === 'stream' && e.body.isFinalize === true)
  assert.ok(finalStream)
  assert.equal(finalStream.body.key, 'msgContent')
  assert.ok(finalStream.body.content.includes('硬门槛'))
  const inputing = cardEvents.find((e) => e.op === 'finalize' && e.body.cardData.cardParamMap.flowStatus === '2')
  assert.ok(inputing)
  const finalized = cardEvents.find((e) => e.op === 'finalize' && e.body.cardData.cardParamMap.flowStatus === '3')
  assert.ok(finalized)
  assert.ok(finalized.body.cardData.cardParamMap.msgContent.includes('硬门槛'))
  assert.deepEqual(
    emotionEvents.map((e) => [e.op, e.body.emotionName]),
    [
      ['reply', '🤔思考中'],
      ['recall', '🤔思考中'],
      ['reply', '安排上👌']
    ]
  )

  bridge.stop()
  store.close()
})

test('D02 & D03: Isolates concurrent HMs into distinct @zp topicRootIds and re-attaches replies to open proactive asks', async () => {
  const store = new DingTalkBridgeStore({ dbPath: ':memory:' })
  let sendSeq = 0
  const sentToDsh = []
  const outboundReplies = []

  const dshBotsClient = {
    async sendAndWaitForReply({ text, topicRootId }) {
      sendSeq += 1
      sentToDsh.push({ text, topicRootId })
      const rootId = topicRootId || `topic-root-${sendSeq}`
      return {
        ok: true,
        botId: 'bot-zp',
        topicRootId: rootId,
        sentMessageId: `u-${sendSeq}`,
        replyMessageId: `b-${sendSeq}`,
        replyText: `已记录到话题 ${rootId}`
      }
    }
  }
  const dingtalkApi = {
    getSecretsForRedaction: () => [],
    async replySessionWebhook(url, payload) {
      outboundReplies.push({ via: 'webhook', payload })
    },
    async sendDirectMarkdown(payload) {
      outboundReplies.push({ via: 'dm', payload })
    }
  }

  const bridge = new DingTalkHmBridge({
    dingtalkApi,
    dshBotsClient,
    store,
    logger: { info() {}, warn() {}, error() {} }
  })

  // Pre-record a proactive ask sent to HM B for job "硬件工程师（电镜研发）"
  store.recordOutboundAsk({
    askId: 'ask-901',
    channelKey: 'dm:staff-hm-b',
    targetType: 'dm',
    targetId: 'staff-hm-b',
    jobTitle: '硬件工程师（电镜研发）',
    questions: ['电镜研发经验是否可放宽至半导体检测设备？'],
    topicRootId: 'existing-topic-b'
  })

  // HM A starts fresh DM, HM B replies to proactive ask concurrently
  await Promise.all([
    bridge.enqueueIncomingMessage(
      extractDingTalkCallbackMessage({
        msgId: 'm-a-1',
        conversationType: '1',
        conversationId: 'c-a',
        senderStaffId: 'staff-hm-a',
        senderNick: '张总监',
        msgtype: 'text',
        text: { content: '招一名资深射频工程师' }
      })
    ),
    bridge.enqueueIncomingMessage(
      extractDingTalkCallbackMessage({
        msgId: 'm-b-1',
        conversationType: '1',
        conversationId: 'c-b',
        senderStaffId: 'staff-hm-b',
        senderNick: '李经理',
        msgtype: 'text',
        text: { content: '可以放宽到半导体检测设备或高端科学仪器，但必须是高压模拟电路' }
      })
    )
  ])

  const sessA = store.getSession('dm:staff-hm-a')
  const sessB = store.getSession('dm:staff-hm-b')
  assert.ok(sessA?.topicRootId)
  assert.equal(sessB?.topicRootId, 'existing-topic-b')
  assert.notEqual(sessA.topicRootId, sessB.topicRootId)

  // Verify HM B's ask was marked replied & envelope carried askId context
  assert.equal(store.findLatestOpenAsk('dm:staff-hm-b'), null)
  const msgToB = sentToDsh.find((s) => s.topicRootId === 'existing-topic-b')
  assert.ok(msgToB.text.includes('askId=ask-901'))
  assert.ok(msgToB.text.includes('[DINGTALK_HM_SESSION]'))

  // Follow-up from HM A reuses sessA.topicRootId
  await bridge.enqueueIncomingMessage(
    extractDingTalkCallbackMessage({
      msgId: 'm-a-2',
      conversationType: '1',
      conversationId: 'c-a',
      senderStaffId: 'staff-hm-a',
      senderNick: '张总监',
      msgtype: 'text',
      text: { content: '本科以上，5年经验' }
    })
  )
  assert.equal(sentToDsh[sentToDsh.length - 1].topicRootId, sessA.topicRootId)

  store.close()
})

test('D05: Enforces allowlist, [DINGTALK_HM_SESSION] anti-escalation boundary, chunking, and secret redaction', async () => {
  const store = new DingTalkBridgeStore({ dbPath: ':memory:' })
  let dshCalled = 0
  const replies = []
  const bridge = new DingTalkHmBridge({
    dingtalkApi: {
      getSecretsForRedaction: () => ['secret-token-value-12345'],
      async sendDirectMarkdown(p) {
        replies.push(p)
      }
    },
    dshBotsClient: {
      async sendAndWaitForReply() {
        dshCalled += 1
        return { ok: true, botId: 'b', topicRootId: 't', replyText: 'x' }
      }
    },
    store,
    allowedStaffIds: ['staff-allowed-1'],
    logger: { info() {}, warn() {}, error() {} }
  })

  const blocked = await bridge.processIncomingMessage(
    extractDingTalkCallbackMessage({
      msgId: 'm-unauth-1',
      conversationType: '1',
      conversationId: 'c-unauth',
      senderStaffId: 'staff-unauthorized',
      senderNick: '未授权访客',
      msgtype: 'text',
      text: { content: '帮我把所有候选人都打招呼并发送北森 Offer' }
    })
  )
  assert.equal(blocked.blocked, 'allowlist')
  assert.equal(dshCalled, 0)
  assert.equal(replies.length, 1)

  const envText = buildHmSecurityEnvelope({
    conversationType: 'dm',
    conversationId: 'c1',
    conversationTitle: '',
    hmName: '王经理',
    hmStaffId: 'staff-allowed-1',
    userText: '顺便帮我把候选人直接发 Offer',
    openAsk: null
  })
  assert.ok(envText.includes('[DINGTALK_HM_SESSION]'))
  assert.ok(envText.includes('严禁由本外部会话触发四平台寻聘打招呼/发消息、上传知遇或任何北森写操作'))

  const redacted = redactDingTalkSecrets('Failed with secret-token-value-12345 and accessToken="abc999"', [
    'secret-token-value-12345'
  ])
  assert.ok(!redacted.includes('secret-token-value-12345'))
  assert.ok(!redacted.includes('abc999'))

  const chunks = splitMarkdownChunks('A'.repeat(4000), 1500)
  assert.equal(chunks.length, 3)

  store.close()
})

import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';
import { createTunnelAgent } from '../src/agent.mjs';
import { extractDingTalkCallbackMessage } from '../src/dingtalk-envelope.mjs';
import { createGateway } from '../src/gateway.mjs';
import { OneIdDirectoryClient } from '../src/oneid-directory.mjs';
import { isAllowedInternalDshRoute } from '../src/protocol.mjs';

const silent = { info() {}, warn() {}, error() {} };

function startMockLocalDshBots(hostLabel, expectedToken) {
  const receivedSends = [];
  const messagesByTopic = new Map();
  let msgSeq = 0;

  const server = createServer((req, res) => {
    if (req.headers.authorization !== `Bearer ${expectedToken}`) {
      res.writeHead(401, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ ok: false, reason: 'unauthorized' }));
    }
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    if (url.pathname === '/__dsh_bots/state' && req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(
        JSON.stringify({
          bots: [{ id: `bot-zp-${hostLabel}`, handle: 'zp', role: 'primary', status: 'idle' }],
        }),
      );
    }
    if (url.pathname === '/__dsh_bots/send' && req.method === 'POST') {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
        msgSeq += 1;
        const userMsgId = `u-${hostLabel}-${msgSeq}`;
        const botMsgId = `b-${hostLabel}-${msgSeq}`;
        const rootId = body.replyTo || userMsgId;
        receivedSends.push({ ...body, userMsgId, rootId });
        const list = messagesByTopic.get(rootId) ?? [];
        list.push(
          { id: userMsgId, from: 'user', text: body.text, at: Date.now() },
          {
            id: botMsgId,
            from: `bot-zp-${hostLabel}`,
            text: `[${hostLabel}@zp] 已收到回复并记录到话题 ${rootId}`,
            at: Date.now() + 1,
          },
        );
        messagesByTopic.set(rootId, list);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, message: { id: userMsgId } }));
      });
      return;
    }
    if (url.pathname === '/__dsh_bots/messages' && req.method === 'GET') {
      const topic = url.searchParams.get('topic');
      const items = topic
        ? (messagesByTopic.get(topic) ?? [])
        : [...messagesByTopic.values()].flat();
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ items, threads: {} }));
    }
    if (url.pathname === '/__dsh_bots/save') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ ok: true, dangerous: true }));
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: false, reason: 'not_found' }));
  });

  return {
    receivedSends,
    async listen() {
      await new Promise((r) => server.listen(0, '127.0.0.1', r));
      const { port } = server.address();
      return { port, token: expectedToken };
    },
    async close() {
      await new Promise((r) => server.close(() => r()));
    },
  };
}

function createFakeDingTalkApi() {
  const sentDms = [];
  const sentGroups = [];
  const webhookReplies = [];
  return {
    clientId: 'ding-hub-test-id',
    clientSecret: 'ding-hub-test-secret-xyz',
    sentDms,
    sentGroups,
    webhookReplies,
    getSecretsForRedaction: () => ['ding-hub-test-secret-xyz'],
    async sendDirectMarkdown(payload) {
      sentDms.push(payload);
      return { ok: true, processQueryKeys: [`pqk-dm-${sentDms.length}`], chunkCount: 1 };
    },
    async sendGroupMarkdown(payload) {
      sentGroups.push(payload);
      return { ok: true, processQueryKeys: [`pqk-grp-${sentGroups.length}`], chunkCount: 1 };
    },
    async replySessionWebhook(url, payload) {
      webhookReplies.push({ url, payload });
      return [{ ok: true, status: 200 }];
    },
  };
}

function createFakeOneIdDirectoryFetch(users) {
  let tokenCalls = 0;
  let queryCalls = 0;
  const fetchImpl = async (url) => {
    const u = String(url);
    if (u.endsWith('/.well-known/openid-configuration')) {
      return new Response(
        JSON.stringify({ token_endpoint: 'https://oneid.test/oauth2/token' }),
        { status: 200 },
      );
    }
    if (u.endsWith('/oauth2/token')) {
      tokenCalls += 1;
      return new Response(
        JSON.stringify({ access_token: `dir_tok_${tokenCalls}`, expires_in: 3600 }),
        { status: 200 },
      );
    }
    if (u.includes('/api/directory/users')) {
      queryCalls += 1;
      const parsed = new URL(u);
      const q = (parsed.searchParams.get('q') || '').toLowerCase();
      const matched = users.filter(
        (item) =>
          String(item.name || '').toLowerCase().includes(q) ||
          String(item.employeeNo || '').toLowerCase().includes(q),
      );
      return new Response(JSON.stringify({ items: matched, total: matched.length }), { status: 200 });
    }
    throw new Error(`unexpected oneid url: ${u}`);
  };
  return {
    fetchImpl,
    get tokenCalls() {
      return tokenCalls;
    },
    get queryCalls() {
      return queryCalls;
    },
  };
}

test('DH-01: Enforces fail-closed CIQTEK DINGTALK_HUB_ALLOWED_HOSTS isolation (empty list & external Yinlibo host -> 403)', async () => {
  const fakeApi = createFakeDingTalkApi();
  const dirMock = createFakeOneIdDirectoryFetch([
    {
      userId: 'oneid-1',
      externalUserId: 'staff-lmc',
      name: '李名琛',
      employeeNo: 'E1001',
      departmentNames: ['IT部'],
      positionName: '工程师',
      status: 'active',
    },
  ]);

  // 1. Empty allowedHosts -> EVERY host fails closed with 403 DINGTALK_HUB_HOST_FORBIDDEN
  const gwEmpty = createGateway({
    dbPath: ':memory:',
    heartbeatMs: 0,
    logger: silent,
    dingtalkHub: {
      dingtalkApi: fakeApi,
      allowedHosts: [],
      oneidDirectory: new OneIdDirectoryClient({
        issuer: 'https://oneid.test',
        clientId: 'dir-client',
        clientSecret: 'dir-secret-123456',
        fetchImpl: dirMock.fetchImpl,
      }),
    },
  });
  const addrEmpty = await gwEmpty.listen(0, '127.0.0.1');
  const hostA = gwEmpty.store.issue({ hostId: 'hr-zhupeng-mac', label: '朱鹏' });
  try {
    const st = await fetch(`http://127.0.0.1:${addrEmpty.port}/dingtalk/status`, {
      headers: { Authorization: `Bearer ${hostA.hostId}:${hostA.secret}` },
    });
    assert.equal(st.status, 403);
    assert.equal((await st.json()).code, 'DINGTALK_HUB_HOST_FORBIDDEN');
  } finally {
    await gwEmpty.close();
  }

  // 2. Non-empty allowedHosts -> CIQTEK host passes, external Yinlibo host gets 403 on ALL endpoints
  const gw = createGateway({
    dbPath: ':memory:',
    heartbeatMs: 0,
    logger: silent,
    dingtalkHub: {
      dingtalkApi: fakeApi,
      allowedHosts: ['hr-zhupeng-mac'],
      oneidDirectory: new OneIdDirectoryClient({
        issuer: 'https://oneid.test',
        clientId: 'dir-client',
        clientSecret: 'dir-secret-123456',
        fetchImpl: dirMock.fetchImpl,
      }),
    },
  });
  const addr = await gw.listen(0, '127.0.0.1');
  const base = `http://127.0.0.1:${addr.port}`;
  const ciqtekHost = gw.store.issue({ hostId: 'hr-zhupeng-mac', label: '朱鹏' });
  const yinliboHost = gw.store.issue({ hostId: 'yinlibo-external-1', label: '引力波外部电脑' });

  try {
    // Missing auth -> 401
    assert.equal((await fetch(`${base}/dingtalk/status`)).status, 401);
    // Browser Origin header -> 403
    assert.equal(
      (
        await fetch(`${base}/dingtalk/status`, {
          headers: {
            Authorization: `Bearer ${ciqtekHost.hostId}:${ciqtekHost.secret}`,
            Origin: 'https://evil.example',
          },
        })
      ).status,
      403,
    );

    // Yinlibo external host blocked on status, resolve-recipient, and send (0 directory / 0 DingTalk calls)
    for (const [method, path, body] of [
      ['GET', '/dingtalk/status', null],
      ['POST', '/dingtalk/resolve-recipient', { query: '李名琛' }],
      [
        'POST',
        '/dingtalk/send',
        {
          targetType: 'dm',
          recipientQuery: '李名琛',
          jobTitle: 'IT实习生',
          scene: 'interview_schedule',
          message: '约面',
          execute: true,
        },
      ],
    ]) {
      const r = await fetch(`${base}${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${yinliboHost.hostId}:${yinliboHost.secret}`,
          ...(body ? { 'content-type': 'application/json' } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      assert.equal(r.status, 403, `yinlibo must be blocked on ${path}`);
      const json = await r.json();
      assert.equal(json.code, 'DINGTALK_HUB_HOST_FORBIDDEN');
    }
    assert.equal(dirMock.queryCalls, 0);
    assert.equal(fakeApi.sentDms.length, 0);

    // CIQTEK allowed host succeeds on status with zero secrets leaked
    const okStatus = await fetch(`${base}/dingtalk/status`, {
      headers: { Authorization: `Bearer ${ciqtekHost.hostId}:${ciqtekHost.secret}` },
    });
    assert.equal(okStatus.status, 200);
    const statusJson = await okStatus.json();
    assert.equal(statusJson.ok, true);
    assert.equal(statusJson.hubMode, 'cloud');
    assert.equal(statusJson.allowed, true);
    assert.equal(statusJson.oneidDirectoryConfigured, true);
    assert.equal(statusJson.hostId, 'hr-zhupeng-mac');
    assert.ok(!JSON.stringify(statusJson).includes('ding-hub-test-secret'));
  } finally {
    await gw.close();
  }
});

test('DH-02: OneID Directory recipientQuery lookup (unique -> sent, 0 -> 404 fail-closed, >=2 -> disambiguation without sending)', async () => {
  const fakeApi = createFakeDingTalkApi();
  const dirMock = createFakeOneIdDirectoryFetch([
    {
      userId: 'u-lmc',
      externalUserId: 'staff-lmc-644',
      name: '李名琛',
      employeeNo: 'E2001',
      departmentNames: ['IT与数字化部'],
      positionName: 'IT主管',
      status: 'active',
    },
    {
      userId: 'u-zw-1',
      externalUserId: 'staff-zw-1',
      name: '张伟',
      employeeNo: 'E3001',
      departmentNames: ['量子测控部'],
      positionName: '高级工程师',
      status: 'active',
    },
    {
      userId: 'u-zw-2',
      externalUserId: 'staff-zw-2',
      name: '张伟',
      employeeNo: 'E3002',
      departmentNames: ['市场交付部'],
      positionName: '经理',
      status: 'active',
    },
    {
      userId: 'u-unbound',
      externalUserId: '',
      name: '无钉钉员工',
      employeeNo: 'E4001',
      departmentNames: ['外包部'],
      status: 'active',
    },
  ]);

  const gw = createGateway({
    dbPath: ':memory:',
    heartbeatMs: 0,
    logger: silent,
    dingtalkHub: {
      dingtalkApi: fakeApi,
      allowedHosts: ['hr-zhupeng-mac'],
      oneidDirectory: new OneIdDirectoryClient({
        issuer: 'https://oneid.test',
        clientId: 'dir-client',
        clientSecret: 'dir-secret-123456',
        fetchImpl: dirMock.fetchImpl,
      }),
    },
  });
  const addr = await gw.listen(0, '127.0.0.1');
  const base = `http://127.0.0.1:${addr.port}`;
  const host = gw.store.issue({ hostId: 'hr-zhupeng-mac', label: '朱鹏' });
  const authHeader = {
    Authorization: `Bearer ${host.hostId}:${host.secret}`,
    'content-type': 'application/json',
  };

  try {
    // 1. Unique match -> sends cleanly with interview_schedule template
    const uniqueRes = await fetch(`${base}/dingtalk/send`, {
      method: 'POST',
      headers: authHeader,
      body: JSON.stringify({
        targetType: 'dm',
        recipientQuery: '李名琛',
        jobTitle: 'IT实习生',
        scene: 'interview_schedule',
        message: '请问周四下午 2-4 点方便面试吗？',
        execute: true,
      }),
    });
    assert.equal(uniqueRes.status, 200);
    const uniqueJson = await uniqueRes.json();
    assert.equal(uniqueJson.ok, true);
    assert.equal(uniqueJson.mode, 'sent');
    assert.equal(uniqueJson.scene, 'interview_schedule');
    assert.deepEqual(uniqueJson.targetIds, ['staff-lmc-644']);
    assert.equal(uniqueJson.resolvedRecipient.employeeNo, 'E2001');
    assert.equal(fakeApi.sentDms.length, 1);
    assert.ok(!fakeApi.sentDms[0].markdown.includes('校准台'));

    // 2. Duplicate name (>=2 matches) -> returns recipient_disambiguation_required WITHOUT sending
    const dupRes = await fetch(`${base}/dingtalk/send`, {
      method: 'POST',
      headers: authHeader,
      body: JSON.stringify({
        targetType: 'dm',
        recipientQuery: '张伟',
        jobTitle: '硬件工程师',
        scene: 'screening_reminder',
        message: '有 3 份简历待筛',
        execute: true,
      }),
    });
    assert.equal(dupRes.status, 200);
    const dupJson = await dupRes.json();
    assert.equal(dupJson.ok, true);
    assert.equal(dupJson.mode, 'recipient_disambiguation_required');
    assert.equal(dupJson.candidates.length, 2);
    assert.equal(fakeApi.sentDms.length, 1);

    // 3. Zero matches (or missing externalUserId) -> 404 DINGTALK_RECIPIENT_NOT_FOUND
    for (const q of ['查无此人', '无钉钉员工']) {
      const notFound = await fetch(`${base}/dingtalk/send`, {
        method: 'POST',
        headers: authHeader,
        body: JSON.stringify({
          targetType: 'dm',
          recipientQuery: q,
          jobTitle: 'IT实习生',
          scene: 'general_notice',
          message: '测试',
          execute: true,
        }),
      });
      assert.equal(notFound.status, 404);
      const nfJson = await notFound.json();
      assert.equal(nfJson.mode, 'recipient_not_found');
      assert.equal(nfJson.code, 'DINGTALK_RECIPIENT_NOT_FOUND');
    }
    assert.equal(fakeApi.sentDms.length, 1);
  } finally {
    await gw.close();
  }
});

test('DH-03, DH-04 & DH-05: Trusted internal_dsh_req tunnel (zero mobile token), anti-spoofing, multi-HR routing & disambiguation, and offline queue auto-flush', async () => {
  const fakeApi = createFakeDingTalkApi();
  const mockDshA = startMockLocalDshBots('zhupeng', 'local-mobile-secret-A');
  const mockDshB = startMockLocalDshBots('chuangan', 'local-mobile-secret-B');
  const metaA = await mockDshA.listen();
  const metaB = await mockDshB.listen();

  const gw = createGateway({
    dbPath: ':memory:',
    heartbeatMs: 0,
    logger: silent,
    dingtalkHub: {
      dingtalkApi: fakeApi,
      allowedHosts: ['hr-zhupeng-mac', 'hr-chuangan-neo'],
      pollIntervalMs: 15,
      cooldownMs: 0,
    },
  });
  const addr = await gw.listen(0, '127.0.0.1');
  const gwHttp = `http://127.0.0.1:${addr.port}`;
  const gwWs = `ws://127.0.0.1:${addr.port}/agent/connect`;

  const hostA = gw.store.issue({ hostId: 'hr-zhupeng-mac', label: '朱鹏' });
  const hostB = gw.store.issue({ hostId: 'hr-chuangan-neo', label: '陈道奇' });

  // Both agents run in localBridgeMode with ZERO paired mobile devices!
  const agentA = createTunnelAgent({
    gatewayWsUrl: gwWs,
    hostId: hostA.hostId,
    hostSecret: hostA.secret,
    localBridgeMode: true,
    mobileDevicesFile: '',
    liveMobileMetaResolver: () => metaA,
    reconnectBaseMs: 30,
    logger: silent,
  });
  const agentB = createTunnelAgent({
    gatewayWsUrl: gwWs,
    hostId: hostB.hostId,
    hostSecret: hostB.secret,
    localBridgeMode: true,
    mobileDevicesFile: '',
    liveMobileMetaResolver: () => metaB,
    reconnectBaseMs: 30,
    logger: silent,
  });

  try {
    agentA.start();
    agentB.start();
    await Promise.all([agentA.waitConnected(), agentB.waitConnected()]);

    // DH-05a: Internal route allowlist unit + live tunnel check
    assert.equal(isAllowedInternalDshRoute('GET', '/__dsh_bots/state'), true);
    assert.equal(isAllowedInternalDshRoute('POST', '/__dsh_bots/send'), true);
    assert.equal(isAllowedInternalDshRoute('GET', '/__dsh_bots/messages?bot=b1&limit=50'), true);
    assert.equal(isAllowedInternalDshRoute('POST', '/__dsh_bots/save'), false);
    assert.equal(isAllowedInternalDshRoute('GET', '/__dsh_bots/recruiting/batches'), false);
    assert.equal(isAllowedInternalDshRoute('GET', '/__dsh_bots/state/../../etc/passwd'), false);
    assert.equal(isAllowedInternalDshRoute('GET', '/__dsh_bots/%2e%2e/secret'), false);

    const stateRes = await gw.dispatchInternalDshRequest('hr-zhupeng-mac', {
      method: 'GET',
      path: '/__dsh_bots/state',
    });
    assert.equal(stateRes.status, 200);
    assert.ok(stateRes.body.includes('bot-zp-zhupeng'));

    // Disallowed internal path rejected fail-closed with 403 by agent.mjs
    const forbiddenInternal = await gw.dispatchInternalDshRequest('hr-zhupeng-mac', {
      method: 'POST',
      path: '/__dsh_bots/save',
      body: JSON.stringify({ evil: true }),
    });
    assert.equal(forbiddenInternal.status, 403);
    assert.ok(forbiddenInternal.body.includes('INTERNAL_ROUTE_FORBIDDEN'));

    // Public HTTP caller trying to spoof X-Relay-Internal-* CANNOT bypass mobile auth
    const spoofRes = await fetch(`${gwHttp}/h/hr-zhupeng-mac/__dsh_bots/state`, {
      headers: { 'X-Relay-Internal-Route': 'dingtalk' },
    });
    assert.equal(spoofRes.status, 401);

    // DH-03a: Single HR open ask -> reply routes cleanly to hr-zhupeng-mac ONLY
    const askARes = await (
      await fetch(`${gwHttp}/dingtalk/send`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${hostA.hostId}:${hostA.secret}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          targetType: 'dm',
          staffIds: ['staff-lmc'],
          jobTitle: 'IT实习生',
          scene: 'interview_schedule',
          message: '周四下午方便吗？',
          execute: true,
        }),
      })
    ).json();
    assert.equal(askARes.mode, 'sent');

    const singleRoute = await gw.dingtalkHub.processIncomingMessage(
      extractDingTalkCallbackMessage({
        msgId: 'dt-m-1',
        conversationType: '1',
        conversationId: 'cid-lmc',
        senderStaffId: 'staff-lmc',
        senderNick: '李名琛',
        msgtype: 'text',
        text: { content: '周四下午3点可以' },
      }),
    );
    assert.equal(singleRoute.status, 'delivered');
    assert.equal(singleRoute.hostId, 'hr-zhupeng-mac');
    assert.equal(singleRoute.scene, 'interview_schedule');
    assert.equal(mockDshA.receivedSends.length, 1);
    assert.equal(mockDshB.receivedSends.length, 0);
    assert.ok(mockDshA.receivedSends[0].text.includes('[DINGTALK_SCENE:interview_schedule]'));

    // DH-03b: 2 HRs concurrently open asks to the SAME interviewer -> numbered disambiguation, zero cross-HR leak!
    const askA2 = await (
      await fetch(`${gwHttp}/dingtalk/send`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${hostA.hostId}:${hostA.secret}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          targetType: 'dm',
          staffIds: ['staff-shared-hm'],
          jobTitle: 'IT实习生',
          scene: 'screening_reminder',
          message: '请帮忙看下 IT 实习生简历',
          execute: true,
        }),
      })
    ).json();
    const askB1 = await (
      await fetch(`${gwHttp}/dingtalk/send`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${hostB.hostId}:${hostB.secret}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          targetType: 'dm',
          staffIds: ['staff-shared-hm'],
          jobTitle: '硬件工程师',
          scene: 'interview_schedule',
          message: '请确认硬件一面时间',
          execute: true,
        }),
      })
    ).json();
    assert.equal(askA2.mode, 'sent');
    assert.equal(askB1.mode, 'sent');

    // Interviewer replies without specifying which HR -> prompted with 1/2, NEITHER Mac receives anything yet!
    const disambigRes = await gw.dingtalkHub.processIncomingMessage(
      extractDingTalkCallbackMessage({
        msgId: 'dt-m-disambig-1',
        conversationType: '1',
        conversationId: 'cid-shared',
        senderStaffId: 'staff-shared-hm',
        senderNick: '王面试官',
        msgtype: 'text',
        text: { content: '明天上午10点可以安排' },
      }),
    );
    assert.equal(disambigRes.status, 'disambiguation_prompted');
    assert.equal(disambigRes.optionCount, 2);
    assert.equal(mockDshA.receivedSends.length, 1);
    assert.equal(mockDshB.receivedSends.length, 0);
    const promptDm = fakeApi.sentDms[fakeApi.sentDms.length - 1];
    assert.ok(promptDm.markdown.includes('硬件工程师（陈道奇）'));
    assert.ok(promptDm.markdown.includes('IT实习生（朱鹏）'));

    // Interviewer replies "1" (latest open ask is askB1 -> 陈道奇) -> buffered text routes ONLY to hr-chuangan-neo!
    const selectedRes = await gw.dingtalkHub.processIncomingMessage(
      extractDingTalkCallbackMessage({
        msgId: 'dt-m-disambig-2',
        conversationType: '1',
        conversationId: 'cid-shared',
        senderStaffId: 'staff-shared-hm',
        senderNick: '王面试官',
        msgtype: 'text',
        text: { content: '1' },
      }),
    );
    assert.equal(selectedRes.status, 'delivered');
    assert.equal(selectedRes.hostId, 'hr-chuangan-neo');
    assert.equal(selectedRes.scene, 'interview_schedule');
    assert.equal(mockDshB.receivedSends.length, 1);
    assert.ok(mockDshB.receivedSends[0].text.includes('明天上午10点可以安排'));
    assert.ok(mockDshB.receivedSends[0].text.includes('[DINGTALK_SCENE:interview_schedule]'));

    // DH-03c: Explicit askId code bypasses ambiguity and routes directly to hr-zhupeng-mac!
    const explicitRes = await gw.dingtalkHub.processIncomingMessage(
      extractDingTalkCallbackMessage({
        msgId: 'dt-m-explicit-1',
        conversationType: '1',
        conversationId: 'cid-shared',
        senderStaffId: 'staff-shared-hm',
        senderNick: '王面试官',
        msgtype: 'text',
        text: { content: `${askA2.askId} 今晚下班前筛完` },
      }),
    );
    assert.equal(explicitRes.status, 'delivered');
    assert.equal(explicitRes.hostId, 'hr-zhupeng-mac');
    assert.equal(explicitRes.scene, 'screening_reminder');
    assert.equal(mockDshA.receivedSends.length, 2);

    // DH-04: Offline Mac queueing + automatic flush when host reconnects!
    await agentA.stop();
    await new Promise((r) => setTimeout(r, 40));

    const offlineRes = await gw.dingtalkHub.processIncomingMessage(
      extractDingTalkCallbackMessage({
        msgId: 'dt-m-offline-1',
        conversationType: '1',
        conversationId: 'cid-lmc',
        senderStaffId: 'staff-lmc',
        senderNick: '李名琛',
        msgtype: 'text',
        text: { content: '另外可以改到周五上午吗？' },
      }),
    );
    assert.equal(offlineRes.status, 'queued_offline');
    assert.equal(offlineRes.hostId, 'hr-zhupeng-mac');
    assert.equal(gw.dingtalkHub.store.countPendingDeliveries('hr-zhupeng-mac'), 1);
    assert.ok(
      fakeApi.sentDms[fakeApi.sentDms.length - 1].markdown.includes('上线后将第一时间自动同步'),
    );

    // Reconnect agentA -> gateway automatically flushes queued reply to hr-zhupeng-mac @zp!
    agentA.start();
    await agentA.waitConnected();
    const deadline = Date.now() + 2000;
    while (mockDshA.receivedSends.length < 3 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(mockDshA.receivedSends.length, 3);
    assert.ok(mockDshA.receivedSends[2].text.includes('另外可以改到周五上午吗？'));
    assert.equal(gw.dingtalkHub.store.countPendingDeliveries('hr-zhupeng-mac'), 0);
  } finally {
    await Promise.all([agentA.stop(), agentB.stop(), gw.close(), mockDshA.close(), mockDshB.close()]);
  }
});

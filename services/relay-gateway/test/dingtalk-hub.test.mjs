import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { WebSocket } from 'ws';
import { createTunnelAgent } from '../src/agent.mjs';
import { DINGTALK_BOT_CALLBACK_TOPIC } from '../src/dingtalk-api.mjs';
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

    // 3. Zero matches -> 404 DINGTALK_RECIPIENT_NOT_FOUND; exact match with empty externalUserId -> 422 DINGTALK_RECIPIENT_UNBOUND
    const notFound = await fetch(`${base}/dingtalk/send`, {
      method: 'POST',
      headers: authHeader,
      body: JSON.stringify({
        targetType: 'dm',
        recipientQuery: '查无此人',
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

    const unboundRes = await fetch(`${base}/dingtalk/send`, {
      method: 'POST',
      headers: authHeader,
      body: JSON.stringify({
        targetType: 'dm',
        recipientQuery: '无钉钉员工',
        jobTitle: 'IT实习生',
        scene: 'general_notice',
        message: '测试',
        execute: true,
      }),
    });
    assert.equal(unboundRes.status, 422);
    const ubJson = await unboundRes.json();
    assert.equal(ubJson.mode, 'recipient_dingtalk_unbound');
    assert.equal(ubJson.code, 'DINGTALK_RECIPIENT_UNBOUND');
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

test('REG-P0-01: Serializes concurrent Turn-1 DMs on same HR and blocks unrelated/noisy main-timeline replies from streaming or cross-delivery', async () => {
  const fakeApi = createFakeDingTalkApi();
  const streamedChunks = [];
  fakeApi.createAndDeliverAiCard = async () => ({ ok: true, outTrackId: `card-${streamedChunks.length + 1}` });
  fakeApi.markAiCardInputing = async () => ({ ok: true });
  fakeApi.streamAiCard = async (p) => {
    streamedChunks.push(p);
    return { ok: true };
  };
  fakeApi.finalizeAiCard = async () => ({ ok: true });

  // Part A: Two concurrent Turn-1 DMs to the SAME HR with async delayed replies
  const timeline = [];
  let seq = 0;
  let botRunning = false;
  const gwA = createGateway({
    dbPath: ':memory:',
    heartbeatMs: 0,
    logger: silent,
    dingtalkHub: {
      dingtalkApi: fakeApi,
      allowedHosts: ['hr-zhupeng-mac'],
      defaultHostId: 'hr-zhupeng-mac',
      pollIntervalMs: 10,
      retryIntervalMs: 0,
      isHostOnline: () => true,
      hostSupportsInternalDsh: () => true,
      dispatchInternalDshRequest: async (_hostId, req) => {
        if (req.path === '/__dsh_bots/state') {
          return {
            status: 200,
            body: JSON.stringify({
              bots: [{ id: 'bot-zp', handle: 'zp', role: 'primary', status: botRunning ? 'running' : 'idle' }],
            }),
          };
        }
        if (req.path === '/__dsh_bots/send') {
          const body = JSON.parse(req.body || '{}');
          seq += 1;
          const uid = `u-${seq}`;
          const tag = body.text.includes('来自甲') ? '甲' : '乙';
          timeline.push({ id: uid, from: 'user', kind: 'user', thread: 'panel:s1', text: body.text });
          botRunning = true;
          setTimeout(() => {
            timeline.push(
              { id: `noise-sched-${seq}`, from: 'schedule', kind: 'system', text: '定时任务杂音' },
              { id: `noise-ticket-${seq}`, from: 'bot-zp', to: 'user', kind: 'reply', ticket: 'tk-9', thread: 'panel:s1', text: '后台任务汇报杂音' },
              { id: `noise-other-topic-${seq}`, from: 'bot-zp', to: 'user', kind: 'reply', topic: 'other-root', thread: 'panel:s1:other-root', text: '其他话题杂音' },
              { id: `b-${seq}`, from: 'bot-zp', to: 'user', kind: 'reply', thread: 'panel:s1', text: `专属答复-${tag}` },
            );
            botRunning = false;
          }, 25);
          return {
            status: 200,
            body: JSON.stringify({ ok: true, sessionId: 's1', message: { id: uid, thread: 'panel:s1' } }),
          };
        }
        if (req.path.startsWith('/__dsh_bots/messages')) {
          return { status: 200, body: JSON.stringify({ items: [...timeline], threads: {} }) };
        }
        return { status: 404, body: '{}' };
      },
    },
  });
  gwA.store.issue({ hostId: 'hr-zhupeng-mac', label: '朱鹏' });

  try {
    const [resA, resB] = await Promise.all([
      gwA.dingtalkHub.enqueueIncomingMessage(
        extractDingTalkCallbackMessage({
          msgId: 'p0-a',
          conversationType: '1',
          conversationId: 'cid-a',
          senderStaffId: 'staff-a',
          senderNick: '甲',
          msgtype: 'text',
          text: { content: '来自甲的问题' },
        }),
      ),
      gwA.dingtalkHub.enqueueIncomingMessage(
        extractDingTalkCallbackMessage({
          msgId: 'p0-b',
          conversationType: '1',
          conversationId: 'cid-b',
          senderStaffId: 'staff-b',
          senderNick: '乙',
          msgtype: 'text',
          text: { content: '来自乙的问题' },
        }),
      ),
    ]);
    assert.equal(resA.status, 'delivered');
    assert.equal(resB.status, 'delivered');

    const dmToA = fakeApi.sentDms.find((d) => d.userIds.includes('staff-a'));
    const dmToB = fakeApi.sentDms.find((d) => d.userIds.includes('staff-b'));
    assert.equal(dmToA?.markdown, '专属答复-甲');
    assert.equal(dmToB?.markdown, '专属答复-乙');
    assert.ok(!fakeApi.sentDms.some((d) => d.markdown.includes('杂音')));
  } finally {
    await gwA.close();
  }

  // Part B: If another user message interrupts main timeline before DM 1 gets a reply,
  // DM 1 MUST fail closed and NEVER leak the other user's answer into streaming card or DM!
  const fakeApi2 = createFakeDingTalkApi();
  const cardStreams2 = [];
  fakeApi2.createAndDeliverAiCard = async () => ({ ok: true, outTrackId: 'card-p0-b' });
  fakeApi2.markAiCardInputing = async () => ({ ok: true });
  fakeApi2.streamAiCard = async (p) => {
    cardStreams2.push(p);
    return { ok: true };
  };
  fakeApi2.finalizeAiCard = async () => ({ ok: true });

  const gwB = createGateway({
    dbPath: ':memory:',
    heartbeatMs: 0,
    logger: silent,
    dingtalkHub: {
      dingtalkApi: fakeApi2,
      aiCardTemplateId: 'tpl.schema',
      allowedHosts: ['hr-zhupeng-mac'],
      defaultHostId: 'hr-zhupeng-mac',
      pollIntervalMs: 10,
      retryIntervalMs: 0,
      isHostOnline: () => true,
      hostSupportsInternalDsh: () => true,
      dispatchInternalDshRequest: async (_hostId, req) => {
        if (req.path === '/__dsh_bots/state') {
          return { status: 200, body: JSON.stringify({ bots: [{ id: 'bot-zp', handle: 'zp', status: 'idle' }] }) };
        }
        if (req.path === '/__dsh_bots/send') {
          return { status: 200, body: JSON.stringify({ ok: true, message: { id: 'u-dm1', thread: 'panel:s1' } }) };
        }
        if (req.path.startsWith('/__dsh_bots/messages')) {
          return {
            status: 200,
            body: JSON.stringify({
              items: [
                { id: 'u-dm1', from: 'user', kind: 'user', thread: 'panel:s1', text: '甲问' },
                { id: 'n-1', from: 'bot-zp', to: 'user', kind: 'reply', ticket: 'tk-bg', thread: 'panel:s1', text: '后台定时任务隐私输出' },
                { id: 'u-hr-local', from: 'user', kind: 'user', thread: 'panel:s1', text: '乙问' },
                { id: 'b-hr-local', from: 'bot-zp', to: 'user', kind: 'reply', thread: 'panel:s1', text: '绝密-乙的回答' },
              ],
              threads: {},
            }),
          };
        }
        return { status: 404, body: '{}' };
      },
    },
  });
  gwB.store.issue({ hostId: 'hr-zhupeng-mac', label: '朱鹏' });

  try {
    const out = await gwB.dingtalkHub.processIncomingMessage(
      extractDingTalkCallbackMessage({
        msgId: 'p0-leak-check',
        conversationType: '1',
        conversationId: 'cid-a',
        senderStaffId: 'staff-a',
        senderNick: '甲',
        msgtype: 'text',
        text: { content: '甲问' },
      }),
    );
    assert.equal(out.status, 'unattributable_blocked');
    assert.equal(fakeApi2.sentDms.length, 0);
    assert.ok(!cardStreams2.some((c) => String(c.content || '').includes('绝密-乙的回答')));
    assert.ok(!cardStreams2.some((c) => String(c.content || '').includes('后台定时任务隐私输出')));
  } finally {
    await gwB.close();
  }
});

test('REG-P1-02: OneID exact unbound user (王立 vs 王立平), fuzzy-only match, and truncated pagination NEVER auto-send', async () => {
  const fakeApi = createFakeDingTalkApi();
  let pageMode = 'normal';
  const fetchImpl = async (url) => {
    const u = String(url);
    if (u.endsWith('/.well-known/openid-configuration')) {
      return new Response(JSON.stringify({ token_endpoint: 'https://oneid.test/oauth2/token' }), { status: 200 });
    }
    if (u.endsWith('/oauth2/token')) {
      return new Response(JSON.stringify({ access_token: 'tok-p102', expires_in: 3600 }), { status: 200 });
    }
    if (u.includes('/api/directory/users')) {
      const parsed = new URL(u);
      const q = parsed.searchParams.get('q') || '';
      const page = Number(parsed.searchParams.get('page') || 1);
      if (pageMode === 'truncated') {
        return new Response(
          JSON.stringify({
            items:
              page === 1
                ? [{ userId: 'u-1', name: '陈明', externalUserId: 'staff-cm-1', departmentNames: ['研发部'], status: 'active' }]
                : [{ userId: `u-extra-${page}`, name: `陈明辉${page}`, externalUserId: `staff-cmh-${page}`, status: 'active' }],
            total: 150,
            hasNext: true,
          }),
          { status: 200 },
        );
      }
      if (q === '王立') {
        return new Response(
          JSON.stringify({
            items: [
              { userId: 'u-wl', name: '王立', externalUserId: '', departmentNames: ['硬件部'], status: 'active' },
              { userId: 'u-wlp', name: '王立平', externalUserId: 'staff-wlp', departmentNames: ['软件部'], status: 'active' },
            ],
            total: 2,
          }),
          { status: 200 },
        );
      }
      if (q === '名琛') {
        return new Response(
          JSON.stringify({
            items: [{ userId: 'u-lmc', name: '李名琛', externalUserId: 'staff-lmc', departmentNames: ['IT部'], status: 'active' }],
            total: 1,
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ items: [], total: 0 }), { status: 200 });
    }
    throw new Error(`unexpected url: ${u}`);
  };

  const gw = createGateway({
    dbPath: ':memory:',
    heartbeatMs: 0,
    logger: silent,
    dingtalkHub: {
      dingtalkApi: fakeApi,
      allowedHosts: ['hr-zhupeng-mac'],
      retryIntervalMs: 0,
      oneidDirectory: new OneIdDirectoryClient({
        issuer: 'https://oneid.test',
        clientId: 'cid',
        clientSecret: 'csec-123456',
        maxPages: 2,
        cacheTtlMs: 0,
        fetchImpl,
      }),
    },
  });
  const addr = await gw.listen(0, '127.0.0.1');
  const host = gw.store.issue({ hostId: 'hr-zhupeng-mac', label: '朱鹏' });
  const headers = { Authorization: `Bearer ${host.hostId}:${host.secret}`, 'content-type': 'application/json' };

  try {
    // 1. Exact unbound match "王立" MUST NOT fall back to "王立平"!
    const rUnbound = await fetch(`http://127.0.0.1:${addr.port}/dingtalk/send`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        targetType: 'dm',
        recipientQuery: '王立',
        jobTitle: '硬件工程师',
        scene: 'interview_schedule',
        message: '请确认面试时间',
        execute: true,
      }),
    });
    assert.equal(rUnbound.status, 422);
    const jUnbound = await rUnbound.json();
    assert.equal(jUnbound.mode, 'recipient_dingtalk_unbound');
    assert.equal(jUnbound.code, 'DINGTALK_RECIPIENT_UNBOUND');
    assert.equal(jUnbound.unboundRecipients[0].name, '王立');
    assert.equal(fakeApi.sentDms.length, 0);

    // 2. Substring-only fuzzy match ("名琛" -> "李名琛") MUST require confirmation, NEVER auto-send!
    const rFuzzy = await fetch(`http://127.0.0.1:${addr.port}/dingtalk/send`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        targetType: 'dm',
        recipientQuery: '名琛',
        jobTitle: 'IT实习生',
        scene: 'interview_schedule',
        message: '约面',
        execute: true,
      }),
    });
    assert.equal(rFuzzy.status, 200);
    const jFuzzy = await rFuzzy.json();
    assert.equal(jFuzzy.mode, 'recipient_disambiguation_required');
    assert.equal(jFuzzy.disambiguationReason, 'fuzzy_match_only');
    assert.equal(fakeApi.sentDms.length, 0);

    // 3. Truncated pagination MUST NOT treat partial page-1 unique exact match as globally unique!
    pageMode = 'truncated';
    const rTrunc = await fetch(`http://127.0.0.1:${addr.port}/dingtalk/send`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        targetType: 'dm',
        recipientQuery: '陈明',
        jobTitle: '算法工程师',
        scene: 'screening_reminder',
        message: '待筛',
        execute: true,
      }),
    });
    assert.equal(rTrunc.status, 200);
    const jTrunc = await rTrunc.json();
    assert.equal(jTrunc.mode, 'recipient_disambiguation_required');
    assert.equal(jTrunc.truncated, true);
    assert.equal(fakeApi.sentDms.length, 0);
  } finally {
    await gw.close();
  }
});

test('REG-P1-03: Strict explicit askId routing (blocks replied ask, multi-code message, and foreign/missing code fallback)', async () => {
  const fakeApi = createFakeDingTalkApi();
  let botSends = 0;
  const gw = createGateway({
    dbPath: ':memory:',
    heartbeatMs: 0,
    logger: silent,
    dingtalkHub: {
      dingtalkApi: fakeApi,
      allowedHosts: ['hr-zhupeng-mac', 'hr-chuangan-neo'],
      retryIntervalMs: 0,
      isHostOnline: () => true,
      hostSupportsInternalDsh: () => true,
      dispatchInternalDshRequest: async () => {
        botSends += 1;
        return { status: 200, body: '{}' };
      },
    },
  });
  gw.store.issue({ hostId: 'hr-zhupeng-mac', label: '朱鹏' });
  gw.store.issue({ hostId: 'hr-chuangan-neo', label: '陈道奇' });

  try {
    const store = gw.dingtalkHub.store;
    // Closed ask A on dm:u1
    store.recordOutboundAsk({
      askId: 'ask-aaaa1111',
      hostId: 'hr-zhupeng-mac',
      hrLabel: '朱鹏',
      channelKey: 'dm:u1',
      targetType: 'dm',
      targetId: 'u1',
      jobTitle: '岗位A',
      scene: 'jd_clarify',
      questions: ['Q1'],
      status: 'open',
    });
    store.markAskReplied('ask-aaaa1111');
    // Open ask B on dm:u1
    store.recordOutboundAsk({
      askId: 'ask-bbbb2222',
      hostId: 'hr-chuangan-neo',
      hrLabel: '陈道奇',
      channelKey: 'dm:u1',
      targetType: 'dm',
      targetId: 'u1',
      jobTitle: '岗位B',
      scene: 'interview_schedule',
      questions: ['Q2'],
    });
    // Open ask C on dm:u1
    store.recordOutboundAsk({
      askId: 'ask-cccc3333',
      hostId: 'hr-zhupeng-mac',
      hrLabel: '朱鹏',
      channelKey: 'dm:u1',
      targetType: 'dm',
      targetId: 'u1',
      jobTitle: '岗位C',
      scene: 'screening_reminder',
      questions: ['Q3'],
    });
    // Foreign channel ask D on dm:u-other
    store.recordOutboundAsk({
      askId: 'ask-dddd4444',
      hostId: 'hr-zhupeng-mac',
      hrLabel: '朱鹏',
      channelKey: 'dm:u-other',
      targetType: 'dm',
      targetId: 'u-other',
      jobTitle: '他人的岗位',
      scene: 'interview_schedule',
      questions: ['Q4'],
    });

    // 1. Replied ask A -> blocked, zero bot sends
    const rClosed = await gw.dingtalkHub.processIncomingMessage(
      extractDingTalkCallbackMessage({
        msgId: 'p103-1',
        conversationType: '1',
        conversationId: 'c1',
        senderStaffId: 'u1',
        senderNick: '面试官',
        msgtype: 'text',
        text: { content: 'ask-aaaa1111 再补一句' },
      }),
    );
    assert.equal(rClosed.status, 'explicit_code_closed');
    assert.equal(botSends, 0);

    // 2. Two codes in one message -> blocked (does NOT route to first code!)
    const rMulti = await gw.dingtalkHub.processIncomingMessage(
      extractDingTalkCallbackMessage({
        msgId: 'p103-2',
        conversationType: '1',
        conversationId: 'c1',
        senderStaffId: 'u1',
        senderNick: '面试官',
        msgtype: 'text',
        text: { content: 'ask-bbbb2222 和 #cccc3333 都明天处理' },
      }),
    );
    assert.equal(rMulti.status, 'explicit_code_ambiguous');
    assert.equal(botSends, 0);

    // 3. Foreign channel code (ask-dddd4444) -> blocked, NEVER falls back to open ask B/C!
    const rForeign = await gw.dingtalkHub.processIncomingMessage(
      extractDingTalkCallbackMessage({
        msgId: 'p103-3',
        conversationType: '1',
        conversationId: 'c1',
        senderStaffId: 'u1',
        senderNick: '面试官',
        msgtype: 'text',
        text: { content: '#dddd4444 我看到了' },
      }),
    );
    assert.equal(rForeign.status, 'explicit_code_not_found');
    assert.equal(botSends, 0);
  } finally {
    await gw.close();
  }
});

test('REG-P1-04: Multi-HR and single-HR multi-scene follow-ups stay locked to confirmed scene/HR and isolated topics (NEVER revert to old jd_clarify)', async () => {
  const fakeApi = createFakeDingTalkApi();
  const mockDshA = startMockLocalDshBots('zhupeng', 'tok-a');
  const mockDshB = startMockLocalDshBots('chuangan', 'tok-b');
  const metaA = await mockDshA.listen();
  const metaB = await mockDshB.listen();

  const gw = createGateway({
    dbPath: ':memory:',
    heartbeatMs: 0,
    logger: silent,
    dingtalkHub: {
      dingtalkApi: fakeApi,
      allowedHosts: ['hr-zhupeng-mac', 'hr-chuangan-neo'],
      pollIntervalMs: 10,
      retryIntervalMs: 0,
      cooldownMs: 0,
    },
  });
  const addr = await gw.listen(0, '127.0.0.1');
  const gwWs = `ws://127.0.0.1:${addr.port}/agent/connect`;
  const hostA = gw.store.issue({ hostId: 'hr-zhupeng-mac', label: '朱鹏' });
  const hostB = gw.store.issue({ hostId: 'hr-chuangan-neo', label: '陈道奇' });
  const agentA = createTunnelAgent({
    gatewayWsUrl: gwWs,
    hostId: hostA.hostId,
    hostSecret: hostA.secret,
    localBridgeMode: true,
    mobileDevicesFile: '',
    liveMobileMetaResolver: () => metaA,
    logger: silent,
  });
  const agentB = createTunnelAgent({
    gatewayWsUrl: gwWs,
    hostId: hostB.hostId,
    hostSecret: hostB.secret,
    localBridgeMode: true,
    mobileDevicesFile: '',
    liveMobileMetaResolver: () => metaB,
    logger: silent,
  });

  try {
    agentA.start();
    agentB.start();
    await Promise.all([agentA.waitConnected(), agentB.waitConnected()]);

    const store = gw.dingtalkHub.store;
    // Part A: Multi-HR — HR A open jd_clarify + HR B open interview_schedule -> user picks B -> Turn 2 "改下午" MUST stay on B!
    store.recordOutboundAsk({
      askId: 'ask-p104-a',
      hostId: 'hr-zhupeng-mac',
      hrLabel: '朱鹏',
      channelKey: 'dm:hm-1',
      targetType: 'dm',
      targetId: 'hm-1',
      jobTitle: '激光器研发',
      scene: 'jd_clarify',
      questions: ['确认学历'],
    });
    store.recordOutboundAsk({
      askId: 'ask-p104-b',
      hostId: 'hr-chuangan-neo',
      hrLabel: '陈道奇',
      channelKey: 'dm:hm-1',
      targetType: 'dm',
      targetId: 'hm-1',
      jobTitle: '嵌入式开发',
      scene: 'interview_schedule',
      questions: ['明天上午方便吗'],
    });

    const p1 = await gw.dingtalkHub.processIncomingMessage(
      extractDingTalkCallbackMessage({
        msgId: 'p104-m1',
        conversationType: '1',
        conversationId: 'c-hm1',
        senderStaffId: 'hm-1',
        senderNick: '赵工',
        msgtype: 'text',
        text: { content: '明天上午10点' },
      }),
    );
    assert.equal(p1.status, 'disambiguation_prompted');

    // Pick option 1 (latest = HR B interview_schedule)
    const p2 = await gw.dingtalkHub.processIncomingMessage(
      extractDingTalkCallbackMessage({
        msgId: 'p104-m2',
        conversationType: '1',
        conversationId: 'c-hm1',
        senderStaffId: 'hm-1',
        senderNick: '赵工',
        msgtype: 'text',
        text: { content: '1' },
      }),
    );
    assert.equal(p2.status, 'delivered');
    assert.equal(p2.hostId, 'hr-chuangan-neo');
    assert.equal(p2.scene, 'interview_schedule');

    // Turn 2: "改下午" while HR A's jd_clarify ask is STILL open -> MUST stay on HR B interview_schedule!
    const p3 = await gw.dingtalkHub.processIncomingMessage(
      extractDingTalkCallbackMessage({
        msgId: 'p104-m3',
        conversationType: '1',
        conversationId: 'c-hm1',
        senderStaffId: 'hm-1',
        senderNick: '赵工',
        msgtype: 'text',
        text: { content: '改下午3点' },
      }),
    );
    assert.equal(p3.status, 'delivered');
    assert.equal(p3.hostId, 'hr-chuangan-neo');
    assert.equal(p3.scene, 'interview_schedule');
    assert.equal(mockDshA.receivedSends.length, 0);
    assert.equal(mockDshB.receivedSends.length, 2);
    assert.equal(mockDshB.receivedSends[1].replyTo, mockDshB.receivedSends[0].rootId);

    // Part B: Single-HR multi-scene concurrent open asks on dm:hm-2 -> prompts disambiguation, Turn 2 stays locked & topic-isolated!
    store.recordOutboundAsk({
      askId: 'ask-p104-single-jd',
      hostId: 'hr-zhupeng-mac',
      hrLabel: '朱鹏',
      channelKey: 'dm:hm-2',
      targetType: 'dm',
      targetId: 'hm-2',
      jobTitle: 'IT实习生',
      scene: 'jd_clarify',
      questions: ['确认JD'],
      topicRootId: 'topic-jd-legacy',
    });
    store.recordOutboundAsk({
      askId: 'ask-p104-single-iv',
      hostId: 'hr-zhupeng-mac',
      hrLabel: '朱鹏',
      channelKey: 'dm:hm-2',
      targetType: 'dm',
      targetId: 'hm-2',
      jobTitle: 'IT实习生',
      scene: 'interview_schedule',
      questions: ['确认一面时间'],
    });

    const s1 = await gw.dingtalkHub.processIncomingMessage(
      extractDingTalkCallbackMessage({
        msgId: 'p104-s1',
        conversationType: '1',
        conversationId: 'c-hm2',
        senderStaffId: 'hm-2',
        senderNick: '李名琛',
        msgtype: 'text',
        text: { content: '周四下午2点' },
      }),
    );
    assert.equal(s1.status, 'disambiguation_prompted');
    assert.equal(s1.optionCount, 2);

    const s2 = await gw.dingtalkHub.processIncomingMessage(
      extractDingTalkCallbackMessage({
        msgId: 'p104-s2',
        conversationType: '1',
        conversationId: 'c-hm2',
        senderStaffId: 'hm-2',
        senderNick: '李名琛',
        msgtype: 'text',
        text: { content: '1' },
      }),
    );
    assert.equal(s2.status, 'delivered');
    assert.equal(s2.scene, 'interview_schedule');
    assert.notEqual(s2.topicRootId, 'topic-jd-legacy');

    const s3 = await gw.dingtalkHub.processIncomingMessage(
      extractDingTalkCallbackMessage({
        msgId: 'p104-s3',
        conversationType: '1',
        conversationId: 'c-hm2',
        senderStaffId: 'hm-2',
        senderNick: '李名琛',
        msgtype: 'text',
        text: { content: '改周四下午4点' },
      }),
    );
    assert.equal(s3.status, 'delivered');
    assert.equal(s3.scene, 'interview_schedule');
    assert.equal(s3.topicRootId, s2.topicRootId);
    assert.ok(mockDshA.receivedSends[1].text.includes('[DINGTALK_SCENE:interview_schedule]'));
  } finally {
    await Promise.all([agentA.stop(), agentB.stop(), gw.close(), mockDshA.close(), mockDshB.close()]);
  }
});

test('REG-P1-05: Group disambiguation binds per sender, buffers supplemental messages under original speaker, and blocks expired bare "1"', async () => {
  const fakeApi = createFakeDingTalkApi();
  let fakeNow = 1_700_000_000_000;
  const deliveredEnvelopes = [];

  const gw = createGateway({
    dbPath: ':memory:',
    heartbeatMs: 0,
    logger: silent,
    dingtalkHub: {
      dingtalkApi: fakeApi,
      allowedHosts: ['hr-zhupeng-mac', 'hr-chuangan-neo'],
      disambiguationTtlMs: 60_000,
      pollIntervalMs: 5,
      retryIntervalMs: 0,
      now: () => fakeNow,
      isHostOnline: () => true,
      hostSupportsInternalDsh: () => true,
      dispatchInternalDshRequest: async (hostId, req) => {
        if (req.path === '/__dsh_bots/state') {
          return { status: 200, body: JSON.stringify({ bots: [{ id: 'bot-zp', handle: 'zp', status: 'idle' }] }) };
        }
        if (req.path === '/__dsh_bots/send') {
          const body = JSON.parse(req.body || '{}');
          deliveredEnvelopes.push({ hostId, text: body.text });
          return { status: 200, body: JSON.stringify({ ok: true, message: { id: `u-${deliveredEnvelopes.length}` } }) };
        }
        if (req.path.startsWith('/__dsh_bots/messages')) {
          const idx = deliveredEnvelopes.length;
          return {
            status: 200,
            body: JSON.stringify({
              items: [
                { id: `u-${idx}`, from: 'user', text: 'q' },
                { id: `b-${idx}`, from: 'bot-zp', text: '收到' },
              ],
              threads: {},
            }),
          };
        }
        return { status: 404, body: '{}' };
      },
    },
  });
  gw.store.issue({ hostId: 'hr-zhupeng-mac', label: '朱鹏' });
  gw.store.issue({ hostId: 'hr-chuangan-neo', label: '陈道奇' });

  try {
    const store = gw.dingtalkHub.store;
    store.recordOutboundAsk({
      askId: 'ask-g-1',
      hostId: 'hr-zhupeng-mac',
      hrLabel: '朱鹏',
      channelKey: 'group:cid-grp-1',
      targetType: 'group',
      targetId: 'cid-grp-1',
      jobTitle: '岗位1',
      scene: 'interview_schedule',
      questions: ['Q1'],
    });
    store.recordOutboundAsk({
      askId: 'ask-g-2',
      hostId: 'hr-chuangan-neo',
      hrLabel: '陈道奇',
      channelKey: 'group:cid-grp-1',
      targetType: 'group',
      targetId: 'cid-grp-1',
      jobTitle: '岗位2',
      scene: 'interview_schedule',
      questions: ['Q2'],
    });

    // 1. Group member 甲 triggers disambiguation
    const r1 = await gw.dingtalkHub.processIncomingMessage(
      extractDingTalkCallbackMessage({
        msgId: 'g-m1',
        conversationType: '2',
        conversationId: 'cid-grp-1',
        conversationTitle: '研发面试群',
        senderStaffId: 'staff-jia',
        senderNick: '甲',
        msgtype: 'text',
        text: { content: '上午可以' },
      }),
    );
    assert.equal(r1.status, 'disambiguation_prompted');

    // 2. Group member 乙 replies "1" -> MUST NOT consume 甲's disambiguation or misattribute 甲's words to 乙!
    const r2 = await gw.dingtalkHub.processIncomingMessage(
      extractDingTalkCallbackMessage({
        msgId: 'g-m2',
        conversationType: '2',
        conversationId: 'cid-grp-1',
        conversationTitle: '研发面试群',
        senderStaffId: 'staff-yi',
        senderNick: '乙',
        msgtype: 'text',
        text: { content: '1' },
      }),
    );
    assert.equal(r2.status, 'disambiguation_other_sender');
    assert.equal(deliveredEnvelopes.length, 0);

    // 3. Original speaker 甲 sends supplemental note -> buffered (NOT lost!)
    const r3 = await gw.dingtalkHub.processIncomingMessage(
      extractDingTalkCallbackMessage({
        msgId: 'g-m3',
        conversationType: '2',
        conversationId: 'cid-grp-1',
        conversationTitle: '研发面试群',
        senderStaffId: 'staff-jia',
        senderNick: '甲',
        msgtype: 'text',
        text: { content: '下午3点以后也可以' },
      }),
    );
    assert.equal(r3.status, 'disambiguation_buffered');
    assert.equal(r3.messageCount, 2);

    // 4. Original speaker 甲 picks "1" -> BOTH messages forwarded under 甲's identity!
    const r4 = await gw.dingtalkHub.processIncomingMessage(
      extractDingTalkCallbackMessage({
        msgId: 'g-m4',
        conversationType: '2',
        conversationId: 'cid-grp-1',
        conversationTitle: '研发面试群',
        senderStaffId: 'staff-jia',
        senderNick: '甲',
        msgtype: 'text',
        text: { content: '1' },
      }),
    );
    assert.equal(r4.status, 'delivered');
    assert.equal(deliveredEnvelopes.length, 1);
    assert.ok(deliveredEnvelopes[0].text.includes('发言人：甲（staffId=staff-jia）'));
    assert.ok(deliveredEnvelopes[0].text.includes('上午可以'));
    assert.ok(deliveredEnvelopes[0].text.includes('下午3点以后也可以'));

    // 5. Expired disambiguation + bare "1" -> blocked with timeout notice, NEVER sent to HR!
    store.recordOutboundAsk({
      askId: 'ask-exp-1',
      hostId: 'hr-zhupeng-mac',
      hrLabel: '朱鹏',
      channelKey: 'dm:staff-exp',
      targetType: 'dm',
      targetId: 'staff-exp',
      jobTitle: '岗位A',
      scene: 'interview_schedule',
      questions: ['Q'],
    });
    store.recordOutboundAsk({
      askId: 'ask-exp-2',
      hostId: 'hr-chuangan-neo',
      hrLabel: '陈道奇',
      channelKey: 'dm:staff-exp',
      targetType: 'dm',
      targetId: 'staff-exp',
      jobTitle: '岗位B',
      scene: 'interview_schedule',
      questions: ['Q'],
    });
    const exp1 = await gw.dingtalkHub.processIncomingMessage(
      extractDingTalkCallbackMessage({
        msgId: 'exp-m1',
        conversationType: '1',
        conversationId: 'c-exp',
        senderStaffId: 'staff-exp',
        senderNick: '丙',
        msgtype: 'text',
        text: { content: '周五可以' },
      }),
    );
    assert.equal(exp1.status, 'disambiguation_prompted');

    // Advance past 60s TTL
    fakeNow += 120_000;
    const exp2 = await gw.dingtalkHub.processIncomingMessage(
      extractDingTalkCallbackMessage({
        msgId: 'exp-m2',
        conversationType: '1',
        conversationId: 'c-exp',
        senderStaffId: 'staff-exp',
        senderNick: '丙',
        msgtype: 'text',
        text: { content: '1' },
      }),
    );
    assert.equal(exp2.status, 'disambiguation_expired');
    assert.equal(deliveredEnvelopes.length, 1);
    assert.ok(fakeApi.sentDms[fakeApi.sentDms.length - 1].markdown.includes('上次选择已超时'));
  } finally {
    await gw.close();
  }
});

test('REG-P1-06: Legacy agent without capability does NOT drop ACKed Stream message, and 503 DSH auto-flushes via periodic retry without WSS reconnect', async () => {
  const fakeApi = createFakeDingTalkApi();
  let dshReady = false;
  const mockDsh = startMockLocalDshBots('zhupeng', 'tok-p106');
  const meta = await mockDsh.listen();

  const gw = createGateway({
    dbPath: ':memory:',
    heartbeatMs: 0,
    logger: silent,
    dingtalkHub: {
      dingtalkApi: fakeApi,
      allowedHosts: ['hr-zhupeng-mac'],
      defaultHostId: 'hr-zhupeng-mac',
      pollIntervalMs: 10,
      retryIntervalMs: 30,
      retryBaseDelayMs: 10,
    },
  });
  const addr = await gw.listen(0, '127.0.0.1');
  const gwWs = `ws://127.0.0.1:${addr.port}/agent/connect`;
  const host = gw.store.issue({ hostId: 'hr-zhupeng-mac', label: '朱鹏' });

  // 1. Connect a LEGACY agent (NO X-Agent-Capabilities header, NO agent_hello)
  const legacyWs = new WebSocket(gwWs, {
    headers: {
      Authorization: `Bearer ${host.hostId}:${host.secret}`,
      'X-Agent-Version': '1',
    },
  });
  await new Promise((resolve, reject) => {
    legacyWs.once('open', resolve);
    legacyWs.once('error', reject);
  });

  let upgradedAgent = null;
  try {
    // Verify gateway recognizes host is online but lacks internal_dsh_req
    assert.equal(gw.hostSupportsInternalDsh('hr-zhupeng-mac'), false);

    // Send DingTalk Stream CALLBACK frame; verify persisted BEFORE ACK & queued (NOT dropped!)
    const ackSent = [];
    const fakeStreamSocket = {
      readyState: 1,
      send(raw) {
        // At ACK time, inbound event MUST ALREADY exist in SQLite!
        const row = gw.dingtalkHub.store.db
          .prepare(`SELECT msg_id FROM dingtalk_inbound_events WHERE msg_id = 'p106-legacy-1'`)
          .get();
        assert.ok(row, 'Inbound event must be persisted to SQLite BEFORE sending Stream ACK');
        ackSent.push(JSON.parse(raw));
      },
    };
    await gw.dingtalkHub.handleStreamFrame(
      fakeStreamSocket,
      JSON.stringify({
        type: 'CALLBACK',
        headers: { topic: DINGTALK_BOT_CALLBACK_TOPIC, messageId: 'cb-p106-1' },
        data: JSON.stringify({
          msgId: 'p106-legacy-1',
          conversationType: '1',
          conversationId: 'cid-1',
          senderStaffId: 'staff-1',
          senderNick: '面试官',
          msgtype: 'text',
          text: { content: '旧版agent消息不丢失' },
        }),
      }),
    );
    assert.equal(ackSent.length, 1);
    assert.equal(gw.dingtalkHub.store.countPendingDeliveries('hr-zhupeng-mac'), 1);

    // 2. Replace legacy WS with upgraded agent whose local DSH is initially NOT running (503)
    legacyWs.close();
    upgradedAgent = createTunnelAgent({
      gatewayWsUrl: gwWs,
      hostId: host.hostId,
      hostSecret: host.secret,
      localBridgeMode: true,
      mobileDevicesFile: '',
      liveMobileMetaResolver: () => (dshReady ? meta : null),
      logger: silent,
    });
    upgradedAgent.start();
    await upgradedAgent.waitConnected();
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(gw.hostSupportsInternalDsh('hr-zhupeng-mac'), true);
    // DSH still down (503) -> stays queued, 0 sends yet
    assert.equal(mockDsh.receivedSends.length, 0);
    assert.equal(gw.dingtalkHub.store.countPendingDeliveries('hr-zhupeng-mac'), 1);

    // 3. Start local DSH WITHOUT reconnecting WSS -> periodic retry scheduler auto-flushes!
    dshReady = true;
    const deadline = Date.now() + 2500;
    while (
      (mockDsh.receivedSends.length < 1 ||
        gw.dingtalkHub.store.countPendingDeliveries('hr-zhupeng-mac') > 0) &&
      Date.now() < deadline
    ) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(mockDsh.receivedSends.length, 1);
    assert.ok(mockDsh.receivedSends[0].text.includes('旧版agent消息不丢失'));
    assert.equal(gw.dingtalkHub.store.countPendingDeliveries('hr-zhupeng-mac'), 0);
  } finally {
    try {
      legacyWs.close();
    } catch {}
    await Promise.all([upgradedAgent?.stop(), gw.close(), mockDsh.close()]);
  }
});

test('REG-P1-07: Mid-poll disconnect NEVER duplicates POST /__dsh_bots/send, and DingTalk reply failure NEVER marks delivery completed', async () => {
  const fakeApi = createFakeDingTalkApi();
  let failDingTalkSend = true;
  const origSendDm = fakeApi.sendDirectMarkdown.bind(fakeApi);
  fakeApi.sendDirectMarkdown = async (payload) => {
    if (failDingTalkSend && payload.markdown.includes('完整答复内容')) {
      throw new Error('DINGTALK_500_TEMP');
    }
    return origSendDm(payload);
  };

  let postCount = 0;
  let pollCount = 0;
  let hostOnline = true;
  const gw = createGateway({
    dbPath: ':memory:',
    heartbeatMs: 0,
    logger: silent,
    dingtalkHub: {
      dingtalkApi: fakeApi,
      allowedHosts: ['hr-zhupeng-mac'],
      defaultHostId: 'hr-zhupeng-mac',
      pollIntervalMs: 5,
      retryIntervalMs: 0,
      retryBaseDelayMs: 0,
      isHostOnline: () => hostOnline,
      hostSupportsInternalDsh: () => hostOnline,
      dispatchInternalDshRequest: async (_hostId, req) => {
        if (req.path === '/__dsh_bots/state') {
          return { status: 200, body: JSON.stringify({ bots: [{ id: 'bot-zp', handle: 'zp', status: 'idle' }] }) };
        }
        if (req.path === '/__dsh_bots/send') {
          postCount += 1;
          return { status: 200, body: JSON.stringify({ ok: true, message: { id: 'u-once-1', thread: 'panel:s1' } }) };
        }
        if (req.path.startsWith('/__dsh_bots/messages')) {
          pollCount += 1;
          if (pollCount === 1) {
            hostOnline = false;
            const err = new Error('host_disconnected');
            err.code = 'HOST_OFFLINE';
            throw err;
          }
          return {
            status: 200,
            body: JSON.stringify({
              items: [
                { id: 'u-once-1', from: 'user', kind: 'user', thread: 'panel:s1', text: '问' },
                { id: 'b-once-1', from: 'bot-zp', to: 'user', kind: 'reply', thread: 'panel:s1', text: '完整答复内容' },
              ],
              threads: {},
            }),
          };
        }
        return { status: 404, body: '{}' };
      },
    },
  });
  gw.store.issue({ hostId: 'hr-zhupeng-mac', label: '朱鹏' });

  try {
    // Attempt 1: POST succeeds, poll #1 disconnects -> checkpointed at `awaiting_reply`
    const r1 = await gw.dingtalkHub.processIncomingMessage(
      extractDingTalkCallbackMessage({
        msgId: 'p107-1',
        conversationType: '1',
        conversationId: 'c1',
        senderStaffId: 'staff-1',
        senderNick: '面试官',
        msgtype: 'text',
        text: { content: '测试断线恢复' },
      }),
    );
    assert.equal(postCount, 1);
    assert.equal(r1.status, 'queued_retry');
    const afterDrop = gw.dingtalkHub.store.getDelivery(r1.deliveryId);
    assert.equal(afterDrop.status, 'awaiting_reply');
    assert.equal(afterDrop.sentMsgId, 'u-once-1');

    // Attempt 2: Host reconnects -> resumes poll WITHOUT second POST, gets reply, hits DingTalk 500 -> stays `awaiting_dingtalk_ack`!
    hostOnline = true;
    await gw.dingtalkHub.onHostConnected('hr-zhupeng-mac');
    assert.equal(postCount, 1, 'MUST NOT re-POST /__dsh_bots/send on awaiting_reply retry!');
    const afterDtFail = gw.dingtalkHub.store.getDelivery(r1.deliveryId);
    assert.equal(afterDtFail.status, 'awaiting_dingtalk_ack');
    assert.equal(afterDtFail.replyText, '完整答复内容');
    assert.equal(gw.dingtalkHub.store.countPendingDeliveries('hr-zhupeng-mac'), 1);

    // Attempt 3: DingTalk recovers -> retries ONLY DingTalk ack, ZERO extra bot calls, marks completed!
    failDingTalkSend = false;
    const pollBeforeFinal = pollCount;
    const flushed = await gw.dingtalkHub.processPendingDeliveries({ ignoreBackoff: true });
    assert.equal(flushed.flushed, 1);
    assert.equal(postCount, 1);
    assert.equal(pollCount, pollBeforeFinal);
    assert.equal(gw.dingtalkHub.store.getDelivery(r1.deliveryId).status, 'completed');
    assert.equal(gw.dingtalkHub.store.countPendingDeliveries('hr-zhupeng-mac'), 0);
    assert.ok(fakeApi.sentDms.some((d) => d.markdown === '完整答复内容'));
  } finally {
    await gw.close();
  }
});

test('REG-P1-08: Enforces strict FIFO ordering on transient 502 and prevents stale HR A flush from overwriting newer HR B active session', async () => {
  const fakeApi = createFakeDingTalkApi();
  let failFirst502 = true;
  const hostOnline = { 'hr-zhupeng-mac': true, 'hr-chuangan-neo': true };
  const deliveredOrder = [];

  const gw = createGateway({
    dbPath: ':memory:',
    heartbeatMs: 0,
    logger: silent,
    dingtalkHub: {
      dingtalkApi: fakeApi,
      allowedHosts: ['hr-zhupeng-mac', 'hr-chuangan-neo'],
      pollIntervalMs: 5,
      retryIntervalMs: 0,
      retryBaseDelayMs: 60_000,
      isHostOnline: (h) => Boolean(hostOnline[h]),
      hostSupportsInternalDsh: (h) => Boolean(hostOnline[h]),
      dispatchInternalDshRequest: async (hostId, req) => {
        if (req.path === '/__dsh_bots/state') {
          return { status: 200, body: JSON.stringify({ bots: [{ id: `bot-${hostId}`, handle: 'zp', status: 'idle' }] }) };
        }
        if (req.path === '/__dsh_bots/send') {
          const body = JSON.parse(req.body || '{}');
          if (hostId === 'hr-zhupeng-mac' && failFirst502) {
            failFirst502 = false;
            return { status: 502, body: JSON.stringify({ ok: false, reason: 'upstream_502' }) };
          }
          deliveredOrder.push({ hostId, text: body.text });
          return { status: 200, body: JSON.stringify({ ok: true, message: { id: `u-${deliveredOrder.length}` } }) };
        }
        if (req.path.startsWith('/__dsh_bots/messages')) {
          const idx = deliveredOrder.length;
          return {
            status: 200,
            body: JSON.stringify({
              items: [
                { id: `u-${idx}`, from: 'user', text: 'q' },
                { id: `b-${idx}`, from: `bot-${hostId}`, text: `ok-${idx}` },
              ],
              threads: {},
            }),
          };
        }
        return { status: 404, body: '{}' };
      },
    },
  });
  gw.store.issue({ hostId: 'hr-zhupeng-mac', label: '朱鹏' });
  gw.store.issue({ hostId: 'hr-chuangan-neo', label: '陈道奇' });

  try {
    const store = gw.dingtalkHub.store;
    // Part A: Strict FIFO order on same (hostId, channelKey)
    store.recordOutboundAsk({
      askId: 'ask-fifo-1',
      hostId: 'hr-zhupeng-mac',
      hrLabel: '朱鹏',
      channelKey: 'dm:u-fifo',
      targetType: 'dm',
      targetId: 'u-fifo',
      jobTitle: 'IT实习生',
      scene: 'interview_schedule',
      questions: ['Q'],
    });

    const m1 = await gw.dingtalkHub.processIncomingMessage(
      extractDingTalkCallbackMessage({
        msgId: 'fifo-1',
        conversationType: '1',
        conversationId: 'c-fifo',
        senderStaffId: 'u-fifo',
        senderNick: '面试官',
        msgtype: 'text',
        text: { content: '约明天上午' },
      }),
    );
    assert.equal(m1.status, 'queued_retry');
    assert.equal(deliveredOrder.length, 0);

    // Message 2 arrives while Message 1 is still uncompleted at head (in backoff) -> MUST queue BEHIND Message 1!
    const m2 = await gw.dingtalkHub.processIncomingMessage(
      extractDingTalkCallbackMessage({
        msgId: 'fifo-2',
        conversationType: '1',
        conversationId: 'c-fifo',
        senderStaffId: 'u-fifo',
        senderNick: '面试官',
        msgtype: 'text',
        text: { content: '取消明天上午' },
      }),
    );
    assert.equal(m2.status, 'queued_behind_head');
    assert.equal(deliveredOrder.length, 0, 'Message 2 MUST NOT overtake failed head Message 1!');

    // Flush queue -> Message 1 delivered strictly BEFORE Message 2!
    await gw.dingtalkHub.onHostConnected('hr-zhupeng-mac');
    assert.equal(deliveredOrder.length, 2);
    assert.ok(deliveredOrder[0].text.includes('约明天上午'));
    assert.ok(deliveredOrder[1].text.includes('取消明天上午'));

    // Part B: Stale HR A offline flush MUST NOT overwrite newer HR B active session!
    store.recordOutboundAsk({
      askId: 'ask-aaa00011',
      hostId: 'hr-zhupeng-mac',
      hrLabel: '朱鹏',
      channelKey: 'dm:u-mono',
      targetType: 'dm',
      targetId: 'u-mono',
      jobTitle: '岗位A',
      scene: 'jd_clarify',
      questions: ['QA'],
    });
    store.recordOutboundAsk({
      askId: 'ask-bbb00022',
      hostId: 'hr-chuangan-neo',
      hrLabel: '陈道奇',
      channelKey: 'dm:u-mono',
      targetType: 'dm',
      targetId: 'u-mono',
      jobTitle: '岗位B',
      scene: 'interview_schedule',
      questions: ['QB'],
    });

    hostOnline['hr-zhupeng-mac'] = false;
    const monoA = await gw.dingtalkHub.processIncomingMessage(
      extractDingTalkCallbackMessage({
        msgId: 'mono-1',
        conversationType: '1',
        conversationId: 'c-mono',
        senderStaffId: 'u-mono',
        senderNick: '面试官',
        msgtype: 'text',
        text: { content: 'ask-aaa00011 给朱鹏的旧消息' },
      }),
    );
    assert.equal(monoA.status, 'queued_offline');

    const monoB = await gw.dingtalkHub.processIncomingMessage(
      extractDingTalkCallbackMessage({
        msgId: 'mono-2',
        conversationType: '1',
        conversationId: 'c-mono',
        senderStaffId: 'u-mono',
        senderNick: '面试官',
        msgtype: 'text',
        text: { content: 'ask-bbb00022 给陈道奇的新约面' },
      }),
    );
    assert.equal(monoB.status, 'delivered');
    assert.equal(store.getSession('dm:u-mono').hostId, 'hr-chuangan-neo');
    assert.equal(store.getSession('dm:u-mono').scene, 'interview_schedule');

    // Now HR A reconnects and flushes older inboundSeq -> active session MUST remain HR B!
    hostOnline['hr-zhupeng-mac'] = true;
    await gw.dingtalkHub.onHostConnected('hr-zhupeng-mac');
    assert.equal(store.getSession('dm:u-mono').hostId, 'hr-chuangan-neo');
    assert.equal(store.getSession('dm:u-mono').scene, 'interview_schedule');
  } finally {
    await gw.close();
  }
});

test('REG-P1-10: Legacy empty host_id fails closed without DINGTALK_HUB_LEGACY_HOST_ID, and backfills atomically when configured', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dt-hub-p110-'));
  const dbPath = path.join(tmpDir, 'legacy.sqlite');
  try {
    // Seed legacy single-host SQLite DB (no host_id column at all)
    const raw = new DatabaseSync(dbPath);
    raw.exec(`
      CREATE TABLE dingtalk_sessions (
        channel_key TEXT PRIMARY KEY,
        conversation_type TEXT NOT NULL,
        conversation_id TEXT NOT NULL,
        hm_staff_id TEXT NOT NULL DEFAULT '',
        hm_name TEXT NOT NULL DEFAULT '',
        zp_bot_id TEXT NOT NULL DEFAULT '',
        topic_root_id TEXT NOT NULL DEFAULT '',
        job_title TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'active',
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE dingtalk_outbound_asks (
        ask_id TEXT PRIMARY KEY,
        channel_key TEXT NOT NULL,
        target_type TEXT NOT NULL,
        target_id TEXT NOT NULL,
        job_title TEXT NOT NULL,
        questions_json TEXT NOT NULL,
        topic_root_id TEXT NOT NULL DEFAULT '',
        sent_at INTEGER NOT NULL,
        replied_at INTEGER,
        status TEXT NOT NULL DEFAULT 'open'
      );
    `);
    raw
      .prepare(
        `INSERT INTO dingtalk_outbound_asks
          (ask_id, channel_key, target_type, target_id, job_title, questions_json, topic_root_id, sent_at, status)
         VALUES ('ask-01234567', 'dm:staff-legacy', 'dm', 'staff-legacy', '历史岗位', '["历史问题"]', 'topic-legacy-1', ?, 'open')`,
      )
      .run(Date.now());
    raw.close();

    // 1. WITHOUT legacyHostId -> MUST fail closed (NOT route to defaultHostId C, and cooldown MUST hold!)
    const fakeApi1 = createFakeDingTalkApi();
    let botSends1 = 0;
    const gw1 = createGateway({
      dbPath: ':memory:',
      heartbeatMs: 0,
      logger: silent,
      dingtalkHub: {
        dbPath,
        dingtalkApi: fakeApi1,
        allowedHosts: ['hr-zhupeng-mac', 'hr-default-c'],
        defaultHostId: 'hr-default-c',
        cooldownMs: 600_000,
        retryIntervalMs: 0,
        isHostOnline: () => true,
        hostSupportsInternalDsh: () => true,
        dispatchInternalDshRequest: async () => {
          botSends1 += 1;
          return { status: 200, body: '{}' };
        },
      },
    });
    const addr1 = await gw1.listen(0, '127.0.0.1');
    const hostA1 = gw1.store.issue({ hostId: 'hr-zhupeng-mac', label: '朱鹏' });
    try {
      const reply1 = await gw1.dingtalkHub.processIncomingMessage(
        extractDingTalkCallbackMessage({
          msgId: 'p110-1',
          conversationType: '1',
          conversationId: 'c-leg',
          senderStaffId: 'staff-legacy',
          senderNick: '老面试官',
          msgtype: 'text',
          text: { content: '回复历史问题' },
        }),
      );
      assert.equal(reply1.status, 'legacy_host_unbound');
      assert.equal(botSends1, 0);

      // Cooldown MUST NOT be bypassed by empty host_id
      const cdRes = await (
        await fetch(`http://127.0.0.1:${addr1.port}/dingtalk/send`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${hostA1.hostId}:${hostA1.secret}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            targetType: 'dm',
            staffIds: ['staff-legacy'],
            jobTitle: '历史岗位',
            scene: 'jd_clarify',
            message: '重复发送',
            execute: true,
          }),
        })
      ).json();
      assert.equal(cdRes.mode, 'cooldown_blocked');
    } finally {
      await gw1.close();
    }

    // 2. WITH legacyHostId='hr-zhupeng-mac' -> backfills atomically, routes cleanly to hr-zhupeng-mac, marks replied!
    const fakeApi2 = createFakeDingTalkApi();
    const routedHosts = [];
    const gw2 = createGateway({
      dbPath: ':memory:',
      heartbeatMs: 0,
      logger: silent,
      dingtalkHub: {
        dbPath,
        dingtalkApi: fakeApi2,
        allowedHosts: ['hr-zhupeng-mac', 'hr-default-c'],
        defaultHostId: 'hr-default-c',
        legacyHostId: 'hr-zhupeng-mac',
        pollIntervalMs: 5,
        retryIntervalMs: 0,
        isHostOnline: () => true,
        hostSupportsInternalDsh: () => true,
        dispatchInternalDshRequest: async (hostId, req) => {
          if (req.path === '/__dsh_bots/state') {
            return { status: 200, body: JSON.stringify({ bots: [{ id: 'bot-zp', handle: 'zp', status: 'idle' }] }) };
          }
          if (req.path === '/__dsh_bots/send') {
            routedHosts.push(hostId);
            return { status: 200, body: JSON.stringify({ ok: true, message: { id: 'u-mig-1' } }) };
          }
          if (req.path.startsWith('/__dsh_bots/messages')) {
            return {
              status: 200,
              body: JSON.stringify({
                items: [
                  { id: 'u-mig-1', from: 'user', text: 'q' },
                  { id: 'b-mig-1', from: 'bot-zp', text: '已同步' },
                ],
                threads: {},
              }),
            };
          }
          return { status: 404, body: '{}' };
        },
      },
    });
    gw2.store.issue({ hostId: 'hr-zhupeng-mac', label: '朱鹏' });
    try {
      const reply2 = await gw2.dingtalkHub.processIncomingMessage(
        extractDingTalkCallbackMessage({
          msgId: 'p110-2',
          conversationType: '1',
          conversationId: 'c-leg',
          senderStaffId: 'staff-legacy',
          senderNick: '老面试官',
          msgtype: 'text',
          text: { content: '迁移后回复历史问题' },
        }),
      );
      assert.equal(reply2.status, 'delivered');
      assert.equal(reply2.hostId, 'hr-zhupeng-mac');
      assert.deepEqual(routedHosts, ['hr-zhupeng-mac']);
      assert.equal(gw2.dingtalkHub.store.countOpenAsks('hr-zhupeng-mac'), 0);
    } finally {
      await gw2.close();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('REG-P1-11: Prevents multi-recipient cooldown bypass ([u1, u2]), concurrent double-send, duplicate ID PK error, and releases cooldown ONLY on definite non-send', async () => {
  const fakeApi = createFakeDingTalkApi();
  let sendMode = 'slow_ok';
  const origSendDm = fakeApi.sendDirectMarkdown.bind(fakeApi);
  fakeApi.sendDirectMarkdown = async (payload) => {
    if (sendMode === 'slow_ok') {
      await new Promise((r) => setTimeout(r, 40));
      return origSendDm(payload);
    }
    if (sendMode === 'fail_400') {
      const err = new Error('DINGTALK_DM_SEND_FAILED (400): bad param');
      err.status = 400;
      err.definitelyNotSent = true;
      throw err;
    }
    if (sendMode === 'fail_500') {
      const err = new Error('DINGTALK_DM_SEND_FAILED (500): server timeout');
      err.status = 500;
      err.definitelyNotSent = false;
      throw err;
    }
    return origSendDm(payload);
  };

  const gw = createGateway({
    dbPath: ':memory:',
    heartbeatMs: 0,
    logger: silent,
    dingtalkHub: {
      dingtalkApi: fakeApi,
      allowedHosts: ['hr-zhupeng-mac'],
      cooldownMs: 600_000,
      retryIntervalMs: 0,
    },
  });
  const addr = await gw.listen(0, '127.0.0.1');
  const host = gw.store.issue({ hostId: 'hr-zhupeng-mac', label: '朱鹏' });
  const headers = { Authorization: `Bearer ${host.hostId}:${host.secret}`, 'content-type': 'application/json' };
  const postSend = (body) =>
    fetch(`http://127.0.0.1:${addr.port}/dingtalk/send`, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    });

  try {
    // 1. Send to u2, then immediately send to ['u1', 'u2'] -> MUST block u2 cooldown bypass!
    sendMode = 'fast_ok';
    const rU2 = await (
      await postSend({
        targetType: 'dm',
        staffIds: ['u2'],
        jobTitle: '硬件工程师',
        scene: 'interview_schedule',
        message: '约面',
        execute: true,
      })
    ).json();
    assert.equal(rU2.mode, 'sent');

    const rPair = await (
      await postSend({
        targetType: 'dm',
        staffIds: ['u1', 'u2'],
        jobTitle: '硬件工程师',
        scene: 'interview_schedule',
        message: '群发约面',
        execute: true,
      })
    ).json();
    assert.equal(rPair.mode, 'cooldown_blocked');
    assert.equal(fakeApi.sentDms.length, 1);

    // 2. Concurrent identical requests -> EXACTLY 1 sent, 1 cooldown_blocked!
    sendMode = 'slow_ok';
    const [c1, c2] = await Promise.all([
      postSend({
        targetType: 'dm',
        staffIds: ['u-race'],
        jobTitle: '软件工程师',
        scene: 'screening_reminder',
        message: '并发测试',
        execute: true,
      }).then((r) => r.json()),
      postSend({
        targetType: 'dm',
        staffIds: ['u-race'],
        jobTitle: '软件工程师',
        scene: 'screening_reminder',
        message: '并发测试',
        execute: true,
      }).then((r) => r.json()),
    ]);
    assert.deepEqual([c1.mode, c2.mode].sort(), ['cooldown_blocked', 'sent']);
    assert.equal(fakeApi.sentDms.length, 2);

    // 3. Duplicate IDs ['u-dup', 'u-dup'] -> deduplicated cleanly with ZERO PK error!
    sendMode = 'fast_ok';
    const rDup = await (
      await postSend({
        targetType: 'dm',
        staffIds: ['u-dup', 'u-dup'],
        jobTitle: '算法工程师',
        scene: 'general_notice',
        message: '去重测试',
        execute: true,
      })
    ).json();
    assert.equal(rDup.mode, 'sent');
    assert.deepEqual(rDup.targetIds, ['u-dup']);
    assert.deepEqual(fakeApi.sentDms[2].userIds, ['u-dup']);

    // 4. Definite 400 error releases cooldown slot; uncertain 500 retains cooldown slot!
    sendMode = 'fail_400';
    const r400 = await postSend({
      targetType: 'dm',
      staffIds: ['u-400'],
      jobTitle: '测试岗',
      scene: 'general_notice',
      message: '400测试',
      execute: true,
    });
    assert.equal(r400.status, 502);
    sendMode = 'fast_ok';
    const r400Retry = await (
      await postSend({
        targetType: 'dm',
        staffIds: ['u-400'],
        jobTitle: '测试岗',
        scene: 'general_notice',
        message: '400后重试',
        execute: true,
      })
    ).json();
    assert.equal(r400Retry.mode, 'sent');

    sendMode = 'fail_500';
    const r500 = await postSend({
      targetType: 'dm',
      staffIds: ['u-500'],
      jobTitle: '测试岗',
      scene: 'general_notice',
      message: '500测试',
      execute: true,
    });
    assert.equal(r500.status, 502);
    sendMode = 'fast_ok';
    const r500Retry = await (
      await postSend({
        targetType: 'dm',
        staffIds: ['u-500'],
        jobTitle: '测试岗',
        scene: 'general_notice',
        message: '500后立即重试应拦截',
        execute: true,
      })
    ).json();
    assert.equal(r500Retry.mode, 'cooldown_blocked');
  } finally {
    await gw.close();
  }
});

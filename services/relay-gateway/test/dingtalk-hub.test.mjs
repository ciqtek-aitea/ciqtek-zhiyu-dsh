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
import {
  extractDingTalkCallbackMessage,
  parseDisambiguationOptionPrefix,
} from '../src/dingtalk-envelope.mjs';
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
    const deadline = Date.now() + 2500;
    while (
      (mockDshA.receivedSends.length < 3 ||
        gw.dingtalkHub.store.countPendingDeliveries('hr-zhupeng-mac') > 0) &&
      Date.now() < deadline
    ) {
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
          if (postCount === 0) {
            return { status: 200, body: JSON.stringify({ items: [], threads: {} }) };
          }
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
    assert.equal(r1.status, 'queued_offline');
    const afterDrop = gw.dingtalkHub.store.getDelivery(r1.deliveryId);
    assert.equal(afterDrop.status, 'awaiting_reply');
    assert.equal(afterDrop.attempts, 0);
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

// =========================================================================
// Round-2 Review Counterexample Regression Tests (P0-R2-01 & P1-R2-02..13)
// =========================================================================

test('REG-P0-R2-01: After Turn-1 A times out, late unlinked reply from A NEVER streams into B AI Card or gets returned to B (even when B is pending)', async () => {
  const fakeApi = createFakeDingTalkApi();
  const cardStreams = [];
  fakeApi.createAndDeliverAiCard = async (p) => ({
    ok: true,
    outTrackId: `card-${p.staffId}`,
  });
  fakeApi.markAiCardInputing = async () => ({ ok: true });
  fakeApi.streamAiCard = async (p) => {
    cardStreams.push(p);
    return { ok: true };
  };
  fakeApi.finalizeAiCard = async () => ({ ok: true });

  const timeline = [];
  let seq = 0;
  let bPollCount = 0;
  const gw = createGateway({
    dbPath: ':memory:',
    heartbeatMs: 0,
    logger: silent,
    dingtalkHub: {
      dingtalkApi: fakeApi,
      aiCardTemplateId: 'tpl.schema',
      allowedHosts: ['hr-zhupeng-mac'],
      defaultHostId: 'hr-zhupeng-mac',
      pollIntervalMs: 8,
      replyTimeoutMs: 35,
      retryIntervalMs: 0,
      isHostOnline: () => true,
      hostSupportsInternalDsh: () => true,
      dispatchInternalDshRequest: async (_hostId, req) => {
        if (req.path === '/__dsh_bots/state') {
          return { status: 200, body: JSON.stringify({ bots: [{ id: 'bot-zp', handle: 'zp', status: 'idle' }] }) };
        }
        if (req.path === '/__dsh_bots/send') {
          const body = JSON.parse(req.body || '{}');
          seq += 1;
          const id = seq === 1 ? 'u-jia' : 'u-yi';
          timeline.push({
            id,
            from: 'user',
            kind: 'user',
            thread: 'panel:s1',
            text: body.text,
            // B starts pending:true while A's late reply arrives!
            ...(id === 'u-yi' ? { pending: true } : {}),
          });
          return {
            status: 200,
            body: JSON.stringify({ ok: true, sessionId: 's1', message: { id, thread: 'panel:s1' } }),
          };
        }
        if (req.path.startsWith('/__dsh_bots/messages')) {
          if (seq === 2) {
            bPollCount += 1;
            if (bPollCount === 1) {
              // Late unlinked reply from A lands AFTER u-yi while u-yi is still pending!
              timeline.push({
                id: 'b-jia-late',
                from: 'bot-zp',
                to: 'user',
                kind: 'reply',
                thread: 'panel:s1',
                text: '绝密-甲的迟到回复',
              });
            } else if (bPollCount === 2) {
              // Even after u-yi.pending clears, b-jia-late MUST STILL NEVER be attributed to B!
              const yiMsg = timeline.find((m) => m.id === 'u-yi');
              if (yiMsg) yiMsg.pending = false;
            }
          }
          return { status: 200, body: JSON.stringify({ items: timeline.map((x) => ({ ...x })), threads: {} }) };
        }
        return { status: 404, body: '{}' };
      },
    },
  });
  gw.store.issue({ hostId: 'hr-zhupeng-mac', label: '朱鹏' });

  try {
    // 1. A times out -> persistent main-timeline lease stays held in SQLite (P0-R3-01 / P1-R3-03)
    const resA = await gw.dingtalkHub.processIncomingMessage(
      extractDingTalkCallbackMessage({
        msgId: 'r2-p0-jia',
        conversationType: '1',
        conversationId: 'cid-jia',
        senderStaffId: 'staff-jia',
        senderNick: '甲',
        msgtype: 'text',
        text: { content: '甲的问题' },
      }),
    );
    assert.equal(resA.code, 'DSH_BOT_REPLY_TIMEOUT');
    const leaseA = gw.dingtalkHub.store.getMainTimelineLease('hr-zhupeng-mac', 'bot-zp');
    assert.ok(leaseA);
    assert.equal(leaseA.ownerDeliveryId, resA.deliveryId);
    assert.equal(leaseA.state, 'active');

    // 2. B arrives while A still holds the active main-timeline lease -> B defers with ZERO POST, 0 card stream, 0 DM leak!
    const resB = await gw.dingtalkHub.processIncomingMessage(
      extractDingTalkCallbackMessage({
        msgId: 'r2-p0-yi',
        conversationType: '1',
        conversationId: 'cid-yi',
        senderStaffId: 'staff-yi',
        senderNick: '乙',
        msgtype: 'text',
        text: { content: '乙的问题' },
      }),
    );
    assert.equal(resB.status, 'queued_timeline_lease');
    assert.equal(seq, 1, 'B MUST NOT POST into main timeline while A still owns active lease!');
    assert.ok(!cardStreams.some((c) => String(c.content || '').includes('绝密-甲的迟到回复')));
    assert.ok(!fakeApi.sentDms.some((d) => d.userIds.includes('staff-yi') && d.markdown.includes('绝密-甲的迟到回复')));
  } finally {
    await gw.close();
  }
});

test('REG-P1-R2-02: Concurrent recovery and live delivery NEVER double-POST inbound_seq=2, and DB enforces unique inbound_seq', async () => {
  const fakeApi = createFakeDingTalkApi();
  let postSeq = 0;
  const postedDeliveries = [];
  let releaseFirstSend;
  const firstSendStarted = new Promise((resolve) => {
    releaseFirstSend = resolve;
  });
  let unblockFirstSend;
  const waitFirstSend = new Promise((resolve) => {
    unblockFirstSend = resolve;
  });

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
      isHostOnline: () => true,
      hostSupportsInternalDsh: () => true,
      dispatchInternalDshRequest: async (_hostId, req) => {
        if (req.path === '/__dsh_bots/state') {
          return { status: 200, body: JSON.stringify({ bots: [{ id: 'bot-zp', handle: 'zp', status: 'idle' }] }) };
        }
        if (req.path === '/__dsh_bots/send') {
          const body = JSON.parse(req.body || '{}');
          postSeq += 1;
          const idx = postSeq;
          postedDeliveries.push(body.text);
          if (idx === 1) {
            releaseFirstSend();
            await waitFirstSend;
          }
          return { status: 200, body: JSON.stringify({ ok: true, message: { id: `u-${idx}`, thread: 'panel:s1' } }) };
        }
        if (req.path.startsWith('/__dsh_bots/messages')) {
          const items = [];
          for (let i = 1; i <= postSeq; i += 1) {
            items.push(
              { id: `u-${i}`, from: 'user', kind: 'user', thread: 'panel:s1', text: postedDeliveries[i - 1] },
              { id: `b-${i}`, from: 'bot-zp', to: 'user', kind: 'reply', thread: 'panel:s1', text: `答复-${i}` },
            );
          }
          return { status: 200, body: JSON.stringify({ items, threads: {} }) };
        }
        return { status: 404, body: '{}' };
      },
    },
  });
  gw.store.issue({ hostId: 'hr-zhupeng-mac', label: '朱鹏' });

  try {
    // Enqueue msg 1 (in flight) and msg 2 (queued behind msg 1)
    const p1 = gw.dingtalkHub.enqueueIncomingMessage(
      extractDingTalkCallbackMessage({
        msgId: 'r2-02-m1',
        conversationType: '1',
        conversationId: 'c1',
        senderStaffId: 'staff-1',
        senderNick: '面试官',
        msgtype: 'text',
        text: { content: '第一条消息' },
      }),
    );
    await firstSendStarted;

    const p2 = gw.dingtalkHub.enqueueIncomingMessage(
      extractDingTalkCallbackMessage({
        msgId: 'r2-02-m2',
        conversationType: '1',
        conversationId: 'c1',
        senderStaffId: 'staff-1',
        senderNick: '面试官',
        msgtype: 'text',
        text: { content: '第二条消息' },
      }),
    );

    // Trigger concurrent periodic recovery while msg 1 is in flight and msg 2 is waiting!
    const recoveryPromise = gw.dingtalkHub.processPendingDeliveries({ ignoreBackoff: true });
    unblockFirstSend();
    await Promise.all([p1, p2, recoveryPromise]);

    assert.equal(postSeq, 2, 'inbound_seq=1 and inbound_seq=2 must each POST strictly ONCE!');
    assert.equal(postedDeliveries.filter((t) => t.includes('第二条消息')).length, 1);

    // Physical DB constraint check: attempting to insert duplicate delivery for inbound_seq=2 throws UNIQUE constraint!
    assert.throws(() => {
      gw.dingtalkHub.store.enqueuePendingDelivery({
        inboundSeq: 2,
        hostId: 'hr-zhupeng-mac',
        channelKey: 'dm:staff-1',
        msgId: 'dup',
        msg: {},
        envelopeText: 'dup',
      });
    }, /UNIQUE/i);
  } finally {
    await gw.close();
  }
});

test('REG-P1-R2-03: Offline host or un-upgraded legacy agent NEVER consumes delivery attempts across 30+ retry ticks, and flushes cleanly when online', async () => {
  const fakeApi = createFakeDingTalkApi();
  let fakeNow = 1_700_000_000_000;
  let hostOnline = false;
  let postCount = 0;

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
      retryBaseDelayMs: 1_000,
      maxDeliveryAttempts: 5,
      offlineMaxAgeMs: 24 * 60 * 60_000,
      now: () => fakeNow,
      isHostOnline: () => hostOnline,
      hostSupportsInternalDsh: () => hostOnline,
      dispatchInternalDshRequest: async (_hostId, req) => {
        if (req.path === '/__dsh_bots/state') {
          return { status: 200, body: JSON.stringify({ bots: [{ id: 'bot-zp', handle: 'zp', status: 'idle' }] }) };
        }
        if (req.path === '/__dsh_bots/send') {
          postCount += 1;
          return { status: 200, body: JSON.stringify({ ok: true, message: { id: 'u-off-1' } }) };
        }
        if (req.path.startsWith('/__dsh_bots/messages')) {
          return {
            status: 200,
            body: JSON.stringify({
              items: [
                { id: 'u-off-1', from: 'user', text: 'q' },
                { id: 'b-off-1', from: 'bot-zp', text: '恢复送达' },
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
    const q = await gw.dingtalkHub.processIncomingMessage(
      extractDingTalkCallbackMessage({
        msgId: 'r2-03-off',
        conversationType: '1',
        conversationId: 'c1',
        senderStaffId: 'staff-1',
        senderNick: '面试官',
        msgtype: 'text',
        text: { content: '电脑合盖期间的回复' },
      }),
    );
    assert.equal(q.status, 'queued_offline');

    // Simulate 30 retry ticks over 30 minutes while HR laptop is asleep (far past maxDeliveryAttempts=5!)
    for (let i = 0; i < 30; i += 1) {
      fakeNow += 60_000;
      await gw.dingtalkHub.processPendingDeliveries({ ignoreBackoff: false });
    }
    const rowAfterSleep = gw.dingtalkHub.store.getDelivery(q.deliveryId);
    assert.equal(rowAfterSleep.status, 'pending', 'MUST NOT become failed_permanent while offline!');
    assert.equal(rowAfterSleep.attempts, 0, 'Offline waits MUST NOT consume delivery attempt budget!');

    // HR opens laptop -> reconnect flushes cleanly!
    hostOnline = true;
    const flushed = await gw.dingtalkHub.onHostConnected('hr-zhupeng-mac');
    assert.equal(flushed.flushed, 1);
    assert.equal(postCount, 1);
    assert.equal(gw.dingtalkHub.store.getDelivery(q.deliveryId).status, 'completed');
  } finally {
    await gw.close();
  }
});

test('REG-P1-R2-04: Mid-POST WSS drop after DSH persists message reconciles via [DINGTALK_DELIVERY_ID] with ZERO duplicate POST', async () => {
  const fakeApi = createFakeDingTalkApi();
  let hostOnline = true;
  let postCount = 0;
  const persistedMessages = [];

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
      isHostOnline: () => hostOnline,
      hostSupportsInternalDsh: () => hostOnline,
      dispatchInternalDshRequest: async (_hostId, req) => {
        if (req.path === '/__dsh_bots/state') {
          return { status: 200, body: JSON.stringify({ bots: [{ id: 'bot-zp', handle: 'zp', status: 'idle' }] }) };
        }
        if (req.path === '/__dsh_bots/send') {
          const body = JSON.parse(req.body || '{}');
          postCount += 1;
          // DSH ALREADY persisted the message and answered, THEN WSS drops BEFORE `internal_dsh_res` reaches gateway!
          // (Isolated topic Turn-2 or explicit replyTo reconciles cleanly with 0 duplicate POST; main-timeline blind-window unlinked recovery is fail-closed per P0-R5-01!)
          persistedMessages.push(
            { id: 'u-persisted-1', from: 'user', kind: 'user', topic: 'topic-r204', thread: 'panel:s1:topic-r204', text: body.text },
            { id: 'b-persisted-1', from: 'bot-zp', to: 'user', kind: 'reply', replyTo: 'u-persisted-1', topic: 'topic-r204', thread: 'panel:s1:topic-r204', text: '仅收到一次的回答' },
          );
          hostOnline = false;
          const err = new Error('host_disconnected_before_res');
          err.code = 'HOST_OFFLINE';
          throw err;
        }
        if (req.path.startsWith('/__dsh_bots/messages')) {
          return { status: 200, body: JSON.stringify({ items: [...persistedMessages], threads: {} }) };
        }
        return { status: 404, body: '{}' };
      },
    },
  });
  gw.store.issue({ hostId: 'hr-zhupeng-mac', label: '朱鹏' });
  // Pre-bind an existing topic so Turn-2+ reconciles cleanly without main-timeline blind-window ambiguity
  gw.dingtalkHub.store.recordOutboundAsk({
    askId: 'ask-r204',
    hostId: 'hr-zhupeng-mac',
    hrLabel: '朱鹏',
    channelKey: 'dm:staff-1',
    targetType: 'dm',
    targetId: 'staff-1',
    jobTitle: '测试岗',
    scene: 'interview_schedule',
    questions: ['确认时间'],
    topicRootId: 'topic-r204',
  });

  try {
    const r1 = await gw.dingtalkHub.processIncomingMessage(
      extractDingTalkCallbackMessage({
        msgId: 'r2-04-m1',
        conversationType: '1',
        conversationId: 'c1',
        senderStaffId: 'staff-1',
        senderNick: '面试官',
        msgtype: 'text',
        text: { content: '断网前发出的消息' },
      }),
    );
    assert.equal(postCount, 1);
    assert.equal(gw.dingtalkHub.store.getDelivery(r1.deliveryId).status, 'posting_unknown');

    // Host reconnects -> reconciles `posting_unknown` via `[DINGTALK_DELIVERY_ID]` WITHOUT re-POSTing!
    hostOnline = true;
    const flushed = await gw.dingtalkHub.onHostConnected('hr-zhupeng-mac');
    assert.equal(flushed.flushed, 1);
    assert.equal(postCount, 1, 'MUST reconcile existing message and NEVER send a duplicate POST!');
    assert.equal(gw.dingtalkHub.store.getDelivery(r1.deliveryId).status, 'completed');
    assert.ok(fakeApi.sentDms.some((d) => d.markdown === '仅收到一次的回答'));
  } finally {
    await gw.close();
  }
});

test('REG-P1-R2-05: DingTalk sessionWebhook HTTP 200 with errcode != 0 triggers fallback and keeps awaiting_dingtalk_ack on total failure', async () => {
  const { DingTalkOpenApiClient } = await import('../src/dingtalk-api.mjs');
  let webhookCalls = 0;
  let dmCalls = 0;
  let dmShouldFailBizCode = true;

  const realApi = new DingTalkOpenApiClient({
    clientId: 'cid-r205',
    clientSecret: 'csec-r205-secret',
    fetchImpl: async (url) => {
      const u = String(url);
      if (u.includes('/oauth2/accessToken')) {
        return new Response(JSON.stringify({ accessToken: 'tok-r205', expireIn: 7200 }), { status: 200 });
      }
      if (u.startsWith('https://oapi.dingtalk.com/robot/sendBySession')) {
        webhookCalls += 1;
        // HTTP 200 but DingTalk business error errcode=310000!
        return new Response(JSON.stringify({ errcode: 310000, errmsg: 'keywords not in content' }), { status: 200 });
      }
      if (u.includes('/oToMessages/batchSend')) {
        dmCalls += 1;
        if (dmShouldFailBizCode) {
          return new Response(JSON.stringify({ code: 'Forbidden.AccessDenied', message: 'rate limit' }), { status: 200 });
        }
        return new Response(JSON.stringify({ processQueryKey: 'pqk-ok-1' }), { status: 200 });
      }
      throw new Error(`unexpected ${u}`);
    },
  });

  const gw = createGateway({
    dbPath: ':memory:',
    heartbeatMs: 0,
    logger: silent,
    dingtalkHub: {
      dingtalkApi: realApi,
      allowedHosts: ['hr-zhupeng-mac'],
      defaultHostId: 'hr-zhupeng-mac',
      pollIntervalMs: 5,
      retryIntervalMs: 0,
      retryBaseDelayMs: 0,
      isHostOnline: () => true,
      hostSupportsInternalDsh: () => true,
      dispatchInternalDshRequest: async (_hostId, req) => {
        if (req.path === '/__dsh_bots/state') {
          return { status: 200, body: JSON.stringify({ bots: [{ id: 'bot-zp', handle: 'zp', status: 'idle' }] }) };
        }
        if (req.path === '/__dsh_bots/send') {
          return { status: 200, body: JSON.stringify({ ok: true, message: { id: 'u-r205' } }) };
        }
        return {
          status: 200,
          body: JSON.stringify({
            items: [
              { id: 'u-r205', from: 'user', text: 'q' },
              { id: 'b-r205', from: 'bot-zp', text: '需要可靠回执的回复' },
            ],
            threads: {},
          }),
        };
      },
    },
  });
  gw.store.issue({ hostId: 'hr-zhupeng-mac', label: '朱鹏' });

  try {
    // 1. Both webhook (200 errcode=310000) and DM fallback (200 business error) fail -> MUST stay awaiting_dingtalk_ack!
    const r1 = await gw.dingtalkHub.processIncomingMessage(
      extractDingTalkCallbackMessage({
        msgId: 'r2-05-m1',
        conversationType: '1',
        conversationId: 'c1',
        senderStaffId: 'staff-1',
        senderNick: '面试官',
        msgtype: 'text',
        text: { content: '测试业务错误码' },
        sessionWebhook: 'https://oapi.dingtalk.com/robot/sendBySession?s=1',
        sessionWebhookExpiredTime: Date.now() + 60_000,
      }),
    );
    assert.equal(webhookCalls, 1);
    assert.equal(dmCalls, 1);
    assert.equal(r1.status, 'awaiting_dingtalk_ack');
    assert.equal(gw.dingtalkHub.store.getDelivery(r1.deliveryId).status, 'awaiting_dingtalk_ack');

    // 2. Fallback DM succeeds on retry -> now cleanly transitions to completed!
    dmShouldFailBizCode = false;
    const flushed = await gw.dingtalkHub.processPendingDeliveries({ ignoreBackoff: true });
    assert.equal(flushed.flushed, 1);
    assert.equal(gw.dingtalkHub.store.getDelivery(r1.deliveryId).status, 'completed');
  } finally {
    await gw.close();
  }
});

test('REG-P1-R2-06: Supplemental message queued at T1 during HR A turn freezes ask_horizon_sent_seq and NEVER gets hijacked by HR B ask sent at T2 > T1', async () => {
  const fakeApi = createFakeDingTalkApi();
  let releaseTurnA;
  const turnAStarted = new Promise((resolve) => {
    releaseTurnA = resolve;
  });
  let finishTurnA;
  const waitTurnA = new Promise((resolve) => {
    finishTurnA = resolve;
  });
  const routedCalls = [];

  const gw = createGateway({
    dbPath: ':memory:',
    heartbeatMs: 0,
    logger: silent,
    dingtalkHub: {
      dingtalkApi: fakeApi,
      allowedHosts: ['hr-zhupeng-mac', 'hr-chuangan-neo'],
      pollIntervalMs: 5,
      retryIntervalMs: 0,
      isHostOnline: () => true,
      hostSupportsInternalDsh: () => true,
      dispatchInternalDshRequest: async (hostId, req) => {
        if (req.path === '/__dsh_bots/state') {
          return { status: 200, body: JSON.stringify({ bots: [{ id: `bot-${hostId}`, handle: 'zp', status: 'idle' }] }) };
        }
        if (req.path === '/__dsh_bots/send') {
          const body = JSON.parse(req.body || '{}');
          routedCalls.push({ hostId, text: body.text });
          const idx = routedCalls.length;
          if (idx === 1) {
            releaseTurnA();
            await waitTurnA;
          }
          return { status: 200, body: JSON.stringify({ ok: true, message: { id: `u-${idx}` } }) };
        }
        const idx = routedCalls.length;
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
      },
    },
  });
  gw.store.issue({ hostId: 'hr-zhupeng-mac', label: '朱鹏' });
  gw.store.issue({ hostId: 'hr-chuangan-neo', label: '陈道奇' });

  try {
    const store = gw.dingtalkHub.store;
    // HR A sends initial ask
    store.recordOutboundAsk({
      askId: 'ask-r206-a',
      hostId: 'hr-zhupeng-mac',
      hrLabel: '朱鹏',
      channelKey: 'dm:staff-hm',
      targetType: 'dm',
      targetId: 'staff-hm',
      jobTitle: '岗位A',
      scene: 'interview_schedule',
      questions: ['QA'],
    });

    // T0: User replies to HR A -> Turn 1 starts and blocks in-flight
    const p1 = gw.dingtalkHub.enqueueIncomingMessage(
      extractDingTalkCallbackMessage({
        msgId: 'r2-06-m1',
        conversationType: '1',
        conversationId: 'c1',
        senderStaffId: 'staff-hm',
        senderNick: '面试官',
        msgtype: 'text',
        text: { content: '周四下午方便' },
      }),
    );
    await turnAStarted;

    // T1: While A is in flight, user sends supplemental message for A -> freezes ask_horizon_sent_seq BEFORE B!
    const p2 = gw.dingtalkHub.enqueueIncomingMessage(
      extractDingTalkCallbackMessage({
        msgId: 'r2-06-m2',
        conversationType: '1',
        conversationId: 'c1',
        senderStaffId: 'staff-hm',
        senderNick: '面试官',
        msgtype: 'text',
        text: { content: '补充给A：线上腾讯会议' },
      }),
    );

    // T2 > T1: HR B sends a brand-new ask AFTER T1 was already received!
    store.recordOutboundAsk({
      askId: 'ask-r206-b',
      hostId: 'hr-chuangan-neo',
      hrLabel: '陈道奇',
      channelKey: 'dm:staff-hm',
      targetType: 'dm',
      targetId: 'staff-hm',
      jobTitle: '岗位B',
      scene: 'interview_schedule',
      questions: ['QB'],
    });

    // T3: Turn A finishes, T1 supplemental message dequeues -> MUST route to HR A (NOT HR B)!
    finishTurnA();
    await Promise.all([p1, p2]);
    assert.equal(routedCalls.length, 2);
    assert.equal(routedCalls[0].hostId, 'hr-zhupeng-mac');
    assert.equal(routedCalls[1].hostId, 'hr-zhupeng-mac');
    assert.ok(routedCalls[1].text.includes('补充给A：线上腾讯会议'));
  } finally {
    await gw.close();
  }
});

test('REG-P1-R2-07: Selecting B NEVER swallows unseen ask C into confirmed_sent_seq, and out-of-order sending->open finalization NEVER skips ask A', async () => {
  const fakeApi = createFakeDingTalkApi();
  const routedHosts = [];
  const gw = createGateway({
    dbPath: ':memory:',
    heartbeatMs: 0,
    logger: silent,
    dingtalkHub: {
      dingtalkApi: fakeApi,
      allowedHosts: ['hr-a', 'hr-b', 'hr-c'],
      pollIntervalMs: 5,
      retryIntervalMs: 0,
      cooldownMs: 0,
      isHostOnline: () => true,
      hostSupportsInternalDsh: () => true,
      dispatchInternalDshRequest: async (hostId, req) => {
        if (req.path === '/__dsh_bots/state') {
          return { status: 200, body: JSON.stringify({ bots: [{ id: `bot-${hostId}`, handle: 'zp', status: 'idle' }] }) };
        }
        if (req.path === '/__dsh_bots/send') {
          routedHosts.push(hostId);
          return { status: 200, body: JSON.stringify({ ok: true, message: { id: `u-${routedHosts.length}` } }) };
        }
        const idx = routedHosts.length;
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
      },
    },
  });
  gw.store.issue({ hostId: 'hr-a', label: 'HR-A' });
  gw.store.issue({ hostId: 'hr-b', label: 'HR-B' });
  gw.store.issue({ hostId: 'hr-c', label: 'HR-C' });

  try {
    const store = gw.dingtalkHub.store;
    // Part 1: Displayed {A, B}; while user decides, C arrives; user picks B -> next message MUST reach C (NOT swallowed by B!)
    store.recordOutboundAsk({
      askId: 'ask-r207-a',
      hostId: 'hr-a',
      hrLabel: 'HR-A',
      channelKey: 'dm:hm-r207',
      targetType: 'dm',
      targetId: 'hm-r207',
      jobTitle: '岗位A',
      scene: 'jd_clarify',
      questions: ['QA'],
    });
    store.recordOutboundAsk({
      askId: 'ask-r207-b',
      hostId: 'hr-b',
      hrLabel: 'HR-B',
      channelKey: 'dm:hm-r207',
      targetType: 'dm',
      targetId: 'hm-r207',
      jobTitle: '岗位B',
      scene: 'interview_schedule',
      questions: ['QB'],
    });

    const d1 = await gw.dingtalkHub.processIncomingMessage(
      extractDingTalkCallbackMessage({
        msgId: 'r207-m1',
        conversationType: '1',
        conversationId: 'c1',
        senderStaffId: 'hm-r207',
        senderNick: '面试官',
        msgtype: 'text',
        text: { content: '明天上午10点' },
      }),
    );
    assert.equal(d1.status, 'disambiguation_prompted');

    // Unseen ask C arrives while user is choosing between {A, B}!
    store.recordOutboundAsk({
      askId: 'ask-r207-c',
      hostId: 'hr-c',
      hrLabel: 'HR-C',
      channelKey: 'dm:hm-r207',
      targetType: 'dm',
      targetId: 'hm-r207',
      jobTitle: '岗位C',
      scene: 'screening_reminder',
      questions: ['QC'],
    });

    // User picks option 1 (B)
    const d2 = await gw.dingtalkHub.processIncomingMessage(
      extractDingTalkCallbackMessage({
        msgId: 'r207-m2',
        conversationType: '1',
        conversationId: 'c1',
        senderStaffId: 'hm-r207',
        senderNick: '面试官',
        msgtype: 'text',
        text: { content: '1' },
      }),
    );
    assert.equal(d2.hostId, 'hr-b');

    // User next replies to unseen ask C -> MUST route to HR-C (NOT swallowed into HR-B)!
    const d3 = await gw.dingtalkHub.processIncomingMessage(
      extractDingTalkCallbackMessage({
        msgId: 'r207-m3',
        conversationType: '1',
        conversationId: 'c1',
        senderStaffId: 'hm-r207',
        senderNick: '面试官',
        msgtype: 'text',
        text: { content: '岗位C的简历今晚看完' },
      }),
    );
    assert.equal(d3.hostId, 'hr-c');

    // Part 2: Out-of-order `sending` -> `open`: A reserves rowid first, B reserves second & finishes first, then A finishes!
    const resA = store.reserveOutboundAskBatch({
      askId: 'ask-ooo-a',
      hostId: 'hr-a',
      hrLabel: 'HR-A',
      targetType: 'dm',
      targetIds: ['hm-ooo'],
      jobTitle: '慢岗A',
      scene: 'interview_schedule',
      questions: ['QA'],
      topicRootId: '',
      cooldownMs: 0,
    });
    const resB = store.reserveOutboundAskBatch({
      askId: 'ask-ooo-b',
      hostId: 'hr-b',
      hrLabel: 'HR-B',
      targetType: 'dm',
      targetIds: ['hm-ooo'],
      jobTitle: '快岗B',
      scene: 'interview_schedule',
      questions: ['QB'],
      topicRootId: '',
      cooldownMs: 0,
    });
    // B finishes sending first -> gets smaller sent_seq
    store.finalizeOutboundAskReservation(resB.reservedAskIds);
    const rB = await gw.dingtalkHub.processIncomingMessage(
      extractDingTalkCallbackMessage({
        msgId: 'ooo-m1',
        conversationType: '1',
        conversationId: 'c-ooo',
        senderStaffId: 'hm-ooo',
        senderNick: '面试官',
        msgtype: 'text',
        text: { content: '回复快岗B' },
      }),
    );
    assert.equal(rB.hostId, 'hr-b');

    // Now slower A finishes sending -> gets HIGHER sent_seq despite smaller rowid -> MUST NOT be skipped!
    store.finalizeOutboundAskReservation(resA.reservedAskIds);
    const rA = await gw.dingtalkHub.processIncomingMessage(
      extractDingTalkCallbackMessage({
        msgId: 'ooo-m2',
        conversationType: '1',
        conversationId: 'c-ooo',
        senderStaffId: 'hm-ooo',
        senderNick: '面试官',
        msgtype: 'text',
        text: { content: '回复慢岗A' },
      }),
    );
    assert.equal(rA.hostId, 'hr-a');
  } finally {
    await gw.close();
  }
});

test('REG-P1-R2-08 & REG-P1-R2-09: Group speaker sessions stay isolated, closed disambiguation option is rejected, and explicit #code merges buffered disambiguation messages', async () => {
  const fakeApi = createFakeDingTalkApi();
  const sentEnvelopes = [];
  const gw = createGateway({
    dbPath: ':memory:',
    heartbeatMs: 0,
    logger: silent,
    dingtalkHub: {
      dingtalkApi: fakeApi,
      allowedHosts: ['hr-a', 'hr-b'],
      pollIntervalMs: 5,
      retryIntervalMs: 0,
      isHostOnline: () => true,
      hostSupportsInternalDsh: () => true,
      dispatchInternalDshRequest: async (hostId, req) => {
        if (req.path === '/__dsh_bots/state') {
          return { status: 200, body: JSON.stringify({ bots: [{ id: `bot-${hostId}`, handle: 'zp', status: 'idle' }] }) };
        }
        if (req.path === '/__dsh_bots/send') {
          const body = JSON.parse(req.body || '{}');
          sentEnvelopes.push({ hostId, text: body.text });
          return { status: 200, body: JSON.stringify({ ok: true, message: { id: `u-${sentEnvelopes.length}` } }) };
        }
        const idx = sentEnvelopes.length;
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
      },
    },
  });
  gw.store.issue({ hostId: 'hr-a', label: 'HR-A' });
  gw.store.issue({ hostId: 'hr-b', label: 'HR-B' });

  try {
    const store = gw.dingtalkHub.store;
    // Group with ask A (jd_clarify) and ask B (interview_schedule)
    store.recordOutboundAsk({
      askId: 'ask-aaaa1111',
      hostId: 'hr-a',
      hrLabel: 'HR-A',
      channelKey: 'group:cid-iso',
      targetType: 'group',
      targetId: 'cid-iso',
      jobTitle: '岗位A',
      scene: 'jd_clarify',
      questions: ['QA'],
    });
    store.recordOutboundAsk({
      askId: 'ask-bbbb2222',
      hostId: 'hr-b',
      hrLabel: 'HR-B',
      channelKey: 'group:cid-iso',
      targetType: 'group',
      targetId: 'cid-iso',
      jobTitle: '岗位B',
      scene: 'interview_schedule',
      questions: ['QB'],
    });

    // 1. P1-R2-09: User 甲 triggers disambiguation, buffers 2 follow-ups, then sends `#bbbb2222` -> ALL buffered texts merged!
    await gw.dingtalkHub.processIncomingMessage(
      extractDingTalkCallbackMessage({
        msgId: 'g-r209-1',
        conversationType: '2',
        conversationId: 'cid-iso',
        senderStaffId: 'staff-jia',
        senderNick: '甲',
        msgtype: 'text',
        text: { content: '原话：周四下午可以' },
      }),
    );
    await gw.dingtalkHub.processIncomingMessage(
      extractDingTalkCallbackMessage({
        msgId: 'g-r209-2',
        conversationType: '2',
        conversationId: 'cid-iso',
        senderStaffId: 'staff-jia',
        senderNick: '甲',
        msgtype: 'text',
        text: { content: '补充1：偏好线上' },
      }),
    );
    await gw.dingtalkHub.processIncomingMessage(
      extractDingTalkCallbackMessage({
        msgId: 'g-r209-3',
        conversationType: '2',
        conversationId: 'cid-iso',
        senderStaffId: 'staff-jia',
        senderNick: '甲',
        msgtype: 'text',
        text: { content: '补充2：半小时即可' },
      }),
    );
    const mergedRes = await gw.dingtalkHub.processIncomingMessage(
      extractDingTalkCallbackMessage({
        msgId: 'g-r209-4',
        conversationType: '2',
        conversationId: 'cid-iso',
        senderStaffId: 'staff-jia',
        senderNick: '甲',
        msgtype: 'text',
        text: { content: '#bbbb2222' },
      }),
    );
    assert.equal(mergedRes.status, 'delivered');
    assert.equal(mergedRes.hostId, 'hr-b');
    assert.ok(sentEnvelopes[0].text.includes('原话：周四下午可以'));
    assert.ok(sentEnvelopes[0].text.includes('补充1：偏好线上'));
    assert.ok(sentEnvelopes[0].text.includes('补充2：半小时即可'));

    // 2. P1-R2-08a: In SAME group, User 乙 picks A (`ask-aaaa1111`), then User 甲 says "改期到周五" -> MUST stay on HR-B (NOT leak into 乙's HR-A JD)!
    const yiRes = await gw.dingtalkHub.processIncomingMessage(
      extractDingTalkCallbackMessage({
        msgId: 'g-r208-yi',
        conversationType: '2',
        conversationId: 'cid-iso',
        senderStaffId: 'staff-yi',
        senderNick: '乙',
        msgtype: 'text',
        text: { content: 'ask-aaaa1111 学历要求硕士' },
      }),
    );
    assert.equal(yiRes.hostId, 'hr-a');

    const jiaFollow = await gw.dingtalkHub.processIncomingMessage(
      extractDingTalkCallbackMessage({
        msgId: 'g-r208-jia2',
        conversationType: '2',
        conversationId: 'cid-iso',
        senderStaffId: 'staff-jia',
        senderNick: '甲',
        msgtype: 'text',
        text: { content: '改期到周五下午' },
      }),
    );
    assert.equal(jiaFollow.hostId, 'hr-b');
    assert.equal(jiaFollow.scene, 'interview_schedule');

    // 3. P1-R2-08b: Stale disambiguation option pointing to already-replied ask MUST be rejected!
    store.recordOutboundAsk({
      askId: 'ask-cccc3333',
      hostId: 'hr-a',
      hrLabel: 'HR-A',
      channelKey: 'group:cid-closed',
      targetType: 'group',
      targetId: 'cid-closed',
      jobTitle: '岗位C',
      scene: 'interview_schedule',
      questions: ['QC'],
    });
    store.recordOutboundAsk({
      askId: 'ask-dddd4444',
      hostId: 'hr-b',
      hrLabel: 'HR-B',
      channelKey: 'group:cid-closed',
      targetType: 'group',
      targetId: 'cid-closed',
      jobTitle: '岗位D',
      scene: 'interview_schedule',
      questions: ['QD'],
    });
    const promptClosed = await gw.dingtalkHub.processIncomingMessage(
      extractDingTalkCallbackMessage({
        msgId: 'g-closed-1',
        conversationType: '2',
        conversationId: 'cid-closed',
        senderStaffId: 'staff-bing',
        senderNick: '丙',
        msgtype: 'text',
        text: { content: '下午可以' },
      }),
    );
    assert.equal(promptClosed.status, 'disambiguation_prompted');
    // Another member closes ask-dddd4444 (option 1) before 丙 picks "1"
    store.markAskReplied('ask-dddd4444');
    const countBefore = sentEnvelopes.length;
    const pickedClosed = await gw.dingtalkHub.processIncomingMessage(
      extractDingTalkCallbackMessage({
        msgId: 'g-closed-2',
        conversationType: '2',
        conversationId: 'cid-closed',
        senderStaffId: 'staff-bing',
        senderNick: '丙',
        msgtype: 'text',
        text: { content: '1' },
      }),
    );
    assert.equal(pickedClosed.status, 'disambiguation_option_closed');
    assert.equal(sentEnvelopes.length, countBefore);
  } finally {
    await gw.close();
  }
});

test('REG-P1-R2-10: OneID pagination page-2 HTTP 200 non-JSON or error object marks truncated=true and NEVER auto-sends', async () => {
  for (const badPage2Body of ['<html>gateway html</html>', JSON.stringify({ error: 'rate_limited' }), JSON.stringify({ items: 'not-an-array' })]) {
    const dir = new OneIdDirectoryClient({
      issuer: 'https://oneid.test',
      clientId: 'cid',
      clientSecret: 'csec-123456',
      cacheTtlMs: 0,
      fetchImpl: async (url) => {
        const u = String(url);
        if (u.endsWith('/.well-known/openid-configuration')) {
          return new Response(JSON.stringify({ token_endpoint: 'https://oneid.test/oauth2/token' }), { status: 200 });
        }
        if (u.endsWith('/oauth2/token')) {
          return new Response(JSON.stringify({ access_token: 'tok-p2', expires_in: 3600 }), { status: 200 });
        }
        const page = Number(new URL(u).searchParams.get('page') || 1);
        if (page === 1) {
          return new Response(
            JSON.stringify({
              items: [{ userId: 'u1', name: '李名琛', externalUserId: 'staff-lmc', status: 'active' }],
              hasMore: true,
              total: 2,
            }),
            { status: 200 },
          );
        }
        return new Response(badPage2Body, { status: 200 });
      },
    });
    const res = await dir.searchUsersDetailed('李名琛');
    assert.equal(res.truncated, true, `page-2 body ${badPage2Body} must mark truncated=true`);
    assert.equal(res.autoSendAllowed, false);
    assert.equal(res.status, 'disambiguation_required');
  }
});

test('REG-P1-R2-11 & REG-P1-R2-12: Losslessly migrates 1710716 disambiguation + blocks legacy seq=0 overwrite + migrates b269dad 3-col dingtalk_topics cleanly', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dt-r2-mig-'));
  const dbPath = path.join(tmpDir, 'mig.sqlite');
  try {
    // Seed a DB containing:
    // 1. 1710716 single-PK `dingtalk_disambiguation_pending` with buffered text
    // 2. 1710716 `dingtalk_pending_deliveries` row (no inbound_seq -> migrates as inbound_seq=0)
    // 3. b269dad standalone `dingtalk-bridge` 3-col `dingtalk_topics` (NO host_id column!)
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
        scene TEXT NOT NULL DEFAULT 'jd_clarify',
        host_id TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'active',
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE dingtalk_topics (
        channel_key TEXT NOT NULL,
        scene TEXT NOT NULL,
        job_title TEXT NOT NULL DEFAULT '',
        topic_root_id TEXT NOT NULL,
        zp_bot_id TEXT NOT NULL DEFAULT '',
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (channel_key, scene, job_title)
      );
      CREATE TABLE dingtalk_disambiguation_pending (
        channel_key TEXT PRIMARY KEY,
        msg_json TEXT NOT NULL,
        options_json TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      );
      CREATE TABLE dingtalk_pending_deliveries (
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
    `);
    raw
      .prepare(
        `INSERT INTO dingtalk_topics (channel_key, scene, job_title, topic_root_id, zp_bot_id, updated_at)
         VALUES ('dm:staff-t', 'interview_schedule', '光学岗', 'topic-bridge-3col', 'bot-zp', ?)`,
      )
      .run(Date.now());
    raw
      .prepare(
        `INSERT INTO dingtalk_disambiguation_pending (channel_key, msg_json, options_json, created_at, expires_at)
         VALUES ('dm:staff-dis', ?, ?, ?, ?)`,
      )
      .run(
        JSON.stringify({ msgId: 'old-m', hmStaffId: 'staff-dis', hmName: '老王', text: '旧库暂存的宝贵原文' }),
        JSON.stringify([{ index: 1, hostId: 'hr-zhupeng-mac', jobTitle: '研发岗', scene: 'interview_schedule', askId: 'ask-x' }]),
        Date.now(),
        Date.now() + 600_000,
      );
    raw
      .prepare(
        `INSERT INTO dingtalk_pending_deliveries
          (delivery_id, host_id, channel_key, msg_id, payload_json, envelope_text, scene, job_title, created_at, status)
         VALUES ('dlv-legacy-seq0', 'hr-zhupeng-mac', 'dm:staff-mono', 'old-m0', ?, 'old-env', 'jd_clarify', '旧岗', ?, 'pending')`,
      )
      .run(
        JSON.stringify({ channelKey: 'dm:staff-mono', conversationType: 'dm', hmStaffId: 'staff-mono', hmName: '面试官' }),
        Date.now() - 60_000,
      );
    raw.close();

    // Open with Hub + legacyHostId -> MUST NOT throw `no such column: host_id`!
    const fakeApi = createFakeDingTalkApi();
    const gw = createGateway({
      dbPath: ':memory:',
      heartbeatMs: 0,
      logger: silent,
      dingtalkHub: {
        dbPath,
        dingtalkApi: fakeApi,
        allowedHosts: ['hr-zhupeng-mac', 'hr-chuangan-neo'],
        legacyHostId: 'hr-zhupeng-mac',
        pollIntervalMs: 5,
        retryIntervalMs: 0,
        isHostOnline: () => true,
        hostSupportsInternalDsh: () => true,
        dispatchInternalDshRequest: async (_hostId, req) => {
          if (req.path === '/__dsh_bots/state') {
            return { status: 200, body: JSON.stringify({ bots: [{ id: 'bot-zp', handle: 'zp', status: 'idle' }] }) };
          }
          if (req.path === '/__dsh_bots/send') {
            return { status: 200, body: JSON.stringify({ ok: true, message: { id: 'u-seq0' } }) };
          }
          return {
            status: 200,
            body: JSON.stringify({
              items: [
                { id: 'u-seq0', from: 'user', text: 'q' },
                { id: 'b-seq0', from: 'bot-zp', text: 'ok' },
              ],
              threads: {},
            }),
          };
        },
      },
    });
    gw.store.issue({ hostId: 'hr-zhupeng-mac', label: '朱鹏' });
    gw.store.issue({ hostId: 'hr-chuangan-neo', label: '陈道奇' });

    try {
      const store = gw.dingtalkHub.store;
      // 1. P1-R2-12: 3-column dingtalk_topics migrated cleanly & backfilled with hr-zhupeng-mac!
      const topic = store.getScopedTopic('hr-zhupeng-mac', 'dm:staff-t', 'interview_schedule', '光学岗');
      assert.equal(topic?.topicRootId, 'topic-bridge-3col');

      // 2. P1-R2-11a: 1710716 disambiguation original text & sender preserved losslessly!
      const dis = store.getDisambiguationState('dm:staff-dis', 'staff-dis');
      assert.equal(dis.state, 'active');
      assert.equal(dis.record.senderName, '老王');
      assert.equal(dis.record.messages[0].text, '旧库暂存的宝贵原文');

      // 3. P1-R2-11b: Establish newer active session on HR B (inboundSeq = 5), then flush legacy seq=0 HR A delivery -> MUST NOT overwrite HR B!
      store.upsertSpeakerSession({
        channelKey: 'dm:staff-mono',
        senderStaffId: 'staff-mono',
        conversationType: 'dm',
        conversationId: 'c-mono',
        hmStaffId: 'staff-mono',
        hmName: '面试官',
        hostId: 'hr-chuangan-neo',
        scene: 'interview_schedule',
        jobTitle: '新岗B',
        inboundSeq: 5,
      });
      await gw.dingtalkHub.onHostConnected('hr-zhupeng-mac');
      assert.equal(store.getDelivery('dlv-legacy-seq0').status, 'completed');
      assert.equal(store.getSession('dm:staff-mono').hostId, 'hr-chuangan-neo');
      assert.equal(store.getSession('dm:staff-mono').scene, 'interview_schedule');
    } finally {
      await gw.close();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('REG-P1-R2-13: Disambiguation prompt DingTalk failure stays awaiting_prompt_ack (NEVER error) and auto-delivers on retry', async () => {
  const fakeApi = createFakeDingTalkApi();
  let failPromptOnce = true;
  const origSendDm = fakeApi.sendDirectMarkdown.bind(fakeApi);
  fakeApi.sendDirectMarkdown = async (p) => {
    if (failPromptOnce) {
      failPromptOnce = false;
      throw new Error('DINGTALK_PROMPT_500');
    }
    return origSendDm(p);
  };

  const gw = createGateway({
    dbPath: ':memory:',
    heartbeatMs: 0,
    logger: silent,
    dingtalkHub: {
      dingtalkApi: fakeApi,
      allowedHosts: ['hr-a', 'hr-b'],
      retryIntervalMs: 0,
      retryBaseDelayMs: 0,
    },
  });
  gw.store.issue({ hostId: 'hr-a', label: 'HR-A' });
  gw.store.issue({ hostId: 'hr-b', label: 'HR-B' });

  try {
    const store = gw.dingtalkHub.store;
    store.recordOutboundAsk({
      askId: 'ask-r213-a',
      hostId: 'hr-a',
      hrLabel: 'HR-A',
      channelKey: 'dm:staff-p',
      targetType: 'dm',
      targetId: 'staff-p',
      jobTitle: '岗位A',
      scene: 'interview_schedule',
      questions: ['QA'],
    });
    store.recordOutboundAsk({
      askId: 'ask-r213-b',
      hostId: 'hr-b',
      hrLabel: 'HR-B',
      channelKey: 'dm:staff-p',
      targetType: 'dm',
      targetId: 'staff-p',
      jobTitle: '岗位B',
      scene: 'screening_reminder',
      questions: ['QB'],
    });

    // Attempt 1: DingTalk send fails -> event is `awaiting_prompt_ack` (NOT `error`!), disambiguation preserved!
    const r1 = await gw.dingtalkHub.processIncomingMessage(
      extractDingTalkCallbackMessage({
        msgId: 'r2-13-m1',
        conversationType: '1',
        conversationId: 'c-p',
        senderStaffId: 'staff-p',
        senderNick: '面试官',
        msgtype: 'text',
        text: { content: '明天下午3点方便' },
      }),
    );
    assert.equal(r1.status, 'disambiguation_prompted');
    assert.equal(r1.promptPendingAck, true);
    assert.equal(store.countPendingPrompts(), 1);
    const evBefore = store.db.prepare(`SELECT status FROM dingtalk_inbound_events WHERE msg_id = 'r2-13-m1'`).get();
    assert.equal(evBefore.status, 'awaiting_prompt_ack');
    assert.equal(store.getDisambiguationState('dm:staff-p', 'staff-p').state, 'active');

    // Attempt 2: Retry scheduler delivers prompt cleanly and finalizes inbound event!
    const retryRes = await gw.dingtalkHub.processPendingDeliveries({ ignoreBackoff: true });
    assert.equal(retryRes.promptsDelivered, 1);
    assert.equal(store.countPendingPrompts(), 0);
    const evAfter = store.db.prepare(`SELECT status FROM dingtalk_inbound_events WHERE msg_id = 'r2-13-m1'`).get();
    assert.equal(evAfter.status, 'disambiguation_prompted');
    assert.ok(fakeApi.sentDms.some((d) => d.markdown.includes('岗位B（HR-B）')));
  } finally {
    await gw.close();
  }
});

test('REG-P0-R3-01: Mid-poll 502 on Turn-1 A keeps persistent main-timeline lease active so B NEVER enters or streams A late reply', async () => {
  const fakeApi = createFakeDingTalkApi();
  const cardStreams = [];
  fakeApi.createAndDeliverAiCard = async (p) => ({ ok: true, outTrackId: `card-${p.staffId}` });
  fakeApi.markAiCardInputing = async () => ({ ok: true });
  fakeApi.streamAiCard = async (p) => {
    cardStreams.push(p);
    return { ok: true };
  };
  fakeApi.finalizeAiCard = async () => ({ ok: true });

  const timeline = [];
  let postCount = 0;
  let failPollOnce = true;
  let releaseJiaReply = false;
  let releaseYiReply = false;

  const gw = createGateway({
    dbPath: ':memory:',
    heartbeatMs: 0,
    logger: silent,
    dingtalkHub: {
      dingtalkApi: fakeApi,
      aiCardTemplateId: 'tpl.schema',
      allowedHosts: ['hr-zhupeng-mac'],
      defaultHostId: 'hr-zhupeng-mac',
      pollIntervalMs: 8,
      replyTimeoutMs: 120,
      retryIntervalMs: 0,
      retryBaseDelayMs: 0,
      isHostOnline: () => true,
      hostSupportsInternalDsh: () => true,
      dispatchInternalDshRequest: async (_hostId, req) => {
        if (req.path === '/__dsh_bots/state') {
          return { status: 200, body: JSON.stringify({ bots: [{ id: 'bot-zp', handle: 'zp', status: 'idle' }] }) };
        }
        if (req.path === '/__dsh_bots/send') {
          const body = JSON.parse(req.body || '{}');
          postCount += 1;
          const id = postCount === 1 ? 'r301-u-jia' : 'r301-u-yi';
          timeline.push({ id, from: 'user', kind: 'user', thread: 'panel:s1', text: body.text });
          return { status: 200, body: JSON.stringify({ ok: true, sessionId: 's1', message: { id, thread: 'panel:s1' } }) };
        }
        if (req.path.startsWith('/__dsh_bots/messages')) {
          if (postCount === 1 && failPollOnce) {
            failPollOnce = false;
            return { status: 502, body: JSON.stringify({ ok: false, error: 'bad_gateway' }) };
          }
          if (releaseJiaReply && !timeline.some((m) => m.id === 'r301-b-jia')) {
            timeline.push({
              id: 'r301-b-jia',
              from: 'bot-zp',
              to: 'user',
              kind: 'reply',
              thread: 'panel:s1',
              text: '甲的绝密答复',
            });
          }
          if (releaseYiReply && postCount >= 2 && !timeline.some((m) => m.id === 'r301-b-yi')) {
            timeline.push({
              id: 'r301-b-yi',
              from: 'bot-zp',
              to: 'user',
              kind: 'reply',
              thread: 'panel:s1',
              text: '乙的专属答复',
            });
          }
          return { status: 200, body: JSON.stringify({ items: timeline.map((x) => ({ ...x })), threads: {} }) };
        }
        return { status: 404, body: '{}' };
      },
    },
  });
  gw.store.issue({ hostId: 'hr-zhupeng-mac', label: '朱鹏' });

  try {
    // 1. 甲 POSTs, poll hits 502 -> stays awaiting_reply holding persistent active lease!
    const resA = await gw.dingtalkHub.processIncomingMessage(
      extractDingTalkCallbackMessage({
        msgId: 'r301-m-jia',
        conversationType: '1',
        conversationId: 'cid-jia',
        senderStaffId: 'staff-jia',
        senderNick: '甲',
        msgtype: 'text',
        text: { content: '甲的问题' },
      }),
    );
    assert.equal(postCount, 1);
    assert.equal(gw.dingtalkHub.store.getDelivery(resA.deliveryId).status, 'awaiting_reply');
    const lease = gw.dingtalkHub.store.getMainTimelineLease('hr-zhupeng-mac', 'bot-zp');
    assert.equal(lease?.ownerDeliveryId, resA.deliveryId);
    assert.equal(lease?.state, 'active');

    // 2. 乙 arrives while 甲's lease is active -> MUST NOT POST, MUST NOT stream, MUST NOT burn attempts!
    const resB = await gw.dingtalkHub.processIncomingMessage(
      extractDingTalkCallbackMessage({
        msgId: 'r301-m-yi',
        conversationType: '1',
        conversationId: 'cid-yi',
        senderStaffId: 'staff-yi',
        senderNick: '乙',
        msgtype: 'text',
        text: { content: '乙的问题' },
      }),
    );
    assert.equal(resB.status, 'queued_timeline_lease');
    assert.equal(postCount, 1);
    assert.equal(gw.dingtalkHub.store.getDelivery(resB.deliveryId).attempts, 0);
    assert.ok(!cardStreams.some((c) => c.outTrackId === 'card-staff-yi'));

    // 3. 甲's reply arrives -> retry completes 甲, releases lease, then 乙 enters cleanly and gets ONLY 乙's reply!
    releaseJiaReply = true;
    releaseYiReply = true;
    const flushed = await gw.dingtalkHub.processPendingDeliveries({ ignoreBackoff: true });
    assert.equal(flushed.flushed, 2);
    assert.equal(postCount, 2);
    assert.equal(gw.dingtalkHub.store.getMainTimelineLease('hr-zhupeng-mac', 'bot-zp'), null);
    assert.equal(gw.dingtalkHub.store.getDelivery(resA.deliveryId).replyText, '甲的绝密答复');
    assert.equal(gw.dingtalkHub.store.getDelivery(resB.deliveryId).replyText, '乙的专属答复');
    assert.ok(!cardStreams.some((c) => c.outTrackId === 'card-staff-yi' && String(c.content).includes('甲的绝密答复')));
    assert.ok(!fakeApi.sentDms.some((d) => d.userIds.includes('staff-yi') && d.markdown.includes('甲的绝密答复')));
  } finally {
    await gw.close();
  }
});

test('REG-P0-R3-02: HR internal reply observed while sentMsg.pending===true is persisted in SQLite and NEVER leaks after timeout retry', async () => {
  const fakeApi = createFakeDingTalkApi();
  const timeline = [];
  let retryPhase = 1;
  let pollInPhase = 0;

  const gw = createGateway({
    dbPath: ':memory:',
    heartbeatMs: 0,
    logger: silent,
    dingtalkHub: {
      dingtalkApi: fakeApi,
      allowedHosts: ['hr-zhupeng-mac'],
      defaultHostId: 'hr-zhupeng-mac',
      pollIntervalMs: 8,
      replyTimeoutMs: 35,
      retryIntervalMs: 0,
      retryBaseDelayMs: 0,
      isHostOnline: () => true,
      hostSupportsInternalDsh: () => true,
      dispatchInternalDshRequest: async (_hostId, req) => {
        if (req.path === '/__dsh_bots/state') {
          return { status: 200, body: JSON.stringify({ bots: [{ id: 'bot-zp', handle: 'zp', status: 'idle' }] }) };
        }
        if (req.path === '/__dsh_bots/send') {
          const body = JSON.parse(req.body || '{}');
          timeline.push({ id: 'r302-u-jia', from: 'user', kind: 'user', thread: 'panel:s1', text: body.text, pending: true });
          return { status: 200, body: JSON.stringify({ ok: true, sessionId: 's1', message: { id: 'r302-u-jia', thread: 'panel:s1' } }) };
        }
        if (req.path.startsWith('/__dsh_bots/messages')) {
          pollInPhase += 1;
          if (retryPhase === 1 && pollInPhase === 1) {
            // HR internal reply appears AFTER u-jia while u-jia.pending === true!
            timeline.push({
              id: 'r302-b-hr-internal',
              from: 'bot-zp',
              to: 'user',
              kind: 'reply',
              thread: 'panel:s1',
              text: '内部薪酬机密：给候选人开40K',
            });
          } else if (retryPhase === 2) {
            // Pending clears on retry 2 -> r302-b-hr-internal is STILL sitting after r302-u-jia!
            const u = timeline.find((m) => m.id === 'r302-u-jia');
            if (u) u.pending = false;
            if (pollInPhase >= 2 && !timeline.some((m) => m.id === 'r302-b-jia-real')) {
              timeline.push({
                id: 'r302-b-jia-real',
                from: 'bot-zp',
                to: 'user',
                kind: 'reply',
                thread: 'panel:s1',
                text: '面试时间已记录，感谢确认',
              });
            }
          }
          return { status: 200, body: JSON.stringify({ items: timeline.map((x) => ({ ...x })), threads: {} }) };
        }
        return { status: 404, body: '{}' };
      },
    },
  });
  gw.store.issue({ hostId: 'hr-zhupeng-mac', label: '朱鹏' });

  try {
    // Phase 1: sees r302-b-hr-internal while pending===true, persists exclusion in SQLite, then times out
    const r1 = await gw.dingtalkHub.processIncomingMessage(
      extractDingTalkCallbackMessage({
        msgId: 'r302-m1',
        conversationType: '1',
        conversationId: 'cid-302',
        senderStaffId: 'staff-302',
        senderNick: '面试官',
        msgtype: 'text',
        text: { content: '周四下午三点可以' },
      }),
    );
    assert.equal(r1.code, 'DSH_BOT_REPLY_TIMEOUT');
    const saved = gw.dingtalkHub.store.getDelivery(r1.deliveryId);
    assert.ok(saved.excludedReplyIds.includes('r302-b-hr-internal'));

    // Phase 2: fresh retry (new in-memory waitForReply reading SQLite excludedReplyIds!) -> pending=false -> NEVER leaks r302-b-hr-internal!
    retryPhase = 2;
    pollInPhase = 0;
    const flushed = await gw.dingtalkHub.processPendingDeliveries({ ignoreBackoff: true });
    assert.equal(flushed.flushed, 1);
    const done = gw.dingtalkHub.store.getDelivery(r1.deliveryId);
    assert.equal(done.status, 'completed');
    assert.equal(done.replyText, '面试时间已记录，感谢确认');
    assert.ok(!fakeApi.sentDms.some((d) => d.markdown.includes('内部薪酬机密')));
  } finally {
    await gw.close();
  }
});

test('REG-P1-R3-03: Terminal failed_permanent switches lease to draining -> releases on bot idle -> B succeeds on DSH 0.24.2 reply without replyTo', async () => {
  const fakeApi = createFakeDingTalkApi();
  const timeline = [];
  let postCount = 0;
  let botStatus = 'idle';

  const gw = createGateway({
    dbPath: ':memory:',
    heartbeatMs: 0,
    logger: silent,
    dingtalkHub: {
      dingtalkApi: fakeApi,
      allowedHosts: ['hr-zhupeng-mac'],
      defaultHostId: 'hr-zhupeng-mac',
      pollIntervalMs: 8,
      replyTimeoutMs: 30,
      maxDeliveryAttempts: 1,
      retryIntervalMs: 0,
      retryBaseDelayMs: 0,
      isHostOnline: () => true,
      hostSupportsInternalDsh: () => true,
      dispatchInternalDshRequest: async (_hostId, req) => {
        if (req.path === '/__dsh_bots/state') {
          return { status: 200, body: JSON.stringify({ bots: [{ id: 'bot-zp', handle: 'zp', status: botStatus }] }) };
        }
        if (req.path === '/__dsh_bots/send') {
          const body = JSON.parse(req.body || '{}');
          postCount += 1;
          const id = postCount === 1 ? 'r303-u-jia' : 'r303-u-yi';
          timeline.push({ id, from: 'user', kind: 'user', thread: 'panel:s1', text: body.text });
          if (postCount === 1) {
            botStatus = 'running';
          }
          if (postCount === 2) {
            // Normal DSH 0.24.2 bot reply with NO replyTo field!
            timeline.push({
              id: 'r303-b-yi-0242',
              from: 'bot-zp',
              to: 'user',
              kind: 'reply',
              thread: 'panel:s1',
              text: '乙的0.24.2正常答复',
            });
          }
          return { status: 200, body: JSON.stringify({ ok: true, sessionId: 's1', message: { id, thread: 'panel:s1' } }) };
        }
        if (req.path.startsWith('/__dsh_bots/messages')) {
          return { status: 200, body: JSON.stringify({ items: timeline.map((x) => ({ ...x })), threads: {} }) };
        }
        return { status: 404, body: '{}' };
      },
    },
  });
  gw.store.issue({ hostId: 'hr-zhupeng-mac', label: '朱鹏' });

  try {
    // 1. A hits failed_permanent (maxDeliveryAttempts=1) -> lease switches to 'draining'
    const resA = await gw.dingtalkHub.processIncomingMessage(
      extractDingTalkCallbackMessage({
        msgId: 'r303-a',
        conversationType: '1',
        conversationId: 'cid-a',
        senderStaffId: 'staff-a',
        senderNick: '甲',
        msgtype: 'text',
        text: { content: '甲的问题' },
      }),
    );
    assert.equal(gw.dingtalkHub.store.getDelivery(resA.deliveryId).status, 'failed_permanent');
    assert.equal(gw.dingtalkHub.store.getMainTimelineLease('hr-zhupeng-mac', 'bot-zp')?.state, 'draining');

    // 2. While bot is still running, B defers (0 POST, 0 attempts)
    const resB = await gw.dingtalkHub.processIncomingMessage(
      extractDingTalkCallbackMessage({
        msgId: 'r303-b',
        conversationType: '1',
        conversationId: 'cid-b',
        senderStaffId: 'staff-b',
        senderNick: '乙',
        msgtype: 'text',
        text: { content: '乙的问题' },
      }),
    );
    assert.equal(resB.status, 'queued_timeline_lease');
    assert.equal(postCount, 1);

    // 3. A's late reply lands & bot becomes idle -> draining reconciler releases lease, B snapshots baseline (excluding A's late reply), POSTs, and succeeds on 0.24.2 reply without replyTo!
    timeline.push({
      id: 'r303-b-jia-late',
      from: 'bot-zp',
      to: 'user',
      kind: 'reply',
      thread: 'panel:s1',
      text: '甲的迟到机密回复',
    });
    botStatus = 'idle';
    const flushRes = await gw.dingtalkHub.processPendingDeliveries({ ignoreBackoff: true });
    assert.equal(flushRes.leasesReleased, 1);
    assert.equal(flushRes.flushed, 1);
    assert.equal(postCount, 2);
    assert.equal(gw.dingtalkHub.store.getDelivery(resB.deliveryId).status, 'completed');
    assert.equal(gw.dingtalkHub.store.getDelivery(resB.deliveryId).replyText, '乙的0.24.2正常答复');
    assert.ok(!fakeApi.sentDms.some((d) => d.userIds.includes('staff-b') && d.markdown.includes('甲的迟到机密回复')));
  } finally {
    await gw.close();
  }
});

test('REG-P1-R3-04: Upgrading b269dad DB with duplicate positive inbound_seq rows deduplicates & archives without crashing on unique index creation', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dt-r304-dup-seq-'));
  const dbPath = path.join(tmpDir, 'relay.sqlite');
  try {
    const raw = new DatabaseSync(dbPath);
    raw.exec(`
      CREATE TABLE dingtalk_pending_deliveries (
        delivery_id TEXT PRIMARY KEY,
        inbound_seq INTEGER NOT NULL DEFAULT 0,
        host_id TEXT NOT NULL,
        channel_key TEXT NOT NULL,
        msg_id TEXT NOT NULL,
        msg_json TEXT NOT NULL,
        envelope_text TEXT NOT NULL,
        scene TEXT NOT NULL DEFAULT 'general_notice',
        job_title TEXT NOT NULL DEFAULT '',
        topic_root_id TEXT NOT NULL DEFAULT '',
        ask_id TEXT NOT NULL DEFAULT '',
        bot_id TEXT NOT NULL DEFAULT '',
        sent_msg_id TEXT NOT NULL DEFAULT '',
        sent_thread TEXT NOT NULL DEFAULT '',
        using_existing_topic INTEGER NOT NULL DEFAULT 0,
        reply_msg_id TEXT NOT NULL DEFAULT '',
        reply_text TEXT NOT NULL DEFAULT '',
        offline_notified INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        next_retry_at INTEGER NOT NULL DEFAULT 0,
        attempts INTEGER NOT NULL DEFAULT 0,
        max_attempts INTEGER NOT NULL DEFAULT 20,
        last_error TEXT NOT NULL DEFAULT '',
        flushed_at INTEGER,
        status TEXT NOT NULL DEFAULT 'pending'
      );
    `);
    const ins = raw.prepare(
      `INSERT INTO dingtalk_pending_deliveries
        (delivery_id, inbound_seq, host_id, channel_key, msg_id, msg_json, envelope_text, created_at, status)
       VALUES (?, 7, 'hr-zhupeng-mac', 'dm:staff-dup', 'm-dup', '{}', 'env', ?, ?)`,
    );
    ins.run('dlv-dup-1', Date.now() - 2000, 'completed');
    ins.run('dlv-dup-2', Date.now() - 1000, 'completed');
    ins.run('dlv-dup-3', Date.now() - 500, 'pending');
    raw.close();

    const gw = createGateway({
      dbPath: ':memory:',
      heartbeatMs: 0,
      logger: silent,
      dingtalkHub: {
        dbPath,
        dingtalkApi: createFakeDingTalkApi(),
        allowedHosts: ['hr-zhupeng-mac'],
        retryIntervalMs: 0,
      },
    });
    try {
      const store = gw.dingtalkHub.store;
      // Winner (dlv-dup-2: completed & higher rowid) keeps inbound_seq=7; redundant rows archived & demoted to negative inbound_seq
      const activeSeq7 = store.db
        .prepare(`SELECT delivery_id, status FROM dingtalk_pending_deliveries WHERE inbound_seq = 7`)
        .all();
      assert.equal(activeSeq7.length, 1);
      assert.equal(activeSeq7[0].delivery_id, 'dlv-dup-2');

      const archived = store.db
        .prepare(`SELECT original_delivery_id, original_inbound_seq FROM dingtalk_pending_deliveries_dedup_archive ORDER BY rowid ASC`)
        .all();
      assert.equal(archived.length, 2);
      assert.ok(archived.every((a) => Number(a.original_inbound_seq) === 7));

      const demoted = store.db
        .prepare(`SELECT delivery_id, inbound_seq, last_error FROM dingtalk_pending_deliveries WHERE inbound_seq < 0`)
        .all();
      assert.equal(demoted.length, 2);
      assert.ok(demoted.every((d) => String(d.last_error).includes('deduped_migration')));

      // Unique index is active and prevents future duplicate positive inbound_seq
      assert.throws(() => {
        store.db
          .prepare(
            `INSERT INTO dingtalk_pending_deliveries
              (delivery_id, inbound_seq, host_id, channel_key, msg_id, msg_json, envelope_text, created_at, status)
             VALUES ('dlv-dup-conflict', 7, 'hr-zhupeng-mac', 'dm:staff-dup', 'm-dup2', '{}', 'env', ?, 'pending')`,
          )
          .run(Date.now());
      }, /UNIQUE constraint failed/);
    } finally {
      await gw.close();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('REG-P1-R3-05: Agent persists deliveryId idempotency across restart, Hub fails closed on 100-msg window truncation, and requeueExpired preserves posting_unknown', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dt-r305-idemp-'));
  const idempFile = path.join(tmpDir, 'relay-delivery-idempotency.json');

  // Part A: Persistent agent.mjs deliveryId deduplication across full agent restart!
  const localDsh = startMockLocalDshBots('r305', 'tok-r305');
  const localInfo = await localDsh.listen();
  const gwA = createGateway({ dbPath: ':memory:', heartbeatMs: 0, logger: silent });
  const { port: gwPort } = await gwA.listen(0);
  const issued = gwA.store.issue({ hostId: 'hr-r305', label: 'R305' });
  let agent1 = null;
  let agent2 = null;

  try {
    agent1 = createTunnelAgent({
      gatewayWsUrl: `ws://127.0.0.1:${gwPort}/agent/connect`,
      hostId: issued.hostId,
      hostSecret: issued.secret,
      localBridgeMode: true,
      liveMobileMetaResolver: () => localInfo,
      deliveryIdempotencyFile: idempFile,
      logger: silent,
      reconnectBaseMs: 50,
    });
    agent1.start();
    await new Promise((r) => setTimeout(r, 80));

    const payload = JSON.stringify({
      to: 'bot-zp-r305',
      text: '[DINGTALK_HM_SESSION]\n[DINGTALK_DELIVERY_ID:dlv-r305-persist]\n你好',
    });
    const firstRes = await gwA.dispatchInternalDshRequest(issued.hostId, {
      method: 'POST',
      path: '/__dsh_bots/send',
      body: payload,
      timeoutMs: 3000,
    });
    assert.equal(firstRes.status, 200);
    assert.equal(localDsh.receivedSends.length, 1);
    assert.ok(fs.existsSync(idempFile));
    agent1.stop();
    agent1 = null;
    await new Promise((r) => setTimeout(r, 50));

    // Start brand-new agent2 reading same idempotency file -> ZERO duplicate POST to local DSH!
    agent2 = createTunnelAgent({
      gatewayWsUrl: `ws://127.0.0.1:${gwPort}/agent/connect`,
      hostId: issued.hostId,
      hostSecret: issued.secret,
      localBridgeMode: true,
      liveMobileMetaResolver: () => localInfo,
      deliveryIdempotencyFile: idempFile,
      logger: silent,
      reconnectBaseMs: 50,
    });
    agent2.start();
    await new Promise((r) => setTimeout(r, 80));

    const secondRes = await gwA.dispatchInternalDshRequest(issued.hostId, {
      method: 'POST',
      path: '/__dsh_bots/send',
      body: payload,
      timeoutMs: 3000,
    });
    assert.equal(secondRes.status, 200);
    assert.equal(secondRes.body, firstRes.body);
    assert.equal(
      localDsh.receivedSends.length,
      1,
      'Restarted agent MUST replay cached send response with 0 extra POST!',
    );
  } finally {
    agent1?.stop();
    agent2?.stop();
    await gwA.close();
    await localDsh.close();
  }

  // Part B & C: Hub 100-item window truncation fails closed (0 re-POST) + requeueExpiredDeliveries preserves posting_unknown!
  const fakeApi = createFakeDingTalkApi();
  let sendAttempts = 0;
  let timelineMode = 'pre';
  const gwB = createGateway({
    dbPath: ':memory:',
    heartbeatMs: 0,
    logger: silent,
    dingtalkHub: {
      dingtalkApi: fakeApi,
      allowedHosts: ['hr-zhupeng-mac'],
      defaultHostId: 'hr-zhupeng-mac',
      pollIntervalMs: 8,
      replyTimeoutMs: 50,
      retryIntervalMs: 0,
      retryBaseDelayMs: 0,
      isHostOnline: () => true,
      hostSupportsInternalDsh: () => true,
      dispatchInternalDshRequest: async (_hostId, req) => {
        if (req.path === '/__dsh_bots/state') {
          return { status: 200, body: JSON.stringify({ bots: [{ id: 'bot-zp', handle: 'zp', status: 'idle' }] }) };
        }
        if (req.path === '/__dsh_bots/send') {
          sendAttempts += 1;
          const drop = new Error('wss_mid_post_drop');
          drop.code = 'TUNNEL_TIMEOUT';
          throw drop;
        }
        if (req.path.startsWith('/__dsh_bots/messages')) {
          if (timelineMode === 'pre') {
            return {
              status: 200,
              body: JSON.stringify({
                items: [{ id: 'pre-tail-anchor', from: 'user', kind: 'user', thread: 'panel:s1', text: '旧消息', at: Date.now() - 5000 }],
                threads: {},
              }),
            };
          }
          // 105 newer unrelated messages pushed pre-tail-anchor out of the 100-item window!
          const newer100 = Array.from({ length: 100 }, (_, i) => ({
            id: `noise-msg-${i + 6}`,
            from: 'user',
            kind: 'user',
            thread: 'panel:s1',
            text: `其他对话 ${i}`,
            at: Date.now() + i,
          }));
          return { status: 200, body: JSON.stringify({ items: newer100, threads: {} }) };
        }
        return { status: 404, body: '{}' };
      },
    },
  });
  gwB.store.issue({ hostId: 'hr-zhupeng-mac', label: '朱鹏' });

  try {
    const r1 = await gwB.dingtalkHub.processIncomingMessage(
      extractDingTalkCallbackMessage({
        msgId: 'r305-trunc-1',
        conversationType: '1',
        conversationId: 'cid-305',
        senderStaffId: 'staff-305',
        senderNick: '面试官',
        msgtype: 'text',
        text: { content: '约明天十点' },
      }),
    );
    assert.equal(sendAttempts, 1);
    const dlv1 = gwB.dingtalkHub.store.getDelivery(r1.deliveryId);
    assert.equal(dlv1.status, 'posting_unknown');
    assert.equal(dlv1.prePostTailMsgId, 'pre-tail-anchor');

    // Part C: Simulate expiry from posting_unknown -> requeueExpiredDeliveries MUST keep posting_unknown (NEVER downgrade to pending!)
    gwB.dingtalkHub.store.recordDeliveryWait(r1.deliveryId, 'HOST_OFFLINE', {
      nextRetryAt: 0,
      nowMs: dlv1.createdAt + 48 * 60 * 60_000,
      offlineMaxAgeMs: 24 * 60 * 60_000,
    });
    assert.equal(gwB.dingtalkHub.store.getDelivery(r1.deliveryId).status, 'expired_offline');
    const requeued = gwB.dingtalkHub.store.requeueExpiredDeliveries('hr-zhupeng-mac');
    assert.equal(requeued, 1);
    assert.equal(gwB.dingtalkHub.store.getDelivery(r1.deliveryId).status, 'posting_unknown');

    // Part B: 105 newer messages pushed pre-tail-anchor out of 100-item window -> fail closed! ZERO second POST!
    timelineMode = 'truncated105';
    await gwB.dingtalkHub.processPendingDeliveries({ ignoreBackoff: true });
    assert.equal(sendAttempts, 1, 'MUST NOT double-POST when 100-item window cannot prove non-delivery!');
    assert.equal(gwB.dingtalkHub.store.getDelivery(r1.deliveryId).status, 'unknown_delivery_needs_reconcile');
  } finally {
    await gwB.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('REG-P1-R3-06: Restart-orphaned received inbound_seq=1 ALWAYS runs before newly arrived inbound_seq=2 (strict 1->2 order, zero cross-host misroute)', async () => {
  const fakeApi = createFakeDingTalkApi();
  const deliveredOrder = [];
  let seq = 0;

  const gw = createGateway({
    dbPath: ':memory:',
    heartbeatMs: 0,
    logger: silent,
    dingtalkHub: {
      dingtalkApi: fakeApi,
      allowedHosts: ['hr-a', 'hr-b'],
      pollIntervalMs: 8,
      retryIntervalMs: 0,
      isHostOnline: () => true,
      hostSupportsInternalDsh: () => true,
      dispatchInternalDshRequest: async (hostId, req) => {
        if (req.path === '/__dsh_bots/state') {
          return { status: 200, body: JSON.stringify({ bots: [{ id: `bot-${hostId}`, handle: 'zp', status: 'idle' }] }) };
        }
        if (req.path === '/__dsh_bots/send') {
          const body = JSON.parse(req.body || '{}');
          seq += 1;
          deliveredOrder.push({ hostId, text: body.text });
          return {
            status: 200,
            body: JSON.stringify({ ok: true, sessionId: 's1', message: { id: `u-${seq}`, thread: 'panel:s1' } }),
          };
        }
        if (req.path.startsWith('/__dsh_bots/messages')) {
          return {
            status: 200,
            body: JSON.stringify({
              items: [
                { id: `u-${seq}`, from: 'user', kind: 'user', thread: 'panel:s1', text: 'q' },
                { id: `b-${seq}`, from: `bot-${hostId}`, to: 'user', kind: 'reply', thread: 'panel:s1', text: `ok-${hostId}` },
              ],
              threads: {},
            }),
          };
        }
        return { status: 404, body: '{}' };
      },
    },
  });
  gw.store.issue({ hostId: 'hr-a', label: 'HR-A' });
  gw.store.issue({ hostId: 'hr-b', label: 'HR-B' });

  try {
    const store = gw.dingtalkHub.store;
    // Ask A exists when orphaned inbound_seq=1 arrived (horizon=1)
    store.recordOutboundAsk({
      askId: 'ask-aa306001',
      hostId: 'hr-a',
      hrLabel: 'HR-A',
      channelKey: 'dm:staff-r306',
      targetType: 'dm',
      targetId: 'staff-r306',
      jobTitle: '岗位A',
      scene: 'interview_schedule',
      questions: ['约面时间'],
    });
    const orphan1 = store.recordInboundEvent(
      extractDingTalkCallbackMessage({
        msgId: 'r306-orphan-1',
        conversationType: '1',
        conversationId: 'cid-306',
        senderStaffId: 'staff-r306',
        senderNick: '面试官',
        msgtype: 'text',
        text: { content: 'A的周四上午10点可以' },
      }),
    );
    assert.equal(orphan1.inboundSeq, 1);

    // Ask B arrives later (sent_seq=2)
    store.recordOutboundAsk({
      askId: 'ask-bb306002',
      hostId: 'hr-b',
      hrLabel: 'HR-B',
      channelKey: 'dm:staff-r306',
      targetType: 'dm',
      targetId: 'staff-r306',
      jobTitle: '岗位B',
      scene: 'screening_reminder',
      questions: ['筛选进度'],
    });

    // After restart, new inbound_seq=2 arrives BEFORE recovery timer fires!
    await gw.dingtalkHub.enqueueIncomingMessage(
      extractDingTalkCallbackMessage({
        msgId: 'r306-live-2',
        conversationType: '1',
        conversationId: 'cid-306',
        senderStaffId: 'staff-r306',
        senderNick: '面试官',
        msgtype: 'text',
        text: { content: '#ask-bb306002 B的简历已筛完' },
      }),
    );

    assert.equal(deliveredOrder.length, 2);
    assert.equal(deliveredOrder[0].hostId, 'hr-a', 'Orphaned seq=1 MUST execute FIRST and route to HR A!');
    assert.ok(deliveredOrder[0].text.includes('A的周四上午10点可以'));
    assert.equal(deliveredOrder[1].hostId, 'hr-b', 'New seq=2 MUST execute SECOND and route to HR B!');
    assert.ok(deliveredOrder[1].text.includes('B的简历已筛完'));
  } finally {
    await gw.close();
  }
});

test('REG-P1-R3-07: Upgrading b269dad ACKed unrouted inbound events backfills ask_horizon_sent_seq by received_at (and fails closed if timestamp missing instead of leaking to defaultHostId C)', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dt-r307-horizon-'));
  const dbPath = path.join(tmpDir, 'relay.sqlite');
  const t0 = Date.now() - 60_000;
  const t1 = t0 + 10_000;
  try {
    // Seed b269dad-era schema WITHOUT sent_seq or ask_horizon_sent_seq
    const raw = new DatabaseSync(dbPath);
    raw.exec(`
      CREATE TABLE dingtalk_outbound_asks (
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
      CREATE TABLE dingtalk_inbound_events (
        inbound_seq INTEGER PRIMARY KEY AUTOINCREMENT,
        msg_id TEXT NOT NULL UNIQUE,
        channel_key TEXT NOT NULL,
        msg_json TEXT NOT NULL,
        received_at INTEGER NOT NULL,
        processed_at INTEGER,
        status TEXT NOT NULL DEFAULT 'received'
      );
    `);
    raw
      .prepare(
        `INSERT INTO dingtalk_outbound_asks
          (ask_id, host_id, hr_label, channel_key, target_type, target_id, job_title, scene, questions_json, sent_at, status)
         VALUES ('ask-r307-a', 'hr-a', 'HR-A', 'dm:staff-307', 'dm', 'staff-307', '算法岗', 'interview_schedule', '["周四可以吗"]', ?, 'open')`,
      )
      .run(t0);
    raw
      .prepare(
        `INSERT INTO dingtalk_outbound_asks
          (ask_id, host_id, hr_label, channel_key, target_type, target_id, job_title, scene, questions_json, sent_at, status)
         VALUES ('ask-r307-notime', 'hr-a', 'HR-A', 'dm:staff-notime', 'dm', 'staff-notime', '测试岗', 'interview_schedule', '["周五可以吗"]', ?, 'open')`,
      )
      .run(t0);

    const msgWithTime = extractDingTalkCallbackMessage({
      msgId: 'r307-ev-1',
      conversationType: '1',
      conversationId: 'cid-307',
      senderStaffId: 'staff-307',
      senderNick: '面试官A',
      msgtype: 'text',
      text: { content: '周四下午3点可以' },
    });
    const msgNoTime = extractDingTalkCallbackMessage({
      msgId: 'r307-ev-2',
      conversationType: '1',
      conversationId: 'cid-notime',
      senderStaffId: 'staff-notime',
      senderNick: '面试官B',
      msgtype: 'text',
      text: { content: '可以' },
    });
    raw
      .prepare(
        `INSERT INTO dingtalk_inbound_events (msg_id, channel_key, msg_json, received_at, status)
         VALUES (?, ?, ?, ?, 'received')`,
      )
      .run('r307-ev-1', 'dm:staff-307', JSON.stringify(msgWithTime), t1);
    raw
      .prepare(
        `INSERT INTO dingtalk_inbound_events (msg_id, channel_key, msg_json, received_at, status)
         VALUES (?, ?, ?, 0, 'received')`,
      )
      .run('r307-ev-2', 'dm:staff-notime', JSON.stringify(msgNoTime));
    raw.close();

    const fakeApi = createFakeDingTalkApi();
    const sentHosts = [];
    let sendSeq = 0;
    const gw = createGateway({
      dbPath: ':memory:',
      heartbeatMs: 0,
      logger: silent,
      dingtalkHub: {
        dbPath,
        dingtalkApi: fakeApi,
        allowedHosts: ['hr-a', 'hr-default-c'],
        defaultHostId: 'hr-default-c',
        pollIntervalMs: 8,
        retryIntervalMs: 0,
        isHostOnline: () => true,
        hostSupportsInternalDsh: () => true,
        dispatchInternalDshRequest: async (hostId, req) => {
          if (req.path === '/__dsh_bots/state') {
            return { status: 200, body: JSON.stringify({ bots: [{ id: `bot-${hostId}`, handle: 'zp', status: 'idle' }] }) };
          }
          if (req.path === '/__dsh_bots/send') {
            sendSeq += 1;
            sentHosts.push({ hostId, text: JSON.parse(req.body || '{}').text });
            return { status: 200, body: JSON.stringify({ ok: true, message: { id: `u-${sendSeq}`, thread: 'panel:s1' } }) };
          }
          if (req.path.startsWith('/__dsh_bots/messages')) {
            return {
              status: 200,
              body: JSON.stringify({
                items: [
                  { id: `u-${sendSeq}`, from: 'user', kind: 'user', thread: 'panel:s1', text: 'q' },
                  { id: `b-${sendSeq}`, from: `bot-${hostId}`, to: 'user', kind: 'reply', thread: 'panel:s1', text: '已收到' },
                ],
                threads: {},
              }),
            };
          }
          return { status: 404, body: '{}' };
        },
      },
    });
    gw.store.issue({ hostId: 'hr-a', label: 'HR-A' });
    gw.store.issue({ hostId: 'hr-default-c', label: 'HR-C' });

    try {
      await gw.dingtalkHub.processPendingDeliveries({ ignoreBackoff: true });
      // Event 1 MUST route to hr-a (NOT default hr-default-c!)
      assert.equal(sentHosts.length, 1);
      assert.equal(sentHosts[0].hostId, 'hr-a');
      assert.ok(sentHosts[0].text.includes('[DINGTALK_SCENE:interview_schedule]'));

      // Event 2 (received_at=0) MUST fail closed (legacy_horizon_unknown prompt), NEVER route to default hr-default-c!
      const ev2 = gw.dingtalkHub.store.db
        .prepare(`SELECT status, ask_horizon_sent_seq FROM dingtalk_inbound_events WHERE msg_id = 'r307-ev-2'`)
        .get();
      assert.equal(Number(ev2.ask_horizon_sent_seq), -1);
      assert.equal(ev2.status, 'legacy_horizon_unknown');
      assert.ok(!sentHosts.some((s) => s.hostId === 'hr-default-c'));
    } finally {
      await gw.close();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('REG-P1-R3-08: Migrated 1710716/b269dad disambiguation backfills displayed_max_sent_seq so picking option 2 (A) stays locked on A instead of reverting to B JD', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dt-r308-dis-seq-'));
  const dbPath = path.join(tmpDir, 'relay.sqlite');
  const t0 = Date.now() - 30_000;
  try {
    const raw = new DatabaseSync(dbPath);
    raw.exec(`
      CREATE TABLE dingtalk_outbound_asks (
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
      CREATE TABLE dingtalk_disambiguation_pending (
        channel_key TEXT PRIMARY KEY,
        msg_json TEXT NOT NULL,
        options_json TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      );
    `);
    raw
      .prepare(
        `INSERT INTO dingtalk_outbound_asks
          (ask_id, host_id, hr_label, channel_key, target_type, target_id, job_title, scene, questions_json, sent_at, status)
         VALUES ('ask-r308-a', 'hr-a', 'HR-A', 'dm:staff-308', 'dm', 'staff-308', '岗位A', 'interview_schedule', '["约面"]', ?, 'open')`,
      )
      .run(t0);
    raw
      .prepare(
        `INSERT INTO dingtalk_outbound_asks
          (ask_id, host_id, hr_label, channel_key, target_type, target_id, job_title, scene, questions_json, sent_at, status)
         VALUES ('ask-r308-b', 'hr-b', 'HR-B', 'dm:staff-308', 'dm', 'staff-308', '岗位B', 'jd_clarify', '["JD"]', ?, 'open')`,
      )
      .run(t0 + 1000);
    // Legacy 1710716 disambiguation row listing [B (index 1), A (index 2)] with NO sentSeq!
    raw
      .prepare(
        `INSERT INTO dingtalk_disambiguation_pending (channel_key, msg_json, options_json, created_at, expires_at)
         VALUES ('dm:staff-308', ?, ?, ?, ?)`,
      )
      .run(
        JSON.stringify({ msgId: 'old-m1', hmStaffId: 'staff-308', hmName: '面试官', text: '周四上午可以' }),
        JSON.stringify([
          { index: 1, hostId: 'hr-b', hrLabel: 'HR-B', askId: 'ask-r308-b', jobTitle: '岗位B', scene: 'jd_clarify' },
          { index: 2, hostId: 'hr-a', hrLabel: 'HR-A', askId: 'ask-r308-a', jobTitle: '岗位A', scene: 'interview_schedule' },
        ]),
        t0 + 2000,
        Date.now() + 600_000,
      );
    raw.close();

    const fakeApi = createFakeDingTalkApi();
    const sentCalls = [];
    let sendSeq = 0;
    const gw = createGateway({
      dbPath: ':memory:',
      heartbeatMs: 0,
      logger: silent,
      dingtalkHub: {
        dbPath,
        dingtalkApi: fakeApi,
        allowedHosts: ['hr-a', 'hr-b'],
        pollIntervalMs: 8,
        retryIntervalMs: 0,
        isHostOnline: () => true,
        hostSupportsInternalDsh: () => true,
        dispatchInternalDshRequest: async (hostId, req) => {
          if (req.path === '/__dsh_bots/state') {
            return { status: 200, body: JSON.stringify({ bots: [{ id: `bot-${hostId}`, handle: 'zp', status: 'idle' }] }) };
          }
          if (req.path === '/__dsh_bots/send') {
            sendSeq += 1;
            const body = JSON.parse(req.body || '{}');
            sentCalls.push({ hostId, text: body.text, replyTo: body.replyTo || '' });
            return { status: 200, body: JSON.stringify({ ok: true, message: { id: `u-${sendSeq}`, thread: 'panel:s1' } }) };
          }
          if (req.path.startsWith('/__dsh_bots/messages')) {
            return {
              status: 200,
              body: JSON.stringify({
                items: [
                  { id: `u-${sendSeq}`, from: 'user', kind: 'user', thread: 'panel:s1', text: 'q' },
                  { id: `b-${sendSeq}`, from: `bot-${hostId}`, to: 'user', kind: 'reply', thread: 'panel:s1', text: '收到' },
                ],
                threads: {},
              }),
            };
          }
          return { status: 404, body: '{}' };
        },
      },
    });
    gw.store.issue({ hostId: 'hr-a', label: 'HR-A' });
    gw.store.issue({ hostId: 'hr-b', label: 'HR-B' });

    try {
      const migratedDis = gw.dingtalkHub.store.getDisambiguationState('dm:staff-308', 'staff-308');
      assert.equal(migratedDis.state, 'active');
      assert.equal(migratedDis.record.displayedMaxSentSeq, 2);

      // User picks "2" (A: interview_schedule) -> delivered to hr-a with confirmedSentSeq=2
      await gw.dingtalkHub.processIncomingMessage(
        extractDingTalkCallbackMessage({
          msgId: 'r308-pick-2',
          conversationType: '1',
          conversationId: 'cid-308',
          senderStaffId: 'staff-308',
          senderNick: '面试官',
          msgtype: 'text',
          text: { content: '2' },
        }),
      );
      assert.equal(sentCalls.length, 1);
      assert.equal(sentCalls[0].hostId, 'hr-a');
      assert.ok(sentCalls[0].text.includes('[DINGTALK_SCENE:interview_schedule]'));

      // Follow-up "改下午" while B is still open -> MUST stay on hr-a interview_schedule (NEVER revert to hr-b jd_clarify!)
      await gw.dingtalkHub.processIncomingMessage(
        extractDingTalkCallbackMessage({
          msgId: 'r308-follow',
          conversationType: '1',
          conversationId: 'cid-308',
          senderStaffId: 'staff-308',
          senderNick: '面试官',
          msgtype: 'text',
          text: { content: '改下午' },
        }),
      );
      assert.equal(sentCalls.length, 2);
      assert.equal(sentCalls[1].hostId, 'hr-a');
      assert.ok(sentCalls[1].text.includes('[DINGTALK_SCENE:interview_schedule]'));
      assert.ok(!sentCalls[1].text.includes('[DINGTALK_SCENE:jd_clarify]'));
    } finally {
      await gw.close();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('REG-P1-R3-09: Failed old B/A disambiguation prompt is atomically superseded when resolved/replaced by C/A and NEVER redelivered late', async () => {
  const fakeApi = createFakeDingTalkApi();
  let failNextPrompt = true;
  const origSendDm = fakeApi.sendDirectMarkdown.bind(fakeApi);
  fakeApi.sendDirectMarkdown = async (p) => {
    if (failNextPrompt && p.markdown.includes('岗位B（HR-B）')) {
      failNextPrompt = false;
      throw new Error('DINGTALK_TRANSIENT_500');
    }
    return origSendDm(p);
  };

  let sendSeq = 0;
  const gw = createGateway({
    dbPath: ':memory:',
    heartbeatMs: 0,
    logger: silent,
    dingtalkHub: {
      dingtalkApi: fakeApi,
      allowedHosts: ['hr-a', 'hr-b', 'hr-c'],
      pollIntervalMs: 8,
      retryIntervalMs: 0,
      retryBaseDelayMs: 0,
      isHostOnline: () => true,
      hostSupportsInternalDsh: () => true,
      dispatchInternalDshRequest: async (hostId, req) => {
        if (req.path === '/__dsh_bots/state') {
          return { status: 200, body: JSON.stringify({ bots: [{ id: `bot-${hostId}`, handle: 'zp', status: 'idle' }] }) };
        }
        if (req.path === '/__dsh_bots/send') {
          sendSeq += 1;
          return { status: 200, body: JSON.stringify({ ok: true, message: { id: `u-${sendSeq}`, thread: 'panel:s1' } }) };
        }
        if (req.path.startsWith('/__dsh_bots/messages')) {
          return {
            status: 200,
            body: JSON.stringify({
              items: [
                { id: `u-${sendSeq}`, from: 'user', kind: 'user', thread: 'panel:s1', text: 'q' },
                { id: `b-${sendSeq}`, from: `bot-${hostId}`, to: 'user', kind: 'reply', thread: 'panel:s1', text: '收到' },
              ],
              threads: {},
            }),
          };
        }
        return { status: 404, body: '{}' };
      },
    },
  });
  gw.store.issue({ hostId: 'hr-a', label: 'HR-A' });
  gw.store.issue({ hostId: 'hr-b', label: 'HR-B' });
  gw.store.issue({ hostId: 'hr-c', label: 'HR-C' });

  try {
    const store = gw.dingtalkHub.store;
    store.recordOutboundAsk({
      askId: 'ask-aa309001',
      hostId: 'hr-a',
      hrLabel: 'HR-A',
      channelKey: 'dm:staff-309',
      targetType: 'dm',
      targetId: 'staff-309',
      jobTitle: '岗位A',
      scene: 'interview_schedule',
      questions: ['QA'],
    });
    store.recordOutboundAsk({
      askId: 'ask-bb309002',
      hostId: 'hr-b',
      hrLabel: 'HR-B',
      channelKey: 'dm:staff-309',
      targetType: 'dm',
      targetId: 'staff-309',
      jobTitle: '岗位B',
      scene: 'screening_reminder',
      questions: ['QB'],
    });

    // 1. Trigger B/A disambiguation -> prompt send fails and enters dingtalk_pending_prompts (v1)
    const r1 = await gw.dingtalkHub.processIncomingMessage(
      extractDingTalkCallbackMessage({
        msgId: 'r309-m1',
        conversationType: '1',
        conversationId: 'cid-309',
        senderStaffId: 'staff-309',
        senderNick: '面试官',
        msgtype: 'text',
        text: { content: '明天下午方便' },
      }),
    );
    assert.equal(r1.status, 'disambiguation_prompted');
    assert.equal(r1.promptPendingAck, true);
    const oldPromptId = r1.promptId;

    // 2. User resolves via explicit #ask-bb309002 -> atomically supersedes old B/A prompt!
    await gw.dingtalkHub.processIncomingMessage(
      extractDingTalkCallbackMessage({
        msgId: 'r309-m2',
        conversationType: '1',
        conversationId: 'cid-309',
        senderStaffId: 'staff-309',
        senderNick: '面试官',
        msgtype: 'text',
        text: { content: '#ask-bb309002 确认给B' },
      }),
    );
    const oldPromptAfterResolve = store.db
      .prepare(`SELECT status FROM dingtalk_pending_prompts WHERE prompt_id = ?`)
      .get(oldPromptId);
    assert.equal(oldPromptAfterResolve.status, 'superseded');

    // 3. New asks C & D arrive -> user triggers new C/D disambiguation (v2) whose prompt succeeds
    store.recordOutboundAsk({
      askId: 'ask-cc309003',
      hostId: 'hr-c',
      hrLabel: 'HR-C',
      channelKey: 'dm:staff-309',
      targetType: 'dm',
      targetId: 'staff-309',
      jobTitle: '岗位C',
      scene: 'interview_schedule',
      questions: ['QC'],
    });
    store.recordOutboundAsk({
      askId: 'ask-dd309004',
      hostId: 'hr-a',
      hrLabel: 'HR-A',
      channelKey: 'dm:staff-309',
      targetType: 'dm',
      targetId: 'staff-309',
      jobTitle: '岗位D',
      scene: 'general_notice',
      questions: ['QD'],
    });
    const r3 = await gw.dingtalkHub.processIncomingMessage(
      extractDingTalkCallbackMessage({
        msgId: 'r309-m3',
        conversationType: '1',
        conversationId: 'cid-309',
        senderStaffId: 'staff-309',
        senderNick: '面试官',
        msgtype: 'text',
        text: { content: '周五可以' },
      }),
    );
    assert.equal(r3.status, 'disambiguation_prompted');
    assert.ok(!r3.promptPendingAck);

    // 4. Retry pending prompts -> old B/A prompt MUST NEVER be sent!
    const retry = await gw.dingtalkHub.processPendingDeliveries({ ignoreBackoff: true });
    assert.equal(retry.promptsDelivered, 0);
    assert.ok(!fakeApi.sentDms.some((d) => d.markdown.includes('岗位B（HR-B）')));
    assert.ok(fakeApi.sentDms.some((d) => d.markdown.includes('岗位C（HR-C）')));
  } finally {
    await gw.close();
  }
});

test('REG-P1-R3-10: Unrelated explicit #C during active A/B disambiguation delivers ONLY #C text to C and keeps A/B pending buffer intact', async () => {
  const fakeApi = createFakeDingTalkApi();
  const sentCalls = [];
  let sendSeq = 0;

  const gw = createGateway({
    dbPath: ':memory:',
    heartbeatMs: 0,
    logger: silent,
    dingtalkHub: {
      dingtalkApi: fakeApi,
      allowedHosts: ['hr-a', 'hr-b', 'hr-c'],
      pollIntervalMs: 8,
      retryIntervalMs: 0,
      isHostOnline: () => true,
      hostSupportsInternalDsh: () => true,
      dispatchInternalDshRequest: async (hostId, req) => {
        if (req.path === '/__dsh_bots/state') {
          return { status: 200, body: JSON.stringify({ bots: [{ id: `bot-${hostId}`, handle: 'zp', status: 'idle' }] }) };
        }
        if (req.path === '/__dsh_bots/send') {
          sendSeq += 1;
          sentCalls.push({ hostId, text: JSON.parse(req.body || '{}').text });
          return { status: 200, body: JSON.stringify({ ok: true, message: { id: `u-${sendSeq}`, thread: 'panel:s1' } }) };
        }
        if (req.path.startsWith('/__dsh_bots/messages')) {
          return {
            status: 200,
            body: JSON.stringify({
              items: [
                { id: `u-${sendSeq}`, from: 'user', kind: 'user', thread: 'panel:s1', text: 'q' },
                { id: `b-${sendSeq}`, from: `bot-${hostId}`, to: 'user', kind: 'reply', thread: 'panel:s1', text: '收到' },
              ],
              threads: {},
            }),
          };
        }
        return { status: 404, body: '{}' };
      },
    },
  });
  gw.store.issue({ hostId: 'hr-a', label: 'HR-A' });
  gw.store.issue({ hostId: 'hr-b', label: 'HR-B' });
  gw.store.issue({ hostId: 'hr-c', label: 'HR-C' });

  try {
    const store = gw.dingtalkHub.store;
    store.recordOutboundAsk({
      askId: 'ask-aa310001',
      hostId: 'hr-a',
      hrLabel: 'HR-A',
      channelKey: 'dm:staff-310',
      targetType: 'dm',
      targetId: 'staff-310',
      jobTitle: '岗位A',
      scene: 'interview_schedule',
      questions: ['QA'],
    });
    store.recordOutboundAsk({
      askId: 'ask-bb310002',
      hostId: 'hr-b',
      hrLabel: 'HR-B',
      channelKey: 'dm:staff-310',
      targetType: 'dm',
      targetId: 'staff-310',
      jobTitle: '岗位B',
      scene: 'screening_reminder',
      questions: ['QB'],
    });

    // 1. User starts A/B disambiguation with buffered message
    const r1 = await gw.dingtalkHub.processIncomingMessage(
      extractDingTalkCallbackMessage({
        msgId: 'r310-m1',
        conversationType: '1',
        conversationId: 'cid-310',
        senderStaffId: 'staff-310',
        senderNick: '面试官',
        msgtype: 'text',
        text: { content: 'AB专属敏感原话：周四下午可以' },
      }),
    );
    assert.equal(r1.status, 'disambiguation_prompted');

    // 2. Unrelated HR C sends ask-cc310003
    store.recordOutboundAsk({
      askId: 'ask-cc310003',
      hostId: 'hr-c',
      hrLabel: 'HR-C',
      channelKey: 'dm:staff-310',
      targetType: 'dm',
      targetId: 'staff-310',
      jobTitle: '岗位C',
      scene: 'general_notice',
      questions: ['QC'],
    });

    // 3. User sends explicit #ask-cc310003 while A/B disambiguation is still pending!
    await gw.dingtalkHub.processIncomingMessage(
      extractDingTalkCallbackMessage({
        msgId: 'r310-m2',
        conversationType: '1',
        conversationId: 'cid-310',
        senderStaffId: 'staff-310',
        senderNick: '面试官',
        msgtype: 'text',
        text: { content: '#ask-cc310003 C的独立回复' },
      }),
    );
    assert.equal(sentCalls.length, 1);
    assert.equal(sentCalls[0].hostId, 'hr-c');
    assert.ok(sentCalls[0].text.includes('C的独立回复'));
    assert.ok(
      !sentCalls[0].text.includes('AB专属敏感原话'),
      'Unrelated #C MUST NOT receive buffered A/B text!',
    );

    // A/B disambiguation MUST still be active & intact!
    const stillPending = store.getDisambiguationState('dm:staff-310', 'staff-310');
    assert.equal(stillPending.state, 'active');
    assert.equal(stillPending.record.messages.length, 1);
    assert.ok(stillPending.record.messages[0].text.includes('AB专属敏感原话'));

    // 4. User now replies "1" -> consumes A/B disambiguation and delivers buffered A/B text cleanly!
    await gw.dingtalkHub.processIncomingMessage(
      extractDingTalkCallbackMessage({
        msgId: 'r310-m3',
        conversationType: '1',
        conversationId: 'cid-310',
        senderStaffId: 'staff-310',
        senderNick: '面试官',
        msgtype: 'text',
        text: { content: '1' },
      }),
    );
    assert.equal(sentCalls.length, 2);
    assert.equal(sentCalls[1].hostId, 'hr-b');
    assert.ok(sentCalls[1].text.includes('AB专属敏感原话'));
    assert.equal(store.getDisambiguationState('dm:staff-310', 'staff-310').state, 'none');
  } finally {
    await gw.close();
  }
});

test('REG-P0-R4-01: Draining lease probe fails closed on /state 502 AND timeout with partial reply while still running keeps lease draining (NEVER releases)', async () => {
  const fakeApi = createFakeDingTalkApi();
  const cardStreams = [];
  fakeApi.createAndDeliverAiCard = async (p) => ({ ok: true, outTrackId: `card-${p.staffId}` });
  fakeApi.markAiCardInputing = async () => ({ ok: true });
  fakeApi.streamAiCard = async (p) => {
    cardStreams.push(p);
    return { ok: true };
  };
  fakeApi.finalizeAiCard = async () => ({ ok: true });

  const timeline = [];
  let postCount = 0;
  let stateMode = 'idle'; // 'idle' | 'running' | '502'

  const gw = createGateway({
    dbPath: ':memory:',
    heartbeatMs: 0,
    logger: silent,
    dingtalkHub: {
      dingtalkApi: fakeApi,
      aiCardTemplateId: 'tpl.schema',
      allowedHosts: ['hr-zhupeng-mac'],
      defaultHostId: 'hr-zhupeng-mac',
      pollIntervalMs: 8,
      replyTimeoutMs: 35,
      retryIntervalMs: 0,
      retryBaseDelayMs: 0,
      isHostOnline: () => true,
      hostSupportsInternalDsh: () => true,
      dispatchInternalDshRequest: async (_hostId, req) => {
        if (req.path === '/__dsh_bots/state') {
          if (stateMode === '502') {
            return { status: 502, body: 'Bad Gateway' };
          }
          return { status: 200, body: JSON.stringify({ bots: [{ id: 'bot-zp', handle: 'zp', status: stateMode }] }) };
        }
        if (req.path === '/__dsh_bots/send') {
          postCount += 1;
          const body = JSON.parse(req.body || '{}');
          const id = postCount === 1 ? 'r401-u-jia' : 'r401-u-yi';
          timeline.push({ id, from: 'user', kind: 'user', thread: 'panel:s1', text: body.text });
          if (postCount === 1) {
            stateMode = 'running';
            // Partial intermediate stage message while bot is STILL running!
            timeline.push({
              id: 'r401-b-jia-stage1',
              from: 'bot-zp',
              to: 'user',
              kind: 'reply',
              thread: 'panel:s1',
              text: '甲的阶段回复1',
            });
          } else {
            timeline.push({
              id: 'r401-b-yi',
              from: 'bot-zp',
              to: 'user',
              kind: 'reply',
              thread: 'panel:s1',
              text: '乙的专属答复',
            });
          }
          return { status: 200, body: JSON.stringify({ ok: true, sessionId: 's1', message: { id, thread: 'panel:s1' } }) };
        }
        if (req.path.startsWith('/__dsh_bots/messages')) {
          return { status: 200, body: JSON.stringify({ items: timeline.map((x) => ({ ...x })), threads: {} }) };
        }
        return { status: 404, body: '{}' };
      },
    },
  });
  gw.store.issue({ hostId: 'hr-zhupeng-mac', label: '朱鹏' });

  try {
    // 1. 甲 gets a partial reply while bot stays running until timeout -> lease MUST become 'draining' (NOT released!)
    await gw.dingtalkHub.processIncomingMessage(
      extractDingTalkCallbackMessage({
        msgId: 'r401-jia',
        conversationType: '1',
        conversationId: 'cid-jia',
        senderStaffId: 'staff-jia',
        senderNick: '甲',
        msgtype: 'text',
        text: { content: '甲的问题' },
      }),
    );
    assert.equal(postCount, 1);
    assert.equal(gw.dingtalkHub.store.getMainTimelineLease('hr-zhupeng-mac', 'bot-zp')?.state, 'draining');

    // 2. /state returns 502 while 甲's late final reply is pending -> MUST fail closed (lease stays 'draining', 0 POST for B!)
    stateMode = '502';
    const resB = await gw.dingtalkHub.processIncomingMessage(
      extractDingTalkCallbackMessage({
        msgId: 'r401-yi',
        conversationType: '1',
        conversationId: 'cid-yi',
        senderStaffId: 'staff-yi',
        senderNick: '乙',
        msgtype: 'text',
        text: { content: '乙的问题' },
      }),
    );
    assert.equal(resB.status, 'queued_timeline_lease');
    assert.equal(postCount, 1);
    assert.equal(gw.dingtalkHub.store.getMainTimelineLease('hr-zhupeng-mac', 'bot-zp')?.state, 'draining');

    // 3. 甲's late reply finishes and /state explicitly returns HTTP 200 idle -> lease drains, B excludes 甲's late reply, gets ONLY B's reply!
    timeline.push({
      id: 'r401-b-jia-late',
      from: 'bot-zp',
      to: 'user',
      kind: 'reply',
      thread: 'panel:s1',
      text: '甲的绝密迟到回复',
    });
    stateMode = 'idle';
    const flushed = await gw.dingtalkHub.processPendingDeliveries({ ignoreBackoff: true });
    assert.equal(flushed.leasesReleased, 1);
    assert.equal(flushed.flushed, 1);
    assert.equal(postCount, 2);
    assert.equal(gw.dingtalkHub.store.getDelivery(resB.deliveryId).replyText, '乙的专属答复');
    assert.ok(!cardStreams.some((c) => c.outTrackId === 'card-staff-yi' && String(c.content).includes('甲的绝密迟到回复')));
    assert.ok(!fakeApi.sentDms.some((d) => d.userIds.includes('staff-yi') && d.markdown.includes('甲的绝密迟到回复')));
  } finally {
    await gw.close();
  }
});

test('REG-P0-R4-02: Pre-POST busy gate blocks Turn-1 while HR is active AND POST pending:true race fails closed with ZERO HR internal reply leak', async () => {
  const fakeApi = createFakeDingTalkApi();
  const cardStreams = [];
  fakeApi.createAndDeliverAiCard = async (p) => ({ ok: true, outTrackId: `card-${p.staffId}` });
  fakeApi.markAiCardInputing = async () => ({ ok: true });
  fakeApi.streamAiCard = async (p) => {
    cardStreams.push(p);
    return { ok: true };
  };
  fakeApi.finalizeAiCard = async () => ({ ok: true });

  const timeline = [];
  let hrRunning = true;
  let postCount = 0;

  const gw = createGateway({
    dbPath: ':memory:',
    heartbeatMs: 0,
    logger: silent,
    dingtalkHub: {
      dingtalkApi: fakeApi,
      aiCardTemplateId: 'tpl.schema',
      allowedHosts: ['hr-zhupeng-mac'],
      defaultHostId: 'hr-zhupeng-mac',
      pollIntervalMs: 8,
      replyTimeoutMs: 60,
      retryIntervalMs: 0,
      retryBaseDelayMs: 0,
      isHostOnline: () => true,
      hostSupportsInternalDsh: () => true,
      dispatchInternalDshRequest: async (_hostId, req) => {
        if (req.path === '/__dsh_bots/state') {
          return {
            status: 200,
            body: JSON.stringify({ bots: [{ id: 'bot-zp', handle: 'zp', status: hrRunning ? 'running' : 'idle' }] }),
          };
        }
        if (req.path === '/__dsh_bots/send') {
          postCount += 1;
          const body = JSON.parse(req.body || '{}');
          // TOCTOU race: bot was idle 1ms earlier, HR sent a message concurrently -> POST returns message.pending=true,
          // and HR's internal reply lands & clears pending BEFORE Poll 1!
          timeline.push(
            { id: 'r402-u-ext', from: 'user', kind: 'user', thread: 'panel:s1', text: body.text, pending: false },
            { id: 'r402-b-hr-secret', from: 'bot-zp', to: 'user', kind: 'reply', thread: 'panel:s1', text: 'HR机密定薪方案50K' },
          );
          return {
            status: 200,
            body: JSON.stringify({
              ok: true,
              sessionId: 's1',
              message: { id: 'r402-u-ext', thread: 'panel:s1', pending: true },
            }),
          };
        }
        if (req.path.startsWith('/__dsh_bots/messages')) {
          return { status: 200, body: JSON.stringify({ items: timeline.map((x) => ({ ...x })), threads: {} }) };
        }
        return { status: 404, body: '{}' };
      },
    },
  });
  gw.store.issue({ hostId: 'hr-zhupeng-mac', label: '朱鹏' });

  try {
    // Layer 1: While HR is running on main timeline, external DM MUST NOT POST and MUST NOT burn attempts!
    const r1 = await gw.dingtalkHub.processIncomingMessage(
      extractDingTalkCallbackMessage({
        msgId: 'r402-ext-1',
        conversationType: '1',
        conversationId: 'cid-402',
        senderStaffId: 'staff-402',
        senderNick: '面试官',
        msgtype: 'text',
        text: { content: '请问面试时间' },
      }),
    );
    assert.equal(r1.status, 'queued_timeline_lease');
    assert.equal(postCount, 0);
    assert.equal(gw.dingtalkHub.store.getDelivery(r1.deliveryId).attempts, 0);
    assert.equal(gw.dingtalkHub.store.getMainTimelineLease('hr-zhupeng-mac', 'bot-zp'), null);

    // Layer 2: Bot briefly looks idle -> POST triggers TOCTOU race (returns pending:true) -> HR internal reply lands before Poll 1!
    // MUST fail closed (`unattributable_blocked`) with ZERO bytes streamed or sent to external interviewer!
    hrRunning = false;
    await gw.dingtalkHub.processPendingDeliveries({ ignoreBackoff: true });
    assert.equal(postCount, 1);
    const dlv = gw.dingtalkHub.store.getDelivery(r1.deliveryId);
    assert.equal(dlv.sentPendingOnPost, true);
    assert.equal(dlv.status, 'unattributable_blocked');
    assert.ok(!cardStreams.some((c) => String(c.content || '').includes('HR机密定薪方案50K')));
    assert.ok(!fakeApi.sentDms.some((d) => d.markdown.includes('HR机密定薪方案50K')));
  } finally {
    await gw.close();
  }
});

test('REG-P0-R4-03: Upgrading 6ce058f DB migrates dingtalk_main_timeline_barriers to draining lease and blocks unfinished require_explicit_reply_to=1 rows', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dt-r403-6ce058f-'));
  const dbPath = path.join(tmpDir, 'relay.sqlite');
  try {
    const raw = new DatabaseSync(dbPath);
    raw.exec(`
      CREATE TABLE dingtalk_main_timeline_barriers (
        host_id TEXT NOT NULL,
        bot_id TEXT NOT NULL,
        blocking_delivery_id TEXT NOT NULL,
        blocking_sent_msg_id TEXT NOT NULL DEFAULT '',
        blocking_thread TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL,
        PRIMARY KEY (host_id, bot_id)
      );
      CREATE TABLE dingtalk_pending_deliveries (
        delivery_id TEXT PRIMARY KEY,
        inbound_seq INTEGER NOT NULL DEFAULT 0,
        host_id TEXT NOT NULL,
        channel_key TEXT NOT NULL,
        msg_id TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        envelope_text TEXT NOT NULL,
        scene TEXT NOT NULL DEFAULT 'general_notice',
        job_title TEXT NOT NULL DEFAULT '',
        topic_root_id TEXT NOT NULL DEFAULT '',
        ask_id TEXT NOT NULL DEFAULT '',
        bot_id TEXT NOT NULL DEFAULT '',
        sent_msg_id TEXT NOT NULL DEFAULT '',
        sent_thread TEXT NOT NULL DEFAULT '',
        using_existing_topic INTEGER NOT NULL DEFAULT 0,
        require_explicit_reply_to INTEGER NOT NULL DEFAULT 0,
        reply_msg_id TEXT NOT NULL DEFAULT '',
        reply_text TEXT NOT NULL DEFAULT '',
        offline_notified INTEGER NOT NULL DEFAULT 0,
        claim_token TEXT NOT NULL DEFAULT '',
        claimed_at INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        next_retry_at INTEGER NOT NULL DEFAULT 0,
        attempts INTEGER NOT NULL DEFAULT 0,
        max_attempts INTEGER NOT NULL DEFAULT 20,
        last_error TEXT NOT NULL DEFAULT '',
        delivered_at INTEGER,
        status TEXT NOT NULL DEFAULT 'pending'
      );
    `);
    raw
      .prepare(
        `INSERT INTO dingtalk_main_timeline_barriers (host_id, bot_id, blocking_delivery_id, blocking_sent_msg_id, blocking_thread, created_at)
         VALUES ('hr-zhupeng-mac', 'bot-zp', 'dlv-jia-old', 'u-jia-old', 'panel:s1', ?)`,
      )
      .run(Date.now() - 5000);
    raw
      .prepare(
        `INSERT INTO dingtalk_pending_deliveries
          (delivery_id, inbound_seq, host_id, channel_key, msg_id, payload_json, envelope_text, bot_id, sent_msg_id, sent_thread, using_existing_topic, require_explicit_reply_to, created_at, status)
         VALUES ('dlv-yi-old', 2, 'hr-zhupeng-mac', 'dm:staff-yi', 'm-yi', ?, 'env', 'bot-zp', 'u-yi-old', 'panel:s1', 0, 1, ?, 'awaiting_reply')`,
      )
      .run(
        JSON.stringify({ channelKey: 'dm:staff-yi', conversationType: 'dm', conversationId: 'cid-yi', hmStaffId: 'staff-yi' }),
        Date.now() - 2000,
      );
    raw.close();

    const fakeApi = createFakeDingTalkApi();
    const gw = createGateway({
      dbPath: ':memory:',
      heartbeatMs: 0,
      logger: silent,
      dingtalkHub: {
        dbPath,
        dingtalkApi: fakeApi,
        allowedHosts: ['hr-zhupeng-mac'],
        retryIntervalMs: 0,
        isHostOnline: () => true,
        hostSupportsInternalDsh: () => true,
        dispatchInternalDshRequest: async (_hostId, req) => {
          if (req.path === '/__dsh_bots/state') {
            return { status: 200, body: JSON.stringify({ bots: [{ id: 'bot-zp', handle: 'zp', status: 'idle' }] }) };
          }
          return {
            status: 200,
            body: JSON.stringify({
              items: [
                { id: 'u-jia-old', from: 'user', kind: 'user', thread: 'panel:s1', text: '甲问' },
                { id: 'u-yi-old', from: 'user', kind: 'user', thread: 'panel:s1', text: '乙问' },
                { id: 'b-jia-late', from: 'bot-zp', to: 'user', kind: 'reply', thread: 'panel:s1', text: '甲的绝密迟答' },
              ],
              threads: {},
            }),
          };
        },
      },
    });
    gw.store.issue({ hostId: 'hr-zhupeng-mac', label: '朱鹏' });

    try {
      const store = gw.dingtalkHub.store;
      // 1. Old barrier migrated into draining lease & old table dropped
      const migratedLease = store.getMainTimelineLease('hr-zhupeng-mac', 'bot-zp');
      assert.equal(migratedLease?.state, 'draining');
      assert.equal(migratedLease?.ownerDeliveryId, 'dlv-jia-old');
      assert.equal(
        store.db.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name='dingtalk_main_timeline_barriers'`).get(),
        undefined,
      );

      // 2. Legacy require_explicit_reply_to=1 unfinished delivery immediately blocked (unattributable_blocked)
      assert.equal(store.getDelivery('dlv-yi-old')?.status, 'unattributable_blocked');

      // 3. Reconnect & flush NEVER sends 甲's late reply to 乙!
      await gw.dingtalkHub.onHostConnected('hr-zhupeng-mac');
      assert.ok(!fakeApi.sentDms.some((d) => d.markdown.includes('甲的绝密迟答')));
    } finally {
      await gw.close();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('REG-P1-R4-04: Deduplicated b269dad duplicate rows transition to terminal status=deduped_migration so reconnect NEVER re-POSTs or re-ACKs them', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dt-r404-dedup-status-'));
  const dbPath = path.join(tmpDir, 'relay.sqlite');
  try {
    const raw = new DatabaseSync(dbPath);
    raw.exec(`
      CREATE TABLE dingtalk_pending_deliveries (
        delivery_id TEXT PRIMARY KEY,
        inbound_seq INTEGER NOT NULL DEFAULT 0,
        host_id TEXT NOT NULL,
        channel_key TEXT NOT NULL,
        msg_id TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        envelope_text TEXT NOT NULL,
        scene TEXT NOT NULL DEFAULT 'general_notice',
        job_title TEXT NOT NULL DEFAULT '',
        topic_root_id TEXT NOT NULL DEFAULT '',
        ask_id TEXT NOT NULL DEFAULT '',
        bot_id TEXT NOT NULL DEFAULT '',
        sent_msg_id TEXT NOT NULL DEFAULT '',
        sent_thread TEXT NOT NULL DEFAULT '',
        using_existing_topic INTEGER NOT NULL DEFAULT 0,
        reply_msg_id TEXT NOT NULL DEFAULT '',
        reply_text TEXT NOT NULL DEFAULT '',
        offline_notified INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        next_retry_at INTEGER NOT NULL DEFAULT 0,
        attempts INTEGER NOT NULL DEFAULT 0,
        max_attempts INTEGER NOT NULL DEFAULT 20,
        last_error TEXT NOT NULL DEFAULT '',
        delivered_at INTEGER,
        status TEXT NOT NULL DEFAULT 'pending'
      );
    `);
    const ins = raw.prepare(
      `INSERT INTO dingtalk_pending_deliveries
        (delivery_id, inbound_seq, host_id, channel_key, msg_id, payload_json, envelope_text, reply_text, created_at, status)
       VALUES (?, 9, 'hr-zhupeng-mac', 'dm:staff-9', 'm-9', ?, 'env', ?, ?, ?)`,
    );
    const payloadJson = JSON.stringify({ channelKey: 'dm:staff-9', conversationType: 'dm', conversationId: 'c-9', hmStaffId: 'staff-9' });
    ins.run('dlv-9-winner', payloadJson, '已送达', Date.now() - 3000, 'completed');
    ins.run('dlv-9-dup-pending', payloadJson, '', Date.now() - 2000, 'pending');
    ins.run('dlv-9-dup-ack', payloadJson, '重复回执', Date.now() - 1000, 'awaiting_dingtalk_ack');
    raw.close();

    const fakeApi = createFakeDingTalkApi();
    let dshCalls = 0;
    const gw = createGateway({
      dbPath: ':memory:',
      heartbeatMs: 0,
      logger: silent,
      dingtalkHub: {
        dbPath,
        dingtalkApi: fakeApi,
        allowedHosts: ['hr-zhupeng-mac'],
        retryIntervalMs: 0,
        isHostOnline: () => true,
        hostSupportsInternalDsh: () => true,
        dispatchInternalDshRequest: async () => {
          dshCalls += 1;
          return { status: 200, body: '{}' };
        },
      },
    });
    gw.store.issue({ hostId: 'hr-zhupeng-mac', label: '朱鹏' });

    try {
      const store = gw.dingtalkHub.store;
      assert.equal(store.getDelivery('dlv-9-winner')?.status, 'completed');
      assert.equal(store.getDelivery('dlv-9-dup-pending')?.status, 'deduped_migration');
      assert.equal(store.getDelivery('dlv-9-dup-ack')?.status, 'deduped_migration');
      assert.equal(store.countPendingDeliveries('hr-zhupeng-mac'), 0);

      await gw.dingtalkHub.onHostConnected('hr-zhupeng-mac');
      assert.equal(dshCalls, 0, 'Archived duplicate pending row MUST NEVER be POSTed on reconnect!');
      assert.equal(fakeApi.sentDms.length, 0, 'Archived duplicate awaiting_dingtalk_ack row MUST NEVER be re-sent!');
    } finally {
      await gw.close();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('REG-P1-R4-05: agent.mjs NEVER caches HTTP 200 { ok: false } responses and purges dirty cached entries on startup', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dt-r405-agent-okfalse-'));
  const idempFile = path.join(tmpDir, 'relay-delivery-idempotency.json');

  // Pre-seed disk cache with a dirty HTTP 200 { ok: false } entry AND a missing-id entry!
  fs.writeFileSync(
    idempFile,
    JSON.stringify({
      version: 1,
      entries: {
        'dlv-dirty-disk': {
          createdAt: Date.now() - 1000,
          expiresAt: Date.now() + 60_000,
          frame: { status: 200, headers: {}, body: JSON.stringify({ ok: false, reason: 'stale_dirty_error' }) },
        },
        'dlv-no-msgid': {
          createdAt: Date.now() - 1000,
          expiresAt: Date.now() + 60_000,
          frame: { status: 200, headers: {}, body: JSON.stringify({ ok: true }) },
        },
      },
    }),
    'utf8',
  );

  let sendCountLive = 0;
  let sendCountDisk = 0;
  const mockDshServer = createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    if (url.pathname === '/__dsh_bots/send' && req.method === 'POST') {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
        if (String(body.text).includes('dlv-live-okfalse')) {
          sendCountLive += 1;
          if (sendCountLive === 1) {
            // DSH 0.24.2 HTTP 200 business error!
            res.writeHead(200, { 'content-type': 'application/json' });
            return res.end(JSON.stringify({ ok: false, reason: 'transient_bot_error' }));
          }
          res.writeHead(200, { 'content-type': 'application/json' });
          return res.end(JSON.stringify({ ok: true, message: { id: 'u-live-recovered-2' } }));
        }
        sendCountDisk += 1;
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ ok: true, message: { id: 'u-disk-recovered-1' } }));
      });
      return;
    }
    res.writeHead(404);
    res.end('{}');
  });
  await new Promise((r) => mockDshServer.listen(0, '127.0.0.1', r));
  const localPort = mockDshServer.address().port;

  const gw = createGateway({ dbPath: ':memory:', heartbeatMs: 0, logger: silent });
  const { port: gwPort } = await gw.listen(0, '127.0.0.1');
  const issued = gw.store.issue({ hostId: 'hr-r405', label: 'R405' });
  let agent = null;

  try {
    agent = createTunnelAgent({
      gatewayWsUrl: `ws://127.0.0.1:${gwPort}/agent/connect`,
      hostId: issued.hostId,
      hostSecret: issued.secret,
      localBridgeMode: true,
      liveMobileMetaResolver: () => ({ port: localPort, token: 'tok-r405' }),
      deliveryIdempotencyFile: idempFile,
      logger: silent,
      reconnectBaseMs: 50,
    });
    agent.start();
    await new Promise((r) => setTimeout(r, 80));

    // 1. Live HTTP 200 { ok: false } MUST NOT be cached; 2nd attempt hits real DSH and succeeds!
    const livePayload = JSON.stringify({
      to: 'bot-zp',
      text: '[DINGTALK_HM_SESSION]\n[DINGTALK_DELIVERY_ID:dlv-live-okfalse]\n测试',
    });
    const r1 = await gw.dispatchInternalDshRequest(issued.hostId, {
      method: 'POST',
      path: '/__dsh_bots/send',
      body: livePayload,
      timeoutMs: 3000,
    });
    assert.equal(JSON.parse(r1.body).ok, false);
    assert.equal(sendCountLive, 1);

    const r2 = await gw.dispatchInternalDshRequest(issued.hostId, {
      method: 'POST',
      path: '/__dsh_bots/send',
      body: livePayload,
      timeoutMs: 3000,
    });
    assert.equal(JSON.parse(r2.body).ok, true);
    assert.equal(JSON.parse(r2.body).message.id, 'u-live-recovered-2');
    assert.equal(sendCountLive, 2);

    // 3rd attempt replays verified success from cache (0 extra POST!)
    const r3 = await gw.dispatchInternalDshRequest(issued.hostId, {
      method: 'POST',
      path: '/__dsh_bots/send',
      body: livePayload,
      timeoutMs: 3000,
    });
    assert.equal(JSON.parse(r3.body).message.id, 'u-live-recovered-2');
    assert.equal(sendCountLive, 2);

    // 2. Dirty disk entry 'dlv-dirty-disk' was purged on startup -> hits real DSH and succeeds!
    const diskPayload = JSON.stringify({
      to: 'bot-zp',
      text: '[DINGTALK_HM_SESSION]\n[DINGTALK_DELIVERY_ID:dlv-dirty-disk]\n测试脏缓存清理',
    });
    const rDisk = await gw.dispatchInternalDshRequest(issued.hostId, {
      method: 'POST',
      path: '/__dsh_bots/send',
      body: diskPayload,
      timeoutMs: 3000,
    });
    assert.equal(JSON.parse(rDisk.body).ok, true);
    assert.equal(JSON.parse(rDisk.body).message.id, 'u-disk-recovered-1');
    assert.equal(sendCountDisk, 1);
  } finally {
    agent?.stop();
    await gw.close();
    await new Promise((r) => mockDshServer.close(() => r()));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('REG-P1-R4-06: Restarting already-upgraded DB preserves legitimate ask_horizon_sent_seq=0 frozen during B sending reservation (NEVER misroutes A follow-up to B)', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dt-r406-horizon0-'));
  const dbPath = path.join(tmpDir, 'relay.sqlite');
  const t1 = Date.now() - 20_000;
  const t2 = t1 + 2000;
  const t3 = t1 + 5000;

  try {
    // Phase 1: Already-upgraded Hub instance
    const gw1 = createGateway({
      dbPath: ':memory:',
      heartbeatMs: 0,
      logger: silent,
      dingtalkHub: {
        dbPath,
        dingtalkApi: createFakeDingTalkApi(),
        allowedHosts: ['hr-a', 'hr-b'],
        retryIntervalMs: 0,
      },
    });
    const store1 = gw1.dingtalkHub.store;
    // Sticky session already exists on HR A (interview_schedule)
    store1.upsertSpeakerSession(
      {
        channelKey: 'dm:staff-r406',
        senderStaffId: 'staff-r406',
        conversationType: 'dm',
        conversationId: 'cid-r406',
        hmStaffId: 'staff-r406',
        hmName: '面试官',
        zpBotId: 'bot-hr-a',
        topicRootId: 'topic-a-iv',
        jobTitle: '岗位A',
        scene: 'interview_schedule',
        hostId: 'hr-a',
        activeAskId: 'ask-a-old',
        confirmedSentSeq: 0,
        inboundSeq: 1,
      },
      t1 - 5000,
    );

    // At T1: HR B reserves ask B (`status='sending'`, `sent_seq=0`)
    const resB = store1.reserveOutboundAskBatch({
      askId: 'ask-r406-b',
      hostId: 'hr-b',
      hrLabel: 'HR-B',
      targetType: 'dm',
      targetIds: ['staff-r406'],
      jobTitle: '岗位B',
      scene: 'jd_clarify',
      questions: ['B的JD问题'],
      cooldownMs: 600_000,
      nowMs: t1,
    });
    assert.equal(resB.ok, true);

    // At T2: Interviewer replies "改期到周五" for HR A while B is still `sending` -> legitimately freezes ask_horizon_sent_seq = 0!
    const rec = store1.recordInboundEvent(
      extractDingTalkCallbackMessage({
        msgId: 'r406-follow-a',
        conversationType: '1',
        conversationId: 'cid-r406',
        senderStaffId: 'staff-r406',
        senderNick: '面试官',
        msgtype: 'text',
        text: { content: '改期到周五' },
      }),
      t2,
    );
    assert.equal(rec.askHorizonSentSeq, 0);

    // At T3: B finishes sending (`status='open'`, `sent_seq=1`, `opened_at=T3`, `sent_at=T3`) -> then Gateway restarts!
    store1.finalizeOutboundAskReservation(resB.reservedAskIds, t3);
    await gw1.close();

    // Phase 2: Restart on same already-upgraded DB -> MUST preserve legitimate ask_horizon_sent_seq=0 and route to HR A (NEVER B!)
    const fakeApi2 = createFakeDingTalkApi();
    const sentTo = [];
    let sendSeq = 0;
    const gw2 = createGateway({
      dbPath: ':memory:',
      heartbeatMs: 0,
      logger: silent,
      dingtalkHub: {
        dbPath,
        dingtalkApi: fakeApi2,
        allowedHosts: ['hr-a', 'hr-b'],
        pollIntervalMs: 8,
        retryIntervalMs: 0,
        isHostOnline: () => true,
        hostSupportsInternalDsh: () => true,
        dispatchInternalDshRequest: async (hostId, req) => {
          if (req.path === '/__dsh_bots/state') {
            return { status: 200, body: JSON.stringify({ bots: [{ id: `bot-${hostId}`, handle: 'zp', status: 'idle' }] }) };
          }
          if (req.path === '/__dsh_bots/send') {
            sendSeq += 1;
            sentTo.push({ hostId, text: JSON.parse(req.body || '{}').text });
            return { status: 200, body: JSON.stringify({ ok: true, message: { id: `u-${sendSeq}`, thread: 'panel:s1' } }) };
          }
          if (req.path.startsWith('/__dsh_bots/messages')) {
            return {
              status: 200,
              body: JSON.stringify({
                items: [
                  { id: `u-${sendSeq}`, from: 'user', kind: 'user', thread: 'panel:s1', text: 'q' },
                  { id: `b-${sendSeq}`, from: `bot-${hostId}`, to: 'user', kind: 'reply', thread: 'panel:s1', text: '已改期' },
                ],
                threads: {},
              }),
            };
          }
          return { status: 404, body: '{}' };
        },
      },
    });
    gw2.store.issue({ hostId: 'hr-a', label: 'HR-A' });
    gw2.store.issue({ hostId: 'hr-b', label: 'HR-B' });

    try {
      const evRow = gw2.dingtalkHub.store.db
        .prepare(`SELECT ask_horizon_sent_seq FROM dingtalk_inbound_events WHERE msg_id = 'r406-follow-a'`)
        .get();
      assert.equal(Number(evRow.ask_horizon_sent_seq), 0, 'Already-upgraded legitimate horizon=0 MUST NOT be overwritten on restart!');

      await gw2.dingtalkHub.processPendingDeliveries({ ignoreBackoff: true });
      assert.equal(sentTo.length, 1);
      assert.equal(sentTo[0].hostId, 'hr-a', 'Follow-up frozen before B opened MUST route to HR A, NOT HR B!');
      assert.ok(sentTo[0].text.includes('[DINGTALK_SCENE:interview_schedule]'));
    } finally {
      await gw2.close();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('REG-P1-R4-07: Upgrading 6ce058f unversioned prompts supersedes stale B/A when closed AND rebuilds clean C/A prompt instead of binding B/A to C/A', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dt-r407-legacy-prompts-'));
  const dbPath = path.join(tmpDir, 'relay.sqlite');
  try {
    const raw = new DatabaseSync(dbPath);
    raw.exec(`
      CREATE TABLE dingtalk_disambiguation_pending (
        channel_key TEXT NOT NULL,
        sender_staff_id TEXT NOT NULL,
        sender_name TEXT NOT NULL DEFAULT '',
        messages_json TEXT NOT NULL,
        options_json TEXT NOT NULL,
        displayed_max_sent_seq INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        PRIMARY KEY (channel_key, sender_staff_id)
      );
      CREATE TABLE dingtalk_pending_prompts (
        prompt_id TEXT PRIMARY KEY,
        inbound_seq INTEGER NOT NULL DEFAULT 0,
        channel_key TEXT NOT NULL,
        msg_json TEXT NOT NULL,
        title TEXT NOT NULL DEFAULT 'AI寻聘bot',
        markdown TEXT NOT NULL,
        prompt_kind TEXT NOT NULL DEFAULT 'control_prompt',
        terminal_event_status TEXT NOT NULL DEFAULT 'processed',
        claim_token TEXT NOT NULL DEFAULT '',
        claimed_at INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        next_retry_at INTEGER NOT NULL DEFAULT 0,
        attempts INTEGER NOT NULL DEFAULT 0,
        max_attempts INTEGER NOT NULL DEFAULT 20,
        last_error TEXT NOT NULL DEFAULT '',
        delivered_at INTEGER,
        status TEXT NOT NULL DEFAULT 'awaiting_prompt_ack'
      );
    `);

    // Case 1: User staff-closed already finished choosing (NO active disambiguation) -> legacy B/A prompt MUST be superseded, NEVER resent!
    raw
      .prepare(
        `INSERT INTO dingtalk_pending_prompts (prompt_id, inbound_seq, channel_key, msg_json, markdown, prompt_kind, created_at, status)
         VALUES ('prm-old-closed', 0, 'dm:staff-closed', ?, ?, 'disambiguation_prompted', ?, 'awaiting_prompt_ack')`,
      )
      .run(
        JSON.stringify({ channelKey: 'dm:staff-closed', conversationType: 'dm', conversationId: 'c1', hmStaffId: 'staff-closed' }),
        '请选择：\n1. 岗位B（HR-B）｜JD画像澄清\n2. 岗位A（HR-A）｜面试时间协调',
        Date.now() - 10_000,
      );

    // Case 2: User staff-ca has NEW active C/A disambiguation while old failed B/A prompt is still unversioned!
    raw
      .prepare(
        `INSERT INTO dingtalk_disambiguation_pending
          (channel_key, sender_staff_id, sender_name, messages_json, options_json, displayed_max_sent_seq, created_at, expires_at, status)
         VALUES ('dm:staff-ca', 'staff-ca', '面试官', ?, ?, 3, ?, ?, 'pending')`,
      )
      .run(
        JSON.stringify([{ text: '周五下午可以' }]),
        JSON.stringify([
          { index: 1, hostId: 'hr-c', hrLabel: 'HR-C', askId: 'ask-c', jobTitle: '岗位C', scene: 'interview_schedule', sentSeq: 3 },
          { index: 2, hostId: 'hr-a', hrLabel: 'HR-A', askId: 'ask-a', jobTitle: '岗位A', scene: 'screening_reminder', sentSeq: 1 },
        ]),
        Date.now() - 5000,
        Date.now() + 600_000,
      );
    raw
      .prepare(
        `INSERT INTO dingtalk_pending_prompts (prompt_id, inbound_seq, channel_key, msg_json, markdown, prompt_kind, created_at, status)
         VALUES ('prm-old-ba', 0, 'dm:staff-ca', ?, ?, 'disambiguation_prompted', ?, 'awaiting_prompt_ack')`,
      )
      .run(
        JSON.stringify({ channelKey: 'dm:staff-ca', conversationType: 'dm', conversationId: 'c2', hmStaffId: 'staff-ca' }),
        '请选择：\n1. 岗位B（HR-B）｜JD画像澄清\n2. 岗位A（HR-A）｜简历筛选进度提醒',
        Date.now() - 8000,
      );
    raw.close();

    const fakeApi = createFakeDingTalkApi();
    const gw = createGateway({
      dbPath: ':memory:',
      heartbeatMs: 0,
      logger: silent,
      dingtalkHub: {
        dbPath,
        dingtalkApi: fakeApi,
        allowedHosts: ['hr-a', 'hr-b', 'hr-c'],
        retryIntervalMs: 0,
        retryBaseDelayMs: 0,
      },
    });
    try {
      const store = gw.dingtalkHub.store;
      assert.equal(
        store.db.prepare(`SELECT status FROM dingtalk_pending_prompts WHERE prompt_id = 'prm-old-closed'`).get().status,
        'superseded',
      );
      assert.equal(
        store.db.prepare(`SELECT status FROM dingtalk_pending_prompts WHERE prompt_id = 'prm-old-ba'`).get().status,
        'superseded',
      );

      await gw.dingtalkHub.processPendingDeliveries({ ignoreBackoff: true });
      // ZERO messages to staff-closed, ZERO B/A text to staff-ca, ONLY rebuilt clean C/A prompt to staff-ca!
      assert.ok(!fakeApi.sentDms.some((d) => d.userIds.includes('staff-closed')));
      assert.ok(!fakeApi.sentDms.some((d) => d.markdown.includes('岗位B（HR-B）')));
      const caDm = fakeApi.sentDms.find((d) => d.userIds.includes('staff-ca'));
      assert.ok(caDm, 'Rebuilt clean C/A prompt MUST be delivered to staff-ca!');
      assert.ok(caDm.markdown.includes('1. 岗位C（HR-C）'));
      assert.ok(caDm.markdown.includes('2. 岗位A（HR-A）'));
    } finally {
      await gw.close();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('REG-P1-R4-08: Delayed in-flight old B/A prompt NEVER overwrites superseded to completed AND auto-reemits latest C/A confirmation card last', async () => {
  const fakeApi = createFakeDingTalkApi();
  let failInitialBa = true;
  let releaseDelayedBa = null;
  let delayedBaStarted = null;
  const delayedBaStartedPromise = new Promise((resolve) => {
    delayedBaStarted = resolve;
  });
  const origSendDm = fakeApi.sendDirectMarkdown.bind(fakeApi);
  fakeApi.sendDirectMarkdown = async (p) => {
    if (p.markdown.includes('岗位B（HR-B）')) {
      if (failInitialBa) {
        failInitialBa = false;
        throw new Error('INITIAL_BA_500');
      }
      // Retry of old B/A hangs in-flight until test releases it!
      delayedBaStarted();
      await new Promise((resolve) => {
        releaseDelayedBa = resolve;
      });
    }
    return origSendDm(p);
  };

  let sendSeq = 0;
  const gw = createGateway({
    dbPath: ':memory:',
    heartbeatMs: 0,
    logger: silent,
    dingtalkHub: {
      dingtalkApi: fakeApi,
      allowedHosts: ['hr-a', 'hr-b', 'hr-c'],
      pollIntervalMs: 8,
      retryIntervalMs: 0,
      retryBaseDelayMs: 0,
      isHostOnline: () => true,
      hostSupportsInternalDsh: () => true,
      dispatchInternalDshRequest: async (hostId, req) => {
        if (req.path === '/__dsh_bots/state') {
          return { status: 200, body: JSON.stringify({ bots: [{ id: `bot-${hostId}`, handle: 'zp', status: 'idle' }] }) };
        }
        if (req.path === '/__dsh_bots/send') {
          sendSeq += 1;
          return { status: 200, body: JSON.stringify({ ok: true, message: { id: `u-${sendSeq}`, thread: 'panel:s1' } }) };
        }
        if (req.path.startsWith('/__dsh_bots/messages')) {
          return {
            status: 200,
            body: JSON.stringify({
              items: [
                { id: `u-${sendSeq}`, from: 'user', kind: 'user', thread: 'panel:s1', text: 'q' },
                { id: `b-${sendSeq}`, from: `bot-${hostId}`, to: 'user', kind: 'reply', thread: 'panel:s1', text: '收到' },
              ],
              threads: {},
            }),
          };
        }
        return { status: 404, body: '{}' };
      },
    },
  });
  gw.store.issue({ hostId: 'hr-a', label: 'HR-A' });
  gw.store.issue({ hostId: 'hr-b', label: 'HR-B' });
  gw.store.issue({ hostId: 'hr-c', label: 'HR-C' });

  try {
    const store = gw.dingtalkHub.store;
    store.recordOutboundAsk({
      askId: 'ask-aa408001',
      hostId: 'hr-a',
      hrLabel: 'HR-A',
      channelKey: 'dm:staff-408',
      targetType: 'dm',
      targetId: 'staff-408',
      jobTitle: '岗位A',
      scene: 'interview_schedule',
      questions: ['QA'],
    });
    store.recordOutboundAsk({
      askId: 'ask-bb408002',
      hostId: 'hr-b',
      hrLabel: 'HR-B',
      channelKey: 'dm:staff-408',
      targetType: 'dm',
      targetId: 'staff-408',
      jobTitle: '岗位B',
      scene: 'screening_reminder',
      questions: ['QB'],
    });

    // 1. B/A prompt fails initially -> enters dingtalk_pending_prompts
    const r1 = await gw.dingtalkHub.processIncomingMessage(
      extractDingTalkCallbackMessage({
        msgId: 'r408-m1',
        conversationType: '1',
        conversationId: 'cid-408',
        senderStaffId: 'staff-408',
        senderNick: '面试官',
        msgtype: 'text',
        text: { content: '明天下午可以' },
      }),
    );
    const oldPromptId = r1.promptId;

    // 2. Start retry of old B/A prompt -> suspends IN-FLIGHT inside sendDirectMarkdown!
    const inFlightRetry = gw.dingtalkHub.processPendingDeliveries({ ignoreBackoff: true });
    await delayedBaStartedPromise;

    // 3. While old B/A retry is IN-FLIGHT, user confirms B via explicit code, C & D arrive, and new C/D disambiguation is created!
    await gw.dingtalkHub.processIncomingMessage(
      extractDingTalkCallbackMessage({
        msgId: 'r408-m2',
        conversationType: '1',
        conversationId: 'cid-408',
        senderStaffId: 'staff-408',
        senderNick: '面试官',
        msgtype: 'text',
        text: { content: '#ask-bb408002 确认B' },
      }),
    );
    store.recordOutboundAsk({
      askId: 'ask-cc408003',
      hostId: 'hr-c',
      hrLabel: 'HR-C',
      channelKey: 'dm:staff-408',
      targetType: 'dm',
      targetId: 'staff-408',
      jobTitle: '岗位C',
      scene: 'interview_schedule',
      questions: ['QC'],
    });
    store.recordOutboundAsk({
      askId: 'ask-dd408004',
      hostId: 'hr-a',
      hrLabel: 'HR-A',
      channelKey: 'dm:staff-408',
      targetType: 'dm',
      targetId: 'staff-408',
      jobTitle: '岗位D',
      scene: 'general_notice',
      questions: ['QD'],
    });
    await gw.dingtalkHub.processIncomingMessage(
      extractDingTalkCallbackMessage({
        msgId: 'r408-m3',
        conversationType: '1',
        conversationId: 'cid-408',
        senderStaffId: 'staff-408',
        senderNick: '面试官',
        msgtype: 'text',
        text: { content: '周五上午方便' },
      }),
    );

    // 4. Release the delayed in-flight B/A response!
    releaseDelayedBa();
    await inFlightRetry;

    // Verify CAS refused to overwrite 'superseded' -> 'completed'
    const oldRow = store.db
      .prepare(`SELECT status FROM dingtalk_pending_prompts WHERE prompt_id = ?`)
      .get(oldPromptId);
    assert.equal(oldRow.status, 'superseded');

    // Verify auto-reemit sent fresh latest confirmation card so the VERY LAST DM in DingTalk is the current D/C options (NOT stale B/A)!
    const lastDm = fakeApi.sentDms[fakeApi.sentDms.length - 1];
    assert.ok(lastDm, 'Expected latest confirmation card as final DingTalk message');
    assert.ok(lastDm.markdown.includes('岗位C（HR-C）'), 'Last card MUST show current active options!');
    assert.ok(!lastDm.markdown.includes('岗位B（HR-B）'), 'Last card MUST NOT be stale B/A!');
  } finally {
    await gw.close();
  }
});

test('REG-P1-R4-09: Opening a standalone dingtalk-bridge SQLite DB (missing host_id/last_confirmed_at/last_inbound_seq on dingtalk_speaker_sessions) in Cloud Hub migrates cleanly', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dt-r409-bridge-db-'));
  const dbPath = path.join(tmpDir, 'bridge.sqlite');
  try {
    // Exact a3e97f6 standalone bridge schema (dingtalk_speaker_sessions has NO host_id, last_confirmed_at, last_inbound_seq!)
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
        scene TEXT NOT NULL DEFAULT 'jd_clarify',
        active_ask_id TEXT NOT NULL DEFAULT '',
        confirmed_ask_rowid INTEGER NOT NULL DEFAULT 0,
        confirmed_sent_seq INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'active',
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE dingtalk_speaker_sessions (
        channel_key TEXT NOT NULL,
        sender_staff_id TEXT NOT NULL,
        conversation_type TEXT NOT NULL,
        conversation_id TEXT NOT NULL,
        hm_name TEXT NOT NULL DEFAULT '',
        zp_bot_id TEXT NOT NULL DEFAULT '',
        topic_root_id TEXT NOT NULL DEFAULT '',
        job_title TEXT NOT NULL DEFAULT '',
        scene TEXT NOT NULL DEFAULT 'jd_clarify',
        active_ask_id TEXT NOT NULL DEFAULT '',
        confirmed_sent_seq INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'active',
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (channel_key, sender_staff_id)
      );
      CREATE TABLE dingtalk_topics (
        channel_key TEXT NOT NULL,
        scene TEXT NOT NULL,
        job_title TEXT NOT NULL DEFAULT '',
        topic_root_id TEXT NOT NULL,
        zp_bot_id TEXT NOT NULL DEFAULT '',
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (channel_key, scene, job_title)
      );
      CREATE TABLE dingtalk_outbound_asks (
        ask_id TEXT PRIMARY KEY,
        channel_key TEXT NOT NULL,
        target_type TEXT NOT NULL,
        target_id TEXT NOT NULL,
        job_title TEXT NOT NULL,
        scene TEXT NOT NULL DEFAULT 'jd_clarify',
        questions_json TEXT NOT NULL,
        topic_root_id TEXT NOT NULL DEFAULT '',
        sent_at INTEGER NOT NULL,
        sent_seq INTEGER NOT NULL DEFAULT 0,
        replied_at INTEGER,
        status TEXT NOT NULL DEFAULT 'open'
      );
    `);
    raw
      .prepare(
        `INSERT INTO dingtalk_speaker_sessions
          (channel_key, sender_staff_id, conversation_type, conversation_id, hm_name, zp_bot_id, topic_root_id, job_title, scene, active_ask_id, confirmed_sent_seq, status, updated_at)
         VALUES ('group:cid-g409', 'staff-jia', 'group', 'cid-g409', '甲', 'bot-zp', 'topic-iv-409', '硬件工程师', 'interview_schedule', 'ask-409', 1, 'active', ?)`,
      )
      .run(Date.now() - 5000);
    raw.close();

    // Open directly in Cloud Hub with legacyHostId -> MUST NOT crash with `no such column: host_id`!
    const gw = createGateway({
      dbPath: ':memory:',
      heartbeatMs: 0,
      logger: silent,
      dingtalkHub: {
        dbPath,
        dingtalkApi: createFakeDingTalkApi(),
        allowedHosts: ['hr-zhupeng-mac'],
        legacyHostId: 'hr-zhupeng-mac',
        retryIntervalMs: 0,
      },
    });
    try {
      const store = gw.dingtalkHub.store;
      const migratedSpeaker = store.getSpeakerSession('group:cid-g409', 'staff-jia');
      assert.equal(migratedSpeaker?.hostId, 'hr-zhupeng-mac');
      assert.equal(migratedSpeaker?.scene, 'interview_schedule');
      assert.equal(migratedSpeaker?.topicRootId, 'topic-iv-409');
      assert.equal(migratedSpeaker?.lastInboundSeq, 0);
    } finally {
      await gw.close();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('REG-P0-R5-01: Main-timeline posting_unknown recovery enforces sentPendingOnPost (blocks unlinked HR reply) AND not_found_proven->pending re-runs probeMainTimelineIdle', async () => {
  // Part A: Main-timeline posting_unknown recovery sees found.pending=true -> persists sentPendingOnPost=true -> blocks unlinked HR reply!
  const fakeApiA = createFakeDingTalkApi();
  let hostOnlineA = true;
  let postCountA = 0;
  let phaseA = 1;
  const tlA = [];
  const gwA = createGateway({
    dbPath: ':memory:',
    heartbeatMs: 0,
    logger: silent,
    dingtalkHub: {
      dingtalkApi: fakeApiA,
      allowedHosts: ['hr-zhupeng-mac'],
      defaultHostId: 'hr-zhupeng-mac',
      pollIntervalMs: 8,
      replyTimeoutMs: 60,
      retryIntervalMs: 0,
      retryBaseDelayMs: 0,
      isHostOnline: () => hostOnlineA,
      hostSupportsInternalDsh: () => hostOnlineA,
      dispatchInternalDshRequest: async (_hostId, req) => {
        if (req.path === '/__dsh_bots/state') {
          return { status: 200, body: JSON.stringify({ bots: [{ id: 'bot-zp', handle: 'zp', status: 'idle' }] }) };
        }
        if (req.path === '/__dsh_bots/send') {
          postCountA += 1;
          const body = JSON.parse(req.body || '{}');
          tlA.push({ id: 'r501-u-1', from: 'user', kind: 'user', thread: 'panel:s1', text: body.text, pending: true });
          hostOnlineA = false;
          const err = new Error('wss_drop_after_post');
          err.code = 'HOST_OFFLINE';
          throw err;
        }
        if (req.path.startsWith('/__dsh_bots/messages')) {
          if (postCountA > 0) {
            if (phaseA === 2) {
              // After recovery sees pending=true, pending clears and HR internal reply sits after u-1!
              const u = tlA.find((m) => m.id === 'r501-u-1');
              if (u) u.pending = false;
              if (!tlA.some((m) => m.id === 'r501-b-hr')) {
                tlA.push({ id: 'r501-b-hr', from: 'bot-zp', to: 'user', kind: 'reply', thread: 'panel:s1', text: 'HR机密内部讨论' });
              }
            }
            phaseA = 2;
          }
          return { status: 200, body: JSON.stringify({ items: tlA.map((x) => ({ ...x })), threads: {} }) };
        }
        return { status: 404, body: '{}' };
      },
    },
  });
  gwA.store.issue({ hostId: 'hr-zhupeng-mac', label: '朱鹏' });

  try {
    const rA = await gwA.dingtalkHub.processIncomingMessage(
      extractDingTalkCallbackMessage({
        msgId: 'r501-a1',
        conversationType: '1',
        conversationId: 'cid-501a',
        senderStaffId: 'staff-501a',
        senderNick: '面试官A',
        msgtype: 'text',
        text: { content: '请问安排在几点' },
      }),
    );
    assert.equal(gwA.dingtalkHub.store.getDelivery(rA.deliveryId).status, 'posting_unknown');

    hostOnlineA = true;
    await gwA.dingtalkHub.onHostConnected('hr-zhupeng-mac');
    const dlvA = gwA.dingtalkHub.store.getDelivery(rA.deliveryId);
    assert.equal(postCountA, 1);
    assert.equal(dlvA.sentPendingOnPost, true);
    assert.equal(dlvA.status, 'unattributable_blocked');
    assert.ok(!fakeApiA.sentDms.some((d) => d.markdown.includes('HR机密内部讨论')));
  } finally {
    await gwA.close();
  }

  // Part B: posting_unknown -> not_found_proven -> reverts to pending while HR is now running -> MUST NOT POST!
  const fakeApiB = createFakeDingTalkApi();
  let hostOnlineB = true;
  let botStatusB = 'idle';
  let postCountB = 0;
  const gwB = createGateway({
    dbPath: ':memory:',
    heartbeatMs: 0,
    logger: silent,
    dingtalkHub: {
      dingtalkApi: fakeApiB,
      allowedHosts: ['hr-zhupeng-mac'],
      defaultHostId: 'hr-zhupeng-mac',
      pollIntervalMs: 8,
      replyTimeoutMs: 60,
      retryIntervalMs: 0,
      retryBaseDelayMs: 0,
      isHostOnline: () => hostOnlineB,
      hostSupportsInternalDsh: () => hostOnlineB,
      dispatchInternalDshRequest: async (_hostId, req) => {
        if (req.path === '/__dsh_bots/state') {
          return { status: 200, body: JSON.stringify({ bots: [{ id: 'bot-zp', handle: 'zp', status: botStatusB }] }) };
        }
        if (req.path === '/__dsh_bots/send') {
          postCountB += 1;
          hostOnlineB = false;
          const err = new Error('wss_drop_before_dsh');
          err.code = 'HOST_OFFLINE';
          throw err;
        }
        if (req.path.startsWith('/__dsh_bots/messages')) {
          return { status: 200, body: JSON.stringify({ items: [], threads: {} }) };
        }
        return { status: 404, body: '{}' };
      },
    },
  });
  gwB.store.issue({ hostId: 'hr-zhupeng-mac', label: '朱鹏' });

  try {
    const rB = await gwB.dingtalkHub.processIncomingMessage(
      extractDingTalkCallbackMessage({
        msgId: 'r501-b1',
        conversationType: '1',
        conversationId: 'cid-501b',
        senderStaffId: 'staff-501b',
        senderNick: '面试官B',
        msgtype: 'text',
        text: { content: '测试重发前忙碌探测' },
      }),
    );
    assert.equal(postCountB, 1);
    assert.equal(gwB.dingtalkHub.store.getDelivery(rB.deliveryId).status, 'posting_unknown');

    // Reconnect while HR is NOW running -> reconcile sees not_found_proven -> reverts to pending -> MUST check probeMainTimelineIdle & abort before POST!
    hostOnlineB = true;
    botStatusB = 'running';
    await gwB.dingtalkHub.onHostConnected('hr-zhupeng-mac');
    assert.equal(postCountB, 1, 'Reverting posting_unknown->pending MUST NOT skip probeMainTimelineIdle when bot is running!');
    const dlvB = gwB.dingtalkHub.store.getDelivery(rB.deliveryId);
    assert.equal(dlvB.status, 'pending');
    assert.equal(dlvB.attempts, 0);
  } finally {
    await gwB.close();
  }
});

test('REG-P0-R5-02: Upgrading 6ce058f DB blocks require_explicit_reply_to=1 rows even in expired_offline/failed_permanent so requeueExpired NEVER leaks A late reply to B', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dt-r502-exp-explicit-'));
  const dbPath = path.join(tmpDir, 'relay.sqlite');
  try {
    const raw = new DatabaseSync(dbPath);
    raw.exec(`
      CREATE TABLE dingtalk_pending_deliveries (
        delivery_id TEXT PRIMARY KEY,
        inbound_seq INTEGER NOT NULL DEFAULT 0,
        host_id TEXT NOT NULL,
        channel_key TEXT NOT NULL,
        msg_id TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        envelope_text TEXT NOT NULL,
        scene TEXT NOT NULL DEFAULT 'general_notice',
        job_title TEXT NOT NULL DEFAULT '',
        topic_root_id TEXT NOT NULL DEFAULT '',
        ask_id TEXT NOT NULL DEFAULT '',
        bot_id TEXT NOT NULL DEFAULT '',
        sent_msg_id TEXT NOT NULL DEFAULT '',
        sent_thread TEXT NOT NULL DEFAULT '',
        using_existing_topic INTEGER NOT NULL DEFAULT 0,
        require_explicit_reply_to INTEGER NOT NULL DEFAULT 0,
        reply_msg_id TEXT NOT NULL DEFAULT '',
        reply_text TEXT NOT NULL DEFAULT '',
        offline_notified INTEGER NOT NULL DEFAULT 0,
        claim_token TEXT NOT NULL DEFAULT '',
        claimed_at INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        next_retry_at INTEGER NOT NULL DEFAULT 0,
        attempts INTEGER NOT NULL DEFAULT 0,
        max_attempts INTEGER NOT NULL DEFAULT 20,
        last_error TEXT NOT NULL DEFAULT '',
        delivered_at INTEGER,
        status TEXT NOT NULL DEFAULT 'pending'
      );
    `);
    const payload = JSON.stringify({ channelKey: 'dm:staff-yi', conversationType: 'dm', conversationId: 'cid-yi', hmStaffId: 'staff-yi' });
    raw
      .prepare(
        `INSERT INTO dingtalk_pending_deliveries
          (delivery_id, inbound_seq, host_id, channel_key, msg_id, payload_json, envelope_text, bot_id, sent_msg_id, sent_thread, using_existing_topic, require_explicit_reply_to, created_at, status)
         VALUES ('dlv-r502-exp', 2, 'hr-zhupeng-mac', 'dm:staff-yi', 'm-exp', ?, 'env', 'bot-zp', 'u-yi', 'panel:s1', 0, 1, ?, 'expired_offline')`,
      )
      .run(payload, Date.now() - 100_000);
    raw
      .prepare(
        `INSERT INTO dingtalk_pending_deliveries
          (delivery_id, inbound_seq, host_id, channel_key, msg_id, payload_json, envelope_text, bot_id, sent_msg_id, sent_thread, using_existing_topic, require_explicit_reply_to, created_at, status)
         VALUES ('dlv-r502-fp', 3, 'hr-zhupeng-mac', 'dm:staff-yi', 'm-fp', ?, 'env', 'bot-zp', 'u-yi2', 'panel:s1', 0, 1, ?, 'failed_permanent')`,
      )
      .run(payload, Date.now() - 90_000);
    raw.close();

    const fakeApi = createFakeDingTalkApi();
    const gw = createGateway({
      dbPath: ':memory:',
      heartbeatMs: 0,
      logger: silent,
      dingtalkHub: {
        dbPath,
        dingtalkApi: fakeApi,
        allowedHosts: ['hr-zhupeng-mac'],
        retryIntervalMs: 0,
        isHostOnline: () => true,
        hostSupportsInternalDsh: () => true,
        dispatchInternalDshRequest: async (_hostId, req) => {
          if (req.path === '/__dsh_bots/state') {
            return { status: 200, body: JSON.stringify({ bots: [{ id: 'bot-zp', handle: 'zp', status: 'idle' }] }) };
          }
          return {
            status: 200,
            body: JSON.stringify({
              items: [
                { id: 'u-jia', from: 'user', kind: 'user', thread: 'panel:s1', text: '甲' },
                { id: 'u-yi', from: 'user', kind: 'user', thread: 'panel:s1', text: '乙' },
                { id: 'b-jia-late', from: 'bot-zp', to: 'user', kind: 'reply', thread: 'panel:s1', text: '甲无关联迟答' },
              ],
              threads: {},
            }),
          };
        },
      },
    });
    gw.store.issue({ hostId: 'hr-zhupeng-mac', label: '朱鹏' });

    try {
      const store = gw.dingtalkHub.store;
      assert.equal(store.getDelivery('dlv-r502-exp')?.status, 'unattributable_blocked');
      assert.equal(store.getDelivery('dlv-r502-fp')?.status, 'unattributable_blocked');
      assert.equal(store.requeueExpiredDeliveries('hr-zhupeng-mac'), 0);

      await gw.dingtalkHub.onHostConnected('hr-zhupeng-mac');
      assert.ok(!fakeApi.sentDms.some((d) => d.markdown.includes('甲无关联迟答')));
    } finally {
      await gw.close();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('REG-P1-R5-03: Failed corrective C/A prompt after late B/A sets numeric_choice_blocked=1 and blocks bare "1" until C/A card is confirmed delivered', async () => {
  const fakeApi = createFakeDingTalkApi();
  let failInitialBa = true;
  let failCorrectiveCa = true;
  let releaseDelayedBa = null;
  let delayedBaStarted = null;
  const delayedBaStartedPromise = new Promise((resolve) => {
    delayedBaStarted = resolve;
  });
  const origSendDm = fakeApi.sendDirectMarkdown.bind(fakeApi);
  fakeApi.sendDirectMarkdown = async (p) => {
    if (p.markdown.includes('岗位B（HR-B）')) {
      if (failInitialBa) {
        failInitialBa = false;
        throw new Error('INIT_BA_500');
      }
      delayedBaStarted();
      await new Promise((resolve) => {
        releaseDelayedBa = resolve;
      });
    }
    if (p.markdown.includes('提醒：您的待回复事项已更新') && failCorrectiveCa) {
      throw new Error('CORRECTIVE_CA_500');
    }
    return origSendDm(p);
  };

  const sentHosts = [];
  let sendSeq = 0;
  const gw = createGateway({
    dbPath: ':memory:',
    heartbeatMs: 0,
    logger: silent,
    dingtalkHub: {
      dingtalkApi: fakeApi,
      allowedHosts: ['hr-a', 'hr-b', 'hr-c'],
      pollIntervalMs: 8,
      retryIntervalMs: 0,
      retryBaseDelayMs: 0,
      isHostOnline: () => true,
      hostSupportsInternalDsh: () => true,
      dispatchInternalDshRequest: async (hostId, req) => {
        if (req.path === '/__dsh_bots/state') {
          return { status: 200, body: JSON.stringify({ bots: [{ id: `bot-${hostId}`, handle: 'zp', status: 'idle' }] }) };
        }
        if (req.path === '/__dsh_bots/send') {
          sendSeq += 1;
          sentHosts.push(hostId);
          return { status: 200, body: JSON.stringify({ ok: true, message: { id: `u-${sendSeq}`, thread: 'panel:s1' } }) };
        }
        if (req.path.startsWith('/__dsh_bots/messages')) {
          return {
            status: 200,
            body: JSON.stringify({
              items: [
                { id: `u-${sendSeq}`, from: 'user', kind: 'user', thread: 'panel:s1', text: 'q' },
                { id: `b-${sendSeq}`, from: `bot-${hostId}`, to: 'user', kind: 'reply', thread: 'panel:s1', text: 'ok' },
              ],
              threads: {},
            }),
          };
        }
        return { status: 404, body: '{}' };
      },
    },
  });
  gw.store.issue({ hostId: 'hr-a', label: 'HR-A' });
  gw.store.issue({ hostId: 'hr-b', label: 'HR-B' });
  gw.store.issue({ hostId: 'hr-c', label: 'HR-C' });

  try {
    const store = gw.dingtalkHub.store;
    store.recordOutboundAsk({ askId: 'ask-aa503001', hostId: 'hr-a', hrLabel: 'HR-A', channelKey: 'dm:staff-503', targetType: 'dm', targetId: 'staff-503', jobTitle: '岗位A', scene: 'interview_schedule', questions: ['QA'] });
    store.recordOutboundAsk({ askId: 'ask-bb503002', hostId: 'hr-b', hrLabel: 'HR-B', channelKey: 'dm:staff-503', targetType: 'dm', targetId: 'staff-503', jobTitle: '岗位B', scene: 'screening_reminder', questions: ['QB'] });

    await gw.dingtalkHub.processIncomingMessage(
      extractDingTalkCallbackMessage({ msgId: 'r503-m1', conversationType: '1', conversationId: 'c503', senderStaffId: 'staff-503', senderNick: '面试官', msgtype: 'text', text: { content: '明天下午' } }),
    );
    const inFlightRetry = gw.dingtalkHub.processPendingDeliveries({ ignoreBackoff: true });
    await delayedBaStartedPromise;

    // Resolve B via explicit code, then C & D arrive and trigger C/D disambiguation
    await gw.dingtalkHub.processIncomingMessage(
      extractDingTalkCallbackMessage({ msgId: 'r503-m2', conversationType: '1', conversationId: 'c503', senderStaffId: 'staff-503', senderNick: '面试官', msgtype: 'text', text: { content: '#ask-bb503002 确认B' } }),
    );
    store.recordOutboundAsk({ askId: 'ask-cc503003', hostId: 'hr-c', hrLabel: 'HR-C', channelKey: 'dm:staff-503', targetType: 'dm', targetId: 'staff-503', jobTitle: '岗位C', scene: 'interview_schedule', questions: ['QC'] });
    store.recordOutboundAsk({ askId: 'ask-dd503004', hostId: 'hr-a', hrLabel: 'HR-A', channelKey: 'dm:staff-503', targetType: 'dm', targetId: 'staff-503', jobTitle: '岗位D', scene: 'general_notice', questions: ['QD'] });
    await gw.dingtalkHub.processIncomingMessage(
      extractDingTalkCallbackMessage({ msgId: 'r503-m3', conversationType: '1', conversationId: 'c503', senderStaffId: 'staff-503', senderNick: '面试官', msgtype: 'text', text: { content: '周五方便' } }),
    );

    // Late B/A finishes -> corrective C/D prompt FAILS -> numeric_choice_blocked MUST remain 1!
    releaseDelayedBa();
    await inFlightRetry;
    assert.equal(store.getDisambiguationState('dm:staff-503', 'staff-503').record?.numericChoiceBlocked, true);

    // User (looking at stale 1=B card!) replies "1" -> MUST be blocked (ZERO delivery to hr-c or hr-a)!
    const hostsBeforeNum = sentHosts.length;
    const blockedRes = await gw.dingtalkHub.processIncomingMessage(
      extractDingTalkCallbackMessage({ msgId: 'r503-m4', conversationType: '1', conversationId: 'c503', senderStaffId: 'staff-503', senderNick: '面试官', msgtype: 'text', text: { content: '1' } }),
    );
    assert.equal(blockedRes.status, 'disambiguation_numeric_blocked');
    assert.equal(sentHosts.length, hostsBeforeNum, 'MUST NOT route bare "1" while corrective prompt has not been ACKed!');
    assert.equal(store.getDisambiguationState('dm:staff-503', 'staff-503').record?.numericChoiceBlocked, true);

    // DingTalk recovers -> corrective prompt succeeds -> clears numeric_choice_blocked=0 -> user "1" now routes cleanly!
    failCorrectiveCa = false;
    const retryPrompts = await gw.dingtalkHub.processPendingDeliveries({ ignoreBackoff: true });
    assert.equal(retryPrompts.promptsDelivered, 1);
    assert.equal(store.getDisambiguationState('dm:staff-503', 'staff-503').record?.numericChoiceBlocked, false);

    await gw.dingtalkHub.processIncomingMessage(
      extractDingTalkCallbackMessage({ msgId: 'r503-m5', conversationType: '1', conversationId: 'c503', senderStaffId: 'staff-503', senderNick: '面试官', msgtype: 'text', text: { content: '1' } }),
    );
    assert.equal(sentHosts.length, hostsBeforeNum + 1);
  } finally {
    await gw.close();
  }
});

test('REG-P1-R5-08: Importing standalone bridge DB with pending_retry & awaiting_reply events into Cloud Hub reclaims & delivers them with zero message black hole', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dt-r508-bridge-import-'));
  const dbPath = path.join(tmpDir, 'bridge-import.sqlite');
  const t0 = Date.now() - 20_000;
  const t1 = t0 + 5000;
  try {
    const raw = new DatabaseSync(dbPath);
    raw.exec(`
      CREATE TABLE dingtalk_outbound_asks (
        ask_id TEXT PRIMARY KEY,
        channel_key TEXT NOT NULL,
        target_type TEXT NOT NULL,
        target_id TEXT NOT NULL,
        job_title TEXT NOT NULL,
        scene TEXT NOT NULL DEFAULT 'jd_clarify',
        questions_json TEXT NOT NULL,
        topic_root_id TEXT NOT NULL DEFAULT '',
        sent_at INTEGER NOT NULL,
        sent_seq INTEGER NOT NULL DEFAULT 0,
        replied_at INTEGER,
        status TEXT NOT NULL DEFAULT 'open'
      );
      CREATE TABLE dingtalk_inbound_events (
        inbound_seq INTEGER PRIMARY KEY AUTOINCREMENT,
        msg_id TEXT NOT NULL UNIQUE,
        channel_key TEXT NOT NULL,
        sender_staff_id TEXT NOT NULL DEFAULT '',
        msg_json TEXT NOT NULL,
        received_at INTEGER NOT NULL,
        processed_at INTEGER,
        next_retry_at INTEGER NOT NULL DEFAULT 0,
        attempts INTEGER NOT NULL DEFAULT 0,
        last_error TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'received'
      );
    `);
    raw
      .prepare(
        `INSERT INTO dingtalk_outbound_asks (ask_id, channel_key, target_type, target_id, job_title, scene, questions_json, sent_at, sent_seq, status)
         VALUES ('ask-r508-1', 'dm:staff-508', 'dm', 'staff-508', '光学岗', 'interview_schedule', '["约面"]', ?, 1, 'open')`,
      )
      .run(t0);
    const msgObj = extractDingTalkCallbackMessage({
      msgId: 'r508-pending-1',
      conversationType: '1',
      conversationId: 'cid-508',
      senderStaffId: 'staff-508',
      senderNick: '面试官',
      msgtype: 'text',
      text: { content: '明天下午两点方便' },
    });
    raw
      .prepare(
        `INSERT INTO dingtalk_inbound_events (msg_id, channel_key, sender_staff_id, msg_json, received_at, status, last_error)
         VALUES ('r508-pending-1', 'dm:staff-508', 'staff-508', ?, ?, 'pending_retry', 'TIMELINE_LEASE_BUSY')`,
      )
      .run(JSON.stringify(msgObj), t1);
    raw.close();

    const fakeApi = createFakeDingTalkApi();
    const sentTexts = [];
    const gw = createGateway({
      dbPath: ':memory:',
      heartbeatMs: 0,
      logger: silent,
      dingtalkHub: {
        dbPath,
        dingtalkApi: fakeApi,
        allowedHosts: ['hr-zhupeng-mac'],
        legacyHostId: 'hr-zhupeng-mac',
        pollIntervalMs: 8,
        retryIntervalMs: 0,
        isHostOnline: () => true,
        hostSupportsInternalDsh: () => true,
        dispatchInternalDshRequest: async (_hostId, req) => {
          if (req.path === '/__dsh_bots/state') {
            return { status: 200, body: JSON.stringify({ bots: [{ id: 'bot-zp', handle: 'zp', status: 'idle' }] }) };
          }
          if (req.path === '/__dsh_bots/send') {
            sentTexts.push(JSON.parse(req.body || '{}').text);
            return { status: 200, body: JSON.stringify({ ok: true, message: { id: 'u-r508-1', thread: 'panel:s1' } }) };
          }
          return {
            status: 200,
            body: JSON.stringify({
              items: [
                { id: 'u-r508-1', from: 'user', kind: 'user', thread: 'panel:s1', text: 'q' },
                { id: 'b-r508-1', from: 'bot-zp', to: 'user', kind: 'reply', thread: 'panel:s1', text: '已导入并同步' },
              ],
              threads: {},
            }),
          };
        },
      },
    });
    gw.store.issue({ hostId: 'hr-zhupeng-mac', label: '朱鹏' });

    try {
      const evMigrated = gw.dingtalkHub.store.db
        .prepare(`SELECT status, ask_horizon_sent_seq FROM dingtalk_inbound_events WHERE msg_id = 'r508-pending-1'`)
        .get();
      assert.equal(evMigrated.status, 'received');
      assert.equal(Number(evMigrated.ask_horizon_sent_seq), 1);

      await gw.dingtalkHub.processPendingDeliveries({ ignoreBackoff: true });
      assert.equal(sentTexts.length, 1);
      assert.ok(sentTexts[0].includes('明天下午两点方便'));
      assert.ok(sentTexts[0].includes('[DINGTALK_SCENE:interview_schedule]'));
      assert.ok(fakeApi.sentDms.some((d) => d.markdown === '已导入并同步'));
    } finally {
      await gw.close();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('REG-P1-R5-09: Chained b269dad->a3e97f6->401ab81 upgrade marks archived negative-seq duplicates as deduped_migration so reconnect sends 0 extra POST/DM', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dt-r509-chain-dedup-'));
  const dbPath = path.join(tmpDir, 'relay.sqlite');
  try {
    const raw = new DatabaseSync(dbPath);
    raw.exec(`
      CREATE TABLE dingtalk_pending_deliveries (
        delivery_id TEXT PRIMARY KEY,
        inbound_seq INTEGER NOT NULL DEFAULT 0,
        host_id TEXT NOT NULL,
        channel_key TEXT NOT NULL,
        msg_id TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        envelope_text TEXT NOT NULL,
        scene TEXT NOT NULL DEFAULT 'general_notice',
        job_title TEXT NOT NULL DEFAULT '',
        topic_root_id TEXT NOT NULL DEFAULT '',
        ask_id TEXT NOT NULL DEFAULT '',
        bot_id TEXT NOT NULL DEFAULT '',
        sent_msg_id TEXT NOT NULL DEFAULT '',
        sent_thread TEXT NOT NULL DEFAULT '',
        using_existing_topic INTEGER NOT NULL DEFAULT 0,
        reply_msg_id TEXT NOT NULL DEFAULT '',
        reply_text TEXT NOT NULL DEFAULT '',
        offline_notified INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        next_retry_at INTEGER NOT NULL DEFAULT 0,
        attempts INTEGER NOT NULL DEFAULT 0,
        max_attempts INTEGER NOT NULL DEFAULT 20,
        last_error TEXT NOT NULL DEFAULT '',
        delivered_at INTEGER,
        status TEXT NOT NULL DEFAULT 'pending'
      );
      CREATE TABLE dingtalk_pending_deliveries_dedup_archive (
        archive_id INTEGER PRIMARY KEY AUTOINCREMENT,
        original_delivery_id TEXT NOT NULL,
        original_inbound_seq INTEGER NOT NULL,
        host_id TEXT NOT NULL DEFAULT '',
        channel_key TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT '',
        row_json TEXT NOT NULL,
        archived_at INTEGER NOT NULL
      );
    `);
    const pJson = JSON.stringify({ channelKey: 'dm:staff-509', conversationType: 'dm', conversationId: 'c509', hmStaffId: 'staff-509' });
    // Exact a3e97f6 state: winner has seq=5 completed, archived copy has seq=-2 STILL status='pending'!
    raw
      .prepare(
        `INSERT INTO dingtalk_pending_deliveries (delivery_id, inbound_seq, host_id, channel_key, msg_id, payload_json, envelope_text, created_at, status)
         VALUES ('dlv-509-win', 5, 'hr-zhupeng-mac', 'dm:staff-509', 'm509', ?, 'env', ?, 'completed')`,
      )
      .run(pJson, Date.now() - 5000);
    raw
      .prepare(
        `INSERT INTO dingtalk_pending_deliveries (delivery_id, inbound_seq, host_id, channel_key, msg_id, payload_json, envelope_text, created_at, last_error, status)
         VALUES ('dlv-509-neg-pending', -2, 'hr-zhupeng-mac', 'dm:staff-509', 'm509', ?, 'env', ?, 'deduped_migration', 'pending')`,
      )
      .run(pJson, Date.now() - 4000);
    raw
      .prepare(
        `INSERT INTO dingtalk_pending_deliveries_dedup_archive (original_delivery_id, original_inbound_seq, host_id, channel_key, status, row_json, archived_at)
         VALUES ('dlv-509-neg-pending', 5, 'hr-zhupeng-mac', 'dm:staff-509', 'pending', '{}', ?)`,
      )
      .run(Date.now() - 3000);
    raw.close();

    const fakeApi = createFakeDingTalkApi();
    let dshCalls = 0;
    const gw = createGateway({
      dbPath: ':memory:',
      heartbeatMs: 0,
      logger: silent,
      dingtalkHub: {
        dbPath,
        dingtalkApi: fakeApi,
        allowedHosts: ['hr-zhupeng-mac'],
        retryIntervalMs: 0,
        isHostOnline: () => true,
        hostSupportsInternalDsh: () => true,
        dispatchInternalDshRequest: async () => {
          dshCalls += 1;
          return { status: 200, body: '{}' };
        },
      },
    });
    gw.store.issue({ hostId: 'hr-zhupeng-mac', label: '朱鹏' });

    try {
      assert.equal(gw.dingtalkHub.store.getDelivery('dlv-509-neg-pending')?.status, 'deduped_migration');
      assert.equal(gw.dingtalkHub.store.countPendingDeliveries('hr-zhupeng-mac'), 0);
      await gw.dingtalkHub.onHostConnected('hr-zhupeng-mac');
      assert.equal(dshCalls, 0);
      assert.equal(fakeApi.sentDms.length, 0);
    } finally {
      await gw.close();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('REG-P1-R5-10: Chained 6ce058f->a3e97f6->401ab81 upgrade catches old B/A prompt misbound to positive C/A version, supersedes it, and rebuilds clean C/A prompt', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dt-r510-chain-prompt-'));
  const dbPath = path.join(tmpDir, 'relay.sqlite');
  try {
    const raw = new DatabaseSync(dbPath);
    raw.exec(`
      CREATE TABLE dingtalk_disambiguation_pending (
        channel_key TEXT NOT NULL,
        sender_staff_id TEXT NOT NULL,
        sender_name TEXT NOT NULL DEFAULT '',
        messages_json TEXT NOT NULL,
        options_json TEXT NOT NULL,
        displayed_max_sent_seq INTEGER NOT NULL DEFAULT 0,
        version INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        PRIMARY KEY (channel_key, sender_staff_id)
      );
      CREATE TABLE dingtalk_pending_prompts (
        prompt_id TEXT PRIMARY KEY,
        inbound_seq INTEGER NOT NULL DEFAULT 0,
        channel_key TEXT NOT NULL,
        sender_staff_id TEXT NOT NULL DEFAULT '',
        disambiguation_version INTEGER NOT NULL DEFAULT 0,
        msg_json TEXT NOT NULL,
        title TEXT NOT NULL DEFAULT 'AI寻聘bot',
        markdown TEXT NOT NULL,
        prompt_kind TEXT NOT NULL DEFAULT 'control_prompt',
        terminal_event_status TEXT NOT NULL DEFAULT 'processed',
        claim_token TEXT NOT NULL DEFAULT '',
        claimed_at INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        next_retry_at INTEGER NOT NULL DEFAULT 0,
        attempts INTEGER NOT NULL DEFAULT 0,
        max_attempts INTEGER NOT NULL DEFAULT 20,
        last_error TEXT NOT NULL DEFAULT '',
        delivered_at INTEGER,
        status TEXT NOT NULL DEFAULT 'awaiting_prompt_ack'
      );
    `);
    // Exact a3e97f6 misbound state: active disambiguation is C/A at version=5, AND stale B/A prompt was misbound to version=5!
    raw
      .prepare(
        `INSERT INTO dingtalk_disambiguation_pending
          (channel_key, sender_staff_id, sender_name, messages_json, options_json, displayed_max_sent_seq, version, created_at, expires_at, status)
         VALUES ('dm:staff-510', 'staff-510', '面试官', ?, ?, 4, 5, ?, ?, 'pending')`,
      )
      .run(
        JSON.stringify([{ text: '周四下午' }]),
        JSON.stringify([
          { index: 1, hostId: 'hr-c', hrLabel: 'HR-C', askId: 'ask-c', jobTitle: '岗位C', scene: 'interview_schedule', sentSeq: 4 },
          { index: 2, hostId: 'hr-a', hrLabel: 'HR-A', askId: 'ask-a', jobTitle: '岗位A', scene: 'screening_reminder', sentSeq: 1 },
        ]),
        Date.now() - 5000,
        Date.now() + 600_000,
      );
    raw
      .prepare(
        `INSERT INTO dingtalk_pending_prompts
          (prompt_id, inbound_seq, channel_key, sender_staff_id, disambiguation_version, msg_json, markdown, prompt_kind, created_at, status)
         VALUES ('prm-misbound-ba', 0, 'dm:staff-510', 'staff-510', 5, ?, ?, 'disambiguation_prompted', ?, 'awaiting_prompt_ack')`,
      )
      .run(
        JSON.stringify({ channelKey: 'dm:staff-510', conversationType: 'dm', conversationId: 'c510', hmStaffId: 'staff-510' }),
        '请选择：\n1. 岗位B（HR-B）｜JD画像澄清\n2. 岗位A（HR-A）｜简历筛选进度提醒',
        Date.now() - 4000,
      );
    raw.close();

    const fakeApi = createFakeDingTalkApi();
    const gw = createGateway({
      dbPath: ':memory:',
      heartbeatMs: 0,
      logger: silent,
      dingtalkHub: {
        dbPath,
        dingtalkApi: fakeApi,
        allowedHosts: ['hr-a', 'hr-b', 'hr-c'],
        retryIntervalMs: 0,
        retryBaseDelayMs: 0,
      },
    });
    try {
      const store = gw.dingtalkHub.store;
      assert.equal(
        store.db.prepare(`SELECT status FROM dingtalk_pending_prompts WHERE prompt_id = 'prm-misbound-ba'`).get().status,
        'superseded',
      );
      await gw.dingtalkHub.processPendingDeliveries({ ignoreBackoff: true });
      assert.ok(!fakeApi.sentDms.some((d) => d.markdown.includes('岗位B（HR-B）')));
      const caDm = fakeApi.sentDms.find((d) => d.userIds.includes('staff-510'));
      assert.ok(caDm);
      assert.ok(caDm.markdown.includes('1. 岗位C（HR-C）'));
      assert.ok(caDm.markdown.includes('2. 岗位A（HR-A）'));
    } finally {
      await gw.close();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// =========================================================================
// Round-6 Regression Tests (P0-R6-01, P1-R6-02..10)
// =========================================================================

test('REG-P0-R6-01: Shared topicRootId enforces persistent scope lease AND preserves pending=true to block unlinked cross-speaker streaming/delivery', async () => {
  const fakeApi = createFakeDingTalkApi();
  const streamedChunks = [];
  const createdCards = [];
  fakeApi.createAndDeliverAiCard = async (p) => {
    const id = `card-r601-${createdCards.length + 1}`;
    createdCards.push({ id, ...p });
    return { outTrackId: id };
  };
  fakeApi.markAiCardInputing = async () => ({});
  fakeApi.streamAiCard = async (p) => {
    streamedChunks.push(p);
    return {};
  };
  fakeApi.finalizeAiCard = async () => ({});

  // Part A: Shared topicRootId POST returns `pending: true` (race with another speaker's reply) ->
  // MUST persist `sent_pending_on_post = 1`, stream 0 leaked text, and fail closed as `unattributable_blocked`!
  const topicItems = [
    { id: 'u-prev-a', from: 'user', kind: 'user', topic: 'topic-shared-601', text: '甲的问题' },
  ];
  let botRunning = false;
  let pollStep = 0;

  const gw = createGateway({
    dbPath: ':memory:',
    heartbeatMs: 0,
    logger: silent,
    dingtalkHub: {
      dingtalkApi: fakeApi,
      aiCardTemplateId: 'tpl-r601',
      allowedHosts: ['hr-zhupeng-mac'],
      defaultHostId: 'hr-zhupeng-mac',
      pollIntervalMs: 8,
      replyTimeoutMs: 400,
      retryIntervalMs: 0,
      retryBaseDelayMs: 0,
      isHostOnline: () => true,
      hostSupportsInternalDsh: () => true,
      dispatchInternalDshRequest: async (_hostId, req) => {
        if (req.path === '/__dsh_bots/state') {
          return {
            status: 200,
            body: JSON.stringify({
              bots: [{ id: 'bot-zp', handle: 'zp', status: botRunning ? 'running' : 'idle' }],
            }),
          };
        }
        if (req.path === '/__dsh_bots/send') {
          const body = JSON.parse(req.body || '{}');
          topicItems.push({
            id: 'u-b-pending',
            from: 'user',
            kind: 'user',
            topic: 'topic-shared-601',
            thread: 'panel:s1:topic-shared-601',
            text: body.text,
            pending: true,
          });
          botRunning = true;
          return {
            status: 200,
            body: JSON.stringify({
              ok: true,
              message: {
                id: 'u-b-pending',
                topic: 'topic-shared-601',
                thread: 'panel:s1:topic-shared-601',
                pending: true,
              },
            }),
          };
        }
        if (req.path.startsWith('/__dsh_bots/messages')) {
          if (topicItems.some((m) => m.id === 'u-b-pending')) {
            pollStep += 1;
            if (pollStep === 1) {
              const uB = topicItems.find((m) => m.id === 'u-b-pending');
              uB.pending = false;
              topicItems.push({
                id: 'b-leaked-a',
                from: 'bot-zp',
                to: 'user',
                kind: 'reply',
                topic: 'topic-shared-601',
                thread: 'panel:s1:topic-shared-601',
                text: '给甲的机密答复-严禁推给乙',
              });
            } else if (pollStep >= 2) {
              botRunning = false;
            }
          }
          return {
            status: 200,
            body: JSON.stringify({
              items: topicItems.map((m) => ({ ...m })),
              threads: { 'topic-shared-601': { running: botRunning, answering: botRunning } },
            }),
          };
        }
        return { status: 404, body: '{}' };
      },
    },
  });
  gw.store.issue({ hostId: 'hr-zhupeng-mac', label: '朱鹏' });

  try {
    const store = gw.dingtalkHub.store;
    store.recordOutboundAsk({
      askId: 'ask-shared-601-b',
      hostId: 'hr-zhupeng-mac',
      hrLabel: '朱鹏',
      channelKey: 'dm:staff-b',
      targetType: 'dm',
      targetId: 'staff-b',
      jobTitle: '共享话题岗',
      scene: 'interview_schedule',
      questions: ['确认时间'],
      topicRootId: 'topic-shared-601',
    });

    const resB = await gw.dingtalkHub.processIncomingMessage(
      extractDingTalkCallbackMessage({
        msgId: 'r601-b1',
        conversationType: '1',
        conversationId: 'cid-b',
        senderStaffId: 'staff-b',
        senderNick: '乙面试官',
        msgtype: 'text',
        text: { content: '乙的回复' },
      }),
    );

    assert.equal(resB.status, 'unattributable_blocked');
    const dlvB = store.getDelivery(resB.deliveryId);
    assert.equal(dlvB.sentPendingOnPost, true, 'Shared topicRootId MUST preserve sentPendingOnPost=true!');
    assert.equal(
      streamedChunks.some((c) => String(c.content || '').includes('给甲的机密答复')),
      false,
      'MUST NEVER stream A reply into B AI card on shared topic!',
    );
    assert.equal(
      fakeApi.sentDms.some((d) => String(d.markdown || '').includes('给甲的机密答复')),
      false,
      'MUST NEVER DM A reply to B on shared topic!',
    );

    // Reconcile Part A's draining shared-topic lease once bot is idle -> releases `topic:topic-shared-601` lease!
    const released = await gw.dingtalkHub.reconcileDrainingLeases();
    assert.equal(released, 1, 'reconcileDrainingLeases MUST reconcile and release draining topic scope lease!');

    // Part B: Persistent scope lease `(host_id, bot_id, 'topic:topic-shared-601')` blocks concurrent C while A holds it!
    store.enqueuePendingDelivery({
      deliveryId: 'dlv-active-a',
      hostId: 'hr-zhupeng-mac',
      channelKey: 'dm:staff-a',
      msgId: 'm-active-a',
      msg: { channelKey: 'dm:staff-a', conversationType: 'dm', conversationId: 'cid-a', hmStaffId: 'staff-a' },
      envelopeText: 'env-a',
      scene: 'interview_schedule',
      jobTitle: '共享话题岗',
      topicRootId: 'topic-shared-601',
    });
    const acqA = store.tryAcquireMainTimelineLease('hr-zhupeng-mac', 'bot-zp', 'dlv-active-a', Date.now(), 'topic:topic-shared-601');
    assert.equal(acqA.acquired, true);
    store.recordOutboundAsk({
      askId: 'ask-shared-601-c',
      hostId: 'hr-zhupeng-mac',
      hrLabel: '朱鹏',
      channelKey: 'dm:staff-c',
      targetType: 'dm',
      targetId: 'staff-c',
      jobTitle: '共享话题岗',
      scene: 'interview_schedule',
      questions: ['确认时间'],
      topicRootId: 'topic-shared-601',
    });
    const cardsBeforeC = createdCards.length;
    const resC = await gw.dingtalkHub.processIncomingMessage(
      extractDingTalkCallbackMessage({
        msgId: 'r601-c1',
        conversationType: '1',
        conversationId: 'cid-c',
        senderStaffId: 'staff-c',
        senderNick: '丙面试官',
        msgtype: 'text',
        text: { content: '丙的回复' },
      }),
    );
    assert.equal(resC.status, 'queued_timeline_lease');
    assert.equal(createdCards.length, cardsBeforeC, 'Blocked shared-topic turn MUST create 0 AI cards!');
    assert.equal(store.getDelivery(resC.deliveryId).attempts, 0, 'Lease wait MUST burn 0 attempts!');
  } finally {
    await gw.close();
  }
});

test('REG-P1-R6-02: Two consecutive "1" messages queued during failed corrective C/A are BOTH rejected even after first "1" delivers C/A and unblocks', async () => {
  const fakeApi = createFakeDingTalkApi();
  let failInitialBa = true;
  let failCorrectiveCa = true;
  let releaseDelayedBa = null;
  let delayedBaStarted = null;
  const delayedBaStartedPromise = new Promise((r) => {
    delayedBaStarted = r;
  });
  const origSendDm = fakeApi.sendDirectMarkdown.bind(fakeApi);
  fakeApi.sendDirectMarkdown = async (p) => {
    if (p.markdown.includes('岗位B（HR-B）')) {
      if (failInitialBa) {
        failInitialBa = false;
        throw new Error('INIT_BA_500');
      }
      delayedBaStarted();
      await new Promise((r) => {
        releaseDelayedBa = r;
      });
    }
    if (p.markdown.includes('提醒：您的待回复事项已更新') && failCorrectiveCa) {
      throw new Error('CORR_CA_500');
    }
    return origSendDm(p);
  };

  const sentHosts = [];
  let sendSeq = 0;
  const gw = createGateway({
    dbPath: ':memory:',
    heartbeatMs: 0,
    logger: silent,
    dingtalkHub: {
      dingtalkApi: fakeApi,
      allowedHosts: ['hr-a', 'hr-b', 'hr-c'],
      pollIntervalMs: 8,
      retryIntervalMs: 0,
      retryBaseDelayMs: 0,
      isHostOnline: () => true,
      hostSupportsInternalDsh: () => true,
      dispatchInternalDshRequest: async (hostId, req) => {
        if (req.path === '/__dsh_bots/state') {
          return { status: 200, body: JSON.stringify({ bots: [{ id: `bot-${hostId}`, handle: 'zp', status: 'idle' }] }) };
        }
        if (req.path === '/__dsh_bots/send') {
          sendSeq += 1;
          sentHosts.push(hostId);
          return { status: 200, body: JSON.stringify({ ok: true, message: { id: `u-${sendSeq}`, thread: 'panel:s1' } }) };
        }
        return {
          status: 200,
          body: JSON.stringify({
            items: [
              { id: `u-${sendSeq}`, from: 'user', kind: 'user', thread: 'panel:s1', text: 'q' },
              { id: `b-${sendSeq}`, from: `bot-${hostId}`, to: 'user', kind: 'reply', thread: 'panel:s1', text: 'ok' },
            ],
            threads: {},
          }),
        };
      },
    },
  });
  gw.store.issue({ hostId: 'hr-a', label: 'HR-A' });
  gw.store.issue({ hostId: 'hr-b', label: 'HR-B' });
  gw.store.issue({ hostId: 'hr-c', label: 'HR-C' });

  try {
    const store = gw.dingtalkHub.store;
    store.recordOutboundAsk({ askId: 'ask-aa602001', hostId: 'hr-a', hrLabel: 'HR-A', channelKey: 'dm:staff-602', targetType: 'dm', targetId: 'staff-602', jobTitle: '岗位A', scene: 'interview_schedule', questions: ['QA'] });
    store.recordOutboundAsk({ askId: 'ask-bb602002', hostId: 'hr-b', hrLabel: 'HR-B', channelKey: 'dm:staff-602', targetType: 'dm', targetId: 'staff-602', jobTitle: '岗位B', scene: 'screening_reminder', questions: ['QB'] });

    await gw.dingtalkHub.processIncomingMessage(
      extractDingTalkCallbackMessage({ msgId: 'r602-m1', conversationType: '1', conversationId: 'c602', senderStaffId: 'staff-602', senderNick: '面试官', msgtype: 'text', text: { content: '明天下午' } }),
    );
    const inFlightRetry = gw.dingtalkHub.processPendingDeliveries({ ignoreBackoff: true });
    await delayedBaStartedPromise;

    await gw.dingtalkHub.processIncomingMessage(
      extractDingTalkCallbackMessage({ msgId: 'r602-m2', conversationType: '1', conversationId: 'c602', senderStaffId: 'staff-602', senderNick: '面试官', msgtype: 'text', text: { content: '#ask-bb602002 确认B' } }),
    );
    store.recordOutboundAsk({ askId: 'ask-cc602003', hostId: 'hr-c', hrLabel: 'HR-C', channelKey: 'dm:staff-602', targetType: 'dm', targetId: 'staff-602', jobTitle: '岗位C', scene: 'interview_schedule', questions: ['QC'] });
    store.recordOutboundAsk({ askId: 'ask-dd602004', hostId: 'hr-a', hrLabel: 'HR-A', channelKey: 'dm:staff-602', targetType: 'dm', targetId: 'staff-602', jobTitle: '岗位D', scene: 'general_notice', questions: ['QD'] });
    await gw.dingtalkHub.processIncomingMessage(
      extractDingTalkCallbackMessage({ msgId: 'r602-m3', conversationType: '1', conversationId: 'c602', senderStaffId: 'staff-602', senderNick: '面试官', msgtype: 'text', text: { content: '周五方便' } }),
    );

    releaseDelayedBa();
    await inFlightRetry;
    assert.equal(store.getDisambiguationState('dm:staff-602', 'staff-602').record?.numericChoiceBlocked, true);

    const msgOneA = extractDingTalkCallbackMessage({ msgId: 'r602-one-1', conversationType: '1', conversationId: 'c602', senderStaffId: 'staff-602', senderNick: '面试官', msgtype: 'text', text: { content: '1' } });
    const msgOneB = extractDingTalkCallbackMessage({ msgId: 'r602-one-2', conversationType: '1', conversationId: 'c602', senderStaffId: 'staff-602', senderNick: '面试官', msgtype: 'text', text: { content: '1' } });
    const recA = store.recordInboundEvent(msgOneA);
    const recB = store.recordInboundEvent(msgOneB);
    assert.equal(recA.receivedNumericBlocked, true);
    assert.equal(recB.receivedNumericBlocked, true);

    failCorrectiveCa = false;
    const hostsBeforeDrain = sentHosts.length;
    await gw.dingtalkHub.processPendingDeliveries({ ignoreBackoff: true });

    assert.equal(sentHosts.length, hostsBeforeDrain, 'Second pre-confirmation queued "1" MUST NOT route to C!');
    assert.equal(store.getInboundEvent(recA.inboundSeq).status, 'disambiguation_numeric_blocked');
    assert.equal(store.getInboundEvent(recB.inboundSeq).status, 'disambiguation_numeric_blocked');
    assert.equal(store.getDisambiguationState('dm:staff-602', 'staff-602').record?.numericChoiceBlocked, false);

    const freshRes = await gw.dingtalkHub.processIncomingMessage(
      extractDingTalkCallbackMessage({ msgId: 'r602-one-3', conversationType: '1', conversationId: 'c602', senderStaffId: 'staff-602', senderNick: '面试官', msgtype: 'text', text: { content: '1' } }),
    );
    assert.equal(freshRes.status, 'delivered');
    assert.equal(sentHosts.length, hostsBeforeDrain + 1);
  } finally {
    await gw.close();
  }
});

test('REG-P1-R6-03: Late stale B/A prompt throwing network response-lost error STILL sets numeric_choice_blocked=1 and blocks bare "1" until corrective C/D succeeds', async () => {
  const fakeApi = createFakeDingTalkApi();
  let failInitialBa = true;
  let failCorrectiveCd = true;
  let rejectDelayedBa = null;
  let delayedBaStarted = null;
  const delayedBaStartedPromise = new Promise((r) => {
    delayedBaStarted = r;
  });
  const origSendDm = fakeApi.sendDirectMarkdown.bind(fakeApi);
  fakeApi.sendDirectMarkdown = async (p) => {
    if (p.markdown.includes('岗位B（HR-B）')) {
      if (failInitialBa) {
        failInitialBa = false;
        throw new Error('INIT_BA_500');
      }
      delayedBaStarted();
      await new Promise((_res, rej) => {
        rejectDelayedBa = () => rej(new Error('ETIMEDOUT: response lost after DingTalk received stale B/A'));
      });
    }
    if (p.markdown.includes('提醒：您的待回复事项已更新') && failCorrectiveCd) {
      throw new Error('CORRECTIVE_CD_500');
    }
    return origSendDm(p);
  };

  const sentHosts = [];
  const gw = createGateway({
    dbPath: ':memory:',
    heartbeatMs: 0,
    logger: silent,
    dingtalkHub: {
      dingtalkApi: fakeApi,
      allowedHosts: ['hr-a', 'hr-b', 'hr-c'],
      pollIntervalMs: 8,
      retryIntervalMs: 0,
      retryBaseDelayMs: 0,
      isHostOnline: () => true,
      hostSupportsInternalDsh: () => true,
      dispatchInternalDshRequest: async (hostId, req) => {
        if (req.path === '/__dsh_bots/state') {
          return { status: 200, body: JSON.stringify({ bots: [{ id: `bot-${hostId}`, handle: 'zp', status: 'idle' }] }) };
        }
        if (req.path === '/__dsh_bots/send') {
          sentHosts.push(hostId);
          return { status: 200, body: JSON.stringify({ ok: true, message: { id: `u-${sentHosts.length}`, thread: 'panel:s1' } }) };
        }
        return {
          status: 200,
          body: JSON.stringify({
            items: [
              { id: `u-${sentHosts.length}`, from: 'user', kind: 'user', thread: 'panel:s1', text: 'q' },
              { id: `b-${sentHosts.length}`, from: `bot-${hostId}`, to: 'user', kind: 'reply', thread: 'panel:s1', text: 'ok' },
            ],
            threads: {},
          }),
        };
      },
    },
  });
  gw.store.issue({ hostId: 'hr-a', label: 'HR-A' });
  gw.store.issue({ hostId: 'hr-b', label: 'HR-B' });
  gw.store.issue({ hostId: 'hr-c', label: 'HR-C' });

  try {
    const store = gw.dingtalkHub.store;
    store.recordOutboundAsk({ askId: 'ask-aa603001', hostId: 'hr-a', hrLabel: 'HR-A', channelKey: 'dm:staff-603', targetType: 'dm', targetId: 'staff-603', jobTitle: '岗位A', scene: 'interview_schedule', questions: ['QA'] });
    store.recordOutboundAsk({ askId: 'ask-bb603002', hostId: 'hr-b', hrLabel: 'HR-B', channelKey: 'dm:staff-603', targetType: 'dm', targetId: 'staff-603', jobTitle: '岗位B', scene: 'screening_reminder', questions: ['QB'] });

    await gw.dingtalkHub.processIncomingMessage(
      extractDingTalkCallbackMessage({ msgId: 'r603-m1', conversationType: '1', conversationId: 'c603', senderStaffId: 'staff-603', senderNick: '面试官', msgtype: 'text', text: { content: '明天下午' } }),
    );
    const inFlightRetry = gw.dingtalkHub.processPendingDeliveries({ ignoreBackoff: true });
    await delayedBaStartedPromise;

    await gw.dingtalkHub.processIncomingMessage(
      extractDingTalkCallbackMessage({ msgId: 'r603-m2', conversationType: '1', conversationId: 'c603', senderStaffId: 'staff-603', senderNick: '面试官', msgtype: 'text', text: { content: '#ask-bb603002 确认B' } }),
    );
    store.recordOutboundAsk({ askId: 'ask-cc603003', hostId: 'hr-c', hrLabel: 'HR-C', channelKey: 'dm:staff-603', targetType: 'dm', targetId: 'staff-603', jobTitle: '岗位C', scene: 'interview_schedule', questions: ['QC'] });
    store.recordOutboundAsk({ askId: 'ask-dd603004', hostId: 'hr-a', hrLabel: 'HR-A', channelKey: 'dm:staff-603', targetType: 'dm', targetId: 'staff-603', jobTitle: '岗位D', scene: 'general_notice', questions: ['QD'] });
    await gw.dingtalkHub.processIncomingMessage(
      extractDingTalkCallbackMessage({ msgId: 'r603-m3', conversationType: '1', conversationId: 'c603', senderStaffId: 'staff-603', senderNick: '面试官', msgtype: 'text', text: { content: '周六方便' } }),
    );

    rejectDelayedBa();
    await inFlightRetry;
    assert.equal(store.getDisambiguationState('dm:staff-603', 'staff-603').record?.numericChoiceBlocked, true);

    const hostsBefore = sentHosts.length;
    const blocked = await gw.dingtalkHub.processIncomingMessage(
      extractDingTalkCallbackMessage({ msgId: 'r603-m4', conversationType: '1', conversationId: 'c603', senderStaffId: 'staff-603', senderNick: '面试官', msgtype: 'text', text: { content: '1' } }),
    );
    assert.equal(blocked.status, 'disambiguation_numeric_blocked');
    assert.equal(sentHosts.length, hostsBefore, 'MUST NOT route bare "1" after stale prompt threw unknown network error!');

    failCorrectiveCd = false;
    await gw.dingtalkHub.processPendingDeliveries({ ignoreBackoff: true });
    assert.equal(store.getDisambiguationState('dm:staff-603', 'staff-603').record?.numericChoiceBlocked, false);
  } finally {
    await gw.close();
  }
});

test('REG-P1-R6-06 & REG-P1-R6-07 (Hub): Allowlist-removed lease owner auto-drains so B proceeds AND permanent HTTP 400 ack marks ack_failed_permanent to unblock urgent follow-up', async () => {
  const fakeApi = createFakeDingTalkApi();
  let failFirstWith400 = true;
  const origSendDm = fakeApi.sendDirectMarkdown.bind(fakeApi);
  fakeApi.sendDirectMarkdown = async (p) => {
    if (failFirstWith400 && p.markdown.includes('首条400答复')) {
      const err = new Error('DingTalk API failed (400 Bad Request): invalid param');
      err.status = 400;
      throw err;
    }
    return origSendDm(p);
  };

  let sendSeq = 0;
  const gw = createGateway({
    dbPath: ':memory:',
    heartbeatMs: 0,
    logger: silent,
    dingtalkHub: {
      dingtalkApi: fakeApi,
      allowedHosts: ['hr-zhupeng-mac'],
      defaultHostId: 'hr-zhupeng-mac',
      allowedStaffIds: ['staff-b', 'staff-urgent'],
      pollIntervalMs: 8,
      retryIntervalMs: 0,
      retryBaseDelayMs: 0,
      isHostOnline: () => true,
      hostSupportsInternalDsh: () => true,
      dispatchInternalDshRequest: async (_hostId, req) => {
        if (req.path === '/__dsh_bots/state') {
          return { status: 200, body: JSON.stringify({ bots: [{ id: 'bot-zp', handle: 'zp', status: 'idle' }] }) };
        }
        if (req.path === '/__dsh_bots/send') {
          sendSeq += 1;
          const body = JSON.parse(req.body || '{}');
          return {
            status: 200,
            body: JSON.stringify({ ok: true, message: { id: `u-${sendSeq}`, thread: 'panel:s1', text: body.text } }),
          };
        }
        return {
          status: 200,
          body: JSON.stringify({
            items: [
              { id: `u-${sendSeq}`, from: 'user', kind: 'user', thread: 'panel:s1', text: 'q' },
              {
                id: `b-${sendSeq}`,
                from: 'bot-zp',
                to: 'user',
                kind: 'reply',
                thread: 'panel:s1',
                text: sendSeq === 2 ? '首条400答复' : '正常送达答复',
              },
            ],
            threads: {},
          }),
        };
      },
    },
  });
  gw.store.issue({ hostId: 'hr-zhupeng-mac', label: '朱鹏' });

  try {
    const store = gw.dingtalkHub.store;
    store.enqueuePendingDelivery({
      deliveryId: 'dlv-removed-a',
      hostId: 'hr-zhupeng-mac',
      channelKey: 'dm:staff-a',
      msgId: 'm-a-1',
      msg: { channelKey: 'dm:staff-a', conversationType: 'dm', conversationId: 'cid-a', hmStaffId: 'staff-a' },
      envelopeText: 'env-a',
      scene: 'interview_schedule',
      jobTitle: '岗A',
    });
    store.markDeliverySentToBot('dlv-removed-a', {
      botId: 'bot-zp',
      sentMsgId: 'u-old-a',
      sentThread: 'panel:s1',
      topicRootId: 'u-old-a',
      usingExistingTopic: false,
    });
    store.tryAcquireMainTimelineLease('hr-zhupeng-mac', 'bot-zp', 'dlv-removed-a', Date.now());

    store.recordInboundEvent(
      extractDingTalkCallbackMessage({
        msgId: 'r606-b1',
        conversationType: '1',
        conversationId: 'cid-b',
        senderStaffId: 'staff-b',
        senderNick: '乙',
        msgtype: 'text',
        text: { content: '乙的消息' },
      }),
    );
    await gw.dingtalkHub.processPendingDeliveries({ ignoreBackoff: true });
    assert.equal(store.getDelivery('dlv-removed-a').status, 'blocked_allowlist');
    assert.ok(fakeApi.sentDms.some((d) => d.userIds.includes('staff-b')), 'Removed owner active lease MUST drain so B delivers!');

    const m1 = extractDingTalkCallbackMessage({
      msgId: 'r607-u1',
      conversationType: '1',
      conversationId: 'cid-u',
      senderStaffId: 'staff-urgent',
      senderNick: '面试官',
      msgtype: 'text',
      text: { content: '普通消息' },
    });
    const m2 = extractDingTalkCallbackMessage({
      msgId: 'r607-u2',
      conversationType: '1',
      conversationId: 'cid-u',
      senderStaffId: 'staff-urgent',
      senderNick: '面试官',
      msgtype: 'text',
      text: { content: '紧急改期到下午三点' },
    });
    const r1 = await gw.dingtalkHub.processIncomingMessage(m1);
    assert.equal(r1.status, 'ack_failed_permanent');
    const dlv1 = store.getDelivery(r1.deliveryId);
    assert.equal(dlv1.status, 'ack_failed_permanent');
    assert.equal(dlv1.replyText, '首条400答复', 'replyText MUST be preserved for operator recovery!');

    const r2 = await gw.dingtalkHub.processIncomingMessage(m2);
    assert.equal(r2.status, 'delivered');
    assert.ok(fakeApi.sentDms.some((d) => d.userIds.includes('staff-urgent') && d.markdown === '正常送达答复'));
  } finally {
    await gw.close();
  }
});

test('REG-P1-R6-08 & REG-P1-R6-09: Standalone bridge import preserves confirmed_sent_seq (never falls back to old JD) AND pre_post_tail_msg_id / empty-anchor fail-closed prevents double POST', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dt-r608-r609-'));
  const dbPath = path.join(tmpDir, 'bridge-import.sqlite');
  try {
    const raw = new DatabaseSync(dbPath);
    const t0 = Date.now() - 20_000;
    raw.exec(`
      CREATE TABLE dingtalk_outbound_asks (
        ask_id TEXT PRIMARY KEY,
        channel_key TEXT NOT NULL,
        target_type TEXT NOT NULL,
        target_id TEXT NOT NULL,
        job_title TEXT NOT NULL,
        scene TEXT NOT NULL DEFAULT 'jd_clarify',
        questions_json TEXT NOT NULL,
        topic_root_id TEXT NOT NULL DEFAULT '',
        sent_at INTEGER NOT NULL,
        sent_seq INTEGER NOT NULL DEFAULT 0,
        replied_at INTEGER,
        status TEXT NOT NULL DEFAULT 'open'
      );
      CREATE TABLE dingtalk_inbound_events (
        inbound_seq INTEGER PRIMARY KEY AUTOINCREMENT,
        msg_id TEXT NOT NULL UNIQUE,
        channel_key TEXT NOT NULL,
        sender_staff_id TEXT NOT NULL DEFAULT '',
        msg_json TEXT NOT NULL,
        delivery_id TEXT NOT NULL DEFAULT '',
        merged_text TEXT NOT NULL DEFAULT '',
        effective_sender_staff_id TEXT NOT NULL DEFAULT '',
        effective_sender_name TEXT NOT NULL DEFAULT '',
        resolved_ask_id TEXT NOT NULL DEFAULT '',
        resolved_scene TEXT NOT NULL DEFAULT '',
        resolved_job_title TEXT NOT NULL DEFAULT '',
        resolved_topic_root_id TEXT NOT NULL DEFAULT '',
        confirmed_sent_seq INTEGER NOT NULL DEFAULT 0,
        envelope_text TEXT NOT NULL DEFAULT '',
        bot_id TEXT NOT NULL DEFAULT '',
        using_existing_topic INTEGER NOT NULL DEFAULT 0,
        pre_post_tail_msg_id TEXT NOT NULL DEFAULT '',
        sent_msg_id TEXT NOT NULL DEFAULT '',
        sent_thread TEXT NOT NULL DEFAULT '',
        sent_pending_on_post INTEGER NOT NULL DEFAULT 0,
        excluded_reply_ids_json TEXT NOT NULL DEFAULT '[]',
        reply_msg_id TEXT NOT NULL DEFAULT '',
        reply_text TEXT NOT NULL DEFAULT '',
        received_at INTEGER NOT NULL,
        processed_at INTEGER,
        next_retry_at INTEGER NOT NULL DEFAULT 0,
        attempts INTEGER NOT NULL DEFAULT 0,
        last_error TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'received'
      );
    `);
    raw
      .prepare(
        `INSERT INTO dingtalk_outbound_asks (ask_id, channel_key, target_type, target_id, job_title, scene, questions_json, sent_at, sent_seq, status)
         VALUES ('ask-jd-608', 'dm:staff-608', 'dm', 'staff-608', '老JD岗', 'jd_clarify', '["JD"]', ?, 1, 'open')`,
      )
      .run(t0);
    raw
      .prepare(
        `INSERT INTO dingtalk_outbound_asks (ask_id, channel_key, target_type, target_id, job_title, scene, questions_json, sent_at, sent_seq, status)
         VALUES ('ask-iv-608', 'dm:staff-608', 'dm', 'staff-608', '约面岗', 'interview_schedule', '["约面"]', ?, 2, 'open')`,
      )
      .run(t0 + 1000);

    const msg608 = extractDingTalkCallbackMessage({
      msgId: 'r608-m1',
      conversationType: '1',
      conversationId: 'cid-608',
      senderStaffId: 'staff-608',
      senderNick: '面试官',
      msgtype: 'text',
      text: { content: '1' },
    });
    raw
      .prepare(
        `INSERT INTO dingtalk_inbound_events
          (msg_id, channel_key, sender_staff_id, msg_json, delivery_id, merged_text, effective_sender_staff_id, effective_sender_name, resolved_ask_id, resolved_scene, resolved_job_title, confirmed_sent_seq, envelope_text, received_at, status)
         VALUES ('r608-m1', 'dm:staff-608', 'staff-608', ?, 'bdlv-608-1', '周五上午十点', 'staff-608', '面试官', 'ask-iv-608', 'interview_schedule', '约面岗', 2, '[DINGTALK_HM_SESSION]\n[DINGTALK_SCENE:interview_schedule]\n[DINGTALK_DELIVERY_ID:bdlv-608-1]\n周五上午十点', ?, 'pending_post')`,
      )
      .run(JSON.stringify(msg608), t0 + 2000);

    const msg609a = extractDingTalkCallbackMessage({
      msgId: 'r609-m1',
      conversationType: '1',
      conversationId: 'cid-609a',
      senderStaffId: 'staff-609a',
      senderNick: '甲',
      msgtype: 'text',
      text: { content: '可能已发的原话' },
    });
    raw
      .prepare(
        `INSERT INTO dingtalk_inbound_events
          (msg_id, channel_key, sender_staff_id, msg_json, delivery_id, resolved_scene, resolved_job_title, envelope_text, bot_id, pre_post_tail_msg_id, received_at, status)
         VALUES ('r609-m1', 'dm:staff-609a', 'staff-609a', ?, 'bdlv-609-anchor', 'interview_schedule', '岗A', '[DINGTALK_DELIVERY_ID:bdlv-609-anchor]\n原话', 'bot-zp', 'm-anchor-609', ?, 'posting_unknown')`,
      )
      .run(JSON.stringify(msg609a), t0 + 3000);

    const msg609b = extractDingTalkCallbackMessage({
      msgId: 'r609-m2',
      conversationType: '1',
      conversationId: 'cid-609b',
      senderStaffId: 'staff-609b',
      senderNick: '乙',
      msgtype: 'text',
      text: { content: '无锚点的原话' },
    });
    raw
      .prepare(
        `INSERT INTO dingtalk_inbound_events
          (msg_id, channel_key, sender_staff_id, msg_json, delivery_id, resolved_scene, resolved_job_title, envelope_text, bot_id, pre_post_tail_msg_id, received_at, status)
         VALUES ('r609-m2', 'dm:staff-609b', 'staff-609b', ?, 'bdlv-609-empty', 'interview_schedule', '岗B', '[DINGTALK_DELIVERY_ID:bdlv-609-empty]\n无锚点', 'bot-zp', '', ?, 'posting_unknown')`,
      )
      .run(JSON.stringify(msg609b), t0 + 4000);
    raw.close();

    const fakeApi = createFakeDingTalkApi();
    const postedTexts = [];
    let sendSeq = 0;
    const gw = createGateway({
      dbPath: ':memory:',
      heartbeatMs: 0,
      logger: silent,
      dingtalkHub: {
        dbPath,
        dingtalkApi: fakeApi,
        allowedHosts: ['hr-zhupeng-mac'],
        legacyHostId: 'hr-zhupeng-mac',
        pollIntervalMs: 8,
        retryIntervalMs: 0,
        retryBaseDelayMs: 0,
        isHostOnline: () => true,
        hostSupportsInternalDsh: () => true,
        dispatchInternalDshRequest: async (_hostId, req) => {
          if (req.path === '/__dsh_bots/state') {
            return { status: 200, body: JSON.stringify({ bots: [{ id: 'bot-zp', handle: 'zp', status: 'idle' }] }) };
          }
          if (req.path === '/__dsh_bots/send') {
            sendSeq += 1;
            const body = JSON.parse(req.body || '{}');
            postedTexts.push(body.text);
            return { status: 200, body: JSON.stringify({ ok: true, message: { id: `u-imp-${sendSeq}`, thread: 'panel:s1' } }) };
          }
          return {
            status: 200,
            body: JSON.stringify({
              items: [
                { id: 'm-newer-1', from: 'user', kind: 'user', thread: 'panel:s1', text: 'unrelated' },
                ...(sendSeq > 0
                  ? [
                      { id: `u-imp-${sendSeq}`, from: 'user', kind: 'user', thread: 'panel:s1', text: 'q' },
                      { id: `b-imp-${sendSeq}`, from: 'bot-zp', to: 'user', kind: 'reply', thread: 'panel:s1', text: '收到' },
                    ]
                  : []),
              ],
              threads: {},
            }),
          };
        },
      },
    });
    gw.store.issue({ hostId: 'hr-zhupeng-mac', label: '朱鹏' });

    try {
      const store = gw.dingtalkHub.store;
      assert.equal(store.getDelivery('bdlv-608-1').confirmedSentSeq, 2);
      assert.equal(store.getDelivery('bdlv-609-anchor').prePostTailMsgId, 'm-anchor-609');

      await gw.dingtalkHub.processPendingDeliveries({ ignoreBackoff: true });
      assert.equal(store.getDelivery('bdlv-609-anchor').status, 'unknown_delivery_needs_reconcile');
      assert.equal(store.getDelivery('bdlv-609-empty').status, 'unknown_delivery_needs_reconcile');
      assert.equal(postedTexts.length, 1, 'ONLY bdlv-608-1 should POST; neither posting_unknown may double-POST!');
      assert.ok(postedTexts[0].includes('周五上午十点'));

      const followRes = await gw.dingtalkHub.processIncomingMessage(
        extractDingTalkCallbackMessage({
          msgId: 'r608-m2-follow',
          conversationType: '1',
          conversationId: 'cid-608',
          senderStaffId: 'staff-608',
          senderNick: '面试官',
          msgtype: 'text',
          text: { content: '改下午三点' },
        }),
      );
      assert.equal(followRes.status, 'delivered');
      assert.equal(postedTexts.length, 2);
      assert.ok(postedTexts[1].includes('[DINGTALK_SCENE:interview_schedule]'));
      assert.ok(!postedTexts[1].includes('[DINGTALK_SCENE:jd_clarify]'));
    } finally {
      await gw.close();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('REG-P1-R6-10 (Hub): Under requireExplicitReplyTo, unlinked reply seen while running terminates IMMEDIATELY on first confirmed idle (not 20 retries) and unblocks B', async () => {
  const fakeApi = createFakeDingTalkApi();
  let botRunning = true;
  let pollCountA = 0;
  let postCountB = 0;

  const gw = createGateway({
    dbPath: ':memory:',
    heartbeatMs: 0,
    logger: silent,
    dingtalkHub: {
      dingtalkApi: fakeApi,
      allowedHosts: ['hr-zhupeng-mac'],
      defaultHostId: 'hr-zhupeng-mac',
      pollIntervalMs: 8,
      replyTimeoutMs: 5000,
      retryIntervalMs: 0,
      retryBaseDelayMs: 0,
      isHostOnline: () => true,
      hostSupportsInternalDsh: () => true,
      dispatchInternalDshRequest: async (_hostId, req) => {
        if (req.path === '/__dsh_bots/state') {
          return {
            status: 200,
            body: JSON.stringify({ bots: [{ id: 'bot-zp', handle: 'zp', status: botRunning ? 'running' : 'idle' }] }),
          };
        }
        if (req.path === '/__dsh_bots/send') {
          postCountB += 1;
          return { status: 200, body: JSON.stringify({ ok: true, message: { id: 'u-b-610', thread: 'panel:s1' } }) };
        }
        if (req.path.startsWith('/__dsh_bots/messages')) {
          if (postCountB === 0) {
            pollCountA += 1;
            if (pollCountA >= 2) botRunning = false;
            return {
              status: 200,
              body: JSON.stringify({
                items: [
                  { id: 'u-a-610', from: 'user', kind: 'user', thread: 'panel:s1', text: 'A' },
                  { id: 'b-unlinked-610', from: 'bot-zp', to: 'user', kind: 'reply', thread: 'panel:s1', text: '无关联答复' },
                ],
                threads: {},
              }),
            };
          }
          return {
            status: 200,
            body: JSON.stringify({
              items: [
                { id: 'u-b-610', from: 'user', kind: 'user', thread: 'panel:s1', text: 'B' },
                { id: 'b-b-610', from: 'bot-zp', to: 'user', kind: 'reply', thread: 'panel:s1', text: '给乙的正常答复' },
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
    const store = gw.dingtalkHub.store;
    store.enqueuePendingDelivery({
      deliveryId: 'dlv-a-610',
      hostId: 'hr-zhupeng-mac',
      channelKey: 'dm:staff-a',
      msgId: 'm-a-610',
      msg: { channelKey: 'dm:staff-a', conversationType: 'dm', conversationId: 'cid-a', hmStaffId: 'staff-a' },
      envelopeText: 'env-a',
      scene: 'interview_schedule',
      jobTitle: '岗A',
    });
    store.markDeliverySentToBot('dlv-a-610', {
      botId: 'bot-zp',
      sentMsgId: 'u-a-610',
      sentThread: 'panel:s1',
      topicRootId: 'u-a-610',
      usingExistingTopic: false,
      sentPendingOnPost: true,
    });
    store.tryAcquireMainTimelineLease('hr-zhupeng-mac', 'bot-zp', 'dlv-a-610', Date.now());

    store.recordInboundEvent(
      extractDingTalkCallbackMessage({
        msgId: 'm-b-610',
        conversationType: '1',
        conversationId: 'cid-b',
        senderStaffId: 'staff-b',
        senderNick: '乙',
        msgtype: 'text',
        text: { content: '乙的消息' },
      }),
    );

    const tStart = Date.now();
    await gw.dingtalkHub.processPendingDeliveries({ ignoreBackoff: true });
    const elapsedMs = Date.now() - tStart;

    const dlvA = store.getDelivery('dlv-a-610');
    assert.equal(dlvA.status, 'unattributable_blocked', 'A MUST terminate immediately on first confirmed idle!');
    assert.equal(dlvA.sawUnattributableReply, true);
    assert.equal(dlvA.attempts, 1, 'MUST terminate on attempt 1 (NEVER burn 20 retries)!');
    assert.ok(elapsedMs < 2000, `Expected fast termination, took ${elapsedMs}ms`);
    assert.equal(postCountB, 1, 'B MUST be unblocked immediately after A drains!');
    assert.ok(fakeApi.sentDms.some((d) => d.userIds.includes('staff-b') && d.markdown === '给乙的正常答复'));
  } finally {
    await gw.close();
  }
});

test('REG-P0-R7-01: Upgrading aa34055 Hub DB OR importing aa34055 Bridge DB with shared-topic in-flight records forces sent_pending_on_post=1 + draining topic lease so A reply NEVER leaks to B', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dt-r701-'));
  const hubDbPath = path.join(tmpDir, 'hub-aa34055.sqlite');
  const bridgeDbPath = path.join(tmpDir, 'bridge-aa34055.sqlite');
  try {
    // --- Part A: Hub aa34055 original DB upgrade (2-key leases table without scope_key) ---
    const rawHub = new DatabaseSync(hubDbPath);
    rawHub.exec(`
      CREATE TABLE dingtalk_main_timeline_leases (
        host_id TEXT NOT NULL,
        bot_id TEXT NOT NULL,
        owner_delivery_id TEXT NOT NULL,
        state TEXT NOT NULL DEFAULT 'active',
        baseline_msg_id TEXT NOT NULL DEFAULT '',
        sent_msg_id TEXT NOT NULL DEFAULT '',
        sent_thread TEXT NOT NULL DEFAULT '',
        acquired_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (host_id, bot_id)
      );
      CREATE TABLE dingtalk_pending_deliveries (
        delivery_id TEXT PRIMARY KEY,
        inbound_seq INTEGER NOT NULL DEFAULT 0,
        host_id TEXT NOT NULL,
        channel_key TEXT NOT NULL,
        msg_id TEXT NOT NULL DEFAULT '',
        payload_json TEXT NOT NULL,
        envelope_text TEXT NOT NULL,
        scene TEXT NOT NULL DEFAULT 'interview_schedule',
        job_title TEXT NOT NULL DEFAULT '',
        topic_root_id TEXT NOT NULL DEFAULT '',
        ask_id TEXT NOT NULL DEFAULT '',
        bot_id TEXT NOT NULL DEFAULT '',
        sent_msg_id TEXT NOT NULL DEFAULT '',
        sent_thread TEXT NOT NULL DEFAULT '',
        using_existing_topic INTEGER NOT NULL DEFAULT 0,
        sent_pending_on_post INTEGER NOT NULL DEFAULT 0,
        pre_post_tail_msg_id TEXT NOT NULL DEFAULT '',
        posting_started_at INTEGER NOT NULL DEFAULT 0,
        excluded_reply_ids_json TEXT NOT NULL DEFAULT '[]',
        reply_msg_id TEXT NOT NULL DEFAULT '',
        reply_text TEXT NOT NULL DEFAULT '',
        offline_notified INTEGER NOT NULL DEFAULT 0,
        expired_from_status TEXT NOT NULL DEFAULT '',
        claim_token TEXT NOT NULL DEFAULT '',
        claimed_at INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        next_retry_at INTEGER NOT NULL DEFAULT 0,
        attempts INTEGER NOT NULL DEFAULT 0,
        max_attempts INTEGER NOT NULL DEFAULT 20,
        last_error TEXT NOT NULL DEFAULT '',
        delivered_at INTEGER,
        status TEXT NOT NULL DEFAULT 'pending'
      );
    `);
    const nowTs = Date.now();
    rawHub
      .prepare(
        `INSERT INTO dingtalk_pending_deliveries
          (delivery_id, inbound_seq, host_id, channel_key, msg_id, payload_json, envelope_text, scene, job_title, topic_root_id, bot_id, sent_msg_id, sent_thread, using_existing_topic, sent_pending_on_post, created_at, status)
         VALUES (?, ?, 'hr-zhupeng-mac', ?, ?, ?, ?, 'interview_schedule', '共享岗位', 'tp-shared-701', 'bot-zp', ?, 'panel:s1', 1, 0, ?, 'awaiting_reply')`,
      )
      .run(
        'dlv-701-a',
        1,
        'dm:staff-a',
        'm-701-a',
        JSON.stringify({ channelKey: 'dm:staff-a', conversationType: 'dm', conversationId: 'cid-a', hmStaffId: 'staff-a', text: '甲问' }),
        'env-a',
        'u-701-a',
        nowTs - 5000,
      );
    rawHub
      .prepare(
        `INSERT INTO dingtalk_pending_deliveries
          (delivery_id, inbound_seq, host_id, channel_key, msg_id, payload_json, envelope_text, scene, job_title, topic_root_id, bot_id, sent_msg_id, sent_thread, using_existing_topic, sent_pending_on_post, created_at, status)
         VALUES (?, ?, 'hr-zhupeng-mac', ?, ?, ?, ?, 'interview_schedule', '共享岗位', 'tp-shared-701', 'bot-zp', ?, 'panel:s1', 1, 0, ?, 'awaiting_reply')`,
      )
      .run(
        'dlv-701-b',
        2,
        'dm:staff-b',
        'm-701-b',
        JSON.stringify({ channelKey: 'dm:staff-b', conversationType: 'dm', conversationId: 'cid-b', hmStaffId: 'staff-b', text: '乙问' }),
        'env-b',
        'u-701-b',
        nowTs - 4000,
      );
    rawHub.close();

    const fakeApiA = createFakeDingTalkApi();
    const gwA = createGateway({
      dbPath: ':memory:',
      heartbeatMs: 0,
      logger: silent,
      dingtalkHub: {
        dbPath: hubDbPath,
        dingtalkApi: fakeApiA,
        allowedHosts: ['hr-zhupeng-mac'],
        pollIntervalMs: 8,
        replyTimeoutMs: 120,
        retryIntervalMs: 0,
        retryBaseDelayMs: 0,
        isHostOnline: () => true,
        hostSupportsInternalDsh: () => true,
        dispatchInternalDshRequest: async (_hostId, req) => {
          if (req.path === '/__dsh_bots/state') {
            return { status: 200, body: JSON.stringify({ bots: [{ id: 'bot-zp', handle: 'zp', status: 'idle' }] }) };
          }
          return {
            status: 200,
            body: JSON.stringify({
              items: [
                { id: 'u-701-a', from: 'user', kind: 'user', topic: 'tp-shared-701', text: '甲问' },
                { id: 'u-701-b', from: 'user', kind: 'user', topic: 'tp-shared-701', text: '乙问' },
                { id: 'b-701-a', from: 'bot-zp', to: 'user', kind: 'reply', topic: 'tp-shared-701', text: '甲的私密答复-701' },
              ],
              threads: { 'tp-shared-701': { answering: false, running: false } },
            }),
          };
        },
      },
    });
    gwA.store.issue({ hostId: 'hr-zhupeng-mac', label: '朱鹏' });
    try {
      assert.equal(gwA.dingtalkHub.store.getDelivery('dlv-701-a').sentPendingOnPost, true);
      assert.equal(gwA.dingtalkHub.store.getDelivery('dlv-701-b').sentPendingOnPost, true);
      assert.equal(
        gwA.dingtalkHub.store.getMainTimelineLease('hr-zhupeng-mac', 'bot-zp', 'topic:tp-shared-701')?.state,
        'draining',
      );
      await gwA.dingtalkHub.processPendingDeliveries({ ignoreBackoff: true });
      assert.equal(gwA.dingtalkHub.store.getDelivery('dlv-701-b').status, 'unattributable_blocked');
      assert.equal(
        fakeApiA.sentDms.some((d) => d.userIds.includes('staff-b') && d.markdown.includes('甲的私密答复')),
        false,
        'Hub upgrade MUST leak 0 bytes of A reply to B!',
      );
    } finally {
      await gwA.close();
    }

    // --- Part B: Standalone aa34055 Bridge DB imported into Cloud Hub ---
    const rawBr = new DatabaseSync(bridgeDbPath);
    rawBr.exec(`
      CREATE TABLE dingtalk_bridge_main_timeline_leases (
        bot_id TEXT PRIMARY KEY,
        owner_delivery_id TEXT NOT NULL,
        state TEXT NOT NULL DEFAULT 'active',
        sent_msg_id TEXT NOT NULL DEFAULT '',
        sent_thread TEXT NOT NULL DEFAULT '',
        acquired_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE dingtalk_inbound_events (
        inbound_seq INTEGER PRIMARY KEY AUTOINCREMENT,
        msg_id TEXT NOT NULL UNIQUE,
        channel_key TEXT NOT NULL,
        sender_staff_id TEXT NOT NULL DEFAULT '',
        msg_json TEXT NOT NULL,
        delivery_id TEXT NOT NULL DEFAULT '',
        resolved_scene TEXT NOT NULL DEFAULT 'interview_schedule',
        resolved_job_title TEXT NOT NULL DEFAULT '共享岗位',
        resolved_topic_root_id TEXT NOT NULL DEFAULT '',
        envelope_text TEXT NOT NULL DEFAULT '',
        bot_id TEXT NOT NULL DEFAULT '',
        using_existing_topic INTEGER NOT NULL DEFAULT 1,
        sent_msg_id TEXT NOT NULL DEFAULT '',
        sent_thread TEXT NOT NULL DEFAULT '',
        sent_pending_on_post INTEGER NOT NULL DEFAULT 0,
        excluded_reply_ids_json TEXT NOT NULL DEFAULT '[]',
        reply_msg_id TEXT NOT NULL DEFAULT '',
        reply_text TEXT NOT NULL DEFAULT '',
        received_at INTEGER NOT NULL,
        processed_at INTEGER,
        status TEXT NOT NULL DEFAULT 'awaiting_reply'
      );
    `);
    rawBr
      .prepare(
        `INSERT INTO dingtalk_inbound_events
          (msg_id, channel_key, sender_staff_id, msg_json, delivery_id, resolved_topic_root_id, envelope_text, bot_id, using_existing_topic, sent_msg_id, sent_thread, sent_pending_on_post, received_at, status)
         VALUES (?, ?, ?, ?, ?, 'tp-br-701', ?, 'bot-zp', 1, ?, 'panel:s1', 0, ?, 'awaiting_reply')`,
      )
      .run(
        'bm-701-a',
        'dm:staff-a',
        'staff-a',
        JSON.stringify({ channelKey: 'dm:staff-a', conversationType: 'dm', conversationId: 'cid-a', hmStaffId: 'staff-a', text: '甲问' }),
        'bdlv-701-a',
        'env-a',
        'bu-701-a',
        nowTs - 5000,
      );
    rawBr
      .prepare(
        `INSERT INTO dingtalk_inbound_events
          (msg_id, channel_key, sender_staff_id, msg_json, delivery_id, resolved_topic_root_id, envelope_text, bot_id, using_existing_topic, sent_msg_id, sent_thread, sent_pending_on_post, received_at, status)
         VALUES (?, ?, ?, ?, ?, 'tp-br-701', ?, 'bot-zp', 1, ?, 'panel:s1', 0, ?, 'awaiting_reply')`,
      )
      .run(
        'bm-701-b',
        'dm:staff-b',
        'staff-b',
        JSON.stringify({ channelKey: 'dm:staff-b', conversationType: 'dm', conversationId: 'cid-b', hmStaffId: 'staff-b', text: '乙问' }),
        'bdlv-701-b',
        'env-b',
        'bu-701-b',
        nowTs - 4000,
      );
    rawBr.close();

    const fakeApiB = createFakeDingTalkApi();
    const gwB = createGateway({
      dbPath: ':memory:',
      heartbeatMs: 0,
      logger: silent,
      dingtalkHub: {
        dbPath: bridgeDbPath,
        dingtalkApi: fakeApiB,
        allowedHosts: ['hr-zhupeng-mac'],
        legacyHostId: 'hr-zhupeng-mac',
        pollIntervalMs: 8,
        replyTimeoutMs: 120,
        retryIntervalMs: 0,
        retryBaseDelayMs: 0,
        isHostOnline: () => true,
        hostSupportsInternalDsh: () => true,
        dispatchInternalDshRequest: async (_hostId, req) => {
          if (req.path === '/__dsh_bots/state') {
            return { status: 200, body: JSON.stringify({ bots: [{ id: 'bot-zp', handle: 'zp', status: 'idle' }] }) };
          }
          return {
            status: 200,
            body: JSON.stringify({
              items: [
                { id: 'bu-701-a', from: 'user', kind: 'user', topic: 'tp-br-701', text: '甲问' },
                { id: 'bu-701-b', from: 'user', kind: 'user', topic: 'tp-br-701', text: '乙问' },
                { id: 'bb-701-a', from: 'bot-zp', to: 'user', kind: 'reply', topic: 'tp-br-701', text: '桥接甲的私密答复-701' },
              ],
              threads: { 'tp-br-701': { answering: false, running: false } },
            }),
          };
        },
      },
    });
    gwB.store.issue({ hostId: 'hr-zhupeng-mac', label: '朱鹏' });
    try {
      assert.equal(gwB.dingtalkHub.store.getDelivery('bdlv-701-a').sentPendingOnPost, true);
      assert.equal(gwB.dingtalkHub.store.getDelivery('bdlv-701-b').sentPendingOnPost, true);
      assert.equal(
        gwB.dingtalkHub.store.getMainTimelineLease('hr-zhupeng-mac', 'bot-zp', 'topic:tp-br-701')?.state,
        'draining',
      );
      await gwB.dingtalkHub.processPendingDeliveries({ ignoreBackoff: true });
      assert.equal(gwB.dingtalkHub.store.getDelivery('bdlv-701-b').status, 'unattributable_blocked');
      assert.equal(
        fakeApiB.sentDms.some((d) => d.userIds.includes('staff-b') && d.markdown.includes('桥接甲的私密答复')),
        false,
        'Bridge->Hub import MUST leak 0 bytes of A reply to B!',
      );
    } finally {
      await gwB.close();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('REG-P1-R7-02: Rapid "1 改到下午" + "2 给A的岗位要求" on same disambiguation version NEVER routes message 2 to B after message 1 consumes menu', async () => {
  const fakeApi = createFakeDingTalkApi();
  const sentToHost = [];
  let seq = 0;
  const gw = createGateway({
    dbPath: ':memory:',
    heartbeatMs: 0,
    logger: silent,
    dingtalkHub: {
      dingtalkApi: fakeApi,
      allowedHosts: ['hr-a', 'hr-b'],
      pollIntervalMs: 8,
      retryIntervalMs: 0,
      retryBaseDelayMs: 0,
      isHostOnline: () => true,
      hostSupportsInternalDsh: () => true,
      dispatchInternalDshRequest: async (hostId, req) => {
        if (req.path === '/__dsh_bots/state') {
          return { status: 200, body: JSON.stringify({ bots: [{ id: `bot-${hostId}`, handle: 'zp', status: 'idle' }] }) };
        }
        if (req.path === '/__dsh_bots/send') {
          seq += 1;
          const body = JSON.parse(req.body || '{}');
          sentToHost.push({ hostId, text: body.text });
          return { status: 200, body: JSON.stringify({ ok: true, message: { id: `u-702-${seq}`, thread: 'panel:s1' } }) };
        }
        return {
          status: 200,
          body: JSON.stringify({
            items: [
              { id: `u-702-${seq}`, from: 'user', kind: 'user', thread: 'panel:s1', text: 'q' },
              { id: `b-702-${seq}`, from: `bot-${hostId}`, to: 'user', kind: 'reply', thread: 'panel:s1', text: `ok-${hostId}` },
            ],
            threads: {},
          }),
        };
      },
    },
  });
  gw.store.issue({ hostId: 'hr-a', label: 'HR-A' });
  gw.store.issue({ hostId: 'hr-b', label: 'HR-B' });

  try {
    const store = gw.dingtalkHub.store;
    store.recordOutboundAsk({ askId: 'ask-702-a', hostId: 'hr-a', hrLabel: 'HR-A', channelKey: 'dm:staff-702', targetType: 'dm', targetId: 'staff-702', jobTitle: 'A岗位', scene: 'jd_clarify', questions: ['QA'] });
    store.recordOutboundAsk({ askId: 'ask-702-b', hostId: 'hr-b', hrLabel: 'HR-B', channelKey: 'dm:staff-702', targetType: 'dm', targetId: 'staff-702', jobTitle: 'B约面', scene: 'interview_schedule', questions: ['QB'] });

    const r0 = await gw.dingtalkHub.processIncomingMessage(
      extractDingTalkCallbackMessage({ msgId: 'r702-m0', conversationType: '1', conversationId: 'c702', senderStaffId: 'staff-702', senderNick: '面试官', msgtype: 'text', text: { content: '下午有空' } }),
    );
    assert.equal(r0.status, 'disambiguation_prompted');
    const disV1 = store.getDisambiguationState('dm:staff-702', 'staff-702').record;
    assert.ok(disV1.version >= 1 && !disV1.numericChoiceBlocked && disV1.promptConfirmedAt > 0);

    // Queue BOTH rapid messages while v1 is active
    const rec1 = store.recordInboundEvent(
      extractDingTalkCallbackMessage({ msgId: 'r702-m1', conversationType: '1', conversationId: 'c702', senderStaffId: 'staff-702', senderNick: '面试官', msgtype: 'text', text: { content: '1 改到下午' } }),
    );
    const rec2 = store.recordInboundEvent(
      extractDingTalkCallbackMessage({ msgId: 'r702-m2', conversationType: '1', conversationId: 'c702', senderStaffId: 'staff-702', senderNick: '面试官', msgtype: 'text', text: { content: '2 给A的岗位要求' } }),
    );
    assert.equal(rec1.receivedDisambiguationVersion, disV1.version);
    assert.equal(rec2.receivedDisambiguationVersion, disV1.version);

    await gw.dingtalkHub.processPendingDeliveries({ ignoreBackoff: true });

    assert.equal(sentToHost.length, 1, 'Message 2 MUST NOT silently route to B!');
    assert.equal(sentToHost[0].hostId, 'hr-b');
    assert.ok(!sentToHost[0].text.includes('给A的岗位要求'));
    assert.equal(store.getInboundEvent(rec2.inboundSeq).status, 'disambiguation_stale_reconfirm');
    assert.ok(
      fakeApi.sentDms.some((d) => d.markdown.includes('上一条菜单选择已生效') && d.markdown.includes('A岗位')),
      'MUST send re-confirmation card listing remaining open ask A!',
    );

    // User confirms option 1 (A岗位) on the fresh re-confirmation card -> delivers message 2 to hr-a!
    const confirmA = await gw.dingtalkHub.processIncomingMessage(
      extractDingTalkCallbackMessage({ msgId: 'r702-m3', conversationType: '1', conversationId: 'c702', senderStaffId: 'staff-702', senderNick: '面试官', msgtype: 'text', text: { content: '1' } }),
    );
    assert.equal(confirmA.status, 'delivered');
    assert.equal(sentToHost.length, 2);
    assert.equal(sentToHost[1].hostId, 'hr-a');
    assert.ok(sentToHost[1].text.includes('给A的岗位要求'));
  } finally {
    await gw.close();
  }
});

test('REG-P1-R7-03: New disambiguation C/A defaults to numeric_choice_blocked=1 & promptConfirmedAt=0 so bare "1" is blocked when initial prompt fails', async () => {
  const fakeApi = createFakeDingTalkApi();
  let failCaPrompt = true;
  const origSend = fakeApi.sendDirectMarkdown.bind(fakeApi);
  fakeApi.sendDirectMarkdown = async (p) => {
    if (p.markdown.includes('岗位C（HR-C）') && failCaPrompt) {
      throw new Error('CA_INITIAL_503');
    }
    return origSend(p);
  };
  const sentHosts = [];
  let seq = 0;
  const gw = createGateway({
    dbPath: ':memory:',
    heartbeatMs: 0,
    logger: silent,
    dingtalkHub: {
      dingtalkApi: fakeApi,
      allowedHosts: ['hr-a', 'hr-b', 'hr-c'],
      pollIntervalMs: 8,
      retryIntervalMs: 0,
      retryBaseDelayMs: 0,
      isHostOnline: () => true,
      hostSupportsInternalDsh: () => true,
      dispatchInternalDshRequest: async (hostId, req) => {
        if (req.path === '/__dsh_bots/state') {
          return { status: 200, body: JSON.stringify({ bots: [{ id: `bot-${hostId}`, handle: 'zp', status: 'idle' }] }) };
        }
        if (req.path === '/__dsh_bots/send') {
          seq += 1;
          sentHosts.push(hostId);
          return { status: 200, body: JSON.stringify({ ok: true, message: { id: `u-703-${seq}`, thread: 'panel:s1' } }) };
        }
        return {
          status: 200,
          body: JSON.stringify({
            items: [
              { id: `u-703-${seq}`, from: 'user', kind: 'user', thread: 'panel:s1', text: 'q' },
              { id: `b-703-${seq}`, from: `bot-${hostId}`, to: 'user', kind: 'reply', thread: 'panel:s1', text: 'ok' },
            ],
            threads: {},
          }),
        };
      },
    },
  });
  gw.store.issue({ hostId: 'hr-a', label: 'HR-A' });
  gw.store.issue({ hostId: 'hr-b', label: 'HR-B' });
  gw.store.issue({ hostId: 'hr-c', label: 'HR-C' });

  try {
    const store = gw.dingtalkHub.store;
    // Round 1: B/A shown -> user selects 1 (B)
    store.recordOutboundAsk({ askId: 'ask-703-a', hostId: 'hr-a', hrLabel: 'HR-A', channelKey: 'dm:staff-703', targetType: 'dm', targetId: 'staff-703', jobTitle: '岗位A', scene: 'jd_clarify', questions: ['QA'] });
    store.recordOutboundAsk({ askId: 'ask-703-b', hostId: 'hr-b', hrLabel: 'HR-B', channelKey: 'dm:staff-703', targetType: 'dm', targetId: 'staff-703', jobTitle: '岗位B', scene: 'interview_schedule', questions: ['QB'] });
    await gw.dingtalkHub.processIncomingMessage(
      extractDingTalkCallbackMessage({ msgId: 'r703-1', conversationType: '1', conversationId: 'c703', senderStaffId: 'staff-703', senderNick: '面试官', msgtype: 'text', text: { content: '第一轮' } }),
    );
    const selB = await gw.dingtalkHub.processIncomingMessage(
      extractDingTalkCallbackMessage({ msgId: 'r703-2', conversationType: '1', conversationId: 'c703', senderStaffId: 'staff-703', senderNick: '面试官', msgtype: 'text', text: { content: '1' } }),
    );
    assert.equal(selB.status, 'delivered');
    assert.deepEqual(sentHosts, ['hr-b']);

    // Round 2: New C & D asks open -> initial C/D prompt FAILS (`promptConfirmedAt = 0`)
    store.recordOutboundAsk({ askId: 'ask-703-d', hostId: 'hr-a', hrLabel: 'HR-A', channelKey: 'dm:staff-703', targetType: 'dm', targetId: 'staff-703', jobTitle: '岗位D', scene: 'general_notice', questions: ['QD'] });
    store.recordOutboundAsk({ askId: 'ask-703-c', hostId: 'hr-c', hrLabel: 'HR-C', channelKey: 'dm:staff-703', targetType: 'dm', targetId: 'staff-703', jobTitle: '岗位C', scene: 'interview_schedule', questions: ['QC'] });
    const r2 = await gw.dingtalkHub.processIncomingMessage(
      extractDingTalkCallbackMessage({ msgId: 'r703-3', conversationType: '1', conversationId: 'c703', senderStaffId: 'staff-703', senderNick: '面试官', msgtype: 'text', text: { content: '第二轮' } }),
    );
    assert.equal(r2.promptPendingAck, true);
    const disState = store.getDisambiguationState('dm:staff-703', 'staff-703').record;
    assert.equal(disState.numericChoiceBlocked, true, 'New unconfirmed disambiguation MUST default to numericChoiceBlocked=true!');
    assert.equal(disState.promptConfirmedAt, 0);

    // User still looking at old 1=B sends bare "1" -> MUST be blocked (0 delivery to hr-c)!
    const blindOne = await gw.dingtalkHub.processIncomingMessage(
      extractDingTalkCallbackMessage({ msgId: 'r703-4', conversationType: '1', conversationId: 'c703', senderStaffId: 'staff-703', senderNick: '面试官', msgtype: 'text', text: { content: '1' } }),
    );
    assert.equal(blindOne.status, 'disambiguation_numeric_blocked');
    assert.deepEqual(sentHosts, ['hr-b'], 'Blind "1" MUST NOT route to hr-c before C/D prompt is confirmed!');

    // DingTalk recovers -> pending C/D prompt delivers -> unlocks -> NEW "1" routes cleanly to hr-c!
    failCaPrompt = false;
    await gw.dingtalkHub.processPendingDeliveries({ ignoreBackoff: true });
    const afterConfirm = store.getDisambiguationState('dm:staff-703', 'staff-703').record;
    assert.equal(afterConfirm.numericChoiceBlocked, false);
    assert.ok(afterConfirm.promptConfirmedAt > 0);

    const confirmedOne = await gw.dingtalkHub.processIncomingMessage(
      extractDingTalkCallbackMessage({ msgId: 'r703-5', conversationType: '1', conversationId: 'c703', senderStaffId: 'staff-703', senderNick: '面试官', msgtype: 'text', text: { content: '1' } }),
    );
    assert.equal(confirmedOne.status, 'delivered');
    assert.deepEqual(sentHosts, ['hr-b', 'hr-c']);
  } finally {
    await gw.close();
  }
});

test('REG-P1-R7-05: Importing bridge DB with numeric_block_after_rowid=15 preserves monotonic prompt_seq so imported/new corrective prompt unlocks immediately', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dt-r705-'));
  const dbPath = path.join(tmpDir, 'bridge-r705.sqlite');
  try {
    const raw = new DatabaseSync(dbPath);
    const nowTs = Date.now();
    raw.exec(`
      CREATE TABLE dingtalk_counters (name TEXT PRIMARY KEY, value INTEGER NOT NULL);
      INSERT INTO dingtalk_counters (name, value) VALUES ('outbound_ask_sent_seq', 2);
      INSERT INTO dingtalk_counters (name, value) VALUES ('disambiguation_version', 2);
      CREATE TABLE dingtalk_outbound_asks (
        ask_id TEXT PRIMARY KEY,
        channel_key TEXT NOT NULL,
        target_type TEXT NOT NULL,
        target_id TEXT NOT NULL,
        job_title TEXT NOT NULL,
        scene TEXT NOT NULL DEFAULT 'jd_clarify',
        questions_json TEXT NOT NULL,
        topic_root_id TEXT NOT NULL DEFAULT '',
        sent_at INTEGER NOT NULL,
        sent_seq INTEGER NOT NULL DEFAULT 0,
        replied_at INTEGER,
        status TEXT NOT NULL DEFAULT 'open'
      );
      CREATE TABLE dingtalk_disambiguation_pending (
        channel_key TEXT NOT NULL,
        sender_staff_id TEXT NOT NULL,
        sender_name TEXT NOT NULL DEFAULT '',
        messages_json TEXT NOT NULL,
        options_json TEXT NOT NULL,
        displayed_max_sent_seq INTEGER NOT NULL DEFAULT 0,
        version INTEGER NOT NULL DEFAULT 0,
        numeric_choice_blocked INTEGER NOT NULL DEFAULT 0,
        numeric_block_after_rowid INTEGER NOT NULL DEFAULT 0,
        prompt_confirmed_inbound_seq INTEGER NOT NULL DEFAULT 0,
        prompt_confirmed_at INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        PRIMARY KEY (channel_key, sender_staff_id)
      );
      CREATE TABLE dingtalk_bridge_pending_prompts (
        prompt_id TEXT PRIMARY KEY,
        inbound_seq INTEGER NOT NULL DEFAULT 0,
        channel_key TEXT NOT NULL,
        sender_staff_id TEXT NOT NULL DEFAULT '',
        disambiguation_version INTEGER NOT NULL DEFAULT 0,
        msg_json TEXT NOT NULL,
        title TEXT NOT NULL DEFAULT 'AI寻聘bot',
        markdown TEXT NOT NULL,
        prompt_kind TEXT NOT NULL DEFAULT 'control_prompt',
        terminal_event_status TEXT NOT NULL DEFAULT 'processed',
        claim_token TEXT NOT NULL DEFAULT '',
        claimed_at INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        next_retry_at INTEGER NOT NULL DEFAULT 0,
        attempts INTEGER NOT NULL DEFAULT 0,
        max_attempts INTEGER NOT NULL DEFAULT 20,
        last_error TEXT NOT NULL DEFAULT '',
        delivered_at INTEGER,
        status TEXT NOT NULL DEFAULT 'awaiting_prompt_ack'
      );
    `);
    raw
      .prepare(
        `INSERT INTO dingtalk_outbound_asks (ask_id, channel_key, target_type, target_id, job_title, scene, questions_json, sent_at, sent_seq, status)
         VALUES ('ask-705-a', 'dm:staff-705', 'dm', 'staff-705', '岗位A', 'jd_clarify', '["QA"]', ?, 1, 'open'),
                ('ask-705-c', 'dm:staff-705', 'dm', 'staff-705', '岗位C', 'interview_schedule', '["QC"]', ?, 2, 'open')`,
      )
      .run(nowTs - 6000, nowTs - 5000);
    // Insert 15 completed old prompts so bridge prompt rowid reaches 15, then 16th is the pending corrective prompt!
    for (let i = 1; i <= 15; i += 1) {
      raw
        .prepare(
          `INSERT INTO dingtalk_bridge_pending_prompts (prompt_id, inbound_seq, channel_key, sender_staff_id, disambiguation_version, msg_json, markdown, prompt_kind, terminal_event_status, created_at, status)
           VALUES (?, 0, 'dm:staff-705', 'staff-705', 1, '{}', 'old', 'disambiguation_prompted', 'disambiguation_prompted', ?, 'completed')`,
        )
        .run(`bprm-old-${i}`, nowTs - 10000 + i);
    }
    const opts = [
      { index: 1, askId: 'ask-705-c', jobTitle: '岗位C', scene: 'interview_schedule', sentSeq: 2 },
      { index: 2, askId: 'ask-705-a', jobTitle: '岗位A', scene: 'jd_clarify', sentSeq: 1 },
    ];
    raw
      .prepare(
        `INSERT INTO dingtalk_disambiguation_pending
          (channel_key, sender_staff_id, sender_name, messages_json, options_json, displayed_max_sent_seq, version, numeric_choice_blocked, numeric_block_after_rowid, prompt_confirmed_inbound_seq, prompt_confirmed_at, created_at, expires_at, status)
         VALUES ('dm:staff-705', 'staff-705', '面试官', ?, ?, 2, 2, 1, 15, 0, 0, ?, ?, 'pending')`,
      )
      .run(
        JSON.stringify([{ text: '周五方便', msgId: 'm-705-orig', receivedAt: nowTs - 3000 }]),
        JSON.stringify(opts),
        nowTs - 3000,
        nowTs + 30 * 60_000,
      );
    // Pending corrective prompt sits at rowid = 16 (> 15) in bridge DB!
    raw
      .prepare(
        `INSERT INTO dingtalk_bridge_pending_prompts
          (prompt_id, inbound_seq, channel_key, sender_staff_id, disambiguation_version, msg_json, title, markdown, prompt_kind, terminal_event_status, created_at, status)
         VALUES ('bprm-corr-16', 0, 'dm:staff-705', 'staff-705', 2, ?, 'AI寻聘bot', ?, 'disambiguation_prompted', 'disambiguation_prompted', ?, 'awaiting_prompt_ack')`,
      )
      .run(
        JSON.stringify({ channelKey: 'dm:staff-705', conversationType: 'dm', conversationId: 'c705', hmStaffId: 'staff-705' }),
        '提醒：您的待回复事项已更新，请以本条最新序号为准回复（如 `1`）：\n1. 岗位C｜面试协调\n2. 岗位A｜岗位澄清',
        nowTs - 2000,
      );
    raw.close();

    const fakeApi = createFakeDingTalkApi();
    const sentEnvelopes = [];
    const gw = createGateway({
      dbPath: ':memory:',
      heartbeatMs: 0,
      logger: silent,
      dingtalkHub: {
        dbPath,
        dingtalkApi: fakeApi,
        allowedHosts: ['hr-zhupeng-mac'],
        legacyHostId: 'hr-zhupeng-mac',
        pollIntervalMs: 8,
        retryIntervalMs: 0,
        retryBaseDelayMs: 0,
        isHostOnline: () => true,
        hostSupportsInternalDsh: () => true,
        dispatchInternalDshRequest: async (_hostId, req) => {
          if (req.path === '/__dsh_bots/state') {
            return { status: 200, body: JSON.stringify({ bots: [{ id: 'bot-zp', handle: 'zp', status: 'idle' }] }) };
          }
          if (req.path === '/__dsh_bots/send') {
            const body = JSON.parse(req.body || '{}');
            sentEnvelopes.push(body.text);
            return { status: 200, body: JSON.stringify({ ok: true, message: { id: 'u-705-1', thread: 'panel:s1' } }) };
          }
          return {
            status: 200,
            body: JSON.stringify({
              items: [
                { id: 'u-705-1', from: 'user', kind: 'user', thread: 'panel:s1', text: 'q' },
                { id: 'b-705-1', from: 'bot-zp', to: 'user', kind: 'reply', thread: 'panel:s1', text: '已同步岗位C' },
              ],
              threads: {},
            }),
          };
        },
      },
    });
    gw.store.issue({ hostId: 'hr-zhupeng-mac', label: '朱鹏' });
    try {
      await gw.dingtalkHub.processPendingDeliveries({ ignoreBackoff: true });
      const disAfter = gw.dingtalkHub.store.getDisambiguationState('dm:staff-705', 'staff-705').record;
      assert.equal(disAfter.numericChoiceBlocked, false, 'Imported corrective prompt (prompt_seq=16 > 15) MUST immediately unlock!');
      assert.ok(disAfter.promptConfirmedAt > 0);

      const pick1 = await gw.dingtalkHub.processIncomingMessage(
        extractDingTalkCallbackMessage({ msgId: 'r705-pick1', conversationType: '1', conversationId: 'c705', senderStaffId: 'staff-705', senderNick: '面试官', msgtype: 'text', text: { content: '1' } }),
      );
      assert.equal(pick1.status, 'delivered', 'First "1" after corrective card MUST succeed (never stuck at rowid 1 <= 15)!');
      assert.equal(sentEnvelopes.length, 1);
      assert.ok(sentEnvelopes[0].includes('岗位C'));
    } finally {
      await gw.close();
    }

    // Sub-case B: Bridge DB has numeric_block_after_rowid=15 with NO pending corrective prompt yet ->
    // Hub counter >= 15 ensures newly generated corrective prompt gets prompt_seq=16 > 15 and immediately unlocks!
    const dbPathB = path.join(tmpDir, 'bridge-r705-nopending.sqlite');
    const rawB = new DatabaseSync(dbPathB);
    rawB.exec(`
      CREATE TABLE dingtalk_counters (name TEXT PRIMARY KEY, value INTEGER NOT NULL);
      INSERT INTO dingtalk_counters (name, value) VALUES ('outbound_ask_sent_seq', 2);
      INSERT INTO dingtalk_counters (name, value) VALUES ('disambiguation_version', 2);
      CREATE TABLE dingtalk_outbound_asks (
        ask_id TEXT PRIMARY KEY, channel_key TEXT NOT NULL, target_type TEXT NOT NULL, target_id TEXT NOT NULL,
        job_title TEXT NOT NULL, scene TEXT NOT NULL DEFAULT 'jd_clarify', questions_json TEXT NOT NULL,
        topic_root_id TEXT NOT NULL DEFAULT '', sent_at INTEGER NOT NULL, sent_seq INTEGER NOT NULL DEFAULT 0,
        replied_at INTEGER, status TEXT NOT NULL DEFAULT 'open'
      );
      CREATE TABLE dingtalk_disambiguation_pending (
        channel_key TEXT NOT NULL, sender_staff_id TEXT NOT NULL, sender_name TEXT NOT NULL DEFAULT '',
        messages_json TEXT NOT NULL, options_json TEXT NOT NULL, displayed_max_sent_seq INTEGER NOT NULL DEFAULT 0,
        version INTEGER NOT NULL DEFAULT 0, numeric_choice_blocked INTEGER NOT NULL DEFAULT 0,
        numeric_block_after_rowid INTEGER NOT NULL DEFAULT 0, prompt_confirmed_inbound_seq INTEGER NOT NULL DEFAULT 0,
        prompt_confirmed_at INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending', PRIMARY KEY (channel_key, sender_staff_id)
      );
      CREATE TABLE dingtalk_bridge_pending_prompts (
        prompt_id TEXT PRIMARY KEY, inbound_seq INTEGER NOT NULL DEFAULT 0, channel_key TEXT NOT NULL,
        sender_staff_id TEXT NOT NULL DEFAULT '', disambiguation_version INTEGER NOT NULL DEFAULT 0,
        msg_json TEXT NOT NULL, title TEXT NOT NULL DEFAULT 'AI寻聘bot', markdown TEXT NOT NULL,
        prompt_kind TEXT NOT NULL DEFAULT 'control_prompt', terminal_event_status TEXT NOT NULL DEFAULT 'processed',
        created_at INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'completed'
      );
    `);
    rawB
      .prepare(
        `INSERT INTO dingtalk_outbound_asks (ask_id, channel_key, target_type, target_id, job_title, scene, questions_json, sent_at, sent_seq, status)
         VALUES ('ask-705b-a', 'dm:staff-705b', 'dm', 'staff-705b', '岗位A', 'jd_clarify', '["QA"]', ?, 1, 'open'),
                ('ask-705b-c', 'dm:staff-705b', 'dm', 'staff-705b', '岗位C', 'interview_schedule', '["QC"]', ?, 2, 'open')`,
      )
      .run(nowTs - 6000, nowTs - 5000);
    rawB
      .prepare(
        `INSERT INTO dingtalk_disambiguation_pending
          (channel_key, sender_staff_id, sender_name, messages_json, options_json, displayed_max_sent_seq, version, numeric_choice_blocked, numeric_block_after_rowid, prompt_confirmed_inbound_seq, prompt_confirmed_at, created_at, expires_at, status)
         VALUES ('dm:staff-705b', 'staff-705b', '面试官', ?, ?, 2, 2, 1, 15, 0, 0, ?, ?, 'pending')`,
      )
      .run(
        JSON.stringify([{ text: '周五方便', msgId: 'm-705b-orig', receivedAt: nowTs - 3000 }]),
        JSON.stringify([
          { index: 1, askId: 'ask-705b-c', jobTitle: '岗位C', scene: 'interview_schedule', sentSeq: 2 },
          { index: 2, askId: 'ask-705b-a', jobTitle: '岗位A', scene: 'jd_clarify', sentSeq: 1 },
        ]),
        nowTs - 3000,
        nowTs + 30 * 60_000,
      );
    rawB.close();

    const fakeApiB = createFakeDingTalkApi();
    const sentEnvelopesB = [];
    const gwB = createGateway({
      dbPath: ':memory:',
      heartbeatMs: 0,
      logger: silent,
      dingtalkHub: {
        dbPath: dbPathB,
        dingtalkApi: fakeApiB,
        allowedHosts: ['hr-zhupeng-mac'],
        legacyHostId: 'hr-zhupeng-mac',
        pollIntervalMs: 8,
        retryIntervalMs: 0,
        retryBaseDelayMs: 0,
        isHostOnline: () => true,
        hostSupportsInternalDsh: () => true,
        dispatchInternalDshRequest: async (_hostId, req) => {
          if (req.path === '/__dsh_bots/state') {
            return { status: 200, body: JSON.stringify({ bots: [{ id: 'bot-zp', handle: 'zp', status: 'idle' }] }) };
          }
          if (req.path === '/__dsh_bots/send') {
            sentEnvelopesB.push(JSON.parse(req.body || '{}').text);
            return { status: 200, body: JSON.stringify({ ok: true, message: { id: 'u-705b-1', thread: 'panel:s1' } }) };
          }
          return {
            status: 200,
            body: JSON.stringify({
              items: [
                { id: 'u-705b-1', from: 'user', kind: 'user', thread: 'panel:s1', text: 'q' },
                { id: 'b-705b-1', from: 'bot-zp', to: 'user', kind: 'reply', thread: 'panel:s1', text: 'ok' },
              ],
              threads: {},
            }),
          };
        },
      },
    });
    gwB.store.issue({ hostId: 'hr-zhupeng-mac', label: '朱鹏' });
    try {
      const blocked = await gwB.dingtalkHub.processIncomingMessage(
        extractDingTalkCallbackMessage({ msgId: 'r705b-1', conversationType: '1', conversationId: 'c705b', senderStaffId: 'staff-705b', senderNick: '面试官', msgtype: 'text', text: { content: '1' } }),
      );
      assert.equal(blocked.status, 'disambiguation_numeric_blocked');
      assert.equal(
        gwB.dingtalkHub.store.getDisambiguationState('dm:staff-705b', 'staff-705b').record.numericChoiceBlocked,
        false,
        'Newly generated corrective prompt (prompt_seq=16 > 15) MUST immediately unlock!',
      );
      const ok = await gwB.dingtalkHub.processIncomingMessage(
        extractDingTalkCallbackMessage({ msgId: 'r705b-2', conversationType: '1', conversationId: 'c705b', senderStaffId: 'staff-705b', senderNick: '面试官', msgtype: 'text', text: { content: '1' } }),
      );
      assert.equal(ok.status, 'delivered');
      assert.equal(sentEnvelopesB.length, 1);
      assert.ok(sentEnvelopesB[0].includes('岗位C'));
    } finally {
      await gwB.close();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('REG-P1-R7-06: 9 DSH poll 502 retries followed by 1 retryable DingTalk 503 stays awaiting_dingtalk_ack (separate ack_attempts) and succeeds on retry', async () => {
  const fakeApi = createFakeDingTalkApi();
  let dt503Remaining = 1;
  const origSend = fakeApi.sendDirectMarkdown.bind(fakeApi);
  fakeApi.sendDirectMarkdown = async (p) => {
    if (dt503Remaining > 0) {
      dt503Remaining -= 1;
      const err = new Error('DingTalk API failed (503 Service Unavailable)');
      err.status = 503;
      throw err;
    }
    return origSend(p);
  };
  let poll502Remaining = 9;
  let postCount = 0;
  const gw = createGateway({
    dbPath: ':memory:',
    heartbeatMs: 0,
    logger: silent,
    dingtalkHub: {
      dingtalkApi: fakeApi,
      allowedHosts: ['hr-zhupeng-mac'],
      defaultHostId: 'hr-zhupeng-mac',
      pollIntervalMs: 5,
      replyTimeoutMs: 120,
      retryIntervalMs: 0,
      retryBaseDelayMs: 0,
      maxDeliveryAttempts: 12,
      maxAckAttempts: 3,
      isHostOnline: () => true,
      hostSupportsInternalDsh: () => true,
      dispatchInternalDshRequest: async (_hostId, req) => {
        if (req.path === '/__dsh_bots/state') {
          return { status: 200, body: JSON.stringify({ bots: [{ id: 'bot-zp', handle: 'zp', status: 'idle' }] }) };
        }
        if (req.path === '/__dsh_bots/send') {
          postCount += 1;
          return { status: 200, body: JSON.stringify({ ok: true, message: { id: 'u-706-1', thread: 'panel:s1' } }) };
        }
        if (postCount === 0) {
          return { status: 200, body: JSON.stringify({ items: [], threads: {} }) };
        }
        if (poll502Remaining > 0) {
          poll502Remaining -= 1;
          return { status: 502, body: 'Bad Gateway' };
        }
        return {
          status: 200,
          body: JSON.stringify({
            items: [
              { id: 'u-706-1', from: 'user', kind: 'user', thread: 'panel:s1', text: 'q' },
              { id: 'b-706-1', from: 'bot-zp', to: 'user', kind: 'reply', thread: 'panel:s1', text: '第10次拿到回复-706' },
            ],
            threads: {},
          }),
        };
      },
    },
  });
  gw.store.issue({ hostId: 'hr-zhupeng-mac', label: '朱鹏' });

  try {
    const first = await gw.dingtalkHub.processIncomingMessage(
      extractDingTalkCallbackMessage({ msgId: 'r706-m1', conversationType: '1', conversationId: 'c706', senderStaffId: 'staff-706', senderNick: '面试官', msgtype: 'text', text: { content: '测试独立ack计数' } }),
    );
    const dlvId = first.deliveryId;
    // Drain the remaining 8 DSH 502 attempts + 10th attempt (which succeeds on DSH and hits 1 DingTalk 503!)
    for (let i = 0; i < 9; i += 1) {
      await gw.dingtalkHub.processPendingDeliveries({ ignoreBackoff: true });
    }
    const mid = gw.dingtalkHub.store.getDelivery(dlvId);
    assert.equal(mid.attempts, 9, 'DSH poll attempts must stay at 9');
    assert.equal(mid.ackAttempts, 1, 'DingTalk ACK attempts must independently be 1');
    assert.equal(mid.status, 'awaiting_dingtalk_ack', '1 retryable DingTalk 503 after 9 DSH 502s MUST NOT become ack_failed_permanent!');

    // Next retry delivers cleanly with 0 duplicate DSH POST!
    await gw.dingtalkHub.processPendingDeliveries({ ignoreBackoff: true });
    const done = gw.dingtalkHub.store.getDelivery(dlvId);
    assert.equal(done.status, 'completed');
    assert.equal(postCount, 1);
    assert.ok(fakeApi.sentDms.some((d) => d.markdown === '第10次拿到回复-706'));
  } finally {
    await gw.close();
  }
});

test('REG-P1-R7-07: Empty pre-POST timeline (__empty__) receiving HTTP 200 non-JSON / ok=false / missing-items during posting_unknown reconcile NEVER double-POSTs', async () => {
  const fakeApi = createFakeDingTalkApi();
  let postCount = 0;
  let capturedEnvelope = '';
  let reconcileStep = 0;
  const gw = createGateway({
    dbPath: ':memory:',
    heartbeatMs: 0,
    logger: silent,
    dingtalkHub: {
      dingtalkApi: fakeApi,
      allowedHosts: ['hr-zhupeng-mac'],
      defaultHostId: 'hr-zhupeng-mac',
      pollIntervalMs: 8,
      replyTimeoutMs: 120,
      retryIntervalMs: 0,
      retryBaseDelayMs: 0,
      isHostOnline: () => true,
      hostSupportsInternalDsh: () => true,
      dispatchInternalDshRequest: async (_hostId, req) => {
        if (req.path === '/__dsh_bots/state') {
          return { status: 200, body: JSON.stringify({ bots: [{ id: 'bot-zp', handle: 'zp', status: 'idle' }] }) };
        }
        if (req.path === '/__dsh_bots/send') {
          postCount += 1;
          capturedEnvelope = JSON.parse(req.body || '{}').text || '';
          // Simulate POST actually entering DSH while response is lost!
          return { status: 502, body: 'Response lost after persist' };
        }
        if (postCount === 0) {
          // Pre-POST baseline snapshot: provably empty timeline (`__empty__`)
          return { status: 200, body: JSON.stringify({ items: [], threads: {} }) };
        }
        reconcileStep += 1;
        if (reconcileStep === 1) {
          return { status: 200, body: '<html>proxy glitch non-json</html>' };
        }
        if (reconcileStep === 2) {
          return { status: 200, body: JSON.stringify({ ok: false, reason: 'upstream_temp_err' }) };
        }
        if (reconcileStep === 3) {
          return { status: 200, body: JSON.stringify({ ok: true }) };
        }
        return {
          status: 200,
          body: JSON.stringify({
            items: [
              { id: 'u-707-1', from: 'user', kind: 'user', thread: 'panel:s1', text: capturedEnvelope },
              { id: 'b-707-1', from: 'bot-zp', to: 'user', kind: 'reply', replyTo: 'u-707-1', thread: 'panel:s1', text: '精准对账恢复答复-707' },
            ],
            threads: {},
          }),
        };
      },
    },
  });
  gw.store.issue({ hostId: 'hr-zhupeng-mac', label: '朱鹏' });

  try {
    const r0 = await gw.dingtalkHub.processIncomingMessage(
      extractDingTalkCallbackMessage({ msgId: 'r707-m1', conversationType: '1', conversationId: 'c707', senderStaffId: 'staff-707', senderNick: '面试官', msgtype: 'text', text: { content: '空时间线对账测试' } }),
    );
    const dlvId = r0.deliveryId;
    assert.equal(gw.dingtalkHub.store.getDelivery(dlvId).status, 'posting_unknown');
    assert.equal(gw.dingtalkHub.store.getDelivery(dlvId).prePostTailMsgId, '__empty__');
    assert.equal(postCount, 1);

    // Three consecutive malformed HTTP 200 reconcile responses MUST keep `posting_unknown` with 0 second POST!
    for (let i = 0; i < 3; i += 1) {
      await gw.dingtalkHub.processPendingDeliveries({ ignoreBackoff: true });
      assert.equal(postCount, 1, `Malformed HTTP 200 #${i + 1} MUST NOT trigger duplicate POST!`);
      assert.equal(gw.dingtalkHub.store.getDelivery(dlvId).status, 'posting_unknown');
    }

    // 4th reconcile returns valid JSON with items -> recovers and delivers with postCount === 1!
    await gw.dingtalkHub.processPendingDeliveries({ ignoreBackoff: true });
    assert.equal(postCount, 1, 'Total POST count MUST stay strictly 1!');
    assert.equal(gw.dingtalkHub.store.getDelivery(dlvId).status, 'completed');
    assert.ok(fakeApi.sentDms.some((d) => d.markdown === '精准对账恢复答复-707'));
  } finally {
    await gw.close();
  }
});

test('REG-P0-R8-01: Unverified legacy shared-topic awaiting_dingtalk_ack is blocked (unattributable_blocked) on both Hub upgrade and Bridge->Hub import (0 bytes leaked to B)', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dt-r801-'));
  const hubDbPath = path.join(tmpDir, 'hub-r801.sqlite');
  const bridgeDbPath = path.join(tmpDir, 'bridge-r801.sqlite');
  const nowTs = Date.now();
  try {
    // --- Part A: Hub DB with legacy unverified shared-topic awaiting_dingtalk_ack ---
    const rawHub = new DatabaseSync(hubDbPath);
    rawHub.exec(`
      CREATE TABLE dingtalk_main_timeline_leases (
        host_id TEXT NOT NULL, bot_id TEXT NOT NULL, scope_key TEXT NOT NULL DEFAULT '__main__',
        owner_delivery_id TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'active',
        baseline_msg_id TEXT NOT NULL DEFAULT '', sent_msg_id TEXT NOT NULL DEFAULT '',
        sent_thread TEXT NOT NULL DEFAULT '', acquired_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
        PRIMARY KEY (host_id, bot_id, scope_key)
      );
      CREATE TABLE dingtalk_pending_deliveries (
        delivery_id TEXT PRIMARY KEY, inbound_seq INTEGER NOT NULL DEFAULT 0, host_id TEXT NOT NULL,
        channel_key TEXT NOT NULL, msg_id TEXT NOT NULL DEFAULT '', payload_json TEXT NOT NULL,
        envelope_text TEXT NOT NULL, scene TEXT NOT NULL DEFAULT 'interview_schedule',
        job_title TEXT NOT NULL DEFAULT '', topic_root_id TEXT NOT NULL DEFAULT '',
        ask_id TEXT NOT NULL DEFAULT '', bot_id TEXT NOT NULL DEFAULT '',
        sent_msg_id TEXT NOT NULL DEFAULT '', sent_thread TEXT NOT NULL DEFAULT '',
        using_existing_topic INTEGER NOT NULL DEFAULT 0, sent_pending_on_post INTEGER NOT NULL DEFAULT 0,
        pre_post_tail_msg_id TEXT NOT NULL DEFAULT '', posting_started_at INTEGER NOT NULL DEFAULT 0,
        excluded_reply_ids_json TEXT NOT NULL DEFAULT '[]', reply_msg_id TEXT NOT NULL DEFAULT '',
        reply_text TEXT NOT NULL DEFAULT '', offline_notified INTEGER NOT NULL DEFAULT 0,
        expired_from_status TEXT NOT NULL DEFAULT '', claim_token TEXT NOT NULL DEFAULT '',
        claimed_at INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL,
        next_retry_at INTEGER NOT NULL DEFAULT 0, attempts INTEGER NOT NULL DEFAULT 0,
        max_attempts INTEGER NOT NULL DEFAULT 20, last_error TEXT NOT NULL DEFAULT '',
        delivered_at INTEGER, status TEXT NOT NULL DEFAULT 'pending'
      );
    `);
    rawHub
      .prepare(
        `INSERT INTO dingtalk_pending_deliveries
          (delivery_id, inbound_seq, host_id, channel_key, msg_id, payload_json, envelope_text, topic_root_id, bot_id, sent_msg_id, sent_thread, using_existing_topic, reply_msg_id, reply_text, created_at, status)
         VALUES ('dlv-801-b', 1, 'hr-zhupeng-mac', 'dm:staff-b', 'm-801-b', ?, 'env-b', 'tp-shared-801', 'bot-zp', 'u-801-b', 'panel:s1', 1, 'b-801-a', '甲的私密答复误存给乙-801', ?, 'awaiting_dingtalk_ack')`,
      )
      .run(
        JSON.stringify({ channelKey: 'dm:staff-b', conversationType: 'dm', conversationId: 'cid-b', hmStaffId: 'staff-b', text: '乙问' }),
        nowTs - 5000,
      );
    rawHub.close();

    const fakeApiA = createFakeDingTalkApi();
    const gwA = createGateway({
      dbPath: ':memory:',
      heartbeatMs: 0,
      logger: silent,
      dingtalkHub: {
        dbPath: hubDbPath,
        dingtalkApi: fakeApiA,
        allowedHosts: ['hr-zhupeng-mac'],
        pollIntervalMs: 8,
        retryIntervalMs: 0,
        retryBaseDelayMs: 0,
        isHostOnline: () => true,
        hostSupportsInternalDsh: () => true,
        dispatchInternalDshRequest: async () => ({ status: 200, body: JSON.stringify({ bots: [{ id: 'bot-zp', handle: 'zp', status: 'idle' }], items: [], threads: {} }) }),
      },
    });
    gwA.store.issue({ hostId: 'hr-zhupeng-mac', label: '朱鹏' });
    try {
      const dlv = gwA.dingtalkHub.store.getDelivery('dlv-801-b');
      assert.equal(dlv.status, 'unattributable_blocked', 'Legacy unverified shared-topic awaiting_dingtalk_ack MUST block immediately!');
      assert.equal(dlv.replyText, '甲的私密答复误存给乙-801', 'Preserve replyText for manual audit');
      assert.equal(gwA.dingtalkHub.store.getMainTimelineLease('hr-zhupeng-mac', 'bot-zp', 'topic:tp-shared-801')?.state, 'draining');
      await gwA.dingtalkHub.processPendingDeliveries({ ignoreBackoff: true });
      assert.equal(fakeApiA.sentDms.length, 0, 'MUST send 0 bytes of unverified shared-topic reply to B!');
    } finally {
      await gwA.close();
    }

    // --- Part B: Standalone Bridge DB with unverified shared-topic awaiting_dingtalk_ack imported into Hub ---
    const rawBr = new DatabaseSync(bridgeDbPath);
    rawBr.exec(`
      CREATE TABLE dingtalk_inbound_events (
        inbound_seq INTEGER PRIMARY KEY AUTOINCREMENT, msg_id TEXT NOT NULL UNIQUE,
        channel_key TEXT NOT NULL, sender_staff_id TEXT NOT NULL DEFAULT '', msg_json TEXT NOT NULL,
        delivery_id TEXT NOT NULL DEFAULT '', resolved_scene TEXT NOT NULL DEFAULT 'interview_schedule',
        resolved_job_title TEXT NOT NULL DEFAULT '共享岗', resolved_topic_root_id TEXT NOT NULL DEFAULT '',
        envelope_text TEXT NOT NULL DEFAULT '', bot_id TEXT NOT NULL DEFAULT '',
        using_existing_topic INTEGER NOT NULL DEFAULT 1, sent_msg_id TEXT NOT NULL DEFAULT '',
        sent_thread TEXT NOT NULL DEFAULT '', sent_pending_on_post INTEGER NOT NULL DEFAULT 0,
        excluded_reply_ids_json TEXT NOT NULL DEFAULT '[]', reply_msg_id TEXT NOT NULL DEFAULT '',
        reply_text TEXT NOT NULL DEFAULT '', received_at INTEGER NOT NULL, processed_at INTEGER,
        next_retry_at INTEGER NOT NULL DEFAULT 0, attempts INTEGER NOT NULL DEFAULT 0,
        ack_attempts INTEGER NOT NULL DEFAULT 0, last_error TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'awaiting_dingtalk_ack'
      );
    `);
    rawBr
      .prepare(
        `INSERT INTO dingtalk_inbound_events
          (msg_id, channel_key, sender_staff_id, msg_json, delivery_id, resolved_topic_root_id, envelope_text, bot_id, using_existing_topic, sent_msg_id, sent_thread, reply_msg_id, reply_text, received_at, status)
         VALUES ('bm-801-b', 'dm:staff-b', 'staff-b', ?, 'bdlv-801-b', 'tp-br-801', 'env-b', 'bot-zp', 1, 'bu-801-b', 'panel:s1', 'bb-801-a', '桥接甲答误存给乙-801', ?, 'awaiting_dingtalk_ack')`,
      )
      .run(
        JSON.stringify({ channelKey: 'dm:staff-b', conversationType: 'dm', conversationId: 'cid-b', hmStaffId: 'staff-b', text: '乙问' }),
        nowTs - 4000,
      );
    rawBr.close();

    const fakeApiB = createFakeDingTalkApi();
    const gwB = createGateway({
      dbPath: ':memory:',
      heartbeatMs: 0,
      logger: silent,
      dingtalkHub: {
        dbPath: bridgeDbPath,
        dingtalkApi: fakeApiB,
        allowedHosts: ['hr-zhupeng-mac'],
        legacyHostId: 'hr-zhupeng-mac',
        pollIntervalMs: 8,
        retryIntervalMs: 0,
        retryBaseDelayMs: 0,
        isHostOnline: () => true,
        hostSupportsInternalDsh: () => true,
        dispatchInternalDshRequest: async () => ({ status: 200, body: JSON.stringify({ bots: [{ id: 'bot-zp', handle: 'zp', status: 'idle' }], items: [], threads: {} }) }),
      },
    });
    gwB.store.issue({ hostId: 'hr-zhupeng-mac', label: '朱鹏' });
    try {
      const dlv = gwB.dingtalkHub.store.getDelivery('bdlv-801-b');
      assert.equal(dlv.status, 'unattributable_blocked');
      assert.equal(dlv.replyText, '桥接甲答误存给乙-801');
      assert.equal(gwB.dingtalkHub.store.getMainTimelineLease('hr-zhupeng-mac', 'bot-zp', 'topic:tp-br-801')?.state, 'draining');
      await gwB.dingtalkHub.processPendingDeliveries({ ignoreBackoff: true });
      assert.equal(fakeApiB.sentDms.length, 0, 'Bridge->Hub import MUST send 0 bytes of unverified shared-topic ack to B!');
    } finally {
      await gwB.close();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('REG-P0-R8-02 & REG-P1-R8-03: cf87444 single remaining shared-topic awaiting_reply STILL hardens (0 leak) WHILE aa34055 single-user main-timeline turn delivers normal unlinked reply cleanly', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dt-r802-'));
  const cfDbPath = path.join(tmpDir, 'hub-cf87444.sqlite');
  const mainDbPath = path.join(tmpDir, 'hub-aa34055-main.sqlite');
  const nowTs = Date.now();
  try {
    // --- Part A (P0-R8-02): cf87444 DB (already has 3-key leases with scope_key, ONLY 1 awaiting_reply left on shared topic) ---
    const rawCf = new DatabaseSync(cfDbPath);
    rawCf.exec(`
      CREATE TABLE dingtalk_main_timeline_leases (
        host_id TEXT NOT NULL, bot_id TEXT NOT NULL, scope_key TEXT NOT NULL DEFAULT '__main__',
        owner_delivery_id TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'active',
        baseline_msg_id TEXT NOT NULL DEFAULT '', sent_msg_id TEXT NOT NULL DEFAULT '',
        sent_thread TEXT NOT NULL DEFAULT '', acquired_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
        PRIMARY KEY (host_id, bot_id, scope_key)
      );
      CREATE TABLE dingtalk_pending_deliveries (
        delivery_id TEXT PRIMARY KEY, inbound_seq INTEGER NOT NULL DEFAULT 0, host_id TEXT NOT NULL,
        channel_key TEXT NOT NULL, msg_id TEXT NOT NULL DEFAULT '', payload_json TEXT NOT NULL,
        envelope_text TEXT NOT NULL, scene TEXT NOT NULL DEFAULT 'interview_schedule',
        job_title TEXT NOT NULL DEFAULT '', topic_root_id TEXT NOT NULL DEFAULT '',
        ask_id TEXT NOT NULL DEFAULT '', bot_id TEXT NOT NULL DEFAULT '',
        sent_msg_id TEXT NOT NULL DEFAULT '', sent_thread TEXT NOT NULL DEFAULT '',
        using_existing_topic INTEGER NOT NULL DEFAULT 0, sent_pending_on_post INTEGER NOT NULL DEFAULT 0,
        pre_post_tail_msg_id TEXT NOT NULL DEFAULT '', posting_started_at INTEGER NOT NULL DEFAULT 0,
        excluded_reply_ids_json TEXT NOT NULL DEFAULT '[]', reply_msg_id TEXT NOT NULL DEFAULT '',
        reply_text TEXT NOT NULL DEFAULT '', offline_notified INTEGER NOT NULL DEFAULT 0,
        expired_from_status TEXT NOT NULL DEFAULT '', claim_token TEXT NOT NULL DEFAULT '',
        claimed_at INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL,
        next_retry_at INTEGER NOT NULL DEFAULT 0, attempts INTEGER NOT NULL DEFAULT 0,
        max_attempts INTEGER NOT NULL DEFAULT 20, last_error TEXT NOT NULL DEFAULT '',
        delivered_at INTEGER, status TEXT NOT NULL DEFAULT 'pending'
      );
    `);
    rawCf
      .prepare(
        `INSERT INTO dingtalk_pending_deliveries
          (delivery_id, inbound_seq, host_id, channel_key, msg_id, payload_json, envelope_text, topic_root_id, bot_id, sent_msg_id, sent_thread, using_existing_topic, sent_pending_on_post, created_at, status)
         VALUES ('dlv-802-b', 2, 'hr-zhupeng-mac', 'dm:staff-b', 'm-802-b', ?, 'env-b', 'tp-shared-802', 'bot-zp', 'u-802-b', 'panel:s1', 1, 0, ?, 'awaiting_reply')`,
      )
      .run(
        JSON.stringify({ channelKey: 'dm:staff-b', conversationType: 'dm', conversationId: 'cid-b', hmStaffId: 'staff-b', text: '乙问' }),
        nowTs - 4000,
      );
    rawCf.close();

    const fakeApiCf = createFakeDingTalkApi();
    const gwCf = createGateway({
      dbPath: ':memory:',
      heartbeatMs: 0,
      logger: silent,
      dingtalkHub: {
        dbPath: cfDbPath,
        dingtalkApi: fakeApiCf,
        allowedHosts: ['hr-zhupeng-mac'],
        pollIntervalMs: 8,
        replyTimeoutMs: 120,
        retryIntervalMs: 0,
        retryBaseDelayMs: 0,
        isHostOnline: () => true,
        hostSupportsInternalDsh: () => true,
        dispatchInternalDshRequest: async (_hostId, req) => {
          if (req.path === '/__dsh_bots/state') {
            return { status: 200, body: JSON.stringify({ bots: [{ id: 'bot-zp', handle: 'zp', status: 'idle' }] }) };
          }
          return {
            status: 200,
            body: JSON.stringify({
              items: [
                { id: 'u-802-a', from: 'user', kind: 'user', topic: 'tp-shared-802', text: '甲问' },
                { id: 'u-802-b', from: 'user', kind: 'user', topic: 'tp-shared-802', text: '乙问' },
                { id: 'b-802-a', from: 'bot-zp', to: 'user', kind: 'reply', topic: 'tp-shared-802', text: '甲迟到的私密答复-802' },
              ],
              threads: { 'tp-shared-802': { answering: false, running: false } },
            }),
          };
        },
      },
    });
    gwCf.store.issue({ hostId: 'hr-zhupeng-mac', label: '朱鹏' });
    try {
      assert.equal(gwCf.dingtalkHub.store.getDelivery('dlv-802-b').sentPendingOnPost, true, 'cf87444 single remaining unverified shared-topic row MUST harden!');
      assert.equal(gwCf.dingtalkHub.store.getMainTimelineLease('hr-zhupeng-mac', 'bot-zp', 'topic:tp-shared-802')?.state, 'draining');
      await gwCf.dingtalkHub.processPendingDeliveries({ ignoreBackoff: true });
      assert.equal(gwCf.dingtalkHub.store.getDelivery('dlv-802-b').status, 'unattributable_blocked');
      assert.equal(fakeApiCf.sentDms.length, 0, 'MUST leak 0 bytes of A late reply to B!');
    } finally {
      await gwCf.close();
    }

    // --- Part B (P1-R8-03): aa34055 DB with single-user normal main-timeline awaiting_reply (topic_root_id === sent_msg_id) ---
    const rawMain = new DatabaseSync(mainDbPath);
    rawMain.exec(`
      CREATE TABLE dingtalk_main_timeline_leases (
        host_id TEXT NOT NULL, bot_id TEXT NOT NULL, owner_delivery_id TEXT NOT NULL,
        state TEXT NOT NULL DEFAULT 'active', baseline_msg_id TEXT NOT NULL DEFAULT '',
        sent_msg_id TEXT NOT NULL DEFAULT '', sent_thread TEXT NOT NULL DEFAULT '',
        acquired_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
        PRIMARY KEY (host_id, bot_id)
      );
      CREATE TABLE dingtalk_pending_deliveries (
        delivery_id TEXT PRIMARY KEY, inbound_seq INTEGER NOT NULL DEFAULT 0, host_id TEXT NOT NULL,
        channel_key TEXT NOT NULL, msg_id TEXT NOT NULL DEFAULT '', payload_json TEXT NOT NULL,
        envelope_text TEXT NOT NULL, scene TEXT NOT NULL DEFAULT 'interview_schedule',
        job_title TEXT NOT NULL DEFAULT '', topic_root_id TEXT NOT NULL DEFAULT '',
        ask_id TEXT NOT NULL DEFAULT '', bot_id TEXT NOT NULL DEFAULT '',
        sent_msg_id TEXT NOT NULL DEFAULT '', sent_thread TEXT NOT NULL DEFAULT '',
        using_existing_topic INTEGER NOT NULL DEFAULT 0, sent_pending_on_post INTEGER NOT NULL DEFAULT 0,
        pre_post_tail_msg_id TEXT NOT NULL DEFAULT '', posting_started_at INTEGER NOT NULL DEFAULT 0,
        excluded_reply_ids_json TEXT NOT NULL DEFAULT '[]', reply_msg_id TEXT NOT NULL DEFAULT '',
        reply_text TEXT NOT NULL DEFAULT '', offline_notified INTEGER NOT NULL DEFAULT 0,
        expired_from_status TEXT NOT NULL DEFAULT '', claim_token TEXT NOT NULL DEFAULT '',
        claimed_at INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL,
        next_retry_at INTEGER NOT NULL DEFAULT 0, attempts INTEGER NOT NULL DEFAULT 0,
        max_attempts INTEGER NOT NULL DEFAULT 20, last_error TEXT NOT NULL DEFAULT '',
        delivered_at INTEGER, status TEXT NOT NULL DEFAULT 'pending'
      );
    `);
    rawMain
      .prepare(
        `INSERT INTO dingtalk_pending_deliveries
          (delivery_id, inbound_seq, host_id, channel_key, msg_id, payload_json, envelope_text, topic_root_id, bot_id, sent_msg_id, sent_thread, using_existing_topic, sent_pending_on_post, created_at, status)
         VALUES ('dlv-803-main', 1, 'hr-zhupeng-mac', 'dm:staff-803', 'm-803', ?, 'env-803', 'u-803-main', 'bot-zp', 'u-803-main', 'panel:s1', 0, 0, ?, 'awaiting_reply')`,
      )
      .run(
        JSON.stringify({ channelKey: 'dm:staff-803', conversationType: 'dm', conversationId: 'cid-803', hmStaffId: 'staff-803', text: '单人主会话问' }),
        nowTs - 3000,
      );
    rawMain.close();

    const fakeApiMain = createFakeDingTalkApi();
    const gwMain = createGateway({
      dbPath: ':memory:',
      heartbeatMs: 0,
      logger: silent,
      dingtalkHub: {
        dbPath: mainDbPath,
        dingtalkApi: fakeApiMain,
        allowedHosts: ['hr-zhupeng-mac'],
        pollIntervalMs: 8,
        replyTimeoutMs: 120,
        retryIntervalMs: 0,
        retryBaseDelayMs: 0,
        isHostOnline: () => true,
        hostSupportsInternalDsh: () => true,
        dispatchInternalDshRequest: async (_hostId, req) => {
          if (req.path === '/__dsh_bots/state') {
            return { status: 200, body: JSON.stringify({ bots: [{ id: 'bot-zp', handle: 'zp', status: 'idle' }] }) };
          }
          return {
            status: 200,
            body: JSON.stringify({
              items: [
                { id: 'u-803-main', from: 'user', kind: 'user', thread: 'panel:s1', text: '单人主会话问' },
                { id: 'b-803-main', from: 'bot-zp', to: 'user', kind: 'reply', thread: 'panel:s1', text: '正常无replyTo主会话答复-803' },
              ],
              threads: {},
            }),
          };
        },
      },
    });
    gwMain.store.issue({ hostId: 'hr-zhupeng-mac', label: '朱鹏' });
    try {
      assert.equal(gwMain.dingtalkHub.store.getDelivery('dlv-803-main').sentPendingOnPost, false, 'Single-user main-timeline turn MUST NOT be misclassified as shared topic!');
      await gwMain.dingtalkHub.processPendingDeliveries({ ignoreBackoff: true });
      assert.equal(gwMain.dingtalkHub.store.getDelivery('dlv-803-main').status, 'completed', 'Single-user normal reply without replyTo MUST succeed!');
      assert.ok(fakeApiMain.sentDms.some((d) => d.userIds.includes('staff-803') && d.markdown === '正常无replyTo主会话答复-803'));
    } finally {
      await gwMain.close();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('REG-P1-R8-04: Soft-consumed menu intercepts follow-up "2 给A的岗位要求" sent while "1 改下午" is in-flight (never misrouted to B), while non-numbered follow-up continues normally', async () => {
  const fakeApi = createFakeDingTalkApi();
  const sentToHost = [];
  let seq = 0;
  let releaseFirstPost = null;
  let firstPostStarted = null;
  const firstPostStartedPromise = new Promise((r) => {
    firstPostStarted = r;
  });

  const gw = createGateway({
    dbPath: ':memory:',
    heartbeatMs: 0,
    logger: silent,
    dingtalkHub: {
      dingtalkApi: fakeApi,
      allowedHosts: ['hr-a', 'hr-b'],
      pollIntervalMs: 8,
      retryIntervalMs: 0,
      retryBaseDelayMs: 0,
      isHostOnline: () => true,
      hostSupportsInternalDsh: () => true,
      dispatchInternalDshRequest: async (hostId, req) => {
        if (req.path === '/__dsh_bots/state') {
          return { status: 200, body: JSON.stringify({ bots: [{ id: `bot-${hostId}`, handle: 'zp', status: 'idle' }] }) };
        }
        if (req.path === '/__dsh_bots/send') {
          seq += 1;
          const body = JSON.parse(req.body || '{}');
          sentToHost.push({ hostId, text: body.text });
          if (seq === 1) {
            firstPostStarted();
            await new Promise((r) => {
              releaseFirstPost = r;
            });
          }
          return { status: 200, body: JSON.stringify({ ok: true, message: { id: `u-804-${seq}`, thread: 'panel:s1' } }) };
        }
        return {
          status: 200,
          body: JSON.stringify({
            items: [
              { id: `u-804-${seq}`, from: 'user', kind: 'user', thread: 'panel:s1', text: 'q' },
              { id: `b-804-${seq}`, from: `bot-${hostId}`, to: 'user', kind: 'reply', thread: 'panel:s1', text: `ok-${hostId}` },
            ],
            threads: {},
          }),
        };
      },
    },
  });
  gw.store.issue({ hostId: 'hr-a', label: 'HR-A' });
  gw.store.issue({ hostId: 'hr-b', label: 'HR-B' });

  try {
    const store = gw.dingtalkHub.store;
    store.recordOutboundAsk({ askId: 'ask-804-a', hostId: 'hr-a', hrLabel: 'HR-A', channelKey: 'dm:staff-804', targetType: 'dm', targetId: 'staff-804', jobTitle: 'A岗位', scene: 'jd_clarify', questions: ['QA'] });
    store.recordOutboundAsk({ askId: 'ask-804-b', hostId: 'hr-b', hrLabel: 'HR-B', channelKey: 'dm:staff-804', targetType: 'dm', targetId: 'staff-804', jobTitle: 'B约面', scene: 'interview_schedule', questions: ['QB'] });

    await gw.dingtalkHub.processIncomingMessage(
      extractDingTalkCallbackMessage({ msgId: 'r804-0', conversationType: '1', conversationId: 'c804', senderStaffId: 'staff-804', senderNick: '面试官', msgtype: 'text', text: { content: '下午沟通' } }),
    );

    // Start "1 改下午" (soft-consumes menu and pauses mid-POST to hr-b!)
    const firstTurnPromise = gw.dingtalkHub.processIncomingMessage(
      extractDingTalkCallbackMessage({ msgId: 'r804-1', conversationType: '1', conversationId: 'c804', senderStaffId: 'staff-804', senderNick: '面试官', msgtype: 'text', text: { content: '1 改下午' } }),
    );
    await firstPostStartedPromise;

    // Verify menu is soft-consumed (NOT physically deleted)
    const disAfterChoose = store.getDisambiguationState('dm:staff-804', 'staff-804');
    assert.equal(disAfterChoose.state, 'none');
    assert.equal(disAfterChoose.consumedRecord?.chosenIndex, 1);

    // While first turn is STILL in-flight, send "2 给A的岗位要求" -> MUST be intercepted (0 send to hr-b!)
    const secondTurnPromise = gw.dingtalkHub.processIncomingMessage(
      extractDingTalkCallbackMessage({ msgId: 'r804-2', conversationType: '1', conversationId: 'c804', senderStaffId: 'staff-804', senderNick: '面试官', msgtype: 'text', text: { content: '2 给A的岗位要求' } }),
    );
    releaseFirstPost();
    await firstTurnPromise;
    await secondTurnPromise;
    assert.equal(
      store.db.prepare(`SELECT status FROM dingtalk_inbound_events WHERE msg_id = 'r804-2'`).get()?.status,
      'disambiguation_stale_reconfirm',
    );
    assert.equal(sentToHost.length, 1, '"2 给A的岗位要求" MUST NEVER route to B while menu was just consumed!');
    assert.equal(sentToHost[0].hostId, 'hr-b');

    // Confirm A on the fresh re-confirmation card -> delivers "2 给A的岗位要求" to hr-a
    const freshDis = store.getDisambiguationState('dm:staff-804', 'staff-804').record;
    const aIdx = freshDis.options.findIndex((o) => o.askId === 'ask-804-a') + 1;
    assert.ok(aIdx >= 1);
    const confirmA = await gw.dingtalkHub.processIncomingMessage(
      extractDingTalkCallbackMessage({ msgId: 'r804-3', conversationType: '1', conversationId: 'c804', senderStaffId: 'staff-804', senderNick: '面试官', msgtype: 'text', text: { content: String(aIdx) } }),
    );
    assert.equal(confirmA.status, 'delivered');
    assert.equal(sentToHost.length, 2);
    assert.equal(sentToHost[1].hostId, 'hr-a');
    assert.ok(sentToHost[1].text.includes('给A的岗位要求'));

    // Normal non-numbered continuation text after consumed menu still routes smoothly!
    const followUp = await gw.dingtalkHub.processIncomingMessage(
      extractDingTalkCallbackMessage({ msgId: 'r804-4', conversationType: '1', conversationId: 'c804', senderStaffId: 'staff-804', senderNick: '面试官', msgtype: 'text', text: { content: '2点以后在301会议室' } }),
    );
    assert.equal(followUp.status, 'delivered');
    assert.equal(sentToHost.length, 3);
    assert.equal(sentToHost[2].hostId, 'hr-a');
  } finally {
    await gw.close();
  }
});

test('REG-P1-R8-05: Upgrading 6ce058f Hub DB restores sender_staff_id from msg_json BEFORE prompt_confirmed_at check so unconfirmed C/A prompt stays blocked', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dt-r805-'));
  const dbPath = path.join(tmpDir, 'hub-6ce058f.sqlite');
  const nowTs = Date.now();
  try {
    // Build a 6ce058f schema: dingtalk_pending_prompts has NO sender_staff_id/disambiguation_version;
    // dingtalk_disambiguation_pending has NO prompt_confirmed_at/numeric_choice_blocked.
    const raw = new DatabaseSync(dbPath);
    raw.exec(`
      CREATE TABLE dingtalk_outbound_asks (
        ask_id TEXT PRIMARY KEY, host_id TEXT NOT NULL DEFAULT '', hr_label TEXT NOT NULL DEFAULT '',
        channel_key TEXT NOT NULL, target_type TEXT NOT NULL, target_id TEXT NOT NULL,
        job_title TEXT NOT NULL, scene TEXT NOT NULL DEFAULT 'jd_clarify', questions_json TEXT NOT NULL,
        topic_root_id TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL DEFAULT 0,
        opened_at INTEGER NOT NULL DEFAULT 0, sent_at INTEGER NOT NULL, sent_seq INTEGER NOT NULL DEFAULT 0,
        replied_at INTEGER, status TEXT NOT NULL DEFAULT 'open'
      );
      CREATE TABLE dingtalk_disambiguation_pending (
        channel_key TEXT NOT NULL, sender_staff_id TEXT NOT NULL, sender_name TEXT NOT NULL DEFAULT '',
        messages_json TEXT NOT NULL, options_json TEXT NOT NULL, displayed_max_sent_seq INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'pending',
        PRIMARY KEY (channel_key, sender_staff_id)
      );
      CREATE TABLE dingtalk_pending_prompts (
        prompt_id TEXT PRIMARY KEY, inbound_seq INTEGER NOT NULL DEFAULT 0, channel_key TEXT NOT NULL,
        msg_json TEXT NOT NULL, title TEXT NOT NULL DEFAULT 'AI寻聘bot', markdown TEXT NOT NULL,
        prompt_kind TEXT NOT NULL DEFAULT 'control_prompt', terminal_event_status TEXT NOT NULL DEFAULT 'processed',
        claim_token TEXT NOT NULL DEFAULT '', claimed_at INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL, next_retry_at INTEGER NOT NULL DEFAULT 0,
        attempts INTEGER NOT NULL DEFAULT 0, max_attempts INTEGER NOT NULL DEFAULT 20,
        last_error TEXT NOT NULL DEFAULT '', delivered_at INTEGER, status TEXT NOT NULL DEFAULT 'awaiting_prompt_ack'
      );
    `);
    raw
      .prepare(
        `INSERT INTO dingtalk_outbound_asks (ask_id, host_id, hr_label, channel_key, target_type, target_id, job_title, scene, questions_json, sent_at, sent_seq, status)
         VALUES ('ask-805-a', 'hr-a', 'HR-A', 'dm:staff-805', 'dm', 'staff-805', '岗位A', 'jd_clarify', '["QA"]', ?, 1, 'open'),
                ('ask-805-c', 'hr-c', 'HR-C', 'dm:staff-805', 'dm', 'staff-805', '岗位C', 'interview_schedule', '["QC"]', ?, 2, 'open')`,
      )
      .run(nowTs - 6000, nowTs - 5000);
    const caOpts = [
      { index: 1, hostId: 'hr-c', hrLabel: 'HR-C', askId: 'ask-805-c', jobTitle: '岗位C', scene: 'interview_schedule', sentSeq: 2 },
      { index: 2, hostId: 'hr-a', hrLabel: 'HR-A', askId: 'ask-805-a', jobTitle: '岗位A', scene: 'jd_clarify', sentSeq: 1 },
    ];
    raw
      .prepare(
        `INSERT INTO dingtalk_disambiguation_pending (channel_key, sender_staff_id, sender_name, messages_json, options_json, displayed_max_sent_seq, created_at, expires_at, status)
         VALUES ('dm:staff-805', 'staff-805', '面试官', ?, ?, 2, ?, ?, 'pending')`,
      )
      .run(
        JSON.stringify([{ text: '周五方便', msgId: 'm-805-orig', receivedAt: nowTs - 3000 }]),
        JSON.stringify(caOpts),
        nowTs - 3000,
        nowTs + 30 * 60_000,
      );
    // Failed C/A prompt from 6ce058f (NO sender_staff_id column yet — only inside msg_json!)
    raw
      .prepare(
        `INSERT INTO dingtalk_pending_prompts (prompt_id, inbound_seq, channel_key, msg_json, title, markdown, prompt_kind, terminal_event_status, created_at, status)
         VALUES ('prm-805-ca', 0, 'dm:staff-805', ?, 'AI寻聘bot', ?, 'disambiguation_prompted', 'disambiguation_prompted', ?, 'awaiting_prompt_ack')`,
      )
      .run(
        JSON.stringify({ channelKey: 'dm:staff-805', conversationType: 'dm', conversationId: 'c805', hmStaffId: 'staff-805' }),
        '您当前有多个招聘协作待回复，请直接回复对应序号：\n1. 岗位C（HR-C）｜面试协调\n2. 岗位A（HR-A）｜岗位澄清',
        nowTs - 2500,
      );
    raw.close();

    const fakeApi = createFakeDingTalkApi();
    let failCa = true;
    const origSend = fakeApi.sendDirectMarkdown.bind(fakeApi);
    fakeApi.sendDirectMarkdown = async (p) => {
      if (failCa) throw new Error('CA_STILL_503');
      return origSend(p);
    };
    const sentHosts = [];
    const gw = createGateway({
      dbPath: ':memory:',
      heartbeatMs: 0,
      logger: silent,
      dingtalkHub: {
        dbPath,
        dingtalkApi: fakeApi,
        allowedHosts: ['hr-a', 'hr-c'],
        pollIntervalMs: 8,
        retryIntervalMs: 0,
        retryBaseDelayMs: 0,
        isHostOnline: () => true,
        hostSupportsInternalDsh: () => true,
        dispatchInternalDshRequest: async (hostId, req) => {
          if (req.path === '/__dsh_bots/state') {
            return { status: 200, body: JSON.stringify({ bots: [{ id: `bot-${hostId}`, handle: 'zp', status: 'idle' }] }) };
          }
          if (req.path === '/__dsh_bots/send') {
            sentHosts.push(hostId);
            return { status: 200, body: JSON.stringify({ ok: true, message: { id: 'u-805-1', thread: 'panel:s1' } }) };
          }
          return {
            status: 200,
            body: JSON.stringify({
              items: [
                { id: 'u-805-1', from: 'user', kind: 'user', thread: 'panel:s1', text: 'q' },
                { id: 'b-805-1', from: `bot-${hostId}`, to: 'user', kind: 'reply', thread: 'panel:s1', text: 'ok' },
              ],
              threads: {},
            }),
          };
        },
      },
    });
    gw.store.issue({ hostId: 'hr-a', label: 'HR-A' });
    gw.store.issue({ hostId: 'hr-c', label: 'HR-C' });

    try {
      const dis = gw.dingtalkHub.store.getDisambiguationState('dm:staff-805', 'staff-805').record;
      assert.equal(dis.promptConfirmedAt, 0, 'Unconfirmed C/A prompt MUST NOT be backfilled as confirmed!');
      assert.equal(dis.numericChoiceBlocked, true, 'Unconfirmed C/A MUST stay numericChoiceBlocked=true!');

      // Blind "1" while C/A still fails MUST be rejected!
      const blindOne = await gw.dingtalkHub.processIncomingMessage(
        extractDingTalkCallbackMessage({ msgId: 'r805-blind1', conversationType: '1', conversationId: 'c805', senderStaffId: 'staff-805', senderNick: '面试官', msgtype: 'text', text: { content: '1' } }),
      );
      assert.equal(blindOne.status, 'disambiguation_numeric_blocked');
      assert.deepEqual(sentHosts, [], 'Blind "1" MUST NOT route to hr-c before C/A card lands!');

      // DingTalk recovers -> C/A delivers and unlocks -> fresh "1" routes cleanly to hr-c!
      failCa = false;
      await gw.dingtalkHub.processPendingDeliveries({ ignoreBackoff: true });
      const disUnlocked = gw.dingtalkHub.store.getDisambiguationState('dm:staff-805', 'staff-805').record;
      assert.equal(disUnlocked.numericChoiceBlocked, false);
      assert.ok(disUnlocked.promptConfirmedAt > 0);

      const confirmedOne = await gw.dingtalkHub.processIncomingMessage(
        extractDingTalkCallbackMessage({ msgId: 'r805-ok1', conversationType: '1', conversationId: 'c805', senderStaffId: 'staff-805', senderNick: '面试官', msgtype: 'text', text: { content: '1' } }),
      );
      assert.equal(confirmedOne.status, 'delivered');
      assert.deepEqual(sentHosts, ['hr-c']);
    } finally {
      await gw.close();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('REG-P1-R8-06: Importing standalone bridge awaiting_dingtalk_ack preserves ack_attempts=9 so 10th failure immediately hits ack_failed_permanent and unblocks urgent cancel', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dt-r806-'));
  const dbPath = path.join(tmpDir, 'bridge-r806.sqlite');
  const nowTs = Date.now();
  try {
    const raw = new DatabaseSync(dbPath);
    raw.exec(`
      CREATE TABLE dingtalk_inbound_events (
        inbound_seq INTEGER PRIMARY KEY AUTOINCREMENT, msg_id TEXT NOT NULL UNIQUE,
        channel_key TEXT NOT NULL, sender_staff_id TEXT NOT NULL DEFAULT '', msg_json TEXT NOT NULL,
        delivery_id TEXT NOT NULL DEFAULT '', resolved_scene TEXT NOT NULL DEFAULT 'interview_schedule',
        resolved_job_title TEXT NOT NULL DEFAULT '约面岗', resolved_topic_root_id TEXT NOT NULL DEFAULT '',
        envelope_text TEXT NOT NULL DEFAULT '', bot_id TEXT NOT NULL DEFAULT '',
        using_existing_topic INTEGER NOT NULL DEFAULT 0, sent_msg_id TEXT NOT NULL DEFAULT '',
        sent_thread TEXT NOT NULL DEFAULT '', sent_pending_on_post INTEGER NOT NULL DEFAULT 0,
        excluded_reply_ids_json TEXT NOT NULL DEFAULT '[]', reply_msg_id TEXT NOT NULL DEFAULT '',
        reply_text TEXT NOT NULL DEFAULT '', received_at INTEGER NOT NULL, processed_at INTEGER,
        next_retry_at INTEGER NOT NULL DEFAULT 0, attempts INTEGER NOT NULL DEFAULT 0,
        ack_attempts INTEGER NOT NULL DEFAULT 0, last_error TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'awaiting_dingtalk_ack'
      );
    `);
    raw
      .prepare(
        `INSERT INTO dingtalk_inbound_events
          (msg_id, channel_key, sender_staff_id, msg_json, delivery_id, resolved_topic_root_id, envelope_text, bot_id, using_existing_topic, sent_msg_id, sent_thread, reply_msg_id, reply_text, received_at, next_retry_at, attempts, ack_attempts, last_error, status)
         VALUES ('bm-806-1', 'dm:staff-806', 'staff-806', ?, 'bdlv-806-1', 'u-806-1', 'env-1', 'bot-zp', 0, 'u-806-1', 'panel:s1', 'b-806-1', '旧待补发回复-806', ?, 0, 2, 9, 'prev_503', 'awaiting_dingtalk_ack')`,
      )
      .run(
        JSON.stringify({ channelKey: 'dm:staff-806', conversationType: 'dm', conversationId: 'cid-806', hmStaffId: 'staff-806', text: '旧消息' }),
        nowTs - 10_000,
      );
    raw.close();

    const fakeApi = createFakeDingTalkApi();
    const origSend = fakeApi.sendDirectMarkdown.bind(fakeApi);
    fakeApi.sendDirectMarkdown = async (p) => {
      if (p.markdown === '旧待补发回复-806') {
        const err = new Error('DingTalk API failed (503 Service Unavailable)');
        err.status = 503;
        throw err;
      }
      return origSend(p);
    };
    const gw = createGateway({
      dbPath: ':memory:',
      heartbeatMs: 0,
      logger: silent,
      dingtalkHub: {
        dbPath,
        dingtalkApi: fakeApi,
        allowedHosts: ['hr-zhupeng-mac'],
        legacyHostId: 'hr-zhupeng-mac',
        defaultHostId: 'hr-zhupeng-mac',
        pollIntervalMs: 8,
        retryIntervalMs: 0,
        retryBaseDelayMs: 0,
        maxAckAttempts: 10,
        isHostOnline: () => true,
        hostSupportsInternalDsh: () => true,
        dispatchInternalDshRequest: async (_hostId, req) => {
          if (req.path === '/__dsh_bots/state') {
            return { status: 200, body: JSON.stringify({ bots: [{ id: 'bot-zp', handle: 'zp', status: 'idle' }] }) };
          }
          if (req.path === '/__dsh_bots/send') {
            return { status: 200, body: JSON.stringify({ ok: true, message: { id: 'u-806-2', thread: 'panel:s1' } }) };
          }
          return {
            status: 200,
            body: JSON.stringify({
              items: [
                { id: 'u-806-2', from: 'user', kind: 'user', thread: 'panel:s1', text: '紧急取消预约' },
                { id: 'b-806-2', from: 'bot-zp', to: 'user', kind: 'reply', thread: 'panel:s1', text: '已收到紧急取消预约-806' },
              ],
              threads: {},
            }),
          };
        },
      },
    });
    gw.store.issue({ hostId: 'hr-zhupeng-mac', label: '朱鹏' });
    try {
      const migrated = gw.dingtalkHub.store.getDelivery('bdlv-806-1');
      assert.equal(migrated.ackAttempts, 9, 'Bridge ack_attempts=9 MUST be preserved on Hub import!');
      assert.equal(migrated.attempts, 2, 'Bridge attempts=2 MUST be preserved on Hub import!');

      // Queue urgent follow-up and drain ONCE: 10th ACK failure IMMEDIATELY hits ack_failed_permanent and unblocks urgent cancel!
      const urgentRes = await gw.dingtalkHub.processIncomingMessage(
        extractDingTalkCallbackMessage({ msgId: 'r806-cancel', conversationType: '1', conversationId: 'cid-806', senderStaffId: 'staff-806', senderNick: '面试官', msgtype: 'text', text: { content: '紧急取消预约' } }),
      );
      assert.equal(gw.dingtalkHub.store.getDelivery('bdlv-806-1').status, 'ack_failed_permanent');
      assert.equal(gw.dingtalkHub.store.getDelivery('bdlv-806-1').ackAttempts, 10);
      assert.equal(urgentRes.status, 'delivered');
      assert.ok(fakeApi.sentDms.some((d) => d.markdown === '已收到紧急取消预约-806'));
    } finally {
      await gw.close();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('REG-P1-R8-07: Empty-timeline posting_unknown rejects malformed items ([null], missing text, missing id) without double-POSTing', async () => {
  const fakeApi = createFakeDingTalkApi();
  let postCount = 0;
  let capturedEnv = '';
  let step = 0;
  const gw = createGateway({
    dbPath: ':memory:',
    heartbeatMs: 0,
    logger: silent,
    dingtalkHub: {
      dingtalkApi: fakeApi,
      allowedHosts: ['hr-zhupeng-mac'],
      defaultHostId: 'hr-zhupeng-mac',
      pollIntervalMs: 8,
      replyTimeoutMs: 120,
      retryIntervalMs: 0,
      retryBaseDelayMs: 0,
      isHostOnline: () => true,
      hostSupportsInternalDsh: () => true,
      dispatchInternalDshRequest: async (_hostId, req) => {
        if (req.path === '/__dsh_bots/state') {
          return { status: 200, body: JSON.stringify({ bots: [{ id: 'bot-zp', handle: 'zp', status: 'idle' }] }) };
        }
        if (req.path === '/__dsh_bots/send') {
          postCount += 1;
          capturedEnv = JSON.parse(req.body || '{}').text || '';
          return { status: 502, body: 'Response lost' };
        }
        if (postCount === 0) {
          return { status: 200, body: JSON.stringify({ items: [], threads: {} }) };
        }
        step += 1;
        if (step === 1) return { status: 200, body: JSON.stringify({ items: [null], threads: {} }) };
        if (step === 2) return { status: 200, body: JSON.stringify({ items: [{ id: 'u-bad', from: 'user', kind: 'user' }], threads: {} }) };
        if (step === 3) return { status: 200, body: JSON.stringify({ items: [{ from: 'user', kind: 'user', text: 'missing-id' }], threads: {} }) };
        return {
          status: 200,
          body: JSON.stringify({
            items: [
              { id: 'u-807-1', from: 'user', kind: 'user', thread: 'panel:s1', text: capturedEnv },
              { id: 'b-807-1', from: 'bot-zp', to: 'user', kind: 'reply', replyTo: 'u-807-1', thread: 'panel:s1', text: '元素校验恢复-807' },
            ],
            threads: {},
          }),
        };
      },
    },
  });
  gw.store.issue({ hostId: 'hr-zhupeng-mac', label: '朱鹏' });

  try {
    const r0 = await gw.dingtalkHub.processIncomingMessage(
      extractDingTalkCallbackMessage({ msgId: 'r807-m1', conversationType: '1', conversationId: 'c807', senderStaffId: 'staff-807', senderNick: '面试官', msgtype: 'text', text: { content: '残缺items对账测试' } }),
    );
    const dlvId = r0.deliveryId;
    assert.equal(gw.dingtalkHub.store.getDelivery(dlvId).status, 'posting_unknown');
    assert.equal(postCount, 1);

    for (let i = 0; i < 3; i += 1) {
      await gw.dingtalkHub.processPendingDeliveries({ ignoreBackoff: true });
      assert.equal(postCount, 1, `Malformed items probe #${i + 1} MUST NOT trigger duplicate POST!`);
      assert.equal(gw.dingtalkHub.store.getDelivery(dlvId).status, 'posting_unknown');
    }

    await gw.dingtalkHub.processPendingDeliveries({ ignoreBackoff: true });
    assert.equal(postCount, 1);
    assert.equal(gw.dingtalkHub.store.getDelivery(dlvId).status, 'completed');
    assert.ok(fakeApi.sentDms.some((d) => d.markdown === '元素校验恢复-807'));
  } finally {
    await gw.close();
  }
});

test('REG-P1-R9-01: Legacy 04ddb5e group session preserves original host/scene/job/topic for same speaker A (never hijacked by defaultHostId C) while isolating speaker B', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dt-r901-'));
  const dbPath = path.join(tmpDir, 'legacy-04ddb5e-group.sqlite');
  const nowTs = Date.now();
  try {
    // Simulate legacy 04ddb5e single-host DB: ONLY dingtalk_sessions + dingtalk_outbound_asks (NO dingtalk_speaker_sessions!)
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
        `INSERT INTO dingtalk_sessions (channel_key, conversation_type, conversation_id, hm_staff_id, hm_name, zp_bot_id, topic_root_id, job_title, status, updated_at)
         VALUES ('group:cid-grp-901', 'group', 'cid-grp-901', 'staff-a', '甲', 'bot-a', 'tp-vis-901', '视觉算法', 'active', ?)`,
      )
      .run(nowTs - 10_000);
    raw
      .prepare(
        `INSERT INTO dingtalk_outbound_asks (ask_id, channel_key, target_type, target_id, job_title, questions_json, topic_root_id, sent_at, replied_at, status)
         VALUES ('ask-901-vis', 'group:cid-grp-901', 'group', 'cid-grp-901', '视觉算法', '["JD确认"]', 'tp-vis-901', ?, ?, 'replied')`,
      )
      .run(nowTs - 20_000, nowTs - 10_000);
    raw.close();

    const fakeApi = createFakeDingTalkApi();
    const sent = [];
    let seq = 0;
    const gw = createGateway({
      dbPath: ':memory:',
      heartbeatMs: 0,
      logger: silent,
      dingtalkHub: {
        dbPath,
        dingtalkApi: fakeApi,
        allowedHosts: ['hr-a', 'hr-c'],
        legacyHostId: 'hr-a',
        defaultHostId: 'hr-c',
        pollIntervalMs: 8,
        retryIntervalMs: 0,
        retryBaseDelayMs: 0,
        isHostOnline: () => true,
        hostSupportsInternalDsh: () => true,
        dispatchInternalDshRequest: async (hostId, req) => {
          if (req.path === '/__dsh_bots/state') {
            return { status: 200, body: JSON.stringify({ bots: [{ id: `bot-${hostId}`, handle: 'zp', status: 'idle' }] }) };
          }
          if (req.path === '/__dsh_bots/send') {
            seq += 1;
            const body = JSON.parse(req.body || '{}');
            sent.push({ hostId, replyTo: body.replyTo || '', text: body.text });
            return { status: 200, body: JSON.stringify({ ok: true, message: { id: `u-901-${seq}`, thread: 'panel:s1' } }) };
          }
          if (seq === 0) {
            return { status: 200, body: JSON.stringify({ items: [], threads: {} }) };
          }
          return {
            status: 200,
            body: JSON.stringify({
              items: [
                { id: `u-901-${seq}`, from: 'user', kind: 'user', topic: sent[seq - 1].replyTo || undefined, thread: 'panel:s1', text: 'q' },
                { id: `b-901-${seq}`, from: `bot-${hostId}`, to: 'user', kind: 'reply', topic: sent[seq - 1].replyTo || undefined, thread: 'panel:s1', text: `ok-${hostId}` },
              ],
              threads: sent[seq - 1].replyTo ? { [sent[seq - 1].replyTo]: { answering: false, running: false } } : {},
            }),
          };
        },
      },
    });
    gw.store.issue({ hostId: 'hr-a', label: 'HR-A' });
    gw.store.issue({ hostId: 'hr-c', label: 'HR-C' });

    try {
      // Speaker session MUST be materialized for staff-a with legacyHostId hr-a!
      const spA = gw.dingtalkHub.store.getSpeakerSession('group:cid-grp-901', 'staff-a');
      assert.equal(spA?.hostId, 'hr-a');
      assert.equal(spA?.scene, 'jd_clarify');
      assert.equal(spA?.jobTitle, '视觉算法');
      assert.equal(spA?.topicRootId, 'tp-vis-901');

      // Same speaker A follows up in the group -> MUST stay on hr-a / jd_clarify / 视觉算法 / tp-vis-901 (NOT defaultHostId hr-c!)
      const resA = await gw.dingtalkHub.processIncomingMessage(
        extractDingTalkCallbackMessage({
          msgId: 'r901-a1',
          conversationType: '2',
          conversationId: 'cid-grp-901',
          conversationTitle: '算法招聘群',
          senderStaffId: 'staff-a',
          senderNick: '甲',
          msgtype: 'text',
          text: { content: '需会 C++' },
        }),
      );
      assert.equal(resA.status, 'delivered');
      assert.equal(sent.length, 1);
      assert.equal(sent[0].hostId, 'hr-a', 'Same group speaker MUST keep legacy host hr-a, NOT defaultHostId hr-c!');
      assert.equal(sent[0].replyTo, 'tp-vis-901', 'Same group speaker MUST keep original topicRootId!');
      assert.ok(sent[0].text.includes('[DINGTALK_SCENE:jd_clarify]'));

      // Different group speaker B MUST NOT inherit speaker A's jd_clarify session or topic!
      const resB = await gw.dingtalkHub.processIncomingMessage(
        extractDingTalkCallbackMessage({
          msgId: 'r901-b1',
          conversationType: '2',
          conversationId: 'cid-grp-901',
          conversationTitle: '算法招聘群',
          senderStaffId: 'staff-b',
          senderNick: '乙',
          msgtype: 'text',
          text: { content: '你好咨询一下流程' },
        }),
      );
      assert.equal(resB.status, 'delivered');
      assert.equal(sent.length, 2);
      assert.equal(sent[1].hostId, 'hr-c', 'Other group member B MUST NOT inherit A legacy session!');
      assert.notEqual(sent[1].replyTo, 'tp-vis-901', 'Other group member B MUST NOT reuse A topicRootId!');
    } finally {
      await gw.close();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('REG-P1-R9-02: Shared option-prefix parser intercepts full-width "2：给A的岗位要求" & "2，岗位要求是三年经验" after consuming menu, while normal text ("2点半可以", "2026年毕业", "改到明天下午") passes cleanly', async () => {
  const fakeApi = createFakeDingTalkApi();
  const sent = [];
  let seq = 0;
  let releaseFirstPost = null;
  let firstPostStarted = null;
  const firstPostStartedPromise = new Promise((r) => {
    firstPostStarted = r;
  });

  const gw = createGateway({
    dbPath: ':memory:',
    heartbeatMs: 0,
    logger: silent,
    dingtalkHub: {
      dingtalkApi: fakeApi,
      allowedHosts: ['hr-a', 'hr-b'],
      pollIntervalMs: 8,
      retryIntervalMs: 0,
      retryBaseDelayMs: 0,
      isHostOnline: () => true,
      hostSupportsInternalDsh: () => true,
      dispatchInternalDshRequest: async (hostId, req) => {
        if (req.path === '/__dsh_bots/state') {
          return { status: 200, body: JSON.stringify({ bots: [{ id: `bot-${hostId}`, handle: 'zp', status: 'idle' }] }) };
        }
        if (req.path === '/__dsh_bots/send') {
          seq += 1;
          const body = JSON.parse(req.body || '{}');
          sent.push({ hostId, text: body.text });
          if (seq === 1) {
            firstPostStarted();
            await new Promise((r) => {
              releaseFirstPost = r;
            });
          }
          return { status: 200, body: JSON.stringify({ ok: true, message: { id: `u-902-${seq}`, thread: 'panel:s1' } }) };
        }
        return {
          status: 200,
          body: JSON.stringify({
            items: [
              { id: `u-902-${seq}`, from: 'user', kind: 'user', thread: 'panel:s1', text: 'q' },
              { id: `b-902-${seq}`, from: `bot-${hostId}`, to: 'user', kind: 'reply', thread: 'panel:s1', text: `ok-${hostId}` },
            ],
            threads: {},
          }),
        };
      },
    },
  });
  gw.store.issue({ hostId: 'hr-a', label: 'HR-A' });
  gw.store.issue({ hostId: 'hr-b', label: 'HR-B' });

  try {
    const store = gw.dingtalkHub.store;
    store.recordOutboundAsk({ askId: 'ask-902-a', hostId: 'hr-a', hrLabel: 'HR-A', channelKey: 'dm:staff-902', targetType: 'dm', targetId: 'staff-902', jobTitle: 'A岗位', scene: 'jd_clarify', questions: ['QA'] });
    store.recordOutboundAsk({ askId: 'ask-902-b', hostId: 'hr-b', hrLabel: 'HR-B', channelKey: 'dm:staff-902', targetType: 'dm', targetId: 'staff-902', jobTitle: 'B约面', scene: 'interview_schedule', questions: ['QB'] });

    await gw.dingtalkHub.processIncomingMessage(
      extractDingTalkCallbackMessage({ msgId: 'r902-0', conversationType: '1', conversationId: 'c902', senderStaffId: 'staff-902', senderNick: '面试官', msgtype: 'text', text: { content: '下午沟通' } }),
    );

    const p1 = gw.dingtalkHub.processIncomingMessage(
      extractDingTalkCallbackMessage({ msgId: 'r902-1', conversationType: '1', conversationId: 'c902', senderStaffId: 'staff-902', senderNick: '面试官', msgtype: 'text', text: { content: '1' } }),
    );
    await firstPostStartedPromise;

    // Full-width colon "2：给A的岗位要求" sent while turn 1 is in-flight -> MUST be intercepted!
    const p2 = gw.dingtalkHub.processIncomingMessage(
      extractDingTalkCallbackMessage({ msgId: 'r902-2', conversationType: '1', conversationId: 'c902', senderStaffId: 'staff-902', senderNick: '面试官', msgtype: 'text', text: { content: '2：给A的岗位要求' } }),
    );
    releaseFirstPost();
    await p1;
    await p2;

    assert.equal(sent.length, 1, '"2：给A的岗位要求" MUST NOT route to hr-b!');
    assert.equal(sent[0].hostId, 'hr-b');
    assert.equal(
      store.db.prepare(`SELECT status FROM dingtalk_inbound_events WHERE msg_id = 'r902-2'`).get()?.status,
      'disambiguation_stale_reconfirm',
    );

    // Confirm option A with full-width comma "1，补充确认" -> delivers cleanly to hr-a!
    const dis = store.getDisambiguationState('dm:staff-902', 'staff-902').record;
    const aIdx = dis.options.findIndex((o) => o.askId === 'ask-902-a') + 1;
    assert.ok(aIdx >= 1);
    const confirmRes = await gw.dingtalkHub.processIncomingMessage(
      extractDingTalkCallbackMessage({ msgId: 'r902-3', conversationType: '1', conversationId: 'c902', senderStaffId: 'staff-902', senderNick: '面试官', msgtype: 'text', text: { content: `${aIdx}，补充确认` } }),
    );
    assert.equal(confirmRes.status, 'delivered');
    assert.equal(sent.length, 2);
    assert.equal(sent[1].hostId, 'hr-a');
    assert.ok(sent[1].text.includes('给A的岗位要求') && sent[1].text.includes('补充确认'));

    // Now test full-width comma "1，岗位要求是三年经验" right after consumed menu -> MUST be intercepted too!
    const commaStale = await gw.dingtalkHub.processIncomingMessage(
      extractDingTalkCallbackMessage({ msgId: 'r902-4', conversationType: '1', conversationId: 'c902', senderStaffId: 'staff-902', senderNick: '面试官', msgtype: 'text', text: { content: '1，岗位要求是三年经验' } }),
    );
    assert.equal(commaStale.status, 'disambiguation_stale_reconfirm');
    assert.equal(sent.length, 2, '"1，岗位要求是三年经验" MUST be intercepted after consumed menu!');

    // Normal non-numbered continuations ("改到明天下午", "2点半可以", "2026年毕业") MUST NOT be falsely blocked!
    for (const [idx, text] of ['改到明天下午', '2点半可以', '2026年毕业'].entries()) {
      const ok = await gw.dingtalkHub.processIncomingMessage(
        extractDingTalkCallbackMessage({ msgId: `r902-norm-${idx}`, conversationType: '1', conversationId: 'c902', senderStaffId: 'staff-902', senderNick: '面试官', msgtype: 'text', text: { content: text } }),
      );
      assert.equal(ok.status, 'delivered', `Normal text "${text}" MUST NOT be blocked!`);
    }
    assert.equal(sent.length, 5);
  } finally {
    await gw.close();
  }
});

// =========================================================================
// Round-10 Regression Tests (P1-R10-01, P1-R10-02)
// =========================================================================

test('REG-P1-R10-01: Group chat isolates same-job/same-scene topics per speaker so B explicit topic B NEVER overwrites or hijacks A upgraded topic A', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dt-r1001-grp-topic-'));
  const dbPath = path.join(tmpDir, 'legacy-04ddb5e.sqlite');
  const nowTs = Date.now();
  try {
    // 04ddb5e group session: speaker A has replied on 视觉算法 JD with topic tp-vis-a (ask already replied)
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
        `INSERT INTO dingtalk_sessions (channel_key, conversation_type, conversation_id, hm_staff_id, hm_name, zp_bot_id, topic_root_id, job_title, status, updated_at)
         VALUES ('group:cid-grp-1001', 'group', 'cid-grp-1001', 'staff-a', '甲', 'bot-hr-a', 'tp-vis-a', '视觉算法', 'active', ?)`,
      )
      .run(nowTs - 10_000);
    raw
      .prepare(
        `INSERT INTO dingtalk_outbound_asks (ask_id, channel_key, target_type, target_id, job_title, questions_json, topic_root_id, sent_at, replied_at, status)
         VALUES ('ask-1001-a', 'group:cid-grp-1001', 'group', 'cid-grp-1001', '视觉算法', '["JD确认"]', 'tp-vis-a', ?, ?, 'replied')`,
      )
      .run(nowTs - 20_000, nowTs - 10_000);
    raw.close();

    const fakeApi = createFakeDingTalkApi();
    const sent = [];
    let seq = 0;
    const gw = createGateway({
      dbPath: ':memory:',
      heartbeatMs: 0,
      logger: silent,
      dingtalkHub: {
        dbPath,
        dingtalkApi: fakeApi,
        allowedHosts: ['hr-a', 'hr-c'],
        legacyHostId: 'hr-a',
        defaultHostId: 'hr-c',
        pollIntervalMs: 8,
        retryIntervalMs: 0,
        retryBaseDelayMs: 0,
        isHostOnline: () => true,
        hostSupportsInternalDsh: () => true,
        dispatchInternalDshRequest: async (hostId, req) => {
          if (req.path === '/__dsh_bots/state') {
            return { status: 200, body: JSON.stringify({ bots: [{ id: `bot-${hostId}`, handle: 'zp', status: 'idle' }] }) };
          }
          if (req.path === '/__dsh_bots/send') {
            seq += 1;
            const body = JSON.parse(req.body || '{}');
            sent.push({ hostId, replyTo: body.replyTo || '', text: body.text });
            return { status: 200, body: JSON.stringify({ ok: true, message: { id: `u-1001-${seq}`, thread: 'panel:s1' } }) };
          }
          if (seq === 0) {
            return { status: 200, body: JSON.stringify({ items: [], threads: {} }) };
          }
          const last = sent[seq - 1];
          return {
            status: 200,
            body: JSON.stringify({
              items: [
                { id: `u-1001-${seq}`, from: 'user', kind: 'user', topic: last.replyTo || undefined, thread: 'panel:s1', text: 'q' },
                { id: `b-1001-${seq}`, from: `bot-${hostId}`, to: 'user', kind: 'reply', topic: last.replyTo || undefined, thread: 'panel:s1', text: `ok-${seq}` },
              ],
              threads: last.replyTo ? { [last.replyTo]: { answering: false, running: false } } : {},
            }),
          };
        },
      },
    });
    gw.store.issue({ hostId: 'hr-a', label: 'HR-A' });
    gw.store.issue({ hostId: 'hr-c', label: 'HR-C' });

    try {
      const store = gw.dingtalkHub.store;

      // Step 1: New ask in the SAME group, SAME host hr-a, SAME job 视觉算法, SAME scene jd_clarify, explicit topic tp-vis-b!
      store.recordOutboundAsk({
        askId: 'ask-1001-b',
        hostId: 'hr-a',
        hrLabel: 'HR-A',
        channelKey: 'group:cid-grp-1001',
        targetType: 'group',
        targetId: 'cid-grp-1001',
        jobTitle: '视觉算法',
        scene: 'jd_clarify',
        questions: ['请补充另一条视觉算法需求'],
        topicRootId: 'tp-vis-b',
      });

      // Step 2: Speaker B replies -> MUST use explicit topic tp-vis-b
      const resB1 = await gw.dingtalkHub.processIncomingMessage(
        extractDingTalkCallbackMessage({
          msgId: 'r1001-b1',
          conversationType: '2',
          conversationId: 'cid-grp-1001',
          conversationTitle: '算法招聘群',
          senderStaffId: 'staff-b',
          senderNick: '乙',
          msgtype: 'text',
          text: { content: '乙回复新话题B' },
        }),
      );
      assert.equal(resB1.status, 'delivered');
      assert.equal(sent[0].replyTo, 'tp-vis-b', 'Explicit ask topicRootId MUST keep top priority for speaker B!');

      // Step 3: Speaker A follows up -> MUST STILL route to A exclusive topic tp-vis-a (NEVER tp-vis-b!)
      const resA1 = await gw.dingtalkHub.processIncomingMessage(
        extractDingTalkCallbackMessage({
          msgId: 'r1001-a1',
          conversationType: '2',
          conversationId: 'cid-grp-1001',
          conversationTitle: '算法招聘群',
          senderStaffId: 'staff-a',
          senderNick: '甲',
          msgtype: 'text',
          text: { content: '甲补充：需要熟悉 CUDA' },
        }),
      );
      assert.equal(resA1.status, 'delivered');
      assert.equal(sent[1].hostId, 'hr-a');
      assert.equal(sent[1].replyTo, 'tp-vis-a', 'Speaker A follow-up MUST keep tp-vis-a and NEVER be hijacked by B tp-vis-b!');
      assert.equal(store.getSpeakerSession('group:cid-grp-1001', 'staff-a')?.topicRootId, 'tp-vis-a');
      assert.equal(store.getSpeakerSession('group:cid-grp-1001', 'staff-b')?.topicRootId, 'tp-vis-b');

      // Step 4: Speaker B follows up -> MUST stay on tp-vis-b
      const resB2 = await gw.dingtalkHub.processIncomingMessage(
        extractDingTalkCallbackMessage({
          msgId: 'r1001-b2',
          conversationType: '2',
          conversationId: 'cid-grp-1001',
          conversationTitle: '算法招聘群',
          senderStaffId: 'staff-b',
          senderNick: '乙',
          msgtype: 'text',
          text: { content: '乙继续补充话题B' },
        }),
      );
      assert.equal(resB2.status, 'delivered');
      assert.equal(sent[2].replyTo, 'tp-vis-b', 'Speaker B follow-up MUST stay on tp-vis-b!');

      // Step 5: Brand-new Speaker C replies to a same-job/same-scene ask with NO explicit topicRootId -> MUST NOT steal A or B topic!
      store.recordOutboundAsk({
        askId: 'ask-1001-c',
        hostId: 'hr-a',
        hrLabel: 'HR-A',
        channelKey: 'group:cid-grp-1001',
        targetType: 'group',
        targetId: 'cid-grp-1001',
        jobTitle: '视觉算法',
        scene: 'jd_clarify',
        questions: ['丙请确认'],
        topicRootId: '',
      });
      const resC1 = await gw.dingtalkHub.processIncomingMessage(
        extractDingTalkCallbackMessage({
          msgId: 'r1001-c1',
          conversationType: '2',
          conversationId: 'cid-grp-1001',
          conversationTitle: '算法招聘群',
          senderStaffId: 'staff-c',
          senderNick: '丙',
          msgtype: 'text',
          text: { content: '丙首次回复' },
        }),
      );
      assert.equal(resC1.status, 'delivered');
      assert.equal(sent[3].replyTo, '', 'New group member C MUST start a clean topic instead of reusing A or B topic!');
    } finally {
      await gw.close();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('REG-P1-R10-02: Shared option-prefix parser excludes clock times ("2：30 可以面试"), ranges ("2-3点可以面试"), and decimals ("2.5年") in active & consumed menus while keeping real choices intact', async () => {
  // 1. Direct canonical parser assertions
  for (const excluded of [
    '2：30 可以面试',
    '2:30',
    '14:00',
    '2：00方便',
    '2-3点可以面试',
    '2-4点',
    '1—2周',
    '2/3号',
    '2／3号',
    '2~3点',
    '2～3点',
    '2.5年',
    '1.5小时',
    '2 点半可以面试',
    '2 点可以',
    '3 天后',
    '2 个候选人',
    '2 至 3 点可以面试',
    '2 到 3 点可以面试',
    '2 到 3 点',
  ]) {
    assert.equal(
      parseDisambiguationOptionPrefix(excluded, 5),
      null,
      `Ambiguous time/range/decimal/unit "${excluded}" MUST return null!`,
    );
  }
  for (const [input, expectedIdx, expectedTrailing, expectedBare] of [
    ['2', 2, '', true],
    ['选2：10年以上开发经验', 2, '10年以上开发经验', false],
    ['选择 2：10年经验', 2, '10年经验', false],
    ['选项2：可以', 2, '可以', false],
    ['第2项，可以', 2, '可以', false],
    ['第2个', 2, '', true],
    ['2：给A的岗位要求', 2, '给A的岗位要求', false],
    ['2，岗位要求是三年经验', 2, '岗位要求是三年经验', false],
    ['2 改下午', 2, '改下午', false],
    ['2、可以', 2, '可以', false],
    ['2. 选这个', 2, '选这个', false],
    ['2) 好的', 2, '好的', false],
    ['2）好的', 2, '好的', false],
    ['1，2：30可以面试', 1, '2：30可以面试', false],
    ['1 2-3点可以面试', 1, '2-3点可以面试', false],
  ]) {
    const parsed = parseDisambiguationOptionPrefix(input, 5);
    assert.ok(parsed, `Valid choice "${input}" MUST parse!`);
    assert.equal(parsed.index, expectedIdx);
    assert.equal(parsed.trailingText, expectedTrailing);
    assert.equal(parsed.isBare, expectedBare);
  }

  // 2. End-to-end Hub counterexample: active menu (1=B约面, 2=A岗位), buffer "上午不行，要改下午",
  // then send "2：30 可以面试", "2-3点可以面试", "2.5年" -> MUST buffer (NEVER select option 2 or truncate!),
  // then reply "1" -> deliver intact to B约面; follow-up "2：30 可以面试" / "2-3点可以面试" pass to B约面;
  // real "2：给A的岗位要求" / "2，岗位要求是三年经验" after consumption STILL intercepted!
  const fakeApi = createFakeDingTalkApi();
  const sent = [];
  let seq = 0;
  const gw = createGateway({
    dbPath: ':memory:',
    heartbeatMs: 0,
    logger: silent,
    dingtalkHub: {
      dingtalkApi: fakeApi,
      allowedHosts: ['hr-a', 'hr-b'],
      pollIntervalMs: 8,
      retryIntervalMs: 0,
      retryBaseDelayMs: 0,
      isHostOnline: () => true,
      hostSupportsInternalDsh: () => true,
      dispatchInternalDshRequest: async (hostId, req) => {
        if (req.path === '/__dsh_bots/state') {
          return { status: 200, body: JSON.stringify({ bots: [{ id: `bot-${hostId}`, handle: 'zp', status: 'idle' }] }) };
        }
        if (req.path === '/__dsh_bots/send') {
          seq += 1;
          const body = JSON.parse(req.body || '{}');
          sent.push({ hostId, text: body.text });
          return { status: 200, body: JSON.stringify({ ok: true, message: { id: `u-1002-${seq}`, thread: 'panel:s1' } }) };
        }
        return {
          status: 200,
          body: JSON.stringify({
            items: [
              { id: `u-1002-${seq}`, from: 'user', kind: 'user', thread: 'panel:s1', text: 'q' },
              { id: `b-1002-${seq}`, from: `bot-${hostId}`, to: 'user', kind: 'reply', thread: 'panel:s1', text: `ok-${hostId}` },
            ],
            threads: {},
          }),
        };
      },
    },
  });
  gw.store.issue({ hostId: 'hr-a', label: 'HR-A' });
  gw.store.issue({ hostId: 'hr-b', label: 'HR-B' });

  try {
    const store = gw.dingtalkHub.store;
    // Record A first, then B so menu is 1=B约面, 2=A岗位
    store.recordOutboundAsk({ askId: 'ask-1002-a', hostId: 'hr-a', hrLabel: 'HR-A', channelKey: 'dm:staff-1002', targetType: 'dm', targetId: 'staff-1002', jobTitle: 'A岗位', scene: 'jd_clarify', questions: ['QA'] });
    store.recordOutboundAsk({ askId: 'ask-1002-b', hostId: 'hr-b', hrLabel: 'HR-B', channelKey: 'dm:staff-1002', targetType: 'dm', targetId: 'staff-1002', jobTitle: 'B约面', scene: 'interview_schedule', questions: ['QB'] });

    const r0 = await gw.dingtalkHub.processIncomingMessage(
      extractDingTalkCallbackMessage({ msgId: 'r1002-0', conversationType: '1', conversationId: 'c1002', senderStaffId: 'staff-1002', senderNick: '面试官', msgtype: 'text', text: { content: '上午不行，要改下午' } }),
    );
    assert.equal(r0.status, 'disambiguation_prompted');

    // During active menu: time / Chinese range / richText-spaced unit / decimal messages MUST be buffered, NEVER auto-select option 2!
    for (const [idx, msgText] of [
      '2：30 可以面试',
      '2-3点可以面试',
      '2.5年',
      '2 点半可以面试',
      '2 至 3 点可以面试',
      '2 到 3 点可以面试',
    ].entries()) {
      const bufRes = await gw.dingtalkHub.processIncomingMessage(
        extractDingTalkCallbackMessage({ msgId: `r1002-buf-${idx}`, conversationType: '1', conversationId: 'c1002', senderStaffId: 'staff-1002', senderNick: '面试官', msgtype: 'text', text: { content: msgText } }),
      );
      assert.equal(bufRes.status, 'disambiguation_buffered', `"${msgText}" MUST buffer instead of auto-selecting option 2!`);
    }
    assert.equal(sent.length, 0, 'ZERO messages may be sent to hr-a before explicit selection!');

    // Select 1 (B约面) -> ALL buffered texts delivered intact to hr-b!
    const pick1 = await gw.dingtalkHub.processIncomingMessage(
      extractDingTalkCallbackMessage({ msgId: 'r1002-pick-1', conversationType: '1', conversationId: 'c1002', senderStaffId: 'staff-1002', senderNick: '面试官', msgtype: 'text', text: { content: '1' } }),
    );
    assert.equal(pick1.status, 'delivered');
    assert.equal(sent.length, 1);
    assert.equal(sent[0].hostId, 'hr-b');
    assert.ok(sent[0].text.includes('上午不行，要改下午'));
    assert.ok(sent[0].text.includes('2：30 可以面试'));
    assert.ok(sent[0].text.includes('2-3点可以面试'));
    assert.ok(sent[0].text.includes('2.5年'));
    assert.ok(sent[0].text.includes('2 点半可以面试'));
    assert.ok(sent[0].text.includes('2 至 3 点可以面试'));
    assert.ok(sent[0].text.includes('2 到 3 点可以面试'));

    // Immediately after menu consumption: time / range / spaced-unit / decimal follow-ups MUST NOT be intercepted!
    for (const [idx, followText] of [
      '2：30 可以面试',
      '2-3点可以面试',
      '2.5年',
      '2 点半可以面试',
      '2 至 3 点可以面试',
      '2 到 3 点可以面试',
    ].entries()) {
      const followRes = await gw.dingtalkHub.processIncomingMessage(
        extractDingTalkCallbackMessage({ msgId: `r1002-follow-${idx}`, conversationType: '1', conversationId: 'c1002', senderStaffId: 'staff-1002', senderNick: '面试官', msgtype: 'text', text: { content: followText } }),
      );
      assert.equal(followRes.status, 'delivered', `Post-selection follow-up "${followText}" MUST NOT be intercepted!`);
      assert.equal(sent[sent.length - 1].hostId, 'hr-b');
      assert.ok(sent[sent.length - 1].text.includes(followText));
    }
    assert.equal(sent.length, 7);

    // Real numbered choice "2：给A的岗位要求" after consumption MUST STILL be intercepted!
    const blockedColon = await gw.dingtalkHub.processIncomingMessage(
      extractDingTalkCallbackMessage({ msgId: 'r1002-stale-colon', conversationType: '1', conversationId: 'c1002', senderStaffId: 'staff-1002', senderNick: '面试官', msgtype: 'text', text: { content: '2：给A的岗位要求' } }),
    );
    assert.equal(blockedColon.status, 'disambiguation_stale_reconfirm', 'Real choice "2：给A的岗位要求" MUST still be intercepted!');
    assert.equal(sent.length, 7);

    // Confirm option 1 (A岗位) to consume the reconfirm menu, then verify full-width comma "2，岗位要求是三年经验"
    // AND explicit prefix "选2：10年以上开发经验" (MUST NOT be misclassified as clock time 2:10!)
    const confirmA = await gw.dingtalkHub.processIncomingMessage(
      extractDingTalkCallbackMessage({ msgId: 'r1002-confirm-a', conversationType: '1', conversationId: 'c1002', senderStaffId: 'staff-1002', senderNick: '面试官', msgtype: 'text', text: { content: '1' } }),
    );
    assert.equal(confirmA.status, 'delivered');
    assert.equal(sent.length, 8);
    assert.equal(sent[7].hostId, 'hr-a');
    assert.ok(sent[7].text.includes('给A的岗位要求'));

    store.recordOutboundAsk({ askId: 'ask-1002-a2', hostId: 'hr-a', hrLabel: 'HR-A', channelKey: 'dm:staff-1002', targetType: 'dm', targetId: 'staff-1002', jobTitle: 'A岗位二轮', scene: 'jd_clarify', questions: ['QA2'] });
    store.recordOutboundAsk({ askId: 'ask-1002-b2', hostId: 'hr-b', hrLabel: 'HR-B', channelKey: 'dm:staff-1002', targetType: 'dm', targetId: 'staff-1002', jobTitle: 'B约面二轮', scene: 'interview_schedule', questions: ['QB2'] });
    await gw.dingtalkHub.processIncomingMessage(
      extractDingTalkCallbackMessage({ msgId: 'r1002-m2-0', conversationType: '1', conversationId: 'c1002', senderStaffId: 'staff-1002', senderNick: '面试官', msgtype: 'text', text: { content: '二轮回复' } }),
    );
    const pick1b = await gw.dingtalkHub.processIncomingMessage(
      extractDingTalkCallbackMessage({ msgId: 'r1002-m2-1', conversationType: '1', conversationId: 'c1002', senderStaffId: 'staff-1002', senderNick: '面试官', msgtype: 'text', text: { content: '1' } }),
    );
    assert.equal(pick1b.status, 'delivered');
    assert.equal(sent.length, 9);
    const blockedComma = await gw.dingtalkHub.processIncomingMessage(
      extractDingTalkCallbackMessage({ msgId: 'r1002-stale-comma', conversationType: '1', conversationId: 'c1002', senderStaffId: 'staff-1002', senderNick: '面试官', msgtype: 'text', text: { content: '2，岗位要求是三年经验' } }),
    );
    assert.equal(blockedComma.status, 'disambiguation_stale_reconfirm', 'Real choice "2，岗位要求是三年经验" MUST still be intercepted!');
    assert.equal(sent.length, 9);

    // Confirm reconfirm menu via explicit prefix "第1项，确认", then open a fresh 2-option menu and
    // verify "选2：10年以上开发经验" immediately selects option 2 (hr-a) with trailing text "10年以上开发经验"!
    const confirmDi1 = await gw.dingtalkHub.processIncomingMessage(
      extractDingTalkCallbackMessage({ msgId: 'r1002-di1', conversationType: '1', conversationId: 'c1002', senderStaffId: 'staff-1002', senderNick: '面试官', msgtype: 'text', text: { content: '第1项，确认' } }),
    );
    assert.equal(confirmDi1.status, 'delivered');
    assert.equal(sent.length, 10);
    assert.equal(sent[9].hostId, 'hr-a');

    store.recordOutboundAsk({ askId: 'ask-1002-a3', hostId: 'hr-a', hrLabel: 'HR-A', channelKey: 'dm:staff-1002', targetType: 'dm', targetId: 'staff-1002', jobTitle: 'A岗位三轮', scene: 'jd_clarify', questions: ['QA3'] });
    store.recordOutboundAsk({ askId: 'ask-1002-b3', hostId: 'hr-b', hrLabel: 'HR-B', channelKey: 'dm:staff-1002', targetType: 'dm', targetId: 'staff-1002', jobTitle: 'B约面三轮', scene: 'interview_schedule', questions: ['QB3'] });
    await gw.dingtalkHub.processIncomingMessage(
      extractDingTalkCallbackMessage({ msgId: 'r1002-m3-0', conversationType: '1', conversationId: 'c1002', senderStaffId: 'staff-1002', senderNick: '面试官', msgtype: 'text', text: { content: '三轮初始' } }),
    );
    const pickExplicit2 = await gw.dingtalkHub.processIncomingMessage(
      extractDingTalkCallbackMessage({ msgId: 'r1002-m3-xuan2', conversationType: '1', conversationId: 'c1002', senderStaffId: 'staff-1002', senderNick: '面试官', msgtype: 'text', text: { content: '选2：10年以上开发经验' } }),
    );
    assert.equal(pickExplicit2.status, 'delivered', '"选2：10年以上开发经验" MUST immediately select option 2 (NOT treated as clock time 2:10)!');
    assert.equal(sent.length, 11);
    assert.equal(sent[10].hostId, 'hr-a');
    assert.ok(sent[10].text.includes('10年以上开发经验'));
  } finally {
    await gw.close();
  }
});

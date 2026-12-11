import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';
import { createTunnelAgent } from '../src/agent.mjs';
import { createGateway } from '../src/gateway.mjs';
import { isWithinActiveHours, sanitizeIncidentPayload } from '../src/incidents.mjs';

const silent = { info() {}, warn() {}, error() {} };

function startMockWebhook({ failFirstCount = 0, statusOnFail = 502 } = {}) {
  const received = [];
  let calls = 0;
  const server = createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      calls += 1;
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      if (calls <= failFirstCount) {
        res.writeHead(statusOnFail, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'temporary_5xx' }));
        return;
      }
      received.push(body);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
  });
  return {
    received,
    get calls() {
      return calls;
    },
    async listen() {
      await new Promise((r) => server.listen(0, '127.0.0.1', r));
      const { port } = server.address();
      return `http://127.0.0.1:${port}/webhook/incident`;
    },
    async close() {
      await new Promise((r) => server.close(() => r()));
    },
  };
}

test('I01: auth rejection (401/403), >64KB rejection (413), and per-host rate limit (429)', async () => {
  const gw = createGateway({
    dbPath: ':memory:',
    heartbeatMs: 0,
    incidentWebhookUrl: '',
    incidentRateLimitPerMin: 2,
    logger: silent,
  });
  const addr = await gw.listen(0, '127.0.0.1');
  const base = `http://127.0.0.1:${addr.port}`;
  const hostA = gw.store.issue({ hostId: 'hr-alice', label: 'Alice Mac' });
  const hostRevoked = gw.store.issue({ hostId: 'hr-revoked', label: 'Revoked Mac' });
  gw.store.revoke('hr-revoked');

  try {
    // Missing auth -> 401
    const noAuth = await fetch(`${base}/incidents/report`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ source: 'auto', category: 'tool_contract_error' }),
    });
    assert.equal(noAuth.status, 401);

    // Wrong secret -> 401
    const badSecret = await fetch(`${base}/incidents/report`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${hostA.hostId}:wrong_secret_1234567890`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ source: 'auto', category: 'tool_contract_error' }),
    });
    assert.equal(badSecret.status, 401);

    // Revoked host with valid secret -> 403
    const revokedRes = await fetch(`${base}/incidents/report`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${hostRevoked.hostId}:${hostRevoked.secret}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ source: 'auto', category: 'tool_contract_error' }),
    });
    assert.equal(revokedRes.status, 403);
    assert.equal((await revokedRes.json()).reason, 'host_revoked');

    // Payload > 64KB -> 413
    const oversized = await fetch(`${base}/incidents/report`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${hostA.hostId}:${hostA.secret}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ source: 'manual', summary: 'x'.repeat(70 * 1024) }),
    });
    assert.equal(oversized.status, 413);

    // Rate limit (2/min): request 1 (already consumed by oversized? No, oversized came after rate limit check!)
    // So 1 more succeeds, then 3rd gets 429
    const r2 = await fetch(`${base}/incidents/report`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${hostA.hostId}:${hostA.secret}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ source: 'manual', summary: 'ok' }),
    });
    assert.equal(r2.status, 200);
    const r2Body = await r2.json();
    assert.equal(r2Body.ok, true);
    assert.equal(r2Body.webhookDelivered, false);
    assert.equal(r2Body.reason, 'webhook_not_configured');

    const r3 = await fetch(`${base}/incidents/report`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${hostA.hostId}:${hostA.secret}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ source: 'manual', summary: 'over limit' }),
    });
    assert.equal(r3.status, 429);
  } finally {
    await gw.close();
  }
});

test('I02: auto incident dedup (30-min cooldown incrementing occurrences) vs manual 0-cooldown delivery', async () => {
  const webhook = startMockWebhook();
  const webhookUrl = await webhook.listen();
  let currentNow = Date.parse('2026-12-11T02:00:00.000Z'); // 10:00 CST

  const gw = createGateway({
    dbPath: ':memory:',
    heartbeatMs: 0,
    incidentWebhookUrl: webhookUrl,
    incidentAdminToken: 'admin-secret-token-xyz',
    incidentCooldownMs: 30 * 60_000,
    incidentNow: () => currentNow,
    logger: silent,
  });
  const addr = await gw.listen(0, '127.0.0.1');
  const base = `http://127.0.0.1:${addr.port}`;
  const host = gw.store.issue({ hostId: 'hr-li', label: 'HR 李梅 Mac' });
  const auth = `Bearer ${host.hostId}:${host.secret}`;

  try {
    // 1st auto incident -> persisted + forwarded
    const first = await (await fetch(`${base}/incidents/report`, {
      method: 'POST',
      headers: { authorization: auth, 'content-type': 'application/json' },
      body: JSON.stringify({
        source: 'auto',
        severity: 'p0',
        category: 'platform_stop',
        platform: 'boss',
        errorCode: 'BOSS_RISK_BLOCKED',
        summary: 'BOSS 风控暂停',
      }),
    })).json();
    assert.equal(first.ok, true);
    assert.equal(first.deduplicated, false);
    assert.equal(first.webhookDelivered, true);
    assert.equal(first.incidentKey, 'auto:hr-li:platform_stop:boss:BOSS_RISK_BLOCKED');
    assert.equal(webhook.received.length, 1);
    assert.equal(webhook.received[0].incidentKey, 'auto:hr-li:platform_stop:boss:BOSS_RISK_BLOCKED');
    assert.equal(webhook.received[0].hostLabel, 'HR 李梅 Mac');

    // 2nd & 3rd auto incidents within 30 min -> deduplicated, occurrences++
    currentNow += 5 * 60_000;
    const second = await (await fetch(`${base}/incidents/report`, {
      method: 'POST',
      headers: { authorization: auth, 'content-type': 'application/json' },
      body: JSON.stringify({
        source: 'auto',
        severity: 'p0',
        category: 'platform_stop',
        platform: 'boss',
        errorCode: 'BOSS_RISK_BLOCKED',
        summary: 'BOSS 风控暂停',
      }),
    })).json();
    assert.equal(second.deduplicated, true);
    assert.equal(second.incidentId, first.incidentId);
    assert.equal(second.occurrences, 2);
    assert.equal(webhook.received.length, 1);

    // After 31 min -> cooldown expired, fires fresh incident
    currentNow += 26 * 60_000;
    const afterCooldown = await (await fetch(`${base}/incidents/report`, {
      method: 'POST',
      headers: { authorization: auth, 'content-type': 'application/json' },
      body: JSON.stringify({
        source: 'auto',
        severity: 'p0',
        category: 'platform_stop',
        platform: 'boss',
        errorCode: 'BOSS_RISK_BLOCKED',
        summary: 'BOSS 风控暂停',
      }),
    })).json();
    assert.equal(afterCooldown.deduplicated, false);
    assert.notEqual(afterCooldown.incidentId, first.incidentId);
    assert.equal(webhook.received.length, 2);

    // Manual incidents have 0 cooldown and unique keys every time (also verify Basic auth works)
    const basicAuth = `Basic ${Buffer.from(`${host.hostId}:${host.secret}`).toString('base64')}`;
    const m1 = await (await fetch(`${base}/incidents/report`, {
      method: 'POST',
      headers: { authorization: basicAuth, 'content-type': 'application/json' },
      body: JSON.stringify({
        source: 'manual',
        category: 'manual_feedback',
        userNote: '发不出消息了',
        summary: 'HR 一键报障',
      }),
    })).json();
    const m2 = await (await fetch(`${base}/incidents/report`, {
      method: 'POST',
      headers: { authorization: auth, 'content-type': 'application/json' },
      body: JSON.stringify({
        source: 'manual',
        category: 'manual_feedback',
        userNote: '发不出消息了',
        summary: 'HR 一键报障',
      }),
    })).json();
    assert.equal(m1.deduplicated, false);
    assert.equal(m2.deduplicated, false);
    assert.match(m1.incidentKey, /^manual:hr-li:/);
    assert.notEqual(m1.incidentKey, m2.incidentKey);
    assert.equal(webhook.received.length, 4);

    // Admin GET /incidents/recent auth checks
    const unauthRecent = await fetch(`${base}/incidents/recent`);
    assert.equal(unauthRecent.status, 401);
    const okRecent = await fetch(`${base}/incidents/recent?limit=10`, {
      headers: { authorization: 'Bearer admin-secret-token-xyz' },
    });
    assert.equal(okRecent.status, 200);
    const recentJson = await okRecent.json();
    assert.equal(recentJson.ok, true);
    assert.equal(recentJson.incidents.length, 4);
    const dedupRow = recentJson.incidents.find((i) => i.incidentId === first.incidentId);
    assert.equal(dedupRow.occurrences, 2);
  } finally {
    await gw.close();
    await webhook.close();
  }
});

test('I03: server-side PII & secret sanitizer strips sensitive keys and redacts inline patterns', async () => {
  const webhook = startMockWebhook();
  const webhookUrl = await webhook.listen();
  const gw = createGateway({
    dbPath: ':memory:',
    heartbeatMs: 0,
    incidentWebhookUrl: webhookUrl,
    logger: silent,
  });
  const addr = await gw.listen(0, '127.0.0.1');
  const base = `http://127.0.0.1:${addr.port}`;
  const host = gw.store.issue({ hostId: 'hr-sec', label: 'Sec Test Mac' });

  const fakeJwt = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c';

  try {
    const res = await fetch(`${base}/incidents/report`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${host.hostId}:${host.secret}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        source: 'manual',
        category: 'manual_feedback',
        summary: `联系 13812345678 或 hr@ciqtek.com，Bearer superSecretTok999，JWT ${fakeJwt}，wt2=abc123def456`,
        userNote: `很长的文本 ${'A'.repeat(700)}`,
        cookie: 'should_be_stripped',
        token: 'should_be_stripped',
        resumeText: '候选人张三的完整简历正文',
        messages: [{ text: '聊天原文' }],
        diagnostics: {
          appVersion: '0.1.0',
          password: 'secret',
          bst: 'boss_secret_token',
          stoken: 'zp_stoken_val',
          phone: '13987654321',
          email: 'candidate@example.com',
          authorization: 'Bearer leak',
          credential: 'leak',
          nested: {
            mobile: '18600001111',
            resume_text: 'another resume',
            safeField: 'safe_ok',
          },
        },
      }),
    });
    assert.equal(res.status, 200);
    assert.equal(webhook.received.length, 1);
    const delivered = webhook.received[0];
    const serialized = JSON.stringify(delivered);

    assert.ok(!serialized.includes('13812345678'), 'phone must be redacted');
    assert.ok(!serialized.includes('13987654321'), 'phone key must be stripped');
    assert.ok(!serialized.includes('18600001111'), 'nested mobile key must be stripped');
    assert.ok(!serialized.includes('hr@ciqtek.com'), 'email must be redacted');
    assert.ok(!serialized.includes('candidate@example.com'), 'email key must be stripped');
    assert.ok(!serialized.includes('superSecretTok999'), 'Bearer token must be redacted');
    assert.ok(!serialized.includes('SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c'), 'JWT must be redacted');
    assert.ok(!serialized.includes('abc123def456'), 'inline wt2 cookie must be redacted');
    assert.ok(!serialized.includes('should_be_stripped'), 'sensitive keys must be stripped');
    assert.ok(!serialized.includes('候选人张三'), 'resumeText must be stripped');
    assert.ok(!serialized.includes('聊天原文'), 'messages must be stripped');
    assert.ok(!serialized.includes('boss_secret_token'), 'bst must be stripped');
    assert.ok(!serialized.includes('zp_stoken_val'), 'stoken must be stripped');
    assert.ok(delivered.userNote.length <= 500, 'overlong string must be capped at <=500 chars');
    assert.equal(delivered.diagnostics.nested.safeField, 'safe_ok');

    // Direct unit check on sanitizeIncidentPayload
    const clean = sanitizeIncidentPayload({ wt2: '1', okField: 'v' });
    assert.deepEqual(clean, { okField: 'v' });

    // GET /incidents/recent returns 404 when adminToken is unconfigured
    const unconfiguredAdmin = await fetch(`${base}/incidents/recent`);
    assert.equal(unconfiguredAdmin.status, 404);
  } finally {
    await gw.close();
    await webhook.close();
  }
});

test('I04: webhook 5xx single retry succeeds and never logs webhookUrl', async () => {
  const webhook = startMockWebhook({ failFirstCount: 1, statusOnFail: 503 });
  const webhookUrl = await webhook.listen();
  const logs = [];
  const captureLogger = {
    info: (m) => logs.push(String(m)),
    warn: (m) => logs.push(String(m)),
    error: (m) => logs.push(String(m)),
  };

  const gw = createGateway({
    dbPath: ':memory:',
    heartbeatMs: 0,
    incidentWebhookUrl: webhookUrl,
    incidentWebhookRetryDelayMs: 20,
    logger: captureLogger,
  });
  const addr = await gw.listen(0, '127.0.0.1');
  const base = `http://127.0.0.1:${addr.port}`;
  const host = gw.store.issue({ hostId: 'hr-retry', label: 'Retry Mac' });

  try {
    const res = await (await fetch(`${base}/incidents/report`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${host.hostId}:${host.secret}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        source: 'auto',
        category: 'tool_contract_error',
        errorCode: 'ENOTFOUND',
        summary: '模型通道断链',
      }),
    })).json();
    assert.equal(res.ok, true);
    assert.equal(res.webhookDelivered, true);
    assert.equal(webhook.calls, 2);
    assert.equal(webhook.received.length, 1);
    for (const line of logs) {
      assert.ok(!line.includes(webhookUrl), 'webhookUrl must never be logged');
    }
  } finally {
    await gw.close();
    await webhook.close();
  }
});

test('I05: host offline watchdog cancels on reconnect, fires during work hours, suppresses at night', async () => {
  // Active hours unit assertions (Asia/Shanghai = UTC+8)
  assert.equal(isWithinActiveHours(Date.parse('2026-12-11T01:00:00Z'), '08:30-21:30'), true);  // 09:00 CST
  assert.equal(isWithinActiveHours(Date.parse('2026-12-11T15:30:00Z'), '08:30-21:30'), false); // 23:30 CST
  assert.equal(isWithinActiveHours(Date.parse('2026-12-11T00:00:00Z'), '08:30-21:30'), false); // 08:00 CST

  const webhook = startMockWebhook();
  const webhookUrl = await webhook.listen();
  let mockNow = Date.parse('2026-12-11T02:00:00Z'); // 10:00 CST (inside active hours)

  const gw = createGateway({
    dbPath: ':memory:',
    heartbeatMs: 0,
    incidentWebhookUrl: webhookUrl,
    hostOfflineGraceMs: 120,
    incidentActiveHours: '08:30-21:30',
    incidentCooldownMs: 30 * 60_000,
    incidentNow: () => mockNow,
    logger: silent,
  });
  const addr = await gw.listen(0, '127.0.0.1');
  const gwWs = `ws://127.0.0.1:${addr.port}/agent/connect`;
  const hostWork = gw.store.issue({ hostId: 'hr-work', label: 'Work Mac' });
  const hostNight = gw.store.issue({ hostId: 'hr-night', label: 'Night Mac' });
  const hostFlap = gw.store.issue({ hostId: 'hr-flap', label: 'Flap Mac' });

  const agentWork = createTunnelAgent({
    gatewayWsUrl: gwWs,
    hostId: hostWork.hostId,
    hostSecret: hostWork.secret,
    upstreamOrigin: 'http://127.0.0.1:19999',
    reconnectBaseMs: 5000,
    logger: silent,
  });
  const agentNight = createTunnelAgent({
    gatewayWsUrl: gwWs,
    hostId: hostNight.hostId,
    hostSecret: hostNight.secret,
    upstreamOrigin: 'http://127.0.0.1:19999',
    reconnectBaseMs: 5000,
    logger: silent,
  });
  const agentFlap = createTunnelAgent({
    gatewayWsUrl: gwWs,
    hostId: hostFlap.hostId,
    hostSecret: hostFlap.secret,
    upstreamOrigin: 'http://127.0.0.1:19999',
    reconnectBaseMs: 25,
    logger: silent,
  });

  try {
    agentWork.start();
    agentNight.start();
    agentFlap.start();
    await Promise.all([agentWork.waitConnected(), agentNight.waitConnected(), agentFlap.waitConnected()]);

    // Case 1: Reconnect within grace cancels alert
    await agentFlap.stop();
    await new Promise((r) => setTimeout(r, 35));
    agentFlap.start();
    await agentFlap.waitConnected();
    await new Promise((r) => setTimeout(r, 180));
    assert.equal(webhook.received.length, 0, 'reconnecting within grace must cancel offline alert');

    // Case 2: Disconnect during work hours past grace -> fires gateway_offline
    await agentWork.stop();
    await new Promise((r) => setTimeout(r, 220));
    assert.equal(webhook.received.length, 1);
    assert.equal(webhook.received[0].source, 'gateway_offline');
    assert.equal(webhook.received[0].category, 'host_offline');
    assert.equal(webhook.received[0].hostId, 'hr-work');
    assert.equal(webhook.received[0].errorCode, 'HOST_OFFLINE');

    // Case 3: Disconnect during quiet night hours (00:00 CST) -> suppressed
    mockNow = Date.parse('2026-12-11T16:00:00Z');
    await agentNight.stop();
    await new Promise((r) => setTimeout(r, 220));
    assert.equal(webhook.received.length, 1, 'night-time offline must be suppressed');
  } finally {
    await agentWork.stop();
    await agentNight.stop();
    await agentFlap.stop();
    await gw.close();
    await webhook.close();
  }
});

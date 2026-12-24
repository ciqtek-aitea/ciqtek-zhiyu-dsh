#!/usr/bin/env node
import { dirname, join } from 'node:path';
import { createGateway } from './gateway.mjs';

const host = process.env.GATEWAY_HOST || '127.0.0.1';
const port = Number(process.env.GATEWAY_PORT || 18788);
const dbPath = process.env.GATEWAY_DB_PATH || './data/hosts.sqlite';
const maxBodyBytes = Number(process.env.GATEWAY_MAX_BODY_BYTES || 25 * 1024 * 1024);
const rateLimitPerMin = Number(process.env.GATEWAY_RATE_LIMIT_PER_MIN || 300);
const maxStreamsPerHost = Number(process.env.GATEWAY_MAX_STREAMS_PER_HOST || 32);
const appReleasesDir = process.env.APP_RELEASES_DIR || (dbPath !== ':memory:' ? join(dirname(dbPath), 'releases') : '');
const appUpdateTicketSecret = process.env.APP_UPDATE_TICKET_SECRET || '';
const appUpdatePublicBaseUrl = process.env.APP_UPDATE_PUBLIC_BASE_URL || '';
const zhiyuMobileSsoSecret = process.env.ZHIYU_MOBILE_SSO_SECRET || '';
const zhiyuMobileSsoUrl = process.env.ZHIYU_MOBILE_SSO_URL || '';
const incidentWebhookUrl = process.env.ORCA_INCIDENT_WEBHOOK_URL || '';
const incidentAdminToken = process.env.INCIDENT_ADMIN_TOKEN || '';
const hostOfflineGraceMs = process.env.INCIDENT_HOST_OFFLINE_GRACE_MS !== undefined
  ? Number(process.env.INCIDENT_HOST_OFFLINE_GRACE_MS)
  : undefined;
const incidentActiveHours = process.env.INCIDENT_ACTIVE_HOURS || undefined;

const oneid = process.env.ONEID_CLIENT_SECRET
  ? {
      issuer: process.env.ONEID_ISSUER || 'https://oneid.ciqtek.com',
      appCode: process.env.ONEID_APP_CODE || 'ciqtek-zhiyu-dsh',
      clientId: process.env.ONEID_CLIENT_ID || 'ciqtek-zhiyu-dsh-mobile',
      clientSecret: process.env.ONEID_CLIENT_SECRET,
      redirectUri: process.env.ONEID_REDIRECT_URI || 'https://zhiyu.ciqtek.com/dshbots-gw/auth/oneid/callback',
      sessionSecret: process.env.ONEID_SESSION_SECRET || process.env.ONEID_CLIENT_SECRET,
    }
  : null;

const dingtalkHub =
  process.env.DINGTALK_CLIENT_ID && process.env.DINGTALK_CLIENT_SECRET
    ? {
        clientId: process.env.DINGTALK_CLIENT_ID,
        clientSecret: process.env.DINGTALK_CLIENT_SECRET,
        robotCode: process.env.DINGTALK_ROBOT_CODE || process.env.DINGTALK_CLIENT_ID,
        dbPath:
          process.env.DINGTALK_HUB_DB_PATH ||
          (dbPath !== ':memory:' ? join(dirname(dbPath), 'dingtalk-bridge.sqlite') : ':memory:'),
        allowedHosts: process.env.DINGTALK_HUB_ALLOWED_HOSTS || '',
        defaultHostId: process.env.DINGTALK_HUB_DEFAULT_HOST_ID || '',
        legacyHostId: process.env.DINGTALK_HUB_LEGACY_HOST_ID || '',
        allowedStaffIds: process.env.DINGTALK_ALLOWED_STAFF_IDS || '',
        allowedConversationIds: process.env.DINGTALK_ALLOWED_CONVERSATION_IDS || '',
        aiCardTemplateId: process.env.DINGTALK_AI_CARD_TEMPLATE_ID || '',
        aiCardKey: process.env.DINGTALK_AI_CARD_KEY || 'msgContent',
        zpHandle: process.env.DSH_ZP_HANDLE || 'zp',
        oneidDirectoryConfig:
          process.env.ONEID_DIRECTORY_CLIENT_ID && process.env.ONEID_DIRECTORY_CLIENT_SECRET
            ? {
                issuer: process.env.ONEID_ISSUER || 'https://oneid.ciqtek.com',
                clientId: process.env.ONEID_DIRECTORY_CLIENT_ID,
                clientSecret: process.env.ONEID_DIRECTORY_CLIENT_SECRET,
              }
            : null,
      }
    : null;

const gw = createGateway({
  dbPath,
  oneid,
  dingtalkHub,
  zhiyuMobileSsoSecret: zhiyuMobileSsoSecret || null,
  zhiyuMobileSsoUrl: zhiyuMobileSsoUrl || null,
  appReleasesDir,
  appUpdateTicketSecret: appUpdateTicketSecret || null,
  appUpdatePublicBaseUrl: appUpdatePublicBaseUrl || null,
  incidentWebhookUrl,
  incidentAdminToken,
  ...(hostOfflineGraceMs !== undefined ? { hostOfflineGraceMs } : {}),
  ...(incidentActiveHours !== undefined ? { incidentActiveHours } : {}),
  maxBodyBytes,
  rateLimitPerMin,
  maxStreamsPerHost,
});
await gw.listen(port, host);
console.log(
  `[gateway] listening on http://${host}:${port} (db=${dbPath}, oneid=${Boolean(oneid)}, dingtalkHub=${Boolean(dingtalkHub)}, releasesDir=${appReleasesDir || 'none'}, incidentsWebhook=${Boolean(incidentWebhookUrl)})`,
);
if (gw.dingtalkHub) {
  void gw.dingtalkHub.startStream().catch((err) => {
    console.error(`[dingtalk-hub] initial Stream connection error: ${err?.message || err}`);
    gw.dingtalkHub.scheduleReconnect();
  });
}

const shutdown = async () => {
  console.log('[gateway] shutting down...');
  await gw.close();
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

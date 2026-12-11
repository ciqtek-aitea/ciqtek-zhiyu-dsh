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

const gw = createGateway({
  dbPath,
  oneid,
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
console.log(`[gateway] listening on http://${host}:${port} (db=${dbPath}, oneid=${Boolean(oneid)}, releasesDir=${appReleasesDir || 'none'}, incidentsWebhook=${Boolean(incidentWebhookUrl)})`);

const shutdown = async () => {
  console.log('[gateway] shutting down...');
  await gw.close();
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

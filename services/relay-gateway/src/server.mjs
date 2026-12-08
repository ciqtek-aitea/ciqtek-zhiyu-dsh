#!/usr/bin/env node
import { createGateway } from './gateway.mjs';

const host = process.env.GATEWAY_HOST || '127.0.0.1';
const port = Number(process.env.GATEWAY_PORT || 18788);
const dbPath = process.env.GATEWAY_DB_PATH || './data/hosts.sqlite';
const maxBodyBytes = Number(process.env.GATEWAY_MAX_BODY_BYTES || 25 * 1024 * 1024);
const rateLimitPerMin = Number(process.env.GATEWAY_RATE_LIMIT_PER_MIN || 300);
const maxStreamsPerHost = Number(process.env.GATEWAY_MAX_STREAMS_PER_HOST || 32);

const gw = createGateway({ dbPath, maxBodyBytes, rateLimitPerMin, maxStreamsPerHost });
await gw.listen(port, host);
console.log(`[gateway] listening on http://${host}:${port} (db=${dbPath})`);

const shutdown = async () => {
  console.log('[gateway] shutting down...');
  await gw.close();
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

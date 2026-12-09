import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { DingTalkHmBridge } from './bridge.mjs'
import { DingTalkOpenApiClient, redactDingTalkSecrets } from './dingtalk-api.mjs'
import { DshBotsBridgeClient } from './dsh-bots-client.mjs'
import { DingTalkBridgeStore } from './store.mjs'

function loadDotEnvIfPresent(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return {}
  const raw = fs.readFileSync(filePath, 'utf8')
  const out = {}
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const cleaned = trimmed.startsWith('export ') ? trimmed.slice(7).trim() : trimmed
    const eq = cleaned.indexOf('=')
    if (eq <= 0) continue
    const key = cleaned.slice(0, eq).trim()
    let val = cleaned.slice(eq + 1).trim()
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1)
    }
    if (key) out[key] = val
  }
  return out
}

const defaultEnvPath = path.join(
  os.homedir(),
  '.local',
  'share',
  'zhiyu-workbench',
  '.workbench',
  'dingtalk-bridge.env'
)
const envFile = process.env.DINGTALK_BRIDGE_ENV_FILE || defaultEnvPath
const fileEnv = loadDotEnvIfPresent(envFile)
const env = { ...fileEnv, ...process.env }

const clientId = (env.DINGTALK_CLIENT_ID || '').trim()
const clientSecret = (env.DINGTALK_CLIENT_SECRET || '').trim()
const robotCode = (env.DINGTALK_ROBOT_CODE || clientId).trim()
const dshBotsBaseUrl = (env.DSH_BOTS_BASE_URL || '').trim()
const dshBotsToken = (env.DSH_BOTS_TOKEN || '').trim()
const zpHandle = (env.DSH_ZP_HANDLE || 'zp').trim()
const dbPath =
  (env.DINGTALK_BRIDGE_DB || '').trim() ||
  path.join(os.homedir(), '.local', 'share', 'zhiyu-workbench', '.workbench', 'dingtalk-bridge.sqlite')
const healthHost = (env.DINGTALK_BRIDGE_HEALTH_HOST || '127.0.0.1').trim()
const healthPort = Number(env.DINGTALK_BRIDGE_HEALTH_PORT || 18791)

const allowedStaffIds = (env.DINGTALK_ALLOWED_STAFF_IDS || '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean)
const allowedConversationIds = (env.DINGTALK_ALLOWED_CONVERSATION_IDS || '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean)

const store = new DingTalkBridgeStore({ dbPath })
const dingtalkApi = new DingTalkOpenApiClient({ clientId, clientSecret, robotCode })
const dshBotsClient = new DshBotsBridgeClient({
  baseUrl: dshBotsBaseUrl,
  token: dshBotsToken,
  targetHandle: zpHandle
})
const aiCardTemplateId = (env.DINGTALK_AI_CARD_TEMPLATE_ID || '').trim()
const aiCardKey = (env.DINGTALK_AI_CARD_KEY || 'msgContent').trim()

const bridge = new DingTalkHmBridge({
  dingtalkApi,
  dshBotsClient,
  store,
  aiCardTemplateId,
  aiCardKey,
  allowedStaffIds,
  allowedConversationIds
})

const healthServer = http.createServer((req, res) => {
  if (req.url === '/healthz') {
    const body = JSON.stringify({
      ...bridge.getHealth(),
      sessionsCount: store.listSessions(200).length
    })
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(body)
    return
  }
  res.writeHead(404, { 'content-type': 'application/json' })
  res.end(JSON.stringify({ ok: false, error: 'not_found' }))
})

healthServer.listen(healthPort, healthHost, () => {
  console.log(`[dingtalk-bridge] Health endpoint listening on http://${healthHost}:${healthPort}/healthz`)
})

bridge.start().catch((err) => {
  console.error(
    `[dingtalk-bridge] Startup error: ${redactDingTalkSecrets(err?.message || String(err), dingtalkApi.getSecretsForRedaction())}`
  )
  bridge.scheduleReconnect()
})

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    bridge.stop()
    healthServer.close()
    store.close()
    process.exit(0)
  })
}

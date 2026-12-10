import { execFileSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import fsSync from 'node:fs'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type {
  MobileRelayDeviceView,
  MobileRelayPairResponse,
  MobileRelayStatusView
} from '../../shared/types.js'
import type { ConfigStore } from './config-store.js'
import { qrSvg } from './qr-svg.js'

const PAIR_TTL_MS = 5 * 60_000
const DEFAULT_PROBE_TIMEOUT_MS = 3_500

export class MobileRelayError extends Error {
  readonly code: string
  readonly status: number

  constructor(code: string, message: string, status = 400) {
    super(message)
    this.name = 'MobileRelayError'
    this.code = code
    this.status = status
  }
}

export interface MobileRelayServiceOptions {
  configStore: ConfigStore
  workbenchDir?: string
  fetchImpl?: typeof globalThis.fetch
  computerNameResolver?: () => string
  now?: () => number
  probeTimeoutMs?: number
}

interface RelayEnvConfig {
  publicBaseUrl: string
  gatewayWsUrl: string
  hostId: string
  hasSecret: boolean
}

interface StoredDeviceRecord {
  id?: string
  name?: string
  hash?: string
  createdAt?: number
  lastSeenAt?: number
}

interface StoredPairRecord {
  codeHash?: string
  expiresAt?: number
  createdAt?: number
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

function defaultComputerName(): string {
  if (process.platform === 'darwin') {
    try {
      const name = execFileSync('scutil', ['--get', 'ComputerName'], {
        encoding: 'utf8',
        timeout: 2_000,
        stdio: ['ignore', 'pipe', 'ignore']
      }).trim()
      if (name) return name
    } catch {
      // Fallback to os.hostname()
    }
  }
  return os.hostname()
}

export function normalizeRelayPublicBaseUrl(rawUrl: string, hostId: string): string {
  let base = rawUrl.trim().replace(/\/+$/, '')
  const cleanHostId = hostId.trim()
  if (!base || !cleanHostId) return base
  const escapedHostId = cleanHostId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const suffixRe = new RegExp(`(?:/h/${escapedHostId})+$`, 'i')
  base = base.replace(suffixRe, '').replace(/\/+$/, '')
  return base
}

function parseSimpleEnvFile(raw: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    const normalized = line.startsWith('export ') ? line.slice(7).trim() : line
    const eq = normalized.indexOf('=')
    if (eq <= 0) continue
    const key = normalized.slice(0, eq).trim()
    let val = normalized.slice(eq + 1).trim()
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1)
    }
    out[key] = val
  }
  return out
}

async function writePrivateJsonAtomic(filePath: string, payload: unknown): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 })
  const tmpPath = `${filePath}.tmp-${process.pid}-${Date.now()}`
  const body = `${JSON.stringify(payload, null, 2)}\n`
  await fs.writeFile(tmpPath, body, { encoding: 'utf8', mode: 0o600 })
  await fs.chmod(tmpPath, 0o600).catch(() => undefined)
  await fs.rename(tmpPath, filePath)
}

export class MobileRelayService {
  private readonly configStore: ConfigStore
  private readonly explicitWorkbenchDir?: string
  private readonly fetchImpl: typeof globalThis.fetch
  private readonly computerNameResolver: () => string
  private readonly now: () => number
  private readonly probeTimeoutMs: number

  constructor(options: MobileRelayServiceOptions) {
    this.configStore = options.configStore
    this.explicitWorkbenchDir = options.workbenchDir
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch
    this.computerNameResolver = options.computerNameResolver ?? defaultComputerName
    this.now = options.now ?? Date.now
    this.probeTimeoutMs = options.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS
  }

  private getWorkbenchDir(): string {
    return this.explicitWorkbenchDir ?? this.configStore.getWorkbenchDir()
  }

  private getEnvPath(): string {
    return path.join(this.getWorkbenchDir(), 'dshbots-relay.env')
  }

  private getDevicesPath(): string {
    return path.join(this.getWorkbenchDir(), 'dshbots-mobile-devices.json')
  }

  private getPairPath(): string {
    return path.join(this.getWorkbenchDir(), 'dshbots-mobile-pair.json')
  }

  private readRelayEnv(): RelayEnvConfig | null {
    const envPath = this.getEnvPath()
    if (!fsSync.existsSync(envPath)) return null
    try {
      const parsed = parseSimpleEnvFile(fsSync.readFileSync(envPath, 'utf8'))
      const hostId = (parsed.TUNNEL_HOST_ID ?? '').trim().toLowerCase()
      const publicBaseUrl = normalizeRelayPublicBaseUrl(parsed.TUNNEL_PUBLIC_BASE_URL ?? '', hostId)
      const gatewayWsUrl = (parsed.TUNNEL_GATEWAY_WS_URL ?? '').trim()
      const hasSecret = Boolean((parsed.TUNNEL_HOST_SECRET ?? '').trim())
      if (!hostId || !publicBaseUrl || !hasSecret) return null
      return { hostId, publicBaseUrl, gatewayWsUrl, hasSecret }
    } catch {
      return null
    }
  }

  private readDevicesRaw(): StoredDeviceRecord[] {
    const devicesPath = this.getDevicesPath()
    if (!fsSync.existsSync(devicesPath)) return []
    try {
      const parsed = JSON.parse(fsSync.readFileSync(devicesPath, 'utf8')) as {
        devices?: StoredDeviceRecord[]
      }
      return Array.isArray(parsed?.devices) ? parsed.devices : []
    } catch {
      return []
    }
  }

  private sanitizeDevices(records: readonly StoredDeviceRecord[]): MobileRelayDeviceView[] {
    return records
      .filter((d): d is StoredDeviceRecord & { id: string } => typeof d?.id === 'string' && d.id.length > 0)
      .map((d) => ({
        id: d.id,
        name: typeof d.name === 'string' && d.name.trim() ? d.name.trim() : '已配对手机',
        createdAt: typeof d.createdAt === 'number' ? d.createdAt : 0,
        lastSeenAt: typeof d.lastSeenAt === 'number' ? d.lastSeenAt : null
      }))
  }

  private readActivePairing(): { expiresAt: number } | null {
    const pairPath = this.getPairPath()
    if (!fsSync.existsSync(pairPath)) return null
    try {
      const parsed = JSON.parse(fsSync.readFileSync(pairPath, 'utf8')) as StoredPairRecord
      if (
        typeof parsed?.codeHash === 'string' &&
        parsed.codeHash.length > 0 &&
        typeof parsed.expiresAt === 'number' &&
        parsed.expiresAt > this.now()
      ) {
        return { expiresAt: parsed.expiresAt }
      }
      return null
    } catch {
      return null
    }
  }

  private async probeHostOnline(gatewayEndpoint: string): Promise<{ online: boolean; message: string }> {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), this.probeTimeoutMs)
    try {
      // Unauthenticated probe against the host's own gateway route:
      // 401/200 means the reverse WSS tunnel for THIS exact hostId is live end-to-end;
      // 503 means the gateway is reachable but this host's relay-agent is offline.
      const res = await this.fetchImpl(`${gatewayEndpoint}/__dsh_bots/mobile/hello`, {
        method: 'GET',
        signal: controller.signal
      })
      if (res.status === 401 || res.status === 200) {
        return {
          online: true,
          message: '公网中继在线，手机 4G/5G 可免 Tailscale 扫码直连'
        }
      }
      if (res.status === 503) {
        return {
          online: false,
          message: '公网网关可达，但本机中继代理当前离线（请确认 com.ciqtek.dshbots-relay-agent 已启动）'
        }
      }
      return {
        online: false,
        message: `公网中继探测返回异常状态（HTTP ${res.status}）`
      }
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err)
      return {
        online: false,
        message: `无法连接公网中继网关（${reason}）`
      }
    } finally {
      clearTimeout(timer)
    }
  }

  async getStatus(verify = true): Promise<MobileRelayStatusView> {
    const env = this.readRelayEnv()
    const devices = this.sanitizeDevices(this.readDevicesRaw())
    const activePairing = this.readActivePairing()
    const computerName = this.computerNameResolver()
    const checkedAt = new Date(this.now()).toISOString()

    if (!env) {
      return {
        configured: false,
        online: false,
        mode: 'unconfigured',
        hostId: null,
        publicBaseUrl: null,
        gatewayEndpoint: null,
        computerName,
        devices,
        activePairing,
        checkedAt,
        message: '本机尚未接入知遇多 HR 公网中继（可在下方使用 Tailscale / SSH，或由管理员下发中继节点配置）'
      }
    }

    const gatewayEndpoint = `${env.publicBaseUrl}/h/${env.hostId}`
    let online = false
    let message = '已配置知遇多 HR 公网中继节点'
    if (verify) {
      const probe = await this.probeHostOnline(gatewayEndpoint)
      online = probe.online
      message = probe.message
    }

    return {
      configured: true,
      online,
      mode: 'relay-gateway',
      hostId: env.hostId,
      publicBaseUrl: env.publicBaseUrl,
      gatewayEndpoint,
      computerName,
      devices,
      activePairing,
      checkedAt,
      message
    }
  }

  async issuePairCode(): Promise<MobileRelayPairResponse> {
    const env = this.readRelayEnv()
    if (!env) {
      throw new MobileRelayError(
        'MOBILE_RELAY_NOT_CONFIGURED',
        '当前电脑尚未接入知遇公网中继，无法生成免 Tailscale 配对二维码。',
        409
      )
    }
    const nowMs = this.now()
    const code = randomBytes(16).toString('base64url')
    const expiresAt = nowMs + PAIR_TTL_MS
    await writePrivateJsonAtomic(this.getPairPath(), {
      codeHash: sha256Hex(code),
      expiresAt,
      createdAt: nowMs
    })

    const gatewayEndpoint = `${env.publicBaseUrl}/h/${env.hostId}`
    const computerName = this.computerNameResolver()
    const pairUrl = `dshbots://pair?u=${encodeURIComponent(gatewayEndpoint)}&c=${encodeURIComponent(code)}&n=${encodeURIComponent(computerName)}`
    const svg = qrSvg(pairUrl)

    return {
      ok: true,
      pairUrl,
      svg,
      expiresAt,
      hostId: env.hostId,
      computerName,
      gatewayEndpoint
    }
  }

  async revokeDevice(deviceId: string): Promise<MobileRelayStatusView> {
    const cleanId = deviceId.trim()
    if (!cleanId) {
      throw new MobileRelayError('INVALID_DEVICE_ID', '设备 ID 不能为空。', 400)
    }
    const existing = this.readDevicesRaw()
    const next = existing.filter((d) => d?.id !== cleanId)
    if (next.length === existing.length) {
      throw new MobileRelayError('DEVICE_NOT_FOUND', `未找到已配对手机设备：${cleanId}`, 404)
    }
    await writePrivateJsonAtomic(this.getDevicesPath(), {
      version: 1,
      devices: next
    })
    return this.getStatus(false)
  }
}

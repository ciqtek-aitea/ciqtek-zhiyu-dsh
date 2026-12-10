import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { MobileRelaySettingsCard } from '../src/client/components/MobileRelaySettingsCard.js'
import { BOTS_MOBILE_RELAY_SETTING_ATTR } from '../src/client/lib/bots-panel-bridge.js'
import { createRecruitingHttpRouter } from '../src/host/http-api.js'
import { ChannelSessionCoordinator } from '../src/host/services/channel-coordinator.js'
import { ConfigStore } from '../src/host/services/config-store.js'
import {
  MobileRelayError,
  MobileRelayService,
  normalizeRelayPublicBaseUrl
} from '../src/host/services/mobile-relay-service.js'
import { qrMatrix, qrSvg } from '../src/host/services/qr-svg.js'
import { SecretStore } from '../src/host/services/secret-store.js'
import { ZhiyuClient } from '../src/host/services/zhiyu-client.js'

const tmpDirs: string[] = []

async function makeTempWorkbench(): Promise<{ hrWorkspace: string; workbenchDir: string }> {
  const hrWorkspace = await fs.mkdtemp(path.join(os.tmpdir(), 'zhiyu-mobile-relay-test-'))
  tmpDirs.push(hrWorkspace)
  const workbenchDir = path.join(hrWorkspace, '.workbench')
  await fs.mkdir(workbenchDir, { recursive: true, mode: 0o700 })
  return { hrWorkspace, workbenchDir }
}

afterEach(async () => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
})

describe('MobileRelayService & QR SVG & Bots Settings Phone UI', () => {
  it('M01: qrMatrix and qrSvg produce valid crisp ISO 18004 SVGs for realistic dshbots://pair URLs', () => {
    const url =
      'dshbots://pair?u=https%3A%2F%2Fzhiyu.ciqtek.com%2Fdshbots-gw%2Fh%2Fhr-chuangan-neo&c=AbCdEf0123456789-_xyzQ&n=chuangan%E7%9A%84MacBook%20Neo'
    const matrix = qrMatrix(url)
    expect(matrix.length).toBeGreaterThanOrEqual(37)
    expect(matrix.length).toBe(matrix[0]!.length)
    // Top-left 7x7 finder outer ring must be dark
    expect(matrix[0]![0]).toBe(true)
    expect(matrix[0]![6]).toBe(true)
    expect(matrix[6]![0]).toBe(true)
    expect(matrix[3]![3]).toBe(true)

    const svg = qrSvg(url)
    expect(svg.startsWith('<svg xmlns="http://www.w3.org/2000/svg"')).toBe(true)
    expect(svg).toContain(`viewBox="0 0 ${matrix.length + 8} ${matrix.length + 8}"`)
    expect(svg).toContain('<path d="M')
    expect(svg.endsWith('</svg>')).toBe(true)
  })

  it('M02: reports unconfigured gracefully when dshbots-relay.env is absent and blocks issuePairCode', async () => {
    const { hrWorkspace, workbenchDir } = await makeTempWorkbench()
    const configStore = new ConfigStore({ hrWorkspace })
    const svc = new MobileRelayService({
      configStore,
      workbenchDir,
      computerNameResolver: () => 'Test-Mac'
    })

    const st = await svc.getStatus(true)
    expect(st.configured).toBe(false)
    expect(st.online).toBe(false)
    expect(st.mode).toBe('unconfigured')
    expect(st.devices).toEqual([])
    expect(st.computerName).toBe('Test-Mac')

    await expect(svc.issuePairCode()).rejects.toBeInstanceOf(MobileRelayError)
  })

  it('M03: preserves existing paired devices, probes host-scoped online status, issues 5-min pair code with 0600 hash, and redacts secrets/hashes', async () => {
    const { hrWorkspace, workbenchDir } = await makeTempWorkbench()
    await fs.writeFile(
      path.join(workbenchDir, 'dshbots-relay.env'),
      [
        'TUNNEL_GATEWAY_WS_URL=wss://example.test/dshbots-gw/agent/connect',
        'TUNNEL_PUBLIC_BASE_URL=https://example.test/dshbots-gw',
        'TUNNEL_HOST_ID=hr-demo-neo',
        'TUNNEL_HOST_SECRET=super-secret-do-not-leak-12345'
      ].join('\n') + '\n',
      { mode: 0o600 }
    )
    await fs.writeFile(
      path.join(workbenchDir, 'dshbots-mobile-devices.json'),
      JSON.stringify({
        version: 1,
        devices: [
          {
            id: 'dev-existing-1',
            name: 'Android',
            hash: 'deadbeef0000111122223333444455556666777788889999aaaabbbbccccdddd',
            createdAt: 1796809029277,
            lastSeenAt: 1796809099000
          }
        ]
      }),
      { mode: 0o600 }
    )

    let probeStatus = 401
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      expect(url).toBe('https://example.test/dshbots-gw/h/hr-demo-neo/__dsh_bots/mobile/hello')
      return new Response(JSON.stringify({ ok: false, reason: 'unauthorized' }), {
        status: probeStatus
      })
    }) as unknown as typeof globalThis.fetch

    const fixedNow = 1_796_810_000_000
    const configStore = new ConfigStore({ hrWorkspace })
    const svc = new MobileRelayService({
      configStore,
      workbenchDir,
      fetchImpl: fetchMock,
      computerNameResolver: () => '传感测试 Neo',
      now: () => fixedNow
    })

    // 401 from host endpoint proves reverse tunnel for THIS hostId is live
    const onlineSt = await svc.getStatus(true)
    expect(onlineSt.configured).toBe(true)
    expect(onlineSt.online).toBe(true)
    expect(onlineSt.hostId).toBe('hr-demo-neo')
    expect(onlineSt.gatewayEndpoint).toBe('https://example.test/dshbots-gw/h/hr-demo-neo')
    expect(onlineSt.devices).toEqual([
      {
        id: 'dev-existing-1',
        name: 'Android',
        createdAt: 1796809029277,
        lastSeenAt: 1796809099000
      }
    ])
    const serialized = JSON.stringify(onlineSt)
    expect(serialized).not.toContain('super-secret-do-not-leak-12345')
    expect(serialized).not.toContain('deadbeef00001111')

    // 503 means gateway reachable but this host is offline
    probeStatus = 503
    const offlineSt = await svc.getStatus(true)
    expect(offlineSt.configured).toBe(true)
    expect(offlineSt.online).toBe(false)

    // Issue pair code -> writes sha256(code) to pair file, preserves existing devices untouched
    const pair = await svc.issuePairCode()
    expect(pair.ok).toBe(true)
    expect(pair.expiresAt).toBe(fixedNow + 5 * 60_000)
    expect(pair.svg).toContain('<svg ')
    const parsedUrl = new URL(pair.pairUrl)
    expect(parsedUrl.protocol).toBe('dshbots:')
    expect(parsedUrl.searchParams.get('u')).toBe('https://example.test/dshbots-gw/h/hr-demo-neo')
    expect(parsedUrl.searchParams.get('n')).toBe('传感测试 Neo')
    const rawCode = parsedUrl.searchParams.get('c') ?? ''
    expect(rawCode.length).toBeGreaterThanOrEqual(20)

    const pairFile = JSON.parse(
      await fs.readFile(path.join(workbenchDir, 'dshbots-mobile-pair.json'), 'utf8')
    ) as { codeHash: string; expiresAt: number }
    expect(pairFile.codeHash).toBe(createHash('sha256').update(rawCode).digest('hex'))
    expect(pairFile.expiresAt).toBe(pair.expiresAt)

    // Existing device file must remain intact after issuing a new pair code
    const devicesAfterPair = JSON.parse(
      await fs.readFile(path.join(workbenchDir, 'dshbots-mobile-devices.json'), 'utf8')
    ) as { devices: Array<{ id: string; hash: string }> }
    expect(devicesAfterPair.devices).toHaveLength(1)
    expect(devicesAfterPair.devices[0]!.id).toBe('dev-existing-1')
    expect(devicesAfterPair.devices[0]!.hash).toContain('deadbeef')

    // Revoking device removes only that ID
    const afterRevoke = await svc.revokeDevice('dev-existing-1')
    expect(afterRevoke.devices).toEqual([])
    await expect(svc.revokeDevice('dev-nonexistent')).rejects.toBeInstanceOf(MobileRelayError)
  })

  it('M04: HTTP router exposes GET status, POST pair, and POST revoke under /api/recruiting/mobile-relay/*', async () => {
    const { hrWorkspace, workbenchDir } = await makeTempWorkbench()
    await fs.writeFile(
      path.join(workbenchDir, 'dshbots-relay.env'),
      [
        'TUNNEL_GATEWAY_WS_URL=wss://example.test/dshbots-gw/agent/connect',
        'TUNNEL_PUBLIC_BASE_URL=https://example.test/dshbots-gw',
        'TUNNEL_HOST_ID=hr-router-neo',
        'TUNNEL_HOST_SECRET=router-test-secret-001'
      ].join('\n') + '\n',
      { mode: 0o600 }
    )
    await fs.writeFile(
      path.join(workbenchDir, 'dshbots-mobile-devices.json'),
      JSON.stringify({
        version: 1,
        devices: [
          { id: 'dev-a', name: 'iPhone', hash: 'h1', createdAt: 1000 },
          { id: 'dev-b', name: 'Android', hash: 'h2', createdAt: 2000 }
        ]
      }),
      { mode: 0o600 }
    )

    const configStore = new ConfigStore({ hrWorkspace })
    const secretStore = new SecretStore({ fallbackFile: path.join(workbenchDir, 'secrets.json') })
    const coordinator = new ChannelSessionCoordinator({
      initialMode: 'human_gui'
    })
    const zhiyuClient = new ZhiyuClient({
      origin: 'https://zhiyu.example.test',
      secretStore,
      configStore
    })
    const mobileRelayService = new MobileRelayService({
      configStore,
      workbenchDir,
      fetchImpl: (async () => new Response('', { status: 401 })) as unknown as typeof globalThis.fetch,
      computerNameResolver: () => 'Router-Neo'
    })
    const router = createRecruitingHttpRouter({
      configStore,
      coordinator,
      zhiyuClient,
      mobileRelayService
    })

    const stRes = await router.handleRequest({
      method: 'GET',
      path: '/api/recruiting/mobile-relay/status',
      query: { verify: '1' }
    })
    expect(stRes.status).toBe(200)
    const stBody = stRes.body as { ok: boolean; data: { online: boolean; devices: Array<{ id: string }> } }
    expect(stBody.ok).toBe(true)
    expect(stBody.data.online).toBe(true)
    expect(stBody.data.devices.map((d) => d.id)).toEqual(['dev-a', 'dev-b'])

    const pairRes = await router.handleRequest({
      method: 'POST',
      path: '/api/recruiting/mobile-relay/pair',
      body: {}
    })
    expect(pairRes.status).toBe(200)
    const pairBody = pairRes.body as { ok: boolean; data: { svg: string; pairUrl: string } }
    expect(pairBody.ok).toBe(true)
    expect(pairBody.data.svg).toContain('<svg ')
    expect(pairBody.data.pairUrl).toContain('hr-router-neo')

    const revRes = await router.handleRequest({
      method: 'POST',
      path: '/api/recruiting/mobile-relay/revoke',
      body: { id: 'dev-a' }
    })
    expect(revRes.status).toBe(200)
    const revBody = revRes.body as { ok: boolean; data: { devices: Array<{ id: string }> } }
    expect(revBody.ok).toBe(true)
    expect(revBody.data.devices.map((d) => d.id)).toEqual(['dev-b'])
  })

  it('M05: MobileRelaySettingsCard renders online status, pair CTA, and paired device list cleanly; bridge guards MutationObserver self-mutations', async () => {
    const html = renderToStaticMarkup(
      createElement(MobileRelaySettingsCard, {
        apiClient: {} as never,
        initialStatus: {
          configured: true,
          online: true,
          mode: 'relay-gateway',
          hostId: 'hr-chuangan-neo',
          publicBaseUrl: 'https://zhiyu.ciqtek.com/dshbots-gw',
          gatewayEndpoint: 'https://zhiyu.ciqtek.com/dshbots-gw/h/hr-chuangan-neo',
          computerName: 'chuangan的MacBook Neo',
          devices: [
            {
              id: 'dev-Q4XlTHH85U4',
              name: 'Android',
              createdAt: 1796809029277,
              lastSeenAt: 1796809099000
            }
          ],
          activePairing: null,
          checkedAt: '2026-12-09T09:40:00.000Z',
          message: '公网中继在线'
        }
      })
    )
    expect(html).toContain('知遇公网手机直连（免 Tailscale）')
    expect(html).toContain('公网中继在线 · hr-chuangan-neo')
    expect(html).toContain('生成手机配对二维码')
    expect(html).toContain('已配对手机（1）')
    expect(html).toContain('Android')
    expect(html).toContain('mobile-relay-revoke-dev-Q4XlTHH85U4')
    // Theme-adaptive CSS variables with light-mode-safe fallbacks (no dark-only near-white text)
    expect(html).toContain('var(--dshb-text')
    expect(html).toContain('var(--dshb-card')
    expect(html).toContain('var(--dshb-border')
    expect(html).toContain('var(--dshb-surface')
    expect(html).not.toContain('#eceff4')
    expect(html).not.toContain('#d9e3ff')
    expect(html).not.toContain('#3dd68c')
    expect(html).not.toContain('#fca5a5')

    const bridgeSrc = await fs.readFile(
      path.resolve(process.cwd(), 'src/client/lib/bots-panel-bridge.ts'),
      'utf8'
    )
    expect(bridgeSrc).toContain(BOTS_MOBILE_RELAY_SETTING_ATTR)
    expect(bridgeSrc).toContain('[data-dsh-bots-setting="phoneTailscale"]')
    expect(bridgeSrc).toContain('syncSettingsModalMobileRelayCard()')
  })

  it('M06: defensively strips trailing /h/<hostId> from TUNNEL_PUBLIC_BASE_URL to prevent double /h/<hostId> in probes and QR URLs', async () => {
    expect(
      normalizeRelayPublicBaseUrl('https://example.test/dshbots-gw/h/hr-demo', 'hr-demo')
    ).toBe('https://example.test/dshbots-gw')
    expect(
      normalizeRelayPublicBaseUrl('https://example.test/dshbots-gw/H/HR-DEMO///', 'hr-demo')
    ).toBe('https://example.test/dshbots-gw')
    expect(
      normalizeRelayPublicBaseUrl('https://example.test/dshbots-gw/h/hr-demo/h/hr-demo/', 'hr-demo')
    ).toBe('https://example.test/dshbots-gw')
    expect(
      normalizeRelayPublicBaseUrl('https://example.test/dshbots-gw/h/hr-demo-other', 'hr-demo')
    ).toBe('https://example.test/dshbots-gw/h/hr-demo-other')

    const { hrWorkspace, workbenchDir } = await makeTempWorkbench()
    await fs.writeFile(
      path.join(workbenchDir, 'dshbots-relay.env'),
      [
        'TUNNEL_GATEWAY_WS_URL=wss://example.test/dshbots-gw/agent/connect',
        'TUNNEL_PUBLIC_BASE_URL=https://example.test/dshbots-gw/h/HR-DEMO/',
        'TUNNEL_HOST_ID=hr-demo',
        'TUNNEL_HOST_SECRET=regression-secret-001'
      ].join('\n') + '\n',
      { mode: 0o600 }
    )

    const probedUrls: string[] = []
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      probedUrls.push(url)
      return new Response(JSON.stringify({ ok: false, reason: 'unauthorized' }), { status: 401 })
    }) as unknown as typeof globalThis.fetch

    const configStore = new ConfigStore({ hrWorkspace })
    const svc = new MobileRelayService({
      configStore,
      workbenchDir,
      fetchImpl: fetchMock,
      computerNameResolver: () => 'Demo-Mac',
      now: () => 1_796_820_000_000
    })

    const st = await svc.getStatus(true)
    expect(st.configured).toBe(true)
    expect(st.online).toBe(true)
    expect(st.publicBaseUrl).toBe('https://example.test/dshbots-gw')
    expect(st.gatewayEndpoint).toBe('https://example.test/dshbots-gw/h/hr-demo')
    expect(probedUrls).toEqual(['https://example.test/dshbots-gw/h/hr-demo/__dsh_bots/mobile/hello'])

    const pair = await svc.issuePairCode()
    expect(pair.gatewayEndpoint).toBe('https://example.test/dshbots-gw/h/hr-demo')
    const parsedUrl = new URL(pair.pairUrl)
    expect(parsedUrl.searchParams.get('u')).toBe('https://example.test/dshbots-gw/h/hr-demo')
    expect(pair.pairUrl).not.toContain('hr-demo%2Fh%2Fhr-demo')
  })
})

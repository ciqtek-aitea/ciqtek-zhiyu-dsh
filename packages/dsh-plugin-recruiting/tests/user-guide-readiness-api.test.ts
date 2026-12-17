import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createRecruitingHttpRouter } from '../src/host/http-api.js'
import { ChannelSessionCoordinator } from '../src/host/services/channel-coordinator.js'
import { BotsDomainResolver } from '../src/host/services/commission-isolation.js'
import { ConfigStore } from '../src/host/services/config-store.js'
import { MobileRelayService } from '../src/host/services/mobile-relay-service.js'
import { SecretStore } from '../src/host/services/secret-store.js'
import { ZhiyuClient } from '../src/host/services/zhiyu-client.js'
import type { RecruitingGuideReadinessResponse } from '../src/shared/types.js'
import { FORBIDDEN_SECRET_OR_PATH_RE } from '../src/client/lib/user-guide-content.js'

const tempDirs: string[] = []

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) {
      await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined)
    }
  }
})

describe('GET /api/recruiting/guide/readiness (Item #387)', () => {
  it('E-387-03: aggregates local-only readiness in <50ms with 0 network calls, 0 Keychain calls, and 0 PII/paths', async () => {
    const root = await makeTempDir('recruiting-guide-readiness-')
    const hrWorkspace = path.join(root, 'workspace')
    const workbenchDir = path.join(hrWorkspace, '.recruiting-workbench')
    const botsCacheDir = path.join(root, 'dsh-cache-bots')
    await fs.mkdir(workbenchDir, { recursive: true })
    await fs.mkdir(botsCacheDir, { recursive: true })

    // Seed local mobile relay config + 2 paired devices (with sensitive fields that MUST NOT leak)
    await fs.writeFile(
      path.join(workbenchDir, 'dshbots-relay.env'),
      [
        'TUNNEL_HOST_ID=hr-secret-host',
        'TUNNEL_PUBLIC_BASE_URL=https://relay.internal.example',
        'TUNNEL_HOST_SECRET=super-secret-token-value'
      ].join('\n'),
      'utf8'
    )
    await fs.writeFile(
      path.join(workbenchDir, 'dshbots-mobile-devices.json'),
      JSON.stringify({
        version: 1,
        devices: [
          { id: 'dev-secret-1', name: 'Alice iPhone 16', createdAt: 1000, lastSeenAt: 2000 },
          { id: 'dev-secret-2', name: 'Alice Mate 70', createdAt: 1500, lastSeenAt: 2500 }
        ]
      }),
      'utf8'
    )

    // Seed bots.json containing @xs so commissionVisible === true without touching Keychain
    await fs.writeFile(
      path.join(botsCacheDir, 'bots.json'),
      JSON.stringify({
        bots: [
          { id: 'bot-zp', handle: 'zp', name: '招聘总控', role: 'primary' },
          { id: 'bot-xs', handle: 'xs', name: '销售提成专员', role: 'bot' }
        ]
      }),
      'utf8'
    )

    const configStore = new ConfigStore({ hrWorkspace })
    const secretStore = new SecretStore({ filePath: path.join(workbenchDir, 'secrets.json') })
    await secretStore.setZhiyuCredential({
      origin: 'https://zhiyu.example.test',
      token: 'sk-zhiyu-super-secret-token',
      userId: 'u-sensitive-99',
      userName: 'Alice HR',
      agentId: 'agent-99',
      role: 'member',
      expiresAt: new Date(Date.now() + 3600_000).toISOString()
    })

    const coordinator = new ChannelSessionCoordinator({})
    const origGetStatus = coordinator.getStatus.bind(coordinator)
    vi.spyOn(coordinator, 'getStatus').mockImplementation((target, accountId) => {
      const base = origGetStatus(target, accountId)
      if (base.platform === 'boss') {
        return {
          ...base,
          state: 'human_gui',
          accountId: 'boss-uid-888',
          accountName: 'Sensitive RealName',
          companyName: 'CIQTEK Secret Corp',
          protocolAllowed: true
        }
      }
      return base
    })

    // Spy all network-capable methods to guarantee STRICT ZERO outbound calls
    const forbiddenFetch = vi.fn(async () => {
      throw new Error('NETWORK_MUST_NOT_BE_CALLED')
    }) as unknown as typeof globalThis.fetch

    const zhiyuClient = new ZhiyuClient({
      origin: 'https://zhiyu.example.test',
      secretStore,
      configStore,
      fetchImpl: forbiddenFetch
    })
    const getIdentitySpy = vi.spyOn(zhiyuClient, 'getIdentity')

    const mobileRelayService = new MobileRelayService({
      configStore,
      workbenchDir,
      fetchImpl: forbiddenFetch,
      computerNameResolver: () => 'Sensitive-MacBook-Pro'
    })

    const beisenGetStatusSpy = vi.fn(async (opts?: { verifyWebLive?: boolean }) => {
      expect(opts?.verifyWebLive).toBe(false)
      return {
        configured: true,
        registryReady: true,
        envFilePath: path.join(root, 'secret-beisen.env'),
        baseUrl: 'https://openapi.italent.cn',
        endpointCount: 10,
        workflows: {},
        hitlProtectedActions: [],
        hardBlockedActions: [],
        tenantHints: {
          timezone: 'Asia/Shanghai',
          dateTimeFormat: 'YYYY-MM-DDTHH:mm:ss',
          defaultApplicantInterviewTemplateCode: 'ApplicantInterviewInvitation',
          defaultVideoWay: 4,
          defaultVideoWayName: '腾讯会议'
        },
        personalWeb: {
          state: 'online' as const,
          operatorName: 'Sensitive Beisen Operator',
          updatedAt: new Date().toISOString()
        }
      }
    })

    const domainResolver = new BotsDomainResolver({ botsCacheDir })
    const forbiddenCommissionGetStatus = vi.fn(async () => {
      throw new Error('KEYCHAIN_MUST_NOT_BE_CALLED')
    })

    const router = createRecruitingHttpRouter({
      configStore,
      coordinator,
      zhiyuClient,
      mobileRelayService,
      beisenService: { getStatus: beisenGetStatusSpy } as never,
      commissionRuntimeManager: {
        getDomainResolver: () => domainResolver,
        getStatus: forbiddenCommissionGetStatus
      } as never
    })

    const t0 = performance.now()
    const res = await router.handleRequest({
      method: 'GET',
      path: '/api/recruiting/guide/readiness'
    })
    const elapsedMs = performance.now() - t0

    expect(res.status).toBe(200)
    expect(elapsedMs).toBeLessThan(50)

    const body = res.body as { ok: boolean; data: RecruitingGuideReadinessResponse }
    expect(body.ok).toBe(true)
    const data = body.data

    expect(data.enabledPlatforms).toEqual(['boss', 'zhilian', 'liepin', '51job'])
    expect(data.disabledPlatforms).toEqual([])
    expect(data.platforms.ready).toBe(true)
    expect(data.platforms.loggedInPlatformCount).toBe(1)
    expect(data.platforms.enabledPlatformCount).toBe(4)
    expect(data.platforms.totalOnlineAccounts).toBe(1)
    expect(data.zhiyu).toEqual({ ready: true, expired: false })
    expect(data.beisen).toEqual({
      ready: true,
      personalWebReady: true,
      personalWebState: 'online',
      openApiReady: true
    })
    expect(data.mobile).toEqual({
      ready: true,
      pairedDeviceCount: 2,
      relayConfigured: true
    })
    expect(data.commissionVisible).toBe(true)
    expect(data.degradedSubsystems).toEqual([])

    // Assert ZERO outbound network calls & ZERO Keychain calls
    expect(forbiddenFetch).not.toHaveBeenCalled()
    expect(getIdentitySpy).not.toHaveBeenCalled()
    expect(forbiddenCommissionGetStatus).not.toHaveBeenCalled()
    expect(beisenGetStatusSpy).toHaveBeenCalledWith({ verifyWebLive: false })

    // Assert ZERO PII, paths, tokens, device names, or hostnames in serialized payload
    const serialized = JSON.stringify(body)
    expect(serialized).not.toMatch(FORBIDDEN_SECRET_OR_PATH_RE)
    expect(serialized).not.toContain('Sensitive RealName')
    expect(serialized).not.toContain('Sensitive Beisen Operator')
    expect(serialized).not.toContain('Alice iPhone')
    expect(serialized).not.toContain('hr-secret-host')
    expect(serialized).not.toContain('super-secret-token')
    expect(serialized).not.toContain('secret-beisen.env')
    expect(serialized).not.toContain('Sensitive-MacBook-Pro')
    expect(serialized).not.toContain('u-sensitive-99')
  })

  it('E-387-04: respects Group B disabledPlatforms and sets commissionVisible=false when no @xs bot exists', async () => {
    const root = await makeTempDir('recruiting-guide-groupb-')
    const hrWorkspace = path.join(root, 'workspace')
    const workbenchDir = path.join(hrWorkspace, '.recruiting-workbench')
    const botsCacheDir = path.join(root, 'dsh-cache-bots')
    await fs.mkdir(workbenchDir, { recursive: true })
    await fs.mkdir(botsCacheDir, { recursive: true })

    await fs.writeFile(
      path.join(botsCacheDir, 'bots.json'),
      JSON.stringify({
        bots: [{ id: 'bot-zp', handle: 'zp', name: '招聘总控', role: 'primary' }]
      }),
      'utf8'
    )

    const configStore = new ConfigStore({ hrWorkspace })
    await configStore.updateConfig({ disabledPlatforms: ['liepin', '51job'] })
    const secretStore = new SecretStore({ filePath: path.join(workbenchDir, 'secrets.json') })
    const coordinator = new ChannelSessionCoordinator({})
    const zhiyuClient = new ZhiyuClient({
      origin: 'https://zhiyu.example.test',
      secretStore,
      configStore
    })
    const mobileRelayService = new MobileRelayService({ configStore, workbenchDir })
    const domainResolver = new BotsDomainResolver({ botsCacheDir })

    const router = createRecruitingHttpRouter({
      configStore,
      coordinator,
      zhiyuClient,
      mobileRelayService,
      commissionRuntimeManager: {
        getDomainResolver: () => domainResolver
      } as never
    })

    const res = await router.handleRequest({
      method: 'GET',
      path: '/api/recruiting/guide/readiness'
    })
    expect(res.status).toBe(200)
    const data = (res.body as { data: RecruitingGuideReadinessResponse }).data
    expect(data.enabledPlatforms).toEqual(['boss', 'zhilian'])
    expect(data.disabledPlatforms).toEqual(['liepin', '51job'])
    expect(data.platforms.items.map((i) => i.platform)).toEqual(['boss', 'zhilian'])
    expect(data.platforms.loggedInPlatformCount).toBe(0)
    expect(data.commissionVisible).toBe(false)
    expect(data.degradedSubsystems).toContain('beisen')
  })

  it('E-387-03: degrades gracefully with HTTP 200 when subsystems throw errors', async () => {
    const root = await makeTempDir('recruiting-guide-degraded-')
    const hrWorkspace = path.join(root, 'workspace')
    const workbenchDir = path.join(hrWorkspace, '.recruiting-workbench')
    await fs.mkdir(workbenchDir, { recursive: true })

    const configStore = new ConfigStore({ hrWorkspace })
    const coordinator = new ChannelSessionCoordinator({})
    const brokenZhiyu = {
      getAuthStatus: vi.fn(async () => {
        throw new Error('zhiyu disk unreadable')
      })
    }
    const brokenBeisen = {
      getStatus: vi.fn(async () => {
        throw new Error('beisen uninitialized')
      })
    }
    const brokenMobile = {
      getStatus: vi.fn(async () => {
        throw new Error('mobile store broken')
      })
    }

    const router = createRecruitingHttpRouter({
      configStore,
      coordinator,
      zhiyuClient: brokenZhiyu as never,
      beisenService: brokenBeisen as never,
      mobileRelayService: brokenMobile as never
    })

    const res = await router.handleRequest({
      method: 'GET',
      path: '/api/recruiting/guide/readiness'
    })
    expect(res.status).toBe(200)
    const data = (res.body as { data: RecruitingGuideReadinessResponse }).data
    expect(data.zhiyu.ready).toBe(false)
    expect(data.beisen.ready).toBe(false)
    expect(data.mobile.ready).toBe(false)
    expect(data.degradedSubsystems).toEqual(expect.arrayContaining(['zhiyu', 'beisen', 'mobile']))
  })
})

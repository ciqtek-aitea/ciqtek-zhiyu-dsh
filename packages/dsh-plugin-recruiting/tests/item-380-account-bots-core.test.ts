import fs from 'node:fs/promises'
import fsSync from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  BOT_HANDLE_PATTERN,
  formatDedicatedBotDisplayName,
  generateDedicatedBotHandle,
  toPinyinSlug
} from '../src/shared/pinyin-slug.js'
import {
  ACCOUNT_BOT_PROVISION_TOOL_NAME,
  BOT_ACCOUNT_SCOPE_VIOLATION_CODE
} from '../src/host/guard-policy.js'
import { createRecruitingHostPlugin } from '../src/host/index.js'
import {
  buildRecruitingDshToolSpecs,
  createRecruitingDshTools
} from '../src/host/dsh-plugin.js'
import {
  ALL_RECRUITING_TOOL_NAMES,
  type DshBotStoreRecord
} from '../src/host/services/commission-isolation.js'
import {
  readParkedBotsFile,
  reconcileBotVisibilityFiles
} from '../src/host/services/bot-visibility-reconciler.js'
import { DEFAULT_DEDICATED_BOT_MODEL } from '../src/host/services/account-bot-service.js'
import type { CliExecutionResult } from '../src/host/services/node-cli-runner.js'

const tmpDirs: string[] = []

async function makeTempDir(prefix = 'item380-'): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  tmpDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
})

async function seedBotsEnvironment(
  baseDir: string,
  bots: DshBotStoreRecord[],
  options: { withMobileLoopback?: boolean; port?: number; token?: string } = {}
) {
  const dshHome = path.join(baseDir, 'dsh-home')
  const botsCacheDir = path.join(dshHome, 'cache', 'bots')
  const botsJsonPath = path.join(botsCacheDir, 'bots.json')
  await fs.mkdir(botsCacheDir, { recursive: true })
  await fs.writeFile(
    botsJsonPath,
    `${JSON.stringify({ version: 1, bots }, null, 2)}\n`,
    'utf8'
  )
  if (options.withMobileLoopback) {
    await fs.writeFile(
      path.join(botsCacheDir, 'mobile.json'),
      JSON.stringify({
        port: options.port ?? 19881,
        token: options.token ?? 'test-loopback-token'
      }),
      'utf8'
    )
  }
  return { dshHome, botsCacheDir, botsJsonPath }
}

function createMockLoopbackFetch(botsJsonPath: string) {
  const calls: Array<{ url: string; body: Record<string, unknown> }> = []
  const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {}
    calls.push({ url, body })

    const doc = JSON.parse(await fs.readFile(botsJsonPath, 'utf8')) as {
      version: number
      bots: DshBotStoreRecord[]
    }

    if (url.endsWith('/__dsh_bots/save')) {
      const incoming = (body.bot ?? {}) as DshBotStoreRecord
      const idx = doc.bots.findIndex(
        (b) => (incoming.id && b.id === incoming.id) || b.handle === incoming.handle
      )
      let saved: DshBotStoreRecord
      if (idx >= 0) {
        saved = { ...doc.bots[idx]!, ...incoming, id: doc.bots[idx]!.id, updatedAt: Date.now() }
        doc.bots[idx] = saved
      } else {
        saved = {
          ...incoming,
          id: incoming.id || `bot-live-${doc.bots.length + 1}`,
          createdAt: Date.now(),
          updatedAt: Date.now()
        }
        doc.bots.push(saved)
      }
      doc.version += 1
      await fs.writeFile(botsJsonPath, `${JSON.stringify(doc, null, 2)}\n`, 'utf8')
      return new Response(JSON.stringify({ ok: true, bot: saved }), { status: 200 })
    }

    if (url.endsWith('/__dsh_bots/delete')) {
      const targetId = String(body.id ?? '')
      doc.bots = doc.bots.filter((b) => b.id !== targetId)
      doc.version += 1
      await fs.writeFile(botsJsonPath, `${JSON.stringify(doc, null, 2)}\n`, 'utf8')
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    }

    return new Response(JSON.stringify({ ok: true, bots: doc.bots }), { status: 200 })
  }) as unknown as typeof fetch

  return { fetchImpl, calls }
}

function makeSuccessCliResult<T>(data: T): CliExecutionResult<T> {
  return {
    ok: true,
    exitCode: 0,
    category: 'success',
    data,
    errorCode: null,
    errorMessage: null,
    rawStdout: '',
    rawStderr: '',
    durationMs: 12,
    signal: { kind: 'ok', retryable: false, needsHumanIntervention: false }
  }
}

describe('Item #380: One Account = One Dedicated Bot (M1 Core + 4 Gaps + @xs 59/59)', () => {
  it('E-380-01a: zero-dep pinyin slug & handle/display-name rules are deterministic and mobile-compatible', () => {
    expect(toPinyinSlug('李敏')).toBe('limin')
    expect(toPinyinSlug('宋雨扬')).toBe('songyuyang')
    expect(toPinyinSlug('陈帆')).toBe('chenfan')
    expect(toPinyinSlug('Alice 01')).toBe('alice-01')

    const h1 = generateDedicatedBotHandle({
      platform: 'boss',
      accountId: 'slot-2',
      accountName: '李敏',
      occupiedHandles: new Set(['boss'])
    })
    expect(h1).toBe('boss-limin')
    expect(BOT_HANDLE_PATTERN.test(h1)).toBe(true)

    // Collision -> appends -2
    const h2 = generateDedicatedBotHandle({
      platform: 'boss',
      accountId: 'slot-3',
      accountName: '李敏',
      occupiedHandles: new Set(['boss', 'boss-limin'])
    })
    expect(h2).toBe('boss-limin-2')
    expect(BOT_HANDLE_PATTERN.test(h2)).toBe(true)

    // Generic label falls back to ordinal handle
    const hFallback = generateDedicatedBotHandle({
      platform: 'zhilian',
      accountId: 'slot-2',
      label: '副号2',
      occupiedHandles: new Set(['zhilian'])
    })
    expect(hFallback).toBe('zhilian-2')
    expect(BOT_HANDLE_PATTERN.test(hFallback)).toBe(true)

    // Primary always keeps canonical handle
    expect(
      generateDedicatedBotHandle({
        platform: '51job',
        accountId: 'default',
        accountName: '陈帆'
      })
    ).toBe('job51')

    // Homonym disambiguation
    expect(
      formatDedicatedBotDisplayName({
        platform: 'boss',
        accountId: 'slot-2',
        accountName: '陈帆',
        totalSlotsOnPlatform: 2,
        existingDisplayNames: new Set(['BOSS·陈帆'])
      })
    ).toBe('BOSS·陈帆 #2')
  })

  it('E-380-01b: POST /accounts with autoCreateBot=true hot-creates bot via /__dsh_bots/save, syncs real name on QR login, and respects customNameLocked', async () => {
    const tmp = await makeTempDir('item380-e01-')
    const hrWorkspace = path.join(tmp, 'workspace')
    const stateRoot = path.join(tmp, 'state')
    const { dshHome, botsJsonPath } = await seedBotsEnvironment(
      tmp,
      [
        {
          id: 'bot-zp',
          name: '招聘总控',
          handle: 'zp',
          role: 'primary',
          sessionId: 'sess-zp'
        },
        {
          id: 'bot-boss-main',
          name: 'BOSS直聘寻聘专员',
          handle: 'boss',
          role: 'bot',
          team: 'team',
          sessionId: 'sess-boss-main',
          model: { provider: 'cas', model: 'glm-5.3-flash', reasoningEffort: 'high' },
          skills: [{ id: 'preset-boss', name: 'boss-cli-manual', source: 'own', enabled: true, content: 'boss manual' }],
          persona: 'BOSS 基础人设'
        }
      ],
      { withMobileLoopback: true }
    )
    const { fetchImpl, calls } = createMockLoopbackFetch(botsJsonPath)

    const host = createRecruitingHostPlugin({
      hrWorkspace,
      platformStateRoot: stateRoot,
      fetchImpl,
      commissionOptions: { dshHome },
      botVisibilityOptions: { botsJsonPath },
      accountBotOptions: { dshHome, botsJsonPath, fetchImpl }
    })

    try {
      // Create secondary slot without label -> auto-creates @boss-2
      const res = await host.httpRouter.handleRequest({
        method: 'POST',
        path: '/api/recruiting/channels/boss/accounts',
        body: { autoCreateBot: true }
      })
      expect(res.status).toBe(201)
      const body = res.body as Record<string, unknown>
      const prov = body.botProvision as Record<string, unknown>
      expect(prov?.attempted).toBe(true)
      expect(prov?.ok).toBe(true)
      expect(prov?.action).toBe('created')
      const bot = prov.bot as Record<string, unknown>
      expect(bot.handle).toBe('boss-2')

      // Verify /__dsh_bots/save was called with inherited model, skills, team, autoApprove, and scope block
      const saveCall = calls.find((c) => c.url.endsWith('/__dsh_bots/save'))
      expect(saveCall).toBeTruthy()
      const savedBotPayload = saveCall!.body.bot as Record<string, unknown>
      expect(savedBotPayload.team).toBe('team')
      expect(savedBotPayload.autoApprove).toBe(true)
      expect(savedBotPayload.model).toEqual(DEFAULT_DEDICATED_BOT_MODEL)
      expect(String(savedBotPayload.persona)).toContain('RECRUITING_ACCOUNT_SCOPE:START')
      expect(String(savedBotPayload.persona)).toContain('accountId="slot-2"')

      // Verify bindings file permissions 0600 on POSIX
      if (process.platform !== 'win32') {
        const stat = await fs.stat(host.accountBotService.getBindingsPath())
        expect(stat.mode & 0o777).toBe(0o600)
      }

      // Simulate QR login revealing real accountName -> auto-sync display name while keeping handle immutable
      const syncRes = await host.accountBotService.syncAccountRealName('boss', 'slot-2', '李敏')
      expect(syncRes.updated).toBe(true)
      expect(syncRes.nextName).toBe('BOSS·李敏')
      expect(syncRes.handle).toBe('boss-2')

      // Simulate HR manual rename in DSH UI -> drift detected -> customNameLocked=true -> never overwritten
      const diskDoc = JSON.parse(await fs.readFile(botsJsonPath, 'utf8')) as {
        version: number
        bots: DshBotStoreRecord[]
      }
      const target = diskDoc.bots.find((b) => b.handle === 'boss-2')!
      target.name = '华东硬件专线'
      await fs.writeFile(botsJsonPath, `${JSON.stringify(diskDoc, null, 2)}\n`, 'utf8')

      const syncAfterManual = await host.accountBotService.syncAccountRealName('boss', 'slot-2', '李敏二号')
      expect(syncAfterManual.updated).toBe(false)
      expect(syncAfterManual.customNameLocked).toBe(true)
      expect(syncAfterManual.nextName).toBe('华东硬件专线')

      // Verify renamed bot is STILL classified as recruiting domain (never unknown!) for @xs isolation
      host.commissionRuntimeManager.getDomainResolver().invalidate()
      const domain = host.commissionRuntimeManager.getDomainResolver().resolveTargetDomain('华东硬件专线')
      expect(domain).toBe('recruiting')
    } finally {
      host.dispose()
    }
  })

  it('E-380-02 & E-380-03: legacy unbound single/batch provision is idempotent under concurrency and preserves primary @boss', async () => {
    const tmp = await makeTempDir('item380-e02-')
    const hrWorkspace = path.join(tmp, 'workspace')
    const stateRoot = path.join(tmp, 'state')
    const { dshHome, botsJsonPath } = await seedBotsEnvironment(tmp, [
      { id: 'bot-zp', name: '招聘总控', handle: 'zp', role: 'primary', sessionId: 'sess-zp' },
      { id: 'bot-boss', name: 'BOSS直聘寻聘专员', handle: 'boss', role: 'bot', team: 'team', sessionId: 'sess-boss' }
    ])

    const host = createRecruitingHostPlugin({
      hrWorkspace,
      platformStateRoot: stateRoot,
      sleep: async () => undefined,
      handoverCooldownRangeMs: [0, 0],
      postClearCooldownRangeMs: [0, 0],
      cliExecutor: async () => ({
        exitCode: 0,
        stdout: JSON.stringify({ ok: true, data: { accountName: '测试账号' } }),
        stderr: ''
      }),
      commissionOptions: { dshHome },
      botVisibilityOptions: { botsJsonPath },
      accountBotOptions: { dshHome, botsJsonPath }
    })

    try {
      // Create 2 legacy secondary slots without autoCreateBot
      await host.httpRouter.handleRequest({
        method: 'POST',
        path: '/api/recruiting/channels/boss/accounts',
        body: { label: '李敏', autoCreateBot: false }
      })
      await host.httpRouter.handleRequest({
        method: 'POST',
        path: '/api/recruiting/channels/boss/accounts',
        body: { label: '王强', autoCreateBot: false }
      })

      // 5 concurrent single provisions for slot-2 must create strictly 1 bot (0 zombies)
      const concurrent = await Promise.all(
        Array.from({ length: 5 }, () =>
          host.accountBotService.provisionBotForAccount({ platform: 'boss', accountId: 'slot-2' })
        )
      )
      const handles = new Set(concurrent.map((r) => r.bot.handle))
      expect([...handles]).toEqual(['boss-limin'])

      // Batch provision creates only remaining slot-3 (@boss-wangqiang) and reports slot-2 as existing
      const batchRes = await host.httpRouter.handleRequest({
        method: 'POST',
        path: '/api/recruiting/channels/boss/accounts/provision-bots',
        body: {}
      })
      expect(batchRes.status).toBe(200)
      const batchBody = batchRes.body as Record<string, unknown>
      expect((batchBody.created as unknown[]).length).toBe(1)
      expect((batchBody.existing as unknown[]).length).toBe(1)

      const diskDoc = JSON.parse(await fs.readFile(botsJsonPath, 'utf8')) as {
        bots: DshBotStoreRecord[]
      }
      const bossBots = diskDoc.bots.filter((b) => (b.handle ?? '').startsWith('boss'))
      expect(bossBots.map((b) => b.handle).sort()).toEqual(['boss', 'boss-limin', 'boss-wangqiang'])
    } finally {
      host.dispose()
    }
  })

  it('E-380-04 & E-380-05: code-level hard scope gate blocks cross-account & cross-platform with BOT_ACCOUNT_SCOPE_VIOLATION while sibling slots stay isolated', async () => {
    const tmp = await makeTempDir('item380-e04-')
    const hrWorkspace = path.join(tmp, 'workspace')
    const stateRoot = path.join(tmp, 'state')
    const { dshHome, botsJsonPath } = await seedBotsEnvironment(tmp, [
      { id: 'bot-zp', name: '招聘总控', handle: 'zp', role: 'primary', sessionId: 'sess-zp' },
      { id: 'bot-boss', name: 'BOSS·陈帆', handle: 'boss', role: 'bot', team: 'team', sessionId: 'sess-boss-main' }
    ])

    const host = createRecruitingHostPlugin({
      hrWorkspace,
      platformStateRoot: stateRoot,
      sleep: async () => undefined,
      handoverCooldownRangeMs: [0, 0],
      postClearCooldownRangeMs: [0, 0],
      cliExecutor: async () => ({
        exitCode: 0,
        stdout: JSON.stringify({ ok: true, data: { accountName: '测试账号' } }),
        stderr: ''
      }),
      commissionOptions: { dshHome },
      botVisibilityOptions: { botsJsonPath },
      accountBotOptions: { dshHome, botsJsonPath }
    })

    try {
      await host.configStore.addChannelAccountSlot('boss', { label: '李敏' })
      await host.configStore.addChannelAccountSlot('boss', { label: '历史副号' })
      const allSlots = await host.configStore.listAllAccountSlots()
      host.coordinator.syncConfiguredAccountSlots(allSlots)

      // Bind slot-2 to @boss-limin (slot-3 stays unbound legacy secondary!)
      const prov = await host.accountBotService.provisionBotForAccount({
        platform: 'boss',
        accountId: 'slot-2'
      })
      expect(prov.bot.handle).toBe('boss-limin')

      // Attach sessionId to @boss-limin in bots.json
      const diskDoc = JSON.parse(await fs.readFile(botsJsonPath, 'utf8')) as {
        version: number
        bots: DshBotStoreRecord[]
      }
      const liminBot = diskDoc.bots.find((b) => b.handle === 'boss-limin')!
      liminBot.sessionId = 'sess-boss-limin'
      await fs.writeFile(botsJsonPath, `${JSON.stringify(diskDoc, null, 2)}\n`, 'utf8')
      host.commissionRuntimeManager.getDomainResolver().invalidate()

      // Mark all boss slots online via read-only browser snapshot sync
      const bossSnap = {
        cookies: [{ name: 'wt2', value: 'mock-cookie', domain: '.zhipin.com', path: '/' }],
        userAgent: 'Chrome/134',
        url: 'https://www.zhipin.com/web/chat/index'
      }
      for (const accId of ['default', 'slot-2', 'slot-3']) {
        await host.coordinator.syncFromBrowserSnapshot('boss', bossSnap, accId)
      }

      // Spy on cliRunner to guarantee 0 external calls when blocked and exact slot routing when allowed
      const whoamiSpy = vi
        .spyOn(host.cliRunner, 'channelWhoami')
        .mockImplementation(async () => makeSuccessCliResult({ accountName: '李敏' }))

      // 1. @boss-limin omitting `account` -> auto-routes to boss:slot-2
      const ownRes = (await host.toolRegistry.invokeTool(
        'recruit_channel_whoami',
        { platform: 'boss' },
        { sessionId: 'sess-boss-limin' }
      )) as Record<string, unknown>
      expect(ownRes.ok).toBe(true)
      expect((ownRes.resolvedAccount as Record<string, unknown>)?.accountId).toBe('slot-2')
      expect((ownRes.resolvedAccount as Record<string, unknown>)?.resolvedBy).toBe('bot_binding')
      expect(whoamiSpy).toHaveBeenCalledTimes(1)

      // 2. @boss-limin explicitly passing account="default" -> HARD DENY BOT_ACCOUNT_SCOPE_VIOLATION (0 CLI calls)
      await expect(
        host.toolRegistry.invokeTool(
          'recruit_channel_whoami',
          { platform: 'boss', account: 'default' },
          { sessionId: 'sess-boss-limin' }
        )
      ).rejects.toMatchObject({ code: BOT_ACCOUNT_SCOPE_VIOLATION_CODE })

      // 3. @boss-limin explicitly passing platform="zhilian" -> HARD DENY BOT_ACCOUNT_SCOPE_VIOLATION (0 CLI calls)
      await expect(
        host.toolRegistry.invokeTool(
          'recruit_channel_whoami',
          { platform: 'zhilian' },
          { sessionId: 'sess-boss-limin' }
        )
      ).rejects.toMatchObject({ code: BOT_ACCOUNT_SCOPE_VIOLATION_CODE })

      // 4. Primary @boss trying to access slot-2 (which HAS dedicated bot @boss-limin) -> HARD DENY
      await expect(
        host.toolRegistry.invokeTool(
          'recruit_channel_whoami',
          { platform: 'boss', account: 'slot-2' },
          { sessionId: 'sess-boss-main' }
        )
      ).rejects.toMatchObject({ code: BOT_ACCOUNT_SCOPE_VIOLATION_CODE })

      // 5. Primary @boss accessing legacy UNBOUND slot-3 -> ALLOWED for zero-breakage transition
      const legacyRes = (await host.toolRegistry.invokeTool(
        'recruit_channel_whoami',
        { platform: 'boss', account: 'slot-3' },
        { sessionId: 'sess-boss-main' }
      )) as Record<string, unknown>
      expect(legacyRes.ok).toBe(true)
      expect((legacyRes.resolvedAccount as Record<string, unknown>)?.accountId).toBe('slot-3')
      expect(whoamiSpy).toHaveBeenCalledTimes(2)

      // 6. E-380-05: Risk-hold (`intervention_required`) on boss:default blocks @boss, while @boss-limin (slot-2) runs completely unaffected!
      await host.coordinator.enterInterventionRequired(
        'boss',
        'BOSS_RISK_BLOCKED',
        '触发滑块安全验证',
        'risk_or_auth',
        { accountId: 'default' }
      )

      vi.spyOn(host.cliRunner, 'channelInbox').mockResolvedValue(
        makeSuccessCliResult({ items: [] })
      )

      await expect(
        host.toolRegistry.invokeTool(
          'recruit_channel_inbox',
          { platform: 'boss' },
          { sessionId: 'sess-boss-main' }
        )
      ).rejects.toThrow()

      const siblingOk = (await host.toolRegistry.invokeTool(
        'recruit_channel_inbox',
        { platform: 'boss' },
        { sessionId: 'sess-boss-limin' }
      )) as Record<string, unknown>
      expect(siblingOk.ok).toBe(true)
      expect((siblingOk.resolvedAccount as Record<string, unknown>)?.accountId).toBe('slot-2')
    } finally {
      host.dispose()
    }
  })

  it('E-380-06: fixes all 4 host gaps (Gap 2 lossless resolvedAccount/otherOnlineAccounts, Gap 3 account-scoped push lock, Gap 4 Guard C accountId isolation)', async () => {
    const tmp = await makeTempDir('item380-e06-')
    const hrWorkspace = path.join(tmp, 'workspace')
    const stateRoot = path.join(tmp, 'state')
    const { dshHome, botsJsonPath } = await seedBotsEnvironment(tmp, [
      { id: 'bot-zp', name: '招聘总控', handle: 'zp', role: 'primary', sessionId: 'sess-zp' },
      { id: 'bot-boss', name: 'BOSS·陈帆', handle: 'boss', role: 'bot', team: 'team', sessionId: 'sess-boss' }
    ])

    const host = createRecruitingHostPlugin({
      hrWorkspace,
      platformStateRoot: stateRoot,
      sleep: async () => undefined,
      handoverCooldownRangeMs: [0, 0],
      postClearCooldownRangeMs: [0, 0],
      cliExecutor: async () => ({
        exitCode: 0,
        stdout: JSON.stringify({ ok: true, data: { accountName: '测试账号' } }),
        stderr: ''
      }),
      commissionOptions: { dshHome },
      botVisibilityOptions: { botsJsonPath },
      accountBotOptions: { dshHome, botsJsonPath }
    })

    try {
      await host.configStore.addChannelAccountSlot('boss', { label: '李敏' })
      const allSlots = await host.configStore.listAllAccountSlots()
      host.coordinator.syncConfiguredAccountSlots(allSlots)
      const bossSnap = {
        cookies: [{ name: 'wt2', value: 'mock-cookie', domain: '.zhipin.com', path: '/' }],
        userAgent: 'Chrome/134',
        url: 'https://www.zhipin.com/web/chat/index'
      }
      await host.coordinator.syncFromBrowserSnapshot('boss', bossSnap, 'default')
      await host.coordinator.syncFromBrowserSnapshot('boss', bossSnap, 'slot-2')

      // Gap 2: @zp omitting `account` with 2 online accounts -> BOTH tools.ts AND dsh-plugin.ts preserve resolvedAccount + otherOnlineAccounts + multiAccountWarning
      vi.spyOn(host.cliRunner, 'channelInbox').mockResolvedValue(
        makeSuccessCliResult({ items: [{ uid: 'u1', name: '候选人A' }] })
      )

      const specs = buildRecruitingDshToolSpecs(host, class extends Error {})
      const inboxSpec = specs.find((s) => s.name === 'recruit_channel_inbox')!
      const rawOut = (await inboxSpec.execute(
        { platform: 'boss' },
        { signal: new AbortController().signal, sessionId: 'sess-zp' } as never
      )) as Record<string, unknown>

      expect((rawOut.resolvedAccount as Record<string, unknown>)?.resolvedBy).toBe('default_fallback')
      expect(Array.isArray(rawOut.otherOnlineAccounts)).toBe(true)
      expect((rawOut.otherOnlineAccounts as Array<Record<string, unknown>>)[0]?.accountId).toBe('slot-2')
      expect(String(rawOut.multiAccountWarning)).toContain('slot-2')

      const rendered = inboxSpec.output.render({ platform: 'boss' }, rawOut as never)
      expect(rendered[0]?.text).toContain('在线账号未扫描')
      expect(rendered[0]?.text).toContain('otherOnlineAccounts')

      // Gap 3: ZhiyuPushService per-account single-flight lock isolation for identical bare uid
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const activeLocks = (host.zhiyuPushService as any).activeUidLocks as Set<string>
      activeLocks.add('boss:default:cand-999')
      expect(host.zhiyuPushService.isUidPushInFlight('boss', 'cand-999', 'default')).toBe(true)
      expect(host.zhiyuPushService.isUidPushInFlight('boss', 'cand-999', 'slot-2')).toBe(false)
      activeLocks.delete('boss:default:cand-999')

      // Gap 4: Guard C hasVerifiedFullOnlineResume isolates by accountId
      await host.talentPoolStore.archiveOriginalResumeFromPayload(
        {
          uid: 'cand-guard-c',
          name: '张工',
          completeness: {
            text: '完整在线简历正文内容，具备丰富的量子精密测量与嵌入式开发经验，主导多代高精度硬件平台研发。'
          }
        },
        {
          platform: 'boss',
          uid: 'cand-guard-c',
          accountId: 'default',
          accountLabel: '陈帆'
        }
      )

      const checkDefault = await host.talentPoolStore.hasVerifiedFullOnlineResume(
        'boss',
        'cand-guard-c',
        'default'
      )
      expect(checkDefault.hasFullResume).toBe(true)

      const checkSlot2Before = await host.talentPoolStore.hasVerifiedFullOnlineResume(
        'boss',
        'cand-guard-c',
        'slot-2'
      )
      expect(checkSlot2Before.hasFullResume).toBe(false)

      await host.talentPoolStore.archiveOriginalResumeFromPayload(
        {
          uid: 'cand-guard-c',
          name: '张工',
          completeness: {
            text: '副号李敏读取的完整在线简历正文内容，具备丰富的量子精密测量与嵌入式开发经验，主导多代高精度硬件平台研发。'
          }
        },
        {
          platform: 'boss',
          uid: 'cand-guard-c',
          accountId: 'slot-2',
          accountLabel: '李敏'
        }
      )
      const checkSlot2After = await host.talentPoolStore.hasVerifiedFullOnlineResume(
        'boss',
        'cand-guard-c',
        'slot-2'
      )
      expect(checkSlot2After.hasFullResume).toBe(true)
    } finally {
      host.dispose()
    }
  })

  it('E-380-07: default soft-park preserves history & restores losslessly, hard-delete retires handle, and platform disable/enable respects dual reasons', async () => {
    const tmp = await makeTempDir('item380-e07-')
    const hrWorkspace = path.join(tmp, 'workspace')
    const stateRoot = path.join(tmp, 'state')
    const { dshHome, botsJsonPath } = await seedBotsEnvironment(
      tmp,
      [
        { id: 'bot-zp', name: '招聘总控', handle: 'zp', role: 'primary', sessionId: 'sess-zp' },
        { id: 'bot-boss', name: 'BOSS·陈帆', handle: 'boss', role: 'bot', team: 'team', sessionId: 'sess-boss' }
      ],
      { withMobileLoopback: true }
    )
    const { fetchImpl, calls } = createMockLoopbackFetch(botsJsonPath)

    const host = createRecruitingHostPlugin({
      hrWorkspace,
      platformStateRoot: stateRoot,
      fetchImpl,
      commissionOptions: { dshHome },
      botVisibilityOptions: { botsJsonPath },
      accountBotOptions: { dshHome, botsJsonPath, fetchImpl }
    })

    try {
      // 1. Add slot-2 (李敏 -> @boss-limin) and slot-3 (王强 -> @boss-wangqiang)
      await host.httpRouter.handleRequest({
        method: 'POST',
        path: '/api/recruiting/channels/boss/accounts',
        body: { label: '李敏', autoCreateBot: true }
      })
      await host.httpRouter.handleRequest({
        method: 'POST',
        path: '/api/recruiting/channels/boss/accounts',
        body: { label: '王强', autoCreateBot: true }
      })

      // 2. Remove slot-2 with default botAction='park' -> NEVER calls /__dsh_bots/delete!
      const delPark = await host.httpRouter.handleRequest({
        method: 'DELETE',
        path: '/api/recruiting/channels/boss/accounts/slot-2'
      })
      expect(delPark.status).toBe(200)
      expect(calls.some((c) => c.url.endsWith('/__dsh_bots/delete'))).toBe(false)

      const parkedAfterRemove = await readParkedBotsFile(host.accountBotService.getParkedBotsPath())
      expect(parkedAfterRemove.bots['boss-limin']?.reason).toBe('account_removed')
      const liveAfterPark = JSON.parse(await fs.readFile(botsJsonPath, 'utf8')) as {
        bots: DshBotStoreRecord[]
      }
      expect(liveAfterPark.bots.some((b) => b.handle === 'boss-limin')).toBe(false)

      // 3. Disable `boss` platform -> reconciler parks BOTH @boss and @boss-wangqiang
      const disableRes = await reconcileBotVisibilityFiles({
        botsJsonPath,
        parkedBotsPath: host.accountBotService.getParkedBotsPath(),
        bindingsPath: host.accountBotService.getBindingsPath(),
        disabledPlatforms: ['boss']
      })
      expect(disableRes.parkedHandles.sort()).toEqual(['boss', 'boss-wangqiang'])

      // 4. Re-enable `boss` platform -> restores @boss + @boss-wangqiang, NEVER resurrects `account_removed` @boss-limin!
      const enableRes = await reconcileBotVisibilityFiles({
        botsJsonPath,
        parkedBotsPath: host.accountBotService.getParkedBotsPath(),
        bindingsPath: host.accountBotService.getBindingsPath(),
        disabledPlatforms: []
      })
      expect(enableRes.restoredHandles.sort()).toEqual(['boss', 'boss-wangqiang'])
      const liveAfterEnable = JSON.parse(await fs.readFile(botsJsonPath, 'utf8')) as {
        bots: DshBotStoreRecord[]
      }
      expect(liveAfterEnable.bots.some((b) => b.handle === 'boss-limin')).toBe(false)

      // 5. Re-add slot-2 -> re-provisioning restores parked @boss-limin with original botId
      await host.configStore.addChannelAccountSlot('boss', { accountId: 'slot-2', label: '李敏' })
      const restored = await host.accountBotService.provisionBotForAccount({
        platform: 'boss',
        accountId: 'slot-2'
      })
      expect(restored.action).toBe('restored')
      expect(restored.bot.handle).toBe('boss-limin')

      // 6. Remove slot-3 with explicit botAction='delete' -> calls /__dsh_bots/delete & retires @boss-wangqiang
      const delHard = await host.httpRouter.handleRequest({
        method: 'DELETE',
        path: '/api/recruiting/channels/boss/accounts/slot-3',
        query: { botAction: 'delete' }
      })
      expect(delHard.status).toBe(200)
      expect(calls.some((c) => c.url.endsWith('/__dsh_bots/delete'))).toBe(true)

      // 7. New slot named 王强 MUST NOT reuse retired handle `boss-wangqiang`!
      const recreateRes = await host.httpRouter.handleRequest({
        method: 'POST',
        path: '/api/recruiting/channels/boss/accounts',
        body: { label: '王强', autoCreateBot: true }
      })
      const nextBot = ((recreateRes.body as Record<string, unknown>).botProvision as Record<string, unknown>)
        .bot as Record<string, unknown>
      expect(nextBot.handle).toBe('boss-wangqiang-2')
    } finally {
      host.dispose()
    }
  })

  it('E-380-08: @zp tool provision, @xs 59/59 deny parity, blocker watcher, and round hygiene support dedicated secondary bots', async () => {
    const tmp = await makeTempDir('item380-e08-')
    const hrWorkspace = path.join(tmp, 'workspace')
    const stateRoot = path.join(tmp, 'state')
    const { dshHome, botsCacheDir, botsJsonPath } = await seedBotsEnvironment(tmp, [
      { id: 'bot-zp', name: '招聘总控', handle: 'zp', role: 'primary', sessionId: 'sess-zp' },
      { id: 'bot-boss', name: 'BOSS·陈帆', handle: 'boss', role: 'bot', team: 'team', sessionId: 'sess-boss' },
      { id: 'bot-xs', name: '销售提成专员', handle: 'xs', role: 'bot', sessionId: 'sess-xs' }
    ])

    const host = createRecruitingHostPlugin({
      hrWorkspace,
      platformStateRoot: stateRoot,
      commissionOptions: { dshHome },
      botVisibilityOptions: { botsJsonPath },
      blockerWatcherOptions: { botsCacheDir },
      roundHygieneOptions: { botsCacheDir },
      accountBotOptions: { dshHome, botsJsonPath }
    })

    try {
      // 1. @xs 59/59 parity check across ALL_RECRUITING_TOOL_NAMES, compiled tools, and ensureCommissionBot
      expect(ALL_RECRUITING_TOOL_NAMES).toHaveLength(59)
      expect(ALL_RECRUITING_TOOL_NAMES).toContain(ACCOUNT_BOT_PROVISION_TOOL_NAME)
      const compiled = createRecruitingDshTools(host, {
        defineTool: (opts) => ({ ...opts, kind: 'tool' }) as never,
        ToolArgsError: class extends Error {}
      })
      expect(compiled).toHaveLength(59)

      const ensured = await host.commissionRuntimeManager.ensureCommissionBot()
      expect(ensured.deniedToolCount).toBe(59)

      // Verify setup-recruiting-bots.mjs & bootstrap-hr-desktop.mjs include the 59th tool
      const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', '..', '..')
      const setupSrc = fsSync.readFileSync(path.join(repoRoot, 'scripts', 'setup-recruiting-bots.mjs'), 'utf8')
      const bootSrc = fsSync.readFileSync(path.join(repoRoot, 'scripts', 'bootstrap-hr-desktop.mjs'), 'utf8')
      expect(setupSrc).toContain(ACCOUNT_BOT_PROVISION_TOOL_NAME)
      expect(bootSrc).toContain(ACCOUNT_BOT_PROVISION_TOOL_NAME)

      // 2. Create secondary slot & test @zp invoking recruit_account_bot_provision
      await host.configStore.addChannelAccountSlot('boss', { label: '李敏' })

      // Non-@zp (@xs, @boss, HM, scheduled turn) must be HARD DENIED
      await expect(
        host.toolRegistry.invokeTool(
          ACCOUNT_BOT_PROVISION_TOOL_NAME,
          { platform: 'boss' },
          { sessionId: 'sess-xs' }
        )
      ).rejects.toMatchObject({ code: 'COMMISSION_RECRUITING_TOOL_FORBIDDEN' })

      await expect(
        host.toolRegistry.invokeTool(
          ACCOUNT_BOT_PROVISION_TOOL_NAME,
          { platform: 'boss' },
          { sessionId: 'sess-boss' }
        )
      ).rejects.toMatchObject({ code: 'ZP_ONLY_TOOL_FORBIDDEN' })

      await expect(
        host.toolRegistry.invokeTool(
          ACCOUNT_BOT_PROVISION_TOOL_NAME,
          { platform: 'boss' },
          { sessionId: 'sess-zp', isDingTalkHmSession: true }
        )
      ).rejects.toMatchObject({ code: 'DINGTALK_HM_CHIEF_OF_STAFF_FORBIDDEN' })

      await expect(
        host.toolRegistry.invokeTool(
          ACCOUNT_BOT_PROVISION_TOOL_NAME,
          { platform: 'boss' },
          { sessionId: 'sess-zp', isAutomatedTurn: true }
        )
      ).rejects.toMatchObject({ code: 'SCHEDULED_TURN_MUTATION_FORBIDDEN' })

      // @zp direct HR turn SUCCEEDS
      const zpProv = (await host.toolRegistry.invokeTool(
        ACCOUNT_BOT_PROVISION_TOOL_NAME,
        { platform: 'boss' },
        { sessionId: 'sess-zp' }
      )) as Record<string, unknown>
      expect(zpProv.ok).toBe(true)
      expect((zpProv.created as unknown[]).length).toBe(1)

      // 3. recruit_channel_accounts includes `bot` summary per slot
      const accRes = (await host.toolRegistry.invokeTool('recruit_channel_accounts', {
        platform: 'boss'
      })) as { slots: Array<{ accountId: string; bot?: { handle: string; status: string } | null }> }
      const slot2 = accRes.slots.find((s) => s.accountId === 'slot-2')
      expect(slot2?.bot?.handle).toBe('boss-limin')
      expect(slot2?.bot?.status).toBe('bound')

      // 4. SpecialistBlockerWatcher & RoundHygieneSupervisor recognize @boss-limin tickets!
      await host.blockerWatcher.initializeBaseline()
      const liveDoc = JSON.parse(await fs.readFile(botsJsonPath, 'utf8')) as {
        bots: DshBotStoreRecord[]
      }
      const liminBot = liveDoc.bots.find((b) => b.handle === 'boss-limin')!
      // Touch bots.json mtime forward by 10ms so watcher cache reloads the newly provisioned bot cleanly
      const futureTime = new Date(Date.now() + 2000)
      await fs.utimes(botsJsonPath, futureTime, futureTime)
      await fs.writeFile(
        path.join(botsCacheDir, 'tickets.json'),
        JSON.stringify({
          tickets: [
            {
              id: 't-limin-1',
              botId: liminBot.id,
              title: '李敏 BOSS 寻聘',
              createdAt: Date.now() - 10_000,
              updatedAt: Date.now() + 5_000,
              lastHumanAt: 0,
              lastRequesterAt: 0,
              reports: [
                {
                  at: Date.now() + 5_000,
                  status: 'blocked',
                  text: '触发滑块验证，请人工扫码确认'
                }
              ]
            }
          ]
        }),
        'utf8'
      )

      await host.blockerWatcher.scanTicketsOnce()
      const alerts = host.blockerWatcher.listActiveAlerts()
      const liminAlert = alerts.find((a) => a.ticketId === 't-limin-1')
      expect(liminAlert).toBeTruthy()
      expect(liminAlert?.platform).toBe('boss')
      expect(liminAlert?.accountSlotId).toBe('slot-2')
      expect(liminAlert?.accountLabel).toBe('李敏')
      expect(liminAlert?.specialistHandle).toBe('boss-limin')

      const overview = await host.roundHygieneSupervisor.getOpsOverview({ platform: 'boss' })
      const openTicket = overview.openTickets.find((t) => t.ticketId === 't-limin-1')
      expect(openTicket).toBeTruthy()
      expect(openTicket?.botHandle).toBe('boss-limin')
      expect(openTicket?.accountId).toBe('slot-2')
    } finally {
      host.dispose()
    }
  })
})

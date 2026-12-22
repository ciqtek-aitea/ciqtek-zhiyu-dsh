import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it } from 'vitest'
import { createRecruitingHostPlugin } from '../src/host/index.js'
import {
  computeBossChatMqttProtocolHash,
  ensureBossChatCoexistenceReceiptForSlot,
  reverifyBossChatCoexistenceReceiptForSlot
} from '../src/host/services/boss-coexistence-receipt.js'
import { inspectBossSessionProbeRiskFiles } from '../src/host/services/channel-coordinator.js'
import { ChannelBrowserTab } from '../src/client/components/ChannelBrowserTab.js'
import type { RecruitingApiClient } from '../src/client/api-client.js'
import type { BrowserSessionSnapshot, ChannelSessionStatus } from '../src/shared/types.js'

const tempDirs: string[] = []

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

async function writeJson0600(filePath: string, payload: unknown): Promise<string> {
  await fs.mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 })
  const raw = `${JSON.stringify(payload, null, 2)}\n`
  await fs.writeFile(filePath, raw, { encoding: 'utf8', mode: 0o600 })
  return createHash('sha256').update(raw).digest('hex')
}

function makeBossSnap(tag: string): BrowserSessionSnapshot {
  return {
    url: 'https://www.zhipin.com/web/chat/index',
    userAgent: 'Mozilla/5.0 Chrome/134.0.0.0 Safari/537.36',
    cookies: [
      { name: 'wt2', value: `fake-wt2-${tag}`, domain: '.zhipin.com', path: '/' },
      { name: 'zp_stoken', value: `fake-stoken-${tag}`, domain: '.zhipin.com', path: '/' }
    ]
  }
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
})

describe('Item #558 Section 5: BOSS auth-expiry single-click recovery, zero pollution, late-risk precedence & coexistence re-verification', () => {
  it('S5-1 (controlled 1-click recovery + single onPlatformRecovered + restart persistence + re-expiry + background auto-sync refusal)', async () => {
    const root = await makeTempDir('boss-e6457-good-')
    const stateRoot = path.join(root, 'state')
    const bossDir = path.join(stateRoot, 'boss-operations')
    const sessionPath = path.join(bossDir, 'session.json')
    const stopPath = path.join(bossDir, 'platform-stop.json')
    const observedAt = '2026-12-22T01:00:00.000Z'

    await writeJson0600(path.join(root, '招聘配置', 'boss', '当前配置.json'), {
      workspaceId: 'ws-boss-owner',
      account: { expectedUserId: '777771', label: '测试主号' },
      runtime: { sessionCache: sessionPath }
    })
    await writeJson0600(sessionPath, {
      source: 'dsh-browser-oneway-sync',
      updatedAt: '2026-12-21T23:00:00.000Z',
      cookie: 'wt2=fake-wt2-old; zp_stoken=fake-stoken-old',
      userAgent: 'Mozilla/5.0'
    })
    const stopHash = await writeJson0600(stopPath, {
      signal: 'BOSS_SESSION_INVALID',
      source: 'api',
      observedAt,
      reviewAfter: null,
      automaticResume: false,
      recoveryAction: 'relogin-qr-required'
    })

    const whoamiCalls: Array<{ args: string[]; slotKey?: string; stateRoot?: string }> = []
    const host = createRecruitingHostPlugin({
      hrWorkspace: root,
      platformStateRoot: stateRoot,
      platformSessionPaths: { boss: sessionPath },
      recruitingSkillsPath: path.join(root, 'dummy-skills'),
      secretStoreOptions: { mode: 'memory' },
      skipMobileBridge: true,
      handoverCooldownRangeMs: [0, 0],
      isPidAlive: () => false,
      commissionOptions: { homeDir: root },
      cliExecutor: async ({ args, env }) => {
        if (args[1] === 'whoami') {
          whoamiCalls.push({
            args: args.slice(1),
            slotKey: env.RECRUITING_SLOT_KEY,
            stateRoot: env.RECRUITING_STATE_ROOT
          })
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              ok: true,
              status: 'succeeded',
              command: 'whoami',
              data: {
                identity: { userId: '777771', userName: '测试招聘官' },
                accountName: '测试招聘官',
                probedSessionStop: true,
                platformStopPreserved: true,
                stopCategory: 'session_expired',
                observedStopHash: stopHash,
                stopFileFingerprint: stopHash,
                observedRecordedAt: observedAt,
                slotKey: 'boss:default',
                stateRoot: env.RECRUITING_STATE_ROOT
              }
            }),
            stderr: ''
          }
        }
        return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: {} }), stderr: '' }
      }
    })

    try {
      let recoveredEvents = 0
      const origMark = host.blockerWatcher.markPlatformRecovered.bind(host.blockerWatcher)
      host.blockerWatcher.markPlatformRecovered = (...args) => {
        recoveredEvents += 1
        return origMark(...args)
      }

      await host.coordinator.hydrateFromExistingSession('boss')
      const hydrated = host.coordinator.getStatus('boss')
      expect(hydrated.state).toBe('intervention_required')
      expect(hydrated.interventionCode).toBe('BOSS_SESSION_INVALID')
      expect(hydrated.interventionReason).not.toMatch(/recruit-boss|platform-stop\.json|--probe-session-stop/i)

      // SSR UI check: auth-expiry renders `⚠ 登录失效` (NOT `⚠ 风控暂停`) & `已登录，重新核验` (NO raw CLI!)
      const mockClient: RecruitingApiClient = {
        getChannels: async () => ({ descriptors: [], statuses: [hydrated], disabledPlatforms: [] }),
        syncChannelSnapshot: async () => hydrated,
        switchChannelMode: async () => hydrated
      } as unknown as RecruitingApiClient
      const html = renderToStaticMarkup(
        createElement(ChannelBrowserTab, {
          apiClient: mockClient,
          singlePlatform: 'boss',
          initialSlotsByPlatform: {
            boss: [
              {
                platform: 'boss',
                accountId: 'default',
                slotKey: 'boss:default',
                label: '主账号',
                isDefault: true,
                partition: 'persist:recruiting-boss',
                workspaceDir: root,
                sessionPath,
                stateRoot: bossDir,
                state: hydrated.state,
                accountName: null,
                remoteAccountId: null,
                companyName: null,
                isAiRunning: false,
                hasHold: true,
                status: hydrated
              }
            ]
          }
        })
      )
      // Owner subtraction check: renders concise notice + `@zp` chat recovery guidance with NO forced page-click button and NO raw CLI jargon
      expect(html).toContain('⚠ 登录失效')
      expect(html).not.toContain('⚠ 风控暂停')
      expect(html).not.toContain('boss-intervention-resume-btn')
      expect(html).not.toContain('已登录，重新核验')
      expect(html).not.toContain('处理完成，继续 AI')
      expect(html).toContain('@zp')
      expect(html).not.toContain('recruit-boss')

      // 1. Background auto-refresh (`mode=auto`) MUST NOT initiate BOSS recovery (0 whoami, disk=old)!
      const autoRes = await host.httpRouter.handleRequest({
        method: 'POST',
        path: '/api/recruiting/channels/boss/sync-snapshot',
        query: { mode: 'auto' },
        body: makeBossSnap('auto-bg')
      })
      expect(autoRes.status).toBe(200)
      expect((autoRes.body as { data: ChannelSessionStatus }).data.state).toBe('intervention_required')
      expect(whoamiCalls).toHaveLength(0)
      expect(await fs.readFile(sessionPath, 'utf8')).toContain('fake-wt2-old')

      // 2. User-initiated click -> ONE single `sync-snapshot` -> EXACTLY 1 `whoami --probe-session-stop`,
      //    passes explicit RECRUITING_SLOT_KEY & RECRUITING_STATE_ROOT, archives stop, emits recovery ONCE!
      const syncRes = await host.httpRouter.handleRequest({
        method: 'POST',
        path: '/api/recruiting/channels/boss/sync-snapshot',
        body: makeBossSnap('new-valid')
      })
      expect(syncRes.status).toBe(200)
      const recovered = (syncRes.body as { data: ChannelSessionStatus }).data
      expect(recovered.state).toBe('human_gui')
      expect(recovered.accountId).toBe('777771')
      expect(recovered.interventionKind).toBeNull()
      expect(whoamiCalls).toHaveLength(1)
      expect(whoamiCalls[0]?.args).toContain('--probe-session-stop')
      expect(whoamiCalls[0]?.slotKey).toBe('boss:default')
      expect(whoamiCalls[0]?.stateRoot).toBeTruthy()
      expect(recoveredEvents).toBe(1)
      expect(await fs.readFile(sessionPath, 'utf8')).toContain('fake-wt2-new-valid')
      expect(await fs.access(stopPath).then(() => true, () => false)).toBe(false)

      // 3. Restart persistence: fresh host hydrates cleanly into `human_gui` without resurrecting expired stop!
      const hostAfterRestart = createRecruitingHostPlugin({
        hrWorkspace: root,
        platformStateRoot: stateRoot,
        platformSessionPaths: { boss: sessionPath },
        recruitingSkillsPath: path.join(root, 'dummy-skills'),
        secretStoreOptions: { mode: 'memory' },
        skipMobileBridge: true,
        isPidAlive: () => false,
        commissionOptions: { homeDir: root },
        cliExecutor: async () => ({ exitCode: 0, stdout: JSON.stringify({ ok: true, data: {} }), stderr: '' })
      })
      try {
        await hostAfterRestart.coordinator.hydrateFromExistingSession('boss')
        expect(hostAfterRestart.coordinator.getStatus('boss').state).toBe('human_gui')

        // 4. Genuine re-expiry: fresh 401 stop on disk re-enters intervention_required on refresh!
        await writeJson0600(stopPath, {
          signal: 'BOSS_SESSION_INVALID',
          source: 'api',
          observedAt: '2026-12-22T02:00:00.000Z',
          automaticResume: false
        })
        await hostAfterRestart.coordinator.refreshResidualLockWarnings({ force: true, platforms: ['boss'] })
        expect(hostAfterRestart.coordinator.getStatus('boss').state).toBe('intervention_required')
        expect(hostAfterRestart.coordinator.getStatus('boss').interventionCode).toBe('BOSS_SESSION_INVALID')
      } finally {
        hostAfterRestart.dispose()
      }
    } finally {
      host.dispose()
    }
  })

  it('S5-2 (zero disk/memory pollution on plain sync, empty id, wrong id, mid-probe late risk, stop change & un-upgraded upstream)', async () => {
    const scenarios = [
      'plain-sync-no-proof',
      'empty-identity',
      'wrong-account',
      'mid-probe-late-risk',
      'mid-probe-stop-changed',
      'unsupported-upstream'
    ] as const

    for (const scenario of scenarios) {
      const root = await makeTempDir(`boss-e6457-${scenario}-`)
      const stateRoot = path.join(root, 'state')
      const bossDir = path.join(stateRoot, 'boss-operations')
      const sessionPath = path.join(bossDir, 'session.json')
      const stopPath = path.join(bossDir, 'platform-stop.json')
      const observedAt = '2026-12-22T01:00:00.000Z'

      await writeJson0600(path.join(root, '招聘配置', 'boss', '当前配置.json'), {
        workspaceId: 'ws-boss-neg',
        account: { expectedUserId: '777771', label: '原主号' },
        runtime: { sessionCache: sessionPath }
      })
      await writeJson0600(sessionPath, {
        source: 'dsh-browser-oneway-sync',
        updatedAt: '2026-12-21T23:00:00.000Z',
        cookie: 'wt2=fake-wt2-old; zp_stoken=fake-stoken-old',
        userAgent: 'Mozilla/5.0'
      })
      const stopHash = await writeJson0600(stopPath, {
        signal: 'BOSS_SESSION_INVALID',
        source: 'api',
        observedAt,
        reviewAfter: null,
        automaticResume: false,
        recoveryAction: 'relogin-qr-required'
      })
      const stopBefore = await fs.readFile(stopPath, 'utf8')
      const sessionBefore = await fs.readFile(sessionPath, 'utf8')

      const host = createRecruitingHostPlugin({
        hrWorkspace: root,
        platformStateRoot: stateRoot,
        platformSessionPaths: { boss: sessionPath },
        recruitingSkillsPath: path.join(root, 'dummy-skills'),
        secretStoreOptions: { mode: 'memory' },
        skipMobileBridge: true,
        handoverCooldownRangeMs: [0, 0],
        isPidAlive: () => false,
        commissionOptions: { homeDir: root },
        cliExecutor: async ({ args, env }) => {
          if (args[1] !== 'whoami') {
            return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: {} }), stderr: '' }
          }
          if (scenario === 'unsupported-upstream') {
            return {
              exitCode: 1,
              stdout: JSON.stringify({
                ok: false,
                error: { code: 'UNKNOWN_OPTION', message: 'unknown option --probe-session-stop' }
              }),
              stderr: 'unknown option --probe-session-stop'
            }
          }
          if (scenario === 'plain-sync-no-proof') {
            return {
              exitCode: 0,
              stdout: JSON.stringify({ ok: true, data: { accountId: '777771', accountName: '原主号' } }),
              stderr: ''
            }
          }
          if (scenario === 'empty-identity') {
            return {
              exitCode: 0,
              stdout: JSON.stringify({
                ok: true,
                data: {
                  probedSessionStop: true,
                  platformStopPreserved: true,
                  stopCategory: 'session_expired',
                  observedStopHash: stopHash,
                  stopFileFingerprint: stopHash,
                  observedRecordedAt: observedAt,
                  slotKey: 'boss:default',
                  stateRoot: env.RECRUITING_STATE_ROOT
                }
              }),
              stderr: ''
            }
          }
          if (scenario === 'wrong-account') {
            return {
              exitCode: 0,
              stdout: JSON.stringify({
                ok: true,
                data: {
                  identity: { userId: '999992', userName: '他人号' },
                  accountName: '他人号',
                  probedSessionStop: true,
                  platformStopPreserved: true,
                  stopCategory: 'session_expired',
                  observedStopHash: stopHash,
                  stopFileFingerprint: stopHash,
                  observedRecordedAt: observedAt,
                  slotKey: 'boss:default',
                  stateRoot: env.RECRUITING_STATE_ROOT
                }
              }),
              stderr: ''
            }
          }
          if (scenario === 'mid-probe-late-risk') {
            // Simulate late-arriving `session-probe-risk-<stopHash>.json` written during probe!
            await writeJson0600(path.join(bossDir, `session-probe-risk-${stopHash}.json`), {
              signal: 'BOSS_RISK_CONFIRMATION_REQUIRED',
              automaticResume: false
            })
            return {
              exitCode: 0,
              stdout: JSON.stringify({
                ok: true,
                data: {
                  identity: { userId: '777771', userName: '原主号' },
                  accountName: '原主号',
                  probedSessionStop: true,
                  platformStopPreserved: true,
                  stopCategory: 'session_expired',
                  observedStopHash: stopHash,
                  stopFileFingerprint: stopHash,
                  observedRecordedAt: observedAt,
                  slotKey: 'boss:default',
                  stateRoot: env.RECRUITING_STATE_ROOT
                }
              }),
              stderr: ''
            }
          }
          // mid-probe-stop-changed
          await writeJson0600(stopPath, {
            signal: 'BOSS_RISK_CONFIRMATION_REQUIRED',
            source: 'api',
            observedAt: '2026-12-22T01:05:00.000Z',
            automaticResume: false
          })
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              ok: true,
              data: {
                identity: { userId: '777771', userName: '原主号' },
                accountName: '原主号',
                probedSessionStop: true,
                platformStopPreserved: true,
                stopCategory: 'session_expired',
                observedStopHash: stopHash,
                stopFileFingerprint: stopHash,
                observedRecordedAt: observedAt,
                slotKey: 'boss:default',
                stateRoot: env.RECRUITING_STATE_ROOT
              }
            }),
            stderr: ''
          }
        }
      })

      try {
        await host.coordinator.hydrateFromExistingSession('boss')
        const res = await host.httpRouter.handleRequest({
          method: 'POST',
          path: '/api/recruiting/channels/boss/sync-snapshot',
          body: makeBossSnap(`bad-${scenario}`)
        })
        if (scenario === 'wrong-account') {
          expect(res.status).toBe(409)
          expect((res.body as { error?: { code?: string } }).error?.code).toBe('LOGIN_IDENTITY_MISMATCH')
        } else {
          expect(host.coordinator.getStatus('boss').state).toBe('intervention_required')
        }
        // CRITICAL: session.json MUST be restored byte-for-byte (`disk=old`), NEVER polluted!
        expect(await fs.readFile(sessionPath, 'utf8')).toBe(sessionBefore)
        if (scenario !== 'mid-probe-stop-changed') {
          expect(await fs.readFile(stopPath, 'utf8')).toBe(stopBefore)
        }
        // Direct `enterAiMode` MUST also stay blocked while stop/risk exists!
        const modeRes = await host.httpRouter.handleRequest({
          method: 'POST',
          path: '/api/recruiting/channels/boss/mode',
          body: { mode: 'resume_after_intervention' }
        })
        if (modeRes.status === 200) {
          expect((modeRes.body as { data?: ChannelSessionStatus }).data?.state).toBe('intervention_required')
        }
        expect(host.coordinator.getStatus('boss').state).not.toBe('ai_running')

        if (scenario === 'mid-probe-late-risk') {
          const riskInspect = await inspectBossSessionProbeRiskFiles([bossDir], stopHash)
          expect(riskInspect.riskPresent).toBe(true)
          expect(host.coordinator.getStatus('boss').interventionCode).toBe('BOSS_RISK_CONFIRMATION_REQUIRED')
          // After restart, late risk record MUST STILL hydrate as risk hold!
          const restartHost = createRecruitingHostPlugin({
            hrWorkspace: root,
            platformStateRoot: stateRoot,
            platformSessionPaths: { boss: sessionPath },
            recruitingSkillsPath: path.join(root, 'dummy-skills'),
            secretStoreOptions: { mode: 'memory' },
            skipMobileBridge: true,
            isPidAlive: () => false,
            commissionOptions: { homeDir: root },
            cliExecutor: async () => ({ exitCode: 0, stdout: JSON.stringify({ ok: true, data: {} }), stderr: '' })
          })
          try {
            await restartHost.coordinator.hydrateFromExistingSession('boss')
            const afterRestart = restartHost.coordinator.getStatus('boss')
            expect(afterRestart.state).toBe('intervention_required')
            expect(afterRestart.interventionCode).toBe('BOSS_RISK_CONFIRMATION_REQUIRED')
            expect(afterRestart.workspaceWarning?.isRiskHold).toBe(true)
          } finally {
            restartHost.dispose()
          }
        }
      } finally {
        host.dispose()
      }
    }
  })

  it('S5-3 (Supplychain 2-slot coexistence offline 3-step proof: Block -> Refuse under risk/lock -> Audited Reverify -> Recover without touching sibling)', async () => {
    const root = await makeTempDir('boss-supplychain-coex-')
    const stateRoot = path.join(root, 'state')
    const skillsDir = path.join(root, 'skills')
    const mqttFile = path.join(skillsDir, 'packages', 'boss', 'protocol', 'scripts', 'boss', 'lib', 'chat-mqtt.mjs')
    await fs.mkdir(path.dirname(mqttFile), { recursive: true })
    await fs.writeFile(mqttFile, '// synthetic baseline mqtt fixture\n', 'utf8')
    const allowlist = new Set([(await computeBossChatMqttProtocolHash(skillsDir)).sha256!])

    const defaultStateDir = path.join(stateRoot, 'boss-operations')
    const slot2StateDir = path.join(stateRoot, 'boss-operations-slot-2')
    const healthySiblingDir = path.join(stateRoot, 'boss-operations-slot-3')
    await fs.mkdir(defaultStateDir, { recursive: true, mode: 0o700 })
    await fs.mkdir(slot2StateDir, { recursive: true, mode: 0o700 })
    await fs.mkdir(healthySiblingDir, { recursive: true, mode: 0o700 })

    // Provision a healthy sibling slot-3 receipt to prove ZERO side effects on sibling slots!
    const siblingProv = await ensureBossChatCoexistenceReceiptForSlot({
      stateRoot: healthySiblingDir,
      slotKey: 'boss:slot-3',
      userId: '300003',
      expectedUserId: '300003',
      recruitingSkillsPath: skillsDir,
      allowlist,
      receiptMode: 'baseline_allowlist',
      requireExplicitSlotKey: true
    })
    expect(siblingProv.ok).toBe(true)
    const siblingReceiptBefore = await fs.readFile(
      path.join(healthySiblingDir, 'chat-coexistence-verification.json'),
      'utf8'
    )

    // Seed Supplychain Slot 1 (`boss:default`, legacy receipt MISSING `slotKey`)
    // and Slot 2 (`boss:slot-2`, legacy receipt MIS-BOUND to `slotKey: 'boss:default'`)!
    const defaultReceiptPath = path.join(defaultStateDir, 'chat-coexistence-verification.json')
    const slot2ReceiptPath = path.join(slot2StateDir, 'chat-coexistence-verification.json')
    await writeJson0600(defaultReceiptPath, {
      userId: '100001',
      liveSlotVerified: true,
      requestId: 'legacy-default-no-slotkey'
    })
    await writeJson0600(slot2ReceiptPath, {
      userId: '200002',
      slotKey: 'boss:default',
      liveSlotVerified: true,
      requestId: 'legacy-slot2-wrong-slotkey'
    })
    const defaultReceiptRawBefore = await fs.readFile(defaultReceiptPath, 'utf8')
    const slot2ReceiptRawBefore = await fs.readFile(slot2ReceiptPath, 'utf8')

    // Step 1: Normal `ensure` MUST block BOTH mismatched slots and preserve old bytes 100% untouched!
    const blockDefault = await ensureBossChatCoexistenceReceiptForSlot({
      stateRoot: defaultStateDir,
      slotKey: 'boss:default',
      userId: '100001',
      expectedUserId: '100001',
      recruitingSkillsPath: skillsDir,
      allowlist,
      receiptMode: 'baseline_allowlist',
      requireExplicitSlotKey: true
    })
    expect(blockDefault.ok).toBe(false)
    expect(blockDefault.reason).toBe('SLOT_KEY_MISMATCH')
    expect(await fs.readFile(defaultReceiptPath, 'utf8')).toBe(defaultReceiptRawBefore)

    const blockSlot2 = await ensureBossChatCoexistenceReceiptForSlot({
      stateRoot: slot2StateDir,
      slotKey: 'boss:slot-2',
      userId: '200002',
      expectedUserId: '200002',
      recruitingSkillsPath: skillsDir,
      allowlist,
      receiptMode: 'baseline_allowlist',
      requireExplicitSlotKey: true
    })
    expect(blockSlot2.ok).toBe(false)
    expect(blockSlot2.reason).toBe('SLOT_KEY_MISMATCH')
    expect(await fs.readFile(slot2ReceiptPath, 'utf8')).toBe(slot2ReceiptRawBefore)

    // Step 2: Reverify MUST refuse while `platform-stop.json` or `account.lock` exists!
    await writeJson0600(path.join(slot2StateDir, 'platform-stop.json'), {
      signal: 'BOSS_RISK_CONFIRMATION_REQUIRED',
      automaticResume: false
    })
    const blockedByStop = await reverifyBossChatCoexistenceReceiptForSlot({
      stateRoot: slot2StateDir,
      slotKey: 'boss:slot-2',
      userId: '200002',
      expectedUserId: '200002',
      recruitingSkillsPath: skillsDir,
      allowlist,
      receiptMode: 'baseline_allowlist',
      requireExplicitSlotKey: true
    })
    expect(blockedByStop.ok).toBe(false)
    expect(blockedByStop.reason).toBe('PLATFORM_STOP_PRESENT')
    expect(await fs.readFile(slot2ReceiptPath, 'utf8')).toBe(slot2ReceiptRawBefore)
    await fs.unlink(path.join(slot2StateDir, 'platform-stop.json'))

    // Step 3: Clean audited reverify on BOTH slots -> archives old bytes into resolved/, writes audit,
    // issues slot-bound receipt (WITHOUT forging liveSlotSelfTested), passes normal `ensure`, sibling untouched!
    for (const [slotKey, userId, stDir, receiptPath, oldRaw] of [
      ['boss:default', '100001', defaultStateDir, defaultReceiptPath, defaultReceiptRawBefore],
      ['boss:slot-2', '200002', slot2StateDir, slot2ReceiptPath, slot2ReceiptRawBefore]
    ] as const) {
      const rev = await reverifyBossChatCoexistenceReceiptForSlot({
        stateRoot: stDir,
        slotKey,
        userId,
        expectedUserId: userId,
        recruitingSkillsPath: skillsDir,
        allowlist,
        receiptMode: 'baseline_allowlist',
        requireExplicitSlotKey: true,
        reason: 'supplychain-offline-3step-proof'
      })
      expect(rev.ok).toBe(true)
      expect(rev.archivedReceiptPath).toBeTruthy()
      expect(rev.auditRecordPath).toBeTruthy()
      expect(await fs.readFile(rev.archivedReceiptPath!, 'utf8')).toBe(oldRaw)
      const freshReceipt = JSON.parse(await fs.readFile(receiptPath, 'utf8')) as Record<string, unknown>
      expect(freshReceipt.slotKey).toBe(slotKey)
      expect(freshReceipt.userId).toBe(userId)
      expect(freshReceipt.liveSlotSelfTested).toBe(false)

      const postEnsure = await ensureBossChatCoexistenceReceiptForSlot({
        stateRoot: stDir,
        slotKey,
        userId,
        expectedUserId: userId,
        recruitingSkillsPath: skillsDir,
        allowlist,
        receiptMode: 'baseline_allowlist',
        requireExplicitSlotKey: true
      })
      expect(postEnsure.ok).toBe(true)
      expect(postEnsure.status).toBe('already_valid')
    }

    // Sibling slot-3 untouched byte-for-byte!
    expect(
      await fs.readFile(path.join(healthySiblingDir, 'chat-coexistence-verification.json'), 'utf8')
    ).toBe(siblingReceiptBefore)
  })
})

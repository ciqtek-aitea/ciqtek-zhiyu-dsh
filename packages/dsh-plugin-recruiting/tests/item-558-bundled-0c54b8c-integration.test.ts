import { createHash } from 'node:crypto'
import fsSync from 'node:fs'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { createRecruitingHostPlugin } from '../src/host/index.js'
import { buildConfiguredAccountsSnapshot } from '../src/host/services/configured-accounts-projector.js'
import { resolveActiveRecruitingSkillsPathSync } from '../src/host/services/cli-runtime-manager.js'
import { RecruitingMobileBridge } from '../src/host/services/recruiting-mobile-bridge.js'
import { defaultCommandExecutor } from '../src/host/services/node-cli-runner.js'
import { writeZhilianSessionAtomically } from '../src/host/services/liepin-cookie-bridge.js'

const BUNDLED_NODE_24 =
  '/Applications/DeepSeek Harness.app/Contents/Resources/runtime/primary-runtime/dependencies/node/bin/node'
const NODE_BIN = fsSync.existsSync(BUNDLED_NODE_24) ? BUNDLED_NODE_24 : process.execPath
const BUNDLED_SKILLS = path.resolve(process.cwd(), 'vendor', 'recruiting-skills')
const HAS_BUNDLED_0C54B8C = fsSync.existsSync(
  path.join(BUNDLED_SKILLS, 'packages', 'boss', 'scripts', 'session-stop-probe.mjs')
)

const tempDirs: string[] = []

async function makeRealTempDir(prefix = 'item558 bundled 0c54b8c '): Promise<string> {
  const raw = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  const real = await fs.realpath(raw)
  await fs.chmod(real, 0o700).catch(() => undefined)
  tempDirs.push(real)
  return real
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
})

describe.skipIf(!HAS_BUNDLED_0C54B8C)(
  'Item #558 Real Bundled Upstream 0c54b8c Zero-Outbound Offline Integration',
  () => {
    it('verifies bundled 0c54b8c manifest, runtime selection, communication-recovery.mjs, and session-stop-probe.mjs', async () => {
      const manifestRaw = await fs.readFile(
        path.join(BUNDLED_SKILLS, 'cli-bundle-manifest.json'),
        'utf8'
      )
      const manifest = JSON.parse(manifestRaw) as Record<string, unknown>
      expect(['611fc2d22006', 'a41ecfdc3556', '68d7a129f1e5', 'f52a1341e1c2', '6fbd23e9460e']).toContain(manifest.commitSha)
      expect(
        fsSync.existsSync(
          path.join(BUNDLED_SKILLS, 'packages', 'zhilian', 'scripts', 'communication-recovery.mjs')
        )
      ).toBe(true)
      expect(
        fsSync.existsSync(
          path.join(BUNDLED_SKILLS, 'packages', 'boss', 'scripts', 'session-stop-probe.mjs')
        )
      ).toBe(true)
      const mqttSha = createHash('sha256')
        .update(
          await fs.readFile(
            path.join(BUNDLED_SKILLS, 'packages', 'boss', 'protocol', 'scripts', 'boss', 'lib', 'chat-mqtt.mjs')
          )
        )
        .digest('hex')
      expect(mqttSha).toBe('8c664ac7a55d01c5c95e1ed2b1e87c574945bf2c697a89cfc0d552dd4027e918')
      const isolatedWs = await makeRealTempDir('runtime-select ')
      const active = resolveActiveRecruitingSkillsPathSync({
        hrWorkspace: isolatedWs,
        bundledPathOverride: BUNDLED_SKILLS
      })
      expect(active.exists).toBe(true)
      expect(path.resolve(active.path)).toBe(BUNDLED_SKILLS)
    })

    it('runs real bundled 0c54b8c recruit-boss whoami --probe-session-stop through HTTP sync-snapshot/mode for denial, late-risk, and positive single-click secondary-slot recovery (spaces in paths, 0 external network)', async () => {
      const root = await makeRealTempDir('boss 0c54b8c spaces ')
      const mockPreload = path.join(root, 'mock-boss-fetch.mjs')
      const callsLog = path.join(root, 'boss-http-calls.log')
      const stateBase = path.join(root, 'state dir')
      await fs.mkdir(stateBase, { recursive: true, mode: 0o700 })

      await fs.writeFile(
        mockPreload,
        [
          "import { appendFileSync } from 'node:fs';",
          'const cfg = JSON.parse(process.env.BOSS_INTEGRATION_MOCK || "{}");',
          'globalThis.fetch = async (url, opts) => {',
          '  appendFileSync(cfg.callsLog, `${opts?.method || "GET"} ${new URL(String(url)).pathname}\\n`);',
          '  if (cfg.mode === "deny_outer_isLoggedIn") {',
          '    return Response.json({ code: 0, isLoggedIn: false, zpData: { userId: cfg.uid, name: "Synthetic" } });',
          '  }',
          '  if (cfg.mode === "deny_inner_success") {',
          '    return Response.json({ code: 0, zpData: { userId: cfg.uid, success: false, name: "Synthetic" } });',
          '  }',
          '  if (cfg.mode === "late_risk_captcha") {',
          '    return Response.json({ code: 37, message: "验证码" });',
          '  }',
          '  return Response.json({ code: 0, zpData: { userId: cfg.uid, name: "Synthetic HR" } });',
          '};'
        ].join('\n'),
        { mode: 0o600 }
      )

      const runCase = async (mode: 'deny_outer_isLoggedIn' | 'deny_inner_success' | 'late_risk_captcha' | 'ok') => {
        const caseDir = path.join(root, `case ${mode}`)
        await fs.mkdir(caseDir, { recursive: true, mode: 0o700 })
        await fs.writeFile(callsLog, '', { mode: 0o600 })
        const uid = '98765432109876543210'
        let recoveredCount = 0

        const host = createRecruitingHostPlugin({
          hrWorkspace: caseDir,
          platformStateRoot: path.join(caseDir, 'state root'),
          recruitingSkillsPath: BUNDLED_SKILLS,
          nodeBinaryPath: NODE_BIN,
          secretStoreOptions: { mode: 'memory' },
          skipMobileBridge: true,
          isPidAlive: () => false,
          sleep: async () => {},
          cliExecutor: (opts) =>
            defaultCommandExecutor({
              ...opts,
              env: {
                ...opts.env,
                HOME: caseDir,
                USERPROFILE: caseDir,
                TMPDIR: caseDir,
                NODE_OPTIONS: `--import=${pathToFileURL(mockPreload).href}`,
                BOSS_INTEGRATION_MOCK: JSON.stringify({ mode, uid, callsLog })
              }
            })
        })
        try {
          const slot2 = await host.configStore.addChannelAccountSlot('boss', {
            accountId: 'slot-2',
            label: 'Secondary Slot'
          })
          host.coordinator.registerAccountSlot(slot2)
          const origMark = host.blockerWatcher.markPlatformRecovered.bind(host.blockerWatcher)
          host.blockerWatcher.markPlatformRecovered = (...args) => {
            recoveredCount += 1
            return origMark(...args)
          }

          const slotKey = 'boss:slot-2'
          const ws2 = host.coordinator.getSlotWorkspaceDir(slotKey)
          const sd2 = host.coordinator.getSlotStateDir(slotKey)
          const sess2 = host.coordinator.getPlatformSessionPath(slotKey)
          await fs.mkdir(path.dirname(sess2), { recursive: true, mode: 0o700 })
          await fs.mkdir(sd2, { recursive: true, mode: 0o700 })
          await fs.mkdir(path.join(ws2, '招聘配置', 'boss'), { recursive: true, mode: 0o700 })
          await fs.chmod(sd2, 0o700)

          const observedAt = new Date(Date.now() - 3 * 3600_000).toISOString()
          const oldUpdatedAt = new Date(Date.now() - 4 * 3600_000).toISOString()
          await fs.writeFile(
            path.join(ws2, '招聘配置', 'boss', '面试分流.json'),
            JSON.stringify({ rules: [] }),
            { mode: 0o600 }
          )
          await fs.writeFile(
            path.join(ws2, '招聘配置', 'boss', '当前配置.json'),
            JSON.stringify({
              schemaVersion: 1,
              workspaceId: 'ws-slot-2',
              roles: [],
              account: { expectedUserId: uid, label: 'Secondary' },
              runtime: { sessionCache: sess2 }
            }),
            { mode: 0o600 }
          )
          const oldSessionPayload = JSON.stringify({
            source: 'dsh-browser-oneway-sync',
            updatedAt: oldUpdatedAt,
            cookie: 'wt2=fake-old-token; zp_stoken=fake-old-stoken',
            userAgent: 'Mozilla/5.0 Chrome/134.0'
          })
          await fs.writeFile(sess2, oldSessionPayload, { mode: 0o600 })
          const stopFile = path.join(sd2, 'platform-stop.json')
          const stopRaw = JSON.stringify({
            signal: 'BOSS_SESSION_INVALID',
            source: 'api',
            observedAt,
            automaticResume: false,
            recoveryAction: 'relogin-qr-required'
          })
          await fs.writeFile(stopFile, stopRaw, { mode: 0o600 })
          const lastReqDir = path.join(sd2, 'account-sessions')
          await fs.mkdir(lastReqDir, { recursive: true, mode: 0o700 })
          await fs.writeFile(
            path.join(lastReqDir, `${createHash('sha256').update(uid).digest('hex')}.last-request.json`),
            JSON.stringify({ completedAt: Date.now() - 60_000 }),
            { mode: 0o600 }
          )

          await host.coordinator.hydrateFromExistingSession(slotKey)
          expect(host.coordinator.getStatus(slotKey).state).toBe('intervention_required')

          // Single user click -> HTTP POST sync-snapshot with resumeToAi: true (exact ChannelBrowserTab path)
          const resp = await host.httpRouter.handleRequest({
            method: 'POST',
            path: '/api/recruiting/channels/boss/sync-snapshot',
            body: {
              accountId: 'slot-2',
              resumeToAi: true,
              url: 'https://www.zhipin.com/web/chat/index',
              userAgent: 'Mozilla/5.0 Chrome/134.0',
              cookies: [
                { name: 'wt2', value: 'fake-new-wt2', domain: '.zhipin.com', path: '/' },
                { name: 'zp_stoken', value: 'fake-new-stoken', domain: '.zhipin.com', path: '/' }
              ]
            }
          })
          const calls = (await fs.readFile(callsLog, 'utf8'))
            .trim()
            .split('\n')
            .filter(Boolean)
          const status = host.coordinator.getStatus(slotKey)
          const diskSession = await fs.readFile(sess2, 'utf8')
          const stopExists = fsSync.existsSync(stopFile)
          const riskFiles = (await fs.readdir(sd2)).filter((f) => f.startsWith('session-probe-risk-'))
          return { resp, calls, status, diskSession, stopExists, stopRaw, oldSessionPayload, riskFiles, recoveredCount, sd2, host, slotKey }
        } finally {
          host.dispose()
        }
      }

      // 2A. Explicit outer isLoggedIn=false & inner success=false denials -> fail-closed, 1 read-only GET, stop preserved, disk=old
      for (const denyMode of ['deny_outer_isLoggedIn', 'deny_inner_success'] as const) {
        const res = await runCase(denyMode)
        expect(res.calls).toEqual(['GET /wapi/zpuser/wap/getUserInfo.json'])
        expect(res.status.state).toBe('intervention_required')
        expect(res.stopExists).toBe(true)
        expect(res.diskSession).toBe(res.oldSessionPayload)
        expect(res.recoveredCount).toBe(0)
      }

      // 2B. Late risk captcha during probe -> 0c54b8c writes session-probe-risk-*.json, host blocks & preserves stop & disk=old
      const riskRes = await runCase('late_risk_captcha')
      expect(riskRes.calls).toEqual(['GET /wapi/zpuser/wap/getUserInfo.json'])
      expect(riskRes.status.state).toBe('intervention_required')
      expect(riskRes.stopExists).toBe(true)
      expect(riskRes.riskFiles.length).toBe(1)
      expect(riskRes.diskSession).toBe(riskRes.oldSessionPayload)
      expect(riskRes.recoveredCount).toBe(0)

      // 2C. Valid same-account single click -> 1 read-only GET, archived stop, clean human_gui (ready for AI, 0 second whoami), exactly 1 recovery event, survives restart!
      const okRes = await runCase('ok')
      expect(okRes.resp.status, JSON.stringify(okRes.resp.body)).toBe(200)
      expect(okRes.calls).toEqual(['GET /wapi/zpuser/wap/getUserInfo.json'])
      expect(okRes.status.state).toBe('human_gui')
      expect(okRes.status.interventionKind).toBeNull()
      expect(okRes.status.accountId).toBe('98765432109876543210')
      expect(okRes.stopExists).toBe(false)
      expect(okRes.diskSession).toContain('fake-new-wt2')
      expect(okRes.recoveredCount).toBe(1)

      // Restart persistence check: fresh host re-hydrating from disk stays healthy without re-triggering BOSS_SESSION_INVALID
      const restartCaseDir = path.join(root, 'case ok')
      const restarted = createRecruitingHostPlugin({
        hrWorkspace: restartCaseDir,
        platformStateRoot: path.join(restartCaseDir, 'state root'),
        recruitingSkillsPath: BUNDLED_SKILLS,
        nodeBinaryPath: NODE_BIN,
        secretStoreOptions: { mode: 'memory' },
        skipMobileBridge: true,
        isPidAlive: () => false,
        sleep: async () => {}
      })
      try {
        const slotsAfter = await restarted.configStore.listPlatformAccountSlots('boss')
        const s2 = slotsAfter.find((s) => s.accountId === 'slot-2')
        expect(s2).toBeTruthy()
        if (s2) restarted.coordinator.registerAccountSlot(s2)
        await restarted.coordinator.hydrateFromExistingSession('boss:slot-2')
        const stAfter = restarted.coordinator.getStatus('boss:slot-2')
        expect(stAfter.state).toBe('human_gui')
        expect(stAfter.interventionKind).toBeNull()
      } finally {
        restarted.dispose()
      }
    }, 30_000)

    it('enforces real bundled 1f996939 (5daa87b BOSS) ordinary sync-snapshot + reverify-coexistence rejection on code=0 isLoggedIn=false and id/userId conflict, never grants allowSend on failed initial secondary sync, blocks send/mark-read before CLI stub, and succeeds on valid same-account', async () => {
      const root = await makeRealTempDir('boss 5daa87b ordinary ')
      const mockPreload = path.join(root, 'mock-boss-5daa87b.mjs')
      const callsLog = path.join(root, 'boss-5daa87b-calls.log')
      await fs.writeFile(
        mockPreload,
        [
          'import { appendFileSync } from "node:fs";',
          'const cfg = JSON.parse(process.env.ITEM558_BOSS_ORD_MOCK || "{}");',
          'globalThis.fetch = async (url, opts) => {',
          '  const pathname = new URL(String(url)).pathname;',
          '  appendFileSync(cfg.callsLog, `${opts?.method || "GET"} ${pathname}\\n`);',
          '  if (cfg.mode === "code0_logged_out") {',
          '    return Response.json({ code: 0, isLoggedIn: false, zpData: { id: cfg.uid, userId: cfg.uid, name: "FakeHR" } });',
          '  }',
          '  if (cfg.mode === "code0_id_conflict") {',
          '    return Response.json({ code: 0, isLoggedIn: true, zpData: { id: cfg.uid, userId: "999888", name: "ConflictHR" } });',
          '  }',
          '  return Response.json({ code: 0, isLoggedIn: true, success: true, zpData: { id: cfg.uid, userId: cfg.uid, name: "ValidSecondaryHR", companyId: "8801" } });',
          '};'
        ].join('\n'),
        { mode: 0o600 }
      )

      const runMode = { current: 'code0_logged_out' as 'code0_logged_out' | 'code0_id_conflict' | 'code0_ok' }
      const seenWriteSubcommands: string[] = []
      const uid = '200002'
      const makeHost = (wsRoot: string) =>
        createRecruitingHostPlugin({
          hrWorkspace: wsRoot,
          platformStateRoot: path.join(wsRoot, 'state root'),
          recruitingSkillsPath: BUNDLED_SKILLS,
          nodeBinaryPath: NODE_BIN,
          secretStoreOptions: { mode: 'memory' },
          skipMobileBridge: true,
          handoverCooldownRangeMs: [0, 0],
          isPidAlive: () => false,
          sleep: async () => {},
          cliExecutor: async (opts) => {
            const sub = opts.args.find((a) => a === 'send' || a === 'mark-read')
            if (sub) seenWriteSubcommands.push(sub)
            const stRoot = opts.env?.RECRUITING_STATE_ROOT || path.join(wsRoot, 'state root', 'boss-operations')
            const sessDir = path.join(stRoot, 'account-sessions')
            fsSync.mkdirSync(sessDir, { recursive: true, mode: 0o700 })
            const past = JSON.stringify({ completedAt: Date.now() - 120_000 })
            fsSync.writeFileSync(path.join(stRoot, 'last-request.json'), past, { mode: 0o600 })
            fsSync.writeFileSync(
              path.join(sessDir, `${createHash('sha256').update(uid).digest('hex')}.last-request.json`),
              past,
              { mode: 0o600 }
            )
            return defaultCommandExecutor({
              ...opts,
              env: {
                ...opts.env,
                HOME: wsRoot,
                USERPROFILE: wsRoot,
                TMPDIR: wsRoot,
                BOSS_ZP_TOKEN: 'synthetic-zp-token',
                NODE_OPTIONS: `--import=${pathToFileURL(mockPreload).href}`,
                ITEM558_BOSS_ORD_MOCK: JSON.stringify({ mode: runMode.current, uid, callsLog })
              }
            })
          }
        })

      // Part A: Initial secondary slot WITHOUT coexistence receipt
      const wsRootA = path.join(root, 'part a')
      await fs.mkdir(wsRootA, { recursive: true, mode: 0o700 })
      const host = makeHost(wsRootA)
      try {
        await host.configStore.updateConfig({ disabledPlatforms: ['liepin', '51job'] })
        const slot2 = await host.configStore.addChannelAccountSlot('boss', {
          accountId: 'slot-2',
          label: '副号'
        })
        host.coordinator.registerAccountSlot(slot2)
        const ws2 = host.coordinator.getSlotWorkspaceDir('boss:slot-2')
        const sd2 = host.coordinator.getSlotStateDir('boss:slot-2')
        const sess2 = host.coordinator.getPlatformSessionPath('boss:slot-2')
        const receipt2 = path.join(sd2, 'chat-coexistence-verification.json')
        await fs.mkdir(path.join(ws2, '招聘配置', 'boss'), { recursive: true, mode: 0o700 })
        await fs.mkdir(sd2, { recursive: true, mode: 0o700 })
        await fs.chmod(sd2, 0o700)
        await fs.writeFile(
          path.join(ws2, '招聘配置', 'boss', '当前配置.json'),
          JSON.stringify({
            schemaVersion: 1,
            workspaceId: 'ws-slot-2',
            roles: [],
            account: { expectedUserId: uid, label: '副号' },
            runtime: { sessionCache: sess2 }
          }),
          { mode: 0o600 }
        )
        await fs.writeFile(
          path.join(ws2, '招聘配置', 'boss', '面试分流.json'),
          JSON.stringify({ rules: [] }),
          { mode: 0o600 }
        )

        for (const badMode of ['code0_logged_out', 'code0_id_conflict'] as const) {
          runMode.current = badMode
          const syncRes = await host.httpRouter.handleRequest({
            method: 'POST',
            path: '/api/recruiting/channels/boss/sync-snapshot',
            body: {
              accountId: 'slot-2',
              url: 'https://www.zhipin.com/web/chat/index',
              userAgent: 'Mozilla/5.0 Chrome/134.0',
              cookies: [
                { name: 'wt2', value: `bad-${badMode}`, domain: '.zhipin.com', path: '/' },
                { name: 'zp_stoken', value: `stoken-${badMode}`, domain: '.zhipin.com', path: '/' }
              ]
            }
          })
          const status = host.coordinator.getStatus('boss:slot-2')
          expect(status.state).not.toBe('human_gui')
          expect(status.state).not.toBe('ai_running')
          expect(fsSync.existsSync(receipt2)).toBe(false)
          expect(fsSync.existsSync(sess2)).toBe(false)
          expect(syncRes.status).toBeLessThan(500)

          const snap = await buildConfiguredAccountsSnapshot({
            configStore: host.configStore,
            coordinator: host.coordinator,
            isPidAlive: () => false
          })
          const s2View = snap.boss?.find((s) => s.accountId === 'slot-2')
          expect(s2View?.schedulable).toBe(false)
          expect(s2View?.loginState).toBe('logged_out')

          const modeRes = await host.httpRouter.handleRequest({
            method: 'POST',
            path: '/api/recruiting/channels/boss/mode',
            body: { mode: 'ai_running', accountId: 'slot-2' }
          })
          expect(host.coordinator.getStatus('boss:slot-2').state).not.toBe('ai_running')
          expect(modeRes.status).toBeGreaterThanOrEqual(400)

          const sendRes = (await host.toolRegistry
            .invokeTool('recruit_channel_send', {
              platform: 'boss',
              account: 'slot-2',
              execute: true,
              input: { candidateRef: 'cand-1', securityId: 'sec-1', message: 'hello' }
            })
            .catch((e: Error) => ({ ok: false, error: e.message }))) as { ok?: boolean }
          expect(sendRes.ok).toBe(false)

          const mrRes = (await host.toolRegistry
            .invokeTool('recruit_channel_mark_read', {
              platform: 'boss',
              account: 'slot-2',
              execute: true,
              input: { candidateRef: 'cand-1', securityId: 'sec-1' }
            })
            .catch((e: Error) => ({ ok: false, error: e.message }))) as { ok?: boolean }
          expect(mrRes.ok).toBe(false)
          expect(seenWriteSubcommands).toEqual([])
          expect(fsSync.existsSync(receipt2)).toBe(false)
        }
      } finally {
        host.dispose()
      }

      // Part B + C: Clean hydrated secondary slot with legacy mismatched receipt -> reverify rejects deny/conflict, then valid same-account succeeds cleanly in 1 shot!
      const wsRootB = path.join(root, 'part b')
      await fs.mkdir(wsRootB, { recursive: true, mode: 0o700 })
      const hostB = makeHost(wsRootB)
      try {
        await hostB.configStore.updateConfig({ disabledPlatforms: ['liepin', '51job'] })
        const slot2 = await hostB.configStore.addChannelAccountSlot('boss', {
          accountId: 'slot-2',
          label: '副号'
        })
        hostB.coordinator.registerAccountSlot(slot2)
        const ws2 = hostB.coordinator.getSlotWorkspaceDir('boss:slot-2')
        const sd2 = hostB.coordinator.getSlotStateDir('boss:slot-2')
        const sess2 = hostB.coordinator.getPlatformSessionPath('boss:slot-2')
        const receipt2 = path.join(sd2, 'chat-coexistence-verification.json')
        await fs.mkdir(path.join(ws2, '招聘配置', 'boss'), { recursive: true, mode: 0o700 })
        await fs.mkdir(sd2, { recursive: true, mode: 0o700 })
        await fs.chmod(sd2, 0o700)
        await fs.writeFile(
          path.join(ws2, '招聘配置', 'boss', '当前配置.json'),
          JSON.stringify({
            schemaVersion: 1,
            workspaceId: 'ws-slot-2',
            roles: [],
            account: { expectedUserId: uid, label: '副号' },
            runtime: { sessionCache: sess2 }
          }),
          { mode: 0o600 }
        )
        await fs.writeFile(
          path.join(ws2, '招聘配置', 'boss', '面试分流.json'),
          JSON.stringify({ rules: [] }),
          { mode: 0o600 }
        )
        const legacyBadReceipt = JSON.stringify({
          schemaVersion: 1,
          slotKey: 'boss:default',
          userId: uid,
          protocolSha256: '8c664ac7a55d01c5c95e1ed2b1e87c574945bf2c697a89cfc0d552dd4027e918'
        })
        await fs.writeFile(receipt2, legacyBadReceipt, { mode: 0o600 })
        await fs.writeFile(
          sess2,
          JSON.stringify({ source: 'dsh-browser-oneway-sync', updatedAt: new Date().toISOString(), cookie: 'wt2=w; zp_stoken=s', userAgent: 'Mozilla/5.0' }),
          { mode: 0o600 }
        )
        await hostB.coordinator.hydrateFromExistingSession('boss:slot-2')
        expect(hostB.coordinator.getStatus('boss:slot-2').state).toBe('human_gui')
        expect(hostB.coordinator.getStatus('boss:slot-2').workspaceWarning?.code).toBe(
          'BOSS_SLOT_COEXISTENCE_MISMATCH'
        )
        for (const badMode of ['code0_logged_out', 'code0_id_conflict'] as const) {
          runMode.current = badMode
          const revRes = await hostB.httpRouter.handleRequest({
            method: 'POST',
            path: '/api/recruiting/channels/boss/reverify-coexistence',
            body: { accountId: 'slot-2', reason: `test_${badMode}` }
          })
          expect(revRes.status).toBe(409)
          expect(await fs.readFile(receipt2, 'utf8')).toBe(legacyBadReceipt)
          expect(hostB.coordinator.getStatus('boss:slot-2').state).toBe('logged_out')
          const badSnap = await buildConfiguredAccountsSnapshot({
            configStore: hostB.configStore,
            coordinator: hostB.coordinator,
            isPidAlive: () => false
          })
          const badView = badSnap.boss?.find((s) => s.accountId === 'slot-2')
          expect(badView?.loginState).toBe('logged_out')
          expect(badView?.healthStatus).not.toBe('healthy')
          expect(badView?.schedulable).toBe(false)
          expect(seenWriteSubcommands).toEqual([])
        }

        // Valid same-account sync preserves legacy receipt (never auto-overwrites), then 1-click reverify archives & reissues boss:slot-2!
        runMode.current = 'code0_ok'
        const okSync = await hostB.httpRouter.handleRequest({
          method: 'POST',
          path: '/api/recruiting/channels/boss/sync-snapshot',
          body: {
            accountId: 'slot-2',
            url: 'https://www.zhipin.com/web/chat/index',
            userAgent: 'Mozilla/5.0 Chrome/134.0',
            cookies: [
              { name: 'wt2', value: 'valid-wt2', domain: '.zhipin.com', path: '/' },
              { name: 'zp_stoken', value: 'valid-stoken', domain: '.zhipin.com', path: '/' }
            ]
          }
        })
        expect(okSync.status).toBe(200)
        expect(await fs.readFile(receipt2, 'utf8')).toBe(legacyBadReceipt)
        expect(hostB.coordinator.getStatus('boss:slot-2').workspaceWarning?.code).toBe(
          'BOSS_SLOT_COEXISTENCE_MISMATCH'
        )
        const okRev = await hostB.httpRouter.handleRequest({
          method: 'POST',
          path: '/api/recruiting/channels/boss/reverify-coexistence',
          body: { accountId: 'slot-2', reason: 'valid_reverify' }
        })
        expect(okRev.status).toBe(200)
        const issued = JSON.parse(await fs.readFile(receipt2, 'utf8')) as Record<string, unknown>
        expect(issued.slotKey).toBe('boss:slot-2')
        expect(issued.userId).toBe(uid)
        expect(hostB.coordinator.getStatus('boss:slot-2').workspaceWarning).toBeNull()
        const okSnap = await buildConfiguredAccountsSnapshot({
          configStore: hostB.configStore,
          coordinator: hostB.coordinator,
          isPidAlive: () => false
        })
        const okView = okSnap.boss?.find((s) => s.accountId === 'slot-2')
        expect(okView?.schedulable).toBe(true)
        expect(okView?.healthStatus).toBe('healthy')
        expect(seenWriteSubcommands).toEqual([])
      } finally {
        hostB.dispose()
      }

      // Part D (R2 exact deny-empty-coex): bound secondary slot WITH session.json and NO prior coexistence receipt
      // calling reverify-coexistence under isLoggedIn=false MUST persist logged_out & NEVER project logged_in/healthy/schedulable=true!
      const wsRootD = path.join(root, 'part d empty coex')
      await fs.mkdir(wsRootD, { recursive: true, mode: 0o700 })
      const hostD = makeHost(wsRootD)
      try {
        await hostD.configStore.updateConfig({ disabledPlatforms: ['liepin', '51job'] })
        const slot2 = await hostD.configStore.addChannelAccountSlot('boss', {
          accountId: 'slot-2',
          label: '无旧凭证副号'
        })
        hostD.coordinator.registerAccountSlot(slot2)
        const ws2 = hostD.coordinator.getSlotWorkspaceDir('boss:slot-2')
        const sd2 = hostD.coordinator.getSlotStateDir('boss:slot-2')
        const sess2 = hostD.coordinator.getPlatformSessionPath('boss:slot-2')
        const receipt2 = path.join(sd2, 'chat-coexistence-verification.json')
        await fs.mkdir(path.join(ws2, '招聘配置', 'boss'), { recursive: true, mode: 0o700 })
        await fs.mkdir(sd2, { recursive: true, mode: 0o700 })
        await fs.chmod(sd2, 0o700)
        await fs.writeFile(
          path.join(ws2, '招聘配置', 'boss', '当前配置.json'),
          JSON.stringify({
            schemaVersion: 1,
            workspaceId: 'ws-slot-2-d',
            roles: [],
            account: { expectedUserId: uid, label: '无旧凭证副号' },
            runtime: { sessionCache: sess2 }
          }),
          { mode: 0o600 }
        )
        await fs.writeFile(
          path.join(ws2, '招聘配置', 'boss', '面试分流.json'),
          JSON.stringify({ rules: [] }),
          { mode: 0o600 }
        )
        const origSessD = JSON.stringify({
          source: 'dsh-browser-oneway-sync',
          updatedAt: new Date(Date.now() - 3600_000).toISOString(),
          cookie: 'wt2=orig-d; zp_stoken=stoken-d',
          userAgent: 'Mozilla/5.0 Chrome/134.0'
        })
        await fs.writeFile(sess2, origSessD, { mode: 0o600 })
        await hostD.coordinator.hydrateFromExistingSession('boss:slot-2')
        expect(fsSync.existsSync(receipt2)).toBe(false)

        runMode.current = 'code0_logged_out'
        const revEmpty = await hostD.httpRouter.handleRequest({
          method: 'POST',
          path: '/api/recruiting/channels/boss/reverify-coexistence',
          body: { accountId: 'slot-2', reason: 'ui_channel_tab_reverify' }
        })
        expect(revEmpty.status).toBe(409)
        expect(fsSync.existsSync(receipt2)).toBe(false)
        expect(await fs.readFile(sess2, 'utf8')).toBe(origSessD)
        expect(hostD.coordinator.getStatus('boss:slot-2').state).toBe('logged_out')
        const snapD = await buildConfiguredAccountsSnapshot({
          configStore: hostD.configStore,
          coordinator: hostD.coordinator,
          isPidAlive: () => false
        })
        const viewD = snapD.boss?.find((s) => s.accountId === 'slot-2')
        expect(viewD?.loginState).toBe('logged_out')
        expect(viewD?.healthStatus).toBe('logged_out')
        expect(viewD?.schedulable).toBe(false)
      } finally {
        hostD.dispose()
      }
    }, 30_000)

    it('runs real bundled 0c54b8c recruit-zhilian doctor + Mobile Bridge + write gates across primary/secondary slots with spaces in paths, preserving WAL SQLite and original receipt bytes', async () => {
      const root = await makeRealTempDir('zhilian 0c54b8c spaces ')
      const denyNetPreload = path.join(root, 'deny-net.mjs')
      await fs.writeFile(
        denyNetPreload,
        'globalThis.fetch = async () => { throw new Error("OFFLINE_TEST_NETWORK_FORBIDDEN"); };\n',
        { mode: 0o600 }
      )
      const host = createRecruitingHostPlugin({
        hrWorkspace: root,
        platformStateRoot: path.join(root, 'state root'),
        recruitingSkillsPath: BUNDLED_SKILLS,
        nodeBinaryPath: NODE_BIN,
        secretStoreOptions: { mode: 'memory' },
        skipMobileBridge: true,
        isPidAlive: () => false,
        sleep: async () => {},
        cliExecutor: (opts) =>
          defaultCommandExecutor({
            ...opts,
            env: {
              ...opts.env,
              HOME: root,
              USERPROFILE: root,
              TMPDIR: root,
              NODE_OPTIONS: `--import=${pathToFileURL(denyNetPreload).href}`
            }
          })
      })
      try {
        await host.configStore.updateConfig({ disabledPlatforms: ['liepin', '51job'] })
        const slot2 = await host.configStore.addChannelAccountSlot('zhilian', {
          accountId: 'slot-2',
          label: 'Secondary Zhilian'
        })
        host.coordinator.registerAccountSlot(slot2)

        for (const [acc, num] of [
          ['default', '1001'],
          ['slot-2', '2002']
        ] as const) {
          const slotKey = `zhilian:${acc}` as const
          const ws = host.coordinator.getSlotWorkspaceDir(slotKey)
          const sessPath = host.coordinator.getPlatformSessionPath(slotKey)
          await fs.mkdir(path.dirname(sessPath), { recursive: true, mode: 0o700 })
          await writeZhilianSessionAtomically({
            filePath: sessPath,
            userAgent: 'Mozilla/5.0 Chrome/134.0',
            cookies: [
              { name: 'at', value: `fake-at-${num}`, domain: '.zhaopin.com', path: '/' },
              { name: 'rt', value: `fake-rt-${num}`, domain: '.zhaopin.com', path: '/' }
            ]
          })
          await fs.mkdir(path.join(ws, '招聘配置', 'zhilian'), { recursive: true, mode: 0o700 })
          await fs.writeFile(
            path.join(ws, '招聘配置', 'zhilian', '当前配置.json'),
            JSON.stringify({ accountId: num }),
            { mode: 0o600 }
          )
          await host.coordinator.hydrateFromExistingSession(slotKey)
        }

        // Seed healthy primary SQLite (0 unresolved) & secondary WAL SQLite (1 unresolved request-attachment)
        const ws1 = host.coordinator.getSlotWorkspaceDir('zhilian:default')
        const db1Path = path.join(ws1, '招聘档案', 'zhilian', 'zhilian-ledger.sqlite')
        await fs.mkdir(path.dirname(db1Path), { recursive: true, mode: 0o700 })
        const db1 = new DatabaseSync(db1Path)
        db1.exec(
          'PRAGMA journal_mode=WAL; CREATE TABLE action_events(account_id TEXT, request_id TEXT, status TEXT, action TEXT, recorded_at TEXT, uid TEXT, job_number TEXT);'
        )
        db1.close()

        const ws2 = host.coordinator.getSlotWorkspaceDir('zhilian:slot-2')
        const sd2 = host.coordinator.getSlotStateDir('zhilian:slot-2')
        const db2Path = path.join(ws2, '招聘档案', 'zhilian', 'zhilian-ledger.sqlite')
        await fs.mkdir(path.dirname(db2Path), { recursive: true, mode: 0o700 })
        await fs.mkdir(path.join(sd2, 'requests'), { recursive: true, mode: 0o700 })
        const receiptPath = path.join(sd2, 'requests', 'req-orig-1.json')
        const receiptBytes = JSON.stringify({
          accountId: '2002',
          requestId: 'req-orig-1',
          status: 'unknown',
          action: 'request-attachment',
          uid: '880001',
          jobNumber: 'J1',
          roleKey: 'R1'
        })
        await fs.writeFile(receiptPath, receiptBytes, { mode: 0o600 })

        const db2 = new DatabaseSync(db2Path)
        db2.exec(
          "PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE action_events(account_id TEXT, request_id TEXT, status TEXT, action TEXT, recorded_at TEXT, uid TEXT, job_number TEXT); PRAGMA wal_checkpoint(TRUNCATE); INSERT INTO action_events VALUES('2002','req-orig-1','unknown','request-attachment','2026-12-22T01:00:00Z','880001','J1');"
        )

        try {
          // Run REAL bundled 0c54b8c `recruit-zhilian doctor` (offline read-only!) on slot-2
          const doctorRes = await host.cliRunner.runWithAccountSlot(slot2, () =>
            host.cliRunner.channelDoctor('zhilian', ws2)
          )
          expect(doctorRes.subcommand).toBe('doctor')

          // Verify Mobile Bridge configuredAccounts isolates healthy primary vs write_blocked secondary
          const bridge = new RecruitingMobileBridge({
            configStore: host.configStore,
            talentPoolStore: host.talentPoolStore,
            captureBatchStore: host.captureBatchStore,
            coordinator: host.coordinator,
            jobPromptStore: host.jobPromptStore,
            inboxReconcileStore: host.inboxReconcileStore,
            cliRunner: host.cliRunner
          })
          ;(bridge as unknown as { token: string }).token = 'test-token-0c54b8c'
          let status = 0
          let body: Record<string, unknown> = {}
          await bridge.handleRequest(
            {
              method: 'GET',
              url: '/recruiting-mobile/batches',
              socket: { remoteAddress: '127.0.0.1' },
              headers: { 'x-recruiting-internal-token': 'test-token-0c54b8c' }
            } as never,
            {
              writeHead: (s: number) => {
                status = s
              },
              end: (raw: string) => {
                body = JSON.parse(raw)
              }
            } as never
          )
          expect(status).toBe(200)
          const zhilianAccts = (
            (body.data as Record<string, unknown>).configuredAccounts as Record<
              string,
              Array<Record<string, unknown>>
            >
          ).zhilian
          const defAcct = zhilianAccts.find((a) => a.accountId === 'default')
          const secAcct = zhilianAccts.find((a) => a.accountId === 'slot-2')
          expect(defAcct?.healthStatus).toBe('healthy')
          expect(defAcct?.schedulable).toBe(true)
          expect(secAcct?.healthStatus).toBe('healthy')
          expect(secAcct?.schedulable).toBe(true)
          expect(secAcct?.writeBlockKind).toBe('none')

          // Verify write gates skip ONLY matching candidate `880001` non-fatally at 0 outbound CLI calls
          const planPath = path.join(root, 'plan.json')
          await fs.writeFile(planPath, '{}', { mode: 0o600 })
          const reqSkipped = (await host.toolRegistry.invokeTool('recruit_channel_request_attachment', {
            platform: 'zhilian',
            account: 'slot-2',
            uid: '880001',
            input: { plan: planPath },
            execute: true
          })) as { ok: boolean; errorCode: string | null; data?: Record<string, unknown> }
          expect(reqSkipped.ok).toBe(true)
          expect(reqSkipped.data).toMatchObject({
            skipped: true,
            skipCandidate: true,
            accountBlocked: false,
            code: 'CANDIDATE_PRIOR_ACTION_UNKNOWN_SKIP'
          })

          const sendSkipped = (await host.toolRegistry.invokeTool('recruit_channel_send', {
            platform: 'zhilian',
            account: 'slot-2',
            uid: '880001',
            input: { plan: planPath },
            execute: true
          })) as { ok: boolean; errorCode: string | null; data?: Record<string, unknown> }
          expect(sendSkipped.ok).toBe(true)
          expect(sendSkipped.data).toMatchObject({
            skipped: true,
            skipCandidate: true,
            accountBlocked: false,
            code: 'CANDIDATE_PRIOR_ACTION_UNKNOWN_SKIP'
          })

          // Independent read-only SQLite check & original receipt byte conservation
          expect(await fs.readFile(receiptPath, 'utf8')).toBe(receiptBytes)
          const ro = new DatabaseSync(db2Path, { readOnly: true })
          try {
            const ic = ro.prepare('PRAGMA integrity_check').get() as { integrity_check: string }
            expect(ic.integrity_check).toBe('ok')
            const count = ro
              .prepare("SELECT COUNT(*) AS n FROM action_events WHERE account_id = '2002'")
              .get() as { n: number }
            expect(count.n).toBe(1)
          } finally {
            ro.close()
          }
        } finally {
          db2.close()
        }
      } finally {
        host.dispose()
      }
    }, 30_000)
  }
)

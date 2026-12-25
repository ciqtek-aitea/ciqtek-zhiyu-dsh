import { createHash } from 'node:crypto'
import fsSync from 'node:fs'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { createRecruitingHostPlugin } from '../src/host/index.js'
import { pruneEmptyDshBossScratchDirsBeforeLedgerInit } from '../src/host/services/channel-coordinator.js'
import {
  filterAndNormalizeBossCookies,
  filterAndNormalizeZhilianCookies
} from '../src/host/services/liepin-cookie-bridge.js'
import {
  defaultCommandExecutor,
  NodeCliRunner,
  type CommandExecutor
} from '../src/host/services/node-cli-runner.js'
import type { BrowserSessionSnapshot, ChannelSessionStatus } from '../src/shared/types.js'

const BUNDLED_NODE_24 =
  '/Applications/DeepSeek Harness.app/Contents/Resources/runtime/primary-runtime/dependencies/node/bin/node'
const NODE_BIN = fsSync.existsSync(BUNDLED_NODE_24) ? BUNDLED_NODE_24 : process.execPath
const BUNDLED_SKILLS = path.resolve(process.cwd(), 'vendor', 'recruiting-skills')
const HAS_BUNDLED_BOSS_PROBE = fsSync.existsSync(
  path.join(BUNDLED_SKILLS, 'packages', 'boss', 'scripts', 'session-stop-probe.mjs')
)

const tempDirs: string[] = []

async function makeTempDir(prefix: string): Promise<string> {
  const raw = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  const real = await fs.realpath(raw)
  await fs.chmod(real, 0o700).catch(() => undefined)
  tempDirs.push(real)
  return real
}

async function writeJson0600(filePath: string, payload: unknown): Promise<string> {
  await fs.mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 })
  const raw = `${JSON.stringify(payload, null, 2)}\n`
  await fs.writeFile(filePath, raw, { encoding: 'utf8', mode: 0o600 })
  return createHash('sha256').update(raw).digest('hex')
}

function makeBossSnap(tag: string, extraCookies: BrowserSessionSnapshot['cookies'] = []): BrowserSessionSnapshot {
  return {
    url: 'https://www.zhipin.com/web/chat/recommend',
    userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/145.0.0.0 Safari/537.36',
    cookies: [
      { name: 'wt2', value: `fake-wt2-${tag}`, domain: '.zhipin.com', path: '/' },
      { name: 'bst', value: `fake-bst-${tag}`, domain: 'www.zhipin.com', path: '/' },
      { name: 'zp_at', value: `fake-zpat-${tag}`, domain: '.zhipin.com', path: '/' },
      ...extraCookies
    ]
  }
}

function makeZhilianSnap(tag: string): BrowserSessionSnapshot {
  return {
    url: 'https://rd6.zhaopin.com/app/recommend',
    userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/145.0.0.0 Safari/537.36',
    cookies: [
      { name: 'at', value: `fake-at-${tag}`, domain: '.zhaopin.com', path: '/' },
      { name: 'rt', value: `fake-rt-${tag}`, domain: '.zhaopin.com', path: '/' },
      { name: 'x-zp-device-id', value: `dev-${tag}`, domain: 'rd6.zhaopin.com', path: '/' },
      { name: 'x-zp-device-sn', value: `sn-${tag}`, domain: 'rd6.zhaopin.com', path: '/' }
    ]
  }
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
})

describe('Item #733: Embedded-Page One-Way Sync & Old platform-stop.json Deadlock Root Closure', () => {
  it.skipIf(!HAS_BUNDLED_BOSS_PROBE)(
    'replays exact Neo-2 deadlock (BOSS_SESSION_INVALID + 2026-12-22 session.json + empty runs/_dsh-inbox + concurrent mode=auto) against REAL bundled recruit-boss CLI: prunes scratch dir, initializes ledger, commits fresh session.json, archives stop, and preserves non-empty unknown files without rolling back verified login',
    async () => {
      const root = await makeTempDir('item733-neo2-replay-')
      const mockPreload = path.join(root, 'mock-boss-fetch.mjs')
      const callsLog = path.join(root, 'calls.log')

      await fs.writeFile(
        mockPreload,
        [
          "import { appendFileSync } from 'node:fs';",
          'const cfg = JSON.parse(process.env.ITEM733_MOCK || "{}");',
          'globalThis.fetch = async (url, opts) => {',
          '  appendFileSync(cfg.callsLog, `${opts?.method || "GET"} ${new URL(String(url)).pathname}\\n`);',
          '  if (cfg.delayMs > 0) await new Promise((r) => setTimeout(r, cfg.delayMs));',
          '  if (cfg.mode === "expired") return Response.json({ code: 7, message: "登录已失效" });',
          '  if (cfg.mode === "wrong_account") return Response.json({ code: 0, zpData: { userId: "99988877", name: "他人账号" } });',
          '  return Response.json({ code: 0, zpData: { userId: cfg.uid, name: "合成招聘官" } });',
          '};'
        ].join('\n'),
        { mode: 0o600 }
      )

      const runNeo2Case = async (options: { withUnknownFileInDataRoot: boolean; concurrentBgSync: boolean }) => {
        const caseDir = path.join(root, options.withUnknownFileInDataRoot ? 'unknown-file' : 'empty-scratch')
        const stateRoot = path.join(caseDir, 'state')
        const bossStateDir = path.join(stateRoot, 'boss-operations')
        const sessionPath = path.join(bossStateDir, 'session.json')
        const stopPath = path.join(bossStateDir, 'platform-stop.json')
        const bossDataRoot = path.join(caseDir, '招聘档案', 'boss')
        const scratchInboxDir = path.join(bossDataRoot, 'runs', '_dsh-inbox')
        await fs.mkdir(scratchInboxDir, { recursive: true, mode: 0o700 })
        await fs.mkdir(bossStateDir, { recursive: true, mode: 0o700 })
        await fs.writeFile(callsLog, '', { mode: 0o600 })

        if (options.withUnknownFileInDataRoot) {
          await fs.writeFile(path.join(bossDataRoot, 'historical-note.txt'), 'keep-me', { mode: 0o600 })
        }

        const uid = '40149999'
        await writeJson0600(path.join(caseDir, '招聘配置', 'boss', '面试分流.json'), {
          version: 1,
          rules: []
        })
        await writeJson0600(path.join(caseDir, '招聘配置', 'boss', '当前配置.json'), {
          schemaVersion: 1,
          workspaceId: 'd5b04762-7481-44ff-8755-6b23408856e2',
          revision: 2,
          account: { label: '合成招聘官', expectedUserId: uid },
          runtime: {
            sourceRoot: path.join(BUNDLED_SKILLS, 'packages', 'boss', 'protocol'),
            credentialSource: 'session-cache',
            sessionCache: sessionPath
          },
          paths: {
            dataRoot: '招聘档案/boss',
            routingFile: '招聘配置/boss/面试分流.json'
          },
          roles: []
        })

        // Seed exact stale 2026-12-22 protocol-qr-login session + 2026-12-24 BOSS_SESSION_INVALID stop
        const oldSession = {
          source: 'protocol-qr-login',
          updatedAt: '2026-12-22T10:57:57.145Z',
          cookie: 'wt2=old-expired-wt2; zp_at=old-expired-zpat; bst=old-expired-bst',
          userAgent: 'Mozilla/5.0 Chrome/145.0.0.0 Safari/537.36',
          hasBst: true
        }
        await writeJson0600(sessionPath, oldSession)
        const oldSessionBytes = await fs.readFile(sessionPath, 'utf8')
        await writeJson0600(stopPath, {
          signal: 'BOSS_SESSION_INVALID',
          source: 'api',
          observedAt: '2026-12-24T10:02:51.104Z',
          reviewAfter: null,
          automaticResume: false,
          recoveryAction: 'relogin-qr-required'
        })
        const lastReqDir = path.join(bossStateDir, 'account-sessions')
        await fs.mkdir(lastReqDir, { recursive: true, mode: 0o700 })
        await fs.writeFile(
          path.join(lastReqDir, `${createHash('sha256').update(uid).digest('hex')}.last-request.json`),
          JSON.stringify({ completedAt: Date.now() - 60_000 }),
          { mode: 0o600 }
        )

        const host = createRecruitingHostPlugin({
          hrWorkspace: caseDir,
          platformStateRoot: stateRoot,
          platformSessionPaths: { boss: sessionPath },
          recruitingSkillsPath: BUNDLED_SKILLS,
          nodeBinaryPath: NODE_BIN,
          secretStoreOptions: { mode: 'memory' },
          skipMobileBridge: true,
          handoverCooldownRangeMs: [0, 0],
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
                ITEM733_MOCK: JSON.stringify({
                  mode: 'ok',
                  uid,
                  callsLog,
                  delayMs: options.concurrentBgSync ? 180 : 0
                })
              }
            })
        })

        try {
          await host.coordinator.hydrateFromExistingSession('boss')
          expect(host.coordinator.getStatus('boss').state).toBe('intervention_required')
          expect(host.coordinator.getStatus('boss').interventionCode).toBe('BOSS_SESSION_INVALID')

          const manualPromise = host.httpRouter.handleRequest({
            method: 'POST',
            path: '/api/recruiting/channels/boss/sync-snapshot',
            body: makeBossSnap('fresh-neo2')
          })

          // Fire a concurrent background auto-sync while the manual sync is mid-probe:
          // MUST NOT bump slotSyncEpochs or roll back the manual sync!
          if (options.concurrentBgSync) {
            await new Promise((r) => setTimeout(r, 40))
            const bgRes = await host.httpRouter.handleRequest({
              method: 'POST',
              path: '/api/recruiting/channels/boss/sync-snapshot',
              query: { mode: 'auto' },
              body: makeBossSnap('bg-concurrent-noise')
            })
            expect(bgRes.status).toBe(200)
          }

          const manualRes = await manualPromise
          expect(manualRes.status, JSON.stringify(manualRes.body)).toBe(200)
          const status = (manualRes.body as { data: ChannelSessionStatus }).data
          expect(status.state).toBe('human_gui')
          expect(status.accountId).toBe(uid)
          expect(status.accountName).toBe('合成招聘官')
          expect(status.interventionKind).toBeNull()

          const diskSession = await fs.readFile(sessionPath, 'utf8')
          expect(diskSession).not.toBe(oldSessionBytes)
          expect(diskSession).toContain('fake-wt2-fresh-neo2')
          expect(fsSync.existsSync(stopPath)).toBe(false)

          const calls = (await fs.readFile(callsLog, 'utf8'))
            .trim()
            .split('\n')
            .filter(Boolean)
          expect(calls).toEqual(['GET /wapi/zpuser/wap/getUserInfo.json'])

          if (options.withUnknownFileInDataRoot) {
            // Historical/unknown file MUST remain untouched; verified login stays committed with non-blocking warning
            expect(await fs.readFile(path.join(bossDataRoot, 'historical-note.txt'), 'utf8')).toBe(
              'keep-me'
            )
            expect(status.workspaceWarning?.code).toBe('LEDGER_STATE_CONFLICT')
          } else {
            // Empty `_dsh-inbox` pruned safely -> `boss-ledger.sqlite` initialized cleanly, zero warnings
            expect(fsSync.existsSync(path.join(bossDataRoot, 'boss-ledger.sqlite'))).toBe(true)
            expect(status.workspaceWarning).toBeNull()
          }
        } finally {
          host.dispose()
        }
      }

      await runNeo2Case({ withUnknownFileInDataRoot: false, concurrentBgSync: true })
      await runNeo2Case({ withUnknownFileInDataRoot: true, concurrentBgSync: false })
    },
    30_000
  )

  it.skipIf(!HAS_BUNDLED_BOSS_PROBE)(
    'closes embedded QR login -> mode=auto stash -> @zp verify_and_recover chain against REAL bundled recruit-boss CLI (valid cookie recovers, expired/wrong-account rolls back disk=old, unchanged stale cookie makes 0 HTTP calls, real risk stop stays blocked)',
    async () => {
      const root = await makeTempDir('item733-auto-verify-recover-')
      const mockPreload = path.join(root, 'mock-boss-recover.mjs')
      const callsLog = path.join(root, 'calls.log')

      await fs.writeFile(
        mockPreload,
        [
          "import { appendFileSync } from 'node:fs';",
          'const cfg = JSON.parse(process.env.ITEM733_REC_MOCK || "{}");',
          'globalThis.fetch = async (url, opts) => {',
          '  appendFileSync(cfg.callsLog, `${opts?.method || "GET"} ${new URL(String(url)).pathname}\\n`);',
          '  if (cfg.mode === "expired") return Response.json({ code: 7, message: "登录已失效" });',
          '  if (cfg.mode === "wrong_account") return Response.json({ code: 0, zpData: { userId: "99988877", name: "错号" } });',
          '  return Response.json({ code: 0, zpData: { userId: cfg.uid, name: "合成招聘官" } });',
          '};'
        ].join('\n'),
        { mode: 0o600 }
      )

      const uid = '40149999'
      const stateRoot = path.join(root, 'state')
      const bossStateDir = path.join(stateRoot, 'boss-operations')
      const sessionPath = path.join(bossStateDir, 'session.json')
      const stopPath = path.join(bossStateDir, 'platform-stop.json')
      const bossDataRoot = path.join(root, '招聘档案', 'boss')
      await fs.mkdir(path.join(bossDataRoot, 'runs', '_dsh-inbox'), { recursive: true, mode: 0o700 })
      await fs.mkdir(bossStateDir, { recursive: true, mode: 0o700 })
      await fs.writeFile(callsLog, '', { mode: 0o600 })

      await writeJson0600(path.join(root, '招聘配置', 'boss', '面试分流.json'), { version: 1, rules: [] })
      await writeJson0600(path.join(root, '招聘配置', 'boss', '当前配置.json'), {
        schemaVersion: 1,
        workspaceId: 'ws-item733-recover',
        account: { label: '合成招聘官', expectedUserId: uid },
        runtime: {
          sourceRoot: path.join(BUNDLED_SKILLS, 'packages', 'boss', 'protocol'),
          credentialSource: 'session-cache',
          sessionCache: sessionPath
        },
        paths: { dataRoot: '招聘档案/boss', routingFile: '招聘配置/boss/面试分流.json' },
        roles: []
      })
      const oldSessionPayload = {
        source: 'protocol-qr-login',
        updatedAt: '2026-12-22T10:57:57.145Z',
        cookie: 'wt2=fake-wt2-old; bst=fake-bst-old; zp_at=fake-zpat-old',
        userAgent: 'Mozilla/5.0 Chrome/145.0.0.0 Safari/537.36',
        hasBst: true
      }
      await writeJson0600(sessionPath, oldSessionPayload)
      const oldSessionBytes = await fs.readFile(sessionPath, 'utf8')
      const writeSessionStop = () =>
        writeJson0600(stopPath, {
          signal: 'BOSS_SESSION_INVALID',
          source: 'api',
          observedAt: '2026-12-24T10:02:51.104Z',
          reviewAfter: null,
          automaticResume: false,
          recoveryAction: 'relogin-qr-required'
        })
      await writeSessionStop()
      const lastReqDir = path.join(bossStateDir, 'account-sessions')
      await fs.mkdir(lastReqDir, { recursive: true, mode: 0o700 })
      const resetLastReq = () =>
        fs.writeFile(
          path.join(lastReqDir, `${createHash('sha256').update(uid).digest('hex')}.last-request.json`),
          JSON.stringify({ completedAt: Date.now() - 60_000 }),
          { mode: 0o600 }
        )
      await resetLastReq()

      let mockMode: 'ok' | 'expired' | 'wrong_account' = 'expired'
      const host = createRecruitingHostPlugin({
        hrWorkspace: root,
        platformStateRoot: stateRoot,
        platformSessionPaths: { boss: sessionPath },
        recruitingSkillsPath: BUNDLED_SKILLS,
        nodeBinaryPath: NODE_BIN,
        secretStoreOptions: { mode: 'memory' },
        skipMobileBridge: true,
        handoverCooldownRangeMs: [0, 0],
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
              NODE_OPTIONS: `--import=${pathToFileURL(mockPreload).href}`,
              ITEM733_REC_MOCK: JSON.stringify({ mode: mockMode, uid, callsLog })
            }
          })
      })

      try {
        await host.coordinator.hydrateFromExistingSession('boss')
        expect(host.coordinator.getStatus('boss').state).toBe('intervention_required')

        // 1. Unchanged stale cookies via mode=auto MUST NOT be staged (0 HTTP calls, no probe budget wasted)
        await host.httpRouter.handleRequest({
          method: 'POST',
          path: '/api/recruiting/channels/boss/sync-snapshot',
          query: { mode: 'auto' },
          body: makeBossSnap('old')
        })
        expect(await fs.readFile(sessionPath, 'utf8')).toBe(oldSessionBytes)
        const staleVerify = await host.coordinator.verifyAndRecoverLocalPauseFromBot('boss', {
          confirmedByUser: true,
          reason: 'boss恢复了'
        })
        expect(staleVerify.ok).toBe(false)
        expect(staleVerify.code).toBe('BOSS_RELOGIN_REQUIRED')
        expect(staleVerify.message).toContain('单向同步登录态')
        expect((await fs.readFile(callsLog, 'utf8')).trim()).toBe('')
        expect(await fs.readFile(sessionPath, 'utf8')).toBe(oldSessionBytes)
        expect(fsSync.existsSync(stopPath)).toBe(true)

        // 2. Invalid new cookie via mode=auto -> verify_and_recover probes once, rejects, and atomically restores old session.json!
        mockMode = 'expired'
        await host.httpRouter.handleRequest({
          method: 'POST',
          path: '/api/recruiting/channels/boss/sync-snapshot',
          query: { mode: 'auto' },
          body: makeBossSnap('invalid-new')
        })
        expect(await fs.readFile(sessionPath, 'utf8')).toBe(oldSessionBytes)
        const invalidVerify = await host.coordinator.verifyAndRecoverLocalPauseFromBot('boss', {
          confirmedByUser: true,
          reason: 'boss恢复了'
        })
        expect(invalidVerify.ok).toBe(false)
        expect(await fs.readFile(sessionPath, 'utf8')).toBe(oldSessionBytes)
        expect(fsSync.existsSync(stopPath)).toBe(true)
        await resetLastReq()

        // 3. Wrong-account cookie via mode=auto -> verify_and_recover rejects cross-account & restores old session.json!
        mockMode = 'wrong_account'
        await host.httpRouter.handleRequest({
          method: 'POST',
          path: '/api/recruiting/channels/boss/sync-snapshot',
          query: { mode: 'auto' },
          body: makeBossSnap('wrong-acc')
        })
        const wrongVerify = await host.coordinator.verifyAndRecoverLocalPauseFromBot('boss', {
          confirmedByUser: true,
          reason: 'boss恢复了'
        })
        expect(wrongVerify.ok).toBe(false)
        expect(wrongVerify.code).toMatch(/ACCOUNT_IDENTITY_MISMATCH|LOGIN_IDENTITY_MISMATCH/)
        expect(await fs.readFile(sessionPath, 'utf8')).toBe(oldSessionBytes)
        expect(fsSync.existsSync(stopPath)).toBe(true)
        await resetLastReq()

        // 4. Valid fresh cookie via mode=auto -> 0 whoami & disk=old on auto-sync itself, THEN @zp verify_and_recover succeeds!
        mockMode = 'ok'
        await fs.writeFile(callsLog, '', { mode: 0o600 })
        const autoValidRes = await host.httpRouter.handleRequest({
          method: 'POST',
          path: '/api/recruiting/channels/boss/sync-snapshot',
          query: { mode: 'auto' },
          body: makeBossSnap('valid-fresh-qr')
        })
        expect(autoValidRes.status).toBe(200)
        expect((autoValidRes.body as { data: ChannelSessionStatus }).data.state).toBe(
          'intervention_required'
        )
        expect((await fs.readFile(callsLog, 'utf8')).trim()).toBe('')
        expect(await fs.readFile(sessionPath, 'utf8')).toBe(oldSessionBytes)

        const okVerify = await host.coordinator.verifyAndRecoverLocalPauseFromBot('boss', {
          confirmedByUser: true,
          reason: 'boss恢复了'
        })
        expect(okVerify.ok, JSON.stringify(okVerify)).toBe(true)
        expect(okVerify.recovered).toBe(true)
        expect(okVerify.aiCanExecute).toBe(true)
        expect(okVerify.noAutoOutbound).toBe(true)
        expect(okVerify.verifiedAccountName).toBe('合成招聘官')
        expect(host.coordinator.getStatus('boss').state).toBe('human_gui')
        expect(host.coordinator.getStatus('boss').accountId).toBe(uid)
        expect(await fs.readFile(sessionPath, 'utf8')).toContain('fake-wt2-valid-fresh-qr')
        expect(fsSync.existsSync(stopPath)).toBe(false)
        expect(fsSync.existsSync(path.join(bossDataRoot, 'runs', '_dsh-inbox'))).toBe(false)
        expect((await fs.readFile(callsLog, 'utf8')).trim().split('\n').filter(Boolean)).toEqual([
          'GET /wapi/zpuser/wap/getUserInfo.json'
        ])

        // 5. Real risk stop MUST NEVER be bypassed even if mode=auto stashed a valid snapshot!
        await fs.writeFile(callsLog, '', { mode: 0o600 })
        await writeJson0600(stopPath, {
          signal: 'BOSS_RISK_CONFIRMATION_REQUIRED',
          source: 'api',
          observedAt: new Date().toISOString(),
          automaticResume: false,
          recoveryAction: 'manual-verify-before-resume'
        })
        const riskVerify = await host.coordinator.verifyAndRecoverLocalPauseFromBot('boss', {
          confirmedByUser: true,
          reason: 'boss恢复了'
        })
        expect(riskVerify.ok).toBe(false)
        expect(riskVerify.code).toBe('REAL_PLATFORM_RISK_PRESERVED')
        expect((await fs.readFile(callsLog, 'utf8')).trim()).toBe('')
        expect(fsSync.existsSync(stopPath)).toBe(true)
      } finally {
        host.dispose()
      }
    },
    30_000
  )

  it('enforces multi-account slot isolation (boss:default vs boss:slot-2) and cross-account mismatch rollback under BOSS_SESSION_INVALID', async () => {
    const root = await makeTempDir('item733-boss-multi-slot-')
    const stateRoot = path.join(root, 'state')
    const defaultBossDir = path.join(stateRoot, 'boss-operations')
    const defaultSessionPath = path.join(defaultBossDir, 'session.json')
    const defaultStopPath = path.join(defaultBossDir, 'platform-stop.json')
    const observedAt = '2026-12-24T10:02:51.104Z'

    await writeJson0600(path.join(root, '招聘配置', 'boss', '当前配置.json'), {
      schemaVersion: 1,
      workspaceId: 'ws-default',
      account: { expectedUserId: '40149999', label: '主号招聘官' },
      runtime: { sessionCache: defaultSessionPath }
    })
    await writeJson0600(defaultSessionPath, {
      source: 'protocol-qr-login',
      updatedAt: '2026-12-22T10:00:00.000Z',
      cookie: 'wt2=default-old',
      userAgent: 'Mozilla/5.0'
    })
    await writeJson0600(defaultStopPath, {
      signal: 'BOSS_SESSION_INVALID',
      source: 'api',
      observedAt,
      automaticResume: false,
      recoveryAction: 'relogin-qr-required'
    })

    let slot2WhoamiUid = '40149999' // Start with Account A (wrong account for slot-2!)
    let slot2StopHash = ''

    const host = createRecruitingHostPlugin({
      hrWorkspace: root,
      platformStateRoot: stateRoot,
      platformSessionPaths: { boss: defaultSessionPath },
      recruitingSkillsPath: path.join(root, 'dummy-skills'),
      secretStoreOptions: { mode: 'memory' },
      skipMobileBridge: true,
      handoverCooldownRangeMs: [0, 0],
      isPidAlive: () => false,
      cliExecutor: async ({ args, env }) => {
        if (args[1] === 'whoami') {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              ok: true,
              status: 'succeeded',
              data: {
                identity: { userId: slot2WhoamiUid, userName: slot2WhoamiUid === '50998877' ? '副号招聘官' : '主号招聘官' },
                accountName: slot2WhoamiUid === '50998877' ? '副号招聘官' : '主号招聘官',
                probedSessionStop: true,
                platformStopPreserved: true,
                stopCategory: 'session_expired',
                observedStopHash: slot2StopHash,
                stopFileFingerprint: slot2StopHash,
                observedRecordedAt: observedAt,
                slotKey: env.RECRUITING_SLOT_KEY,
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
      const slot2 = await host.configStore.addChannelAccountSlot('boss', {
        accountId: 'slot-2',
        label: '副号'
      })
      host.coordinator.registerAccountSlot(slot2)

      const slot2Key = 'boss:slot-2'
      const ws2 = host.coordinator.getSlotWorkspaceDir(slot2Key)!
      const sd2 = host.coordinator.getSlotStateDir(slot2Key)
      const sess2 = host.coordinator.getPlatformSessionPath(slot2Key)
      const stop2 = path.join(sd2, 'platform-stop.json')

      await writeJson0600(path.join(ws2, '招聘配置', 'boss', '当前配置.json'), {
        schemaVersion: 1,
        workspaceId: 'ws-slot-2',
        account: { expectedUserId: '50998877', label: '副号招聘官' },
        runtime: { sessionCache: sess2 }
      })
      await writeJson0600(sess2, {
        source: 'dsh-browser-oneway-sync',
        updatedAt: '2026-12-22T10:00:00.000Z',
        cookie: 'wt2=slot2-old',
        userAgent: 'Mozilla/5.0'
      })
      const slot2OldBytes = await fs.readFile(sess2, 'utf8')
      slot2StopHash = await writeJson0600(stop2, {
        signal: 'BOSS_SESSION_INVALID',
        source: 'api',
        observedAt,
        automaticResume: false,
        recoveryAction: 'relogin-qr-required'
      })

      await host.coordinator.hydrateFromExistingSession('boss:default')
      await host.coordinator.hydrateFromExistingSession(slot2Key)

      // 1. Account A cookie synced into slot-2 (bound to 50998877) MUST reject & restore old slot-2 session.json!
      const wrongResp = await host.httpRouter.handleRequest({
        method: 'POST',
        path: '/api/recruiting/channels/boss/sync-snapshot',
        body: { accountId: 'slot-2', ...makeBossSnap('slot2-wrong-acc') }
      })
      expect(wrongResp.status).toBe(409)
      expect(await fs.readFile(sess2, 'utf8')).toBe(slot2OldBytes)
      expect(fsSync.existsSync(stop2)).toBe(true)

      // 2. Valid Account B (50998877) recovers slot-2 via mode=auto + verify_and_recover without touching boss:default!
      slot2WhoamiUid = '50998877'
      await host.httpRouter.handleRequest({
        method: 'POST',
        path: '/api/recruiting/channels/boss/sync-snapshot',
        query: { mode: 'auto' },
        body: { accountId: 'slot-2', ...makeBossSnap('slot2-valid-acc') }
      })
      const okSlot2 = await host.coordinator.verifyAndRecoverLocalPauseFromBot('boss', {
        account: 'slot-2',
        confirmedByUser: true,
        reason: '副号已扫码恢复'
      })
      expect(okSlot2.ok).toBe(true)
      expect(okSlot2.recovered).toBe(true)
      expect(await fs.readFile(sess2, 'utf8')).toContain('fake-wt2-slot2-valid-acc')
      expect(fsSync.existsSync(stop2)).toBe(false)

      // boss:default MUST remain completely untouched & isolated!
      expect(host.coordinator.getStatus('boss:default').state).toBe('intervention_required')
      expect(fsSync.existsSync(defaultStopPath)).toBe(true)
      expect(await fs.readFile(defaultSessionPath, 'utf8')).toContain('wt2=default-old')
    } finally {
      host.dispose()
    }
  })

  it('verifies 4-platform horizontal parity (Zhilian non-fatal ledger migrate + browser recovery, Liepin hold auto-clear vs hard stop, 51job mismatch rollback vs hard stop, cookie domain precedence, and BOSS inbox empty-dir cleanup)', async () => {
    const root = await makeTempDir('item733-four-platform-parity-')

    // 1. Cookie domain precedence: canonical www.zhipin.com / .zhipin.com & rd6.zhaopin.com / .zhaopin.com win over login/m subdomains
    const bossNorm = filterAndNormalizeBossCookies([
      { name: 'wt2', value: 'valid-root-wt2', domain: '.zhipin.com', path: '/' },
      { name: 'wt2', value: 'stale-login-wt2', domain: 'login.zhipin.com', path: '/' },
      { name: 'bst', value: 'valid-www-bst', domain: 'www.zhipin.com', path: '/' },
      { name: 'bst', value: 'stale-root-bst', domain: '.zhipin.com', path: '/' }
    ])
    const bossByName = new Map(bossNorm.map((c) => [c.name, c.value]))
    expect(bossByName.get('wt2')).toBe('valid-root-wt2')
    expect(bossByName.get('bst')).toBe('valid-www-bst')

    const zlNorm = filterAndNormalizeZhilianCookies([
      { name: 'at', value: 'valid-rd6-at', domain: 'rd6.zhaopin.com', path: '/' },
      { name: 'at', value: 'stale-passport-at', domain: 'passport.zhaopin.com', path: '/' },
      { name: 'rt', value: 'valid-root-rt', domain: '.zhaopin.com', path: '/' },
      { name: 'rt', value: 'stale-i-rt', domain: 'i.zhaopin.com', path: '/' }
    ])
    const zlByName = new Map(zlNorm.map((c) => [c.name, c.value]))
    expect(zlByName.get('at')).toBe('valid-rd6-at')
    expect(zlByName.get('rt')).toBe('valid-root-rt')

    // 2. BOSS channelInbox cleans up empty `runs/_dsh-inbox/` when `boss-ledger.sqlite` is absent
    const inboxWs = path.join(root, 'inbox-ws')
    await fs.mkdir(inboxWs, { recursive: true })
    const runner = new NodeCliRunner({
      hrWorkspace: inboxWs,
      recruitingSkillsPath: path.join(root, 'dummy-skills'),
      executor: async () => ({ exitCode: 0, stdout: JSON.stringify({ ok: true, data: { items: [] } }), stderr: '' })
    })
    await runner.channelInbox('boss', { workspaceDir: inboxWs })
    expect(fsSync.existsSync(path.join(inboxWs, '招聘档案', 'boss', 'runs', '_dsh-inbox'))).toBe(false)
    expect(fsSync.existsSync(path.join(inboxWs, '招聘档案', 'boss', 'runs'))).toBe(false)

    // Safety proof: pruneEmptyDshBossScratchDirsBeforeLedgerInit NEVER removes anything if a real file exists
    const guardedRoot = path.join(root, 'guarded-boss-data')
    await fs.mkdir(path.join(guardedRoot, 'runs', '_dsh-inbox'), { recursive: true })
    await fs.writeFile(path.join(guardedRoot, 'runs', 'real-run.json'), '{}')
    expect(await pruneEmptyDshBossScratchDirsBeforeLedgerInit(guardedRoot)).toBe(false)
    expect(fsSync.existsSync(path.join(guardedRoot, 'runs', 'real-run.json'))).toBe(true)

    // 3. Zhilian: failing `ledger migrate` during session_expired recovery MUST NOT roll back verified session.json or leave stop unarchived!
    const zlWs = path.join(root, 'zl-ws')
    const zlStateRoot = path.join(root, 'zl-state')
    const zlOpDir = path.join(zlStateRoot, 'zhilian-operations')
    const zlSessionPath = path.join(zlOpDir, 'session.json')
    const zlStopPath = path.join(zlOpDir, 'platform-stop.json')
    const zlObservedAt = '2026-12-24T10:00:00.000Z'
    await writeJson0600(path.join(zlWs, '招聘配置', 'zhilian', '当前配置.json'), {
      version: 2,
      workspaceId: 'ws-zl-733',
      platform: 'zhilian',
      accountId: '88001122',
      sessionCache: zlSessionPath
    })
    await writeJson0600(zlSessionPath, {
      source: 'dsh-browser-oneway-sync',
      updatedAt: '2026-12-22T10:00:00.000Z',
      userAgent: 'Mozilla/5.0',
      cookies: { at: 'old-at', rt: 'old-rt', 'x-zp-device-id': 'd1', 'x-zp-device-sn': 's1', cookieHeader: 'at=old-at; rt=old-rt' }
    })
    const zlStopHash = await writeJson0600(zlStopPath, {
      code: 401,
      httpStatus: 401,
      endpoint: 'session',
      stopCategory: 'session_expired',
      observedAt: zlObservedAt,
      automaticResume: false
    })

    const zlHost = createRecruitingHostPlugin({
      hrWorkspace: zlWs,
      platformStateRoot: zlStateRoot,
      platformSessionPaths: { zhilian: zlSessionPath },
      recruitingSkillsPath: path.join(root, 'dummy-skills'),
      secretStoreOptions: { mode: 'memory' },
      skipMobileBridge: true,
      handoverCooldownRangeMs: [0, 0],
      isPidAlive: () => false,
      cliExecutor: async ({ args }) => {
        if (args[1] === 'whoami') {
          expect(args).toContain('--probe-session-stop')
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              ok: true,
              data: {
                identity: { userId: '88001122', userName: '智联HR' },
                probedSessionStop: true,
                platformStopPreserved: true,
                stopCategory: 'session_expired',
                observedStopHash: zlStopHash,
                stopFileFingerprint: `sha256:${zlStopHash}`,
                observedRecordedAt: zlObservedAt
              }
            }),
            stderr: ''
          }
        }
        if (args[1] === 'ledger' && args[2] === 'migrate') {
          return {
            exitCode: 1,
            stdout: JSON.stringify({ ok: false, error: { code: 'LEDGER_NOT_INITIALIZED', message: 'mock migrate failure' } }),
            stderr: ''
          }
        }
        return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: {} }), stderr: '' }
      }
    })
    try {
      await zlHost.coordinator.hydrateFromExistingSession('zhilian')
      expect(zlHost.coordinator.getStatus('zhilian').state).toBe('intervention_required')
      const zlRes = await zlHost.httpRouter.handleRequest({
        method: 'POST',
        path: '/api/recruiting/channels/zhilian/sync-snapshot',
        body: makeZhilianSnap('zl-new-valid')
      })
      expect(zlRes.status).toBe(200)
      const zlStatus = (zlRes.body as { data: ChannelSessionStatus }).data
      expect(zlStatus.state).toBe('human_gui')
      expect(zlStatus.accountId).toBe('88001122')
      expect(zlStatus.workspaceWarning?.code).toBe('LEDGER_NOT_INITIALIZED')
      expect(await fs.readFile(zlSessionPath, 'utf8')).toContain('fake-at-zl-new-valid')
      expect(fsSync.existsSync(zlStopPath)).toBe(false)
    } finally {
      zlHost.dispose()
    }

    // 3b. Zhilian verify_and_recover recovers directly from embedded browser source during session_expired stop
    await writeJson0600(zlSessionPath, {
      source: 'dsh-browser-oneway-sync',
      updatedAt: '2026-12-22T10:00:00.000Z',
      userAgent: 'Mozilla/5.0',
      cookies: { at: 'old-at', rt: 'old-rt', 'x-zp-device-id': 'd1', 'x-zp-device-sn': 's1', cookieHeader: 'at=old-at; rt=old-rt' }
    })
    await writeJson0600(zlStopPath, {
      code: 401,
      httpStatus: 401,
      endpoint: 'session',
      stopCategory: 'session_expired',
      observedAt: zlObservedAt,
      automaticResume: false
    })
    const zlHost2 = createRecruitingHostPlugin({
      hrWorkspace: zlWs,
      platformStateRoot: zlStateRoot,
      platformSessionPaths: { zhilian: zlSessionPath },
      recruitingSkillsPath: path.join(root, 'dummy-skills'),
      secretStoreOptions: { mode: 'memory' },
      skipMobileBridge: true,
      handoverCooldownRangeMs: [0, 0],
      isPidAlive: () => false,
      cliExecutor: async ({ args }) => {
        if (args[1] === 'whoami') {
          expect(args).toContain('--probe-session-stop')
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              ok: true,
              data: {
                identity: { userId: '88001122', userName: '智联HR' },
                probedSessionStop: true,
                platformStopPreserved: true,
                stopCategory: 'session_expired',
                observedStopHash: zlStopHash,
                stopFileFingerprint: `sha256:${zlStopHash}`,
                observedRecordedAt: zlObservedAt
              }
            }),
            stderr: ''
          }
        }
        return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: {} }), stderr: '' }
      }
    })
    try {
      await zlHost2.coordinator.hydrateFromExistingSession('zhilian')
      expect(zlHost2.coordinator.getStatus('zhilian').state).toBe('intervention_required')
      const zlFreshSnap = makeZhilianSnap('zl-browser-recover-2')
      zlHost2.coordinator.registerBrowserSource('zhilian', {
        getCookies: async () => zlFreshSnap.cookies,
        getUserAgent: async () => zlFreshSnap.userAgent
      })
      const zlRecover = await zlHost2.coordinator.verifyAndRecoverLocalPauseFromBot('zhilian', {
        confirmedByUser: true,
        reason: '智联已重新登录'
      })
      expect(zlRecover.ok, JSON.stringify(zlRecover)).toBe(true)
      expect(zlRecover.recovered).toBe(true)
      expect(await fs.readFile(zlSessionPath, 'utf8')).toContain('fake-at-zl-browser-recover-2')
      expect(fsSync.existsSync(zlStopPath)).toBe(false)
    } finally {
      zlHost2.dispose()
    }

    // 4. Liepin & 51job: hard platform-stop.json stays fail-closed (never auto-deleted) while Liepin ACCOUNT_ON_HOLD clears cleanly
    const lp51Ws = path.join(root, 'lp51-ws')
    const lp51State = path.join(root, 'lp51-state')
    const lpSess = path.join(lp51State, 'liepin-operations', 'session.json')
    const j51Sess = path.join(lp51State, '51job-operations', 'session.json')
    const j51Stop = path.join(lp51State, '51job-operations', 'platform-stop.json')
    await writeJson0600(lpSess, { source: 'dsh-browser-oneway-sync', updatedAt: '2026-12-22T10:00:00.000Z', cookieJar: [{ name: 'UniqueKey', value: 'old-lp', domain: '.liepin.com', path: '/' }] })
    await writeJson0600(j51Sess, { schemaVersion: 1, platform: '51job', source: 'dsh-browser-oneway-sync', updatedAt: '2026-12-22T10:00:00.000Z', userAgent: 'Mozilla/5.0', cookies: [{ name: 'AccessToken', value: 'old-51', domain: '.51job.com', path: '/' }] })
    const j51OldBytes = await fs.readFile(j51Sess, 'utf8')
    await writeJson0600(j51Stop, { code: 'PLATFORM_STOPPED', signal: 'FIFTYONEJOB_RISK_BLOCKED', observedAt: '2026-12-24T10:00:00.000Z', automaticResume: false })

    let clearHoldCalled = 0
    const lp51Exec: CommandExecutor = async ({ args }) => {
      const entry = String(args[0] ?? '')
      const cmd = args[1]
      if (entry.includes('51job')) {
        return {
          exitCode: 3,
          stdout: JSON.stringify({ ok: false, error: { code: 'PLATFORM_STOPPED', message: '51job stopped' } }),
          stderr: ''
        }
      }
      if (cmd === 'doctor') {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            ok: true,
            data: {
              configured: true,
              accountBound: true,
              expectedUserId: 'lp-100',
              companyId: 'co-1',
              account: {
                hold: clearHoldCalled === 0 ? { code: 'LIEPIN_LOGIN_REQUIRED' } : null
              }
            }
          }),
          stderr: ''
        }
      }
      if (cmd === 'workspace' && args[2] === 'clear-hold') {
        clearHoldCalled += 1
        return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: { cleared: true } }), stderr: '' }
      }
      if (cmd === 'whoami') {
        return {
          exitCode: 0,
          stdout: JSON.stringify({ ok: true, data: { identity: { accountId: 'lp-100', companyId: 'co-1', name: '猎聘HR' } } }),
          stderr: ''
        }
      }
      return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: {} }), stderr: '' }
    }
    const lp51Host = createRecruitingHostPlugin({
      hrWorkspace: lp51Ws,
      platformStateRoot: lp51State,
      liepinSessionPath: lpSess,
      platformSessionPaths: { '51job': j51Sess },
      recruitingSkillsPath: path.join(root, 'dummy-skills'),
      secretStoreOptions: { mode: 'memory' },
      skipMobileBridge: true,
      skip51jobTokenExchange: true,
      handoverCooldownRangeMs: [0, 0],
      isPidAlive: () => false,
      cliExecutor: lp51Exec
    })
    try {
      // Liepin login hold auto-clears and commits verified session
      const lpRes = await lp51Host.httpRouter.handleRequest({
        method: 'POST',
        path: '/api/recruiting/channels/liepin/sync-snapshot',
        body: {
          url: 'https://lpt.liepin.com/recommend',
          userAgent: 'Mozilla/5.0 Chrome/145.0.0.0 Safari/537.36',
          cookies: [
            { name: 'UniqueKey', value: 'new-lp-uk', domain: '.liepin.com', path: '/' },
            { name: 'liepin_login_valid', value: '1', domain: '.liepin.com', path: '/' },
            { name: 'XSRF-TOKEN', value: 'xsrf-1', domain: '.liepin.com', path: '/', httpOnly: false }
          ]
        }
      })
      expect(lpRes.status).toBe(200)
      expect(clearHoldCalled).toBe(1)
      expect((lpRes.body as { data: ChannelSessionStatus }).data.state).toBe('human_gui')
      expect(await fs.readFile(lpSess, 'utf8')).toContain('new-lp-uk')

      // 51job hard risk stop stays fail-closed & does NOT auto-delete platform-stop.json or commit unverified cookies
      await lp51Host.coordinator.hydrateFromExistingSession('51job')
      const j51Res = await lp51Host.httpRouter.handleRequest({
        method: 'POST',
        path: '/api/recruiting/channels/51job/sync-snapshot',
        body: {
          url: 'https://ehire.51job.com/MainLogin.aspx',
          userAgent: 'Mozilla/5.0 Chrome/145.0.0.0 Safari/537.36',
          cookies: [{ name: 'AccessToken', value: 'new-51-token', domain: '.51job.com', path: '/' }]
        }
      })
      expect(j51Res.status).toBe(409)
      expect(fsSync.existsSync(j51Stop)).toBe(true)
      expect(lp51Host.coordinator.getStatus('51job').state).toBe('intervention_required')
      expect(await fs.readFile(j51Sess, 'utf8')).toBe(j51OldBytes)
    } finally {
      lp51Host.dispose()
    }
  })
})

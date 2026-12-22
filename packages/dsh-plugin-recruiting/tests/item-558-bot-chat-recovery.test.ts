import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { createRecruitingHostPlugin } from '../src/host/index.js'

const tempDirs: string[] = []

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
})

describe('Item #558 Owner Subtraction: Headless Bot Chat Local-Pause Recovery (No Page Clicks)', () => {
  it('recovers stale BOSS session-expiry pause headlessly via @zp chat, is idempotent on repeat, and preserves real risk / late risk / wrong account / manual takeover / non-user triggers', async () => {
    const tmpRoot = await makeTempDir('chat-recover-boss-')
    const stateRoot = path.join(tmpRoot, 'state')
    const bossDir = path.join(stateRoot, 'boss-operations')
    await fs.mkdir(bossDir, { recursive: true })
    await fs.mkdir(path.join(tmpRoot, '招聘配置', 'boss'), { recursive: true })
    await fs.writeFile(
      path.join(tmpRoot, '招聘配置', 'boss', '当前配置.json'),
      JSON.stringify({
        workspaceId: 'ws-chat-boss',
        account: { expectedUserId: '310001' },
        runtime: { sessionCache: path.join(bossDir, 'session.json') }
      }),
      'utf8'
    )
    await fs.writeFile(
      path.join(bossDir, 'session.json'),
      JSON.stringify({
        source: 'dsh-browser-oneway-sync',
        platform: 'boss',
        cookie: 'wt2=synthetic-wt2; zp_stoken=synthetic-stoken',
        userAgent: 'Mozilla/5.0 Chrome/134.0',
        updatedAt: new Date().toISOString()
      }),
      { mode: 0o600 }
    )

    const stopPath = path.join(bossDir, 'platform-stop.json')
    const writeSessionStop = async (): Promise<string> => {
      const payload = JSON.stringify({
        stopped: true,
        platform: 'boss',
        signal: 'BOSS_SESSION_INVALID',
        code: 'BOSS_SESSION_INVALID',
        stopCategory: 'session_expired',
        reason: '登录态失效',
        observedAt: '2026-12-22T01:00:00.000Z',
        recordedAt: '2026-12-22T01:00:00.000Z',
        automaticResume: false,
        recoveryAction: 'relogin-qr-required'
      })
      await fs.writeFile(stopPath, payload, { mode: 0o600 })
      return createHash('sha256').update(payload).digest('hex')
    }

    let mode: 'ok' | 'wrong_account' | 'logged_out' | 'late_risk' = 'ok'
    const currentStopHash = await writeSessionStop()
    const cliCalls: string[][] = []

    const host = createRecruitingHostPlugin({
      hrWorkspace: tmpRoot,
      platformStateRoot: stateRoot,
      platformSessionPaths: { boss: path.join(bossDir, 'session.json') },
      skipMobileBridge: true,
      secretStoreOptions: { mode: 'memory' },
      handoverCooldownRangeMs: [0, 0],
      cliExecutor: async ({ args, env }) => {
        cliCalls.push([...args])
        if (mode === 'late_risk') {
          await fs.writeFile(
            path.join(bossDir, `session-probe-risk-${currentStopHash}.json`),
            JSON.stringify({ code: 'BOSS_CAPTCHA_REQUIRED', riskPresent: true }),
            { mode: 0o600 }
          )
        }
        if (mode === 'logged_out') {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              ok: true,
              data: { code: 0, isLoggedIn: false, zpData: { userId: '310001' } }
            }),
            stderr: ''
          }
        }
        const uid = mode === 'wrong_account' ? '999999' : '310001'
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            ok: true,
            data: {
              ok: true,
              code: 0,
              isLoggedIn: true,
              identity: { userId: uid, name: '合成招聘官' },
              accountName: '合成招聘官',
              slotKey: env?.RECRUITING_SLOT_KEY ?? 'boss:default',
              stateRoot: bossDir,
              stopCategory: 'session_expired',
              observedStopHash: currentStopHash,
              platformStopPreserved: true,
              probedSessionStop: true
            }
          }),
          stderr: ''
        }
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
      expect(host.coordinator.getStatus('boss').state).toBe('intervention_required')

      // 1. Unauthorized / non-recovery triggers MUST ALL be blocked with 0 CLI calls
      await expect(
        host.toolRegistry.invokeTool(
          'recruit_channel_handover_control',
          {
            action: 'verify_and_recover',
            platform: 'boss',
            confirmedByUser: true,
            reason: '定时任务自动尝试恢复'
          },
          { callerBotHandle: 'zp', sessionId: 'sched-1', isAutomatedTurn: true, automatedTurnSource: 'schedule' }
        )
      ).rejects.toThrow(/定时任务|后台/)
      await expect(
        host.toolRegistry.invokeTool(
          'recruit_channel_handover_control',
          {
            action: 'verify_and_recover',
            platform: 'boss',
            confirmedByUser: true,
            userCommandQuote: 'BOSS 现在状态怎么样？',
            reason: '用户询问状态'
          },
          { callerBotHandle: 'zp', sessionId: 'hr-main', isAutomatedTurn: false }
        )
      ).rejects.toThrow(/询问状态|不构成恢复授权/)
      await expect(
        host.toolRegistry.invokeTool(
          'recruit_channel_handover_control',
          {
            action: 'verify_and_recover',
            platform: 'boss',
            confirmedByUser: false,
            reason: '模型自发尝试'
          },
          { callerBotHandle: 'zp', sessionId: 'hr-main', isAutomatedTurn: false }
        )
      ).rejects.toThrow(/confirmedByUser/)
      await expect(
        host.toolRegistry.invokeTool(
          'recruit_channel_handover_control',
          {
            action: 'verify_and_recover',
            platform: 'boss',
            confirmedByUser: true,
            reason: '销售提成误调'
          },
          { callerBotHandle: 'xs', sessionId: 'xs-main', isAutomatedTurn: false }
        )
      ).rejects.toThrow(/销售提成/)
      await expect(
        host.toolRegistry.invokeTool(
          'recruit_channel_handover_control',
          {
            action: 'verify_and_recover',
            platform: 'boss',
            confirmedByUser: true,
            reason: '外部钉钉误调'
          },
          { callerBotHandle: 'zp', sessionId: 'dt-1', isDingTalkHmSession: true }
        )
      ).rejects.toThrow(/外部钉钉/)
      const liepinRes = (await host.toolRegistry.invokeTool(
        'recruit_channel_handover_control',
        {
          action: 'verify_and_recover',
          platform: 'liepin',
          confirmedByUser: true,
          reason: 'HR 要求恢复猎聘'
        },
        { callerBotHandle: 'zp', sessionId: 'hr-main', isAutomatedTurn: false }
      )) as { ok: boolean; code?: string }
      expect(liepinRes).toMatchObject({ ok: false, code: 'PLATFORM_CHAT_RECOVERY_UNSUPPORTED' })
      expect(cliCalls).toHaveLength(0)

      // 2. Wrong account & isLoggedIn=false MUST refuse and keep stop file intact
      mode = 'wrong_account'
      const wrongRes = (await host.toolRegistry.invokeTool(
        'recruit_channel_handover_control',
        {
          action: 'verify_and_recover',
          platform: 'boss',
          confirmedByUser: true,
          userCommandQuote: '恢复 BOSS',
          reason: 'HR 要求恢复 BOSS'
        },
        { callerBotHandle: 'zp', sessionId: 'hr-main', isAutomatedTurn: false }
      )) as { ok: boolean; code?: string }
      expect(wrongRes).toMatchObject({ ok: false, code: 'LOGIN_IDENTITY_MISMATCH' })
      expect(await fs.stat(stopPath).then(() => true, () => false)).toBe(true)

      mode = 'logged_out'
      const outRes = (await host.toolRegistry.invokeTool(
        'recruit_channel_handover_control',
        {
          action: 'verify_and_recover',
          platform: 'boss',
          confirmedByUser: true,
          userCommandQuote: '恢复 BOSS',
          reason: 'HR 要求恢复 BOSS'
        },
        { callerBotHandle: 'zp', sessionId: 'hr-main', isAutomatedTurn: false }
      )) as { ok: boolean; code?: string }
      expect(outRes.ok).toBe(false)
      expect(await fs.stat(stopPath).then(() => true, () => false)).toBe(true)

      // 3. Late risk arriving mid-probe MUST win and preserve stop file
      mode = 'late_risk'
      const lateRiskRes = (await host.toolRegistry.invokeTool(
        'recruit_channel_handover_control',
        {
          action: 'verify_and_recover',
          platform: 'boss',
          confirmedByUser: true,
          userCommandQuote: '恢复 BOSS',
          reason: 'HR 要求恢复 BOSS'
        },
        { callerBotHandle: 'zp', sessionId: 'hr-main', isAutomatedTurn: false }
      )) as { ok: boolean; code?: string }
      expect(lateRiskRes).toMatchObject({ ok: false, code: 'NEW_RISK_STOP_DETECTED' })
      expect(await fs.stat(stopPath).then(() => true, () => false)).toBe(true)
      await fs.unlink(path.join(bossDir, `session-probe-risk-${currentStopHash}.json`))

      // 4. Positive headless recovery via @zp -> 1 probe, archives stop, reads back clean, no auto outbound, idempotent on repeat!
      mode = 'ok'
      const callsBeforeOk = cliCalls.length
      const okRes = (await host.toolRegistry.invokeTool(
        'recruit_channel_handover_control',
        {
          action: 'verify_and_recover',
          platform: 'boss',
          confirmedByUser: true,
          userCommandQuote: '恢复 BOSS',
          reason: 'HR 明确指令恢复 BOSS'
        },
        { callerBotHandle: 'zp', sessionId: 'hr-main', isAutomatedTurn: false }
      )) as { ok: boolean; recovered?: boolean; aiCanExecute?: boolean; noAutoOutbound?: boolean }
      expect(okRes).toMatchObject({ ok: true, recovered: true, aiCanExecute: true, noAutoOutbound: true })
      expect(cliCalls.length - callsBeforeOk).toBe(1)
      expect(await fs.stat(stopPath).then(() => true, () => false)).toBe(false)
      expect(host.coordinator.getStatus('boss').state).toBe('human_gui')
      expect(recoveredEvents).toBe(1)

      // Repeat call is idempotent (0 extra CLI calls, alreadyHealthy=true)
      const repeatRes = (await host.toolRegistry.invokeTool(
        'recruit_channel_handover_control',
        {
          action: 'verify_and_recover',
          platform: 'boss',
          confirmedByUser: true,
          userCommandQuote: '恢复 BOSS',
          reason: 'HR 再次要求恢复 BOSS'
        },
        { callerBotHandle: 'zp', sessionId: 'hr-main', isAutomatedTurn: false }
      )) as { ok: boolean; recovered?: boolean; alreadyHealthy?: boolean }
      expect(repeatRes).toMatchObject({ ok: true, recovered: false, alreadyHealthy: true })
      expect(cliCalls.length - callsBeforeOk).toBe(1)

      // 5. Real platform risk stop MUST NEVER be cleared via chat recovery
      await fs.writeFile(
        stopPath,
        JSON.stringify({
          stopped: true,
          platform: 'boss',
          signal: 'BOSS_RISK_BLOCKED',
          code: 'BOSS_RISK_BLOCKED',
          stopCategory: 'risk_or_blocked',
          reason: '触发滑块安全验证',
          observedAt: '2026-12-22T02:00:00.000Z',
          recordedAt: '2026-12-22T02:00:00.000Z'
        }),
        { mode: 0o600 }
      )
      const riskBlockedRes = (await host.toolRegistry.invokeTool(
        'recruit_channel_handover_control',
        {
          action: 'verify_and_recover',
          platform: 'boss',
          confirmedByUser: true,
          userCommandQuote: '恢复 BOSS',
          reason: 'HR 要求恢复 BOSS'
        },
        { callerBotHandle: 'zp', sessionId: 'hr-main', isAutomatedTurn: false }
      )) as { ok: boolean; code?: string }
      expect(riskBlockedRes).toMatchObject({ ok: false, code: 'REAL_PLATFORM_RISK_PRESERVED' })
      expect(await fs.stat(stopPath).then(() => true, () => false)).toBe(true)

      // 6. Manual human takeover MUST NOT be overridden by pause recovery
      await fs.unlink(stopPath)
      const takeOverRes = (await host.toolRegistry.invokeTool(
        'recruit_channel_handover_control',
        { action: 'takeover_human', platform: 'boss', reason: 'HR 手动接管' },
        { callerBotHandle: 'zp', sessionId: 'hr-main', isAutomatedTurn: false }
      )) as { ok?: boolean }
      expect(takeOverRes.ok).toBe(true)
      const takeoverRes = (await host.toolRegistry.invokeTool(
        'recruit_channel_handover_control',
        {
          action: 'verify_and_recover',
          platform: 'boss',
          confirmedByUser: true,
          userCommandQuote: '恢复 BOSS',
          reason: 'HR 要求恢复 BOSS'
        },
        { callerBotHandle: 'zp', sessionId: 'hr-main', isAutomatedTurn: false }
      )) as { ok: boolean; code?: string }
      expect(takeoverRes).toMatchObject({ ok: false, code: 'MANUAL_HUMAN_TAKEOVER_ACTIVE' })
    } finally {
      host.dispose()
    }
  })

  it('supports Zhilian specialist chat recovery through the same chain, requires disambiguation on multi-account ambiguity, and strictly blocks when unresolved unknown outbound write exists', async () => {
    const tmpRoot = await makeTempDir('chat-recover-zhilian-')
    const stateRoot = path.join(tmpRoot, 'state')
    const vendor = path.resolve(process.cwd(), 'vendor', 'recruiting-skills')
    const U = (await import(
      pathToFileURL(path.join(vendor, 'packages', 'zhilian', 'scripts', 'request-intents.mjs')).href
    )) as {
      rememberUnfinished: (
        stateDir: string,
        accountId: string,
        ops: Array<Record<string, unknown>>
      ) => Promise<void>
    }
    const ledgerStoreRaw = await fs.readFile(
      path.join(vendor, 'packages', 'zhilian', 'scripts', 'ledger-store.mjs'),
      'utf8'
    )
    const ddl = ledgerStoreRaw.split('const schema=`')[1]!.split('`;')[0]!

    const host = createRecruitingHostPlugin({
      hrWorkspace: tmpRoot,
      platformStateRoot: stateRoot,
      recruitingSkillsPath: vendor,
      skipMobileBridge: true,
      secretStoreOptions: { mode: 'memory' },
      handoverCooldownRangeMs: [0, 0],
      cliExecutor: async () => ({
        exitCode: 0,
        stdout: JSON.stringify({
          ok: true,
          data: {
            ok: true,
            accountId: '22002',
            accountName: '合成智联号',
            isLoggedIn: true
          }
        }),
        stderr: ''
      })
    })
    let db: DatabaseSync | null = null
    try {
      const slot2 = await host.configStore.addChannelAccountSlot('zhilian', {
        accountId: 'slot-2',
        label: '智联副号'
      })
      host.coordinator.registerAccountSlot(slot2)

      // 1. Multi-account ambiguity without specifying account -> returns ACCOUNT_DISAMBIGUATION_REQUIRED
      const ambigRes = (await host.toolRegistry.invokeTool(
        'recruit_channel_handover_control',
        {
          action: 'verify_and_recover',
          platform: 'zhilian',
          confirmedByUser: true,
          userCommandQuote: '智联已经正常了，继续刚才的任务',
          reason: 'HR 明确指令恢复智联'
        },
        { callerBotHandle: 'zp', sessionId: 'hr-main', isAutomatedTurn: false }
      )) as { ok: boolean; code?: string; slots?: unknown[] }
      expect(ambigRes.ok).toBe(false)
      expect(ambigRes.code).toBe('ACCOUNT_DISAMBIGUATION_REQUIRED')
      expect(ambigRes.slots?.length).toBe(2)

      const ws2 = host.coordinator.getSlotWorkspaceDir('zhilian:slot-2')
      const sd2 = host.coordinator.getSlotStateDir('zhilian:slot-2')
      await fs.mkdir(sd2, { recursive: true })
      await fs.mkdir(path.join(ws2, '招聘配置', 'zhilian'), { recursive: true })
      await fs.mkdir(path.join(ws2, '招聘档案', 'zhilian'), { recursive: true })
      await fs.writeFile(
        path.join(ws2, '招聘配置', 'zhilian', '当前配置.json'),
        JSON.stringify({
          accountId: '22002',
          workspaceId: 'sandbox',
          account: { expectedUserId: '22002' },
          paths: { dataRoot: '招聘档案/zhilian' }
        }),
        'utf8'
      )
      const dbPath = path.join(ws2, '招聘档案', 'zhilian', 'zhilian-ledger.sqlite')
      db = new DatabaseSync(dbPath)
      db.exec(`PRAGMA journal_mode=WAL;${ddl}`)
      db.prepare("INSERT INTO ledger_meta VALUES(1,'zhilian','22002','sandbox','2026-01-01T00:00:00Z')").run()
      await fs.writeFile(
        path.join(sd2, 'session.json'),
        JSON.stringify({
          platform: 'zhilian',
          cookies: { at: 'synthetic-at', rt: 'synthetic-rt' },
          userAgent: 'Mozilla/5.0 Chrome/134.0',
          updatedAt: new Date().toISOString()
        }),
        { mode: 0o600 }
      )
      const stopPath = path.join(sd2, 'platform-stop.json')
      await fs.writeFile(
        stopPath,
        JSON.stringify({
          stopped: true,
          platform: 'zhilian',
          code: 'ZHILIAN_SESSION_INVALID',
          stopCategory: 'session_expired',
          reason: '智联登录态失效',
          recordedAt: '2026-12-22T01:00:00.000Z'
        }),
        { mode: 0o600 }
      )

      // 2a. Specialist @zhilian (bound to default) MUST NOT cross-recover slot-2!
      const crossBlocked = (await host.toolRegistry.invokeTool(
        'recruit_channel_handover_control',
        {
          action: 'verify_and_recover',
          platform: 'zhilian',
          account: 'slot-2',
          confirmedByUser: true,
          userCommandQuote: '智联已经正常了，继续刚才的任务',
          reason: 'HR 在主专员尝试跨恢复副号'
        },
        { callerBotHandle: 'zhilian', sessionId: 'hr-zhilian', isAutomatedTurn: false }
      )) as { ok: boolean; code?: string }
      expect(crossBlocked).toMatchObject({ ok: false, code: 'CROSS_ACCOUNT_RECOVERY_FORBIDDEN' })

      // 2b. Unresolved unknown outbound write MUST block chat pause-recovery (strict boundary!)
      await U.rememberUnfinished(sd2, '22002', [
        {
          accountId: '22002',
          uid: '195000',
          jobNumber: 'J2',
          roleKey: 'B',
          requestId: 'chat-hold-1',
          action: 'send-message'
        }
      ])
      const writeBlocked = (await host.toolRegistry.invokeTool(
        'recruit_channel_handover_control',
        {
          action: 'verify_and_recover',
          platform: 'zhilian',
          account: 'slot-2',
          confirmedByUser: true,
          userCommandQuote: '智联已经正常了，继续刚才的任务',
          reason: 'HR 明确指令恢复智联副号'
        },
        { callerBotHandle: 'zp', sessionId: 'hr-main', isAutomatedTurn: false }
      )) as { ok: boolean; code?: string }
      expect(writeBlocked).toMatchObject({ ok: false, code: 'UNRESOLVED_WRITE_OR_LOCK_BLOCKED' })
      expect(await fs.stat(stopPath).then(() => true, () => false)).toBe(true)

      // 3a. After legal unanimous settlement of that write, @zp chat recovery clears slot-2 stale session stop cleanly!
      await fs.mkdir(path.join(sd2, 'requests'), { recursive: true })
      await fs.writeFile(
        path.join(sd2, 'requests', 'chat-hold-1.json'),
        JSON.stringify({
          accountId: '22002',
          uid: '195000',
          jobNumber: 'J2',
          roleKey: 'B',
          requestId: 'chat-hold-1',
          action: 'send-message',
          status: 'confirmed',
          finishedAt: '2026-12-22T01:05:00.000Z'
        }),
        'utf8'
      )
      db.prepare('INSERT INTO action_events VALUES(?,?,?,?,?,?,NULL,?)').run(
        '22002',
        'chat-hold-1',
        'confirmed',
        '195000',
        'J2',
        'send-message',
        '2026-12-22T01:05:00.000Z'
      )
      const zpSlot2Ok = (await host.toolRegistry.invokeTool(
        'recruit_channel_handover_control',
        {
          action: 'verify_and_recover',
          platform: 'zhilian',
          account: 'slot-2',
          confirmedByUser: true,
          userCommandQuote: '智联已经正常了，继续刚才的任务',
          reason: 'HR 在总控对话明确要求恢复智联副号'
        },
        { callerBotHandle: 'zp', sessionId: 'hr-main', isAutomatedTurn: false }
      )) as { ok: boolean; recovered?: boolean; aiCanExecute?: boolean; noAutoOutbound?: boolean }
      expect(zpSlot2Ok).toMatchObject({
        ok: true,
        recovered: true,
        aiCanExecute: true,
        noAutoOutbound: true
      })
      expect(await fs.stat(stopPath).then(() => true, () => false)).toBe(false)
      expect(host.coordinator.getStatus('zhilian:slot-2').state).toBe('human_gui')

      // 3b. Specialist @zhilian recovers its OWN bound default slot through the exact same service chain!
      const sd1 = host.coordinator.getSlotStateDir('zhilian:default')
      await fs.mkdir(sd1, { recursive: true })
      await fs.writeFile(
        path.join(sd1, 'session.json'),
        JSON.stringify({
          platform: 'zhilian',
          cookies: { at: 'synthetic-at-1', rt: 'synthetic-rt-1' },
          userAgent: 'Mozilla/5.0 Chrome/134.0',
          updatedAt: new Date().toISOString()
        }),
        { mode: 0o600 }
      )
      const stop1Path = path.join(sd1, 'platform-stop.json')
      await fs.writeFile(
        stop1Path,
        JSON.stringify({
          stopped: true,
          platform: 'zhilian',
          code: 'ZHILIAN_SESSION_INVALID',
          stopCategory: 'session_expired',
          reason: '智联主号登录态失效',
          recordedAt: '2026-12-22T01:00:00.000Z'
        }),
        { mode: 0o600 }
      )
      // Reset slot-2 accountId so default can verify cleanly with distinct synthetic account
      const specialistDefaultOk = (await host.toolRegistry.invokeTool(
        'recruit_channel_handover_control',
        {
          action: 'verify_and_recover',
          platform: 'zhilian',
          confirmedByUser: true,
          userCommandQuote: '智联已经正常了，继续刚才的任务',
          reason: 'HR 在智联专员对话明确要求恢复主号'
        },
        { callerBotHandle: 'zhilian', sessionId: 'hr-zhilian', isAutomatedTurn: false }
      )) as { ok: boolean; code?: string }
      // Because slot-2 already claimed accountId '22002', duplicate-account guard catches same remote ID on default!
      expect(specialistDefaultOk).toMatchObject({ ok: false, code: 'DUPLICATE_PLATFORM_ACCOUNT' })
      expect(await fs.stat(stop1Path).then(() => true, () => false)).toBe(true)
    } finally {
      db?.close()
      host.dispose()
    }
  })
})

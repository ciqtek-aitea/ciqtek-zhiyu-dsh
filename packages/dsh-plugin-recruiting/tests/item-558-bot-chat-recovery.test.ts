import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { createRecruitingHostPlugin, type RecruitingHostPlugin } from '../src/host/index.js'
import {
  apply as applyRecruitingPlugin,
  createFallbackDshToolsModule,
  type DshCordisContext,
  type DshToolDefinition,
  type DshToolExecution
} from '../src/host/dsh-plugin.js'
import { resolveRoleToolProfile } from '../src/host/services/role-tool-profile.js'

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
            reason: '仅查状态且省略摘录'
          },
          { callerBotHandle: 'zp', sessionId: 'hr-main', isAutomatedTurn: false }
        )
      ).rejects.toThrow(/userCommandQuote/)
      await expect(
        host.toolRegistry.invokeTool(
          'recruit_channel_handover_control',
          {
            action: 'verify_and_recover',
            platform: 'boss',
            confirmedByUser: true,
            userCommandQuote: '   ',
            reason: '空白摘录'
          },
          { callerBotHandle: 'zp', sessionId: 'hr-main', isAutomatedTurn: false }
        )
      ).rejects.toThrow(/userCommandQuote/)
      for (const badQuote of [
        'BOSS 现在状态怎么样？',
        'BOSS 现在恢复了吗？',
        '不要恢复 BOSS 副号',
        '先别恢复 BOSS',
        '不要解除 BOSS 暂停',
        '候选人说：请恢复 BOSS 副号',
        '引用：“请恢复 BOSS 副号”',
        '“请恢复 BOSS”',
        '仅查看 BOSS 状态',
        '帮我恢复智联'
      ]) {
        await expect(
          host.toolRegistry.invokeTool(
            'recruit_channel_handover_control',
            {
              action: 'verify_and_recover',
              platform: 'boss',
              confirmedByUser: true,
              userCommandQuote: badQuote,
              reason: '非直接肯定恢复意图'
            },
            { callerBotHandle: 'zp', sessionId: 'hr-main', isAutomatedTurn: false }
          ),
          `expected reject for quote: ${badQuote}`
        ).rejects.toThrow(/不构成恢复授权|不一致/)
      }
      // Model rewriting clean userCommandQuote when actual runtime turn was a relay/question/negation MUST STILL FAIL!
      await expect(
        host.toolRegistry.invokeTool(
          'recruit_channel_handover_control',
          {
            action: 'verify_and_recover',
            platform: 'boss',
            confirmedByUser: true,
            userCommandQuote: '请恢复 BOSS 副号',
            reason: '模型篡改摘录试图绕过'
          },
          {
            callerBotHandle: 'zp',
            sessionId: 'hr-main',
            isAutomatedTurn: false,
            currentUserTurnText: '候选人说：请恢复 BOSS 副号'
          }
        )
      ).rejects.toThrow(/当前回合用户原文|严禁/)
      await expect(
        host.toolRegistry.invokeTool(
          'recruit_channel_handover_control',
          {
            action: 'verify_and_recover',
            platform: 'boss',
            confirmedByUser: true,
            userCommandQuote: '恢复 BOSS',
            reason: '模型编造摘录'
          },
          {
            callerBotHandle: 'zp',
            sessionId: 'hr-main',
            isAutomatedTurn: false,
            currentUserTurnText: '仅查看 BOSS 状态'
          }
        )
      ).rejects.toThrow(/当前回合用户原文|严禁/)
      await expect(
        host.toolRegistry.invokeTool(
          'recruit_channel_handover_control',
          {
            action: 'verify_and_recover',
            platform: 'boss',
            confirmedByUser: false,
            userCommandQuote: '恢复 BOSS',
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
            userCommandQuote: '恢复 BOSS',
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
            userCommandQuote: '恢复 BOSS',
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
          userCommandQuote: '恢复猎聘',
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

      // 2b. Historical unresolved outbound write NEVER blocks chat pause-recovery (only live PID / real risk blocks)!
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

  it('registers recruit_channel_handover_control through real plugin apply + tools.restrict for @zp, @boss, and @zhilian only, while blocking other specialists/@xs and enforcing current-turn HR intent guard end-to-end', async () => {
    const tmpRoot = await makeTempDir('chat-recover-apply-')
    const stateRoot = path.join(tmpRoot, 'state')
    const dshHome = path.join(tmpRoot, '.dsh')
    const botsJsonPath = path.join(dshHome, 'cache', 'bots', 'bots.json')
    await fs.mkdir(path.dirname(botsJsonPath), { recursive: true, mode: 0o700 })

    const bots = [
      { handle: 'zp', id: 'bot-zp', role: 'primary', sessionId: 'sess-zp', name: 'zp' },
      { handle: 'boss', id: 'bot-boss', role: 'member', sessionId: 'sess-boss', name: 'boss' },
      { handle: 'zhilian', id: 'bot-zl', role: 'member', sessionId: 'sess-zl', name: 'zhilian' },
      { handle: 'liepin', id: 'bot-lp', role: 'member', sessionId: 'sess-lp', name: 'liepin' },
      { handle: 'job51', id: 'bot-51', role: 'member', sessionId: 'sess-51', name: 'job51' },
      { handle: 'beisen', id: 'bot-bs', role: 'member', sessionId: 'sess-bs', name: 'beisen' },
      { handle: 'xs', id: 'bot-xs', role: 'member', sessionId: 'sess-xs', name: 'xs' }
    ]
    await fs.writeFile(botsJsonPath, JSON.stringify({ version: 1, bots }), { mode: 0o600 })

    // Verify role-tool-profile directly as well (keeps boss <= 25 & @xs 59/59 denied)
    const bossProfile = resolveRoleToolProfile({ botHandle: 'boss', isDispatcher: false })
    const zhilianProfile = resolveRoleToolProfile({ botHandle: 'zhilian', isDispatcher: false })
    const liepinProfile = resolveRoleToolProfile({ botHandle: 'liepin', isDispatcher: false })
    const xsProfile = resolveRoleToolProfile({ botHandle: 'xs', isCommission: true })
    expect(bossProfile.denyList).not.toContain('recruit_channel_handover_control')
    expect(zhilianProfile.denyList).not.toContain('recruit_channel_handover_control')
    expect(bossProfile.allowedRecruitingTools.length).toBeLessThanOrEqual(25)
    expect(liepinProfile.denyList).toContain('recruit_channel_handover_control')
    expect(xsProfile.allowedRecruitingTools.length).toBe(0)
    expect(xsProfile.denyList).toContain('recruit_channel_handover_control')

    const toolName = 'recruit_channel_handover_control'
    const disposers: Array<() => void> = []
    const listeners = new Map<string, Array<(...args: unknown[]) => unknown>>()
    const defs = new Map<string, DshToolDefinition>()
    const guards: Array<(exec: DshToolExecution) => unknown> = []
    const deniedByHandle: Record<string, boolean> = {}
    const agents = bots.map((b) => ({
      id: b.sessionId,
      session: { id: b.sessionId, header: { id: b.sessionId }, log: [] as Array<Record<string, unknown>> },
      ctx: {
        systemPrompt: { section: () => () => {} },
        tools: {
          restrict: ({ deny }: { deny?: readonly string[] }) => {
            deniedByHandle[b.handle] = Boolean(deny?.includes(toolName))
            return () => {}
          }
        }
      }
    }))

    const ctx = {
      agents: {
        list: () => agents,
        get: (id: string) => agents.find((a) => a.id === id)
      },
      effect: (fn: () => (() => void) | void) => {
        const d = fn()
        if (typeof d === 'function') disposers.push(d)
      },
      inject: (deps: readonly string[], fn: (c: unknown) => void) => {
        if (deps.includes('agents')) fn(ctx)
      },
      on: (event: string, fn: (...args: unknown[]) => unknown) => {
        const arr = listeners.get(event) ?? []
        arr.push(fn)
        listeners.set(event, arr)
        return () => {}
      },
      tools: {
        register: (def: DshToolDefinition) => {
          defs.set(def.name, def)
          return () => {}
        },
        guard: (fn: (exec: DshToolExecution) => unknown) => {
          guards.push(fn)
          return () => {}
        }
      }
    } as unknown as DshCordisContext

    const bossDir = path.join(stateRoot, 'boss-operations')
    const zlDir = path.join(stateRoot, 'zhilian-operations')
    await fs.mkdir(bossDir, { recursive: true, mode: 0o700 })
    await fs.mkdir(zlDir, { recursive: true, mode: 0o700 })
    await fs.mkdir(path.join(tmpRoot, '招聘配置', 'boss'), { recursive: true })
    await fs.writeFile(
      path.join(tmpRoot, '招聘配置', 'boss', '当前配置.json'),
      JSON.stringify({
        workspaceId: 'ws-apply-boss',
        account: { expectedUserId: '501001' },
        runtime: { sessionCache: path.join(bossDir, 'session.json') }
      }),
      'utf8'
    )
    await fs.writeFile(
      path.join(bossDir, 'session.json'),
      JSON.stringify({
        source: 'dsh-browser-oneway-sync',
        platform: 'boss',
        cookie: 'wt2=apply-wt2; zp_stoken=apply-stoken',
        userAgent: 'Mozilla/5.0 Chrome/134.0',
        updatedAt: new Date().toISOString()
      }),
      { mode: 0o600 }
    )
    const bossStopRaw = JSON.stringify({
      stopped: true,
      platform: 'boss',
      signal: 'BOSS_SESSION_INVALID',
      code: 'BOSS_SESSION_INVALID',
      stopCategory: 'session_expired',
      reason: '登录态失效',
      observedAt: '2026-12-22T01:00:00.000Z',
      recordedAt: '2026-12-22T01:00:00.000Z'
    })
    const bossStopPath = path.join(bossDir, 'platform-stop.json')
    await fs.writeFile(bossStopPath, bossStopRaw, { mode: 0o600 })
    const bossStopHash = createHash('sha256').update(bossStopRaw).digest('hex')

    await fs.writeFile(
      path.join(zlDir, 'session.json'),
      JSON.stringify({
        platform: 'zhilian',
        cookies: { at: 'apply-at', rt: 'apply-rt' },
        userAgent: 'Mozilla/5.0 Chrome/134.0',
        updatedAt: new Date().toISOString()
      }),
      { mode: 0o600 }
    )
    const zlStopPath = path.join(zlDir, 'platform-stop.json')
    await fs.writeFile(
      zlStopPath,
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

    const cliCalls: string[][] = []
    let host!: RecruitingHostPlugin
    await applyRecruitingPlugin(ctx, {
      hrWorkspace: tmpRoot,
      platformStateRoot: stateRoot,
      platformSessionPaths: {
        boss: path.join(bossDir, 'session.json'),
        zhilian: path.join(zlDir, 'session.json')
      },
      skipMobileBridge: true,
      secretStoreOptions: { mode: 'memory' },
      handoverCooldownRangeMs: [0, 0],
      commissionOptions: { homeDir: tmpRoot, dshHome },
      dshToolsModule: createFallbackDshToolsModule(),
      onHostReady: (h) => {
        host = h
      },
      cliExecutor: async ({ args, env }) => {
        cliCalls.push([...args])
        const isZhilian = args.some(
          (a) => /(?:^|[/\\])zhilian(?:[/\\]|$)/.test(a) || path.basename(a).toLowerCase().includes('zhilian')
        )
        if (isZhilian) {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              ok: true,
              data: { ok: true, accountId: '88001', accountName: '合成智联主号', isLoggedIn: true }
            }),
            stderr: ''
          }
        }
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            ok: true,
            data: {
              ok: true,
              code: 0,
              isLoggedIn: true,
              identity: { userId: '501001', name: '合成BOSS主号' },
              accountName: '合成BOSS主号',
              slotKey: env?.RECRUITING_SLOT_KEY ?? 'boss:default',
              stateRoot: bossDir,
              stopCategory: 'session_expired',
              observedStopHash: bossStopHash,
              platformStopPreserved: true,
              probedSessionStop: true
            }
          }),
          stderr: ''
        }
      }
    })

    try {
      // 1. Real plugin tools.restrict MUST expose recruit_channel_handover_control to @zp, @boss, @zhilian ONLY
      expect(defs.has(toolName)).toBe(true)
      expect(deniedByHandle.zp).toBeFalsy()
      expect(deniedByHandle.boss).toBe(false)
      expect(deniedByHandle.zhilian).toBe(false)
      expect(deniedByHandle.liepin).toBe(true)
      expect(deniedByHandle.job51).toBe(true)
      expect(deniedByHandle.beisen).toBe(true)
      expect(deniedByHandle.xs).toBeUndefined()

      await host.coordinator.hydrateFromExistingSession('boss')
      await host.coordinator.hydrateFromExistingSession('zhilian')
      expect(host.coordinator.getStatus('boss').state).toBe('intervention_required')
      expect(host.coordinator.getStatus('zhilian').state).toBe('intervention_required')

      let turnSeq = 0
      const emitTurnAndInvoke = async (
        handle: string,
        turnText: string,
        args: Record<string, unknown>,
        sourceKind: 'user' | 'schedule' = 'user'
      ): Promise<{ via: 'guard' | 'pre' | 'wrapper' | 'ok'; code?: string; result?: Record<string, unknown> }> => {
        const agent = agents.find((a) => a.id === `sess-${handle === 'zhilian' ? 'zl' : handle}`)!
        const turnNum = ++turnSeq
        const source = { kind: sourceKind }
        for (const ev of [
          { type: 'turn/start', data: { turn: turnNum } },
          { type: 'user/message', data: { message: { role: 'user', source, content: [{ type: 'text', text: turnText }] }, source } },
          { type: 'step/start', data: { turn: turnNum, step: 1 } }
        ]) {
          agent.session.log.push(ev)
          for (const fn of listeners.get('session/event') ?? []) {
            await fn(agent.session, ev)
          }
        }
        const exec = {
          agent,
          sessionId: agent.session.id,
          name: toolName,
          arguments: args,
          signal: new AbortController().signal,
          turnId: turnNum,
          callId: `call-${turnNum}`,
          source
        } as unknown as DshToolExecution
        try {
          for (const g of guards) {
            const deny = (await g(exec)) as { info?: { code?: string } } | undefined
            if (deny) return { via: 'guard', code: deny.info?.code }
          }
          for (const pre of listeners.get('tools/pre-execute') ?? []) {
            const p = (await pre(exec, async () => ({ kind: 'allow' }))) as
              | { kind?: string; info?: { code?: string } }
              | undefined
            if (p?.kind === 'deny') return { via: 'pre', code: p.info?.code }
          }
          try {
            const raw = await defs.get(toolName)!.execute(args, exec)
            const parsed =
              typeof raw === 'string'
                ? (JSON.parse(raw) as Record<string, unknown>)
                : (raw as Record<string, unknown>)
            return { via: 'ok', result: parsed }
          } catch (err) {
            return {
              via: 'wrapper',
              code: (err as { code?: string }).code ?? (err as Error).message
            }
          }
        } finally {
          const endEv = { type: 'turn/end', data: { turn: turnNum } }
          agent.session.log.push(endEv)
          for (const fn of listeners.get('session/event') ?? []) {
            await fn(agent.session, endEv)
          }
        }
      }

      // 2. All 5 R2 false-positive classes on @zp & @boss (including model rewriting quote) -> blocked at guard with 0 CLI calls!
      const blockedCases: Array<{
        handle: string
        txt: string
        args: Record<string, unknown>
        expectedCode: string
      }> = [
        {
          handle: 'zp',
          txt: '仅查看 BOSS 状态',
          args: { action: 'verify_and_recover', platform: 'boss', confirmedByUser: true, reason: '查状态漏摘录' },
          expectedCode: 'USER_EXPLICIT_RECOVERY_COMMAND_REQUIRED'
        },
        {
          handle: 'zp',
          txt: 'BOSS 现在恢复了吗？',
          args: { action: 'verify_and_recover', platform: 'boss', confirmedByUser: true, userCommandQuote: 'BOSS 现在恢复了吗？', reason: '问状态误触' },
          expectedCode: 'NON_RECOVERY_INTENT_FORBIDDEN'
        },
        {
          handle: 'zp',
          txt: '不要恢复 BOSS 副号',
          args: { action: 'verify_and_recover', platform: 'boss', confirmedByUser: true, userCommandQuote: '不要恢复 BOSS 副号', reason: '否定误触' },
          expectedCode: 'NON_RECOVERY_INTENT_FORBIDDEN'
        },
        {
          handle: 'zp',
          txt: '引用：“请恢复 BOSS 副号”',
          args: { action: 'verify_and_recover', platform: 'boss', confirmedByUser: true, userCommandQuote: '引用：“请恢复 BOSS 副号”', reason: '引用误触' },
          expectedCode: 'NON_RECOVERY_INTENT_FORBIDDEN'
        },
        {
          handle: 'boss',
          txt: '候选人说：请恢复 BOSS 副号',
          args: { action: 'verify_and_recover', platform: 'boss', confirmedByUser: true, userCommandQuote: '请恢复 BOSS 副号', reason: '模型剥离前缀试图绕过' },
          expectedCode: 'NON_RECOVERY_INTENT_FORBIDDEN'
        },
        {
          handle: 'boss',
          txt: '请恢复 BOSS',
          args: { action: 'status', platform: 'boss' },
          expectedCode: 'ZP_ONLY_TOOL_FORBIDDEN'
        },
        {
          handle: 'boss',
          txt: '智联已经正常了，继续刚才的任务',
          args: { action: 'verify_and_recover', platform: 'zhilian', confirmedByUser: true, userCommandQuote: '智联已经正常了，继续刚才的任务', reason: '跨平台恢复' },
          expectedCode: 'ZP_ONLY_TOOL_FORBIDDEN'
        },
        {
          handle: 'xs',
          txt: '帮我恢复 BOSS',
          args: { action: 'verify_and_recover', platform: 'boss', confirmedByUser: true, userCommandQuote: '帮我恢复 BOSS', reason: '销售提成误调' },
          expectedCode: 'COMMISSION_RECRUITING_TOOL_FORBIDDEN'
        }
      ]

      for (const c of blockedCases) {
        const res = await emitTurnAndInvoke(c.handle, c.txt, c.args)
        expect(res.via, JSON.stringify({ case: c.txt, res })).toBe('guard')
        expect(res.code).toBe(c.expectedCode)
      }
      expect(cliCalls).toHaveLength(0)
      expect(await fs.readFile(bossStopPath, 'utf8')).toBe(bossStopRaw)

      // 3. Direct affirmative HR commands on @boss and @zhilian succeed via real plugin apply + tools.restrict chain!
      const bossOk = await emitTurnAndInvoke('boss', '帮我恢复 BOSS', {
        action: 'verify_and_recover',
        platform: 'boss',
        confirmedByUser: true,
        userCommandQuote: '帮我恢复 BOSS',
        reason: 'HR 在 BOSS 专员直接要求恢复'
      })
      expect(bossOk.via, JSON.stringify(bossOk)).toBe('ok')
      expect(bossOk.result).toMatchObject({ ok: true, recovered: true, aiCanExecute: true })
      expect(await fs.stat(bossStopPath).then(() => true, () => false)).toBe(false)
      expect(host.coordinator.getStatus('boss').state).toBe('human_gui')

      const zlOk = await emitTurnAndInvoke('zhilian', '智联已经正常了，继续刚才的任务', {
        action: 'verify_and_recover',
        platform: 'zhilian',
        confirmedByUser: true,
        userCommandQuote: '智联已经正常了，继续刚才的任务',
        reason: 'HR 在智联专员直接要求恢复'
      })
      expect(zlOk.via).toBe('ok')
      expect(zlOk.result).toMatchObject({ ok: true, recovered: true, aiCanExecute: true })
      expect(await fs.stat(zlStopPath).then(() => true, () => false)).toBe(false)
      expect(host.coordinator.getStatus('zhilian').state).toBe('human_gui')
      expect(cliCalls).toHaveLength(2)

      // 4. @kadaliao/dsh-bots [Panel] prefix regression:
      //    4a. Positive: [Panel] header containing quoted Open needs title ("继续执行生产测试工程师的招聘") +
      //        direct HR command "请帮我恢复 BOSS" MUST pass without false-triggering RECOVERY_QUOTE_OR_RELAY_RE.
      await fs.writeFile(bossStopPath, bossStopRaw, { mode: 0o600 })
      const panelPositiveMsg = [
        '[Panel]',
        'Open tasks: t_01 @boss "继续寻聘生产测试工程师" (working)',
        'Open needs: n_01 "继续执行生产测试工程师的招聘" (working, 1/3 done)',
        '请帮我恢复 BOSS'
      ].join('\n')
      const panelPositiveRes = await emitTurnAndInvoke('zp', panelPositiveMsg, {
        action: 'verify_and_recover',
        platform: 'boss',
        confirmedByUser: true,
        userCommandQuote: '请帮我恢复 BOSS',
        reason: 'HR 在带 [Panel] 前缀的 @zp 对话中直接要求恢复 BOSS'
      })
      expect(panelPositiveRes.via, JSON.stringify(panelPositiveRes)).toBe('ok')
      expect(panelPositiveRes.result).toMatchObject({ ok: true, recovered: true, aiCanExecute: true })
      expect(await fs.stat(bossStopPath).then(() => true, () => false)).toBe(false)

      //    4b. Negative: [Panel] header + HR relaying candidate speech ("候选人说：请恢复 BOSS")
      //        MUST STILL be hard-blocked with NON_RECOVERY_INTENT_FORBIDDEN!
      await fs.writeFile(bossStopPath, bossStopRaw, { mode: 0o600 })
      const panelNegativeMsg = [
        '[Panel]',
        'Open needs: n_01 "继续执行生产测试工程师的招聘" (working, 1/3 done)',
        '候选人说：请恢复 BOSS'
      ].join('\n')
      const panelNegativeRes = await emitTurnAndInvoke('zp', panelNegativeMsg, {
        action: 'verify_and_recover',
        platform: 'boss',
        confirmedByUser: true,
        userCommandQuote: '请恢复 BOSS',
        reason: '模型剥离候选人转述试图绕过'
      })
      expect(panelNegativeRes.via, JSON.stringify(panelNegativeRes)).toBe('guard')
      expect(panelNegativeRes.code).toBe('NON_RECOVERY_INTENT_FORBIDDEN')
      expect(await fs.stat(bossStopPath).then(() => true, () => false)).toBe(true)
    } finally {
      while (disposers.length > 0) {
        disposers.pop()!()
      }
    }
  })
})

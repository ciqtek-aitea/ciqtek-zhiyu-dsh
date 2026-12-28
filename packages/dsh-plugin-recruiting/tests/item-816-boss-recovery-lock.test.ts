import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { isExplicitHrRecoveryQuoteAllowed } from '../src/host/guard-policy.js'
import { createRecruitingHostPlugin } from '../src/host/index.js'
import { evaluateBackgroundAutoReloginCandidate } from '../src/host/services/auto-relogin-guard.js'
import { SpecialistBlockerWatcher } from '../src/host/services/specialist-blocker-watcher.js'

const tempDirs: string[] = []

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

async function writeJson(filePath: string, data: unknown): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true })
  await fs.writeFile(filePath, JSON.stringify(data, null, 2), 'utf8')
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
})

describe('Item #816 Fix A: [URGENT_BLOCKER_ESCALATION] enforces verify_and_recover BEFORE resuming ticket on BOSS/Zhilian session expiry', () => {
  it('injects explicit verify_and_recover instruction before bot_send_message(ticket) for BOSS_SESSION_INVALID & ZHILIAN_SESSION_INVALID', async () => {
    const root = await makeTempDir('item816-fixa-')
    const stateRoot = path.join(root, 'state')
    const botsDir = path.join(root, 'bots')
    await writeJson(path.join(botsDir, 'bots.json'), {
      bots: [{ id: 'b-zp', handle: 'zp', role: 'primary', sessionId: 'sess-zp' }]
    })

    const host = createRecruitingHostPlugin({
      hrWorkspace: root,
      platformStateRoot: stateRoot,
      skipMobileBridge: true,
      secretStoreOptions: { mode: 'memory' },
      cliExecutor: async () => ({ exitCode: 0, stdout: '{}', stderr: '' })
    })

    const deliveredTexts: string[] = []
    try {
      const watcher = new SpecialistBlockerWatcher({
        configStore: host.configStore,
        platformStateRoot: stateRoot,
        botsCacheDir: botsDir,
        graceWindowMs: 10,
        deliverToDispatcher: async ({ text }) => {
          deliveredTexts.push(text)
          return true
        }
      })

      watcher.observeToolOrCliBlocker({
        platform: 'boss',
        accountSlotId: 'default',
        sessionId: 'ticket-t1234abcd',
        errorCode: 'BOSS_SESSION_INVALID',
        errorMessage: 'BOSS 登录态已失效，请重新扫码登录'
      })
      watcher.observeToolOrCliBlocker({
        platform: 'zhilian',
        accountSlotId: 'default',
        sessionId: 'ticket-t5678efab',
        errorCode: 'ZHILIAN_SESSION_INVALID',
        errorMessage: '智联登录态失效，请重新登录'
      })
      await new Promise((r) => setTimeout(r, 50))
      watcher.dispose()

      expect(deliveredTexts).toHaveLength(2)
      for (const text of deliveredTexts) {
        expect(text).toContain('verify_and_recover')
        expect(text).toContain('recruit_channel_handover_control')
        expect(text).toContain('confirmedByUser: true')
        expect(text).toContain('严禁跳过 verify_and_recover 直接向专员派单')
        expect(text).toContain('bot_send_message(ticket:')
      }
      expect(deliveredTexts[0]).toContain('platform: "boss"')
      expect(deliveredTexts[1]).toContain('platform: "zhilian"')
    } finally {
      host.dispose()
    }
  })
})

describe('Item #816 Fix B: EXPLICIT_HR_RECOVERY_ACTION_RE accepts natural spoken Chinese login confirmations & rejects negations/questions/quotes', () => {
  it('allows all natural spoken Chinese re-login confirmations', () => {
    const allowedPhrases = [
      '已经登录',
      '已经登录了',
      '已重登',
      '重新登录了',
      '登录完成',
      '登好了',
      '重新扫码完成',
      '扫完码了',
      '重新扫好了',
      'BOSS 已经登录，继续吧',
      '智联重新扫码完成'
    ]
    for (const phrase of allowedPhrases) {
      expect(isExplicitHrRecoveryQuoteAllowed(phrase), `should allow: ${phrase}`).toBe(true)
    }
  })

  it('strictly rejects negations, questions, and third-party quotes/relays', () => {
    const blockedPhrases = [
      '还没登录',
      '还没登好',
      '不要恢复BOSS',
      '先别恢复，等会再弄',
      '已经登录了吗？',
      '登录完成了吗',
      'BOSS 扫完码了吗？',
      '候选人说已经登录了',
      '同事转发说重新扫码完成了',
      '「已经登录」'
    ]
    for (const phrase of blockedPhrases) {
      expect(isExplicitHrRecoveryQuoteAllowed(phrase), `should block: ${phrase}`).toBe(false)
    }
  })
})

describe('Item #816 Fix C: Bounded 1-shot mode=auto auto-relogin-sync on brand-new wt2/at hash (0 risk, atomic rollback)', () => {
  it('unit-validates evaluateBackgroundAutoReloginCandidate invariants', () => {
    const oldDisk = { cookie: 'wt2=old-wt2-token; __zp_stoken__=old-stoken' }
    const newSnap = {
      url: 'https://www.zhipin.com/web/boss/recommend',
      userAgent: 'Chrome/134',
      cookies: [{ name: 'wt2', value: 'brand-new-wt2-token', domain: '.zhipin.com', path: '/' }]
    }
    const okEval = evaluateBackgroundAutoReloginCandidate({
      platform: 'boss',
      isSessionExpiryOnly: true,
      riskEvidencePresent: false,
      snapshot: newSnap,
      diskSessionObj: oldDisk
    })
    expect(okEval.allowAutoRelogin).toBe(true)
    expect(okEval.reason).toBe('eligible_new_core_cookie')

    // Unchanged wt2 -> blocked
    const sameEval = evaluateBackgroundAutoReloginCandidate({
      platform: 'boss',
      isSessionExpiryOnly: true,
      riskEvidencePresent: false,
      snapshot: {
        ...newSnap,
        cookies: [{ name: 'wt2', value: 'old-wt2-token', domain: '.zhipin.com', path: '/' }]
      },
      diskSessionObj: oldDisk
    })
    expect(sameEval.allowAutoRelogin).toBe(false)
    expect(sameEval.reason).toBe('cookie_unchanged_vs_disk')

    // Login URL -> blocked
    const loginUrlEval = evaluateBackgroundAutoReloginCandidate({
      platform: 'boss',
      isSessionExpiryOnly: true,
      riskEvidencePresent: false,
      snapshot: { ...newSnap, url: 'https://www.zhipin.com/web/user/login' },
      diskSessionObj: oldDisk
    })
    expect(loginUrlEval.allowAutoRelogin).toBe(false)
    expect(loginUrlEval.reason).toBe('not_logged_in_workbench_url')

    // Risk evidence -> blocked
    const riskEval = evaluateBackgroundAutoReloginCandidate({
      platform: 'boss',
      isSessionExpiryOnly: true,
      riskEvidencePresent: true,
      snapshot: newSnap,
      diskSessionObj: oldDisk
    })
    expect(riskEval.allowAutoRelogin).toBe(false)
    expect(riskEval.reason).toBe('risk_evidence_present')

    // Already attempted hash -> bounded 1-shot blocked
    const repeatEval = evaluateBackgroundAutoReloginCandidate({
      platform: 'boss',
      isSessionExpiryOnly: true,
      riskEvidencePresent: false,
      snapshot: newSnap,
      diskSessionObj: oldDisk,
      attemptedCookieHashes: new Set([okEval.newCookieHash!])
    })
    expect(repeatEval.allowAutoRelogin).toBe(false)
    expect(repeatEval.reason).toBe('already_attempted_cookie_hash')
  })

  it('auto-recovers BOSS pure BOSS_SESSION_INVALID stop on mode=auto with brand-new wt2, keeps 0 whoami on same wt2, and NEVER auto-recovers on risk/probe-risk or identity mismatch', async () => {
    const root = await makeTempDir('item816-fixc-boss-')
    const stateRoot = path.join(root, 'state')
    const bossDir = path.join(stateRoot, 'boss-operations')
    const bossSessionPath = path.join(bossDir, 'session.json')
    const bossStopPath = path.join(bossDir, 'platform-stop.json')

    await writeJson(bossSessionPath, {
      source: 'dsh-browser-oneway-sync',
      platform: 'boss',
      cookie: 'wt2=expired-wt2-v1; __zp_stoken__=st1',
      userAgent: 'Mozilla/5.0 Chrome/134.0',
      updatedAt: '2026-12-28T01:00:00.000Z'
    })
    await writeJson(path.join(root, '招聘配置', 'boss', '当前配置.json'), {
      account: { expectedUserId: 'boss-uid-816', accountName: '测试招聘专员' }
    })
    const stopObservedAt = '2026-12-28T02:00:00.000Z'
    await writeJson(bossStopPath, {
      code: 'BOSS_SESSION_INVALID',
      stopCategory: 'session_expired',
      reason: 'BOSS 登录态失效',
      observedAt: stopObservedAt
    })
    const stopSha256 = createHash('sha256').update(await fs.readFile(bossStopPath, 'utf8')).digest('hex')
    const realBossDir = await fs.realpath(bossDir)

    let whoamiCalls = 0
    let whoamiAccountId = 'boss-uid-816'

    const host = createRecruitingHostPlugin({
      hrWorkspace: root,
      platformStateRoot: stateRoot,
      platformSessionPaths: { boss: bossSessionPath },
      skipMobileBridge: true,
      secretStoreOptions: { mode: 'memory' },
      handoverCooldownRangeMs: [0, 0],
      sleep: async () => undefined,
      cliExecutor: async ({ args }) => {
        const sub = args[1] ?? ''
        if (sub === 'whoami') {
          whoamiCalls += 1
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              ok: true,
              data: {
                ok: true,
                isLoggedIn: true,
                accountId: whoamiAccountId,
                userId: whoamiAccountId,
                accountName: '测试招聘专员',
                probedSessionStop: true,
                platformStopPreserved: true,
                stopCategory: 'session_expired',
                observedStopHash: stopSha256,
                stopFileFingerprint: `sha256:${stopSha256}`,
                slotKey: 'boss:default',
                stateRoot: realBossDir,
                observedRecordedAt: stopObservedAt
              }
            }),
            stderr: ''
          }
        }
        return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: {} }), stderr: '' }
      }
    })

    try {
      // 1. mode=auto with SAME expired wt2 -> 0 whoami, stop stays, disk stays unchanged!
      await host.coordinator.syncFromBrowserInHumanMode(
        'boss',
        {
          url: 'https://www.zhipin.com/web/boss/recommend',
          userAgent: 'Mozilla/5.0 Chrome/134.0',
          cookies: [
            { name: 'wt2', value: 'expired-wt2-v1', domain: '.zhipin.com', path: '/' },
            { name: '__zp_stoken__', value: 'st1', domain: '.zhipin.com', path: '/' }
          ]
        },
        'default',
        { background: true }
      )
      expect(whoamiCalls).toBe(0)
      await expect(fs.stat(bossStopPath)).resolves.toBeTruthy()

      // 2. mode=auto with NEW wt2 while session-probe-risk file exists -> 0 whoami, NEVER auto-recovers!
      const probeRiskFile = path.join(bossDir, 'session-probe-risk-deadbeef.json')
      await writeJson(probeRiskFile, { code: 'BOSS_RISK_CONFIRMATION_REQUIRED', risk: true })
      await host.coordinator.syncFromBrowserInHumanMode(
        'boss',
        {
          url: 'https://www.zhipin.com/web/boss/recommend',
          userAgent: 'Mozilla/5.0 Chrome/134.0',
          cookies: [
            { name: 'wt2', value: 'fresh-wt2-v2-riskblocked', domain: '.zhipin.com', path: '/' },
            { name: '__zp_stoken__', value: 'st2', domain: '.zhipin.com', path: '/' }
          ]
        },
        'default',
        { background: true }
      )
      expect(whoamiCalls).toBe(0)
      await fs.unlink(probeRiskFile)

      // 3. mode=auto with NEW wt2 but WRONG account identity -> rejects with LOGIN_IDENTITY_MISMATCH & rolls back disk session.json cleanly!
      whoamiAccountId = 'boss-wrong-other-user'
      await expect(
        host.coordinator.syncFromBrowserInHumanMode(
          'boss',
          {
            url: 'https://www.zhipin.com/web/boss/recommend',
            userAgent: 'Mozilla/5.0 Chrome/134.0',
            cookies: [
              { name: 'wt2', value: 'fresh-wt2-v3-wrong-user', domain: '.zhipin.com', path: '/' },
              { name: '__zp_stoken__', value: 'st3', domain: '.zhipin.com', path: '/' }
            ]
          },
          'default',
          { background: true }
        )
      ).rejects.toThrow(/不一致|MISMATCH/)
      expect(whoamiCalls).toBe(1)
      const diskAfterMismatch = await fs.readFile(bossSessionPath, 'utf8')
      expect(diskAfterMismatch).toContain('expired-wt2-v1')
      await expect(fs.stat(bossStopPath)).resolves.toBeTruthy()

      // Bounded 1-shot: repeating the SAME failed wt2 hash does NOT call whoami again!
      await host.coordinator.syncFromBrowserInHumanMode(
        'boss',
        {
          url: 'https://www.zhipin.com/web/boss/recommend',
          userAgent: 'Mozilla/5.0 Chrome/134.0',
          cookies: [
            { name: 'wt2', value: 'fresh-wt2-v3-wrong-user', domain: '.zhipin.com', path: '/' },
            { name: '__zp_stoken__', value: 'st3', domain: '.zhipin.com', path: '/' }
          ]
        },
        'default',
        { background: true }
      )
      expect(whoamiCalls).toBe(1)

      // 4. mode=auto with brand-new valid wt2 for the RIGHT account -> auto-relogin-sync succeeds & archives stop!
      whoamiAccountId = 'boss-uid-816'
      const recoveredStatus = await host.coordinator.syncFromBrowserInHumanMode(
        'boss',
        {
          url: 'https://www.zhipin.com/web/boss/recommend',
          userAgent: 'Mozilla/5.0 Chrome/134.0',
          cookies: [
            { name: 'wt2', value: 'fresh-wt2-v4-valid', domain: '.zhipin.com', path: '/' },
            { name: '__zp_stoken__', value: 'st4', domain: '.zhipin.com', path: '/' }
          ]
        },
        'default',
        { background: true }
      )
      expect(whoamiCalls).toBe(2)
      expect(recoveredStatus.state).toBe('human_gui')
      expect(recoveredStatus.interventionCode).toBeNull()
      await expect(fs.stat(bossStopPath)).rejects.toThrow()
      const diskAfterSuccess = await fs.readFile(bossSessionPath, 'utf8')
      expect(diskAfterSuccess).toContain('fresh-wt2-v4-valid')
    } finally {
      host.dispose()
    }
  })

  it('auto-recovers Zhilian pure ZHILIAN_SESSION_INVALID stop on mode=auto with brand-new at cookie and blocks risk stop', async () => {
    const root = await makeTempDir('item816-fixc-zl-')
    const stateRoot = path.join(root, 'state')
    const zlDir = path.join(stateRoot, 'zhilian-operations')
    const zlSessionPath = path.join(zlDir, 'session.json')
    const zlStopPath = path.join(zlDir, 'platform-stop.json')

    await writeJson(zlSessionPath, {
      source: 'dsh-browser-oneway-sync',
      platform: 'zhilian',
      cookie: 'rt=old-rt; at=expired-at-v1',
      userAgent: 'Mozilla/5.0 Chrome/134.0',
      updatedAt: '2026-12-28T01:00:00.000Z'
    })
    const zlStopObservedAt = '2026-12-28T02:00:00.000Z'
    await writeJson(zlStopPath, {
      code: 'ZHILIAN_SESSION_INVALID',
      stopCategory: 'session_expired',
      reason: '智联登录态失效',
      observedAt: zlStopObservedAt
    })
    const zlStopSha256 = createHash('sha256').update(await fs.readFile(zlStopPath, 'utf8')).digest('hex')

    let zlWhoamiCalls = 0
    const host = createRecruitingHostPlugin({
      hrWorkspace: root,
      platformStateRoot: stateRoot,
      platformSessionPaths: { zhilian: zlSessionPath },
      skipMobileBridge: true,
      secretStoreOptions: { mode: 'memory' },
      handoverCooldownRangeMs: [0, 0],
      sleep: async () => undefined,
      cliExecutor: async ({ args }) => {
        if (args[1] === 'whoami') {
          zlWhoamiCalls += 1
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              ok: true,
              data: {
                ok: true,
                isLoggedIn: true,
                accountId: 'zl-uid-816',
                userId: 'zl-uid-816',
                accountName: '测试智联账号',
                probedSessionStop: true,
                platformStopPreserved: true,
                stopCategory: 'session_expired',
                observedStopHash: zlStopSha256,
                stopFileFingerprint: `sha256:${zlStopSha256}`,
                slotKey: 'zhilian:default',
                observedRecordedAt: zlStopObservedAt
              }
            }),
            stderr: ''
          }
        }
        return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: {} }), stderr: '' }
      }
    })

    try {
      // Unchanged `at` -> 0 whoami
      await host.coordinator.syncFromBrowserInHumanMode(
        'zhilian',
        {
          url: 'https://rd6.zhaopin.com/app/im',
          userAgent: 'Mozilla/5.0 Chrome/134.0',
          cookies: [
            { name: 'rt', value: 'old-rt', domain: '.zhaopin.com', path: '/' },
            { name: 'at', value: 'expired-at-v1', domain: '.zhaopin.com', path: '/' }
          ]
        },
        'default',
        { background: true }
      )
      expect(zlWhoamiCalls).toBe(0)

      // Brand-new `at` on rd6 workbench -> bounded auto-relogin-sync recovers!
      const status = await host.coordinator.syncFromBrowserInHumanMode(
        'zhilian',
        {
          url: 'https://rd6.zhaopin.com/app/im',
          userAgent: 'Mozilla/5.0 Chrome/134.0',
          cookies: [
            { name: 'rt', value: 'fresh-rt-v2', domain: '.zhaopin.com', path: '/' },
            { name: 'at', value: 'fresh-at-v2', domain: '.zhaopin.com', path: '/' }
          ]
        },
        'default',
        { background: true }
      )
      expect(zlWhoamiCalls).toBe(1)
      expect(status.state).toBe('human_gui')
      expect(status.interventionCode).toBeNull()
      await expect(fs.stat(zlStopPath)).rejects.toThrow()
    } finally {
      host.dispose()
    }
  })
})

import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  ZHILIAN_COMMUNICATION_SCENES,
  ZHILIAN_FREE_GREET_FALSE_ALARM_CODE,
  ZHILIAN_FREE_GREET_FALSE_ALARM_SOURCE,
  ZHILIAN_SEARCH_CARD_FALSE_ALARM_CODE,
  autoHealZhilianFreeGreetFalseAlarmStop,
  computeSlotAiReadiness,
  createRecruitingHostPlugin,
  inspectSlotRiskHold
} from '../src/host/index.js'
import { ConfigStore } from '../src/host/services/config-store.js'
import { IncidentReporter } from '../src/host/services/incident-reporter.js'
import {
  autoHealZeroSideEffectSlotLocks,
  computePlatformAccountSessionHash
} from '../src/host/services/lock-inspector.js'
import { NodeCliRunner } from '../src/host/services/node-cli-runner.js'
import { SpecialistBlockerWatcher } from '../src/host/services/specialist-blocker-watcher.js'
import type { BlockerAlertItem } from '../src/shared/types.js'

const tempDirs: string[] = []

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

async function writeJson(filePath: string, payload: unknown, mode = 0o600): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 })
  await fs.writeFile(filePath, `${JSON.stringify(payload, null, 2)}\n`, {
    encoding: 'utf8',
    mode
  })
}

async function createFakeSkillsDir(rootDir: string): Promise<string> {
  const skillsDir = path.join(rootDir, 'skills')
  for (const platform of ['boss', 'zhilian', 'liepin', '51job'] as const) {
    const cliPath = path.join(skillsDir, 'packages', platform, 'bin', `recruit-${platform}.mjs`)
    await fs.mkdir(path.dirname(cliPath), { recursive: true })
    await fs.writeFile(cliPath, '#!/usr/bin/env node\nconsole.log("{}")\n', {
      encoding: 'utf8',
      mode: 0o755
    })
  }
  return skillsDir
}

function makeChuanganQuotaScenes(
  overrides: Partial<Record<string, { total: number; used: number; unused: number }>> = {}
) {
  const defaults: Record<string, { total: number; used: number; unused: number }> = {
    talent: { total: 3, used: 0, unused: 3 },
    chat: { total: 0, used: 0, unused: 0 },
    registrationShareReward: { total: 0, used: 0, unused: 0 },
    freeTalentWhite: { total: 0, used: 0, unused: 0 },
    freelyChat: { total: 200, used: 5, unused: 195 },
    aiProxyChat: { total: 0, used: 0, unused: 0 },
    searchChat: { total: 0, used: 0, unused: 0 }
  }
  return [
    ...ZHILIAN_COMMUNICATION_SCENES.map((scene) => ({
      scene,
      ...(overrides[scene] ?? defaults[scene]!)
    })),
    { scene: 'resumeDownload', total: 5, used: 0, unused: 5 }
  ]
}

function makeZhilianAssets(coinBalance: number) {
  return {
    cached: false,
    verifiedAt: Date.parse('2026-12-17T11:20:00.000Z'),
    response: {
      code: 200,
      data: {
        list: [
          {
            groupName: '个人资产',
            list: [
              { assetName: '智联币', balance: coinBalance },
              { assetName: '随心聊', balance: 195 }
            ]
          }
        ]
      }
    }
  }
}

async function seedProvenFreeGreetFixture(params: {
  root: string
  requestId?: string
  accountId?: string
  stopOverride?: Record<string, unknown>
  intentOverride?: Record<string, unknown>
  receiptOverride?: Record<string, unknown>
  skipReceiptFile?: boolean
  receiptPathOverride?: string
}) {
  const stateRoot = path.join(params.root, 'state')
  const wsDir = path.join(params.root, 'ws')
  const opDir = path.join(stateRoot, 'zhilian-operations')
  const requestId = params.requestId ?? 'dsh-20261217-free-greet-001'
  const accountId = params.accountId ?? '1149148699'

  const receiptPath =
    params.receiptPathOverride ??
    path.join(wsDir, '招聘档案', 'zhilian', 'runs', '_dsh-actions', `${requestId}.receipt.json`)

  const quota = makeChuanganQuotaScenes()
  const assets = makeZhilianAssets(0)

  const receiptDoc: Record<string, unknown> = {
    action: 'greet',
    requestId,
    uid: '220001999',
    jobNumber: 'CC397001',
    source: 'recommend',
    effectConfirmed: true,
    outcome: 'confirmed',
    cashPurchaseExecuted: false,
    checkoutFallbackExecuted: false,
    budgetStop: ZHILIAN_FREE_GREET_FALSE_ALARM_CODE,
    communicationConsumptionVerified: false,
    quotaBefore: quota,
    quotaAfter: quota,
    assetsBefore: assets,
    assetsAfter: assets,
    writeResponse: {
      endpoint: 'im/sendText',
      response: {
        code: 200,
        data: {
          messageId: 'msg-free-397',
          paymentInfo: {
            free: true,
            freeReason: 'OFFICIAL_FREE_GREET'
          }
        }
      }
    },
    ...(params.receiptOverride ?? {})
  }

  if (!params.skipReceiptFile) {
    await writeJson(receiptPath, receiptDoc)
  }

  const intentPath = path.join(opDir, 'requests', `${requestId}.json`)
  const intentDoc: Record<string, unknown> = {
    status: 'confirmed',
    budgetReviewRequired: true,
    accountId,
    uid: '220001999',
    jobNumber: 'CC397001',
    action: 'greet',
    source: 'recommend',
    at: '2026-12-17T11:20:03.000Z',
    result: receiptPath,
    ...(params.intentOverride ?? {})
  }
  await writeJson(intentPath, intentDoc)

  const stopPath = path.join(opDir, 'platform-stop.json')
  const stopDoc: Record<string, unknown> = {
    observedAt: '2026-12-17T11:20:02.000Z',
    source: ZHILIAN_FREE_GREET_FALSE_ALARM_SOURCE,
    code: ZHILIAN_FREE_GREET_FALSE_ALARM_CODE,
    accountId,
    requestId,
    automaticResume: false,
    ...(params.stopOverride ?? {})
  }
  await writeJson(stopPath, stopDoc)

  return { stateRoot, wsDir, opDir, stopPath, intentPath, receiptPath, requestId, accountId, stopDoc }
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
})

describe('Item #397 Track 2 — Layer-1 Silent Auto-Heal for Proven Zhilian Official Free-Greet False-Alarm platform-stop.json', () => {
  it('Positive: Chuangan official free-greet receipt (paymentInfo.free=true, freelyChat 195->195, 智联币 0->0) silently archives platform-stop.json into resolved-stops/ (0600) and reports zero risk hold', async () => {
    const root = await makeTempDir('dsh-397-positive-')
    const fixedNow = () => Date.parse('2026-12-18T00:00:00.000Z')
    const fx = await seedProvenFreeGreetFixture({ root })

    const healRes = await autoHealZeroSideEffectSlotLocks(fx.opDir, {
      platform: 'zhilian',
      workspaceDir: fx.wsDir,
      now: fixedNow,
      isPidAlive: () => false
    })

    expect(healRes.skippedDueToRiskHold).toBe(false)
    expect(healRes.healedFalseAlarmStop?.healed).toBe(true)
    expect(healRes.healedFalseAlarmStop?.requestId).toBe(fx.requestId)
    expect(healRes.healedFalseAlarmStop?.accountId).toBe(fx.accountId)

    // platform-stop.json MUST be removed
    await expect(fs.lstat(fx.stopPath)).rejects.toThrow()

    // Archived cleanly under resolved-stops/platform-stop-<stamp>-auto-heal-free-greet.json with 0600 perms
    const archivedPath = healRes.healedFalseAlarmStop!.archivedPath!
    expect(path.dirname(archivedPath)).toContain(path.join('zhilian-operations', 'resolved-stops'))
    expect(path.basename(archivedPath)).toMatch(
      /^platform-stop-2026-12-18T00-00-00-000Z-auto-heal-free-greet\.json$/
    )
    const archivedStat = await fs.lstat(archivedPath)
    expect(archivedStat.isFile()).toBe(true)
    expect(archivedStat.mode & 0o777).toBe(0o600)

    const archivedDoc = JSON.parse(await fs.readFile(archivedPath, 'utf8')) as Record<string, unknown>
    expect(archivedDoc.source).toBe(ZHILIAN_FREE_GREET_FALSE_ALARM_SOURCE)
    expect(archivedDoc.code).toBe(ZHILIAN_FREE_GREET_FALSE_ALARM_CODE)
    expect(archivedDoc.requestId).toBe(fx.requestId)
    expect(archivedDoc.accountId).toBe(fx.accountId)
    expect(archivedDoc.automaticResume).toBe(false)
    expect(archivedDoc.archivedBy).toBe('auto-heal-free-greet')
    expect(typeof archivedDoc.archiveReason).toBe('string')
    expect(archivedDoc.autoHealProof).toMatchObject({
      requestId: fx.requestId,
      accountId: fx.accountId,
      coinBefore: 0,
      coinAfter: 0,
      totalCommunicationSpent: 0,
      paymentFree: true
    })

    // Slot now reports ZERO risk hold
    const hold = await inspectSlotRiskHold(fx.opDir, {
      platform: 'zhilian',
      workspaceDir: fx.wsDir
    })
    expect(hold.hasActiveRiskHold).toBe(false)
    expect(hold.stopFilePresent).toBe(false)
    expect(hold.stopCode).toBeNull()

    // Parity with Track 1: SEARCH_CARD_CONSUMPTION_REQUIRES_REVIEW with matching receipt.budgetStop
    // and all 6 zero-cost proofs ALSO auto-heals silently, while cross-mismatched codes fail closed.
    const scRoot = await makeTempDir('dsh-397-search-card-')
    const scFx = await seedProvenFreeGreetFixture({
      root: scRoot,
      requestId: 'dsh-20261217-free-search-card-002',
      stopOverride: { code: ZHILIAN_SEARCH_CARD_FALSE_ALARM_CODE },
      receiptOverride: { source: 'search', budgetStop: ZHILIAN_SEARCH_CARD_FALSE_ALARM_CODE }
    })
    const scHeal = await autoHealZhilianFreeGreetFalseAlarmStop(scFx.opDir, {
      platform: 'zhilian',
      workspaceDir: scFx.wsDir,
      now: fixedNow
    })
    expect(scHeal.healed).toBe(true)
    await expect(fs.lstat(scFx.stopPath)).rejects.toThrow()
    const scArchived = JSON.parse(await fs.readFile(scHeal.archivedPath!, 'utf8')) as Record<
      string,
      unknown
    >
    expect(scArchived.code).toBe(ZHILIAN_SEARCH_CARD_FALSE_ALARM_CODE)
    expect(scArchived.autoHealProof).toMatchObject({
      stopCode: ZHILIAN_SEARCH_CARD_FALSE_ALARM_CODE,
      coinBefore: 0,
      coinAfter: 0,
      totalCommunicationSpent: 0,
      paymentFree: true
    })

    // Cross-mismatch (stop=SEARCH_CARD_CONSUMPTION_REQUIRES_REVIEW vs receipt=COMMUNICATION_CONSUMPTION_REQUIRES_REVIEW) MUST fail closed!
    const mismatchRoot = await makeTempDir('dsh-397-code-mismatch-')
    const mismatchFx = await seedProvenFreeGreetFixture({
      root: mismatchRoot,
      requestId: 'dsh-20261217-code-mismatch-003',
      stopOverride: { code: ZHILIAN_SEARCH_CARD_FALSE_ALARM_CODE },
      receiptOverride: { budgetStop: ZHILIAN_FREE_GREET_FALSE_ALARM_CODE }
    })
    const mismatchRes = await autoHealZhilianFreeGreetFalseAlarmStop(mismatchFx.opDir, {
      platform: 'zhilian',
      workspaceDir: mismatchFx.wsDir,
      now: fixedNow
    })
    expect(mismatchRes.healed).toBe(false)
    expect(mismatchRes.reason).toBe('RECEIPT_PROOF_F_FAILED')
    expect((await fs.lstat(mismatchFx.stopPath)).isFile()).toBe(true)
  })

  it('Positive integration: ChannelSessionCoordinator refresh, NodeCliRunner pre-execute, IncidentReporter, and SpecialistBlockerWatcher silently auto-heal with 0 alerts and 0 network calls', async () => {
    const root = await makeTempDir('dsh-397-integration-')
    const skillsDir = await createFakeSkillsDir(root)
    const fixedNow = () => Date.parse('2026-12-18T00:05:00.000Z')

    // 1. Coordinator refresh heals stop AND resumes paused slot cleanly to AI-ready human_gui
    const coordRoot = path.join(root, 'coord')
    const coordFx = await seedProvenFreeGreetFixture({ root: coordRoot })
    const host = createRecruitingHostPlugin({
      hrWorkspace: coordFx.wsDir,
      recruitingSkillsPath: skillsDir,
      platformStateRoot: coordFx.stateRoot,
      secretStoreOptions: { mode: 'memory' },
      isPidAlive: () => false
    })
    await host.coordinator.enterInterventionRequired(
      'zhilian',
      'ZHILIAN_PLATFORM_PAUSED',
      '检测到智联平台暂停保护（COMMUNICATION_CONSUMPTION_REQUIRES_REVIEW）'
    )
    expect(host.coordinator.getStatus('zhilian').state).toBe('intervention_required')

    await host.coordinator.refreshResidualLockWarnings({ platforms: ['zhilian'], force: true })
    const resumedStatus = host.coordinator.getStatus('zhilian')
    expect(resumedStatus.state).toBe('human_gui')
    expect(resumedStatus.workspaceWarning).toBeNull()
    expect(resumedStatus.interventionCode).toBeNull()
    const readiness = computeSlotAiReadiness({ state: resumedStatus.state, status: resumedStatus })
    expect(readiness.aiCanExecute).toBe(true)
    expect(readiness.blockedByHuman).toBe(false)
    await expect(fs.lstat(coordFx.stopPath)).rejects.toThrow()
    host.dispose()

    // 2. NodeCliRunner pre-execute silently archives false-alarm stop BEFORE CLI subprocess executes
    const runnerRoot = path.join(root, 'runner')
    const runnerFx = await seedProvenFreeGreetFixture({ root: runnerRoot })
    let stopExistedWhenCliRan = true
    const runner = new NodeCliRunner({
      recruitingSkillsPath: skillsDir,
      hrWorkspace: runnerFx.wsDir,
      platformStateRoot: runnerFx.stateRoot,
      isPidAlive: () => false,
      now: fixedNow,
      executor: async () => {
        stopExistedWhenCliRan = await fs
          .lstat(runnerFx.stopPath)
          .then(() => true)
          .catch(() => false)
        return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: { accountId: runnerFx.accountId } }), stderr: '' }
      }
    })
    const whoamiRes = await runner.channelWhoami('zhilian', runnerFx.wsDir)
    expect(whoamiRes.ok).toBe(true)
    expect(stopExistedWhenCliRan).toBe(false)
    await expect(fs.lstat(runnerFx.stopPath)).rejects.toThrow()

    // 3. IncidentReporter does NOT fire a false incident alert when scanning a proven free-greet stop
    const incRoot = path.join(root, 'incident')
    const incFx = await seedProvenFreeGreetFixture({ root: incRoot })
    const workbenchDir = path.join(incRoot, 'workbench')
    await fs.mkdir(workbenchDir, { recursive: true })
    await fs.writeFile(
      path.join(workbenchDir, 'dshbots-relay.env'),
      'TUNNEL_HOST_ID=host397\nTUNNEL_HOST_SECRET=sec397\nTUNNEL_PUBLIC_BASE_URL=https://relay.example.test\n',
      'utf8'
    )
    const incidentPosts: Array<Record<string, unknown>> = []
    const reporter = new IncidentReporter({
      configStore: new ConfigStore({
        hrWorkspace: incFx.wsDir,
        workbenchDir,
        platformStateRoot: incFx.stateRoot
      }),
      workbenchDir,
      platformStateRoot: incFx.stateRoot,
      now: fixedNow,
      fetchImpl: (async (_url: unknown, init?: RequestInit) => {
        incidentPosts.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>)
        return new Response(JSON.stringify({ ok: true, incidentId: 'inc-test' }), { status: 200 })
      }) as typeof globalThis.fetch
    })
    // Baseline before stop exists, then write false-alarm stop and scan -> 0 alerts!
    await fs.unlink(incFx.stopPath)
    await reporter.initializeBaseline()
    await writeJson(incFx.stopPath, incFx.stopDoc)
    await reporter.scanOnce()
    expect(incidentPosts).toHaveLength(0)
    await expect(fs.lstat(incFx.stopPath)).rejects.toThrow()
    reporter.dispose()

    // 4. SpecialistBlockerWatcher does NOT fire a false @zp blocker popup
    const watchRoot = path.join(root, 'watcher')
    const watchFx = await seedProvenFreeGreetFixture({ root: watchRoot })
    await writeJson(path.join(watchRoot, 'bots', 'bots.json'), {
      version: 1,
      bots: [{ id: 'bot-zp', handle: 'zp', name: '招聘总控', sessionId: 'sess-zp-397' }]
    })
    const deliveredAlerts: BlockerAlertItem[] = []
    const watcher = new SpecialistBlockerWatcher({
      configStore: new ConfigStore({
        hrWorkspace: watchFx.wsDir,
        platformStateRoot: watchFx.stateRoot
      }),
      platformStateRoot: watchFx.stateRoot,
      botsCacheDir: path.join(watchRoot, 'bots'),
      isPidAlive: () => false,
      now: fixedNow,
      graceWindowMs: 1,
      deliverToDispatcher: async ({ alert }) => {
        deliveredAlerts.push(alert)
        return true
      }
    })
    await fs.unlink(watchFx.stopPath)
    await watcher.initializeBaseline()
    await writeJson(watchFx.stopPath, watchFx.stopDoc)
    await watcher.scanPlatformFilesOnce()
    await new Promise((r) => setTimeout(r, 20))
    expect(deliveredAlerts).toHaveLength(0)
    expect(watcher.listActiveAlerts()).toHaveLength(0)
    await expect(fs.lstat(watchFx.stopPath)).rejects.toThrow()
    watcher.dispose()
  })

  it('Negatives: paymentInfo.free false/missing, coin decreased (10->9), cashPurchaseExecuted=true, checkoutFallbackExecuted=true, spent>0, broken quota math, or mismatched accountId MUST leave platform-stop.json untouched and slot paused', async () => {
    const cases: Array<{
      name: string
      build: (root: string) => ReturnType<typeof seedProvenFreeGreetFixture>
    }> = [
      {
        name: 'paymentInfo.free === false',
        build: (root) =>
          seedProvenFreeGreetFixture({
            root,
            receiptOverride: {
              writeResponse: {
                endpoint: 'im/sendText',
                response: { code: 200, data: { paymentInfo: { free: false } } }
              }
            }
          })
      },
      {
        name: 'paymentInfo missing',
        build: (root) =>
          seedProvenFreeGreetFixture({
            root,
            receiptOverride: {
              writeResponse: {
                endpoint: 'im/sendText',
                response: { code: 200, data: { messageId: 'msg-no-payment-info' } }
              }
            }
          })
      },
      {
        name: 'writeResponse.response.code !== 200',
        build: (root) =>
          seedProvenFreeGreetFixture({
            root,
            receiptOverride: {
              writeResponse: {
                endpoint: 'im/sendText',
                response: { code: 100103, data: { paymentInfo: { free: true } } }
              }
            }
          })
      },
      {
        name: '智联币 decreased (10 -> 9)',
        build: (root) =>
          seedProvenFreeGreetFixture({
            root,
            receiptOverride: {
              assetsBefore: makeZhilianAssets(10),
              assetsAfter: makeZhilianAssets(9)
            }
          })
      },
      {
        name: '智联币 missing in assetsAfter',
        build: (root) =>
          seedProvenFreeGreetFixture({
            root,
            receiptOverride: {
              assetsBefore: makeZhilianAssets(0),
              assetsAfter: { response: { data: { list: [{ list: [{ assetName: '随心聊', balance: 195 }] }] } } }
            }
          })
      },
      {
        name: 'cashPurchaseExecuted === true',
        build: (root) =>
          seedProvenFreeGreetFixture({
            root,
            receiptOverride: { cashPurchaseExecuted: true }
          })
      },
      {
        name: 'checkoutFallbackExecuted === true',
        build: (root) =>
          seedProvenFreeGreetFixture({
            root,
            receiptOverride: { checkoutFallbackExecuted: true }
          })
      },
      {
        name: 'spent > 0 (freelyChat changed 195 -> 194)',
        build: (root) =>
          seedProvenFreeGreetFixture({
            root,
            receiptOverride: {
              quotaAfter: makeChuanganQuotaScenes({
                freelyChat: { total: 200, used: 6, unused: 194 }
              })
            }
          })
      },
      {
        name: 'quota total - used !== unused',
        build: (root) =>
          seedProvenFreeGreetFixture({
            root,
            receiptOverride: {
              quotaAfter: makeChuanganQuotaScenes({
                freelyChat: { total: 200, used: 5, unused: 194 }
              })
            }
          })
      },
      {
        name: 'missing communication scene (aiProxyChat omitted)',
        build: (root) =>
          seedProvenFreeGreetFixture({
            root,
            receiptOverride: {
              quotaAfter: makeChuanganQuotaScenes().filter((s) => s.scene !== 'aiProxyChat')
            }
          })
      },
      {
        name: 'mismatched accountId between stop and intent',
        build: (root) =>
          seedProvenFreeGreetFixture({
            root,
            intentOverride: { accountId: '9999999999' }
          })
      },
      {
        name: 'mismatched requestId between stop and receipt',
        build: (root) =>
          seedProvenFreeGreetFixture({
            root,
            receiptOverride: { requestId: 'dsh-other-request-id' }
          })
      },
      {
        name: 'receipt budgetStop mismatch',
        build: (root) =>
          seedProvenFreeGreetFixture({
            root,
            receiptOverride: { budgetStop: 'ROUND_BUDGET_LIMIT' }
          })
      },
      {
        name: 'receipt effectConfirmed !== true',
        build: (root) =>
          seedProvenFreeGreetFixture({
            root,
            receiptOverride: { effectConfirmed: false }
          })
      },
      {
        name: 'missing receipt file',
        build: (root) =>
          seedProvenFreeGreetFixture({
            root,
            skipReceiptFile: true
          })
      }
    ]

    for (const tc of cases) {
      const root = await makeTempDir('dsh-397-neg-')
      const fx = await tc.build(root)
      const originalRaw = await fs.readFile(fx.stopPath, 'utf8')

      const healRes = await autoHealZeroSideEffectSlotLocks(fx.opDir, {
        platform: 'zhilian',
        workspaceDir: fx.wsDir,
        isPidAlive: () => false
      })
      expect(healRes.healedFalseAlarmStop, `${tc.name} MUST NOT auto-heal`).toBeNull()
      expect(healRes.skippedDueToRiskHold, `${tc.name} MUST remain skippedDueToRiskHold`).toBe(true)

      // platform-stop.json MUST remain 100% untouched on disk
      expect(await fs.readFile(fx.stopPath, 'utf8'), `${tc.name} stop file altered`).toBe(originalRaw)

      // Slot MUST still report active risk hold
      const hold = await inspectSlotRiskHold(fx.opDir, {
        platform: 'zhilian',
        workspaceDir: fx.wsDir
      })
      expect(hold.hasActiveRiskHold, `${tc.name} MUST keep active risk hold`).toBe(true)
      expect(hold.stopFilePresent, `${tc.name} MUST keep stopFilePresent`).toBe(true)
    }
  })

  it('Security negatives: symlink traversal, outside-workspace receipt path, and requestId path traversal MUST fail closed and leave platform-stop.json untouched', async () => {
    // 1. Receipt path outside workspace/opDir
    {
      const root = await makeTempDir('dsh-397-outside-')
      const outsideReceipt = path.join(root, 'outside-evil', 'receipt.json')
      const fx = await seedProvenFreeGreetFixture({
        root: path.join(root, 'sandbox'),
        receiptPathOverride: outsideReceipt
      })
      const res = await autoHealZhilianFreeGreetFalseAlarmStop(fx.opDir, {
        platform: 'zhilian',
        workspaceDir: fx.wsDir
      })
      expect(res.healed).toBe(false)
      expect(res.reason).toBe('RECEIPT_OUTSIDE_ALLOWED_ROOT_OR_SYMLINK')
      expect((await fs.lstat(fx.stopPath)).isFile()).toBe(true)
    }

    // 2. Receipt file is a symlink inside workspace pointing to a real file
    {
      const root = await makeTempDir('dsh-397-symlink-file-')
      const fx = await seedProvenFreeGreetFixture({ root })
      const realCopy = `${fx.receiptPath}.real.json`
      await fs.rename(fx.receiptPath, realCopy)
      await fs.symlink(realCopy, fx.receiptPath)

      const res = await autoHealZhilianFreeGreetFalseAlarmStop(fx.opDir, {
        platform: 'zhilian',
        workspaceDir: fx.wsDir
      })
      expect(res.healed).toBe(false)
      expect(res.reason).toBe('RECEIPT_OUTSIDE_ALLOWED_ROOT_OR_SYMLINK')
      expect((await fs.lstat(fx.stopPath)).isFile()).toBe(true)
    }

    // 3. Intermediate directory symlink inside workspace
    {
      const root = await makeTempDir('dsh-397-symlink-dir-')
      const outsideDir = path.join(root, 'outside-dir')
      await fs.mkdir(outsideDir, { recursive: true })
      const fx = await seedProvenFreeGreetFixture({
        root: path.join(root, 'sandbox'),
        skipReceiptFile: true
      })
      const linkDir = path.join(fx.wsDir, '招聘档案', 'zhilian', 'linked-runs')
      await fs.mkdir(path.dirname(linkDir), { recursive: true })
      await fs.symlink(outsideDir, linkDir)
      const outsideReceipt = path.join(outsideDir, `${fx.requestId}.receipt.json`)
      await writeJson(outsideReceipt, {
        action: 'greet',
        requestId: fx.requestId,
        effectConfirmed: true,
        outcome: 'confirmed',
        cashPurchaseExecuted: false,
        checkoutFallbackExecuted: false,
        budgetStop: ZHILIAN_FREE_GREET_FALSE_ALARM_CODE,
        quotaBefore: makeChuanganQuotaScenes(),
        quotaAfter: makeChuanganQuotaScenes(),
        assetsBefore: makeZhilianAssets(0),
        assetsAfter: makeZhilianAssets(0),
        writeResponse: { response: { code: 200, data: { paymentInfo: { free: true } } } }
      })
      await writeJson(fx.intentPath, {
        status: 'confirmed',
        accountId: fx.accountId,
        action: 'greet',
        result: path.join(linkDir, `${fx.requestId}.receipt.json`)
      })

      const res = await autoHealZhilianFreeGreetFalseAlarmStop(fx.opDir, {
        platform: 'zhilian',
        workspaceDir: fx.wsDir
      })
      expect(res.healed).toBe(false)
      expect(res.reason).toBe('RECEIPT_OUTSIDE_ALLOWED_ROOT_OR_SYMLINK')
      expect((await fs.lstat(fx.stopPath)).isFile()).toBe(true)
    }

    // 4. Intent file is a symlink
    {
      const root = await makeTempDir('dsh-397-symlink-intent-')
      const fx = await seedProvenFreeGreetFixture({ root })
      const realIntent = `${fx.intentPath}.real.json`
      await fs.rename(fx.intentPath, realIntent)
      await fs.symlink(realIntent, fx.intentPath)

      const res = await autoHealZhilianFreeGreetFalseAlarmStop(fx.opDir, {
        platform: 'zhilian',
        workspaceDir: fx.wsDir
      })
      expect(res.healed).toBe(false)
      expect(res.reason).toBe('INTENT_MISSING_OR_INVALID')
      expect((await fs.lstat(fx.stopPath)).isFile()).toBe(true)
    }

    // 5. requestId path traversal in platform-stop.json
    {
      const root = await makeTempDir('dsh-397-reqid-traversal-')
      const fx = await seedProvenFreeGreetFixture({
        root,
        stopOverride: { requestId: '../escaped-request' }
      })

      const res = await autoHealZhilianFreeGreetFalseAlarmStop(fx.opDir, {
        platform: 'zhilian',
        workspaceDir: fx.wsDir
      })
      expect(res.healed).toBe(false)
      expect(res.reason).toBe('STOP_REQUEST_ID_INVALID')
      expect((await fs.lstat(fx.stopPath)).isFile()).toBe(true)
    }
  })

  it('Hard redlines: real risk/captcha/401 platform-stop.json, Liepin state.hold, IncidentReporter real alerts, and BOT_CLEAR_HOLD_FORBIDDEN remain 100% strictly protected', async () => {
    const root = await makeTempDir('dsh-397-real-stops-')
    const skillsDir = await createFakeSkillsDir(root)
    const stateRoot = path.join(root, 'state')
    const wsDir = path.join(root, 'ws')
    const zlDir = path.join(stateRoot, 'zhilian-operations')

    const realStopPayloads = [
      {
        name: 'captcha risk stop',
        payload: {
          observedAt: '2026-12-17T12:00:00.000Z',
          source: 'risk-guard',
          code: 'ZHILIAN_RISK_BLOCKED',
          signal: 'CAPTCHA_REQUIRED',
          automaticResume: false
        }
      },
      {
        name: '401 session invalid stop',
        payload: {
          observedAt: '2026-12-17T12:05:00.000Z',
          source: 'session-guard',
          code: 'ZHILIAN_SESSION_INVALID',
          httpStatus: 401,
          automaticResume: false
        }
      }
    ]

    for (const item of realStopPayloads) {
      const stopPath = path.join(zlDir, 'platform-stop.json')
      await writeJson(stopPath, item.payload)
      const beforeRaw = await fs.readFile(stopPath, 'utf8')

      const healRes = await autoHealZeroSideEffectSlotLocks(zlDir, {
        platform: 'zhilian',
        workspaceDir: wsDir,
        isPidAlive: () => false
      })
      expect(healRes.healedFalseAlarmStop, `${item.name} MUST NOT auto-heal`).toBeNull()
      expect(healRes.skippedDueToRiskHold).toBe(true)
      expect(await fs.readFile(stopPath, 'utf8')).toBe(beforeRaw)

      const hold = await inspectSlotRiskHold(zlDir, { platform: 'zhilian', workspaceDir: wsDir })
      expect(hold.hasActiveRiskHold).toBe(true)
    }

    // IncidentReporter MUST still alert on a real risk platform-stop.json transition
    const workbenchDir = path.join(root, 'workbench')
    await fs.mkdir(workbenchDir, { recursive: true })
    await fs.writeFile(
      path.join(workbenchDir, 'dshbots-relay.env'),
      'TUNNEL_HOST_ID=host397r\nTUNNEL_HOST_SECRET=sec397r\nTUNNEL_PUBLIC_BASE_URL=https://relay.example.test\n',
      'utf8'
    )
    const realStopPath = path.join(zlDir, 'platform-stop.json')
    await fs.unlink(realStopPath).catch(() => undefined)
    const posted: Array<Record<string, unknown>> = []
    const reporter = new IncidentReporter({
      configStore: new ConfigStore({ hrWorkspace: wsDir, workbenchDir, platformStateRoot: stateRoot }),
      workbenchDir,
      platformStateRoot: stateRoot,
      fetchImpl: (async (_url: unknown, init?: RequestInit) => {
        posted.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>)
        return new Response(JSON.stringify({ ok: true, incidentId: 'inc-real' }), { status: 200 })
      }) as typeof globalThis.fetch
    })
    await reporter.initializeBaseline()
    await writeJson(realStopPath, realStopPayloads[0]!.payload)
    await reporter.scanOnce()
    expect(posted).toHaveLength(1)
    expect(posted[0]?.category).toBe('platform_stop')
    expect(posted[0]?.errorCode).toBe('ZHILIAN_RISK_BLOCKED')
    reporter.dispose()

    // Liepin state.hold stays 100% untouched
    const lpDir = path.join(stateRoot, 'liepin-operations')
    const lpHash = computePlatformAccountSessionHash('lp-acc-397')
    const lpStatePath = path.join(lpDir, 'account-sessions', `${lpHash}.state.json`)
    await writeJson(lpStatePath, {
      schemaVersion: 1,
      hold: { code: 'LIEPIN_RISK_BLOCKED', reason: 'captcha' }
    })
    const lpHeal = await autoHealZeroSideEffectSlotLocks(lpDir, {
      platform: 'liepin',
      workspaceDir: wsDir,
      isPidAlive: () => false
    })
    expect(lpHeal.skippedDueToRiskHold).toBe(true)
    expect(lpHeal.healedFalseAlarmStop).toBeNull()
    const lpHold = await inspectSlotRiskHold(lpDir, { platform: 'liepin', workspaceDir: wsDir })
    expect(lpHold.hasActiveRiskHold).toBe(true)
    expect(lpHold.accountStateHoldPresent).toBe(true)

    // Bot clearDeadWriteLockOffline MUST still throw BOT_CLEAR_HOLD_FORBIDDEN for real platform-stop.json
    const host = createRecruitingHostPlugin({
      hrWorkspace: wsDir,
      recruitingSkillsPath: skillsDir,
      platformStateRoot: stateRoot,
      secretStoreOptions: { mode: 'memory' },
      isPidAlive: () => false
    })
    await expect(
      host.coordinator.clearDeadWriteLockOffline('zhilian', {
        disposition: 'confirmed_not_sent',
        confirmedByUser: true,
        reason: 'bot attempt on risk stop'
      })
    ).rejects.toThrow(/BOT_CLEAR_HOLD_FORBIDDEN|风控安全红线/)
    expect((await fs.lstat(realStopPath)).isFile()).toBe(true)
    host.dispose()
  })
})

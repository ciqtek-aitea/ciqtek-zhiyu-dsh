import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  aggregateUnifiedJobs,
  computeAccountFilterOptions,
  filterHistoricalStandardsByAccount,
  filterUnifiedJobsByAccount
} from '../src/client/lib/calibration-utils.js'
import {
  buildDirectPushRoundId,
  computeScopedJobFilterOptions,
  computeSelectionSummary,
  computeWorkbenchAccountFilterOptions,
  countUniqueCandidatesInBatches,
  dedupeCandidatesByUid,
  filterCaptureBatches,
  formatBatchOptionLabel,
  formatCandidatePlatformAccountLabel,
  groupCandidatesByRoundForPush,
  toCandidateAccountKey
} from '../src/client/lib/review-utils.js'
import { createRecruitingHostPlugin } from '../src/host/index.js'
import {
  buildHostDirectPushRoundId,
  filterAndProjectCaptureBatches
} from '../src/host/http-api.js'
import {
  buildDisambiguatedPlatformAccountProjections,
  isMultiAccountPlatform,
  resolveEffectiveAccountDisplayName
} from '../src/shared/account-display.js'
import type {
  AvailableJobOption,
  CaptureBatchView,
  ConfiguredAccountsByPlatform,
  HistoricalStandardEntry,
  JobPromptRecord,
  ReviewCandidate
} from '../src/shared/types.js'

const tempDirs: string[] = []

async function makeTempDir(prefix = 'dsh-item369-'): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function makeIsolatedPluginPaths(dir: string) {
  const stateRoot = path.join(dir, 'state')
  const sessionsDir = path.join(dir, 'sessions')
  return {
    liepinSessionPath: path.join(sessionsDir, 'liepin.json'),
    platformStateRoot: stateRoot,
    platformSessionPaths: {
      liepin: path.join(sessionsDir, 'liepin.json'),
      boss: path.join(stateRoot, 'boss-operations', 'session.json'),
      zhilian: path.join(stateRoot, 'zhilian-operations', 'session.json'),
      '51job': path.join(sessionsDir, '51job.json')
    }
  }
}

function makeCandidate(overrides: Partial<ReviewCandidate> = {}): ReviewCandidate {
  return {
    uid: 'cand_lin',
    name: '林浩然',
    decision: 'recommend',
    score: 90,
    summary: '精密仪器硬件经验',
    evidence: [{ claim: '低噪声模拟前端', sourceQuote: '主导 AFE 板卡' }],
    gaps: [],
    draftReason: '',
    attachment: {
      kind: 'original_attachment',
      verified: true,
      localPath: '/tmp/lin.pdf',
      sha256: 'a'.repeat(64),
      filename: 'lin.pdf'
    },
    pushState: { status: 'not_pushed', requestId: null, batchId: null },
    platform: 'boss',
    jobTitle: '硬件工程师',
    sourcingChannel: 'im',
    greeted: true,
    ...overrides
  }
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
})

describe('Item #369 M1: Account display resolution & homonym disambiguation', () => {
  it('resolves displayName with accountName > accountLabel > 主账号/accountId and disambiguates homonyms', () => {
    const normal = buildDisambiguatedPlatformAccountProjections([
      {
        platform: 'boss',
        accountId: 'default',
        accountLabel: '主账号',
        accountName: '陈帆',
        isDefault: true,
        state: 'ai_running'
      },
      {
        platform: 'boss',
        accountId: 'slot2',
        accountLabel: '副号2',
        accountName: null,
        isDefault: false,
        state: 'human_gui'
      },
      {
        platform: 'boss',
        accountId: 'slot3',
        accountLabel: '',
        accountName: '',
        isDefault: false,
        state: 'logged_out'
      }
    ])
    expect(normal.map((s) => s.displayName)).toEqual(['陈帆', '副号2', 'slot3'])

    const homonyms = buildDisambiguatedPlatformAccountProjections([
      {
        platform: 'boss',
        accountId: 'default',
        accountLabel: '主账号',
        accountName: '陈帆',
        isDefault: true,
        state: 'ai_running'
      },
      {
        platform: 'boss',
        accountId: 'slot2',
        accountLabel: '华东副号',
        accountName: '陈帆',
        isDefault: false,
        state: 'human_gui'
      }
    ])
    expect(homonyms.map((s) => s.displayName)).toEqual(['陈帆(主账号)', '陈帆(华东副号)'])
  })

  it('triggers multi-account mode immediately from configuredAccounts (>=2 slots) even with 0 data or logged_out slots', () => {
    const cfg: ConfiguredAccountsByPlatform = {
      boss: buildDisambiguatedPlatformAccountProjections([
        { platform: 'boss', accountId: 'default', accountLabel: '主账号', accountName: '陈帆', isDefault: true, state: 'ai_running' },
        { platform: 'boss', accountId: 'slot2', accountLabel: '副号2', accountName: null, isDefault: false, state: 'logged_out' }
      ]),
      liepin: buildDisambiguatedPlatformAccountProjections([
        { platform: 'liepin', accountId: 'default', accountLabel: '主账号', accountName: '李婷', isDefault: true, state: 'ai_running' }
      ])
    }
    expect(isMultiAccountPlatform('boss', cfg, [])).toBe(true)
    expect(isMultiAccountPlatform('liepin', cfg, [])).toBe(false)
    // Data fallback when legacy host omits configuredAccounts
    expect(isMultiAccountPlatform('zhilian', undefined, ['default'])).toBe(false)
    expect(isMultiAccountPlatform('zhilian', undefined, ['slot2'])).toBe(true)
  })
})

describe('Item #369 M1 (E-369-01 / E-369-02): Host & Mobile Bridge multi-account isolation & projection', () => {
  it('E-369-01: preserves same-uid candidates across boss:default and boss:slot2 without swallowing and isolates calibration writes', async () => {
    const dir = await makeTempDir('dsh-e369-01-')
    const plugin = createRecruitingHostPlugin({
      configPath: path.join(dir, 'config.json'),
      hrWorkspace: path.join(dir, 'workspace'),
      ...makeIsolatedPluginPaths(dir)
    })

    await plugin.configStore.addChannelAccountSlot('boss', {
      accountId: 'slot2',
      label: '副号2'
    })

    // Ingest same candidate UID under BOTH boss:default and boss:slot2
    await plugin.talentPoolStore.archiveOriginalResumeFromPayload(
      {
        uid: 'cand_lin_haoran',
        name: '林浩然',
        company: '华为技术',
        title: '资深硬件工程师',
        rawText: '林浩然 华为技术 硬件工程师'
      },
      {
        platform: 'boss',
        uid: 'cand_lin_haoran',
        accountId: 'default',
        accountLabel: '主账号',
        jobTitle: '硬件工程师',
        sourcingChannel: 'im'
      }
    )
    await plugin.talentPoolStore.archiveOriginalResumeFromPayload(
      {
        uid: 'cand_lin_haoran',
        name: '林浩然',
        company: '华为技术',
        title: '资深硬件工程师',
        rawText: '林浩然 华为技术 硬件工程师 副号2'
      },
      {
        platform: 'boss',
        uid: 'cand_lin_haoran',
        accountId: 'slot2',
        accountLabel: '副号2',
        jobTitle: '硬件工程师',
        sourcingChannel: 'im'
      }
    )

    await plugin.captureBatchStore.recordResumeCapture({
      platform: 'boss',
      accountId: 'default',
      accountLabel: '主账号',
      sessionId: 'sess-default',
      turnId: 'turn-1',
      uid: 'cand_lin_haoran',
      jobTitle: '硬件工程师',
      sourcingChannel: 'im',
      greeted: true
    })
    await plugin.captureBatchStore.recordResumeCapture({
      platform: 'boss',
      accountId: 'slot2',
      accountLabel: '副号2',
      sessionId: 'sess-slot2',
      turnId: 'turn-2',
      uid: 'cand_lin_haoran',
      jobTitle: '硬件工程师',
      sourcingChannel: 'im',
      greeted: true
    })

    // 1. CaptureBatchStore latest_wins MUST keep BOTH records
    const batchList = await plugin.captureBatchStore.listCaptureBatches({ dedupeMode: 'latest_wins' })
    const allCands = batchList.batches.flatMap((b) => b.candidates)
    expect(allCands).toHaveLength(2)
    expect(allCands.map((c) => c.accountId).sort()).toEqual(['default', 'slot2'])
    expect(batchList.totalUniqueCandidates).toBe(2)

    // 2. HTTP GET /api/recruiting/batches MUST count 2 unique candidates & 2 unreviewed
    const res = await plugin.httpRouter.handleRequest({
      method: 'GET',
      path: '/api/recruiting/batches',
      query: {}
    })
    expect(res.status).toBe(200)
    const body = res.body as {
      data: {
        batches: CaptureBatchView[]
        totalUniqueCandidates: number
        humanCounts: { unreviewed: number; suitable: number; unsuitable: number }
        configuredAccounts: ConfiguredAccountsByPlatform
      }
    }
    expect(body.data.totalUniqueCandidates).toBe(2)
    expect(body.data.humanCounts.unreviewed).toBe(2)
    expect(body.data.configuredAccounts.boss?.map((s) => s.accountId)).toEqual(['default', 'slot2'])

    // 3. PATCH calibration on boss:slot2 MUST NOT mutate boss:default
    const slot2Batch = body.data.batches.find((b) => b.accountId === 'slot2')!
    const patchRes = await plugin.httpRouter.handleRequest({
      method: 'PATCH',
      path: '/api/recruiting/talent-pool/cand_lin_haoran/calibration',
      body: {
        platform: 'boss',
        accountId: 'slot2',
        batchId: slot2Batch.batchId,
        humanVerdict: 'false_positive',
        calibrationNote: '副号2标记不合适'
      }
    })
    expect(patchRes.status).toBe(200)

    const defaultDetail = await plugin.talentPoolStore.getTalentPoolCandidate(
      'cand_lin_haoran',
      'boss',
      'default'
    )
    const slot2Detail = await plugin.talentPoolStore.getTalentPoolCandidate(
      'cand_lin_haoran',
      'boss',
      'slot2'
    )
    expect(slot2Detail?.profile.latestHumanVerdict).toBe('false_positive')
    expect(slot2Detail?.profile.latestCalibrationNote).toBe('副号2标记不合适')
    expect(defaultDetail?.profile.latestHumanVerdict ?? null).not.toBe('false_positive')
  })

  it('E-369-02: projects live real-name configuredAccounts on Desktop APIs and Mobile Bridge while hiding disabled platforms', async () => {
    const dir = await makeTempDir('dsh-e369-02-')
    const skillsDir = path.join(dir, 'skills')
    for (const parts of [
      ['packages', 'liepin', 'bin', 'recruit-liepin.mjs'],
      ['packages', 'boss', 'bin', 'recruit-boss.mjs'],
      ['packages', 'zhilian', 'bin', 'recruit-zhilian.mjs'],
      ['packages', '51job', 'bin', 'recruit-51job.mjs']
    ]) {
      const fullPath = path.join(skillsDir, ...parts)
      await fs.mkdir(path.dirname(fullPath), { recursive: true })
      await fs.writeFile(fullPath, '// mock cli\n', 'utf8')
    }
    const plugin = createRecruitingHostPlugin({
      configPath: path.join(dir, 'config.json'),
      hrWorkspace: path.join(dir, 'workspace'),
      recruitingSkillsPath: skillsDir,
      ...makeIsolatedPluginPaths(dir),
      secretStoreOptions: { mode: 'memory' },
      cliExecutor: async ({ args, env }) => {
        if (args[0] === '-v') return { exitCode: 0, stdout: 'v24.14.1', stderr: '' }
        if (args[1] === 'whoami') {
          const isSlot2 = Boolean(env?.RECRUITING_STATE_ROOT?.includes('slot2'))
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              ok: true,
              data: {
                accountName: isSlot2 ? null : '陈帆',
                accountId: isSlot2 ? null : 'boss-default-id',
                companyName: '国仪量子'
              }
            }),
            stderr: ''
          }
        }
        return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: {} }), stderr: '' }
      }
    })

    // Disable 51job and configure 3 BOSS slots (1 online real-name, 1 online alias, 1 logged_out)
    const baseConfig = await plugin.configStore.getConfig()
    await plugin.configStore.saveConfig({ ...baseConfig, disabledPlatforms: ['51job'] })
    await plugin.configStore.addChannelAccountSlot('boss', { accountId: 'slot2', label: '副号2' })
    await plugin.configStore.addChannelAccountSlot('boss', { accountId: 'slot3', label: '副号3' })

    const allSlots = await plugin.configStore.listAllAccountSlots()
    plugin.coordinator.syncConfiguredAccountSlots(allSlots)
    // Bring default & slot2 online via real browser snapshot sync (slot3 remains logged_out)
    await plugin.coordinator.syncFromBrowserSnapshot(
      'boss',
      {
        cookies: [{ name: 'wt2', value: 'boss-default-cookie', domain: '.zhipin.com', path: '/' }],
        capturedAt: new Date().toISOString()
      },
      'default'
    )
    await plugin.coordinator.syncFromBrowserSnapshot(
      'boss',
      {
        cookies: [{ name: 'wt2', value: 'boss-slot2-cookie', domain: '.zhipin.com', path: '/' }],
        capturedAt: new Date().toISOString()
      },
      'slot2'
    )

    // Add a legacy candidate with NO accountId and NO accountLabel (should normalize cleanly to default + live real name 陈帆)
    await plugin.talentPoolStore.archiveOriginalResumeFromPayload(
      {
        uid: 'cand_legacy',
        name: '周明远',
        rawText: '周明远 硬件工程师'
      },
      {
        platform: 'boss',
        uid: 'cand_legacy',
        jobTitle: '硬件工程师',
        sourcingChannel: 'im'
      }
    )
    await plugin.captureBatchStore.recordResumeCapture({
      platform: 'boss',
      sessionId: 'sess-legacy',
      turnId: 'turn-legacy',
      uid: 'cand_legacy',
      jobTitle: '硬件工程师',
      sourcingChannel: 'im',
      greeted: true
    })

    // 1. GET /api/recruiting/batches
    const batchRes = await plugin.httpRouter.handleRequest({
      method: 'GET',
      path: '/api/recruiting/batches',
      query: {}
    })
    expect(batchRes.status).toBe(200)
    const batchData = (batchRes.body as {
      data: { batches: CaptureBatchView[]; configuredAccounts: ConfiguredAccountsByPlatform }
    }).data
    expect(batchData.configuredAccounts['51job']).toBeUndefined()
    expect(batchData.configuredAccounts.boss?.map((s) => [s.accountId, s.displayName, s.state])).toEqual([
      ['default', '陈帆', 'human_gui'],
      ['slot2', '副号2', 'human_gui'],
      ['slot3', '副号3', 'logged_out']
    ])
    // Real-name enrichment on legacy candidate without mutating persisted disk record
    const projectedCand = batchData.batches[0]!.candidates[0]!
    expect(projectedCand.accountName).toBe('陈帆')
    expect(projectedCand.accountDisplayName).toBe('陈帆')

    // 2. GET /api/recruiting/job-prompts
    const promptsRes = await plugin.httpRouter.handleRequest({
      method: 'GET',
      path: '/api/recruiting/job-prompts',
      query: {}
    })
    expect(promptsRes.status).toBe(200)
    const promptsData = (promptsRes.body as {
      data: { configuredAccounts: ConfiguredAccountsByPlatform }
    }).data
    expect(promptsData.configuredAccounts['51job']).toBeUndefined()
    expect(promptsData.configuredAccounts.boss).toHaveLength(3)

    // 3. Logged-out single-slot sync returns clean Chinese scan guide (no crash)
    const syncLoggedOutRes = await plugin.httpRouter.handleRequest({
      method: 'POST',
      path: '/api/recruiting/job-prompts/sync-jobs',
      body: { platform: 'boss', accountId: 'slot3' }
    })
    expect(syncLoggedOutRes.status).toBe(200)
    const syncLoggedOutData = (syncLoggedOutRes.body as {
      data: { liveSyncError?: string | null; syncResults?: Array<{ status: string; reason?: string }> }
    }).data
    expect(syncLoggedOutData.liveSyncError).toContain('BOSS·副号3')
    expect(syncLoggedOutData.liveSyncError).toContain('扫码登录')
    expect(syncLoggedOutData.syncResults?.[0]?.status).toBe('skipped')

    // 4. Mobile Bridge GET /recruiting-mobile/batches shares exact configuredAccounts + real-name projection
    const bridgeDesc = await plugin.mobileBridge.start()
    try {
      const mobileResp = await fetch(`http://127.0.0.1:${bridgeDesc.port}/recruiting-mobile/batches`, {
        headers: { 'x-recruiting-internal-token': bridgeDesc.token }
      })
      expect(mobileResp.status).toBe(200)
      const mobileJson = (await mobileResp.json()) as {
        ok: boolean
        data: {
          batches: CaptureBatchView[]
          configuredAccounts: ConfiguredAccountsByPlatform
        }
      }
      expect(mobileJson.ok).toBe(true)
      expect(mobileJson.data.configuredAccounts['51job']).toBeUndefined()
      expect(mobileJson.data.configuredAccounts.boss?.map((s) => s.displayName)).toEqual([
        '陈帆',
        '副号2',
        '副号3'
      ])
      expect(mobileJson.data.batches[0]?.candidates[0]?.accountName).toBe('陈帆')
    } finally {
      await plugin.mobileBridge.close()
    }
  })

  it('E-369-06: keeps same-platform job sync strictly serial, parallel across platforms, and isolates single-slot reconcile', async () => {
    const dir = await makeTempDir('dsh-e369-06-')
    const skillsDir = path.join(dir, 'skills')
    for (const parts of [
      ['packages', 'liepin', 'bin', 'recruit-liepin.mjs'],
      ['packages', 'boss', 'bin', 'recruit-boss.mjs'],
      ['packages', 'zhilian', 'bin', 'recruit-zhilian.mjs'],
      ['packages', '51job', 'bin', 'recruit-51job.mjs']
    ]) {
      const fullPath = path.join(skillsDir, ...parts)
      await fs.mkdir(path.dirname(fullPath), { recursive: true })
      await fs.writeFile(fullPath, '// mock cli\n', 'utf8')
    }

    const bossEvents: string[] = []
    let bossActiveCount = 0
    let maxBossConcurrent = 0

    const plugin = createRecruitingHostPlugin({
      configPath: path.join(dir, 'config.json'),
      hrWorkspace: path.join(dir, 'workspace'),
      recruitingSkillsPath: skillsDir,
      ...makeIsolatedPluginPaths(dir),
      secretStoreOptions: { mode: 'memory' },
      cliExecutor: async ({ args, env }) => {
        if (args[0] === '-v') return { exitCode: 0, stdout: 'v24.14.1', stderr: '' }
        const isBoss = args[0]?.includes('boss')
        const isSlot2 = Boolean(env?.RECRUITING_STATE_ROOT?.includes('slot2'))
        if (args[1] === 'whoami') {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              ok: true,
              data: { accountName: isSlot2 ? '副号2' : '陈帆', accountId: isSlot2 ? 'b2' : 'b1' }
            }),
            stderr: ''
          }
        }
        if (args[1] === 'jobs') {
          if (isBoss) {
            bossActiveCount += 1
            maxBossConcurrent = Math.max(maxBossConcurrent, bossActiveCount)
            bossEvents.push(`start:${isSlot2 ? 'slot2' : 'default'}`)
            await new Promise((r) => setTimeout(r, 30))
            bossEvents.push(`end:${isSlot2 ? 'slot2' : 'default'}`)
            bossActiveCount -= 1
            return {
              exitCode: 0,
              stdout: JSON.stringify({
                ok: true,
                data: {
                  jobs: [
                    {
                      jobId: isSlot2 ? 'boss-slot2-j1' : 'boss-def-j1',
                      jobTitle: '硬件工程师',
                      status: 'online'
                    }
                  ]
                }
              }),
              stderr: ''
            }
          }
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              ok: true,
              data: { jobs: [{ jobId: 'zl-j1', jobTitle: '嵌入式驱动工程师', status: 'online' }] }
            }),
            stderr: ''
          }
        }
        return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: {} }), stderr: '' }
      }
    })

    await plugin.configStore.addChannelAccountSlot('boss', { accountId: 'slot2', label: '副号2' })
    const allSlots = await plugin.configStore.listAllAccountSlots()
    plugin.coordinator.syncConfiguredAccountSlots(allSlots)

    await plugin.coordinator.syncFromBrowserSnapshot(
      'boss',
      { cookies: [{ name: 'wt2', value: 'c1', domain: '.zhipin.com', path: '/' }], capturedAt: new Date().toISOString() },
      'default'
    )
    await plugin.coordinator.syncFromBrowserSnapshot(
      'boss',
      { cookies: [{ name: 'wt2', value: 'c2', domain: '.zhipin.com', path: '/' }], capturedAt: new Date().toISOString() },
      'slot2'
    )
    await plugin.coordinator.syncFromBrowserSnapshot(
      'zhilian',
      {
        cookies: [
          { name: 'at', value: 'z1', domain: '.zhaopin.com', path: '/' },
          { name: 'rt', value: 'z-rt', domain: '.zhaopin.com', path: '/' }
        ],
        capturedAt: new Date().toISOString()
      },
      'default'
    )

    // 1. Sync all -> BOSS slots MUST execute strictly serially (never concurrent)
    const syncAll = await plugin.httpRouter.handleRequest({
      method: 'POST',
      path: '/api/recruiting/job-prompts/sync-jobs',
      body: { platform: 'all' }
    })
    expect(syncAll.status).toBe(200)
    expect(maxBossConcurrent).toBe(1)
    expect(bossEvents).toEqual(['start:default', 'end:default', 'start:slot2', 'end:slot2'])

    // 2. Single-slot sync on boss:slot2 MUST NOT mark boss:default's job as offline
    const syncSlot2 = await plugin.httpRouter.handleRequest({
      method: 'POST',
      path: '/api/recruiting/job-prompts/sync-jobs',
      body: { platform: 'boss', accountId: 'slot2' }
    })
    expect(syncSlot2.status).toBe(200)
    const afterAllJobs = await plugin.jobPromptStore.listAvailableJobs({ platform: 'boss' })
    const defaultJob = afterAllJobs.find((j) => (j.accountId ?? 'default') === 'default')
    const slot2Job = afterAllJobs.find((j) => j.accountId === 'slot2')
    expect(defaultJob?.jobStatus).toBe('active')
    expect(slot2Job?.jobStatus).toBe('active')
  })

  it('filterAndProjectCaptureBatches counts cross-account same-uid candidates independently', () => {
    const list = {
      batches: [
        {
          batchId: 'b1',
          batchNumber: 1,
          platform: 'boss' as const,
          accountId: 'default',
          jobTitle: '硬件工程师',
          roundId: null,
          source: 'ai_turn' as const,
          createdAt: '2026-12-17T10:00:00.000Z',
          updatedAt: '2026-12-17T10:00:00.000Z',
          candidateCount: 1,
          isLatest: false,
          candidates: [makeCandidate({ uid: 'same_uid', accountId: 'default', accountName: '陈帆' })]
        },
        {
          batchId: 'b2',
          batchNumber: 2,
          platform: 'boss' as const,
          accountId: 'slot2',
          jobTitle: '硬件工程师',
          roundId: null,
          source: 'ai_turn' as const,
          createdAt: '2026-12-17T11:00:00.000Z',
          updatedAt: '2026-12-17T11:00:00.000Z',
          candidateCount: 1,
          isLatest: true,
          candidates: [makeCandidate({ uid: 'same_uid', accountId: 'slot2', accountLabel: '副号2' })]
        }
      ],
      totalUniqueCandidates: 2,
      totalBatchEntries: 2
    }
    const projected = filterAndProjectCaptureBatches(list, {})
    expect(projected.totalUniqueCandidates).toBe(2)
    expect(projected.unreviewedCount).toBe(2)
    expect(projected.humanCounts.unreviewed).toBe(2)
  })
})

describe('Item #369 M1 (E-369-03): review-utils & calibration-utils multi-account core', () => {
  const configuredMulti: ConfiguredAccountsByPlatform = {
    boss: buildDisambiguatedPlatformAccountProjections([
      { platform: 'boss', accountId: 'default', accountLabel: '主账号', accountName: '陈帆', isDefault: true, state: 'ai_running' },
      { platform: 'boss', accountId: 'slot2', accountLabel: '副号2', accountName: null, isDefault: false, state: 'human_gui' },
      { platform: 'boss', accountId: 'slot3', accountLabel: '副号3', accountName: null, isDefault: false, state: 'logged_out' }
    ]),
    zhilian: buildDisambiguatedPlatformAccountProjections([
      { platform: 'zhilian', accountId: 'default', accountLabel: '主账号', accountName: '孙雨若', isDefault: true, state: 'ai_running' },
      { platform: 'zhilian', accountId: 'slot2', accountLabel: '华东副号', accountName: null, isDefault: false, state: 'human_gui' }
    ]),
    liepin: buildDisambiguatedPlatformAccountProjections([
      { platform: 'liepin', accountId: 'default', accountLabel: '主账号', accountName: '李婷', isDefault: true, state: 'ai_running' }
    ])
  }

  it('dedupeCandidatesByUid, countUniqueCandidatesInBatches, and groupCandidatesByRoundForPush isolate by platform:accountId:uid', () => {
    const c1 = makeCandidate({ uid: 'u1', platform: 'boss', accountId: 'default', accountName: '陈帆', roundId: null })
    const c2 = makeCandidate({ uid: 'u1', platform: 'boss', accountId: 'slot2', accountLabel: '副号2', roundId: null })
    const c1Dup = makeCandidate({ uid: 'u1', platform: 'boss', accountId: 'default', accountName: '陈帆', roundId: null })

    expect(dedupeCandidatesByUid([c1, c2, c1Dup])).toHaveLength(2)

    const batches: CaptureBatchView[] = [
      {
        batchId: 'b14',
        batchNumber: 14,
        platform: 'boss',
        accountId: 'default',
        jobTitle: '硬件工程师',
        roundId: null,
        source: 'ai_turn',
        createdAt: '2026-12-17T10:00:00Z',
        updatedAt: '2026-12-17T10:00:00Z',
        candidateCount: 1,
        isLatest: true,
        candidates: [c1]
      },
      {
        batchId: 'b13',
        batchNumber: 13,
        platform: 'boss',
        accountId: 'slot2',
        jobTitle: '硬件工程师',
        roundId: null,
        source: 'ai_turn',
        createdAt: '2026-12-17T09:00:00Z',
        updatedAt: '2026-12-17T09:00:00Z',
        candidateCount: 1,
        isLatest: false,
        candidates: [c2]
      }
    ]
    expect(countUniqueCandidatesInBatches(batches)).toBe(2)

    // Direct push roundId isolates secondary account while preserving default format
    expect(buildDirectPushRoundId('boss', '硬件工程师', 'default')).toBe(
      buildHostDirectPushRoundId('boss', '硬件工程师', 'default')
    )
    expect(buildDirectPushRoundId('boss', '硬件工程师', 'slot2')).not.toBe(
      buildDirectPushRoundId('boss', '硬件工程师', 'default')
    )
    expect(buildDirectPushRoundId('boss', '硬件工程师', 'slot2')).toBe(
      buildHostDirectPushRoundId('boss', '硬件工程师', 'slot2')
    )

    // groupCandidatesByRoundForPush splits c1 and c2 into 2 distinct account groups
    const groups = groupCandidatesByRoundForPush([c1, c2])
    expect(groups).toHaveLength(2)
    expect(groups.map((g) => g.accountId).sort()).toEqual(['default', 'slot2'])

    // Selection summary isolates by candidateAccountKey without colliding on bare uid
    const selKey = toCandidateAccountKey('boss', 'u1', 'slot2')
    const summary = computeSelectionSummary([c1, c2], [c2], new Set([selKey]))
    expect(summary.validSelectedUids).toEqual([selKey])
    expect(summary.visibleSelectedCount).toBe(1)
    expect(summary.hiddenSelectedCount).toBe(0)
  })

  it('splits same-name jobs by account in computeScopedJobFilterOptions, formats batch labels, and shows 0-item/logged-out slots on both all & single-platform views', () => {
    const cBoss1 = makeCandidate({ uid: 'u1', platform: 'boss', accountId: 'default', jobTitle: '硬件工程师' })
    const cBoss2 = makeCandidate({ uid: 'u2', platform: 'boss', accountId: 'slot2', jobTitle: '硬件工程师' })
    const cLiepin = makeCandidate({ uid: 'u3', platform: 'liepin', accountId: 'default', jobTitle: '高级测试工程师' })

    const jobOpts = computeScopedJobFilterOptions([cBoss1, cBoss2, cLiepin], configuredMulti)
    expect(jobOpts.map((o) => o.label)).toEqual([
      '[BOSS·陈帆] 硬件工程师',
      '[BOSS·副号2] 硬件工程师',
      '高级测试工程师'
    ])

    // Filter batches by scoped job selects ONLY boss:slot2
    const batches: CaptureBatchView[] = [
      {
        batchId: 'b14',
        batchNumber: 14,
        platform: 'boss',
        accountId: 'default',
        jobTitle: '硬件工程师',
        roundId: null,
        source: 'ai_turn',
        createdAt: '2026-12-17T10:00:00Z',
        updatedAt: '2026-12-17T10:00:00Z',
        candidateCount: 1,
        isLatest: true,
        candidates: [cBoss1]
      },
      {
        batchId: 'b13',
        batchNumber: 13,
        platform: 'boss',
        accountId: 'slot2',
        jobTitle: '硬件工程师',
        roundId: null,
        source: 'ai_turn',
        createdAt: '2026-12-17T09:00:00Z',
        updatedAt: '2026-12-17T09:00:00Z',
        candidateCount: 1,
        isLatest: false,
        candidates: [cBoss2]
      }
    ]
    const slot2Opt = jobOpts.find((o) => o.accountId === 'slot2')!
    const filtered = filterCaptureBatches(batches, {
      platform: 'all',
      accountId: 'all',
      jobTitle: slot2Opt.value,
      decision: 'all',
      onlyWithAttachment: false,
      searchQuery: ''
    })
    expect(filtered).toHaveLength(1)
    expect(filtered[0]!.batchId).toBe('b13')

    // Batch option label includes BOSS·陈帆 in multi-account mode
    const label14 = formatBatchOptionLabel(batches[0]!, Date.parse('2026-12-17T12:00:00Z'), configuredMulti)
    expect(label14).toContain('BOSS·陈帆')
    const labelLiepin = formatBatchOptionLabel(
      { ...batches[0]!, platform: 'liepin', accountId: 'default', jobTitle: '高级测试工程师', candidates: [cLiepin] },
      Date.parse('2026-12-17T12:00:00Z'),
      configuredMulti
    )
    expect(labelLiepin).toContain(' · 猎聘 · ')
    expect(labelLiepin).not.toContain('李婷')

    // Left rail config-driven account options: BOTH 'all' view and 'boss' view include 0-candidate and logged_out slots
    const allViewOpts = computeWorkbenchAccountFilterOptions({
      platform: 'all',
      candidates: [cBoss1, cBoss2, cLiepin],
      configuredAccounts: configuredMulti
    })
    expect(allViewOpts.map((o) => `${o.slotKey}:${o.count}:${o.isLoggedOut}`)).toEqual([
      'boss:default:1:false',
      'boss:slot2:1:false',
      'boss:slot3:0:true',
      'zhilian:default:0:false',
      'zhilian:slot2:0:false'
    ])
    // Single-account platform liepin returns [] (0px hidden!)
    const liepinViewOpts = computeWorkbenchAccountFilterOptions({
      platform: 'liepin',
      candidates: [cLiepin],
      configuredAccounts: configuredMulti
    })
    expect(liepinViewOpts).toEqual([])

    // Compact badge helper respects multi-account vs single-account
    expect(
      formatCandidatePlatformAccountLabel('boss', undefined, 'default', {
        configuredAccounts: configuredMulti
      })
    ).toBe('BOSS·陈帆')
    expect(
      formatCandidatePlatformAccountLabel('liepin', '主账号', 'default', {
        configuredAccounts: configuredMulti
      })
    ).toBe('猎聘')
    expect(
      resolveEffectiveAccountDisplayName({
        platform: 'zhilian',
        accountId: 'slot2',
        configuredAccounts: configuredMulti
      })
    ).toBe('华东副号')
  })

  it('aggregateUnifiedJobs & computeAccountFilterOptions stay config-driven when secondary slot has 0 jobs and across historical standards', () => {
    const items: JobPromptRecord[] = [
      {
        jobKey: 'boss:job-1',
        platform: 'boss',
        jobId: 'job-1',
        jobTitle: '硬件工程师',
        prompt: '主号标准',
        updatedAt: '2026-12-17T10:00:00Z',
        jobStatus: 'active',
        accountId: 'default'
      }
    ]
    const available: AvailableJobOption[] = [
      {
        jobKey: 'boss:job-1',
        platform: 'boss',
        jobId: 'job-1',
        jobTitle: '硬件工程师',
        hasPrompt: true,
        source: 'live_platform',
        updatedAt: '2026-12-17T10:00:00Z',
        jobStatus: 'active',
        accountId: 'default'
      }
    ]
    const historical: HistoricalStandardEntry[] = [
      {
        jobKey: 'boss@slot2:hist-rf',
        platform: 'boss',
        jobId: 'hist-rf',
        jobTitle: '射频硬件工程师',
        prompt: '副号2过往标准',
        calibrationStatus: 'calibrated',
        version: 2,
        updatedAt: '2026-12-10T10:00:00Z',
        lastSeenOnlineAt: '2026-12-01T10:00:00Z',
        accountId: 'slot2',
        zhiyuStats: null
      }
    ]

    // Even with 0 jobs on boss:slot2 and boss:slot3, aggregateUnifiedJobs scopes boss:default!
    const unified = aggregateUnifiedJobs(items, available, configuredMulti)
    expect(unified).toHaveLength(1)
    expect(unified[0]!.scopedPlatform).toBe('boss')
    expect(unified[0]!.accountId).toBe('default')

    // Active section account filter options include all 3 BOSS slots (1, 0, 0 logged_out)
    const activeBossOpts = computeAccountFilterOptions(unified, 'boss', configuredMulti, {
      historicalStandards: historical,
      section: 'active'
    })
    expect(activeBossOpts.map((o) => [o.accountId, o.label, o.count, o.isLoggedOut])).toEqual([
      ['default', '陈帆', 1, false],
      ['slot2', '副号2', 0, false],
      ['slot3', '副号3', 0, true]
    ])

    // Historical section account filter options ALSO include all 3 BOSS slots and count slot2's historical standard
    const histBossOpts = computeAccountFilterOptions(unified, 'boss', configuredMulti, {
      historicalStandards: historical,
      section: 'historical'
    })
    expect(histBossOpts.map((o) => [o.accountId, o.count])).toEqual([
      ['default', 0],
      ['slot2', 1],
      ['slot3', 0]
    ])

    expect(filterUnifiedJobsByAccount(unified, 'boss:slot2')).toHaveLength(0)
    expect(filterUnifiedJobsByAccount(unified, 'boss:default')).toHaveLength(1)
    expect(filterHistoricalStandardsByAccount(historical, 'boss:slot2')).toHaveLength(1)
    expect(filterHistoricalStandardsByAccount(historical, 'boss:default')).toHaveLength(0)
  })
})

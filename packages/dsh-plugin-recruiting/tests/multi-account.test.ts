import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import {
  formatAggregatedPlatformTooltip,
  resolveAggregatedPlatformDotTone
} from '../src/client/lib/bots-panel-bridge.js'
import { getBrowserTabUrlStorageKey } from '../src/client/lib/browser-tab-url-memory.js'
import {
  aggregateUnifiedJobs,
  computeAccountFilterOptions,
  filterUnifiedJobsByAccount
} from '../src/client/lib/calibration-utils.js'
import { formatCandidatePlatformAccountLabel } from '../src/client/lib/review-utils.js'
import { createRecruitingHostPlugin } from '../src/host/index.js'
import { resolveChannelAccount } from '../src/host/services/account-resolver.js'
import { ConfigStore } from '../src/host/services/config-store.js'
import { JobPromptStore } from '../src/host/services/job-prompt-store.js'
import { TalentPoolStore, toPoolEntryKey } from '../src/host/services/talent-pool-store.js'
import {
  isRemovableSlotPartition,
  isValidAccountSlotId,
  isValidSecondaryAccountSlotId,
  RECRUIT_PERSISTENT_PARTITION_PATTERN,
  RECRUIT_REMOVABLE_SLOT_PARTITION_PATTERN,
  resolveRecruitSnapshotDomainForPartition
} from '../src/shared/channels.js'
import type {
  AvailableJobOption,
  ChannelAccountSlotStatusView,
  ChannelSessionStatus,
  JobPromptRecord,
  PlatformId,
  ResolvedChannelAccountSlot,
  ReviewRoundFile
} from '../src/shared/types.js'

const tempDirs: string[] = []

async function makeTempDir(prefix = 'dsh-multi-account-'): Promise<string> {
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

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
})

async function createMockSkillsDir(rootDir: string): Promise<string> {
  const skillsDir = path.join(rootDir, 'skills')
  const bins = [
    ['packages', 'liepin', 'bin', 'recruit-liepin.mjs'],
    ['packages', 'boss', 'bin', 'recruit-boss.mjs'],
    ['packages', 'zhilian', 'bin', 'recruit-zhilian.mjs'],
    ['packages', '51job', 'bin', 'recruit-51job.mjs']
  ]
  for (const parts of bins) {
    const fullPath = path.join(skillsDir, ...parts)
    await fs.mkdir(path.dirname(fullPath), { recursive: true })
    await fs.writeFile(fullPath, '// mock cli\n', 'utf8')
  }
  return skillsDir
}

function makeSlotFixture(
  platform: PlatformId,
  accountId: string,
  label: string,
  isDefault: boolean
): ResolvedChannelAccountSlot {
  return {
    platform,
    accountId,
    slotKey: `${platform}:${accountId}`,
    label,
    isDefault,
    createdAt: '2026-12-10T03:00:00Z',
    partition:
      accountId === 'default'
        ? `persist:dsh-recruit-${platform}`
        : `persist:dsh-recruit-${platform}-${accountId}`,
    workspaceDir: `/tmp/${platform}/${accountId}`,
    stateRoot: accountId === 'default' ? undefined : `/tmp/state/${platform}/slots/${accountId}`,
    sessionPath: `/tmp/state/${platform}/${accountId}/session.json`
  }
}

function makeSessionStatus(
  slot: ResolvedChannelAccountSlot,
  overrides: Partial<ChannelSessionStatus> = {}
): ChannelSessionStatus {
  return {
    platform: slot.platform,
    slotId: slot.accountId,
    accountLabel: slot.label,
    slotKey: slot.slotKey,
    state: 'human_gui',
    accountName: slot.label,
    accountId: `real-${slot.slotKey}`,
    companyName: 'CIQTEK',
    quotaSummary: null,
    interventionReason: null,
    interventionCode: null,
    aiStartedAt: null,
    lastSyncedAt: '2026-12-10T03:00:00Z',
    officialViewLocked: false,
    protocolAllowed: true,
    sessionTurnActive: false,
    updatedAt: '2026-12-10T03:00:00Z',
    ...overrides
  }
}

function makeSlotStatusView(
  slot: ResolvedChannelAccountSlot,
  overrides: Partial<ChannelAccountSlotStatusView> = {}
): ChannelAccountSlotStatusView {
  const status = overrides.status ?? makeSessionStatus(slot)
  return {
    platform: slot.platform,
    accountId: slot.accountId,
    slotKey: slot.slotKey,
    label: slot.label,
    isDefault: slot.isDefault,
    createdAt: slot.createdAt,
    partition: slot.partition,
    state: status.state,
    accountName: status.accountName,
    remoteAccountId: status.accountId,
    companyName: status.companyName,
    isAiRunning:
      status.state === 'ai_running' ||
      status.state === 'syncing_to_ai' ||
      status.state === 'pausing_ai',
    hasHold: status.state === 'intervention_required',
    syncedJobCount: 0,
    status,
    ...overrides
  }
}

function extractErrorCode(body: unknown): string | undefined {
  if (!body || typeof body !== 'object') return undefined
  const record = body as { code?: string; error?: { code?: string } }
  return record.error?.code ?? record.code
}

function extractErrorMessage(body: unknown): string {
  if (!body || typeof body !== 'object') return ''
  const record = body as { error?: string | { message?: string }; message?: string }
  if (typeof record.error === 'string') return record.error
  return record.error?.message ?? record.message ?? ''
}

describe('M2: Electron multi-partition rules, snapshot domain resolution & safe cleanup guards', () => {
  it('validates persistent & removable slot partitions and blocks protected partitions from cleanup', async () => {
    expect(RECRUIT_PERSISTENT_PARTITION_PATTERN.test('persist:dsh-recruit-boss')).toBe(true)
    expect(RECRUIT_PERSISTENT_PARTITION_PATTERN.test('persist:dsh-recruit-boss-slot-2')).toBe(true)
    expect(RECRUIT_PERSISTENT_PARTITION_PATTERN.test('persist:dsh-recruit-51job-hr-sh')).toBe(true)
    expect(RECRUIT_PERSISTENT_PARTITION_PATTERN.test('persist:dsh-recruit-beisen')).toBe(true)
    expect(RECRUIT_PERSISTENT_PARTITION_PATTERN.test('persist:dsh-recruit-zhiyu')).toBe(true)
    expect(RECRUIT_PERSISTENT_PARTITION_PATTERN.test('persist:dsh-recruit-beisen-slot-2')).toBe(false)
    expect(RECRUIT_PERSISTENT_PARTITION_PATTERN.test('persist:dsh-recruit-commission')).toBe(false)

    // Removable slot partitions: strictly non-reserved secondary slots of 4 recruiting platforms only
    expect(RECRUIT_REMOVABLE_SLOT_PARTITION_PATTERN.test('persist:dsh-recruit-boss-slot-2')).toBe(true)
    expect(isRemovableSlotPartition('persist:dsh-recruit-liepin-sales-a')).toBe(true)
    expect(isRemovableSlotPartition('persist:dsh-recruit-boss')).toBe(false)
    expect(isRemovableSlotPartition('persist:dsh-recruit-boss-default')).toBe(false)
    expect(isRemovableSlotPartition('persist:dsh-recruit-boss-beisen')).toBe(false)
    expect(isRemovableSlotPartition('persist:dsh-recruit-beisen')).toBe(false)
    expect(isRemovableSlotPartition('persist:dsh-recruit-zhiyu')).toBe(false)
    expect(isRemovableSlotPartition('persist:dsh-recruit-commission')).toBe(false)

    // Account slot ID rules & reserved words
    expect(isValidAccountSlotId('default')).toBe(true)
    expect(isValidSecondaryAccountSlotId('default')).toBe(false)
    expect(isValidSecondaryAccountSlotId('slot-2')).toBe(true)
    for (const reserved of ['default', 'all', 'auto', 'common', 'slots', 'beisen', 'zhiyu', 'commission']) {
      expect(isValidSecondaryAccountSlotId(reserved)).toBe(false)
    }

    // Snapshot domain resolution: 4 platforms + beisen only, never zhiyu / commission
    expect(resolveRecruitSnapshotDomainForPartition('persist:dsh-recruit-boss')).toBe('zhipin.com')
    expect(resolveRecruitSnapshotDomainForPartition('persist:dsh-recruit-boss-slot-2')).toBe('zhipin.com')
    expect(resolveRecruitSnapshotDomainForPartition('persist:dsh-recruit-liepin-team-a')).toBe('liepin.com')
    expect(resolveRecruitSnapshotDomainForPartition('persist:dsh-recruit-zhilian-hr2')).toBe('zhaopin.com')
    expect(resolveRecruitSnapshotDomainForPartition('persist:dsh-recruit-51job-east')).toBe('51job.com')
    expect(resolveRecruitSnapshotDomainForPartition('persist:dsh-recruit-beisen')).toBe('italent.cn')
    expect(resolveRecruitSnapshotDomainForPartition('persist:dsh-recruit-zhiyu')).toBeUndefined()
    expect(resolveRecruitSnapshotDomainForPartition('persist:dsh-recruit-commission')).toBeUndefined()

    // Patch file contains updated multi-partition & browserClearPartition IPC contract
    const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..')
    const patchContent = await fs.readFile(
      path.join(repoRoot, 'patches', 'dsh-desktop-recruiting-bridge.patch'),
      'utf8'
    )
    expect(patchContent).toContain('RECRUIT_REMOVABLE_SLOT_PARTITION')
    expect(patchContent).toContain('resolveRecruitSnapshotDomain')
    expect(patchContent).toContain('browserClearPartition')
  })
})

describe('M3: Slot CRUD HTTP API, DUPLICATE_PLATFORM_ACCOUNT, AccountResolver & Zhiyu push source', () => {
  it('supports account slot CRUD, enforces limits/reserved words/ai_running guard, and preserves talent pool history after removal', async () => {
    const dir = await makeTempDir()
    const skillsDir = await createMockSkillsDir(dir)
    const plugin = createRecruitingHostPlugin({
      hrWorkspace: dir,
      recruitingSkillsPath: skillsDir,
      ...makeIsolatedPluginPaths(dir),
      secretStoreOptions: { mode: 'memory' },
      cliExecutor: async ({ args }) => {
        if (args[0] === '-v') return { exitCode: 0, stdout: 'v24.14.1', stderr: '' }
        return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: {} }), stderr: '' }
      }
    })

    // 1. Legacy empty config synthesizes 4 default slots with exact legacy partitions
    const initialResp = await plugin.httpRouter.handleRequest({
      method: 'GET',
      path: '/api/recruiting/channels/accounts'
    })
    expect(initialResp.status).toBe(200)
    const initialSlots = (initialResp.body as { data: { slots: ChannelAccountSlotStatusView[] } })
      .data.slots
    expect(initialSlots).toHaveLength(4)
    expect(initialSlots.find((s) => s.platform === 'boss')?.partition).toBe(
      'persist:dsh-recruit-boss'
    )

    // 2. Reject reserved accountId
    const reservedResp = await plugin.httpRouter.handleRequest({
      method: 'POST',
      path: '/api/recruiting/channels/boss/accounts',
      body: { accountId: 'beisen', label: '非法保留词' }
    })
    expect(reservedResp.status).toBe(400)
    expect(extractErrorCode(reservedResp.body)).toBe('INVALID_ACCOUNT_SLOT_ID')

    // 3. Create 4 secondary slots (total 5) then enforce MAX_CHANNEL_ACCOUNT_SLOTS = 5
    const createdIds: string[] = []
    for (let i = 2; i <= 5; i++) {
      const resp = await plugin.httpRouter.handleRequest({
        method: 'POST',
        path: '/api/recruiting/channels/boss/accounts',
        body: { label: `BOSS 账号 ${i}` }
      })
      expect(resp.status).toBe(201)
      const created = (resp.body as { data: ChannelAccountSlotStatusView }).data
      createdIds.push(created.accountId)
      expect(created.partition).toBe(`persist:dsh-recruit-boss-${created.accountId}`)
    }

    const sixthResp = await plugin.httpRouter.handleRequest({
      method: 'POST',
      path: '/api/recruiting/channels/boss/accounts',
      body: { label: '第6个超限账号' }
    })
    expect(sixthResp.status).toBe(400)
    expect(extractErrorCode(sixthResp.body)).toBe('ACCOUNT_SLOT_LIMIT_EXCEEDED')

    // 4. Rename secondary slot & set as default via PATCH
    const targetId = createdIds[0]!
    const patchResp = await plugin.httpRouter.handleRequest({
      method: 'PATCH',
      path: `/api/recruiting/channels/boss/accounts/${targetId}`,
      body: { label: '陈帆', isDefault: true }
    })
    expect(patchResp.status).toBe(200)
    const patchedTarget = (patchResp.body as { data: ChannelAccountSlotStatusView }).data
    expect(patchedTarget.label).toBe('陈帆')
    expect(patchedTarget.labelCustomized).toBe(true)
    expect(patchedTarget.isDefault).toBe(true)

    // 5. Cannot delete default slot
    const deleteDefaultResp = await plugin.httpRouter.handleRequest({
      method: 'DELETE',
      path: '/api/recruiting/channels/boss/accounts/default'
    })
    expect(deleteDefaultResp.status).toBe(400)
    expect(extractErrorCode(deleteDefaultResp.body)).toBe('CANNOT_REMOVE_DEFAULT_ACCOUNT_SLOT')

    // 6. Seed a talent-pool candidate under targetId before locking & removing
    await plugin.talentPoolStore.recordRoundEvaluations({
      schemaVersion: 1,
      roundId: 'round-boss-slot2',
      platform: 'boss',
      accountId: targetId,
      accountLabel: '陈帆',
      jobContext: {
        key: 'job-sales',
        title: '销售经理',
        requirements: '销售管理经验'
      },
      createdAt: '2026-12-10T04:00:00Z',
      updatedAt: '2026-12-10T04:00:00Z',
      candidates: [
        {
          uid: 'boss-cand-keep-history',
          name: '留痕候选人',
          decision: 'recommend',
          score: 89,
          summary: '测试槽位移除后历史保留',
          evidence: [],
          gaps: [],
          draftReason: '推荐',
          attachment: { kind: 'none', verified: false, localPath: null, sha256: null, filename: null },
          pushState: { status: 'not_pushed', requestId: null, batchId: null },
          platform: 'boss',
          accountId: targetId,
          accountLabel: '陈帆'
        }
      ]
    })

    // 7. Bring targetId online, acquire AI lock, verify DELETE is blocked with 409 ACCOUNT_SLOT_AI_RUNNING
    await plugin.coordinator.syncFromBrowserSnapshot(
      'boss',
      {
        cookies: [{ name: 'wt2', value: 'lock-test', domain: '.zhipin.com', path: '/' }],
        userAgent: 'Chrome/134',
        url: 'https://www.zhipin.com/web/chat/index'
      },
      targetId
    )
    plugin.coordinator.acquireSessionTurnLock('boss', { accountId: targetId })
    const deleteRunningResp = await plugin.httpRouter.handleRequest({
      method: 'DELETE',
      path: `/api/recruiting/channels/boss/accounts/${targetId}`
    })
    expect(deleteRunningResp.status).toBe(409)
    expect(extractErrorCode(deleteRunningResp.body)).toBe('ACCOUNT_SLOT_AI_RUNNING')
    plugin.coordinator.releaseSessionTurnLock('boss', { accountId: targetId })

    // 8. Delete idle secondary slot succeeds, returns partition for Electron cleanup, and preserves TalentPool history
    const deleteIdleResp = await plugin.httpRouter.handleRequest({
      method: 'DELETE',
      path: `/api/recruiting/channels/boss/accounts/${targetId}`
    })
    expect(deleteIdleResp.status).toBe(200)
    expect(
      (deleteIdleResp.body as { data: { partition: string } }).data.partition
    ).toBe(`persist:dsh-recruit-boss-${targetId}`)

    const historyCheck = await plugin.talentPoolStore.listTalentPool({ platform: 'boss' })
    expect(historyCheck.items.some((i) => i.uid === 'boss-cand-keep-history')).toBe(true)
  })

  it('Polish #1: blocks duplicate real platform account across two slots with 409 DUPLICATE_PLATFORM_ACCOUNT', async () => {
    const dir = await makeTempDir()
    const skillsDir = await createMockSkillsDir(dir)
    const plugin = createRecruitingHostPlugin({
      hrWorkspace: dir,
      recruitingSkillsPath: skillsDir,
      ...makeIsolatedPluginPaths(dir),
      secretStoreOptions: { mode: 'memory' },
      cliExecutor: async ({ args }) => {
        if (args[0] === '-v') return { exitCode: 0, stdout: 'v24.14.1', stderr: '' }
        if (args[1] === 'whoami') {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              ok: true,
              data: { accountName: '陈锦', accountId: 'boss-same-uid-777', companyName: '国仪量子' }
            }),
            stderr: ''
          }
        }
        return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: {} }), stderr: '' }
      }
    })

    const addResp = await plugin.httpRouter.handleRequest({
      method: 'POST',
      path: '/api/recruiting/channels/boss/accounts',
      body: { accountId: 'slot-2', label: '副号B' }
    })
    expect(addResp.status).toBe(201)

    const snapshotPayload = {
      cookies: [{ name: 'wt2', value: 'token-123', domain: '.zhipin.com', path: '/' }],
      userAgent: 'Mozilla/5.0 Chrome/134.0.0.0',
      url: 'https://www.zhipin.com/web/chat/index'
    }

    // Sync default slot -> succeeds
    const sync1 = await plugin.httpRouter.handleRequest({
      method: 'POST',
      path: '/api/recruiting/channels/boss/sync-snapshot',
      body: { accountId: 'default', ...snapshotPayload }
    })
    expect(sync1.status).toBe(200)

    // Sync slot-2 with the EXACT SAME real platform user ID -> rejected with 409 DUPLICATE_PLATFORM_ACCOUNT
    const sync2 = await plugin.httpRouter.handleRequest({
      method: 'POST',
      path: '/api/recruiting/channels/boss/sync-snapshot',
      body: { accountId: 'slot-2', ...snapshotPayload }
    })
    expect(sync2.status).toBe(409)
    expect(extractErrorCode(sync2.body)).toBe('DUPLICATE_PLATFORM_ACCOUNT')
    expect(extractErrorMessage(sync2.body)).toContain('陈锦')
  })

  it('Polish #2: AccountResolver routes candidate actions via candidate_owner, job actions via job_owner, and hard-rejects ambiguous writes with 0 CLI calls', async () => {
    const slotA = makeSlotFixture('boss', 'default', '陈锦', true)
    const slotB = makeSlotFixture('boss', 'slot-2', '陈帆', false)
    const slots = [slotA, slotB]
    const statuses = [makeSlotStatusView(slotA), makeSlotStatusView(slotB)]

    // 1. Candidate-level auto-routing (candidate_owner)
    const byCandidate = resolveChannelAccount({
      platform: 'boss',
      candidateOwnerAccountIds: ['slot-2'],
      isWriteAction: true,
      slots,
      statuses
    })
    expect(byCandidate.ok).toBe(true)
    if (byCandidate.ok) {
      expect(byCandidate.resolved.accountId).toBe('slot-2')
      expect(byCandidate.resolved.resolvedBy).toBe('candidate_owner')
    }

    // 2. Job-level auto-routing (job_owner)
    const byJob = resolveChannelAccount({
      platform: 'boss',
      jobTitle: '光学算法工程师',
      isWriteAction: true,
      slots,
      statuses,
      syncedJobs: [
        {
          key: 'boss@slot-2:job-opt-1',
          platform: 'boss',
          accountId: 'slot-2',
          accountLabel: '陈帆',
          jobId: 'job-opt-1',
          jobTitle: '光学算法工程师',
          jobStatus: 'active',
          lastSeenOnlineAt: '2026-12-10T03:00:00Z'
        }
      ]
    })
    expect(byJob.ok).toBe(true)
    if (byJob.ok) {
      expect(byJob.resolved.accountId).toBe('slot-2')
      expect(byJob.resolved.resolvedBy).toBe('job_owner')
    }

    // 3. Ambiguous write with no account/candidate/job owner -> ACCOUNT_DISAMBIGUATION_REQUIRED
    const ambiguousWrite = resolveChannelAccount({
      platform: 'boss',
      isWriteAction: true,
      slots,
      statuses
    })
    expect(ambiguousWrite.ok).toBe(false)
    if (!ambiguousWrite.ok) {
      expect(ambiguousWrite.code).toBe('ACCOUNT_DISAMBIGUATION_REQUIRED')
      expect(ambiguousWrite.onlineAccounts.map((a) => a.accountId)).toEqual(['default', 'slot-2'])
    }

    // 4. End-to-end tool call with candidate_owner via TalentPoolStore auto-routes to slot-2
    const dir = await makeTempDir()
    const skillsDir = await createMockSkillsDir(dir)
    const capturedStateRoots: Array<string | undefined> = []
    const plugin = createRecruitingHostPlugin({
      hrWorkspace: dir,
      recruitingSkillsPath: skillsDir,
      ...makeIsolatedPluginPaths(dir),
      secretStoreOptions: { mode: 'memory' },
      cliExecutor: async ({ args, env }) => {
        if (args[0] === '-v') return { exitCode: 0, stdout: 'v24.14.1', stderr: '' }
        capturedStateRoots.push(env?.RECRUITING_STATE_ROOT)
        if (args[1] === 'whoami') {
          const isSlot2 = Boolean(env?.RECRUITING_STATE_ROOT?.includes('slot-2'))
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              ok: true,
              data: {
                accountName: isSlot2 ? '陈帆' : '陈锦',
                accountId: isSlot2 ? 'real-cf' : 'real-cj'
              }
            }),
            stderr: ''
          }
        }
        return {
          exitCode: 0,
          stdout: JSON.stringify({ ok: true, data: { messages: [{ text: '你好' }] } }),
          stderr: ''
        }
      }
    })

    await plugin.httpRouter.handleRequest({
      method: 'POST',
      path: '/api/recruiting/channels/boss/accounts',
      body: { accountId: 'slot-2', label: '陈帆' }
    })
    const snap = {
      cookies: [{ name: 'wt2', value: 'x', domain: '.zhipin.com', path: '/' }],
      userAgent: 'Chrome/134',
      url: 'https://www.zhipin.com/web/chat/index'
    }
    await plugin.coordinator.syncFromBrowserSnapshot('boss', snap, 'default')
    await plugin.coordinator.syncFromBrowserSnapshot('boss', snap, 'slot-2')
    capturedStateRoots.length = 0

    await plugin.talentPoolStore.recordRoundEvaluations({
      schemaVersion: 1,
      roundId: 'round-owner-check',
      platform: 'boss',
      accountId: 'slot-2',
      accountLabel: '陈帆',
      jobContext: {
        key: 'job-sales',
        title: '销售经理',
        requirements: '销售管理经验'
      },
      createdAt: '2026-12-10T04:00:00Z',
      updatedAt: '2026-12-10T04:00:00Z',
      candidates: [
        {
          uid: 'boss-cand-cf-01',
          name: '赵同学',
          decision: 'recommend',
          score: 90,
          summary: '属于陈帆账号的候选人',
          evidence: [],
          gaps: [],
          draftReason: '推荐',
          attachment: { kind: 'none', verified: false, localPath: null, sha256: null, filename: null },
          pushState: { status: 'not_pushed', requestId: null, batchId: null },
          platform: 'boss',
          accountId: 'slot-2',
          accountLabel: '陈帆'
        }
      ]
    })

    // Calling history WITHOUT explicit `account` auto-routes to slot-2 (candidate_owner)
    const historyResult = (await plugin.toolRegistry.invokeTool('recruit_channel_history', {
      platform: 'boss',
      uid: 'boss-cand-cf-01'
    })) as { resolvedAccount?: { accountId: string; resolvedBy: string } }
    expect(historyResult.resolvedAccount?.accountId).toBe('slot-2')
    expect(historyResult.resolvedAccount?.resolvedBy).toBe('candidate_owner')
    expect(capturedStateRoots.some((r) => r?.includes('slot-2'))).toBe(true)

    // Calling greet WITHOUT explicit `account` and unknown candidate -> hard-rejected with 0 CLI calls!
    const callsBefore = capturedStateRoots.length
    await expect(
      plugin.toolRegistry.invokeTool('recruit_channel_greet', {
        platform: 'boss',
        candidateRef: 'unknown-cand-999',
        message: '您好'
      })
    ).rejects.toMatchObject({ code: 'ACCOUNT_DISAMBIGUATION_REQUIRED' })
    expect(capturedStateRoots.length).toBe(callsBefore)
  })

  it('Polish #3: ZhiyuPushService pushes real "平台 · 账号" source instead of hardcoded liepin-account for secondary/multi-account candidates', async () => {
    const dir = await makeTempDir()
    const skillsDir = await createMockSkillsDir(dir)
    const pdfPath = path.join(dir, 'resume-chenfan.pdf')
    const pdfContent = Buffer.from('%PDF-1.4\n% test original pdf resume\n%%EOF\n')
    await fs.writeFile(pdfPath, pdfContent)
    const pdfSha = createHash('sha256').update(pdfContent).digest('hex')

    let pushedAccountArg: string | null = null
    const plugin = createRecruitingHostPlugin({
      hrWorkspace: dir,
      recruitingSkillsPath: skillsDir,
      ...makeIsolatedPluginPaths(dir),
      secretStoreOptions: { mode: 'memory' },
      fetchImpl: async (input, init) => {
        const url = String(input)
        const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {}
        if (url.endsWith('/api/skill/call') && body.tool === 'screening_upload_material') {
          return new Response(
            JSON.stringify({
              structuredContent: { materialId: 'mat-ma-1' },
              materialId: 'mat-ma-1'
            }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          )
        }
        if (url.endsWith('/api/skill/call') && body.tool === 'screening_upload_batch') {
          const args = body.arguments as { batch?: { account?: string }; account?: string }
          pushedAccountArg =
            typeof args.batch?.account === 'string'
              ? args.batch.account
              : typeof args.account === 'string'
                ? args.account
                : null
          return new Response(
            JSON.stringify({
              structuredContent: {
                batchId: 'zy-batch-ma-1',
                uploadedCount: 1
              }
            }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          )
        }
        return new Response(
          JSON.stringify({ ok: true, materialId: 'mat-ma-1', structuredContent: { materialId: 'mat-ma-1' } }),
          {
            status: 200,
            headers: { 'content-type': 'application/json' }
          }
        )
      }
    })

    await plugin.configStore.addChannelAccountSlot('boss', {
      accountId: 'slot-2',
      label: '陈帆'
    })
    await plugin.secretStore.setZhiyuCredential({
      origin: 'https://zhiyu.ciqtek.com',
      token: 'sk_test_zhiyu_push_ma',
      userId: 'oneid-1',
      userName: '测试HR',
      agentId: 'agent-1',
      role: 'member',
      expiresAt: new Date(Date.now() + 86_400_000).toISOString()
    })

    await plugin.talentPoolStore.recordRoundEvaluations({
      schemaVersion: 1,
      roundId: 'round-push-ma',
      platform: 'boss',
      accountId: 'slot-2',
      accountLabel: '陈帆',
      jobContext: {
        key: 'job-sales',
        title: '销售经理',
        requirements: '销售管理经验'
      },
      createdAt: '2026-12-10T04:00:00Z',
      updatedAt: '2026-12-10T04:00:00Z',
      candidates: [
        {
          uid: 'boss-cand-push-1',
          name: '王候选',
          decision: 'recommend',
          score: 91,
          summary: '高度匹配',
          evidence: [],
          gaps: [],
          draftReason: '推荐',
          attachment: {
            kind: 'original_attachment',
            verified: true,
            localPath: pdfPath,
            sha256: pdfSha,
            filename: 'BOSS-王候选.pdf'
          },
          pushState: { status: 'not_pushed', requestId: null, batchId: null },
          platform: 'boss',
          accountId: 'slot-2',
          accountLabel: '陈帆'
        }
      ]
    })

    const pushResult = await plugin.zhiyuPushService.executePushForHttp({
      platform: 'boss',
      roundId: 'round-push-ma',
      candidateUids: ['boss-cand-push-1'],
      reviewerIds: ['rev-1'],
      confirmedByUser: true
    })
    expect(pushResult.transaction.batchId).toBe('zy-batch-ma-1')
    expect(pushedAccountArg).toBe('BOSS直聘 · 陈帆')
    expect(pushedAccountArg).not.toBe('liepin-account')
  })
})

describe('Plan A: Per-Account Independent JD Isolation (Backend JobPromptStore & Frontend calibration-utils)', () => {
  it('isolates same-titled "销售经理" jobs across boss:default (陈锦) and boss:slot-2 (陈帆) during live sync, upsert, resolveForJob, and calibration row aggregation', async () => {
    const dir = await makeTempDir()
    const isolated = makeIsolatedPluginPaths(dir)
    const configStore = new ConfigStore({
      hrWorkspace: dir,
      defaultLiepinSessionPath: isolated.liepinSessionPath,
      platformStateRoot: isolated.platformStateRoot,
      platformSessionPaths: isolated.platformSessionPaths
    })
    await configStore.addChannelAccountSlot('boss', { accountId: 'slot-2', label: '陈帆' })
    const jobPromptStore = new JobPromptStore({ configStore })

    // 1. Live sync boss:default with 销售经理, then sync boss:slot-2 with 销售经理
    await jobPromptStore.reconcileLiveJobs(
      'boss',
      [
        {
          platform: 'boss',
          accountId: 'default',
          accountLabel: '陈锦',
          accountName: '陈锦',
          jobId: 'boss-cj-sales',
          jobTitle: '销售经理',
          city: '合肥'
        }
      ],
      'default'
    )

    await jobPromptStore.reconcileLiveJobs(
      'boss',
      [
        {
          platform: 'boss',
          accountId: 'slot-2',
          accountLabel: '陈帆',
          accountName: '陈帆',
          jobId: 'boss-cf-sales',
          jobTitle: '销售经理',
          city: '上海'
        }
      ],
      'slot-2'
    )

    // 2. Re-syncing ONLY boss:default with empty list MUST mark ONLY boss:default offline, NEVER boss:slot-2!
    await jobPromptStore.reconcileLiveJobs('boss', [], 'default')
    const archivedAfterDefaultSync = await jobPromptStore.listArchivedJobs()
    const cjJob = archivedAfterDefaultSync.find(
      (j) =>
        j.platform === 'boss' &&
        (j.accountId ?? 'default') === 'default' &&
        j.jobTitle === '销售经理'
    )
    const cfJob = archivedAfterDefaultSync.find(
      (j) => j.platform === 'boss' && j.accountId === 'slot-2' && j.jobTitle === '销售经理'
    )
    expect(cjJob?.jobStatus).toBe('offline')
    expect(cfJob?.jobStatus).toBe('active')

    // Restore boss:default active for independent editing test
    await jobPromptStore.reconcileLiveJobs(
      'boss',
      [
        {
          platform: 'boss',
          accountId: 'default',
          accountLabel: '陈锦',
          accountName: '陈锦',
          jobId: 'boss-cj-sales',
          jobTitle: '销售经理',
          city: '合肥'
        }
      ],
      'default'
    )

    // 3. Upsert distinct JDs for same jobTitle under boss:default vs boss:slot-2 -> never overwrite each other
    const jdDefault = await jobPromptStore.upsert({
      platform: 'boss',
      accountId: 'default',
      accountLabel: '陈锦',
      accountName: '陈锦',
      jobTitle: '销售经理',
      prompt: '【陈锦账号】偏重科研仪器华东大客户销售'
    })
    const jdSlot2 = await jobPromptStore.upsert({
      platform: 'boss',
      accountId: 'slot-2',
      accountLabel: '陈帆',
      accountName: '陈帆',
      jobTitle: '销售经理',
      prompt: '【陈帆账号】偏重工业半导体渠道代理销售'
    })
    expect(jdDefault.jobKey).not.toBe(jdSlot2.jobKey)
    expect(jdSlot2.jobKey).toContain('boss@slot-2:')

    // 4. resolveForJob isolates per accountId and NEVER cross-reads sibling account's JD!
    const resolvedDefault = await jobPromptStore.resolveForJob({
      platform: 'boss',
      accountId: 'default',
      jobTitle: '销售经理'
    })
    const resolvedSlot2 = await jobPromptStore.resolveForJob({
      platform: 'boss',
      accountId: 'slot-2',
      jobTitle: '销售经理'
    })
    const resolvedSlot3 = await jobPromptStore.resolveForJob({
      platform: 'boss',
      accountId: 'slot-3',
      jobTitle: '销售经理'
    })
    expect(resolvedDefault.matched?.prompt).toContain('陈锦账号')
    expect(resolvedSlot2.matched?.prompt).toContain('陈帆账号')
    expect(resolvedSlot3.hasPrompt).toBe(false)

    // 5. Frontend aggregateUnifiedJobs splits into 2 independent editable rows & supports account filtering
    const prompts: JobPromptRecord[] = await jobPromptStore.list('boss')
    const availableJobs: AvailableJobOption[] = await jobPromptStore.listAvailableJobs({
      platform: 'boss',
      includeOffline: true
    })
    const unified = aggregateUnifiedJobs(prompts, availableJobs, [])
    const salesRows = unified.filter((u) => u.jobTitle === '销售经理')
    expect(salesRows).toHaveLength(2)
    expect(new Set(salesRows.map((r) => r.entryKey)).size).toBe(2)
    expect(salesRows.map((r) => r.accountId).sort()).toEqual(['default', 'slot-2'])

    const filterOpts = computeAccountFilterOptions(unified, 'boss')
    expect(filterOpts.map((o) => o.accountId).sort()).toEqual(['default', 'slot-2'])
    expect(filterUnifiedJobsByAccount(unified, 'slot-2')).toHaveLength(1)
    expect(filterUnifiedJobsByAccount(unified, 'slot-2')[0]?.accountLabel).toBe('陈帆')
  })
})

describe('M3 & M4: TalentPoolStore multi-workspace ledgers, bots-panel-bridge, URL memory & review labels', () => {
  it('isolates secondary account pool keys and hydrates Liepin SQLite ledgers from both primary and secondary slot workspaces', async () => {
    const dir = await makeTempDir()
    const isolated = makeIsolatedPluginPaths(dir)
    const configStore = new ConfigStore({
      hrWorkspace: dir,
      defaultLiepinSessionPath: isolated.liepinSessionPath,
      platformStateRoot: isolated.platformStateRoot,
      platformSessionPaths: isolated.platformSessionPaths
    })
    const slot2 = await configStore.addChannelAccountSlot('liepin', {
      accountId: 'slot-2',
      label: '猎聘副号'
    })
    const store = new TalentPoolStore({ configStore })

    // Keys: default stays legacy `${platform}:${uid}`, secondary uses `${platform}:${accountId}:${uid}`
    expect(toPoolEntryKey('boss', 'u-100', 'default')).toBe('boss:u-100')
    expect(toPoolEntryKey('boss', 'u-100', 'slot-2')).toBe('boss:slot-2:u-100')

    // Create real-schema SQLite ledgers with confirmed resume actions in BOTH primary and secondary slot workspaces
    const primaryLedgerDir = path.join(dir, '招聘档案', 'liepin')
    const secondaryLedgerDir = path.join(slot2.workspaceDir, '招聘档案', 'liepin')
    await fs.mkdir(primaryLedgerDir, { recursive: true })
    await fs.mkdir(secondaryLedgerDir, { recursive: true })

    const writeLedger = (dbPath: string, encodeId: string, name: string, reqId: string) => {
      const uid = `user:${encodeId}`
      const db = new DatabaseSync(dbPath)
      db.exec(`
        CREATE TABLE people(account TEXT NOT NULL, uid TEXT NOT NULL, name TEXT NOT NULL, record TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY(account, uid));
        CREATE TABLE candidate_sources(ref TEXT PRIMARY KEY, account TEXT NOT NULL, uid TEXT NOT NULL, job_id TEXT NOT NULL, source TEXT NOT NULL, record TEXT NOT NULL, updated_at TEXT NOT NULL);
        CREATE TABLE actions(request_id TEXT PRIMARY KEY, account TEXT NOT NULL, input_hash TEXT NOT NULL, input TEXT NOT NULL, budget TEXT NOT NULL, status TEXT NOT NULL, result TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      `)
      db.prepare(
        'INSERT INTO people(account, uid, name, record, updated_at) VALUES (?, ?, ?, ?, ?)'
      ).run('acc-lp', uid, name, JSON.stringify({ candidateId: encodeId, name }), '2026-12-10T04:00:00Z')
      const resumeResult = {
        ok: true,
        data: {
          candidateId: encodeId,
          resumeId: `res-${encodeId}`,
          jobId: 'job-lp-1',
          source: 'liepin-online-resume',
          detail: {
            resumeDetailVo: {
              encodeUsercId: encodeId,
              resId: `res-${encodeId}`,
              baseInfo: { name, company: '仪器科技', title: '高级工程师', dqName: '合肥' },
              workExperiences: [{ company: '仪器科技', title: '高级工程师', duty: '负责核心硬件研发' }]
            }
          }
        }
      }
      db.prepare(
        'INSERT INTO actions(request_id, account, input_hash, input, budget, status, result, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
      ).run(
        reqId,
        'acc-lp',
        `hash-${encodeId}`,
        JSON.stringify({ kind: 'resume', candidateRef: encodeId }),
        'view',
        'confirmed',
        JSON.stringify(resumeResult),
        '2026-12-10T04:00:00Z',
        '2026-12-10T04:00:00Z'
      )
      db.close()
    }

    writeLedger(
      path.join(primaryLedgerDir, 'liepin-ledger.sqlite'),
      'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      '主号候选人',
      'req-lp-1'
    )
    writeLedger(
      path.join(secondaryLedgerDir, 'liepin-ledger.sqlite'),
      'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
      '副号候选人',
      'req-lp-2'
    )

    const rounds: ReviewRoundFile[] = []
    await store.hydrateFromLiepinLedgerAndRounds(rounds)

    const all = await store.listTalentPool({ platform: 'liepin' })
    expect(all.items.some((i) => i.uid === 'user:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa')).toBe(true)
    const secItem = all.items.find((i) => i.uid === 'user:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb')
    expect(secItem).toBeDefined()
    expect(secItem?.accountId).toBe('slot-2')
    expect(secItem?.accountLabel).toBe('猎聘副号')
  })

  it('computes aggregated BotsPanel dot tone (running > paused_risk > online > offline), multi-account tooltips, URL memory keys, and review source labels', () => {
    const slotA = makeSlotFixture('boss', 'default', '陈锦', true)
    const slotB = makeSlotFixture('boss', 'slot-2', '陈帆', false)

    const onlineA = makeSessionStatus(slotA, { state: 'human_gui', protocolAllowed: true })
    const offlineB = makeSessionStatus(slotB, {
      state: 'human_gui',
      protocolAllowed: false,
      accountName: null,
      accountId: null
    })
    const riskB = makeSessionStatus(slotB, { state: 'intervention_required' })
    const runningA = makeSessionStatus(slotA, {
      state: 'ai_running',
      officialViewLocked: true
    })

    expect(resolveAggregatedPlatformDotTone([offlineB])).toBe('offline')
    expect(resolveAggregatedPlatformDotTone([onlineA, offlineB])).toBe('online')
    expect(resolveAggregatedPlatformDotTone([onlineA, riskB])).toBe('paused_risk')
    expect(resolveAggregatedPlatformDotTone([runningA, riskB])).toBe('running')

    const tooltip = formatAggregatedPlatformTooltip([runningA, riskB])
    expect(tooltip).toContain('陈锦')
    expect(tooltip).toContain('陈帆')

    // Browser URL memory keys: default keeps legacy key, secondary appends `.${accountId}`
    expect(getBrowserTabUrlStorageKey('boss')).toBe('zhiyu.recruiting.lastUrl.boss')
    expect(getBrowserTabUrlStorageKey('boss', 'default')).toBe('zhiyu.recruiting.lastUrl.boss')
    expect(getBrowserTabUrlStorageKey('boss', 'slot-2')).toBe('zhiyu.recruiting.lastUrl.boss.slot-2')

    // Review source label formatting
    expect(formatCandidatePlatformAccountLabel('boss', undefined, 'default')).toBe('BOSS')
    expect(formatCandidatePlatformAccountLabel('boss', '陈帆', 'slot-2')).toBe('BOSS · 陈帆')
    expect(formatCandidatePlatformAccountLabel('boss', undefined, 'slot-2')).toBe('BOSS · slot-2')
  })
})

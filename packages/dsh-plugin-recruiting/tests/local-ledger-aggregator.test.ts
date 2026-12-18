import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createRecruitingHostPlugin } from '../src/host/index.js'
import { ConfigStore } from '../src/host/services/config-store.js'
import { JobPromptStore } from '../src/host/services/job-prompt-store.js'
import { LocalLedgerAggregator } from '../src/host/services/local-ledger-aggregator.js'
import { TalentPoolStore } from '../src/host/services/talent-pool-store.js'
import { ZhiyuClient } from '../src/host/services/zhiyu-client.js'
import { SecretStore } from '../src/host/services/secret-store.js'
import type {
  ChannelSessionCoordinator
} from '../src/host/services/channel-coordinator.js'
import type {
  PlatformId,
  PushTransaction,
  TalentPoolIndexEntry
} from '../src/shared/types.js'

const tempDirs: string[] = []

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'item-423-ledger-'))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
})

const SAMPLE_PDF = Buffer.from(
  '%PDF-1.4\n1 0 obj << /Type /Catalog >> endobj\n% Synthetic resume PDF for Item 423 tests\n%%EOF\n',
  'utf8'
)

function buildMinimalCoordinator(hrWorkspace: string): ChannelSessionCoordinator {
  return {
    getPlatformAccountSlots: (platform: PlatformId) => [
      {
        platform,
        accountId: 'default',
        slotKey: `${platform}:default`,
        label: '默认账号',
        workspaceDir: hrWorkspace,
        isDefault: true
      }
    ],
    getStatus: () => ({
      state: 'ready',
      lockMode: 'ai_managed',
      accountName: '测试招聘账号',
      interventionCode: null,
      interventionReason: null,
      workspaceWarning: null
    })
  } as unknown as ChannelSessionCoordinator
}

function makePoolEntry(overrides: Partial<TalentPoolIndexEntry> & { uid: string; platform: PlatformId }): TalentPoolIndexEntry {
  return {
    dirName: `${overrides.platform}__${overrides.uid}`,
    candidateRef: null,
    candidateId: null,
    resumeId: null,
    name: `候选人-${overrides.uid}`,
    city: '合肥',
    education: '本科',
    experienceYears: '5年',
    currentTitle: '高级工程师',
    company: '示例科技',
    latestDecision: 'recommend',
    latestScore: 88,
    latestJobKey: 'job-hw',
    latestJobTitle: '硬件工程师',
    latestRoundId: 'round-1',
    latestSummary: '匹配度高',
    latestEvidence: [],
    latestGaps: [],
    latestDraftReason: '建议推进',
    latestAiDecision: 'recommend',
    latestHumanVerdict: 'unreviewed',
    latestCalibrationNote: null,
    humanJudgment: 'unreviewed',
    sourcingChannel: 'im',
    greeted: true,
    greetedAt: '2026-12-10T02:00:00.000Z',
    latestPushState: null,
    evaluationCount: 1,
    hasOriginalResume: true,
    originalResumeSha256: 'sha-orig',
    originalResumeCharCount: 1200,
    originalResumeArchivedAt: '2026-12-10T01:00:00.000Z',
    attachmentVerified: true,
    attachmentFilename: 'resume.pdf',
    attachmentSha256: 'sha-att',
    attachmentArchivedAt: '2026-12-10T03:00:00.000Z',
    latestPushStatus: null,
    firstSeenAt: '2026-12-10T01:00:00.000Z',
    lastEvaluatedAt: '2026-12-10T02:00:00.000Z',
    updatedAt: '2026-12-18T06:59:10.000Z',
    ...overrides
  }
}

function makeSucceededTx(overrides: Partial<PushTransaction> & { requestId: string; platform: PlatformId; candidateUids: string[] }): PushTransaction {
  return {
    roundId: 'round-1',
    sourceBatchId: `sb-${overrides.requestId}`,
    sourceRunId: `sr-${overrides.requestId}`,
    pushMode: 'manual',
    title: '测试批次',
    account: '测试账号',
    reviewerIds: ['rev-1'],
    materialIds: { [overrides.candidateUids[0]!]: 'mat-1' },
    status: 'succeeded',
    batchId: `batch-${overrides.requestId}`,
    locked: false,
    createdAt: '2026-12-12T04:00:00.000Z',
    updatedAt: '2026-12-12T04:00:01.000Z',
    reconciledAt: null,
    lastError: null,
    ...overrides
  }
}

function createMockZhiyuFetch(options: { remoteBatchCreatedAt?: string } = {}): typeof fetch {
  let seq = 0
  return (async (url: string | URL, init?: RequestInit) => {
    const urlStr = String(url)
    const body = init?.body ? (JSON.parse(String(init.body)) as { tool?: string; arguments?: Record<string, unknown> }) : {}
    if (urlStr.includes('/api/skill/call')) {
      if (body.tool === 'screening_identity') {
        return new Response(
          JSON.stringify({
            user: { id: 'u-hr', name: '测试HR', role: 'admin' },
            agentId: 'agent-hr'
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      }
      if (body.tool === 'screening_upload_material') {
        seq += 1
        return new Response(JSON.stringify({ materialId: `mat-${seq}` }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        })
      }
      if (body.tool === 'screening_upload_batch') {
        seq += 1
        return new Response(
          JSON.stringify({
            batch: { batchId: `batch-live-${seq}` }
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      }
      if (body.tool === 'screening_list_batches') {
        return new Response(
          JSON.stringify({
            batches: [
              {
                batchId: 'batch-reconciled-prev-day',
                sourceBatchId: 'sb-reconcile-1',
                sourceRunId: 'sr-reconcile-1',
                requestId: 'req-reconcile-prev-day',
                platform: 'zhilian',
                title: '昨日待对账批次',
                createdAt: options.remoteBatchCreatedAt ?? '2026-12-17T06:30:00.000Z'
              }
            ]
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      }
    }
    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' }
    })
  }) as unknown as typeof fetch
}

describe('Item #423: LocalLedgerAggregator & genuine pushedAt anti-inflation', () => {
  it('1. stamps genuine pushedAt on HTTP manual push, Bot push, Auto push, and preserves it across re-hydration', async () => {
    const dir = await makeTempDir()
    const host = createRecruitingHostPlugin({
      hrWorkspace: dir,
      platformStateRoot: path.join(dir, 'state'),
      secretStoreOptions: { mode: 'memory' },
      fetchImpl: createMockZhiyuFetch()
    })
    try {
      await host.secretStore.setZhiyuCredential({
        token: 'sk_screening_item423_test_token',
        origin: host.zhiyuClient.getOrigin(),
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        userId: 'u-hr',
        userName: '测试HR',
        agentId: 'agent-hr',
        role: 'admin'
      })

      // Seed 3 candidates with verified PDF attachments (1 HTTP manual, 1 Bot push, 1 Auto push)
      const pdfHttp = path.join(dir, 'cand-http.pdf')
      const pdfBot = path.join(dir, 'cand-bot.pdf')
      const pdfAuto = path.join(dir, 'cand-auto.pdf')
      await fs.writeFile(pdfHttp, Buffer.concat([SAMPLE_PDF, Buffer.from('%http')]))
      await fs.writeFile(pdfBot, Buffer.concat([SAMPLE_PDF, Buffer.from('%bot')]))
      await fs.writeFile(pdfAuto, Buffer.concat([SAMPLE_PDF, Buffer.from('%auto')]))

      await host.talentPoolStore.archiveVerifiedOriginalAttachment({
        platform: 'zhilian',
        uid: 'zl-http-1',
        localPath: pdfHttp,
        name: '候选人甲',
        jobTitle: '硬件工程师',
        filename: 'cand-http.pdf',
        sourcingChannel: 'im'
      })
      await host.talentPoolStore.archiveVerifiedOriginalAttachment({
        platform: 'zhilian',
        uid: 'zl-bot-1',
        localPath: pdfBot,
        name: '候选人乙',
        jobTitle: '硬件工程师',
        filename: 'cand-bot.pdf',
        sourcingChannel: 'im'
      })
      await host.talentPoolStore.archiveVerifiedOriginalAttachment({
        platform: 'boss',
        uid: 'boss-auto-1',
        localPath: pdfAuto,
        name: '候选人丙',
        jobTitle: '射频工程师',
        filename: 'cand-auto.pdf',
        sourcingChannel: 'im'
      })

      // (a) Manual HTTP push
      const httpRes = await host.zhiyuPushService.executePushForHttp({
        platform: 'zhilian',
        candidateUids: ['zl-http-1'],
        reviewerIds: ['rev-1'],
        jobTitle: '硬件工程师',
        confirmedByUser: true
      })
      expect(httpRes.transaction.status).toBe('succeeded')
      expect(httpRes.transaction.pushedAt).toBeTruthy()
      const httpPool = await host.talentPoolStore.getTalentPoolCandidate('zl-http-1', 'zhilian')
      expect(httpPool?.profile.latestPushState?.status).toBe('succeeded')
      expect(httpPool?.profile.latestPushState?.pushedAt).toBe(httpRes.transaction.pushedAt)
      expect(httpPool?.profile.latestPushState?.autoPushedAt ?? null).toBeNull()

      // (b) Bot push (`previewOrExecuteBotPush`)
      const botRes = await host.zhiyuPushService.previewOrExecuteBotPush({
        platform: 'zhilian',
        candidateUids: ['zl-bot-1'],
        reviewerIds: ['rev-1'],
        jobTitle: '硬件工程师',
        execute: true,
        confirmedByUser: true
      })
      expect(botRes.ok).toBe(true)
      expect(botRes.mode).toBe('pushed')
      const botPool = await host.talentPoolStore.getTalentPoolCandidate('zl-bot-1', 'zhilian')
      expect(botPool?.profile.latestPushState?.status).toBe('succeeded')
      expect(botPool?.profile.latestPushState?.pushedAt).toBeTruthy()
      expect(Number.isFinite(Date.parse(botPool!.profile.latestPushState!.pushedAt!))).toBe(true)

      // (c) Auto push (`executeAutoPush`)
      const autoRes = await host.zhiyuPushService.executeAutoPush({
        platform: 'boss',
        candidateUid: 'boss-auto-1',
        jobKey: 'boss-rf-1',
        jobTitle: '射频工程师',
        enabledAt: new Date(Date.now() - 60_000).toISOString(),
        reviewerIds: ['rev-1'],
        attachmentSha256: (await host.talentPoolStore.getTalentPoolCandidate('boss-auto-1', 'boss'))!
          .profile.attachment.sha256!
      })
      expect(autoRes.result.transaction.status).toBe('succeeded')
      expect(autoRes.result.transaction.pushedAt).toBeTruthy()
      const autoPool = await host.talentPoolStore.getTalentPoolCandidate('boss-auto-1', 'boss')
      expect(autoPool?.profile.latestPushState?.status).toBe('succeeded')
      expect(autoPool?.profile.latestPushState?.pushedAt).toBe(autoRes.result.transaction.pushedAt)
      expect(autoPool?.profile.latestPushState?.autoPushedAt).toBe(autoRes.result.transaction.pushedAt)

      // (d) Re-hydration must preserve original pushedAt (never overwrite with a later timestamp)
      const originalHttpPushedAt = httpPool!.profile.latestPushState!.pushedAt!
      const originalBotPushedAt = botPool!.profile.latestPushState!.pushedAt!
      await new Promise((r) => setTimeout(r, 15))
      await host.talentPoolStore.hydrateFromLiepinLedgerAndRounds()
      const httpAfter = await host.talentPoolStore.getTalentPoolCandidate('zl-http-1', 'zhilian')
      const botAfter = await host.talentPoolStore.getTalentPoolCandidate('zl-bot-1', 'zhilian')
      expect(httpAfter?.profile.latestPushState?.pushedAt).toBe(originalHttpPushedAt)
      expect(botAfter?.profile.latestPushState?.pushedAt).toBe(originalBotPushedAt)
    } finally {
      host.dispose()
    }
  })

  it('2. reports zhiyuPushedTotal === 0 for today when historical succeeded entries (with prior pushedAt OR legacy null timestamps) have updatedAt bumped today', async () => {
    const dir = await makeTempDir()
    const configStore = new ConfigStore({ hrWorkspace: dir })
    const jobPromptStore = new JobPromptStore({ configStore })

    // Persist 1 prior-day PushTransaction (2026-12-12) for legacy entry 2
    await configStore.savePushTransaction(
      makeSucceededTx({
        requestId: 'dsh-bot-push-zhilian-old-1',
        platform: 'zhilian',
        candidateUids: ['zl-legacy-with-tx'],
        createdAt: '2026-12-12T09:48:37.205Z',
        updatedAt: '2026-12-12T09:48:37.520Z'
      })
    )

    const poolEntries: TalentPoolIndexEntry[] = [
      // (a) Prior-day explicit pushedAt, updatedAt bumped today
      makePoolEntry({
        uid: 'boss-old-with-pushed-at',
        platform: 'boss',
        firstSeenAt: '2026-12-12T04:00:00.000Z',
        originalResumeArchivedAt: '2026-12-12T04:00:00.000Z',
        updatedAt: '2026-12-18T06:59:11.000Z',
        latestPushStatus: 'succeeded',
        latestPushState: {
          status: 'succeeded',
          requestId: 'req-old-1',
          batchId: 'batch-old-1',
          pushedAt: '2026-12-12T13:36:30.210Z',
          autoPushedAt: null,
          reconciledAt: null,
          pushMode: 'manual'
        }
      }),
      // (b) Legacy null timestamps WITH prior-day PushTransaction, updatedAt bumped today
      makePoolEntry({
        uid: 'zl-legacy-with-tx',
        platform: 'zhilian',
        firstSeenAt: '2026-12-11T07:00:00.000Z',
        originalResumeArchivedAt: '2026-12-11T07:00:00.000Z',
        updatedAt: '2026-12-18T06:59:12.000Z',
        latestPushStatus: 'succeeded',
        latestPushState: {
          status: 'succeeded',
          requestId: 'dsh-bot-push-zhilian-old-1',
          batchId: 'batch-dsh-bot-push-zhilian-old-1',
          autoPushedAt: null,
          reconciledAt: null,
          pushMode: 'manual'
        }
      }),
      // (c) Legacy null timestamps with NO PushTransaction at all, updatedAt bumped today
      makePoolEntry({
        uid: 'lp-legacy-no-tx',
        platform: 'liepin',
        firstSeenAt: '2026-12-09T01:00:00.000Z',
        originalResumeArchivedAt: '2026-12-09T01:00:00.000Z',
        updatedAt: '2026-12-18T06:59:13.000Z',
        latestPushStatus: 'succeeded',
        latestPushState: {
          status: 'succeeded',
          requestId: 'req-missing-tx-file',
          batchId: 'batch-missing-tx',
          pushedAt: null,
          autoPushedAt: null,
          reconciledAt: null,
          pushMode: 'manual'
        }
      })
    ]

    const fakePool = {
      listTalentPool: async () => ({ items: poolEntries })
    } as unknown as TalentPoolStore

    const aggregator = new LocalLedgerAggregator({
      configStore,
      coordinator: buildMinimalCoordinator(dir),
      talentPoolStore: fakePool,
      jobPromptStore,
      now: () => Date.parse('2026-12-18T15:30:00.000+08:00')
    })

    const summary = await aggregator.summarizeLedger({ range: 'today', includeShiftReport: true })
    expect(summary.totals.zhiyuPushedTotal).toBe(0)
    expect(summary.totals.zhiyuPushedAuto).toBe(0)
    expect(summary.totals.zhiyuPushedManual).toBe(0)
    expect(summary.totals.zhiyuPushedCumulative).toBe(3)
    expect(summary.totals.calibrationNewEntries).toBe(0)
    expect(summary.totals.resumesRead).toBe(0)
    expect(summary.shiftReportMarkdown).toContain('推知遇 **0** 人（自动 0 / 手动 0；历史累计 3 人）')
  })

  it('3. reports exact zhiyuPushedTotal === 2 for genuine today pushes even with 17 historical succeeded entries updated today', async () => {
    const dir = await makeTempDir()
    const configStore = new ConfigStore({ hrWorkspace: dir })
    const jobPromptStore = new JobPromptStore({ configStore })

    // Seed 2 genuine today Bot pushes (one with explicit pushedAt, one legacy resolved from PushTransaction)
    await configStore.savePushTransaction(
      makeSucceededTx({
        requestId: 'dsh-bot-push-zhilian-today-2',
        platform: 'zhilian',
        candidateUids: ['zl-today-2'],
        createdAt: '2026-12-18T03:55:33.661Z',
        updatedAt: '2026-12-18T03:55:34.062Z'
      })
    )

    const entries: TalentPoolIndexEntry[] = [
      makePoolEntry({
        uid: 'zl-today-1',
        platform: 'zhilian',
        firstSeenAt: '2026-12-11T07:11:38.016Z',
        originalResumeArchivedAt: '2026-12-11T07:11:38.016Z',
        updatedAt: '2026-12-18T06:59:10.000Z',
        latestPushStatus: 'succeeded',
        latestPushState: {
          status: 'succeeded',
          requestId: 'dsh-bot-push-zhilian-today-1',
          batchId: 'batch-today-1',
          pushedAt: '2026-12-18T03:55:27.165Z',
          autoPushedAt: null,
          reconciledAt: null,
          pushMode: 'manual'
        }
      }),
      makePoolEntry({
        uid: 'zl-today-2',
        platform: 'zhilian',
        firstSeenAt: '2026-12-15T08:15:45.961Z',
        originalResumeArchivedAt: '2026-12-15T08:15:45.961Z',
        updatedAt: '2026-12-18T06:59:10.000Z',
        latestPushStatus: 'succeeded',
        latestPushState: {
          status: 'succeeded',
          requestId: 'dsh-bot-push-zhilian-today-2',
          batchId: 'batch-dsh-bot-push-zhilian-today-2',
          autoPushedAt: null,
          reconciledAt: null,
          pushMode: 'manual'
        }
      })
    ]

    // Add 17 historical pushed entries (12-09..12-17) whose updatedAt was rewritten today
    for (let i = 1; i <= 17; i += 1) {
      const day = String(9 + (i % 9)).padStart(2, '0') // 2026-12-09 .. 2026-12-17
      const reqId = `hist-req-${i}`
      await configStore.savePushTransaction(
        makeSucceededTx({
          requestId: reqId,
          platform: i % 2 === 0 ? 'boss' : 'zhilian',
          candidateUids: [`hist-uid-${i}`],
          createdAt: `2026-12-${day}T05:00:00.000Z`,
          updatedAt: `2026-12-${day}T05:00:01.000Z`
        })
      )
      entries.push(
        makePoolEntry({
          uid: `hist-uid-${i}`,
          platform: i % 2 === 0 ? 'boss' : 'zhilian',
          firstSeenAt: `2026-12-${day}T02:00:00.000Z`,
          originalResumeArchivedAt: `2026-12-${day}T02:00:00.000Z`,
          updatedAt: '2026-12-18T06:59:12.000Z',
          latestPushStatus: 'succeeded',
          latestPushState: {
            status: 'succeeded',
            requestId: reqId,
            batchId: `batch-${reqId}`,
            autoPushedAt: null,
            reconciledAt: null,
            pushMode: 'manual'
          }
        })
      )
    }

    const fakePool = {
      listTalentPool: async () => ({ items: entries })
    } as unknown as TalentPoolStore

    const aggregator = new LocalLedgerAggregator({
      configStore,
      coordinator: buildMinimalCoordinator(dir),
      talentPoolStore: fakePool,
      jobPromptStore,
      now: () => Date.parse('2026-12-18T15:30:00.000+08:00')
    })

    const summary = await aggregator.summarizeLedger({ range: 'today', includeShiftReport: true })
    expect(summary.totals.zhiyuPushedTotal).toBe(2)
    expect(summary.totals.zhiyuPushedManual).toBe(2)
    expect(summary.totals.zhiyuPushedAuto).toBe(0)
    expect(summary.totals.zhiyuPushedCumulative).toBe(19)
    expect(summary.shiftReportMarkdown).toContain('推知遇 **2** 人（自动 0 / 手动 2；历史累计 19 人）')
  })

  it('4. prevents updatedAt churn on unchanged historical entries during re-sync, backfills pushedAt from push-transactions without bumping updatedAt, and never fabricates now', async () => {
    const dir = await makeTempDir()
    const configStore = new ConfigStore({ hrWorkspace: dir })
    const store = new TalentPoolStore({ configStore })

    const historicalTs = '2026-12-12T08:00:00.000Z'
    const txPushedTs = '2026-12-12T10:06:33.047Z'

    // Write a historical round with 2 succeeded candidates (1 has a PushTransaction, 1 has none) + 1 normal candidate
    await configStore.writeRound({
      schemaVersion: 1,
      platform: 'zhilian',
      roundId: 'zhilian-hist-20261212',
      jobContext: { key: 'job-hw', title: '硬件工程师' },
      updatedAt: historicalTs,
      candidates: [
        {
          uid: 'zl-hist-with-tx',
          name: '历史人选一',
          decision: 'recommend',
          score: 90,
          summary: '优秀',
          evidence: [],
          gaps: [],
          draftReason: '推荐',
          sourcingChannel: 'im',
          attachment: { kind: 'none', verified: false, localPath: null, sha256: null, filename: null },
          pushState: {
            status: 'succeeded',
            requestId: 'dsh-bot-push-zhilian-hist-tx',
            batchId: 'batch-hist-tx',
            autoPushedAt: null,
            reconciledAt: null,
            pushMode: 'manual'
          }
        },
        {
          uid: 'zl-hist-no-tx',
          name: '历史人选二',
          decision: 'recommend',
          score: 86,
          summary: '不错',
          evidence: [],
          gaps: [],
          draftReason: '推荐',
          sourcingChannel: 'im',
          attachment: { kind: 'none', verified: false, localPath: null, sha256: null, filename: null },
          pushState: {
            status: 'succeeded',
            requestId: 'missing-tx-req',
            batchId: 'batch-missing-tx',
            autoPushedAt: null,
            reconciledAt: null,
            pushMode: 'manual'
          }
        },
        {
          uid: 'zl-hist-normal',
          name: '历史人选三',
          decision: 'review',
          score: 75,
          summary: '待定',
          evidence: [],
          gaps: [],
          draftReason: '观察',
          sourcingChannel: 'im',
          attachment: { kind: 'none', verified: false, localPath: null, sha256: null, filename: null },
          pushState: { status: 'not_pushed', requestId: null, batchId: null }
        }
      ]
    })

    await configStore.savePushTransaction(
      makeSucceededTx({
        requestId: 'dsh-bot-push-zhilian-hist-tx',
        platform: 'zhilian',
        candidateUids: ['zl-hist-with-tx'],
        createdAt: '2026-12-12T10:06:32.795Z',
        updatedAt: txPushedTs
      })
    )

    // Hydrate #1: builds profiles with historical timestamps & backfills pushedAt ONLY where transaction exists
    await store.hydrateFromLiepinLedgerAndRounds()
    const d1WithTx = await store.getTalentPoolCandidate('zl-hist-with-tx', 'zhilian')
    const d1NoTx = await store.getTalentPoolCandidate('zl-hist-no-tx', 'zhilian')
    const d1Normal = await store.getTalentPoolCandidate('zl-hist-normal', 'zhilian')

    expect(d1WithTx?.profile.updatedAt).toBe(historicalTs)
    expect(d1WithTx?.profile.latestPushState?.pushedAt).toBe(txPushedTs)
    expect(d1NoTx?.profile.updatedAt).toBe(historicalTs)
    expect(d1NoTx?.profile.latestPushState?.pushedAt ?? null).toBeNull()
    expect(d1Normal?.profile.updatedAt).toBe(historicalTs)

    // Hydrate #2 (and direct unchanged recordRoundEvaluations): MUST NOT bump updatedAt or strip pushedAt!
    await new Promise((r) => setTimeout(r, 20))
    await store.hydrateFromLiepinLedgerAndRounds()
    const existingRound = await configStore.readRound('zhilian-hist-20261212')
    await store.recordRoundEvaluations(existingRound)

    const d2WithTx = await store.getTalentPoolCandidate('zl-hist-with-tx', 'zhilian')
    const d2NoTx = await store.getTalentPoolCandidate('zl-hist-no-tx', 'zhilian')
    const d2Normal = await store.getTalentPoolCandidate('zl-hist-normal', 'zhilian')

    expect(d2WithTx?.profile.updatedAt).toBe(historicalTs)
    expect(d2WithTx?.profile.latestPushState?.pushedAt).toBe(txPushedTs)
    expect(d2NoTx?.profile.updatedAt).toBe(historicalTs)
    expect(d2NoTx?.profile.latestPushState?.pushedAt ?? null).toBeNull()
    expect(d2Normal?.profile.updatedAt).toBe(historicalTs)

    // Also verify unchanged archiveOriginalResumeFromPayload preserves originalResumeArchivedAt & updatedAt
    const resumePayload = {
      data: {
        uid: 'zl-hist-normal',
        name: '历史人选三',
        text: '测试在线简历正文 5年硬件研发经验 熟悉PCB设计与嵌入式调试'
      }
    }
    await store.archiveOriginalResumeFromPayload(resumePayload, {
      platform: 'zhilian',
      uid: 'zl-hist-normal',
      archivedAt: '2026-12-12T07:30:00.000Z'
    })
    const beforeReArchive = await store.getTalentPoolCandidate('zl-hist-normal', 'zhilian')
    expect(beforeReArchive?.profile.originalResumeArchivedAt).toBe('2026-12-12T07:30:00.000Z')
    const updatedAtBefore = beforeReArchive!.profile.updatedAt

    await new Promise((r) => setTimeout(r, 20))
    await store.archiveOriginalResumeFromPayload(resumePayload, {
      platform: 'zhilian',
      uid: 'zl-hist-normal'
    })
    const afterReArchive = await store.getTalentPoolCandidate('zl-hist-normal', 'zhilian')
    expect(afterReArchive?.profile.originalResumeArchivedAt).toBe('2026-12-12T07:30:00.000Z')
    expect(afterReArchive?.profile.updatedAt).toBe(updatedAtBefore)
  })

  it('5. counts calibrationNewEntries & poolResumesInRange strictly by firstSeenAt / originalResumeArchivedAt (NEVER updatedAt)', async () => {
    const dir = await makeTempDir()
    const configStore = new ConfigStore({ hrWorkspace: dir })
    const jobPromptStore = new JobPromptStore({ configStore })

    const entries: TalentPoolIndexEntry[] = [
      // Historical visible entry whose updatedAt was bumped today -> MUST NOT count as new entry or resume read today
      makePoolEntry({
        uid: 'old-visible-bumped',
        platform: 'boss',
        firstSeenAt: '2026-12-14T03:00:00.000Z',
        originalResumeArchivedAt: '2026-12-14T03:00:00.000Z',
        greetedAt: '2026-12-14T03:10:00.000Z',
        attachmentArchivedAt: '2026-12-14T04:00:00.000Z',
        updatedAt: '2026-12-18T06:59:14.000Z'
      }),
      // Brand new visible entry firstSeen today + resume archived today -> counts for BOTH
      makePoolEntry({
        uid: 'new-today-visible',
        platform: 'boss',
        firstSeenAt: '2026-12-18T02:15:00.000Z',
        originalResumeArchivedAt: '2026-12-18T02:15:00.000Z',
        greetedAt: '2026-12-18T02:20:00.000Z',
        attachmentVerified: false,
        attachmentSha256: null,
        attachmentArchivedAt: null,
        updatedAt: '2026-12-18T02:20:00.000Z'
      }),
      // Background non-visible entry with resume archived today -> counts in resumesRead ONLY (not calibrationNewEntries)
      makePoolEntry({
        uid: 'new-today-background',
        platform: 'boss',
        sourcingChannel: 'recommend',
        greeted: false,
        greetedAt: null,
        attachmentVerified: false,
        attachmentSha256: null,
        attachmentArchivedAt: null,
        latestHumanVerdict: 'unreviewed',
        latestPushStatus: null,
        latestPushState: null,
        firstSeenAt: '2026-12-18T02:30:00.000Z',
        originalResumeArchivedAt: '2026-12-18T02:30:00.000Z',
        updatedAt: '2026-12-18T02:30:00.000Z'
      }),
      // Legacy visible entry missing firstSeenAt with greetedAt today -> falls back to greetedAt
      makePoolEntry({
        uid: 'legacy-no-firstseen-today',
        platform: 'zhilian',
        firstSeenAt: '',
        originalResumeArchivedAt: null,
        greetedAt: '2026-12-18T04:00:00.000Z',
        attachmentVerified: false,
        attachmentSha256: null,
        attachmentArchivedAt: null,
        updatedAt: '2026-12-18T04:00:00.000Z'
      }),
      // Legacy visible entry missing firstSeenAt with old greetedAt and updatedAt today -> MUST NOT count
      makePoolEntry({
        uid: 'legacy-no-firstseen-old',
        platform: 'zhilian',
        firstSeenAt: '',
        originalResumeArchivedAt: null,
        greetedAt: '2026-12-10T04:00:00.000Z',
        attachmentVerified: false,
        attachmentSha256: null,
        attachmentArchivedAt: null,
        updatedAt: '2026-12-18T06:59:14.000Z'
      })
    ]

    const fakePool = {
      listTalentPool: async () => ({ items: entries })
    } as unknown as TalentPoolStore

    const aggregator = new LocalLedgerAggregator({
      configStore,
      coordinator: buildMinimalCoordinator(dir),
      talentPoolStore: fakePool,
      jobPromptStore,
      now: () => Date.parse('2026-12-18T15:30:00.000+08:00')
    })

    const summary = await aggregator.summarizeLedger({ range: 'today' })
    expect(summary.totals.calibrationNewEntries).toBe(2)
    expect(summary.totals.resumesRead).toBe(2)
  })

  it('6. reconcilePushTransaction stamps genuine prior-day pushedAt from matched remote batch / tx.createdAt instead of today', async () => {
    const dir = await makeTempDir()
    const configStore = new ConfigStore({ hrWorkspace: dir })
    const secretStore = new SecretStore({ mode: 'memory' })
    await secretStore.setZhiyuCredential({
      token: 'sk_screening_reconcile_test_token',
      origin: 'https://zhiyu.example.test',
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      userId: 'u-hr',
      userName: '测试HR',
      agentId: 'agent-hr',
      role: 'admin'
    })

    const prevDayCreatedAt = '2026-12-17T06:30:00.000Z'
    await configStore.writeRound({
      schemaVersion: 1,
      platform: 'zhilian',
      roundId: 'round-reconcile-1',
      jobContext: { key: 'job-hw', title: '硬件工程师' },
      updatedAt: prevDayCreatedAt,
      candidates: [
        {
          uid: 'zl-rec-1',
          name: '对账候选人',
          decision: 'recommend',
          score: 89,
          summary: '匹配',
          evidence: [],
          gaps: [],
          draftReason: '推荐',
          sourcingChannel: 'im',
          attachment: { kind: 'none', verified: false, localPath: null, sha256: null, filename: null },
          pushState: {
            status: 'unknown',
            requestId: 'req-reconcile-prev-day',
            batchId: null,
            pushMode: 'manual'
          }
        }
      ]
    })

    await configStore.savePushTransaction({
      requestId: 'req-reconcile-prev-day',
      platform: 'zhilian',
      roundId: 'round-reconcile-1',
      sourceBatchId: 'sb-reconcile-1',
      sourceRunId: 'sr-reconcile-1',
      pushMode: 'manual',
      title: '昨日待对账批次',
      account: '测试账号',
      candidateUids: ['zl-rec-1'],
      reviewerIds: ['rev-1'],
      materialIds: { 'zl-rec-1': 'mat-1' },
      status: 'unknown',
      batchId: null,
      locked: true,
      createdAt: prevDayCreatedAt,
      updatedAt: prevDayCreatedAt,
      reconciledAt: null,
      lastError: 'timeout'
    })

    const client = new ZhiyuClient({
      configStore,
      secretStore,
      origin: 'https://zhiyu.example.test',
      fetchImpl: createMockZhiyuFetch({ remoteBatchCreatedAt: prevDayCreatedAt })
    })
    const res = await client.reconcilePushTransaction('req-reconcile-prev-day')
    expect(res.matched).toBe(true)
    expect(res.transaction.pushedAt).toBe(prevDayCreatedAt)
    expect(res.transaction.reconciledAt).toBeTruthy()

    const roundAfter = await configStore.readRound('round-reconcile-1')
    const candAfter = roundAfter.candidates[0]!
    expect(candAfter.pushState.status).toBe('succeeded')
    expect(candAfter.pushState.pushedAt).toBe(prevDayCreatedAt)

    const talentPoolStore = new TalentPoolStore({ configStore })
    await talentPoolStore.recordRoundEvaluations(roundAfter)
    const jobPromptStore = new JobPromptStore({ configStore })
    const aggregator = new LocalLedgerAggregator({
      configStore,
      coordinator: buildMinimalCoordinator(dir),
      talentPoolStore,
      jobPromptStore,
      now: () => Date.parse('2026-12-18T15:30:00.000+08:00')
    })

    const todaySummary = await aggregator.summarizeLedger({ range: 'today' })
    const yesterdaySummary = await aggregator.summarizeLedger({ range: 'yesterday' })
    expect(todaySummary.totals.zhiyuPushedTotal).toBe(0)
    expect(todaySummary.totals.zhiyuPushedCumulative).toBe(1)
    expect(yesterdaySummary.totals.zhiyuPushedTotal).toBe(1)
  })
})

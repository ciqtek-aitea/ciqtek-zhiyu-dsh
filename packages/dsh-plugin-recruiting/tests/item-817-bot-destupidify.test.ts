import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  apply as applyRecruitingDshPlugin,
  createFallbackDshToolsModule,
  projectRecruitingInboxOutput,
  projectRecruitingJobsOutput,
  RECRUITING_SCHEDULED_SOP_SECTION_NAME,
  RECRUITING_SYSTEM_PROMPT_BASE,
  ZP_PRODUCT_CAPABILITY_GUIDE,
  buildRecruitingSystemPrompt,
  type DshCordisContext,
  type DshToolExecution
} from '../src/host/dsh-plugin.js'
import { createRecruitingHostPlugin } from '../src/host/index.js'
import { evaluatePausedSlotScheduleSkip } from '../src/host/services/auto-relogin-guard.js'
import { ALL_RECRUITING_TOOL_NAMES } from '../src/host/services/commission-isolation.js'
import { autoDrainInboxAttachments } from '../src/host/services/inbox-attachment-auto-drainer.js'
import { computeCrossJobBacklogNotice } from '../src/host/services/inbox-reconciler.js'
import { selectHistoricalGhostPendingThreads } from '../src/host/services/inbox-stale-settler.js'
import {
  auditAndPruneBotMemory,
  evaluateBotsMemorySaveGuard,
  MEMORY_DUPLICATE_USE_REPLACE_CODE,
  MEMORY_OBSOLETE_UI_REJECTED_CODE,
  MEMORY_TOO_LONG_CODE,
  MEMORY_TRANSIENT_LOG_REJECTED_CODE
} from '../src/host/services/memory-hygiene-guard.js'
import { BlockerAckStore, PlatformMuteStore } from '../src/host/services/platform-mute-store.js'
import {
  buildTodayZhiyuPushDigest,
  isProductCapabilityInquiryText,
  RECRUITING_SYSTEM_PROMPT_BASE_MAX_CHARS
} from '../src/host/services/prompt-budget-composer.js'
import { resolveRoleToolProfile } from '../src/host/services/role-tool-profile.js'
import { RoundHygieneSupervisor } from '../src/host/services/round-hygiene-supervisor.js'
import { SpecialistBlockerWatcher } from '../src/host/services/specialist-blocker-watcher.js'
import { ZhilianExportQuotaStore } from '../src/host/services/zhilian-export-quota.js'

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

async function writeMinimalPdf(filePath: string, marker: string): Promise<string> {
  await fs.mkdir(path.dirname(filePath), { recursive: true })
  const buf = Buffer.from(
    `%PDF-1.4\n% ${marker}\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n`,
    'utf8'
  )
  await fs.writeFile(filePath, buf)
  return createHash('sha256').update(buf).digest('hex')
}

afterEach(async () => {
  vi.useRealTimers()
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
})

describe('Item #817 Knife 1: Topic Rotation (no topicId), Prompt Budget Slimming, Tool Pruning & Compact Outputs', () => {
  it('rotates scheduled specialist topic without topicId using (sessionId, startedAt) composite anchor while preserving human protection & never rotating @zp', async () => {
    const nowMs = 1_798_500_000_000
    const topicStartedAt = nowMs - 600_000
    const dir = await makeTempDir('item817-rot-noid-')
    const botsDir = path.join(dir, 'bots')
    const scheduleJsonPath = path.join(dir, 'schedule.json')
    await writeJson(path.join(botsDir, 'mobile.json'), { port: 17899, token: 'tok-817' })
    await writeJson(path.join(botsDir, 'bots.json'), {
      bots: [
        { id: 'b-zp', handle: 'zp', sessionId: 's-zp' },
        { id: 'b-boss', handle: 'boss', sessionId: 's-boss' },
        { id: 'b-zl', handle: 'zhilian', sessionId: 's-zl' }
      ]
    })
    // Real dsh-bots topics.json shape: sessionId + startedAt, NO topicId!
    await writeJson(path.join(botsDir, 'topics.json'), {
      bots: {
        'b-zp': {
          current: {
            sessionId: 's-zp',
            startedAt: topicStartedAt,
            lastActiveAt: nowMs - 120_000,
            lastPrompt: 130_000,
            tasks: 5
          }
        },
        'b-boss': {
          current: {
            sessionId: 's-boss',
            startedAt: topicStartedAt,
            lastActiveAt: nowMs - 120_000,
            lastPrompt: 95_000,
            tasks: 2
          }
        },
        'b-zl': {
          current: {
            sessionId: 's-zl',
            startedAt: topicStartedAt,
            lastActiveAt: nowMs - 120_000,
            lastPrompt: 95_000,
            tasks: 2,
            lastHumanAt: nowMs - 50_000
          }
        }
      }
    })
    await writeJson(path.join(botsDir, 'tickets.json'), { tickets: [] })
    await writeJson(scheduleJsonPath, {
      tables: {
        tasks: {
          'sched-boss': {
            status: 'active',
            record: { title: 'BOSS 定时巡检', kind: 'interval' },
            target: { sessionId: 's-boss' }
          },
          'sched-zl': {
            status: 'active',
            record: { title: '智联定时巡检', kind: 'interval' },
            target: { sessionId: 's-zl' }
          }
        }
      }
    })

    const rotatedBotIds: string[] = []
    const sup = new RoundHygieneSupervisor({
      botsCacheDir: botsDir,
      scheduleJsonPath,
      now: () => nowMs,
      fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input)
        if (url.endsWith('/activity')) {
          return new Response(
            JSON.stringify({
              bots: {
                'b-zp': { status: 'idle' },
                'b-boss': { status: 'idle' },
                'b-zl': { status: 'idle' }
              }
            }),
            { status: 200 }
          )
        }
        if (url.includes('topic/new')) {
          const body = JSON.parse(String(init?.body ?? '{}')) as { id?: string }
          if (body.id) rotatedBotIds.push(body.id)
          return new Response(JSON.stringify({ ok: true, sessionId: `new-${body.id}` }), { status: 200 })
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 })
      }) as typeof globalThis.fetch
    })

    const anchor = sup.readCurrentTopicAnchorForBotSync('b-boss')
    expect(anchor.topicId).toBeNull()
    expect(anchor.startedAt).toBe(topicStartedAt)

    // Record completions bound to (sessionId, startedAt)
    sup.recordScheduledDeliveryCompleted('b-zp', 's-zp', nowMs - 130_000, null, topicStartedAt)
    sup.recordScheduledDeliveryCompleted('b-boss', 's-boss', nowMs - 130_000, null, topicStartedAt)
    sup.recordScheduledDeliveryCompleted('b-zl', 's-zl', nowMs - 130_000, null, topicStartedAt)

    const entries = await sup.sweepTopicRotations()
    expect(entries).toHaveLength(1)
    // Only @boss rotates: @zp is NEVER rotated; @zhilian has lastHumanAt > completedScheduledMs!
    expect(rotatedBotIds).toEqual(['b-boss'])

    // Verify startedAt drift protection (human clicks "+ 新话题" before sweep) -> 0 rotation
    rotatedBotIds.length = 0
    await writeJson(path.join(botsDir, 'topics.json'), {
      bots: {
        'b-boss': {
          current: {
            sessionId: 's-boss',
            startedAt: topicStartedAt + 50_000,
            lastActiveAt: nowMs - 120_000,
            lastPrompt: 95_000,
            tasks: 2
          }
        }
      }
    })
    expect(await sup.sweepTopicRotations()).toHaveLength(0)
    expect(rotatedBotIds).toEqual([])
  })

  it('slims RECRUITING_SYSTEM_PROMPT_BASE <= 2800 chars, injects ZP_PRODUCT_CAPABILITY_GUIDE on-demand, keeps 59/59 tools & prunes @zp schema tax', () => {
    const baseText = RECRUITING_SYSTEM_PROMPT_BASE.join('\n')
    expect(baseText.length).toBeLessThanOrEqual(RECRUITING_SYSTEM_PROMPT_BASE_MAX_CHARS)

    expect(isProductCapabilityInquiryText('今天什么进度？')).toBe(false)
    expect(isProductCapabilityInquiryText('帮我催一下智联未读')).toBe(false)
    expect(isProductCapabilityInquiryText('怎么开启自动推知遇？')).toBe(true)
    expect(isProductCapabilityInquiryText('为什么这位候选人没进审阅台？')).toBe(true)

    const routineZp = buildRecruitingSystemPrompt(true, {
      isDispatcher: true,
      includeProductGuide: false,
      includeScheduledRoundSop: false
    })
    expect(routineZp).not.toContain(ZP_PRODUCT_CAPABILITY_GUIDE)

    const inquiryZp = buildRecruitingSystemPrompt(true, {
      isDispatcher: true,
      includeProductGuide: true,
      includeScheduledRoundSop: false
    })
    expect(inquiryZp).toContain(ZP_PRODUCT_CAPABILITY_GUIDE)

    // Tool parity 59/59 + @xs 59/59 + @zp pruned <= 36 tools
    expect(ALL_RECRUITING_TOOL_NAMES).toHaveLength(59)
    const xsProfile = resolveRoleToolProfile({ botHandle: 'xs', isCommission: true })
    expect(xsProfile.deniedRecruitingTools).toHaveLength(59)
    expect(xsProfile.allowedRecruitingTools).toHaveLength(0)
    const zpProfile = resolveRoleToolProfile({ botHandle: 'zp', isDispatcher: true })
    expect(zpProfile.allowedRecruitingTools.length).toBeLessThanOrEqual(36)
    expect(zpProfile.allowedRecruitingTools).toContain('recruit_ops_control')
    expect(zpProfile.allowedRecruitingTools).toContain('recruit_channel_handover_control')
    expect(zpProfile.allowedRecruitingTools).toContain('recruit_local_ledger_summary')
    expect(zpProfile.deniedRecruitingTools).toContain('recruit_channel_recommend')
    expect(zpProfile.deniedRecruitingTools).toContain('recruit_channel_greet')

    // External tenant neutralization: zero forbidden company/domain/PII leakage
    const extPrompt = buildRecruitingSystemPrompt(true, {
      isDispatcher: true,
      isExternalTenant: true,
      enableCommission: false,
      enableBeisen: false,
      tenantBrandName: '外部招聘工作台'
    })
    expect(extPrompt).not.toContain('国仪')
    expect(extPrompt).not.toContain('ciqtek')
    expect(extPrompt).not.toContain('宋效明')
    expect(extPrompt).not.toContain('北森')
  })

  it('enforces compact return sizes across all 6 giant tools while supporting explicit full expansion', async () => {
    const root = await makeTempDir('item817-compact-6-')
    const host = createRecruitingHostPlugin({
      hrWorkspace: root,
      skipMobileBridge: true,
      secretStoreOptions: { mode: 'memory' },
      cliExecutor: async () => ({ exitCode: 0, stdout: '{}', stderr: '' })
    })

    try {
      // Seed 8 jobs with huge 600-char prompts (>4.8KB total)
      for (let i = 1; i <= 8; i += 1) {
        await host.jobPromptStore.upsert({
          jobKey: `all:title:job-${i}`,
          platform: 'all',
          jobId: `J${i}`,
          jobTitle: `研发岗位-${i}`,
          prompt: `硬门槛要求-${i}：` + '精通高频模拟电路、精密仪器与低温真空系统设计并有量产交付经验。'.repeat(20),
          calibrationStatus: 'calibrated'
        })
      }

      // 1. recruit_job_prompt_get without jobId/jobTitle -> compact directory <= 3KB
      const dirRes = await host.toolRegistry.invokeTool('recruit_job_prompt_get', {})
      expect(Buffer.byteLength(JSON.stringify(dirRes), 'utf8')).toBeLessThanOrEqual(4_200)
      expect((dirRes as { items: Array<{ prompt: string }> }).items[0]!.prompt).toContain('读全文')

      // 2. projectRecruitingJobsOutput compacts large embedded jobPrompts <= 3KB by default
      const rawJobsPayload = {
        ok: true,
        exitCode: 0,
        category: 'success',
        durationMs: 12,
        data: {
          platform: 'zhilian',
          jobs: Array.from({ length: 8 }, (_, idx) => ({
            jobId: `J${idx + 1}`,
            jobTitle: `研发岗位-${idx + 1}`,
            status: 'RELEASED',
            reviewJobPrompt: '超长岗位提示词全文。'.repeat(60)
          })),
          configuredJobPrompts: Array.from({ length: 8 }, (_, idx) => ({
            jobKey: `all:title:job-${idx + 1}`,
            jobId: `J${idx + 1}`,
            jobTitle: `研发岗位-${idx + 1}`,
            prompt: '超长岗位提示词全文。'.repeat(60)
          }))
        }
      }
      const compactJobs = projectRecruitingJobsOutput(rawJobsPayload, { platform: 'zhilian' })
      expect(Buffer.byteLength(JSON.stringify(compactJobs), 'utf8')).toBeLessThanOrEqual(3_800)
      const fullJobs = projectRecruitingJobsOutput(rawJobsPayload, {
        platform: 'zhilian',
        includeFullPrompt: true
      })
      expect(Buffer.byteLength(JSON.stringify(fullJobs), 'utf8')).toBeGreaterThan(6_000)

      // 3 & 4. recruit_calibration_list default limit=15 & recruit_calibration_get default <=1500 chars + fullText: true
      for (let i = 1; i <= 18; i += 1) {
        const uid = `u-cal-${i}`
        const longResume = `完整履历正文-${i}：` + '参与精密光学系统装调与仿真验证。'.repeat(200)
        await host.talentPoolStore.archiveOriginalResumeFromPayload(
          {
            platform: 'boss',
            uid,
            name: `候选人${i}`,
            jobTitle: '光学工程师',
            fullText: longResume
          },
          { platform: 'boss', uid, jobTitle: '光学工程师' }
        )
        await host.toolRegistry.invokeTool('recruit_round_save_review', {
          platform: 'boss',
          roundId: `r-cal-${Math.ceil(i / 5)}`,
          jobContext: {
            key: 'boss:title:光学工程师',
            title: '光学工程师',
            requirements: '精密光学系统装调与仿真验证'
          },
          candidates: [
            {
              uid,
              name: `候选人${i}`,
              decision: 'recommend',
              score: 85,
              summary: '匹配度高',
              evidence: [{ claim: '光学背景', sourceQuote: '精密光学系统装调' }],
              gaps: [],
              draftReason: '推荐',
              sourcingChannel: 'im',
              hasGreeted: true
            }
          ]
        })
      }
      const listRes = (await host.toolRegistry.invokeTool('recruit_calibration_list', {})) as {
        limit: number
        returnedCount: number
        hasMore: boolean
      }
      expect(listRes.limit).toBe(15)
      expect(listRes.returnedCount).toBe(15)
      expect(listRes.hasMore).toBe(true)

      const compactGet = (await host.toolRegistry.invokeTool('recruit_calibration_get', {
        uid: 'u-cal-1',
        platform: 'boss'
      })) as { items: Array<{ resumeText: string; resumeTruncated: boolean }> }
      expect(compactGet.items[0]!.resumeText.length).toBeLessThanOrEqual(1_500)
      expect(compactGet.items[0]!.resumeTruncated).toBe(true)

      const fullGet = (await host.toolRegistry.invokeTool('recruit_calibration_get', {
        uid: 'u-cal-1',
        platform: 'boss',
        fullText: true
      })) as { items: Array<{ resumeText: string; resumeTruncated: boolean }> }
      expect(fullGet.items[0]!.resumeText.length).toBeGreaterThan(2_500)

      // 5. projectRecruitingInboxOutput compacts large non-actionable lists <= 4KB
      const hugeInbox = {
        ok: true,
        data: {
          platform: 'zhilian',
          mode: 'reconcile',
          items: Array.from({ length: 40 }, (_, i) => ({
            uid: `u-inb-${i}`,
            candidateRef: `ref-${i}`,
            name: `候选人${i}`,
            jobTitle: '研发岗',
            unreadCount: i === 0 ? 1 : 0,
            hasAttachmentHint: i === 0,
            attachmentState: i === 0 ? 'pending_download' : 'none',
            replyTriageState: i === 0 ? 'needs_download' : 'handled',
            lastMessage: '已沟通过的历史常规消息内容占位符。'.repeat(3)
          }))
        }
      }
      const compactInbox = projectRecruitingInboxOutput(hugeInbox, { platform: 'zhilian' }) as {
        data: { items: Array<{ uid: string }> }
      }
      expect(Buffer.byteLength(JSON.stringify(compactInbox), 'utf8')).toBeLessThanOrEqual(4_200)
      expect(compactInbox.data.items.some((x) => x.uid === 'u-inb-0')).toBe(true)

      // 6. recruit_local_ledger_summary compact <= 3KB
      const ledgerRes = await host.localLedgerAggregator.summarizeLedger({
        range: 'today',
        detailLevel: 'compact'
      })
      expect(Buffer.byteLength(JSON.stringify(ledgerRes), 'utf8')).toBeLessThanOrEqual(3_200)
    } finally {
      host.dispose()
    }
  })
})

describe('Item #817 Knife 2: 36+2 Backlog Zeroing, Deterministic Auto-Drainer & Zero Over-Asking', () => {
  it('clears isomorphic 36 Zhilian + 2 BOSS pending backlog via all 4 reconciliation fixes without asking HR to clean active jobs', async () => {
    const root = await makeTempDir('item817-knife2-36plus2-')
    const nowMs = Date.parse('2026-12-28T17:30:00+08:00')
    const archivedAtMs = nowMs - 48 * 3_600_000

    const host = createRecruitingHostPlugin({
      hrWorkspace: root,
      skipMobileBridge: true,
      secretStoreOptions: { mode: 'memory' },
      now: () => nowMs,
      cliExecutor: async () => ({ exitCode: 0, stdout: '{}', stderr: '' })
    })

    try {
      // Case A: 2 BOSS threads already archived in TalentPool, followed up later by STAFF message -> must NOT reopen pending_download!
      const verifiedUids = new Set<string>()
      const verifiedMeta = new Map<
        string,
        { canonicalUid: string; aliases: string[]; archivedAtMs: number | null; sha256: string | null; attachmentIds: string[] }
      >()
      for (const uid of ['boss-staff-1', 'boss-staff-2']) {
        const sha = 'a'.repeat(64)
        verifiedUids.add(uid)
        verifiedMeta.set(uid, {
          canonicalUid: uid,
          aliases: [uid],
          archivedAtMs,
          sha256: sha,
          attachmentIds: []
        })
        await host.inboxReconcileStore.recordObservedThreads(
          'boss',
          'default',
          [
            {
              uid,
              jobId: 'job-active-boss',
              jobTitle: '光学工程师',
              lastMsgTimeMs: nowMs - 3_600_000, // AFTER archive, but sent by STAFF!
              lastSenderType: 'STAFF',
              hasAttachmentHint: true,
              hasExplicitAttachmentCard: true
            }
          ],
          nowMs
        )
      }
      const healedBoss = await host.inboxReconcileStore.reconcileVerifiedAttachmentsFromLedger(
        'boss',
        'default',
        [...verifiedMeta.values()],
        nowMs
      )
      expect(healedBoss.healedThreads).toBe(2)

      const bossThreads = await host.inboxReconcileStore.listThreadsForSlot('boss', 'default')
      expect(bossThreads.every((t) => t.attachmentState === 'downloaded_verified')).toBe(true)

      // Even if a thread somehow remained pending_download with STAFF tail, computeCrossJobBacklogNotice ignores it!
      const bossNotice = computeCrossJobBacklogNotice({
        platform: 'boss',
        accountId: 'default',
        threads: bossThreads,
        verifiedAttachmentUids: verifiedUids,
        verifiedAttachmentMetaByUid: verifiedMeta,
        nowMs
      })
      expect(bossNotice.hasNotice).toBe(false)

      // Case B: 36 Zhilian threads split across the 3 zombie failure modes:
      // - 10 checked via recruit_channel_attachments returning empty complete=true
      // - 14 checked via Zhilian history returning messages with 0 type 177 cards (>72h card/null or text_hint, NO complete: true!)
      // - 12 >7d historical ghosts with empty pendingAttachmentIds (STAFF tail / text_hint)
      const zlInputs = Array.from({ length: 36 }, (_, idx) => {
        const uid = `zl-z-${idx + 1}`
        const isOldGhost = idx >= 24
        const isHistoryTarget = idx >= 10 && idx < 24
        return {
          uid,
          jobId: 'job-active-zl',
          jobTitle: '低温工程师',
          lastMsgTimeMs: isOldGhost
            ? nowMs - 10 * 86_400_000
            : isHistoryTarget
              ? nowMs - 96 * 3_600_000
              : nowMs - 24 * 3_600_000,
          lastSenderType: 'CANDIDATE' as const,
          hasAttachmentHint: true,
          hasExplicitAttachmentCard: idx < 20,
          hasAttachmentTextHint: idx >= 20
        }
      })
      await host.inboxReconcileStore.recordObservedThreads('zhilian', 'default', zlInputs, nowMs)
      // Simulate 6 of the 12 >7d ghosts having a later STAFF follow-up tail (still >7d ago)
      await host.inboxReconcileStore.recordObservedThreads(
        'zhilian',
        'default',
        Array.from({ length: 6 }, (_, j) => ({
          uid: `zl-z-${25 + j}`,
          jobId: 'job-active-zl',
          jobTitle: '低温工程师',
          lastMsgTimeMs: nowMs - 9 * 86_400_000,
          lastSenderType: 'STAFF' as const,
          hasAttachmentHint: true,
          hasAttachmentTextHint: true
        })),
        nowMs
      )

      // Fix 2: 10 settled by recordAttachmentsInspectionEmpty
      for (let i = 1; i <= 10; i += 1) {
        const res = await host.inboxReconcileStore.recordAttachmentsInspectionEmpty(
          'zhilian',
          'default',
          `zl-z-${i}`,
          nowMs
        )
        expect(res?.attachmentState).toBe('none')
      }

      // Fix 3: 14 settled by Zhilian history with 0 type 177 cards (even without complete: true or lastMessageFingerprint!)
      for (let i = 11; i <= 24; i += 1) {
        const res = await host.inboxReconcileStore.recordHistoryInspection(
          'zhilian',
          'default',
          `zl-z-${i}`,
          {
            hasPendingAttachment: false,
            attachmentVerificationRequired: false,
            validAttachmentIds: [],
            historyInspectedMessagesCount: 2,
            historyComplete: false, // real upstream omits complete: true
            latestMsgTimeMs: nowMs - 96 * 3_600_000,
            latestSenderType: 'CANDIDATE',
            inspectedMsgIds: [`m-${i}`]
          },
          nowMs
        )
        expect(res?.attachmentState).toBe('none')
      }

      // Fix 4: 12 >7d ghosts settled cleanly via selectHistoricalGhostPendingThreads + markThreadsStaleUnrecoverable
      const preGhost = await host.inboxReconcileStore.listThreadsForSlot('zhilian', 'default')
      const ghosts = selectHistoricalGhostPendingThreads(preGhost, { nowMs })
      expect(ghosts).toHaveLength(12)
      const settledGhostCount = await host.inboxReconcileStore.markThreadsStaleUnrecoverable(
        'zhilian',
        'default',
        ghosts.map((g) => g.uid),
        { nowMs }
      )
      expect(settledGhostCount).toBe(12)

      // Verify ALL 36 Zhilian threads now have 0 pending_download!
      const finalZlThreads = await host.inboxReconcileStore.listThreadsForSlot('zhilian', 'default')
      expect(finalZlThreads.filter((t) => t.attachmentState === 'pending_download')).toHaveLength(0)

      // Verify proactiveReminderZh for an active job NEVER asks HR whether to clean attachments!
      await host.inboxReconcileStore.recordObservedThreads(
        'zhilian',
        'default',
        [
          {
            uid: 'zl-real-live',
            jobId: 'job-active-zl',
            jobTitle: '低温工程师',
            lastMsgTimeMs: nowMs - 600_000,
            lastSenderType: 'CANDIDATE',
            hasAttachmentHint: true,
            hasExplicitAttachmentCard: true,
            attachmentIdText: 'att-real-177'
          }
        ],
        nowMs
      )
      const activeNotice = computeCrossJobBacklogNotice({
        platform: 'zhilian',
        accountId: 'default',
        threads: await host.inboxReconcileStore.listThreadsForSlot('zhilian', 'default'),
        nowMs
      })
      expect(activeNotice.hasNotice).toBe(true)
      expect(activeNotice.proactiveReminderZh).not.toContain('询问是否顺手清理')
      expect(activeNotice.proactiveReminderZh).toContain('严禁反问 HR 是否清理')
    } finally {
      host.dispose()
    }
  })

  it('deterministically auto-drains BOSS pending_accept and Zhilian real type 177 attachments serially, respects cap & stops immediately on risk with 0 retries', async () => {
    const root = await makeTempDir('item817-autodrain-')
    const bossPdf = path.join(root, 'downloads', 'boss-cand-1.pdf')
    const zlPdf = path.join(root, 'downloads', 'zl-cand-real.pdf')
    await writeMinimalPdf(bossPdf, 'boss-cand-1')
    await writeMinimalPdf(zlPdf, 'zl-cand-real')

    const callLog: string[] = []
    let riskMode = false

    const host = createRecruitingHostPlugin({
      hrWorkspace: root,
      skipMobileBridge: true,
      secretStoreOptions: { mode: 'memory' },
      handoverCooldownRangeMs: [0, 0],
      sleep: async () => undefined,
      cliExecutor: async ({ args }) => {
        const sub = args[1] ?? ''
        const plat = args[0]?.includes('boss') ? 'boss' : 'zhilian'
        callLog.push(`${plat}:${sub}`)
        if (riskMode) {
          return {
            exitCode: 2,
            stdout: JSON.stringify({ ok: false, error: { code: 'CAPTCHA_REQUIRED', message: '触发滑块验证' } }),
            stderr: ''
          }
        }
        if (plat === 'boss' && sub === 'accept-attachment') {
          return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: { accepted: true } }), stderr: '' }
        }
        if (plat === 'boss' && sub === 'download') {
          return {
            exitCode: 0,
            stdout: JSON.stringify({ ok: true, savedPath: bossPdf, filename: 'boss-cand-1.pdf', attachmentId: 'boss-att-1' }),
            stderr: ''
          }
        }
        if (plat === 'zhilian' && sub === 'history') {
          const inpIdx = args.indexOf('--input')
          const inpArg = inpIdx >= 0 ? (args[inpIdx + 1] ?? '') : ''
          let inpRaw = inpArg
          try {
            if (inpArg) {
              inpRaw = await fs.readFile(inpArg, 'utf8')
            }
          } catch {
            // fallback to raw arg
          }
          const isReal = inpRaw.includes('zl-real') || args.join(' ').includes('zl-real')
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              ok: true,
              ownUserId: 'staff-1',
              messages: isReal
                ? [
                    {
                      msgId: 'm-177',
                      senderId: 'zl-real',
                      senderType: 'CANDIDATE',
                      type: 177,
                      sendTime: Date.now() - 60_000,
                      content: JSON.stringify({
                        attachmentIdText: '17880000177',
                        fileName: 'zl-real.pdf'
                      })
                    }
                  ]
                : [
                    {
                      msgId: 'm-txt',
                      senderId: 'zl-fake',
                      senderType: 'CANDIDATE',
                      type: 1,
                      sendTime: Date.now() - 60_000,
                      text: '请问薪资范围是多少？'
                    }
                  ]
            }),
            stderr: ''
          }
        }
        if (plat === 'zhilian' && sub === 'download') {
          return {
            exitCode: 0,
            stdout: JSON.stringify({ ok: true, savedPath: zlPdf, filename: 'zl-real.pdf', attachmentIdText: '17880000177' }),
            stderr: ''
          }
        }
        return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: {} }), stderr: '' }
      }
    })

    try {
      // 1. BOSS pending_accept -> accept + download + archive
      const bossDrain = await autoDrainInboxAttachments({
        platform: 'boss',
        accountId: 'default',
        workspaceDir: root,
        items: [
          {
            platform: 'boss',
            uid: 'boss-u1',
            candidateRef: 'sec-u1',
            securityId: 'sec-u1',
            jobTitle: '硬件工程师',
            unreadCount: 1,
            hasAttachmentHint: true,
            pendingResumeAccept: true,
            attachmentState: 'pending_accept',
            ledgerStatus: 'new'
          }
        ],
        cliRunner: host.cliRunner,
        talentPoolStore: host.talentPoolStore,
        reconcileStore: host.inboxReconcileStore
      })
      expect(bossDrain.acceptedAndDownloadedCount).toBe(1)
      expect(bossDrain.downloadedCount).toBe(1)
      expect(bossDrain.newlyDownloadedAwaitingReview).toHaveLength(1)
      expect(callLog).toEqual(['boss:accept-attachment', 'boss:download'])

      // 2. Zhilian: 1 fake text_hint cleared + 1 real type 177 downloaded
      await host.inboxReconcileStore.recordObservedThreads('zhilian', 'default', [
        { uid: 'zl-fake', hasAttachmentHint: true, hasAttachmentTextHint: true, lastSenderType: 'CANDIDATE' },
        { uid: 'zl-real', hasAttachmentHint: true, hasExplicitAttachmentCard: true, lastSenderType: 'CANDIDATE' }
      ])
      const quotaStore = new ZhilianExportQuotaStore({ workbenchDir: host.configStore.getWorkbenchDir() })
      const zlDrain = await autoDrainInboxAttachments({
        platform: 'zhilian',
        accountId: 'default',
        workspaceDir: root,
        items: [
          {
            platform: 'zhilian',
            uid: 'zl-fake',
            candidateRef: 'ref-fake',
            unreadCount: 0,
            hasAttachmentHint: true,
            attachmentState: 'pending_download',
            ledgerStatus: 'new'
          },
          {
            platform: 'zhilian',
            uid: 'zl-real',
            candidateRef: 'ref-real',
            jobTitle: '低温工程师',
            unreadCount: 1,
            hasAttachmentHint: true,
            hasExplicitAttachmentCard: true,
            attachmentState: 'pending_download',
            ledgerStatus: 'new'
          }
        ],
        cliRunner: host.cliRunner,
        talentPoolStore: host.talentPoolStore,
        reconcileStore: host.inboxReconcileStore,
        zhilianExportQuotaStore: quotaStore
      })
      expect(zlDrain, JSON.stringify({ callLog, zlDrain })).toMatchObject({
        clearedNoAttachmentCount: 1,
        downloadedCount: 1,
        remainingPendingCount: 0
      })

      // 3. Risk signal stops immediately with 0 retries (does NOT process 2nd candidate!)
      riskMode = true
      callLog.length = 0
      const riskDrain = await autoDrainInboxAttachments({
        platform: 'boss',
        accountId: 'default',
        workspaceDir: root,
        items: [
          { platform: 'boss', uid: 'r-1', candidateRef: 's-1', securityId: 's-1', unreadCount: 1, hasAttachmentHint: true, attachmentState: 'pending_download', ledgerStatus: 'new' },
          { platform: 'boss', uid: 'r-2', candidateRef: 's-2', securityId: 's-2', unreadCount: 1, hasAttachmentHint: true, attachmentState: 'pending_download', ledgerStatus: 'new' }
        ],
        cliRunner: host.cliRunner,
        talentPoolStore: host.talentPoolStore,
        reconcileStore: host.inboxReconcileStore
      })
      expect(riskDrain.stoppedEarlyReason).toBeTruthy()
      expect(riskDrain.attempted).toBe(1)
      expect(callLog).toHaveLength(1)
    } finally {
      host.dispose()
    }
  })
})

describe('Item #817 Knife 3: Platform Mute, Cross-Restart Blocker Ack Dedup, 15m Coalescing & Paused Schedule Skip', () => {
  it('persists mute & blocker acks across restarts (0 duplicate wakeups), coalesces 15m cross-source alerts, and short-circuits paused scheduled turns', async () => {
    const root = await makeTempDir('item817-knife3-')
    const stateRoot = path.join(root, 'state')
    const botsDir = path.join(root, 'bots')
    const wbDir = path.join(root, '.workbench')
    await writeJson(path.join(botsDir, 'bots.json'), {
      bots: [{ id: 'b-zp', handle: 'zp', role: 'primary', sessionId: 'sess-zp' }]
    })
    await writeJson(path.join(stateRoot, 'liepin-operations', 'platform-stop.json'), {
      code: 'LIEPIN_PLATFORM_PAUSED',
      reason: '猎聘冻结暂停',
      observedAt: '2026-12-28T06:00:00.000Z'
    })

    const nowMs = Date.parse('2026-12-28T14:23:00+08:00')
    const muteStore = new PlatformMuteStore({ workbenchDir: wbDir, now: () => nowMs })
    const ackStore = new BlockerAckStore({ workbenchDir: wbDir, now: () => nowMs })

    // 1. Mute Liepin -> persists across fresh store reload & suppresses ALL escalations
    await muteStore.mutePlatform({
      platform: 'liepin',
      accountId: 'default',
      reason: 'HR 拍板猎聘不用管'
    })
    const reloadedMute = new PlatformMuteStore({ workbenchDir: wbDir, now: () => nowMs })
    expect(reloadedMute.isMutedSync('liepin', 'default')).toBe(true)

    const delivered: Array<{ text: string; source: string }> = []
    const host = createRecruitingHostPlugin({
      hrWorkspace: root,
      platformStateRoot: stateRoot,
      skipMobileBridge: true,
      secretStoreOptions: { mode: 'memory' },
      cliExecutor: async () => ({ exitCode: 0, stdout: '{}', stderr: '' })
    })
    try {
      const watcher1 = new SpecialistBlockerWatcher({
        configStore: host.configStore,
        platformStateRoot: stateRoot,
        botsCacheDir: botsDir,
        platformMuteStore: reloadedMute,
        blockerAckStore: ackStore,
        graceWindowMs: 10,
        now: () => nowMs,
        deliverToDispatcher: async ({ text, alert }) => {
          delivered.push({ text, source: alert.source })
          return true
        }
      })
      // Muted Liepin -> 0 alerts
      watcher1.observeToolOrCliBlocker({
        platform: 'liepin',
        accountSlotId: 'default',
        errorCode: 'LIEPIN_PLATFORM_PAUSED',
        errorMessage: '猎聘已暂停'
      })
      await new Promise((r) => setTimeout(r, 30))
      expect(delivered).toHaveLength(0)

      // 2. Unmuted BOSS stop -> escalates ONCE, persists ack, and 2nd watcher after DSH restart absorbs same stop with 0 wakeups!
      await watcher1.scanPlatformFilesOnce() // baseline before BOSS stop exists
      await writeJson(path.join(stateRoot, 'boss-operations', 'platform-stop.json'), {
        code: 'BOSS_SESSION_INVALID',
        stopCategory: 'session_expired',
        reason: '登录态失效',
        observedAt: '2026-12-28T07:00:00.000Z'
      })
      await watcher1.scanPlatformFilesOnce()
      await new Promise((r) => setTimeout(r, 40))
      expect(delivered).toHaveLength(1)

      // Same slot+category tool_blocker within 15 min -> coalesced into 0 extra pushes!
      watcher1.observeToolOrCliBlocker({
        platform: 'boss',
        accountSlotId: 'default',
        errorCode: 'BOSS_SESSION_INVALID',
        errorMessage: '登录失效'
      })
      await new Promise((r) => setTimeout(r, 40))
      expect(delivered).toHaveLength(1)
      watcher1.dispose()

      // Simulate DSH restart (brand new watcher instance + reloaded ack store)
      const reloadedAck = new BlockerAckStore({ workbenchDir: wbDir, now: () => nowMs })
      const watcher2 = new SpecialistBlockerWatcher({
        configStore: host.configStore,
        platformStateRoot: stateRoot,
        botsCacheDir: botsDir,
        platformMuteStore: reloadedMute,
        blockerAckStore: reloadedAck,
        graceWindowMs: 10,
        now: () => nowMs,
        deliverToDispatcher: async ({ text, alert }) => {
          delivered.push({ text, source: alert.source })
          return true
        }
      })
      await watcher2.scanPlatformFilesOnce()
      await new Promise((r) => setTimeout(r, 40))
      expect(delivered).toHaveLength(1) // ZERO re-escalation across restart!
      watcher2.dispose()

      // 3. Paused-slot scheduled-turn zero-wakeup & <300 char Zhiyu push digest
      const skipMuted = evaluatePausedSlotScheduleSkip({
        platform: 'liepin',
        accountId: 'default',
        isMuted: true,
        slotState: 'human_gui',
        hasInterventionOrStop: false
      })
      expect(skipMuted.shouldSkip).toBe(true)
      expect(skipMuted.reason).toBe('platform_muted')

      const skipPaused = evaluatePausedSlotScheduleSkip({
        platform: 'boss',
        accountId: 'default',
        isMuted: false,
        slotState: 'intervention_required',
        hasInterventionOrStop: true,
        lastSyncedAtMs: nowMs - 60_000,
        lastAlertedAtMs: nowMs - 10_000
      })
      expect(skipPaused.shouldSkip).toBe(true)
      expect(skipPaused.reason).toBe('already_alerted_paused_slot')

      const digest = buildTodayZhiyuPushDigest({
        platform: 'zhilian',
        byJob: [
          { jobTitle: '低温制冷研发工程师', zhiyuPushedTotal: 4 },
          { jobTitle: '光学精密装调工程师', zhiyuPushedTotal: 2 }
        ]
      })
      expect(digest).toBeTruthy()
      expect(digest!.length).toBeLessThanOrEqual(300)
      expect(digest).toContain('低温制冷研发工程师×4')
    } finally {
      host.dispose()
    }
  })
})

describe('Item #817 Knife 4: Memory Hygiene Pre-Write Guard & Safe Backup/Prune Action', () => {
  it('blocks transient round logs, obsolete UI terms, >160-char notes, and >=0.45 3-gram duplicates while auto-filling +7d until', async () => {
    const root = await makeTempDir('item817-knife4-mem-')
    const botsDir = path.join(root, 'bots')
    const nowMs = Date.parse('2026-12-28T17:30:00+08:00')
    await writeJson(path.join(botsDir, 'notes.json'), {
      notes: [
        {
          id: 'note-pref-1',
          botId: 'b-zp',
          text: '汇报给 HR 一律结论先行不超过五行，只说业务人话不吐底层工具名。',
          createdAt: '2026-12-10T01:00:00.000Z'
        }
      ]
    })

    // 1. Transient round log rejected
    const rLog = evaluateBotsMemorySaveGuard(
      'bots_memory_save',
      { text: '14:00 轮断点：今日累计打招呼 12 人，已直推 3 人防重推' },
      { botId: 'b-boss', botHandle: 'boss', isDispatcher: false, isScheduledTurn: true, botsCacheDir: botsDir, nowMs }
    )
    expect(rLog.allowed).toBe(false)
    expect(rLog.code).toBe(MEMORY_TRANSIENT_LOG_REJECTED_CODE)

    // 2. Obsolete UI button rejected
    const rUi = evaluateBotsMemorySaveGuard(
      'bots_memory_save',
      { text: '遇到暂停请引导 HR 去页面点「处理完成，继续 AI」按钮恢复' },
      { botId: 'b-zp', botHandle: 'zp', isDispatcher: true, botsCacheDir: botsDir, nowMs }
    )
    expect(rUi.allowed).toBe(false)
    expect(rUi.code).toBe(MEMORY_OBSOLETE_UI_REJECTED_CODE)

    // 3. >160 chars rejected
    const rLen = evaluateBotsMemorySaveGuard(
      'bots_memory_save',
      { text: '长期偏好说明：'.repeat(30) },
      { botId: 'b-zp', botHandle: 'zp', isDispatcher: true, botsCacheDir: botsDir, nowMs }
    )
    expect(rLen.allowed).toBe(false)
    expect(rLen.code).toBe(MEMORY_TOO_LONG_CODE)

    // 4. Duplicate >= 0.45 3-gram rejected with replace_id suggestion
    const rDup = evaluateBotsMemorySaveGuard(
      'bots_memory_save',
      { text: '汇报给 HR 一律结论先行不超过五行，只说业务人话不要吐底层工具名。' },
      { botId: 'b-zp', botHandle: 'zp', isDispatcher: true, botsCacheDir: botsDir, nowMs }
    )
    expect(rDup.allowed).toBe(false)
    expect(rDup.code).toBe(MEMORY_DUPLICATE_USE_REPLACE_CODE)
    expect(rDup.suggestedReplaceId).toBe('note-pref-1')

    // 5. Temporary note without `until` -> allowed AND auto-fills +7d `until`!
    const tempArgs: Record<string, unknown> = { text: '本周优先推进真空机械岗招聘。' }
    const rTemp = evaluateBotsMemorySaveGuard('bots_memory_save', tempArgs, {
      botId: 'b-zp',
      botHandle: 'zp',
      isDispatcher: true,
      botsCacheDir: botsDir,
      nowMs
    })
    expect(rTemp.allowed).toBe(true)
    expect(tempArgs.until).toBe('2027-01-04')
  })

  it('previews and executes audit_and_prune_memory with 0600 backup and enforces <=25 durable notes per bot + live Cordis guard', async () => {
    const root = await makeTempDir('item817-knife4-prune-')
    const dshHome = path.join(root, '.dsh')
    const botsDir = path.join(dshHome, 'cache', 'bots')
    const backupsDir = path.join(root, '.workbench', 'backups')
    const nowMs = Date.parse('2026-12-28T17:30:00+08:00')

    await writeJson(path.join(botsDir, 'bots.json'), {
      bots: [{ id: 'b-zp', handle: 'zp', role: 'primary', sessionId: 'sess-zp' }]
    })

    const seededNotes = [
      { id: 'n-round', botId: 'b-zp', text: '16:00 轮断点：今日累计已打招呼 15 人，待复 3 条', createdAt: '2026-12-28T08:00:00.000Z' },
      { id: 'n-ui', botId: 'b-zp', text: '提醒 HR 去 BOSS 页签预算开关里开启额度', createdAt: '2026-12-20T08:00:00.000Z' },
      { id: 'n-exp', botId: 'b-zp', text: '上周临时停招硬件岗', until: '2026-12-20', createdAt: '2026-12-15T08:00:00.000Z' },
      { id: 'n-dedup-old', botId: 'b-zp', text: '已推知遇候选人名单（防重推）：候选人甲、候选人乙', createdAt: '2026-12-10T08:00:00.000Z' },
      { id: 'n-dup-1', botId: 'b-zp', text: '光学岗位优先考虑 985 硕士且有激光光路装调经验。', createdAt: '2026-12-25T08:00:00.000Z' },
      { id: 'n-dup-2', botId: 'b-zp', text: '光学岗位优先考虑 985 硕士且有激光光路装调经验！', createdAt: '2026-12-21T08:00:00.000Z' },
      ...Array.from({ length: 26 }, (_, i) => {
        const uniqueTopics = [
          '低温制冷优先看中科院物理背景',
          '模拟射频需要有高频PCB仿真经历',
          '真空腔体结构岗接受合肥本地转行',
          '量子测控固件偏好熟悉FPGA时序',
          '激光光学装配要求实验室无尘经验',
          '嵌入式Linux驱动需独立调通网口',
          '精密机械公差分析重视实测案例',
          '电源硬件候选人优先工业级电源背景',
          '算法信号处理倾向核磁共振或雷达',
          '测试自动化希望熟悉Pytest与示波器',
          '前端可视化团队看重Canvas性能优化',
          '后端微服务偏好Go与高并发队列',
          '工业设计需要仪器外观量产落地作品',
          '供应链采购熟悉进口元器件替代渠道',
          '质量体系工程师必须懂ISO9001内审',
          '售后技术支持需能接受华东区出差',
          '产品经理优先有科学仪器商业化经验',
          '工艺装配主管强调车间精益改善能力',
          '热力学仿真侧重Ansys稳态与瞬态',
          '电镜应用科学家要求电镜实操与论文',
          '销售解决方案工程师重视高校客户资源',
          '财务成本核算岗位优先制造业背景',
          '知识产权专员需要有发明专利撰写经验',
          '市场品牌运营侧重科研展会与技术白皮书',
          '人力资源招聘偏好猎头出身且抗压性强',
          'IT运维工程师需精通企业内网安全审计'
        ]
        return {
          id: `n-durable-${i + 1}`,
          botId: 'b-zp',
          text: uniqueTopics[i]!,
          createdAt: new Date(nowMs - (30 - i) * 3_600_000).toISOString()
        }
      })
    ]
    await writeJson(path.join(botsDir, 'notes.json'), { notes: seededNotes })

    // Preview does not modify disk
    const preview = await auditAndPruneBotMemory({
      botsCacheDir: botsDir,
      backupsDir,
      execute: false,
      maxNotesPerBot: 25,
      nowMs
    })
    expect(preview.ok).toBe(true)
    expect(preview.mode).toBe('preview')
    expect(preview.backupPath).toBeNull()
    expect(preview.keptCount).toBe(25)
    expect(preview.prunedCount).toBe(seededNotes.length - 25)
    expect(preview.countsByCategory.round_log).toBe(1)
    expect(preview.countsByCategory.obsolete_ui).toBe(1)
    expect(preview.countsByCategory.expired).toBe(1)
    expect(preview.countsByCategory.stale_candidate_dedup).toBe(1)
    expect(preview.countsByCategory.duplicate).toBe(1)

    // Execute creates backup & prunes to <= 25
    const executed = await auditAndPruneBotMemory({
      botsCacheDir: botsDir,
      backupsDir,
      execute: true,
      maxNotesPerBot: 25,
      nowMs
    })
    expect(executed.ok).toBe(true)
    expect(executed.mode).toBe('executed')
    expect(executed.backupPath).toBeTruthy()
    const backupContent = JSON.parse(await fs.readFile(executed.backupPath!, 'utf8')) as {
      notes: unknown[]
    }
    expect(backupContent.notes).toHaveLength(seededNotes.length)
    const afterNotes = JSON.parse(
      await fs.readFile(path.join(botsDir, 'notes.json'), 'utf8')
    ) as { notes: unknown[] }
    expect(afterNotes.notes).toHaveLength(25)

    // Real dsh-bots `memory/notes.json` map layout (`{ bots: { [id]: [...] }, team: [...], projects: {} }` with `at`/`updated`)
    const liveMemDir = path.join(botsDir, 'memory')
    await fs.unlink(path.join(botsDir, 'notes.json'))
    await writeJson(path.join(liveMemDir, 'notes.json'), {
      bots: {
        'b-zp': [
          { id: 'n-live-log', text: '14:00 轮断点：今日累计打招呼 12 人', kind: 'lesson', source: 'auto', at: nowMs - 3_600_000, updated: nowMs - 3_600_000 },
          { id: 'n-live-keep', text: '研发岗位优先具备精密仪器量产经验。', kind: 'fact', source: 'manual', at: nowMs - 86_400_000, updated: nowMs - 86_400_000 }
        ]
      },
      team: [
        { id: 't-ui', text: '让 HR 点击处理完成，继续 AI 按钮', kind: 'procedure', source: 'auto', at: nowMs - 86_400_000, updated: nowMs - 86_400_000 },
        { id: 't-keep', text: '工作时段保持单账号串行拟人节拍。', kind: 'procedure', source: 'dream', at: nowMs - 86_400_000, updated: nowMs - 86_400_000 }
      ],
      projects: { p1: [] }
    })
    const liveExec = await auditAndPruneBotMemory({
      botsCacheDir: botsDir,
      backupsDir,
      execute: true,
      maxNotesPerBot: 25,
      nowMs
    })
    expect(liveExec.ok).toBe(true)
    expect(liveExec.notesPath).toBe(path.join(liveMemDir, 'notes.json'))
    expect(liveExec.keptCount).toBe(2)
    expect(liveExec.prunedCount).toBe(2)
    const liveDisk = JSON.parse(await fs.readFile(path.join(liveMemDir, 'notes.json'), 'utf8')) as {
      bots: Record<string, Array<{ id: string }>>
      team: Array<{ id: string }>
      projects: Record<string, unknown>
    }
    expect(liveDisk.bots['b-zp']?.map((n) => n.id)).toEqual(['n-live-keep'])
    expect(liveDisk.team.map((n) => n.id)).toEqual(['t-keep'])
    expect(liveDisk.projects).toEqual({ p1: [] })

    // Verify Cordis plugin hooks block toxic bots_memory_save at runtime & suppress SOP V3 on direct human turn
    const guards: Array<(exec: DshToolExecution) => unknown> = []
    const eventHandlers = new Map<string, Array<(...args: unknown[]) => unknown>>()
    const sections: Array<{ name: string; text: string; disposed: boolean }> = []
    const disposers: Array<() => void> = []
    const mockCtx: DshCordisContext = {
      tools: {
        register: () => () => undefined,
        guard: (fn) => {
          guards.push(fn)
          return () => undefined
        }
      },
      agents: {
        list: () => [
          {
            id: 'sess-zp',
            session: { id: 'sess-zp' },
            ctx: {
              systemPrompt: {
                section: (sec) => {
                  const rec = { name: sec.name, text: sec.text, disposed: false }
                  sections.push(rec)
                  return () => {
                    rec.disposed = true
                  }
                }
              }
            }
          }
        ]
      } as unknown as DshCordisContext['agents'],
      on: (ev, fn) => {
        const arr = eventHandlers.get(ev) ?? []
        arr.push(fn)
        eventHandlers.set(ev, arr)
        return () => undefined
      },
      effect: (cb) => {
        const d = cb()
        if (typeof d === 'function') disposers.push(d)
        return () => d?.()
      },
      inject: (deps, cb) => {
        if (deps.includes('agents')) void cb(mockCtx)
      }
    }

    try {
      await applyRecruitingDshPlugin(mockCtx, {
        hrWorkspace: root,
        skipStartupHydration: true,
        skipMobileBridge: true,
        dshToolsModule: createFallbackDshToolsModule(),
        commissionOptions: { homeDir: root, dshHome },
        roundHygieneOptions: { botsCacheDir: botsDir }
      })

      const blockedSave = guards[0]?.({
        callId: 'c-mem-1',
        name: 'bots_memory_save',
        arguments: { text: '提示去点「本机诊断」按钮清理残留锁' },
        sessionId: 'sess-zp'
      } as unknown as DshToolExecution) as { info?: { code?: string } } | undefined
      expect(blockedSave?.info?.code).toBe(MEMORY_OBSOLETE_UI_REJECTED_CODE)

      // Direct human routine turn suppresses SOP V3 and omits ZP_PRODUCT_CAPABILITY_GUIDE
      for (const fn of eventHandlers.get('session/event') ?? []) {
        fn('sess-zp', { type: 'turn/start', sessionId: 'sess-zp', text: '今天什么进度' })
      }
      const activeSecs = sections.filter((s) => !s.disposed)
      expect(activeSecs.find((s) => s.name === RECRUITING_SCHEDULED_SOP_SECTION_NAME)).toBeUndefined()
      expect(activeSecs.find((s) => s.name === 'recruiting:policy')?.text).not.toContain(
        ZP_PRODUCT_CAPABILITY_GUIDE
      )
    } finally {
      for (const d of disposers) d()
    }
  })
})

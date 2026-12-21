import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import {
  projectRecruitingConversationsOutput,
  projectRecruitingHistoryOutput,
  projectRecruitingInboxOutput
} from '../src/host/dsh-plugin.js'
import { createRecruitingHostPlugin } from '../src/host/index.js'
import {
  evaluateAttachmentsPreGuard,
  inspectLocalCandidateLedger,
  projectCompactInboxOutputDetailed
} from '../src/host/services/compact-card-projector.js'
import {
  INBOX_RECONCILE_STORE_UNSAFE_PATH_CODE,
  InboxReconcileStore
} from '../src/host/services/inbox-reconcile-store.js'
import {
  analyzeHistoryMessagesForReconcile,
  inspectPlatformSafetyHeadroom,
  select72hBackstopCandidates
} from '../src/host/services/inbox-reconciler.js'
import { isBenignNonFaultError } from '../src/host/services/incident-reporter.js'
import {
  classifyPlatformSignal,
  isProtectiveCooldownCode,
  NodeCliRunner,
  type CommandExecutor
} from '../src/host/services/node-cli-runner.js'
import { RoundProgressTracker } from '../src/host/services/round-progress-tracker.js'
import {
  migrateScheduleDocument,
  migrateScheduleFile,
  RECRUIT_ROUND_SOP_MARKER
} from '../../../scripts/migrate-recruiting-schedules.mjs'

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

describe('Item #404 Track 2: 4-Platform Inbox & Attachment Zero-Miss Engine', () => {
  it('AC-01: prioritizes 6 pending Zhilian attachments & recruiterInitiated replies above 100 old candidateInitiated threads and preserves fields through dsh-plugin projection', async () => {
    const dir = await makeTempDir('dsh-404-ac01-')
    const ledger = await inspectLocalCandidateLedger('zhilian', dir)
    const now = Date.parse('2026-12-18T10:00:00Z')

    const oldCand = Array.from({ length: 100 }, (_, i) => ({
      sessionId: `sess-cand-${i}`,
      userId: `1000${i}`,
      jobNumber: 'CC_CNC_01',
      origin: 'candidateInitiated',
      unreadCount: 1,
      name: `OldCand ${i}`,
      lastSendTime: new Date(now - (i + 500) * 60_000).toISOString(),
      lastMessage: '您好，在吗'
    }))

    const recAttachments = Array.from({ length: 6 }, (_, i) => ({
      sessionId: `sess-att-${i}`,
      userId: `2000${i}`,
      resumeNumber: `RN_ENC_${i}`,
      jobNumber: i === 5 ? 'CC_OPTICS_99' : 'CC_CNC_01',
      origin: 'recruiterInitiated',
      unreadCount: 1,
      name: `AttCand ${i}`,
      lastSendTime: new Date(now - (i + 1) * 60_000).toISOString(),
      lastSenderType: 'CANDIDATE',
      lastSentence: JSON.stringify({
        type: 177,
        senderId: `2000${i}`,
        sendTime: now - (i + 1) * 60_000,
        text: '发送了附件简历'
      })
    }))

    const recReplies = Array.from({ length: 10 }, (_, i) => ({
      sessionId: `sess-rec-${i}`,
      userId: `3000${i}`,
      jobNumber: 'CC_CNC_01',
      origin: 'recruiterInitiated',
      unreadCount: 1,
      name: `RecReply ${i}`,
      lastSendTime: new Date(now - (i + 10) * 60_000).toISOString(),
      lastSenderType: 'CANDIDATE',
      lastMessage: i === 0 ? '方便加微信聊聊吗？' : '请问贵司工作地点和薪资范围？'
    }))

    const { projected, allItems } = await projectCompactInboxOutputDetailed({
      platform: 'zhilian',
      rawData: { items: [...oldCand, ...recReplies, ...recAttachments] },
      workspaceDir: dir,
      ledgerIndex: ledger,
      accountId: '999999',
      mode: 'reconcile',
      targetJobIds: ['CC_CNC_01']
    })

    expect(allItems).toHaveLength(116)
    expect(projected.totalReturned).toBe(116)
    expect(projected.byOriginCounts).toEqual({
      recruiterInitiated: 16,
      candidateInitiated: 100,
      unknown: 0
    })
    expect(projected.omittedByOrigin.candidateInitiated).toBeGreaterThan(0)

    // All 6 attachments MUST appear at top of inline items (0 truncated)
    const top6Ids = projected.items.slice(0, 6).map((x) => x.uid)
    for (let i = 0; i < 6; i += 1) {
      expect(top6Ids).toContain(`2000${i}`)
    }
    // Out-of-scope job attachment surfaces in otherJobPendingAttachments[]
    expect(projected.otherJobPendingAttachments?.map((x) => x.uid)).toEqual(['20005'])

    // Verify dsh-plugin.ts projectRecruitingInboxOutput preserves all critical fields & metaKeys
    const rendered = projectRecruitingInboxOutput(
      { ok: true, data: projected as unknown as Record<string, unknown> },
      { platform: 'zhilian' }
    ) as { data: Record<string, unknown> }
    expect(rendered.data.unreadState).toBe('verified')
    expect(rendered.data.byOriginCounts).toEqual(projected.byOriginCounts)
    expect(rendered.data.omittedByOrigin).toEqual(projected.omittedByOrigin)
    expect(Array.isArray(rendered.data.otherJobPendingAttachments)).toBe(true)
    const firstItem = (rendered.data.items as Array<Record<string, unknown>>)[0]!
    expect(firstItem.lastMessage).toBe('发送了附件简历')
    expect(firstItem.attachmentState).toBe('pending_download')
  })

  it('AC-02: resolves Zhilian resumeNumber <-> uid bidirectionally from SQLite ledger_records & InboxReconcileStore so attachments pre-guard never false-blocks', async () => {
    const dir = await makeTempDir('dsh-404-ac02-')
    const zlDir = path.join(dir, '招聘档案', 'zhilian')
    await fs.mkdir(zlDir, { recursive: true })
    const db = new DatabaseSync(path.join(zlDir, 'zhilian-ledger.sqlite'))
    try {
      db.exec(`
        CREATE TABLE action_events (uid TEXT, action TEXT, status TEXT, recorded_at TEXT);
        CREATE TABLE ledger_records (kind TEXT, uid TEXT, payload TEXT);
      `)
      db.prepare(`INSERT INTO action_events VALUES (?, ?, ?, ?)`).run(
        '881122',
        'greet',
        'confirmed',
        '2026-12-17T08:00:00Z'
      )
      db.prepare(`INSERT INTO ledger_records VALUES (?, ?, ?)`).run(
        'contact',
        '881122',
        JSON.stringify({ resumeNumber: 'RN_SECRET_ALIAS_1', sessionId: 'S_881122' })
      )
    } finally {
      db.close()
    }

    const store = new InboxReconcileStore({ workbenchDir: path.join(dir, '.workbench') })
    await store.registerAlias('zhilian', 'acc-1', 'RN_FROM_HISTORY_2', '881122')
    const aliases = await store.getAliasesForSlot('zhilian', 'acc-1')

    const ledger = await inspectLocalCandidateLedger('zhilian', dir, undefined, 'acc-1', aliases)
    expect(ledger.resolveCanonicalUid(null, 'RN_SECRET_ALIAS_1')).toBe('881122')
    expect(ledger.resolveCanonicalUid(null, 'RN_FROM_HISTORY_2')).toBe('881122')

    const guard1 = evaluateAttachmentsPreGuard({
      platform: 'zhilian',
      candidateRef: 'RN_SECRET_ALIAS_1',
      ledgerIndex: ledger
    })
    const guard2 = evaluateAttachmentsPreGuard({
      platform: 'zhilian',
      candidateRef: 'RN_FROM_HISTORY_2',
      ledgerIndex: ledger
    })
    expect(guard1.allowed).toBe(true)
    expect(guard2.allowed).toBe(true)
  })

  it('AC-03: BOSS unverified fallback NEVER reports unreadTotal: 0 and BOSS history projection preserves object from/body/dialog pendingResumeAccept', async () => {
    const dir = await makeTempDir('dsh-404-ac03-')
    const ledger = await inspectLocalCandidateLedger('boss', dir)

    const { projected } = await projectCompactInboxOutputDetailed({
      platform: 'boss',
      rawData: {
        complete: false,
        unknownUnreadSessions: 12,
        nativeUnreadFallbackReason: 'WS_TIMEOUT',
        items: [
          {
            uid: '5001',
            origin: 'recruiterInitiated',
            unreadCount: null,
            name: 'BossCand',
            jobName: 'CNC编程',
            lastMessage: '向您发送了附件简历，点击查看',
            pendingResumeAcceptHint: true
          }
        ]
      },
      workspaceDir: dir,
      ledgerIndex: ledger,
      mode: 'reconcile'
    })

    expect(projected.unreadTotal).toBeNull()
    expect(projected.unreadState).toBe('unverified_fallback')
    expect(projected.unknownUnreadSessions).toBe(12)
    expect(projected.unreadWarningZh).toContain('严禁误判为 0 未读')
    expect(projected.items[0]?.pendingResumeAccept).toBe(true)

    const renderedInbox = projectRecruitingInboxOutput(
      { ok: true, data: projected as unknown as Record<string, unknown> },
      { platform: 'boss' }
    ) as { data: Record<string, unknown> }
    expect(renderedInbox.data.unreadTotal).toBeNull()
    expect(renderedInbox.data.unreadState).toBe('unverified_fallback')
    expect(renderedInbox.data.unknownUnreadSessions).toBe(12)

    const renderedHist = projectRecruitingHistoryOutput(
      {
        ok: true,
        data: {
          platform: 'boss',
          uid: '5001',
          messages: [
            {
              time: '2026-12-18 09:30',
              type: 3,
              from: { uid: '5001', name: 'Candidate Boss' },
              body: { text: '您好，请问这个岗位接受五轴经验吗？' }
            },
            {
              time: '2026-12-18 09:32',
              type: 7,
              from: { uid: '5001', name: 'Candidate Boss' },
              body: {
                dialog: {
                  type: 2,
                  text: '对方请求向您发送附件简历，是否同意接收？',
                  buttons: [
                    {
                      text: '同意',
                      url: 'zp://action?type=sendaction&uid=5001&aid=41&extends=%7B%22resumeId%22%3A%22res_boss_5001%22%7D'
                    },
                    { text: '拒绝', url: 'zp://action?type=reject' }
                  ]
                }
              }
            },
            {
              time: '2026-12-18 09:35',
              type: 10,
              from: { uid: '5001', name: 'Candidate Boss' },
              body: {
                file: { fileName: 'boss_resume.pdf', fileId: 'f_boss_99' }
              }
            }
          ]
        }
      },
      { platform: 'boss' }
    ) as { data: { messages: Array<Record<string, unknown>> } }

    expect(renderedHist.data.messages[0]).toMatchObject({
      sender: 'Candidate Boss',
      fromUid: '5001',
      text: '您好，请问这个岗位接受五轴经验吗？'
    })
    expect(renderedHist.data.messages[1]).toMatchObject({
      pendingResumeAccept: true,
      cardSummary: '对方请求向您发送附件简历，是否同意接收？'
    })
    expect(renderedHist.data.messages[2]?.attachment).toEqual({
      filename: 'boss_resume.pdf',
      attachmentId: 'f_boss_99'
    })
  })

  it('AC-04: projects Liepin nested conversationSummary, 51job boolean unread, and reads real RecruitingStore SQLite schema', async () => {
    const dir = await makeTempDir('dsh-404-ac04-')
    for (const plat of ['liepin', '51job'] as const) {
      const pDir = path.join(dir, '招聘档案', plat)
      await fs.mkdir(pDir, { recursive: true })
      const db = new DatabaseSync(path.join(pDir, `${plat}-ledger.sqlite`))
      try {
        db.exec(`
          CREATE TABLE candidate_sources (ref TEXT, account TEXT, uid TEXT, job_id TEXT, source TEXT, record TEXT, updated_at TEXT);
          CREATE TABLE actions (request_id TEXT, account TEXT, input_hash TEXT, input TEXT, budget TEXT, status TEXT, result TEXT, created_at TEXT, updated_at TEXT);
        `)
        db.prepare(`INSERT INTO candidate_sources VALUES (?, ?, ?, ?, ?, ?, ?)`).run(
          `${plat}_ref_1`,
          'acc-main',
          `${plat}_uid_1`,
          'job_1',
          'conversations',
          JSON.stringify({ resumeId: `${plat}_res_1`, hasChatSession: true }),
          '2026-12-17T10:00:00Z'
        )
        db.prepare(`INSERT INTO actions VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
          'req_greet_1',
          'acc-main',
          'hash1',
          JSON.stringify({ action: 'greet', candidateRef: `${plat}_ref_1`, greetingText: '您好' }),
          '{}',
          'confirmed',
          '{}',
          '2026-12-17T10:05:00Z',
          '2026-12-17T10:05:00Z'
        )
      } finally {
        db.close()
      }
      const ledger = await inspectLocalCandidateLedger(plat, dir)
      expect(ledger.resolveCanonicalUid(null, `${plat}_ref_1`)).toBe(`${plat}_uid_1`)
      expect(ledger.resolveCanonicalUid(null, `${plat}_res_1`)).toBe(`${plat}_uid_1`)
      expect(ledger.resolveStatus(null, `${plat}_ref_1`).status).toBe('already_greeted')
      expect(ledger.greetedAtMs.has(`${plat}_uid_1`)).toBe(true)
    }

    const lpConv = projectRecruitingConversationsOutput(
      {
        ok: true,
        data: {
          platform: 'liepin',
          items: [
            {
              candidateRef: 'lp_ref_1',
              uid: 'lp_uid_1',
              name: 'LP Cand',
              conversationSummary: {
                unreadCount: 2,
                lastDirection: 'candidate',
                oppositeRead: true,
                latestMsgId: 'm_lp_88',
                latestMsgTime: '2026-12-18T09:10:00Z',
                latestMsgText: '已发 PDF 简历，请查收',
                hasAttachmentCard: true,
                jobTitle: '射频工程师'
              }
            }
          ]
        }
      },
      { platform: 'liepin' }
    ) as { data: { items: Array<Record<string, unknown>> } }
    expect(lpConv.data.items[0]).toMatchObject({
      unreadCount: 2,
      lastDirection: 'candidate',
      latestMsgId: 'm_lp_88',
      lastMessage: '已发 PDF 简历，请查收',
      hasAttachmentCard: true,
      jobTitle: '射频工程师'
    })

    const job51Conv = projectRecruitingConversationsOutput(
      {
        ok: true,
        data: {
          platform: '51job',
          items: [
            { candidateRef: 'qc_1', uid: 'u51_1', name: 'Job51 Unread', unread: true },
            { candidateRef: 'qc_2', uid: 'u51_2', name: 'Job51 Read', unread: false }
          ]
        }
      },
      { platform: '51job' }
    ) as { data: { items: Array<Record<string, unknown>> } }
    expect(job51Conv.data.items[0]?.unreadCount).toBe(1)
    expect(job51Conv.data.items[1]?.unreadCount).toBe(0)
  })

  it('AC-05 & AC-06: InboxReconcileStore enforces 0600, symlink refusal, zero PII, bounded eviction, multi-account isolation, and 72h backstop rotation', async () => {
    const dir = await makeTempDir('dsh-404-store-')
    const wbDir = path.join(dir, '.workbench')
    await fs.mkdir(wbDir, { recursive: true, mode: 0o700 })

    // 1. Symlink refusal
    const outside = path.join(dir, 'outside-secret.json')
    await fs.writeFile(outside, '{"sentinel":true}', 'utf8')
    const symlinkTarget = path.join(wbDir, 'inbox-reconcile-state.json')
    await fs.symlink(outside, symlinkTarget)
    const symlinkStore = new InboxReconcileStore({ workbenchDir: wbDir })
    await expect(symlinkStore.load()).rejects.toMatchObject({
      code: INBOX_RECONCILE_STORE_UNSAFE_PATH_CODE
    })
    expect(await fs.readFile(outside, 'utf8')).toBe('{"sentinel":true}')
    await fs.unlink(symlinkTarget)

    // 2. Normal 0600 atomic writes + zero PII + multi-account isolation + bounded pruning
    let clock = Date.parse('2026-12-18T10:00:00Z')
    const store = new InboxReconcileStore({
      workbenchDir: wbDir,
      now: () => clock,
      maxThreadsPerAccount: 12
    })
    await store.recordObservedThreads(
      'zhilian',
      'acc-A',
      [
        {
          uid: 'u_shared',
          candidateRef: 'RN_A',
          hasAttachmentHint: true,
          unreadCount: 1,
          lastMsgTimeMs: clock - 60_000
        }
      ],
      clock
    )
    await store.markAttachmentVerified('zhilian', 'acc-A', 'u_shared', 'a'.repeat(64), clock)
    await store.recordObservedThreads(
      'zhilian',
      'acc-B',
      [
        {
          uid: 'u_shared',
          candidateRef: 'RN_B',
          hasAttachmentHint: true,
          unreadCount: 1,
          lastMsgTimeMs: clock - 30_000
        }
      ],
      clock
    )

    const threadA = await store.getThread('zhilian', 'acc-A', 'u_shared')
    const threadB = await store.getThread('zhilian', 'acc-B', 'u_shared')
    expect(threadA?.attachmentState).toBe('downloaded_verified')
    expect(threadB?.attachmentState).toBe('pending_download')
    expect(await store.resolveAlias('zhilian', 'acc-A', 'RN_B')).toBeNull()
    expect(await store.resolveAlias('zhilian', 'acc-B', 'RN_B')).toBe('u_shared')

    // Inject 20 handled threads on acc-A and verify bounded pruning keeps <= 12
    for (let i = 0; i < 20; i += 1) {
      clock += 1000
      await store.markHandled('zhilian', 'acc-A', `u_bulk_${i}`, { nowMs: clock })
    }
    const accAThreads = await store.listThreadsForSlot('zhilian', 'acc-A')
    expect(accAThreads.length).toBeLessThanOrEqual(12)

    const st = await fs.lstat(store.getFilePath())
    if (process.platform !== 'win32') {
      expect(st.mode & 0o077).toBe(0)
    }

    // 3. 72h backstop rotation & budget headroom gating
    const stateDir = path.join(dir, 'zl-state')
    await fs.mkdir(stateDir, { recursive: true })
    await fs.writeFile(
      path.join(stateDir, 'safety-state.json'),
      JSON.stringify({
        safetyBudget: {
          httpTimestamps: Array.from({ length: 115 }, (_, i) => clock - i * 10_000)
        }
      })
    )
    const lowHeadroom = await inspectPlatformSafetyHeadroom('zhilian', stateDir, clock)
    expect(lowHeadroom.backstopAllowed).toBe(false)

    const okHeadroom = await inspectPlatformSafetyHeadroom('zhilian', path.join(dir, 'empty'), clock)
    expect(okHeadroom.backstopAllowed).toBe(true)

    const ledgerMock = {
      platform: 'zhilian' as const,
      greetedUids: new Map([
        ['u1', 'greeted'],
        ['u2', 'greeted'],
        ['u3', 'greeted'],
        ['u4', 'greeted']
      ]),
      greetedAtMs: new Map([
        ['u1', clock - 24 * 3600_000],
        ['u2', clock - 20 * 3600_000],
        ['u3', clock - 15 * 3600_000],
        ['u4', clock - 10 * 3600_000]
      ]),
      verifiedAttachmentUids: new Set<string>(['u4']),
      inboundUids: new Set<string>(),
      rejectedUids: new Map<string, string>(),
      poolUids: new Map(),
      aliasToUid: new Map(),
      uidToAliases: new Map(),
      resolveCanonicalUid: (u?: string | null) => u ?? null,
      resolveStatus: () => ({ status: 'already_greeted' as const }),
      hasConversationOrInbound: () => true
    }
    const backstop = select72hBackstopCandidates({
      platform: 'zhilian',
      ledgerIndex: ledgerMock,
      threadStates: new Map(),
      coveredKeys: new Set<string>(),
      headroom: okHeadroom,
      nowMs: clock
    })
    expect(backstop.candidates.map((c) => c.uid)).toEqual(['u3', 'u2', 'u1'])
    const blockedBackstop = select72hBackstopCandidates({
      platform: 'zhilian',
      ledgerIndex: ledgerMock,
      threadStates: new Map(),
      coveredKeys: new Set<string>(),
      headroom: lowHeadroom,
      nowMs: clock
    })
    expect(blockedBackstop.candidates).toEqual([])
    expect(blockedBackstop.skippedReason).toContain('budget_headroom_low')
  })

  it('AC-06: classifies OUTBOUND_RESERVE_BUDGET_REACHED as benign non-risk cooldown and enforces inbox-first on scheduled turns while allowing interactive turns', async () => {
    expect(isProtectiveCooldownCode('OUTBOUND_RESERVE_BUDGET_REACHED')).toBe(true)
    expect(isBenignNonFaultError('OUTBOUND_RESERVE_BUDGET_REACHED')).toBe(true)
    expect(isBenignNonFaultError('INBOX_RECONCILE_REQUIRED_FIRST')).toBe(true)

    const sig = classifyPlatformSignal('zhilian', 'OUTBOUND_RESERVE_BUDGET_REACHED', 1, {
      ok: false,
      error: { code: 'OUTBOUND_RESERVE_BUDGET_REACHED', message: 'reserve reached' }
    })
    expect(sig.isRiskBlocked).toBe(false)
    expect(sig.category).toBe('business_error')
    expect(sig.code).toBe('OUTBOUND_RESERVE_BUDGET_REACHED')

    const dir = await makeTempDir('dsh-404-guard-')
    const tracker = new RoundProgressTracker({ workbenchDir: path.join(dir, '.workbench') })
    expect(tracker.isInboxReconcileFresh('zhilian', 'default', 'sess-sched')).toBe(false)
    const recSnap = tracker.recordEvent('zhilian', 'default', 'sess-sched', {
      kind: 'inbox_reconciled',
      pendingAttachments: 2,
      pendingReplies: 1
    })
    expect(recSnap.progressBanner).toContain('收件已清(待收附件 2 / 待复 1)')
    expect(tracker.isInboxReconcileFresh('zhilian', 'default', 'sess-sched')).toBe(true)
    expect(tracker.isInboxReconcileFresh('zhilian', 'slot-2', 'sess-sched')).toBe(false)

    const reserveSnap = tracker.recordEvent('zhilian', 'default', 'sess-sched', {
      kind: 'outbound_reserve_reached'
    })
    expect(reserveSnap.targetMet).toBe(true)
    expect(reserveSnap.exitReason).toBe('outbound_reserve_reached')

    // Host tool test: scheduled turn soft-blocks search until inbox runs; interactive turn warns without blocking
    let cliSearchCalls = 0
    const mockExec: CommandExecutor = async ({ args }) => {
      if (args.includes('whoami')) {
        return {
          exitCode: 0,
          stdout: JSON.stringify({ ok: true, data: { accountId: '1001', accountName: 'HR' } }),
          stderr: ''
        }
      }
      if (args.includes('conversations')) {
        return {
          exitCode: 0,
          stdout: JSON.stringify({ ok: true, data: { items: [] } }),
          stderr: ''
        }
      }
      if (args.includes('search')) {
        cliSearchCalls += 1
        return {
          exitCode: 0,
          stdout: JSON.stringify({ ok: true, data: { items: [], pageNo: 1, hasMore: false } }),
          stderr: ''
        }
      }
      return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: {} }), stderr: '' }
    }
    const host = createRecruitingHostPlugin({
      hrWorkspace: dir,
      platformStateRoot: path.join(dir, 'state'),
      secretStoreOptions: { mode: 'memory' },
      cliExecutor: mockExec
    })
    try {
      await host.coordinator.syncFromBrowserSnapshot('zhilian', {
        url: 'https://rd6.zhaopin.com/app/index',
        userAgent: 'Mozilla/5.0',
        cookies: [
          { name: 'at', value: 'synth-at', domain: '.zhaopin.com', path: '/' },
          { name: 'rt', value: 'synth-rt', domain: '.zhaopin.com', path: '/' },
          { name: 'x-zp-device-id', value: 'dev1', domain: '.zhaopin.com', path: '/' },
          { name: 'x-zp-device-sn', value: 'sn1', domain: '.zhaopin.com', path: '/' }
        ]
      })

      // Scheduled turn BEFORE inbox -> soft-blocked 0-HTTP
      const blockedRes = (await host.toolRegistry.invokeTool(
        'recruit_channel_search',
        { platform: 'zhilian', jobId: 'J1', keyword: 'CNC' },
        { sessionId: 'sched-1', isAutomatedTurn: true }
      )) as { ok: boolean; errorCode: string }
      expect(blockedRes.ok).toBe(false)
      expect(blockedRes.errorCode).toBe('INBOX_RECONCILE_REQUIRED_FIRST')
      expect(cliSearchCalls).toBe(0)

      // Run inbox reconcile on scheduled session -> unlocks search
      const inboxRes = (await host.toolRegistry.invokeTool(
        'recruit_channel_inbox',
        { platform: 'zhilian', mode: 'reconcile' },
        { sessionId: 'sched-1', isAutomatedTurn: true }
      )) as { ok: boolean }
      expect(inboxRes.ok).toBe(true)

      const allowedRes = (await host.toolRegistry.invokeTool(
        'recruit_channel_search',
        { platform: 'zhilian', jobId: 'J1', keyword: 'CNC' },
        { sessionId: 'sched-1', isAutomatedTurn: true }
      )) as { ok: boolean }
      expect(allowedRes.ok).toBe(true)
      expect(cliSearchCalls).toBe(1)

      // Interactive turn BEFORE inbox -> allowed with non-blocking inboxGuardWarning
      const interactiveRes = (await host.toolRegistry.invokeTool(
        'recruit_channel_search',
        { platform: 'zhilian', jobId: 'J1', keyword: 'CNC' },
        { sessionId: 'interactive-hr', isAutomatedTurn: false }
      )) as { ok: boolean; data: { inboxGuardWarning?: string } }
      expect(interactiveRes.ok).toBe(true)
      expect(interactiveRes.data.inboxGuardWarning).toContain('recruit_channel_inbox')
    } finally {
      host.dispose()
    }
  })

  it('autoMarkRead download guard blocks marking read when unanswered question remains in InboxReconcileStore', async () => {
    const dir = await makeTempDir('dsh-404-dlguard-')
    const store = new InboxReconcileStore({ workbenchDir: path.join(dir, '.workbench') })
    const summary = analyzeHistoryMessagesForReconcile('zhilian', {
      messages: [
        { id: 'm1', from: '888', time: Date.now() - 1000, text: '附件已发，请问这个岗位薪资多少？', type: 177 }
      ]
    })
    await store.recordHistoryInspection('zhilian', 'default', '888', summary)
    // Mark attachment as verified, leaving needs_reply unresolved if still flagged
    const markCalls: string[] = []
    const runner = new NodeCliRunner({
      recruitingSkillsPath: '/tmp/mock-skills',
      hrWorkspace: dir,
      autoMarkRead: true,
      executor: async ({ args }) => {
        if (args.includes('mark-read')) markCalls.push(args.join(' '))
        return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: { uid: '888' } }), stderr: '' }
      }
    })
    runner.setAutoMarkReadThreadGuard(async ({ platform, accountId, targetId }) => {
      const rec = await store.getThread(platform, accountId, targetId)
      if (rec && (rec.replyTriageState === 'needs_reply' || rec.replyTriageState === 'needs_download')) {
        return { allowed: false, reason: rec.replyTriageState }
      }
      return { allowed: true }
    })

    const dl = await runner.channelDownload('zhilian', { uid: '888', input: { attachmentIdText: 'att1' } })
    expect((dl.data?.autoMarkRead as { attempted: boolean; skippedReason?: string })).toMatchObject({
      attempted: false,
      skippedReason: 'pending_items_remain_in_thread'
    })
    expect(markCalls).toHaveLength(0)
  })

  it('non-destructive schedule.json migration preserves IDs, crons, paused status, Chuangan redlines, skips non-recruiting tasks, and is strictly idempotent', async () => {
    const dir = await makeTempDir('dsh-404-sched-')
    const schedPath = path.join(dir, 'schedule.json')
    const sampleDoc = {
      unit: 'global',
      global: { timezone: 'Asia/Shanghai' },
      tables: {
        tasks: {
          'task-zl-cnc': {
            createdAt: '2026-12-10T01:00:00Z',
            updatedAt: '2026-12-17T01:00:00Z',
            status: 'active',
            target: { kind: 'session', sessionId: 'sess-zl' },
            record: {
              id: 'task-zl-cnc',
              kind: 'cron',
              title: '智联 CNC 日间寻聘',
              scheduledAt: '0 9,11,14,16 * * 1-5',
              prompt: '【传感红线：严禁外发联系方式，严禁推未核验原件】请 @zhilian 在主账号推进 CNC 岗位寻源。'
            },
            involvedSessionIds: ['sess-zl'],
            lastDelivery: { at: '2026-12-17T09:00:00Z' },
            deliveryHistory: [{ at: '2026-12-17T09:00:00Z', ok: true }]
          },
          'task-boss-paused': {
            createdAt: '2026-12-10T01:00:00Z',
            updatedAt: '2026-12-17T01:00:00Z',
            status: 'paused',
            target: { kind: 'session', sessionId: 'sess-boss' },
            record: {
              id: 'task-boss-paused',
              kind: 'cron',
              title: 'BOSS 副号定时寻聘',
              scheduledAt: '30 9,15 * * 1-5',
              prompt: '请 @boss-limin 仅操作 slot-2 账号推进光学岗位。'
            },
            involvedSessionIds: ['sess-boss'],
            lastDelivery: null,
            deliveryHistory: []
          },
          'task-xs-commission': {
            createdAt: '2026-12-10T01:00:00Z',
            updatedAt: '2026-12-17T01:00:00Z',
            status: 'active',
            target: { kind: 'session', sessionId: 'sess-xs' },
            record: {
              id: 'task-xs-commission',
              kind: 'cron',
              title: '销售提成周报汇总',
              scheduledAt: '0 18 * * 5',
              prompt: '请 @xs 汇总本周销售提成核算结果。'
            },
            involvedSessionIds: ['sess-xs'],
            lastDelivery: null,
            deliveryHistory: []
          }
        }
      }
    }
    await fs.writeFile(schedPath, JSON.stringify(sampleDoc, null, 2), 'utf8')

    // Dry-run does not modify disk
    const dry = await migrateScheduleFile({ scheduleFile: schedPath, apply: false })
    expect(dry.changed).toBe(true)
    expect(dry.backupPath).toBeNull()
    expect(dry.migratedTaskIds).toEqual(['task-zl-cnc', 'task-boss-paused'])
    expect(dry.skippedTaskIds).toEqual(['task-xs-commission'])
    expect(await fs.readFile(schedPath, 'utf8')).toBe(JSON.stringify(sampleDoc, null, 2))

    // Apply writes atomically with 0600 backup & preserves all metadata + redlines
    const applied = await migrateScheduleFile({ scheduleFile: schedPath, apply: true })
    expect(applied.changed).toBe(true)
    expect(applied.backupPath).toBeTruthy()
    const bakStat = await fs.lstat(applied.backupPath!)
    if (process.platform !== 'win32') expect(bakStat.mode & 0o077).toBe(0)

    const migrated = JSON.parse(await fs.readFile(schedPath, 'utf8')) as typeof sampleDoc
    expect(migrated.tables.tasks['task-zl-cnc'].record.id).toBe('task-zl-cnc')
    expect(migrated.tables.tasks['task-zl-cnc'].record.scheduledAt).toBe('0 9,11,14,16 * * 1-5')
    expect(migrated.tables.tasks['task-zl-cnc'].deliveryHistory).toEqual(
      sampleDoc.tables.tasks['task-zl-cnc'].deliveryHistory
    )
    expect(migrated.tables.tasks['task-zl-cnc'].record.prompt).toContain(RECRUIT_ROUND_SOP_MARKER)
    expect(migrated.tables.tasks['task-zl-cnc'].record.prompt).toContain('【传感红线：严禁外发联系方式')
    expect(migrated.tables.tasks['task-boss-paused'].status).toBe('paused')
    expect(migrated.tables.tasks['task-boss-paused'].record.prompt).toContain('slot-2')
    expect(migrated.tables.tasks['task-xs-commission']).toEqual(
      sampleDoc.tables.tasks['task-xs-commission']
    )

    // Second apply is strictly idempotent (0 diff, no second backup)
    const second = await migrateScheduleFile({ scheduleFile: schedPath, apply: true })
    expect(second.changed).toBe(false)
    expect(second.backupPath).toBeNull()
    expect(second.alreadyMigratedTaskIds).toEqual(['task-zl-cnc', 'task-boss-paused'])

    // Pure function sanity check
    const pureRes = migrateScheduleDocument(migrated)
    expect(pureRes.changed).toBe(false)
  })

  it('Wave 2 Cross-Repo Parity: preserves Track 1 nextPageByOrigin / newOrChangedSessionIds / candidateState / latestMessageId, guards Date.parse("0"), and treats blocked exitCode=3 OUTBOUND_RESERVE_BUDGET_REACHED as non-risk', async () => {
    const dir = await makeTempDir('dsh-404-parity-')
    const ledger = await inspectLocalCandidateLedger('zhilian', dir)
    const { projected } = await projectCompactInboxOutputDetailed({
      platform: 'zhilian',
      workspaceDir: dir,
      ledgerIndex: ledger,
      rawData: {
        complete: false,
        hasMore: true,
        nextPageByOrigin: { candidateInitiated: 3 },
        newOrChangedSessionIds: ['sess_zl_p1'],
        items: [
          {
            sessionId: 'sess_zl_p1',
            uid: 'u_zl_p1',
            jobId: 'CC_J1',
            origin: 'recruiterInitiated',
            unreadCount: 1,
            name: 'Parity Cand',
            jobTitle: '光学工程师',
            resumeNumber: 'RN_P1',
            resumeLanguage: '1',
            lastSendTime: 0,
            lastSenderType: 'CANDIDATE',
            lastMessage: '已发送附件简历',
            hasAttachmentCard: true,
            candidateState: 'COMMUNICATING',
            latestMessageId: 'msg_9001',
            isNewOrChanged: true
          }
        ]
      }
    })
    expect(projected.hasMore).toBe(true)
    expect(projected.nextPageByOrigin).toEqual({ candidateInitiated: 3 })
    expect(projected.newOrChangedSessionIds).toEqual(['sess_zl_p1'])
    expect(projected.items[0]).toMatchObject({
      uid: 'u_zl_p1',
      candidateState: 'COMMUNICATING',
      latestMessageId: 'msg_9001',
      attachmentState: 'pending_download'
    })
    // Verify dsh-plugin projection retains all Track 1 parity metadata and item fields
    const dshOut = projectRecruitingInboxOutput(
      { ok: true, data: projected as unknown as Record<string, unknown> },
      { platform: 'zhilian' }
    ) as { data: Record<string, unknown> }
    expect(dshOut.data.hasMore).toBe(true)
    expect(dshOut.data.nextPageByOrigin).toEqual({ candidateInitiated: 3 })
    expect(dshOut.data.newOrChangedSessionIds).toEqual(['sess_zl_p1'])
    const first = (dshOut.data.items as Array<Record<string, unknown>>)[0]!
    expect(first.candidateState).toBe('COMMUNICATING')
    expect(first.latestMessageId).toBe('msg_9001')

    // Track 1 CLI emits status='blocked' + exitCode=3 for OUTBOUND_RESERVE_BUDGET_REACHED -> must stay non-risk protective_cooldown
    const blockedReserveSig = classifyPlatformSignal('liepin', 'OUTBOUND_RESERVE_BUDGET_REACHED', 3, {
      ok: false,
      status: 'blocked',
      retryPolicy: 'retry-later',
      error: {
        code: 'OUTBOUND_RESERVE_BUDGET_REACHED',
        message: '已达猎聘外发预留水位线（68/80）',
        details: {
          reason: 'outbound_reserve_1h',
          platform: 'LIEPIN',
          window: '1h',
          reserveThreshold: 68,
          hardLimit: 80,
          reservedForInbox: 12,
          isOutboundReserve: true,
          notRiskBlocked: true
        }
      }
    })
    expect(blockedReserveSig.code).toBe('OUTBOUND_RESERVE_BUDGET_REACHED')
    expect(blockedReserveSig.kind).toBe('business_error')
    expect(blockedReserveSig.category).toBe('business_error')
    expect(blockedReserveSig.isRiskBlocked).toBe(false)
    expect(blockedReserveSig.isAuthLost).toBe(false)
    expect(blockedReserveSig.chineseReason).toContain('非风控')

    // Partial INBOX_INCOMPLETE (exitCode=2, status='partial') on BOSS & Zhilian MUST load saved items & succeed with complete:false!
    const zlSavedFile = path.join(dir, 'zl-partial.json')
    await fs.writeFile(
      zlSavedFile,
      JSON.stringify({
        complete: false,
        hasMore: true,
        nextPageByOrigin: { candidateInitiated: 3 },
        items: [{ sessionId: 's_zl_part', uid: 'u_zl_part', unreadCount: 1, origin: 'recruiterInitiated' }]
      }),
      'utf8'
    )
    const partialRunner = new NodeCliRunner({
      recruitingSkillsPath: '/tmp/mock-skills',
      hrWorkspace: dir,
      executor: async ({ args }) => {
        if (args[0]?.includes('recruit-boss')) {
          const outIdx = args.indexOf('--out')
          if (outIdx >= 0 && args[outIdx + 1]) {
            await fs.mkdir(path.dirname(args[outIdx + 1]!), { recursive: true })
            await fs.writeFile(
              args[outIdx + 1]!,
              JSON.stringify({
                complete: false,
                source: 'contact-origin-index',
                unknownUnreadSessions: 12,
                nativeUnreadFallbackReason: 'UNREAD_JOB_SCOPE_MISMATCH',
                items: [{ sessionId: '777:0', uid: '777', friendSource: 0, origin: 'recruiterInitiated', unreadCount: null, lastMessage: '发送了附件简历' }]
              }),
              'utf8'
            )
          }
          return {
            exitCode: 2,
            stdout: JSON.stringify({
              ok: false,
              status: 'partial',
              data: { complete: false, unknownUnreadSessions: 12 },
              error: { code: 'INBOX_INCOMPLETE', message: 'unknownUnreadSessions' }
            }),
            stderr: ''
          }
        }
        return {
          exitCode: 2,
          stdout: JSON.stringify({
            ok: false,
            status: 'partial',
            data: { saved: zlSavedFile, complete: false, hasMore: true, nextPageByOrigin: { candidateInitiated: 3 } },
            error: { code: 'INBOX_INCOMPLETE', message: 'partial page cap' }
          }),
          stderr: ''
        }
      }
    })
    const bossPartRes = await partialRunner.channelInbox('boss', { incremental: true, workspaceDir: dir })
    expect(bossPartRes.ok).toBe(true)
    expect(bossPartRes.data?.partialInbox).toBe(true)
    expect(bossPartRes.data?.complete).toBe(false)
    expect(bossPartRes.data?.unknownUnreadSessions).toBe(12)
    expect(Array.isArray(bossPartRes.data?.items) && bossPartRes.data.items.length).toBe(1)

    const zlPartRes = await partialRunner.channelInbox('zhilian', { incremental: true, workspaceDir: dir })
    expect(zlPartRes.ok).toBe(true)
    expect(zlPartRes.data?.partialInbox).toBe(true)
    expect(zlPartRes.data?.hasMore).toBe(true)
    expect(zlPartRes.data?.nextPageByOrigin).toEqual({ candidateInitiated: 3 })
    expect(Array.isArray(zlPartRes.data?.items) && zlPartRes.data.items.length).toBe(1)

    // Schedule migration skips ended historical tasks while migrating active & paused recruiting tasks
    const endedDoc = {
      unit: 'global',
      global: {},
      tables: {
        tasks: {
          ended1: { status: 'ended', record: { id: 'ended1', title: '智联历史一次性任务', prompt: '@zhilian 补录' } },
          active1: { status: 'active', record: { id: 'active1', title: '智联日间寻聘', prompt: '@zhilian 寻源' } }
        }
      }
    }
    const endedPlan = migrateScheduleDocument(endedDoc)
    expect(endedPlan.migratedTaskIds).toEqual(['active1'])
    expect(endedPlan.skippedTaskIds).toEqual(['ended1'])

    // 0ms origin inference: when Zhilian conversations omit `origin`, greeted candidates in local SQLite become recruiterInitiated
    const zlDir2 = path.join(dir, '招聘档案', 'zhilian')
    await fs.mkdir(zlDir2, { recursive: true })
    const db2 = new DatabaseSync(path.join(zlDir2, 'zhilian-ledger.sqlite'))
    try {
      db2.exec(`CREATE TABLE action_events (uid TEXT, action TEXT, status TEXT, recorded_at TEXT);`)
      db2.prepare(`INSERT INTO action_events VALUES (?, ?, ?, ?)`).run('u_greeted_zl', 'greet', 'confirmed', '2026-12-17T10:00:00Z')
    } finally {
      db2.close()
    }
    const ledger2 = await inspectLocalCandidateLedger('zhilian', dir)
    const { projected: inferredProj } = await projectCompactInboxOutputDetailed({
      platform: 'zhilian',
      workspaceDir: dir,
      ledgerIndex: ledger2,
      rawData: {
        items: [
          { uid: 'u_cold_zl', unreadCount: 1, lastMessage: '您好' },
          { uid: 'u_greeted_zl', unreadCount: 1, lastMessage: '请问岗位薪资范围？' }
        ]
      }
    })
    expect(inferredProj.byOriginCounts).toEqual({ recruiterInitiated: 1, candidateInitiated: 0, unknown: 1 })
    expect(inferredProj.items[0]?.uid).toBe('u_greeted_zl')
    expect(inferredProj.items[0]?.origin).toBe('recruiterInitiated')
  })
})

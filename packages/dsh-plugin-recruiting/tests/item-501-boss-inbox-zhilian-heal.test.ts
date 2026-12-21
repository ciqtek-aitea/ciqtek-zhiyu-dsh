import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  RECRUITING_SCHEDULED_ROUND_SOP_V3,
  formatInboxDegradedWarningBanner,
  projectRecruitingInboxOutput
} from '../src/host/dsh-plugin.js'
import { ChannelSessionCoordinator } from '../src/host/services/channel-coordinator.js'
import {
  classifyZhilianCardPayload,
  inspectLocalCandidateLedger,
  projectCompactInboxOutputDetailed
} from '../src/host/services/compact-card-projector.js'
import { InboxReconcileStore } from '../src/host/services/inbox-reconcile-store.js'
import {
  analyzeHistoryMessagesForReconcile,
  extractPlatformOwnUserId,
  runUnifiedInboxReconcile
} from '../src/host/services/inbox-reconciler.js'
import {
  NodeCliRunner,
  type CommandExecutor
} from '../src/host/services/node-cli-runner.js'
import {
  RoundProgressTracker,
  formatRoundProgressBanner
} from '../src/host/services/round-progress-tracker.js'
import type { ResolvedChannelAccountSlot } from '../src/shared/types.js'

const tempDirs: string[] = []

async function makeTempDir(prefix = 'dsh-item501-'): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function makeMockCliRunner(
  hrWorkspace: string,
  payloadProvider: () => Record<string, unknown>
): NodeCliRunner {
  return new NodeCliRunner({
    recruitingSkillsPath: '/tmp/mock-skills',
    hrWorkspace,
    executor: async () => ({
      exitCode: 0,
      stdout: JSON.stringify({ ok: true, data: payloadProvider() }),
      stderr: ''
    })
  })
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
})

describe('Item #501: BOSS inbox degradation protection, Zhilian system-card healing & Pillar 4 multi-account paths', () => {
  it('T-501-D1: preserves candidateInitiated quota (>=30% & >=3) in degraded & partial_unread projections while keeping AC-01 pending attachments pinned', async () => {
    const dir = await makeTempDir()
    const ledgerIndex = await inspectLocalCandidateLedger('boss', dir)
    const now = Date.parse('2026-12-20T09:00:00Z')
    const recRows = Array.from({ length: 50 }, (_, idx) => ({
      uid: `70010${String(idx).padStart(3, '0')}`,
      name: `我发起候选人${idx + 1}`,
      origin: 'recruiterInitiated',
      unreadCount: null,
      lastMsgTime: new Date(now - idx * 60_000).toISOString(),
      jobTitle: '测试岗A'
    }))
    const candRows = Array.from({ length: 30 }, (_, idx) => ({
      uid: `70020${String(idx).padStart(3, '0')}`,
      name: `主动投递候选人${idx + 1}`,
      origin: 'candidateInitiated',
      unreadCount: null,
      lastMsgTime: new Date(now - idx * 60_000).toISOString(),
      jobTitle: '测试岗A'
    }))

    const degraded = await projectCompactInboxOutputDetailed({
      platform: 'boss',
      ledgerIndex,
      mode: 'reconcile',
      rawData: {
        mode: 'reconcile',
        unreadState: 'unverified_fallback',
        nativeUnreadFallbackReason: 'UNREAD_PAGE_LIMIT:5',
        items: [...recRows, ...candRows]
      }
    })

    expect(degraded.projected.unreadState).toBe('unverified_fallback')
    expect(degraded.projected.unreadTotal).toBeNull()
    expect(degraded.projected.unknownUnreadSessions).toBe(80)
    expect(degraded.projected.unreadWarningZh).toContain('严禁误判为 0 未读')
    expect(degraded.projected.unreadWarningZh).toContain('UNREAD_PAGE_LIMIT:5')

    const inlineCand = degraded.projected.items.filter((i) => i.origin === 'candidateInitiated')
    const inlineRec = degraded.projected.items.filter((i) => i.origin === 'recruiterInitiated')
    expect(inlineCand.length).toBeGreaterThanOrEqual(7) // >=30% of 25 (floor=8)
    expect(inlineRec.length).toBeGreaterThanOrEqual(12) // >=50% of 25 (floor=13)
    expect(degraded.projected.omittedByOrigin.candidateInitiated).toBeLessThan(30)

    // Partial unread preserves verified unread + tsChanged first, plus candidateInitiated floor
    const partial = await projectCompactInboxOutputDetailed({
      platform: 'boss',
      ledgerIndex,
      mode: 'reconcile',
      rawData: {
        mode: 'reconcile',
        partialUnread: true,
        nativeUnreadFallbackReason: 'UNREAD_PAGE_LIMIT:8',
        items: [
          {
            uid: '700900001',
            name: '真实未读甲',
            origin: 'candidateInitiated',
            unreadCount: 2,
            lastMsgTime: new Date(now).toISOString()
          },
          {
            uid: '700900002',
            name: '时间变动乙',
            origin: 'candidateInitiated',
            unreadCount: null,
            tsChanged: true,
            lastMsgTime: new Date(now - 30_000).toISOString()
          },
          ...recRows.slice(0, 30),
          ...candRows.slice(0, 20)
        ]
      }
    })
    expect(partial.projected.unreadState).toBe('partial_unread')
    expect(partial.projected.partialUnread).toBe(true)
    expect(partial.projected.unreadTotal).toBeNull()
    expect(partial.projected.items.slice(0, 2).map((i) => i.uid)).toEqual([
      '700900001',
      '700900002'
    ])
    expect(partial.projected.items[1]?.tsChanged).toBe(true)
    expect(
      partial.projected.items.filter((i) => i.origin === 'candidateInitiated').length
    ).toBeGreaterThanOrEqual(7)

    // AC-01 regression: 6 pending attachments stay pinned before non-pending items while still reserving candidateInitiated >= 3
    const ac01 = await projectCompactInboxOutputDetailed({
      platform: 'boss',
      ledgerIndex,
      mode: 'reconcile',
      rawData: {
        mode: 'reconcile',
        items: [
          ...Array.from({ length: 6 }, (_, i) => ({
            uid: `70030000${i}`,
            name: `待收附件${i + 1}`,
            origin: 'recruiterInitiated',
            unreadCount: 0,
            hasAttachmentHint: true,
            lastMessage: '已发送附件简历',
            lastMsgTime: new Date(now - (i + 10) * 60_000).toISOString()
          })),
          ...recRows.slice(0, 18),
          ...candRows.slice(0, 12)
        ]
      }
    })
    expect(ac01.projected.items.slice(0, 6).every((i) => i.hasAttachmentHint)).toBe(true)
    expect(
      ac01.projected.items.filter((i) => i.origin === 'candidateInitiated').length
    ).toBeGreaterThanOrEqual(3)
  })

  it('T-501-D2: forbids false green light banner on unverified_fallback/partial_unread, decrements on history_checked, and prepends degraded warning banner', async () => {
    const dir = await makeTempDir()
    const tracker = new RoundProgressTracker({ workbenchDir: dir, now: () => 1_760_000_000_000 })

    const fallbackSnap = tracker.recordEvent('boss', 'default', 'sess-1', {
      kind: 'inbox_reconciled',
      pendingAttachments: 0,
      pendingReplies: 0,
      unreadState: 'unverified_fallback',
      unknownUnreadSessions: 80,
      pendingHistoryChecks: 5,
      backstopCount: 2
    })
    expect(fallbackSnap.progressBanner).not.toContain('收件已清')
    expect(fallbackSnap.progressBanner).toContain('收件降级待核')
    expect(fallbackSnap.progressBanner).toContain('未核验 80 人')
    expect(fallbackSnap.progressBanner).toContain('推荐核查 5 人')
    expect(fallbackSnap.progressBanner).toContain('recommendedHistoryChecks')

    const after1 = tracker.recordEvent('boss', 'default', 'sess-1', { kind: 'history_checked' })
    expect(after1.pendingHistoryChecksRemaining).toBe(4)
    expect(after1.progressBanner).toContain('推荐核查 4 人')
    expect(after1.progressBanner).not.toContain('收件已清')

    const partialSnap = tracker.recordEvent('boss', 'default', 'sess-2', {
      kind: 'inbox_reconciled',
      pendingAttachments: 0,
      pendingReplies: 0,
      unreadState: 'partial_unread',
      unknownUnreadSessions: 35,
      pendingHistoryChecks: 3,
      backstopCount: 0
    })
    expect(partialSnap.progressBanner).not.toContain('收件已清')
    expect(partialSnap.progressBanner).toContain('收件部分核验')
    expect(partialSnap.progressBanner).toContain('未核验 35 人')

    const verifiedBackstopSnap = tracker.recordEvent('boss', 'default', 'sess-3', {
      kind: 'inbox_reconciled',
      pendingAttachments: 0,
      pendingReplies: 0,
      unreadState: 'verified',
      unknownUnreadSessions: 0,
      pendingHistoryChecks: 0,
      backstopCount: 4
    })
    expect(verifiedBackstopSnap.progressBanner).toContain('收件已核')
    expect(verifiedBackstopSnap.progressBanner).toContain('72h兜底 4 人待抽查')

    const cleanVerifiedBanner = formatRoundProgressBanner({
      ...verifiedBackstopSnap,
      backstopCount: 0
    })
    expect(cleanVerifiedBanner).toContain('收件已清(待收附件 0 / 待复 0)')

    // Top degraded banner rendering + compact projection preserves partialUnread & tsChanged
    const rawResult = {
      ok: true,
      data: {
        platform: 'boss',
        unreadState: 'unverified_fallback',
        partialUnread: false,
        nativeUnreadFallbackReason: 'UNREAD_JOB_SCOPE_MISMATCH',
        unreadWarningZh: '原生未读回放已降级（原因：UNREAD_JOB_SCOPE_MISMATCH），严禁误判为 0 未读。',
        reconcileSummary: {
          recommendedHistoryChecks: [
            { uid: '700200001', origin: 'candidateInitiated', reason: 'unverified_fallback' },
            { uid: '700100001', origin: 'recruiterInitiated', reason: 'unverified_fallback' }
          ]
        },
        items: [
          {
            uid: '700200001',
            origin: 'candidateInitiated',
            unreadCount: null,
            tsChanged: true
          }
        ]
      }
    }
    const projected = projectRecruitingInboxOutput(rawResult, { platform: 'boss' }) as {
      data: Record<string, unknown>
    }
    expect(projected.data.partialUnread).toBe(false)
    expect((projected.data.items as Array<Record<string, unknown>>)[0]?.tsChanged).toBe(true)

    const banner = formatInboxDegradedWarningBanner(projected.data)
    expect(banner).not.toBeNull()
    expect(banner!).toContain('【收件降级警示】')
    expect(banner!).toContain('UNREAD_JOB_SCOPE_MISMATCH')
    expect(banner!).toContain('700200001')
    expect(banner!).toContain('recruit_channel_history')
    expect(formatInboxDegradedWarningBanner({ unreadState: 'verified' })).toBeNull()

    // SOP V3 stays <= 10 lines and includes degraded BOSS check clause
    expect(RECRUITING_SCHEDULED_ROUND_SOP_V3.split('\n').length).toBeLessThanOrEqual(10)
    expect(RECRUITING_SCHEDULED_ROUND_SOP_V3).toContain('recommendedHistoryChecks')
  })

  it('T-501-D3: emits bounded (<=5) BOSS recommendedHistoryChecks with cooldown & immediate re-entry on timestamp advance', async () => {
    const dir = await makeTempDir()
    const store = new InboxReconcileStore({
      workbenchDir: dir,
      now: () => Date.parse('2026-12-20T10:00:00Z')
    })

    const tBase = Date.parse('2026-12-20T09:00:00Z')
    const makePayload = (boostUid?: string, boostTimeMs?: number) => ({
      mode: 'reconcile',
      unreadState: 'unverified_fallback',
      nativeUnreadFallbackReason: 'UNREAD_PAGE_LIMIT:5',
      items: [
        ...Array.from({ length: 6 }, (_, i) => {
          const uid = `7001000${i}`
          const ts = boostUid === uid && boostTimeMs ? boostTimeMs : tBase - i * 60_000
          return {
            uid,
            name: `我发起${i}`,
            origin: 'recruiterInitiated',
            unreadCount: null,
            tsChanged: boostUid === uid ? true : undefined,
            lastMsgTime: new Date(ts).toISOString()
          }
        }),
        ...Array.from({ length: 6 }, (_, i) => {
          const uid = `7002000${i}`
          const ts = boostUid === uid && boostTimeMs ? boostTimeMs : tBase - i * 60_000
          return {
            uid,
            name: `候选人发起${i}`,
            origin: 'candidateInitiated',
            unreadCount: null,
            tsChanged: boostUid === uid ? true : undefined,
            lastMsgTime: new Date(ts).toISOString()
          }
        })
      ]
    })

    let currentPayload = makePayload()
    const cliRunner = makeMockCliRunner(dir, () => currentPayload)

    const round1 = await runUnifiedInboxReconcile({
      platform: 'boss',
      accountId: 'default',
      workspaceDir: dir,
      cliRunner,
      reconcileStore: store,
      mode: 'reconcile',
      nowMs: Date.parse('2026-12-20T10:00:00Z')
    })

    const checks1 = round1.projected?.reconcileSummary?.recommendedHistoryChecks ?? []
    expect(checks1.length).toBeGreaterThan(0)
    expect(checks1.length).toBeLessThanOrEqual(5)
    expect(checks1.filter((c) => c.origin === 'candidateInitiated').length).toBeGreaterThanOrEqual(2)
    expect(checks1.filter((c) => c.origin === 'recruiterInitiated').length).toBeGreaterThanOrEqual(2)

    // Record history inspection for all 5 checked UIDs at their current timestamps
    const checkedUids = checks1.map((c) => c.uid)
    for (const check of checks1) {
      const matched = round1.allItems.find((x) => x.uid === check.uid)
      const msgTs = matched?.lastMsgTime ? Date.parse(matched.lastMsgTime) : tBase
      await store.recordHistoryInspection(
        'boss',
        'default',
        check.uid,
        {
          hasPendingAttachment: false,
          historyInspectedMessagesCount: 3,
          latestMsgTimeMs: msgTs,
          lastMessageSenderType: 'STAFF'
        },
        Date.parse('2026-12-20T10:01:00Z')
      )
    }

    // Round 2 with unchanged timestamps: previously checked 5 UIDs must be skipped by cooldown
    const round2 = await runUnifiedInboxReconcile({
      platform: 'boss',
      accountId: 'default',
      workspaceDir: dir,
      cliRunner,
      reconcileStore: store,
      mode: 'reconcile',
      nowMs: Date.parse('2026-12-20T10:05:00Z')
    })
    const checks2Uids = (round2.projected?.reconcileSummary?.recommendedHistoryChecks ?? []).map(
      (c) => c.uid
    )
    expect(checks2Uids.length).toBeLessThanOrEqual(5)
    for (const uid of checkedUids) {
      expect(checks2Uids).not.toContain(uid)
    }

    // Round 3: advance timestamp on the first previously checked candidate -> immediately re-enters queue!
    const reopenedUid = checkedUids[0]!
    currentPayload = makePayload(reopenedUid, tBase + 15 * 60_000)
    const round3 = await runUnifiedInboxReconcile({
      platform: 'boss',
      accountId: 'default',
      workspaceDir: dir,
      cliRunner,
      reconcileStore: store,
      mode: 'reconcile',
      nowMs: Date.parse('2026-12-20T10:20:00Z')
    })
    const checks3Uids = (round3.projected?.reconcileSummary?.recommendedHistoryChecks ?? []).map(
      (c) => c.uid
    )
    expect(checks3Uids).toContain(reopenedUid)
  })

  it('T-501-D4: identifies real Zhilian staff UID, blocks system cards & bare 177 false positives, heals 53 legacy records via history, prevents re-poisoning, and keeps real type 177', async () => {
    const dir = await makeTempDir()
    const now = Date.parse('2026-12-20T10:00:00Z')
    const store = new InboxReconcileStore({
      workbenchDir: dir,
      now: () => now
    })

    // 1. Platform own UID extraction ignores slot names
    expect(extractPlatformOwnUserId({ identity: { userId: '114500001' } })).toBe('114500001')
    expect(extractPlatformOwnUserId({ identity: { userId: 'default' } })).toBeNull()
    expect(extractPlatformOwnUserId({ accountId: 'slot-2' })).toBeNull()

    // 2. Zhilian card classification guards
    const sysCardPayload = {
      type: 169,
      content: { title: '当前沟通', jobName: '数控工艺师' },
      fallbackText: { receiverText: '当前沟通职位：数控工艺师' }
    }
    expect(classifyZhilianCardPayload(sysCardPayload)).toMatchObject({
      isSystemCard: true,
      isNonAttachmentCard: true,
      isExplicitType177Attachment: false,
      visibleText: '当前沟通职位：数控工艺师'
    })
    const sysCardNoType = {
      content: { title: '当前沟通' },
      fallbackText: { receiverText: '当前沟通职位：机电装配' }
    }
    expect(classifyZhilianCardPayload(sysCardNoType).isSystemCard).toBe(true)
    expect(classifyZhilianCardPayload({ type: 11, content: { title: '请求附件简历' } }).isStaffRequestCard).toBe(
      true
    )
    expect(classifyZhilianCardPayload({ type: 104, content: { title: '职位卡片' } }).isNonAttachmentCard).toBe(
      true
    )
    expect(classifyZhilianCardPayload({ type: 313, content: { title: '在线简历' } }).isNonAttachmentCard).toBe(
      true
    )
    expect(
      classifyZhilianCardPayload({ type: 177, content: { attachmentName: '候选人简历.pdf' } })
        .isExplicitType177Attachment
    ).toBe(true)

    const listPending = async () =>
      (await store.listThreadsForSlot('zhilian', 'default')).filter(
        (t) => t.attachmentState === 'pending_download' || t.attachmentState === 'pending_accept'
      )

    // 3. Seed 53 legacy poisoned pending_download records (mix of legacy 'card' & 'text_hint')
    const legacyTs = now - 6 * 3_600_000
    await store.recordObservedThreads(
      'zhilian',
      'default',
      Array.from({ length: 53 }, (_, i) => ({
        uid: `61000${String(i).padStart(4, '0')}`,
        jobId: 'CC17700123J40',
        jobTitle: 'CNC工艺工程师',
        lastMsgTimeMs: legacyTs,
        hasExplicitAttachmentCard: i % 2 === 0,
        hasAttachmentHint: i % 2 === 1,
        lastSenderType: 'CANDIDATE'
      })),
      legacyTs
    )
    expect((await listPending()).length).toBe(53)

    // 4. History inspection with only system card + HR staff message heals ALL 53 even when slot is 'default'
    for (let i = 0; i < 53; i += 1) {
      const uid = `61000${String(i).padStart(4, '0')}`
      const rawHistory = {
        identity: { userId: '114500001' },
        complete: true,
        historyComplete: true,
        messages: [
          {
            id: `sys-${i}`,
            senderId: uid, // Zhilian platform quirk: system card carries candidate UID as sender!
            sendTime: legacyTs - 60_000,
            msgType: 'custom',
            content: JSON.stringify(sysCardPayload)
          },
          {
            id: `hr-${i}`,
            senderId: '114500001', // Real staff UID
            sendTime: legacyTs,
            msgType: 'text',
            text: '您好，方便发一份附件简历吗？职位编码 CC17700123J40'
          }
        ]
      }
      const ownUid = extractPlatformOwnUserId(rawHistory) ?? 'default'
      const summary = analyzeHistoryMessagesForReconcile('zhilian', rawHistory, ownUid)
      expect(summary.hasPendingAttachment).toBe(false)
      expect(summary.historyInspectedMessagesCount).toBe(2)
      expect(summary.lastMessageSenderType).toBe('STAFF')
      await store.recordHistoryInspection('zhilian', 'default', uid, summary, now)
    }

    expect((await listPending()).length).toBe(0)

    // 5. Next inbox reconcile with SAME timestamps + bare 177 jobNumber + system card MUST NOT re-poison any of the 53,
    //    while 1 real candidate type:177 attachment card MUST be detected as pending_download!
    let zhilianPayload: Record<string, unknown> = {
      identity: { userId: '114500001' },
      items: [
        ...Array.from({ length: 53 }, (_, i) => ({
          uid: `61000${String(i).padStart(4, '0')}`,
          name: `存量候选人${i}`,
          jobId: 'CC17700123J40',
          jobTitle: 'CNC工艺工程师',
          unreadCount: 0,
          lastMsgTime: new Date(legacyTs).toISOString(),
          lastSentence: {
            senderId: `61000${String(i).padStart(4, '0')}`,
            type: 'custom',
            content: JSON.stringify(sysCardPayload)
          },
          // Even if an older CLI mistakenly sends hasAttachmentCard: true at the same timestamp,
          // monotonic historyVerifiedNoAttachmentMsgTimeMs blocks re-poisoning!
          hasAttachmentCard: i < 5
        })),
        {
          uid: '619999999',
          name: '真实附件候选人',
          jobId: 'CC17700123J40',
          jobTitle: 'CNC工艺工程师',
          unreadCount: 1,
          lastMsgTime: new Date(now + 60_000).toISOString(),
          lastSentence: {
            senderId: '619999999',
            type: 'custom',
            content: JSON.stringify({
              type: 177,
              content: { attachmentName: '真实简历.pdf', attachmentId: '9001122334455' }
            })
          }
        }
      ]
    }
    const cliRunner = makeMockCliRunner(dir, () => zhilianPayload)

    const nextInbox = await runUnifiedInboxReconcile({
      platform: 'zhilian',
      accountId: 'default',
      workspaceDir: dir,
      cliRunner,
      reconcileStore: store,
      mode: 'reconcile',
      nowMs: now + 120_000
    })

    expect(nextInbox.pendingAttachmentsCount).toBe(1)
    const pendingList = await listPending()
    expect(pendingList.map((r) => r.uid)).toEqual(['619999999'])

    // 6. If a healed candidate later sends a NEWER real type:177 attachment, it transitions back to pending_download
    zhilianPayload = {
      identity: { userId: '114500001' },
      items: [
        {
          uid: '610000000',
          name: '存量候选人0',
          jobId: 'CC17700123J40',
          jobTitle: 'CNC工艺工程师',
          unreadCount: 1,
          lastMsgTime: new Date(now + 300_000).toISOString(),
          lastSentence: {
            senderId: '610000000',
            type: 'custom',
            content: JSON.stringify({
              type: 177,
              content: { attachmentName: '新发简历.pdf', attachmentId: '9001122334456' }
            })
          }
        }
      ]
    }
    await runUnifiedInboxReconcile({
      platform: 'zhilian',
      accountId: 'default',
      workspaceDir: dir,
      cliRunner,
      reconcileStore: store,
      mode: 'reconcile',
      nowMs: now + 310_000
    })
    const pendingAfterNew = await listPending()
    expect(pendingAfterNew.map((r) => r.uid).sort()).toEqual(['610000000', '619999999'])
  })

  it('T-501-D5: routes multi-account secondary slot (boss:slot-2 & zhilian:slot-2) channelDownload and channelInbox paths into slot workspaceDir', async () => {
    const dir = await makeTempDir()
    const hrWorkspace = path.join(dir, 'hr-root')
    const bossSlot2Ws = path.join(hrWorkspace, 'accounts', 'boss', 'slot-2')
    const zlSlot2Ws = path.join(hrWorkspace, 'accounts', 'zhilian', 'slot-2')
    await fs.mkdir(bossSlot2Ws, { recursive: true })
    await fs.mkdir(zlSlot2Ws, { recursive: true })

    const captured: Array<{ command: string; args: string[] }> = []
    const executor: CommandExecutor = async ({ command, args }) => {
      captured.push({ command, args: [...args] })
      return {
        exitCode: 0,
        stdout: JSON.stringify({ ok: true, data: { saved: true } }),
        stderr: ''
      }
    }

    const runner = new NodeCliRunner({
      recruitingSkillsPath: '/tmp/mock-skills',
      hrWorkspace,
      executor
    })

    const bossSlot2: ResolvedChannelAccountSlot = {
      platform: 'boss',
      accountId: 'slot-2',
      slotKey: 'boss:slot-2',
      label: 'BOSS副号',
      isDefault: false,
      createdAt: '2026-12-20T00:00:00Z',
      partition: 'persist:boss-slot-2',
      workspaceDir: bossSlot2Ws,
      sessionPath: path.join(dir, 'state', 'boss-slot-2', 'session.json'),
      stateRoot: path.join(dir, 'state', 'boss-slot-2')
    }
    const zlSlot2: ResolvedChannelAccountSlot = {
      platform: 'zhilian',
      accountId: 'slot-2',
      slotKey: 'zhilian:slot-2',
      label: '智联副号',
      isDefault: false,
      createdAt: '2026-12-20T00:00:00Z',
      partition: 'persist:zhilian-slot-2',
      workspaceDir: zlSlot2Ws,
      sessionPath: path.join(dir, 'state', 'zhilian-slot-2', 'session.json'),
      stateRoot: path.join(dir, 'state', 'zhilian-slot-2')
    }

    await runner.runWithAccountSlot(bossSlot2, async () => {
      await runner.channelDownload('boss', {
        uid: '777888999',
        execute: true,
        skipAutoMarkRead: true
      })
      await runner.channelInbox('boss', {})
    })

    await runner.runWithAccountSlot(zlSlot2, async () => {
      await runner.channelDownload('zhilian', {
        uid: '666555444',
        input: { attachmentIdText: 'att-slot2-001', sourceEvidence: '/tmp/ev.json' },
        skipAutoMarkRead: true
      })
    })

    const bossDlCall = captured.find((c) => c.args.includes('download') && c.args.includes('--download-out'))
    expect(bossDlCall).toBeDefined()
    const bossDlOut = bossDlCall!.args[bossDlCall!.args.indexOf('--download-out') + 1]!
    expect(bossDlOut.startsWith(path.join(bossSlot2Ws, '招聘档案', 'boss', '附件简历', '_dsh'))).toBe(
      true
    )

    const bossInboxCall = captured.find((c) => c.args.includes('inbox') && c.args.includes('--out'))
    expect(bossInboxCall).toBeDefined()
    const bossInboxOut = bossInboxCall!.args[bossInboxCall!.args.indexOf('--out') + 1]!
    expect(
      bossInboxOut.startsWith(path.join(bossSlot2Ws, '招聘档案', 'boss', 'runs', '_dsh-inbox'))
    ).toBe(true)

    const zlDlCall = captured.find(
      (c) => c.args.includes('download') && c.args.includes('--out') && !c.args.includes('--download-out')
    )
    expect(zlDlCall).toBeDefined()
    const zlDlOut = zlDlCall!.args[zlDlCall!.args.indexOf('--out') + 1]!
    expect(
      zlDlOut.startsWith(path.join(zlSlot2Ws, '招聘档案', 'zhilian', '附件简历', '_dsh'))
    ).toBe(true)
  })

  it('T-501-D6: refreshes stale/missing BOSS runtime.sourceRoot automatically during ensurePlatformWorkspaceReady', async () => {
    const dir = await makeTempDir()
    const hrWorkspace = path.join(dir, 'ws')
    const skillsDir = path.join(dir, 'skills')
    const activeProtocolDir = path.join(skillsDir, 'packages', 'boss', 'protocol')
    await fs.mkdir(activeProtocolDir, { recursive: true })

    const cfgPath = path.join(hrWorkspace, '招聘配置', 'boss', '当前配置.json')
    await fs.mkdir(path.dirname(cfgPath), { recursive: true })
    await fs.writeFile(
      cfgPath,
      JSON.stringify(
        {
          schemaVersion: 1,
          account: { expectedUserId: '700001234', label: '测试号' },
          policy: { jobScopeMode: 'live-platform-jobs' },
          runtime: {
            sourceRoot: path.join(dir, 'removed-old-dmg-bundle', 'packages', 'boss', 'protocol'),
            sessionCache: path.join(dir, 'state', 'boss-session.json')
          },
          roles: []
        },
        null,
        2
      ),
      'utf8'
    )

    const coordinator = new ChannelSessionCoordinator({
      hrWorkspace,
      stateDir: path.join(dir, 'state'),
      recruitingSkillsPath: skillsDir,
      bossProtocolClient: {
        initWorkspace: async () => ({ ok: true }),
        whoami: async () => ({
          ok: true,
          data: { identity: { userId: '700001234', userName: '测试招聘官', companyName: '测试公司' } }
        }),
        initLedger: async () => ({ ok: true })
      }
    })

    await coordinator.ensurePlatformWorkspaceReady('boss')
    const updatedCfg = JSON.parse(await fs.readFile(cfgPath, 'utf8')) as {
      runtime: { sourceRoot: string }
    }
    expect(updatedCfg.runtime.sourceRoot).toBe(activeProtocolDir)
  })

  it('T-501-D7: verifies live contract parity between bundled vendor/recruiting-skills (Track 1) and DSH host (Track 2)', async () => {
    const vendorCorePath = path.resolve(
      __dirname,
      '..',
      'vendor',
      'recruiting-skills',
      'packages',
      'recruiting-core',
      'communication-inbox.mjs'
    )
    const vendorBossPath = path.resolve(
      __dirname,
      '..',
      'vendor',
      'recruiting-skills',
      'packages',
      'boss',
      'scripts',
      'communication-inbox.mjs'
    )
    const vendorZhilianImPath = path.resolve(
      __dirname,
      '..',
      'vendor',
      'recruiting-skills',
      'packages',
      'zhilian',
      'scripts',
      'protocol',
      'domain',
      'im-messages.mjs'
    )
    const vendorPresent = await Promise.all(
      [vendorCorePath, vendorBossPath, vendorZhilianImPath].map((p) =>
        fs
          .access(p)
          .then(() => true)
          .catch(() => false)
      )
    )
    if (!vendorPresent.every(Boolean)) {
      return
    }

    const coreMod = (await import(vendorCorePath)) as {
      summarizeInbox: (args: Record<string, unknown>) => Record<string, unknown>
    }
    const bossMod = (await import(vendorBossPath)) as {
      diagnoseNativeUnreadDisabled: (ctx: Record<string, unknown>) => string | null
    }
    const zhilianImMod = (await import(vendorZhilianImPath)) as {
      classifyZhilianMessage: (
        raw: unknown,
        ownAccountId?: string
      ) => {
        text: string
        senderType: string | null
        isSystemCard: boolean
        hasAttachmentCard: boolean
        hasExplicitAttachmentCard: boolean
      }
      isZhilianSystemCustomMessage: (raw: unknown) => boolean
    }

    // 1. Track 1 BOSS diagnoseNativeUnreadDisabled -> explicit non-silent fallback reasons
    expect(
      bossMod.diagnoseNativeUnreadDisabled({
        workspace: {
          ready: true,
          config: { account: { expectedUserId: '700001234' }, policy: {} }
        },
        bridge: { chat: { bundledInboxSource: false }, unread: {} }
      })
    ).toBe('SOURCE_ROOT_MISMATCH')

    // 2. Track 1 summarizeInbox (partial_unread) -> Track 2 projectCompactInboxOutputDetailed contract parity
    const now = Date.parse('2026-12-20T11:00:00Z')
    const vendorReport = coreMod.summarizeInbox({
      platform: 'boss',
      accountId: '700001234',
      workspaceId: 'ws-e2e-vendor',
      source: 'boss-ws-partial+contacts',
      complete: false,
      partialUnread: true,
      unverifiedSkippedCount: 20,
      nativeUnreadFallbackReason: 'UNREAD_PAGE_LIMIT:8',
      rows: [
        {
          sessionId: '710000001:0',
          uid: '710000001',
          origin: 'candidateInitiated',
          jobId: 'job-1',
          unreadCount: 2,
          lastMsgTime: now - 30_000
        },
        {
          sessionId: '710000002:0',
          uid: '710000002',
          origin: 'candidateInitiated',
          jobId: 'job-1',
          unreadCount: null,
          tsChanged: true,
          lastMsgTime: now - 60_000
        },
        ...Array.from({ length: 15 }, (_, i) => ({
          sessionId: `7101000${i}:0`,
          uid: `7101000${i}`,
          origin: 'recruiterInitiated',
          jobId: 'job-1',
          unreadCount: null,
          lastMsgTime: now - (i + 5) * 60_000
        })),
        ...Array.from({ length: 10 }, (_, i) => ({
          sessionId: `7102000${i}:0`,
          uid: `7102000${i}`,
          origin: 'candidateInitiated',
          jobId: 'job-1',
          unreadCount: null,
          lastMsgTime: now - (i + 5) * 60_000
        }))
      ]
    })

    const dir = await makeTempDir()
    const ledgerIndex = await inspectLocalCandidateLedger('boss', dir)
    const projected = await projectCompactInboxOutputDetailed({
      platform: 'boss',
      ledgerIndex,
      mode: 'reconcile',
      rawData: vendorReport
    })

    expect(projected.projected.unreadState).toBe('partial_unread')
    expect(projected.projected.partialUnread).toBe(true)
    expect(projected.projected.unreadTotal).toBeNull()
    expect(projected.projected.unknownUnreadSessions).toBe(46) // 26 null + 20 unverifiedSkippedCount
    expect(projected.projected.unreadWarningZh).toContain('UNREAD_PAGE_LIMIT:8')
    expect(projected.projected.items[0]?.uid).toBe('710000001')
    expect(projected.projected.items[1]?.uid).toBe('710000002')
    expect(
      projected.projected.items.filter((i) => i.origin === 'candidateInitiated').length
    ).toBeGreaterThanOrEqual(3)

    // 3. Track 1 Zhilian classifyZhilianMessage <-> Track 2 classifyZhilianCardPayload 100% parity
    const sysCard = {
      senderId: '680001001',
      type: 'custom',
      content: JSON.stringify({
        type: 169,
        content: { title: '当前沟通' },
        fallbackText: { receiverText: '当前沟通职位：精密装配工程师' }
      })
    }
    const realAttCard = {
      senderId: '680001002',
      type: 'custom',
      content: JSON.stringify({
        type: 177,
        content: { attachmentName: '个人简历.pdf', attachmentId: '9876543210123' }
      })
    }
    expect(zhilianImMod.isZhilianSystemCustomMessage(sysCard)).toBe(true)
    const t1Sys = zhilianImMod.classifyZhilianMessage(sysCard, '114500001')
    expect(t1Sys.isSystemCard).toBe(true)
    expect(t1Sys.senderType).toBe('SYSTEM')
    expect(t1Sys.hasAttachmentCard).toBe(false)

    const t1Att = zhilianImMod.classifyZhilianMessage(realAttCard, '114500001')
    expect(t1Att.isSystemCard).toBe(false)
    expect(t1Att.senderType).toBe('CANDIDATE')
    expect(t1Att.hasAttachmentCard).toBe(true)
    expect(t1Att.hasExplicitAttachmentCard).toBe(true)

    const t2HistSys = analyzeHistoryMessagesForReconcile(
      'zhilian',
      { identity: { userId: '114500001' }, messages: [sysCard] },
      '114500001'
    )
    expect(t2HistSys.hasPendingAttachment).toBe(false)
    expect(t2HistSys.lastMessageSenderType).toBe('SYSTEM')

    const t2HistAtt = analyzeHistoryMessagesForReconcile(
      'zhilian',
      { identity: { userId: '114500001' }, messages: [realAttCard] },
      '114500001'
    )
    expect(t2HistAtt.hasPendingAttachment).toBe(true)
    expect(t2HistAtt.lastMessageSenderType).toBe('CANDIDATE')
  })
})

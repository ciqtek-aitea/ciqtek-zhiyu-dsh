import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createRecruitingHostPlugin } from '../src/host/index.js'
import {
  buildRecruitingSystemPrompt,
  projectRecruitingInboxOutput
} from '../src/host/dsh-plugin.js'
import { NodeCliRunner } from '../src/host/services/node-cli-runner.js'
import { redactRoleToolDiagnostics } from '../src/host/services/role-tool-profile.js'

const tempDirs: string[] = []

async function makeTempDir(prefix = 'item558-sec67 '): Promise<string> {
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

async function syncZhilian(host: ReturnType<typeof createRecruitingHostPlugin>, account = 'default') {
  await host.coordinator.syncFromBrowserSnapshot(
    'zhilian',
    {
      url: 'https://rd6.zhaopin.com/app/index',
      userAgent: 'Mozilla/5.0 Chrome/134.0',
      cookies: ['rt', 'at'].map((name) => ({
        name,
        value: `fake-${name}-${account}`,
        domain: '.zhaopin.com',
        path: '/'
      }))
    },
    account
  )
}

describe('Item #558 Sections 6 & 7: Zhilian real attachment protection, deliveryConfirmed boundary, search cache, long IDs, CST & health redaction', () => {
  it('protects real 177 cards (with fallbackText / native object / incomplete / failed), legacy timestamp-only records, concurrent writes, partial review metadata, and fresh gate', async () => {
    const root = await makeTempDir()
    const ts = Date.now() - 30_000
    let payload: Record<string, unknown> = {}
    let hold: Promise<void> | null = null
    let arrive: (() => void) | null = null
    const seenArgs: string[][] = []

    const host = createRecruitingHostPlugin({
      hrWorkspace: root,
      platformStateRoot: path.join(root, 'state'),
      recruitingSkillsPath: path.join(root, 'dummy-skills'),
      secretStoreOptions: { mode: 'memory' },
      skipMobileBridge: true,
      isPidAlive: () => false,
      sleep: async () => {},
      cliExecutor: async ({ args }) => {
        seenArgs.push(args.slice(1))
        const cmd = args[1]
        if (cmd === 'history' && hold && arrive) {
          arrive()
          await hold
        }
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            ok: true,
            data: ['inbox', 'conversations', 'history'].includes(cmd ?? '') ? payload : {}
          }),
          stderr: ''
        }
      }
    })
    try {
      await syncZhilian(host)
      const cardObj = {
        attachmentIdText: '923456789123456789',
        resumeNumber: 'RN1',
        fileName: 'sim.pdf',
        jobNumber: 'J1',
        language: '1'
      }

      // 1. Native 177 with fallbackText placeholder & native object 177 & failed/incomplete 177
      payload = {
        identity: { userId: '900' },
        items: [
          {
            uid: '701',
            sessionId: 's701',
            lastMsgTime: new Date(ts).toISOString(),
            unreadCount: 1,
            lastSentence: {
              type: 'custom',
              senderId: '701',
              from: '701',
              to: '900',
              time: ts,
              idServer: 'm1',
              content: JSON.stringify({
                type: 177,
                content: cardObj,
                fallbackText: { receiverText: '当前版本不支持显示该内容' }
              })
            }
          },
          {
            uid: '702',
            sessionId: 's702',
            lastMsgTime: new Date(ts).toISOString(),
            unreadCount: 1,
            lastSentence: {
              type: 177,
              senderId: '702',
              from: '702',
              to: '900',
              time: ts,
              idServer: 'm2',
              content: cardObj
            }
          },
          {
            uid: '703',
            sessionId: 's703',
            lastMsgTime: new Date(ts).toISOString(),
            unreadCount: 1,
            lastSentence: {
              type: 'custom',
              senderId: '703',
              from: '703',
              to: '900',
              time: ts,
              idServer: 'm3',
              status: 'failed',
              content: JSON.stringify({ type: 177, content: cardObj })
            }
          }
        ]
      }
      await host.toolRegistry.invokeTool('recruit_channel_inbox', {
        platform: 'zhilian',
        account: 'default',
        mode: 'incremental',
        pendingUserIds: ['701', '702'],
        maxPages: 2
      })
      const inboxArgs = seenArgs.find((a) => a[0] === 'inbox') ?? []
      expect(inboxArgs).toContain('--pending-user-ids')
      expect(inboxArgs).toContain('--max-pages')

      const t701 = await host.inboxReconcileStore.getThread('zhilian', 'default', '701')
      const t702 = await host.inboxReconcileStore.getThread('zhilian', 'default', '702')
      const t703 = await host.inboxReconcileStore.getThread('zhilian', 'default', '703')
      expect(t701?.attachmentState).toBe('pending_download')
      expect(t701?.attachmentEvidence).toBe('card')
      expect(t702?.attachmentState).toBe('pending_download')
      expect(t702?.attachmentEvidence).toBe('card')
      expect(t703?.attachmentState).toBe('pending_download')
      expect(t703?.attachmentVerificationRequired).toBe(true)

      // 2. Target uid conflict rejected at 0-CLI
      seenArgs.length = 0
      const conflictHist = await host.toolRegistry.invokeTool('recruit_channel_history', {
        platform: 'zhilian',
        account: 'default',
        uid: '701',
        input: { userId: '999' }
      })
      expect(conflictHist.ok).toBe(false)
      expect(conflictHist.errorCode).toBe('TARGET_UID_CONFLICT')
      expect(seenArgs.length).toBe(0)

      // 3. Concurrent strong 177 card arrival protected by pre-read expectedRecordVersion
      let releaseHold!: () => void
      hold = new Promise<void>((resolve) => {
        releaseHold = resolve
      })
      const arrived = new Promise<void>((resolve) => {
        arrive = resolve
      })
      payload = {
        identity: { userId: '900' },
        sessionId: 's820',
        complete: true,
        historyComplete: true,
        negativeSelfHealAllowed: true,
        messages: [
          {
            idServer: 'm820',
            time: ts,
            sessionId: 's820',
            from: '820',
            to: '900',
            type: 'text',
            text: '在线简历'
          }
        ]
      }
      const pendingHist = host.toolRegistry.invokeTool('recruit_channel_history', {
        platform: 'zhilian',
        account: 'default',
        uid: '820',
        sessionId: 's820'
      })
      await arrived
      await host.inboxReconcileStore.recordObservedThreads('zhilian', 'default', [
        {
          uid: '820',
          sessionId: 's820',
          lastMsgTimeMs: ts,
          lastMsgId: 'm820',
          hasExplicitAttachmentCard: true,
          lastMessageFingerprint: 'NEW_CARD_FP',
          lastSenderType: 'CANDIDATE'
        }
      ])
      releaseHold()
      await pendingHist
      hold = null
      const t820 = await host.inboxReconcileStore.getThread('zhilian', 'default', '820')
      expect(t820?.attachmentState).toBe('pending_download')
      expect(t820?.attachmentEvidence).toBe('card')
      expect(t820?.lastMessageFingerprint).toBe('NEW_CARD_FP')

      // 4. Partial reconcile MUST NOT mark roundProgressTracker fresh or strip review metadata on wire
      payload = {
        partial: true,
        complete: false,
        hasMore: true,
        code: 'COMMUNICATION_REVIEW_REQUIRED',
        report: 'runs/review-report.json',
        pendingEvidence: [{ reason: 'failed' }],
        items: [
          {
            uid: '773',
            sessionId: 's773',
            lastMessage: 'hello',
            reviewAction: 'VERIFY_SESSION',
            lastMsgTime: new Date().toISOString(),
            lastSenderType: 'CANDIDATE',
            unreadCount: 1
          },
          {
            uid: '774',
            sessionId: 's774',
            lastMessage: 'hello',
            reviewAction: 'VERIFY_ATTACHMENT',
            lastMsgTime: new Date().toISOString(),
            lastSenderType: 'SYSTEM',
            unreadCount: 1
          }
        ]
      }
      const schedOpts = {
        isAutomatedTurn: true,
        deliveryId: 'del-sec6',
        sessionId: 'sess-sec6',
        deliveryStartedAtMs: Date.now()
      }
      const partialInbox = await host.toolRegistry.invokeTool(
        'recruit_channel_inbox',
        { platform: 'zhilian', account: 'default', mode: 'reconcile' },
        schedOpts
      )
      expect(partialInbox.ok).toBe(true)
      expect((partialInbox.data as Record<string, unknown>).complete).toBe(false)
      expect((partialInbox.data as Record<string, unknown>).partial).toBe(true)
      expect(host.roundProgressTracker.isInboxReconcileFresh('zhilian', 'default', 'sess-sec6')).toBe(false)
      const projectedWire = projectRecruitingInboxOutput(
        partialInbox as unknown as Record<string, never>,
        { platform: 'zhilian' }
      ) as Record<string, unknown>
      const wireJson = JSON.stringify(projectedWire)
      expect(wireJson).toContain('VERIFY_SESSION')
      expect(wireJson).toContain('VERIFY_ATTACHMENT')
      expect(wireJson).toContain('runs/review-report.json')
      expect(wireJson).toContain('COMMUNICATION_REVIEW_REQUIRED')
    } finally {
      host.dispose()
    }
  })

  it('preserves Zhilian request-attachment deliveryConfirmed=false boundary without auto-mark-read or receipt mutation', async () => {
    const root = await makeTempDir()
    const receiptPath = path.join(root, 'orig-receipt.json')
    const originalReceiptBytes = '{"requestId":"req-unconf-1","deliveryConfirmed":false,"acceptedOnly":true}\n'
    await fs.writeFile(receiptPath, originalReceiptBytes, 'utf8')
    const seenCmds: string[] = []

    const runner = new NodeCliRunner({
      hrWorkspace: root,
      platformStateRoot: path.join(root, 'state'),
      recruitingSkillsPath: path.join(root, 'dummy-skills'),
      autoMarkRead: true,
      executor: async ({ args }) => {
        seenCmds.push(args[1] ?? '')
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            ok: true,
            data: {
              requestId: 'req-unconf-1',
              deliveryConfirmed: false,
              acceptedOnly: true,
              receiptPath
            }
          }),
          stderr: ''
        }
      }
    })
    const res = await runner.channelRequestAttachment('zhilian', {
      execute: true,
      input: { plan: path.join(root, 'plan.json'), uid: '880001' }
    })
    expect(res.ok).toBe(true)
    expect(res.data?.deliveryConfirmed).toBe(false)
    expect(res.data?.attachmentReceived).toBe(false)
    expect(res.data?.doNotRepeatRequest).toBe(true)
    expect(res.data?.receiptPath).toBe(receiptPath)
    expect(seenCmds).toEqual(['request-attachment'])
    expect(await fs.readFile(receiptPath, 'utf8')).toBe(originalReceiptBytes)
  })

  it('enforces Section 7 search cache key, malformed filters, BOSS download/history checks, Zhilian unsafe numeric IDs, CST anchor, and health reason whitelist', async () => {
    const root = await makeTempDir()
    const seen: Array<{ cmd: string; body: Record<string, unknown> | null }> = []
    const executor = async ({ args }: { args: string[] }) => {
      const i = args.indexOf('--input')
      const body = i >= 0 ? JSON.parse(await fs.readFile(args[i + 1]!, 'utf8')) : null
      seen.push({ cmd: args[1] ?? '', body })
      if (args[1] === 'search') {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            ok: true,
            data: {
              items: Array.from({ length: 40 }, (_, idx) => ({
                uid: String(700001 + idx),
                resumeNumber: `RR${idx}`,
                name: 'Sim',
                summary: '样例说明'.repeat(30),
                jobNumber: 'J1'
              }))
            }
          }),
          stderr: ''
        }
      }
      return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: {} }), stderr: '' }
    }
    const host = createRecruitingHostPlugin({
      hrWorkspace: root,
      platformStateRoot: path.join(root, 'state'),
      recruitingSkillsPath: path.join(root, 'dummy-skills'),
      secretStoreOptions: { mode: 'memory' },
      skipMobileBridge: true,
      enforceInboxFirstOnScheduledTurns: false,
      isPidAlive: () => false,
      sleep: async () => {},
      cliExecutor: executor
    })
    try {
      await syncZhilian(host)

      // 1. Nested input.filters.jobId hoisted cleanly; malformed filters rejected; nestedSort conflict rejected
      const nestedJobRes = await host.toolRegistry.invokeTool('recruit_channel_search', {
        platform: 'zhilian',
        account: 'default',
        keyword: '光学',
        input: { filters: { jobId: 'J1' } }
      })
      expect(nestedJobRes.ok).toBe(true)

      seen.length = 0
      const badFiltersRes = await host.toolRegistry.invokeTool('recruit_channel_search', {
        platform: 'zhilian',
        account: 'default',
        jobId: 'J1',
        keyword: '光学',
        input: { filters: 'oops' }
      })
      expect(badFiltersRes.ok).toBe(false)
      expect(badFiltersRes.errorCode).toBe('INVALID_ARGUMENT')
      expect(seen.length).toBe(0)

      const nestedSortRes = await host.toolRegistry.invokeTool('recruit_channel_search', {
        platform: 'zhilian',
        account: 'default',
        jobId: 'J1',
        keyword: '光学',
        input: { filters: { sort: 'COMPLEX' }, sort: 'RELEVANCE' }
      })
      expect(nestedSortRes.ok).toBe(false)
      expect(nestedSortRes.errorCode).toBe('SEARCH_PARAM_CONFLICT')

      // 2. Flat filter change invalidates localOffset batchToken cache
      const flatBase = await host.toolRegistry.invokeTool(
        'recruit_channel_search',
        {
          platform: 'zhilian',
          account: 'default',
          keyword: '光学',
          input: { jobId: 'J1', education: '本科及以上' }
        },
        { sessionId: 'ss-flat' }
      )
      expect(flatBase.ok).toBe(true)
      const flatData = flatBase.data as Record<string, unknown>
      const flatChanged = await host.toolRegistry.invokeTool(
        'recruit_channel_search',
        {
          platform: 'zhilian',
          account: 'default',
          keyword: '光学',
          input: {
            jobId: 'J1',
            education: '博士',
            batchToken: String(flatData.batchToken),
            localOffset: Number(flatData.nextLocalOffset)
          }
        },
        { sessionId: 'ss-flat' }
      )
      expect(flatChanged.ok).toBe(false)

      // 3. Zhilian attachments unsafe number, input.uid == attachmentId, and alias conflict rejected at 0-CLI
      seen.length = 0
      const unsafeAtt = await host.toolRegistry.invokeTool('recruit_channel_attachments', {
        platform: 'zhilian',
        account: 'default',
        force: true,
        input: {
          jobNumber: 'CC1',
          resumeNumber: 'RN_ENC_1',
          language: '1',
          uid: '800111',
          attachmentId: JSON.parse('900719925474099312345')
        }
      })
      expect(unsafeAtt.ok).toBe(false)
      expect(unsafeAtt.errorCode).toBe('INVALID_ATTACHMENT_ID')

      const asUidAtt = await host.toolRegistry.invokeTool('recruit_channel_attachments', {
        platform: 'zhilian',
        account: 'default',
        force: true,
        input: {
          jobNumber: 'CC1',
          resumeNumber: 'RN_ENC_1',
          language: '1',
          uid: '800111',
          attachmentId: '800111'
        }
      })
      expect(asUidAtt.ok).toBe(false)
      expect(asUidAtt.errorCode).toBe('INVALID_ATTACHMENT_ID')

      const conflictAtt = await host.toolRegistry.invokeTool('recruit_channel_attachments', {
        platform: 'zhilian',
        account: 'default',
        force: true,
        input: {
          jobNumber: 'CC1',
          resumeNumber: 'RN_ENC_1',
          language: '1',
          uid: '800111',
          attachmentId: '777',
          attachmentIdText: '789'
        }
      })
      expect(conflictAtt.ok).toBe(false)
      expect(conflictAtt.errorCode).toBe('ATTACHMENT_ID_CONFLICT')
      expect(seen.filter((x) => x.cmd === 'attachments')).toHaveLength(0)

      // 4. BOSS history friendSource vs conversation.friendSource conflict, candidateRef + input.uid allowed, negative download pre-blocked
      seen.length = 0
      const runner = host.cliRunner
      const bossSrcConflict = await runner.channelHistory('boss', {
        uid: '800558',
        input: { friendSource: 0, conversation: { friendSource: 1 } }
      })
      expect(bossSrcConflict.ok).toBe(false)
      expect(bossSrcConflict.errorCode).toBe('BOSS_FRIEND_SOURCE_CONFLICT')

      const bossNegDl = await runner.channelDownload('boss', {
        uid: '800558',
        input: { attachmentIndex: -1 }
      })
      expect(bossNegDl.ok).toBe(false)
      expect(bossNegDl.errorCode).toBe('ATTACHMENT_NOT_FOUND')
      expect(bossNegDl.data?.negativeSelfHealAllowed).toBe(false)
      expect(seen.length).toBe(0)

      const bossRefAndUid = await runner.channelHistory('boss', {
        candidateRef: 'opaque~ref',
        input: { uid: '800558' }
      })
      expect(bossRefAndUid.ok).toBe(true)

      // 5. CST anchor & health diagnostics reason whitelist
      const promptText = buildRecruitingSystemPrompt(true)
      expect(promptText).toContain('UTC+8')
      expect(promptText).toContain('当前时间基准')

      const redacted = redactRoleToolDiagnostics([
        {
          sessionId: 'SENSITIVE-SID-999',
          role: 'unknown',
          restrictSupported: true,
          applied: false,
          denyCount: 0,
          mergedExistingDenyCount: 0,
          reason: 'restrict_error:boom on SENSITIVE-SID-999 SECRET_SENTINEL',
          updatedAt: '2026-12-22T00:00:00.000Z'
        }
      ])
      expect(redacted[0]?.reason).toBe('restrict_error')
      expect(JSON.stringify(redacted)).not.toContain('SENSITIVE-SID-999')
      expect(JSON.stringify(redacted)).not.toContain('SECRET_SENTINEL')
    } finally {
      host.dispose()
    }
  })
})

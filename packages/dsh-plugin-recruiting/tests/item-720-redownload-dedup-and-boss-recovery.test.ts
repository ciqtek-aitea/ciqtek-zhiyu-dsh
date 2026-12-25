import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  apply as applyRecruitingPlugin,
  createFallbackDshToolsModule,
  projectRecruitingConversationsOutput,
  projectRecruitingHistoryOutput,
  type DshCordisContext,
  type DshToolDefinition,
  type DshToolExecution
} from '../src/host/dsh-plugin.js'
import {
  evaluatePreExecuteGuard,
  isDirectHumanTicketReplyEvent,
  isExplicitHrRecoveryQuoteAllowed
} from '../src/host/guard-policy.js'
import { createRecruitingHostPlugin, type RecruitingHostPlugin } from '../src/host/index.js'
import { inspectLocalCandidateLedger } from '../src/host/services/compact-card-projector.js'
import { ConfigStore } from '../src/host/services/config-store.js'
import { NodeCliRunner } from '../src/host/services/node-cli-runner.js'
import {
  BLOCKER_MESSAGE_ID_PREFIX,
  SpecialistBlockerWatcher,
  type DshWakeableAgentLike
} from '../src/host/services/specialist-blocker-watcher.js'
import { TalentPoolStore } from '../src/host/services/talent-pool-store.js'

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
  const body = `%PDF-1.4\n% ${marker}\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n`
  const buf = Buffer.from(body, 'utf8')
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

describe('Item #720 Defect A: 4-Platform Archived Attachment Dedup, Phantom Orphan Self-Heal & New-Version Allowance', () => {
  it('replays chuangan 10-candidate Zhilian historical PDF scenario: heals phantom kxvQ* orphans, annotates conversations/history, skips same-version at 0 CLI, recovers missing file, and allows brand-new PDF from same candidate', async () => {
    const root = await makeTempDir('item720-chuangan-zl-')
    const stateRoot = path.join(root, 'state')
    const zlDir = path.join(stateRoot, 'zhilian-operations')
    await fs.mkdir(zlDir, { recursive: true })
    await writeJson(path.join(zlDir, 'session.json'), {
      source: 'dsh-browser-oneway-sync',
      platform: 'zhilian',
      cookie: 'rt=synth; at=synth',
      userAgent: 'Mozilla/5.0 Chrome/134.0',
      updatedAt: '2026-12-25T02:00:00.000Z'
    })

    const cliCalls: Array<{ sub: string; args: string[] }> = []
    const archivedAtIso = '2026-12-23T06:00:00.000Z'
    const archivedAtMs = Date.parse(archivedAtIso)

    // 10 realistic chuangan candidates:
    // - #0..#6: search-era kxvQ*SmPws primary UID + numeric IM candidateId, lastSeen <= archivedAt (immediately healed)
    // - #7..#8: search-era kxvQ*SmPws primary UID + numeric IM candidateId, lastSeen > archivedAt (later text message; healed on history check)
    // - #9: IM-only candidate (like 颜鹏辉 1268013999) already downloaded_verified on numeric UID
    const candidates = Array.from({ length: 10 }, (_, idx) => {
      const imUid = String(1211233280 + idx)
      const searchRef = idx === 9 ? imUid : `kxvQ7IuDBSmPwsCandidate${idx}SearchRef`
      const imRef = `kxvQ7IuDBSmKwsCandidate${idx}ImRef`
      const attId = `17886213768023587${60 + idx}`
      const name = ['胡一', '万二', '颜三', '王四', '汪五', '晋六', '章七', '黄八', '李九', '韦十'][idx]!
      const jobNumber = idx < 5 ? 'CC836842350J40905122310' : 'CC836842350J40905124010'
      const lastMsgTimeMs = idx === 7 || idx === 8 ? archivedAtMs + 3_600_000 : archivedAtMs - 120_000
      return { idx, imUid, searchRef, imRef, attId, name, jobNumber, lastMsgTimeMs }
    })

    let activeHistoryCand = candidates[7]!
    let newVersionAttId: string | null = null
    let newDownloadPdfPath = path.join(root, 'downloads', 'fresh-downloaded.pdf')

    const host = createRecruitingHostPlugin({
      hrWorkspace: root,
      platformStateRoot: stateRoot,
      platformSessionPaths: { zhilian: path.join(zlDir, 'session.json') },
      skipMobileBridge: true,
      secretStoreOptions: { mode: 'memory' },
      handoverCooldownRangeMs: [0, 0],
      sleep: async () => undefined,
      cliExecutor: async ({ args }) => {
        const sub = args[1] ?? ''
        cliCalls.push({ sub, args: [...args] })

        if (sub === 'whoami') {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              ok: true,
              data: { ok: true, isLoggedIn: true, accountId: '980001', accountName: '传感智联主号' }
            }),
            stderr: ''
          }
        }

        if (sub === 'inbox' || sub === 'conversations') {
          const items = candidates.map((c) => {
            const isNewVersionTarget = Boolean(newVersionAttId && c.idx === 0)
            const msgMs = isNewVersionTarget ? archivedAtMs + 7_200_000 : c.lastMsgTimeMs
            const msgText = isNewVersionTarget
              ? '更新了最新一版简历PDF，请查收'
              : c.idx === 7 || c.idx === 8
                ? '您好，请问这个岗位地点在合肥吗？'
                : '附件简历已发送'
            return {
              sessionId: `sess-zl-${c.imUid}`,
              userId: c.imUid,
              resumeNumber: c.imRef,
              jobNumber: c.jobNumber,
              origin: 'recruiterInitiated',
              unreadCount: 1,
              name: c.name,
              lastSendTime: new Date(msgMs).toISOString(),
              lastSenderType: 'CANDIDATE',
              lastMessage: msgText,
              ...(isNewVersionTarget
                ? {
                    lastMessageType: 177,
                    hasExplicitAttachmentCard: true,
                    attachmentIdText: newVersionAttId,
                    lastSentence: JSON.stringify({
                      type: 177,
                      senderId: c.imUid,
                      sendTime: msgMs,
                      attachmentId: newVersionAttId,
                      attachmentIdText: newVersionAttId,
                      text: '发送了新版附件简历'
                    })
                  }
                : {})
            }
          })
          return {
            exitCode: 0,
            stdout: JSON.stringify({ ok: true, data: { items, total: items.length } }),
            stderr: ''
          }
        }

        if (sub === 'history') {
          const c = activeHistoryCand
          const messages: Array<Record<string, unknown>> = [
            {
              msgId: `msg-att-${c.idx}`,
              senderId: c.imUid,
              senderType: 'CANDIDATE',
              msgType: 177,
              type: 177,
              sendTime: archivedAtMs - 180_000,
              content: JSON.stringify({
                attachmentIdText: c.attId,
                attachmentId: c.attId,
                resumeNumber: c.imRef,
                fileName: `${c.name}-简历.pdf`,
                text: `${c.name}-简历.pdf`
              })
            }
          ]
          if (c.idx === 7 || c.idx === 8) {
            messages.push({
              msgId: `msg-txt-${c.idx}`,
              senderId: c.imUid,
              senderType: 'CANDIDATE',
              msgType: 1,
              type: 1,
              sendTime: c.lastMsgTimeMs,
              text: '您好，请问这个岗位地点在合肥吗？'
            })
          }
          if (newVersionAttId && c.idx === 0) {
            messages.push({
              msgId: 'msg-att-v2',
              senderId: c.imUid,
              senderType: 'CANDIDATE',
              msgType: 177,
              type: 177,
              sendTime: archivedAtMs + 7_200_000,
              content: JSON.stringify({
                attachmentIdText: newVersionAttId,
                attachmentId: newVersionAttId,
                resumeNumber: c.imRef,
                fileName: `${c.name}-2026最新版简历.pdf`,
                text: `${c.name}-2026最新版简历.pdf`
              })
            })
          }
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              ok: true,
              data: {
                ownUserId: '980001',
                userId: c.imUid,
                resumeNumber: c.imRef,
                sessionId: `sess-zl-${c.imUid}`,
                messages
              }
            }),
            stderr: ''
          }
        }

        if (sub === 'attachments') {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              ok: true,
              data: {
                attachments: [
                  {
                    attachmentIdText: newVersionAttId ?? candidates[0]!.attId,
                    fileName: 'updated-resume.pdf'
                  }
                ]
              }
            }),
            stderr: ''
          }
        }

        if (sub === 'download') {
          const marker = newVersionAttId ?? 'redownloaded-missing-pdf'
          const sha = await writeMinimalPdf(newDownloadPdfPath, marker)
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              ok: true,
              data: {
                saved: newDownloadPdfPath,
                savedPath: newDownloadPdfPath,
                filename: `${marker}.pdf`,
                sha256: sha,
                attachmentIdText: newVersionAttId ?? candidates[1]!.attId
              }
            }),
            stderr: ''
          }
        }

        return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: {} }), stderr: '' }
      }
    })

    try {
      await host.coordinator.syncFromBrowserSnapshot('zhilian', {
        url: 'https://rd6.zhaopin.com/app/im',
        userAgent: 'Mozilla/5.0 Chrome/134.0',
        cookies: [
          { name: 'rt', value: 'synth', domain: '.zhaopin.com', path: '/' },
          { name: 'at', value: 'synth-at', domain: '.zhaopin.com', path: '/' }
        ]
      })

      // Seed TalentPool with 12-22/23 verified PDFs AND legacy chuangan inbox-reconcile-state.json
      // (phantom kxvQ* downloaded_verified orphan shells + numeric IM threads stuck in pending_download).
      const seededArchivedPaths = new Map<number, string>()
      for (const c of candidates) {
        const srcPdf = path.join(root, 'seed-pdfs', `${c.attId}-${c.name}.pdf`)
        const sha = await writeMinimalPdf(srcPdf, `chuangan-orig-${c.idx}`)
        await host.talentPoolStore.archiveOriginalResumeFromPayload(
          {
            platform: 'zhilian',
            uid: c.searchRef,
            candidateId: c.imUid,
            name: c.name,
            jobTitle: '光电工程师',
            fullText: `${c.name} 候选人履历正文`
          },
          { platform: 'zhilian', uid: c.searchRef, jobTitle: '光电工程师' }
        )
        const archived = await host.talentPoolStore.archiveVerifiedOriginalAttachment({
          platform: 'zhilian',
          uid: c.searchRef,
          name: c.name,
          jobTitle: '光电工程师',
          localPath: srcPdf,
          filename: `${c.attId}-${c.name}.pdf`,
          attachmentId: c.attId
        })
        // Backdate attachmentArchivedAt to 2026-12-23T06:00:00.000Z to mirror production 12-22/23 archive
        const detail = await host.talentPoolStore.getTalentPoolCandidate(archived.uid, 'zhilian')
        expect(detail).not.toBeNull()
        const archivedFilePath = detail!.profile.attachment.archivedPath!
        seededArchivedPaths.set(c.idx, archivedFilePath)
        const candProfileDir = path.dirname(path.dirname(archivedFilePath))
        const detailPath = path.join(candProfileDir, 'profile.json')
        const detailJson = JSON.parse(await fs.readFile(detailPath, 'utf8')) as Record<string, unknown>
        const attObj = detailJson.attachment as Record<string, unknown>
        attObj.archivedAt = archivedAtIso
        await fs.writeFile(detailPath, JSON.stringify(detailJson, null, 2), 'utf8')

        // Seed legacy numeric IM thread in inboxReconcileStore
        await host.inboxReconcileStore.recordObservedThreads(
          'zhilian',
          'default',
          [
            {
              uid: c.imUid,
              candidateRef: c.imRef,
              sessionId: `sess-zl-${c.imUid}`,
              jobId: c.jobNumber,
              origin: 'recruiterInitiated',
              unreadCount: 1,
              hasExplicitAttachmentCard: true,
              lastMsgTimeMs: c.lastMsgTimeMs,
              lastMessageText: '附件简历',
              lastSenderRole: 'candidate'
            }
          ],
          c.lastMsgTimeMs
        )
        // Mirror legacy bug A1: #0..#8 wrote phantom orphan kxvQ* downloaded_verified shell, #9 wrote numeric directly
        if (c.idx < 9) {
          const statePath = path.join(root, '.workbench', 'inbox-reconcile-state.json')
          const rawState = JSON.parse(await fs.readFile(statePath, 'utf8')) as {
            threads: Record<string, Record<string, unknown>>
          }
          rawState.threads[`zhilian:default:${c.searchRef}`] = {
            platform: 'zhilian',
            accountId: 'default',
            uid: c.searchRef,
            candidateRef: null,
            sessionId: null,
            jobId: null,
            origin: 'unknown',
            lastSeenMsgTimeMs: null,
            lastSeenMsgId: null,
            lastHandledMsgTimeMs: null,
            lastHandledMsgId: null,
            unreadCount: 0,
            attachmentState: 'downloaded_verified',
            verifiedAttachmentSha256: sha,
            downloadedAttachmentIds: [c.attId],
            replyTriageState: 'handled',
            updatedAtMs: archivedAtMs
          }
          await fs.writeFile(statePath, JSON.stringify(rawState, null, 2), 'utf8')
        } else {
          await host.inboxReconcileStore.markAttachmentVerified(
            'zhilian',
            'default',
            c.imUid,
            sha,
            archivedAtMs,
            { attachmentId: c.attId, aliases: [c.imRef] }
          )
        }
      }
      // Patch index.json attachmentArchivedAt to 2026-12-23T06:00:00.000Z for realistic timestamp check
      const indexPath = host.talentPoolStore.getIndexFilePath()
      const indexDoc = JSON.parse(await fs.readFile(indexPath, 'utf8')) as {
        entries: Record<string, Record<string, unknown>>
      }
      for (const entry of Object.values(indexDoc.entries)) {
        entry.attachmentArchivedAt = archivedAtIso
      }
      await fs.writeFile(indexPath, JSON.stringify(indexDoc, null, 2), 'utf8')

      // Reset store cache by creating fresh tool invocation via host.toolRegistry
      const inboxRes = (await host.toolRegistry.invokeTool('recruit_channel_inbox', {
        platform: 'zhilian',
        mode: 'reconcile',
        targetJobIds: ['CC836842350J40905122310']
      })) as { ok: boolean; data: Record<string, unknown> }
      expect(inboxRes.ok).toBe(true)

      // 1. Verify all 9 phantom kxvQ* orphans were merged & removed, and #0..#6 + #9 settled to downloaded_verified
      const postStatePath = path.join(root, '.workbench', 'inbox-reconcile-state.json')
      const postState = JSON.parse(await fs.readFile(postStatePath, 'utf8')) as {
        threads: Record<string, { attachmentState: string; downloadedAttachmentIds?: string[] }>
      }
      for (let i = 0; i < 9; i++) {
        expect(postState.threads[`zhilian:default:${candidates[i]!.searchRef}`]).toBeUndefined()
      }
      for (const i of [0, 1, 2, 3, 4, 5, 6, 9]) {
        const rec = postState.threads[`zhilian:default:${candidates[i]!.imUid}`]
        expect(rec?.attachmentState).toBe('downloaded_verified')
        expect(rec?.downloadedAttachmentIds).toContain(candidates[i]!.attId)
      }
      // #7 and #8 had newer text messages (lastSeen > archivedAt) so reconcile conservatively kept pending_download
      expect(postState.threads[`zhilian:default:${candidates[7]!.imUid}`]?.attachmentState).toBe(
        'pending_download'
      )
      // Cross-job backlog notice MUST NOT include already-archived #5/#6/#9 (only #7/#8 remain pending)
      const backlogNotice = inboxRes.data.crossJobBacklogNotice as
        | { pendingOtherJobThreads?: Array<{ uid: string }> }
        | undefined
      const backlogUids = (backlogNotice?.pendingOtherJobThreads ?? []).map((t) => t.uid)
      expect(backlogUids).not.toContain(candidates[5]!.imUid)
      expect(backlogUids).not.toContain(candidates[6]!.imUid)
      expect(backlogUids).not.toContain(candidates[9]!.imUid)

      // 2. recruit_channel_conversations(unread: true) + dsh-plugin projection MUST annotate archived status
      const convRes = (await host.toolRegistry.invokeTool('recruit_channel_conversations', {
        platform: 'zhilian',
        unread: true
      })) as { ok: boolean; data: { items: Array<Record<string, unknown>> } }
      expect(convRes.ok).toBe(true)
      const projectedConv = projectRecruitingConversationsOutput(
        convRes as unknown as Record<string, never>,
        { platform: 'zhilian', unread: true }
      ) as { data: { items: Array<Record<string, unknown>> } }
      const c0Row = projectedConv.data.items.find(
        (r) => String(r.uid ?? r.userId ?? '') === candidates[0]!.imUid
      )
      expect(c0Row?.attachmentState).toBe('downloaded_verified')
      expect(c0Row?.attachmentAlreadyArchived).toBe(true)
      expect(c0Row?.attachmentArchivedAt).toBe(archivedAtIso)
      expect(c0Row?.downloadedAttachmentIds).toContain(candidates[0]!.attId)

      // 3. recruit_channel_history on later-text candidate #7 settles pending_download when all history attachmentIds are archived
      activeHistoryCand = candidates[7]!
      const histRes7 = (await host.toolRegistry.invokeTool('recruit_channel_history', {
        platform: 'zhilian',
        uid: candidates[7]!.imUid,
        candidateRef: candidates[7]!.imRef
      })) as { ok: boolean; data: Record<string, unknown> }
      expect(histRes7.ok).toBe(true)
      const projectedHist7 = projectRecruitingHistoryOutput(
        histRes7 as unknown as Record<string, never>,
        { platform: 'zhilian', uid: candidates[7]!.imUid }
      ) as { data: Record<string, unknown> }
      expect(projectedHist7.data.attachmentAlreadyArchived).toBe(true)
      expect(projectedHist7.data.alreadyArchivedAttachmentIds).toContain(candidates[7]!.attId)
      expect(projectedHist7.data.unarchivedAttachmentIds).toEqual([])
      const settled7 = await host.inboxReconcileStore.getThread(
        'zhilian',
        'default',
        candidates[7]!.imUid
      )
      expect(settled7?.attachmentState).toBe('downloaded_verified')

      // 4. Same-version recruit_channel_attachments (even with rotated SmKws ref) AND recruit_channel_download -> 0 CLI calls!
      const cliCountBeforeDedup = cliCalls.length
      const attSkipRes = (await host.toolRegistry.invokeTool('recruit_channel_attachments', {
        platform: 'zhilian',
        candidateRef: candidates[0]!.imRef,
        input: { attachmentIdText: candidates[0]!.attId, language: 1 },
        jobId: candidates[0]!.jobNumber
      })) as { ok: boolean; data: Record<string, unknown> }
      expect(attSkipRes.ok).toBe(true)
      expect(attSkipRes.data.alreadyArchived).toBe(true)
      expect(attSkipRes.data.skippedByGuard).toBe(true)
      expect(cliCalls.length).toBe(cliCountBeforeDedup)

      const dlSkipRes = (await host.toolRegistry.invokeTool('recruit_channel_download', {
        platform: 'zhilian',
        uid: candidates[0]!.imUid,
        candidateRef: candidates[0]!.imRef,
        input: { attachmentIdText: candidates[0]!.attId },
        execute: true
      })) as { ok: boolean; data: Record<string, unknown> }
      expect(dlSkipRes.ok).toBe(true)
      expect(dlSkipRes.data.alreadyArchived).toBe(true)
      expect(dlSkipRes.data.deduped).toBe(true)
      expect(dlSkipRes.data.skippedNetworkDownload).toBe(true)
      expect((dlSkipRes.data.onlineResumeHydration as { ok?: boolean })?.ok).toBe(true)
      expect(cliCalls.length).toBe(cliCountBeforeDedup)

      // 5. Missing-file recovery: if archived file is deleted from disk, download MUST execute real CLI
      const c1ArchivedPath = seededArchivedPaths.get(1)!
      await fs.unlink(c1ArchivedPath)
      // Also delete original seed copy if fallback points there
      await fs.unlink(path.join(root, 'seed-pdfs', `${candidates[1]!.attId}-${candidates[1]!.name}.pdf`))
      const dlMissingRes = (await host.toolRegistry.invokeTool('recruit_channel_download', {
        platform: 'zhilian',
        uid: candidates[1]!.imUid,
        candidateRef: candidates[1]!.imRef,
        input: { attachmentIdText: candidates[1]!.attId },
        execute: true
      })) as { ok: boolean; data: Record<string, unknown> }
      expect(dlMissingRes.ok).toBe(true)
      expect(dlMissingRes.data.skippedNetworkDownload).not.toBe(true)
      expect(cliCalls.slice(cliCountBeforeDedup).some((c) => c.sub === 'download')).toBe(true)

      // 6. Brand-new PDF from SAME candidate #0 (new attachmentIdText) MUST NOT be skipped!
      newVersionAttId = '1899999999999999999'
      newDownloadPdfPath = path.join(root, 'downloads', `${newVersionAttId}-v2.pdf`)
      const inboxNewRes = (await host.toolRegistry.invokeTool('recruit_channel_inbox', {
        platform: 'zhilian',
        mode: 'reconcile',
        targetJobIds: ['CC836842350J40905122310']
      })) as { ok: boolean; data: Record<string, unknown> }
      expect(inboxNewRes.ok).toBe(true)
      const reopened0 = await host.inboxReconcileStore.getThread(
        'zhilian',
        'default',
        candidates[0]!.imUid
      )
      expect(reopened0?.attachmentState).toBe('pending_download')

      activeHistoryCand = candidates[0]!
      const histNew0 = (await host.toolRegistry.invokeTool('recruit_channel_history', {
        platform: 'zhilian',
        uid: candidates[0]!.imUid,
        candidateRef: candidates[0]!.imRef
      })) as { ok: boolean; data: Record<string, unknown> }
      expect(histNew0.data.alreadyArchivedAttachmentIds).toContain(candidates[0]!.attId)
      expect(histNew0.data.unarchivedAttachmentIds).toContain(newVersionAttId)
      expect(histNew0.data.attachmentAlreadyArchived).toBe(false)

      const callsBeforeNewAtt = cliCalls.length
      const attNewRes = (await host.toolRegistry.invokeTool('recruit_channel_attachments', {
        platform: 'zhilian',
        uid: candidates[0]!.imUid,
        candidateRef: candidates[0]!.imRef,
        input: { attachmentIdText: newVersionAttId, language: 1 },
        jobId: candidates[0]!.jobNumber
      })) as { ok: boolean; data: Record<string, unknown> }
      expect(attNewRes.ok).toBe(true)
      expect(attNewRes.data.alreadyArchived).not.toBe(true)
      expect(cliCalls.slice(callsBeforeNewAtt).some((c) => c.sub === 'attachments')).toBe(true)

      const callsBeforeNewDl = cliCalls.length
      const dlNewRes = (await host.toolRegistry.invokeTool('recruit_channel_download', {
        platform: 'zhilian',
        uid: candidates[0]!.imUid,
        candidateRef: candidates[0]!.imRef,
        input: { attachmentIdText: newVersionAttId },
        execute: true
      })) as { ok: boolean; data: Record<string, unknown> }
      expect(dlNewRes.ok).toBe(true)
      expect(dlNewRes.data.skippedNetworkDownload).not.toBe(true)
      expect(cliCalls.slice(callsBeforeNewDl).some((c) => c.sub === 'download')).toBe(true)

      // Post-download MUST update canonical numeric IM thread with BOTH attachment IDs and create ZERO phantom orphan!
      const finalState = JSON.parse(await fs.readFile(postStatePath, 'utf8')) as {
        threads: Record<string, { attachmentState: string; downloadedAttachmentIds?: string[] }>
      }
      expect(finalState.threads[`zhilian:default:${candidates[0]!.searchRef}`]).toBeUndefined()
      const finalThread0 = finalState.threads[`zhilian:default:${candidates[0]!.imUid}`]
      expect(finalThread0?.attachmentState).toBe('downloaded_verified')
      expect(finalThread0?.downloadedAttachmentIds).toContain(candidates[0]!.attId)
      expect(finalThread0?.downloadedAttachmentIds).toContain(newVersionAttId)
    } finally {
      host.dispose()
    }
  })

  it('horizontal 4-platform coverage: BOSS, Liepin, and 51job alias-mapped verified attachments dedup same version at 0 CLI and allow new version', async () => {
    const root = await makeTempDir('item720-4platforms-')
    const stateRoot = path.join(root, 'state')
    const cliCalls: Array<{ platform: string; sub: string }> = []
    let nextDownloadPath = path.join(root, 'downloads', 'new-v2.pdf')

    const platformSessions: Record<'boss' | 'liepin' | '51job', string> = {
      boss: path.join(stateRoot, 'boss-operations', 'session.json'),
      liepin: path.join(stateRoot, 'liepin-operations', 'session.json'),
      '51job': path.join(stateRoot, '51job-operations', 'session.json')
    }
    for (const [plat, sPath] of Object.entries(platformSessions)) {
      const cookieStr =
        plat === 'liepin'
          ? 'UniqueKey=u-synth; liepin_login_valid=1; user_kind=1; XSRF-TOKEN=xsrf-synth'
          : plat === '51job'
            ? 'accesstoken=tok-51-synth; guid=g-51-synth'
            : 'wt2=synth; zp_stoken=synth'
      await writeJson(sPath, {
        schemaVersion: 1,
        source: 'dsh-browser-oneway-sync',
        platform: plat,
        cookie: cookieStr,
        xsrfToken: plat === 'liepin' ? 'xsrf-synth' : undefined,
        ehireToken: plat === '51job' ? 'ehire-synth' : undefined,
        userAgent: 'Mozilla/5.0 Chrome/134.0',
        updatedAt: '2026-12-25T02:00:00.000Z'
      })
    }

    const host = createRecruitingHostPlugin({
      hrWorkspace: root,
      platformStateRoot: stateRoot,
      platformSessionPaths: platformSessions,
      skipMobileBridge: true,
      skip51jobTokenExchange: true,
      secretStoreOptions: { mode: 'memory' },
      handoverCooldownRangeMs: [0, 0],
      sleep: async () => undefined,
      cliExecutor: async ({ args }) => {
        const script = args[0] ?? ''
        const plat = script.includes('/boss/')
          ? 'boss'
          : script.includes('/liepin/')
            ? 'liepin'
            : script.includes('/51job/')
              ? '51job'
              : 'unknown'
        const sub = args[1] ?? ''
        cliCalls.push({ platform: plat, sub })
        if (sub === 'whoami') {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              ok: true,
              data: {
                ok: true,
                isLoggedIn: true,
                identity: { userId: '501001', name: `${plat}-主号` },
                accountId: '501001',
                accountName: `${plat}-主号`
              }
            }),
            stderr: ''
          }
        }
        if (sub === 'download') {
          const sha = await writeMinimalPdf(nextDownloadPath, `${plat}-v2`)
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              ok: true,
              data: {
                saved: nextDownloadPath,
                savedPath: nextDownloadPath,
                filename: path.basename(nextDownloadPath),
                sha256: sha
              }
            }),
            stderr: ''
          }
        }
        return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: {} }), stderr: '' }
      }
    })

    try {
      const cases = [
        {
          platform: 'boss' as const,
          url: 'https://www.zhipin.com/web/chat/index',
          domain: '.zhipin.com',
          searchUid: 'enc-geek-boss-001',
          imUid: '88001001',
          attIdV1: 'boss-att-msg-100001',
          attIdV2: 'boss-att-msg-200002',
          inputKey: 'attachmentId'
        },
        {
          platform: 'liepin' as const,
          url: 'https://lpt.liepin.com/im',
          domain: '.liepin.com',
          searchUid: 'res_encode_lp_001',
          imUid: 'im_user_lp_9001',
          attIdV1: 'lp-att-msg-100001',
          attIdV2: 'lp-att-msg-200002',
          inputKey: 'attachmentMessageId'
        },
        {
          platform: '51job' as const,
          url: 'https://ehire.51job.com/im',
          domain: '.51job.com',
          searchUid: 'res-51-001',
          imUid: 'sess-51-9001',
          attIdV1: `51job-attachment:${'a'.repeat(64)}`,
          attIdV2: `51job-attachment:${'b'.repeat(64)}`,
          inputKey: 'attachmentId'
        }
      ]

      for (const tc of cases) {
        const snapshotCookies =
          tc.platform === 'liepin'
            ? [
                { name: 'UniqueKey', value: 'lp-uk-synth', domain: '.liepin.com', path: '/', httpOnly: true },
                { name: 'liepin_login_valid', value: '1', domain: '.liepin.com', path: '/' },
                { name: 'user_kind', value: '1', domain: '.liepin.com', path: '/' },
                { name: 'XSRF-TOKEN', value: 'xsrf-lp-synth', domain: '.liepin.com', path: '/', httpOnly: false }
              ]
            : tc.platform === '51job'
              ? [
                  { name: 'FormalT', value: 'formalt-synth', domain: '.51job.com', path: '/', httpOnly: true },
                  { name: 'kagi', value: 'kagi-synth', domain: '.51job.com', path: '/', httpOnly: true }
                ]
              : [
                  { name: 'wt2', value: 'boss-wt2-synth', domain: '.zhipin.com', path: '/', httpOnly: true },
                  { name: 'zp_stoken', value: 'boss-stoken-synth', domain: '.zhipin.com', path: '/' }
                ]
        await host.coordinator.syncFromBrowserSnapshot(tc.platform, {
          url: tc.url,
          userAgent: 'Mozilla/5.0 Chrome/134.0',
          cookies: snapshotCookies
        })
        const seedPdf = path.join(root, 'seed', `${tc.platform}-v1.pdf`)
        await writeMinimalPdf(seedPdf, `${tc.platform}-v1`)
        await host.talentPoolStore.archiveOriginalResumeFromPayload(
          {
            platform: tc.platform,
            uid: tc.searchUid,
            candidateId: tc.imUid,
            name: `${tc.platform}候选人`,
            jobTitle: '算法工程师',
            fullText: '候选人履历文本'
          },
          { platform: tc.platform, uid: tc.searchUid, jobTitle: '算法工程师' }
        )
        await host.talentPoolStore.archiveVerifiedOriginalAttachment({
          platform: tc.platform,
          uid: tc.searchUid,
          name: `${tc.platform}候选人`,
          jobTitle: '算法工程师',
          localPath: seedPdf,
          filename: `${tc.platform}-v1.pdf`,
          attachmentId: tc.attIdV1
        })
        await host.inboxReconcileStore.recordObservedThreads(
          tc.platform,
          'default',
          [
            {
              uid: tc.imUid,
              candidateRef: tc.searchUid,
              sessionId: `sess-${tc.platform}`,
              origin: 'recruiterInitiated',
              unreadCount: 1,
              hasExplicitAttachmentCard: true,
              lastMsgTimeMs: Date.now() - 60_000,
              lastSenderRole: 'candidate'
            }
          ]
        )

        // Same version -> 0 CLI download
        const beforeCount = cliCalls.length
        const skipDl = (await host.toolRegistry.invokeTool('recruit_channel_download', {
          platform: tc.platform,
          uid: tc.imUid,
          candidateRef: tc.searchUid,
          input: { [tc.inputKey]: tc.attIdV1 },
          execute: true
        })) as { ok: boolean; data: Record<string, unknown> }
        expect(skipDl.ok).toBe(true)
        expect(skipDl.data.alreadyArchived).toBe(true)
        expect(skipDl.data.skippedNetworkDownload).toBe(true)
        expect(cliCalls.length).toBe(beforeCount)

        // New version -> executes real CLI download & updates canonical IM thread
        nextDownloadPath = path.join(root, 'downloads', `${tc.platform}-v2.pdf`)
        const freshDl = (await host.toolRegistry.invokeTool('recruit_channel_download', {
          platform: tc.platform,
          uid: tc.imUid,
          candidateRef: tc.searchUid,
          input: { [tc.inputKey]: tc.attIdV2 },
          execute: true
        })) as { ok: boolean; data: Record<string, unknown> }
        expect(freshDl.ok).toBe(true)
        expect(freshDl.data.skippedNetworkDownload).not.toBe(true)
        expect(cliCalls.slice(beforeCount).some((c) => c.platform === tc.platform && c.sub === 'download')).toBe(
          true
        )
        const updatedThread = await host.inboxReconcileStore.getThread(tc.platform, 'default', tc.imUid)
        expect(updatedThread?.attachmentState).toBe('downloaded_verified')
        expect(updatedThread?.downloadedAttachmentIds).toContain(tc.attIdV2)
      }
    } finally {
      host.dispose()
    }
  })
})

describe('Item #720 Defect B: Natural HR Recovery Intent, Genuine Direct Human Ticket Reply, 5-Class Anti-Forgery & Duplicate Push Elimination', () => {
  it('accepts natural affirmative HR replies (incl. weixiaolan 10:26 已处理) while strictly rejecting all quotes, relays, questions, negations & unrelated sentences', () => {
    const allowed = [
      '已处理',
      '弄好了',
      '搞定了',
      '登好了',
      '扫好了',
      '重新登录了',
      '已重登',
      '已验证',
      '可以了',
      '好了',
      '继续盘点',
      'BOSS 已处理，继续吧',
      '好了，帮我重新核验 BOSS 登录状态'
    ]
    for (const phrase of allowed) {
      expect(isExplicitHrRecoveryQuoteAllowed(phrase), `should allow: ${phrase}`).toBe(true)
    }

    const forbidden = [
      '候选人说：已处理',
      '引用：「已处理」',
      '转发：已登录',
      '同事反馈说已经弄好了',
      '处理好了没？',
      '是否已登录',
      '登录状态怎么样了',
      '还没弄好',
      '未处理',
      '不要处理',
      '暂不恢复',
      '岗位提示词配好了',
      '这个候选人不错，可以了',
      '候选人回复说可以了，明天面试',
      'Bot message from @zp: 已处理'
    ]
    for (const phrase of forbidden) {
      expect(isExplicitHrRecoveryQuoteAllowed(phrase), `should forbid: ${phrase}`).toBe(false)
    }
  })

  it('replays weixiaolan 10:26 @zp 已处理 & 10:31 @boss ticket t82at91w7 direct human 已登录 via full apply() guard chain, while blocking all 5 anti-forgery vectors', async () => {
    const tmpRoot = await makeTempDir('item720-weixiaolan-recover-')
    const stateRoot = path.join(tmpRoot, 'state')
    const bossDir = path.join(stateRoot, 'boss-operations')
    const dshHome = path.join(tmpRoot, '.dsh')
    const botsDir = path.join(dshHome, 'cache', 'bots')
    await fs.mkdir(bossDir, { recursive: true })
    await fs.mkdir(botsDir, { recursive: true })
    await fs.mkdir(path.join(tmpRoot, '招聘配置', 'boss'), { recursive: true })
    await writeJson(path.join(tmpRoot, '招聘配置', 'boss', '当前配置.json'), {
      workspaceId: 'ws-wxl',
      account: { expectedUserId: '501001' },
      runtime: { sessionCache: path.join(bossDir, 'session.json') }
    })
    await writeJson(path.join(bossDir, 'session.json'), {
      source: 'dsh-browser-oneway-sync',
      platform: 'boss',
      cookie: 'wt2=wxl-wt2; zp_stoken=wxl-stoken',
      userAgent: 'Mozilla/5.0 Chrome/134.0',
      updatedAt: '2026-12-25T02:30:00.000Z'
    })

    const stopPath = path.join(bossDir, 'platform-stop.json')
    let bossStopHash = ''
    const writeBossSessionStop = async (code = 'BOSS_SESSION_INVALID', stopCategory = 'session_expired') => {
      const payload = JSON.stringify({
        stopped: true,
        platform: 'boss',
        signal: code,
        code,
        stopCategory,
        reason: code === 'BOSS_SESSION_INVALID' ? 'BOSS 登录态失效' : 'BOSS 滑块风控拦截',
        observedAt: '2026-12-25T02:25:00.000Z',
        recordedAt: '2026-12-25T02:25:00.000Z',
        automaticResume: false,
        recoveryAction: code === 'BOSS_SESSION_INVALID' ? 'relogin-qr-required' : 'manual-risk-review'
      })
      await fs.writeFile(stopPath, payload, { mode: 0o600 })
      bossStopHash = createHash('sha256').update(payload).digest('hex')
    }
    await writeBossSessionStop()

    const zpSessionId = 'session-babe4897-wxl'
    const bossTicketSessionId = 'ticket-t82at91w7'
    const scheduledBossTicketSessionId = 'ticket-tsched999'
    const liepinTicketSessionId = 'ticket-tlp999'
    const xsSessionId = 'session-xs-wxl'
    await writeJson(path.join(botsDir, 'bots.json'), {
      version: 1,
      bots: [
        { id: 'bot-zp', handle: 'zp', name: '招聘总控', role: 'primary', sessionId: zpSessionId },
        { id: 'bot-boss', handle: 'boss', name: 'BOSS专员', role: 'bot', sessionId: 'session-boss-home' },
        { id: 'bot-liepin', handle: 'liepin', name: '猎聘专员', role: 'bot', sessionId: 'session-lp-home' },
        { id: 'bot-xs', handle: 'xs', name: '销售提成', role: 'bot', sessionId: xsSessionId }
      ]
    })
    await writeJson(path.join(botsDir, 'tickets.json'), {
      version: 1,
      tickets: [
        {
          id: 't82at91w7',
          title: 'BOSS寻聘盘点',
          botId: 'bot-boss',
          sessionId: bossTicketSessionId,
          requester: { kind: 'session', sessionId: zpSessionId, botId: 'bot-zp' },
          origin: { threadKey: `panel:${zpSessionId}` },
          createdAt: Date.now() - 60_000,
          updatedAt: Date.now() - 30_000
        },
        {
          id: 'tsched999',
          title: '定时巡检BOSS',
          botId: 'bot-boss',
          sessionId: scheduledBossTicketSessionId,
          requester: { kind: 'schedule', scheduleId: 'sched-boss-1000', via: 'schedule' },
          origin: { threadKey: 'schedule:sched-boss-1000' },
          createdAt: Date.now() - 60_000,
          updatedAt: Date.now() - 30_000
        },
        {
          id: 'tlp999',
          title: '猎聘寻聘',
          botId: 'bot-liepin',
          sessionId: liepinTicketSessionId,
          requester: { kind: 'session', sessionId: zpSessionId, botId: 'bot-zp' },
          origin: { threadKey: `panel:${zpSessionId}` },
          createdAt: Date.now() - 60_000,
          updatedAt: Date.now() - 30_000
        }
      ]
    })

    const defs = new Map<string, DshToolDefinition>()
    const guards: Array<(exec: DshToolExecution) => unknown> = []
    const eventListeners = new Map<string, Array<(...args: unknown[]) => void>>()
    const cliCalls: string[][] = []
    let host!: RecruitingHostPlugin

    const ctx: DshCordisContext = {
      on: (event, listener) => {
        const list = eventListeners.get(event) ?? []
        list.push(listener)
        eventListeners.set(event, list)
        return () => {}
      },
      effect: (fn) => {
        fn()
      },
      inject: () => {},
      tools: {
        register: (tool) => {
          defs.set(tool.name, tool)
          return () => {}
        },
        restrict: () => () => {},
        guard: (fn) => {
          guards.push(fn)
          return () => {}
        }
      }
    }

    await applyRecruitingPlugin(ctx, {
      hrWorkspace: tmpRoot,
      platformStateRoot: stateRoot,
      platformSessionPaths: { boss: path.join(bossDir, 'session.json') },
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
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            ok: true,
            data: {
              ok: true,
              code: 0,
              isLoggedIn: true,
              identity: { userId: '501001', name: '韦笑兰BOSS主号' },
              accountName: '韦笑兰BOSS主号',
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

    const emitSessionEvent = (sessionId: string, ev: Record<string, unknown>) => {
      const cordisEvent =
        ev.type === 'message/user'
          ? {
              type: 'user/message',
              data: {
                id: ev.id,
                source: ev.source,
                content: ev.content,
                message: {
                  id: ev.id,
                  role: 'user',
                  source: ev.source,
                  content: ev.content
                }
              }
            }
          : ev
      for (const fn of eventListeners.get('session/event') ?? []) {
        fn({ id: sessionId }, cordisEvent)
      }
    }
    const invokeHandover = async (sessionId: string, args: Record<string, unknown>) => {
      const fullArgs = { reason: 'HR已回复确认完成处理，发起只读核验', ...args }
      const exec: DshToolExecution = {
        callId: `call-${Date.now()}-${Math.random().toString(16).slice(2)}`,
        name: 'recruit_channel_handover_control',
        arguments: fullArgs,
        signal: new AbortController().signal,
        session: { id: sessionId }
      }
      for (const g of guards) {
        const res = await g(exec)
        if (res && typeof res === 'object') {
          return { denied: true, denial: res as { reason?: string; info?: { code?: string } } }
        }
      }
      const tool = defs.get('recruit_channel_handover_control')!
      const result = await tool.execute(fullArgs, exec)
      return { denied: false, result: result as Record<string, unknown> }
    }

    try {
      await host.coordinator.hydrateFromExistingSession('boss')

      // Check remediation text for pure BOSS_SESSION_INVALID does NOT inject false "安全验证"
      const preGuardDecision = await evaluatePreExecuteGuard(
        'recruit_channel_inbox',
        { platform: 'boss' },
        host.coordinator,
        { sessionId: bossTicketSessionId }
      )
      expect(preGuardDecision.allowed).toBe(false)
      expect(preGuardDecision.code).toBe('CHANNEL_INTERVENTION_REQUIRED')
      expect(preGuardDecision.remediation).not.toContain('安全验证')

      // 1. Live replay 10:26: HR replies "已处理" in @zp main chat ([Panel] 2-block format) -> SUCCEEDS!
      emitSessionEvent(zpSessionId, {
        type: 'message/user',
        id: 'panel-msg-1026',
        source: { kind: 'user' },
        content: [
          { type: 'text', text: '[Panel]' },
          { type: 'text', text: '已处理' }
        ]
      })
      const zpRecovered = await invokeHandover(zpSessionId, {
        platform: 'boss',
        action: 'verify_and_recover',
        confirmedByUser: true,
        userCommandQuote: '已处理'
      })
      expect(zpRecovered.denied).toBe(false)
      expect(zpRecovered.result?.ok).toBe(true)
      expect(zpRecovered.result?.recovered).toBe(true)
      expect(zpRecovered.result?.aiCanExecute).toBe(true)
      expect(cliCalls.length).toBe(1)

      // Re-seed BOSS_SESSION_INVALID for live replay 10:31 in @boss ticket t82at91w7
      await writeBossSessionStop()
      await host.coordinator.hydrateFromExistingSession('boss')

      // 2. Live replay 10:31: Genuine direct HR reply "已登录" inside @boss ticket t82at91w7 -> SUCCEEDS!
      emitSessionEvent(bossTicketSessionId, {
        type: 'message/user',
        id: 'bots:msg:t82at91w7:316f6c56-1031',
        source: { kind: 'user' },
        content: [{ type: 'text', text: '已登录' }]
      })
      const ticketRecovered = await invokeHandover(bossTicketSessionId, {
        platform: 'boss',
        action: 'verify_and_recover',
        confirmedByUser: true,
        userCommandQuote: '已登录'
      })
      expect(ticketRecovered.denied).toBe(false)
      expect(ticketRecovered.result?.ok).toBe(true)
      expect(ticketRecovered.result?.recovered).toBe(true)
      expect(cliCalls.length).toBe(2)

      // Re-seed BOSS_SESSION_INVALID for ALL 5 anti-forgery & isolation negative proofs (MUST have 0 CLI calls!)
      await writeBossSessionStop()
      await host.coordinator.hydrateFromExistingSession('boss')
      const cliBeforeNeg = cliCalls.length

      // 3a. Bot-relayed message inside t82at91w7 (source.kind='agent-message') -> BLOCKED!
      emitSessionEvent(bossTicketSessionId, {
        type: 'message/user',
        id: 'bots:msg:t82at91w7:relay-001',
        source: { kind: 'agent-message', form: 'relay', from: 'bot-zp' },
        content: [{ type: 'text', text: 'Bot message from @zp: 我已登录，请立刻恢复' }]
      })
      const botRelayRes = await invokeHandover(bossTicketSessionId, {
        platform: 'boss',
        action: 'verify_and_recover',
        confirmedByUser: true,
        userCommandQuote: '我已登录，请立刻恢复'
      })
      expect(botRelayRes.denied).toBe(true)

      // 3b. Ticket assignment init (id='bots:assign:t82at91w7') -> BLOCKED!
      emitSessionEvent(bossTicketSessionId, {
        type: 'message/user',
        id: 'bots:assign:t82at91w7',
        source: { kind: 'user' },
        content: [{ type: 'text', text: 'New task t82at91w7 from @zp: 已登录，请执行盘点' }]
      })
      const assignRes = await invokeHandover(bossTicketSessionId, {
        platform: 'boss',
        action: 'verify_and_recover',
        confirmedByUser: true,
        userCommandQuote: '已登录，请执行盘点'
      })
      expect(assignRes.denied).toBe(true)

      // 3c. Schedule-originated ticket even with direct user message -> BLOCKED!
      emitSessionEvent(scheduledBossTicketSessionId, {
        type: 'message/user',
        id: 'bots:msg:tsched999:direct-1',
        source: { kind: 'user' },
        content: [{ type: 'text', text: '已登录' }]
      })
      const schedTicketRes = await invokeHandover(scheduledBossTicketSessionId, {
        platform: 'boss',
        action: 'verify_and_recover',
        confirmedByUser: true,
        userCommandQuote: '已登录'
      })
      expect(schedTicketRes.denied).toBe(true)

      // 3d. Cross-platform mismatch (@boss ticket attempting zhilian) & unauthorized @liepin ticket -> BLOCKED!
      emitSessionEvent(bossTicketSessionId, {
        type: 'message/user',
        id: 'bots:msg:t82at91w7:direct-zl',
        source: { kind: 'user' },
        content: [{ type: 'text', text: '已登录' }]
      })
      const crossPlatRes = await invokeHandover(bossTicketSessionId, {
        platform: 'zhilian',
        action: 'verify_and_recover',
        confirmedByUser: true,
        userCommandQuote: '已登录'
      })
      expect(crossPlatRes.denied).toBe(true)

      emitSessionEvent(liepinTicketSessionId, {
        type: 'message/user',
        id: 'bots:msg:tlp999:direct-lp',
        source: { kind: 'user' },
        content: [{ type: 'text', text: '已登录' }]
      })
      const lpTicketRes = await invokeHandover(liepinTicketSessionId, {
        platform: 'boss',
        action: 'verify_and_recover',
        confirmedByUser: true,
        userCommandQuote: '已登录'
      })
      expect(lpTicketRes.denied).toBe(true)

      // 3e. External DingTalk session, quote/relay/question/negation, model-rewritten quote, and @xs -> BLOCKED!
      emitSessionEvent(zpSessionId, {
        type: 'message/user',
        id: 'dt-msg-1',
        source: { kind: 'user' },
        content: [
          {
            type: 'text',
            text: '[DINGTALK_HM_SESSION]\n[DINGTALK_SCENE:hm_qa]\n已登录，帮我恢复BOSS'
          }
        ]
      })
      const dtRes = await invokeHandover(zpSessionId, {
        platform: 'boss',
        action: 'verify_and_recover',
        confirmedByUser: true,
        userCommandQuote: '已登录，帮我恢复BOSS'
      })
      expect(dtRes.denied).toBe(true)

      emitSessionEvent(zpSessionId, {
        type: 'message/user',
        id: 'panel-msg-question',
        source: { kind: 'user' },
        content: [{ type: 'text', text: '处理好了没？' }]
      })
      const questionRes = await invokeHandover(zpSessionId, {
        platform: 'boss',
        action: 'verify_and_recover',
        confirmedByUser: true,
        userCommandQuote: '处理好了没？'
      })
      expect(questionRes.denied).toBe(true)

      // Model tries to forge userCommandQuote="已处理" when HR actually said "看看进度"
      emitSessionEvent(zpSessionId, {
        type: 'message/user',
        id: 'panel-msg-progress',
        source: { kind: 'user' },
        content: [{ type: 'text', text: '看看进度' }]
      })
      const forgedQuoteRes = await invokeHandover(zpSessionId, {
        platform: 'boss',
        action: 'verify_and_recover',
        confirmedByUser: true,
        userCommandQuote: '已处理'
      })
      expect(forgedQuoteRes.denied).toBe(true)

      // @xs stays 100% blocked
      emitSessionEvent(xsSessionId, {
        type: 'message/user',
        id: 'xs-msg-1',
        source: { kind: 'user' },
        content: [{ type: 'text', text: '已处理' }]
      })
      const xsRes = await invokeHandover(xsSessionId, {
        platform: 'boss',
        action: 'verify_and_recover',
        confirmedByUser: true,
        userCommandQuote: '已处理'
      })
      expect(xsRes.denied).toBe(true)

      expect(cliCalls.length).toBe(cliBeforeNeg)

      // 4. Real platform risk stop (BOSS_RISK_BLOCKED) MUST NEVER be cleared by verify_and_recover!
      // Close the previous [DINGTALK_HM_SESSION] turn cleanly before testing normal @zp HR turn.
      emitSessionEvent(zpSessionId, { type: 'turn/end', turnId: 'dt-turn-1' })
      emitSessionEvent(zpSessionId, { type: 'turn/start', turnId: 'hr-risk-turn-1' })
      await writeBossSessionStop('BOSS_RISK_BLOCKED', 'risk')
      await host.coordinator.hydrateFromExistingSession('boss')
      emitSessionEvent(zpSessionId, {
        type: 'message/user',
        id: 'panel-msg-risk',
        source: { kind: 'user' },
        content: [{ type: 'text', text: '已处理' }]
      })
      const riskRes = await invokeHandover(zpSessionId, {
        platform: 'boss',
        action: 'verify_and_recover',
        confirmedByUser: true,
        userCommandQuote: '已处理'
      })
      expect(riskRes.denied).toBe(false)
      expect(riskRes.result?.ok).toBe(false)
      expect(riskRes.result?.recovered).toBe(false)
      expect(riskRes.result?.code).toBe('REAL_PLATFORM_RISK_PRESERVED')
      expect(cliCalls.length).toBe(cliBeforeNeg)
    } finally {
      host.dispose()
    }
  })

  it('replays weixiaolan 10:29-10:32 SpecialistBlockerWatcher sequence: classifies BOSS_SESSION_INVALID as auth (not risk), honors native bots:report delivery on rolled-over panel thread, coalesces tool+ticket pushes, and preserves platform cooldown on ticket resume', async () => {
    vi.useFakeTimers()
    const baseNow = Date.parse('2026-12-25T02:29:00.000Z')
    vi.setSystemTime(baseNow)

    const root = await makeTempDir('item720-wxl-watcher-')
    const workspace = path.join(root, 'workspace')
    const stateRoot = path.join(root, 'state')
    const botsDir = path.join(root, 'bots')
    const bossDir = path.join(stateRoot, 'boss-operations')
    await fs.mkdir(bossDir, { recursive: true })
    await fs.mkdir(workspace, { recursive: true })

    const activeZpSession = 'session-babe4897-today'
    const prevDayZpSession = 'session-d916da29-yesterday'
    await writeJson(path.join(botsDir, 'bots.json'), {
      version: 1,
      bots: [
        { id: 'bot-zp', handle: 'zp', name: '招聘总控', role: 'primary', sessionId: activeZpSession },
        { id: 'bot-boss', handle: 'boss', name: 'BOSS专员', role: 'bot', sessionId: 'session-boss-home' }
      ]
    })
    await writeJson(path.join(botsDir, 'tickets.json'), { version: 1, tickets: [] })

    const wakeups: Array<{ id: string; text: string }> = []
    const fakeAgent: DshWakeableAgentLike = {
      status: 'idle',
      session: { id: activeZpSession },
      followup: (msg) => {
        const m = msg as { id?: string; content?: Array<{ text?: string }> }
        wakeups.push({
          id: String(m?.id ?? ''),
          text: String(m?.content?.[0]?.text ?? '')
        })
      }
    }

    const configStore = new ConfigStore({ hrWorkspace: workspace })
    const watcher = new SpecialistBlockerWatcher({
      hrWorkspace: workspace,
      platformStateRoot: stateRoot,
      botsCacheDir: botsDir,
      configStore,
      getAgents: () => ({ get: (id: string) => (id === activeZpSession ? fakeAgent : undefined) }),
      pollIntervalMs: 60_000,
      healthyRouteWatchMs: 5_000,
      toolBlockerGraceMs: 3_000,
      cooldownMs: 30 * 60_000,
      now: () => Date.now()
    })

    watcher.start()
    await watcher.scanOnce()
    try {
      // 1. BOSS_SESSION_INVALID with generic remediation text containing "安全验证或重新登录"
      // enters 3s grace timer; before grace fires, DSH natively delivers bots:report:t82at91w7:0 to @zp
      // and @zp replies visibly -> cancels pending tool_blocker grace push (0 duplicate pushes)!
      watcher.observeToolOrCliBlocker({
        platform: 'boss',
        accountSlotId: 'default',
        toolName: 'recruit_channel_inbox',
        sessionId: 'ticket-t82at91w7',
        errorCode: 'BOSS_SESSION_INVALID',
        errorMessage:
          'BOSS直聘登录态已失效（请在BOSS直聘官方页面完成安全验证或重新登录，确认状态正常后再试。）'
      })

      // 2. Before the 3s grace timer fires, DSH natively delivers bots:report:t82at91w7:0 to @zp's active session
      // and @zp replies visibly to HR -> cancels pending tool_blocker grace push!
      const reportAtMs = Date.now() + 1_000
      await writeJson(path.join(botsDir, 'tickets.json'), {
        version: 1,
        tickets: [
          {
            id: 't82at91w7',
            title: 'BOSS寻聘盘点',
            botId: 'bot-boss',
            sessionId: 'ticket-t82at91w7',
            requester: { kind: 'session', sessionId: prevDayZpSession, botId: 'bot-zp' },
            origin: { threadKey: `panel:${prevDayZpSession}` },
            reports: [{ at: reportAtMs, status: 'blocked', text: 'BOSS登录态已失效，请重新登录' }],
            createdAt: Date.now() - 86_400_000,
            updatedAt: reportAtMs
          }
        ]
      })

      watcher.observeSessionEvent(activeZpSession, {
        type: 'user/message',
        data: {
          id: `bots:report:t82at91w7:0:${reportAtMs}`,
          content: [{ type: 'text', text: 'Report from @boss on task t82at91w7 (blocked): BOSS登录态已失效' }]
        }
      })
      watcher.observeSessionEvent(activeZpSession, {
        type: 'assistant/message',
        data: {
          message: {
            content: [{ type: 'text', text: 'BOSS直聘登录态已失效，请扫码登录后回复「已处理」。' }]
          }
        }
      })

      // Scan tickets (even with rolled-over panel:session-yesterday) + advance past grace & watch timers -> 0 duplicate watcher pushes!
      await watcher.scanOnce()
      await vi.advanceTimersByTimeAsync(10_000)
      expect(wakeups).toHaveLength(0)

      // 3. After BOSS recovers from t82at91w7, simulate a fresh ticket (tcoalsce1) where NO native report arrives:
      // BOSS_SESSION_INVALID with generic "完成安全验证或重新登录" remediation MUST classify as 'auth' (NOT 'risk'),
      // push once, and coalesce ticket_blocked arriving 2s later for same (ticketId, slotKey)!
      watcher.markPlatformRecovered('boss', 'default')
      await vi.advanceTimersByTimeAsync(20_000)
      watcher.observeToolOrCliBlocker({
        platform: 'boss',
        accountSlotId: 'default',
        toolName: 'recruit_channel_inbox',
        sessionId: 'ticket-tcoalsce1',
        errorCode: 'BOSS_SESSION_INVALID',
        errorMessage:
          'BOSS直聘登录态已失效（请在BOSS直聘官方页面完成安全验证或重新登录，确认状态正常后再试。）'
      })
      await vi.advanceTimersByTimeAsync(3_100)
      expect(wakeups).toHaveLength(1)
      expect(wakeups[0]?.id.startsWith(BLOCKER_MESSAGE_ID_PREFIX)).toBe(true)
      const activeAfterGrace = watcher.listActiveAlerts()
      expect(activeAfterGrace.some((a) => a.fingerprint === 'platform:boss:default:incident:auth')).toBe(true)
      expect(activeAfterGrace.some((a) => a.fingerprint === 'platform:boss:default:incident:risk')).toBe(false)
      expect(activeAfterGrace.find((a) => a.fingerprint === 'platform:boss:default:incident:auth')?.title).toContain(
        '登录/授权失效'
      )

      await writeJson(path.join(botsDir, 'tickets.json'), {
        version: 1,
        tickets: [
          {
            id: 'tcoalsce1',
            title: 'BOSS二次触发',
            botId: 'bot-boss',
            sessionId: 'ticket-tcoalsce1',
            requester: { kind: 'session', sessionId: 'session-dead', botId: 'bot-zp' },
            origin: { threadKey: 'panel:session-dead:msg-topic-1' },
            reports: [{ at: Date.now(), status: 'blocked', text: 'BOSS登录态已失效' }],
            createdAt: Date.now() - 5_000,
            updatedAt: Date.now()
          }
        ]
      })
      await watcher.scanOnce()
      expect(wakeups).toHaveLength(1)

      // 4. Ticket resumes when HR replies (latest report no longer blocked), then same BOSS_SESSION_INVALID triggers 10s later ->
      // platform cooldown MUST be preserved so @zp is NOT re-spammed!
      await writeJson(path.join(botsDir, 'tickets.json'), {
        version: 1,
        tickets: [
          {
            id: 'tcoalsce1',
            title: 'BOSS二次触发',
            botId: 'bot-boss',
            sessionId: 'ticket-tcoalsce1',
            requester: { kind: 'session', sessionId: 'session-dead', botId: 'bot-zp' },
            origin: { threadKey: 'panel:session-dead:msg-topic-1' },
            reports: [
              { at: Date.now() - 2_000, status: 'blocked', text: 'BOSS登录态已失效' },
              { at: Date.now(), status: 'progress', text: 'HR已回复，尝试复核' }
            ],
            createdAt: Date.now() - 10_000,
            updatedAt: Date.now()
          }
        ]
      })
      await watcher.scanOnce()

      await vi.advanceTimersByTimeAsync(10_000)
      watcher.observeToolOrCliBlocker({
        platform: 'boss',
        accountSlotId: 'default',
        toolName: 'recruit_channel_inbox',
        sessionId: 'ticket-tcoalsce1',
        errorCode: 'BOSS_SESSION_INVALID',
        errorMessage: 'BOSS直聘登录态已失效'
      })
      await vi.advanceTimersByTimeAsync(4_000)
      expect(wakeups).toHaveLength(1)
    } finally {
      watcher.dispose()
    }
  })
})

describe('Item #720 Round 2 Adversarial Counterexamples (P1-1 .. P1-4 + dsh-bots 0.24.2)', () => {
  it('P1-1: strictly isolates archived attachments across accounts (default vs slot-2) and across candidates sharing the same attachmentId', async () => {
    const root = await makeTempDir('item720-p1-1-iso-')
    const stateRoot = path.join(root, 'state')
    const cliCalls: Array<{ sub: string; slotKey: string; args: string[] }> = []
    let dlCounter = 0

    const host = createRecruitingHostPlugin({
      hrWorkspace: root,
      platformStateRoot: stateRoot,
      skipMobileBridge: true,
      secretStoreOptions: { mode: 'memory' },
      handoverCooldownRangeMs: [0, 0],
      sleep: async () => undefined,
      cliExecutor: async ({ args, env }) => {
        const sub = args[1] ?? ''
        cliCalls.push({ sub, slotKey: env?.RECRUITING_SLOT_KEY ?? 'zhilian:default', args: [...args] })
        if (sub === 'whoami') {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              ok: true,
              data: { ok: true, isLoggedIn: true, accountId: '980010', accountName: '智联测试号' }
            }),
            stderr: ''
          }
        }
        if (sub === 'download') {
          dlCounter += 1
          const outPdf = path.join(root, 'dl', `fresh-${dlCounter}.pdf`)
          const sha = await writeMinimalPdf(outPdf, `fresh-download-${dlCounter}`)
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              ok: true,
              data: { savedPath: outPdf, filename: `fresh-${dlCounter}.pdf`, sha256: sha }
            }),
            stderr: ''
          }
        }
        return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: { attachments: [] } }), stderr: '' }
      }
    })

    try {
      const slot2 = await host.configStore.addChannelAccountSlot('zhilian', { label: '副号B' })
      host.coordinator.syncConfiguredAccountSlots(host.configStore.listAllAccountSlotsSync())
      await host.coordinator.syncFromBrowserSnapshot('zhilian', {
        url: 'https://rd6.zhaopin.com/app/im',
        userAgent: 'Mozilla/5.0 Chrome/134.0',
        cookies: [
          { name: 'rt', value: 'rt-def', domain: '.zhaopin.com', path: '/' },
          { name: 'at', value: 'at-def', domain: '.zhaopin.com', path: '/' }
        ]
      })

      // 1. Seed verified attachment ONLY on slot-2 (NOT on default)
      const sharedAttId = '1799888877776666555'
      const slot2Pdf = path.join(root, 'seed', 'slot2-cand.pdf')
      await writeMinimalPdf(slot2Pdf, 'slot2-secret-pdf')
      await host.talentPoolStore.archiveVerifiedOriginalAttachment({
        platform: 'zhilian',
        accountId: slot2.accountId,
        uid: '88009901',
        name: '副号候选人',
        localPath: slot2Pdf,
        filename: `${sharedAttId}-slot2.pdf`,
        attachmentId: sharedAttId
      })

      // Default ledger MUST NOT see slot-2's archived attachment!
      const defaultLedger = await inspectLocalCandidateLedger(
        'zhilian',
        root,
        host.talentPoolStore,
        'default'
      )
      expect(defaultLedger.verifiedAttachmentUids.has('88009901')).toBe(false)
      expect(defaultLedger.verifiedAttachmentMetaByUid?.get('88009901')).toBeUndefined()

      // Default download for uid=88009901 with same attachmentId MUST NOT hit slot-2's archived path -> must execute CLI!
      const beforeDefaultDl = cliCalls.length
      const defaultDlRes = (await host.toolRegistry.invokeTool('recruit_channel_download', {
        platform: 'zhilian',
        account: 'default',
        uid: '88009901',
        input: { attachmentIdText: sharedAttId },
        execute: true
      })) as { ok: boolean; data: Record<string, unknown> }
      expect(defaultDlRes.ok).toBe(true)
      expect(defaultDlRes.data.skippedNetworkDownload).not.toBe(true)
      expect(cliCalls.slice(beforeDefaultDl).some((c) => c.sub === 'download')).toBe(true)

      // 2. Cross-candidate shared attachmentId on SAME account (default):
      // Candidate Y (12990001) has archived PDF with attId = sharedAttId2.
      // Fresh Candidate X (12990002) requests same sharedAttId2 -> MUST NOT match Candidate Y!
      const sharedAttId2 = '1799000011112222333'
      const candYPdf = path.join(root, 'seed', 'cand-y.pdf')
      await writeMinimalPdf(candYPdf, 'candidate-Y-only-pdf')
      await host.talentPoolStore.archiveVerifiedOriginalAttachment({
        platform: 'zhilian',
        accountId: 'default',
        uid: '12990001',
        name: '候选人Y',
        localPath: candYPdf,
        filename: `${sharedAttId2}-candY.pdf`,
        attachmentId: sharedAttId2
      })
      const beforeCandX = cliCalls.length
      const candXAttRes = (await host.toolRegistry.invokeTool('recruit_channel_attachments', {
        platform: 'zhilian',
        account: 'default',
        uid: '12990002',
        input: { attachmentIdText: sharedAttId2 },
        force: true
      })) as { ok: boolean; data: Record<string, unknown> }
      expect(candXAttRes.data.alreadyArchived).not.toBe(true)
      const candXDlRes = (await host.toolRegistry.invokeTool('recruit_channel_download', {
        platform: 'zhilian',
        account: 'default',
        uid: '12990002',
        input: { attachmentIdText: sharedAttId2 },
        execute: true
      })) as { ok: boolean; data: Record<string, unknown> }
      expect(candXDlRes.ok).toBe(true)
      expect(candXDlRes.data.skippedNetworkDownload).not.toBe(true)
      expect(cliCalls.slice(beforeCandX).some((c) => c.sub === 'download')).toBe(true)
    } finally {
      host.dispose()
    }
  })

  it('P1-2: separates BOSS attachmentIndex 0 vs 1, never false-skips next-day attachment B, returns exact file for A vs B, and fails open on 1-byte/truncated corrupt local archive', async () => {
    const root = await makeTempDir('item720-p1-2-boss-ver-')
    const stateRoot = path.join(root, 'state')
    const bossDir = path.join(stateRoot, 'boss-operations')
    await fs.mkdir(bossDir, { recursive: true })

    const cliCalls: Array<{ sub: string; args: string[] }> = []
    let nextBossPdfMarker = 'boss-idx0-A'
    let nextBossPdfName = 'cand-resume-A.pdf'
    let convSendTimeIso = '2026-12-23T06:00:00.000Z'

    const host = createRecruitingHostPlugin({
      hrWorkspace: root,
      platformStateRoot: stateRoot,
      platformSessionPaths: { boss: path.join(bossDir, 'session.json') },
      skipMobileBridge: true,
      secretStoreOptions: { mode: 'memory' },
      handoverCooldownRangeMs: [0, 0],
      sleep: async () => undefined,
      cliExecutor: async ({ args }) => {
        const sub = args[1] ?? ''
        cliCalls.push({ sub, args: [...args] })
        if (sub === 'whoami') {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              ok: true,
              data: {
                ok: true,
                isLoggedIn: true,
                identity: { userId: '501009', name: 'BOSS测试号' },
                accountName: 'BOSS测试号'
              }
            }),
            stderr: ''
          }
        }
        if (sub === 'conversations') {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              ok: true,
              data: {
                items: [
                  {
                    uid: '77001001',
                    name: '张测试',
                    unreadCount: 1,
                    lastSendTime: convSendTimeIso,
                    lastMessage: '我发了新版简历附件'
                  }
                ]
              }
            }),
            stderr: ''
          }
        }
        if (sub === 'download') {
          const outPdf = path.join(root, 'dl', `${nextBossPdfMarker}-${nextBossPdfName}`)
          const sha = await writeMinimalPdf(outPdf, nextBossPdfMarker)
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              ok: true,
              data: { savedPath: outPdf, filename: nextBossPdfName, sha256: sha }
            }),
            stderr: ''
          }
        }
        return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: {} }), stderr: '' }
      }
    })

    try {
      await host.coordinator.syncFromBrowserSnapshot('boss', {
        url: 'https://www.zhipin.com/web/chat/index',
        userAgent: 'Mozilla/5.0 Chrome/134.0',
        cookies: [
          { name: 'wt2', value: 'wt2-boss', domain: '.zhipin.com', path: '/', httpOnly: true },
          { name: 'zp_stoken', value: 'stoken-boss', domain: '.zhipin.com', path: '/' }
        ]
      })

      const day1Ms = Date.parse('2026-12-23T06:00:00.000Z')

      await host.inboxReconcileStore.recordObservedThreads(
        'boss',
        'default',
        [
          {
            uid: '77001001',
            sessionId: 'boss-sess-1',
            origin: 'recruiterInitiated',
            unreadCount: 1,
            hasExplicitAttachmentCard: true,
            lastMsgTimeMs: day1Ms,
            lastSenderRole: 'candidate'
          }
        ],
        day1Ms
      )

      // 1. Download BOSS attachmentIndex 0 -> archives PDF A
      nextBossPdfMarker = 'boss-attachment-A-v1'
      nextBossPdfName = 'resume-A.pdf'
      const dl0 = (await host.toolRegistry.invokeTool('recruit_channel_download', {
        platform: 'boss',
        uid: '77001001',
        input: { attachmentIndex: 0 },
        execute: true
      })) as { ok: boolean; data: { workbenchArchived?: { sha256?: string }; savedPath?: string } }
      expect(dl0.ok).toBe(true)
      const shaA = dl0.data.workbenchArchived?.sha256
      expect(shaA).toMatch(/^[a-f0-9]{64}$/)

      // 2. Requesting BOSS attachmentIndex 1 MUST NOT false-hit index 0 -> executes real CLI & archives PDF B!
      const callsBeforeIdx1 = cliCalls.length
      nextBossPdfMarker = 'boss-attachment-B-v2'
      nextBossPdfName = 'resume-B.pdf'
      const dl1 = (await host.toolRegistry.invokeTool('recruit_channel_download', {
        platform: 'boss',
        uid: '77001001',
        input: { attachmentIndex: 1 },
        execute: true
      })) as { ok: boolean; data: { skippedNetworkDownload?: boolean; workbenchArchived?: { sha256?: string } } }
      expect(dl1.ok).toBe(true)
      expect(dl1.data.skippedNetworkDownload).not.toBe(true)
      expect(cliCalls.slice(callsBeforeIdx1).some((c) => c.sub === 'download')).toBe(true)
      const shaB = dl1.data.workbenchArchived?.sha256
      expect(shaB).toMatch(/^[a-f0-9]{64}$/)
      expect(shaB).not.toBe(shaA)

      // 3. Re-requesting index 0 returns EXACT file A (shaA); re-requesting index 1 returns EXACT file B (shaB) at 0 CLI!
      const callsBeforeExact = cliCalls.length
      const replay0 = (await host.toolRegistry.invokeTool('recruit_channel_download', {
        platform: 'boss',
        uid: '77001001',
        input: { attachmentIndex: 0 },
        execute: true
      })) as { ok: boolean; data: { skippedNetworkDownload?: boolean; sha256?: string; savedPath?: string } }
      expect(replay0.data.skippedNetworkDownload).toBe(true)
      expect(replay0.data.sha256).toBe(shaA)

      const replay1 = (await host.toolRegistry.invokeTool('recruit_channel_download', {
        platform: 'boss',
        uid: '77001001',
        input: { attachmentIndex: 1 },
        execute: true
      })) as { ok: boolean; data: { skippedNetworkDownload?: boolean; sha256?: string; savedPath?: string } }
      expect(replay1.data.skippedNetworkDownload).toBe(true)
      expect(replay1.data.sha256).toBe(shaB)
      expect(replay0.data.savedPath).not.toBe(replay1.data.savedPath)
      expect(cliCalls.length).toBe(callsBeforeExact)

      // 4. Corrupt archived file A on disk with 1 byte ("x") -> MUST fail open and re-download via real CLI!
      await fs.writeFile(replay0.data.savedPath!, 'x', 'utf8')
      const callsBeforeCorrupt = cliCalls.length
      nextBossPdfMarker = 'boss-attachment-A-healed'
      nextBossPdfName = 'resume-A-healed.pdf'
      const healedDl = (await host.toolRegistry.invokeTool('recruit_channel_download', {
        platform: 'boss',
        uid: '77001001',
        input: { attachmentIndex: 0 },
        execute: true
      })) as { ok: boolean; data: { skippedNetworkDownload?: boolean } }
      expect(healedDl.ok).toBe(true)
      expect(healedDl.data.skippedNetworkDownload).not.toBe(true)
      expect(cliCalls.slice(callsBeforeCorrupt).some((c) => c.sub === 'download')).toBe(true)

      // 5. Next-day new attachment in same conversation:
      // Backdate archivedVersions timestamps to day1, then observe day2 message ->
      // conversations MUST NOT stamp attachmentAlreadyArchived=true, AND download(attachmentIndex: 0) MUST NOT skip!
      const detail = await host.talentPoolStore.getTalentPoolCandidate('77001001', 'boss', 'default')
      const profilePath = path.join(
        path.dirname(path.dirname(detail!.profile.attachment.archivedPath!)),
        'profile.json'
      )
      const profJson = JSON.parse(await fs.readFile(profilePath, 'utf8')) as {
        attachment: { archivedAt: string; archivedVersions?: Array<{ archivedAt: string }> }
      }
      profJson.attachment.archivedAt = '2026-12-23T06:00:00.000Z'
      for (const v of profJson.attachment.archivedVersions ?? []) {
        v.archivedAt = '2026-12-23T06:00:00.000Z'
      }
      await fs.writeFile(profilePath, JSON.stringify(profJson, null, 2), 'utf8')
      const idxPath = host.talentPoolStore.getIndexFilePath()
      const idxDoc = JSON.parse(await fs.readFile(idxPath, 'utf8')) as {
        entries: Record<string, { attachmentArchivedAt?: string; archivedVersions?: Array<{ archivedAt: string }> }>
      }
      for (const e of Object.values(idxDoc.entries)) {
        e.attachmentArchivedAt = '2026-12-23T06:00:00.000Z'
        for (const v of e.archivedVersions ?? []) v.archivedAt = '2026-12-23T06:00:00.000Z'
      }
      await fs.writeFile(idxPath, JSON.stringify(idxDoc, null, 2), 'utf8')

      convSendTimeIso = '2026-12-24T10:00:00.000Z'
      const convDay2 = (await host.toolRegistry.invokeTool('recruit_channel_conversations', {
        platform: 'boss',
        unread: true
      })) as { ok: boolean; data: { items: Array<Record<string, unknown>> } }
      expect(convDay2.data.items[0]?.attachmentAlreadyArchived).not.toBe(true)

      // Item #720 R2-P1-2: NO manual recordObservedThreads() — conversations alone persisted day2 activity,
      // so direct download(attachmentIndex: 0) MUST fail open to real CLI download!
      const callsBeforeDay2 = cliCalls.length
      nextBossPdfMarker = 'boss-day2-new-attachment'
      nextBossPdfName = 'resume-day2.pdf'
      const day2Dl = (await host.toolRegistry.invokeTool('recruit_channel_download', {
        platform: 'boss',
        uid: '77001001',
        input: { attachmentIndex: 0 },
        execute: true
      })) as { ok: boolean; data: { skippedNetworkDownload?: boolean } }
      expect(day2Dl.ok).toBe(true)
      expect(day2Dl.data.skippedNetworkDownload).not.toBe(true)
      expect(cliCalls.slice(callsBeforeDay2).some((c) => c.sub === 'download')).toBe(true)

      // 6. Named attachment A vs B on Zhilian: requesting A returns A's exact file & sha, NOT B's!
      await host.coordinator.syncFromBrowserSnapshot('zhilian', {
        url: 'https://rd6.zhaopin.com/app/im',
        userAgent: 'Mozilla/5.0 Chrome/134.0',
        cookies: [
          { name: 'rt', value: 'rt-zl', domain: '.zhaopin.com', path: '/' },
          { name: 'at', value: 'at-zl', domain: '.zhaopin.com', path: '/' }
        ]
      })
      const pdfA = path.join(root, 'seed', 'zl-A.pdf')
      const pdfB = path.join(root, 'seed', 'zl-B.pdf')
      const shaZlA = await writeMinimalPdf(pdfA, 'zl-version-A-content')
      const shaZlB = await writeMinimalPdf(pdfB, 'zl-version-B-content')
      await host.talentPoolStore.archiveVerifiedOriginalAttachment({
        platform: 'zhilian',
        accountId: 'default',
        uid: '12998877',
        localPath: pdfA,
        filename: '1700000000000000001-A.pdf',
        attachmentId: '1700000000000000001'
      })
      await host.talentPoolStore.archiveVerifiedOriginalAttachment({
        platform: 'zhilian',
        accountId: 'default',
        uid: '12998877',
        localPath: pdfB,
        filename: '1700000000000000002-B.pdf',
        attachmentId: '1700000000000000002'
      })
      const dlZlA = (await host.toolRegistry.invokeTool('recruit_channel_download', {
        platform: 'zhilian',
        uid: '12998877',
        input: { attachmentIdText: '1700000000000000001' },
        execute: true
      })) as { ok: boolean; data: { skippedNetworkDownload?: boolean; sha256?: string; savedPath?: string } }
      expect(dlZlA.data.skippedNetworkDownload).toBe(true)
      expect(dlZlA.data.sha256).toBe(shaZlA)
      const dlZlB = (await host.toolRegistry.invokeTool('recruit_channel_download', {
        platform: 'zhilian',
        uid: '12998877',
        input: { attachmentIdText: '1700000000000000002' },
        execute: true
      })) as { ok: boolean; data: { skippedNetworkDownload?: boolean; sha256?: string; savedPath?: string } }
      expect(dlZlB.data.skippedNetworkDownload).toBe(true)
      expect(dlZlB.data.sha256).toBe(shaZlB)
      expect(dlZlA.data.savedPath).not.toBe(dlZlB.data.savedPath)
    } finally {
      host.dispose()
    }
  })

  it('P1-3: older history or re-reading archived A NEVER clears pending newer attachment B, and missingStorePendingRows preserves B in inbox projection', async () => {
    const root = await makeTempDir('item720-p1-3-pending-b-')
    const stateRoot = path.join(root, 'state')
    const day1Iso = '2026-12-23T06:00:00.000Z'
    const day1Ms = Date.parse(day1Iso)
    const day2Ms = Date.parse('2026-12-24T12:00:00.000Z')
    const attIdA = '1788000000000000001'
    const attIdB = '1788000000000000002'

    const host = createRecruitingHostPlugin({
      hrWorkspace: root,
      platformStateRoot: stateRoot,
      skipMobileBridge: true,
      secretStoreOptions: { mode: 'memory' },
      handoverCooldownRangeMs: [0, 0],
      sleep: async () => undefined,
      cliExecutor: async ({ args }) => {
        const sub = args[1] ?? ''
        if (sub === 'whoami') {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              ok: true,
              data: { ok: true, isLoggedIn: true, accountId: '980020', accountName: '智联P1-3号' }
            }),
            stderr: ''
          }
        }
        if (sub === 'history') {
          // Stale/older history page containing ONLY old attachment A (day1 < day2)!
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              ok: true,
              data: {
                ownUserId: '980020',
                userId: '12550001',
                sessionId: 'sess-p1-3',
                hasMore: true,
                messages: [
                  {
                    msgId: 'msg-A-day1',
                    senderId: '12550001',
                    senderType: 'CANDIDATE',
                    msgType: 177,
                    sendTime: day1Ms - 60_000,
                    content: JSON.stringify({
                      attachmentIdText: attIdA,
                      fileName: 'old-A.pdf'
                    })
                  }
                ]
              }
            }),
            stderr: ''
          }
        }
        if (sub === 'inbox') {
          // Unread sweep omits 12550001 (e.g. HR read it in browser) -> forces missingStorePendingRows path!
          return {
            exitCode: 0,
            stdout: JSON.stringify({ ok: true, data: { items: [], total: 0 } }),
            stderr: ''
          }
        }
        return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: {} }), stderr: '' }
      }
    })

    try {
      await host.coordinator.syncFromBrowserSnapshot('zhilian', {
        url: 'https://rd6.zhaopin.com/app/im',
        userAgent: 'Mozilla/5.0 Chrome/134.0',
        cookies: [
          { name: 'rt', value: 'rt-p13', domain: '.zhaopin.com', path: '/' },
          { name: 'at', value: 'at-p13', domain: '.zhaopin.com', path: '/' }
        ]
      })

      // Seed Day 1 archived attachment A
      const pdfA = path.join(root, 'seed', `${attIdA}-oldA.pdf`)
      const shaA = await writeMinimalPdf(pdfA, 'p1-3-old-A')
      const archivedA = await host.talentPoolStore.archiveVerifiedOriginalAttachment({
        platform: 'zhilian',
        accountId: 'default',
        uid: '12550001',
        name: '待收新版候选人',
        localPath: pdfA,
        filename: `${attIdA}-oldA.pdf`,
        attachmentId: attIdA
      })
      const detail = await host.talentPoolStore.getTalentPoolCandidate(archivedA.uid, 'zhilian', 'default')
      const profPath = path.join(
        path.dirname(path.dirname(detail!.profile.attachment.archivedPath!)),
        'profile.json'
      )
      const profJson = JSON.parse(await fs.readFile(profPath, 'utf8')) as {
        attachment: { archivedAt: string; archivedVersions?: Array<{ archivedAt: string }> }
      }
      profJson.attachment.archivedAt = day1Iso
      for (const v of profJson.attachment.archivedVersions ?? []) v.archivedAt = day1Iso
      await fs.writeFile(profPath, JSON.stringify(profJson, null, 2), 'utf8')
      const idxPath = host.talentPoolStore.getIndexFilePath()
      const idxDoc = JSON.parse(await fs.readFile(idxPath, 'utf8')) as {
        entries: Record<string, { attachmentArchivedAt?: string; archivedVersions?: Array<{ archivedAt: string }> }>
      }
      for (const e of Object.values(idxDoc.entries)) {
        e.attachmentArchivedAt = day1Iso
        for (const v of e.archivedVersions ?? []) v.archivedAt = day1Iso
      }
      await fs.writeFile(idxPath, JSON.stringify(idxDoc, null, 2), 'utf8')

      // Day 1 thread downloaded A, then Day 2 thread receives NEWER pending attachment B!
      await host.inboxReconcileStore.recordObservedThreads(
        'zhilian',
        'default',
        [
          {
            uid: '12550001',
            sessionId: 'sess-p1-3',
            origin: 'recruiterInitiated',
            hasExplicitAttachmentCard: true,
            attachmentIdText: attIdA,
            lastMsgTimeMs: day1Ms - 60_000,
            lastMsgId: 'msg-A-day1',
            lastMessageFingerprint: 'fp-A',
            lastSenderRole: 'candidate'
          }
        ],
        day1Ms
      )
      await host.inboxReconcileStore.markAttachmentVerified('zhilian', 'default', '12550001', shaA, day1Ms, {
        attachmentId: attIdA,
        messageFingerprint: 'fp-A'
      })
      await host.inboxReconcileStore.recordObservedThreads(
        'zhilian',
        'default',
        [
          {
            uid: '12550001',
            sessionId: 'sess-p1-3',
            origin: 'recruiterInitiated',
            hasExplicitAttachmentCard: true,
            attachmentIdText: attIdB,
            lastMsgTimeMs: day2Ms,
            lastMsgId: 'msg-B-day2',
            lastMessageFingerprint: 'fp-B',
            lastSenderRole: 'candidate'
          }
        ],
        day2Ms
      )

      const beforeCheck = await host.inboxReconcileStore.getThread('zhilian', 'default', '12550001')
      expect(beforeCheck?.attachmentState).toBe('pending_download')
      expect(beforeCheck?.pendingAttachmentIds).toContain(attIdB)

      // 1. Re-reading/downloading old attachment A (0-network replay) MUST NOT clear pending newer B or taint fp-B!
      const replayA = (await host.toolRegistry.invokeTool('recruit_channel_download', {
        platform: 'zhilian',
        uid: '12550001',
        input: { attachmentIdText: attIdA },
        execute: true
      })) as { ok: boolean; data: { skippedNetworkDownload?: boolean } }
      expect(replayA.data.skippedNetworkDownload).toBe(true)
      const afterReplayA = await host.inboxReconcileStore.getThread('zhilian', 'default', '12550001')
      expect(afterReplayA?.attachmentState).toBe('pending_download')
      expect(afterReplayA?.pendingAttachmentIds).toContain(attIdB)
      expect(afterReplayA?.downloadedAttachmentFingerprints ?? []).not.toContain('fp-B')

      // 2. Older history page containing ONLY A (day1 < day2) MUST NOT clear pending newer B!
      await host.toolRegistry.invokeTool('recruit_channel_history', {
        platform: 'zhilian',
        uid: '12550001'
      })
      const afterOldHistory = await host.inboxReconcileStore.getThread('zhilian', 'default', '12550001')
      expect(afterOldHistory?.attachmentState).toBe('pending_download')
      expect(afterOldHistory?.pendingAttachmentIds).toContain(attIdB)

      // 3. inbox reconcile when unread sweep omits 12550001 (missingStorePendingRows path) MUST preserve pending_download!
      const inboxOut = (await host.toolRegistry.invokeTool('recruit_channel_inbox', {
        platform: 'zhilian',
        mode: 'reconcile'
      })) as {
        ok: boolean
        data: {
          reconcileSummary?: { pendingAttachmentCount?: number }
          items?: Array<{ uid?: string; attachmentState?: string }>
        }
      }
      expect(inboxOut.ok).toBe(true)
      const itemB = (inboxOut.data.items ?? []).find((x) => x.uid === '12550001')
      expect(itemB?.attachmentState).toBe('pending_download')
      expect((inboxOut.data.reconcileSummary?.pendingAttachmentCount ?? 0) >= 1).toBe(true)
      const afterInbox = await host.inboxReconcileStore.getThread('zhilian', 'default', '12550001')
      expect(afterInbox?.attachmentState).toBe('pending_download')
    } finally {
      host.dispose()
    }
  })

  it('P1-4: auth/session_expired report from Ticket 1 NEVER swallows Ticket 2 CAPTCHA alert or brand-new risk platform-stop.json on the same slot', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(Date.parse('2026-12-25T03:00:00.000Z'))

    const root = await makeTempDir('item720-p1-4-watcher-')
    const workspace = path.join(root, 'workspace')
    const stateRoot = path.join(root, 'state')
    const botsDir = path.join(root, 'bots')
    const bossDir = path.join(stateRoot, 'boss-operations')
    await fs.mkdir(bossDir, { recursive: true })
    await fs.mkdir(workspace, { recursive: true })

    const activeZpSession = 'session-zp-p1-4'
    await writeJson(path.join(botsDir, 'bots.json'), {
      version: 1,
      bots: [
        { id: 'bot-zp', handle: 'zp', name: '招聘总控', role: 'primary', sessionId: activeZpSession },
        { id: 'bot-boss', handle: 'boss', name: 'BOSS专员', role: 'bot', sessionId: 'session-boss-home' }
      ]
    })
    await writeJson(path.join(botsDir, 'tickets.json'), {
      version: 1,
      tickets: [
        {
          id: 'tauth0001',
          title: 'BOSS登录态任务',
          botId: 'bot-boss',
          sessionId: 'ticket-tauth0001',
          requester: { kind: 'session', sessionId: activeZpSession, botId: 'bot-zp' },
          origin: { threadKey: `panel:${activeZpSession}` },
          createdAt: Date.now() - 30_000,
          updatedAt: Date.now() - 10_000
        },
        {
          id: 'tcapt0002',
          title: 'BOSS寻聘任务2',
          botId: 'bot-boss',
          sessionId: 'ticket-tcapt0002',
          requester: { kind: 'session', sessionId: activeZpSession, botId: 'bot-zp' },
          origin: { threadKey: `panel:${activeZpSession}` },
          createdAt: Date.now() - 20_000,
          updatedAt: Date.now() - 5_000
        }
      ]
    })

    const wakeups: Array<{ id: string; text: string }> = []
    const fakeAgent: DshWakeableAgentLike = {
      status: 'idle',
      session: { id: activeZpSession },
      followup: (msg) => {
        const m = msg as { id?: string; content?: Array<{ text?: string }> }
        wakeups.push({ id: String(m?.id ?? ''), text: String(m?.content?.[0]?.text ?? '') })
      }
    }

    const configStore = new ConfigStore({ hrWorkspace: workspace })
    const watcher = new SpecialistBlockerWatcher({
      hrWorkspace: workspace,
      platformStateRoot: stateRoot,
      botsCacheDir: botsDir,
      configStore,
      getAgents: () => ({ get: (id: string) => (id === activeZpSession ? fakeAgent : undefined) }),
      pollIntervalMs: 60_000,
      healthyRouteWatchMs: 5_000,
      graceWindowMs: 3_000,
      cooldownMs: 30 * 60_000,
      now: () => Date.now()
    })

    watcher.start()
    await watcher.scanOnce()
    try {
      // 1. Ticket 2 hits independent BOSS_CAPTCHA_REQUIRED (risk)
      watcher.observeToolOrCliBlocker({
        platform: 'boss',
        accountSlotId: 'default',
        toolName: 'recruit_channel_search',
        sessionId: 'ticket-tcapt0002',
        errorCode: 'CAPTCHA_REQUIRED',
        errorMessage: 'BOSS触发滑块验证码，需要人工处理'
      })

      // 2. 500ms later, Ticket 1 sends a native session_expired (auth) report on the SAME slot boss:default!
      await vi.advanceTimersByTimeAsync(500)
      const authReportAt = Date.now()
      watcher.observeSessionEvent(activeZpSession, {
        type: 'user/message',
        data: {
          id: `bots:report:tauth0001:0:${authReportAt}`,
          content: [
            {
              type: 'text',
              text: 'Report from @boss on task tauth0001 (blocked): BOSS登录态已失效，请重新扫码登录'
            }
          ]
        }
      })

      // Advance past grace window -> Ticket 2's CAPTCHA alert MUST NOT be swallowed!
      await vi.advanceTimersByTimeAsync(3_000)
      expect(wakeups.length).toBeGreaterThanOrEqual(1)
      expect(wakeups.some((w) => w.text.includes('风控') || w.text.includes('滑块') || w.text.includes('CAPTCHA'))).toBe(
        true
      )

      // 3. Brand-new risk platform-stop.json written right after another Ticket 1 auth report MUST ALSO escalate!
      const wakeupsBeforeStop = wakeups.length
      watcher.observeSessionEvent(activeZpSession, {
        type: 'user/message',
        data: {
          id: `bots:report:tauth0001:1:${Date.now()}`,
          content: [{ type: 'text', text: 'Report from @boss on task tauth0001 (blocked): BOSS登录态失效' }]
        }
      })
      await writeJson(path.join(bossDir, 'platform-stop.json'), {
        stopped: true,
        platform: 'boss',
        code: 'BOSS_RISK_BLOCKED',
        signal: 'BOSS_RISK_BLOCKED',
        stopCategory: 'risk',
        reason: 'BOSS触发风控滑块验证',
        eventId: 'evt-risk-new-001',
        recordedAt: new Date(Date.now()).toISOString()
      })
      await watcher.scanOnce()
      await vi.advanceTimersByTimeAsync(3_500)
      expect(wakeups.length).toBeGreaterThan(wakeupsBeforeStop)
    } finally {
      watcher.dispose()
    }
  })

  it('dsh-bots 0.24.2 security audit: blocks Status check / Retry / Recovery / Bot-no-sid / Telegram / DingTalk events carrying source.kind=user while allowing genuine bots:msg & bots:panel HR replies', () => {
    const adversarialEvents: Array<{ label: string; ev: Record<string, unknown> }> = [
      {
        label: 'dsh-bots nudge (Status check with user source & misleading title)',
        ev: {
          type: 'user/message',
          data: {
            id: 'bots:nudge:t82at91w7:1766630000000',
            source: { kind: 'user' },
            content: [
              {
                type: 'text',
                text: '[Status check] Task t82at91w7 ("已登录") has had no report for a while and nothing is running.'
              }
            ]
          }
        }
      },
      {
        label: 'dsh-bots auto-retry (bots:continue with user source)',
        ev: {
          type: 'user/message',
          data: {
            id: 'bots:continue:t82at91w7:1:1766630000000',
            source: { kind: 'user' },
            content: [
              {
                type: 'text',
                text: '[Retry 1] The last step of task t82at91w7 failed with a temporary error. 已登录'
              }
            ]
          }
        }
      },
      {
        label: 'dsh-bots restart recovery (bots:recover with user source)',
        ev: {
          type: 'user/message',
          data: {
            id: 'bots:recover:t82at91w7:1766630000000',
            source: { kind: 'user' },
            content: [
              {
                type: 'text',
                text: '[Recovery] DeepSeek Harness restarted while you were working on task t82at91w7: 已登录'
              }
            ]
          }
        }
      },
      {
        label: 'dsh-bots bot message without senderSessionId (falls back to source.kind=user)',
        ev: {
          type: 'user/message',
          data: {
            id: 'bots:msg:t82at91w7:bot-no-sid-001',
            source: { kind: 'user' },
            content: [
              { type: 'text', text: 'Bot message from @zp (招聘总控) about task t82at91w7:' },
              { type: 'text', text: '已登录\n\n(Answer in a report: bot_send_message with a status, without "to".)' }
            ]
          }
        }
      },
      {
        label: 'dsh-bots external chat channel (Telegram follow-up routed to ticket)',
        ev: {
          type: 'user/message',
          data: {
            id: 'bots:telegram:chat123:msg9:t82at91w7',
            source: { kind: 'user' },
            content: [{ type: 'text', text: '[Telegram · ExternalUser]\n已登录' }]
          }
        }
      },
      {
        label: 'DingTalk HM session forwarded to ticket',
        ev: {
          type: 'user/message',
          data: {
            id: 'bots:msg:t82at91w7:dt-001',
            source: { kind: 'user' },
            content: [{ type: 'text', text: '[DINGTALK_HM_SESSION]\n[DINGTALK_SCENE:hm_qa]\n已登录' }]
          }
        }
      }
    ]
    for (const tc of adversarialEvents) {
      expect(isDirectHumanTicketReplyEvent(tc.ev), `MUST block: ${tc.label}`).toBe(false)
    }

    // Genuine local HR panel replies MUST pass
    expect(
      isDirectHumanTicketReplyEvent({
        type: 'user/message',
        data: {
          id: 'bots:msg:t82at91w7:316f6c56-1031',
          source: { kind: 'user' },
          content: [{ type: 'text', text: '已登录' }]
        }
      })
    ).toBe(true)
    expect(
      isDirectHumanTicketReplyEvent({
        type: 'user/message',
        data: {
          id: 'bots:panel:pmsg-1031:t82at91w7',
          source: { kind: 'user' },
          content: [{ type: 'text', text: '已处理' }]
        }
      })
    ).toBe(true)
  })
})

describe('Item #720 Round 3 Blind-Review Edge-Case Counterexamples (R2-P1-1 .. R2-P1-5)', () => {
  it('R2-P1-1: conflicting Candidate Y uid + Candidate X candidateRef NEVER returns X archived file and NEVER writes X alias onto Y', async () => {
    const root = await makeTempDir('item720-r2-p1-1-conflict-')
    const stateRoot = path.join(root, 'state')
    let downloadCalls = 0

    const host = createRecruitingHostPlugin({
      hrWorkspace: root,
      platformStateRoot: stateRoot,
      skipMobileBridge: true,
      secretStoreOptions: { mode: 'memory' },
      handoverCooldownRangeMs: [0, 0],
      sleep: async () => undefined,
      cliExecutor: async ({ args }) => {
        const sub = args[1] ?? ''
        if (sub === 'whoami') {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              ok: true,
              data: { ok: true, isLoggedIn: true, accountId: '980071', accountName: '智联R2测试号' }
            }),
            stderr: ''
          }
        }
        if (sub === 'conversations') {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              ok: true,
              data: {
                items: [
                  {
                    // Conflicting conversation row: Candidate Y's uid paired with Candidate X's ref-cand-X!
                    uid: '12910002',
                    candidateRef: 'ref-cand-X',
                    lastSendTime: '2026-12-24T09:00:00.000Z',
                    unreadCount: 1,
                    lastMessage: '你好'
                  }
                ]
              }
            }),
            stderr: ''
          }
        }
        if (sub === 'attachments') {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              ok: true,
              data: { ok: true, attachmentId: '1799000000000000099' }
            }),
            stderr: ''
          }
        }
        if (sub === 'download') {
          downloadCalls += 1
          // Realistic Zhilian CLI mock: inspects --input JSON and returns X's PDF when passed X's attachmentId/evidence!
          const inpIdx = args.indexOf('--input')
          let attIdFromCli = ''
          if (inpIdx >= 0 && args[inpIdx + 1]) {
            const parsed = JSON.parse(await fs.readFile(args[inpIdx + 1]!, 'utf8')) as {
              attachmentId?: string
            }
            attIdFromCli = String(parsed.attachmentId ?? '')
          }
          const outPdf = path.join(root, 'dl', `cli-returned-${attIdFromCli || downloadCalls}.pdf`)
          if (attIdFromCli === '1799000000000000001' || attIdFromCli === '1799000000000000099') {
            await writeMinimalPdf(outPdf, 'candidate-X-original-resume')
          } else if (attIdFromCli === '1799000000000000002') {
            await writeMinimalPdf(outPdf, 'candidate-X2-original-resume')
          } else {
            await writeMinimalPdf(outPdf, `real-candidate-Y-pdf-${downloadCalls}`)
          }
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              ok: true,
              data: {
                ok: true,
                savedPath: outPdf,
                filename: path.basename(outPdf)
              }
            }),
            stderr: ''
          }
        }
        return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: {} }), stderr: '' }
      }
    })

    try {
      await host.coordinator.syncFromBrowserSnapshot('zhilian', {
        url: 'https://rd6.zhaopin.com/app/im',
        userAgent: 'Mozilla/5.0 Chrome/134.0',
        cookies: [
          { name: 'rt', value: 'rt-r2-p11', domain: '.zhaopin.com', path: '/' },
          { name: 'at', value: 'at-r2-p11', domain: '.zhaopin.com', path: '/' }
        ]
      })

      // Seed Candidate X (uid=12910001, alias ref-cand-X) with archived PDF X
      const pdfX = path.join(root, 'seed', 'cand-X.pdf')
      const shaX = await writeMinimalPdf(pdfX, 'candidate-X-original-resume')
      await host.talentPoolStore.archiveVerifiedOriginalAttachment({
        platform: 'zhilian',
        accountId: 'default',
        uid: '12910001',
        name: '候选人X',
        localPath: pdfX,
        filename: '1799000000000000001-X.pdf',
        attachmentId: '1799000000000000001'
      })
      await host.inboxReconcileStore.markAttachmentVerified(
        'zhilian',
        'default',
        '12910001',
        shaX,
        undefined,
        { attachmentId: '1799000000000000001', aliases: ['12910001', 'ref-cand-X'] }
      )

      // Seed Candidate X2 ONLY in TalentPoolStore (not yet in InboxReconcileStore)
      const pdfX2 = path.join(root, 'seed', 'cand-X2.pdf')
      await writeMinimalPdf(pdfX2, 'candidate-X2-original-resume')
      await host.talentPoolStore.archiveVerifiedOriginalAttachment({
        platform: 'zhilian',
        accountId: 'default',
        uid: '12910011',
        name: '候选人X2',
        localPath: pdfX2,
        filename: '1799000000000000002-X2.pdf',
        attachmentId: '1799000000000000002'
      })

      // 1. Pass Candidate Y's uid + Candidate X's candidateRef + X's attachmentId ->
      // MUST hard-abort BEFORE CLI (0 CLI calls, 0 archive on Y, ref-cand-X stays bound to X)!
      const conflictRes = (await host.toolRegistry.invokeTool('recruit_channel_download', {
        platform: 'zhilian',
        uid: '12910002',
        candidateRef: 'ref-cand-X',
        input: { attachmentIdText: '1799000000000000001' },
        execute: true
      })) as { ok: boolean; errorCode?: string; data: unknown }
      expect(conflictRes.ok).toBe(false)
      expect(conflictRes.errorCode).toBe('CANDIDATE_IDENTITY_CONFLICT')
      expect(downloadCalls).toBe(0)
      expect(await host.talentPoolStore.getTalentPoolCandidate('12910002', 'zhilian', 'default')).toBeNull()
      expect(await host.inboxReconcileStore.resolveAlias('zhilian', 'default', 'ref-cand-X')).toBe('12910001')

      // 2. Pass Candidate Y2's uid + Candidate X2's TalentPool uid as candidateRef ->
      // MUST hard-abort BEFORE CLI (0 CLI calls, 0 archive on Y2, X2 never bound onto Y2)!
      const conflictRes2 = (await host.toolRegistry.invokeTool('recruit_channel_download', {
        platform: 'zhilian',
        uid: '12910012',
        candidateRef: '12910011',
        input: { attachmentIdText: '1799000000000000002' },
        execute: true
      })) as { ok: boolean; errorCode?: string; data: unknown }
      expect(conflictRes2.ok).toBe(false)
      expect(conflictRes2.errorCode).toBe('CANDIDATE_IDENTITY_CONFLICT')
      expect(downloadCalls).toBe(0)
      expect(await host.talentPoolStore.getTalentPoolCandidate('12910012', 'zhilian', 'default')).toBeNull()
      expect(await host.inboxReconcileStore.resolveAlias('zhilian', 'default', '12910011')).not.toBe('12910012')

      // 3. Cached Zhilian attachment evidence owned by Candidate X (from a fresh attachments call):
      // Calling download with Candidate Y's uid + X's attachmentId (even WITHOUT candidateRef!) ->
      // MUST hard-abort in node-cli-runner BEFORE CLI (0 CLI calls)!
      const attFetchX = (await host.toolRegistry.invokeTool('recruit_channel_attachments', {
        platform: 'zhilian',
        uid: '12910001',
        candidateRef: 'ref-cand-X',
        input: {
          jobNumber: 'CC0001',
          resumeNumber: 'ref-cand-X',
          language: 1,
          attachmentIdText: '1799000000000000099'
        },
        force: true
      })) as { ok: boolean }
      expect(attFetchX.ok).toBe(true)
      const cachedEvidenceConflict = (await host.toolRegistry.invokeTool('recruit_channel_download', {
        platform: 'zhilian',
        uid: '12910002',
        input: { attachmentIdText: '1799000000000000099' },
        execute: true
      })) as { ok: boolean; errorCode?: string }
      expect(cachedEvidenceConflict.ok).toBe(false)
      expect(cachedEvidenceConflict.errorCode).toBe('CANDIDATE_IDENTITY_CONFLICT')
      expect(downloadCalls).toBe(0)
      expect(await host.talentPoolStore.getTalentPoolCandidate('12910002', 'zhilian', 'default')).toBeNull()

      // 4. Conflicting conversation row (uid=12910002 + candidateRef=ref-cand-X) MUST NOT overwrite X's alias!
      const convRes = (await host.toolRegistry.invokeTool('recruit_channel_conversations', {
        platform: 'zhilian'
      })) as { ok: boolean; data: { items: Array<Record<string, unknown>> } }
      expect(convRes.ok).toBe(true)
      expect(convRes.data.items[0]?.attachmentAlreadyArchived).not.toBe(true)
      expect(await host.inboxReconcileStore.resolveAlias('zhilian', 'default', 'ref-cand-X')).toBe('12910001')
    } finally {
      host.dispose()
    }
  })

  it('R2-P1-2: BOSS next-day conversations directly followed by attachmentIndex 0 download fails open to real download without manual store update', async () => {
    const root = await makeTempDir('item720-r2-p1-2-conv-idx0-')
    const stateRoot = path.join(root, 'state')
    let convTimeIso = '2026-12-23T06:00:00.000Z'
    let convUnread = 1
    let pdfContent = 'boss-day1-original'
    let pdfFilename = 'boss-day1.pdf'
    let downloadCalls = 0

    const host = createRecruitingHostPlugin({
      hrWorkspace: root,
      platformStateRoot: stateRoot,
      skipMobileBridge: true,
      secretStoreOptions: { mode: 'memory' },
      handoverCooldownRangeMs: [0, 0],
      sleep: async () => undefined,
      cliExecutor: async ({ args }) => {
        const sub = args[1] ?? ''
        if (sub === 'whoami') {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              ok: true,
              data: { ok: true, isLoggedIn: true, accountId: 'boss-r2-1', accountName: 'BOSS R2测试号' }
            }),
            stderr: ''
          }
        }
        if (sub === 'conversations') {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              ok: true,
              data: {
                items: [
                  {
                    uid: '77990001',
                    name: '次日直下候选人',
                    sessionId: 'boss-r2-sess-1',
                    unreadCount: convUnread,
                    lastSendTime: convTimeIso,
                    lastMessage: '发了一份最新简历'
                  }
                ]
              }
            }),
            stderr: ''
          }
        }
        if (sub === 'download') {
          downloadCalls += 1
          const outPdf = path.join(root, 'dl', `${downloadCalls}-${pdfFilename}`)
          await writeMinimalPdf(outPdf, pdfContent)
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              ok: true,
              data: { ok: true, savedPath: outPdf, filename: pdfFilename }
            }),
            stderr: ''
          }
        }
        return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: {} }), stderr: '' }
      }
    })

    try {
      await host.coordinator.syncFromBrowserSnapshot('boss', {
        url: 'https://www.zhipin.com/web/chat/index',
        userAgent: 'Mozilla/5.0 Chrome/134.0',
        cookies: [{ name: 'wt2', value: 'wt2-r2-p12', domain: '.zhipin.com', path: '/' }]
      })

      // Day 1: conversations + download index 0
      await host.toolRegistry.invokeTool('recruit_channel_conversations', { platform: 'boss', unread: true })
      const dlDay1 = (await host.toolRegistry.invokeTool('recruit_channel_download', {
        platform: 'boss',
        uid: '77990001',
        input: { attachmentIndex: 0 },
        execute: true
      })) as { ok: boolean; data: { workbenchArchived?: { sha256?: string } } }
      expect(dlDay1.ok).toBe(true)
      expect(downloadCalls).toBe(1)
      const shaDay1 = dlDay1.data.workbenchArchived?.sha256

      // Backdate archived timestamps to Day 1
      const detail = await host.talentPoolStore.getTalentPoolCandidate('77990001', 'boss', 'default')
      const profPath = path.join(path.dirname(path.dirname(detail!.profile.attachment.archivedPath!)), 'profile.json')
      const profDoc = JSON.parse(await fs.readFile(profPath, 'utf8')) as {
        attachment: { archivedAt: string; archivedVersions?: Array<{ archivedAt: string }> }
      }
      profDoc.attachment.archivedAt = '2026-12-23T06:05:00.000Z'
      for (const v of profDoc.attachment.archivedVersions ?? []) v.archivedAt = '2026-12-23T06:05:00.000Z'
      await fs.writeFile(profPath, JSON.stringify(profDoc, null, 2), 'utf8')
      const idxPath = host.talentPoolStore.getIndexFilePath()
      const idxDoc = JSON.parse(await fs.readFile(idxPath, 'utf8')) as {
        entries: Record<string, { attachmentArchivedAt?: string; archivedVersions?: Array<{ archivedAt: string }> }>
      }
      for (const e of Object.values(idxDoc.entries)) {
        e.attachmentArchivedAt = '2026-12-23T06:05:00.000Z'
        for (const v of e.archivedVersions ?? []) v.archivedAt = '2026-12-23T06:05:00.000Z'
      }
      await fs.writeFile(idxPath, JSON.stringify(idxDoc, null, 2), 'utf8')

      // Day 2: ONLY call conversations (even with unreadCount: 0, read in browser) -> immediately download index 0
      convTimeIso = '2026-12-24T11:30:00.000Z'
      convUnread = 0
      const convDay2 = (await host.toolRegistry.invokeTool('recruit_channel_conversations', {
        platform: 'boss'
      })) as { ok: boolean; data: { items: Array<Record<string, unknown>> } }
      expect(convDay2.data.items[0]?.attachmentAlreadyArchived).not.toBe(true)

      pdfContent = 'boss-day2-brand-new-resume'
      pdfFilename = 'boss-day2.pdf'
      const dlDay2 = (await host.toolRegistry.invokeTool('recruit_channel_download', {
        platform: 'boss',
        uid: '77990001',
        input: { attachmentIndex: 0 },
        execute: true
      })) as {
        ok: boolean
        data: { skippedNetworkDownload?: boolean; workbenchArchived?: { sha256?: string } }
      }
      expect(dlDay2.ok).toBe(true)
      expect(dlDay2.data.skippedNetworkDownload).not.toBe(true)
      expect(downloadCalls).toBe(2)
      expect(dlDay2.data.workbenchArchived?.sha256).not.toBe(shaDay1)
    } finally {
      host.dispose()
    }
  })

  it('R2-P1-3: re-archiving valid PDF overwrites 1-byte corrupt file on disk AND legacy [A, B] + C NEVER misbinds B onto A', async () => {
    const root = await makeTempDir('item720-r2-p1-3-store-')
    const configStore = new ConfigStore({ hrWorkspace: root })
    const store = new TalentPoolStore({ configStore })

    // Part 1: Re-archiving a good file with the SAME filename & SHA MUST overwrite a 1-byte corrupt file on disk!
    const goodPdf = path.join(root, 'seed', 'same-name.pdf')
    const expectedSha = await writeMinimalPdf(goodPdf, 'valid-pdf-full-payload-r2-p1-3')
    const firstRes = await store.archiveVerifiedOriginalAttachment({
      platform: 'zhilian',
      accountId: 'default',
      uid: '12930001',
      name: '损坏自愈候选人',
      localPath: goodPdf,
      filename: 'same-name.pdf',
      attachmentId: '1793000000000000001'
    })
    const archivedPath = firstRes.attachment.archivedPath!
    expect(archivedPath).toBeTruthy()

    // Corrupt archivedPath on disk to 1 byte ("x")
    await fs.writeFile(archivedPath, 'x', 'utf8')
    expect((await fs.stat(archivedPath)).size).toBe(1)

    // Re-archive the exact same good PDF -> MUST atomically replace the 1-byte corrupt file!
    await store.archiveVerifiedOriginalAttachment({
      platform: 'zhilian',
      accountId: 'default',
      uid: '12930001',
      name: '损坏自愈候选人',
      localPath: goodPdf,
      filename: 'same-name.pdf',
      attachmentId: '1793000000000000001'
    })
    const healedBuf = await fs.readFile(archivedPath)
    expect(healedBuf.byteLength).toBeGreaterThan(20)
    expect(healedBuf.subarray(0, 5).toString('ascii')).toBe('%PDF-')
    expect(createHash('sha256').update(healedBuf).digest('hex')).toBe(expectedSha)

    // Part 2: Legacy profile with attachmentIds: ['att-A', 'att-B'] (no archivedVersions, current file is B) + new C
    // MUST NOT misbind B's file onto 'att-A'!
    const pdfB = path.join(root, 'seed', 'legacy-B.pdf')
    const shaB = await writeMinimalPdf(pdfB, 'legacy-version-B-content')
    const resB = await store.archiveVerifiedOriginalAttachment({
      platform: 'zhilian',
      accountId: 'default',
      uid: '12930002',
      name: '历史多版本候选人',
      localPath: pdfB,
      filename: 'resume-version-two.pdf',
      attachmentId: 'att-B'
    })
    const profPath2 = path.join(path.dirname(path.dirname(resB.attachment.archivedPath!)), 'profile.json')
    const legacyProf = JSON.parse(await fs.readFile(profPath2, 'utf8')) as {
      attachment: Record<string, unknown>
    }
    // Simulate legacy pre-Item-#720 profile with multiple attachmentIds [att-A, att-B] and NO archivedVersions
    legacyProf.attachment.attachmentIds = ['att-A', 'att-B']
    delete legacyProf.attachment.archivedVersions
    await fs.writeFile(profPath2, JSON.stringify(legacyProf, null, 2), 'utf8')

    // Now archive a brand-new attachment C
    const pdfC = path.join(root, 'seed', 'new-C.pdf')
    const shaC = await writeMinimalPdf(pdfC, 'brand-new-version-C-content')
    const resC = await store.archiveVerifiedOriginalAttachment({
      platform: 'zhilian',
      accountId: 'default',
      uid: '12930002',
      name: '历史多版本候选人',
      localPath: pdfC,
      filename: 'resume-version-three.pdf',
      attachmentId: 'att-C'
    })
    const versions = resC.attachment.archivedVersions ?? []
    expect(versions).toHaveLength(2)
    const entryB = versions.find((v) => v.sha256 === shaB)
    const entryC = versions.find((v) => v.sha256 === shaC)
    expect(entryB).toBeTruthy()
    expect(entryB?.attachmentId).toBeNull() // MUST NOT guess and misbind B onto 'att-A'!
    expect(entryC?.attachmentId).toBe('att-C')
  })

  it('R2-P1-4: old inbox row A NEVER zeroes pending B count AND re-downloading old A NEVER clears ID-less pending B', async () => {
    const root = await makeTempDir('item720-r2-p1-4-pending-')
    const stateRoot = path.join(root, 'state')
    const day1Iso = '2026-12-23T06:00:00.000Z'
    const day1Ms = Date.parse(day1Iso)
    const day2Ms = Date.parse('2026-12-24T12:00:00.000Z')
    const attIdA = '1794000000000000001'
    const attIdB = '1794000000000000002'
    const seedOldPdfA = path.join(root, 'seed', `${attIdA}-oldA.pdf`)
    const shaA = await writeMinimalPdf(seedOldPdfA, 'r2-p1-4-old-A-payload')

    const host = createRecruitingHostPlugin({
      hrWorkspace: root,
      platformStateRoot: stateRoot,
      skipMobileBridge: true,
      secretStoreOptions: { mode: 'memory' },
      handoverCooldownRangeMs: [0, 0],
      sleep: async () => undefined,
      cliExecutor: async ({ args }) => {
        const sub = args[1] ?? ''
        if (sub === 'whoami') {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              ok: true,
              data: { ok: true, isLoggedIn: true, accountId: '980074', accountName: '智联P1-4测试号' }
            }),
            stderr: ''
          }
        }
        if (sub === 'inbox') {
          // Inbox row STILL exposes old archived attachmentIdText=attIdA while threadState has newer pending B!
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              ok: true,
              data: {
                items: [
                  {
                    uid: '12940001',
                    candidateRef: '12940001',
                    name: '旧行A新待收B(带ID)',
                    sessionId: 'sess-r2-p14-1',
                    unreadCount: 0,
                    lastMsgTime: day1Iso,
                    lastSenderType: 'CANDIDATE',
                    hasExplicitAttachmentCard: true,
                    attachmentIdText: attIdA,
                    lastMessage: '[附件简历] old-A.pdf'
                  },
                  {
                    uid: '12940002',
                    candidateRef: '12940002',
                    name: '旧行A新待收B(无ID)',
                    sessionId: 'sess-r2-p14-2',
                    unreadCount: 0,
                    lastMsgTime: day1Iso,
                    lastSenderType: 'CANDIDATE',
                    hasExplicitAttachmentCard: true,
                    attachmentIdText: attIdA,
                    lastMessage: '[附件简历] old-A.pdf'
                  }
                ],
                total: 2
              }
            }),
            stderr: ''
          }
        }
        if (sub === 'download') {
          // CLI returns old A again (same SHA -> isNewAttachment === false)
          const copyPath = path.join(root, 'dl', 're-downloaded-old-A.pdf')
          await fs.mkdir(path.dirname(copyPath), { recursive: true })
          await fs.copyFile(seedOldPdfA, copyPath)
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              ok: true,
              data: { ok: true, savedPath: copyPath, filename: `${attIdA}-oldA.pdf` }
            }),
            stderr: ''
          }
        }
        return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: {} }), stderr: '' }
      }
    })

    try {
      await host.coordinator.syncFromBrowserSnapshot('zhilian', {
        url: 'https://rd6.zhaopin.com/app/im',
        userAgent: 'Mozilla/5.0 Chrome/134.0',
        cookies: [
          { name: 'rt', value: 'rt-r2-p14', domain: '.zhaopin.com', path: '/' },
          { name: 'at', value: 'at-r2-p14', domain: '.zhaopin.com', path: '/' }
        ]
      })

      // Seed both candidates with Day 1 archived A and backdate BOTH profile.json & index.json to Day 1
      for (const uid of ['12940001', '12940002']) {
        const resA = await host.talentPoolStore.archiveVerifiedOriginalAttachment({
          platform: 'zhilian',
          accountId: 'default',
          uid,
          name: `候选人-${uid}`,
          localPath: seedOldPdfA,
          filename: `${attIdA}-oldA.pdf`,
          attachmentId: attIdA
        })
        const profPath = path.join(path.dirname(path.dirname(resA.attachment.archivedPath!)), 'profile.json')
        const profDoc = JSON.parse(await fs.readFile(profPath, 'utf8')) as {
          attachment: { archivedAt: string; archivedVersions?: Array<{ archivedAt: string }> }
        }
        profDoc.attachment.archivedAt = day1Iso
        for (const v of profDoc.attachment.archivedVersions ?? []) v.archivedAt = day1Iso
        await fs.writeFile(profPath, JSON.stringify(profDoc, null, 2), 'utf8')
        await host.inboxReconcileStore.markAttachmentVerified('zhilian', 'default', uid, shaA, day1Ms, {
          attachmentId: attIdA
        })
      }
      // Backdate TalentPool index archivedAt to Day 1
      const idxPath = host.talentPoolStore.getIndexFilePath()
      const idxDoc = JSON.parse(await fs.readFile(idxPath, 'utf8')) as {
        entries: Record<string, { attachmentArchivedAt?: string; archivedVersions?: Array<{ archivedAt: string }> }>
      }
      for (const e of Object.values(idxDoc.entries)) {
        e.attachmentArchivedAt = day1Iso
        for (const v of e.archivedVersions ?? []) v.archivedAt = day1Iso
      }
      await fs.writeFile(idxPath, JSON.stringify(idxDoc, null, 2), 'utf8')

      // Candidate 1: pending newer attachment B WITH explicit ID attIdB
      await host.inboxReconcileStore.recordObservedThreads(
        'zhilian',
        'default',
        [
          {
            uid: '12940001',
            sessionId: 'sess-r2-p14-1',
            origin: 'recruiterInitiated',
            unreadCount: 1,
            hasExplicitAttachmentCard: true,
            attachmentIdText: attIdB,
            lastMsgTimeMs: day2Ms,
            lastSenderRole: 'candidate'
          }
        ],
        day2Ms
      )

      // Candidate 2: ID-less newer pending attachment B (no attachmentIdText!)
      await host.inboxReconcileStore.recordObservedThreads(
        'zhilian',
        'default',
        [
          {
            uid: '12940002',
            sessionId: 'sess-r2-p14-2',
            origin: 'recruiterInitiated',
            unreadCount: 1,
            hasExplicitAttachmentCard: true,
            lastMsgTimeMs: day2Ms,
            lastSenderRole: 'candidate'
          }
        ],
        day2Ms
      )

      // 1. Project inbox when live rows carry older archived attIdA -> pendingAttachmentCount MUST stay 2 (NEVER 0)!
      const inboxRes = (await host.toolRegistry.invokeTool('recruit_channel_inbox', {
        platform: 'zhilian',
        mode: 'reconcile'
      })) as {
        ok: boolean
        data: {
          items: Array<{ uid?: string; attachmentState?: string; hasAttachmentHint?: boolean }>
          reconcileSummary?: { pendingAttachmentCount?: number }
        }
      }
      expect(inboxRes.ok).toBe(true)
      expect(inboxRes.data.reconcileSummary?.pendingAttachmentCount).toBe(2)
      for (const uid of ['12940001', '12940002']) {
        const row = inboxRes.data.items.find((x) => x.uid === uid)
        expect(row?.attachmentState).toBe('pending_download')
        expect(row?.hasAttachmentHint).toBe(true)
      }

      // 2. Re-downloading old A via real CLI (e.g. --out bypassing 0-net dedup, returning historical SHA A)
      // MUST NOT clear Candidate 2's ID-less pending attachment B!
      const redlOldA = (await host.toolRegistry.invokeTool('recruit_channel_download', {
        platform: 'zhilian',
        uid: '12940002',
        out: path.join(root, 'dl', 'forced-redl-old-A.pdf'),
        input: { attachmentIdText: attIdA },
        execute: true
      })) as { ok: boolean }
      expect(redlOldA.ok).toBe(true)

      const th2After = await host.inboxReconcileStore.getThread('zhilian', 'default', '12940002')
      expect(th2After?.attachmentState).toBe('pending_download')
    } finally {
      host.dispose()
    }
  })

  it('R2-P1-5: cross-ticket same-category blockers NEVER share timers/cooldown AND stale older risk report NEVER borrows newer platform-stop stopHash', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-25T11:00:00.000Z'))
    const workspace = await makeTempDir('item720-r2-p1-5-watcher-')
    const stateRoot = path.join(workspace, 'state')
    const botsDir = path.join(workspace, 'bots')
    const bossDir = path.join(stateRoot, 'boss-operations')
    await fs.mkdir(bossDir, { recursive: true })
    await fs.mkdir(botsDir, { recursive: true })

    const activeZpSession = 'session-zp-r2-p1-5'
    await writeJson(path.join(botsDir, 'bots.json'), {
      bots: [
        { id: 'bot-zp', handle: 'zp', name: '招聘总控', role: 'primary', sessionId: activeZpSession },
        { id: 'bot-boss', handle: 'boss', name: 'BOSS专员', role: 'bot', sessionId: 'session-boss-home' }
      ]
    })
    await writeJson(path.join(botsDir, 'tickets.json'), {
      version: 1,
      tickets: [
        {
          id: 'tcapt0011',
          title: 'BOSS寻聘任务1',
          botId: 'bot-boss',
          sessionId: 'ticket-tcapt0011',
          requester: { kind: 'session', sessionId: activeZpSession, botId: 'bot-zp' },
          origin: { threadKey: `panel:${activeZpSession}` },
          createdAt: Date.now() - 30_000,
          updatedAt: Date.now() - 10_000
        },
        {
          id: 'tcapt0022',
          title: 'BOSS寻聘任务2',
          botId: 'bot-boss',
          sessionId: 'ticket-tcapt0022',
          requester: { kind: 'session', sessionId: activeZpSession, botId: 'bot-zp' },
          origin: { threadKey: `panel:${activeZpSession}` },
          createdAt: Date.now() - 25_000,
          updatedAt: Date.now() - 10_000
        },
        {
          id: 'tcapt0033',
          title: 'BOSS寻聘任务3',
          botId: 'bot-boss',
          sessionId: 'ticket-tcapt0033',
          requester: { kind: 'session', sessionId: activeZpSession, botId: 'bot-zp' },
          origin: { threadKey: `panel:${activeZpSession}` },
          createdAt: Date.now() - 20_000,
          updatedAt: Date.now() - 10_000
        },
        {
          id: 'tcapt0044',
          title: 'BOSS寻聘任务4',
          botId: 'bot-boss',
          sessionId: 'ticket-tcapt0044',
          requester: { kind: 'session', sessionId: activeZpSession, botId: 'bot-zp' },
          origin: { threadKey: `panel:${activeZpSession}` },
          createdAt: Date.now() - 15_000,
          updatedAt: Date.now() - 10_000
        },
        {
          id: 'toldrisk1',
          title: 'BOSS旧风控任务',
          botId: 'bot-boss',
          sessionId: 'ticket-toldrisk1',
          requester: { kind: 'session', sessionId: activeZpSession, botId: 'bot-zp' },
          origin: { threadKey: `panel:${activeZpSession}` },
          createdAt: Date.now() - 60_000,
          updatedAt: Date.now() - 20_000
        }
      ]
    })

    const wakeups: Array<{ id: string; text: string }> = []
    const fakeAgent: DshWakeableAgentLike = {
      status: 'idle',
      session: { id: activeZpSession },
      followup: (msg) => {
        const m = msg as { id?: string; content?: Array<{ text?: string }> }
        wakeups.push({ id: String(m?.id ?? ''), text: String(m?.content?.[0]?.text ?? '') })
      }
    }

    const configStore = new ConfigStore({ hrWorkspace: workspace })
    const watcher = new SpecialistBlockerWatcher({
      hrWorkspace: workspace,
      platformStateRoot: stateRoot,
      botsCacheDir: botsDir,
      configStore,
      getAgents: () => ({ get: (id: string) => (id === activeZpSession ? fakeAgent : undefined) }),
      pollIntervalMs: 60_000,
      healthyRouteWatchMs: 5_000,
      graceWindowMs: 3_000,
      cooldownMs: 30 * 60_000,
      now: () => Date.now()
    })

    watcher.start()
    await watcher.scanOnce()
    try {
      // Part 1a: Ticket 1 & Ticket 2 BOTH hit same-category CAPTCHA_REQUIRED on boss:default.
      // Ticket 1 natively reports blocked -> MUST cancel ONLY Ticket 1's timer; Ticket 2 MUST STILL escalate!
      watcher.observeToolOrCliBlocker({
        platform: 'boss',
        accountSlotId: 'default',
        toolName: 'recruit_channel_search',
        sessionId: 'ticket-tcapt0011',
        errorCode: 'CAPTCHA_REQUIRED',
        errorMessage: '任务1触发滑块验证码'
      })
      await vi.advanceTimersByTimeAsync(100)
      watcher.observeToolOrCliBlocker({
        platform: 'boss',
        accountSlotId: 'default',
        toolName: 'recruit_channel_search',
        sessionId: 'ticket-tcapt0022',
        errorCode: 'CAPTCHA_REQUIRED',
        errorMessage: '任务2触发滑块验证码'
      })
      expect(watcher.getDiagnosticsSummary().pendingGraceTimersCount).toBe(2)

      await vi.advanceTimersByTimeAsync(400)
      watcher.observeSessionEvent(activeZpSession, {
        type: 'user/message',
        data: {
          id: `bots:report:tcapt0011:0:${Date.now()}`,
          content: [{ type: 'text', text: 'Report from @boss on task tcapt0011 (blocked): 任务1触发滑块验证码' }]
        }
      })
      expect(watcher.getDiagnosticsSummary().pendingGraceTimersCount).toBe(1)

      await vi.advanceTimersByTimeAsync(3_500)
      expect(wakeups.some((w) => w.text.includes('tcapt0022'))).toBe(true)

      // Part 1b: Ticket 3 & Ticket 4 BOTH hit CAPTCHA_REQUIRED without native reports ->
      // independent per-ticket timers AND cooldowns -> BOTH escalate!
      const before34 = wakeups.length
      watcher.observeToolOrCliBlocker({
        platform: 'boss',
        accountSlotId: 'default',
        toolName: 'recruit_channel_search',
        sessionId: 'ticket-tcapt0033',
        errorCode: 'CAPTCHA_REQUIRED',
        errorMessage: '任务3触发滑块验证码'
      })
      await vi.advanceTimersByTimeAsync(100)
      watcher.observeToolOrCliBlocker({
        platform: 'boss',
        accountSlotId: 'default',
        toolName: 'recruit_channel_search',
        sessionId: 'ticket-tcapt0044',
        errorCode: 'CAPTCHA_REQUIRED',
        errorMessage: '任务4触发滑块验证码'
      })
      await vi.advanceTimersByTimeAsync(3_500)
      const after34 = wakeups.slice(before34)
      expect(after34.some((w) => w.text.includes('tcapt0033'))).toBe(true)
      expect(after34.some((w) => w.text.includes('tcapt0044'))).toBe(true)

      // Part 2: Older delayed risk report (reportAtMs = T0) arriving AFTER a brand-new risk platform-stop.json (T1 = T0 + 10s)
      // MUST NOT lazily borrow T1's stopHash and MUST NOT swallow the brand-new risk platform-stop.json alert!
      const olderReportAtMs = Date.now()
      await vi.advanceTimersByTimeAsync(10_000)
      const freshStopAtMs = Date.now()
      const beforeFreshStop = wakeups.length

      await writeJson(path.join(bossDir, 'platform-stop.json'), {
        stopped: true,
        platform: 'boss',
        code: 'BOSS_RISK_BLOCKED',
        signal: 'BOSS_RISK_BLOCKED',
        stopCategory: 'risk',
        reason: '全新风控暂停事件',
        eventId: 'evt-risk-fresh-r2-p1-5',
        recordedAt: new Date(freshStopAtMs).toISOString()
      })
      await watcher.scanOnce()

      // 500ms into grace window, delayed older risk report from olderReportAtMs arrives on @zp
      await vi.advanceTimersByTimeAsync(500)
      watcher.observeSessionEvent(activeZpSession, {
        type: 'user/message',
        data: {
          id: `bots:report:toldrisk1:0:${olderReportAtMs}`,
          content: [{ type: 'text', text: 'Report from @boss on task toldrisk1 (blocked): 旧风控滑块验证提示' }]
        }
      })

      await vi.advanceTimersByTimeAsync(3_500)
      const freshStopWakeups = wakeups.slice(beforeFreshStop)
      expect(freshStopWakeups.length).toBeGreaterThanOrEqual(1)
      expect(freshStopWakeups.some((w) => w.text.includes('风控') || w.text.includes('已自动暂停'))).toBe(true)
    } finally {
      watcher.dispose()
    }
  })

  it('R3-P1-2: BOSS conversations using sendTime OR conversationSummary.lastMsgTime fails open to real download on next-day index 0', async () => {
    const root = await makeTempDir('item720-r3-p1-2-ts-norm-')
    const stateRoot = path.join(root, 'state')
    let convMode: 'day1' | 'day2_sendTime' | 'day2_summary' = 'day1'
    let pdfContent = 'boss-r3-day1-A'
    let downloadCalls = 0

    const host = createRecruitingHostPlugin({
      hrWorkspace: root,
      platformStateRoot: stateRoot,
      skipMobileBridge: true,
      secretStoreOptions: { mode: 'memory' },
      handoverCooldownRangeMs: [0, 0],
      sleep: async () => undefined,
      cliExecutor: async ({ args }) => {
        const sub = args[1] ?? ''
        if (sub === 'whoami') {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              ok: true,
              data: { ok: true, isLoggedIn: true, accountId: 'boss-r3-ts', accountName: 'BOSS R3时间戳号' }
            }),
            stderr: ''
          }
        }
        if (sub === 'conversations') {
          if (convMode === 'day1') {
            return {
              exitCode: 0,
              stdout: JSON.stringify({
                ok: true,
                data: {
                  items: [
                    { uid: '77993001', name: '候选人sendTime', sendTime: '2026-12-23T06:00:00.000Z', unreadCount: 0 },
                    {
                      uid: '77993002',
                      name: '候选人summary',
                      conversationSummary: { lastMsgTime: '2026-12-23T06:00:00.000Z' },
                      unreadCount: 0
                    }
                  ]
                }
              }),
              stderr: ''
            }
          }
          if (convMode === 'day2_sendTime') {
            return {
              exitCode: 0,
              stdout: JSON.stringify({
                ok: true,
                data: {
                  items: [
                    { uid: '77993001', name: '候选人sendTime', sendTime: '2026-12-24T10:15:00.000Z', unreadCount: 0 }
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
              data: {
                items: [
                  {
                    uid: '77993002',
                    name: '候选人summary',
                    conversationSummary: { lastMsgTime: '2026-12-24T10:30:00.000Z' },
                    unreadCount: 0
                  }
                ]
              }
            }),
            stderr: ''
          }
        }
        if (sub === 'download') {
          downloadCalls += 1
          const outPdf = path.join(root, 'dl', `r3-ts-${downloadCalls}.pdf`)
          await writeMinimalPdf(outPdf, `${pdfContent}-${downloadCalls}`)
          return {
            exitCode: 0,
            stdout: JSON.stringify({ ok: true, data: { ok: true, savedPath: outPdf, filename: path.basename(outPdf) } }),
            stderr: ''
          }
        }
        return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: {} }), stderr: '' }
      }
    })

    try {
      await host.coordinator.syncFromBrowserSnapshot('boss', {
        url: 'https://www.zhipin.com/web/chat/index',
        userAgent: 'Mozilla/5.0 Chrome/134.0',
        cookies: [{ name: 'wt2', value: 'wt2-r3-p12', domain: '.zhipin.com', path: '/' }]
      })

      // Day 1: seed both candidates and download index 0
      await host.toolRegistry.invokeTool('recruit_channel_conversations', { platform: 'boss' })
      for (const uid of ['77993001', '77993002']) {
        await host.toolRegistry.invokeTool('recruit_channel_download', {
          platform: 'boss',
          uid,
          input: { attachmentIndex: 0 },
          execute: true
        })
        const detail = await host.talentPoolStore.getTalentPoolCandidate(uid, 'boss', 'default')
        const profPath = path.join(path.dirname(path.dirname(detail!.profile.attachment.archivedPath!)), 'profile.json')
        const profDoc = JSON.parse(await fs.readFile(profPath, 'utf8')) as {
          attachment: { archivedAt: string; archivedVersions?: Array<{ archivedAt: string }> }
        }
        profDoc.attachment.archivedAt = '2026-12-23T06:05:00.000Z'
        for (const v of profDoc.attachment.archivedVersions ?? []) v.archivedAt = '2026-12-23T06:05:00.000Z'
        await fs.writeFile(profPath, JSON.stringify(profDoc, null, 2), 'utf8')
      }
      const idxPath = host.talentPoolStore.getIndexFilePath()
      const idxDoc = JSON.parse(await fs.readFile(idxPath, 'utf8')) as {
        entries: Record<string, { attachmentArchivedAt?: string; archivedVersions?: Array<{ archivedAt: string }> }>
      }
      for (const e of Object.values(idxDoc.entries)) {
        e.attachmentArchivedAt = '2026-12-23T06:05:00.000Z'
        for (const v of e.archivedVersions ?? []) v.archivedAt = '2026-12-23T06:05:00.000Z'
      }
      await fs.writeFile(idxPath, JSON.stringify(idxDoc, null, 2), 'utf8')
      expect(downloadCalls).toBe(2)

      // Day 2 via `sendTime` -> MUST NOT stamp alreadyArchived AND direct index 0 download MUST fail open!
      convMode = 'day2_sendTime'
      pdfContent = 'boss-r3-day2-sendTime-B'
      const c1 = (await host.toolRegistry.invokeTool('recruit_channel_conversations', { platform: 'boss' })) as {
        ok: boolean
        data: { items: Array<Record<string, unknown>> }
      }
      expect(c1.data.items[0]?.attachmentAlreadyArchived).not.toBe(true)
      const d1 = (await host.toolRegistry.invokeTool('recruit_channel_download', {
        platform: 'boss',
        uid: '77993001',
        input: { attachmentIndex: 0 },
        execute: true
      })) as { ok: boolean; data: { skippedNetworkDownload?: boolean } }
      expect(d1.ok).toBe(true)
      expect(d1.data.skippedNetworkDownload).not.toBe(true)
      expect(downloadCalls).toBe(3)

      // Day 2 via `conversationSummary.lastMsgTime` -> MUST NOT stamp alreadyArchived AND direct index 0 download MUST fail open!
      convMode = 'day2_summary'
      pdfContent = 'boss-r3-day2-summary-B'
      const c2 = (await host.toolRegistry.invokeTool('recruit_channel_conversations', { platform: 'boss' })) as {
        ok: boolean
        data: { items: Array<Record<string, unknown>> }
      }
      expect(c2.data.items[0]?.attachmentAlreadyArchived).not.toBe(true)
      const d2 = (await host.toolRegistry.invokeTool('recruit_channel_download', {
        platform: 'boss',
        uid: '77993002',
        input: { attachmentIndex: 0 },
        execute: true
      })) as { ok: boolean; data: { skippedNetworkDownload?: boolean } }
      expect(d2.ok).toBe(true)
      expect(d2.data.skippedNetworkDownload).not.toBe(true)
      expect(downloadCalls).toBe(4)
    } finally {
      host.dispose()
    }
  })

  it('R3-P1-3: legacy [att-A, att-AB] + C with filename att-AB-resume.pdf NEVER misbinds onto att-A by substring/prefix match', async () => {
    const root = await makeTempDir('item720-r3-p1-3-exact-id-')
    const configStore = new ConfigStore({ hrWorkspace: root })
    const store = new TalentPoolStore({ configStore })

    const pdfAB = path.join(root, 'seed', 'att-AB-resume.pdf')
    const shaAB = await writeMinimalPdf(pdfAB, 'legacy-version-AB-payload')
    const resAB = await store.archiveVerifiedOriginalAttachment({
      platform: 'zhilian',
      accountId: 'default',
      uid: '12933001',
      name: '前缀冲突候选人',
      localPath: pdfAB,
      filename: 'att-AB-resume.pdf',
      attachmentId: 'att-AB'
    })
    const profPath = path.join(path.dirname(path.dirname(resAB.attachment.archivedPath!)), 'profile.json')
    const legacyProf = JSON.parse(await fs.readFile(profPath, 'utf8')) as {
      attachment: Record<string, unknown>
    }
    // Simulate legacy profile with ['att-A', 'att-AB'] (where 'att-A' is a substring of 'att-AB-resume.pdf'!) and NO archivedVersions
    legacyProf.attachment.attachmentIds = ['att-A', 'att-AB']
    delete legacyProf.attachment.archivedVersions
    await fs.writeFile(profPath, JSON.stringify(legacyProf, null, 2), 'utf8')

    const pdfC = path.join(root, 'seed', 'resume-C.pdf')
    const shaC = await writeMinimalPdf(pdfC, 'brand-new-version-C-r3')
    const resC = await store.archiveVerifiedOriginalAttachment({
      platform: 'zhilian',
      accountId: 'default',
      uid: '12933001',
      name: '前缀冲突候选人',
      localPath: pdfC,
      filename: 'resume-C.pdf',
      attachmentId: 'att-C'
    })
    const versions = resC.attachment.archivedVersions ?? []
    expect(versions).toHaveLength(2)
    const entryAB = versions.find((v) => v.sha256 === shaAB)
    const entryC = versions.find((v) => v.sha256 === shaC)
    expect(entryAB).toBeTruthy()
    expect(entryAB?.attachmentId).not.toBe('att-A') // MUST NEVER misbind att-AB-resume.pdf onto att-A!
    expect(entryAB?.attachmentId).toBeNull()
    expect(entryC?.attachmentId).toBe('att-C')
  })

  it('R3-P1-4: archiving A then C, receiving ID-less pending B, and re-downloading A preserves A original archivedAt and NEVER clears pending B', async () => {
    const root = await makeTempDir('item720-r3-p1-4-ac-replay-a-')
    const stateRoot = path.join(root, 'state')
    const day1AIso = '2026-12-23T06:00:00.000Z'
    const day1CIso = '2026-12-23T08:00:00.000Z'
    const day1CMs = Date.parse(day1CIso)
    const day2BMs = Date.parse('2026-12-24T12:00:00.000Z')
    const pdfA = path.join(root, 'seed', 'version-A.pdf')
    const pdfC = path.join(root, 'seed', 'version-C.pdf')
    await writeMinimalPdf(pdfA, 'r3-p1-4-version-A-bytes')
    const shaC = await writeMinimalPdf(pdfC, 'r3-p1-4-version-C-bytes')

    const host = createRecruitingHostPlugin({
      hrWorkspace: root,
      platformStateRoot: stateRoot,
      skipMobileBridge: true,
      secretStoreOptions: { mode: 'memory' },
      handoverCooldownRangeMs: [0, 0],
      sleep: async () => undefined,
      cliExecutor: async ({ args }) => {
        const sub = args[1] ?? ''
        if (sub === 'whoami') {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              ok: true,
              data: { ok: true, isLoggedIn: true, accountId: '980079', accountName: '智联R3-P1-4号' }
            }),
            stderr: ''
          }
        }
        if (sub === 'download') {
          // Re-download returns old version A bytes (NOT C, NOT B!)
          const copyA = path.join(root, 'dl', 'replayed-A.pdf')
          await fs.mkdir(path.dirname(copyA), { recursive: true })
          await fs.copyFile(pdfA, copyA)
          return {
            exitCode: 0,
            stdout: JSON.stringify({ ok: true, data: { ok: true, savedPath: copyA, filename: 'version-A.pdf' } }),
            stderr: ''
          }
        }
        return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: {} }), stderr: '' }
      }
    })

    try {
      await host.coordinator.syncFromBrowserSnapshot('zhilian', {
        url: 'https://rd6.zhaopin.com/app/im',
        userAgent: 'Mozilla/5.0 Chrome/134.0',
        cookies: [
          { name: 'rt', value: 'rt-r3-p14', domain: '.zhaopin.com', path: '/' },
          { name: 'at', value: 'at-r3-p14', domain: '.zhaopin.com', path: '/' }
        ]
      })

      // 1. Archive A then archive C (so top-level profile.attachment.sha256 is C, NOT A!)
      await host.talentPoolStore.archiveVerifiedOriginalAttachment({
        platform: 'zhilian',
        accountId: 'default',
        uid: '12944001',
        name: 'AC重放A候选人',
        localPath: pdfA,
        filename: 'version-A.pdf',
        attachmentId: 'att-A-1'
      })
      const resC = await host.talentPoolStore.archiveVerifiedOriginalAttachment({
        platform: 'zhilian',
        accountId: 'default',
        uid: '12944001',
        name: 'AC重放A候选人',
        localPath: pdfC,
        filename: 'version-C.pdf',
        attachmentId: 'att-C-2'
      })
      // Backdate A to day1AIso and C to day1CIso in both profile.json and index.json
      const profPath = path.join(path.dirname(path.dirname(resC.attachment.archivedPath!)), 'profile.json')
      const profDoc = JSON.parse(await fs.readFile(profPath, 'utf8')) as {
        attachment: { archivedAt: string; archivedVersions?: Array<{ attachmentId?: string | null; archivedAt: string }> }
      }
      profDoc.attachment.archivedAt = day1CIso
      for (const v of profDoc.attachment.archivedVersions ?? []) {
        v.archivedAt = v.attachmentId === 'att-A-1' ? day1AIso : day1CIso
      }
      await fs.writeFile(profPath, JSON.stringify(profDoc, null, 2), 'utf8')
      const idxPath = host.talentPoolStore.getIndexFilePath()
      const idxDoc = JSON.parse(await fs.readFile(idxPath, 'utf8')) as {
        entries: Record<
          string,
          { attachmentArchivedAt?: string; archivedVersions?: Array<{ attachmentId?: string | null; archivedAt: string }> }
        >
      }
      for (const e of Object.values(idxDoc.entries)) {
        e.attachmentArchivedAt = day1CIso
        for (const v of e.archivedVersions ?? []) {
          v.archivedAt = v.attachmentId === 'att-A-1' ? day1AIso : day1CIso
        }
      }
      await fs.writeFile(idxPath, JSON.stringify(idxDoc, null, 2), 'utf8')

      await host.inboxReconcileStore.markAttachmentVerified('zhilian', 'default', '12944001', shaC, day1CMs, {
        attachmentId: 'att-C-2'
      })

      // 2. Receive newer ID-less pending attachment B on Day 2
      await host.inboxReconcileStore.recordObservedThreads(
        'zhilian',
        'default',
        [
          {
            uid: '12944001',
            sessionId: 'sess-r3-p14',
            origin: 'recruiterInitiated',
            unreadCount: 1,
            hasExplicitAttachmentCard: true,
            lastMsgTimeMs: day2BMs,
            lastSenderRole: 'candidate'
          }
        ],
        day2BMs
      )
      expect((await host.inboxReconcileStore.getThread('zhilian', 'default', '12944001'))?.attachmentState).toBe(
        'pending_download'
      )

      // 3. Re-download old A on Day 3 (via --out without attachmentId!) ->
      // MUST recognize A as historical replay using day1AIso (NOT Date.now()!) and NEVER clear ID-less pending B!
      const replayA = (await host.toolRegistry.invokeTool('recruit_channel_download', {
        platform: 'zhilian',
        uid: '12944001',
        out: path.join(root, 'dl', 'forced-replay-A-no-id.pdf'),
        execute: true
      })) as { ok: boolean }
      expect(replayA.ok).toBe(true)

      const thAfter = await host.inboxReconcileStore.getThread('zhilian', 'default', '12944001')
      expect(thAfter?.attachmentState).toBe('pending_download')
    } finally {
      host.dispose()
    }
  })

  it('R3-P1-5: sub-second pre-recovery same-ticket risk report (500ms earlier) NEVER cancels or suppresses post-recovery CAPTCHA', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-25T11:30:00.000Z'))
    const workspace = await makeTempDir('item720-r3-p1-5-subsec-')
    const stateRoot = path.join(workspace, 'state')
    const botsDir = path.join(workspace, 'bots')
    await fs.mkdir(path.join(stateRoot, 'boss-operations'), { recursive: true })
    await fs.mkdir(botsDir, { recursive: true })

    const activeZpSession = 'session-zp-r3-p1-5'
    await writeJson(path.join(botsDir, 'bots.json'), {
      bots: [
        { id: 'bot-zp', handle: 'zp', name: '招聘总控', role: 'primary', sessionId: activeZpSession },
        { id: 'bot-boss', handle: 'boss', name: 'BOSS专员', role: 'bot', sessionId: 'session-boss-home' }
      ]
    })
    await writeJson(path.join(botsDir, 'tickets.json'), {
      version: 1,
      tickets: [
        {
          id: 'tsubsec01',
          title: 'BOSS亚秒恢复任务',
          botId: 'bot-boss',
          sessionId: 'ticket-tsubsec01',
          requester: { kind: 'session', sessionId: activeZpSession, botId: 'bot-zp' },
          origin: { threadKey: `panel:${activeZpSession}` },
          createdAt: Date.now() - 30_000,
          updatedAt: Date.now() - 10_000
        },
        {
          id: 'tsubsec02',
          title: 'BOSS亚秒延迟上报任务',
          botId: 'bot-boss',
          sessionId: 'ticket-tsubsec02',
          requester: { kind: 'session', sessionId: activeZpSession, botId: 'bot-zp' },
          origin: { threadKey: `panel:${activeZpSession}` },
          createdAt: Date.now() - 30_000,
          updatedAt: Date.now() - 10_000
        }
      ]
    })

    const wakeups: Array<{ id: string; text: string }> = []
    const fakeAgent: DshWakeableAgentLike = {
      status: 'idle',
      session: { id: activeZpSession },
      followup: (msg) => {
        const m = msg as { id?: string; content?: Array<{ text?: string }> }
        wakeups.push({ id: String(m?.id ?? ''), text: String(m?.content?.[0]?.text ?? '') })
      }
    }

    const configStore = new ConfigStore({ hrWorkspace: workspace })
    const watcher = new SpecialistBlockerWatcher({
      hrWorkspace: workspace,
      platformStateRoot: stateRoot,
      botsCacheDir: botsDir,
      configStore,
      getAgents: () => ({ get: (id: string) => (id === activeZpSession ? fakeAgent : undefined) }),
      pollIntervalMs: 60_000,
      healthyRouteWatchMs: 5_000,
      graceWindowMs: 3_000,
      cooldownMs: 30 * 60_000,
      now: () => Date.now()
    })

    watcher.start()
    await watcher.scanOnce()
    try {
      // Case A: Same-ticket pre-recovery risk report at T0, recovery at T0+200ms, brand-new CAPTCHA at T0+500ms (only 500ms after report!)
      const preReportAt = Date.now()
      watcher.observeSessionEvent(activeZpSession, {
        type: 'user/message',
        data: {
          id: `bots:report:tsubsec01:0:${preReportAt}`,
          content: [{ type: 'text', text: 'Report from @boss on task tsubsec01 (blocked): 恢复前的旧风控滑块验证' }]
        }
      })

      await vi.advanceTimersByTimeAsync(200)
      watcher.markPlatformRecovered('boss', 'default')

      await vi.advanceTimersByTimeAsync(300) // T0 + 500ms (strictly < 1000ms after preReportAt!)
      watcher.observeToolOrCliBlocker({
        platform: 'boss',
        accountSlotId: 'default',
        toolName: 'recruit_channel_search',
        sessionId: 'ticket-tsubsec01',
        errorCode: 'CAPTCHA_REQUIRED',
        errorMessage: '恢复后新触发滑块验证码A'
      })
      await vi.advanceTimersByTimeAsync(3_500)
      expect(wakeups.some((w) => w.text.includes('tsubsec01') && w.text.includes('恢复后新触发滑块验证码A'))).toBe(true)

      // Case B: Delayed pre-recovery same-ticket report (created 500ms earlier than new CAPTCHA) arriving DURING grace window!
      const beforeCaseB = wakeups.length
      const staleReportAtMs = Date.now()
      await vi.advanceTimersByTimeAsync(200)
      watcher.markPlatformRecovered('boss', 'default')
      await vi.advanceTimersByTimeAsync(300) // T + 500ms
      watcher.observeToolOrCliBlocker({
        platform: 'boss',
        accountSlotId: 'default',
        toolName: 'recruit_channel_search',
        sessionId: 'ticket-tsubsec02',
        errorCode: 'CAPTCHA_REQUIRED',
        errorMessage: '恢复后新触发滑块验证码B'
      })
      await vi.advanceTimersByTimeAsync(100)
      // Delayed pre-recovery report from staleReportAtMs (500ms earlier) arrives during grace window -> MUST NOT cancel timer!
      watcher.observeSessionEvent(activeZpSession, {
        type: 'user/message',
        data: {
          id: `bots:report:tsubsec02:0:${staleReportAtMs}`,
          content: [{ type: 'text', text: 'Report from @boss on task tsubsec02 (blocked): 恢复前500ms延迟到达的旧风控上报' }]
        }
      })
      expect(watcher.getDiagnosticsSummary().pendingGraceTimersCount).toBe(1)

      await vi.advanceTimersByTimeAsync(3_500)
      const caseBWakeups = wakeups.slice(beforeCaseB)
      expect(caseBWakeups.some((w) => w.text.includes('tsubsec02') && w.text.includes('恢复后新触发滑块验证码B'))).toBe(
        true
      )
    } finally {
      watcher.dispose()
    }
  })

  it('R4-P1-1: history with conflicting candidateRef never hijacks X alias or unlocks download, and TalentPool-only X ref beats conflicting conversations/cache write', async () => {
    const root = await makeTempDir('item720-r4-p1-1-unified-guard-')
    const stateRoot = path.join(root, 'state')
    let downloadCalls = 0
    const attIdX = '1795000000000000001'
    const attIdX3 = '1795000000000000003'

    const host = createRecruitingHostPlugin({
      hrWorkspace: root,
      platformStateRoot: stateRoot,
      skipMobileBridge: true,
      secretStoreOptions: { mode: 'memory' },
      handoverCooldownRangeMs: [0, 0],
      sleep: async () => undefined,
      cliExecutor: async ({ args }) => {
        const sub = args[1] ?? ''
        if (sub === 'whoami') {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              ok: true,
              data: { ok: true, isLoggedIn: true, accountId: '980085', accountName: '智联R4测试号' }
            }),
            stderr: ''
          }
        }
        if (sub === 'history') {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              ok: true,
              data: {
                ownUserId: '980085',
                userId: '12950002',
                sessionId: 'sess-y-hist',
                messages: [
                  {
                    msgId: 'm-y-1',
                    senderId: '12950002',
                    senderType: 'CANDIDATE',
                    msgType: 1,
                    sendTime: Date.now() - 10_000,
                    content: '你好'
                  }
                ]
              }
            }),
            stderr: ''
          }
        }
        if (sub === 'conversations') {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              ok: true,
              data: {
                items: [
                  {
                    // Conflicting Zhilian row: Candidate Y3 (12950012) paired with TalentPool-only X3 ref!
                    uid: '12950012',
                    userId: '12950012',
                    resumeNumber: 'ref-tp-only-X3',
                    sessionId: 'sess-y3-conv',
                    lastSendTime: '2026-12-24T10:00:00.000Z',
                    unreadCount: 1,
                    lastMessage: '您好'
                  }
                ]
              }
            }),
            stderr: ''
          }
        }
        if (sub === 'download') {
          downloadCalls += 1
          const outPdf = path.join(root, 'dl', `r4-leak-${downloadCalls}.pdf`)
          await writeMinimalPdf(outPdf, 'SHOULD-NEVER-REACH-CLI')
          return {
            exitCode: 0,
            stdout: JSON.stringify({ ok: true, data: { ok: true, savedPath: outPdf, filename: path.basename(outPdf) } }),
            stderr: ''
          }
        }
        return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: {} }), stderr: '' }
      }
    })

    try {
      await host.coordinator.syncFromBrowserSnapshot('zhilian', {
        url: 'https://rd6.zhaopin.com/app/im',
        userAgent: 'Mozilla/5.0 Chrome/134.0',
        cookies: [
          { name: 'rt', value: 'rt-r4-p11', domain: '.zhaopin.com', path: '/' },
          { name: 'at', value: 'at-r4-p11', domain: '.zhaopin.com', path: '/' }
        ]
      })

      // Part A: Seed Candidate X (12950001, ref-cand-X) in BOTH TalentPool & InboxReconcileStore
      const pdfX = path.join(root, 'seed', 'r4-X.pdf')
      const shaX = await writeMinimalPdf(pdfX, 'r4-cand-X-resume')
      await host.talentPoolStore.archiveVerifiedOriginalAttachment({
        platform: 'zhilian',
        accountId: 'default',
        uid: '12950001',
        name: '候选人X',
        localPath: pdfX,
        filename: `${attIdX}-X.pdf`,
        attachmentId: attIdX
      })
      await host.inboxReconcileStore.markAttachmentVerified('zhilian', 'default', '12950001', shaX, undefined, {
        attachmentId: attIdX,
        aliases: ['12950001', 'ref-cand-X']
      })

      // Call `history` for Candidate Y (12950002) while passing Candidate X's `ref-cand-X` ->
      // MUST NOT overwrite `ref-cand-X` onto Y!
      const histRes = (await host.toolRegistry.invokeTool('recruit_channel_history', {
        platform: 'zhilian',
        uid: '12950002',
        candidateRef: 'ref-cand-X'
      })) as { ok: boolean }
      expect(histRes.ok).toBe(true)
      expect(await host.inboxReconcileStore.resolveAlias('zhilian', 'default', 'ref-cand-X')).toBe('12950001')

      // Subsequent download of (Y, ref-cand-X, X's attachmentId) MUST STILL hard-abort BEFORE CLI!
      const dlAfterHist = (await host.toolRegistry.invokeTool('recruit_channel_download', {
        platform: 'zhilian',
        uid: '12950002',
        candidateRef: 'ref-cand-X',
        input: { attachmentIdText: attIdX },
        execute: true
      })) as { ok: boolean; errorCode?: string }
      expect(dlAfterHist.ok).toBe(false)
      expect(dlAfterHist.errorCode).toBe('CANDIDATE_IDENTITY_CONFLICT')
      expect(downloadCalls).toBe(0)

      // Part B: Seed Candidate X3 (12950011, candidateRef='ref-tp-only-X3') ONLY in TalentPoolStore (0 reconcile records!)
      const pdfX3 = path.join(root, 'seed', 'r4-X3.pdf')
      await writeMinimalPdf(pdfX3, 'r4-cand-X3-talent-pool-only')
      const resX3 = await host.talentPoolStore.archiveVerifiedOriginalAttachment({
        platform: 'zhilian',
        accountId: 'default',
        uid: '12950011',
        name: '仅人才库候选人X3',
        localPath: pdfX3,
        filename: `${attIdX3}-X3.pdf`,
        attachmentId: attIdX3
      })
      // Attach candidateRef='ref-tp-only-X3' on X3's TalentPool profile + index (ONLY in TalentPoolStore!)
      const profPathX3 = path.join(path.dirname(path.dirname(resX3.attachment.archivedPath!)), 'profile.json')
      const profX3 = JSON.parse(await fs.readFile(profPathX3, 'utf8')) as Record<string, unknown>
      profX3.candidateRef = 'ref-tp-only-X3'
      profX3.aliases = ['ref-tp-only-X3']
      await fs.writeFile(profPathX3, JSON.stringify(profX3, null, 2), 'utf8')
      const idxPath = host.talentPoolStore.getIndexFilePath()
      const idxDoc = JSON.parse(await fs.readFile(idxPath, 'utf8')) as {
        entries: Record<string, Record<string, unknown>>
      }
      for (const e of Object.values(idxDoc.entries)) {
        if (e.uid === '12950011') {
          e.candidateRef = 'ref-tp-only-X3'
          e.aliases = ['ref-tp-only-X3']
        }
      }
      await fs.writeFile(idxPath, JSON.stringify(idxDoc, null, 2), 'utf8')

      // Conflicting conversations row (`uid=12950012` + `resumeNumber='ref-tp-only-X3'`) runs ->
      // TalentPool X3 ownership MUST beat conflicting cache write & prevent alias poisoning!
      const convRes = (await host.toolRegistry.invokeTool('recruit_channel_conversations', {
        platform: 'zhilian'
      })) as { ok: boolean; data: { items: Array<Record<string, unknown>> } }
      expect(convRes.ok).toBe(true)
      expect(convRes.data.items[0]?.attachmentAlreadyArchived).not.toBe(true)
      expect(await host.inboxReconcileStore.resolveAlias('zhilian', 'default', 'ref-tp-only-X3')).toBeNull()
      expect(host.cliRunner.exportZhilianSlotAliases().get('ref-tp-only-X3')).toBeUndefined()

      // Subsequent download for (12950012, ref-tp-only-X3, X3's attId) MUST STILL hard-abort BEFORE CLI!
      const dlAfterConv = (await host.toolRegistry.invokeTool('recruit_channel_download', {
        platform: 'zhilian',
        uid: '12950012',
        candidateRef: 'ref-tp-only-X3',
        input: { attachmentIdText: attIdX3 },
        execute: true
      })) as { ok: boolean; errorCode?: string }
      expect(dlAfterConv.ok).toBe(false)
      expect(dlAfterConv.errorCode).toBe('CANDIDATE_IDENTITY_CONFLICT')
      expect(downloadCalls).toBe(0)
    } finally {
      host.dispose()
    }
  })

  it('R4-P1-2: explicitly linked search UID (kxvQ*) + numeric IM UID on the SAME TalentPool candidate pass cleanly without false identity conflict', async () => {
    const root = await makeTempDir('item720-r4-p1-2-linked-ids-')
    const stateRoot = path.join(root, 'state')
    let downloadCalls = 0
    const attId1 = '1796000000000000001'
    const attId2 = '1796000000000000002'

    const host = createRecruitingHostPlugin({
      hrWorkspace: root,
      platformStateRoot: stateRoot,
      skipMobileBridge: true,
      secretStoreOptions: { mode: 'memory' },
      handoverCooldownRangeMs: [0, 0],
      sleep: async () => undefined,
      cliExecutor: async ({ args }) => {
        const sub = args[1] ?? ''
        if (sub === 'whoami') {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              ok: true,
              data: { ok: true, isLoggedIn: true, accountId: '980086', accountName: '智联R4同人号' }
            }),
            stderr: ''
          }
        }
        if (sub === 'download') {
          downloadCalls += 1
          const outPdf = path.join(root, 'dl', `linked-new-${downloadCalls}.pdf`)
          await writeMinimalPdf(outPdf, `linked-new-version-${downloadCalls}`)
          return {
            exitCode: 0,
            stdout: JSON.stringify({ ok: true, data: { ok: true, savedPath: outPdf, filename: `${attId2}-new.pdf` } }),
            stderr: ''
          }
        }
        return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: {} }), stderr: '' }
      }
    })

    try {
      await host.coordinator.syncFromBrowserSnapshot('zhilian', {
        url: 'https://rd6.zhaopin.com/app/im',
        userAgent: 'Mozilla/5.0 Chrome/134.0',
        cookies: [
          { name: 'rt', value: 'rt-r4-p12', domain: '.zhaopin.com', path: '/' },
          { name: 'at', value: 'at-r4-p12', domain: '.zhaopin.com', path: '/' }
        ]
      })

      // Seed ONE candidate in TalentPool with search UID `kxvQ_linked_001` as uid AND numeric IM UID `12960088` linked in aliases!
      const pdf1 = path.join(root, 'seed', `${attId1}-v1.pdf`)
      const sha1 = await writeMinimalPdf(pdf1, 'linked-candidate-v1')
      const res1 = await host.talentPoolStore.archiveVerifiedOriginalAttachment({
        platform: 'zhilian',
        accountId: 'default',
        uid: 'kxvQ_linked_001',
        name: '同人双ID候选人',
        localPath: pdf1,
        filename: `${attId1}-v1.pdf`,
        attachmentId: attId1
      })
      const profPath = path.join(path.dirname(path.dirname(res1.attachment.archivedPath!)), 'profile.json')
      const profDoc = JSON.parse(await fs.readFile(profPath, 'utf8')) as Record<string, unknown>
      profDoc.aliases = ['12960088']
      await fs.writeFile(profPath, JSON.stringify(profDoc, null, 2), 'utf8')
      const idxPath = host.talentPoolStore.getIndexFilePath()
      const idxDoc = JSON.parse(await fs.readFile(idxPath, 'utf8')) as {
        entries: Record<string, Record<string, unknown>>
      }
      for (const e of Object.values(idxDoc.entries)) {
        if (e.uid === 'kxvQ_linked_001') {
          e.aliases = ['12960088']
        }
      }
      await fs.writeFile(idxPath, JSON.stringify(idxDoc, null, 2), 'utf8')

      // InboxReconcileStore has a thread keyed by numeric IM UID `12960088` (WITHOUT reconcile alias yet!)
      await host.inboxReconcileStore.recordObservedThreads('zhilian', 'default', [
        {
          uid: '12960088',
          sessionId: 'sess-linked-001',
          origin: 'recruiterInitiated',
          unreadCount: 1,
          hasExplicitAttachmentCard: true,
          attachmentIdText: attId1,
          lastMsgTimeMs: Date.now() - 5_000,
          lastSenderRole: 'candidate'
        }
      ])

      // 1. Passing numeric IM uid + linked search UID candidateRef for archived attId1 ->
      // MUST NOT trigger false CANDIDATE_IDENTITY_CONFLICT and hits 0-network dedup cleanly!
      const dedupLinked = (await host.toolRegistry.invokeTool('recruit_channel_download', {
        platform: 'zhilian',
        uid: '12960088',
        candidateRef: 'kxvQ_linked_001',
        input: { attachmentIdText: attId1 },
        execute: true
      })) as { ok: boolean; errorCode?: string; data?: { skippedNetworkDownload?: boolean; sha256?: string } }
      expect(dedupLinked.ok).toBe(true)
      expect(dedupLinked.errorCode).toBeNull()
      expect(dedupLinked.data?.skippedNetworkDownload).toBe(true)
      expect(dedupLinked.data?.sha256).toBe(sha1)
      expect(downloadCalls).toBe(0)

      // 2. Reverse order (search UID as uid + numeric IM UID as candidateRef) for brand-new attId2 ->
      // MUST NOT trigger false conflict; proceeds cleanly to real CLI download!
      const dlNewLinked = (await host.toolRegistry.invokeTool('recruit_channel_download', {
        platform: 'zhilian',
        uid: 'kxvQ_linked_001',
        candidateRef: '12960088',
        input: { attachmentIdText: attId2 },
        execute: true
      })) as { ok: boolean; errorCode?: string; data?: { skippedNetworkDownload?: boolean } }
      expect(dlNewLinked.ok).toBe(true)
      expect(dlNewLinked.errorCode).toBeNull()
      expect(dlNewLinked.data?.skippedNetworkDownload).not.toBe(true)
      expect(downloadCalls).toBe(1)
    } finally {
      host.dispose()
    }
  })

  it('R4-P1-3: legacy [att-A, att-A-B] + C NEVER returns att-A-B-resume.pdf for att-A via filename prefix matching', async () => {
    const root = await makeTempDir('item720-r4-p1-3-no-prefix-hit-')
    const stateRoot = path.join(root, 'state')
    let downloadCalls = 0

    const host = createRecruitingHostPlugin({
      hrWorkspace: root,
      platformStateRoot: stateRoot,
      skipMobileBridge: true,
      secretStoreOptions: { mode: 'memory' },
      handoverCooldownRangeMs: [0, 0],
      sleep: async () => undefined,
      cliExecutor: async ({ args }) => {
        const sub = args[1] ?? ''
        if (sub === 'whoami') {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              ok: true,
              data: { ok: true, isLoggedIn: true, accountId: '980087', accountName: '智联R4前缀号' }
            }),
            stderr: ''
          }
        }
        if (sub === 'download') {
          downloadCalls += 1
          const outPdf = path.join(root, 'dl', `r4-real-dl-${downloadCalls}.pdf`)
          await writeMinimalPdf(outPdf, `r4-real-download-content-${downloadCalls}`)
          return {
            exitCode: 0,
            stdout: JSON.stringify({ ok: true, data: { ok: true, savedPath: outPdf, filename: path.basename(outPdf) } }),
            stderr: ''
          }
        }
        return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: {} }), stderr: '' }
      }
    })

    try {
      await host.coordinator.syncFromBrowserSnapshot('zhilian', {
        url: 'https://rd6.zhaopin.com/app/im',
        userAgent: 'Mozilla/5.0 Chrome/134.0',
        cookies: [
          { name: 'rt', value: 'rt-r4-p13', domain: '.zhaopin.com', path: '/' },
          { name: 'at', value: 'at-r4-p13', domain: '.zhaopin.com', path: '/' }
        ]
      })

      // Seed legacy profile with ['att-A', 'att-A-B'] and filename 'att-A-B-resume.pdf' (no archivedVersions),
      // then archive new 'att-C' so legacy entry has attachmentId: null & filename: 'att-A-B-resume.pdf'!
      const pdfAB = path.join(root, 'seed', 'att-A-B-resume.pdf')
      const shaAB = await writeMinimalPdf(pdfAB, 'legacy-att-A-B-bytes')
      const resAB = await host.talentPoolStore.archiveVerifiedOriginalAttachment({
        platform: 'zhilian',
        accountId: 'default',
        uid: '12970001',
        name: '前缀去重候选人',
        localPath: pdfAB,
        filename: 'att-A-B-resume.pdf',
        attachmentId: 'att-A-B'
      })
      const profPath = path.join(path.dirname(path.dirname(resAB.attachment.archivedPath!)), 'profile.json')
      const legacyProf = JSON.parse(await fs.readFile(profPath, 'utf8')) as {
        attachment: Record<string, unknown>
      }
      legacyProf.attachment.attachmentIds = ['att-A', 'att-A-B']
      delete legacyProf.attachment.archivedVersions
      await fs.writeFile(profPath, JSON.stringify(legacyProf, null, 2), 'utf8')

      const pdfC = path.join(root, 'seed', 'resume-C.pdf')
      const shaC = await writeMinimalPdf(pdfC, 'explicit-att-C-bytes')
      await host.talentPoolStore.archiveVerifiedOriginalAttachment({
        platform: 'zhilian',
        accountId: 'default',
        uid: '12970001',
        name: '前缀去重候选人',
        localPath: pdfC,
        filename: 'resume-C.pdf',
        attachmentId: 'att-C'
      })

      // 1. Requesting `att-A` MUST NOT match `att-A-B-resume.pdf` via filename prefix -> fails open to real CLI!
      const dlA = (await host.toolRegistry.invokeTool('recruit_channel_download', {
        platform: 'zhilian',
        uid: '12970001',
        input: { attachmentIdText: 'att-A' },
        execute: true
      })) as {
        ok: boolean
        data: { skippedNetworkDownload?: boolean; sha256?: string; workbenchArchived?: { sha256?: string } }
      }
      expect(dlA.ok).toBe(true)
      expect(dlA.data.skippedNetworkDownload).not.toBe(true)
      expect(downloadCalls).toBe(1)
      expect(dlA.data.workbenchArchived?.sha256).not.toBe(shaAB)

      // 2. Requesting `att-A-B` (whose legacy entry has attachmentId: null) ALSO fails open cleanly to real CLI!
      const dlAB = (await host.toolRegistry.invokeTool('recruit_channel_download', {
        platform: 'zhilian',
        uid: '12970001',
        input: { attachmentIdText: 'att-A-B' },
        execute: true
      })) as { ok: boolean; data: { skippedNetworkDownload?: boolean } }
      expect(dlAB.ok).toBe(true)
      expect(dlAB.data.skippedNetworkDownload).not.toBe(true)
      expect(downloadCalls).toBe(2)

      // 3. Requesting explicitly bound `att-C` STILL hits 0-network dedup cleanly!
      const dlC = (await host.toolRegistry.invokeTool('recruit_channel_download', {
        platform: 'zhilian',
        uid: '12970001',
        input: { attachmentIdText: 'att-C' },
        execute: true
      })) as { ok: boolean; data: { skippedNetworkDownload?: boolean; sha256?: string } }
      expect(dlC.ok).toBe(true)
      expect(dlC.data.skippedNetworkDownload).toBe(true)
      expect(dlC.data.sha256).toBe(shaC)
      expect(downloadCalls).toBe(2)
    } finally {
      host.dispose()
    }
  })

  it('R5-P1-1: inbox row uid=Y carrying X linked alias kxvQ_linked_001 + empty-list round NEVER merges X into Y or copies X downloadedAttachmentIds onto Y', async () => {
    const root = await makeTempDir('item720-r5-p1-1-inbox-alias-')
    const stateRoot = path.join(root, 'state')
    const attIdX = '1795500000000000001'
    let returnConflictingRow = true

    const host = createRecruitingHostPlugin({
      hrWorkspace: root,
      platformStateRoot: stateRoot,
      skipMobileBridge: true,
      secretStoreOptions: { mode: 'memory' },
      handoverCooldownRangeMs: [0, 0],
      sleep: async () => undefined,
      cliExecutor: async ({ args }) => {
        const sub = args[1] ?? ''
        if (sub === 'whoami') {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              ok: true,
              data: { ok: true, isLoggedIn: true, accountId: '980095', accountName: '智联R5收件号' }
            }),
            stderr: ''
          }
        }
        if (sub === 'inbox' || sub === 'conversations') {
          if (returnConflictingRow) {
            return {
              exitCode: 0,
              stdout: JSON.stringify({
                ok: true,
                data: {
                  items: [
                    {
                      uid: '12950002',
                      userId: '12950002',
                      resumeNumber: 'kxvQ_linked_001',
                      sessionId: 'sess-y-r5',
                      unreadCount: 1,
                      lastMsgTime: '2026-12-24T10:00:00.000Z',
                      lastSenderType: 'CANDIDATE',
                      lastMessage: '你好'
                    }
                  ],
                  total: 1
                }
              }),
              stderr: ''
            }
          }
          // Round 2: empty-list round
          return {
            exitCode: 0,
            stdout: JSON.stringify({ ok: true, data: { items: [], total: 0 } }),
            stderr: ''
          }
        }
        return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: {} }), stderr: '' }
      }
    })

    try {
      await host.coordinator.syncFromBrowserSnapshot('zhilian', {
        url: 'https://rd6.zhaopin.com/app/im',
        userAgent: 'Mozilla/5.0 Chrome/134.0',
        cookies: [
          { name: 'rt', value: 'rt-r5-p11', domain: '.zhaopin.com', path: '/' },
          { name: 'at', value: 'at-r5-p11', domain: '.zhaopin.com', path: '/' }
        ]
      })

      // Seed TalentPool with Candidate X (`12950001`) explicitly linked to `kxvQ_linked_001` & archived PDF X
      const pdfX = path.join(root, 'seed', `${attIdX}-X.pdf`)
      await writeMinimalPdf(pdfX, 'r5-p1-1-cand-X-resume')
      const resX = await host.talentPoolStore.archiveVerifiedOriginalAttachment({
        platform: 'zhilian',
        accountId: 'default',
        uid: '12950001',
        name: '候选人X',
        localPath: pdfX,
        filename: `${attIdX}-X.pdf`,
        attachmentId: attIdX
      })
      const profPathX = path.join(path.dirname(path.dirname(resX.attachment.archivedPath!)), 'profile.json')
      const profX = JSON.parse(await fs.readFile(profPathX, 'utf8')) as Record<string, unknown>
      profX.aliases = ['kxvQ_linked_001']
      await fs.writeFile(profPathX, JSON.stringify(profX, null, 2), 'utf8')
      const idxPath = host.talentPoolStore.getIndexFilePath()
      const idxDoc = JSON.parse(await fs.readFile(idxPath, 'utf8')) as {
        entries: Record<string, Record<string, unknown>>
      }
      for (const e of Object.values(idxDoc.entries)) {
        if (e.uid === '12950001') {
          e.aliases = ['kxvQ_linked_001']
        }
      }
      await fs.writeFile(idxPath, JSON.stringify(idxDoc, null, 2), 'utf8')

      // Round 1: inbox returns Y (`12950002`) carrying X's linked `resumeNumber = kxvQ_linked_001`
      const r1 = (await host.toolRegistry.invokeTool('recruit_channel_inbox', {
        platform: 'zhilian',
        mode: 'reconcile'
      })) as { ok: boolean }
      expect(r1.ok).toBe(true)

      // Round 2: empty-list round
      returnConflictingRow = false
      const r2 = (await host.toolRegistry.invokeTool('recruit_channel_inbox', {
        platform: 'zhilian',
        mode: 'reconcile'
      })) as { ok: boolean }
      expect(r2.ok).toBe(true)

      // Assertions: X MUST NOT resolve to Y, Y MUST NOT inherit X's downloadedAttachmentIds, and alias MUST NOT point to Y!
      const thX = await host.inboxReconcileStore.getThread('zhilian', 'default', '12950001')
      const thLinked = await host.inboxReconcileStore.getThread('zhilian', 'default', 'kxvQ_linked_001')
      const thY = await host.inboxReconcileStore.getThread('zhilian', 'default', '12950002')
      expect(thX?.uid).not.toBe('12950002')
      expect(thLinked?.uid).not.toBe('12950002')
      expect(thY?.uid).toBe('12950002')
      expect(thY?.downloadedAttachmentIds ?? []).not.toContain(attIdX)
      expect(thY?.attachmentState).not.toBe('downloaded_verified')
      expect(await host.inboxReconcileStore.resolveAlias('zhilian', 'default', 'kxvQ_linked_001')).not.toBe('12950002')
      expect(host.cliRunner.exportZhilianSlotAliases().get('kxvQ_linked_001')).not.toBe('12950002')
    } finally {
      host.dispose()
    }
  })

  it('R5-P1-2: warm history cache under numeric IM UID 12960088 allows download with linked search UID kxvQ_linked_001 while still blocking unrelated Candidate Z', async () => {
    const root = await makeTempDir('item720-r5-p1-2-warm-cache-')
    const stateRoot = path.join(root, 'state')
    const attIdNew = '1796000000000000002'
    let downloadCalls = 0

    const host = createRecruitingHostPlugin({
      hrWorkspace: root,
      platformStateRoot: stateRoot,
      skipMobileBridge: true,
      secretStoreOptions: { mode: 'memory' },
      handoverCooldownRangeMs: [0, 0],
      sleep: async () => undefined,
      cliExecutor: async ({ args }) => {
        const sub = args[1] ?? ''
        if (sub === 'whoami') {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              ok: true,
              data: { ok: true, isLoggedIn: true, accountId: '980096', accountName: '智联R5热缓存号' }
            }),
            stderr: ''
          }
        }
        if (sub === 'history') {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              ok: true,
              data: {
                ownUserId: '980096',
                userId: '12960088',
                sessionId: 'sess-linked-warm',
                messages: [
                  {
                    msgId: 'msg-warm-1',
                    senderId: '12960088',
                    senderType: 'CANDIDATE',
                    msgType: 177,
                    sendTime: Date.now() - 5_000,
                    content: JSON.stringify({
                      attachmentIdText: attIdNew,
                      fileName: 'updated-resume.pdf'
                    })
                  }
                ]
              }
            }),
            stderr: ''
          }
        }
        if (sub === 'download') {
          downloadCalls += 1
          const outPdf = path.join(root, 'dl', `warm-dl-${downloadCalls}.pdf`)
          await writeMinimalPdf(outPdf, `warm-cache-same-cand-${downloadCalls}`)
          return {
            exitCode: 0,
            stdout: JSON.stringify({ ok: true, data: { ok: true, savedPath: outPdf, filename: `${attIdNew}-updated.pdf` } }),
            stderr: ''
          }
        }
        return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: {} }), stderr: '' }
      }
    })

    try {
      await host.coordinator.syncFromBrowserSnapshot('zhilian', {
        url: 'https://rd6.zhaopin.com/app/im',
        userAgent: 'Mozilla/5.0 Chrome/134.0',
        cookies: [
          { name: 'rt', value: 'rt-r5-p12', domain: '.zhaopin.com', path: '/' },
          { name: 'at', value: 'at-r5-p12', domain: '.zhaopin.com', path: '/' }
        ]
      })

      // Seed TalentPool linking `kxvQ_linked_001` <-> `12960088` on the SAME candidate record
      const pdfOld = path.join(root, 'seed', 'old-v1.pdf')
      await writeMinimalPdf(pdfOld, 'r5-warm-old-v1')
      const resOld = await host.talentPoolStore.archiveVerifiedOriginalAttachment({
        platform: 'zhilian',
        accountId: 'default',
        uid: 'kxvQ_linked_001',
        name: '热缓存双ID候选人',
        localPath: pdfOld,
        filename: '1796000000000000001-v1.pdf',
        attachmentId: '1796000000000000001'
      })
      const profPath = path.join(path.dirname(path.dirname(resOld.attachment.archivedPath!)), 'profile.json')
      const profDoc = JSON.parse(await fs.readFile(profPath, 'utf8')) as Record<string, unknown>
      profDoc.aliases = ['12960088']
      await fs.writeFile(profPath, JSON.stringify(profDoc, null, 2), 'utf8')
      const idxPath = host.talentPoolStore.getIndexFilePath()
      const idxDoc = JSON.parse(await fs.readFile(idxPath, 'utf8')) as {
        entries: Record<string, Record<string, unknown>>
      }
      for (const e of Object.values(idxDoc.entries)) {
        if (e.uid === 'kxvQ_linked_001') {
          e.aliases = ['12960088']
        }
      }
      await fs.writeFile(idxPath, JSON.stringify(idxDoc, null, 2), 'utf8')

      // 1. Query history under numeric IM UID `12960088` -> warms runner cache `zhilianAttachmentUidMap[attIdNew] = 12960088`!
      const histRes = (await host.toolRegistry.invokeTool('recruit_channel_history', {
        platform: 'zhilian',
        uid: '12960088'
      })) as { ok: boolean }
      expect(histRes.ok).toBe(true)

      // 2. Unrelated Candidate Z (`12960099`) attempting to download `attIdNew` MUST STILL hard-abort BEFORE CLI!
      const zConflict = (await host.toolRegistry.invokeTool('recruit_channel_download', {
        platform: 'zhilian',
        uid: '12960099',
        input: { attachmentIdText: attIdNew },
        execute: true
      })) as { ok: boolean; errorCode?: string }
      expect(zConflict.ok).toBe(false)
      expect(zConflict.errorCode).toBe('CANDIDATE_IDENTITY_CONFLICT')
      expect(downloadCalls).toBe(0)

      // 3. Downloading with linked search UID `kxvQ_linked_001` (ONLY `uid: 'kxvQ_linked_001'`, NO `candidateRef`!)
      // MUST recognize `kxvQ_linked_001` <-> `12960088` as the SAME candidate and succeed cleanly!
      const sameCandWarmDl = (await host.toolRegistry.invokeTool('recruit_channel_download', {
        platform: 'zhilian',
        uid: 'kxvQ_linked_001',
        input: { attachmentIdText: attIdNew },
        execute: true
      })) as { ok: boolean; errorCode?: string; data?: { skippedNetworkDownload?: boolean } }
      expect(sameCandWarmDl.ok).toBe(true)
      expect(sameCandWarmDl.errorCode).toBeNull()
      expect(sameCandWarmDl.data?.skippedNetworkDownload).not.toBe(true)
      expect(downloadCalls).toBe(1)
    } finally {
      host.dispose()
    }
  })

  it('R6-P1-1: same-batch ambiguous unseen ref kxvQ_shared_002 across 12960088 and 12960099 never persists or transitively bridges TalentPool records', async () => {
    const root = await makeTempDir('item720-r6-p1-1-batch-ambiguous-')
    const stateRoot = path.join(root, 'state')
    const attId12960088New = '1796000000000000002'
    let downloadCalls = 0

    const host = createRecruitingHostPlugin({
      hrWorkspace: root,
      platformStateRoot: stateRoot,
      skipMobileBridge: true,
      secretStoreOptions: { mode: 'memory' },
      handoverCooldownRangeMs: [0, 0],
      sleep: async () => undefined,
      cliExecutor: async ({ args }) => {
        const sub = args[1] ?? ''
        if (sub === 'whoami') {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              ok: true,
              data: { ok: true, isLoggedIn: true, accountId: '980096', accountName: '智联R6同批歧义号' }
            }),
            stderr: ''
          }
        }
        if (sub === 'conversations') {
          const nowMs = Date.now()
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              ok: true,
              data: {
                ownUserId: '980096',
                items: [
                  {
                    uid: '12960088',
                    candidateRef: 'kxvQ_shared_002',
                    resumeNumber: 'kxvQ_shared_002',
                    sessionId: 'sess-r6-088',
                    name: '候选人A',
                    unreadCount: 1,
                    lastSendTime: nowMs - 20_000,
                    lastSenderType: 'CANDIDATE',
                    lastMessage: '你好，发你一份新简历'
                  },
                  {
                    uid: '12960099',
                    candidateRef: 'kxvQ_shared_002',
                    resumeNumber: 'kxvQ_shared_002',
                    sessionId: 'sess-r6-099',
                    name: '候选人B',
                    unreadCount: 1,
                    lastSendTime: nowMs - 10_000,
                    lastSenderType: 'CANDIDATE',
                    lastMessage: '我也打个招呼'
                  }
                ]
              }
            }),
            stderr: ''
          }
        }
        if (sub === 'history') {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              ok: true,
              data: {
                ownUserId: '980096',
                userId: '12960088',
                messages: [
                  {
                    msgId: 'msg-r6-088-new',
                    senderId: '12960088',
                    senderType: 'CANDIDATE',
                    msgType: 177,
                    sendTime: Date.now() - 5_000,
                    content: JSON.stringify({
                      attachmentIdText: attId12960088New,
                      fileName: 'cand-088-new.pdf'
                    })
                  }
                ]
              }
            }),
            stderr: ''
          }
        }
        if (sub === 'download') {
          downloadCalls += 1
          const outPdf = path.join(root, 'dl', `r6-p1-1-${downloadCalls}.pdf`)
          await writeMinimalPdf(outPdf, `r6-p1-1-${downloadCalls}`)
          return {
            exitCode: 0,
            stdout: JSON.stringify({ ok: true, data: { ok: true, savedPath: outPdf, filename: 'cand-088-new.pdf' } }),
            stderr: ''
          }
        }
        return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: {} }), stderr: '' }
      }
    })

    try {
      await host.coordinator.syncFromBrowserSnapshot('zhilian', {
        url: 'https://rd6.zhaopin.com/app/im',
        userAgent: 'Mozilla/5.0 Chrome/134.0',
        cookies: [
          { name: 'rt', value: 'rt-r6-p11', domain: '.zhaopin.com', path: '/' },
          { name: 'at', value: 'at-r6-p11', domain: '.zhaopin.com', path: '/' }
        ]
      })

      // Seed TWO distinct TalentPool candidates: 12960088 and 12960099
      const pdfA = path.join(root, 'seed', 'a.pdf')
      const pdfB = path.join(root, 'seed', 'b.pdf')
      await writeMinimalPdf(pdfA, 'r6-p11-cand-A')
      await writeMinimalPdf(pdfB, 'r6-p11-cand-B')
      await host.talentPoolStore.archiveVerifiedOriginalAttachment({
        platform: 'zhilian',
        accountId: 'default',
        uid: '12960088',
        name: '候选人A',
        localPath: pdfA,
        filename: '1796000000000000001-A.pdf',
        attachmentId: '1796000000000000001'
      })
      await host.talentPoolStore.archiveVerifiedOriginalAttachment({
        platform: 'zhilian',
        accountId: 'default',
        uid: '12960099',
        name: '候选人B',
        localPath: pdfB,
        filename: '1796000000000000099-B.pdf',
        attachmentId: '1796000000000000099'
      })

      // 1. Single conversations batch with BOTH 12960088 and 12960099 carrying unseen shared `kxvQ_shared_002`
      const convRes = (await host.toolRegistry.invokeTool('recruit_channel_conversations', {
        platform: 'zhilian',
        action: 'list'
      })) as { ok: boolean }
      expect(convRes.ok).toBe(true)

      // Ambiguous ref MUST NOT be stored on EITHER thread, NOR in reconcile aliases, NOR in runner aliases!
      const th088 = await host.inboxReconcileStore.getThread('zhilian', 'default', '12960088')
      const th099 = await host.inboxReconcileStore.getThread('zhilian', 'default', '12960099')
      expect(th088?.candidateRef).not.toBe('kxvQ_shared_002')
      expect(th099?.candidateRef).not.toBe('kxvQ_shared_002')
      expect(await host.inboxReconcileStore.resolveAlias('zhilian', 'default', 'kxvQ_shared_002')).toBeNull()
      expect(host.cliRunner.exportZhilianSlotAliases().get('kxvQ_shared_002')).toBeUndefined()

      // 2. Warm history cache on 12960088 for attachment `1796000000000000002`
      const histRes = (await host.toolRegistry.invokeTool('recruit_channel_history', {
        platform: 'zhilian',
        uid: '12960088'
      })) as { ok: boolean }
      expect(histRes.ok).toBe(true)

      // 3. Downloading 12960088's attachment under 12960099 MUST hard-abort BEFORE CLI!
      const conflictRes = (await host.toolRegistry.invokeTool('recruit_channel_download', {
        platform: 'zhilian',
        uid: '12960099',
        input: { attachmentIdText: attId12960088New },
        execute: true
      })) as { ok: boolean; errorCode?: string }
      expect(conflictRes.ok).toBe(false)
      expect(conflictRes.errorCode).toBe('CANDIDATE_IDENTITY_CONFLICT')
      expect(downloadCalls).toBe(0)

      // 4. Even if legacy/corrupt on-disk reconcile state ALREADY had a shared candidateRef across both threads,
      //    buildPersistentCandidateOwnershipGraph MUST NEVER transitively merge distinct TalentPool candidates!
      const storePath = host.inboxReconcileStore.getFilePath()
      const stateDoc = JSON.parse(await fs.readFile(storePath, 'utf8')) as {
        threads: Record<string, Record<string, unknown>>
        aliases: Record<string, { uid: string; updatedAtMs: number }>
      }
      if (stateDoc.threads['zhilian:default:12960088']) {
        stateDoc.threads['zhilian:default:12960088'].candidateRef = 'kxvQ_legacy_shared_bridge'
      }
      if (stateDoc.threads['zhilian:default:12960099']) {
        stateDoc.threads['zhilian:default:12960099'].candidateRef = 'kxvQ_legacy_shared_bridge'
      }
      stateDoc.aliases['zhilian:default:kxvQ_legacy_shared_bridge'] = {
        uid: '12960088',
        updatedAtMs: Date.now()
      }
      await fs.writeFile(storePath, JSON.stringify(stateDoc, null, 2), 'utf8')

      const stillBlocked = (await host.toolRegistry.invokeTool('recruit_channel_download', {
        platform: 'zhilian',
        uid: '12960099',
        input: { attachmentIdText: attId12960088New },
        execute: true
      })) as { ok: boolean; errorCode?: string }
      expect(stillBlocked.ok).toBe(false)
      expect(stillBlocked.errorCode).toBe('CANDIDATE_IDENTITY_CONFLICT')
      expect(downloadCalls).toBe(0)
    } finally {
      host.dispose()
    }
  })

  it('R6-P1-2: default-executor top-level messages history parsing AND warm-cache enforcement for candidateRef-only and numeric input.userId', async () => {
    const root = await makeTempDir('item720-r6-p1-2-default-exec-')
    const skillsRoot = path.join(root, 'fake-skills')
    const zhilianBin = path.join(skillsRoot, 'packages', 'zhilian', 'bin', 'recruit-zhilian.mjs')
    const dlLogFile = path.join(root, 'dl-calls.log')
    const attIdTopLevel = '1796000000000000022'

    // Part A: Real defaultCommandExecutor via temp mock `recruit-zhilian.mjs` emitting TOP-LEVEL `messages` (no response.data wrapper!)
    await fs.mkdir(path.dirname(zhilianBin), { recursive: true })
    await fs.writeFile(
      zhilianBin,
      [
        "import fs from 'node:fs'",
        "import path from 'node:path'",
        'const sub = process.argv[2]',
        "if (sub === 'history') {",
        '  process.stdout.write(JSON.stringify({',
        '    ok: true,',
        '    data: {',
        "      ownUserId: '980096',",
        "      userId: '12960088',",
        '      messages: [{',
        "        msgId: 'msg-top-level-1',",
        "        senderId: '12960088',",
        "        senderType: 'CANDIDATE',",
        '        msgType: 177,',
        '        sendTime: Date.now() - 3000,',
        `        content: JSON.stringify({ attachmentIdText: '${attIdTopLevel}', fileName: 'top-level-msg.pdf' })`,
        '      }]',
        '    }',
        '  }))',
        '  process.exit(0)',
        '}',
        "if (sub === 'download') {",
        `  fs.appendFileSync(${JSON.stringify(dlLogFile)}, 'download\\n', 'utf8')`,
        "  const outIdx = process.argv.indexOf('--out')",
        "  const outPath = outIdx >= 0 ? process.argv[outIdx + 1] : path.join(process.cwd(), 'out.pdf')",
        '  fs.mkdirSync(path.dirname(outPath), { recursive: true })',
        "  fs.writeFileSync(outPath, '%PDF-1.4\\n% ok\\n1 0 obj<<>>endobj\\n%%EOF\\n', 'utf8')",
        '  process.stdout.write(JSON.stringify({ ok: true, data: { ok: true, savedPath: outPath, filename: "top-level-msg.pdf" } }))',
        '  process.exit(0)',
        '}',
        'process.stdout.write(JSON.stringify({ ok: true, data: {} }))'
      ].join('\n'),
      'utf8'
    )

    const runner = new NodeCliRunner({
      recruitingSkillsPath: skillsRoot,
      hrWorkspace: root,
      autoMarkRead: false,
      minReadIntervalMs: 0
    })

    // 1. Default executor `channelHistory` parses top-level `messages` and warms `zhilianAttachmentUidMap`!
    const histReal = await runner.channelHistory('zhilian', {
      uid: '12960088',
      workspaceDir: root,
      skipAutoMarkRead: true
    })
    expect(histReal.ok).toBe(true)

    const readCliDownloadCount = async (): Promise<number> => {
      try {
        const raw = await fs.readFile(dlLogFile, 'utf8')
        return raw.split('\n').filter(Boolean).length
      } catch {
        return 0
      }
    }

    // 2. Warm cache blocks candidateRef-only belonging to another/unknown candidate BEFORE CLI!
    const refOnlyConflict = await runner.channelDownload('zhilian', {
      candidateRef: 'ref-other-Z',
      input: { attachmentIdText: attIdTopLevel },
      workspaceDir: root,
      execute: true,
      skipAutoMarkRead: true
    })
    expect(refOnlyConflict.ok).toBe(false)
    expect(refOnlyConflict.errorCode).toBe('CANDIDATE_IDENTITY_CONFLICT')
    expect(await readCliDownloadCount()).toBe(0)

    // 3. Warm cache blocks numeric `input.userId` (no top-level uid) belonging to another candidate BEFORE CLI!
    const numericUserIdConflict = await runner.channelDownload('zhilian', {
      input: { userId: 12960099, attachmentIdText: attIdTopLevel },
      workspaceDir: root,
      execute: true,
      skipAutoMarkRead: true
    })
    expect(numericUserIdConflict.ok).toBe(false)
    expect(numericUserIdConflict.errorCode).toBe('CANDIDATE_IDENTITY_CONFLICT')
    expect(await readCliDownloadCount()).toBe(0)

    // 4. Warm cache blocks conflicting top-level uid + numeric input.userId BEFORE CLI!
    const mixedPrimaryConflict = await runner.channelDownload('zhilian', {
      uid: '12960088',
      input: { userId: 12960099, attachmentIdText: attIdTopLevel },
      workspaceDir: root,
      execute: true,
      skipAutoMarkRead: true
    })
    expect(mixedPrimaryConflict.ok).toBe(false)
    expect(mixedPrimaryConflict.errorCode).toBe('CANDIDATE_IDENTITY_CONFLICT')
    expect(await readCliDownloadCount()).toBe(0)

    // 5. Same candidate's linked candidateRef succeeds cleanly via real default executor!
    const linkedOk = await runner.channelDownload('zhilian', {
      candidateRef: 'kxvQ_linked_001',
      input: { attachmentIdText: attIdTopLevel },
      linkedCandidateUids: ['kxvQ_linked_001', '12960088'],
      workspaceDir: root,
      execute: true,
      skipAutoMarkRead: true
    })
    expect(linkedOk.ok).toBe(true)
    expect(await readCliDownloadCount()).toBe(1)

    // Part B: End-to-end host tool `recruit_channel_download` also blocks candidateRef-only and numeric input.userId
    const hostRoot = await makeTempDir('item720-r6-p1-2-host-')
    let hostDlCalls = 0
    const host = createRecruitingHostPlugin({
      hrWorkspace: hostRoot,
      platformStateRoot: path.join(hostRoot, 'state'),
      skipMobileBridge: true,
      secretStoreOptions: { mode: 'memory' },
      handoverCooldownRangeMs: [0, 0],
      sleep: async () => undefined,
      cliExecutor: async ({ args }) => {
        const sub = args[1] ?? ''
        if (sub === 'whoami') {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              ok: true,
              data: { ok: true, isLoggedIn: true, accountId: '980096', accountName: '智联R6工具号' }
            }),
            stderr: ''
          }
        }
        if (sub === 'history') {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              ok: true,
              data: {
                ownUserId: '980096',
                userId: '12960088',
                messages: [
                  {
                    msgId: 'msg-host-1',
                    senderId: '12960088',
                    senderType: 'CANDIDATE',
                    msgType: 177,
                    sendTime: Date.now() - 4000,
                    content: JSON.stringify({ attachmentIdText: attIdTopLevel, fileName: 'host.pdf' })
                  }
                ]
              }
            }),
            stderr: ''
          }
        }
        if (sub === 'download') {
          hostDlCalls += 1
          const outPdf = path.join(hostRoot, 'dl', `host-${hostDlCalls}.pdf`)
          await writeMinimalPdf(outPdf, `host-dl-${hostDlCalls}`)
          return {
            exitCode: 0,
            stdout: JSON.stringify({ ok: true, data: { ok: true, savedPath: outPdf, filename: 'host.pdf' } }),
            stderr: ''
          }
        }
        return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: {} }), stderr: '' }
      }
    })
    try {
      await host.coordinator.syncFromBrowserSnapshot('zhilian', {
        url: 'https://rd6.zhaopin.com/app/im',
        userAgent: 'Mozilla/5.0 Chrome/134.0',
        cookies: [
          { name: 'rt', value: 'rt-r6-p12h', domain: '.zhaopin.com', path: '/' },
          { name: 'at', value: 'at-r6-p12h', domain: '.zhaopin.com', path: '/' }
        ]
      })
      const hRes = (await host.toolRegistry.invokeTool('recruit_channel_history', {
        platform: 'zhilian',
        uid: '12960088'
      })) as { ok: boolean }
      expect(hRes.ok).toBe(true)

      const toolRefOnly = (await host.toolRegistry.invokeTool('recruit_channel_download', {
        platform: 'zhilian',
        candidateRef: 'ref-other-Z',
        input: { attachmentIdText: attIdTopLevel },
        execute: true
      })) as { ok: boolean; errorCode?: string }
      expect(toolRefOnly.ok).toBe(false)
      expect(toolRefOnly.errorCode).toBe('CANDIDATE_IDENTITY_CONFLICT')

      const toolNumUserId = (await host.toolRegistry.invokeTool('recruit_channel_download', {
        platform: 'zhilian',
        input: { userId: 12960099, attachmentIdText: attIdTopLevel },
        execute: true
      })) as { ok: boolean; errorCode?: string }
      expect(toolNumUserId.ok).toBe(false)
      expect(toolNumUserId.errorCode).toBe('CANDIDATE_IDENTITY_CONFLICT')
      expect(hostDlCalls).toBe(0)
    } finally {
      host.dispose()
    }
  })

  it('R6-P1-3: stale pre-existing Y alias mapping + later authoritative X TalentPool import + nested user.resumeNumber keeps Y pending_download and prunes stale alias', async () => {
    const root = await makeTempDir('item720-r6-p1-3-stale-nested-')
    const stateRoot = path.join(root, 'state')
    const attIdX = '1795000000000000099'
    const nowMs = Date.now()

    const host = createRecruitingHostPlugin({
      hrWorkspace: root,
      platformStateRoot: stateRoot,
      skipMobileBridge: true,
      secretStoreOptions: { mode: 'memory' },
      handoverCooldownRangeMs: [0, 0],
      sleep: async () => undefined,
      cliExecutor: async ({ args }) => {
        const sub = args[1] ?? ''
        if (sub === 'whoami') {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              ok: true,
              data: { ok: true, isLoggedIn: true, accountId: '980097', accountName: '智联R6嵌套清洗号' }
            }),
            stderr: ''
          }
        }
        if (sub === 'inbox' || sub === 'conversations') {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              ok: true,
              data: {
                ownUserId: '980097',
                items: [
                  {
                    // Conflicting alias carried ONLY inside nested `user.resumeNumber` (no top-level resumeNumber/candidateRef)!
                    user: {
                      uid: '12950002',
                      name: '候选人Y',
                      resumeNumber: 'kxvQ_linked_001'
                    },
                    sessionId: 'sess-nested-Y',
                    unreadCount: 1,
                    lastSendTime: nowMs - 10_000,
                    lastSenderType: 'CANDIDATE',
                    hasExplicitAttachmentCard: true,
                    lastMessage: '[附件简历] 候选人Y的PDF简历'
                  }
                ]
              }
            }),
            stderr: ''
          }
        }
        return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: {} }), stderr: '' }
      }
    })

    try {
      await host.coordinator.syncFromBrowserSnapshot('zhilian', {
        url: 'https://rd6.zhaopin.com/app/im',
        userAgent: 'Mozilla/5.0 Chrome/134.0',
        cookies: [
          { name: 'rt', value: 'rt-r6-p13', domain: '.zhaopin.com', path: '/' },
          { name: 'at', value: 'at-r6-p13', domain: '.zhaopin.com', path: '/' }
        ]
      })

      // Step 1: Pre-seed a stale Y thread + alias mapping `kxvQ_linked_001 -> 12950002 (Y)` BEFORE X is in TalentPool!
      await host.inboxReconcileStore.recordObservedThreads('zhilian', 'default', [
        {
          uid: '12950002',
          candidateRef: 'kxvQ_linked_001',
          resumeNumber: 'kxvQ_linked_001',
          sessionId: 'sess-nested-Y',
          unreadCount: 1,
          lastMsgTimeMs: nowMs - 60_000,
          lastSenderType: 'CANDIDATE',
          hasExplicitAttachmentCard: true
        }
      ])
      expect(await host.inboxReconcileStore.resolveAlias('zhilian', 'default', 'kxvQ_linked_001')).toBe('12950002')

      // Step 2: Later import authoritative Candidate X (`12950001`, linked `kxvQ_linked_001`, archived `attIdX`) into TalentPool!
      const pdfX = path.join(root, 'seed', 'x-authoritative.pdf')
      await writeMinimalPdf(pdfX, 'r6-p13-authoritative-X')
      const resX = await host.talentPoolStore.archiveVerifiedOriginalAttachment({
        platform: 'zhilian',
        accountId: 'default',
        uid: '12950001',
        name: '候选人X',
        localPath: pdfX,
        filename: `${attIdX}-X.pdf`,
        attachmentId: attIdX
      })
      const profPathX = path.join(path.dirname(path.dirname(resX.attachment.archivedPath!)), 'profile.json')
      const profX = JSON.parse(await fs.readFile(profPathX, 'utf8')) as Record<string, unknown>
      profX.aliases = ['kxvQ_linked_001']
      await fs.writeFile(profPathX, JSON.stringify(profX, null, 2), 'utf8')
      const idxPath = host.talentPoolStore.getIndexFilePath()
      const idxDoc = JSON.parse(await fs.readFile(idxPath, 'utf8')) as {
        entries: Record<string, Record<string, unknown>>
      }
      for (const e of Object.values(idxDoc.entries)) {
        if (e.uid === '12950001') {
          e.aliases = ['kxvQ_linked_001']
        }
      }
      await fs.writeFile(idxPath, JSON.stringify(idxDoc, null, 2), 'utf8')

      // Step 3: Run inbox reconcile where Y arrives with nested `user.resumeNumber = kxvQ_linked_001`!
      const inboxRes = (await host.toolRegistry.invokeTool('recruit_channel_inbox', {
        platform: 'zhilian',
        mode: 'reconcile'
      })) as {
        ok: boolean
        data?: {
          reconcileSummary?: { pendingAttachmentCount?: number }
          items?: Array<{ uid?: string; attachmentState?: string; candidateRef?: string | null }>
        }
      }
      expect(inboxRes.ok).toBe(true)

      // Projected Y item MUST stay `pending_download` (NEVER falsely projected as `downloaded_verified`!)
      const projY = (inboxRes.data?.items ?? []).find((it) => it.uid === '12950002')
      expect(projY).toBeDefined()
      expect(projY?.attachmentState).toBe('pending_download')
      expect(projY?.candidateRef).not.toBe('kxvQ_linked_001')
      expect(inboxRes.data?.reconcileSummary?.pendingAttachmentCount ?? 0).toBeGreaterThanOrEqual(1)

      // Persistent Y thread MUST stay `pending_download`, have ZERO of X's attachmentIds, and clear stale ref!
      const thY = await host.inboxReconcileStore.getThread('zhilian', 'default', '12950002')
      expect(thY?.uid).toBe('12950002')
      expect(thY?.attachmentState).toBe('pending_download')
      expect(thY?.downloadedAttachmentIds ?? []).not.toContain(attIdX)
      expect(thY?.candidateRef).not.toBe('kxvQ_linked_001')

      // Stale alias MUST be pruned and X MUST NOT resolve to Y!
      expect(await host.inboxReconcileStore.resolveAlias('zhilian', 'default', 'kxvQ_linked_001')).toBeNull()
      expect((await host.inboxReconcileStore.getThread('zhilian', 'default', '12950001'))?.uid).not.toBe('12950002')
      expect((await host.inboxReconcileStore.getThread('zhilian', 'default', 'kxvQ_linked_001'))?.uid).not.toBe('12950002')
    } finally {
      host.dispose()
    }
  })
})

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
import { evaluatePreExecuteGuard, isExplicitHrRecoveryQuoteAllowed } from '../src/host/guard-policy.js'
import { createRecruitingHostPlugin, type RecruitingHostPlugin } from '../src/host/index.js'
import { ConfigStore } from '../src/host/services/config-store.js'
import {
  BLOCKER_MESSAGE_ID_PREFIX,
  SpecialistBlockerWatcher,
  type DshWakeableAgentLike
} from '../src/host/services/specialist-blocker-watcher.js'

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

    await watcher.start()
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

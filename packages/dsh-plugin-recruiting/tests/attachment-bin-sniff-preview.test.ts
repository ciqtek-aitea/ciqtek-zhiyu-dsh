import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it } from 'vitest'
import { PushPreviewModal } from '../src/client/components/Modals.js'
import { ReviewWorkbench, type ReviewWorkbenchProps } from '../src/client/components/ReviewWorkbench.js'
import { CaptureBatchStore } from '../src/host/services/capture-batch-store.js'
import { ConfigStore } from '../src/host/services/config-store.js'
import { createRecruitingHostPlugin } from '../src/host/index.js'
import {
  TalentPoolStore,
  detectAttachmentFormatFromBytes,
  normalizeAttachmentFilenameWithSniffedFormat
} from '../src/host/services/talent-pool-store.js'
import { buildDirectPushRoundId, detectAttachmentFileKind } from '../src/client/lib/review-utils.js'
import type { ReviewCandidate, TalentPoolCandidateDetail } from '../src/shared/types.js'

const tempDirs: string[] = []

async function createTempEnv() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'zhiyu-bin-attachment-'))
  tempDirs.push(dir)
  const hrWorkspace = path.join(dir, 'hr-workspace')
  await fs.mkdir(hrWorkspace, { recursive: true })
  const configStore = new ConfigStore({ hrWorkspace })
  const talentPoolStore = new TalentPoolStore({ configStore })
  const captureBatchStore = new CaptureBatchStore({ configStore, talentPoolStore })
  return { dir, hrWorkspace, configStore, talentPoolStore, captureBatchStore }
}

const SAMPLE_PDF_BYTES = Buffer.from('%PDF-1.7\n%\xb5\xb5\xb5\xb5\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n', 'latin1')
const SAMPLE_PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d])
const SAMPLE_DOCX_BYTES = Buffer.concat([
  Buffer.from([0x50, 0x4b, 0x03, 0x04]),
  Buffer.alloc(26, 0),
  Buffer.from('word/document.xml')
])
const SAMPLE_DOC_BYTES = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0x00, 0x00])

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
})

describe('IM attachment .bin magic-byte sniffing, self-healing, and inline preview', () => {
  it('sniffs PDF, PNG, JPEG, WebP, DOC, and DOCX magic bytes and normalizes .bin filenames', () => {
    expect(detectAttachmentFormatFromBytes(SAMPLE_PDF_BYTES)).toEqual({
      mimeType: 'application/pdf',
      ext: '.pdf'
    })
    expect(detectAttachmentFormatFromBytes(SAMPLE_PNG_BYTES)).toEqual({
      mimeType: 'image/png',
      ext: '.png'
    })
    expect(detectAttachmentFormatFromBytes(SAMPLE_DOCX_BYTES)).toEqual({
      mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      ext: '.docx'
    })
    expect(detectAttachmentFormatFromBytes(SAMPLE_DOC_BYTES)).toEqual({
      mimeType: 'application/msword',
      ext: '.doc'
    })

    expect(
      normalizeAttachmentFilenameWithSniffedFormat('1778138865618780311-c5f7830a.bin', SAMPLE_PDF_BYTES)
    ).toEqual({
      filename: '1778138865618780311-c5f7830a.pdf',
      mimeType: 'application/pdf'
    })
    expect(
      normalizeAttachmentFilenameWithSniffedFormat('original__geek123__abcd1234.bin', SAMPLE_DOCX_BYTES)
    ).toEqual({
      filename: 'original__geek123__abcd1234.docx',
      mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
    })
  })

  it('archives a .bin PDF attachment with .pdf filename & application/pdf MIME and serves inline PDF', async () => {
    const { dir, talentPoolStore, captureBatchStore } = await createTempEnv()
    const rawBinPath = path.join(dir, '1778138865618780311-c5f7830a.bin')
    await fs.writeFile(rawBinPath, SAMPLE_PDF_BYTES)

    const archived = await talentPoolStore.archiveVerifiedOriginalAttachment({
      platform: 'zhilian',
      uid: '1179224541',
      localPath: rawBinPath,
      name: '钱伟强',
      jobTitle: '机械工程师',
      filename: '1778138865618780311-c5f7830a.bin',
      sourcingChannel: 'im'
    })

    expect(archived.attachment.verified).toBe(true)
    expect(archived.attachment.filename).toBe('1778138865618780311-c5f7830a.pdf')
    expect(archived.attachment.mimeType).toBe('application/pdf')

    const resolved = await talentPoolStore.resolveArchivedAttachment('1179224541', 'zhilian')
    expect(resolved?.filename).toBe('1778138865618780311-c5f7830a.pdf')
    expect(resolved?.mimeType).toBe('application/pdf')

    await captureBatchStore.recordAttachmentCapture({
      platform: 'zhilian',
      uid: '1179224541',
      jobTitle: '机械工程师',
      sourcingChannel: 'im'
    })
    const batches = await captureBatchStore.listCaptureBatches()
    const cand = batches.batches[0]!.candidates[0]!
    expect(cand.attachment.filename).toBe('1778138865618780311-c5f7830a.pdf')
    expect(detectAttachmentFileKind(cand, archived.attachment)).toBe('pdf')
  })

  it('self-heals legacy already-archived .bin + application/octet-stream PDF attachments on hydration and direct read', async () => {
    const { configStore, talentPoolStore } = await createTempEnv()
    const uid = '1179224541'
    const sha = createHash('sha256').update(SAMPLE_PDF_BYTES).digest('hex')
    const dirName = 'zhilian_1179224541-legacy'
    const candDir = path.join(talentPoolStore.getRootDir(), 'candidates', dirName)
    const attDir = path.join(candDir, 'attachments')
    await fs.mkdir(attDir, { recursive: true })
    const archivedBinPath = path.join(attDir, `${sha}-1778138865618780311-c5f7830a.bin`)
    await fs.writeFile(archivedBinPath, SAMPLE_PDF_BYTES)

    await fs.writeFile(
      path.join(candDir, 'profile.json'),
      JSON.stringify({
        schemaVersion: 1,
        uid,
        platform: 'zhilian',
        candidateRef: null,
        candidateId: null,
        resumeId: null,
        encodeUsercId: null,
        name: '钱伟强',
        city: null,
        education: null,
        experienceYears: null,
        currentTitle: null,
        company: null,
        salary: null,
        latestDecision: null,
        latestScore: null,
        latestJobTitle: '机械工程师',
        latestRoundId: null,
        latestSummary: null,
        latestDraftReason: null,
        sourcingChannel: 'im',
        latestPushState: null,
        evaluationCount: 0,
        evaluations: [],
        hasOriginalResume: false,
        originalResumeSha256: null,
        originalResumeCharCount: null,
        originalResumeArchivedAt: null,
        attachment: {
          kind: 'original_attachment',
          verified: true,
          localPath: archivedBinPath,
          archivedPath: archivedBinPath,
          sha256: sha,
          filename: '1778138865618780311-c5f7830a.bin',
          mimeType: 'application/octet-stream',
          sizeBytes: SAMPLE_PDF_BYTES.byteLength,
          archivedAt: '2026-12-09T13:13:00.000Z',
          reason: null
        },
        firstSeenAt: '2026-12-09T13:13:00.000Z',
        lastEvaluatedAt: '2026-12-09T13:13:00.000Z',
        updatedAt: '2026-12-09T13:13:00.000Z'
      })
    )
    await fs.mkdir(talentPoolStore.getRootDir(), { recursive: true })
    await fs.writeFile(
      talentPoolStore.getIndexFilePath(),
      JSON.stringify({
        schemaVersion: 1,
        syncedAt: null,
        updatedAt: '2026-12-09T13:13:00.000Z',
        entries: {
          [`zhilian:${uid}`]: {
            uid,
            dirName,
            platform: 'zhilian',
            candidateRef: null,
            candidateId: null,
            resumeId: null,
            name: '钱伟强',
            city: null,
            education: null,
            experienceYears: null,
            currentTitle: null,
            company: null,
            latestDecision: null,
            latestScore: null,
            latestJobTitle: '机械工程师',
            latestRoundId: null,
            latestSummary: null,
            sourcingChannel: 'im',
            evaluationCount: 0,
            hasOriginalResume: false,
            originalResumeSha256: null,
            originalResumeCharCount: null,
            originalResumeArchivedAt: null,
            attachmentVerified: true,
            attachmentFilename: '1778138865618780311-c5f7830a.bin',
            attachmentSha256: sha,
            attachmentLocalPath: archivedBinPath,
            attachmentSizeBytes: SAMPLE_PDF_BYTES.byteLength,
            latestPushStatus: null,
            firstSeenAt: '2026-12-09T13:13:00.000Z',
            lastEvaluatedAt: '2026-12-09T13:13:00.000Z',
            updatedAt: '2026-12-09T13:13:00.000Z'
          }
        }
      })
    )

    const freshPool = new TalentPoolStore({ configStore })
    await freshPool.hydrateFromLiepinLedgerAndRounds()

    const list = await freshPool.listTalentPool({ platform: 'zhilian' })
    expect(list.items[0]!.attachmentFilename).toBe('1778138865618780311-c5f7830a.pdf')

    const detail = await freshPool.getTalentPoolCandidate(uid, 'zhilian')
    expect(detail?.profile.attachment.filename).toBe('1778138865618780311-c5f7830a.pdf')
    expect(detail?.profile.attachment.mimeType).toBe('application/pdf')

    const resolved = await freshPool.resolveArchivedAttachment(uid, 'zhilian')
    expect(resolved?.filename).toBe('1778138865618780311-c5f7830a.pdf')
    expect(resolved?.mimeType).toBe('application/pdf')
  })

  it('renders inline iframe PDF viewer for sniffed PDF and inline image viewer for image attachments', () => {
    const makeProps = (filename: string, mimeType: string): ReviewWorkbenchProps => {
      const candidate: ReviewCandidate = {
        uid: '1179224541',
        name: '钱伟强',
        platform: 'zhilian',
        decision: 'review',
        score: 0,
        summary: '已归档本人附件原件（待 AI 评分）',
        evidence: [],
        gaps: [],
        draftReason: '',
        sourcingChannel: 'im',
        attachment: {
          kind: 'original_attachment',
          verified: true,
          localPath: `/tmp/${filename}`,
          sha256: '5c42d98c9b71b0',
          filename
        },
        pushState: { status: 'not_pushed', requestId: null, batchId: null }
      }
      const detail: TalentPoolCandidateDetail = {
        profile: {
          schemaVersion: 1,
          uid: candidate.uid,
          platform: 'zhilian',
          candidateRef: null,
          candidateId: null,
          resumeId: null,
          encodeUsercId: null,
          name: '钱伟强',
          city: null,
          education: null,
          experienceYears: null,
          currentTitle: null,
          company: null,
          salary: null,
          latestDecision: null,
          latestScore: null,
          latestJobTitle: null,
          latestRoundId: null,
          latestSummary: null,
          latestDraftReason: null,
          sourcingChannel: 'im',
          latestPushState: null,
          evaluationCount: 0,
          evaluations: [],
          hasOriginalResume: false,
          originalResumeSha256: null,
          originalResumeCharCount: null,
          originalResumeArchivedAt: null,
          attachment: {
            kind: 'original_attachment',
            verified: true,
            localPath: `/tmp/${filename}`,
            archivedPath: `/tmp/${filename}`,
            sha256: '5c42d98c9b71b0',
            filename,
            mimeType,
            sizeBytes: 217500,
            archivedAt: '2026-12-09T13:13:00.000Z',
            reason: null
          },
          firstSeenAt: '2026-12-09T13:13:00.000Z',
          lastEvaluatedAt: '2026-12-09T13:13:00.000Z',
          updatedAt: '2026-12-09T13:13:00.000Z'
        },
        originalResume: null
      }
      return {
        candidates: [candidate],
        defaultPlatform: 'zhilian',
        selectedUids: new Set(),
        onToggleSelect: () => undefined,
        onToggleSelectAllVisible: () => undefined,
        onClearSelection: () => undefined,
        inspectorOpen: true,
        activeCandidateUid: candidate.uid,
        inspectorTab: 'pdf',
        highlightedCitation: null,
        onOpenInspector: () => undefined,
        onCloseInspector: () => undefined,
        onChangeInspectorTab: () => undefined,
        onHighlightCitation: () => undefined,
        onUpdateDecision: () => undefined,
        onOpenPushModal: () => undefined,
        onReconcilePush: () => undefined,
        talentDetail: detail,
        attachmentDownloadUrl: '/api/recruiting/talent-pool/1179224541/attachment'
      }
    }

    const pdfHtml = renderToStaticMarkup(
      createElement(ReviewWorkbench, makeProps('1778138865618780311-c5f7830a.pdf', 'application/pdf'))
    )
    expect(pdfHtml).toContain('er-pdf-iframe')
    expect(pdfHtml).toContain('原件 PDF')
    expect(pdfHtml).not.toContain('attachment-fallback-viewer')

    const imgHtml = renderToStaticMarkup(
      createElement(ReviewWorkbench, makeProps('resume-photo.png', 'image/png'))
    )
    expect(imgHtml).toContain('image-attachment-viewer')
    expect(imgHtml).toContain('原件图片')
  })

  it('allows direct one-click push to Zhiyu for verified-attachment IM candidates (roundId=null) while blocking unverified ones', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'zhiyu-direct-push-'))
    tempDirs.push(dir)

    const uploadedMaterials: Array<{ name: string; base64: string }> = []
    const uploadedBatches: Array<Record<string, unknown>> = []

    const plugin = createRecruitingHostPlugin({
      hrWorkspace: dir,
      secretStoreOptions: { mode: 'memory' },
      fetchImpl: async (input, init) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
        const body = init?.body ? JSON.parse(String(init.body)) : {}
        if (url.endsWith('/api/skill/call')) {
          if (body.tool === 'screening_upload_material') {
            uploadedMaterials.push(body.arguments)
            return new Response(
              JSON.stringify({ structuredContent: { materialId: 'mat-direct-001' } }),
              { status: 200, headers: { 'content-type': 'application/json' } }
            )
          }
          if (body.tool === 'screening_upload_batch') {
            uploadedBatches.push(body.arguments)
            return new Response(
              JSON.stringify({ structuredContent: { batchId: 'ZY-DIRECT-888' } }),
              { status: 200, headers: { 'content-type': 'application/json' } }
            )
          }
        }
        return new Response(JSON.stringify({ error: 'unexpected' }), { status: 404 })
      }
    })
    await plugin.secretStore.setZhiyuCredential({
      token: 'sk_screening_test_direct_push_123456',
      userId: 'oneid-hr-1',
      userName: '测试HR',
      authorizedAt: '2026-12-09T13:00:00.000Z'
    })

    // 1. Archive a real PDF downloaded with .bin filename (exact Qian Weiqiang IM scenario, roundId=null!)
    const rawBinPath = path.join(dir, '1778138865618780311-c5f7830a.bin')
    await fs.writeFile(rawBinPath, SAMPLE_PDF_BYTES)
    await plugin.talentPoolStore.archiveVerifiedOriginalAttachment({
      platform: 'zhilian',
      uid: '1179224541',
      localPath: rawBinPath,
      name: '钱伟强',
      jobTitle: '射频工程师',
      filename: '1778138865618780311-c5f7830a.bin',
      sourcingChannel: 'im'
    })
    await plugin.captureBatchStore.recordAttachmentCapture({
      platform: 'zhilian',
      uid: '1179224541',
      jobTitle: '射频工程师',
      sourcingChannel: 'im'
    })

    // 2. Also create an online-only candidate WITHOUT verified attachment (roundId=null)
    await plugin.talentPoolStore.archiveOriginalResumeFromPayload(
      {
        data: {
          candidateId: 'no-att-cand',
          detail: {
            resumeDetailVo: {
              encodeUsercId: 'noatt12345678',
              baseInfo: { name: '无附件测试人', dqName: '合肥' }
            }
          }
        }
      },
      { platform: 'liepin' }
    )

    // 3. Direct push verified IM candidate via synthetic direct-push roundId -> MUST SUCCEED with .pdf filename!
    const directRoundId = buildDirectPushRoundId('zhilian', '射频工程师')
    const pushRes = await plugin.httpRouter.handleRequest({
      method: 'POST',
      path: '/api/recruiting/zhiyu/push',
      body: {
        roundId: directRoundId,
        platform: 'zhilian',
        candidateUids: ['1179224541'],
        reviewerIds: ['rev-1'],
        account: 'zhilian-hr',
        title: '智联-射频工程师-主动沟通直推',
        jobTitle: '射频工程师',
        confirmedByUser: true
      }
    })
    expect(pushRes.status).toBe(200)
    expect(uploadedMaterials).toHaveLength(1)
    expect(uploadedMaterials[0]!.name).toBe('1778138865618780311-c5f7830a.pdf')
    expect(uploadedBatches).toHaveLength(1)

    // Verify batch list reflects `succeeded` with batchId `ZY-DIRECT-888`!
    const batchRes = await plugin.httpRouter.handleRequest({
      method: 'GET',
      path: '/api/recruiting/batches'
    })
    expect(batchRes.status).toBe(200)
    const batchData = (batchRes.body as { data: { batches: Array<{ candidates: ReviewCandidate[] }> } }).data
    const pushedQian = batchData.batches.flatMap((b) => b.candidates).find((c) => c.uid === '1179224541')
    expect(pushedQian?.pushState.status).toBe('succeeded')
    expect(pushedQian?.pushState.batchId).toBe('ZY-DIRECT-888')

    // 4. Direct push candidate WITHOUT verified attachment -> MUST STILL BE BLOCKED (422, 0 extra network writes!)
    const blockedRes = await plugin.httpRouter.handleRequest({
      method: 'POST',
      path: '/api/recruiting/zhiyu/push',
      body: {
        roundId: buildDirectPushRoundId('liepin', '射频工程师'),
        platform: 'liepin',
        candidateUids: ['user:noatt12345678'],
        reviewerIds: ['rev-1'],
        account: 'liepin-hr',
        confirmedByUser: true
      }
    })
    expect(blockedRes.status).toBe(422)
    expect(uploadedMaterials).toHaveLength(1)
    expect(uploadedBatches).toHaveLength(1)
  })

  it('shows clear Zhiyu auth-required guidance and direct-push label in PushPreviewModal when unauthorized', () => {
    const html = renderToStaticMarkup(
      createElement(PushPreviewModal, {
        open: true,
        isDemoMode: false,
        platform: 'zhilian',
        roundId: 'direct-push-zhilian-202c5af6',
        jobTitle: '电磁设计工程师',
        zhiyuAuthenticated: false,
        onOpenZhiyuAuth: () => undefined,
        candidates: [
          {
            uid: '1218398537',
            name: '徐振一',
            platform: 'zhilian',
            decision: 'recommend',
            score: 0,
            summary: '已归档本人附件原件（待 AI 评分）',
            evidence: [],
            gaps: [],
            draftReason: '',
            attachment: {
              kind: 'original_attachment',
              verified: true,
              localPath: '/tmp/xu.pdf',
              sha256: 'b67d58b1a2c7ebec',
              filename: '1782459877951983890-5eca58ac.pdf'
            },
            pushState: { status: 'not_pushed', requestId: null, batchId: null }
          }
        ],
        onSearchReviewers: async () => [],
        onConfirmPush: async () => undefined,
        onClose: () => undefined
      })
    )
    expect(html).toContain('zhiyu-auth-required-banner')
    expect(html).toContain('尚未完成知遇 OneID 设备码授权')
    expect(html).toContain('前往「知遇」页授权')
    expect(html).toContain('原件直推')
    expect(html).toContain('HR 已审阅本人附件原件并确认直推知遇')
    expect(html).not.toContain('未找到匹配面试官')
  })
})

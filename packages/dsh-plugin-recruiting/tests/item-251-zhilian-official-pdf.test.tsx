import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { PushPreviewModal } from '../src/client/components/Modals.js'
import { ReviewWorkbench } from '../src/client/components/ReviewWorkbench.js'
import {
  canSelectCandidateForPush,
  resolveManualPushFileSourceKind,
  resolvePrimaryPushAction,
  resolveSmartDefaultDocMode
} from '../src/client/lib/review-utils.js'
import { createRecruitingHttpRouter } from '../src/host/http-api.js'
import { AutoZhiyuPushService } from '../src/host/services/auto-zhiyu-push-service.js'
import { CaptureBatchStore } from '../src/host/services/capture-batch-store.js'
import { ChannelSessionCoordinator } from '../src/host/services/channel-coordinator.js'
import { ConfigStore, type ConfigStoreOptions } from '../src/host/services/config-store.js'
import {
  classifyToolOrCliFault,
  EXPECTED_BUSINESS_SKIP_CODES
} from '../src/host/services/incident-reporter.js'
import { JobPromptStore } from '../src/host/services/job-prompt-store.js'
import {
  classifyPlatformSignal,
  type CliExecutionResult,
  type NodeCliRunner
} from '../src/host/services/node-cli-runner.js'
import type { SecretStore } from '../src/host/services/secret-store.js'
import {
  extractAllowlistedZhaopinPdfContactUrls,
  TalentPoolStore
} from '../src/host/services/talent-pool-store.js'
import {
  ZHILIAN_OFFICIAL_EXPORT_REASON_TAG,
  ZhiyuClient
} from '../src/host/services/zhiyu-client.js'
import { ZhiyuPushService } from '../src/host/services/zhiyu-push-service.js'
import { createRecruitingToolRegistry } from '../src/host/tools.js'
import type {
  BrowserSessionSnapshot,
  ReviewCandidate,
  TalentPoolCandidateDetail
} from '../src/shared/types.js'

const VALID_ZHILIAN_SNAPSHOT: BrowserSessionSnapshot = {
  url: 'https://rd6.zhaopin.com/app/index',
  userAgent: 'Mozilla/5.0 Chrome/134.0.0.0 Safari/537.36',
  cookies: [
    { name: 'at', value: 'at-item251-synthetic', domain: '.zhaopin.com', httpOnly: true, secure: true },
    { name: 'rt', value: 'rt-item251-synthetic', domain: '.zhaopin.com', httpOnly: true, secure: true },
    { name: 'x-zp-device-id', value: 'dev-item251', domain: '.zhaopin.com', httpOnly: false, secure: true },
    { name: 'x-zp-device-sn', value: 'sn-item251', domain: '.zhaopin.com', httpOnly: false, secure: true }
  ]
}

const SYNTHETIC_OFFICIAL_PDF = Buffer.from(
  '%PDF-1.4\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n' +
    '2 0 obj\n<< /Type /Annot /Subtype /Link /A << /S /URI /URI (https://rd6.zhaopin.com/app/im/contact-demo) >> >>\nendobj\n' +
    '3 0 obj\n<< /Type /Annot /Subtype /Link /A << /S /URI /URI (https://evil.example.com/phish) >> >>\nendobj\n' +
    '4 0 obj\n<< /Type /Annot /Subtype /Link /A << /S /URI /URI (http://rd6.zhaopin.com/insecure) >> >>\nendobj\n' +
    '%%EOF\n',
  'utf8'
)

const SYNTHETIC_CANDIDATE_ORIGINAL_PDF = Buffer.from(
  '%PDF-1.4\n% synthetic candidate-uploaded original attachment bytes\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n',
  'utf8'
)

const SYNTHETIC_DOCX = Buffer.concat([
  Buffer.from('PK\x03\x04', 'binary'),
  Buffer.from('word/document.xml synthetic-word-online-export-payload-zero-pii', 'utf8')
])

function okCliResult<T>(data: T): CliExecutionResult<T> {
  return {
    ok: true,
    exitCode: 0,
    category: 'ok',
    data,
    errorCode: null,
    errorMessage: null,
    rawStdout: JSON.stringify(data),
    rawStderr: '',
    durationMs: 12
  }
}

function failCliResult(errorCode: string, errorMessage: string): CliExecutionResult<null> {
  return {
    ok: false,
    exitCode: 1,
    category: 'unknown_error',
    data: null,
    errorCode,
    errorMessage,
    rawStdout: '',
    rawStderr: errorMessage,
    durationMs: 12
  }
}

function makeFakeZhiyuFetch() {
  const uploadedMaterials: Array<{ name: string; base64: string }> = []
  const uploadedBatches: Array<Record<string, unknown>> = []
  const fetchImpl = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
    const rawBody = typeof init?.body === 'string' ? JSON.parse(init.body) : {}
    const tool = rawBody?.tool
    const args = rawBody?.arguments ?? {}
    if (tool === 'screening_upload_material') {
      uploadedMaterials.push({ name: String(args.name ?? ''), base64: String(args.base64 ?? '') })
      return new Response(
        JSON.stringify({ structuredContent: { materialId: `mat_${uploadedMaterials.length}` } }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      )
    }
    if (tool === 'screening_upload_batch') {
      uploadedBatches.push(args as Record<string, unknown>)
      return new Response(
        JSON.stringify({ structuredContent: { batchId: `batch_${uploadedBatches.length}` } }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      )
    }
    return new Response(JSON.stringify({ structuredContent: { ok: true } }), {
      status: 200,
      headers: { 'content-type': 'application/json' }
    })
  }) as unknown as typeof globalThis.fetch

  const secretStore = {
    getZhiyuCredential: vi.fn(async () => ({
      origin: 'https://zhiyu.ciqtek.com',
      token: 'tok-item-251-synthetic',
      userId: 'u-hr-demo',
      userName: '测试招聘专员',
      agentId: 'agent-demo',
      role: 'member' as const,
      expiresAt: '2099-01-01T00:00:00.000Z'
    })),
    setZhiyuCredential: vi.fn(async () => undefined)
  } as unknown as SecretStore

  return { fetchImpl, secretStore, uploadedMaterials, uploadedBatches }
}

const tempDirs: string[] = []
const origDailyCapEnv = process.env.DSH_ZHILIAN_AUTO_EXPORT_DAILY_CAP

async function createTmpDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  if (origDailyCapEnv === undefined) {
    delete process.env.DSH_ZHILIAN_AUTO_EXPORT_DAILY_CAP
  } else {
    process.env.DSH_ZHILIAN_AUTO_EXPORT_DAILY_CAP = origDailyCapEnv
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
})

describe('Item #251 — Zhilian Official PDF Export, Workbench Preview & Controlled Manual Push', () => {
  it('V6 + V7: triggers 1-time Zhilian official PDF auto-export ONLY on Workbench entry (greet / IM resume / download), NEVER on recommend/search/non-IM/conversations, with dedup, daily cap, and non-blocking failure', async () => {
    const tmpDir = await createTmpDir('dsh-item251-triggers-')
    const configStore = new ConfigStore({
      pluginDataDir: path.join(tmpDir, 'plugin-data'),
      hrWorkspace: path.join(tmpDir, 'hr-workspace')
    })
    const talentPoolStore = new TalentPoolStore({ configStore })
    const captureBatchStore = new CaptureBatchStore({ configStore, talentPoolStore })
    const coordinator = new ChannelSessionCoordinator({
      sleep: async () => undefined,
      configStore,
      liepinSessionPath: path.join(tmpDir, 'sessions', 'liepin.json'),
      platformSessionPaths: {
        liepin: path.join(tmpDir, 'sessions', 'liepin.json'),
        boss: path.join(tmpDir, 'sessions', 'boss.json'),
        zhilian: path.join(tmpDir, 'sessions', 'zhilian.json'),
        '51job': path.join(tmpDir, 'sessions', '51job.json')
      },
      skip51jobTokenExchange: true,
      hrWorkspace: path.join(tmpDir, 'hr-workspace')
    })
    await coordinator.syncFromBrowserSnapshot('zhilian', VALID_ZHILIAN_SNAPSHOT)

    const exportedPdfPath = path.join(tmpDir, 'zhilian-official-export.pdf')
    const candidateOrigPdfPath = path.join(tmpDir, 'candidate-orig.pdf')
    await fs.writeFile(exportedPdfPath, SYNTHETIC_OFFICIAL_PDF)
    await fs.writeFile(candidateOrigPdfPath, SYNTHETIC_CANDIDATE_ORIGINAL_PDF)

    const exportZhilianSpy = vi.fn(async () =>
      okCliResult({
        file: exportedPdfPath,
        format: 'pdf',
        suggestedFilename: '候选人-智联官方.pdf',
        isCandidateOriginalAttachment: false
      })
    )

    const fakeRunner = {
      channelRecommend: vi.fn(async () => okCliResult({ items: [{ uid: 'zl_mass_1', jobNumber: 'CC000J1' }] })),
      channelSearch: vi.fn(async () => okCliResult({ items: [{ uid: 'zl_mass_2', jobNumber: 'CC000J1' }] })),
      channelConversations: vi.fn(async () => okCliResult({ items: [{ uid: 'zl_conv_1', jobNumber: 'CC000J1' }] })),
      channelResume: vi.fn(async (_platform: string, params: { input?: Record<string, unknown> }) => {
        const resNo = String(params.input?.resumeNumber ?? 'RES_DEFAULT')
        const jobNo = String(params.input?.jobNumber ?? 'CC000J1')
        return okCliResult({
          request: { body: { jobNumber: jobNo, resumeNumber: resNo, resumeLanguage: '1' } },
          response: {
            code: 200,
            data: {
              user: { name: `人选-${resNo}` },
              candidate: { jobNumber: jobNo },
              resume: {
                resumeNumber: resNo,
                language: 1,
                workExperiences: [{ companyName: '示范科技', jobTitle: '研发工程师', description: '研发' }]
              }
            }
          }
        })
      }),
      channelGreet: vi.fn(async () => okCliResult({ greeted: true })),
      channelDownload: vi.fn(async () =>
        okCliResult({
          saved: candidateOrigPdfPath,
          filename: '候选人本人上传简历.pdf'
        })
      ),
      exportZhilianOnlineResume: exportZhilianSpy,
      registerAccountSlot: vi.fn(),
      runWithAccountSlot: vi.fn(async (_slot: unknown, fn: () => Promise<unknown>) => fn())
    } as unknown as NodeCliRunner

    const registry = createRecruitingToolRegistry({
      cliRunner: fakeRunner,
      coordinator,
      configStore,
      talentPoolStore,
      captureBatchStore
    })
    const byName = new Map(registry.tools.map((t) => [t.name, t]))

    // V6: Mass sourcing / search / non-IM resume / conversations -> 0 calls to exportZhilianOnlineResume
    await byName.get('recruit_channel_recommend')!.execute({
      platform: 'zhilian',
      input: { jobNumber: 'CC000J1', pageNo: 0 }
    })
    await byName.get('recruit_channel_search')!.execute({
      platform: 'zhilian',
      input: { jobNumber: 'CC000J1', keyword: '低温', pageNo: 1 }
    })
    await byName.get('recruit_channel_conversations')!.execute({
      platform: 'zhilian',
      input: { pageNo: 1 }
    })
    await byName.get('recruit_channel_resume')!.execute({
      platform: 'zhilian',
      candidateRef: 'RES_REC_1',
      uid: 'zl_rec_1',
      jobId: 'CC000J1',
      input: { jobNumber: 'CC000J1', resumeNumber: 'RES_REC_1', resumeLanguage: '1', context: 'recommend' }
    })
    expect(exportZhilianSpy).toHaveBeenCalledTimes(0)

    // Item #332 P0 Anti-Ban: Cold greet MUST NOT auto-export Zhilian official PDF (0 export calls on greet)
    const greetRes = (await byName.get('recruit_channel_greet')!.execute({
      platform: 'zhilian',
      execute: true,
      requestId: 'req-zl-greet-1',
      input: {
        uid: 'zl_rec_1',
        jobNumber: 'CC000J1',
        resumeNumber: 'RES_REC_1',
        candidate: { userId: 'zl_rec_1', resumeNumber: 'RES_REC_1', resumeLanguage: '1', jobNumber: 'CC000J1' }
      }
    })) as { data?: { onlineResumeExportHydration?: { attempted?: boolean; ok?: boolean } } }
    expect(exportZhilianSpy).toHaveBeenCalledTimes(0)
    expect(greetRes.data?.onlineResumeExportHydration).toBeUndefined()

    const afterGreet = await talentPoolStore.getTalentPoolCandidate('zl_rec_1', 'zhilian')
    expect(afterGreet?.profile.onlineResumeExport).toBeUndefined()
    // Strict physical isolation: profile.attachment MUST remain unverified!
    expect(afterGreet?.profile.attachment.verified).toBe(false)
    expect(afterGreet?.profile.attachment.kind).toBe('none')
    expect(await talentPoolStore.resolveArchivedAttachment('zl_rec_1', 'zhilian')).toBeNull()

    // V7 Hook 2: Active IM Zhilian resume enters Workbench -> exports 1 time into online-export/, then second call dedups (`already_exported`)
    await byName.get('recruit_channel_resume')!.execute({
      platform: 'zhilian',
      candidateRef: 'RES_IM_1',
      uid: 'zl_im_1',
      jobId: 'CC000J2',
      input: { jobNumber: 'CC000J2', resumeNumber: 'RES_IM_1', resumeLanguage: '1', context: 'im' }
    })
    expect(exportZhilianSpy).toHaveBeenCalledTimes(1)

    const afterIm =
      (await talentPoolStore.getTalentPoolCandidate('zl_im_1', 'zhilian')) ??
      (await talentPoolStore.getTalentPoolCandidate('RES_IM_1', 'zhilian'))
    expect(afterIm?.profile.onlineResumeExport?.verified).toBe(true)
    expect(afterIm?.profile.onlineResumeExport?.source).toBe('zhilian_official_save_local')
    expect(afterIm?.profile.onlineResumeExport?.archivedPath).toContain(`${path.sep}online-export${path.sep}`)
    expect(afterIm?.profile.attachment.verified).toBe(false)
    expect(afterIm?.profile.attachment.kind).toBe('none')

    await byName.get('recruit_channel_resume')!.execute({
      platform: 'zhilian',
      candidateRef: 'RES_IM_1',
      uid: 'zl_im_1',
      jobId: 'CC000J2',
      input: { jobNumber: 'CC000J2', resumeNumber: 'RES_IM_1', resumeLanguage: '1', context: 'im' }
    })
    // Deduped — still 1 call total!
    expect(exportZhilianSpy).toHaveBeenCalledTimes(1)

    // V7 Hook 3: Attachment download for Zhilian — export failure degrades gracefully and NEVER blocks original attachment archive
    exportZhilianSpy.mockResolvedValueOnce(
      failCliResult('ZHILIAN_ONLINE_EXPORT_UNAVAILABLE', '单人导出任务返回 PROCESSED_NO_FILE')
    )
    const dlRes = (await byName.get('recruit_channel_download')!.execute({
      platform: 'zhilian',
      execute: true,
      uid: 'zl_dl_1',
      candidateRef: 'RES_DL_1',
      jobId: 'CC000J3',
      input: { jobNumber: 'CC000J3', resumeNumber: 'RES_DL_1', resumeLanguage: '1', attachmentId: '999' }
    })) as {
      data?: {
        workbenchArchived?: { archived?: boolean; verified?: boolean }
        onlineResumeExportHydration?: { attempted?: boolean; ok?: boolean; errorCode?: string }
      }
    }
    expect(exportZhilianSpy).toHaveBeenCalledTimes(2)
    expect(dlRes.data?.workbenchArchived?.archived).toBe(true)
    expect(dlRes.data?.workbenchArchived?.verified).toBe(true)
    expect(dlRes.data?.onlineResumeExportHydration?.ok).toBe(false)
    expect(dlRes.data?.onlineResumeExportHydration?.errorCode).toBe('ZHILIAN_ONLINE_EXPORT_UNAVAILABLE')

    // V7 Daily cap: when DSH_ZHILIAN_AUTO_EXPORT_DAILY_CAP=1 (already 1 succeeded today, persisted on disk), further auto-export skips
    process.env.DSH_ZHILIAN_AUTO_EXPORT_DAILY_CAP = '1'
    await byName.get('recruit_channel_resume')!.execute({
      platform: 'zhilian',
      candidateRef: 'RES_IM_CAP',
      uid: 'zl_im_cap',
      jobId: 'CC000J4',
      input: { jobNumber: 'CC000J4', resumeNumber: 'RES_IM_CAP', resumeLanguage: '1', context: 'im' }
    })
    expect(exportZhilianSpy).toHaveBeenCalledTimes(2)

    // V14: Bot tool recruit_calibration_get NEVER exposes transient onlineExportContactUrls
    const calGet = (await byName.get('recruit_calibration_get')!.execute({
      uid: 'zl_rec_1',
      platform: 'zhilian'
    })) as Record<string, unknown>
    expect(calGet).not.toHaveProperty('onlineExportContactUrls')
  })

  it('V8 + V14: serves Zhilian POST /export-online-resume, GET /online-export (?disposition=inline for PDF only), allowlisted zhaopin PDF contact link extraction, and keeps index.json zero-PII', async () => {
    const tmpDir = await createTmpDir('dsh-item251-http-')
    const configStore = new ConfigStore({
      pluginDataDir: path.join(tmpDir, 'plugin-data'),
      hrWorkspace: path.join(tmpDir, 'hr-workspace')
    })
    const talentPoolStore = new TalentPoolStore({ configStore })
    const captureBatchStore = new CaptureBatchStore({ configStore, talentPoolStore })
    const coordinator = new ChannelSessionCoordinator({
      sleep: async () => undefined,
      configStore,
      liepinSessionPath: path.join(tmpDir, 'sessions', 'liepin.json'),
      platformSessionPaths: {
        liepin: path.join(tmpDir, 'sessions', 'liepin.json'),
        boss: path.join(tmpDir, 'sessions', 'boss.json'),
        zhilian: path.join(tmpDir, 'sessions', 'zhilian.json'),
        '51job': path.join(tmpDir, 'sessions', '51job.json')
      },
      skip51jobTokenExchange: true,
      hrWorkspace: path.join(tmpDir, 'hr-workspace')
    })

    const zlPdfSrc = path.join(tmpDir, 'zl-official.pdf')
    const lpWordSrc = path.join(tmpDir, 'lp-official.docx')
    await fs.writeFile(zlPdfSrc, SYNTHETIC_OFFICIAL_PDF)
    await fs.writeFile(lpWordSrc, SYNTHETIC_DOCX)

    // Unit check pure PDF URI extractor: allowlists https://*.zhaopin.com/.cn only, rejects http & foreign hosts
    const extractedLinks = extractAllowlistedZhaopinPdfContactUrls(SYNTHETIC_OFFICIAL_PDF)
    expect(extractedLinks).toEqual(['https://rd6.zhaopin.com/app/im/contact-demo'])

    await talentPoolStore.archiveOriginalResumeFromPayload(
      {
        request: { body: { jobNumber: 'CC123J456', resumeNumber: 'RES_HTTP_ZL', resumeLanguage: '1' } },
        response: {
          code: 200,
          data: {
            user: { name: '智联测试人选' },
            candidate: { jobNumber: 'CC123J456' },
            resume: {
              resumeNumber: 'RES_HTTP_ZL',
              language: 1,
              workExperiences: [{ companyName: '示范公司', jobTitle: '光学工程师', description: '研发' }]
            }
          }
        }
      },
      { platform: 'zhilian', uid: 'zl_http_1', candidateRef: 'RES_HTTP_ZL', jobId: 'CC123J456' }
    )
    await talentPoolStore.archiveOriginalResumeFromPayload(
      {
        candidateId: 'user:lp-http-word',
        resumeId: 'res-lp-word',
        detail: {
          resumeDetailVo: {
            resId: 'res-lp-word',
            encodeUsercId: 'lp-http-word',
            baseInfo: { name: '猎聘测试人选' },
            workExperiences: [{ compName: '司', title: '岗', duty: '述' }]
          }
        }
      },
      { platform: 'liepin', uid: 'user:lp-http-word', candidateRef: 'lp_http_word', jobId: 'job-9' }
    )
    await talentPoolStore.archiveOriginalResumeFromPayload(
      {
        uid: 'job51-http-1',
        workExperiences: [{ company: '司', position: '岗', description: '述' }]
      },
      { platform: '51job', uid: 'job51-http-1' }
    )

    const fakeRunner = {
      exportZhilianOnlineResume: vi.fn(async () =>
        okCliResult({
          file: zlPdfSrc,
          format: 'pdf',
          suggestedFilename: '智联测试人选-智联官方.pdf'
        })
      ),
      exportLiepinOnlineResume: vi.fn(async () =>
        okCliResult({
          file: lpWordSrc,
          format: 'word',
          suggestedFilename: '猎聘测试人选-在线简历.docx'
        })
      )
    } as unknown as NodeCliRunner

    const router = createRecruitingHttpRouter({
      configStore,
      talentPoolStore,
      captureBatchStore,
      coordinator,
      zhiyuClient: new ZhiyuClient({
        origin: 'https://zhiyu.ciqtek.com',
        secretStore: {} as never,
        configStore
      }),
      cliRunner: fakeRunner
    })

    // 51job rejected with 400 ONLINE_EXPORT_PLATFORM_UNSUPPORTED
    const unsupportedRes = await router.handleRequest({
      method: 'POST',
      path: '/api/recruiting/talent-pool/job51-http-1/export-online-resume',
      body: { format: 'pdf' }
    })
    expect(unsupportedRes.status).toBe(400)

    // Zhilian POST /export-online-resume -> 200, archives into online-export/, returns allowlisted contact URL
    const zlPost = await router.handleRequest({
      method: 'POST',
      path: '/api/recruiting/talent-pool/zl_http_1/export-online-resume',
      body: { format: 'pdf' }
    })
    expect(zlPost.status).toBe(200)
    const zlPostData = (zlPost.body as {
      data?: { onlineResumeExport?: { source?: string; verified?: boolean }; onlineExportContactUrls?: string[] }
    }).data
    expect(zlPostData?.onlineResumeExport?.verified).toBe(true)
    expect(zlPostData?.onlineResumeExport?.source).toBe('zhilian_official_save_local')
    expect(zlPostData?.onlineExportContactUrls).toEqual(['https://rd6.zhaopin.com/app/im/contact-demo'])

    // Default GET /online-export -> attachment (preserves Item #242 contract!)
    const zlDefaultGet = await router.handleRequest({
      method: 'GET',
      path: '/api/recruiting/talent-pool/zl_http_1/online-export'
    })
    expect(zlDefaultGet.status).toBe(200)
    expect(zlDefaultGet.headers['content-disposition']).toMatch(/^attachment;/)

    // ?disposition=inline on PDF -> inline (enables iframe PDF rendering)
    const zlInlineGet = await router.handleRequest({
      method: 'GET',
      path: '/api/recruiting/talent-pool/zl_http_1/online-export',
      query: { disposition: 'inline' }
    })
    expect(zlInlineGet.status).toBe(200)
    expect(zlInlineGet.headers['content-disposition']).toMatch(/^inline;/)

    // ?disposition=inline on Word (.docx) -> STILL forced attachment!
    const lpWordPost = await router.handleRequest({
      method: 'POST',
      path: '/api/recruiting/talent-pool/user%3Alp-http-word/export-online-resume',
      body: { format: 'word' }
    })
    expect(lpWordPost.status).toBe(200)
    const lpWordInlineAttempt = await router.handleRequest({
      method: 'GET',
      path: '/api/recruiting/talent-pool/user%3Alp-http-word/online-export',
      query: { disposition: 'inline' }
    })
    expect(lpWordInlineAttempt.status).toBe(200)
    expect(lpWordInlineAttempt.headers['content-disposition']).toMatch(/^attachment;/)

    // Local authenticated GET /talent-pool/:uid includes onlineExportContactUrls; index.json NEVER persists URLs
    const detailRes = await router.handleRequest({
      method: 'GET',
      path: '/api/recruiting/talent-pool/zl_http_1'
    })
    expect(detailRes.status).toBe(200)
    expect(
      (detailRes.body as { data?: { onlineExportContactUrls?: string[] } }).data?.onlineExportContactUrls
    ).toEqual(['https://rd6.zhaopin.com/app/im/contact-demo'])

    const rawIndex = await fs.readFile(path.join(talentPoolStore.getRootDir(), 'index.json'), 'utf8')
    expect(rawIndex).not.toContain('rd6.zhaopin.com/app/im/contact-demo')
    expect(rawIndex).toContain('zhilian_official_save_local')
  })

  it('V9 + V10 + V11 + V12: enforces Priority 1 original > Priority 2 Zhilian manual official PDF (with audit tags), 3-layer AutoZhiyuPushService hard block, and Liepin strict block', async () => {
    const tmpDir = await createTmpDir('dsh-item251-push-')
    const configStore = new ConfigStore({ hrWorkspace: tmpDir })
    const talentPoolStore = new TalentPoolStore({ configStore })
    const captureBatchStore = new CaptureBatchStore({ configStore, talentPoolStore })
    const jobPromptStore = new JobPromptStore({ configStore })
    const { fetchImpl, secretStore, uploadedMaterials, uploadedBatches } = makeFakeZhiyuFetch()
    const zhiyuClient = new ZhiyuClient({
      origin: 'https://zhiyu.ciqtek.com',
      secretStore,
      configStore,
      fetchImpl
    })
    const zhiyuPushService = new ZhiyuPushService({
      configStore,
      talentPoolStore,
      captureBatchStore,
      zhiyuClient
    })
    const autoZhiyuPushService = new AutoZhiyuPushService({
      jobPromptStore,
      talentPoolStore,
      captureBatchStore,
      zhiyuPushService
    })

    // Setup calibrated auto-push-enabled Zhilian JD
    const enabledAt = '2026-12-01T00:00:00.000Z'
    await jobPromptStore.upsert({
      jobKey: 'zhilian::CC999J1',
      platform: 'zhilian',
      jobId: 'CC999J1',
      jobTitle: '低温测试工程师',
      prompt: '低温系统研发经验',
      calibrationStatus: 'calibrated',
      autoPushConfig: {
        enabled: true,
        enabledAt,
        reviewerIds: ['rev-1'],
        reviewerProfiles: [{ userId: 'rev-1', name: '张工', department: '研发部', title: '主管', employeeNo: 'E001' }]
      }
    })

    const officialPdfPath = path.join(tmpDir, 'zl-official.pdf')
    const candidateOrigPath = path.join(tmpDir, 'zl-candidate-orig.pdf')
    const lpOfficialPdfPath = path.join(tmpDir, 'lp-official.pdf')
    await fs.writeFile(officialPdfPath, SYNTHETIC_OFFICIAL_PDF)
    await fs.writeFile(candidateOrigPath, SYNTHETIC_CANDIDATE_ORIGINAL_PDF)
    await fs.writeFile(lpOfficialPdfPath, SYNTHETIC_OFFICIAL_PDF)

    // Candidate 1 (Zhilian): ONLY verified Zhilian official PDF (NO candidate-uploaded attachment)
    await talentPoolStore.archiveOnlineResumeExport({
      platform: 'zhilian',
      uid: 'zl_official_only',
      localPath: officialPdfPath,
      format: 'pdf',
      source: 'zhilian_official_save_local',
      filename: '智联官方导出版.pdf'
    })
    await talentPoolStore.recordCandidateGreeted({
      platform: 'zhilian',
      uidHints: ['zl_official_only'],
      greetedAt: '2026-12-12T01:00:00.000Z',
      jobId: 'CC999J1',
      jobTitle: '低温测试工程师',
      name: '智联官方人选'
    })

    // V11 Layer 1: AutoZhiyuPushService strictly blocks Zhilian official-export-only candidate (0 network!)
    const autoRes = await autoZhiyuPushService.maybeAutoPushCandidate({
      platform: 'zhilian',
      uid: 'zl_official_only',
      jobKey: 'CC999J1',
      jobTitle: '低温测试工程师',
      trigger: 'candidate_greeted'
    })
    expect(autoRes.attempted).toBe(false)
    expect(autoRes.skippedReason).toBe('MISSING_VERIFIED_ATTACHMENT')
    expect(uploadedMaterials).toHaveLength(0)

    // V11 Layer 2: ZhiyuPushService.executeAutoPush strictly blocks even if called directly
    await expect(
      zhiyuPushService.executeAutoPush({
        platform: 'zhilian',
        candidateUid: 'zl_official_only',
        jobKey: 'CC999J1',
        jobTitle: '低温测试工程师',
        enabledAt,
        reviewerIds: ['rev-1'],
        attachmentSha256: createHash('sha256').update(SYNTHETIC_OFFICIAL_PDF).digest('hex')
      })
    ).rejects.toThrow(/ORIGINAL_ATTACHMENT_REQUIRED|本人附件原件/)
    expect(uploadedMaterials).toHaveLength(0)

    // V11 Layer 3: ZhiyuClient.pushBatch({ pushMode: 'auto', allowZhilianOfficialExport: true }) STILL hard-blocks!
    const officialArchived = await talentPoolStore.resolveArchivedOnlineResumeExport('zl_official_only', 'zhilian')
    await configStore.writeRound({
      schemaVersion: 1,
      platform: 'zhilian',
      roundId: 'auto-guard-round',
      jobContext: { key: 'CC999J1', title: '低温测试工程师' },
      updatedAt: '2026-12-12T02:00:00.000Z',
      candidates: [
        {
          uid: 'zl_official_only',
          name: '智联官方人选',
          platform: 'zhilian',
          decision: 'recommend',
          score: 88,
          summary: '匹配',
          evidence: [],
          gaps: [],
          draftReason: '推荐',
          attachment: { kind: 'none', verified: false, localPath: null, sha256: null, filename: null },
          onlineResumeExport: {
            kind: 'platform_online_export',
            format: 'pdf',
            verified: true,
            localPath: officialArchived!.filePath,
            sha256: officialArchived!.sha256,
            filename: officialArchived!.filename,
            source: 'zhilian_official_save_local'
          },
          pushState: { status: 'not_pushed', requestId: null, batchId: null }
        }
      ]
    })
    await expect(
      zhiyuClient.pushBatch({
        roundId: 'auto-guard-round',
        platform: 'zhilian',
        candidateUids: ['zl_official_only'],
        reviewerIds: ['rev-1'],
        account: 'zhilian-demo',
        confirmedByUser: true,
        pushMode: 'auto',
        allowZhilianOfficialExport: true,
        autoPushAuthorization: { jobKey: 'CC999J1', enabledAt }
      })
    ).rejects.toThrow(/本人附件原件|自动推送/)
    expect(uploadedMaterials).toHaveLength(0)

    // V9: Bot preview & HTTP manual push SUCCEED for Zhilian official PDF with explicit audit provenance
    const botPreview = await zhiyuPushService.previewOrExecuteBotPush({
      platform: 'zhilian',
      candidateUids: ['zl_official_only'],
      reviewerIds: ['rev-1'],
      jobTitle: '低温测试工程师',
      execute: false
    })
    expect(botPreview.ok).toBe(true)
    expect(botPreview.canExecute).toBe(true)
    expect(botPreview.readyCandidates).toHaveLength(1)
    expect(botPreview.readyCandidates[0]?.fileSourceKind).toBe('platform_online_export')
    expect(botPreview.message).toContain('智联官方导出 PDF')

    const manualRes = await zhiyuPushService.executePushForHttp({
      platform: 'zhilian',
      candidateUids: ['zl_official_only'],
      reviewerIds: ['rev-1'],
      jobTitle: '低温测试工程师',
      confirmedByUser: true
    })
    expect(manualRes.transaction.status).toBe('succeeded')
    expect(manualRes.transaction.materialSourceKinds?.zl_official_only).toBe('platform_online_export')
    expect(uploadedMaterials).toHaveLength(1)
    expect(uploadedMaterials[0]?.base64).toBe(SYNTHETIC_OFFICIAL_PDF.toString('base64'))
    const batch1 = (uploadedBatches[0] as { batch?: { reportMarkdown?: string; candidates?: Array<{ reason?: string }> } }).batch
    expect(batch1?.reportMarkdown).toContain('智联官方')
    expect(batch1?.candidates?.[0]?.reason).toContain(ZHILIAN_OFFICIAL_EXPORT_REASON_TAG)
    // Profile attachment stays strictly unverified (NEVER forged into candidate-uploaded attachment!)
    const afterManualPush = await talentPoolStore.getTalentPoolCandidate('zl_official_only', 'zhilian')
    expect(afterManualPush?.profile.attachment.verified).toBe(false)
    expect(afterManualPush?.profile.latestPushState?.fileSourceKind).toBe('platform_online_export')

    // V10: Candidate 2 (Zhilian) has BOTH candidate-uploaded original AND official PDF -> strictly Priority 1 original!
    await talentPoolStore.archiveVerifiedOriginalAttachment({
      platform: 'zhilian',
      uid: 'zl_both_files',
      localPath: candidateOrigPath,
      name: '双文件智联人选',
      jobKey: 'CC999J1',
      jobTitle: '低温测试工程师',
      filename: '本人上传原件.pdf'
    })
    await talentPoolStore.archiveOnlineResumeExport({
      platform: 'zhilian',
      uid: 'zl_both_files',
      localPath: officialPdfPath,
      format: 'pdf',
      source: 'zhilian_official_save_local',
      filename: '智联官方版.pdf'
    })
    const bothRes = await zhiyuPushService.executePushForHttp({
      platform: 'zhilian',
      candidateUids: ['zl_both_files'],
      reviewerIds: ['rev-1'],
      jobTitle: '低温测试工程师',
      confirmedByUser: true
    })
    expect(bothRes.transaction.status).toBe('succeeded')
    expect(bothRes.transaction.materialSourceKinds?.zl_both_files).toBe('original_attachment')
    expect(uploadedMaterials).toHaveLength(2)
    expect(uploadedMaterials[1]?.base64).toBe(SYNTHETIC_CANDIDATE_ORIGINAL_PDF.toString('base64'))
    const batch2 = (uploadedBatches[1] as { batch?: { candidates?: Array<{ reason?: string }> } }).batch
    expect(batch2?.candidates?.[0]?.reason).not.toContain(ZHILIAN_OFFICIAL_EXPORT_REASON_TAG)

    // V12: Liepin official export PDF stays STRICTLY blocked on BOTH manual push & auto push (Item #242 zero regression)
    await talentPoolStore.archiveOnlineResumeExport({
      platform: 'liepin',
      uid: 'user:lp-export-only',
      localPath: lpOfficialPdfPath,
      format: 'pdf',
      source: 'liepin_sphinx_generate_doc',
      filename: '猎聘官方版.pdf'
    })
    await expect(
      zhiyuPushService.executePushForHttp({
        platform: 'liepin',
        candidateUids: ['user:lp-export-only'],
        reviewerIds: ['rev-1'],
        jobTitle: '研发工程师',
        confirmedByUser: true
      })
    ).rejects.toThrow(/ORIGINAL_ATTACHMENT_REQUIRED|本人附件原件/)
    const lpBotPreview = await zhiyuPushService.previewOrExecuteBotPush({
      platform: 'liepin',
      candidateUids: ['user:lp-export-only'],
      reviewerIds: ['rev-1'],
      execute: false
    })
    expect(lpBotPreview.canExecute).toBe(false)
    expect(lpBotPreview.readyCandidates).toHaveLength(0)
    expect(lpBotPreview.missingOriginalCandidates).toHaveLength(1)
  })

  it('V12 + V13: client helpers, ReviewWorkbench inline Zhilian PDF preview, backfill button, and PushPreviewModal non-misrepresentation badges', () => {
    const zlOfficialCandidate: ReviewCandidate = {
      uid: 'zl_ui_1',
      name: '智联示例人选',
      platform: 'zhilian',
      decision: 'recommend',
      aiDecision: 'recommend',
      score: 90,
      summary: '核心匹配',
      evidence: [{ claim: '低温测试', sourceQuote: '熟悉低温测试系统' }],
      gaps: [],
      draftReason: '推荐面试',
      attachment: { kind: 'none', verified: false, localPath: null, sha256: null, filename: null },
      onlineResumeExport: {
        kind: 'platform_online_export',
        format: 'pdf',
        verified: true,
        sha256: 'abcdef1234567890',
        filename: '智联示例人选-智联官方.pdf',
        sizeBytes: 512000,
        source: 'zhilian_official_save_local',
        archivedAt: '2026-12-12T06:00:00.000Z'
      },
      pushState: { status: 'not_pushed', requestId: null, batchId: null },
      roundId: 'round-zl-1',
      jobTitle: '低温测试工程师',
      sourcingChannel: 'im'
    }

    const lpOfficialCandidate: ReviewCandidate = {
      ...zlOfficialCandidate,
      uid: 'user:lp_ui_blocked',
      platform: 'liepin',
      onlineResumeExport: {
        kind: 'platform_online_export',
        format: 'pdf',
        verified: true,
        sha256: '1122334455667788',
        filename: '猎聘官方.pdf',
        source: 'liepin_sphinx_generate_doc'
      }
    }

    // Eligibility helper matrix
    expect(canSelectCandidateForPush(zlOfficialCandidate)).toBe(true)
    expect(resolveManualPushFileSourceKind(zlOfficialCandidate)).toBe('platform_online_export')
    expect(resolvePrimaryPushAction(zlOfficialCandidate)).toBe('push_ready')
    expect(resolveSmartDefaultDocMode(zlOfficialCandidate)).toBe('online_pdf')

    // Liepin official export stays strictly blocked & defaults to 'resume'
    expect(canSelectCandidateForPush(lpOfficialCandidate)).toBe(false)
    expect(resolveManualPushFileSourceKind(lpOfficialCandidate)).toBeNull()
    expect(resolvePrimaryPushAction(lpOfficialCandidate)).toBe('locked_no_attachment')
    expect(resolveSmartDefaultDocMode(lpOfficialCandidate)).toBe('resume')

    const zlDetail: TalentPoolCandidateDetail = {
      profile: {
        schemaVersion: 1,
        uid: 'zl_ui_1',
        platform: 'zhilian',
        candidateRef: 'RES_UI_1',
        candidateId: 'zl_ui_1',
        resumeId: 'RES_UI_1',
        encodeUsercId: null,
        name: '智联示例人选',
        city: '合肥',
        education: '硕士',
        experienceYears: '4年',
        currentTitle: '测试工程师',
        company: '示范科技',
        salary: '25k',
        latestDecision: 'recommend',
        latestScore: 90,
        latestJobTitle: '低温测试工程师',
        latestRoundId: 'round-zl-1',
        latestSummary: '核心匹配',
        latestDraftReason: '推荐面试',
        latestPushState: { status: 'not_pushed', requestId: null, batchId: null },
        evaluationCount: 1,
        evaluations: [],
        hasOriginalResume: true,
        originalResumeSha256: 'sha-res-zl',
        originalResumeCharCount: 400,
        originalResumeArchivedAt: '2026-12-12T06:00:00.000Z',
        onlineResumeExport: {
          kind: 'platform_online_export',
          format: 'pdf',
          verified: true,
          filename: '智联示例人选-智联官方.pdf',
          localPath: '/tmp/zl.pdf',
          archivedPath: '/tmp/online-export/zl.pdf',
          sha256: 'abcdef1234567890',
          sizeBytes: 512000,
          mimeType: 'application/pdf',
          source: 'zhilian_official_save_local',
          archivedAt: '2026-12-12T06:00:00.000Z',
          sourceResumeSha256: 'sha-res-zl'
        },
        attachment: {
          kind: 'none',
          verified: false,
          localPath: null,
          archivedPath: null,
          sha256: null,
          filename: null,
          mimeType: null,
          sizeBytes: null,
          archivedAt: null
        },
        firstSeenAt: '2026-12-12T06:00:00.000Z',
        lastEvaluatedAt: '2026-12-12T06:00:00.000Z',
        updatedAt: '2026-12-12T06:00:00.000Z'
      },
      originalResume: null,
      onlineExportContactUrls: ['https://rd6.zhaopin.com/app/im/contact-demo']
    }

    // 1. Zhilian candidate with verified official PDF renders clean inline PDF iframe WITHOUT warning banner or official download/link/preview toolbar buttons, while keeping enabled push CTA
    const zlPdfHtml = renderToStaticMarkup(
      createElement(ReviewWorkbench, {
        candidates: [zlOfficialCandidate],
        selectedUids: new Set<string>(),
        onToggleSelect: () => undefined,
        onToggleSelectAllVisible: () => undefined,
        onClearSelection: () => undefined,
        inspectorOpen: true,
        inspectorTab: 'resume',
        activeCandidateUid: 'zl_ui_1',
        highlightedCitation: null,
        onOpenInspector: () => undefined,
        onCloseInspector: () => undefined,
        onChangeInspectorTab: () => undefined,
        onHighlightCitation: () => undefined,
        onUpdateCandidate: () => undefined,
        onOpenPushPreview: () => undefined,
        onOpenUnknownReconcile: () => undefined,
        onOpenAttachmentPreview: () => undefined,
        onOpenZhiyuBatch: () => undefined,
        onStartQuickSourcing: () => undefined,
        talentDetail: zlDetail,
        onlineExportDownloadUrl: '/api/recruiting/talent-pool/zl_ui_1/online-export',
        onOpenExternalAttachment: () => undefined,
        onExportOnlineResume: async () => zlDetail.profile.onlineResumeExport ?? null
      })
    )
    expect(zlPdfHtml).toContain('data-testid="doc-mode-online-pdf"')
    expect(zlPdfHtml).toContain('智联官方 PDF')
    expect(zlPdfHtml).toContain('data-testid="online-export-pdf-iframe"')
    expect(zlPdfHtml).toContain('/api/recruiting/talent-pool/zl_ui_1/online-export?disposition=inline')
    expect(zlPdfHtml).not.toContain('data-testid="online-export-non-original-banner"')
    expect(zlPdfHtml).not.toContain('data-testid="download-online-export-pdf-btn"')
    expect(zlPdfHtml).not.toContain('data-testid="copy-zhilian-contact-link-btn"')
    expect(zlPdfHtml).not.toContain('data-testid="open-online-export-external-btn"')
    expect(zlPdfHtml).toContain('data-testid="stage-push-btn"')
    expect(zlPdfHtml).toContain('data-push-source-kind="platform_online_export"')

    // 2. Legacy Zhilian candidate without official PDF renders clean resume tab WITHOUT official export/download entry & keeps locked push
    const legacyZlCandidate: ReviewCandidate = {
      ...zlOfficialCandidate,
      uid: 'zl_legacy_1',
      onlineResumeExport: null
    }
    const legacyHtml = renderToStaticMarkup(
      createElement(ReviewWorkbench, {
        candidates: [legacyZlCandidate],
        selectedUids: new Set<string>(),
        onToggleSelect: () => undefined,
        onToggleSelectAllVisible: () => undefined,
        onClearSelection: () => undefined,
        inspectorOpen: true,
        inspectorTab: 'resume',
        activeCandidateUid: 'zl_legacy_1',
        highlightedCitation: null,
        onOpenInspector: () => undefined,
        onCloseInspector: () => undefined,
        onChangeInspectorTab: () => undefined,
        onHighlightCitation: () => undefined,
        onUpdateCandidate: () => undefined,
        onOpenPushPreview: () => undefined,
        onOpenUnknownReconcile: () => undefined,
        onOpenAttachmentPreview: () => undefined,
        onOpenZhiyuBatch: () => undefined,
        onStartQuickSourcing: () => undefined,
        onExportOnlineResume: async () => null
      })
    )
    expect(legacyHtml).not.toContain('data-testid="trigger-online-export-btn"')
    expect(legacyHtml).not.toContain('data-testid="download-online-export-btn"')
    expect(legacyHtml).not.toContain('导出智联官方 PDF')
    expect(legacyHtml).toContain('data-testid="stage-push-locked-btn"')

    // 3. PushPreviewModal explicitly distinguishes original attachment vs Zhilian official PDF + top disclosure banner
    const origCandidate: ReviewCandidate = {
      ...zlOfficialCandidate,
      uid: 'zl_orig_1',
      name: '本人原件人选',
      attachment: {
        kind: 'original_attachment',
        verified: true,
        localPath: '/tmp/orig.pdf',
        sha256: '9988776655443322',
        filename: '本人简历.pdf'
      },
      onlineResumeExport: null
    }
    const modalHtml = renderToStaticMarkup(
      createElement(PushPreviewModal, {
        open: true,
        platform: 'zhilian',
        roundId: 'round-zl-1',
        jobTitle: '低温测试工程师',
        candidates: [origCandidate, zlOfficialCandidate],
        isDemoMode: false,
        onSearchReviewers: async () => [],
        onClose: () => undefined,
        onConfirm: async () => undefined
      })
    )
    expect(modalHtml).toContain('data-testid="push-modal-official-export-disclosure"')
    expect(modalHtml).toContain('data-testid="push-source-badge-original"')
    expect(modalHtml).toContain('✓ 本人原件 · 99887766')
    expect(modalHtml).toContain('data-testid="push-source-badge-official-export"')
    expect(modalHtml).toContain('智联官方 PDF · abcdef12')
    expect(modalHtml).toContain('非本人上传附件')
  })

  it('V14: cross-repo Zhilian online-export error contract avoids false holds & false P1 incidents while preserving ZHILIAN_PLATFORM_PAUSED', () => {
    for (const [code, exitCode] of [
      ['ZHILIAN_ONLINE_EXPORT_UNAVAILABLE', 3],
      ['ZHILIAN_ONLINE_EXPORT_TIMEOUT', 1],
      ['ZHILIAN_ONLINE_EXPORT_INVALID', 1]
    ] as const) {
      expect(EXPECTED_BUSINESS_SKIP_CODES.has(code)).toBe(true)

      const signal = classifyPlatformSignal('zhilian', `${code}: candidate export failed`, exitCode, {
        ok: false,
        status: exitCode === 3 ? 'blocked' : 'failed',
        error: { code, message: '当前候选人暂不支持导出智联官方 PDF' }
      })
      expect(signal.category).toBe('business_error')
      expect(signal.isRiskBlocked).toBe(false)
      expect(signal.isAuthLost).toBe(false)
      expect(signal.code).toBe(code)

      // Even without details.scope, non-hold export unavailability/timeout/invalid must NEVER fire P1 incidents
      const fault = classifyToolOrCliFault({
        toolName: 'recruit_channel_resume',
        subcommand: 'export-online-resume',
        platform: 'zhilian',
        errorCode: code,
        errorMessage: '当前候选人暂不支持导出智联官方 PDF',
        exitCode
      })
      expect(fault).toBeNull()
    }

    // ZHILIAN_PLATFORM_PAUSED remains a real risk/platform-stop signal (never suppressed as a benign skip)
    expect(EXPECTED_BUSINESS_SKIP_CODES.has('ZHILIAN_PLATFORM_PAUSED')).toBe(false)
    const pausedSignal = classifyPlatformSignal('zhilian', 'ZHILIAN_PLATFORM_PAUSED: 平台急停', 3, {
      ok: false,
      status: 'blocked',
      error: { code: 'ZHILIAN_PLATFORM_PAUSED', message: '检测到智联全局平台急停记录' }
    })
    expect(pausedSignal.category).toBe('risk_blocked')
    expect(pausedSignal.isRiskBlocked).toBe(true)
    expect(pausedSignal.code).toBe('ZHILIAN_PLATFORM_PAUSED')
  })

  it('Item #252 ConfigStore sandbox guard: rejects non-object constructor arguments and non-tmp hrWorkspace inside VITEST', () => {
    expect(() => new ConfigStore('/tmp/wrong' as unknown as ConfigStoreOptions)).toThrow(TypeError)
    expect(() => new ConfigStore(null as unknown as ConfigStoreOptions)).toThrow(TypeError)
    expect(() => new ConfigStore([] as unknown as ConfigStoreOptions)).toThrow(TypeError)
    expect(() => new ConfigStore({ hrWorkspace: '/non-tmp-vitest-guard-workspace' })).toThrow(
      /Refusing to access non-tmp hrWorkspace inside VITEST/
    )
  })
})

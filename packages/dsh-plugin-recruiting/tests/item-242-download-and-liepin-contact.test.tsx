import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ReviewWorkbench } from '../src/client/components/ReviewWorkbench.js'
import { evaluateDingTalkHmToolGuard } from '../src/host/dsh-plugin.js'
import { createRecruitingHttpRouter } from '../src/host/http-api.js'
import { ALL_RECRUITING_TOOL_NAMES } from '../src/host/services/commission-isolation.js'
import { AutoZhiyuPushService } from '../src/host/services/auto-zhiyu-push-service.js'
import { CaptureBatchStore } from '../src/host/services/capture-batch-store.js'
import { ChannelSessionCoordinator } from '../src/host/services/channel-coordinator.js'
import { ConfigStore } from '../src/host/services/config-store.js'
import { JobPromptStore } from '../src/host/services/job-prompt-store.js'
import type { CliExecutionResult, NodeCliRunner } from '../src/host/services/node-cli-runner.js'
import {
  extractStructuredOriginalResume,
  extractUnmaskedEmail,
  extractUnmaskedPhone,
  extractUnmaskedWechat,
  needsUnlockedOnlineResumeRefresh,
  TalentPoolStore
} from '../src/host/services/talent-pool-store.js'
import { ZhiyuClient } from '../src/host/services/zhiyu-client.js'
import { ZhiyuPushService } from '../src/host/services/zhiyu-push-service.js'
import { createRecruitingToolRegistry } from '../src/host/tools.js'
import type {
  ReviewCandidate,
  TalentPoolCandidateDetail
} from '../src/shared/types.js'

const SYNTHETIC_PDF = Buffer.from(
  '%PDF-1.7\n1 0 obj << /Type /Catalog >> endobj\n% synthetic test resume pdf\n%%EOF\n'
)

function okCliResult<T>(data: T): CliExecutionResult<T> {
  return {
    ok: true,
    exitCode: 0,
    category: 'success',
    data,
    errorCode: null,
    errorMessage: null,
    rawStdout: JSON.stringify({ ok: true, data }),
    rawStderr: '',
    signal: {
      exitCode: 0,
      category: 'success',
      kind: 'none',
      isRiskBlocked: false,
      isAuthLost: false,
      code: 'OK',
      chineseReason: 'ok'
    },
    durationMs: 12
  }
}

function failCliResult(code: string, message: string): CliExecutionResult<Record<string, unknown>> {
  return {
    ok: false,
    exitCode: 3,
    category: 'business_error',
    data: null,
    errorCode: code,
    errorMessage: message,
    rawStdout: '',
    rawStderr: message,
    signal: {
      exitCode: 3,
      category: 'business_error',
      kind: 'business_error',
      isRiskBlocked: false,
      isAuthLost: false,
      code,
      chineseReason: message
    },
    durationMs: 8
  }
}

describe('Item #242 — Unlocked Contact Extraction, Post-Download Liepin Hydration, Strategy 2 Online-Export Isolation & UI', () => {
  let tmpDir: string
  let configStore: ConfigStore
  let talentPoolStore: TalentPoolStore

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'item242-test-'))
    configStore = new ConfigStore({
      pluginDataDir: path.join(tmpDir, 'plugin-data'),
      hrWorkspace: path.join(tmpDir, 'hr-workspace')
    })
    talentPoolStore = new TalentPoolStore({ configStore })
  })

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true })
  })

  it('extracts unmasked Liepin mobileType=3 phone & email while strictly rejecting masked strings and locked mobileTypes 0/1/2', () => {
    expect(extractUnmaskedPhone('13800138000')).toBe('13800138000')
    expect(extractUnmaskedPhone('+86 139-1234-5678')).toBe('13912345678')
    expect(extractUnmaskedPhone('138****8000')).toBeNull()
    expect(extractUnmaskedPhone('***********')).toBeNull()
    expect(extractUnmaskedEmail('tester@example.com')).toBe('tester@example.com')
    expect(extractUnmaskedEmail('te***@example.com')).toBeNull()
    expect(extractUnmaskedWechat('wx_demo_01')).toBe('wx_demo_01')
    expect(extractUnmaskedWechat('未填写')).toBeNull()

    // mobileType=3 (unlocked direct phone) -> extracts both phone and verified email
    const unlocked = extractStructuredOriginalResume(
      {
        baseInfo: {
          name: '测试甲',
          mobileType: 3,
          mobile: '13800138000',
          verifyMobile: true,
          email: 'alpha@example.com',
          verifyEmail: true
        }
      },
      null,
      null
    )
    expect(unlocked.baseInfo.phone).toBe('13800138000')
    expect(unlocked.baseInfo.email).toBe('alpha@example.com')
    expect(unlocked.baseInfo.emailVerified).toBe(true)
    expect(unlocked.baseInfo.mobileType).toBe(3)

    // mobileType=0/1/2 MUST NOT expose mobile as unlocked phone
    for (const mt of [0, 1, 2]) {
      const locked = extractStructuredOriginalResume(
        {
          baseInfo: {
            name: '测试乙',
            mobileType: mt,
            mobile: mt === 2 ? '138****8000' : '13800138000',
            email: '*****@example.com'
          }
        },
        null,
        null
      )
      expect(locked.baseInfo.phone).toBeUndefined()
      expect(locked.baseInfo.email).toBeUndefined()
      expect(locked.baseInfo.mobileType).toBe(mt)
    }
  })

  it('backfills Zhilian user.phone/email from legacy original-resume.json with zero network AND keeps index.json strictly zero-PII', async () => {
    const archived = await talentPoolStore.archiveOriginalResumeFromPayload(
      {
        uid: 'zl-cand-01',
        response: {
          data: {
            user: {
              name: '智联候选人',
              phone: '13911112222',
              email: 'zl.demo@example.com',
              unlockedPhone: true,
              age: 29
            },
            resume: {
              workExperiences: [
                {
                  companyName: '示范科技',
                  jobTitle: '高级算法工程师',
                  description: '负责光学仿真'
                }
              ]
            }
          }
        }
      },
      { platform: 'zhilian', uid: 'zl-cand-01', jobTitle: '算法工程师' }
    )
    expect(archived).not.toBeNull()

    // Verify index.json contains ONLY boolean flags and ZERO plaintext phone/email
    const indexPath = path.join(configStore.getHrWorkspace(), '.workbench', 'talent-pool', 'index.json')
    const rawIndexText = await fs.readFile(indexPath, 'utf8')
    expect(rawIndexText).not.toContain('13911112222')
    expect(rawIndexText).not.toContain('zl.demo@example.com')
    const listRes = await talentPoolStore.listTalentPool({ foregroundOnly: false })
    const entry = listRes.items.find((i) => i.uid === 'zl-cand-01')
    expect(entry?.hasUnlockedPhone).toBe(true)
    expect(entry?.hasUnlockedEmail).toBe(true)
    expect(entry?.hasOnlineResumeExport).toBe(false)

    // Simulate legacy archived profile.json & original-resume.json without extracted phone/email
    const candDir = path.join(configStore.getHrWorkspace(), '.workbench', 'talent-pool', 'candidates', entry!.dirName)
    const profPath = path.join(candDir, 'profile.json')
    const orPath = path.join(candDir, 'original-resume.json')
    const prof = JSON.parse(await fs.readFile(profPath, 'utf8'))
    delete prof.unlockedContact
    await fs.writeFile(profPath, JSON.stringify(prof, null, 2))
    const orJson = JSON.parse(await fs.readFile(orPath, 'utf8'))
    delete orJson.structured.baseInfo.phone
    delete orJson.structured.baseInfo.email
    await fs.writeFile(orPath, JSON.stringify(orJson, null, 2))

    // Read-time zero-network backfill restores unlockedContact & structured.baseInfo
    const detail = await talentPoolStore.getTalentPoolCandidate('zl-cand-01', 'zhilian')
    expect(detail?.profile.unlockedContact?.phone).toBe('13911112222')
    expect(detail?.profile.unlockedContact?.email).toBe('zl.demo@example.com')
    expect(detail?.originalResume?.structured.baseInfo.phone).toBe('13911112222')
    expect(detail?.originalResume?.structured.baseInfo.email).toBe('zl.demo@example.com')
  })

  it('enforces STRICT Strategy 2 physical isolation: onlineResumeExport NEVER unlocks resolveArchivedAttachment, ZhiyuPushService, or AutoZhiyuPushService', async () => {
    const exportSrc = path.join(tmpDir, 'liepin-online-export.pdf')
    await fs.writeFile(exportSrc, SYNTHETIC_PDF)

    // Archive candidate online resume + official online export ONLY (NO candidate original attachment!)
    await talentPoolStore.archiveOriginalResumeFromPayload(
      {
        candidateId: 'user:lp-iso-1',
        resumeId: 'res-iso-1',
        detail: {
          resumeDetailVo: {
            resId: 'res-iso-1',
            encodeUsercId: 'lp-iso-1',
            baseInfo: {
              name: '隔离测试人选',
              mobileType: 3,
              mobile: '13700001111',
              email: 'iso@example.com'
            },
            workExperiences: [{ compName: '测试院', title: '工程师', duty: '研发工作' }]
          }
        }
      },
      { platform: 'liepin', uid: 'user:lp-iso-1', candidateRef: 'lp_iso_1', jobId: 'job-1' }
    )

    const expRes = await talentPoolStore.archiveOnlineResumeExport({
      platform: 'liepin',
      uid: 'user:lp-iso-1',
      localPath: exportSrc,
      format: 'pdf',
      filename: '猎聘官方导出.pdf',
      containsContactInfo: false
    })
    expect(expRes.onlineResumeExport.kind).toBe('platform_online_export')
    expect(expRes.onlineResumeExport.verified).toBe(true)
    expect(expRes.onlineResumeExport.archivedPath).toContain(`${path.sep}online-export${path.sep}`)

    // 1. resolveArchivedOnlineResumeExport resolves the export cleanly
    const resolvedExport = await talentPoolStore.resolveArchivedOnlineResumeExport('user:lp-iso-1', 'liepin')
    expect(resolvedExport?.filePath).toBe(expRes.onlineResumeExport.archivedPath)

    // 2. resolveArchivedAttachment MUST return null (physical isolation!)
    const resolvedAtt = await talentPoolStore.resolveArchivedAttachment('user:lp-iso-1', 'liepin')
    expect(resolvedAtt).toBeNull()

    // 3. AutoZhiyuPushService MUST skip pushing candidate with only onlineResumeExport
    const jobPromptStore = new JobPromptStore({ configStore })
    await jobPromptStore.upsert({
      platform: 'liepin',
      jobId: 'job-iso-1',
      jobTitle: '隔离测试岗位',
      prompt: '要求熟悉策略2物理隔离校验。',
      calibrationStatus: 'calibrated',
      autoPushConfig: {
        enabled: true,
        enabledAt: new Date(Date.now() - 60_000).toISOString(),
        reviewerIds: ['rev-1'],
        reviewerProfiles: [{ userId: 'rev-1', name: '评审人' }]
      }
    })
    const zhiyuClient = new ZhiyuClient({ origin: 'https://zhiyu.ciqtek.com', secretStore: {} as never, configStore })
    const zhiyuPushService = new ZhiyuPushService({
      configStore,
      talentPoolStore,
      zhiyuClient
    })
    const autoPush = new AutoZhiyuPushService({
      configStore,
      talentPoolStore,
      jobPromptStore,
      zhiyuPushService
    })
    const autoAttempt = await autoPush.maybeAutoPushCandidate({
      platform: 'liepin',
      uid: 'user:lp-iso-1',
      jobKey: 'job-iso-1',
      jobTitle: '隔离测试岗位',
      trigger: 'attachment_archived',
      isNewAttachment: true
    })
    expect(autoAttempt.attempted).toBe(false)
    expect(autoAttempt.skippedReason).toBe('MISSING_VERIFIED_ATTACHMENT')

    // 4. Direct ZhiyuPushService MUST reject pushing candidate with only onlineResumeExport
    await expect(
      zhiyuPushService.executePushForHttp({
        platform: 'liepin',
        candidateUids: ['user:lp-iso-1'],
        reviewerIds: ['rev-1']
      })
    ).rejects.toThrow()
  })

  it('auto-hydrates Liepin unlocked resume-view (omitting roundId) + official PDF export after recruit_channel_download, degrades gracefully on export failure, and exposes plaintext contact to local HR recruit_calibration_get while keeping @xs 48/48 unchanged', async () => {
    expect(ALL_RECRUITING_TOOL_NAMES).toHaveLength(59)
    expect(ALL_RECRUITING_TOOL_NAMES).toContain('recruit_calibration_get')
    expect(evaluateDingTalkHmToolGuard('recruit_calibration_get', true).allowed).toBe(false)
    expect(evaluateDingTalkHmToolGuard('recruit_calibration_get', false).allowed).toBe(true)

    const attFile = path.join(tmpDir, 'candidate-original.pdf')
    const exportFile = path.join(tmpDir, 'official-online-export.pdf')
    await fs.writeFile(attFile, SYNTHETIC_PDF)
    await fs.writeFile(exportFile, SYNTHETIC_PDF)

    // Pre-seed a stale pre-unlock (mobileType=0) online resume to verify auto-hydration refreshes it!
    await talentPoolStore.archiveOriginalResumeFromPayload(
      {
        candidateId: 'user:lp-dl-1',
        resumeId: 'res-dl-1',
        detail: {
          resumeDetailVo: {
            resId: 'res-dl-1',
            encodeUsercId: 'lp-dl-1',
            baseInfo: { name: '张测试', mobileType: 0 },
            workExperiences: [{ compName: '旧公司', title: '工程师', duty: '旧描述' }]
          }
        }
      },
      { platform: 'liepin', uid: 'user:lp-dl-1', candidateRef: 'lp_dl_1', jobId: 'job-99' }
    )
    const beforeDetail = await talentPoolStore.getTalentPoolCandidate('user:lp-dl-1', 'liepin')
    expect(needsUnlockedOnlineResumeRefresh(beforeDetail)).toBe(true)

    const channelResumeMock = vi.fn(async () =>
      okCliResult({
        candidateId: 'user:lp-dl-1',
        resumeId: 'res-dl-1',
        jobId: 'job-99',
        detail: {
          resumeDetailVo: {
            resId: 'res-dl-1',
            encodeUsercId: 'lp-dl-1',
            baseInfo: {
              name: '张测试',
              mobileType: 3,
              mobile: '13612345678',
              verifyMobile: true,
              email: 'zhang.demo@example.com',
              verifyEmail: true
            },
            workExperiences: [{ compName: '示范光电', title: '高级研发', duty: '核心系统研发' }]
          }
        }
      })
    )
    const exportLiepinOnlineResumeMock = vi.fn(async () =>
      okCliResult({
        file: exportFile,
        format: 'pdf',
        suggestedFilename: '张测试-猎聘在线简历.pdf'
      })
    )
    const channelDownloadMock = vi.fn(async () =>
      okCliResult({
        savedPath: attFile,
        filename: '张测试-本人简历.pdf',
        uid: 'user:lp-dl-1'
      })
    )

    const fakeCliRunner = {
      registerAccountSlot: vi.fn(),
      runWithAccountSlot: vi.fn(async (_slot: unknown, fn: () => Promise<unknown>) => fn()),
      channelDownload: channelDownloadMock,
      channelResume: channelResumeMock,
      exportLiepinOnlineResume: exportLiepinOnlineResumeMock
    } as unknown as NodeCliRunner

    const coordinator = new ChannelSessionCoordinator({
      sleep: async () => undefined,
      configStore,
      liepinSessionPath: path.join(tmpDir, 'liepin-session.json'),
      hrWorkspace: path.join(tmpDir, 'hr-workspace')
    })
    await coordinator.syncFromBrowserSnapshot('liepin', {
      url: 'https://lpt.liepin.com/recommend',
      userAgent: 'Mozilla/5.0 Chrome/134.0.0.0 Safari/537.36',
      cookies: [
        { name: 'UniqueKey', value: 'uk-item242-1', domain: '.liepin.com', httpOnly: true, secure: true },
        { name: 'XSRF-TOKEN', value: 'xsrf-item242-1', domain: 'lpt.liepin.com', httpOnly: false, secure: true }
      ]
    })
    const captureBatchStore = new CaptureBatchStore({ configStore, talentPoolStore })
    const registry = createRecruitingToolRegistry({
      configStore,
      coordinator,
      cliRunner: fakeCliRunner,
      zhiyuClient: new ZhiyuClient({ origin: 'https://zhiyu.ciqtek.com', secretStore: {} as never, configStore }),
      talentPoolStore,
      captureBatchStore
    })

    const dlRes = (await registry.invokeTool('recruit_channel_download', {
      platform: 'liepin',
      uid: 'user:lp-dl-1',
      candidateRef: 'lp_dl_1',
      jobKey: 'job-99',
      jobTitle: '高级研发工程师',
      execute: true
    })) as CliExecutionResult<Record<string, unknown>>

    expect(dlRes.ok).toBe(true)
    expect(channelResumeMock).toHaveBeenCalledTimes(1)
    const resumeCallArgs = (channelResumeMock.mock.calls[0] as unknown as [string, Record<string, unknown>])[1]
    // CRITICAL: Must NOT pass `roundId` so stale pre-unlock SQLite cache is bypassed!
    expect(resumeCallArgs.roundId).toBeUndefined()
    expect(resumeCallArgs.execute).toBe(true)
    expect(resumeCallArgs.candidateRef).toBe('lp_dl_1')
    expect(resumeCallArgs.jobId).toBe('job-99')

    expect(exportLiepinOnlineResumeMock).toHaveBeenCalledTimes(1)
    expect(exportLiepinOnlineResumeMock).toHaveBeenCalledWith(
      expect.objectContaining({
        format: 'pdf',
        candidateRef: 'lp_dl_1',
        resumeId: 'res-dl-1'
      })
    )

    const dlData = dlRes.data as Record<string, unknown>
    expect(dlData.workbenchArchived).toMatchObject({ archived: true, verified: true })
    expect(dlData.onlineResumeHydration).toMatchObject({
      attempted: true,
      ok: true,
      hasUnlockedPhone: true,
      hasUnlockedEmail: true,
      mobileType: 3
    })
    expect(dlData.onlineResumeExportHydration).toMatchObject({
      attempted: true,
      ok: true,
      format: 'pdf'
    })

    // Local HR desktop `recruit_calibration_get` exposes plaintext unlockedContact + onlineResumeExport metadata
    const calRes = (await registry.invokeTool('recruit_calibration_get', {
      uid: 'user:lp-dl-1',
      platform: 'liepin'
    })) as { ok: boolean; items: Array<{ candidate: Record<string, unknown> }> }
    expect(calRes.ok).toBe(true)
    const cand = calRes.items[0]!.candidate
    expect(cand.unlockedContact).toMatchObject({
      phone: '13612345678',
      email: 'zhang.demo@example.com',
      phoneVerified: true,
      emailVerified: true,
      mobileType: 3
    })
    expect(cand.onlineResumeExport).toMatchObject({
      archived: true,
      format: 'pdf',
      filename: '张测试-猎聘在线简历.pdf'
    })

    // Re-running download when already hydrated & exported skips BOTH extra Liepin network calls!
    channelResumeMock.mockClear()
    exportLiepinOnlineResumeMock.mockClear()
    const dlRes2 = (await registry.invokeTool('recruit_channel_download', {
      platform: 'liepin',
      uid: 'user:lp-dl-1',
      candidateRef: 'lp_dl_1',
      jobKey: 'job-99',
      execute: true
    })) as CliExecutionResult<Record<string, unknown>>
    expect(dlRes2.ok).toBe(true)
    expect(channelResumeMock).not.toHaveBeenCalled()
    expect(exportLiepinOnlineResumeMock).not.toHaveBeenCalled()
    expect((dlRes2.data as Record<string, unknown>).onlineResumeHydration).toMatchObject({
      attempted: false,
      skippedReason: 'already_hydrated_with_contact'
    })
    expect((dlRes2.data as Record<string, unknown>).onlineResumeExportHydration).toMatchObject({
      attempted: false,
      skippedReason: 'already_exported_for_current_resume'
    })

    // Graceful degradation: export failure (LIEPIN_ONLINE_EXPORT_UNAVAILABLE) MUST NOT break attachment archive
    exportLiepinOnlineResumeMock.mockResolvedValueOnce(
      failCliResult('LIEPIN_ONLINE_EXPORT_UNAVAILABLE', '当前账号版本不支持导出')
    )
    const attFile2 = path.join(tmpDir, 'cand2.pdf')
    await fs.writeFile(attFile2, SYNTHETIC_PDF)
    channelDownloadMock.mockResolvedValueOnce(
      okCliResult({ savedPath: attFile2, filename: 'cand2.pdf', uid: 'user:lp-dl-2' })
    )
    channelResumeMock.mockResolvedValueOnce(
      failCliResult('LIEPIN_RESUME_QUOTA_EXHAUSTED', '查看额度已耗尽')
    )
    const dlRes3 = (await registry.invokeTool('recruit_channel_download', {
      platform: 'liepin',
      uid: 'user:lp-dl-2',
      candidateRef: 'lp_dl_2',
      jobKey: 'job-99',
      execute: true
    })) as CliExecutionResult<Record<string, unknown>>
    expect(dlRes3.ok).toBe(true)
    expect((dlRes3.data as Record<string, unknown>).workbenchArchived).toMatchObject({
      archived: true,
      verified: true
    })
    expect((dlRes3.data as Record<string, unknown>).onlineResumeHydration).toMatchObject({
      attempted: true,
      ok: false,
      errorCode: 'LIEPIN_RESUME_QUOTA_EXHAUSTED'
    })
    expect((dlRes3.data as Record<string, unknown>).onlineResumeExportHydration).toMatchObject({
      attempted: true,
      ok: false,
      errorCode: 'LIEPIN_ONLINE_EXPORT_UNAVAILABLE'
    })
  })

  it('serves POST /export-online-resume and GET /online-export HTTP routes with non-Liepin guard and attachment Content-Disposition', async () => {
    const exportSrc = path.join(tmpDir, 'http-export.pdf')
    await fs.writeFile(exportSrc, SYNTHETIC_PDF)

    await talentPoolStore.archiveOriginalResumeFromPayload(
      {
        candidateId: 'user:lp-http-1',
        resumeId: 'res-http-1',
        detail: {
          resumeDetailVo: {
            resId: 'res-http-1',
            encodeUsercId: 'lp-http-1',
            baseInfo: { name: 'HTTP测试人选', mobileType: 3, mobile: '13500001234' },
            workExperiences: [{ compName: '测试司', title: '研发', duty: '研发' }]
          }
        }
      },
      { platform: 'liepin', uid: 'user:lp-http-1', candidateRef: 'lp_http_1', jobId: 'job-7' }
    )
    await talentPoolStore.archiveOriginalResumeFromPayload(
      {
        uid: 'boss-http-1',
        geekBaseInfo: { name: 'BOSS测试人选' },
        workExperiences: [{ companyName: '司', positionName: '岗', workDescription: '述' }]
      },
      { platform: 'boss', uid: 'boss-http-1' }
    )

    const fakeRunner = {
      exportLiepinOnlineResume: vi.fn(async () =>
        okCliResult({
          file: exportSrc,
          format: 'pdf',
          suggestedFilename: 'HTTP测试人选-在线简历.pdf'
        })
      )
    } as unknown as NodeCliRunner

    const router = createRecruitingHttpRouter({
      configStore,
      talentPoolStore,
      coordinator: new ChannelSessionCoordinator({
      sleep: async () => undefined,
        configStore,
        liepinSessionPath: path.join(tmpDir, 'liepin-http-session.json'),
        hrWorkspace: path.join(tmpDir, 'hr-workspace')
      }),
      zhiyuClient: new ZhiyuClient({ origin: 'https://zhiyu.ciqtek.com', secretStore: {} as never, configStore }),
      cliRunner: fakeRunner
    })

    // Non-Liepin candidate -> 400 ONLINE_EXPORT_PLATFORM_UNSUPPORTED
    const bossRes = await router.handleRequest({
      method: 'POST',
      path: '/api/recruiting/talent-pool/boss-http-1/export-online-resume',
      body: { format: 'pdf' }
    })
    expect(bossRes.status).toBe(400)

    // Before export -> GET /online-export returns 404
    const notFoundRes = await router.handleRequest({
      method: 'GET',
      path: '/api/recruiting/talent-pool/user%3Alp-http-1/online-export'
    })
    expect(notFoundRes.status).toBe(404)

    // Trigger POST /export-online-resume -> 200 and archives cleanly
    const postRes = await router.handleRequest({
      method: 'POST',
      path: '/api/recruiting/talent-pool/user%3Alp-http-1/export-online-resume',
      body: { format: 'pdf' }
    })
    expect(postRes.status).toBe(200)
    expect((postRes.body as { data?: { onlineResumeExport?: { verified?: boolean } } }).data?.onlineResumeExport?.verified).toBe(true)

    // After export -> GET /online-export streams with attachment Content-Disposition & SHA header
    const getRes = await router.handleRequest({
      method: 'GET',
      path: '/api/recruiting/talent-pool/user%3Alp-http-1/online-export'
    })
    expect(getRes.status).toBe(200)
    expect(getRes.headers['content-disposition']).toMatch(/^attachment;/)
    expect(getRes.headers['x-attachment-sha256']).toBeTruthy()
    expect(getRes.streamAttachment?.filePath).toContain(`${path.sep}online-export${path.sep}`)
  })

  it('renders 1-click copy contact pills across both PDF & Online Resume views and places online-export download button strictly on Online Resume tab', () => {
    const candidate: ReviewCandidate = {
      uid: 'user:lp-ui-1',
      name: '林测试',
      platform: 'liepin',
      decision: 'recommend',
      aiDecision: 'recommend',
      score: 92,
      summary: '核心匹配',
      evidence: [{ claim: '系统研发', sourceQuote: '核心系统研发' }],
      gaps: [],
      draftReason: '推荐',
      attachment: {
        kind: 'original_attachment',
        verified: true,
        localPath: '/tmp/original.pdf',
        sha256: 'sha-orig-1',
        filename: '林测试-本人附件.pdf'
      },
      pushState: { status: 'not_pushed', requestId: null, batchId: null },
      roundId: 'round-1',
      jobTitle: '高级研发工程师',
      sourcingChannel: 'im'
    }

    const detail: TalentPoolCandidateDetail = {
      profile: {
        schemaVersion: 1,
        uid: 'user:lp-ui-1',
        platform: 'liepin',
        candidateRef: 'lp_ui_1',
        candidateId: 'user:lp-ui-1',
        resumeId: 'res-ui-1',
        encodeUsercId: 'lp-ui-1',
        name: '林测试',
        city: '合肥',
        education: '本科',
        experienceYears: '5年',
        currentTitle: '高级工程师',
        company: '示范科技',
        salary: '30k',
        latestDecision: 'recommend',
        latestScore: 92,
        latestJobTitle: '高级研发工程师',
        latestRoundId: 'round-1',
        latestSummary: '核心匹配',
        latestDraftReason: '推荐',
        latestPushState: { status: 'not_pushed', requestId: null, batchId: null },
        evaluationCount: 1,
        evaluations: [],
        hasOriginalResume: true,
        originalResumeSha256: 'sha-res-1',
        originalResumeCharCount: 500,
        originalResumeArchivedAt: '2026-12-11T10:00:00.000Z',
        unlockedContact: {
          phone: '13899998888',
          email: 'lin.demo@example.com',
          phoneVerified: true,
          emailVerified: true,
          mobileType: 3,
          source: 'platform_online_resume',
          capturedAt: '2026-12-11T10:00:00.000Z'
        },
        onlineResumeExport: {
          kind: 'platform_online_export',
          format: 'pdf',
          verified: true,
          filename: '林测试-猎聘在线简历.pdf',
          localPath: '/tmp/online.pdf',
          archivedPath: '/tmp/online-export/online.pdf',
          sha256: 'sha-exp-1',
          sizeBytes: 12000,
          mimeType: 'application/pdf',
          source: 'liepin_sphinx_generate_doc',
          archivedAt: '2026-12-11T10:01:00.000Z',
          sourceResumeSha256: 'sha-res-1',
          containsContactInfo: false
        },
        attachment: {
          kind: 'original_attachment',
          verified: true,
          localPath: '/tmp/original.pdf',
          archivedPath: '/tmp/attachments/original.pdf',
          sha256: 'sha-orig-1',
          filename: '林测试-本人附件.pdf',
          mimeType: 'application/pdf',
          sizeBytes: 24000,
          archivedAt: '2026-12-11T10:00:00.000Z'
        },
        firstSeenAt: '2026-12-11T10:00:00.000Z',
        lastEvaluatedAt: '2026-12-11T10:00:00.000Z',
        updatedAt: '2026-12-11T10:01:00.000Z'
      },
      originalResume: {
        schemaVersion: 1,
        uid: 'user:lp-ui-1',
        platform: 'liepin',
        candidateRef: 'lp_ui_1',
        candidateId: 'user:lp-ui-1',
        resumeId: 'res-ui-1',
        jobId: 'job-1',
        requestId: 'req-1',
        archivedAt: '2026-12-11T10:00:00.000Z',
        source: 'online',
        responseSha256: 'sha-res-1',
        charCount: 500,
        fullText: '核心系统研发',
        sections: [],
        structured: {
          baseInfo: {
            name: '林测试',
            sex: '男',
            age: '30',
            city: '合肥',
            company: '示范科技',
            title: '高级工程师',
            industry: '仪器仪表',
            salary: '30k',
            workYears: '5年',
            workStatus: '在职',
            refreshDate: '2026-12-11',
            phone: '13899998888',
            email: 'lin.demo@example.com',
            emailVerified: true,
            mobileType: 3
          },
          jobWants: [],
          eduExperiences: [],
          workExperiences: [],
          projectExperiences: [],
          languages: [],
          tags: [],
          selfDescr: null,
          additionalInfo: null,
          credentialNames: [],
          researchExperiences: [],
          paperAchievements: [],
          brights: [],
          risks: [],
          intentionSummary: null
        },
        resumeDetailVo: null,
        intentionVo: null,
        resumeBrightRiskVo: null,
        completeness: null
      }
    }

    const commonProps = {
      candidates: [candidate],
      selectedUids: new Set<string>(),
      onToggleSelect: () => undefined,
      onToggleSelectAllVisible: () => undefined,
      onClearSelection: () => undefined,
      inspectorOpen: true,
      activeCandidateUid: 'user:lp-ui-1',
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
      talentDetail: detail,
      attachmentDownloadUrl: '/api/recruiting/talent-pool/user%3Alp-ui-1/attachment',
      onlineExportDownloadUrl: '/api/recruiting/talent-pool/user%3Alp-ui-1/online-export',
      onExportOnlineResume: async () => detail.profile.onlineResumeExport ?? null
    }

    // 1. Default PDF tab: contact pills visible, "下载原件" visible, online-export button NOT shown on PDF tab
    const pdfHtml = renderToStaticMarkup(
      createElement(ReviewWorkbench, {
        ...commonProps,
        inspectorTab: 'pdf'
      })
    )
    expect(pdfHtml).toContain('data-testid="contact-copy-phone-btn"')
    expect(pdfHtml).toContain('13899998888')
    expect(pdfHtml).toContain('data-testid="contact-copy-email-btn"')
    expect(pdfHtml).toContain('lin.demo@example.com')
    expect(pdfHtml).toContain('下载原件')
    expect(pdfHtml).not.toContain('data-testid="download-online-export-btn"')

    // 2. Online Resume tab (candidate with no attachment so initial mode resolves to 'resume'):
    // contact pills + paper header contact + "下载在线简历 (PDF)" visible, push button stays LOCKED (Strategy 2!)
    const onlineOnlyCandidate: ReviewCandidate = {
      ...candidate,
      attachment: {
        kind: 'none',
        verified: false,
        localPath: null,
        sha256: null,
        filename: null
      }
    }
    const onlineOnlyDetail: TalentPoolCandidateDetail = {
      ...detail,
      profile: {
        ...detail.profile,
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
        }
      }
    }
    const resumeHtml = renderToStaticMarkup(
      createElement(ReviewWorkbench, {
        ...commonProps,
        candidates: [onlineOnlyCandidate],
        talentDetail: onlineOnlyDetail,
        inspectorTab: 'resume'
      })
    )
    expect(resumeHtml).toContain('data-testid="contact-copy-phone-btn"')
    expect(resumeHtml).toContain('data-testid="paper-unlocked-contact-row"')
    expect(resumeHtml).toContain('data-testid="download-online-export-btn"')
    expect(resumeHtml).toContain('下载在线简历 (PDF)')
    expect(resumeHtml).toContain('data-testid="stage-push-locked-btn"')
  })
})

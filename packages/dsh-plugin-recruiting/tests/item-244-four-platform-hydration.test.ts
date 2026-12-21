import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { evaluateDingTalkHmToolGuard } from '../src/host/dsh-plugin.js'
import { AutoZhiyuPushService } from '../src/host/services/auto-zhiyu-push-service.js'
import { CaptureBatchStore } from '../src/host/services/capture-batch-store.js'
import { ChannelSessionCoordinator } from '../src/host/services/channel-coordinator.js'
import { ALL_RECRUITING_TOOL_NAMES } from '../src/host/services/commission-isolation.js'
import { ConfigStore } from '../src/host/services/config-store.js'
import { JobPromptStore } from '../src/host/services/job-prompt-store.js'
import {
  NodeCliRunner,
  type CliExecutionResult,
  type CommandExecutor
} from '../src/host/services/node-cli-runner.js'
import {
  extractUnlockedContactFieldsFromResumeDetail,
  needsUnlockedOnlineResumeRefresh,
  TalentPoolStore
} from '../src/host/services/talent-pool-store.js'
import { ZhiyuClient } from '../src/host/services/zhiyu-client.js'
import { ZhiyuPushService } from '../src/host/services/zhiyu-push-service.js'
import { createRecruitingToolRegistry } from '../src/host/tools.js'
import type { BrowserSessionSnapshot, PlatformId } from '../src/shared/types.js'

const VALID_BOSS_SNAPSHOT: BrowserSessionSnapshot = {
  url: 'https://www.zhipin.com/web/boss/recommend',
  userAgent: 'Mozilla/5.0 Chrome/134.0.0.0 Safari/537.36',
  cookies: [
    { name: 'wt2', value: 'wt2-item244-test', domain: '.zhipin.com', httpOnly: true, secure: true },
    { name: 'bst', value: 'bst-item244-test', domain: '.zhipin.com', httpOnly: true, secure: true },
    { name: '__zp_stoken__', value: 'stoken-item244-test', domain: '.zhipin.com', httpOnly: false, secure: true }
  ]
}

const VALID_ZHILIAN_SNAPSHOT: BrowserSessionSnapshot = {
  url: 'https://rd6.zhaopin.com/app/index',
  userAgent: 'Mozilla/5.0 Chrome/134.0.0.0 Safari/537.36',
  cookies: [
    { name: 'at', value: 'at-item244-test', domain: '.zhaopin.com', httpOnly: true, secure: true },
    { name: 'rt', value: 'rt-item244-test', domain: '.zhaopin.com', httpOnly: true, secure: true },
    { name: 'x-zp-device-id', value: 'dev-item244', domain: '.zhaopin.com', httpOnly: false, secure: true },
    { name: 'x-zp-device-sn', value: 'sn-item244', domain: '.zhaopin.com', httpOnly: false, secure: true }
  ]
}

const VALID_51JOB_SNAPSHOT: BrowserSessionSnapshot = {
  url: 'https://ehire.51job.com/MainLogin.aspx',
  userAgent: 'Mozilla/5.0 Chrome/134.0.0.0 Safari/537.36',
  cookies: [
    { name: 'FormalT', value: 'formalt-item244-token', domain: '.51job.com', httpOnly: true, secure: true },
    { name: 'kagi', value: 'kagi-item244-token', domain: '.51job.com', httpOnly: true, secure: true }
  ]
}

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
    durationMs: 10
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

describe('Item #244 — Four-Platform Post-Download Hydration & Unlocked Contact Extraction', () => {
  let tmpDir: string
  let configStore: ConfigStore
  let talentPoolStore: TalentPoolStore
  let captureBatchStore: CaptureBatchStore
  let coordinator: ChannelSessionCoordinator

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'item244-test-'))
    configStore = new ConfigStore({
      pluginDataDir: path.join(tmpDir, 'plugin-data'),
      hrWorkspace: path.join(tmpDir, 'hr-workspace')
    })
    talentPoolStore = new TalentPoolStore({ configStore })
    captureBatchStore = new CaptureBatchStore({ configStore, talentPoolStore })
    coordinator = new ChannelSessionCoordinator({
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
    await coordinator.syncFromBrowserSnapshot('boss', VALID_BOSS_SNAPSHOT)
    await coordinator.syncFromBrowserSnapshot('zhilian', VALID_ZHILIAN_SNAPSHOT)
    await coordinator.syncFromBrowserSnapshot('51job', VALID_51JOB_SNAPSHOT)
  })

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true })
  })

  it('evaluates needsUnlockedOnlineResumeRefresh accurately across all 4 platforms', async () => {
    // Missing detail / missing originalResume -> always true
    expect(needsUnlockedOnlineResumeRefresh(null)).toBe(true)

    const platforms: PlatformId[] = ['liepin', 'boss', 'zhilian', '51job']
    for (const platform of platforms) {
      // Attachment archived without online resume -> true
      const attFile = path.join(tmpDir, `${platform}-att.pdf`)
      await fs.writeFile(attFile, SYNTHETIC_PDF)
      await talentPoolStore.archiveVerifiedOriginalAttachment({
        platform,
        uid: `${platform}-no-online`,
        localPath: attFile,
        name: '合成候选人',
        filename: `${platform}-att.pdf`
      })
      const noOnlineDetail = await talentPoolStore.getTalentPoolCandidate(
        `${platform}-no-online`,
        platform
      )
      expect(needsUnlockedOnlineResumeRefresh(noOnlineDetail)).toBe(true)
    }

    // BOSS: pre-unlock (masked / no contact) -> true; with wechat or phone -> false
    await talentPoolStore.archiveOriginalResumeFromPayload(
      {
        uid: 'boss-pre-1',
        resume: {
          geekBaseInfo: { name: '合成甲', phone: '138****0001' },
          geekWorkExpList: [{ company: '示范司', positionName: '工程师', workDescription: '研发' }]
        }
      },
      { platform: 'boss', uid: 'boss-pre-1' }
    )
    expect(
      needsUnlockedOnlineResumeRefresh(
        await talentPoolStore.getTalentPoolCandidate('boss-pre-1', 'boss')
      )
    ).toBe(true)

    await talentPoolStore.archiveOriginalResumeFromPayload(
      {
        uid: 'boss-wx-1',
        resume: {
          geekBaseInfo: { name: '合成乙', weixin: 'wx_boss_demo_01' },
          geekWorkExpList: [{ company: '示范司', positionName: '工程师', workDescription: '研发' }]
        }
      },
      { platform: 'boss', uid: 'boss-wx-1' }
    )
    expect(
      needsUnlockedOnlineResumeRefresh(
        await talentPoolStore.getTalentPoolCandidate('boss-wx-1', 'boss')
      )
    ).toBe(false)

    // Zhilian: pre-unlock (masked sensitivePhone) -> true; with unlockedPhone string -> false
    await talentPoolStore.archiveOriginalResumeFromPayload(
      {
        uid: 'zl-pre-1',
        response: {
          data: {
            user: { name: '合成丙', sensitivePhone: '139****1234' },
            resume: { workExperiences: [{ orgName: '示范院', jobTitle: '研发', description: '开发' }] }
          }
        }
      },
      { platform: 'zhilian', uid: 'zl-pre-1' }
    )
    expect(
      needsUnlockedOnlineResumeRefresh(
        await talentPoolStore.getTalentPoolCandidate('zl-pre-1', 'zhilian')
      )
    ).toBe(true)

    await talentPoolStore.archiveOriginalResumeFromPayload(
      {
        uid: 'zl-ok-1',
        response: {
          data: {
            user: { name: '合成丁', unlockedPhone: '13900001111' },
            resume: { workExperiences: [{ orgName: '示范院', jobTitle: '研发', description: '开发' }] }
          }
        }
      },
      { platform: 'zhilian', uid: 'zl-ok-1' }
    )
    expect(
      needsUnlockedOnlineResumeRefresh(
        await talentPoolStore.getTalentPoolCandidate('zl-ok-1', 'zhilian')
      )
    ).toBe(false)

    // 51job: pre-unlock -> true; with lowercase baseinfo.email -> false
    await talentPoolStore.archiveOriginalResumeFromPayload(
      {
        candidateId: 'qc-pre-1',
        detail: {
          baseinfo: { userName: '合成戊', mobilephone: '137****9999', email: 'a***@example.com' },
          workExperiences: [{ companyName: '示范厂', jobTitle: '测试', description: '测试' }]
        }
      },
      { platform: '51job', uid: 'qc-pre-1' }
    )
    expect(
      needsUnlockedOnlineResumeRefresh(
        await talentPoolStore.getTalentPoolCandidate('qc-pre-1', '51job')
      )
    ).toBe(true)

    await talentPoolStore.archiveOriginalResumeFromPayload(
      {
        candidateId: 'qc-ok-1',
        detail: {
          baseinfo: { userName: '合成己', email: 'qc.demo@example.com' },
          workExperiences: [{ companyName: '示范厂', jobTitle: '测试', description: '测试' }]
        }
      },
      { platform: '51job', uid: 'qc-ok-1' }
    )
    expect(
      needsUnlockedOnlineResumeRefresh(
        await talentPoolStore.getTalentPoolCandidate('qc-ok-1', '51job')
      )
    ).toBe(false)

    // Liepin: mobileType=0 -> true; mobileType=3 -> false
    await talentPoolStore.archiveOriginalResumeFromPayload(
      {
        candidateId: 'user:lp-check-1',
        detail: {
          resumeDetailVo: {
            encodeUsercId: 'lp-check-1',
            baseInfo: { name: '合成庚', mobileType: 0 },
            workExperiences: [{ compName: '示范', title: '研发', duty: '研发' }]
          }
        }
      },
      { platform: 'liepin', uid: 'user:lp-check-1' }
    )
    expect(
      needsUnlockedOnlineResumeRefresh(
        await talentPoolStore.getTalentPoolCandidate('user:lp-check-1', 'liepin')
      )
    ).toBe(true)

    await talentPoolStore.archiveOriginalResumeFromPayload(
      {
        candidateId: 'user:lp-check-2',
        detail: {
          resumeDetailVo: {
            encodeUsercId: 'lp-check-2',
            baseInfo: { name: '合成辛', mobileType: 3, mobile: '13800002222' },
            workExperiences: [{ compName: '示范', title: '研发', duty: '研发' }]
          }
        }
      },
      { platform: 'liepin', uid: 'user:lp-check-2' }
    )
    expect(
      needsUnlockedOnlineResumeRefresh(
        await talentPoolStore.getTalentPoolCandidate('user:lp-check-2', 'liepin')
      )
    ).toBe(false)
  })

  it('extracts unmasked contact aliases across BOSS, Zhilian, 51job, and Liepin while strictly rejecting * masks', () => {
    // BOSS: geekBaseInfo.weixin + geekDetail.phone + contactInfo.email + geekSocialContactList
    const bossExtracted = extractUnlockedContactFieldsFromResumeDetail('boss', {
      resume: {
        baseInfo: { phone: '138****1111' },
        geekBaseInfo: { weixin: 'wx_boss_real' },
        geekDetail: { phone: '+86 138-1111-2222' },
        contactInfo: { email: 'boss.demo@example.com' }
      }
    })
    expect(bossExtracted).toMatchObject({
      phone: '13811112222',
      email: 'boss.demo@example.com',
      wechat: 'wx_boss_real'
    })

    // BOSS: geekSocialContactList fallback + rejects masked entries
    const bossSocial = extractUnlockedContactFieldsFromResumeDetail('boss', {
      resume: {
        geekBaseInfo: { phone: '138****9999', weixin: 'wx***' },
        geekSocialContactList: [
          { typeName: '微信', value: 'wx_social_demo' },
          { typeName: '邮箱', value: 'social.demo@example.com' }
        ]
      }
    })
    expect(bossSocial).toMatchObject({
      email: 'social.demo@example.com',
      wechat: 'wx_social_demo'
    })
    expect(bossSocial?.phone).toBeUndefined()

    // Zhilian: user.unlockedPhone as plaintext phone string sets both phone and phoneVerified=true
    const zlStringPhone = extractUnlockedContactFieldsFromResumeDetail('zhilian', {
      response: {
        data: {
          user: {
            unlockedPhone: '13922223333',
            sensitivePhone: '139****3333',
            email: 'zl.string@example.com'
          }
        }
      }
    })
    expect(zlStringPhone).toMatchObject({
      phone: '13922223333',
      email: 'zl.string@example.com',
      phoneVerified: true
    })

    // 51job: innerData.detail.baseinfo (lowercase) + contact object
    const qcExtracted = extractUnlockedContactFieldsFromResumeDetail('51job', {
      candidateId: 'qc-1',
      detail: {
        baseinfo: {
          mobilephone: '13733334444',
          email: 'qc.lower@example.com',
          contact: { wechat: 'wx_51job_demo' }
        }
      }
    })
    expect(qcExtracted).toMatchObject({
      phone: '13733334444',
      email: 'qc.lower@example.com',
      wechat: 'wx_51job_demo'
    })

    // Strict rejection of all masked strings
    const allMasked = extractUnlockedContactFieldsFromResumeDetail('51job', {
      detail: {
        baseinfo: {
          mobilephone: '137****4444',
          email: 'qc***@example.com',
          wechat: 'wx_***'
        }
      }
    })
    expect(allMasked).toBeNull()
  })

  it('auto-hydrates BOSS online resume on recruit_channel_download, reuses cache/route, skips when hydrated or missing route, and never calls Liepin export', async () => {
    const att1 = path.join(tmpDir, 'boss-orig-1.pdf')
    const att2 = path.join(tmpDir, 'boss-orig-2.pdf')
    await fs.writeFile(att1, SYNTHETIC_PDF)
    await fs.writeFile(att2, SYNTHETIC_PDF)

    const channelDownloadMock = vi.fn(async () =>
      okCliResult({ savedPath: att1, filename: '合成BOSS候选人.pdf', uid: '900101' })
    )
    const channelResumeMock = vi.fn(async () =>
      okCliResult({
        ok: true,
        resume: {
          geekBaseInfo: {
            userId: '900101',
            name: '合成BOSS甲',
            phone: '13800112233',
            weixin: 'wx_boss_hydrated'
          },
          geekWorkExpList: [{ company: '示范光电', positionName: '光学研发', workDescription: '系统集成' }]
        },
        resumeText: '合成BOSS甲 光学研发 示范光电 系统集成'
      })
    )
    const exportLiepinOnlineResumeMock = vi.fn()
    const lookupBossResumeRouteHintMock = vi.fn(async (hints: readonly (string | null | undefined)[]) => {
      if (hints.includes('900101')) {
        return {
          securityId: 'sec_boss_900101',
          encryptGeekId: 'enc_geek_900101',
          encryptJobId: 'enc_job_boss_1',
          expectId: 'exp_900101',
          lid: 'lid_900101'
        }
      }
      return null
    })

    const fakeCliRunner = {
      registerAccountSlot: vi.fn(),
      runWithAccountSlot: vi.fn(async (_slot: unknown, fn: () => Promise<unknown>) => fn()),
      channelDownload: channelDownloadMock,
      channelResume: channelResumeMock,
      exportLiepinOnlineResume: exportLiepinOnlineResumeMock,
      lookupBossResumeRouteHint: lookupBossResumeRouteHintMock
    } as unknown as NodeCliRunner

    const registry = createRecruitingToolRegistry({
      configStore,
      coordinator,
      cliRunner: fakeCliRunner,
      zhiyuClient: new ZhiyuClient({ origin: 'https://zhiyu.ciqtek.com', secretStore: {} as never, configStore }),
      talentPoolStore,
      captureBatchStore
    })

    // 1. Download with numeric uid only -> lookupBossResumeRouteHint resolves securityId & hydrates
    const dl1 = (await registry.invokeTool('recruit_channel_download', {
      platform: 'boss',
      uid: '900101',
      jobTitle: '光学工程师',
      execute: true
    })) as CliExecutionResult<Record<string, unknown>>

    expect(dl1.ok).toBe(true)
    expect(channelResumeMock).toHaveBeenCalledTimes(1)
    const [platArg, resumeParams] = channelResumeMock.mock.calls[0] as unknown as [
      PlatformId,
      Record<string, unknown>
    ]
    expect(platArg).toBe('boss')
    expect(resumeParams.input).toMatchObject({
      candidate: {
        securityId: 'sec_boss_900101',
        uid: '900101',
        encryptGeekId: 'enc_geek_900101',
        encryptJobId: 'enc_job_boss_1',
        expectId: 'exp_900101',
        lid: 'lid_900101'
      }
    })
    expect(exportLiepinOnlineResumeMock).not.toHaveBeenCalled()

    const dl1Data = dl1.data as Record<string, unknown>
    expect(dl1Data.onlineResumeExportHydration).toBeUndefined()
    expect(dl1Data.onlineResumeHydration).toMatchObject({
      attempted: true,
      ok: true,
      hasUnlockedPhone: true,
      hasUnlockedEmail: false,
      hasUnlockedWechat: true,
      mobileType: null
    })
    // ZERO plaintext PII in onlineResumeHydration diagnostics or index.json!
    expect(JSON.stringify(dl1Data.onlineResumeHydration)).not.toContain('13800112233')
    expect(JSON.stringify(dl1Data.onlineResumeHydration)).not.toContain('wx_boss_hydrated')
    const indexPath = path.join(configStore.getHrWorkspace(), '.workbench', 'talent-pool', 'index.json')
    const rawIndexText = await fs.readFile(indexPath, 'utf8')
    expect(rawIndexText).not.toContain('13800112233')
    expect(rawIndexText).not.toContain('wx_boss_hydrated')

    const detail = await talentPoolStore.getTalentPoolCandidate('900101', 'boss')
    expect(detail?.originalResume).not.toBeNull()
    expect(detail?.profile.unlockedContact).toMatchObject({
      phone: '13800112233',
      wechat: 'wx_boss_hydrated'
    })
    const batches = await captureBatchStore.listCaptureBatches({ includeAllArchived: true })
    expect(
      batches.batches.some(
        (b) =>
          b.platform === 'boss' &&
          b.candidates.some(
            (item) => item.uid === '900101' && item.attachment.verified === true
          )
      )
    ).toBe(true)
    const batchesFile = path.join(configStore.getWorkbenchDir(), 'batches', 'index.json')
    const rawBatchesJson = JSON.parse(await fs.readFile(batchesFile, 'utf8')) as {
      batches?: Array<{
        platform?: string
        members?: Array<{ uid?: string; hasArchivedOriginalResume?: boolean }>
      }>
    }
    expect(
      rawBatchesJson.batches?.some(
        (b) =>
          b.platform === 'boss' &&
          b.members?.some((m) => m.uid === '900101' && m.hasArchivedOriginalResume === true)
      )
    ).toBe(true)

    // 2. Re-download same hydrated BOSS candidate -> 0 CLI resume calls!
    channelResumeMock.mockClear()
    const dl2 = (await registry.invokeTool('recruit_channel_download', {
      platform: 'boss',
      uid: '900101',
      execute: true
    })) as CliExecutionResult<Record<string, unknown>>
    expect(dl2.ok).toBe(true)
    expect(channelResumeMock).not.toHaveBeenCalled()
    expect((dl2.data as Record<string, unknown>).onlineResumeHydration).toMatchObject({
      attempted: false,
      ok: true,
      hasUnlockedPhone: true,
      hasUnlockedWechat: true,
      skippedReason: 'already_hydrated_with_contact'
    })

    // 3. Missing securityId route -> skips cleanly without error & preserves attachment archive
    channelDownloadMock.mockResolvedValueOnce(
      okCliResult({ savedPath: att2, filename: '合成BOSS无路由.pdf', uid: '900102' })
    )
    const dl3 = (await registry.invokeTool('recruit_channel_download', {
      platform: 'boss',
      uid: '900102',
      execute: true
    })) as CliExecutionResult<Record<string, unknown>>
    expect(dl3.ok).toBe(true)
    expect(channelResumeMock).not.toHaveBeenCalled()
    expect((dl3.data as Record<string, unknown>).workbenchArchived).toMatchObject({
      archived: true,
      verified: true
    })
    expect((dl3.data as Record<string, unknown>).onlineResumeHydration).toMatchObject({
      attempted: false,
      ok: false,
      skippedReason: 'missing_route_for_resume_refresh'
    })
  })

  it('auto-hydrates Zhilian and 51job online resumes after attachment download, degrades gracefully on CLI failure without blocking autoZhiyuPushService, and preserves security invariants', async () => {
    expect(ALL_RECRUITING_TOOL_NAMES).toHaveLength(59)
    expect(evaluateDingTalkHmToolGuard('recruit_calibration_get', true).allowed).toBe(false)
    expect(evaluateDingTalkHmToolGuard('recruit_calibration_get', false).allowed).toBe(true)

    const zlAtt = path.join(tmpDir, 'zl-orig.pdf')
    const qcAtt = path.join(tmpDir, 'qc-orig.pdf')
    const qcFailAtt = path.join(tmpDir, 'qc-fail-orig.pdf')
    await fs.writeFile(zlAtt, SYNTHETIC_PDF)
    await fs.writeFile(qcAtt, SYNTHETIC_PDF)
    await fs.writeFile(qcFailAtt, SYNTHETIC_PDF)

    const exportLiepinOnlineResumeMock = vi.fn()
    const channelDownloadMock = vi
      .fn()
      .mockResolvedValueOnce(okCliResult({ savedPath: zlAtt, filename: '智联原件.pdf', uid: 'zl-u-1' }))
      .mockResolvedValueOnce(okCliResult({ savedPath: zlAtt, filename: '智联原件.pdf', uid: 'zl-u-1' }))
      .mockResolvedValueOnce(okCliResult({ savedPath: qcAtt, filename: '51job原件.pdf', uid: '51job:account:ac-1' }))
      .mockResolvedValueOnce(okCliResult({ savedPath: qcFailAtt, filename: '51job降级原件.pdf', uid: '51job:account:ac-2' }))

    const channelResumeMock = vi
      .fn()
      .mockResolvedValueOnce(
        okCliResult({
          api: 'resume',
          response: {
            code: 200,
            data: {
              user: {
                name: '合成智联甲',
                unlockedPhone: '13955556666',
                email: 'zl.hydrated@example.com'
              },
              resume: {
                resumeNumber: 'RN_ZL_01',
                workExperiences: [{ orgName: '示范电子', jobTitle: '硬件工程师', description: '电路设计' }]
              }
            }
          }
        })
      )
      .mockResolvedValueOnce(
        okCliResult({
          candidateId: '51job:account:ac-1',
          resumeId: 'res-51-1',
          jobId: 'job-51-1',
          detail: {
            baseinfo: {
              userName: '合成前程甲',
              mobilephone: '13766667777',
              email: 'qc.hydrated@example.com'
            },
            workExperiences: [{ companyName: '示范仪器', jobTitle: '嵌入式开发', description: '固件研发' }]
          }
        })
      )
      .mockResolvedValueOnce(failCliResult('FIFTYONEJOB_RATE_LIMITED', '频率受限'))

    const lookupZhilianResumeRouteHintMock = vi.fn(async () => ({
      resumeNumber: 'RN_ZL_01',
      jobNumber: 'CC_JOB_01',
      resumeLanguage: 1,
      resumeK: 'k_demo',
      resumeT: 't_demo'
    }))

    const maybeAutoPushSpy = vi.fn(async () => ({
      attempted: false,
      pushed: false,
      skippedReason: 'AUTO_PUSH_DISABLED' as const
    }))
    const fakeAutoPush = {
      maybeAutoPushCandidate: maybeAutoPushSpy
    } as unknown as AutoZhiyuPushService

    const fakeCliRunner = {
      registerAccountSlot: vi.fn(),
      runWithAccountSlot: vi.fn(async (_slot: unknown, fn: () => Promise<unknown>) => fn()),
      channelDownload: channelDownloadMock,
      channelResume: channelResumeMock,
      exportLiepinOnlineResume: exportLiepinOnlineResumeMock,
      lookupZhilianResumeRouteHint: lookupZhilianResumeRouteHintMock
    } as unknown as NodeCliRunner

    const registry = createRecruitingToolRegistry({
      configStore,
      coordinator,
      cliRunner: fakeCliRunner,
      zhiyuClient: new ZhiyuClient({ origin: 'https://zhiyu.ciqtek.com', secretStore: {} as never, configStore }),
      talentPoolStore,
      captureBatchStore,
      autoZhiyuPushService: fakeAutoPush
    })

    // 1. Zhilian download hydrates via lookupZhilianResumeRouteHint
    const zlRes = (await registry.invokeTool('recruit_channel_download', {
      platform: 'zhilian',
      uid: 'zl-u-1',
      input: { attachmentId: 'att-zl-1' },
      execute: true
    })) as CliExecutionResult<Record<string, unknown>>
    expect(zlRes.ok).toBe(true)
    expect(channelResumeMock).toHaveBeenCalledTimes(1)
    expect(channelResumeMock.mock.calls[0]?.[0]).toBe('zhilian')
    expect(channelResumeMock.mock.calls[0]?.[1]).toMatchObject({
      candidateRef: 'RN_ZL_01',
      jobId: 'CC_JOB_01',
      input: {
        jobNumber: 'CC_JOB_01',
        resumeNumber: 'RN_ZL_01',
        resumeLanguage: 1,
        resumeK: 'k_demo',
        resumeT: 't_demo',
        context: 'im'
      }
    })
    expect((zlRes.data as Record<string, unknown>).onlineResumeHydration).toMatchObject({
      attempted: true,
      ok: true,
      hasUnlockedPhone: true,
      hasUnlockedEmail: true,
      hasUnlockedWechat: false
    })
    const zlDetail = await talentPoolStore.getTalentPoolCandidate('zl-u-1', 'zhilian')
    expect(zlDetail?.profile.unlockedContact).toMatchObject({
      phone: '13955556666',
      email: 'zl.hydrated@example.com',
      phoneVerified: true
    })

    // 2. Zhilian repeat download skips hydration (0 extra CLI call)
    const zlRes2 = (await registry.invokeTool('recruit_channel_download', {
      platform: 'zhilian',
      uid: 'zl-u-1',
      input: { attachmentId: 'att-zl-1' },
      execute: true
    })) as CliExecutionResult<Record<string, unknown>>
    expect(zlRes2.ok).toBe(true)
    expect(channelResumeMock).toHaveBeenCalledTimes(1)
    expect((zlRes2.data as Record<string, unknown>).onlineResumeHydration).toMatchObject({
      attempted: false,
      ok: true,
      skippedReason: 'already_hydrated_with_contact'
    })

    // 3. 51job download hydrates with execute=true, fresh requestId, and NO roundId
    const qcRes = (await registry.invokeTool('recruit_channel_download', {
      platform: '51job',
      uid: '51job:account:ac-1',
      candidateRef: 'qc_ref_1',
      jobKey: 'job-51-1',
      input: { roundId: 'stale-round-should-not-pass' },
      execute: true
    })) as CliExecutionResult<Record<string, unknown>>
    expect(qcRes.ok).toBe(true)
    expect(channelResumeMock).toHaveBeenCalledTimes(2)
    const [qcPlat, qcResumeParams] = channelResumeMock.mock.calls[1] as unknown as [
      PlatformId,
      Record<string, unknown>
    ]
    expect(qcPlat).toBe('51job')
    expect(qcResumeParams.candidateRef).toBe('qc_ref_1')
    expect(qcResumeParams.jobId).toBe('job-51-1')
    expect(qcResumeParams.execute).toBe(true)
    expect(typeof qcResumeParams.requestId).toBe('string')
    expect(qcResumeParams.roundId).toBeUndefined()
    expect(qcResumeParams.input).toBeUndefined()
    expect((qcRes.data as Record<string, unknown>).onlineResumeHydration).toMatchObject({
      attempted: true,
      ok: true,
      hasUnlockedPhone: true,
      hasUnlockedEmail: true
    })
    const qcDetail = await talentPoolStore.getTalentPoolCandidate('51job:account:ac-1', '51job')
    expect(qcDetail?.profile.unlockedContact).toMatchObject({
      phone: '13766667777',
      email: 'qc.hydrated@example.com'
    })

    // 4. 51job CLI hydration failure degrades gracefully and NEVER blocks attachment archive or autoZhiyuPushService!
    maybeAutoPushSpy.mockClear()
    const qcFailRes = (await registry.invokeTool('recruit_channel_download', {
      platform: '51job',
      uid: '51job:account:ac-2',
      candidateRef: 'qc_ref_2',
      jobKey: 'job-51-2',
      execute: true
    })) as CliExecutionResult<Record<string, unknown>>
    expect(qcFailRes.ok).toBe(true)
    expect((qcFailRes.data as Record<string, unknown>).workbenchArchived).toMatchObject({
      archived: true,
      verified: true
    })
    expect((qcFailRes.data as Record<string, unknown>).onlineResumeHydration).toMatchObject({
      attempted: true,
      ok: false,
      errorCode: 'FIFTYONEJOB_RATE_LIMITED'
    })
    expect(maybeAutoPushSpy).toHaveBeenCalledTimes(1)
    expect(exportLiepinOnlineResumeMock).not.toHaveBeenCalled()

    // 5. Strategy 2 untouched: online resume alone (without verified attachment) NEVER unlocks AutoZhiyuPushService
    await talentPoolStore.archiveOriginalResumeFromPayload(
      {
        uid: 'boss-online-only',
        resume: {
          geekBaseInfo: { name: '策略二测试', phone: '13688889999' },
          geekWorkExpList: [{ company: '示范', positionName: '研发', workDescription: '研发' }]
        }
      },
      { platform: 'boss', uid: 'boss-online-only' }
    )
    const jobPromptStore = new JobPromptStore({ configStore })
    await jobPromptStore.upsert({
      platform: 'boss',
      jobId: 'boss-job-iso',
      jobTitle: '光学研发',
      prompt: '策略二隔离校验。',
      calibrationStatus: 'calibrated',
      autoPushConfig: {
        enabled: true,
        enabledAt: new Date(Date.now() - 60_000).toISOString(),
        reviewerIds: ['rev-1'],
        reviewerProfiles: [{ userId: 'rev-1', name: '评审人' }]
      }
    })
    const realAutoPush = new AutoZhiyuPushService({
      configStore,
      talentPoolStore,
      jobPromptStore,
      zhiyuPushService: new ZhiyuPushService({
        configStore,
        talentPoolStore,
        zhiyuClient: new ZhiyuClient({
          origin: 'https://zhiyu.ciqtek.com',
          secretStore: {} as never,
          configStore
        })
      })
    })
    const autoAttempt = await realAutoPush.maybeAutoPushCandidate({
      platform: 'boss',
      uid: 'boss-online-only',
      jobKey: 'boss-job-iso',
      jobTitle: '光学研发',
      trigger: 'attachment_archived',
      isNewAttachment: true
    })
    expect(autoAttempt.attempted).toBe(false)
    expect(autoAttempt.skippedReason).toBe('MISSING_VERIFIED_ATTACHMENT')

    // Verify ZERO plaintext PII leaked into index.json across all 4 platforms
    const indexPath = path.join(configStore.getHrWorkspace(), '.workbench', 'talent-pool', 'index.json')
    const rawIndexText = await fs.readFile(indexPath, 'utf8')
    expect(rawIndexText).not.toContain('13955556666')
    expect(rawIndexText).not.toContain('zl.hydrated@example.com')
    expect(rawIndexText).not.toContain('13766667777')
    expect(rawIndexText).not.toContain('qc.hydrated@example.com')
    expect(rawIndexText).not.toContain('13688889999')
  })
})

describe('Item #419 Track C — Zhilian IM numeric-uid resumeNumber hydration & non-IM isolation', () => {
  let tmpDir: string

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'item419-trackc-'))
  })

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true })
  })

  it('caches resumeNumber & resumeLanguage from channelConversations(zhilian) and hydrates numeric-uid IM channelResume calls', async () => {
    const ws = path.join(tmpDir, 'ws-mem')
    await fs.mkdir(ws, { recursive: true })
    const capturedResumeInputs: Array<Record<string, unknown>> = []

    const cliExecutor: CommandExecutor = async ({ args }) => {
      const subArgs = args.slice(1)
      const sub = subArgs[0]
      if (sub === 'conversations') {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            ok: true,
            data: {
              response: {
                code: 200,
                data: [
                  {
                    userId: '1228726535',
                    sessionId: 'sess_im_1228726535',
                    jobNumber: 'CC836842350J40906785110',
                    resumeNumber: 'kxvQ7IuDBSmI1234567890abcdefghij',
                    resumeLanguage: '2'
                  }
                ]
              }
            }
          }),
          stderr: ''
        }
      }
      if (sub === 'resume') {
        const inputIdx = subArgs.indexOf('--input')
        const inputFile = inputIdx >= 0 ? subArgs[inputIdx + 1] : ''
        const payload = JSON.parse(await fs.readFile(inputFile, 'utf8')) as Record<string, unknown>
        capturedResumeInputs.push(payload)
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            ok: true,
            data: {
              response: {
                code: 200,
                data: {
                  user: { id: '1228726535' },
                  resume: {
                    workExperiences: [{ companyName: '测试科技', positionName: '研发工程师' }]
                  }
                }
              }
            }
          }),
          stderr: ''
        }
      }
      return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: {} }), stderr: '' }
    }

    const runner = new NodeCliRunner({
      recruitingSkillsPath: ws,
      hrWorkspace: ws,
      executor: cliExecutor
    })

    const convRes = await runner.channelConversations('zhilian', {
      action: 'list',
      tab: '全部',
      workspaceDir: ws
    })
    expect(convRes.ok).toBe(true)

    // 1. Numeric-uid passed as resumeNumber under context: 'im' -> hydrates real 32-char resumeNumber, resumeLanguage, jobNumber
    const res1 = await runner.channelResume('zhilian', {
      candidateRef: '1228726535',
      workspaceDir: ws,
      input: { context: 'im', resumeNumber: '1228726535' }
    })
    expect(res1.ok).toBe(true)
    expect(capturedResumeInputs[0]).toMatchObject({
      context: 'im',
      resumeNumber: 'kxvQ7IuDBSmI1234567890abcdefghij',
      resumeLanguage: '2',
      jobNumber: 'CC836842350J40906785110'
    })

    // 2. Missing resumeNumber with explicit jobNumber & uid under context: 'im' -> hydrates resumeNumber & resumeLanguage while preserving explicit jobNumber
    const res2 = await runner.channelResume('zhilian', {
      workspaceDir: ws,
      input: { context: 'im', uid: '1228726535', jobNumber: 'CC_CALLER_EXPLICIT_JOB' }
    })
    expect(res2.ok).toBe(true)
    expect(capturedResumeInputs[1]).toMatchObject({
      context: 'im',
      resumeNumber: 'kxvQ7IuDBSmI1234567890abcdefghij',
      resumeLanguage: '2',
      jobNumber: 'CC_CALLER_EXPLICIT_JOB'
    })

    // 3. Negative: real non-numeric resumeNumber token MUST be preserved untouched!
    const res3 = await runner.channelResume('zhilian', {
      candidateRef: '1228726535',
      workspaceDir: ws,
      input: {
        context: 'im',
        resumeNumber: 'JG553605363R90123456789',
        jobNumber: 'CC_REAL_TOKEN_JOB'
      }
    })
    expect(res3.ok).toBe(true)
    expect(capturedResumeInputs[2]).toMatchObject({
      context: 'im',
      resumeNumber: 'JG553605363R90123456789',
      resumeLanguage: '1',
      jobNumber: 'CC_REAL_TOKEN_JOB'
    })
  })

  it('falls back to scanning recent _dsh-artifacts/conversations-*.json on disk when in-memory conversation cache is cold', async () => {
    const ws = path.join(tmpDir, 'ws-cold-disk')
    const artifactsDir = path.join(ws, '招聘档案', 'zhilian', 'runs', '_dsh-artifacts')
    await fs.mkdir(artifactsDir, { recursive: true })
    await fs.writeFile(
      path.join(artifactsDir, 'conversations-cold-001.json'),
      `${JSON.stringify(
        {
          response: {
            code: 200,
            data: [
              {
                userId: '1154563153',
                sessionId: 'sess_disk_1154563153',
                jobNumber: 'CC836842350J40907066710',
                resumeNumber: 'mNpQ8JvECUnJ9876543210zyxwvutsrq',
                resumeLanguage: 1
              }
            ]
          }
        },
        null,
        2
      )}\n`,
      'utf8'
    )

    const capturedResumeInputs: Array<Record<string, unknown>> = []
    const cliExecutor: CommandExecutor = async ({ args }) => {
      const subArgs = args.slice(1)
      if (subArgs[0] === 'resume') {
        const inputIdx = subArgs.indexOf('--input')
        const inputFile = inputIdx >= 0 ? subArgs[inputIdx + 1] : ''
        capturedResumeInputs.push(
          JSON.parse(await fs.readFile(inputFile, 'utf8')) as Record<string, unknown>
        )
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            ok: true,
            data: { resume: { workExperiences: [{ companyName: '测试科技', positionName: '研发工程师' }] } }
          }),
          stderr: ''
        }
      }
      return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: {} }), stderr: '' }
    }

    const coldRunner = new NodeCliRunner({
      recruitingSkillsPath: ws,
      hrWorkspace: ws,
      executor: cliExecutor
    })

    const res = await coldRunner.channelResume('zhilian', {
      candidateRef: '1154563153',
      workspaceDir: ws,
      input: { context: 'im', resumeNumber: '1154563153' }
    })
    expect(res.ok).toBe(true)
    expect(capturedResumeInputs).toHaveLength(1)
    expect(capturedResumeInputs[0]).toMatchObject({
      context: 'im',
      resumeNumber: 'mNpQ8JvECUnJ9876543210zyxwvutsrq',
      resumeLanguage: '1',
      jobNumber: 'CC836842350J40907066710'
    })
  })

  it('leaves non-IM sourcing hydration behavior completely unchanged even when IM conversation cache contains the same uid', async () => {
    const ws = path.join(tmpDir, 'ws-non-im')
    await fs.mkdir(ws, { recursive: true })
    const capturedResumeInputs: Array<Record<string, unknown>> = []

    const cliExecutor: CommandExecutor = async ({ args }) => {
      const subArgs = args.slice(1)
      const sub = subArgs[0]
      if (sub === 'recommend') {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            ok: true,
            data: {
              request: { scope: { jobNumber: 'CC_REC_JOB_01' } },
              response: {
                code: 200,
                data: {
                  list: [
                    {
                      userMasterId: '1228726535',
                      resumeNumber: 'SOURCING_RN_TOKEN_99',
                      resumeLanguage: '1',
                      resumeK: 'K_TOKEN_99',
                      resumeT: '1797500000000',
                      jobNumber: 'CC_REC_JOB_01'
                    }
                  ]
                }
              }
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
              response: {
                code: 200,
                data: [
                  {
                    userId: '1228726535',
                    sessionId: 'sess_im_should_not_override',
                    jobNumber: 'CC_IM_JOB_OTHER',
                    resumeNumber: 'IM_RN_TOKEN_SHOULD_NOT_WIN',
                    resumeLanguage: '2'
                  }
                ]
              }
            }
          }),
          stderr: ''
        }
      }
      if (sub === 'resume') {
        const inputIdx = subArgs.indexOf('--input')
        const inputFile = inputIdx >= 0 ? subArgs[inputIdx + 1] : ''
        capturedResumeInputs.push(
          JSON.parse(await fs.readFile(inputFile, 'utf8')) as Record<string, unknown>
        )
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            ok: true,
            data: { resume: { workExperiences: [{ companyName: '测试科技', positionName: '研发工程师' }] } }
          }),
          stderr: ''
        }
      }
      return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: {} }), stderr: '' }
    }

    const runner = new NodeCliRunner({
      recruitingSkillsPath: ws,
      hrWorkspace: ws,
      executor: cliExecutor
    })

    await runner.channelRecommend('zhilian', { jobId: 'CC_REC_JOB_01', workspaceDir: ws })
    await runner.channelConversations('zhilian', { action: 'list', tab: '全部', workspaceDir: ws })

    const res = await runner.channelResume('zhilian', {
      candidateRef: '1228726535',
      workspaceDir: ws,
      input: { context: 'recommend', resumeNumber: '1228726535' }
    })
    expect(res.ok).toBe(true)
    expect(capturedResumeInputs).toHaveLength(1)
    expect(capturedResumeInputs[0]).toMatchObject({
      context: 'recommend',
      resumeNumber: 'SOURCING_RN_TOKEN_99',
      resumeK: 'K_TOKEN_99',
      resumeT: '1797500000000',
      resumeLanguage: '1',
      jobNumber: 'CC_REC_JOB_01'
    })
  })
})

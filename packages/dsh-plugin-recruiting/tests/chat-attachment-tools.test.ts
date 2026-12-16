import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  assertExplicitAdditionalProperties,
  buildRecruitingDshToolSpecs,
  createFallbackDshToolsModule,
  createRecruitingDshTools,
  projectRecruitingConversationsOutput,
  projectRecruitingHistoryOutput,
  RECRUITING_SYSTEM_PROMPT
} from '../src/host/dsh-plugin.js'
import {
  detectChannelMutexPlatform,
  evaluatePreExecuteGuard,
  PreExecuteGuardBlockedError
} from '../src/host/guard-policy.js'
import { createRecruitingHostPlugin } from '../src/host/index.js'
import { CaptureBatchStore } from '../src/host/services/capture-batch-store.js'
import { ChannelSessionCoordinator } from '../src/host/services/channel-coordinator.js'
import { ConfigStore } from '../src/host/services/config-store.js'
import { NodeCliRunner } from '../src/host/services/node-cli-runner.js'
import { ingestResumeJsonFiles } from '../src/host/services/shell-resume-ingestor.js'
import { TalentPoolStore } from '../src/host/services/talent-pool-store.js'
import { createRecruitingToolRegistry } from '../src/host/tools.js'
import type { BrowserSessionSnapshot, CaptureBatchChangeEvent } from '../src/shared/types.js'

const tempDirs: string[] = []

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-chat-tools-'))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (tempDirs.length) {
    const dir = tempDirs.pop()!
    await fs.rm(dir, { recursive: true, force: true })
  }
})

const VALID_ZHILIAN_SNAPSHOT: BrowserSessionSnapshot = {
  url: 'https://rd6.zhaopin.com/app/index',
  userAgent: 'Mozilla/5.0 Chrome/134.0.0.0 Safari/537.36',
  cookies: [
    { name: 'at', value: 'at-chat-1', domain: '.zhaopin.com', httpOnly: true, secure: true },
    { name: 'rt', value: 'rt-chat-1', domain: '.zhaopin.com', httpOnly: true, secure: true },
    { name: 'x-zp-device-id', value: 'dev-chat-1', domain: '.zhaopin.com', httpOnly: false, secure: true },
    { name: 'x-zp-device-sn', value: 'sn-chat-1', domain: '.zhaopin.com', httpOnly: false, secure: true }
  ]
}

const VALID_LIEPIN_SNAPSHOT: BrowserSessionSnapshot = {
  url: 'https://lpt.liepin.com/recommend',
  userAgent: 'Mozilla/5.0 Chrome/134.0.0.0 Safari/537.36',
  cookies: [
    { name: 'UniqueKey', value: 'uk-chat-1', domain: '.liepin.com', httpOnly: true, secure: true },
    { name: 'XSRF-TOKEN', value: 'xsrf-chat-1', domain: 'lpt.liepin.com', httpOnly: false, secure: true }
  ]
}

describe('Complete Native Chat & Original Attachment Tools', () => {
  it('recruit_channel_download verifies SHA-256 & MIME, archives PDF into TalentPoolStore + CaptureBatchStore, and emits SSE batch_update', async () => {
    const dir = await makeTempDir()
    const configStore = new ConfigStore({ hrWorkspace: path.join(dir, 'workbench') })
    const talentPoolStore = new TalentPoolStore({ configStore })
    const captureBatchStore = new CaptureBatchStore({ configStore, talentPoolStore })

    const events: CaptureBatchChangeEvent[] = []
    const unsub = captureBatchStore.subscribe((ev) => events.push(ev))

    const pdfBytes = Buffer.from('%PDF-1.4\n% synthetic test resume pdf\n1 0 obj\n<<>>\nendobj\n%%EOF\n')
    const expectedSha = createHash('sha256').update(pdfBytes).digest('hex')
    const downloadedPdfPath = path.join(dir, '合成候选人-附件简历.pdf')
    await fs.writeFile(downloadedPdfPath, pdfBytes)

    const cliRunner = new NodeCliRunner({
      recruitingSkillsPath: '/tmp/mock-skills',
      hrWorkspace: path.join(dir, 'workbench'),
      executor: async ({ args }) => {
        const sub = args[1]
        if (sub === 'whoami') {
          return {
            exitCode: 0,
            stdout: JSON.stringify({ ok: true, data: { accountName: '智联HR', accountId: 'zl-hr-1' } }),
            stderr: ''
          }
        }
        if (sub === 'download') {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              ok: true,
              data: {
                savedPath: downloadedPdfPath,
                filename: '合成候选人-附件简历.pdf'
              }
            }),
            stderr: ''
          }
        }
        return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: {} }), stderr: '' }
      }
    })

    const coordinator = new ChannelSessionCoordinator({
      sleep: async () => undefined,
      liepinSessionPath: path.join(dir, 'liepin.json'),
      platformSessionPaths: { zhilian: path.join(dir, 'zhilian.json') },
      hrWorkspace: path.join(dir, 'workbench'),
      protocolClients: { zhilian: cliRunner }
    })
    await coordinator.syncFromBrowserSnapshot('zhilian', VALID_ZHILIAN_SNAPSHOT)

    const registry = createRecruitingToolRegistry({
      cliRunner,
      coordinator,
      configStore,
      talentPoolStore,
      captureBatchStore
    })

    captureBatchStore.beginTurn('sess-dl', 'turn-dl-1')
    const dlRes = (await registry.invokeTool('recruit_channel_download', {
      platform: 'zhilian',
      uid: 'zl_att_01',
      name: '附件测试甲',
      jobKey: 'ZN_AI',
      jobTitle: 'AI效率经理',
      input: { resumeNumber: 'RN_ATT_01' }
    })) as {
      ok: boolean
      data: {
        workbenchArchived: {
          archived: boolean
          uid: string
          filename: string
          sha256: string
          verified: boolean
        }
      }
    }

    expect(dlRes.ok).toBe(true)
    expect(dlRes.data.workbenchArchived).toEqual({
      archived: true,
      uid: 'zl_att_01',
      filename: '合成候选人-附件简历.pdf',
      sha256: expectedSha,
      verified: true
    })

    // Verify TalentPoolStore has verified PDF attachment with real SHA-256 & application/pdf MIME
    const detail = await talentPoolStore.getTalentPoolCandidate('zl_att_01', 'zhilian')
    expect(detail).not.toBeNull()
    expect(detail!.profile.name).toBe('附件测试甲')
    expect(detail!.profile.attachment.verified).toBe(true)
    expect(detail!.profile.attachment.sha256).toBe(expectedSha)
    expect(detail!.profile.attachment.mimeType).toBe('application/pdf')
    expect(detail!.profile.attachment.sizeBytes).toBe(pdfBytes.byteLength)

    // Verify CaptureBatchStore recorded the candidate with attachmentVerified + fired SSE batch_update
    const batches = await captureBatchStore.listCaptureBatches()
    expect(batches.batches).toHaveLength(1)
    expect(batches.batches[0]!.status).toBe('running')
    expect(batches.batches[0]!.candidates[0]!.uid).toBe('zl_att_01')
    expect(batches.batches[0]!.candidates[0]!.attachment.verified).toBe(true)
    expect(batches.batches[0]!.candidates[0]!.attachment.sha256).toBe(expectedSha)
    expect(events.some((e) => e.activityStage === 'checking_attachments')).toBe(true)

    captureBatchStore.endTurn('sess-dl')
    unsub()
  })

  it('recruit_channel_conversations passes through all chat filter params & projects compactly; recruit_channel_history projects messages without creating standalone batches', async () => {
    const dir = await makeTempDir()
    const configStore = new ConfigStore({ hrWorkspace: path.join(dir, 'workbench') })
    const talentPoolStore = new TalentPoolStore({ configStore })
    const captureBatchStore = new CaptureBatchStore({ configStore, talentPoolStore })

    let capturedConvInput: Record<string, unknown> | null = null
    let capturedHistInput: Record<string, unknown> | null = null

    const cliRunner = new NodeCliRunner({
      recruitingSkillsPath: '/tmp/mock-skills',
      hrWorkspace: path.join(dir, 'workbench'),
      executor: async ({ args }) => {
        const sub = args[1]
        if (sub === 'whoami') {
          return {
            exitCode: 0,
            stdout: JSON.stringify({ ok: true, data: { accountName: '智联HR', accountId: 'zl-hr-2' } }),
            stderr: ''
          }
        }
        const inIdx = args.indexOf('--input')
        const parsedIn =
          inIdx >= 0 ? (JSON.parse(await fs.readFile(args[inIdx + 1]!, 'utf8')) as Record<string, unknown>) : null
        if (sub === 'conversations') {
          capturedConvInput = parsedIn
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              ok: true,
              data: {
                platform: 'zhilian',
                total: 1,
                hasMore: false,
                items: [
                  {
                    uid: 'u_conv_1',
                    resumeNumber: 'RN_C1',
                    sessionId: 'sess_c1',
                    name: '沟通甲',
                    jobTitle: 'AI效率经理',
                    jobNumber: 'ZN_01',
                    unreadCount: 2,
                    lastMessage: '已发送附件简历请查收',
                    lastSendTime: '2026-12-08 15:10',
                    origin: 'chat',
                    tags: ['有附件', '待回复'],
                    hugeNestedBlob: 'B'.repeat(2000)
                  }
                ]
              }
            }),
            stderr: ''
          }
        }
        if (sub === 'history') {
          capturedHistInput = parsedIn
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              ok: true,
              data: {
                platform: 'zhilian',
                sessionId: 'sess_c1',
                messages: [
                  {
                    time: '2026-12-08 15:09',
                    sender: 'candidate',
                    type: 'attachment',
                    text: '这是我的PDF简历',
                    attachment: { filename: '沟通甲.pdf', attachmentMessageId: 'att_msg_1' },
                    rawFrame: 'F'.repeat(1500)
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

    const coordinator = new ChannelSessionCoordinator({
      sleep: async () => undefined,
      liepinSessionPath: path.join(dir, 'liepin.json'),
      platformSessionPaths: { zhilian: path.join(dir, 'zhilian.json') },
      hrWorkspace: path.join(dir, 'workbench'),
      protocolClients: { zhilian: cliRunner }
    })
    await coordinator.syncFromBrowserSnapshot('zhilian', VALID_ZHILIAN_SNAPSHOT)

    const registry = createRecruitingToolRegistry({
      cliRunner,
      coordinator,
      configStore,
      talentPoolStore,
      captureBatchStore
    })

    // 1. recruit_channel_history alone MUST NOT create a standalone empty batch
    captureBatchStore.beginTurn('sess-hist-only', 'turn-h1')
    const histRes = (await registry.invokeTool('recruit_channel_history', {
      platform: 'zhilian',
      uid: 'u_conv_1',
      sessionId: 'sess_c1',
      input: { endTime: 1733640000 }
    })) as { ok: boolean; data: Record<string, unknown> }
    expect(histRes.ok).toBe(true)
    expect(capturedHistInput).toEqual({
      userId: 'u_conv_1',
      endTime: 1733640000
    })
    expect((await captureBatchStore.listCaptureBatches()).batches).toHaveLength(0)
    captureBatchStore.endTurn('sess-hist-only')

    const projHist = projectRecruitingHistoryOutput(
      {
        ok: true,
        exitCode: 0,
        category: 'success',
        data: histRes.data as unknown as Record<string, never>,
        errorCode: null,
        errorMessage: null,
        signal: null,
        durationMs: 5
      },
      { platform: 'zhilian' }
    ) as { data: { messages: Array<Record<string, unknown>> } }
    expect(projHist.data.messages[0]).toMatchObject({
      time: '2026-12-08 15:09',
      sender: 'candidate',
      type: 'attachment',
      text: '这是我的PDF简历',
      attachment: { filename: '沟通甲.pdf', attachmentId: 'att_msg_1' }
    })
    expect(JSON.stringify(projHist)).not.toContain('rawFrame')

    // 2. recruit_channel_conversations passes through tab/tag/keyword/withUnread/jobNumber/filters
    captureBatchStore.beginTurn('sess-conv', 'turn-c1')
    const convRes = (await registry.invokeTool('recruit_channel_conversations', {
      platform: 'zhilian',
      input: {
        jobNumber: 'ZN_01',
        pageNo: 1,
        pageSize: 20,
        withUnread: true,
        tab: 'unread',
        tag: '有附件',
        keyword: 'Agent',
        filters: { hasAttachment: true }
      }
    })) as { ok: boolean; data: Record<string, unknown> }
    expect(convRes.ok).toBe(true)
    expect(capturedConvInput).toEqual({
      jobNumber: 'ZN_01',
      pageNo: 1,
      pageSize: 20,
      withUnread: true,
      tab: 'unread',
      tag: '有附件',
      keyword: 'Agent',
      filters: { hasAttachment: true }
    })

    const projConv = projectRecruitingConversationsOutput(
      {
        ok: true,
        exitCode: 0,
        category: 'success',
        data: convRes.data as unknown as Record<string, never>,
        errorCode: null,
        errorMessage: null,
        signal: null,
        durationMs: 5
      },
      { platform: 'zhilian' }
    ) as { data: { items: Array<Record<string, unknown>> } }
    expect(projConv.data.items[0]).toMatchObject({
      uid: 'u_conv_1',
      candidateRef: 'RN_C1',
      sessionId: 'sess_c1',
      name: '沟通甲',
      jobTitle: 'AI效率经理',
      jobNumber: 'ZN_01',
      resumeNumber: 'RN_C1',
      unreadCount: 2,
      lastMessage: '已发送附件简历请查收',
      lastSendTime: '2026-12-08 15:10',
      origin: 'chat',
      tags: ['有附件', '待回复']
    })
    expect(JSON.stringify(projConv)).not.toContain('hugeNestedBlob')
    captureBatchStore.endTurn('sess-conv')
  })

  it('recruit_channel_greet hard-blocks execute=true until full online resume is archived; controlled write tools support preview vs execute with requestId', async () => {
    const dir = await makeTempDir()
    const configStore = new ConfigStore({ hrWorkspace: path.join(dir, 'workbench') })
    const talentPoolStore = new TalentPoolStore({ configStore })
    const captureBatchStore = new CaptureBatchStore({ configStore, talentPoolStore })

    const cliCalls: string[][] = []
    const cliRunner = new NodeCliRunner({
      recruitingSkillsPath: '/tmp/mock-skills',
      hrWorkspace: path.join(dir, 'workbench'),
      executor: async ({ args }) => {
        const sub = args[1]
        cliCalls.push(args.slice(1))
        if (sub === 'whoami') {
          return {
            exitCode: 0,
            stdout: JSON.stringify({ ok: true, data: { accountName: '猎聘HR', accountId: 'lp-1' } }),
            stderr: ''
          }
        }
        if (sub === 'resume') {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              ok: true,
              data: {
                candidateId: 'cid-g1',
                resumeId: 'rid-g1',
                detail: {
                  resumeDetailVo: {
                    encodeUsercId: 'g1_user',
                    resId: 'rid-g1',
                    resName: '打招呼测试甲',
                    curCompany: '精密仪器厂',
                    curTitle: '架构师'
                  }
                },
                completeness: {
                  text: '打招呼测试甲｜精密仪器厂｜8年工业软件架构经验',
                  responseSha256: 'sha_g1'
                }
              }
            }),
            stderr: ''
          }
        }
        return {
          exitCode: 0,
          stdout: JSON.stringify({ ok: true, data: { executed: args.includes('--execute'), sub } }),
          stderr: ''
        }
      }
    })

    const coordinator = new ChannelSessionCoordinator({
      sleep: async () => undefined,
      liepinSessionPath: path.join(dir, 'liepin.json'),
      hrWorkspace: path.join(dir, 'workbench'),
      protocolClients: { liepin: cliRunner }
    })
    await coordinator.syncFromBrowserSnapshot('liepin', VALID_LIEPIN_SNAPSHOT)

    const registry = createRecruitingToolRegistry({
      cliRunner,
      coordinator,
      configStore,
      talentPoolStore,
      captureBatchStore
    })

    // 1. recruit_channel_greet with execute=false (default preview) runs WITHOUT --execute
    const greetPreview = (await registry.invokeTool('recruit_channel_greet', {
      platform: 'liepin',
      input: { candidateRef: 'ref-g1', message: '您好' }
    })) as { ok: boolean }
    expect(greetPreview.ok).toBe(true)
    const lastGreetPreviewArgs = cliCalls[cliCalls.length - 1]!
    expect(lastGreetPreviewArgs[0]).toBe('greet')
    expect(lastGreetPreviewArgs).not.toContain('--execute')

    // 2. recruit_channel_greet with execute=true MUST hard-block before reading full online resume!
    await expect(
      registry.invokeTool('recruit_channel_greet', {
        platform: 'liepin',
        execute: true,
        requestId: 'req-greet-blocked',
        input: { candidateRef: 'ref-g1', message: '您好' }
      })
    ).rejects.toThrow(PreExecuteGuardBlockedError)

    try {
      await registry.invokeTool('recruit_channel_greet', {
        platform: 'liepin',
        execute: true,
        input: { candidateRef: 'ref-g1' }
      })
    } catch (err) {
      expect((err as PreExecuteGuardBlockedError).decision.code).toBe(
        'LIEPIN_FULL_RESUME_REQUIRED_BEFORE_GREET'
      )
    }

    // 3. Read full online resume via recruit_channel_resume -> now recruit_channel_greet execute=true SUCCEEDS!
    await registry.invokeTool('recruit_channel_resume', {
      platform: 'liepin',
      candidateRef: 'ref-g1',
      execute: true,
      input: { candidateRef: 'ref-g1', jobId: 'job-1' }
    })
    const greetExec = (await registry.invokeTool('recruit_channel_greet', {
      platform: 'liepin',
      execute: true,
      requestId: 'req-greet-ok-1',
      input: { candidateRef: 'ref-g1', message: '您好，欢迎了解岗位' }
    })) as { ok: boolean; data: { executed: boolean } }
    expect(greetExec.ok).toBe(true)
    expect(greetExec.data.executed).toBe(true)
    const greetExecArgs = cliCalls[cliCalls.length - 1]!
    expect(greetExecArgs).toContain('--request-id')
    expect(greetExecArgs).toContain('req-greet-ok-1')
    expect(greetExecArgs).toContain('--execute')

    // 4. Controlled write tools: request_attachment / send / mark_read (preview vs execute + requestId)
    for (const [toolName, expectedSub] of [
      ['recruit_channel_request_attachment', 'request-attachment'],
      ['recruit_channel_send', 'send'],
      ['recruit_channel_mark_read', 'mark-read']
    ] as const) {
      await registry.invokeTool(toolName, {
        platform: 'liepin',
        input: { candidateRef: 'ref-g1' }
      })
      expect(cliCalls[cliCalls.length - 1]![0]).toBe(expectedSub)
      expect(cliCalls[cliCalls.length - 1]).not.toContain('--execute')

      await registry.invokeTool(toolName, {
        platform: 'liepin',
        execute: true,
        requestId: `req-${expectedSub}-1`,
        input: { candidateRef: 'ref-g1' }
      })
      expect(cliCalls[cliCalls.length - 1]).toContain('--execute')
      expect(cliCalls[cliCalls.length - 1]).toContain(`req-${expectedSub}-1`)
    }

    expect(RECRUITING_SYSTEM_PROMPT).toContain('recruit_channel_download')
    expect(RECRUITING_SYSTEM_PROMPT).toContain('recruit_channel_conversations')
    expect(RECRUITING_SYSTEM_PROMPT).toContain('recruit_channel_greet')
  })

  it('shell-resume-ingestor archives both direct PDF/DOCX files in attachments/ and CLI download metadata JSONs', async () => {
    const dir = await makeTempDir()
    const configStore = new ConfigStore({ hrWorkspace: path.join(dir, 'workbench') })
    const talentPoolStore = new TalentPoolStore({ configStore })
    const captureBatchStore = new CaptureBatchStore({ configStore, talentPoolStore })

    const captureDir = path.join(dir, 'zhilian-capture-att')
    const attDir = path.join(captureDir, 'attachments')
    const dlMetaDir = path.join(captureDir, 'downloads')
    await fs.mkdir(attDir, { recursive: true })
    await fs.mkdir(dlMetaDir, { recursive: true })

    await fs.writeFile(
      path.join(captureDir, 'index.json'),
      JSON.stringify([
        { uid: 'u_pdf_1', name: '原件甲', jobTitle: 'AI效率经理', filename: 'u_pdf_1.pdf' },
        { uid: 'u_docx_2', name: '原件乙', jobTitle: '工业软件工程师' }
      ]),
      'utf8'
    )

    // 1. Direct PDF inside attachments/
    await fs.writeFile(path.join(attDir, 'u_pdf_1.pdf'), Buffer.from('%PDF-1.4\ndirect-pdf\n'))

    // 2. CLI download metadata JSON pointing to a DOCX file
    const docxPath = path.join(dlMetaDir, '原件乙简历.docx')
    await fs.writeFile(docxPath, Buffer.from('PK\x03\x04fake-docx-binary'))
    await fs.writeFile(
      path.join(dlMetaDir, 'u_docx_2.json'),
      JSON.stringify({
        fetchedAt: '2026-12-08T07:30:00.000Z',
        request: { uid: 'u_docx_2' },
        savedPath: docxPath,
        filename: '原件乙简历.docx'
      }),
      'utf8'
    )

    const res = await ingestResumeJsonFiles({
      platform: 'zhilian',
      paths: [captureDir],
      talentPoolStore,
      captureBatchStore,
      deterministicDirBatch: true
    })

    expect(res.importedCount).toBe(2)
    expect(res.uids.sort()).toEqual(['u_docx_2', 'u_pdf_1'])

    const pdfDetail = await talentPoolStore.getTalentPoolCandidate('u_pdf_1', 'zhilian')
    expect(pdfDetail?.profile.attachment.verified).toBe(true)
    expect(pdfDetail?.profile.attachment.mimeType).toBe('application/pdf')
    expect(pdfDetail?.profile.name).toBe('原件甲')

    const docxDetail = await talentPoolStore.getTalentPoolCandidate('u_docx_2', 'zhilian')
    expect(docxDetail?.profile.attachment.verified).toBe(true)
    expect(docxDetail?.profile.attachment.mimeType).toBe(
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
    )
    expect(docxDetail?.profile.name).toBe('原件乙')
  })

  it('forwards live-verified Zhilian chat filters on conversations & inbox, runs companion subcommands, bypasses mutex for schema, and keeps strict additionalProperties: false across all 27 DSH tools', async () => {
    const dir = await makeTempDir()
    const configStore = new ConfigStore({ hrWorkspace: path.join(dir, 'workbench') })
    const talentPoolStore = new TalentPoolStore({ configStore })
    const captureBatchStore = new CaptureBatchStore({ configStore, talentPoolStore })

    const cliInvocations: string[][] = []
    const cliRunner = new NodeCliRunner({
      recruitingSkillsPath: '/tmp/mock-skills',
      hrWorkspace: path.join(dir, 'workbench'),
      executor: async ({ args }) => {
        const subArgs = args.slice(1)
        cliInvocations.push(subArgs)
        const sub = subArgs[0]
        const subAction = subArgs[1]
        if (sub === 'whoami') {
          return {
            exitCode: 0,
            stdout: JSON.stringify({ ok: true, data: { accountName: '智联HR', accountId: 'zl-hr-filter' } }),
            stderr: ''
          }
        }
        if (sub === 'conversations' && subAction === 'schema') {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              ok: true,
              data: {
                platform: 'zhilian',
                network: false,
                validation: 'live-read-verified-20261208',
                topTabs: [{ key: 'DEFAULT_NEW_GREETING', labelName: '新招呼' }],
                standardCustomLabels: { standardNames: ['待回复', '对方考虑中'] },
                moreFilters: [{ inputField: 'messageTime', groupCode: 'MESSAGE_TIME' }],
                companionEndpoints: { 'conversation-count': { path: 'im/session/count' } }
              }
            }),
            stderr: ''
          }
        }
        if (sub === 'conversations' && subAction === 'filters') {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              ok: true,
              data: {
                api: 'conversation-filters',
                count: 2,
                complete: true,
                filterSummary: {
                  topTabs: [{ key: 'DEFAULT_NEW_GREETING', labelName: '新招呼' }],
                  customLabels: [{ key: 'LABEL_9001', labelName: '待回复', deletable: true }],
                  moreFilters: [{ groupCode: 'MESSAGE_TIME', items: [{ key: 'MESSAGE_TIME_TODAY', labelName: '今天' }] }]
                },
                response: { data: [{ position: 'TOP', hugeNoise: 'X'.repeat(2000) }] }
              }
            }),
            stderr: ''
          }
        }
        if (sub === 'conversations' && subAction === 'count') {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              ok: true,
              data: {
                api: 'conversation-count',
                count: 17,
                complete: true,
                resolvedFilters: { top: { key: 'DEFAULT_NEW_GREETING', labelName: '新招呼' } },
                response: { data: 17 }
              }
            }),
            stderr: ''
          }
        }
        if (sub === 'conversations' && subAction === 'search') {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              ok: true,
              data: {
                api: 'conversation-search',
                count: 1,
                complete: false,
                request: { body: { keyword: '量子', dimension: 'USER_NAME' } },
                response: {
                  data: {
                    items: [
                      {
                        dimension: 'USER_NAME',
                        title: '姓名',
                        totalCount: 1,
                        aggregateItems: [
                          {
                            userId: 'u_search_1',
                            resumeNumber: 'RN_S1',
                            sessionId: 'sess_s1',
                            userName: '量子工程师甲',
                            jobNumber: 'CC000J1',
                            jobTitle: '量子算法工程师',
                            matchedText: '量子计算研发',
                            rawDump: 'R'.repeat(2000)
                          }
                        ]
                      }
                    ]
                  }
                }
              }
            }),
            stderr: ''
          }
        }
        if (sub === 'conversations' && subAction === 'quick-greetings') {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              ok: true,
              data: {
                api: 'quick-new-greetings',
                count: 1,
                totalCount: 8,
                cursor: 'cur_qg_2',
                complete: false,
                scopeMatched: true,
                response: {
                  data: {
                    list: [
                      {
                        userId: 'u_qg_1',
                        resumeNumber: 'RN_QG1',
                        sessionId: 'sess_qg1',
                        userName: '新招呼候选人甲',
                        jobNumber: 'CC000J1',
                        jobTitle: '量子算法工程师',
                        candidateState: 'PENDING',
                        sourceType: 'APPLY',
                        greetingText: '您好，对岗位很感兴趣',
                        hugeBlob: 'Q'.repeat(2000)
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
                api: 'conversations',
                count: 1,
                complete: false,
                unreadConversationCount: 1,
                resolvedFilters: { top: { key: 'DEFAULT_NEW_GREETING', labelName: '新招呼' } },
                conversationSummaries: [
                  {
                    uid: 'u_filt_1',
                    name: '筛选命中甲',
                    jobNumber: 'CC000J1',
                    jobTitle: 'AI效率经理',
                    sessionId: 'sess_f1',
                    candidateState: 'PENDING',
                    unreadCount: 1,
                    sessionLabels: ['待回复'],
                    latestMsgText: '请问岗位地点在合肥吗',
                    hasAttachmentCard: true
                  }
                ]
              }
            }),
            stderr: ''
          }
        }
        if (sub === 'inbox') {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              ok: true,
              data: {
                platform: 'zhilian',
                total: 1,
                items: [{ uid: 'u_inb_1', resumeNumber: 'RN_INB1', name: '收件箱甲', unreadCount: 1 }]
              }
            }),
            stderr: ''
          }
        }
        return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: {} }), stderr: '' }
      }
    })

    const coordinator = new ChannelSessionCoordinator({
      sleep: async () => undefined,
      liepinSessionPath: path.join(dir, 'liepin.json'),
      platformSessionPaths: { zhilian: path.join(dir, 'zhilian.json') },
      hrWorkspace: path.join(dir, 'workbench'),
      protocolClients: { zhilian: cliRunner }
    })

    const registry = createRecruitingToolRegistry({
      cliRunner,
      coordinator,
      configStore,
      talentPoolStore,
      captureBatchStore
    })

    // 1. Offline `action: 'schema'` bypasses channel mutex EVEN while logged_out & skips `--workspace`
    expect(
      detectChannelMutexPlatform('recruit_channel_conversations', { platform: 'zhilian', action: 'schema' })
    ).toBeNull()
    const schemaGuard = await evaluatePreExecuteGuard(
      'recruit_channel_conversations',
      { platform: 'zhilian', action: 'schema' },
      coordinator
    )
    expect(schemaGuard.allowed).toBe(true)
    expect(schemaGuard.code).toBe('ALLOWED_LOCAL_READONLY')
    expect(schemaGuard.acquiredLock).toBe(false)

    const schemaRes = (await registry.invokeTool('recruit_channel_conversations', {
      platform: 'zhilian',
      action: 'schema'
    })) as { ok: boolean; data: Record<string, unknown> }
    expect(schemaRes.ok).toBe(true)
    const schemaCliArgs = cliInvocations[cliInvocations.length - 1]!
    expect(schemaCliArgs).toEqual(['conversations', 'schema'])
    expect(schemaCliArgs).not.toContain('--workspace')

    const projSchema = projectRecruitingConversationsOutput(
      {
        ok: true,
        exitCode: 0,
        category: 'success',
        data: schemaRes.data as unknown as Record<string, never>,
        errorCode: null,
        errorMessage: null,
        signal: null,
        durationMs: 2
      },
      { platform: 'zhilian', action: 'schema' }
    ) as { data: Record<string, unknown> }
    expect(projSchema.data.network).toBe(false)
    expect(projSchema.data.topTabs).toBeDefined()
    expect(projSchema.data.standardCustomLabels).toBeDefined()
    expect(projSchema.data.moreFilters).toBeDefined()

    // Log in Zhilian for live read tests
    await coordinator.syncFromBrowserSnapshot('zhilian', VALID_ZHILIAN_SNAPSHOT)

    // 2. `recruit_channel_conversations` list forwards all structured filter flags cleanly
    const filteredRes = (await registry.invokeTool('recruit_channel_conversations', {
      platform: 'zhilian',
      tab: '新招呼',
      tag: '待回复',
      unread: true,
      jobId: 'CC000J1',
      keyword: 'AI',
      messageType: '人才发起',
      contact: '已获取电话',
      messageTime: '今天',
      chatStatus: ['对方已读未回复'],
      page: 2,
      pageSize: 30
    })) as { ok: boolean; data: Record<string, unknown> }
    expect(filteredRes.ok).toBe(true)
    const listArgs = cliInvocations[cliInvocations.length - 1]!
    expect(listArgs[0]).toBe('conversations')
    expect(listArgs).toEqual(
      expect.arrayContaining([
        '--tab',
        '新招呼',
        '--tag',
        '待回复',
        '--unread',
        '--job-id',
        'CC000J1',
        '--keyword',
        'AI',
        '--message-type',
        '人才发起',
        '--contact',
        '已获取电话',
        '--message-time',
        '今天',
        '--chat-status',
        '对方已读未回复',
        '--page',
        '2',
        '--page-size',
        '30'
      ])
    )
    const projFiltered = projectRecruitingConversationsOutput(
      {
        ok: true,
        exitCode: 0,
        category: 'success',
        data: filteredRes.data as unknown as Record<string, never>,
        errorCode: null,
        errorMessage: null,
        signal: null,
        durationMs: 5
      },
      { platform: 'zhilian' }
    ) as { data: { items: Array<Record<string, unknown>>; resolvedFilters: unknown } }
    expect(projFiltered.data.items[0]).toMatchObject({
      uid: 'u_filt_1',
      name: '筛选命中甲',
      jobNumber: 'CC000J1',
      lastMessage: '请问岗位地点在合肥吗',
      tags: ['待回复']
    })
    expect(projFiltered.data.resolvedFilters).toBeDefined()

    // 3. Companion subcommands: filters | count | search | quick-greetings
    const filtersRes = (await registry.invokeTool('recruit_channel_conversations', {
      platform: 'zhilian',
      action: 'filters'
    })) as { ok: boolean; data: Record<string, unknown> }
    expect(filtersRes.ok).toBe(true)
    expect(cliInvocations[cliInvocations.length - 1]!.slice(0, 2)).toEqual(['conversations', 'filters'])
    const projFilters = projectRecruitingConversationsOutput(
      {
        ok: true,
        exitCode: 0,
        category: 'success',
        data: filtersRes.data as unknown as Record<string, never>,
        errorCode: null,
        errorMessage: null,
        signal: null,
        durationMs: 5
      },
      { platform: 'zhilian', action: 'filters' }
    ) as { data: { filterSummary: { customLabels: Array<Record<string, unknown>> } } }
    expect(projFilters.data.filterSummary.customLabels[0]).toMatchObject({
      key: 'LABEL_9001',
      labelName: '待回复'
    })
    expect(JSON.stringify(projFilters)).not.toContain('hugeNoise')

    const countRes = (await registry.invokeTool('recruit_channel_conversations', {
      platform: 'zhilian',
      action: 'count',
      tab: '新招呼',
      jobId: 'CC000J1',
      unread: true
    })) as { ok: boolean; data: Record<string, unknown> }
    expect(countRes.ok).toBe(true)
    const countArgs = cliInvocations[cliInvocations.length - 1]!
    expect(countArgs.slice(0, 2)).toEqual(['conversations', 'count'])
    expect(countArgs).toEqual(expect.arrayContaining(['--tab', '新招呼', '--job-id', 'CC000J1', '--unread']))
    const projCount = projectRecruitingConversationsOutput(
      {
        ok: true,
        exitCode: 0,
        category: 'success',
        data: countRes.data as unknown as Record<string, never>,
        errorCode: null,
        errorMessage: null,
        signal: null,
        durationMs: 5
      },
      { platform: 'zhilian', action: 'count' }
    ) as { data: { count: number; resolvedFilters: unknown } }
    expect(projCount.data.count).toBe(17)
    expect(projCount.data.resolvedFilters).toBeDefined()

    const searchRes = (await registry.invokeTool('recruit_channel_conversations', {
      platform: 'zhilian',
      action: 'search',
      keyword: '量子',
      dimension: 'USER_NAME',
      page: 1,
      pageSize: 10
    })) as { ok: boolean; data: Record<string, unknown> }
    expect(searchRes.ok).toBe(true)
    const searchArgs = cliInvocations[cliInvocations.length - 1]!
    expect(searchArgs.slice(0, 2)).toEqual(['conversations', 'search'])
    expect(searchArgs).toEqual(
      expect.arrayContaining(['--keyword', '量子', '--dimension', 'USER_NAME', '--page', '1', '--page-size', '10'])
    )
    const projSearch = projectRecruitingConversationsOutput(
      {
        ok: true,
        exitCode: 0,
        category: 'success',
        data: searchRes.data as unknown as Record<string, never>,
        errorCode: null,
        errorMessage: null,
        signal: null,
        durationMs: 5
      },
      { platform: 'zhilian', action: 'search', keyword: '量子', dimension: 'USER_NAME' }
    ) as { data: { groups: Array<{ dimension: string; items: Array<Record<string, unknown>> }> } }
    expect(projSearch.data.groups[0]!.dimension).toBe('USER_NAME')
    expect(projSearch.data.groups[0]!.items[0]).toMatchObject({
      uid: 'u_search_1',
      candidateRef: 'RN_S1',
      name: '量子工程师甲'
    })
    expect(JSON.stringify(projSearch)).not.toContain('rawDump')

    const qgRes = (await registry.invokeTool('recruit_channel_conversations', {
      platform: 'zhilian',
      action: 'quick-greetings',
      jobId: 'CC000J1',
      days: 7,
      pageSize: 20
    })) as { ok: boolean; data: Record<string, unknown> }
    expect(qgRes.ok).toBe(true)
    const qgArgs = cliInvocations[cliInvocations.length - 1]!
    expect(qgArgs.slice(0, 2)).toEqual(['conversations', 'quick-greetings'])
    expect(qgArgs).toEqual(expect.arrayContaining(['--job-id', 'CC000J1', '--days', '7', '--page-size', '20']))
    const projQg = projectRecruitingConversationsOutput(
      {
        ok: true,
        exitCode: 0,
        category: 'success',
        data: qgRes.data as unknown as Record<string, never>,
        errorCode: null,
        errorMessage: null,
        signal: null,
        durationMs: 5
      },
      { platform: 'zhilian', action: 'quick-greetings' }
    ) as { data: { totalCount: number; cursor: string; items: Array<Record<string, unknown>> } }
    expect(projQg.data.totalCount).toBe(8)
    expect(projQg.data.cursor).toBe('cur_qg_2')
    expect(projQg.data.items[0]).toMatchObject({
      uid: 'u_qg_1',
      candidateRef: 'RN_QG1',
      name: '新招呼候选人甲',
      candidateState: 'PENDING'
    })
    expect(JSON.stringify(projQg)).not.toContain('hugeBlob')

    // 4. `recruit_channel_inbox` forwards `--tab` / `--tag` / `--job-id` / `--contact` / `--message-time` / `--chat-status` / `--before` cleanly
    const inboxRes = (await registry.invokeTool('recruit_channel_inbox', {
      platform: 'zhilian',
      tab: '沟通中',
      tag: '待回复',
      customLabel: '高意向',
      jobId: 'CC000J1',
      contacts: ['已获取电话', '已获取微信'],
      messageTime: '最近7天',
      chatStatus: ['对方未读'],
      before: 'prev-inbox.json'
    })) as { ok: boolean }
    expect(inboxRes.ok).toBe(true)
    const inboxArgs = cliInvocations[cliInvocations.length - 1]!
    expect(inboxArgs[0]).toBe('inbox')
    expect(inboxArgs).toEqual(
      expect.arrayContaining([
        '--tab',
        '沟通中',
        '--tag',
        '待回复',
        '--custom-label',
        '高意向',
        '--job-id',
        'CC000J1',
        '--contact',
        '已获取电话,已获取微信',
        '--message-time',
        '最近7天',
        '--chat-status',
        '对方未读',
        '--before',
        'prev-inbox.json'
      ])
    )

    // 5. All 27 DSH tool schemas keep strict `additionalProperties: false` & system prompt documents new filter/action capabilities
    const host = createRecruitingHostPlugin({ hrWorkspace: path.join(dir, 'workbench') })
    try {
      const specs = buildRecruitingDshToolSpecs(host, createFallbackDshToolsModule().ToolArgsError)
      expect(specs).toHaveLength(58)
      for (const spec of specs) {
        expect(() => assertExplicitAdditionalProperties(spec.output.schema, spec.name)).not.toThrow()
        for (const [paramName, paramSpec] of Object.entries(spec.parameters)) {
          expect(() =>
            assertExplicitAdditionalProperties(paramSpec, `${spec.name}.parameters.${paramName}`)
          ).not.toThrow()
        }
      }
      const compiled = createRecruitingDshTools(host, createFallbackDshToolsModule())
      expect(compiled).toHaveLength(58)
      for (const tool of compiled) {
        expect(tool.output.schema).toHaveProperty('additionalProperties', false)
      }
      expect(RECRUITING_SYSTEM_PROMPT).toContain(
        'action: "schema" | "filters" | "count" | "search" | "quick-greetings"'
      )
      expect(RECRUITING_SYSTEM_PROMPT).toContain('messageType')
      expect(RECRUITING_SYSTEM_PROMPT).toContain('chatStatus')
    } finally {
      host.dispose()
    }
  })
})

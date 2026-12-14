import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import {
  assertExplicitAdditionalProperties,
  buildRecruitingDshToolSpecs,
  createFallbackDshToolsModule,
  projectRecruitingSourcingOutput
} from '../src/host/dsh-plugin.js'
import {
  extractPlatformGreetExecuteTarget,
  PreExecuteGuardBlockedError
} from '../src/host/guard-policy.js'
import { createRecruitingHostPlugin } from '../src/host/index.js'
import { CaptureBatchStore } from '../src/host/services/capture-batch-store.js'
import { ChannelSessionCoordinator } from '../src/host/services/channel-coordinator.js'
import { ConfigStore } from '../src/host/services/config-store.js'
import { NodeCliRunner } from '../src/host/services/node-cli-runner.js'
import { TalentPoolStore } from '../src/host/services/talent-pool-store.js'
import { createRecruitingToolRegistry } from '../src/host/tools.js'
import type { BrowserSessionSnapshot } from '../src/shared/types.js'

const tempDirs: string[] = []

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-boss-contracts-'))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (tempDirs.length) {
    const dir = tempDirs.pop()!
    await fs.rm(dir, { recursive: true, force: true })
  }
})

const VALID_BOSS_SNAPSHOT: BrowserSessionSnapshot = {
  url: 'https://www.zhipin.com/web/boss/recommend',
  userAgent: 'Mozilla/5.0 Chrome/134.0.0.0 Safari/537.36',
  cookies: [
    { name: 'wt2', value: 'wt2-boss-test', domain: '.zhipin.com', httpOnly: true, secure: true },
    { name: 'bst', value: 'bst-boss-test', domain: '.zhipin.com', httpOnly: true, secure: true },
    { name: '__zp_stoken__', value: 'stoken-boss-test', domain: '.zhipin.com', httpOnly: false, secure: true }
  ]
}

const VALID_LIEPIN_SNAPSHOT: BrowserSessionSnapshot = {
  url: 'https://lpt.liepin.com/recommend',
  userAgent: 'Mozilla/5.0 Chrome/134.0.0.0 Safari/537.36',
  cookies: [
    { name: 'UniqueKey', value: 'uk-boss-parity', domain: '.liepin.com', httpOnly: true, secure: true },
    { name: 'XSRF-TOKEN', value: 'xsrf-boss-parity', domain: 'lpt.liepin.com', httpOnly: false, secure: true }
  ]
}

const VALID_ZHILIAN_SNAPSHOT: BrowserSessionSnapshot = {
  url: 'https://rd6.zhaopin.com/app/index',
  userAgent: 'Mozilla/5.0 Chrome/134.0.0.0 Safari/537.36',
  cookies: [
    { name: 'at', value: 'at-boss-parity', domain: '.zhaopin.com', httpOnly: true, secure: true },
    { name: 'rt', value: 'rt-boss-parity', domain: '.zhaopin.com', httpOnly: true, secure: true },
    { name: 'x-zp-device-id', value: 'dev-1', domain: '.zhaopin.com', httpOnly: false, secure: true },
    { name: 'x-zp-device-sn', value: 'sn-1', domain: '.zhaopin.com', httpOnly: false, secure: true }
  ]
}

const VALID_51JOB_SNAPSHOT: BrowserSessionSnapshot = {
  url: 'https://ehire.51job.com/MainLogin.aspx',
  userAgent: 'Mozilla/5.0 Chrome/134.0.0.0 Safari/537.36',
  cookies: [
    { name: 'FormalT', value: 'formalt-51-parity-token', domain: '.51job.com', httpOnly: true, secure: true },
    { name: 'kagi', value: 'kagi-51-parity-token', domain: '.51job.com', httpOnly: true, secure: true }
  ]
}

type BossPreparePlanFn = (
  operation: string,
  options?: Record<string, unknown>,
  input?: Record<string, unknown>,
  env?: Record<string, unknown>
) => { operation: string; mode: string; payload: Record<string, unknown> }

async function loadRealBossPreparePlan(): Promise<BossPreparePlanFn | null> {
  const opsPath = path.join(
    os.homedir(),
    '.local',
    'share',
    'zhiyu-workbench',
    '.workbench',
    'cli-runtime',
    'recruiting-skills',
    'packages',
    'boss',
    'scripts',
    'operations.mjs'
  )
  try {
    await fs.access(opsPath)
    const mod = (await import(pathToFileURL(opsPath).href)) as {
      preparePlan?: BossPreparePlanFn
    }
    return typeof mod.preparePlan === 'function' ? mod.preparePlan : null
  } catch {
    return null
  }
}

describe('BOSS native tool parameter contracts (Item #178 regression suite)', () => {
  it('projectRecruitingSourcingOutput preserves ALL BOSS greet/resume identifiers (expectId, geekSource, friendSource, suid, searchChatCardCostCount)', () => {
    const projected = projectRecruitingSourcingOutput(
      {
        ok: true,
        exitCode: 0,
        category: 'success',
        data: {
          platform: 'boss',
          cards: [
            {
              name: '汪正',
              uid: '76231308',
              geekId: '76231308',
              securityId: 'sec_token_wangzheng_v1',
              encryptGeekId: '88fa5140ae87587c0HJ42Ny-EFo~',
              encryptJobId: '6bf0a04798f447c10n173Nm1E1ZX',
              expectId: 'exp_wangzheng_9988',
              lid: '5c964e52.f1:common.5',
              suid: 'suid_76231308',
              geekSource: 0,
              friendSource: 0,
              searchChatCardCostCount: 2,
              city: '合肥',
              workYear: '5年'
            }
          ]
        },
        errorCode: null,
        errorMessage: null,
        signal: null,
        durationMs: 12
      },
      { platform: 'boss' }
    ) as { data: { items: Array<Record<string, unknown>> } }

    const item = projected.data.items[0]!
    expect(item.uid).toBe('76231308')
    expect(item.geekId).toBe('76231308')
    expect(item.securityId).toBe('sec_token_wangzheng_v1')
    expect(item.encryptGeekId).toBe('88fa5140ae87587c0HJ42Ny-EFo~')
    expect(item.encryptJobId).toBe('6bf0a04798f447c10n173Nm1E1ZX')
    expect(item.expectId).toBe('exp_wangzheng_9988')
    expect(item.lid).toBe('5c964e52.f1:common.5')
    expect(item.suid).toBe('suid_76231308')
    expect(item.geekSource).toBe(0)
    expect(item.friendSource).toBe(0)
    expect(item.searchChatCardCostCount).toBe(2)
  })

  it('extractPlatformGreetExecuteTarget parses nested input.candidate AND JSON-stringified input into per-candidate alias groups', () => {
    const fromJsonString = extractPlatformGreetExecuteTarget('recruit_channel_greet', {
      platform: 'boss',
      execute: true,
      input: JSON.stringify({
        source: 'recommend',
        candidate: {
          uid: '76231308',
          securityId: 'sec_rotated_v2',
          encryptGeekId: '88fa5140ae87587c0HJ42Ny-EFo~',
          encryptJobId: '6bf0a04798f447c10n173Nm1E1ZX',
          expectId: 'exp_123',
          geekSource: 0
        },
        jobName: '加工中心调试员',
        template: '您好，欢迎了解。'
      })
    })
    expect(fromJsonString.isGreetExecute).toBe(true)
    if (fromJsonString.isGreetExecute) {
      expect(fromJsonString.platform).toBe('boss')
      expect(fromJsonString.candidateGroups).toHaveLength(1)
      expect(fromJsonString.candidateGroups![0]).toEqual(
        expect.arrayContaining(['76231308', 'sec_rotated_v2', '88fa5140ae87587c0HJ42Ny-EFo~'])
      )
    }

    const fromBatch = extractPlatformGreetExecuteTarget('recruit_channel_greet', {
      platform: 'boss',
      execute: true,
      input: {
        candidates: [
          { uid: '101', securityId: 'sec_101' },
          { uid: '102', securityId: 'sec_102' }
        ]
      }
    })
    expect(fromBatch.isGreetExecute).toBe(true)
    if (fromBatch.isGreetExecute) {
      expect(fromBatch.candidateGroups).toHaveLength(2)
      expect(fromBatch.candidateGroups![0]).toEqual(expect.arrayContaining(['101', 'sec_101']))
      expect(fromBatch.candidateGroups![1]).toEqual(expect.arrayContaining(['102', 'sec_102']))
    }
  })

  it('BOSS recommend -> resume -> greet works in 1 direct native call (including rotated securityId, JSON-stringified input, preflight, search mode, and real preparePlan)', async () => {
    const dir = await makeTempDir()
    const configStore = new ConfigStore({ hrWorkspace: path.join(dir, 'workbench') })
    const talentPoolStore = new TalentPoolStore({ configStore })
    const captureBatchStore = new CaptureBatchStore({ configStore, talentPoolStore })

    const cliInvocations: Array<{
      subcommand: string
      args: string[]
      inputPayload: Record<string, unknown> | null
    }> = []

    const cliRunner = new NodeCliRunner({
      recruitingSkillsPath: '/tmp/mock-skills',
      hrWorkspace: path.join(dir, 'workbench'),
      executor: async ({ args }) => {
        const sub = args[1] ?? ''
        const inIdx = args.indexOf('--input')
        const inputPayload =
          inIdx >= 0
            ? (JSON.parse(await fs.readFile(args[inIdx + 1]!, 'utf8')) as Record<string, unknown>)
            : null
        cliInvocations.push({ subcommand: sub, args: [...args], inputPayload })

        if (sub === 'whoami') {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              ok: true,
              data: { accountName: '国仪BOSS主号', accountId: '113136423' }
            }),
            stderr: ''
          }
        }
        if (sub === 'recommend') {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              ok: true,
              data: {
                cards: [
                  {
                    name: '汪正',
                    securityId: 'sec_token_old_v1',
                    encryptGeekId: '88fa5140ae87587c0HJ42Ny-EFo~',
                    encryptJobId: '6bf0a04798f447c10n173Nm1E1ZX',
                    expectId: 'exp_wangzheng_001',
                    lid: 'lid_wangzheng_001',
                    suid: 'suid_001',
                    geekSource: 0,
                    positionName: '加工中心调试员'
                  }
                ]
              }
            }),
            stderr: ''
          }
        }
        if (sub === 'resume') {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              ok: true,
              data: {
                ok: true,
                resume: {
                  geekBaseInfo: {
                    userId: 76231308,
                    encryptGeekId: '88fa5140ae87587c0HJ42Ny-EFo~',
                    geekSource: 0,
                    name: '汪正'
                  }
                },
                resumeText: '汪正｜立式加工中心调试员｜5年独立换型、找正对刀、现场改程试切与首件三坐标检验闭环经验。'
              }
            }),
            stderr: ''
          }
        }
        return {
          exitCode: 0,
          stdout: JSON.stringify({ ok: true, data: { outcome: 'success', platformAccepted: true } }),
          stderr: ''
        }
      }
    })

    const coordinator = new ChannelSessionCoordinator({
      sleep: async () => undefined,
      liepinSessionPath: path.join(dir, 'liepin.json'),
      platformSessionPaths: { boss: path.join(dir, 'boss.json') },
      hrWorkspace: path.join(dir, 'workbench'),
      protocolClients: { boss: cliRunner }
    })
    await coordinator.syncFromBrowserSnapshot('boss', VALID_BOSS_SNAPSHOT)

    const registry = createRecruitingToolRegistry({
      cliRunner,
      coordinator,
      configStore,
      talentPoolStore,
      captureBatchStore
    })

    // Step 1: recommend (caches card without numeric geekId yet)
    const recRes = (await registry.invokeTool('recruit_channel_recommend', {
      platform: 'boss',
      jobId: '6bf0a04798f447c10n173Nm1E1ZX',
      limit: 20,
      maxPages: 1
    })) as { ok: boolean }
    expect(recRes.ok).toBe(true)

    // Step 2: resume (extracts numeric userId=76231308 & encryptGeekId into TalentPoolStore AND enriches BOSS card cache)
    const resumeRes = (await registry.invokeTool('recruit_channel_resume', {
      platform: 'boss',
      candidateRef: 'sec_token_old_v1'
    })) as { ok: boolean; data: Record<string, unknown> }
    expect(resumeRes.ok).toBe(true)
    expect(resumeRes.data.uid).toBe('76231308')
    expect(resumeRes.data.candidateRef).toBe('sec_token_old_v1')
    expect(resumeRes.data.encryptGeekId).toBe('88fa5140ae87587c0HJ42Ny-EFo~')

    expect((await talentPoolStore.hasVerifiedFullOnlineResume('boss', '76231308')).hasFullResume).toBe(true)
    expect(
      (await talentPoolStore.hasVerifiedFullOnlineResume('boss', '88fa5140ae87587c0HJ42Ny-EFo~'))
        .hasFullResume
    ).toBe(true)
    expect(
      (await talentPoolStore.hasVerifiedFullOnlineResume('boss', 'sec_token_old_v1')).hasFullResume
    ).toBe(true)

    // Step 3a: Dry-run / preflight via native tool (passes --preflight, no --execute)
    const preflightRes = (await registry.invokeTool('recruit_channel_greet', {
      platform: 'boss',
      execute: false,
      preflight: true,
      securityId: 'sec_token_old_v1',
      message: '汪师傅您好，看到您的立加调机经验非常契合，方便发一份附件简历吗？'
    })) as { ok: boolean }
    expect(preflightRes.ok).toBe(true)
    const preflightCall = cliInvocations.at(-1)!
    expect(preflightCall.subcommand).toBe('greet')
    expect(preflightCall.args).toContain('--preflight')
    expect(preflightCall.args).not.toContain('--execute')
    expect(preflightCall.inputPayload).toMatchObject({
      source: 'recommend',
      jobName: '加工中心调试员',
      template: '汪师傅您好，看到您的立加调机经验非常契合，方便发一份附件简历吗？',
      candidate: {
        uid: '76231308',
        geekId: '76231308',
        securityId: 'sec_token_old_v1',
        encryptJobId: '6bf0a04798f447c10n173Nm1E1ZX',
        expectId: 'exp_wangzheng_001',
        geekSource: 0
      }
    })

    // Step 3b: Execute greet with JSON-stringified `input` AND a ROTATED securityId token (reproducing Item #178!)
    const rotatedGreetRes = (await registry.invokeTool('recruit_channel_greet', {
      platform: 'boss',
      execute: true,
      requestId: 'boss-greet-76231308-20261211',
      input: JSON.stringify({
        source: 'recommend',
        jobName: '加工中心调试员',
        template: '汪师傅您好，我们在合肥蜀山区招加工中心调试员，期待交流～',
        candidate: {
          uid: 'sec_token_rotated_v2', // even if model put token in uid while passing userId!
          userId: 76231308,
          securityId: 'sec_token_rotated_v2',
          encryptJobId: '6bf0a04798f447c10n173Nm1E1ZX',
          expectId: 'exp_wangzheng_002',
          geekSource: 0
        }
      })
    })) as { ok: boolean }
    expect(rotatedGreetRes.ok).toBe(true)
    const execGreetCall = cliInvocations.at(-1)!
    expect(execGreetCall.subcommand).toBe('greet')
    expect(execGreetCall.args).toContain('--execute')
    expect(execGreetCall.args).toContain('--request-id')
    expect(execGreetCall.args).toContain('boss-greet-76231308-20261211')
    // Must normalize numeric geekId & uid so greeting-http.mjs never hits "推荐卡缺少可核验UID"
    expect(execGreetCall.inputPayload).toMatchObject({
      source: 'recommend',
      jobName: '加工中心调试员',
      template: '汪师傅您好，我们在合肥蜀山区招加工中心调试员，期待交流～',
      candidate: {
        uid: '76231308',
        geekId: '76231308',
        securityId: 'sec_token_rotated_v2',
        encryptJobId: '6bf0a04798f447c10n173Nm1E1ZX',
        expectId: 'exp_wangzheng_002',
        geekSource: 0
      }
    })

    // Step 3c: Search greet strips `template`/`message` and preserves `searchChatBudgetRemaining`
    const searchGreetRes = (await registry.invokeTool('recruit_channel_greet', {
      platform: 'boss',
      execute: true,
      requestId: 'boss-search-greet-76231308',
      source: 'search',
      searchChatBudgetRemaining: 5,
      message: 'should be stripped for search source',
      candidate: {
        uid: '76231308',
        securityId: 'sec_token_search_v3',
        encryptJobId: '6bf0a04798f447c10n173Nm1E1ZX',
        searchChatCardCostCount: 1
      }
    })) as { ok: boolean }
    expect(searchGreetRes.ok).toBe(true)
    const searchGreetCall = cliInvocations.at(-1)!
    expect(searchGreetCall.inputPayload).toMatchObject({
      source: 'search',
      searchChatBudgetRemaining: 5,
      candidate: {
        uid: '76231308',
        geekId: '76231308',
        securityId: 'sec_token_search_v3',
        encryptJobId: '6bf0a04798f447c10n173Nm1E1ZX',
        searchChatCardCostCount: 1
      }
    })
    expect(searchGreetCall.inputPayload).not.toHaveProperty('template')
    expect(searchGreetCall.inputPayload).not.toHaveProperty('message')

    // Step 3d: Guard C MUST still block an unarchived candidate
    await expect(
      registry.invokeTool('recruit_channel_greet', {
        platform: 'boss',
        execute: true,
        requestId: 'boss-greet-unarchived',
        source: 'recommend',
        candidate: {
          uid: '99999999',
          securityId: 'sec_unarchived',
          encryptJobId: '6bf0a04798f447c10n173Nm1E1ZX',
          expectId: 'exp_999',
          geekSource: 0
        },
        jobName: '加工中心调试员',
        template: '你好'
      })
    ).rejects.toMatchObject({
      name: 'PreExecuteGuardBlockedError',
      code: 'BOSS_FULL_RESUME_REQUIRED_BEFORE_GREET'
    })

    // Step 3e: Validate generated payloads against the REAL recruit-boss.mjs `preparePlan` parser (zero network!)
    const realPreparePlan = await loadRealBossPreparePlan()
    if (realPreparePlan) {
      const recPlan = realPreparePlan(
        'greet',
        {
          account: 'default',
          'expected-user-id': '113136423',
          execute: true,
          'request-id': 'boss-greet-76231308-20261211'
        },
        execGreetCall.inputPayload!
      )
      expect(recPlan.operation).toBe('greet')
      expect(recPlan.mode).toBe('execute')
      expect(recPlan.payload.source).toBe('recommend')

      const searchPlan = realPreparePlan(
        'greet',
        {
          account: 'default',
          'expected-user-id': '113136423',
          execute: true,
          'request-id': 'boss-search-greet-76231308'
        },
        searchGreetCall.inputPayload!
      )
      expect(searchPlan.operation).toBe('greet')
      expect(searchPlan.payload.source).toBe('search')
    }
  })

  it('BOSS request_attachment, send, history, and download accept JSON-stringified input, top-level params, and cold/warm cache cleanly + pass real preparePlan', async () => {
    const dir = await makeTempDir()
    const configStore = new ConfigStore({ hrWorkspace: path.join(dir, 'workbench') })
    const talentPoolStore = new TalentPoolStore({ configStore })
    const captureBatchStore = new CaptureBatchStore({ configStore, talentPoolStore })

    const cliInvocations: Array<{
      subcommand: string
      args: string[]
      inputPayload: Record<string, unknown> | null
    }> = []

    const cliRunner = new NodeCliRunner({
      recruitingSkillsPath: '/tmp/mock-skills',
      hrWorkspace: path.join(dir, 'workbench'),
      executor: async ({ args }) => {
        const sub = args[1] ?? ''
        const inIdx = args.indexOf('--input')
        const inputPayload =
          inIdx >= 0
            ? (JSON.parse(await fs.readFile(args[inIdx + 1]!, 'utf8')) as Record<string, unknown>)
            : null
        cliInvocations.push({ subcommand: sub, args: [...args], inputPayload })

        if (sub === 'whoami') {
          return {
            exitCode: 0,
            stdout: JSON.stringify({ ok: true, data: { accountName: '国仪BOSS', accountId: '113136423' } }),
            stderr: ''
          }
        }
        if (sub === 'conversations') {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              ok: true,
              data: {
                conversations: [
                  {
                    uid: '76231308',
                    friendId: '76231308',
                    securityId: 'sec_conv_live_76231308',
                    friendSource: 0,
                    name: '汪正'
                  }
                ]
              }
            }),
            stderr: ''
          }
        }
        return {
          exitCode: 0,
          stdout: JSON.stringify({ ok: true, data: { outcome: 'success', messages: [] } }),
          stderr: ''
        }
      }
    })

    const coordinator = new ChannelSessionCoordinator({
      sleep: async () => undefined,
      liepinSessionPath: path.join(dir, 'liepin.json'),
      platformSessionPaths: { boss: path.join(dir, 'boss.json') },
      hrWorkspace: path.join(dir, 'workbench'),
      protocolClients: { boss: cliRunner }
    })
    await coordinator.syncFromBrowserSnapshot('boss', VALID_BOSS_SNAPSHOT)

    const registry = createRecruitingToolRegistry({
      cliRunner,
      coordinator,
      configStore,
      talentPoolStore,
      captureBatchStore
    })

    // 1. Cold-cache flat top-level `request_attachment` MUST construct `{ candidate: { uid, securityId, friendSource } }`
    const reqColdRes = (await registry.invokeTool('recruit_channel_request_attachment', {
      platform: 'boss',
      execute: true,
      requestId: 'boss-attach-cold-1',
      uid: '76231308',
      securityId: 'sec_explicit_76231308',
      friendSource: 0
    })) as { ok: boolean }
    expect(reqColdRes.ok).toBe(true)
    const coldAttachCall = cliInvocations.find((c) => c.subcommand === 'request-attachment')!
    expect(coldAttachCall.args).toContain('--execute')
    expect(coldAttachCall.args).toContain('--request-id')
    expect(coldAttachCall.args).toContain('boss-attach-cold-1')
    expect(coldAttachCall.inputPayload).toEqual({
      candidate: {
        uid: '76231308',
        securityId: 'sec_explicit_76231308',
        friendSource: 0
      }
    })

    // 2. Warm conversations cache + JSON-stringified `input: "{\"uid\": \"76231308\"}"` (exact agent-1 step 26 call!)
    await registry.invokeTool('recruit_channel_conversations', {
      platform: 'boss',
      pageSize: 20
    })
    const reqStringRes = (await registry.invokeTool('recruit_channel_request_attachment', {
      platform: 'boss',
      execute: true,
      requestId: 'boss-attach-76231308-20261211',
      input: '{"uid": "76231308"}'
    })) as { ok: boolean }
    expect(reqStringRes.ok).toBe(true)
    const warmAttachCall = cliInvocations.filter((c) => c.subcommand === 'request-attachment').at(-1)!
    expect(warmAttachCall.inputPayload).toMatchObject({
      candidate: {
        uid: '76231308',
        securityId: 'sec_conv_live_76231308',
        friendSource: 0
      }
    })

    // 3. `recruit_channel_send` with JSON-stringified input AND top-level convenience fields
    const sendRes = (await registry.invokeTool('recruit_channel_send', {
      platform: 'boss',
      execute: true,
      requestId: 'boss-send-76231308-1',
      input: JSON.stringify({
        uid: '76231308',
        friendSource: 0,
        text: '您好，方便发一份PDF附件简历吗？'
      })
    })) as { ok: boolean }
    expect(sendRes.ok).toBe(true)
    const sendCall = cliInvocations.filter((c) => c.subcommand === 'send').at(-1)!
    expect(sendCall.inputPayload).toEqual({
      conversation: {
        uid: '76231308',
        friendSource: 0
      },
      message: '您好，方便发一份PDF附件简历吗？'
    })

    // 4. `recruit_channel_history` & `recruit_channel_download` with JSON-stringified input + securityId lookup
    await registry.invokeTool('recruit_channel_history', {
      platform: 'boss',
      candidateRef: 'sec_conv_live_76231308',
      input: '{"friendSource": 0, "maxPages": 5}'
    })
    const histCall = cliInvocations.filter((c) => c.subcommand === 'history').at(-1)!
    expect(histCall.args).toContain('--uid')
    expect(histCall.args).toContain('76231308')
    expect(histCall.args).toContain('--src')
    expect(histCall.args).toContain('0')
    expect(histCall.args).toContain('--max-pages')
    expect(histCall.args).toContain('5')

    await registry.invokeTool('recruit_channel_download', {
      platform: 'boss',
      candidateRef: 'sec_conv_live_76231308',
      execute: true,
      input: '{"friendSource": 0, "attachmentIndex": 0}'
    })
    const dlCall = cliInvocations.filter((c) => c.subcommand === 'download').at(-1)!
    expect(dlCall.args).toContain('--uid')
    expect(dlCall.args).toContain('76231308')
    expect(dlCall.args).toContain('--src')
    expect(dlCall.args).toContain('0')
    expect(dlCall.args).not.toContain('--input')

    // 5. Real BOSS `preparePlan` validates both `request-attachment` and `send-message` payloads cleanly
    const realPreparePlan = await loadRealBossPreparePlan()
    if (realPreparePlan) {
      const attachPlan = realPreparePlan(
        'request-attachment',
        {
          account: 'default',
          'expected-user-id': '113136423',
          execute: true,
          'request-id': 'boss-attach-76231308-20261211'
        },
        warmAttachCall.inputPayload!
      )
      expect(attachPlan.operation).toBe('request-attachment')
      expect(attachPlan.mode).toBe('execute')

      const sendPlan = realPreparePlan(
        'send-message',
        {
          account: 'default',
          'expected-user-id': '113136423',
          execute: true,
          'request-id': 'boss-send-76231308-1'
        },
        sendCall.inputPayload!
      )
      expect(sendPlan.operation).toBe('send-message')
      expect(sendPlan.mode).toBe('execute')
    }
  })

  it('legacy BOSS archived profile (ephemeral securityId saved as uid) is still recognized by numeric userId / encryptGeekId in Guard C', async () => {
    const dir = await makeTempDir()
    const configStore = new ConfigStore({ hrWorkspace: path.join(dir, 'workbench') })
    const talentPoolStore = new TalentPoolStore({ configStore })

    // Simulate a legacy pre-fix BOSS archive where profile.uid = old securityId token and candidateId = null
    const rootDir = path.join(dir, 'workbench', '.workbench', 'talent-pool')
    const candDirName = 'boss_old_token_legacy_123'
    const candDir = path.join(rootDir, 'candidates', candDirName)
    await fs.mkdir(candDir, { recursive: true })
    await fs.writeFile(
      path.join(rootDir, 'index.json'),
      JSON.stringify({
        schemaVersion: 1,
        updatedAt: '2026-12-11T00:00:00.000Z',
        entries: {
          'boss:old_sec_token_legacy': {
            uid: 'old_sec_token_legacy',
            platform: 'boss',
            dirName: candDirName,
            name: '赵鹏',
            candidateRef: 'old_sec_token_legacy',
            candidateId: null,
            resumeId: null,
            hasOriginalResume: true,
            originalResumeCharCount: 420,
            hasVerifiedAttachment: false,
            updatedAt: '2026-12-11T00:00:00.000Z'
          }
        }
      })
    )
    await fs.writeFile(
      path.join(candDir, 'profile.json'),
      JSON.stringify({
        schemaVersion: 1,
        uid: 'old_sec_token_legacy',
        platform: 'boss',
        candidateRef: 'old_sec_token_legacy',
        candidateId: null,
        resumeId: null,
        name: '赵鹏',
        hasOriginalResume: true,
        originalResumeCharCount: 420,
        attachment: { kind: 'none', verified: false, localPath: null, sha256: null, filename: null },
        updatedAt: '2026-12-11T00:00:00.000Z'
      })
    )
    await fs.writeFile(
      path.join(candDir, 'original-resume.json'),
      JSON.stringify({
        schemaVersion: 1,
        uid: 'old_sec_token_legacy',
        platform: 'boss',
        candidateRef: 'old_sec_token_legacy',
        charCount: 420,
        resumeDetailVo: {
          resume: {
            geekBaseInfo: {
              userId: 582189878,
              encryptGeekId: 'af10c97d4c4bbf450nx42tW0GFVY',
              geekSource: 0,
              name: '赵鹏'
            }
          }
        }
      })
    )

    expect((await talentPoolStore.hasVerifiedFullOnlineResume('boss', '582189878')).hasFullResume).toBe(
      true
    )
    expect(
      (await talentPoolStore.hasVerifiedFullOnlineResume('boss', 'af10c97d4c4bbf450nx42tW0GFVY'))
        .hasFullResume
    ).toBe(true)
  })

  it('DSH tool specs declare strict object schemas with additionalProperties:true and maintain Liepin/Zhilian/51job parity', async () => {
    const dir = await makeTempDir()
    const capturedByPlatform: Record<string, Record<string, unknown> | null> = {}

    const cliExecutor = async ({ args }: { args: string[] }) => {
      const sub = args[1] ?? ''
      if (sub === 'whoami') {
        return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: { accountId: 'acc-1' } }), stderr: '' }
      }
      const inIdx = args.indexOf('--input')
      const payload =
        inIdx >= 0
          ? (JSON.parse(await fs.readFile(args[inIdx + 1]!, 'utf8')) as Record<string, unknown>)
          : null
      const bin = args[0] ?? ''
      const plat = bin.includes('liepin')
        ? 'liepin'
        : bin.includes('zhilian')
          ? 'zhilian'
          : bin.includes('51job')
            ? '51job'
            : 'boss'
      if (sub === 'greet' && payload) {
        capturedByPlatform[plat] = payload
      }
      return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: { ok: true } }), stderr: '' }
    }

    const host = createRecruitingHostPlugin({
      hrWorkspace: path.join(dir, 'workbench'),
      recruitingSkillsPath: '/tmp/mock-skills',
      liepinSessionPath: path.join(dir, 'liepin.json'),
      platformSessionPaths: {
        boss: path.join(dir, 'boss.json'),
        zhilian: path.join(dir, 'zhilian.json'),
        '51job': path.join(dir, '51job.json')
      },
      skip51jobTokenExchange: true,
      cliExecutor
    })
    await host.coordinator.syncFromBrowserSnapshot('liepin', VALID_LIEPIN_SNAPSHOT)
    await host.coordinator.syncFromBrowserSnapshot('zhilian', VALID_ZHILIAN_SNAPSHOT)
    await host.coordinator.syncFromBrowserSnapshot('51job', VALID_51JOB_SNAPSHOT)

    const fallbackTools = createFallbackDshToolsModule()
    const specs = buildRecruitingDshToolSpecs(host, fallbackTools.ToolArgsError)

    for (const toolName of [
      'recruit_channel_greet',
      'recruit_channel_request_attachment',
      'recruit_channel_send',
      'recruit_channel_mark_read',
      'recruit_channel_history',
      'recruit_channel_download'
    ]) {
      const spec = specs.find((s) => s.name === toolName)
      expect(spec, `missing spec ${toolName}`).toBeDefined()
      expect(spec!.parameters.input).toMatchObject({
        type: 'object',
        additionalProperties: true
      })
      for (const prop of Object.values(spec!.parameters)) {
        expect(() => assertExplicitAdditionalProperties(prop)).not.toThrow()
      }
    }

    const greetSpec = specs.find((s) => s.name === 'recruit_channel_greet')!
    expect(greetSpec.parameters).toHaveProperty('source')
    expect(greetSpec.parameters).toHaveProperty('candidate')
    expect(greetSpec.parameters).toHaveProperty('uid')
    expect(greetSpec.parameters).toHaveProperty('securityId')
    expect(greetSpec.parameters).toHaveProperty('expectId')
    expect(greetSpec.parameters).toHaveProperty('encryptJobId')
    expect(greetSpec.parameters).toHaveProperty('preflight')

    // Parity dry-run on Liepin, Zhilian, and 51job using top-level convenience params + JSON-stringified input
    for (const plat of ['liepin', 'zhilian', '51job'] as const) {
      const res = (await host.toolRegistry.invokeTool('recruit_channel_greet', {
        platform: plat,
        execute: false,
        candidateRef: `ref_${plat}_1`,
        jobId: `job_${plat}_1`,
        greetingText: '您好，欢迎了解我们团队岗位。'
      })) as { ok: boolean }
      expect(res.ok).toBe(true)
      expect(capturedByPlatform[plat]).toBeTruthy()
    }

    // Also test DSH tool `execute()` directly with JSON-stringified `input` (reproducing exact DSH ToolArgsError path!)
    await host.coordinator.syncFromBrowserSnapshot('boss', VALID_BOSS_SNAPSHOT)
    const dshReqAttachSpec = specs.find((s) => s.name === 'recruit_channel_request_attachment')!
    const dshReqRes = (await dshReqAttachSpec.execute(
      {
        platform: 'boss',
        execute: false,
        input: '{"uid": "76231308", "securityId": "sec_dsh_1", "friendSource": 0}'
      },
      {
        callId: 'call_dsh_attach_1',
        name: 'recruit_channel_request_attachment',
        arguments: {},
        signal: new AbortController().signal
      }
    )) as Record<string, unknown>
    expect(dshReqRes.ok).toBe(true)

    // Also verify PreExecuteGuardBlockedError export & type safety remains intact
    expect(PreExecuteGuardBlockedError).toBeDefined()
  })
})

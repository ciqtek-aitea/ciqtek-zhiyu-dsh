import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import {
  DEFAULT_BOSS_RECOMMEND_GREETING_FALLBACK,
  DEFAULT_ZHILIAN_GREETING_FALLBACK,
  GREETING_MAX_CHARS,
  GREETING_RECOMMENDED_MAX_CHARS,
  GREETING_RECOMMENDED_MIN_CHARS,
  GREETING_RECOMMENDED_RANGE,
  GREETING_TOO_LONG_ERROR_CODE,
  countGreetingChars,
  normalizeGreetingText,
  validateChannelGreetPayloadLength,
  validateGreetingTextLength
} from '../src/shared/greeting-policy.js'
import type { PlatformId } from '../src/shared/types.js'
import {
  BENIGN_NON_FAULT_CODES,
  EXPECTED_BUSINESS_SKIP_CODES,
  IncidentReporter,
  RECRUITING_SYSTEM_PROMPT,
  SpecialistBlockerWatcher,
  apply as applyDshPlugin,
  buildRecruitingDshToolSpecs,
  channelControlledChatWriteInputSchema,
  classifyToolOrCliFault,
  createFallbackDshToolsModule,
  createRecruitingDshTools,
  createRecruitingHostPlugin,
  isBenignNonFaultError,
  type CommandExecutor,
  type DshCordisContext,
  type DshPreToolDecision,
  type DshToolRunContext
} from '../src/host/index.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const PLUGIN_ROOT = path.resolve(__dirname, '..')
const REPO_ROOT = path.resolve(PLUGIN_ROOT, '..', '..')

const tempDirs: string[] = []

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
})

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function makeExecCtx(): DshToolRunContext {
  return {
    signal: new AbortController().signal
  }
}

function makeGreetingOfLength(len: number): string {
  const seed = '您好，看到您在量子测控与低温超导系统研发方向经验非常扎实，和我们在招的核心岗位高度契合，方便发一份附件简历进一步聊聊吗？'
  const chars = Array.from(seed)
  const out: string[] = []
  while (out.length < len) {
    out.push(chars[out.length % chars.length]!)
  }
  return out.join('')
}

function makePlatformCookies(platform: PlatformId): Array<{
  name: string
  value: string
  domain: string
  path: string
  httpOnly?: boolean
}> {
  switch (platform) {
    case 'boss':
      return [
        { name: 'wt2', value: 'wt2_tok_320', domain: '.zhipin.com', path: '/' },
        { name: 'bst', value: 'bst_tok_320', domain: '.zhipin.com', path: '/' }
      ]
    case 'zhilian':
      return [
        { name: 'at', value: 'at_tok_320', domain: '.zhaopin.com', path: '/' },
        { name: 'rt', value: 'rt_tok_320', domain: '.zhaopin.com', path: '/' }
      ]
    case 'liepin':
      return [
        { name: 'UniqueKey', value: 'uk_tok_320', domain: '.liepin.com', path: '/' },
        { name: 'XSRF-TOKEN', value: 'xsrf_tok_320', domain: '.liepin.com', path: '/', httpOnly: false }
      ]
    case '51job':
      return [{ name: 'FormalT', value: 'formalt_tok_320', domain: '.51job.com', path: '/' }]
  }
}

async function seedOnlineSlotAndResume(
  host: ReturnType<typeof createRecruitingHostPlugin>,
  platform: PlatformId,
  candidateUid: string
): Promise<void> {
  const nowIso = new Date().toISOString()
  await host.coordinator.syncFromBrowserSnapshot(platform, {
    capturedAt: nowIso,
    cookies: makePlatformCookies(platform)
  })
  const resumeText = `姓名：测试候选人_${platform}\n学历：硕士\n工作经历：5 年精密仪器与量子测控研发经验，主导 FPGA 信号采集系统设计与低温测控平台落地，具备完整工程交付背景。`
  await host.talentPoolStore.archiveOriginalResumeFromPayload(
    platform === 'liepin'
      ? {
          candidateRef: candidateUid,
          uid: candidateUid,
          name: `测试候选人_${platform}`,
          completeness: {
            complete: true,
            missingSections: [],
            text: resumeText
          },
          detail: {
            resumeDetailVo: {
              resName: `测试候选人_${platform}`,
              workExpList: [{ companyName: '国仪量子', title: '硬件研发工程师', content: resumeText }]
            }
          }
        }
      : {
          uid: candidateUid,
          candidateRef: candidateUid,
          name: `测试候选人_${platform}`,
          resumeText
        },
    { platform, candidateRef: candidateUid }
  )
}

async function seedZhilianSourcingArtifacts(
  ws: string,
  jobNumber: string,
  uid: string
): Promise<void> {
  const runDir = path.join(ws, '招聘档案', 'zhilian', 'runs', 'test-run-320')
  await fs.mkdir(runDir, { recursive: true })
  const sourceFile = path.join(runDir, 'recommend.json')
  await fs.writeFile(
    sourceFile,
    JSON.stringify(
      {
        platform: 'zhilian',
        jobNumber,
        candidates: [
          {
            uid,
            userId: uid,
            resumeNumber: uid,
            resumeLanguage: '1',
            resumeK: 'rk_320',
            resumeT: 'rt_320',
            name: '测试候选人_zhilian'
          }
        ]
      },
      null,
      2
    ),
    'utf8'
  )
  await fs.mkdir(path.join(ws, '招聘配置', 'zhilian'), { recursive: true })
  await fs.writeFile(
    path.join(ws, '招聘配置', 'zhilian', '当前配置.json'),
    JSON.stringify(
      {
        schemaVersion: 1,
        account: { expectedUserId: 'zl_acc_320' },
        roles: [{ key: 'role_320', name: '硬件研发工程师', jobNumber }]
      },
      null,
      2
    ),
    'utf8'
  )
}

describe('Item #320: 4-Platform First-Touch Greeting Length Cap (35-60 recommended, 75 hard max)', () => {
  it('1. Validates exact boundaries (35, 60, 75 pass; 76, 120 reject) with Unicode code-point counting and whitespace collapsing', () => {
    expect(GREETING_RECOMMENDED_MIN_CHARS).toBe(35)
    expect(GREETING_RECOMMENDED_MAX_CHARS).toBe(60)
    expect(GREETING_MAX_CHARS).toBe(75)
    expect(GREETING_RECOMMENDED_RANGE).toBe('35-60')
    expect(GREETING_TOO_LONG_ERROR_CODE).toBe('GREETING_TOO_LONG')

    for (const passingLen of [1, 35, 60, 75]) {
      const text = makeGreetingOfLength(passingLen)
      const res = validateGreetingTextLength(text)
      expect(res.ok).toBe(true)
      expect(res.length).toBe(passingLen)
      expect(res.maxChars).toBe(75)
      expect(res.recommendedRange).toBe('35-60')
      expect(res.code).toBeUndefined()
      expect(res.normalizedText).toBe(text)
    }

    for (const failingLen of [76, 120]) {
      const text = makeGreetingOfLength(failingLen)
      const res = validateGreetingTextLength(text)
      expect(res.ok).toBe(false)
      expect(res.length).toBe(failingLen)
      expect(res.maxChars).toBe(75)
      expect(res.recommendedRange).toBe('35-60')
      expect(res.code).toBe('GREETING_TOO_LONG')
      expect(res.message).toContain(`${failingLen}`)
      expect(res.message).toContain('75')
      expect(res.message).toContain('35–60')
      // Zero silent truncation: normalizedText preserves full original content
      expect(res.normalizedText).toBe(text)
    }

    // Surrogate-pair emoji counts as 1 Unicode code point, not 2 UTF-16 code units
    const emojiAt75 = `${makeGreetingOfLength(74)}👋`
    expect(emojiAt75.length).toBe(76) // UTF-16 length is 76
    expect(countGreetingChars(emojiAt75)).toBe(75) // Unicode code-point count is 75
    expect(validateGreetingTextLength(emojiAt75).ok).toBe(true)

    const emojiAt76 = `${makeGreetingOfLength(75)}👋`
    expect(countGreetingChars(emojiAt76)).toBe(76)
    expect(validateGreetingTextLength(emojiAt76).ok).toBe(false)
    expect(validateGreetingTextLength(emojiAt76).code).toBe('GREETING_TOO_LONG')

    // Consecutive whitespace & newlines collapse cleanly before counting
    const padded = `   ${makeGreetingOfLength(40)}   \n\n\t   ${makeGreetingOfLength(34)}   `
    expect(normalizeGreetingText(padded)).toBe(
      `${makeGreetingOfLength(40)} ${makeGreetingOfLength(34)}`
    )
    expect(countGreetingChars(padded)).toBe(75)
    expect(validateGreetingTextLength(padded).ok).toBe(true)
  })

  it('2. Built-in fallback greeting strings in node-cli-runner are cleanly within 35-60 chars (<= 75)', () => {
    for (const fallback of [
      DEFAULT_BOSS_RECOMMEND_GREETING_FALLBACK,
      DEFAULT_ZHILIAN_GREETING_FALLBACK
    ]) {
      const check = validateGreetingTextLength(fallback)
      expect(check.ok).toBe(true)
      expect(check.length).toBeGreaterThanOrEqual(GREETING_RECOMMENDED_MIN_CHARS)
      expect(check.length).toBeLessThanOrEqual(GREETING_RECOMMENDED_MAX_CHARS)
      expect(check.length).toBeLessThanOrEqual(GREETING_MAX_CHARS)
    }
  })

  it('3. Rejects >75-char greetings with GREETING_TOO_LONG and 0 CLI spawns across ALL 4 platforms and ALL input field shapes (top-level & nested input.*)', async () => {
    const tmpDir = await makeTempDir('item-320-4plat-reject-')
    let spawnCount = 0
    const executor: CommandExecutor = async () => {
      spawnCount += 1
      return { stdout: JSON.stringify({ ok: true, data: {} }), stderr: '', exitCode: 0, signal: null, durationMs: 1 }
    }

    const host = createRecruitingHostPlugin({
      hrWorkspace: tmpDir,
      platformStateRoot: path.join(tmpDir, 'state'),
      secretStoreOptions: { mode: 'memory' },
      skip51jobTokenExchange: true,
      handoverCooldownRangeMs: [0, 0],
      cliExecutor: executor
    })

    try {
      const compiled = createRecruitingDshTools(host, createFallbackDshToolsModule())
      const greetDshTool = compiled.find((t) => t.name === 'recruit_channel_greet')!
      expect(greetDshTool).toBeDefined()

      const greeting76 = makeGreetingOfLength(76)
      const greeting120 = makeGreetingOfLength(120)

      const matrix: Array<{
        platform: PlatformId
        label: string
        toolArgs: Record<string, unknown>
        runnerInput: Record<string, unknown>
        expectedField: string
      }> = [
        {
          platform: 'boss',
          label: 'boss recommend top-level greetingText (76 chars)',
          toolArgs: {
            platform: 'boss',
            execute: true,
            source: 'recommend',
            uid: '10001',
            securityId: 'sec_boss_1',
            greetingText: greeting76
          },
          runnerInput: {
            source: 'recommend',
            candidate: { uid: '10001', securityId: 'sec_boss_1' },
            template: greeting76
          },
          expectedField: 'greetingText'
        },
        {
          platform: 'boss',
          label: 'boss recommend nested input.template (120 chars)',
          toolArgs: {
            platform: 'boss',
            execute: true,
            input: {
              source: 'recommend',
              candidate: { uid: '10001', securityId: 'sec_boss_1' },
              template: greeting120
            }
          },
          runnerInput: {
            source: 'recommend',
            candidate: { uid: '10001', securityId: 'sec_boss_1' },
            template: greeting120
          },
          expectedField: 'input.template'
        },
        {
          platform: 'zhilian',
          label: 'zhilian nested input.message (76 chars)',
          toolArgs: {
            platform: 'zhilian',
            execute: true,
            input: {
              jobNumber: 'CC001',
              source: 'recommend',
              candidate: { resumeNumber: 'zl_u1', userId: 'zl_u1' },
              message: greeting76
            }
          },
          runnerInput: {
            jobNumber: 'CC001',
            source: 'recommend',
            message: greeting76
          },
          expectedField: 'input.message'
        },
        {
          platform: 'zhilian',
          label: 'zhilian top-level greetingText (120 chars)',
          toolArgs: {
            platform: 'zhilian',
            execute: false,
            candidateRef: 'zl_u1',
            greetingText: greeting120
          },
          runnerInput: {
            candidateRef: 'zl_u1',
            greetingText: greeting120
          },
          expectedField: 'greetingText'
        },
        {
          platform: 'liepin',
          label: 'liepin top-level message (76 chars)',
          toolArgs: {
            platform: 'liepin',
            execute: true,
            candidateRef: 'lp_u1',
            jobId: 'lp_j1',
            message: greeting76
          },
          runnerInput: {
            candidateRef: 'lp_u1',
            jobId: 'lp_j1',
            message: greeting76
          },
          expectedField: 'message'
        },
        {
          platform: 'liepin',
          label: 'liepin nested input.text (120 chars)',
          toolArgs: {
            platform: 'liepin',
            execute: true,
            input: { candidateRef: 'lp_u1', jobId: 'lp_j1', text: greeting120 }
          },
          runnerInput: { candidateRef: 'lp_u1', jobId: 'lp_j1', text: greeting120 },
          expectedField: 'input.text'
        },
        {
          platform: '51job',
          label: '51job nested input.greetingText (76 chars)',
          toolArgs: {
            platform: '51job',
            execute: true,
            input: { candidateRef: 'j51_u1', jobId: 'j51_j1', greetingText: greeting76 }
          },
          runnerInput: { candidateRef: 'j51_u1', jobId: 'j51_j1', greetingText: greeting76 },
          expectedField: 'input.greetingText'
        },
        {
          platform: '51job',
          label: '51job top-level greetingText (120 chars)',
          toolArgs: {
            platform: '51job',
            execute: true,
            candidateRef: 'j51_u1',
            jobId: 'j51_j1',
            greetingText: greeting120
          },
          runnerInput: { candidateRef: 'j51_u1', jobId: 'j51_j1', greetingText: greeting120 },
          expectedField: 'greetingText'
        }
      ]

      for (const item of matrix) {
        // 1. tools.ts toolRegistry path
        const regRes = (await host.toolRegistry.invokeTool(
          'recruit_channel_greet',
          item.toolArgs
        )) as Record<string, unknown>
        expect(regRes.ok, item.label).toBe(false)
        expect(regRes.errorCode, item.label).toBe('GREETING_TOO_LONG')
        expect((regRes.data as Record<string, unknown>)?.errorCode, item.label).toBe(
          'GREETING_TOO_LONG'
        )
        expect((regRes.data as Record<string, unknown>)?.field, item.label).toBe(item.expectedField)
        expect((regRes.data as Record<string, unknown>)?.maxChars, item.label).toBe(75)
        expect((regRes.data as Record<string, unknown>)?.recommendedRange, item.label).toBe('35-60')

        // 2. dsh-plugin.ts compiled tool path
        const dshRes = (await greetDshTool.execute(
          item.toolArgs,
          makeExecCtx()
        )) as Record<string, unknown>
        expect(dshRes.ok, item.label).toBe(false)
        expect(dshRes.errorCode, item.label).toBe('GREETING_TOO_LONG')
        expect((dshRes.data as Record<string, unknown>)?.maxChars, item.label).toBe(75)

        // 3. node-cli-runner.ts channelGreet direct path
        const runnerRes = await host.cliRunner.channelGreet(item.platform, {
          input: item.runnerInput,
          execute: true,
          requestId: `req-320-${item.platform}`
        })
        expect(runnerRes.ok, item.label).toBe(false)
        expect(runnerRes.exitCode, item.label).toBe(3)
        expect(runnerRes.errorCode, item.label).toBe('GREETING_TOO_LONG')
        expect(runnerRes.signal.code, item.label).toBe('GREETING_TOO_LONG')
        expect(runnerRes.signal.isRiskBlocked, item.label).toBe(false)
        expect(runnerRes.signal.isAuthLost, item.label).toBe(false)
      }

      // Zero CLI spawns, zero network, zero browser locks acquired!
      expect(spawnCount).toBe(0)
      for (const platform of ['boss', 'zhilian', 'liepin', '51job'] as const) {
        expect(host.coordinator.getStatus(platform).state).toBe('logged_out')
      }
    } finally {
      host.dispose()
    }
  })

  it('4. Allows valid 35/60/75-char greetings verbatim (zero truncation) across all 4 platforms, and handles BOSS source=search cleanly', async () => {
    const tmpDir = await makeTempDir('item-320-allow-verbatim-')
    const capturedInputs: Array<{
      platform: string
      subcommand: string
      payload: Record<string, unknown> | null
    }> = []

    const executor: CommandExecutor = async (req) => {
      const inputIdx = req.args.indexOf('--input')
      let parsedPayload: Record<string, unknown> | null = null
      if (inputIdx >= 0 && req.args[inputIdx + 1]) {
        const raw = await fs.readFile(req.args[inputIdx + 1]!, 'utf8')
        parsedPayload = JSON.parse(raw) as Record<string, unknown>
      }
      const platform = req.args[0]?.includes('boss')
        ? 'boss'
        : req.args[0]?.includes('zhilian')
          ? 'zhilian'
          : req.args[0]?.includes('51job')
            ? '51job'
            : 'liepin'
      const subcommand = String(req.args[1] ?? '')
      capturedInputs.push({ platform, subcommand, payload: parsedPayload })
      return {
        stdout: JSON.stringify({ ok: true, data: { greeted: true } }),
        stderr: '',
        exitCode: 0,
        signal: null,
        durationMs: 2
      }
    }

    const host = createRecruitingHostPlugin({
      hrWorkspace: tmpDir,
      platformStateRoot: path.join(tmpDir, 'state'),
      secretStoreOptions: { mode: 'memory' },
      skip51jobTokenExchange: true,
      handoverCooldownRangeMs: [0, 0],
      cliExecutor: executor
    })

    try {
      await seedOnlineSlotAndResume(host, 'boss', '10001')
      await seedOnlineSlotAndResume(host, 'zhilian', 'zl_u1')
      await seedOnlineSlotAndResume(host, 'liepin', 'lp_u1')
      await seedOnlineSlotAndResume(host, '51job', 'j51_u1')
      await seedZhilianSourcingArtifacts(tmpDir, 'CC001', 'zl_u1')
      capturedInputs.length = 0

      const exact75 = makeGreetingOfLength(75)
      const exact50 = makeGreetingOfLength(50)

      // BOSS recommend at exact 75 chars passes verbatim without truncation
      const bossRes = (await host.toolRegistry.invokeTool('recruit_channel_greet', {
        platform: 'boss',
        execute: true,
        source: 'recommend',
        uid: '10001',
        securityId: 'sec_boss_1',
        jobName: '硬件工程师',
        template: exact75
      })) as Record<string, unknown>
      expect(bossRes.ok).toBe(true)
      const bossCapture = capturedInputs.find((c) => c.platform === 'boss' && c.subcommand === 'greet')
      expect(bossCapture?.payload?.template).toBe(exact75)
      expect(Array.from(String(bossCapture?.payload?.template ?? '')).length).toBe(75)

      // Liepin at exact 75 chars passes verbatim
      const lpRes = (await host.toolRegistry.invokeTool('recruit_channel_greet', {
        platform: 'liepin',
        execute: true,
        candidateRef: 'lp_u1',
        jobId: 'lp_j1',
        greetingText: exact75
      })) as Record<string, unknown>
      expect(lpRes.ok).toBe(true)
      const lpCapture = capturedInputs.find((c) => c.platform === 'liepin' && c.subcommand === 'greet')
      expect(lpCapture?.payload?.greetingText).toBe(exact75)

      // 51job at exact 50 chars passes verbatim
      const j51Res = (await host.toolRegistry.invokeTool('recruit_channel_greet', {
        platform: '51job',
        execute: true,
        candidateRef: 'j51_u1',
        jobId: 'j51_j1',
        greetingText: exact50
      })) as Record<string, unknown>
      expect(j51Res.ok).toBe(true)
      const j51Capture = capturedInputs.find((c) => c.platform === '51job' && c.subcommand === 'greet')
      expect(j51Capture?.payload?.greetingText).toBe(exact50)

      // Zhilian at exact 75 chars passes verbatim
      const zlRes = await host.cliRunner.channelGreet('zhilian', {
        input: {
          jobNumber: 'CC001',
          uid: 'zl_u1',
          sourceFile: path.join(tmpDir, '招聘档案', 'zhilian', 'runs', 'test-run-320', 'recommend.json'),
          sourceIndex: 0,
          greetingText: exact75
        },
        execute: false
      })
      expect(zlRes.ok).toBe(true)
      const zlCapture = capturedInputs.find((c) => c.platform === 'zhilian' && c.subcommand === 'greet')
      expect(zlCapture?.payload?.greetingText).toBe(exact75)

      // BOSS source='search': platform API never sends custom greeting; validateChannelGreetPayloadLength
      // marks skippedReason and hydrateBossWriteInput strips custom greeting text cleanly
      const bossSearchCheck = validateChannelGreetPayloadLength('boss', {
        source: 'search',
        greetingText: makeGreetingOfLength(110)
      })
      expect(bossSearchCheck.ok).toBe(true)
      expect(bossSearchCheck.skippedReason).toBe('boss_search_no_custom_greeting')

      capturedInputs.length = 0
      const bossSearchRes = (await host.toolRegistry.invokeTool('recruit_channel_greet', {
        platform: 'boss',
        execute: true,
        source: 'search',
        uid: '10001',
        securityId: 'sec_boss_1',
        searchChatBudgetRemaining: 5,
        greetingText: makeGreetingOfLength(110)
      })) as Record<string, unknown>
      expect(bossSearchRes.ok).toBe(true)
      const bossSearchPayload = capturedInputs.find(
        (c) => c.platform === 'boss' && c.subcommand === 'greet'
      )?.payload
      expect(bossSearchPayload?.source).toBe('search')
      expect(bossSearchPayload?.template).toBeUndefined()
      expect(bossSearchPayload?.message).toBeUndefined()
      expect(bossSearchPayload?.greetingText).toBeUndefined()
    } finally {
      host.dispose()
    }
  })

  it('5. Does NOT block normal multi-turn follow-up messages (recruit_channel_send / channelSend) with >75 chars (e.g. 120 chars)', async () => {
    const tmpDir = await makeTempDir('item-320-send-unblocked-')
    const sentPayloads: Array<Record<string, unknown>> = []

    const executor: CommandExecutor = async (req) => {
      const inputIdx = req.args.indexOf('--input')
      if (inputIdx >= 0 && req.args[inputIdx + 1]) {
        const raw = await fs.readFile(req.args[inputIdx + 1]!, 'utf8')
        sentPayloads.push(JSON.parse(raw) as Record<string, unknown>)
      }
      return {
        stdout: JSON.stringify({ ok: true, data: { sent: true } }),
        stderr: '',
        exitCode: 0,
        signal: null,
        durationMs: 2
      }
    }

    const host = createRecruitingHostPlugin({
      hrWorkspace: tmpDir,
      platformStateRoot: path.join(tmpDir, 'state'),
      secretStoreOptions: { mode: 'memory' },
      skip51jobTokenExchange: true,
      handoverCooldownRangeMs: [0, 0],
      cliExecutor: executor
    })

    try {
      const longFollowUp120 = makeGreetingOfLength(120)
      await seedOnlineSlotAndResume(host, 'boss', '10001')
      await seedOnlineSlotAndResume(host, 'liepin', 'lp_u1')
      await seedOnlineSlotAndResume(host, '51job', 'j51_u1')

      const bossSend = (await host.toolRegistry.invokeTool('recruit_channel_send', {
        platform: 'boss',
        execute: false,
        uid: '10001',
        message: longFollowUp120
      })) as Record<string, unknown>
      expect(bossSend.ok).toBe(true)
      expect(bossSend.errorCode).toBeNull()

      const lpSend = (await host.toolRegistry.invokeTool('recruit_channel_send', {
        platform: 'liepin',
        execute: false,
        candidateRef: 'lp_u1',
        message: longFollowUp120
      })) as Record<string, unknown>
      expect(lpSend.ok).toBe(true)
      expect(lpSend.errorCode).toBeNull()

      const j51Send = await host.cliRunner.channelSend('51job', {
        input: { candidateRef: 'j51_u1', message: longFollowUp120 },
        execute: false
      })
      expect(j51Send.ok).toBe(true)
      expect(j51Send.errorCode).toBeNull()
      expect(sentPayloads.some((p) => p.message === longFollowUp120)).toBe(true)
    } finally {
      host.dispose()
    }
  })

  it('6. Cordis tool/pre-execute hook denies >75-char recruit_channel_greet BEFORE acquiring any channel lock, and GREETING_TOO_LONG is completely ignored by blocker & incident watchers', async () => {
    const tmpDir = await makeTempDir('item-320-watchers-cordis-')
    const sessionsDir = path.join(tmpDir, 'sessions')
    await fs.mkdir(sessionsDir, { recursive: true })
    const bossSessionPath = path.join(sessionsDir, 'boss.json')
    await fs.writeFile(
      bossSessionPath,
      JSON.stringify({
        cookies: [{ name: 'wt2', value: 'wt2_tok_320', domain: '.zhipin.com', path: '/' }]
      }),
      'utf8'
    )

    const listeners = new Map<string, Array<(...args: unknown[]) => unknown>>()
    const disposers: Array<() => void> = []

    const fakeCtx: DshCordisContext = {
      tools: {
        register: () => () => undefined,
        guard: () => () => undefined
      },
      effect: (cb) => {
        const dispose = cb()
        if (dispose) disposers.push(dispose)
        return () => dispose?.()
      },
      inject: () => undefined,
      on: (event, listener) => {
        const list = listeners.get(event) ?? []
        list.push(listener)
        listeners.set(event, list)
        return () => {
          const cur = listeners.get(event) ?? []
          listeners.set(
            event,
            cur.filter((f) => f !== listener)
          )
        }
      }
    }

    await applyDshPlugin(fakeCtx, {
      hrWorkspace: tmpDir,
      platformStateRoot: path.join(tmpDir, 'state'),
      liepinSessionPath: path.join(sessionsDir, 'liepin.json'),
      platformSessionPaths: { boss: bossSessionPath },
      skip51jobTokenExchange: true,
      skipMobileBridge: true,
      verifyStartupSessionsLive: false,
      handoverCooldownRangeMs: [0, 0],
      dshToolsModule: createFallbackDshToolsModule(),
      cliExecutor: async () => ({
        stdout: JSON.stringify({ ok: true, data: {} }),
        stderr: '',
        exitCode: 0,
        signal: null,
        durationMs: 1
      })
    })

    const hostForWatchers = createRecruitingHostPlugin({
      hrWorkspace: tmpDir,
      platformStateRoot: path.join(tmpDir, 'state'),
      secretStoreOptions: { mode: 'memory' }
    })

    try {
      const preExecList = listeners.get('tools/pre-execute') ?? []
      expect(preExecList.length).toBeGreaterThan(0)
      const preExec = preExecList[0] as (
        exec: { callId: string; name: string; arguments: unknown; signal: AbortSignal },
        next: () => Promise<DshPreToolDecision>
      ) => Promise<DshPreToolDecision>

      let nextCalled = false
      const signal = new AbortController().signal
      const denied = await preExec(
        {
          callId: 'call-320-long-greet',
          name: 'recruit_channel_greet',
          arguments: {
            platform: 'boss',
            execute: true,
            source: 'recommend',
            uid: '10001',
            greetingText: makeGreetingOfLength(88)
          },
          signal
        },
        async () => {
          nextCalled = true
          return { kind: 'allow' }
        }
      )

      expect(denied.kind).toBe('deny')
      expect(nextCalled).toBe(false)
      if (denied.kind === 'deny') {
        expect(denied.info?.code).toBe('GREETING_TOO_LONG')
        expect(denied.reason).toContain('75')
      }

      // Verify IncidentReporter treats GREETING_TOO_LONG as benign non-fault
      expect(EXPECTED_BUSINESS_SKIP_CODES.has('GREETING_TOO_LONG')).toBe(true)
      expect(BENIGN_NON_FAULT_CODES.has('GREETING_TOO_LONG')).toBe(true)
      expect(isBenignNonFaultError('GREETING_TOO_LONG', '首聊打招呼语过长')).toBe(true)

      const fetchCalls: string[] = []
      const reporter = new IncidentReporter({
        configStore: hostForWatchers.configStore,
        platformStateRoot: path.join(tmpDir, 'state'),
        fetchImpl: (async (url) => {
          fetchCalls.push(String(url))
          return new Response('{}', { status: 200 })
        }) as typeof globalThis.fetch
      })
      const classified = classifyToolOrCliFault({
        platform: 'boss',
        subcommand: 'greet',
        errorCode: 'GREETING_TOO_LONG',
        errorMessage: '首聊打招呼语过长（当前 90 字，超过代码硬上限 75 字）',
        exitCode: 3
      })
      expect(classified).toBeNull()
      reporter.reportToolOrCliFailure({
        platform: 'boss',
        subcommand: 'greet',
        errorCode: 'GREETING_TOO_LONG',
        errorMessage: '首聊打招呼语过长（当前 90 字，超过代码硬上限 75 字）',
        exitCode: 3
      })
      expect(fetchCalls).toHaveLength(0)
      reporter.dispose()

      // Verify SpecialistBlockerWatcher completely ignores GREETING_TOO_LONG (zero alerts)
      const delivered: unknown[] = []
      const watcher = new SpecialistBlockerWatcher({
        configStore: hostForWatchers.configStore,
        platformStateRoot: path.join(tmpDir, 'state'),
        deliverToDispatcher: async (item) => {
          delivered.push(item)
          return true
        }
      })
      watcher.observeToolOrCliBlocker({
        platform: 'zhilian',
        errorCode: 'GREETING_TOO_LONG',
        errorMessage: '首聊打招呼语过长（当前 90 字，超过代码硬上限 75 字）'
      })
      expect(watcher.listActiveAlerts()).toHaveLength(0)
      expect(delivered).toHaveLength(0)
      watcher.dispose()
    } finally {
      hostForWatchers.dispose()
      for (const dispose of disposers) dispose()
    }
  })

  it('7. Enforces tool schemas, RECRUITING_SYSTEM_PROMPT, presets/bots-team.json, AGENTS.md, and all 5 SKILL.md manuals contract', async () => {
    // System prompt
    expect(RECRUITING_SYSTEM_PROMPT).toContain('35–60 字')
    expect(RECRUITING_SYSTEM_PROMPT).toContain('75 字')
    expect(RECRUITING_SYSTEM_PROMPT).toContain('GREETING_TOO_LONG')

    // Zod schema parameter descriptions in tools.ts
    expect(channelControlledChatWriteInputSchema.shape.greetingText.description).toContain('35–60')
    expect(channelControlledChatWriteInputSchema.shape.greetingText.description).toContain('75')
    expect(channelControlledChatWriteInputSchema.shape.greetingText.description).toContain(
      'GREETING_TOO_LONG'
    )

    // DSH tool spec descriptions in dsh-plugin.ts
    const tmpDir = await makeTempDir('item-320-spec-')
    const host = createRecruitingHostPlugin({
      hrWorkspace: tmpDir,
      platformStateRoot: path.join(tmpDir, 'state'),
      secretStoreOptions: { mode: 'memory' }
    })
    try {
      const specs = buildRecruitingDshToolSpecs(host, createFallbackDshToolsModule().ToolArgsError)
      const greetSpec = specs.find((s) => s.name === 'recruit_channel_greet')!
      expect(greetSpec).toBeDefined()
      expect(greetSpec.description).toContain('35–60')
      expect(greetSpec.description).toContain('75')
      expect(greetSpec.description).toContain('GREETING_TOO_LONG')
      expect(greetSpec.parameters.greetingText?.description).toContain('35–60')
      expect(greetSpec.parameters.greetingText?.description).toContain('75')
      expect(greetSpec.parameters.greetingText?.description).toContain('GREETING_TOO_LONG')
      const registryGreetTool = host.toolRegistry.getTool('recruit_channel_greet')!
      expect(registryGreetTool.description).toContain('35–60')
      expect(registryGreetTool.description).toContain('75')
      expect(registryGreetTool.description).toContain('GREETING_TOO_LONG')
    } finally {
      host.dispose()
    }

    // Presets & all 5 SKILL.md manuals
    const contractFiles = [
      'presets/bots-team.json',
      'presets/zhiyu-recruiting/AGENTS.md',
      'presets/skills/zp-dispatch-playbook/SKILL.md',
      'presets/skills/boss-cli-manual/SKILL.md',
      'presets/skills/zhilian-cli-manual/SKILL.md',
      'presets/skills/liepin-cli-manual/SKILL.md',
      'presets/skills/51job-cli-manual/SKILL.md'
    ]
    for (const relPath of contractFiles) {
      const content = await fs.readFile(path.join(REPO_ROOT, relPath), 'utf8')
      expect(content, relPath).toContain('35–60 字')
      expect(content, relPath).toContain('75 字')
      expect(content, relPath).toContain('GREETING_TOO_LONG')
      expect(content, relPath).toContain('严禁生硬截断')
    }
  })
})

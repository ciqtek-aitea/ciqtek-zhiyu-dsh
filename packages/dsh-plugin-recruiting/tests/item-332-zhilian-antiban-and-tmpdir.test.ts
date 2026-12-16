import { execFileSync } from 'node:child_process'
import fsSync from 'node:fs'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  GREETING_MAX_CHARS,
  GREETING_TOO_LONG_ERROR_CODE,
  MESSAGE_MAX_CHARS,
  MESSAGE_RECOMMENDED_MAX_CHARS,
  MESSAGE_TOO_LONG_ERROR_CODE,
  OFF_PLATFORM_SOLICITATION_BLOCKED_ERROR_CODE,
  validateChannelOutboundMessagePolicy,
  validateOffPlatformSolicitation,
  validateSendMessageTextLength
} from '../src/shared/greeting-policy.js'
import type { PlatformId } from '../src/shared/types.js'
import {
  ALL_RECRUITING_TOOL_NAMES,
  BENIGN_NON_FAULT_CODES,
  CaptureBatchStore,
  ChannelSessionCoordinator,
  ConfigStore,
  DEFAULT_ZHILIAN_AUTO_EXPORT_DAILY_CAP,
  EXPECTED_BUSINESS_SKIP_CODES,
  MULTI_DEVICE_COLLISION_SUSPECTED_CODE,
  SpecialistBlockerWatcher,
  TalentPoolStore,
  ZHILIAN_ERROR_CIRCUIT_OPEN_CODE,
  ZhilianExportQuotaStore,
  apply as applyDshPlugin,
  buildEnhancedProcessEnv,
  buildRecruitingDshToolSpecs,
  classifyPlatformSignal,
  classifyToolOrCliFault,
  computeSlotAiReadiness,
  createFallbackDshToolsModule,
  createRecruitingDshTools,
  createRecruitingHostPlugin,
  createRecruitingToolRegistry,
  describePlatformToolAction,
  inspectZhilianHealthSignals,
  isBenignNonFaultError,
  isProtectiveCooldownCode,
  isUnsafeEphemeralTempPath,
  resolveSafeTempDir,
  resolveZhilianAutoExportDailyCap,
  runRecruitingDiagnostics,
  type CliExecutionResult,
  type CommandExecutor,
  type DshCordisContext,
  type DshPreToolDecision,
  type DshToolRunContext,
  type NodeCliRunner
} from '../src/host/index.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const PLUGIN_ROOT = path.resolve(__dirname, '..')
const REPO_ROOT = path.resolve(PLUGIN_ROOT, '..', '..')

const tempDirs: string[] = []

afterEach(async () => {
  delete process.env.DSH_ZHILIAN_AUTO_EXPORT_DAILY_CAP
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
  return { signal: new AbortController().signal }
}

function makeCleanTextOfLength(len: number): string {
  const seed = '您好，看到您在量子测控与低温超导系统研发方向经验扎实，和我们在招的核心岗位非常契合，方便发一份简历进一步沟通吗？'
  const chars = Array.from(seed)
  const out: string[] = []
  while (out.length < len) {
    out.push(chars[out.length % chars.length]!)
  }
  return out.join('')
}

function okCliResult<T>(data: T): CliExecutionResult<T> {
  return {
    ok: true,
    exitCode: 0,
    category: 'ok',
    data,
    errorCode: null,
    errorMessage: null,
    rawStdout: JSON.stringify({ ok: true, data }),
    rawStderr: '',
    signal: {
      exitCode: 0,
      category: 'ok',
      kind: 'ok',
      isRiskBlocked: false,
      isAuthLost: false,
      code: 'OK',
      chineseReason: '执行成功'
    },
    durationMs: 2
  }
}

describe('Item #332: Zhilian P0+P1 Anti-Ban Hardening, Solicitation Guard, Handover Cooldown, TMPDIR & Health Diagnostics', () => {
  it('1. Deliverable 1: Disables auto-PDF export on Zhilian greet & persists daily export cap (default 15/day) across restarts', async () => {
    expect(DEFAULT_ZHILIAN_AUTO_EXPORT_DAILY_CAP).toBe(15)
    expect(resolveZhilianAutoExportDailyCap({})).toBe(15)

    const tmpDir = await makeTempDir('item-332-d1-')
    const hrWorkspace = path.join(tmpDir, 'hr-workspace')
    const configStore = new ConfigStore({
      hrWorkspace,
      platformStateRoot: path.join(tmpDir, 'state')
    })
    const talentPoolStore = new TalentPoolStore({ configStore })
    const captureBatchStore = new CaptureBatchStore({ configStore, talentPoolStore })
    const coordinator = new ChannelSessionCoordinator({
      sleep: async () => undefined,
      hrWorkspace,
      platformStateRoot: path.join(tmpDir, 'state'),
      skip51jobTokenExchange: true,
      handoverCooldownRangeMs: [0, 0]
    })

    const zlPdfPath = path.join(tmpDir, 'zl-official.pdf')
    await fs.writeFile(
      zlPdfPath,
      Buffer.from('%PDF-1.4\n1 0 obj << /Type /Catalog >> endobj\n%%EOF\n', 'utf8')
    )

    await coordinator.syncFromBrowserSnapshot('zhilian', {
      capturedAt: new Date().toISOString(),
      cookies: [
        { name: 'at', value: 'at_tok_332', domain: '.zhaopin.com', path: '/' },
        { name: 'rt', value: 'rt_tok_332', domain: '.zhaopin.com', path: '/' }
      ]
    })
    await talentPoolStore.archiveOriginalResumeFromPayload(
      {
        uid: 'zl_greet_1',
        candidateRef: 'RES_ZL_GREET_1',
        name: '智联候选人甲',
        resumeText: '5 年低温超导系统研发经验，硕士学历，熟悉制冷机与测控。'
      },
      { platform: 'zhilian', uid: 'zl_greet_1', candidateRef: 'RES_ZL_GREET_1', jobId: 'CC332J1' }
    )

    const exportSpy = vi.fn(async () =>
      okCliResult({ file: zlPdfPath, format: 'pdf', suggestedFilename: '智联候选人-官方.pdf' })
    )
    const fakeRunner = {
      channelResume: vi.fn(async (_platform: PlatformId, params: { input?: Record<string, unknown> }) => {
        const resNo = String(params.input?.resumeNumber || 'RES_IM')
        const jobNo = String(params.input?.jobNumber || 'CC332J1')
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
                workExperiences: [{ companyName: '示范科技', jobTitle: '研发', description: '研发' }]
              }
            }
          }
        })
      }),
      channelGreet: vi.fn(async () => okCliResult({ greeted: true })),
      exportZhilianOnlineResume: exportSpy,
      registerAccountSlot: vi.fn(),
      runWithAccountSlot: vi.fn(async (_slot: unknown, fn: () => Promise<unknown>) => fn())
    } as unknown as NodeCliRunner

    const registry1 = createRecruitingToolRegistry({
      cliRunner: fakeRunner,
      coordinator,
      configStore,
      talentPoolStore,
      captureBatchStore
    })
    const tools1 = new Map(registry1.tools.map((t) => [t.name, t]))

    // Cold greet MUST NOT trigger automatic PDF export!
    const greetRes = (await tools1.get('recruit_channel_greet')!.execute({
      platform: 'zhilian',
      execute: true,
      requestId: 'req-332-greet-no-pdf',
      input: {
        uid: 'zl_greet_1',
        jobNumber: 'CC332J1',
        resumeNumber: 'RES_ZL_GREET_1',
        greetingText: '您好，看到您在低温超导方向经验扎实，很匹配我们在招岗位，方便发份简历聊聊吗？',
        candidate: { userId: 'zl_greet_1', resumeNumber: 'RES_ZL_GREET_1', resumeLanguage: '1', jobNumber: 'CC332J1' }
      }
    })) as { ok?: boolean; data?: { onlineResumeExportHydration?: unknown } }
    expect(greetRes.ok).toBe(true)
    expect(exportSpy).toHaveBeenCalledTimes(0)
    expect(greetRes.data?.onlineResumeExportHydration).toBeUndefined()

    // Candidate-replied IM flow still exports once and persists counter to disk (0600 JSON)
    process.env.DSH_ZHILIAN_AUTO_EXPORT_DAILY_CAP = '1'
    await tools1.get('recruit_channel_resume')!.execute({
      platform: 'zhilian',
      candidateRef: 'RES_IM_A',
      uid: 'zl_im_a',
      jobId: 'CC332J2',
      input: { jobNumber: 'CC332J2', resumeNumber: 'RES_IM_A', resumeLanguage: '1', context: 'im' }
    })
    expect(exportSpy).toHaveBeenCalledTimes(1)

    const quotaStore = new ZhilianExportQuotaStore({ workbenchDir: configStore.getWorkbenchDir() })
    expect(await quotaStore.getCount('default')).toBe(1)
    if (process.platform !== 'win32') {
      const stat = await fs.stat(quotaStore.getFilePath())
      expect(stat.mode & 0o777).toBe(0o600)
    }

    // Simulate DSH restart by creating a brand-new registry instance -> persisted disk cap MUST hold!
    const registry2 = createRecruitingToolRegistry({
      cliRunner: fakeRunner,
      coordinator,
      configStore,
      talentPoolStore,
      captureBatchStore
    })
    const tools2 = new Map(registry2.tools.map((t) => [t.name, t]))
    await tools2.get('recruit_channel_resume')!.execute({
      platform: 'zhilian',
      candidateRef: 'RES_IM_B',
      uid: 'zl_im_b',
      jobId: 'CC332J3',
      input: { jobNumber: 'CC332J3', resumeNumber: 'RES_IM_B', resumeLanguage: '1', context: 'im' }
    })
    // Still 1 — cap persisted across DSH restart!
    expect(exportSpy).toHaveBeenCalledTimes(1)
  })

  it('2. Deliverable 2: Pre-network off-platform solicitation hard guard blocks Dec 15 phrases with ZERO false positives on tech terms, and enforces send-message 140-char cap', async () => {
    expect(OFF_PLATFORM_SOLICITATION_BLOCKED_ERROR_CODE).toBe('OFF_PLATFORM_SOLICITATION_BLOCKED')
    expect(MESSAGE_TOO_LONG_ERROR_CODE).toBe('MESSAGE_TOO_LONG')
    expect(MESSAGE_RECOMMENDED_MAX_CHARS).toBe(80)
    expect(MESSAGE_MAX_CHARS).toBe(140)
    expect(GREETING_MAX_CHARS).toBe(75)

    // Exact Dec 15 offending phrases + solicitation variants MUST be blocked
    const blockedPhrases = [
      '我们可以先加微信详细沟通一下岗位和薪资情况',
      '您如果在手机上操作不方便，可以用 WPS 把简历转成Word再发给我',
      '方便加个微信或者留个电话吗？我们直接电话联系',
      '加我微信详聊岗位细节',
      '微信号发我一下我加您',
      '方便加微聊一下吗',
      '留个vx方便发资料',
      '方便加一下 wx 吗',
      '请发我手机号码方便联系',
      '留个电话我电联您',
      '麻烦把在线简历转成Word发我',
      '可以用WPS导出发我一下'
    ]
    for (const phrase of blockedPhrases) {
      const res = validateOffPlatformSolicitation(phrase)
      expect(res.ok, `Expected BLOCKED: ${phrase}`).toBe(false)
      expect(res.code, `Expected OFF_PLATFORM_SOLICITATION_BLOCKED: ${phrase}`).toBe(
        'OFF_PLATFORM_SOLICITATION_BLOCKED'
      )
    }

    // Legitimate technical / JD phrases MUST pass with ZERO false positives
    const allowedPhrases = [
      '您好，看到您在微信小程序与微信支付高并发开发方向经验扎实，很匹配我们在招岗位，方便发简历吗？',
      '您好，看到您深耕微信公众号和微信生态架构设计，和我们在招高级前端非常契合，方便进一步沟通吗？',
      '您好，看到您在电话销售与大客户拓展方向业绩突出，与我们在招岗位很契合，方便聊聊吗？',
      '您好，看到您有智能手机驱动与手机端性能优化经验，很契合我们在招岗位，方便发一份附件简历吗？',
      '您好，看到您熟悉 Linux、nginx 与 AVX2 向量化优化，和我们核心研发岗非常匹配，方便沟通吗？',
      '您好，看到您有企业微信开发与钉钉集成经验，和我们在招岗位很匹配，方便聊聊吗？'
    ]
    for (const phrase of allowedPhrases) {
      const res = validateOffPlatformSolicitation(phrase)
      expect(res.ok, `Expected ALLOWED (zero false positive): ${phrase}`).toBe(true)
    }

    // Mixed phrase containing both a legit tech term AND solicitation MUST still be blocked
    const mixed = validateOffPlatformSolicitation('您做过微信小程序开发吗？方便先加微信详聊一下岗位')
    expect(mixed.ok).toBe(false)
    expect(mixed.code).toBe('OFF_PLATFORM_SOLICITATION_BLOCKED')

    // send-message length boundaries: <=80, 120, 140 pass; 141, 200 reject with MESSAGE_TOO_LONG
    expect(validateSendMessageTextLength(makeCleanTextOfLength(80)).ok).toBe(true)
    expect(validateSendMessageTextLength(makeCleanTextOfLength(120)).ok).toBe(true)
    expect(validateSendMessageTextLength(makeCleanTextOfLength(140)).ok).toBe(true)
    const over141 = validateSendMessageTextLength(makeCleanTextOfLength(141))
    expect(over141.ok).toBe(false)
    expect(over141.code).toBe('MESSAGE_TOO_LONG')
    expect(over141.length).toBe(141)
    expect(over141.normalizedText).toBe(makeCleanTextOfLength(141)) // zero silent truncation

    // Pre-network enforcement across ALL 4 platforms & ALL 3 host layers (tools.ts, dsh-plugin.ts, node-cli-runner.ts) -> 0 CLI spawns!
    const tmpDir = await makeTempDir('item-332-d2-guard-')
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
      const greetTool = compiled.find((t) => t.name === 'recruit_channel_greet')!
      const sendTool = compiled.find((t) => t.name === 'recruit_channel_send')!
      const platforms: PlatformId[] = ['boss', 'zhilian', 'liepin', '51job']
      const over155 = makeCleanTextOfLength(155)

      for (const platform of platforms) {
        // Solicitation blocked on greet
        const greetArgs =
          platform === 'boss'
            ? { platform, execute: true, source: 'recommend', uid: '101', template: '您好，我们可以先加微信聊下岗位吗？' }
            : { platform, execute: true, candidateRef: `${platform}_1`, greetingText: '您好，方便留个电话或加微信聊吗？' }
        const regGreet = (await host.toolRegistry.invokeTool('recruit_channel_greet', greetArgs)) as Record<string, unknown>
        expect(regGreet.ok).toBe(false)
        expect(regGreet.errorCode).toBe('OFF_PLATFORM_SOLICITATION_BLOCKED')

        const dshGreet = (await greetTool.execute(greetArgs, makeExecCtx())) as Record<string, unknown>
        expect(dshGreet.ok).toBe(false)
        expect(dshGreet.errorCode).toBe('OFF_PLATFORM_SOLICITATION_BLOCKED')

        const runGreet = await host.cliRunner.channelGreet(platform, {
          input: { greetingText: '方便加我微信或发我手机号吗？' },
          execute: true
        })
        expect(runGreet.ok).toBe(false)
        expect(runGreet.errorCode).toBe('OFF_PLATFORM_SOLICITATION_BLOCKED')

        // Solicitation blocked on send
        const sendSolicitArgs = {
          platform,
          execute: true,
          uid: '101',
          message: '您如果在手机上操作不方便，可以用 WPS 转成Word再发给我'
        }
        const regSendSolicit = (await host.toolRegistry.invokeTool('recruit_channel_send', sendSolicitArgs)) as Record<string, unknown>
        expect(regSendSolicit.ok).toBe(false)
        expect(regSendSolicit.errorCode).toBe('OFF_PLATFORM_SOLICITATION_BLOCKED')

        const dshSendSolicit = (await sendTool.execute(sendSolicitArgs, makeExecCtx())) as Record<string, unknown>
        expect(dshSendSolicit.ok).toBe(false)
        expect(dshSendSolicit.errorCode).toBe('OFF_PLATFORM_SOLICITATION_BLOCKED')

        const runSendSolicit = await host.cliRunner.channelSend(platform, {
          input: { message: '加个微信详聊' },
          execute: true
        })
        expect(runSendSolicit.ok).toBe(false)
        expect(runSendSolicit.errorCode).toBe('OFF_PLATFORM_SOLICITATION_BLOCKED')

        // >140 chars blocked on send with MESSAGE_TOO_LONG
        const sendLongArgs = { platform, execute: true, uid: '101', message: over155 }
        const regSendLong = (await host.toolRegistry.invokeTool('recruit_channel_send', sendLongArgs)) as Record<string, unknown>
        expect(regSendLong.ok).toBe(false)
        expect(regSendLong.errorCode).toBe('MESSAGE_TOO_LONG')

        const dshSendLong = (await sendTool.execute(sendLongArgs, makeExecCtx())) as Record<string, unknown>
        expect(dshSendLong.ok).toBe(false)
        expect(dshSendLong.errorCode).toBe('MESSAGE_TOO_LONG')

        const runSendLong = await host.cliRunner.channelSend(platform, {
          input: { message: over155 },
          execute: true
        })
        expect(runSendLong.ok).toBe(false)
        expect(runSendLong.errorCode).toBe('MESSAGE_TOO_LONG')

        // Item #320 >75 chars still blocked on greet with GREETING_TOO_LONG
        const policyGreetLong = validateChannelOutboundMessagePolicy(platform, 'greet', {
          greetingText: makeCleanTextOfLength(82)
        })
        expect(policyGreetLong.ok).toBe(false)
        expect(policyGreetLong.code).toBe(GREETING_TOO_LONG_ERROR_CODE)
      }

      expect(spawnCount).toBe(0)

      // Benign classification in IncidentReporter & SpecialistBlockerWatcher
      for (const code of ['OFF_PLATFORM_SOLICITATION_BLOCKED', 'MESSAGE_TOO_LONG'] as const) {
        expect(EXPECTED_BUSINESS_SKIP_CODES.has(code)).toBe(true)
        expect(BENIGN_NON_FAULT_CODES.has(code)).toBe(true)
        expect(isBenignNonFaultError(code, 'blocked')).toBe(true)
        expect(
          classifyToolOrCliFault({ platform: 'zhilian', subcommand: 'send', errorCode: code, exitCode: 3 })
        ).toBeNull()
        const watcher = new SpecialistBlockerWatcher({
          configStore: host.configStore,
          platformStateRoot: path.join(tmpDir, 'state')
        })
        watcher.observeToolOrCliBlocker({ platform: 'zhilian', errorCode: code, errorMessage: 'blocked' })
        expect(watcher.listActiveAlerts()).toHaveLength(0)
        watcher.dispose()
      }
    } finally {
      host.dispose()
    }
  })

  it('3. Deliverable 2b: Cordis pre-execute denies solicitation & >140 send BEFORE lock; presets, manuals & @xs 55/55 deny parity intact', async () => {
    const tmpDir = await makeTempDir('item-332-cordis-')
    const listeners = new Map<string, Array<(...args: unknown[]) => unknown>>()
    const disposers: Array<() => void> = []
    const fakeCtx: DshCordisContext = {
      tools: { register: () => () => undefined, guard: () => () => undefined },
      effect: (cb) => {
        const d = cb()
        if (d) disposers.push(d)
        return () => d?.()
      },
      inject: () => undefined,
      on: (event, listener) => {
        const list = listeners.get(event) ?? []
        list.push(listener)
        listeners.set(event, list)
        return () => undefined
      }
    }
    await applyDshPlugin(fakeCtx, {
      hrWorkspace: tmpDir,
      platformStateRoot: path.join(tmpDir, 'state'),
      skip51jobTokenExchange: true,
      skipMobileBridge: true,
      verifyStartupSessionsLive: false,
      handoverCooldownRangeMs: [0, 0],
      dshToolsModule: createFallbackDshToolsModule(),
      cliExecutor: async () => ({ stdout: '{}', stderr: '', exitCode: 0, signal: null, durationMs: 1 })
    })
    try {
      const preExec = (listeners.get('tools/pre-execute') ?? [])[0] as (
        exec: { callId: string; name: string; arguments: unknown; signal: AbortSignal },
        next: () => Promise<DshPreToolDecision>
      ) => Promise<DshPreToolDecision>

      let nextCalled = false
      const deniedSolicit = await preExec(
        {
          callId: 'c-solicit',
          name: 'recruit_channel_send',
          arguments: { platform: 'zhilian', execute: true, uid: '123', message: '方便先加微信详聊吗？' },
          signal: new AbortController().signal
        },
        async () => {
          nextCalled = true
          return { kind: 'allow' }
        }
      )
      expect(deniedSolicit.kind).toBe('deny')
      expect(nextCalled).toBe(false)
      if (deniedSolicit.kind === 'deny') {
        expect(deniedSolicit.info?.code).toBe('OFF_PLATFORM_SOLICITATION_BLOCKED')
      }

      const deniedLongSend = await preExec(
        {
          callId: 'c-long-send',
          name: 'recruit_channel_send',
          arguments: { platform: 'zhilian', execute: true, uid: '123', message: makeCleanTextOfLength(150) },
          signal: new AbortController().signal
        },
        async () => {
          nextCalled = true
          return { kind: 'allow' }
        }
      )
      expect(deniedLongSend.kind).toBe('deny')
      expect(nextCalled).toBe(false)
      if (deniedLongSend.kind === 'deny') {
        expect(deniedLongSend.info?.code).toBe('MESSAGE_TOO_LONG')
      }
    } finally {
      for (const d of disposers) d()
    }

    // Verify presets + AGENTS.md + all 5 recruiting SKILL.md manuals + @xs 48/48 deny parity
    const docFiles = [
      'presets/bots-team.json',
      'presets/zhiyu-recruiting/AGENTS.md',
      'presets/skills/zp-dispatch-playbook/SKILL.md',
      'presets/skills/zhilian-cli-manual/SKILL.md',
      'presets/skills/boss-cli-manual/SKILL.md',
      'presets/skills/liepin-cli-manual/SKILL.md',
      'presets/skills/51job-cli-manual/SKILL.md'
    ]
    for (const rel of docFiles) {
      const text = await fs.readFile(path.join(REPO_ROOT, rel), 'utf8')
      expect(text, rel).toContain('OFF_PLATFORM_SOLICITATION_BLOCKED')
      expect(text, rel).toContain('MESSAGE_TOO_LONG')
      expect(text, rel).toContain('140 字')
      expect(text, rel).toContain('80 字以内')
    }
    const zhilianManual = await fs.readFile(
      path.join(REPO_ROOT, 'presets/skills/zhilian-cli-manual/SKILL.md'),
      'utf8'
    )
    expect(zhilianManual).toContain('MULTI_DEVICE_COLLISION_SUSPECTED')
    expect(zhilianManual).toContain('ZHILIAN_ERROR_CIRCUIT_OPEN')
    expect(zhilianManual).toContain('35')
    expect(zhilianManual).toContain('48~72h')

    const registeredToolNames = buildRecruitingDshToolSpecs({} as never, {} as never, {} as never).map(
      (t) => t.name
    )
    expect(registeredToolNames).toHaveLength(58)
    expect(ALL_RECRUITING_TOOL_NAMES).toHaveLength(58)
    expect(new Set(ALL_RECRUITING_TOOL_NAMES)).toEqual(new Set(registeredToolNames))
  })

  it('4. Deliverable 3: releaseToHumanAfterTask & releaseSessionTurnLock always record WebView activity so immediate re-entry enforces 5-10s handover cooldown, preserving Item #315 idle readiness', async () => {
    const tmpDir = await makeTempDir('item-332-d3-handover-')
    let nowMs = 1_770_000_000_000
    const sleeps: number[] = []

    const coordinator = new ChannelSessionCoordinator({
      hrWorkspace: tmpDir,
      platformStateRoot: path.join(tmpDir, 'state'),
      now: () => nowMs,
      sleep: async (ms) => {
        sleeps.push(ms)
        nowMs += ms
      },
      handoverCooldownRangeMs: [5_000, 10_000],
      skip51jobTokenExchange: true
    })
    coordinator.registerProtocolClient('zhilian', {
      whoami: async () => okCliResult({ accountName: 'Synthetic ZL', accountId: '1259139953' }),
      quota: async () => okCliResult({}),
      abortActive: vi.fn()
    })

    await coordinator.syncFromBrowserSnapshot('zhilian', {
      url: 'https://rd6.zhaopin.com/app/index',
      cookies: [
        { name: 'at', value: 'at_332', domain: '.zhaopin.com', path: '/' },
        { name: 'rt', value: 'rt_332', domain: '.zhaopin.com', path: '/' }
      ]
    })

    // First auto_turn enters AI mode
    nowMs += 30_000 // idle > 15s
    sleeps.length = 0
    await coordinator.enterAiMode('zhilian', { lockMode: 'auto_turn' })
    expect(sleeps).toEqual([])

    // Release back to human_gui with manualTakeover: false (auto_turn release)
    const afterRelease = await coordinator.releaseToHumanAfterTask('zhilian')
    expect(afterRelease.state).toBe('human_gui')
    expect(afterRelease.lockMode).toBe('idle')
    // Item #315 idle readiness MUST stay aiCanExecute: true!
    const readiness = computeSlotAiReadiness(afterRelease)
    expect(readiness.aiCanExecute).toBe(true)
    expect(readiness.blockedByHuman).toBe(false)

    // 2s later (<15s window) -> next enterAiMode MUST enforce 5-10s socket-drain cooldown!
    nowMs += 2_000
    expect(coordinator.isWebviewRecentlyActive('zhilian')).toBe(true)
    sleeps.length = 0
    await coordinator.enterAiMode('zhilian', { lockMode: 'auto_turn' })
    expect(sleeps.length).toBeGreaterThanOrEqual(1)
    expect(sleeps[0]).toBeGreaterThanOrEqual(5_000)
    expect(sleeps[0]).toBeLessThanOrEqual(10_000)

    // Also verify releaseSessionTurnLock records WebView activity for immediate re-entry
    coordinator.releaseSessionTurnLock('zhilian')
    nowMs += 1_500
    expect(coordinator.isWebviewRecentlyActive('zhilian')).toBe(true)
    sleeps.length = 0
    await coordinator.enterAiMode('zhilian', { lockMode: 'auto_turn' })
    expect(sleeps.length).toBeGreaterThanOrEqual(1)
    expect(sleeps[0]).toBeGreaterThanOrEqual(5_000)
  })

  it('5. Deliverable 4: resolveSafeTempDir & buildEnhancedProcessEnv reject /tmp/oacp-* & dead dirs and normalize TMPDIR/TEMP/TMP', async () => {
    const tmpDir = await makeTempDir('item-332-d4-tmp-')
    expect(isUnsafeEphemeralTempPath('/tmp/oacp-501/session-123')).toBe(true)
    expect(isUnsafeEphemeralTempPath('/private/tmp/oacp-501/sub')).toBe(true)
    expect(isUnsafeEphemeralTempPath('/tmp')).toBe(false)

    const fallbackTmp = path.join(tmpDir, 'fake-home', '.local', 'share', 'zhiyu-workbench', '.workbench', 'tmp')
    const resolved = resolveSafeTempDir({
      baseEnv: {
        TMPDIR: '/tmp/oacp-501/nonexistent-sandbox',
        TEMP: '/nonexistent/dir/xyz',
        TMP: '/private/tmp/oacp-999'
      },
      homeDir: path.join(tmpDir, 'fake-home')
    })
    expect(resolved).toBe(fallbackTmp)
    expect(fsSync.statSync(resolved).isDirectory()).toBe(true)

    const env = buildEnhancedProcessEnv({
      baseEnv: {
        PATH: '/usr/bin',
        TMPDIR: '/tmp/oacp-501/expired',
        TEMP: '/tmp/oacp-501/expired',
        TMP: '/nonexistent/tmp'
      }
    })
    expect(env.TMPDIR).toBeTruthy()
    expect(isUnsafeEphemeralTempPath(env.TMPDIR)).toBe(false)
    expect(env.TEMP).toBe(env.TMPDIR)
    expect(env.TMP).toBe(env.TMPDIR)
    expect(fsSync.statSync(env.TMPDIR!).isDirectory()).toBe(true)

    // Verify scripts/launch-dsh-clean.sh --dry-run clears stale TEMP/TMP and rejects /tmp/oacp-*
    const dryRunOut = execFileSync('bash', [path.join(REPO_ROOT, 'scripts/launch-dsh-clean.sh'), '--dry-run'], {
      env: {
        ...process.env,
        TMPDIR: '/tmp/oacp-501/dead-dir',
        TEMP: '/tmp/oacp-501/dead-dir',
        TMP: '/tmp/oacp-501/dead-dir'
      },
      encoding: 'utf8'
    })
    expect(dryRunOut).toContain('DRY_RUN TMPDIR=')
    expect(dryRunOut).not.toContain('/tmp/oacp-501')
    expect(dryRunOut).toContain('env -u TEMP -u TMP')
  })

  it('6. Deliverable 5: Scopes download lock label strictly to download tools, updates live task label, and surfaces MULTI_DEVICE_COLLISION_SUSPECTED & ZHILIAN_ERROR_CIRCUIT_OPEN', async () => {
    // 5a. Lock label precision
    expect(describePlatformToolAction('zhilian', 'recruit_channel_download')).toBe('正在下载智联招聘附件简历原件')
    expect(describePlatformToolAction('zhilian', 'download')).toBe('正在下载智联招聘附件简历原件')
    expect(describePlatformToolAction('zhilian', 'pre_download_status_check')).not.toContain('正在下载')
    expect(describePlatformToolAction('zhilian', 'download_audit_summary')).not.toContain('正在下载')
    expect(describePlatformToolAction('zhilian', 'recruit_channel_send')).toBe('AI 正在执行智联招聘沟通发消息操作')

    // 5b. Live task label sync prevents stale "正在下载" conflict alarm on overlapping rounds
    const tmpDir = await makeTempDir('item-332-d5-')
    const stateRoot = path.join(tmpDir, 'state')
    const zhilianDir = path.join(stateRoot, 'zhilian-operations')
    const resolvedStopsDir = path.join(zhilianDir, 'resolved-stops')
    await fs.mkdir(resolvedStopsDir, { recursive: true })

    const host = createRecruitingHostPlugin({
      hrWorkspace: path.join(tmpDir, 'ws'),
      platformStateRoot: stateRoot,
      secretStoreOptions: { mode: 'memory' },
      skip51jobTokenExchange: true,
      handoverCooldownRangeMs: [0, 0],
      cliExecutor: async ({ args }) => {
        if (args.includes('-v')) {
          return { stdout: 'v24.14.1\n', stderr: '', exitCode: 0, signal: null, durationMs: 1 }
        }
        return {
          stdout: JSON.stringify({ ok: true, data: { ready: true, issues: [], platformStop: { present: false } } }),
          stderr: '',
          exitCode: 0,
          signal: null,
          durationMs: 1
        }
      }
    })
    try {
      await host.coordinator.syncFromBrowserSnapshot('zhilian', {
        capturedAt: new Date().toISOString(),
        cookies: [
          { name: 'at', value: 'at_d5', domain: '.zhaopin.com', path: '/' },
          { name: 'rt', value: 'rt_d5', domain: '.zhaopin.com', path: '/' }
        ]
      })
      await host.coordinator.enterAiMode('zhilian', {
        lockMode: 'auto_turn',
        activeToolName: 'recruit_channel_download',
        activeActionLabel: '正在下载智联招聘附件简历原件'
      })
      const acq1 = host.coordinator.tryAcquirePlatformTask('zhilian', 'sess-A', '正在下载智联招聘附件简历原件')
      expect(acq1.acquired).toBe(true)

      // Active round moves on to send-message -> updateAiActivity syncs task label!
      host.coordinator.updateAiActivity('zhilian', {
        activeToolName: 'recruit_channel_send',
        activeActionLabel: 'AI 正在执行智联招聘沟通发消息操作'
      })
      const conflict = host.coordinator.tryAcquirePlatformTask('zhilian', 'sess-B', '正在查看智联招聘未读沟通名单')
      expect(conflict.acquired).toBe(false)
      if (!conflict.acquired) {
        expect(conflict.reason).toContain('AI 正在执行智联招聘沟通发消息操作')
        expect(conflict.reason).not.toContain('正在下载智联招聘附件简历原件')
      }

      // 5c. Seed 3x code=401 kicks in last 24h -> MULTI_DEVICE_COLLISION_SUSPECTED surfaced everywhere
      const nowMs = Date.now()
      for (let i = 0; i < 3; i += 1) {
        await fs.writeFile(
          path.join(resolvedStopsDir, `platform-stop-401-${i}.json`),
          JSON.stringify({
            code: 'ZHILIAN_SESSION_INVALID',
            httpStatus: 401,
            businessCode: 401,
            reason: 'HTTP 401 session kicked',
            stoppedAt: new Date(nowMs - (i + 1) * 60_000).toISOString()
          }),
          'utf8'
        )
      }
      // Also seed an old 401 from 48h ago (must NOT be counted in 24h window)
      await fs.writeFile(
        path.join(resolvedStopsDir, 'platform-stop-401-old.json'),
        JSON.stringify({
          code: 'ZHILIAN_SESSION_INVALID',
          httpStatus: 401,
          stoppedAt: new Date(nowMs - 48 * 60 * 60 * 1000).toISOString()
        }),
        'utf8'
      )

      const signals1 = await inspectZhilianHealthSignals(zhilianDir, { now: () => nowMs })
      expect(signals1.collision401Count24h).toBe(3)
      expect(signals1.multiDeviceCollision?.code).toBe(MULTI_DEVICE_COLLISION_SUSPECTED_CODE)
      expect(signals1.errorCircuitOpen).toBeNull()

      // Diagnostics surfaces MULTI_DEVICE_COLLISION_SUSPECTED
      const diag1 = await runRecruitingDiagnostics({
        configStore: host.configStore,
        zhiyuClient: host.zhiyuClient,
        channelCoordinator: host.coordinator,
        cliRunner: host.cliRunner,
        executor: async ({ args }) =>
          args.includes('-v')
            ? { stdout: 'v24.14.1\n', stderr: '', exitCode: 0, signal: null, durationMs: 1 }
            : { stdout: JSON.stringify({ ok: true, data: { issues: [] } }), stderr: '', exitCode: 0, signal: null, durationMs: 1 }
      })
      const zlDiag1 = diag1.items.find((i) => i.id === 'zhilian')
      expect(zlDiag1?.status).toBe('warn')
      expect(zlDiag1?.summary).toContain(MULTI_DEVICE_COLLISION_SUSPECTED_CODE)

      // IncidentReporter classifies MULTI_DEVICE_COLLISION_SUSPECTED as actionable P1 & includes zhilianHealth snapshot
      const faultCollision = classifyToolOrCliFault({
        platform: 'zhilian',
        errorCode: MULTI_DEVICE_COLLISION_SUSPECTED_CODE,
        errorMessage: '24h内3次401踢线'
      })
      expect(faultCollision?.shouldReport).toBe(true)
      expect(faultCollision?.severity).toBe('p1')
      expect(faultCollision?.errorCode).toBe(MULTI_DEVICE_COLLISION_SUSPECTED_CODE)

      const diagSnap1 = await host.incidentReporter.collectSanitizedDiagnostics()
      expect(diagSnap1.zhilianHealth?.multiDeviceCollisionSuspected).toBe(true)
      expect(diagSnap1.zhilianHealth?.collision401Count24h).toBe(3)

      // 5d. ZHILIAN_ERROR_CIRCUIT_OPEN protective cooldown classification + disk inspection
      expect(isProtectiveCooldownCode(ZHILIAN_ERROR_CIRCUIT_OPEN_CODE)).toBe(true)
      const sigCircuit = classifyPlatformSignal('zhilian', ZHILIAN_ERROR_CIRCUIT_OPEN_CODE, 1, {
        code: ZHILIAN_ERROR_CIRCUIT_OPEN_CODE
      })
      expect(sigCircuit.code).toBe(ZHILIAN_ERROR_CIRCUIT_OPEN_CODE)
      expect(sigCircuit.isRiskBlocked).toBe(false)
      expect(sigCircuit.isAuthLost).toBe(false)

      const futureUntil = new Date(nowMs + 15 * 60_000).toISOString()
      await fs.writeFile(
        path.join(zhilianDir, 'error-circuit.json'),
        JSON.stringify({
          code: ZHILIAN_ERROR_CIRCUIT_OPEN_CODE,
          open: true,
          consecutiveErrors: 3,
          cooldownUntil: futureUntil,
          reason: '3 consecutive resume/detail code=400'
        }),
        'utf8'
      )
      const signals2 = await inspectZhilianHealthSignals(zhilianDir, { now: () => nowMs })
      expect(signals2.errorCircuitOpen?.code).toBe(ZHILIAN_ERROR_CIRCUIT_OPEN_CODE)
      expect(signals2.errorCircuitOpen?.consecutiveErrors).toBe(3)
      expect(signals2.errorCircuitOpen?.cooldownUntil).toBe(futureUntil)

      // Coordinator refreshResidualLockWarnings surfaces ZHILIAN_ERROR_CIRCUIT_OPEN as protective cooldown warning
      await host.coordinator.releaseToHumanAfterTask('zhilian')
      await host.coordinator.refreshResidualLockWarnings({ platforms: ['zhilian'], force: true })
      const zlStatus = host.coordinator.getStatus('zhilian')
      expect(zlStatus.workspaceWarning?.code).toBe(ZHILIAN_ERROR_CIRCUIT_OPEN_CODE)
      expect(zlStatus.workspaceWarning?.isProtectiveCooldown).toBe(true)
      expect(zlStatus.workspaceWarning?.canClearStop).toBe(false)
    } finally {
      host.dispose()
    }
  })
})

import fsSync from 'node:fs'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  MESSAGE_MAX_CHARS,
  OFF_PLATFORM_SOLICITATION_BLOCKED_ERROR_CODE,
  validateOffPlatformSolicitation,
  validateSendMessageTextLength
} from '../src/shared/greeting-policy.js'
import type { PlatformId } from '../src/shared/types.js'
import {
  ALL_RECRUITING_TOOL_NAMES,
  CaptureBatchStore,
  ChannelSessionCoordinator,
  ConfigStore,
  DEFAULT_ZHILIAN_AUTO_EXPORT_DAILY_CAP,
  MULTI_DEVICE_COLLISION_SUSPECTED_CODE,
  TalentPoolStore,
  ZHILIAN_ERROR_CIRCUIT_OPEN_CODE,
  ZhilianExportQuotaStore,
  buildEnhancedProcessEnv,
  buildRecruitingDshToolSpecs,
  classifyToolOrCliFault,
  computeSlotAiReadiness,
  createFallbackDshToolsModule,
  createRecruitingDshTools,
  createRecruitingHostPlugin,
  createRecruitingToolRegistry,
  describePlatformToolAction,
  inspectZhilianHealthSignals,
  isProtectiveCooldownCode,
  isUnsafeEphemeralTempPath,
  runRecruitingDiagnostics,
  type CliExecutionResult,
  type NodeCliRunner
} from '../src/host/index.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(__dirname, '..', '..', '..')

export interface Item332EvalCaseResult {
  id: string
  name: string
  passed: boolean
  skipped?: boolean
  durationMs: number
  detail: string
  error?: string
}

export interface Item332EvalReport {
  suite: string
  timestamp: string
  total: number
  passed: number
  failed: number
  totalDurationMs: number
  cases: Item332EvalCaseResult[]
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message)
}

async function runCase(
  id: string,
  name: string,
  fn: () => Promise<string>
): Promise<Item332EvalCaseResult> {
  const startedAt = Date.now()
  try {
    const detail = await fn()
    return { id, name, passed: true, durationMs: Date.now() - startedAt, detail }
  } catch (err) {
    return {
      id,
      name,
      passed: false,
      durationMs: Date.now() - startedAt,
      detail: '',
      error: err instanceof Error ? err.message : String(err)
    }
  }
}

async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-eval-332-'))
  try {
    return await fn(dir)
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
}

function okCli<T>(data: T): CliExecutionResult<T> {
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
    durationMs: 1
  }
}

export async function runItem332GoldenEvalSuite(): Promise<Item332EvalReport> {
  const cases: Item332EvalCaseResult[] = []

  // E-332-01: Disable Zhilian auto-PDF export on greet + disk-persisted 15/day cap + TMPDIR /tmp/oacp-* sanitization
  cases.push(
    await runCase(
      'E-332-01',
      '取消智联打招呼自动导出 PDF、日导出上限降为 15/天并持久化跨重启，同时根治 /tmp/oacp-* 临时目录失效',
      async () =>
        withTempDir(async (dir) => {
          assert(DEFAULT_ZHILIAN_AUTO_EXPORT_DAILY_CAP === 15, 'default cap must be 15')
          const hrWorkspace = path.join(dir, 'ws')
          const configStore = new ConfigStore({
            hrWorkspace,
            platformStateRoot: path.join(dir, 'state')
          })
          const talentPoolStore = new TalentPoolStore({ configStore })
          const captureBatchStore = new CaptureBatchStore({ configStore, talentPoolStore })
          const coordinator = new ChannelSessionCoordinator({
            sleep: async () => undefined,
            hrWorkspace,
            platformStateRoot: path.join(dir, 'state'),
            skip51jobTokenExchange: true,
            handoverCooldownRangeMs: [0, 0]
          })
          await coordinator.syncFromBrowserSnapshot('zhilian', {
            capturedAt: new Date().toISOString(),
            cookies: [
              { name: 'at', value: 'at_e332', domain: '.zhaopin.com', path: '/' },
              { name: 'rt', value: 'rt_e332', domain: '.zhaopin.com', path: '/' }
            ]
          })
          await talentPoolStore.archiveOriginalResumeFromPayload(
            { uid: 'zl_e1', candidateRef: 'RES_E1', name: '人选E1', resumeText: '量子测控研发5年经历' },
            { platform: 'zhilian', uid: 'zl_e1', candidateRef: 'RES_E1', jobId: 'CC_E1' }
          )

          let exportCalls = 0
          const zlPdf = path.join(dir, 'zl.pdf')
          await fs.writeFile(zlPdf, '%PDF-1.4\n%%EOF\n', 'utf8')
          const runner = {
            channelGreet: async () => okCli({ greeted: true }),
            channelResume: async (_p: PlatformId, params: { input?: Record<string, unknown> }) =>
              okCli({
                request: { body: { jobNumber: 'CC_E1', resumeNumber: String(params.input?.resumeNumber || 'R'), resumeLanguage: '1' } },
                response: {
                  code: 200,
                  data: {
                    user: { name: 'IM候选人' },
                    candidate: { jobNumber: 'CC_E1' },
                    resume: { resumeNumber: String(params.input?.resumeNumber || 'R'), language: 1, workExperiences: [{ companyName: '司', jobTitle: '岗', description: '述' }] }
                  }
                }
              }),
            exportZhilianOnlineResume: async () => {
              exportCalls += 1
              return okCli({ file: zlPdf, format: 'pdf', suggestedFilename: 'zl.pdf' })
            },
            registerAccountSlot: () => undefined,
            runWithAccountSlot: async (_slot: unknown, fn: () => Promise<unknown>) => fn()
          } as unknown as NodeCliRunner

          const prevCap = process.env.DSH_ZHILIAN_AUTO_EXPORT_DAILY_CAP
          try {
            process.env.DSH_ZHILIAN_AUTO_EXPORT_DAILY_CAP = '1'
            const reg1 = createRecruitingToolRegistry({
              cliRunner: runner,
              coordinator,
              configStore,
              talentPoolStore,
              captureBatchStore
            })
            const byName1 = new Map(reg1.tools.map((t) => [t.name, t]))
            await byName1.get('recruit_channel_greet')!.execute({
              platform: 'zhilian',
              execute: true,
              requestId: 'req-e332-g1',
              input: {
                uid: 'zl_e1',
                jobNumber: 'CC_E1',
                resumeNumber: 'RES_E1',
                greetingText: '您好，看到您在量子测控方向经验扎实，很契合我们在招岗位，方便发份简历吗？',
                candidate: { userId: 'zl_e1', resumeNumber: 'RES_E1', resumeLanguage: '1', jobNumber: 'CC_E1' }
              }
            })
            assert(exportCalls === 0, `cold greet must never auto-export PDF (got ${exportCalls})`)

            // IM resume exports once & persists to disk
            await byName1.get('recruit_channel_resume')!.execute({
              platform: 'zhilian',
              uid: 'zl_im1',
              candidateRef: 'RES_IM1',
              jobId: 'CC_E1',
              input: { jobNumber: 'CC_E1', resumeNumber: 'RES_IM1', resumeLanguage: '1', context: 'im' }
            })
            assert(exportCalls === 1, 'IM resume should export 1 time')
            const store = new ZhilianExportQuotaStore({ workbenchDir: configStore.getWorkbenchDir() })
            assert((await store.getCount('default')) === 1, 'disk counter must persist count=1')

            // Fresh registry simulates DSH restart -> persisted cap blocks 2nd export
            const reg2 = createRecruitingToolRegistry({
              cliRunner: runner,
              coordinator,
              configStore,
              talentPoolStore,
              captureBatchStore
            })
            const byName2 = new Map(reg2.tools.map((t) => [t.name, t]))
            await byName2.get('recruit_channel_resume')!.execute({
              platform: 'zhilian',
              uid: 'zl_im2',
              candidateRef: 'RES_IM2',
              jobId: 'CC_E1',
              input: { jobNumber: 'CC_E1', resumeNumber: 'RES_IM2', resumeLanguage: '1', context: 'im' }
            })
            assert(exportCalls === 1, 'persisted cap must survive restart')
          } finally {
            if (prevCap === undefined) delete process.env.DSH_ZHILIAN_AUTO_EXPORT_DAILY_CAP
            else process.env.DSH_ZHILIAN_AUTO_EXPORT_DAILY_CAP = prevCap
          }

          // TMPDIR sanitization rejects /tmp/oacp-*
          const env = buildEnhancedProcessEnv({
            baseEnv: { PATH: '/usr/bin', TMPDIR: '/tmp/oacp-501/dead', TEMP: '/tmp/oacp-501/dead', TMP: '/nonexistent' }
          })
          assert(
            Boolean(env.TMPDIR) &&
              !isUnsafeEphemeralTempPath(env.TMPDIR) &&
              env.TEMP === env.TMPDIR &&
              env.TMP === env.TMPDIR &&
              fsSync.statSync(env.TMPDIR!).isDirectory(),
            'buildEnhancedProcessEnv must sanitize /tmp/oacp-* into verified writable temp dir'
          )

          return '智联打招呼 0 自动导出 PDF，日上限 15/天持久化跨重启生效，/tmp/oacp-* TMPDIR 已自动净化回落可写目录'
        })
    )
  )

  // E-332-02: Off-platform solicitation hard guard (zero false positives) + send-message 140-char cap + docs & @xs parity
  cases.push(
    await runCase(
      'E-332-02',
      '四平台零网络防引流硬门禁（OFF_PLATFORM_SOLICITATION_BLOCKED，技术词零误杀）+ send 140 字上限 + 预设手册与 @xs 55/55 齐备',
      async () =>
        withTempDir(async (dir) => {
          for (const bad of [
            '我们可以先加微信沟通',
            '手机上操作不方便可以用 WPS 转成Word发我',
            '留个电话或加vx电话联系'
          ]) {
            const c = validateOffPlatformSolicitation(bad)
            assert(!c.ok && c.code === OFF_PLATFORM_SOLICITATION_BLOCKED_ERROR_CODE, `must block: ${bad}`)
          }
          for (const ok of [
            '看到您熟悉微信小程序和微信支付，很匹配我们在招岗位，方便发简历吗？',
            '看到您深耕微信公众号与微信生态开发，方便进一步沟通吗？',
            '看到您在电话销售方向经验丰富，方便聊聊吗？'
          ]) {
            assert(validateOffPlatformSolicitation(ok).ok, `must allow legit tech/JD phrase: ${ok}`)
          }
          assert(MESSAGE_MAX_CHARS === 140, 'send max must be 140')
          assert(!validateSendMessageTextLength('测'.repeat(141)).ok, '141-char send must reject')
          assert(validateSendMessageTextLength('测'.repeat(140)).ok, '140-char send must pass')

          let cliSpawns = 0
          const host = createRecruitingHostPlugin({
            hrWorkspace: dir,
            platformStateRoot: path.join(dir, 'state'),
            secretStoreOptions: { mode: 'memory' },
            handoverCooldownRangeMs: [0, 0],
            cliExecutor: async () => {
              cliSpawns += 1
              return { stdout: '{}', stderr: '', exitCode: 0, signal: null, durationMs: 1 }
            }
          })
          try {
            const sendTool = createRecruitingDshTools(host, createFallbackDshToolsModule()).find(
              (t) => t.name === 'recruit_channel_send'
            )!
            for (const platform of ['boss', 'zhilian', 'liepin', '51job'] as PlatformId[]) {
              const r1 = (await sendTool.execute(
                { platform, execute: true, uid: 'u1', message: '方便加个微信聊吗' },
                { signal: new AbortController().signal }
              )) as Record<string, unknown>
              assert(r1.ok === false && r1.errorCode === 'OFF_PLATFORM_SOLICITATION_BLOCKED', `${platform} must block solicitation`)
              const r2 = (await sendTool.execute(
                { platform, execute: true, uid: 'u1', message: '您好'.repeat(75) },
                { signal: new AbortController().signal }
              )) as Record<string, unknown>
              assert(r2.ok === false && r2.errorCode === 'MESSAGE_TOO_LONG', `${platform} must block >140 send`)
            }
            assert(cliSpawns === 0, `expected 0 CLI spawns, got ${cliSpawns}`)
          } finally {
            host.dispose()
          }

          const registeredToolNames = buildRecruitingDshToolSpecs({} as never, {} as never, {} as never).map(
            (t) => t.name
          )
          assert(
            registeredToolNames.length === 58 &&
              ALL_RECRUITING_TOOL_NAMES.length === 58 &&
              registeredToolNames.every((name) => ALL_RECRUITING_TOOL_NAMES.includes(name)),
            `@xs tools.deny must stay 58/58`
          )
          // Verify presets/skills manuals updated
          const zlSkill = await fs.readFile(
            path.join(REPO_ROOT, 'presets/skills/zhilian-cli-manual/SKILL.md'),
            'utf8'
          )
          assert(
            zlSkill.includes('OFF_PLATFORM_SOLICITATION_BLOCKED') &&
              zlSkill.includes('MESSAGE_TOO_LONG') &&
              zlSkill.includes('MULTI_DEVICE_COLLISION_SUSPECTED'),
            'zhilian-cli-manual must document Item #332 guards'
          )

          return '四平台零网络拦截 Dec15 引流话术且微信小程序/支付/公众号/生态/电话销售零误杀，send 140 字硬上限生效，@xs 55/55 完整'
        })
    )
  )

  // E-332-03: Handover cooldown fix + lock label accuracy + MULTI_DEVICE_COLLISION_SUSPECTED & ZHILIAN_ERROR_CIRCUIT_OPEN
  cases.push(
    await runCase(
      'E-332-03',
      'WebView<->CLI 切换冷却不再跳过、下载锁标签精准作用域、多设备 401 碰撞与熔断健康信号全链路可见',
      async () =>
        withTempDir(async (dir) => {
          let nowMs = 1_770_000_000_000
          const sleeps: number[] = []
          const coordinator = new ChannelSessionCoordinator({
            hrWorkspace: path.join(dir, 'ws'),
            platformStateRoot: path.join(dir, 'state'),
            now: () => nowMs,
            sleep: async (ms) => {
              sleeps.push(ms)
              nowMs += ms
            },
            handoverCooldownRangeMs: [5_000, 10_000],
            skip51jobTokenExchange: true
          })
          coordinator.registerProtocolClient('zhilian', {
            whoami: async () => okCli({ accountName: 'EvalZL', accountId: '1259139953' }),
            quota: async () => okCli({}),
            abortActive: () => undefined
          })
          await coordinator.syncFromBrowserSnapshot('zhilian', {
            capturedAt: new Date(nowMs).toISOString(),
            cookies: [
              { name: 'at', value: 'a', domain: '.zhaopin.com', path: '/' },
              { name: 'rt', value: 'r', domain: '.zhaopin.com', path: '/' }
            ]
          })
          nowMs += 30_000
          await coordinator.enterAiMode('zhilian', { lockMode: 'auto_turn' })
          const released = await coordinator.releaseToHumanAfterTask('zhilian')
          assert(computeSlotAiReadiness(released).aiCanExecute === true, 'Item #315 idle readiness preserved')
          nowMs += 2_000
          sleeps.length = 0
          await coordinator.enterAiMode('zhilian', { lockMode: 'auto_turn' })
          assert(sleeps.length >= 1 && sleeps[0]! >= 5_000, 'handover cooldown must enforce 5-10s after auto_turn release')

          // Lock label check
          assert(
            describePlatformToolAction('zhilian', 'recruit_channel_download') === '正在下载智联招聘附件简历原件',
            'download tool must use download label'
          )
          assert(
            !describePlatformToolAction('zhilian', 'pre_download_probe').includes('正在下载'),
            'non-download substring must not trigger download label'
          )

          // Health signals check (use current wall-clock time so runRecruitingDiagnostics matches 24h window)
          const realNowMs = Date.now()
          const zhilianDir = path.join(dir, 'state', 'zhilian-operations')
          const resolvedDir = path.join(zhilianDir, 'resolved-stops')
          await fs.mkdir(resolvedDir, { recursive: true })
          for (let i = 0; i < 3; i += 1) {
            await fs.writeFile(
              path.join(resolvedDir, `stop-${i}.json`),
              JSON.stringify({ code: 'ZHILIAN_SESSION_INVALID', httpStatus: 401, stoppedAt: new Date(realNowMs - 60_000 * (i + 1)).toISOString() }),
              'utf8'
            )
          }
          const health = await inspectZhilianHealthSignals(zhilianDir, { now: () => realNowMs })
          assert(
            health.multiDeviceCollision?.code === MULTI_DEVICE_COLLISION_SUSPECTED_CODE && health.collision401Count24h === 3,
            '3x 401 in 24h must surface MULTI_DEVICE_COLLISION_SUSPECTED'
          )
          assert(isProtectiveCooldownCode(ZHILIAN_ERROR_CIRCUIT_OPEN_CODE), 'ZHILIAN_ERROR_CIRCUIT_OPEN must be protective cooldown')

          const fault = classifyToolOrCliFault({
            platform: 'zhilian',
            errorCode: MULTI_DEVICE_COLLISION_SUSPECTED_CODE,
            errorMessage: '3x 401 kicks'
          })
          assert(fault?.shouldReport === true && fault.severity === 'p1', 'incident-reporter must surface collision p1')

          const host = createRecruitingHostPlugin({
            hrWorkspace: path.join(dir, 'ws'),
            platformStateRoot: path.join(dir, 'state'),
            secretStoreOptions: { mode: 'memory' },
            skip51jobTokenExchange: true,
            handoverCooldownRangeMs: [0, 0],
            cliExecutor: async ({ args }) =>
              args.includes('-v')
                ? { stdout: 'v24.14.1\n', stderr: '', exitCode: 0, signal: null, durationMs: 1 }
                : { stdout: JSON.stringify({ ok: true, data: { issues: [] } }), stderr: '', exitCode: 0, signal: null, durationMs: 1 }
          })
          try {
            const diag = await runRecruitingDiagnostics({
              configStore: host.configStore,
              zhiyuClient: host.zhiyuClient,
              channelCoordinator: host.coordinator,
              cliRunner: host.cliRunner,
              executor: async ({ args }) =>
                args.includes('-v')
                  ? { stdout: 'v24.14.1\n', stderr: '', exitCode: 0, signal: null, durationMs: 1 }
                  : { stdout: JSON.stringify({ ok: true, data: { issues: [] } }), stderr: '', exitCode: 0, signal: null, durationMs: 1 }
            })
            const zlItem = diag.items.find((i) => i.id === 'zhilian')
            assert(
              zlItem?.status === 'warn' && zlItem.summary.includes(MULTI_DEVICE_COLLISION_SUSPECTED_CODE),
              'diagnostics must surface MULTI_DEVICE_COLLISION_SUSPECTED'
            )
          } finally {
            host.dispose()
          }

          return 'auto_turn 释放后立即重入强制执行 5~10s 冷却、下载锁标签精准收窄、401 多设备碰撞与熔断全链路可观测'
        })
    )
  )

  const passed = cases.filter((c) => c.passed).length
  const failed = cases.length - passed
  const totalDurationMs = cases.reduce((acc, c) => acc + c.durationMs, 0)
  return {
    suite: 'Item #332 Zhilian P0+P1 Hardening & TMPDIR Sanitization Eval (E-332-01~03)',
    timestamp: new Date().toISOString(),
    total: cases.length,
    passed,
    failed,
    totalDurationMs,
    cases
  }
}

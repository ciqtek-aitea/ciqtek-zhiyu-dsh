import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  DEFAULT_BOSS_RECOMMEND_GREETING_FALLBACK,
  DEFAULT_ZHILIAN_GREETING_FALLBACK,
  GREETING_MAX_CHARS,
  GREETING_RECOMMENDED_MAX_CHARS,
  GREETING_RECOMMENDED_MIN_CHARS,
  validateGreetingTextLength
} from '../src/shared/greeting-policy.js'
import type { PlatformId } from '../src/shared/types.js'
import {
  BENIGN_NON_FAULT_CODES,
  IncidentReporter,
  SpecialistBlockerWatcher,
  classifyToolOrCliFault,
  createFallbackDshToolsModule,
  createRecruitingDshTools,
  createRecruitingHostPlugin,
  isBenignNonFaultError
} from '../src/host/index.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(__dirname, '..', '..', '..')

export interface Item320EvalCaseResult {
  id: string
  name: string
  passed: boolean
  skipped?: boolean
  durationMs: number
  detail: string
  error?: string
}

export interface Item320EvalReport {
  suite: string
  timestamp: string
  total: number
  passed: number
  failed: number
  totalDurationMs: number
  cases: Item320EvalCaseResult[]
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message)
}

async function runCase(
  id: string,
  name: string,
  fn: () => Promise<string>
): Promise<Item320EvalCaseResult> {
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
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-eval-320-'))
  try {
    return await fn(dir)
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
}

function buildText(len: number): string {
  const seed = '您好，看到您在量子测控与低温超导方向有扎实工程经验，与我们在招核心岗位高度匹配，方便进一步沟通并分享附件简历吗？'
  const chars = Array.from(seed)
  const out: string[] = []
  while (out.length < len) out.push(chars[out.length % chars.length]!)
  return out.join('')
}

export async function runItem320GoldenEvalSuite(): Promise<Item320EvalReport> {
  const cases: Item320EvalCaseResult[] = []

  // E-320-01: 4-platform pre-network 75-char hard cap + exact boundary & zero-truncation + send unblocked
  cases.push(
    await runCase(
      'E-320-01',
      '四平台首聊打招呼 35–60 字推荐 / 75 字硬上限零网络硬拒（GREETING_TOO_LONG）且不拦截多轮 send',
      async () =>
        withTempDir(async (dir) => {
          assert(validateGreetingTextLength(buildText(35)).ok, '35 chars must pass')
          assert(validateGreetingTextLength(buildText(60)).ok, '60 chars must pass')
          assert(validateGreetingTextLength(buildText(75)).ok, '75 chars must pass')
          const over76 = validateGreetingTextLength(buildText(76))
          assert(!over76.ok && over76.code === 'GREETING_TOO_LONG', '76 chars must reject with GREETING_TOO_LONG')
          const over120 = validateGreetingTextLength(buildText(120))
          assert(
            !over120.ok &&
              over120.code === 'GREETING_TOO_LONG' &&
              over120.normalizedText.length === 120,
            '120 chars must reject without silent truncation'
          )

          for (const fallback of [
            DEFAULT_BOSS_RECOMMEND_GREETING_FALLBACK,
            DEFAULT_ZHILIAN_GREETING_FALLBACK
          ]) {
            const c = validateGreetingTextLength(fallback)
            assert(
              c.ok &&
                c.length >= GREETING_RECOMMENDED_MIN_CHARS &&
                c.length <= GREETING_RECOMMENDED_MAX_CHARS &&
                c.length <= GREETING_MAX_CHARS,
              `built-in fallback must be cleanly inside 35-60 chars (got ${c.length})`
            )
          }

          let cliSpawns = 0
          const host = createRecruitingHostPlugin({
            hrWorkspace: dir,
            platformStateRoot: path.join(dir, 'state'),
            secretStoreOptions: { mode: 'memory' },
            handoverCooldownRangeMs: [0, 0],
            cliExecutor: async () => {
              cliSpawns += 1
              return {
                stdout: JSON.stringify({ ok: true, data: {} }),
                stderr: '',
                exitCode: 0,
                signal: null,
                durationMs: 1
              }
            }
          })

          try {
            const dshGreet = createRecruitingDshTools(host, createFallbackDshToolsModule()).find(
              (t) => t.name === 'recruit_channel_greet'
            )!
            const platforms: PlatformId[] = ['boss', 'zhilian', 'liepin', '51job']
            const longText = buildText(86)
            for (const platform of platforms) {
              const args =
                platform === 'boss'
                  ? { platform, execute: true, source: 'recommend', uid: '1001', template: longText }
                  : { platform, execute: true, candidateRef: `${platform}_1`, input: { message: longText } }
              const regRes = (await host.toolRegistry.invokeTool('recruit_channel_greet', args)) as Record<
                string,
                unknown
              >
              assert(regRes.ok === false && regRes.errorCode === 'GREETING_TOO_LONG', `${platform} tools.ts must reject`)
              const dshRes = (await dshGreet.execute(args, {
                signal: new AbortController().signal
              })) as Record<string, unknown>
              assert(dshRes.ok === false && dshRes.errorCode === 'GREETING_TOO_LONG', `${platform} dsh-plugin.ts must reject`)
              const runnerRes = await host.cliRunner.channelGreet(platform, {
                input: platform === 'boss' ? { source: 'recommend', template: longText } : { greetingText: longText },
                execute: true
              })
              assert(
                runnerRes.ok === false && runnerRes.errorCode === 'GREETING_TOO_LONG',
                `${platform} node-cli-runner.ts must reject`
              )
            }
            assert(cliSpawns === 0, `expected 0 CLI spawns on GREETING_TOO_LONG, got ${cliSpawns}`)

            // Normal multi-turn send (>75 chars) MUST NOT be blocked by GREETING_TOO_LONG
            await host.coordinator.syncFromBrowserSnapshot('liepin', {
              capturedAt: new Date().toISOString(),
              cookies: [
                { name: 'UniqueKey', value: 'uk_tok_320', domain: '.liepin.com', path: '/' },
                { name: 'XSRF-TOKEN', value: 'xsrf_tok_320', domain: '.liepin.com', path: '/', httpOnly: false }
              ]
            })
            cliSpawns = 0
            const sendRes = (await host.toolRegistry.invokeTool('recruit_channel_send', {
              platform: 'liepin',
              execute: false,
              candidateRef: 'lp_1',
              message: buildText(120)
            })) as Record<string, unknown>
            assert(sendRes.ok === true && sendRes.errorCode === null, 'recruit_channel_send >75 chars must not be blocked')
            assert(cliSpawns >= 1, `expected CLI spawn for send preview, got ${cliSpawns}`)

            return '四平台（BOSS/智联/猎聘/51job）三层零网络拦截 76/86/120 字打招呼，35/60/75 与内置兜底话术全部通过，send 120 字不受影响'
          } finally {
            host.dispose()
          }
        })
    )
  )

  // E-320-02: Benign watcher/reporter classification + presets & 5 SKILL.md manuals parity
  cases.push(
    await runCase(
      'E-320-02',
      'GREETING_TOO_LONG 零风控误报（Watcher/IncidentReporter 静默忽略）且人设与 5 份手册规则齐备',
      async () =>
        withTempDir(async (dir) => {
          assert(BENIGN_NON_FAULT_CODES.has('GREETING_TOO_LONG'), 'BENIGN_NON_FAULT_CODES must contain GREETING_TOO_LONG')
          assert(isBenignNonFaultError('GREETING_TOO_LONG', '打招呼语过长'), 'isBenignNonFaultError must return true')

          const host = createRecruitingHostPlugin({
            hrWorkspace: dir,
            platformStateRoot: path.join(dir, 'state'),
            secretStoreOptions: { mode: 'memory' }
          })
          try {
            const reporter = new IncidentReporter({
              configStore: host.configStore,
              platformStateRoot: path.join(dir, 'state'),
              fetchImpl: (async () => {
                throw new Error('IncidentReporter must not report GREETING_TOO_LONG')
              }) as typeof globalThis.fetch
            })
            const classified = classifyToolOrCliFault({
              platform: 'zhilian',
              subcommand: 'greet',
              errorCode: 'GREETING_TOO_LONG',
              errorMessage: '首聊打招呼语过长（当前 95 字，超过代码硬上限 75 字）',
              exitCode: 3
            })
            assert(classified === null, 'classifyToolOrCliFault must ignore GREETING_TOO_LONG')
            reporter.reportToolOrCliFailure({
              platform: 'zhilian',
              subcommand: 'greet',
              errorCode: 'GREETING_TOO_LONG',
              errorMessage: '首聊打招呼语过长（当前 95 字，超过代码硬上限 75 字）',
              exitCode: 3
            })
            reporter.dispose()

            const watcher = new SpecialistBlockerWatcher({
              configStore: host.configStore,
              platformStateRoot: path.join(dir, 'state')
            })
            watcher.observeToolOrCliBlocker({
              platform: 'boss',
              errorCode: 'GREETING_TOO_LONG',
              errorMessage: '首聊打招呼语过长（当前 95 字，超过代码硬上限 75 字）'
            })
            assert(watcher.listActiveAlerts().length === 0, 'SpecialistBlockerWatcher must ignore GREETING_TOO_LONG')
            watcher.dispose()
          } finally {
            host.dispose()
          }

          const files = [
            'presets/bots-team.json',
            'presets/zhiyu-recruiting/AGENTS.md',
            'presets/skills/zp-dispatch-playbook/SKILL.md',
            'presets/skills/boss-cli-manual/SKILL.md',
            'presets/skills/zhilian-cli-manual/SKILL.md',
            'presets/skills/liepin-cli-manual/SKILL.md',
            'presets/skills/51job-cli-manual/SKILL.md'
          ]
          for (const rel of files) {
            const text = await fs.readFile(path.join(REPO_ROOT, rel), 'utf8')
            assert(
              text.includes('35–60 字') &&
                text.includes('75 字') &&
                text.includes('GREETING_TOO_LONG') &&
                text.includes('严禁生硬截断'),
              `${rel} missing Item #320 greeting length rule`
            )
          }

          return 'Watcher/IncidentReporter 对 GREETING_TOO_LONG 零告警，bots-team.json / AGENTS.md / 5 份 SKILL.md 全部落地 35–60 / 75 字铁律'
        })
    )
  )

  const passed = cases.filter((c) => c.passed).length
  const failed = cases.length - passed
  const totalDurationMs = cases.reduce((acc, c) => acc + c.durationMs, 0)
  return {
    suite: 'Item #320 4-Platform First-Touch Greeting Length Cap Eval (E-320-01~02)',
    timestamp: new Date().toISOString(),
    total: cases.length,
    passed,
    failed,
    totalDurationMs,
    cases
  }
}

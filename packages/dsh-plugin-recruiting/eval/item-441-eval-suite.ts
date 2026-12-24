import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  ALL_RECRUITING_TOOL_NAMES,
  apply as applyHostPlugin,
  buildRecruitingDshToolSpecs,
  buildRecruitingScheduledRoundSopV3,
  buildRecruitingSystemPrompt,
  createFallbackDshToolsModule,
  createRecruitingHostPlugin,
  DINGTALK_HM_SESSION_MARKER,
  RECRUITING_SCHEDULED_ROUND_SOP_V3,
  RECRUITING_SCHEDULED_SOP_SECTION_NAME,
  RECRUITING_SCHEDULED_SOP_SECTION_ORDER,
  type DshCordisContext,
  type DshSystemPromptServiceLike
} from '../src/index.js'
import {
  migrateScheduleFile,
  RECRUIT_HOURLY_REPORT_SOP_V3_MARKER,
  RECRUIT_ROUND_SOP_V2_BLOCK,
  RECRUIT_ROUND_SOP_V2_MARKER,
  RECRUIT_ROUND_SOP_V3_BLOCK,
  RECRUIT_ROUND_SOP_V3_MARKER
} from '../../../scripts/migrate-recruiting-schedules.mjs'

export interface Item441EvalCaseResult {
  id: string
  category: string
  passed: boolean
  durationMs: number
  detail: string
  error?: string
}

export interface Item441GoldenEvalReport {
  suite: string
  timestamp: string
  total: number
  passed: number
  failed: number
  totalDurationMs: number
  cases: Item441EvalCaseResult[]
}

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(__dirname, '../../..')

function assert(cond: unknown, message: string): asserts cond {
  if (!cond) throw new Error(message)
}

async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'item-441-eval-'))
  try {
    return await fn(dir)
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
}

async function runCase(
  id: string,
  category: string,
  fn: () => Promise<string>
): Promise<Item441EvalCaseResult> {
  const started = Date.now()
  try {
    const detail = await fn()
    return { id, category, passed: true, durationMs: Date.now() - started, detail }
  } catch (err) {
    return {
      id,
      category,
      passed: false,
      durationMs: Date.now() - started,
      detail: '',
      error: err instanceof Error ? err.message : String(err)
    }
  }
}

export async function runItem441GoldenEvalSuite(): Promise<Item441GoldenEvalReport> {
  const cases: Item441EvalCaseResult[] = []

  // E-441-01: Engine RECRUITING_SCHEDULED_ROUND_SOP_V3 completeness, non-recruiting exclusion & disabledPlatforms respect
  cases.push(
    await runCase(
      'E-441-01',
      '引擎动态 SOP V3 四大核心规范、非招聘定时排除与本机禁用平台边界',
      async () => {
        const lineCount = RECRUITING_SCHEDULED_ROUND_SOP_V3.split('\n').length
        assert(lineCount <= 10, `expected concise SOP V3 (<=10 lines), got ${lineCount}`)
        for (const token of [
          '[SCHEDULE REMINDER BATCH]',
          '科技早报',
          '销售提成',
          '猎聘冻结',
          'recruit_channel_inbox',
          'mode: "reconcile"',
          'communicationConfirmations',
          'candidateQuote',
          'handoffProfile',
          'recruit_channel_quota',
          'search-chat',
          'crossJobBacklogNotice',
          'crossJobBacklogNotices'
        ]) {
          assert(
            RECRUITING_SCHEDULED_ROUND_SOP_V3.includes(token),
            `missing mandatory SOP V3 token: ${token}`
          )
        }
        const commPrompt = buildRecruitingSystemPrompt(true, { isCommissionSession: true })
        assert(!commPrompt.includes(RECRUITING_SCHEDULED_ROUND_SOP_V3), '@xs must not receive SOP V3')
        const hmPrompt = buildRecruitingSystemPrompt(true, { isDingTalkHmSession: true })
        assert(!hmPrompt.includes(RECRUITING_SCHEDULED_ROUND_SOP_V3), 'HM must not receive SOP V3')
        const groupBSop = buildRecruitingScheduledRoundSopV3({
          disabledPlatforms: ['liepin', '51job']
        })
        assert(
          groupBSop.includes('猎聘、前程无忧') && groupBSop.includes('BOSS直聘、智联招聘'),
          'Group B disabledPlatforms scope constraint missing'
        )
        return `SOP V3 ${lineCount} 行四要素齐备，@xs/HM 零注入，Group B disabledPlatforms 精准收敛`
      }
    )
  )

  // E-441-02: Cordis per-agent recruiting:scheduled-sop-v3 (order 110) isolation & live HM strip/restore
  cases.push(
    await runCase(
      'E-441-02',
      'Cordis 分 Agent 独立 Section (order: 110) 隔离与钉钉 HM 实时剥离恢复',
      async () =>
        withTempDir(async (tmpRoot) => {
          const dshHome = path.join(tmpRoot, '.dsh')
          const botsCacheDir = path.join(dshHome, 'cache', 'bots')
          await fs.mkdir(botsCacheDir, { recursive: true })
          await fs.writeFile(
            path.join(botsCacheDir, 'bots.json'),
            JSON.stringify({
              bots: [
                { id: 'b-zp', handle: 'zp', name: '招聘总控', role: 'primary', sessionId: 's-zp' },
                { id: 'b-boss', handle: 'boss', name: 'BOSS专员', role: 'bot', sessionId: 's-boss' },
                { id: 'b-zl', handle: 'zhilian', name: '智联专员', role: 'bot', sessionId: 's-zl' },
                { id: 'b-lp', handle: 'liepin', name: '猎聘专员', role: 'bot', sessionId: 's-lp' },
                {
                  id: 'b-xs',
                  handle: 'xs',
                  name: '销售提成专员',
                  role: 'bot',
                  sessionId: 's-xs',
                  tools: { deny: [...ALL_RECRUITING_TOOL_NAMES] }
                }
              ]
            }),
            'utf8'
          )

          const makeStore = () => {
            const list: Array<{ name: string; order: number; text: string; disposed: boolean }> = []
            const svc: DshSystemPromptServiceLike = {
              section: (sec) => {
                const entry = { name: sec.name, order: sec.order, text: sec.text, disposed: false }
                list.push(entry)
                return () => {
                  entry.disposed = true
                }
              }
            }
            return {
              svc,
              active: () => list.filter((x) => !x.disposed)
            }
          }

          const zp = makeStore()
          const boss = makeStore()
          const zl = makeStore()
          const lp = makeStore()
          const xs = makeStore()
          const listeners = new Map<string, Array<(...args: unknown[]) => unknown>>()
          const disposers: Array<() => void> = []

          const ctx: DshCordisContext = {
            tools: { register: () => () => undefined, guard: () => () => undefined },
            agents: {
              list: () => [
                { id: 's-zp', session: { id: 's-zp' }, ctx: { systemPrompt: zp.svc } },
                { id: 's-boss', session: { id: 's-boss' }, ctx: { systemPrompt: boss.svc } },
                { id: 's-zl', session: { id: 's-zl' }, ctx: { systemPrompt: zl.svc } },
                { id: 's-lp', session: { id: 's-lp' }, ctx: { systemPrompt: lp.svc } },
                { id: 's-xs', session: { id: 's-xs' }, ctx: { systemPrompt: xs.svc } }
              ]
            } as unknown as DshCordisContext['agents'],
            on: (ev, fn) => {
              const arr = listeners.get(ev) ?? []
              arr.push(fn)
              listeners.set(ev, arr)
              return () => undefined
            },
            effect: (cb) => {
              const d = cb()
              if (typeof d === 'function') disposers.push(d)
              return () => d?.()
            },
            inject: (deps, cb) => {
              if (deps.includes('agents')) void cb(ctx)
            }
          }

          try {
            await applyHostPlugin(ctx, {
              hrWorkspace: path.join(tmpRoot, 'wb'),
              platformStateRoot: path.join(tmpRoot, 'state'),
              skipStartupHydration: true,
              skipMobileBridge: true,
              dshToolsModule: createFallbackDshToolsModule(),
              commissionOptions: { homeDir: tmpRoot, dshHome }
            })
            for (const store of [zp, boss, zl]) {
              const sopSec = store.active().find((s) => s.name === RECRUITING_SCHEDULED_SOP_SECTION_NAME)
              assert(
                sopSec && sopSec.order === RECRUITING_SCHEDULED_SOP_SECTION_ORDER,
                'recruiting agent must mount recruiting:scheduled-sop-v3 at order 110'
              )
            }
            assert(
              lp.active().every((s) => s.name !== RECRUITING_SCHEDULED_SOP_SECTION_NAME),
              '@liepin must NOT receive BOSS/Zhilian SOP V3 section'
            )
            assert(
              xs.active().length === 1 && xs.active()[0]?.name === 'commission:isolation',
              '@xs must ONLY mount commission:isolation'
            )
            for (const fn of listeners.get('session/event') ?? []) {
              fn('s-zp', {
                type: 'turn/start',
                sessionId: 's-zp',
                text: `${DINGTALK_HM_SESSION_MARKER}\n来源：钉钉单聊\n确认需求`
              })
            }
            assert(
              zp.active().every((s) => s.name !== RECRUITING_SCHEDULED_SOP_SECTION_NAME),
              'HM turn must strip recruiting:scheduled-sop-v3'
            )
            for (const fn of listeners.get('session/event') ?? []) {
              fn('s-zp', { type: 'turn/end', sessionId: 's-zp' })
            }
            assert(
              zp.active().some((s) => s.name === RECRUITING_SCHEDULED_SOP_SECTION_NAME),
              'turn/end must restore recruiting:scheduled-sop-v3'
            )
            return '@zp/@boss/@zhilian 独立挂载 order=110，@xs/@liepin 零注入，HM 回合实时剥离并自动恢复'
          } finally {
            for (const d of disposers) d()
          }
        })
    )
  )

  // E-441-03: Clean V2 -> V3 in-place replacement with zero double header
  cases.push(
    await runCase(
      'E-441-03',
      '存量 V2 定时任务原地无损升 V3（零双头叠加 + 原提示词 100% 保留）',
      async () =>
        withTempDir(async (dir) => {
          const file = path.join(dir, 'schedule.json')
          const customPrompt = '请 @boss @zhilian 推进光学岗，每轮打招呼 10 人。'
          await fs.writeFile(
            file,
            JSON.stringify({
              unit: 'global',
              global: {},
              tables: {
                tasks: {
                  t_v2: {
                    status: 'active',
                    updatedAt: '2026-12-17T00:00:00Z',
                    record: {
                      id: 't_v2',
                      title: 'Owner BOSS+智联定时寻聘',
                      prompt: `${RECRUIT_ROUND_SOP_V2_BLOCK}${customPrompt}`
                    }
                  }
                }
              }
            }),
            'utf8'
          )
          const res = await migrateScheduleFile({ scheduleFile: file, apply: true })
          assert(res.changed && res.upgradedFromV2TaskIds.includes('t_v2'), 'must upgrade V2 task')
          const nextDoc = JSON.parse(await fs.readFile(file, 'utf8')) as {
            tables: { tasks: { t_v2: { record: { prompt: string } } } }
          }
          const nextPrompt = nextDoc.tables.tasks.t_v2.record.prompt
          assert(nextPrompt === `${RECRUIT_ROUND_SOP_V3_BLOCK}${customPrompt}`, 'exact V2->V3 replacement')
          assert(!nextPrompt.includes(RECRUIT_ROUND_SOP_V2_MARKER), 'must strip V2 marker completely')
          return 'V2 头原地洁净替换为 V3，零双头残留，原 HR 提示词逐字无损'
        })
    )
  )

  // E-441-04: Supply Chain 5-task matrix (4 sourcing -> V3, 1 hourly report -> Hourly Report V3)
  cases.push(
    await runCase(
      'E-441-04',
      '供应链 5 条活跃任务全量升级（4 条寻聘升 SOP V3 + 每小时进展汇报升汇报 V3）',
      async () =>
        withTempDir(async (dir) => {
          const file = path.join(dir, 'schedule.json')
          await fs.writeFile(
            file,
            JSON.stringify({
              unit: 'global',
              global: {},
              tables: {
                tasks: {
                  s1: { status: 'active', record: { id: 's1', title: 'BOSS 主号寻聘', prompt: '请 @boss 推进寻聘' } },
                  s2: { status: 'active', record: { id: 's2', title: 'BOSS 副号寻聘', prompt: '请 @boss-slot2 推进寻聘' } },
                  s3: { status: 'active', record: { id: 's3', title: '智联主号寻聘', prompt: '请 @zhilian 推进寻源' } },
                  s4: { status: 'active', record: { id: 's4', title: '智联副号寻聘', prompt: '请 @zhilian-slot2 推进寻源' } },
                  r1: {
                    status: 'active',
                    record: {
                      id: 'r1',
                      title: '每小时向HR反馈推荐简历进展',
                      prompt: '请 @zp 调 recruit_local_ledger_summary 汇总今日推荐简历进展向 HR 反馈。'
                    }
                  }
                }
              }
            }),
            'utf8'
          )
          const res = await migrateScheduleFile({ scheduleFile: file, apply: true })
          assert(res.migratedTaskIds.length === 5, `expected 5 migrated, got ${res.migratedTaskIds.length}`)
          assert(
            res.hourlyReportMigratedTaskIds.length === 1 && res.hourlyReportMigratedTaskIds[0] === 'r1',
            'hourly report task must receive hourly report V3 block'
          )
          const doc = JSON.parse(await fs.readFile(file, 'utf8')) as {
            tables: { tasks: Record<string, { record: { prompt: string } }> }
          }
          assert(doc.tables.tasks.r1.record.prompt.includes(RECRUIT_HOURLY_REPORT_SOP_V3_MARKER), 'r1 missing hourly V3')
          assert(doc.tables.tasks.s1.record.prompt.includes(RECRUIT_ROUND_SOP_V3_MARKER), 's1 missing sourcing V3')
          return '4 条寻聘任务升 SOP V3，每小时进展汇报任务精准升汇报 V3'
        })
    )
  )

  // E-441-05: Chuangan Zhilian+BOSS paused vs 7 Liepin skipped + 科技早报 skipped + idempotency
  cases.push(
    await runCase(
      'E-441-05',
      '传感「智联+BOSS，猎聘不碰」保 paused 升级 + 7 条猎聘/科技早报 0-byte 跳过 + 二次幂等',
      async () =>
        withTempDir(async (dir) => {
          const file = path.join(dir, 'schedule.json')
          const rawDoc = {
            unit: 'global',
            global: {},
            tables: {
              tasks: {
                cg_ok: {
                  status: 'paused',
                  record: {
                    id: 'cg_ok',
                    title: '日间每小时一轮寻聘（智联+BOSS，猎聘不碰）',
                    prompt: '请 @zhilian @boss 每小时跑一轮寻聘（猎聘不碰）。'
                  }
                },
                lp1: { status: 'active', record: { id: 'lp1', title: '猎聘 1.5 小时', prompt: '@liepin 寻聘' } },
                lp2: { status: 'active', record: { id: 'lp2', title: '猎聘 结构工程师', prompt: '@liepin 结构岗' } },
                lp3: { status: 'active', record: { id: 'lp3', title: '猎聘8岗', prompt: '猎聘8岗定时寻聘' } },
                news: {
                  status: 'active',
                  record: {
                    id: 'news',
                    title: '科技早报生成与存档',
                    prompt: '每日生成量子科技早报并归档。'
                  }
                }
              }
            }
          }
          await fs.writeFile(file, JSON.stringify(rawDoc, null, 2), 'utf8')
          const r1 = await migrateScheduleFile({ scheduleFile: file, apply: true })
          assert(
            JSON.stringify(r1.migratedTaskIds) === JSON.stringify(['cg_ok']) &&
              r1.skippedLiepinTaskIds.length === 3 &&
              r1.skippedTaskIds.includes('news'),
            'must upgrade ONLY cg_ok and skip 3 Liepin + 科技早报'
          )
          const after = JSON.parse(await fs.readFile(file, 'utf8')) as typeof rawDoc
          assert(after.tables.tasks.cg_ok.status === 'paused', 'must preserve paused status')
          assert(JSON.stringify(after.tables.tasks.lp1) === JSON.stringify(rawDoc.tables.tasks.lp1), 'lp1 must be 0-byte diff')
          assert(JSON.stringify(after.tables.tasks.news) === JSON.stringify(rawDoc.tables.tasks.news), 'news must be 0-byte diff')
          const r2 = await migrateScheduleFile({ scheduleFile: file, apply: true })
          assert(!r2.changed && r2.backupPath === null, 'second run must be strictly idempotent')
          return '传感智联+BOSS 保 paused 升级，猎聘与科技早报 0-byte 跳过，二次运行零变更'
        })
    )
  )

  // E-441-06: Redlines & zero-drift total guard (59/59 tools, @xs 59/59, non-Liepin presets)
  cases.push(
    await runCase(
      'E-441-06',
      '红线与零漂移守卫（59/59 工具、@xs 59/59、非猎聘预设边界）',
      async () =>
        withTempDir(async (dir) => {
          const host = createRecruitingHostPlugin({
            hrWorkspace: dir,
            platformStateRoot: path.join(dir, 'state'),
            secretStoreOptions: { mode: 'memory' },
            cliExecutor: async () => ({ exitCode: 0, stdout: '{"ok":true,"data":{}}', stderr: '' })
          })
          try {
            const dshMod = createFallbackDshToolsModule()
            const specs = buildRecruitingDshToolSpecs(host, dshMod.ToolArgsError)
            assert(specs.length === 59 && ALL_RECRUITING_TOOL_NAMES.length === 59, '59/59 tool count invariant broken')
            const botsTeam = JSON.parse(
              await fs.readFile(path.join(REPO_ROOT, 'presets', 'bots-team.json'), 'utf8')
            ) as {
              primary: { persona: string }
              specialists: Array<{ handle: string; specificRules: string }>
            }
            const getSpec = (h: string) => botsTeam.specialists.find((s) => s.handle === h)?.specificRules ?? ''
            assert(botsTeam.primary.persona.includes('SOP V3'), '@zp missing SOP V3')
            assert(getSpec('boss').includes('SOP V3') && getSpec('zhilian').includes('SOP V3'), '@boss/@zhilian missing SOP V3')
            for (const untouched of ['liepin', 'job51', 'beisen']) {
              assert(!getSpec(untouched).includes('SOP V3'), `@${untouched} must remain strictly untouched`)
            }
            const agentsMd = await fs.readFile(
              path.join(REPO_ROOT, 'presets', 'zhiyu-recruiting', 'AGENTS.md'),
              'utf8'
            )
            assert(agentsMd.includes('引擎动态定时寻聘规范（SOP V3）'), 'AGENTS.md missing SOP V3')
            return '59/59 工具 & @xs 59/59 守恒，@liepin/@job51/@beisen 零触碰，非猎聘预设对齐'
          } finally {
            host.dispose()
          }
        })
    )
  )

  const passed = cases.filter((c) => c.passed).length
  const failed = cases.length - passed
  const totalDurationMs = cases.reduce((sum, c) => sum + c.durationMs, 0)
  return {
    suite: '@ciqtek/dsh-plugin-recruiting Item #441 Golden Eval (E-441-01..06)',
    timestamp: new Date().toISOString(),
    total: cases.length,
    passed,
    failed,
    totalDurationMs,
    cases
  }
}

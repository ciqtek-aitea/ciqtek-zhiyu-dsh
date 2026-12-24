import { execFileSync } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  CALIBRATION_TRUTH_MAX_CHARS,
  JOB_PROMPT_GET_OUTPUT_SCHEMA,
  RECRUITING_CALIBRATION_TRUTH_SECTION_NAME,
  RECRUITING_SCHEDULED_ROUND_SOP_V3,
  apply as applyHostPlugin,
  assertExplicitAdditionalProperties,
  buildCalibrationTruthSection,
  buildRecruitingDshToolSpecs,
  createFallbackDshToolsModule,
  createRecruitingDshTools,
  type DshCordisContext,
  type DshSystemPromptServiceLike
} from '../src/host/dsh-plugin.js'
import { BOT_ACCOUNT_SCOPE_VIOLATION_CODE } from '../src/host/guard-policy.js'
import { createRecruitingHostPlugin } from '../src/host/index.js'
import { ALL_RECRUITING_TOOL_NAMES } from '../src/host/services/commission-isolation.js'
import { ConfigStore } from '../src/host/services/config-store.js'
import { JobPromptStore } from '../src/host/services/job-prompt-store.js'
import { reviewRoundFileSchema } from '../src/shared/schemas.js'
import {
  expandZhilianKeywordsForRead,
  inspectZhilianKeywords
} from '../src/shared/zhilian-keywords.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(__dirname, '..', '..', '..')

export type Item510EvalId =
  | 'E-510-01'
  | 'E-510-02'
  | 'E-510-03'
  | 'E-510-04'
  | 'E-510-05'
  | 'E-510-06'

export interface Item510EvalCaseResult {
  id: Item510EvalId
  name: string
  passed: boolean
  skipped?: boolean
  durationMs: number
  detail: string
  error?: string
}

export interface Item510GoldenEvalReport {
  suite: string
  timestamp: string
  total: number
  passed: number
  failed: number
  totalDurationMs: number
  cases: Item510EvalCaseResult[]
}

function assert(cond: unknown, message: string): asserts cond {
  if (!cond) throw new Error(message)
}

async function runCase(
  id: Item510EvalId,
  name: string,
  fn: () => Promise<string>
): Promise<Item510EvalCaseResult> {
  const t0 = Date.now()
  try {
    const detail = await fn()
    return { id, name, passed: true, durationMs: Date.now() - t0, detail }
  } catch (err) {
    return {
      id,
      name,
      passed: false,
      durationMs: Date.now() - t0,
      detail: '',
      error: err instanceof Error ? err.message : String(err)
    }
  }
}

function isoPaths(dir: string) {
  const s = path.join(dir, 'state')
  return {
    liepinSessionPath: path.join(s, 'liepin-operations', 'session.json'),
    platformSessionPaths: {
      liepin: path.join(s, 'liepin-operations', 'session.json'),
      boss: path.join(s, 'boss-operations', 'session.json'),
      zhilian: path.join(s, 'zhilian-operations', 'session.json'),
      '51job': path.join(s, '51job-operations', 'session.json')
    }
  }
}

async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-eval-510-'))
  try {
    return await fn(dir)
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
}

export async function runItem510GoldenEvalSuite(): Promise<Item510GoldenEvalReport> {
  const cases: Item510EvalCaseResult[] = []

  // E-510-01: Single-account master upgrade retires shadowed legacy platform:jobId + preserves autoPushConfig + bridges archivedJobs + preserves social/campus isolation
  cases.push(
    await runCase(
      'E-510-01',
      '单账号旧 platform:jobId 防遮蔽 + 存量双记录即愈 + autoPushConfig 无损继承 + 社招/校招隔离',
      async () =>
        withTempDir(async (dir) => {
          const cfg = new ConfigStore({ hrWorkspace: dir, platformStateRoot: path.join(dir, 'state') })
          const store = new JobPromptStore({ configStore: cfg })

          const legacy = await store.upsert({
            jobKey: 'boss:E101',
            platform: 'boss',
            jobId: 'E101',
            jobTitle: '数控车床技术员',
            prompt: '旧口径 v1',
            calibrationStatus: 'calibrated',
            autoPushConfig: {
              enabled: true,
              recommendedJobTitle: '数控车床技术员',
              reviewerIds: ['rev-a'],
              reviewerProfiles: [
                { userId: 'rev-a', name: '张工', department: '工艺', title: '专家', employeeNo: '100' }
              ]
            }
          })
          const wm = legacy.autoPushConfig?.enabledAt
          assert(Boolean(wm), 'expected server-stamped enabledAt')

          const master = await store.upsert({
            jobKey: 'all:title:cnc-e101',
            platform: 'all',
            jobId: null,
            jobTitle: '数控车床技术员',
            prompt: '新口径 v2：斜导轨发那科编程',
            platformKeywords: { boss: ['斜导轨发那科'] }
          })
          assert(master.version === 2, `expected v2, got ${master.version}`)
          assert(master.autoPushConfig?.enabledAt === wm, 'autoPushConfig watermark must be preserved')

          // Query by jobId ONLY (no jobTitle) hits master via archivedJobs bridge
          const resolved = await store.resolveForJob({ platform: 'boss', jobId: 'E101' })
          assert(resolved.hasPrompt && resolved.matched?.jobKey === 'all:title:cnc-e101', 'must resolve v2 master')
          assert(resolved.matched.prompt.includes('新口径 v2'), 'prompt must be v2')

          // Social vs Campus distinct jobIds remain isolated
          await store.reconcileLiveJobs('zhilian', [
            { platform: 'zhilian', jobId: 'SOC-1', jobTitle: '硬件工程师', recruitmentType: 'social' },
            { platform: 'zhilian', jobId: 'CMP-2', jobTitle: '硬件工程师', recruitmentType: 'campus' }
          ])
          await store.upsert({
            jobKey: 'zhilian:SOC-1',
            platform: 'zhilian',
            jobId: 'SOC-1',
            jobTitle: '硬件工程师',
            prompt: '社招硬件要求5年量产'
          })
          const cmpRes = await store.resolveForJob({
            platform: 'zhilian',
            jobId: 'CMP-2',
            jobTitle: '硬件工程师'
          })
          assert(!cmpRes.hasPrompt, 'campus jobId must not inherit social jobId prompt')

          return '写时退役 + archivedJobs 桥接 + autoPushConfig 水位线保留 + 社招/校招双轨隔离全绿'
        })
    )
  )

  // E-510-02: recruit_job_prompt_get lossless platformKeywords across single/list/all + slot-2 auto-lock & BOT_ACCOUNT_SCOPE_VIOLATION
  cases.push(
    await runCase(
      'E-510-02',
      'recruit_job_prompt_get 全模式透出 platformKeywords + slot-2 专属 Bot 自动锁槽零串读',
      async () =>
        withTempDir(async (tmp) => {
          assertExplicitAdditionalProperties(JOB_PROMPT_GET_OUTPUT_SCHEMA, 'recruit_job_prompt_get')
          const dshHome = path.join(tmp, '.dsh')
          const botsCache = path.join(dshHome, 'cache', 'bots')
          await fs.mkdir(botsCache, { recursive: true })
          const botsJsonPath = path.join(botsCache, 'bots.json')
          await fs.writeFile(
            botsJsonPath,
            JSON.stringify({
              version: 1,
              bots: [
                { id: 'bot-zp', handle: 'zp', name: '招聘总控', role: 'primary', sessionId: 's-zp' },
                { id: 'bot-boss', handle: 'boss', name: 'BOSS主号', role: 'bot', sessionId: 's-boss-1' }
              ]
            }),
            'utf8'
          )

          const host = createRecruitingHostPlugin({
            hrWorkspace: path.join(tmp, 'wb'),
            platformStateRoot: path.join(tmp, 'state'),
            sleep: async () => undefined,
            cliExecutor: async () => ({ exitCode: 0, stdout: '{}', stderr: '' }),
            commissionOptions: { dshHome },
            botVisibilityOptions: { botsJsonPath },
            accountBotOptions: { dshHome, botsJsonPath }
          })
          try {
            await host.configStore.addChannelAccountSlot('boss', { label: '副号2' })
            host.coordinator.syncConfiguredAccountSlots(await host.configStore.listAllAccountSlots())
            const prov = await host.accountBotService.provisionBotForAccount({
              platform: 'boss',
              accountId: 'slot-2'
            })
            const doc = JSON.parse(await fs.readFile(botsJsonPath, 'utf8')) as {
              bots: Array<Record<string, unknown>>
            }
            doc.bots.find((b) => b.handle === prov.bot.handle)!.sessionId = 's-boss-2'
            await fs.writeFile(botsJsonPath, JSON.stringify(doc), 'utf8')
            host.commissionRuntimeManager.getDomainResolver().invalidate()

            await host.jobPromptStore.upsert({
              jobKey: 'boss:M1',
              platform: 'boss',
              accountId: 'default',
              jobId: 'M1',
              jobTitle: '采购工程师',
              prompt: '主号采购口径',
              platformKeywords: { boss: ['主号词'] }
            })
            await host.jobPromptStore.upsert({
              jobKey: 'boss@slot-2:S2',
              platform: 'boss',
              accountId: 'slot-2',
              jobId: 'S2',
              jobTitle: '采购工程师',
              prompt: '副号 slot-2 采购口径',
              platformKeywords: { boss: ['副号词A', '副号词B'] }
            })

            const tools = createRecruitingDshTools(host, createFallbackDshToolsModule())
            const jpTool = tools.find((t) => t.name === 'recruit_job_prompt_get')!
            const signal = new AbortController().signal

            // List mode for @zp with platform='all' returns structured platformKeywords
            const allList = (await jpTool.execute(
              { platform: 'all' },
              { callId: 'e1', name: 'recruit_job_prompt_get', arguments: {}, sessionId: 's-zp', signal } as unknown as Parameters<typeof jpTool.execute>[1]
            )) as { items: Array<{ platformKeywords?: Record<string, string[]> }> }
            assert(allList.items.length === 2, 'zp must see both slot prompts')
            assert(
              allList.items.some((i) => i.platformKeywords?.boss?.includes('副号词A')),
              'list mode must expose structured platformKeywords'
            )

            // slot-2 bot omitting account locks to slot-2
            const subRes = (await jpTool.execute(
              { jobTitle: '采购工程师' },
              { callId: 'e2', name: 'recruit_job_prompt_get', arguments: {}, sessionId: 's-boss-2', signal } as unknown as Parameters<typeof jpTool.execute>[1]
            )) as { matched: { jobKey: string; platformKeywords?: Record<string, string[]> } }
            assert(subRes.matched.jobKey === 'boss@slot-2:S2', 'slot-2 bot must auto-lock to slot-2')
            assert(
              subRes.matched.platformKeywords?.boss?.includes('副号词B'),
              'slot-2 match must include platformKeywords'
            )

            // slot-2 cross-account hard deny
            let deniedCode = ''
            try {
              await jpTool.execute(
                { platform: 'boss', account: 'default', jobTitle: '采购工程师' },
                { callId: 'e3', name: 'recruit_job_prompt_get', arguments: {}, sessionId: 's-boss-2', signal } as unknown as Parameters<typeof jpTool.execute>[1]
              )
            } catch (err) {
              deniedCode = (err as { code?: string }).code ?? ''
            }
            assert(deniedCode === BOT_ACCOUNT_SCOPE_VIOLATION_CODE, `expected scope violation, got ${deniedCode}`)

            return '单查/列表/all 全模式透出 platformKeywords，slot-2 省略 account 自动锁槽且跨号硬拒'
          } finally {
            host.dispose()
          }
        })
    )
  )

  // E-510-03: Engine SOP V3 single-source-of-truth + pre-search recruiting:calibration-truth injection, budget cap, and @xs / HM 0-byte isolation
  cases.push(
    await runCase(
      'E-510-03',
      '引擎 SOP V3 真源条款 + recruiting:calibration-truth 搜前注入预算硬控与 @xs/HM 零注入',
      async () =>
        withTempDir(async (tmp) => {
          const sopLines = RECRUITING_SCHEDULED_ROUND_SOP_V3.split('\n').length
          assert(sopLines <= 10, `SOP V3 must stay <=10 lines, got ${sopLines}`)
          assert(
            RECRUITING_SCHEDULED_ROUND_SOP_V3.includes('校准台最新界定') &&
              RECRUITING_SCHEDULED_ROUND_SOP_V3.includes('platformKeywords'),
            'SOP V3 missing calibration single-source-of-truth clause'
          )

          const hrWorkspace = path.join(tmp, 'wb')
          const dshHome = path.join(tmp, '.dsh')
          const botsCache = path.join(dshHome, 'cache', 'bots')
          await fs.mkdir(botsCache, { recursive: true })
          const botsJsonPath = path.join(botsCache, 'bots.json')
          await fs.writeFile(
            botsJsonPath,
            JSON.stringify({
              version: 1,
              bots: [
                { id: 'b-zl', handle: 'zhilian', name: '智联', role: 'bot', sessionId: 's-zl' },
                { id: 'b-xs', handle: 'xs', name: '提成', role: 'bot', sessionId: 's-xs', tools: { deny: [...ALL_RECRUITING_TOOL_NAMES] } }
              ]
            }),
            'utf8'
          )

          const store = new JobPromptStore({
            configStore: new ConfigStore({ hrWorkspace, platformStateRoot: path.join(hrWorkspace, 'state') })
          })
          await store.upsert({
            jobKey: 'all:title:laser',
            platform: 'all',
            jobId: null,
            jobTitle: '激光光学工程师',
            prompt: '要求精通固体激光器谐振腔设计。',
            platformKeywords: { zhilian: ['固体激光器', '谐振腔'] },
            calibrationStatus: 'calibrated'
          })

          const makeBucket = () => {
            const list: Array<{ name: string; text: string; disposed: boolean }> = []
            const svc: DshSystemPromptServiceLike = {
              section: (sec) => {
                const e = { name: sec.name, text: sec.text, disposed: false }
                list.push(e)
                return () => {
                  e.disposed = true
                }
              }
            }
            return {
              svc,
              active: () => list.filter((e) => !e.disposed)
            }
          }
          const zlBucket = makeBucket()
          const xsBucket = makeBucket()
          const hmBucket = makeBucket()
          const disposers: Array<() => void> = []
          const ctx: DshCordisContext = {
            tools: { register: () => () => undefined, guard: () => () => undefined },
            agents: {
              list: () => [
                { id: 's-zl', session: { id: 's-zl' }, ctx: { systemPrompt: zlBucket.svc } },
                { id: 's-xs', session: { id: 's-xs' }, ctx: { systemPrompt: xsBucket.svc } },
                {
                  id: 's-hm',
                  session: { id: 's-hm', title: '[DINGTALK_HM_SESSION] 来源：钉钉单聊 业务面试官' },
                  ctx: { systemPrompt: hmBucket.svc }
                }
              ]
            } as unknown as DshCordisContext['agents'],
            on: () => () => undefined,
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
              hrWorkspace,
              platformStateRoot: path.join(tmp, 'state'),
              skipStartupHydration: true,
              skipMobileBridge: true,
              dshToolsModule: createFallbackDshToolsModule(),
              commissionOptions: { homeDir: tmp, dshHome },
              botVisibilityOptions: { botsJsonPath },
              accountBotOptions: { dshHome, botsJsonPath }
            })
            const zlSec = zlBucket.active().find((s) => s.name === RECRUITING_CALIBRATION_TRUTH_SECTION_NAME)
            assert(Boolean(zlSec), 'zhilian specialist must receive recruiting:calibration-truth')
            assert(zlSec!.text.includes('固体激光器、谐振腔'), 'must inject platform keywords before search')
            assert(zlSec!.text.length <= CALIBRATION_TRUTH_MAX_CHARS, 'must stay within hard char budget')
            assert(
              !xsBucket.active().some((s) => s.name === RECRUITING_CALIBRATION_TRUTH_SECTION_NAME),
              '@xs must receive 0 bytes of calibration truth'
            )
            assert(
              !hmBucket.active().some((s) => s.name === RECRUITING_CALIBRATION_TRUTH_SECTION_NAME),
              'HM session must receive 0 bytes of calibration truth'
            )
            const bigCheck = buildCalibrationTruthSection({
              entries: Array.from({ length: 14 }, (_, i) => ({
                jobKey: `all:title:big-${i}`,
                platform: 'all',
                accountId: null,
                accountLabel: null,
                accountName: null,
                jobId: null,
                jobTitle: `大岗${i}`,
                prompt: '超长正文约束'.repeat(400),
                version: 3,
                calibrationStatus: 'calibrated',
                updatedAt: '2026-12-21T00:00:00.000Z',
                platformKeywords: { zhilian: ['低温', '超导'] },
                zhilianSearchKeywords: ['低温', '超导'],
                activePlatforms: ['zhilian']
              })),
              targetPlatform: 'zhilian'
            })
            assert(Boolean(bigCheck && bigCheck.length <= CALIBRATION_TRUTH_MAX_CHARS), 'hard budget exceeded')
            return `SOP V3=${sopLines}行，搜前注入有效且 <=${CALIBRATION_TRUTH_MAX_CHARS}字，@xs 与 HM 严格 0 字节`
          } finally {
            for (const d of disposers) d()
          }
        })
    )
  )

  // E-510-04: Zhilian single-short-keyword audit + non-destructive read expansion + search missing top-level jobId & calibrationKeywordNotice
  cases.push(
    await runCase(
      'E-510-04',
      '智联单短词校验/非破坏读期展开 + search 缺顶层 jobId 加固与偏离提示 calibrationKeywordNotice',
      async () =>
        withTempDir(async (dir) => {
          const audit = inspectZhilianKeywords(['斜轨 编程', 'C/C++', '立加/五轴', '27届硕士 核磁'])
          assert(audit.hasIssues, 'expected audit issues')
          assert(
            audit.cleanedKeywords.includes('C/C++') &&
              audit.cleanedKeywords.includes('五轴') &&
              audit.cleanedKeywords.includes('核磁') &&
              !audit.cleanedKeywords.includes('27届硕士'),
            'unexpected cleaned keywords'
          )
          const expanded = expandZhilianKeywordsForRead(['数控车床技术员 斜轨 编程'])
          assert(expanded.expandedFromLegacyMultiWord && expanded.keywords.length === 3, 'read expansion failed')

          const stateRoot4 = path.join(dir, 'state')
          const host = createRecruitingHostPlugin({
            hrWorkspace: dir,
            platformStateRoot: stateRoot4,
            ...isoPaths(dir),
            sleep: async () => undefined,
            cliExecutor: async ({ args }) =>
              args[1] === 'search'
                ? {
                    exitCode: 0,
                    stdout: JSON.stringify({
                      ok: true,
                      data: { items: [{ uid: 'u9', candidateRef: 'r9', name: '王工' }] }
                    }),
                    stderr: ''
                  }
                : { exitCode: 0, stdout: '{}', stderr: '' }
          })
          try {
            await host.coordinator.syncFromBrowserSnapshot('zhilian', {
              url: 'https://rd6.zhaopin.com/app/index',
              userAgent: 'Chrome/134',
              cookies: [
                { name: 'at', value: 'z-ck-at', domain: '.zhaopin.com', path: '/' },
                { name: 'rt', value: 'z-ck-rt', domain: '.zhaopin.com', path: '/' }
              ]
            })
            // P0-11: Assert realpath of ALL 4 platform session files stays strictly inside `stateRoot4`
            const realStateBoundary = await fs.realpath(stateRoot4)
            const resolveRealWithMissingTail = async (target: string): Promise<string> => {
              let probe = path.resolve(target)
              const tail: string[] = []
              while (true) {
                try {
                  const realBase = await fs.realpath(probe)
                  return tail.length > 0 ? path.join(realBase, ...tail) : realBase
                } catch {
                  const parent = path.dirname(probe)
                  if (parent === probe) return path.resolve(target)
                  tail.unshift(path.basename(probe))
                  probe = parent
                }
              }
            }
            for (const plat of ['liepin', 'boss', 'zhilian', '51job'] as const) {
              const slotPath = host.coordinator.getPlatformAccountSlots(plat)[0]?.sessionPath
              if (slotPath) {
                const realTarget = await resolveRealWithMissingTail(slotPath)
                const rel = path.relative(realStateBoundary, realTarget)
                assert(
                  !rel.startsWith('..') && !path.isAbsolute(rel),
                  `P0-11 realpath escape on ${plat}: ${realTarget} not inside ${realStateBoundary}`
                )
              }
            }
            await host.jobPromptStore.upsert({
              jobKey: 'all:title:cnc-e4',
              platform: 'all',
              jobId: null,
              jobTitle: '数控车床技术员',
              prompt: '精通斜轨数控车床编程',
              platformKeywords: { zhilian: ['车削中心 发那科'] },
              calibrationStatus: 'calibrated'
            })
            const diskBefore = await fs.readFile(host.jobPromptStore.getFilePath(), 'utf8')
            const tools = createRecruitingDshTools(host, createFallbackDshToolsModule())
            const searchTool = tools.find((t) => t.name === 'recruit_channel_search')!
            const out = (await searchTool.execute(
              { platform: 'zhilian', keyword: '无关词', input: { jobTitle: '数控车床技术员' } },
              { callId: 'e4', name: 'recruit_channel_search', arguments: {}, signal: new AbortController().signal }
            )) as {
              ok: boolean
              data: {
                jobPrompt?: { hasPrompt: boolean; version?: number }
                calibrationKeywordNotice?: { matched: boolean; configuredKeywords: string[] }
              }
            }
            assert(out.ok && out.data.jobPrompt?.hasPrompt, 'missing top-level jobId must still attach jobPrompt')
            assert(
              out.data.calibrationKeywordNotice?.matched === false &&
                out.data.calibrationKeywordNotice.configuredKeywords.includes('发那科'),
              'must attach non-blocking calibrationKeywordNotice with expanded tokens'
            )
            const diskAfter = await fs.readFile(host.jobPromptStore.getFilePath(), 'utf8')
            assert(diskAfter === diskBefore, 'disk job-prompts.json must stay 0-byte unchanged on read')
            return '智联多词校验/非破坏读期展开 + 缺 jobId 搜索附校准台 + calibrationKeywordNotice 全绿'
          } finally {
            host.dispose()
          }
        })
    )
  )

  // E-510-05: recruit_round_save_review version audit lineage + legacy round compatibility
  cases.push(
    await runCase(
      'E-510-05',
      'recruit_round_save_review 落盘 jobPromptVersion 审计闭环与旧轮次兼容',
      async () =>
        withTempDir(async (dir) => {
          const host = createRecruitingHostPlugin({
            hrWorkspace: dir,
            platformStateRoot: path.join(dir, 'state'), ...isoPaths(dir),
            sleep: async () => undefined,
            cliExecutor: async () => ({ exitCode: 0, stdout: '{}', stderr: '' })
          })
          try {
            await host.jobPromptStore.upsert({
              jobKey: 'all:title:opt',
              platform: 'all',
              jobId: null,
              jobTitle: '光学设计工程师',
              prompt: 'v1 光学基础'
            })
            const v2 = await host.jobPromptStore.upsert({
              jobKey: 'all:title:opt',
              platform: 'all',
              jobId: null,
              jobTitle: '光学设计工程师',
              prompt: 'v2 熟练使用 Zemax 物镜设计',
              calibrationStatus: 'calibrated'
            })
            const saved = (await host.toolRegistry.invokeTool('recruit_round_save_review', {
              roundId: 'boss-opt-e5',
              platform: 'boss',
              jobContext: { key: 'opt-1', title: '光学设计工程师' },
              candidates: [
                {
                  uid: 'opt-u1',
                  name: '赵工',
                  decision: 'recommend',
                  score: 90,
                  summary: '6年 Zemax 显微物镜设计经验',
                  evidence: [],
                  gaps: [],
                  draftReason: '高度对口'
                }
              ]
            })) as {
              round: { jobContext: { jobPromptKey?: string; jobPromptVersion?: number; jobPromptUpdatedAt?: string } }
            }
            assert(saved.round.jobContext.jobPromptKey === 'all:title:opt', 'missing jobPromptKey')
            assert(saved.round.jobContext.jobPromptVersion === 2, 'missing jobPromptVersion=2')
            assert(saved.round.jobContext.jobPromptUpdatedAt === v2.updatedAt, 'missing jobPromptUpdatedAt')

            const detail = await host.talentPoolStore.getTalentPoolCandidate('opt-u1', 'boss')
            assert(detail?.profile.evaluations[0]?.jobPromptVersion === 2, 'talent pool eval missing jobPromptVersion')

            // Legacy round without jobPrompt* remains valid
            reviewRoundFileSchema.parse({
              schemaVersion: 1,
              platform: 'boss',
              roundId: 'old-round',
              jobContext: { key: 'k1', title: '旧岗' },
              updatedAt: '2026-12-01T00:00:00.000Z',
              candidates: []
            })
            return '轮次文件与人才库评估均准确落盘 jobPromptVersion=2，旧版轮次 100% 兼容'
          } finally {
            host.dispose()
          }
        })
    )
  )

  // E-510-06: Redline & zero-drift guard (59/59 tools, @xs tools.deny 59/59, 15 forbidden paths untouched)
  cases.push(
    await runCase(
      'E-510-06',
      '全红线守卫：59/59 工具数与 @xs 隔离守恒 + 15 处零触碰路径 0 字节 diff',
      async () =>
        withTempDir(async (dir) => {
          const host = createRecruitingHostPlugin({
            hrWorkspace: dir,
            platformStateRoot: path.join(dir, 'state'), ...isoPaths(dir),
            sleep: async () => undefined,
            cliExecutor: async () => ({ exitCode: 0, stdout: '{}', stderr: '' })
          })
          try {
            const specs = buildRecruitingDshToolSpecs(host, createFallbackDshToolsModule().ToolArgsError)
            assert(specs.length === 59, `expected exactly 59 DSH tools, got ${specs.length}`)
            assert(ALL_RECRUITING_TOOL_NAMES.length === 59, `expected 59 deny names, got ${ALL_RECRUITING_TOOL_NAMES.length}`)
            const specNames = new Set(specs.map((s) => s.name))
            for (const name of ALL_RECRUITING_TOOL_NAMES) {
              assert(specNames.has(name), `deny list tool missing from registered specs: ${name}`)
            }

            const forbiddenPaths = [
              'packages/dsh-plugin-recruiting/vendor/recruiting-skills',
              'packages/dsh-plugin-recruiting/src/host/guard-policy.ts',
              'packages/dsh-plugin-recruiting/src/host/services/commission-isolation.ts',
              'packages/dsh-plugin-recruiting/assets/beisen',
              'packages/dsh-plugin-recruiting/bin/recruit-beisen-web.mjs',
              'skills/beisen-offer',
              'presets/skills/beisen-flow-manual',
              'presets/skills/liepin-cli-manual',
              'presets/skills/51job-cli-manual',
              'presets/commission-bot.json',
              'presets/sales-commission',
              'presets/bots-team.json',
              'apps/mobile',
              'patches',
              'services/relay-gateway',
              'package.json',
              'package-lock.json',
              'packages/dsh-plugin-recruiting/package.json',
              'packages/dsh-plugin-recruiting/package-lock.json',
              'scripts/migrate-recruiting-schedules.mjs'
            ]
            const diffStat = execFileSync(
              'git',
              ['diff', '--stat', '524164c..546fd97', '--', ...forbiddenPaths],
              { cwd: REPO_ROOT, encoding: 'utf8' }
            ).trim()
            assert(diffStat === '', `forbidden zero-touch paths modified:\n${diffStat}`)
            return '原生工具 59/59、@xs tools.deny 59/59、全部 15 处零触碰红线路径 0 bytes diff'
          } finally {
            host.dispose()
          }
        })
    )
  )

  const passed = cases.filter((c) => c.passed).length
  const failed = cases.length - passed
  const totalDurationMs = cases.reduce((acc, c) => acc + c.durationMs, 0)
  return {
    suite: 'Item #510 Golden Eval (E-510-01~06)',
    timestamp: new Date().toISOString(),
    total: cases.length,
    passed,
    failed,
    totalDurationMs,
    cases
  }
}

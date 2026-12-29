import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  apply as applyRecruitingDshPlugin,
  archivePlatformStopFile,
  buildRecruitingSystemPrompt,
  buildZpBlockedJobsSnapshotSync,
  ChannelSessionCoordinator,
  createFallbackDshToolsModule,
  createRecruitingHostPlugin,
  defaultPlatformSessionPath,
  defaultPlatformStateRoot,
  evaluatePreSourcingCalibrationGate,
  inspectDuplicateJobPrompts,
  JOB_PROMPT_DUPLICATE_CONFLICT_CODE,
  JOB_PROMPT_INCOMPLETE_BLOCKED_CODE,
  JOB_PROMPT_REQUIRED_BEFORE_SOURCING_CODE,
  PLATFORM_HALT_LOCKED_CODE,
  resolvePlatformStopPaths,
  RESTART_ZOMBIE_SETTLE_REASON_ZH,
  RoundHygieneSupervisor,
  SpecialistBlockerWatcher,
  syncBrowserSnapshotToPlatformFile,
  writeZhilianSessionAtomically,
  type DshCordisContext,
  type DshSystemPromptServiceLike
} from '../src/host/index.js'
import { ConfigStore } from '../src/host/services/config-store.js'
import { JobPromptStore } from '../src/host/services/job-prompt-store.js'
import {
  assertSafePlatformStatePathInVitest,
  VITEST_NON_TMP_PLATFORM_STATE_FORBIDDEN_CODE
} from '../src/host/services/safe-temp-dir.js'
import { neutralizeExternalTenantText } from '../src/shared/tenant.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(__dirname, '..', '..', '..')

const COMPLETE_ZHILIAN_EM_PROMPT = [
  '【岗位名称】硬件工程师（电镜研发 · 智联定稿主岗）',
  '一、岗位核心要求与硬门槛',
  '1. 负责扫描电镜与精密科学分析仪器硬件研发，覆盖微弱信号前置放大、高精度 DAC/ADC 采集、高压精密电源、FPGA 接口与 EMC 整改全流程。',
  '2. 本科毕业院校必须为双一流/211/985 统招全日制，具备三年以上电子电路原理图设计、多层 PCB Layout、调试与量产导入经验。',
  '3. 优先考察科学仪器、医疗影像设备、半导体量检测或高精度测控板卡独立硬件开发实绩。',
  '二、明确排除红线',
  '1. 排除在读学生、实习生及无全职硬件研发经历者。',
  '2. 排除纯测试工程师、纯产线维修、纯软件开发、消费电子简单小家电硬件，年龄超限或跨行无硬件实绩者不考虑。'
].join('\n')

const LEGACY_ALL_EM_PROMPT = [
  '硬件工程师（电镜研发）历史通用筛选提示词（旧版）',
  '一、核心聚焦方向与任职要求',
  '1. 电子显微镜整机或核心部件硬件研发，涵盖精密电源、信号采集、探测器接口与运动控制。',
  '2. 学历要求硕士及以上，具备原理图设计、器件选型、PCB 评审、调试与 EMC 整改经验。',
  '3. 至少承担过两款以上完整仪器硬件模块开发与量产交付任务，熟悉高速混合信号抗干扰设计。',
  '二、排除项与红线',
  '1. 排除纯运维、纯售后支持、无独立原理图设计经验者。',
  '2. 排除在读在校生及短期实习人员，不考虑仅做外壳结构或纯嵌入式软件开发候选人。'
].join('\n')

const makeBossEmPrompt = (jobId: string, cityTag: string): string =>
  [
    `【岗位名称】硬件工程师（电镜研发 · BOSS 帖族 ${cityTag}）`,
    `【职位标识】${jobId}`,
    '一、核心岗位要求与硬门槛',
    '1. 负责科学仪器微弱信号调理、低噪声模拟前端、高精度电源、高速数据采集板卡与系统级 EMC 设计验证。',
    '2. 本科及以上统招 211/985 学历，两年以上正式全职硬件开发实绩，能独立完成原理图、PCB 与整机联调。',
    '3. 有精密仪器、医疗设备、测控板卡或半导体设备硬件模块量产导入经历者优先进入复试评估。',
    '二、明确排除红线',
    '1. 排除在读学生、实习生以及纯测试、纯工艺、纯软件开发背景人选。',
    '2. 排除消费电子简单外设组装及无独立电路设计成果的候选人，不接受无实操证明的纯管理岗。'
  ].join('\n')

const FORBIDDEN_EXTERNAL_TOKENS: readonly string[] = [
  '国仪',
  '国仪量子',
  'ciqtek',
  'ciqtek.com',
  'zhiyu.ciqtek',
  'cas.ciqtek',
  'commission.ciqtek',
  'horizon.ciqtek',
  '量子科仪谷',
  '宋效明',
  'cas/glm-5.3',
  '北森',
  'beisen',
  '@beisen',
  '销售提成',
  '提成中台',
  '@xs',
  'zhiyu-commission',
  '121.40.171.92',
  '猎聘冻结'
]

const FORBIDDEN_RESIDUAL_EXTERNAL_PHRASES: readonly RegExp[] = [
  /AI\s*电话/i,
  /Offer\s*提审/i,
  /Entry\s*入职/i,
  /HITL-2/i,
  /及\/钉钉/
]

const tempDirs: string[] = []

async function makeTempDir(prefix = 'item-845-'): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

async function writeJson(filePath: string, data: unknown): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true })
  await fs.writeFile(filePath, `${JSON.stringify(data, null, 2)}\n`, 'utf8')
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
})

describe('Item #845: @zp blindspot cure, false duplicate-conflict elimination & restart zombie reaper', () => {
  describe('Root Cause 1: Rule A (exact platform+jobId beats legacy all:title:*) & Rule B (distinct same-title jobIds never mutually conflict)', () => {
    it('1) allows exact platform+jobId (both calibrated and complete calibrating) when legacy all:title:* exists, attaches non-blocking shadowedLegacyAllPromptKey, and preserves Item #611 multi-account isolation', async () => {
      const dir = await makeTempDir('item845-rc1a-')
      const configStore = new ConfigStore({ hrWorkspace: dir })
      const store = new JobPromptStore({ configStore })

      // Seed exact calibrated Zhilian job + legacy 2026-12-08 all:title:* draft on disk
      await writeJson(store.getFilePath(), {
        version: 1,
        updatedAt: '2026-12-29T00:00:00.000Z',
        items: [
          {
            jobKey: 'zhilian:CC836842350J40897579210',
            platform: 'zhilian',
            accountId: 'default',
            jobId: 'CC836842350J40897579210',
            jobTitle: '硬件工程师（电镜研发）',
            prompt: COMPLETE_ZHILIAN_EM_PROMPT,
            calibrationStatus: 'calibrated',
            jobStatus: 'active',
            version: 1,
            updatedAt: '2026-12-23T10:47:44.381Z'
          },
          {
            jobKey: 'all:title:硬件工程师-电镜研发-82a699f5',
            platform: 'all',
            jobId: null,
            jobTitle: '硬件工程师（电镜研发）',
            prompt: LEGACY_ALL_EM_PROMPT,
            calibrationStatus: 'calibrating',
            jobStatus: 'unknown',
            version: 1,
            updatedAt: '2026-12-08T14:49:52.267Z'
          },
          {
            jobKey: 'boss:BOSS-CALIBRATING-EXACT-1',
            platform: 'boss',
            accountId: 'default',
            jobId: 'BOSS-CALIBRATING-EXACT-1',
            jobTitle: '硬件工程师（电镜研发）',
            prompt: makeBossEmPrompt('BOSS-CALIBRATING-EXACT-1', '合肥A'),
            calibrationStatus: 'calibrating',
            jobStatus: 'active',
            version: 1,
            updatedAt: '2026-12-28T09:58:00.000Z'
          },
          {
            jobKey: 'zhilian@slot-2:ZL-SLOT2-SHORT',
            platform: 'zhilian',
            accountId: 'slot-2',
            jobId: 'ZL-SLOT2-SHORT',
            jobTitle: '硬件工程师（电镜研发）',
            prompt: '短残缺画像，不足两百字。',
            calibrationStatus: 'calibrating',
            jobStatus: 'active',
            version: 1,
            updatedAt: '2026-12-28T10:00:00.000Z'
          }
        ],
        archivedJobs: []
      })

      // Rule A (calibrated exact jobId): MUST allow and point to exact Zhilian prompt + shadowedLegacyAllPromptKey
      const zhilianGate = await evaluatePreSourcingCalibrationGate({
        jobPromptStore: store,
        platform: 'zhilian',
        accountId: 'default',
        jobId: 'CC836842350J40897579210',
        jobTitle: '硬件工程师（电镜研发）',
        action: 'search'
      })
      expect(zhilianGate.allowed).toBe(true)
      expect(zhilianGate.matched?.jobKey).toBe('zhilian:CC836842350J40897579210')
      expect(zhilianGate.shadowedLegacyAllPromptKey).toBe('all:title:硬件工程师-电镜研发-82a699f5')

      // Rule A (complete calibrating exact jobId): MUST ALSO allow without being reverse-locked by legacy all:title:*
      const bossCalibratingGate = await evaluatePreSourcingCalibrationGate({
        jobPromptStore: store,
        platform: 'boss',
        accountId: 'default',
        jobId: 'BOSS-CALIBRATING-EXACT-1',
        jobTitle: '硬件工程师（电镜研发）',
        action: 'recommend'
      })
      expect(bossCalibratingGate.allowed).toBe(true)
      expect(bossCalibratingGate.matched?.jobKey).toBe('boss:BOSS-CALIBRATING-EXACT-1')
      expect(bossCalibratingGate.shadowedLegacyAllPromptKey).toBe(
        'all:title:硬件工程师-电镜研发-82a699f5'
      )

      // Incomplete exact jobId on slot-2 MUST STILL be blocked by JOB_PROMPT_INCOMPLETE_BLOCKED (never borrows default or all!)
      const slot2IncompleteGate = await evaluatePreSourcingCalibrationGate({
        jobPromptStore: store,
        platform: 'zhilian',
        accountId: 'slot-2',
        jobId: 'ZL-SLOT2-SHORT',
        jobTitle: '硬件工程师（电镜研发）',
        action: 'greet'
      })
      expect(slot2IncompleteGate.allowed).toBe(false)
      expect(slot2IncompleteGate.code).toBe(JOB_PROMPT_INCOMPLETE_BLOCKED_CODE)
    })

    it('2) allows 3 distinct active BOSS jobIds sharing the same title when exact jobId is passed, while STILL blocking ambiguous no-jobId lookups and competing all:title:* duplicates', async () => {
      const dir = await makeTempDir('item845-rc1b-')
      const configStore = new ConfigStore({ hrWorkspace: dir })
      const store = new JobPromptStore({ configStore })

      const bossIds = [
        'cdc261f8028e6f3f0nB72tu_E1JY',
        '38e812ae4ab5604d0nB_3N-0GFVZ',
        'adba5c028886925e0nB82dW5GFFR'
      ] as const

      await writeJson(store.getFilePath(), {
        version: 1,
        updatedAt: '2026-12-29T00:00:00.000Z',
        items: [
          {
            jobKey: `boss:${bossIds[0]}`,
            platform: 'boss',
            accountId: 'default',
            jobId: bossIds[0],
            jobTitle: '硬件工程师（电镜研发）',
            prompt: makeBossEmPrompt(bossIds[0], '合肥岗1'),
            calibrationStatus: 'calibrating',
            jobStatus: 'active',
            version: 1,
            updatedAt: '2026-12-28T09:58:04.148Z'
          },
          {
            jobKey: `boss:${bossIds[1]}`,
            platform: 'boss',
            accountId: 'default',
            jobId: bossIds[1],
            jobTitle: '硬件工程师（电镜研发）',
            prompt: makeBossEmPrompt(bossIds[1], '合肥岗2'),
            calibrationStatus: 'calibrating',
            jobStatus: 'active',
            version: 1,
            updatedAt: '2026-12-28T09:57:54.589Z'
          },
          {
            jobKey: `boss:${bossIds[2]}`,
            platform: 'boss',
            accountId: 'default',
            jobId: bossIds[2],
            jobTitle: '硬件工程师（电镜研发）',
            prompt: makeBossEmPrompt(bossIds[2], '合肥岗3'),
            calibrationStatus: 'calibrating',
            jobStatus: 'active',
            version: 1,
            updatedAt: '2026-12-28T09:57:38.188Z'
          },
          {
            jobKey: 'all:title:硬件工程师-电镜研发-82a699f5',
            platform: 'all',
            jobId: null,
            jobTitle: '硬件工程师（电镜研发）',
            prompt: LEGACY_ALL_EM_PROMPT,
            calibrationStatus: 'calibrating',
            jobStatus: 'unknown',
            version: 1,
            updatedAt: '2026-12-08T14:49:52.267Z'
          },
          // Two competing unbound all:title:* prompts for another job MUST still block!
          {
            jobKey: 'all:title:光学仿真工程师-11111111',
            platform: 'all',
            jobId: null,
            jobTitle: '光学仿真工程师',
            prompt: COMPLETE_ZHILIAN_EM_PROMPT,
            calibrationStatus: 'calibrated',
            jobStatus: 'active',
            version: 1,
            updatedAt: '2026-12-20T08:00:00.000Z'
          },
          {
            jobKey: 'all:title:光学仿真工程师-22222222',
            platform: 'all',
            jobId: null,
            jobTitle: '光学仿真工程师',
            prompt: LEGACY_ALL_EM_PROMPT,
            calibrationStatus: 'calibrated',
            jobStatus: 'active',
            version: 2,
            updatedAt: '2026-12-21T08:00:00.000Z'
          }
        ],
        archivedJobs: []
      })

      // Rule B: Every distinct BOSS jobId passes cleanly without colliding with sibling jobIds or legacy all
      for (const bid of bossIds) {
        const res = await evaluatePreSourcingCalibrationGate({
          jobPromptStore: store,
          platform: 'boss',
          accountId: 'default',
          jobId: bid,
          jobTitle: '硬件工程师（电镜研发）',
          action: 'search'
        })
        expect(res.allowed, `BOSS jobId ${bid} must be allowed`).toBe(true)
        expect(res.matched?.jobKey).toBe(`boss:${bid}`)
        expect(res.shadowedLegacyAllPromptKey).toBe('all:title:硬件工程师-电镜研发-82a699f5')
      }

      // Ambiguous title-only query (jobId omitted!) MUST STILL block with JOB_PROMPT_DUPLICATE_CONFLICT
      const ambiguousGate = await evaluatePreSourcingCalibrationGate({
        jobPromptStore: store,
        platform: 'boss',
        accountId: 'default',
        jobId: null,
        jobTitle: '硬件工程师（电镜研发）',
        action: 'recommend'
      })
      expect(ambiguousGate.allowed).toBe(false)
      expect(ambiguousGate.code).toBe(JOB_PROMPT_DUPLICATE_CONFLICT_CODE)

      // Competing unbound all:title:* prompts under same title MUST STILL block
      const competingAllGate = await evaluatePreSourcingCalibrationGate({
        jobPromptStore: store,
        platform: 'zhilian',
        accountId: 'default',
        jobId: 'ZL-UNBOUND-OPTICS-1',
        jobTitle: '光学仿真工程师',
        action: 'search'
      })
      expect(competingAllGate.allowed).toBe(false)
      expect(competingAllGate.code).toBe(JOB_PROMPT_DUPLICATE_CONFLICT_CODE)

      // Same exact jobId having 2 distinct complete records MUST STILL block
      const dupSameJobId = inspectDuplicateJobPrompts({
        records: [
          {
            jobKey: 'boss:SAME-ID-V1',
            platform: 'boss',
            accountId: 'default',
            jobId: 'SAME-ID',
            jobTitle: '射频硬件工程师',
            prompt: COMPLETE_ZHILIAN_EM_PROMPT,
            calibrationStatus: 'calibrated',
            jobStatus: 'active',
            version: 1,
            updatedAt: '2026-12-20T00:00:00.000Z'
          },
          {
            jobKey: 'boss:SAME-ID-V2',
            platform: 'boss',
            accountId: 'default',
            jobId: 'SAME-ID',
            jobTitle: '射频硬件工程师',
            prompt: LEGACY_ALL_EM_PROMPT,
            calibrationStatus: 'calibrated',
            jobStatus: 'active',
            version: 2,
            updatedAt: '2026-12-21T00:00:00.000Z'
          }
        ],
        platform: 'boss',
        accountId: 'default',
        jobId: 'SAME-ID',
        jobTitle: '射频硬件工程师'
      })
      expect(dupSameJobId.hasBlockingConflict).toBe(true)
    })
  })

  describe('Root Cause 2A: @zp real-time gate visibility (0 tokens when 0 blocked) & iron rules tenant neutrality', () => {
    it('3) emits 0-byte empty summary when 0 jobs are blocked, injects compact 1-2 line factual summary into @zp runtime context and ops overview when blocked, isolates @xs/DingTalk HM, and passes external tenant zero-leakage scan', async () => {
      const dir = await makeTempDir('item845-rc2a-')
      const dshHome = path.join(dir, '.dsh')
      const botsCacheDir = path.join(dshHome, 'cache', 'bots')
      await writeJson(path.join(botsCacheDir, 'bots.json'), {
        bots: [
          { id: 'bot-zp', handle: 'zp', name: '招聘总控', role: 'primary', sessionId: 'sess-zp-main' },
          { id: 'bot-xs', handle: 'xs', name: '销售提成专员', role: 'bot', sessionId: 'sess-xs-main' }
        ]
      })

      const host = createRecruitingHostPlugin({
        hrWorkspace: dir,
        platformStateRoot: path.join(dir, 'state'),
        skipMobileBridge: true,
        secretStoreOptions: { mode: 'memory' },
        commissionOptions: { dshHome },
        blockerWatcherOptions: { botsCacheDir },
        roundHygieneOptions: {
          botsCacheDir,
          scheduleJsonPath: path.join(dir, 'schedule.json')
        },
        cliExecutor: async () => ({ stdout: '{}', stderr: '', exitCode: 0, signal: null, durationMs: 1 })
      })

      try {
        // Phase A: 0 blocked jobs -> strictly 0-byte empty string & 0 extra tokens!
        const emptySnap = buildZpBlockedJobsSnapshotSync({
          jobPromptStore: host.jobPromptStore,
          disabledPlatforms: [],
          platformSlots: host.coordinator.getAllSlotStatuses()
        })
        expect(emptySnap.blockedJobs).toHaveLength(0)
        expect(emptySnap.summaryLine).toBe('')

        const baseZpPrompt = buildRecruitingSystemPrompt(true, { isDispatcher: true })
        const zeroBlockedZpPrompt = buildRecruitingSystemPrompt(true, {
          isDispatcher: true,
          zpBlockedJobsSummary: emptySnap.summaryLine
        })
        expect(zeroBlockedZpPrompt.length).toBe(baseZpPrompt.length)
        expect(zeroBlockedZpPrompt).toContain('调度重心偏移')

        const cleanOverview = (await host.toolRegistry.invokeTool(
          'recruit_ops_control',
          { action: 'overview' },
          { callerBotHandle: 'zp', sessionId: 'sess-zp-main' }
        )) as Record<string, unknown>
        expect(cleanOverview.ok).toBe(true)
        expect(cleanOverview.blockedJobsSummary).toBe('')
        expect(cleanOverview.blockedJobs).toEqual([])
        expect((cleanOverview.counts as Record<string, unknown>).blockedActiveJobs).toBe(0)

        // Phase B: Introduce 4 real block types (missing standard, incomplete <200 chars, real duplicate conflict, platform halt)
        await writeJson(host.jobPromptStore.getFilePath(), {
          version: 1,
          updatedAt: '2026-12-29T00:00:00.000Z',
          items: [
            {
              jobKey: 'zhilian:ZL-SHORT-1',
              platform: 'zhilian',
              accountId: 'default',
              jobId: 'ZL-SHORT-1',
              jobTitle: '真空机械工程师',
              prompt: '简短残缺画像。',
              calibrationStatus: 'calibrating',
              jobStatus: 'active',
              version: 1,
              updatedAt: '2026-12-28T00:00:00.000Z'
            },
            {
              jobKey: 'all:title:算法架构师-aaaa1111',
              platform: 'all',
              jobId: null,
              jobTitle: '算法架构师',
              prompt: COMPLETE_ZHILIAN_EM_PROMPT,
              calibrationStatus: 'calibrated',
              jobStatus: 'active',
              version: 1,
              updatedAt: '2026-12-20T00:00:00.000Z'
            },
            {
              jobKey: 'all:title:算法架构师-bbbb2222',
              platform: 'all',
              jobId: null,
              jobTitle: '算法架构师',
              prompt: LEGACY_ALL_EM_PROMPT,
              calibrationStatus: 'calibrated',
              jobStatus: 'active',
              version: 2,
              updatedAt: '2026-12-21T00:00:00.000Z'
            }
          ],
          archivedJobs: [
            {
              jobKey: 'boss:BOSS-MISSING-1',
              platform: 'boss',
              accountId: 'default',
              jobId: 'BOSS-MISSING-1',
              jobTitle: '精密光学装配工程师',
              jobStatus: 'active',
              firstSeenAt: '2026-12-28T00:00:00.000Z',
              lastSeenOnlineAt: '2026-12-28T00:00:00.000Z'
            }
          ]
        })
        await host.coordinator.enterInterventionRequired(
          'boss',
          'BOSS_RISK_BLOCKED',
          '触发安全验证暂停',
          'risk_or_auth'
        )

        const blockedSnap = buildZpBlockedJobsSnapshotSync({
          jobPromptStore: host.jobPromptStore,
          disabledPlatforms: [],
          platformSlots: host.coordinator.getAllSlotStatuses()
        })
        expect(blockedSnap.counts.missingPrompt).toBe(1)
        expect(blockedSnap.counts.incompletePrompt).toBe(1)
        expect(blockedSnap.counts.duplicateConflict).toBe(1)
        expect(blockedSnap.counts.platformHalt).toBe(1)
        expect(blockedSnap.blockedJobs.some((b) => b.code === PLATFORM_HALT_LOCKED_CODE)).toBe(true)
        expect(blockedSnap.counts.total).toBe(4)
        expect(blockedSnap.summaryLine.split('\n').length).toBeLessThanOrEqual(2)
        expect(blockedSnap.summaryLine).toContain('精密光学装配工程师')
        expect(blockedSnap.summaryLine).toContain('真空机械工程师')
        expect(blockedSnap.summaryLine).toContain('算法架构师')
        expect(blockedSnap.summaryLine).toContain('缺校准台标准')
        expect(blockedSnap.summaryLine).toContain('重名')

        const blockedOverview = (await host.toolRegistry.invokeTool(
          'recruit_ops_control',
          { action: 'overview' },
          { callerBotHandle: 'zp', sessionId: 'sess-zp-main' }
        )) as Record<string, unknown>
        expect(blockedOverview.ok).toBe(true)
        expect(String(blockedOverview.blockedJobsSummary)).toContain('当前实时门禁拦截')
        expect((blockedOverview.counts as Record<string, unknown>).blockedActiveJobs).toBe(4)

        // Verify runtime `@zp` per-agent systemPrompt receives the compact summary while `@xs` & DingTalk HM get 0 bytes!
        const capturedSections = new Map<string, Map<string, string>>()
        const makePromptSvc = (sessionKey: string): DshSystemPromptServiceLike => ({
          section: (spec) => {
            const map = capturedSections.get(sessionKey) ?? new Map<string, string>()
            map.set(spec.name, spec.text)
            capturedSections.set(sessionKey, map)
            return () => {
              map.delete(spec.name)
            }
          }
        })

        const zpAgent = {
          id: 'bot-zp',
          session: { id: 'sess-zp-main' },
          ctx: { systemPrompt: makePromptSvc('sess-zp-main') }
        }
        const xsAgent = {
          id: 'bot-xs',
          session: { id: 'sess-xs-main' },
          ctx: { systemPrompt: makePromptSvc('sess-xs-main') }
        }
        const hmAgent = {
          id: 'bot-zp',
          session: { id: 'sess-hm-ext', metadata: { source: '[DINGTALK_HM_SESSION]' } },
          ctx: { systemPrompt: makePromptSvc('sess-hm-ext') }
        }

        const effects: Array<() => void> = []
        const fakeCtx: DshCordisContext = {
          tools: {
            register: () => () => undefined,
            guard: () => () => undefined
          },
          on: () => () => undefined,
          effect: (fn) => {
            const d = fn()
            if (typeof d === 'function') effects.push(d)
          },
          inject: (deps, cb) => {
            if (deps.includes('agents')) {
              cb({
                agents: { list: () => [zpAgent, xsAgent, hmAgent] },
                effect: (fn) => {
                  const d = fn()
                  if (typeof d === 'function') effects.push(d)
                },
                on: () => () => undefined
              } as unknown as DshCordisContext)
            }
          }
        }
        await applyRecruitingDshPlugin(fakeCtx, {
          hrWorkspace: dir,
          platformStateRoot: path.join(dir, 'state'),
          skipMobileBridge: true,
          skipStartupReconcile: true,
          secretStoreOptions: { mode: 'memory' },
          dshToolsModule: createFallbackDshToolsModule(),
          commissionOptions: { dshHome },
          blockerWatcherOptions: { botsCacheDir },
          roundHygieneOptions: {
            botsCacheDir,
            scheduleJsonPath: path.join(dir, 'schedule.json')
          },
          cliExecutor: async () => ({ stdout: '{}', stderr: '', exitCode: 0, signal: null, durationMs: 1 })
        })
        try {
          const zpPolicy = capturedSections.get('sess-zp-main')?.get('recruiting:policy') ?? ''
          expect(zpPolicy).toContain('当前实时门禁拦截')
          expect(zpPolicy).toContain('精密光学装配工程师')
          const xsPolicy = capturedSections.get('sess-xs-main')?.get('recruiting:policy') ?? ''
          expect(xsPolicy).not.toContain('当前实时门禁拦截')
          const hmPolicy = capturedSections.get('sess-hm-ext')?.get('recruiting:policy') ?? ''
          expect(hmPolicy).not.toContain('当前实时门禁拦截')
        } finally {
          for (const d of effects) d()
        }

        // External tenant zero-leakage check on runtime prompt + presets (20 forbidden tokens + 5 residual phrases)
        const externalPrompt = buildRecruitingSystemPrompt(true, {
          isDispatcher: true,
          zpBlockedJobsSummary: blockedSnap.summaryLine,
          isExternalTenant: true,
          enableCommission: false,
          enableBeisen: false,
          tenantBrandName: '知遇 AI 招聘'
        })
        const playbookRaw = await fs.readFile(
          path.join(REPO_ROOT, 'presets', 'skills', 'zp-dispatch-playbook', 'SKILL.md'),
          'utf8'
        )
        const agentsMdRaw = await fs.readFile(
          path.join(REPO_ROOT, 'presets', 'zhiyu-recruiting', 'AGENTS.md'),
          'utf8'
        )
        const neutralizedPlaybook = neutralizeExternalTenantText(playbookRaw, {
          enableCommission: false,
          enableBeisen: false
        })
        const neutralizedAgents = neutralizeExternalTenantText(agentsMdRaw, {
          enableCommission: false,
          enableBeisen: false
        })

        for (const [label, txt] of [
          ['externalPrompt', externalPrompt],
          ['neutralizedPlaybook', neutralizedPlaybook],
          ['neutralizedAgents', neutralizedAgents]
        ] as const) {
          expect(txt, `${label} must include anti-hallucination iron rule`).toContain('调度重心偏移')
          const lower = txt.toLowerCase()
          for (const tok of FORBIDDEN_EXTERNAL_TOKENS) {
            expect(lower, `${label} leaked forbidden token ${tok}`).not.toContain(tok.toLowerCase())
          }
          for (const re of FORBIDDEN_RESIDUAL_EXTERNAL_PHRASES) {
            expect(txt, `${label} matched residual pattern ${re}`).not.toMatch(re)
          }
        }
      } finally {
        host.dispose()
      }
    })
  })

  describe('Root Cause 2B: SpecialistBlockerWatcher bubbles structured calibration gate blockers to @zp with (jobScope, blockerCode, promptRevision) dedup', () => {
    it('4) bubbles structured calibration gate blocks from tools to @zp, deduplicates identical revisions without spam, re-notifies on revision change, and rejects blind substring scanning', async () => {
      const dir = await makeTempDir('item845-rc2b-')
      const botsCacheDir = path.join(dir, 'bots-cache')
      await writeJson(path.join(botsCacheDir, 'bots.json'), {
        bots: [
          { id: 'bot-zp', handle: 'zp', name: '招聘总控', role: 'primary', sessionId: 'sess-zp-main' },
          { id: 'bot-zl', handle: 'zhilian', name: '智联专员', role: 'bot', sessionId: 'sess-zl-1' }
        ]
      })

      const deliveries: Array<{ sessionId: string; text: string; errorCode?: string | null; source: string }> = []
      const host = createRecruitingHostPlugin({
        hrWorkspace: dir,
        platformStateRoot: path.join(dir, 'state'),
        skipMobileBridge: true,
        enforceCalibrationTruthGate: true,
        enforceInboxFirstOnScheduledTurns: false,
        secretStoreOptions: { mode: 'memory' },
        blockerWatcherOptions: {
          botsCacheDir,
          deliverToDispatcher: async (input) => {
            deliveries.push({
              sessionId: input.sessionId,
              text: input.text,
              errorCode: input.alert.errorCode,
              source: input.alert.source
            })
            return true
          }
        },
        cliExecutor: async () => ({
          stdout: JSON.stringify({ ok: true, data: { items: [] } }),
          stderr: '',
          exitCode: 0,
          signal: null,
          durationMs: 1
        })
      })

      try {
        // Seed an incomplete prompt (<200 chars) on Zhilian
        await writeJson(host.jobPromptStore.getFilePath(), {
          version: 1,
          updatedAt: '2026-12-29T00:00:00.000Z',
          items: [
            {
              jobKey: 'zhilian:ZL-INC-100',
              platform: 'zhilian',
              accountId: 'default',
              jobId: 'ZL-INC-100',
              jobTitle: '低温测试工程师',
              prompt: '招一名测试工程师。',
              calibrationStatus: 'calibrating',
              jobStatus: 'active',
              version: 1,
              updatedAt: '2026-12-28T08:00:00.000Z'
            }
          ],
          archivedJobs: []
        })

        // Register a logged-in slot so tool executes up to the calibration gate
        await host.coordinator.syncFromBrowserSnapshot('zhilian', {
          url: 'https://rd6.zhaopin.com/app/index',
          cookies: [
            { name: 'at', value: 'v-at-845', domain: '.zhaopin.com', path: '/' },
            { name: 'rt', value: 'v-rt-845', domain: '.zhaopin.com', path: '/' }
          ]
        })

        // 1st specialist search call hits JOB_PROMPT_INCOMPLETE_BLOCKED -> MUST bubble to @zp!
        const res1 = (await host.toolRegistry.invokeTool(
          'recruit_channel_search',
          { platform: 'zhilian', jobId: 'ZL-INC-100', input: { jobId: 'ZL-INC-100', keyword: '低温' } },
          { sessionId: 'ticket-t12345678', callerBotHandle: 'zhilian' }
        )) as Record<string, unknown>
        expect(res1.ok).toBe(false)
        expect(res1.errorCode).toBe(JOB_PROMPT_INCOMPLETE_BLOCKED_CODE)
        await new Promise((r) => setTimeout(r, 20))
        expect(deliveries).toHaveLength(1)
        expect(deliveries[0]).toMatchObject({
          sessionId: 'sess-zp-main',
          errorCode: JOB_PROMPT_INCOMPLETE_BLOCKED_CODE,
          source: 'calibration_gate_blocked'
        })
        expect(deliveries[0]!.text).toContain('低温测试工程师')
        expect(deliveries[0]!.text).toContain('1 句大白话')

        // 2nd identical call (same jobScope + blockerCode + promptRevision) -> MUST deduplicate (0 spam!)
        const res2 = (await host.toolRegistry.invokeTool(
          'recruit_channel_search',
          { platform: 'zhilian', jobId: 'ZL-INC-100', input: { jobId: 'ZL-INC-100', keyword: '测试' } },
          { sessionId: 'ticket-t12345678', callerBotHandle: 'zhilian' }
        )) as Record<string, unknown>
        expect(res2.ok).toBe(false)
        await new Promise((r) => setTimeout(r, 20))
        expect(deliveries).toHaveLength(1)

        // Update prompt to v2 (still incomplete!) -> promptRevision changed -> notifies @zp ONCE for v2
        await writeJson(host.jobPromptStore.getFilePath(), {
          version: 1,
          updatedAt: '2026-12-29T01:00:00.000Z',
          items: [
            {
              jobKey: 'zhilian:ZL-INC-100',
              platform: 'zhilian',
              accountId: 'default',
              jobId: 'ZL-INC-100',
              jobTitle: '低温测试工程师',
              prompt: '招一名测试工程师，需要本科以上学历。',
              calibrationStatus: 'calibrating',
              jobStatus: 'active',
              version: 2,
              updatedAt: '2026-12-29T01:00:00.000Z'
            }
          ],
          archivedJobs: []
        })
        await host.toolRegistry.invokeTool(
          'recruit_channel_search',
          { platform: 'zhilian', jobId: 'ZL-INC-100', input: { jobId: 'ZL-INC-100', keyword: '低温' } },
          { sessionId: 'ticket-t12345678', callerBotHandle: 'zhilian' }
        )
        await new Promise((r) => setTimeout(r, 20))
        expect(deliveries).toHaveLength(2)

        // Blind free-form message mentioning JOB_PROMPT_DUPLICATE_CONFLICT WITHOUT structured details MUST be ignored!
        const watcher = new SpecialistBlockerWatcher({
          configStore: host.configStore,
          botsCacheDir,
          isCommissionSession: (sid) => sid === 'sess-xs-isolated',
          isDingTalkHmSession: (sid) => sid === 'sess-hm-isolated',
          deliverToDispatcher: async (input) => {
            deliveries.push({
              sessionId: input.sessionId,
              text: input.text,
              errorCode: input.alert.errorCode,
              source: input.alert.source
            })
            return true
          }
        })
        try {
          watcher.observeToolOrCliBlocker({
            sessionId: 'ticket-t99999999',
            platform: 'zhilian',
            errorCode: 'SOME_OTHER_ERROR',
            errorMessage: '讨论日志中提到了 JOB_PROMPT_DUPLICATE_CONFLICT 字样但不是结构化门禁事件'
          })
          // Commission & DingTalk HM sessions strictly isolated (0 deliveries)
          expect(
            watcher.observeCalibrationGateBlocker({
              sessionId: 'sess-xs-isolated',
              platform: 'zhilian',
              jobId: 'ZL-X',
              jobTitle: '测试岗',
              blockerCode: JOB_PROMPT_REQUIRED_BEFORE_SOURCING_CODE,
              promptRevision: 'missing'
            })
          ).toBe(false)
          expect(
            watcher.observeCalibrationGateBlocker({
              sessionId: 'sess-hm-isolated',
              platform: 'zhilian',
              jobId: 'ZL-X',
              jobTitle: '测试岗',
              blockerCode: JOB_PROMPT_DUPLICATE_CONFLICT_CODE,
              promptRevision: 'conflict:abc'
            })
          ).toBe(false)
          await new Promise((r) => setTimeout(r, 20))
          expect(deliveries).toHaveLength(2)
        } finally {
          watcher.dispose()
        }
      } finally {
        host.dispose()
      }
    })
  })

  describe('Root Cause 3: RoundHygieneSupervisor auto-settles cross-restart orphan zombie tickets without harming live/post-boot tickets', () => {
    it('5) waits out startup grace, settles pre-boot orphan tickets with clear reason & restart_zombie_settled audit, and preserves post-boot, live-turn, running-bot, active-CLI, and non-recruiting tickets', async () => {
      const dir = await makeTempDir('item845-rc3-')
      const botsCacheDir = path.join(dir, 'bots')
      const workbenchDir = path.join(dir, 'workbench')

      const bootAtMs = 1_798_527_936_000 // e.g. 2026-12-29 15:05:36 CST
      let nowMs = bootAtMs + 30_000 // 30s after boot (< 60s grace)

      await writeJson(path.join(botsCacheDir, 'mobile.json'), { port: 17878, token: 'tok-restart' })
      await writeJson(path.join(botsCacheDir, 'bots.json'), {
        bots: [
          { id: 'bot-boss', handle: 'boss' },
          { id: 'bot-zl', handle: 'zhilian' },
          { id: 'bot-lp', handle: 'liepin' },
          { id: 'bot-51', handle: 'job51' },
          { id: 'bot-xs', handle: 'xs' }
        ]
      })
      await writeJson(path.join(botsCacheDir, 'tickets.json'), {
        tickets: [
          // Orphan 1 (BOSS pre-boot, no live turn) -> MUST settle after grace
          {
            id: 't6jgrl1b6',
            botId: 'bot-boss',
            createdAt: bootAtMs - 11 * 60_000,
            startedAt: bootAtMs - 11 * 60_000,
            updatedAt: bootAtMs - 11 * 60_000,
            lastEventAt: bootAtMs - 2 * 60_000
          },
          // Orphan 2 (Zhilian pre-boot, no live turn) -> MUST settle after grace
          {
            id: 't2cnu10zy',
            botId: 'bot-zl',
            createdAt: bootAtMs - 11 * 60_000,
            startedAt: bootAtMs - 11 * 60_000,
            updatedAt: bootAtMs - 9 * 60_000,
            lastEventAt: bootAtMs - 3 * 60_000
          },
          // Post-boot fresh ticket (startedAt > bootAtMs) -> MUST NEVER settle!
          {
            id: 'tpostboot1',
            botId: 'bot-boss',
            createdAt: bootAtMs + 10_000,
            startedAt: bootAtMs + 10_000,
            updatedAt: bootAtMs + 10_000,
            lastEventAt: bootAtMs + 15_000
          },
          // Pre-boot ticket that still has a live turn in memory -> MUST NEVER settle!
          {
            id: 'tliveturn1',
            botId: 'bot-boss',
            createdAt: bootAtMs - 5 * 60_000,
            startedAt: bootAtMs - 5 * 60_000,
            updatedAt: bootAtMs - 5 * 60_000,
            lastEventAt: bootAtMs - 4 * 60_000
          },
          // Pre-boot ticket whose bot reports status="running" in /activity -> MUST NEVER settle!
          {
            id: 'trunningb1',
            botId: 'bot-lp',
            createdAt: bootAtMs - 5 * 60_000,
            startedAt: bootAtMs - 5 * 60_000,
            updatedAt: bootAtMs - 5 * 60_000,
            lastEventAt: bootAtMs - 4 * 60_000
          },
          // Pre-boot ticket whose platform has an active CLI process -> MUST NEVER settle!
          {
            id: 'tactivecli',
            botId: 'bot-51',
            createdAt: bootAtMs - 5 * 60_000,
            startedAt: bootAtMs - 5 * 60_000,
            updatedAt: bootAtMs - 5 * 60_000,
            lastEventAt: bootAtMs - 4 * 60_000
          },
          // Pre-boot non-recruiting (@xs) ticket -> MUST NEVER settle!
          {
            id: 'txsnonrec1',
            botId: 'bot-xs',
            createdAt: bootAtMs - 15 * 60_000,
            startedAt: bootAtMs - 15 * 60_000,
            updatedAt: bootAtMs - 15 * 60_000,
            lastEventAt: bootAtMs - 14 * 60_000
          }
        ]
      })

      const stopCalls: Array<{ ticketId: string; body: unknown }> = []
      const settledCallbacks: string[] = []
      const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
        if (url.endsWith('/__dsh_bots/activity')) {
          return new Response(
            JSON.stringify({
              ok: true,
              bots: {
                'bot-boss': { status: 'offline' },
                'bot-zl': { status: 'idle' },
                'bot-lp': { status: 'running' },
                'bot-51': { status: 'idle' },
                'bot-xs': { status: 'idle' }
              },
              taskActivity: {}
            }),
            { status: 200 }
          )
        }
        const m = url.match(/\/__dsh_bots\/tickets\/([^/]+)\/stop$/)
        if (m) {
          stopCalls.push({
            ticketId: decodeURIComponent(m[1]!),
            body: init?.body ? JSON.parse(String(init.body)) : null
          })
          return new Response(JSON.stringify({ ok: true }), { status: 200 })
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 })
      }) as unknown as typeof globalThis.fetch

      const supervisor = new RoundHygieneSupervisor({
        botsCacheDir,
        scheduleJsonPath: path.join(dir, 'schedule.json'),
        workbenchDir,
        fetchImpl: fetchMock,
        now: () => nowMs,
        bootAtMs,
        restartZombieGraceMs: 60_000,
        getActiveCliCount: (plat) => (plat === '51job' ? 1 : 0),
        hasLiveTurnForTicket: ({ ticketId }) => ticketId === 'tliveturn1',
        onTicketSettled: (tid) => settledCallbacks.push(tid)
      })

      // 1. Inside startup grace period (30s < 60s) -> MUST NOT touch anything yet!
      const earlyEntries = await supervisor.sweepZombieTickets()
      expect(earlyEntries).toHaveLength(0)
      expect(stopCalls).toHaveLength(0)

      // 2. Advance past startup grace (65s >= 60s) -> MUST settle ONLY t6jgrl1b6 & t2cnu10zy!
      nowMs = bootAtMs + 65_000
      const settledEntries = await supervisor.sweepZombieTickets()
      expect(settledEntries).toHaveLength(2)
      expect(settledEntries.every((e) => e.action === 'restart_zombie_settled' && e.ok)).toBe(true)
      expect(settledEntries.map((e) => e.targetId).sort()).toEqual(['t2cnu10zy', 't6jgrl1b6'])
      expect(stopCalls.map((c) => c.ticketId).sort()).toEqual(['t2cnu10zy', 't6jgrl1b6'])
      for (const call of stopCalls) {
        expect((call.body as { reason?: string })?.reason).toBe(RESTART_ZOMBIE_SETTLE_REASON_ZH)
      }
      expect(settledCallbacks.sort()).toEqual(['t2cnu10zy', 't6jgrl1b6'])

      // Verify hygiene-audit.jsonl records `restart_zombie_settled` with plain-language reason & zero protected IDs
      const auditRaw = await fs.readFile(path.join(workbenchDir, 'rounds', 'hygiene-audit.jsonl'), 'utf8')
      expect(auditRaw).toContain('"action":"restart_zombie_settled"')
      expect(auditRaw).toContain('t6jgrl1b6')
      expect(auditRaw).toContain('t2cnu10zy')
      expect(auditRaw).toContain(RESTART_ZOMBIE_SETTLE_REASON_ZH)
      for (const protectedId of ['tpostboot1', 'tliveturn1', 'trunningb1', 'tactivecli', 'txsnonrec1']) {
        expect(auditRaw).not.toContain(protectedId)
      }
    })
  })

  describe('6) VITEST non-tmp platform state hard-refuse guard (zero real-host pollution)', () => {
    it('hard-refuses non-tmpdir host $HOME/.local/state/*-operations paths under VITEST=true while allowing os.tmpdir()', async () => {
      const tmpDir = await makeTempDir('item-845-vitest-guard-')
      const realHostHome =
        process.env.DSH_VITEST_ORIGINAL_HOME ||
        (process.platform === 'win32' ? 'C:\\Users\\real-host-user' : '/Users/real-host-user')
      const realHostStateRoot = path.join(realHostHome, '.local', 'state')
      const realHostZhilianSession = path.join(
        realHostStateRoot,
        'zhilian-operations',
        'session.json'
      )
      const realHostBossSession = path.join(realHostStateRoot, 'boss-operations', 'session.json')
      const realHostLiepinSession = path.join(
        realHostHome,
        '.local',
        'share',
        'recruiting-skills',
        'sessions',
        'liepin.json'
      )

      // 1. Direct helper + platform state/session path resolvers hard-reject real host home
      expect(() =>
        assertSafePlatformStatePathInVitest(realHostZhilianSession, 'TestGuard')
      ).toThrow(/Refusing to access non-tmp platform state path inside VITEST/)
      try {
        assertSafePlatformStatePathInVitest(realHostStateRoot, 'TestGuard')
        expect.fail('expected VITEST guard to throw')
      } catch (err) {
        expect((err as { code?: string }).code).toBe(VITEST_NON_TMP_PLATFORM_STATE_FORBIDDEN_CODE)
      }
      expect(() => defaultPlatformStateRoot(realHostHome)).toThrow(
        /Refusing to access non-tmp platform state path inside VITEST/
      )
      for (const plat of ['boss', 'zhilian', 'liepin', '51job'] as const) {
        expect(() => defaultPlatformSessionPath(plat, { homeDir: realHostHome })).toThrow(
          /Refusing to access non-tmp platform state path inside VITEST/
        )
        expect(() => resolvePlatformStopPaths(plat, realHostStateRoot)).toThrow(
          /Refusing to access non-tmp platform state path inside VITEST/
        )
      }

      // 2. ChannelSessionCoordinator refuses real host platformStateRoot & real host session paths
      expect(
        () =>
          new ChannelSessionCoordinator({
            liepinSessionPath: path.join(tmpDir, 'liepin.json'),
            platformStateRoot: realHostStateRoot
          })
      ).toThrow(/Refusing to access non-tmp platform state path inside VITEST/)
      expect(
        () =>
          new ChannelSessionCoordinator({
            liepinSessionPath: path.join(tmpDir, 'liepin.json'),
            platformStateRoot: path.join(tmpDir, 'state'),
            platformSessionPaths: { zhilian: realHostZhilianSession }
          })
      ).toThrow(/Refusing to access non-tmp platform state path inside VITEST/)
      expect(
        () =>
          new ChannelSessionCoordinator({
            liepinSessionPath: realHostLiepinSession,
            platformStateRoot: path.join(tmpDir, 'state')
          })
      ).toThrow(/Refusing to access non-tmp platform state path inside VITEST/)

      // 3. ConfigStore refuses real host platformStateRoot / platformSessionPaths
      expect(
        () =>
          new ConfigStore({
            hrWorkspace: path.join(tmpDir, 'ws'),
            platformStateRoot: realHostStateRoot
          })
      ).toThrow(/Refusing to access non-tmp platform state path inside VITEST/)
      expect(
        () =>
          new ConfigStore({
            hrWorkspace: path.join(tmpDir, 'ws'),
            platformSessionPaths: { boss: realHostBossSession }
          })
      ).toThrow(/Refusing to access non-tmp platform state path inside VITEST/)

      // 4. All 4-platform session.json writers & platform-stop.json archive refuse real host targets
      await expect(
        writeZhilianSessionAtomically({
          filePath: realHostZhilianSession,
          cookies: [
            { name: 'at', value: 'dummy-at', domain: '.zhaopin.com', path: '/' },
            { name: 'rt', value: 'dummy-rt', domain: '.zhaopin.com', path: '/' }
          ],
          userAgent: 'Chrome/134'
        })
      ).rejects.toThrow(/Refusing to access non-tmp platform state path inside VITEST/)
      await expect(
        syncBrowserSnapshotToPlatformFile({
          platform: 'boss',
          filePath: realHostBossSession,
          snapshot: {
            cookies: [{ name: 'wt2', value: 'dummy-wt2', domain: '.zhipin.com', path: '/' }],
            userAgent: 'Chrome/134',
            url: 'https://www.zhipin.com/'
          }
        })
      ).rejects.toThrow(/Refusing to access non-tmp platform state path inside VITEST/)
      await expect(
        archivePlatformStopFile('zhilian', {
          archivedBy: 'auto-relogin-sync',
          reason: 'must refuse real host stateRoot inside VITEST',
          stateRootOverride: realHostStateRoot
        })
      ).rejects.toThrow(/Refusing to access non-tmp platform state path inside VITEST/)

      // 5. os.tmpdir() paths pass cleanly across all entrypoints!
      const tmpStateRoot = path.join(tmpDir, 'state')
      const tmpZhilianSession = path.join(tmpStateRoot, 'zhilian-operations', 'session.json')
      expect(assertSafePlatformStatePathInVitest(tmpZhilianSession, 'TestGuard')).toBe(
        path.resolve(tmpZhilianSession)
      )
      expect(defaultPlatformStateRoot(tmpDir)).toBe(path.join(tmpDir, '.local', 'state'))
      expect(resolvePlatformStopPaths('zhilian', tmpStateRoot).stopFile).toBe(
        path.join(tmpStateRoot, 'zhilian-operations', 'platform-stop.json')
      )
      const safeCoord = new ChannelSessionCoordinator({
        liepinSessionPath: path.join(tmpDir, 'liepin.json'),
        platformStateRoot: tmpStateRoot
      })
      expect(safeCoord.getPlatformSessionPath('zhilian', 'default')).toBe(tmpZhilianSession)
      const written = await writeZhilianSessionAtomically({
        filePath: tmpZhilianSession,
        cookies: [
          { name: 'at', value: 'tmp-at', domain: '.zhaopin.com', path: '/' },
          { name: 'rt', value: 'tmp-rt', domain: '.zhaopin.com', path: '/' }
        ],
        userAgent: 'Chrome/134'
      })
      expect(written.sessionPath).toContain('zhilian-operations')
      const archiveEmpty = await archivePlatformStopFile('zhilian', {
        archivedBy: 'auto-relogin-sync',
        reason: 'tmpdir allowed',
        stateRootOverride: tmpStateRoot
      })
      expect(archiveEmpty.archived).toBe(false)
    })
  })
})

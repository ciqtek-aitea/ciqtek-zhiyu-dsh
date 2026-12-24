import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  ALL_RECRUITING_TOOL_NAMES,
  apply as applyHostPlugin,
  buildRecruitingDshToolSpecs,
  buildRecruitingScheduledRoundSopV3,
  buildRecruitingSystemPrompt,
  createFallbackDshToolsModule,
  createRecruitingDshTools,
  createRecruitingHostPlugin,
  DINGTALK_HM_SESSION_MARKER,
  RECRUITING_SCHEDULED_ROUND_SOP_V3,
  RECRUITING_SCHEDULED_SOP_SECTION_NAME,
  RECRUITING_SCHEDULED_SOP_SECTION_ORDER,
  RECRUITING_SYSTEM_PROMPT,
  type DshCordisContext,
  type DshSystemPromptServiceLike
} from '../src/index.js'
import {
  classifyRecruitingScheduleTask,
  isRecruitingHourlyReportTask,
  isRecruitingSourcingTask,
  migrateScheduleDocument,
  migrateScheduleFile,
  RECRUIT_HOURLY_REPORT_SOP_V3_BLOCK,
  RECRUIT_HOURLY_REPORT_SOP_V3_MARKER,
  RECRUIT_INBOX_FIRST_SOP_BLOCK,
  RECRUIT_ROUND_SOP_MARKER,
  RECRUIT_ROUND_SOP_V2_BLOCK,
  RECRUIT_ROUND_SOP_V2_MARKER,
  RECRUIT_ROUND_SOP_V3_BLOCK,
  RECRUIT_ROUND_SOP_V3_MARKER,
  stripLeadingV2SopBlock
} from '../../../scripts/migrate-recruiting-schedules.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(__dirname, '../../..')

const tempDirs: string[] = []

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await fs.rm(dir, { recursive: true, force: true })
  }
})

describe('Item #441 Part 1 — Engine Dynamic Scheduled-Round SOP V3 Injection', () => {
  it('defines concise authoritative RECRUITING_SCHEDULED_ROUND_SOP_V3 covering all 4 mandatory behaviors and exclusions', () => {
    const lines = RECRUITING_SCHEDULED_ROUND_SOP_V3.split('\n')
    expect(lines.length).toBeLessThanOrEqual(10)

    // Override semantics + strict non-recruiting exclusion + HR task preservation
    expect(RECRUITING_SCHEDULED_ROUND_SOP_V3).toContain('[SCHEDULE REMINDER BATCH]')
    expect(RECRUITING_SCHEDULED_ROUND_SOP_V3).toContain('科技早报')
    expect(RECRUITING_SCHEDULED_ROUND_SOP_V3).toContain('销售提成')
    expect(RECRUITING_SCHEDULED_ROUND_SOP_V3).toContain('猎聘冻结')
    expect(RECRUITING_SCHEDULED_ROUND_SOP_V3).toContain('disabledPlatforms')
    expect(RECRUITING_SCHEDULED_ROUND_SOP_V3).toContain('覆盖存量旧版定时任务提示词')
    expect(RECRUITING_SCHEDULED_ROUND_SOP_V3).toContain('岗位名称')
    expect(RECRUITING_SCHEDULED_ROUND_SOP_V3).toContain('账号绑定')

    // 4 mandatory round behaviors
    expect(RECRUITING_SCHEDULED_ROUND_SOP_V3).toContain('recruit_channel_inbox')
    expect(RECRUITING_SCHEDULED_ROUND_SOP_V3).toContain('mode: "reconcile"')
    expect(RECRUITING_SCHEDULED_ROUND_SOP_V3).toContain('accept_attachment')
    expect(RECRUITING_SCHEDULED_ROUND_SOP_V3).toContain('communicationConfirmations')
    expect(RECRUITING_SCHEDULED_ROUND_SOP_V3).toContain('candidateQuote')
    expect(RECRUITING_SCHEDULED_ROUND_SOP_V3).toContain('handoffProfile')
    expect(RECRUITING_SCHEDULED_ROUND_SOP_V3).toContain('recruit_channel_quota')
    expect(RECRUITING_SCHEDULED_ROUND_SOP_V3).toContain('search-chat')
    expect(RECRUITING_SCHEDULED_ROUND_SOP_V3).toContain('BOSS 页签预算开关')
    expect(RECRUITING_SCHEDULED_ROUND_SOP_V3).toContain('crossJobBacklogNotice')
    expect(RECRUITING_SCHEDULED_ROUND_SOP_V3).toContain('crossJobBacklogNotices')
    expect(RECRUITING_SCHEDULED_ROUND_SOP_V3).toContain('归档静音')
  })

  it('injects SOP V3 in recruiting buildRecruitingSystemPrompt, excludes @xs & [DINGTALK_HM_SESSION], and honors disabledPlatforms', () => {
    expect(RECRUITING_SYSTEM_PROMPT).toContain(RECRUITING_SCHEDULED_ROUND_SOP_V3)

    const zpPrompt = buildRecruitingSystemPrompt(true, { isDispatcher: true })
    expect(zpPrompt).toContain(RECRUITING_SCHEDULED_ROUND_SOP_V3)

    const specialistPrompt = buildRecruitingSystemPrompt(true, { isDispatcher: false })
    expect(specialistPrompt).toContain(RECRUITING_SCHEDULED_ROUND_SOP_V3)

    const commissionPrompt = buildRecruitingSystemPrompt(true, {
      isDispatcher: true,
      isCommissionSession: true
    })
    expect(commissionPrompt).not.toContain(RECRUITING_SCHEDULED_ROUND_SOP_V3)
    expect(commissionPrompt).not.toContain('引擎动态定时寻聘规范')

    const hmPrompt = buildRecruitingSystemPrompt(true, {
      isDispatcher: true,
      isDingTalkHmSession: true
    })
    expect(hmPrompt).not.toContain(RECRUITING_SCHEDULED_ROUND_SOP_V3)
    expect(hmPrompt).not.toContain('引擎动态定时寻聘规范')

    const groupBSop = buildRecruitingScheduledRoundSopV3({
      disabledPlatforms: ['liepin', '51job']
    })
    expect(groupBSop).toContain(RECRUITING_SCHEDULED_ROUND_SOP_V3)
    expect(groupBSop).toContain('猎聘、前程无忧')
    expect(groupBSop).toContain('BOSS直聘、智联招聘')

    const groupBPrompt = buildRecruitingSystemPrompt(true, {
      isDispatcher: true,
      disabledPlatforms: ['liepin', '51job']
    })
    expect(groupBPrompt).toContain('本机平台定时范围硬约束')
    expect(groupBPrompt).toContain('猎聘、前程无忧')
  })

  it('mounts dedicated recruiting:scheduled-sop-v3 (order 110) ONLY on @zp/@boss/@zhilian, NEVER on @xs/@liepin/[DINGTALK_HM_SESSION], and updates live', async () => {
    const tmpRoot = await makeTempDir('item-441-agents-')
    const dshHome = path.join(tmpRoot, '.dsh')
    const botsCacheDir = path.join(dshHome, 'cache', 'bots')
    await fs.mkdir(botsCacheDir, { recursive: true })
    await fs.writeFile(
      path.join(botsCacheDir, 'bots.json'),
      JSON.stringify({
        bots: [
          { id: 'bot-zp', handle: 'zp', name: '招聘总控', role: 'primary', sessionId: 'sess-zp' },
          { id: 'bot-boss', handle: 'boss', name: 'BOSS直聘寻聘专员', role: 'bot', sessionId: 'sess-boss' },
          { id: 'bot-zl', handle: 'zhilian', name: '智联招聘寻聘专员', role: 'bot', sessionId: 'sess-zl' },
          { id: 'bot-lp', handle: 'liepin', name: '猎聘寻聘专员', role: 'bot', sessionId: 'sess-lp' },
          {
            id: 'bot-xs',
            handle: 'xs',
            name: '销售提成专员',
            role: 'bot',
            sessionId: 'sess-xs',
            tools: { deny: [...ALL_RECRUITING_TOOL_NAMES] }
          }
        ]
      }),
      'utf8'
    )

    interface RecordedSection {
      name: string
      order: number
      text: string
      disposed: boolean
    }
    const makeStore = () => {
      const entries: RecordedSection[] = []
      const svc: DshSystemPromptServiceLike = {
        section: (sec) => {
          const entry: RecordedSection = {
            name: sec.name,
            order: sec.order,
            text: sec.text,
            disposed: false
          }
          entries.push(entry)
          return () => {
            entry.disposed = true
          }
        }
      }
      return {
        svc,
        active: () => entries.filter((e) => !e.disposed),
        byName: (name: string) => [...entries].reverse().find((e) => !e.disposed && e.name === name)
      }
    }

    const zpStore = makeStore()
    const bossStore = makeStore()
    const zlStore = makeStore()
    const lpStore = makeStore()
    const xsStore = makeStore()

    const mockAgents = [
      { id: 'sess-zp', session: { id: 'sess-zp' }, ctx: { systemPrompt: zpStore.svc } },
      { id: 'sess-boss', session: { id: 'sess-boss' }, ctx: { systemPrompt: bossStore.svc } },
      { id: 'sess-zl', session: { id: 'sess-zl' }, ctx: { systemPrompt: zlStore.svc } },
      { id: 'sess-lp', session: { id: 'sess-lp' }, ctx: { systemPrompt: lpStore.svc } },
      { id: 'sess-xs', session: { id: 'sess-xs' }, ctx: { systemPrompt: xsStore.svc } }
    ]

    const eventHandlers = new Map<string, Array<(...args: unknown[]) => unknown>>()
    const disposers: Array<() => void> = []

    const ctx: DshCordisContext = {
      tools: {
        register: () => () => undefined,
        guard: () => () => undefined
      },
      agents: {
        list: () => mockAgents
      } as unknown as DshCordisContext['agents'],
      on: (event, listener) => {
        const list = eventHandlers.get(event) ?? []
        list.push(listener)
        eventHandlers.set(event, list)
        return () => undefined
      },
      effect: (cb) => {
        const d = cb()
        if (typeof d === 'function') disposers.push(d)
        return () => d?.()
      },
      inject: (deps, cb) => {
        if (deps.includes('agents')) {
          void cb(ctx)
        }
      }
    }

    try {
      await applyHostPlugin(ctx, {
        hrWorkspace: path.join(tmpRoot, 'wb'),
        skipStartupHydration: true,
        skipMobileBridge: true,
        dshToolsModule: createFallbackDshToolsModule(),
        commissionOptions: { homeDir: tmpRoot, dshHome }
      })

      // @zp, @boss, @zhilian all receive recruiting:policy (100) + recruiting:scheduled-sop-v3 (110) with ZERO duplicate SOP text
      for (const store of [zpStore, bossStore, zlStore]) {
        expect(store.active().map((s) => ({ name: s.name, order: s.order }))).toEqual([
          { name: 'recruiting:policy', order: 100 },
          {
            name: RECRUITING_SCHEDULED_SOP_SECTION_NAME,
            order: RECRUITING_SCHEDULED_SOP_SECTION_ORDER
          }
        ])
        expect(store.byName('recruiting:policy')?.text).not.toContain(
          RECRUITING_SCHEDULED_ROUND_SOP_V3
        )
        expect(store.byName(RECRUITING_SCHEDULED_SOP_SECTION_NAME)?.text).toBe(
          RECRUITING_SCHEDULED_ROUND_SOP_V3
        )
      }

      // @liepin specialist receives ONLY recruiting:policy — ZERO BOSS/Zhilian SOP V3 injection (Liepin freeze)
      expect(lpStore.active().map((s) => s.name)).toEqual(['recruiting:policy'])
      expect(lpStore.byName(RECRUITING_SCHEDULED_SOP_SECTION_NAME)).toBeUndefined()
      expect(lpStore.byName('recruiting:policy')?.text).not.toContain(
        RECRUITING_SCHEDULED_ROUND_SOP_V3
      )

      // @xs commission bot receives ONLY commission:isolation — ZERO recruiting prompt or SOP V3
      expect(xsStore.active().map((s) => s.name)).toEqual(['commission:isolation'])
      expect(xsStore.byName(RECRUITING_SCHEDULED_SOP_SECTION_NAME)).toBeUndefined()
      expect(xsStore.byName('commission:isolation')?.text).not.toContain(
        RECRUITING_SCHEDULED_ROUND_SOP_V3
      )

      // [DINGTALK_HM_SESSION] turn/start immediately disposes recruiting:scheduled-sop-v3 on @zp
      for (const fn of eventHandlers.get('session/event') ?? []) {
        fn('sess-zp', {
          type: 'turn/start',
          sessionId: 'sess-zp',
          text: `${DINGTALK_HM_SESSION_MARKER}\n来源：钉钉单聊\n请帮我确认岗位 JD`
        })
      }
      expect(zpStore.byName(RECRUITING_SCHEDULED_SOP_SECTION_NAME)).toBeUndefined()
      expect(zpStore.active().map((s) => s.name)).toEqual(['recruiting:policy'])

      // turn/end immediately restores recruiting:scheduled-sop-v3 on @zp
      for (const fn of eventHandlers.get('session/event') ?? []) {
        fn('sess-zp', { type: 'turn/end', sessionId: 'sess-zp' })
      }
      expect(zpStore.byName(RECRUITING_SCHEDULED_SOP_SECTION_NAME)?.order).toBe(110)
      expect(zpStore.byName(RECRUITING_SCHEDULED_SOP_SECTION_NAME)?.text).toContain(
        RECRUITING_SCHEDULED_ROUND_SOP_V3
      )
    } finally {
      for (const d of disposers) d()
    }
  })

  it('surfaces crossJobBacklogNotice(s) proactiveReminderZh banners in recruit_channel_inbox & recruit_local_ledger_summary renderers and preserves 59/59 tools + non-Liepin presets', async () => {
    const tmpDir = await makeTempDir('item-441-tools-')
    const host = createRecruitingHostPlugin({
      hrWorkspace: tmpDir,
      cliExecutor: vi.fn()
    })
    try {
      const dshMod = createFallbackDshToolsModule()
      const specs = buildRecruitingDshToolSpecs(host, dshMod.ToolArgsError)
      expect(specs).toHaveLength(59)
      expect(ALL_RECRUITING_TOOL_NAMES).toHaveLength(59)

      const compiled = createRecruitingDshTools(host, dshMod)
      const inboxTool = compiled.find((t) => t.name === 'recruit_channel_inbox')!
      const inboxRendered =
        inboxTool.output.render(
          { platform: 'boss', mode: 'reconcile' },
          {
            ok: true,
            data: {
              platform: 'boss',
              items: [],
              crossJobBacklogNotice: {
                hasNotice: true,
                proactiveReminderZh:
                  '【跨岗存量提醒】其他在招岗（『精密机械工程师』）还有 2 份候选人附件待下载，请在本次回复末尾主动告知 HR 并询问是否顺手清理。'
              }
            }
          }
        )[0]?.text ?? ''
      expect(inboxRendered.startsWith('【跨岗存量提醒】')).toBe(true)

      const ledgerTool = compiled.find((t) => t.name === 'recruit_local_ledger_summary')!
      const ledgerRendered =
        ledgerTool.output.render(
          { range: 'today' },
          {
            ok: true,
            crossJobBacklogNotices: [
              {
                hasNotice: true,
                proactiveReminderZh:
                  '【跨岗存量提醒】另查到已下线老岗位『历史老岗』下还有 3 条待回复，请一次性询问 HR 是否全部忽略归档。'
              }
            ]
          }
        )[0]?.text ?? ''
      expect(ledgerRendered.startsWith('【跨岗存量提醒】')).toBe(true)
    } finally {
      host.dispose()
    }

    const botsTeam = JSON.parse(
      await fs.readFile(path.join(REPO_ROOT, 'presets', 'bots-team.json'), 'utf8')
    ) as {
      primary: { persona: string }
      specialists: Array<{ handle: string; specificRules: string }>
    }
    expect(botsTeam.primary.persona).toContain('SOP V3')
    expect(botsTeam.primary.persona).toContain('只需写入精简的岗位、账号、频次')
    const spec = (h: string) => botsTeam.specialists.find((s) => s.handle === h)?.specificRules ?? ''
    expect(spec('boss')).toContain('SOP V3')
    expect(spec('zhilian')).toContain('SOP V3')
    expect(spec('liepin')).not.toContain('SOP V3')
    expect(spec('job51')).not.toContain('SOP V3')
    expect(spec('beisen')).not.toContain('SOP V3')

    const agentsMd = await fs.readFile(
      path.join(REPO_ROOT, 'presets', 'zhiyu-recruiting', 'AGENTS.md'),
      'utf8'
    )
    expect(agentsMd).toContain('引擎动态定时寻聘规范（SOP V3）')
    expect(agentsMd).toContain('只需写入精简的岗位、账号、频次')
  })
})

describe('Item #441 Part 2 — Idempotent Schedule V3 Migration with Strict Liepin & Non-Recruiting Exclusions', () => {
  it('exports backward-compatible markers and cleanly strips leading V2 SOP block', () => {
    expect(RECRUIT_ROUND_SOP_V3_MARKER).toBe('<!-- RECRUIT_ROUND_SOP_V3:INBOX_FIRST_PROACTIVE_COMM -->')
    expect(RECRUIT_HOURLY_REPORT_SOP_V3_MARKER).toBe('<!-- RECRUIT_HOURLY_REPORT_SOP_V3 -->')
    expect(RECRUIT_ROUND_SOP_MARKER).toBe(RECRUIT_ROUND_SOP_V3_MARKER)
    expect(RECRUIT_INBOX_FIRST_SOP_BLOCK).toBe(RECRUIT_ROUND_SOP_V3_BLOCK)

    const originalCustomPrompt = '请 @boss 按【机械工程师】岗位提示词推进，每轮目标打招呼 12 人。'
    const v2Wrapped = `${RECRUIT_ROUND_SOP_V2_BLOCK}${originalCustomPrompt}`
    const stripped = stripLeadingV2SopBlock(v2Wrapped)
    expect(stripped.stripped).toBe(true)
    expect(stripped.body).toBe(originalCustomPrompt)
  })

  it('handles full fleet matrix: Supply Chain 5 active, Owner Local 2 V2->V3, Chuangan 1 Zhilian+BOSS paused vs 7 Liepin skipped, Chen Jin/Zongying 科技早报 skipped, & strict 2nd-run idempotency', async () => {
    const dir = await makeTempDir('item-441-sched-')
    const schedPath = path.join(dir, 'schedule.json')

    const makeTask = (
      id: string,
      title: string,
      prompt: string,
      status = 'active',
      scheduledAt = '0 9,11,14,16 * * 1-5'
    ) => ({
      createdAt: '2026-12-10T01:00:00Z',
      updatedAt: '2026-12-17T01:00:00Z',
      status,
      target: { kind: 'session', sessionId: `sess-${id}` },
      record: {
        id,
        kind: 'cron',
        title,
        scheduledAt,
        prompt
      },
      involvedSessionIds: [`sess-${id}`],
      lastDelivery: { at: '2026-12-17T09:00:00Z' },
      deliveryHistory: [{ at: '2026-12-17T09:00:00Z', ok: true }]
    })

    const ownerOriginalPrompt = '请 @boss @zhilian 按岗位提示词推进光学研发岗位，每轮打招呼 10 人。'
    const chuanganOriginalPrompt =
      '请 @zhilian 与 @boss 日间每小时执行一轮寻聘（猎聘不碰），【传感红线：严禁外发联系方式，仅招全日制本科及以上】。'

    const fleetDoc = {
      unit: 'global',
      global: {},
      tables: {
        tasks: {
          // 1. Supply Chain: 4 unmigrated sourcing + 1 hourly progress report (5 active total)
          'sc-boss-main': makeTask(
            'sc-boss-main',
            'BOSS 主号定时寻聘',
            '请 @boss 推进仓库主管与计划员岗位寻聘，每轮打招呼 15 人。'
          ),
          'sc-boss-slot2': makeTask(
            'sc-boss-slot2',
            'BOSS 副号定时寻聘',
            '请 @boss-slot2 仅操作 slot-2 推进采购工程师岗位，每轮打招呼 12 人。'
          ),
          'sc-zl-main': makeTask(
            'sc-zl-main',
            '智联主号定时寻聘',
            '请 @zhilian 推进供应链质量岗位寻源，按单短词翻页打招呼 10 人。'
          ),
          'sc-zl-slot2': makeTask(
            'sc-zl-slot2',
            '智联副号定时寻聘',
            '请 @zhilian-slot2 仅操作 slot-2 推进物流计划岗位寻源。'
          ),
          'sc-hourly-report': makeTask(
            'sc-hourly-report',
            '每小时向HR反馈推荐简历进展',
            '请 @zp 每小时调用 recruit_local_ledger_summary 汇总今日 BOSS 与智联推荐简历和校准台进展，简明反馈给 HR。'
          ),

          // 2. Owner Local: 2 active V2 tasks (must upgrade cleanly V2 -> V3 with ZERO double header)
          'owner-v2-1': makeTask(
            'owner-v2-1',
            'BOSS+智联上午定时寻聘',
            `${RECRUIT_ROUND_SOP_V2_BLOCK}${ownerOriginalPrompt}`
          ),
          'owner-v2-2': makeTask(
            'owner-v2-2',
            '智联下午定时寻聘',
            `${RECRUIT_ROUND_SOP_V2_MARKER}\r\n【旧版自定义缩略V2头】\r\n1. Step 1\r\n\r\n请 @zhilian 下午推进射频岗位。`
          ),

          // 3. Chuangan: 1 paused Zhilian+BOSS task (explicitly says 猎聘不碰 -> MUST upgrade & preserve paused!)
          'cg-zl-boss-paused': makeTask(
            'cg-zl-boss-paused',
            '日间每小时一轮寻聘（智联+BOSS，猎聘不碰）',
            chuanganOriginalPrompt,
            'paused'
          ),

          // 4. Chuangan: 7 Liepin-dedicated tasks (MUST be 100% skipped, 0-byte change!)
          'cg-lp-1': makeTask('cg-lp-1', '猎聘 1.5 小时', '请 @liepin 每 1.5 小时巡检猎聘收件并寻源。'),
          'cg-lp-2': makeTask('cg-lp-2', '猎聘 结构工程师', '请 @liepin 推进结构工程师岗位寻聘。'),
          'cg-lp-3': makeTask('cg-lp-3', '猎聘8岗', '猎聘8岗日间寻聘，严格按额度控制。'),
          'cg-lp-4': makeTask('cg-lp-4', '猎聘 机械工程师', '请 @liepin 搜机械工程师简历。'),
          'cg-lp-5': makeTask('cg-lp-5', '猎聘 嵌入式软件工程师', '请 @liepin 推进嵌入式岗位。'),
          'cg-lp-6': makeTask('cg-lp-6', '猎聘 光学工程师', '请 @liepin 推进光学岗位。', 'paused'),
          'cg-lp-7': makeTask(
            'cg-lp-7',
            '猎聘 算法工程师',
            '仅操作猎聘算法岗位寻聘（不碰BOSS、不碰智联）。'
          ),

          // 5. Chen Jin / Zongying non-recruiting + @xs + historical ended tasks (MUST be 100% skipped!)
          'cj-tech-news': makeTask(
            'cj-tech-news',
            '科技早报生成与存档',
            '每天 08:30 自动收集量子科技、AI 与行业动态，生成科技早报并存档至知识库。'
          ),
          'xs-commission': makeTask(
            'xs-commission',
            '销售提成周报汇总',
            '请 @xs 每周五汇总销售提成核算结果。'
          ),
          'hist-ended': makeTask(
            'hist-ended',
            'BOSS 历史一次性寻聘',
            '请 @boss 补录一次。',
            'ended'
          )
        }
      }
    }

    await fs.writeFile(schedPath, JSON.stringify(fleetDoc, null, 2), 'utf8')

    // Verify classification helpers directly
    expect(isRecruitingSourcingTask(fleetDoc.tables.tasks['sc-boss-main'])).toBe(true)
    expect(isRecruitingHourlyReportTask(fleetDoc.tables.tasks['sc-hourly-report'])).toBe(true)
    expect(isRecruitingSourcingTask(fleetDoc.tables.tasks['sc-hourly-report'])).toBe(false)
    expect(classifyRecruitingScheduleTask(fleetDoc.tables.tasks['cg-zl-boss-paused'])).toEqual({
      kind: 'sourcing',
      reason: 'recruiting_sourcing'
    })
    for (let i = 1; i <= 7; i += 1) {
      expect(classifyRecruitingScheduleTask(fleetDoc.tables.tasks[`cg-lp-${i}` as keyof typeof fleetDoc.tables.tasks])).toEqual({
        kind: 'skip',
        reason: 'liepin_dedicated'
      })
    }
    expect(classifyRecruitingScheduleTask(fleetDoc.tables.tasks['cj-tech-news'])).toEqual({
      kind: 'skip',
      reason: 'non_recruiting'
    })

    // 1. Default DRY-RUN writes nothing to disk
    const dry = await migrateScheduleFile({ scheduleFile: schedPath })
    expect(dry.apply).toBe(false)
    expect(dry.changed).toBe(true)
    expect(dry.backupPath).toBeNull()
    expect(dry.migratedTaskIds).toEqual([
      'sc-boss-main',
      'sc-boss-slot2',
      'sc-zl-main',
      'sc-zl-slot2',
      'sc-hourly-report',
      'owner-v2-1',
      'owner-v2-2',
      'cg-zl-boss-paused'
    ])
    expect(dry.upgradedFromV2TaskIds).toEqual(['owner-v2-1', 'owner-v2-2'])
    expect(dry.hourlyReportMigratedTaskIds).toEqual(['sc-hourly-report'])
    expect(dry.skippedLiepinTaskIds).toEqual([
      'cg-lp-1',
      'cg-lp-2',
      'cg-lp-3',
      'cg-lp-4',
      'cg-lp-5',
      'cg-lp-6',
      'cg-lp-7'
    ])
    expect(await fs.readFile(schedPath, 'utf8')).toBe(JSON.stringify(fleetDoc, null, 2))

    // 2. --apply writes atomically with 0600 backup
    const applied = await migrateScheduleFile({ scheduleFile: schedPath, apply: true })
    expect(applied.changed).toBe(true)
    expect(applied.backupPath).toBeTruthy()
    const bakStat = await fs.lstat(applied.backupPath!)
    if (process.platform !== 'win32') {
      expect(bakStat.mode & 0o077).toBe(0)
    }

    const migrated = JSON.parse(await fs.readFile(schedPath, 'utf8')) as typeof fleetDoc

    // Supply Chain sourcing tasks got SOP V3
    for (const id of ['sc-boss-main', 'sc-boss-slot2', 'sc-zl-main', 'sc-zl-slot2'] as const) {
      expect(migrated.tables.tasks[id].record.prompt).toContain(RECRUIT_ROUND_SOP_V3_MARKER)
      expect(migrated.tables.tasks[id].record.prompt).not.toContain(RECRUIT_ROUND_SOP_V2_MARKER)
    }

    // Supply Chain hourly report got Hourly Report SOP V3 (with crossJobBacklogNotices & BOSS search-chat cue)
    const hrPrompt = migrated.tables.tasks['sc-hourly-report'].record.prompt
    expect(hrPrompt.startsWith(RECRUIT_HOURLY_REPORT_SOP_V3_BLOCK)).toBe(true)
    expect(hrPrompt).toContain(RECRUIT_HOURLY_REPORT_SOP_V3_MARKER)
    expect(hrPrompt).toContain('crossJobBacklogNotices')
    expect(hrPrompt).toContain('search-chat')
    expect(hrPrompt).toContain('recruit_local_ledger_summary')
    expect(hrPrompt).not.toContain(RECRUIT_ROUND_SOP_V3_MARKER)

    // Owner Local V2 tasks upgraded cleanly in-place (ZERO double header, 100% original prompt intact)
    const owner1Prompt = migrated.tables.tasks['owner-v2-1'].record.prompt
    expect(owner1Prompt).toBe(`${RECRUIT_ROUND_SOP_V3_BLOCK}${ownerOriginalPrompt}`)
    expect(owner1Prompt).not.toContain(RECRUIT_ROUND_SOP_V2_MARKER)
    expect(owner1Prompt.split(RECRUIT_ROUND_SOP_V3_MARKER).length - 1).toBe(1)

    const owner2Prompt = migrated.tables.tasks['owner-v2-2'].record.prompt
    expect(owner2Prompt).toBe(`${RECRUIT_ROUND_SOP_V3_BLOCK}请 @zhilian 下午推进射频岗位。`)
    expect(owner2Prompt).not.toContain(RECRUIT_ROUND_SOP_V2_MARKER)

    // Chuangan Zhilian+BOSS task upgraded cleanly while STRICTLY preserving status: 'paused' and redlines
    const cgTask = migrated.tables.tasks['cg-zl-boss-paused']
    expect(cgTask.status).toBe('paused')
    expect(cgTask.record.prompt).toBe(`${RECRUIT_ROUND_SOP_V3_BLOCK}${chuanganOriginalPrompt}`)
    expect(cgTask.record.prompt).toContain('【传感红线：严禁外发联系方式')
    expect(cgTask.deliveryHistory).toEqual(fleetDoc.tables.tasks['cg-zl-boss-paused'].deliveryHistory)

    // Chuangan 7 Liepin tasks + 科技早报 + @xs + ended: 100% byte-for-byte unchanged!
    for (const untouchedId of [
      'cg-lp-1',
      'cg-lp-2',
      'cg-lp-3',
      'cg-lp-4',
      'cg-lp-5',
      'cg-lp-6',
      'cg-lp-7',
      'cj-tech-news',
      'xs-commission',
      'hist-ended'
    ] as const) {
      expect(migrated.tables.tasks[untouchedId]).toEqual(fleetDoc.tables.tasks[untouchedId])
    }

    // 3. Second --apply is 100% idempotent (changed: false, no backup)
    const second = await migrateScheduleFile({ scheduleFile: schedPath, apply: true })
    expect(second.changed).toBe(false)
    expect(second.backupPath).toBeNull()
    expect(second.migratedTaskIds).toEqual([])
    expect(second.alreadyMigratedTaskIds).toEqual([
      'sc-boss-main',
      'sc-boss-slot2',
      'sc-zl-main',
      'sc-zl-slot2',
      'sc-hourly-report',
      'owner-v2-1',
      'owner-v2-2',
      'cg-zl-boss-paused'
    ])

    // 4. Opt-in skipLiepin: false migrates Liepin tasks ONLY when explicitly requested
    const optIn = migrateScheduleDocument(fleetDoc, { skipLiepin: false })
    expect(optIn.skippedLiepinTaskIds).toEqual([])
    expect(optIn.migratedTaskIds).toContain('cg-lp-1')
    expect(optIn.skippedTaskIds).toEqual(['cj-tech-news', 'xs-commission', 'hist-ended'])

    // 5. Anti-symlink safety check rejects symlink target
    const linkPath = path.join(dir, 'symlink-schedule.json')
    await fs.symlink(schedPath, linkPath)
    await expect(migrateScheduleFile({ scheduleFile: linkPath, apply: false })).rejects.toThrow(
      'UNSAFE_SYMLINK_PATH'
    )
  })
})

describe('Item #441 Option 1 — BOSS Legacy roles[].paidSearchAllowed Sync Fix', () => {
  it('syncs paidSearchAllowed on enabled legacy roles when unlocking & revoking while preserving disabled roles and all custom fields, and never invents roles[] when absent', async () => {
    const ws = await makeTempDir('item-441-boss-roles-')
    const bossCfgDir = path.join(ws, '招聘配置', 'boss')
    await fs.mkdir(bossCfgDir, { recursive: true })
    const cfgPath = path.join(bossCfgDir, '当前配置.json')

    const initialConfig = {
      schemaVersion: 1,
      revision: 2,
      updatedAt: '2026-12-17T08:00:00.000Z',
      policy: {
        paidSearchCardPolicy: 'disabled',
        paidSearchMaxCardsPerRound: 0,
        liveJobsPaidSearchAllowed: false
      },
      roles: [
        {
          roleId: 'role-warehouse',
          title: '仓库主管',
          bossJobId: 'BOSS_JOB_101',
          enabled: true,
          paidSearchAllowed: false,
          searchKeywords: ['仓库主管', 'WMS'],
          aliases: ['仓储主管']
        },
        {
          roleId: 'role-paused',
          title: '历史暂停岗',
          bossJobId: 'BOSS_JOB_OLD',
          enabled: false,
          paidSearchAllowed: false,
          searchKeywords: ['旧岗位']
        }
      ]
    }
    await fs.writeFile(cfgPath, `${JSON.stringify(initialConfig, null, 2)}\n`, 'utf8')

    const host = createRecruitingHostPlugin({
      hrWorkspace: ws,
      secretStoreOptions: { mode: 'memory' },
      cliExecutor: vi.fn()
    })
    try {
      // 1. Unlock paid search -> enabled legacy role flips to true, disabled role stays false, all custom fields intact
      const unlockRes = await host.coordinator.configureBossSlotPaidSearchPolicy('boss:default', {
        enabled: true,
        userApprovalQuote: '同意开启 BOSS 搜索畅聊卡'
      })
      expect(unlockRes.ok).toBe(true)

      const afterUnlock = JSON.parse(await fs.readFile(cfgPath, 'utf8')) as {
        revision: number
        policy: {
          paidSearchCardPolicy: string
          paidSearchMaxCardsPerRound: string | number
          liveJobsPaidSearchAllowed: boolean
        }
        roles: Array<Record<string, unknown>>
      }
      expect(afterUnlock.revision).toBe(3)
      expect(afterUnlock.policy.paidSearchCardPolicy).toBe('user-target-unlimited')
      expect(afterUnlock.policy.paidSearchMaxCardsPerRound).toBe('unlimited')
      expect(afterUnlock.policy.liveJobsPaidSearchAllowed).toBe(true)
      expect(afterUnlock.roles[0]).toEqual({
        roleId: 'role-warehouse',
        title: '仓库主管',
        bossJobId: 'BOSS_JOB_101',
        enabled: true,
        paidSearchAllowed: true,
        searchKeywords: ['仓库主管', 'WMS'],
        aliases: ['仓储主管']
      })
      expect(afterUnlock.roles[1]).toEqual(initialConfig.roles[1])

      // 2. Revoke paid search -> enabled role flips back to false, disabled role stays false
      const revokeRes = await host.coordinator.configureBossSlotPaidSearchPolicy('boss:default', {
        enabled: false,
        reason: 'HR 切换回免费推荐池'
      })
      expect(revokeRes.ok).toBe(true)

      const afterRevoke = JSON.parse(await fs.readFile(cfgPath, 'utf8')) as {
        revision: number
        policy: {
          paidSearchCardPolicy: string
          paidSearchMaxCardsPerRound: string | number
          liveJobsPaidSearchAllowed: boolean
        }
        roles: Array<Record<string, unknown>>
      }
      expect(afterRevoke.revision).toBe(4)
      expect(afterRevoke.policy.paidSearchCardPolicy).toBe('disabled')
      expect(afterRevoke.policy.paidSearchMaxCardsPerRound).toBe(0)
      expect(afterRevoke.policy.liveJobsPaidSearchAllowed).toBe(false)
      expect(afterRevoke.roles[0]?.paidSearchAllowed).toBe(false)
      expect(afterRevoke.roles[0]?.bossJobId).toBe('BOSS_JOB_101')
      expect(afterRevoke.roles[0]?.searchKeywords).toEqual(['仓库主管', 'WMS'])
      expect(afterRevoke.roles[1]?.paidSearchAllowed).toBe(false)

      // 3. Workspace without roles[] does NOT invent an empty roles[] array
      const noRolesConfig = {
        schemaVersion: 1,
        revision: 1,
        policy: { paidSearchCardPolicy: 'disabled', paidSearchMaxCardsPerRound: 0 }
      }
      await fs.writeFile(cfgPath, `${JSON.stringify(noRolesConfig, null, 2)}\n`, 'utf8')
      const unlockNoRoles = await host.coordinator.configureBossSlotPaidSearchPolicy(
        'boss:default',
        {
          enabled: true,
          userApprovalQuote: '开搜'
        }
      )
      expect(unlockNoRoles.ok).toBe(true)
      const afterNoRoles = JSON.parse(await fs.readFile(cfgPath, 'utf8')) as Record<string, unknown>
      expect('roles' in afterNoRoles).toBe(false)
    } finally {
      host.dispose()
    }
  })
})

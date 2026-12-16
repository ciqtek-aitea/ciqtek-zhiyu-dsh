import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  buildChannelSlotPartition,
  isRemovableSlotPartition,
  isValidAccountSlotId,
  makeChannelSlotKey,
  RECRUIT_PERSISTENT_PARTITION_PATTERN,
  resolveRecruitSnapshotDomainForPartition
} from '../src/shared/channels.js'
import { DEFAULT_ACCOUNT_SLOT_ID, type PlatformId } from '../src/shared/types.js'
import {
  buildRecruitingDshToolSpecs,
  createFallbackDshToolsModule,
  createRecruitingHostPlugin,
  evaluateSyncHardGuard,
  RECRUITING_STATE_ROOT_ENV,
  resolveChannelAccount,
  resolvePlatformStopCandidatePaths
} from '../src/host/index.js'
import { ALL_RECRUITING_TOOL_NAMES } from '../src/host/services/commission-isolation.js'
import { CommissionRuntimeManager } from '../src/host/services/commission-runtime.js'
import type { CliExecutionResult, CommandExecutionResult } from '../src/host/services/node-cli-runner.js'

export type MultiAccountEvalId =
  | 'E-MA-01'
  | 'E-MA-02'
  | 'E-MA-03'
  | 'E-MA-04'
  | 'E-MA-05'
  | 'E-MA-06'
  | 'E-MA-07'
  | 'E-MA-08'

export interface MultiAccountEvalCaseResult {
  id: MultiAccountEvalId
  category: string
  passed: boolean
  durationMs: number
  detail: string
  error?: string
}

export interface MultiAccountEvalSuiteReport {
  suite: string
  timestamp: string
  total: number
  passed: number
  failed: number
  totalDurationMs: number
  cases: MultiAccountEvalCaseResult[]
}

function assert(cond: unknown, message: string): asserts cond {
  if (!cond) throw new Error(message)
}

async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-eval-ma-'))
  try {
    return await fn(dir)
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
}

function makeFakeCookieSnapshot(platform: PlatformId, token: string) {
  const hostMap: Record<PlatformId, { domain: string; url: string; cookieName: string }> = {
    liepin: { domain: '.liepin.com', url: 'https://lpt.liepin.com/', cookieName: 'lt_auth' },
    boss: { domain: '.zhipin.com', url: 'https://www.zhipin.com/web/boss/index', cookieName: 'wt2' },
    zhilian: { domain: '.zhaopin.com', url: 'https://rd6.zhaopin.com/app/index', cookieName: 'at' },
    '51job': { domain: '.51job.com', url: 'https://ehire.51job.com/MainLogin.aspx', cookieName: 'ehire_token' }
  }
  const meta = hostMap[platform]
  return {
    url: meta.url,
    userAgent: 'Mozilla/5.0 Eval',
    cookies: [
      { name: meta.cookieName, value: token, domain: meta.domain, path: '/', secure: true, httpOnly: true },
      { name: 'rt', value: `rt-${token}`, domain: meta.domain, path: '/', secure: true, httpOnly: true },
      { name: 'UniqueKey', value: `uk-${token}`, domain: meta.domain, path: '/', secure: true, httpOnly: false }
    ]
  }
}

function makeIsolatedEvalPaths(dir: string) {
  const stateRoot = path.join(dir, 'state')
  const sessionsDir = path.join(dir, 'sessions')
  return {
    liepinSessionPath: path.join(sessionsDir, 'liepin.json'),
    platformStateRoot: stateRoot,
    platformSessionPaths: {
      liepin: path.join(sessionsDir, 'liepin.json'),
      boss: path.join(stateRoot, 'boss-operations', 'session.json'),
      zhilian: path.join(stateRoot, 'zhilian-operations', 'session.json'),
      '51job': path.join(sessionsDir, '51job.json')
    }
  }
}

/* E-MA-01: Legacy single-account zero-loss migration */
async function runEma01(): Promise<MultiAccountEvalCaseResult> {
  const started = Date.now()
  return withTempDir(async (dir) => {
    const capturedEnvs: Array<Record<string, string | undefined>> = []
    const host = createRecruitingHostPlugin({
      hrWorkspace: path.join(dir, 'hr-ws'),
      ...makeIsolatedEvalPaths(dir),
      liepinSessionPath: path.join(dir, 'legacy-liepin.json'),
      platformSessionPaths: {
        ...makeIsolatedEvalPaths(dir).platformSessionPaths,
        liepin: path.join(dir, 'legacy-liepin.json')
      },
      recruitingSkillsPath: path.join(dir, 'skills'),
      cliExecutor: async (req) => {
        capturedEnvs.push({ ...(req.env ?? {}) })
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            ok: true,
            data: { accountName: '老用户主号', accountId: 'lp-legacy-1', companyName: '国仪量子' }
          }),
          stderr: ''
        }
      }
    })
    try {
      const cfg = await host.configStore.getConfig()
      assert(cfg.channelAccounts === undefined, 'Fresh/legacy config must not require channelAccounts')
      const allSlots = await host.configStore.listAllAccountSlots()
      for (const p of ['liepin', 'boss', 'zhilian', '51job'] as const) {
        assert(allSlots[p].length === 1, `Expected 1 synthesized default slot for ${p}`)
        const def = allSlots[p][0]!
        assert(def.accountId === DEFAULT_ACCOUNT_SLOT_ID, 'Expected default slotId')
        assert(def.isDefault === true, 'Default slot must have isDefault=true')
        assert(def.partition === `persist:dsh-recruit-${p}`, `Legacy partition mismatch for ${p}: ${def.partition}`)
        assert(def.workspaceDir === path.join(dir, 'hr-ws'), `Legacy workspaceDir mismatch for ${p}`)
        assert(def.stateRoot === undefined, `Default slot must NEVER have stateRoot for ${p}`)
      }
      assert(
        allSlots.liepin[0]!.sessionPath === path.join(dir, 'legacy-liepin.json'),
        'Legacy liepinSessionPath must be preserved verbatim'
      )

      const res = await host.cliRunner.whoami()
      assert(res.ok, 'Default slot CLI call must succeed')
      assert(capturedEnvs.length >= 1, 'Expected at least 1 CLI invocation')
      assert(
        capturedEnvs[0]![RECRUITING_STATE_ROOT_ENV] === undefined,
        'Default slot MUST NOT inject RECRUITING_STATE_ROOT'
      )

      return {
        id: 'E-MA-01',
        category: '老用户无损迁移与零路径漂移',
        passed: true,
        durationMs: Date.now() - started,
        detail: '空 channelAccounts 自动合成 4 平台 default 槽位，分区/工作区/会话路径 100% 沿用旧路径且零注入 RECRUITING_STATE_ROOT'
      }
    } finally {
      host.dispose()
    }
  })
}

/* E-MA-02: Electron multi-partition allowlist, dynamic snapshot domain & clearPartition guard */
async function runEma02(): Promise<MultiAccountEvalCaseResult> {
  const started = Date.now()
  const patchPath = fileURLToPath(
    new URL('../../../patches/dsh-desktop-recruiting-bridge.patch', import.meta.url)
  )
  const patchText = await fs.readFile(patchPath, 'utf8')
  assert(
    patchText.includes('/^persist:dsh-recruit-(zhiyu|beisen|(?:liepin|boss|zhilian|51job)(?:-[a-z0-9][a-z0-9-]{0,23})?)$/'),
    'Patch missing RECRUIT_PERSISTENT_PARTITION multi-account regex'
  )
  assert(
    patchText.includes('/^persist:dsh-recruit-(liepin|boss|zhilian|51job)-[a-z0-9][a-z0-9-]{0,23}$/'),
    'Patch missing RECRUIT_REMOVABLE_SLOT_PARTITION regex'
  )
  assert(patchText.includes('resolveRecruitSnapshotDomain'), 'Patch missing resolveRecruitSnapshotDomain')
  assert(patchText.includes('browserClearPartition'), 'Patch missing browserClearPartition IPC')
  assert(!/\bcookies\s*\.\s*set\b/.test(patchText), 'Patch must NEVER write cookies')

  // Verify shared partition validators & domain resolution match patch contract
  assert(RECRUIT_PERSISTENT_PARTITION_PATTERN.test('persist:dsh-recruit-boss'), 'default boss partition valid')
  assert(RECRUIT_PERSISTENT_PARTITION_PATTERN.test('persist:dsh-recruit-boss-slot-2'), 'secondary boss partition valid')
  assert(RECRUIT_PERSISTENT_PARTITION_PATTERN.test('persist:dsh-recruit-51job-chenfan'), 'secondary 51job partition valid')
  assert(RECRUIT_PERSISTENT_PARTITION_PATTERN.test('persist:dsh-recruit-beisen'), 'beisen partition valid')
  assert(!RECRUIT_PERSISTENT_PARTITION_PATTERN.test('persist:dsh-recruit-beisen-slot-2'), 'beisen secondary must be rejected')
  assert(!RECRUIT_PERSISTENT_PARTITION_PATTERN.test('persist:dsh-recruit-zhiyu-slot-2'), 'zhiyu secondary must be rejected')
  assert(!RECRUIT_PERSISTENT_PARTITION_PATTERN.test('persist:dsh-recruit-boss-../evil'), 'path traversal partition must be rejected')
  assert(isValidAccountSlotId('default') && isValidAccountSlotId('slot-2') && !isValidAccountSlotId('beisen'), 'slot ID validation')

  assert(resolveRecruitSnapshotDomainForPartition('persist:dsh-recruit-boss') === 'zhipin.com', 'boss default domain')
  assert(resolveRecruitSnapshotDomainForPartition('persist:dsh-recruit-boss-slot-2') === 'zhipin.com', 'boss secondary domain')
  assert(resolveRecruitSnapshotDomainForPartition('persist:dsh-recruit-liepin-hr2') === 'liepin.com', 'liepin secondary domain')
  assert(resolveRecruitSnapshotDomainForPartition('persist:dsh-recruit-zhilian-slot-3') === 'zhaopin.com', 'zhilian secondary domain')
  assert(resolveRecruitSnapshotDomainForPartition('persist:dsh-recruit-51job-slot-4') === '51job.com', '51job secondary domain')
  assert(resolveRecruitSnapshotDomainForPartition('persist:dsh-recruit-beisen') === 'italent.cn', 'beisen domain')
  assert(resolveRecruitSnapshotDomainForPartition('persist:dsh-recruit-zhiyu') === undefined, 'zhiyu snapshot forbidden')
  assert(resolveRecruitSnapshotDomainForPartition('persist:dsh-commission') === undefined, 'commission snapshot forbidden')

  // Removable slot guard
  assert(isRemovableSlotPartition('persist:dsh-recruit-boss-slot-2'), 'secondary slot removable')
  assert(!isRemovableSlotPartition('persist:dsh-recruit-boss'), 'default boss NOT removable')
  assert(!isRemovableSlotPartition('persist:dsh-recruit-beisen'), 'beisen NOT removable')
  assert(!isRemovableSlotPartition('persist:dsh-recruit-zhiyu'), 'zhiyu NOT removable')
  assert(!isRemovableSlotPartition('persist:dsh-commission'), 'commission NOT removable')

  return {
    id: 'E-MA-02',
    category: 'Electron 多分区白名单、动态域名与安全清理守卫',
    passed: true,
    durationMs: Date.now() - started,
    detail: '多分区正则/动态域名解析/browserClearPartition 守卫与只读补丁 100% 校验通过，硬拒 default/beisen/zhiyu/commission'
  }
}

/* E-MA-03: Same-platform dual-account parallel execution & isolated GUI lock */
async function runEma03(): Promise<MultiAccountEvalCaseResult> {
  const started = Date.now()
  return withTempDir(async (dir) => {
    let activeCalls = 0
    let maxConcurrent = 0
    const host = createRecruitingHostPlugin({
      hrWorkspace: path.join(dir, 'hr-ws'),
      recruitingSkillsPath: path.join(dir, 'skills'),
      ...makeIsolatedEvalPaths(dir),
      cliExecutor: async (req): Promise<CommandExecutionResult> => {
        const isSlot2 = Boolean(req.env?.[RECRUITING_STATE_ROOT_ENV])
        if (req.args.includes('whoami')) {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              ok: true,
              data: isSlot2
                ? { accountName: '陈帆', accountId: 'boss-uid-2', companyName: '国仪量子' }
                : { accountName: '陈锦', accountId: 'boss-uid-1', companyName: '国仪量子' }
            }),
            stderr: ''
          }
        }
        if (req.args.includes('doctor')) {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              ok: true,
              data: { configured: true, bound: true, raw: { account: { hold: null } } }
            }),
            stderr: ''
          }
        }
        activeCalls += 1
        maxConcurrent = Math.max(maxConcurrent, activeCalls)
        await new Promise((r) => setTimeout(r, 80))
        activeCalls -= 1
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            ok: true,
            data: { chatCredits: isSlot2 ? 88 : 66, slot: isSlot2 ? 'slot-2' : 'default' }
          }),
          stderr: ''
        }
      }
    })
    try {
      const slot2 = await host.configStore.addChannelAccountSlot('boss', { label: '陈帆' })
      const allSlots = await host.configStore.listAllAccountSlots()
      for (const s of allSlots.boss) host.cliRunner.registerAccountSlot(s)
      host.coordinator.syncConfiguredAccountSlots(allSlots)

      // Login both BOSS accounts cleanly
      await host.coordinator.syncFromBrowserSnapshot('boss', makeFakeCookieSnapshot('boss', 'tk-1'), 'default')
      await host.coordinator.syncFromBrowserSnapshot('boss', makeFakeCookieSnapshot('boss', 'tk-2'), slot2.accountId)

      // Lock slot-1 GUI -> slot-2 MUST remain completely unlocked (`human_gui`)!
      host.coordinator.acquireSessionTurnLock(makeChannelSlotKey('boss', 'default'))
      assert(host.coordinator.getStatus('boss', 'default').state === 'ai_running', 'slot-1 should be ai_running')
      assert(host.coordinator.getStatus('boss', 'default').officialViewLocked === true, 'slot-1 GUI locked')
      assert(host.coordinator.getStatus('boss', slot2.accountId).state === 'human_gui', 'slot-2 MUST stay human_gui')
      assert(host.coordinator.getStatus('boss', slot2.accountId).officialViewLocked === false, 'slot-2 GUI MUST stay unlocked')
      host.coordinator.releaseSessionTurnLock(makeChannelSlotKey('boss', 'default'))

      // Run both BOSS accounts truly in parallel across two sessions
      const [r1, r2] = (await Promise.all([
        host.toolRegistry.invokeTool(
          'recruit_channel_quota',
          { platform: 'boss', account: 'default' },
          { sessionId: 'sess-a' }
        ),
        host.toolRegistry.invokeTool(
          'recruit_channel_quota',
          { platform: 'boss', account: slot2.accountId },
          { sessionId: 'sess-b' }
        )
      ])) as [CliExecutionResult<unknown>, CliExecutionResult<unknown>]

      assert(r1.ok && r2.ok, 'Both dual-account parallel calls must succeed')
      assert(maxConcurrent >= 2, `Expected true parallel execution (maxConcurrent>=2), got ${maxConcurrent}`)

      return {
        id: 'E-MA-03',
        category: '同平台双账号真正并行与精准 GUI 锁隔离',
        passed: true,
        durationMs: Date.now() - started,
        detail: `BOSS 双账号并发 maxConcurrent=${maxConcurrent}（零 CHANNEL_CONFLICT_ACTIVE_TASK），主号 ai_running 锁态下副号 100% 保持 human_gui 可交互`
      }
    } finally {
      host.dispose()
    }
  })
}

/* E-MA-04: Single-account fault isolation (stop file & intervention_required never bleed to sibling slot) */
async function runEma04(): Promise<MultiAccountEvalCaseResult> {
  const started = Date.now()
  return withTempDir(async (dir) => {
    const host = createRecruitingHostPlugin({
      hrWorkspace: path.join(dir, 'hr-ws'),
      recruitingSkillsPath: path.join(dir, 'skills'),
      ...makeIsolatedEvalPaths(dir),
      cliExecutor: async (req): Promise<CommandExecutionResult> => {
        const isSlot2 = Boolean(req.env?.[RECRUITING_STATE_ROOT_ENV])
        if (req.args.includes('whoami')) {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              ok: true,
              data: isSlot2
                ? { accountName: '陈帆', accountId: 'boss-uid-2', companyName: '国仪量子' }
                : { accountName: '陈锦', accountId: 'boss-uid-1', companyName: '国仪量子' }
            }),
            stderr: ''
          }
        }
        if (req.args.includes('doctor')) {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              ok: true,
              data: { configured: true, bound: true, raw: { account: { hold: null } } }
            }),
            stderr: ''
          }
        }
        return {
          exitCode: 0,
          stdout: JSON.stringify({ ok: true, data: { chatCredits: 50 } }),
          stderr: ''
        }
      }
    })
    try {
      const slot2 = await host.configStore.addChannelAccountSlot('boss', { label: '陈帆' })
      const allSlots = await host.configStore.listAllAccountSlots()
      for (const s of allSlots.boss) host.cliRunner.registerAccountSlot(s)
      host.coordinator.syncConfiguredAccountSlots(allSlots)

      await host.coordinator.syncFromBrowserSnapshot('boss', makeFakeCookieSnapshot('boss', 'tk-1'), 'default')
      await host.coordinator.syncFromBrowserSnapshot('boss', makeFakeCookieSnapshot('boss', 'tk-2'), slot2.accountId)

      // Trip intervention_required ONLY on boss:default
      await host.coordinator.enterInterventionRequired(
        makeChannelSlotKey('boss', 'default'),
        'BOSS_RISK_BLOCKED',
        '陈锦账号触发风控验证',
        'risk_or_auth'
      )

      assert(host.coordinator.getStatus('boss', 'default').state === 'intervention_required', 'slot-1 must be paused')
      assert(host.coordinator.getStatus('boss', slot2.accountId).state === 'human_gui', 'slot-2 MUST remain human_gui')

      // Secondary slot still runs cleanly while slot-1 is in intervention_required
      const r2 = (await host.toolRegistry.invokeTool('recruit_channel_quota', {
        platform: 'boss',
        account: slot2.accountId
      })) as CliExecutionResult<unknown>
      assert(r2.ok, 'Sibling account must still execute normally when slot-1 is paused')

      // Verify platform-stop candidate paths are strictly isolated for slot-2
      const slot2Stops = await resolvePlatformStopCandidatePaths('boss', null, slot2.accountId, slot2.stateRoot)
      assert(slot2Stops.length === 1, 'Secondary slot must check ONLY its own stateRoot stop file')
      assert(
        slot2Stops[0]!.stopFile === path.join(slot2.stateRoot!, 'platform-stop.json'),
        `Unexpected secondary stop path: ${slot2Stops[0]!.stopFile}`
      )

      return {
        id: 'E-MA-04',
        category: '单账号故障与风控完全隔离',
        passed: true,
        durationMs: Date.now() - started,
        detail: 'boss:default 进入 intervention_required 时，boss:slot-2 保持 human_gui 且正常执行工具，platform-stop.json 路径严格隔离'
      }
    } finally {
      host.dispose()
    }
  })
}

/* E-MA-05: Safety redlines zero regression on secondary slots */
async function runEma05(): Promise<MultiAccountEvalCaseResult> {
  const started = Date.now()
  return withTempDir(async (dir) => {
    const host = createRecruitingHostPlugin({
      hrWorkspace: path.join(dir, 'hr-ws'),
      recruitingSkillsPath: path.join(dir, 'skills'),
      ...makeIsolatedEvalPaths(dir),
      cliExecutor: async () => ({
        exitCode: 0,
        stdout: JSON.stringify({
          ok: true,
          data: { accountName: '陈帆', accountId: 'boss-uid-2', companyName: '国仪量子' }
        }),
        stderr: ''
      })
    })
    try {
      const slot2 = await host.configStore.addChannelAccountSlot('boss', { label: '陈帆' })
      const allSlots = await host.configStore.listAllAccountSlots()
      for (const s of allSlots.boss) host.cliRunner.registerAccountSlot(s)
      host.coordinator.syncConfiguredAccountSlots(allSlots)
      await host.coordinator.syncFromBrowserSnapshot('boss', makeFakeCookieSnapshot('boss', 'tk-2'), slot2.accountId)

      // 1. Same-slot cross-session concurrency MUST still be hard-rejected with CHANNEL_CONFLICT_ACTIVE_TASK
      const acq1 = host.coordinator.tryAcquirePlatformTask(slot2.slotKey, 'sess-1')
      assert(acq1.acquired, 'First session should acquire slot-2 task lease')
      const acq2 = host.coordinator.tryAcquirePlatformTask(slot2.slotKey, 'sess-2')
      assert(!acq2.acquired && Boolean(acq2.reason), 'Second session on same slot MUST fail with active task conflict')
      host.coordinator.releasePlatformTask(slot2.slotKey, 'sess-1')

      // 2. Job write ban on secondary slot env/workspace -> BOT_JOB_WRITE_DISABLED
      const jobWriteBlock = evaluateSyncHardGuard('bash', {
        command: `RECRUITING_STATE_ROOT=${slot2.stateRoot} node recruit-boss.mjs job publish --title "销售" --execute`
      })
      assert(jobWriteBlock && jobWriteBlock.code === 'BOT_JOB_WRITE_DISABLED', 'Secondary slot job publish MUST be blocked')

      // 3. Bot clear-hold ban on secondary slot -> FORBIDDEN_BOT_CLEAR_HOLD
      const clearHoldBlock = evaluateSyncHardGuard('bash', {
        command: `RECRUITING_STATE_ROOT=${slot2.stateRoot} node recruit-boss.mjs workspace clear-hold --execute`
      })
      assert(clearHoldBlock && clearHoldBlock.code === 'FORBIDDEN_BOT_CLEAR_HOLD', 'Secondary slot clear-hold MUST be blocked')

      return {
        id: 'E-MA-05',
        category: '副号安全红线零回退（单号串行/禁发岗/禁自解风控）',
        passed: true,
        durationMs: Date.now() - started,
        detail: '副号同号并发拦截 CHANNEL_CONFLICT_ACTIVE_TASK、发岗硬拦截 BOT_JOB_WRITE_DISABLED、自解风控硬拦截 FORBIDDEN_BOT_CLEAR_HOLD 100% 生效'
      }
    } finally {
      host.dispose()
    }
  })
}

/* E-MA-06: AccountResolver single-bot smart routing + write disambiguation */
async function runEma06(): Promise<MultiAccountEvalCaseResult> {
  const started = Date.now()
  return withTempDir(async (dir) => {
    const host = createRecruitingHostPlugin({
      hrWorkspace: path.join(dir, 'hr-ws'),
      recruitingSkillsPath: path.join(dir, 'skills'),
      ...makeIsolatedEvalPaths(dir),
      cliExecutor: async (req) => {
        const isSlot2 = Boolean(req.env?.[RECRUITING_STATE_ROOT_ENV])
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            ok: true,
            data: isSlot2
              ? { accountName: '陈帆', accountId: 'boss-uid-2', companyName: '国仪量子' }
              : { accountName: '陈锦', accountId: 'boss-uid-1', companyName: '国仪量子' }
          }),
          stderr: ''
        }
      }
    })
    try {
      const slot2 = await host.configStore.addChannelAccountSlot('boss', { label: '陈帆-华东' })
      const allSlots = await host.configStore.listAllAccountSlots()
      for (const s of allSlots.boss) host.cliRunner.registerAccountSlot(s)
      host.coordinator.syncConfiguredAccountSlots(allSlots)
      await host.coordinator.syncFromBrowserSnapshot('boss', makeFakeCookieSnapshot('boss', 'tk-1'), 'default')
      await host.coordinator.syncFromBrowserSnapshot('boss', makeFakeCookieSnapshot('boss', 'tk-2'), slot2.accountId)

      // Seed a job owned uniquely by slot-2
      await host.jobPromptStore.reconcileLiveJobs(
        'boss',
        [{ platform: 'boss', jobId: 'job-east-99', jobTitle: '华东销售经理', accountId: slot2.accountId, accountLabel: slot2.label, accountName: '陈帆' }],
        { accountId: slot2.accountId, accountLabel: slot2.label, accountName: '陈帆' }
      )
      // Seed a candidate owned uniquely by slot-2
      await host.talentPoolStore.archiveOriginalResumeFromPayload(
        {
          uid: 'boss_cand_888',
          name: '王明',
          summary: '王明 资深销售 8年仪器行业经验 曾任华东区销售经理'
        },
        {
          platform: 'boss',
          uid: 'boss_cand_888',
          accountId: slot2.accountId,
          accountLabel: slot2.label,
          jobTitle: '华东销售经理'
        }
      )

      const bossSlots = allSlots.boss
      const bossStatuses = bossSlots.map((slot) => {
        const st = host.coordinator.getStatus('boss', slot.accountId)
        return {
          platform: 'boss' as const,
          accountId: slot.accountId,
          slotKey: slot.slotKey,
          label: slot.label,
          isDefault: slot.isDefault,
          createdAt: slot.createdAt,
          partition: slot.partition,
          state: st.state,
          accountName: st.accountName,
          remoteAccountId: st.accountId,
          companyName: st.companyName,
          isAiRunning: st.state === 'ai_running',
          hasHold: st.state === 'intervention_required',
          status: st
        }
      })
      const syncedJobs = await host.jobPromptStore.listArchivedJobs('boss')

      // 1. Explicit by real name
      const byRealName = resolveChannelAccount({
        platform: 'boss',
        account: '陈帆',
        isWriteAction: true,
        slots: bossSlots,
        statuses: bossStatuses,
        syncedJobs
      })
      assert(byRealName.ok && byRealName.resolved.accountId === slot2.accountId, 'Explicit realName resolution failed')

      // 2. Auto-route by unique job_owner
      const byJob = resolveChannelAccount({
        platform: 'boss',
        jobId: 'job-east-99',
        isWriteAction: true,
        slots: bossSlots,
        statuses: bossStatuses,
        syncedJobs
      })
      assert(
        byJob.ok &&
          byJob.resolved.accountId === slot2.accountId &&
          byJob.resolved.resolvedBy === 'job_owner',
        'job_owner auto-routing failed'
      )

      // 3. Auto-route by unique candidate_owner
      const byCandidate = resolveChannelAccount({
        platform: 'boss',
        candidateOwnerAccountIds: [slot2.accountId],
        isWriteAction: true,
        slots: bossSlots,
        statuses: bossStatuses,
        syncedJobs
      })
      assert(
        byCandidate.ok &&
          byCandidate.resolved.accountId === slot2.accountId &&
          byCandidate.resolved.resolvedBy === 'candidate_owner',
        'candidate_owner auto-routing failed'
      )

      // 4. Ambiguous write without account/job/candidate -> HARD REJECT with ACCOUNT_DISAMBIGUATION_REQUIRED (0 network)
      const ambiguousWrite = resolveChannelAccount({
        platform: 'boss',
        isWriteAction: true,
        slots: bossSlots,
        statuses: bossStatuses,
        syncedJobs
      })
      assert(
        !ambiguousWrite.ok &&
          ambiguousWrite.code === 'ACCOUNT_DISAMBIGUATION_REQUIRED' &&
          ambiguousWrite.onlineAccounts.length === 2,
        'Ambiguous write MUST return ACCOUNT_DISAMBIGUATION_REQUIRED with 2 online accounts'
      )

      // 5. End-to-end tool invocation on ambiguous write throws structured ACCOUNT_DISAMBIGUATION_REQUIRED with 0 CLI execution
      let disambigErrCode: string | null = null
      try {
        const toolRes = (await host.toolRegistry.invokeTool('recruit_channel_send', {
          platform: 'boss',
          input: { message: '你好' },
          execute: false
        })) as CliExecutionResult<unknown>
        if (!toolRes.ok) disambigErrCode = toolRes.errorCode ?? null
      } catch (err) {
        disambigErrCode = (err as { code?: string })?.code ?? null
      }
      assert(
        disambigErrCode === 'ACCOUNT_DISAMBIGUATION_REQUIRED',
        `Expected tool ACCOUNT_DISAMBIGUATION_REQUIRED, got ${disambigErrCode}`
      )

      return {
        id: 'E-MA-06',
        category: '单 Bot AccountResolver 智能路由与写操作歧义阻断',
        passed: true,
        durationMs: Date.now() - started,
        detail: '显式实名/别名、job_owner 自动归属、candidate_owner 原号回聊及无归属写操作 0 网络硬拒 ACCOUNT_DISAMBIGUATION_REQUIRED 全部通过'
      }
    } finally {
      host.dispose()
    }
  })
}

/* E-MA-07: 4-Platform RECRUITING_STATE_ROOT isolation contract */
async function runEma07(): Promise<MultiAccountEvalCaseResult> {
  const started = Date.now()
  return withTempDir(async (dir) => {
    const recordedCalls: Array<{ platform: string; stateRoot: string | undefined; workspace: string | undefined }> = []
    const host = createRecruitingHostPlugin({
      hrWorkspace: path.join(dir, 'hr-ws'),
      recruitingSkillsPath: path.join(dir, 'skills'),
      ...makeIsolatedEvalPaths(dir),
      cliExecutor: async (req) => {
        const script = req.args[0] ?? ''
        const plat = script.includes('boss')
          ? 'boss'
          : script.includes('zhilian')
            ? 'zhilian'
            : script.includes('51job')
              ? '51job'
              : 'liepin'
        const wsIdx = req.args.indexOf('--workspace')
        recordedCalls.push({
          platform: plat,
          stateRoot: req.env?.[RECRUITING_STATE_ROOT_ENV],
          workspace: wsIdx >= 0 ? req.args[wsIdx + 1] : undefined
        })
        return {
          exitCode: 0,
          stdout: JSON.stringify({ ok: true, data: { accountName: `${plat}-hr`, accountId: `${plat}-id` } }),
          stderr: ''
        }
      }
    })
    try {
      for (const p of ['liepin', 'boss', 'zhilian', '51job'] as const) {
        const secondary = await host.configStore.addChannelAccountSlot(p, { label: `${p}-副号` })
        assert(secondary.partition === buildChannelSlotPartition(p, secondary.accountId), `Partition mismatch for ${p}`)
        assert(Boolean(secondary.stateRoot), `Secondary slot for ${p} must define stateRoot`)
        host.cliRunner.registerAccountSlot(secondary)

        // Default call -> NO RECRUITING_STATE_ROOT
        if (p === 'liepin') {
          await host.cliRunner.whoami()
        } else {
          await host.cliRunner.channelWhoami(p)
        }
        const defCall = recordedCalls[recordedCalls.length - 1]!
        assert(defCall.stateRoot === undefined, `Default ${p} call must NOT inject RECRUITING_STATE_ROOT`)

        // Secondary call -> injects isolated RECRUITING_STATE_ROOT + isolated workspace
        await host.cliRunner.runWithAccountSlot(secondary, () =>
          p === 'liepin'
            ? host.cliRunner.whoami()
            : host.cliRunner.channelWhoami(p, secondary.workspaceDir)
        )
        const secCall = recordedCalls[recordedCalls.length - 1]!
        assert(secCall.stateRoot === secondary.stateRoot, `Secondary ${p} call must inject exact stateRoot`)
        assert(secCall.workspace === secondary.workspaceDir, `Secondary ${p} call must use isolated workspaceDir`)
      }

      return {
        id: 'E-MA-07',
        category: '四平台 RECRUITING_STATE_ROOT 与工作区隔离契约',
        passed: true,
        durationMs: Date.now() - started,
        detail: '4 平台主号零注入 RECRUITING_STATE_ROOT，4 平台副号均精确透传独立 stateRoot 与独立 workspaceDir'
      }
    } finally {
      host.dispose()
    }
  })
}

/* E-MA-08: @xs Sales Commission Isolation 40/40 (including recruit_channel_accounts) */
async function runEma08(): Promise<MultiAccountEvalCaseResult> {
  const started = Date.now()
  return withTempDir(async (dir) => {
    const host = createRecruitingHostPlugin({
      hrWorkspace: path.join(dir, 'wb'),
      ...makeIsolatedEvalPaths(dir)
    })
    try {
      const registered = buildRecruitingDshToolSpecs(host, createFallbackDshToolsModule().ToolArgsError)
        .map((t) => t.name)
        .sort()
      assert(registered.length === 55, `Expected 55 registered tools, got ${registered.length}`)
      assert(ALL_RECRUITING_TOOL_NAMES.length === 55, `Expected 55 ALL_RECRUITING_TOOL_NAMES, got ${ALL_RECRUITING_TOOL_NAMES.length}`)
      assert(ALL_RECRUITING_TOOL_NAMES.includes('recruit_channel_accounts'), 'Missing recruit_channel_accounts in ALL_RECRUITING_TOOL_NAMES')
      assert(JSON.stringify([...ALL_RECRUITING_TOOL_NAMES].sort()) === JSON.stringify(registered), 'ALL_RECRUITING_TOOL_NAMES out of sync with registered tools')

      const commMgr = new CommissionRuntimeManager({ homeDir: path.join(dir, 'home') })
      const ensured = await commMgr.ensureCommissionBot()
      assert(ensured.deniedToolCount === 55, `Expected 55 denied tools on @commission/@xs, got ${ensured.deniedToolCount}`)
      commMgr.dispose()

      return {
        id: 'E-MA-08',
        category: '@xs 销售提成 55/55 工具隔离同步',
        passed: true,
        durationMs: Date.now() - started,
        detail: 'ALL_RECRUITING_TOOL_NAMES 含 recruit_channel_accounts、recruit_channel_accept_attachment、recruit_channel_clear_dead_lock、6 个 @zp 大管家工具与 5 个 Offer 工具共 55/55 同步注册并全量写入 @commission/@xs tools.deny'
      }
    } finally {
      host.dispose()
    }
  })
}

export async function runMultiAccountGoldenEvalSuite(): Promise<MultiAccountEvalSuiteReport> {
  const runners: Array<{ id: MultiAccountEvalId; fn: () => Promise<MultiAccountEvalCaseResult> }> = [
    { id: 'E-MA-01', fn: runEma01 },
    { id: 'E-MA-02', fn: runEma02 },
    { id: 'E-MA-03', fn: runEma03 },
    { id: 'E-MA-04', fn: runEma04 },
    { id: 'E-MA-05', fn: runEma05 },
    { id: 'E-MA-06', fn: runEma06 },
    { id: 'E-MA-07', fn: runEma07 },
    { id: 'E-MA-08', fn: runEma08 }
  ]

  const cases: MultiAccountEvalCaseResult[] = []
  let totalDurationMs = 0

  for (const runner of runners) {
    const started = Date.now()
    try {
      const res = await runner.fn()
      cases.push(res)
      totalDurationMs += res.durationMs
    } catch (err) {
      const durationMs = Date.now() - started
      totalDurationMs += durationMs
      cases.push({
        id: runner.id,
        category: '执行异常',
        passed: false,
        durationMs,
        detail: '',
        error: err instanceof Error ? err.message : String(err)
      })
    }
  }

  const passed = cases.filter((c) => c.passed).length
  return {
    suite: '@ciqtek/dsh-plugin-recruiting Multi-Account Golden Eval (E-MA-01~08)',
    timestamp: new Date().toISOString(),
    total: cases.length,
    passed,
    failed: cases.length - passed,
    totalDurationMs,
    cases
  }
}

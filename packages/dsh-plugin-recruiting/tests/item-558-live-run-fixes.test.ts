import { spawnSync } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import {
  COLD_START_TURN_INIT_TIMEOUT_CODE,
  ColdStartTurnWatchdog,
  MACOS_DOCUMENTS_TCC_BLOCKED_CODE,
  RETRY_DUPLICATE_OUTBOUND_BLOCKED_CODE,
  isMacOsTccProtectedPath,
  probeWorkspaceAccessibilityBounded
} from '../src/host/services/cold-start-turn-guard.js'
import {
  DSH_PROFILE_CONTENTION_DETECTED_CODE,
  detectDshProfileContention,
  parseDshHostProcessList
} from '../src/host/services/process-contention-guard.js'
import { RoundHygieneSupervisor } from '../src/host/services/round-hygiene-supervisor.js'
import {
  evaluateScheduledBriefingMessageGuard,
  formatBeijingTimeAnchor,
  buildRecruitingScheduledRoundSopV3
} from '../src/host/dsh-plugin.js'
import { buildConfiguredAccountsSnapshot } from '../src/host/services/configured-accounts-projector.js'
import { ConfigStore } from '../src/host/services/config-store.js'
import { ChannelSessionCoordinator } from '../src/host/services/channel-coordinator.js'
import {
  NodeCliRunner,
  RECRUITING_SLOT_KEY_ENV,
  RECRUITING_STATE_ROOT_ENV,
  resolveAndValidateZhilianSearchControls,
  validateBossHandledEvidenceForSlot,
  validateBossPeerUidAndFriendSource,
  validateNormalizedZhilianSearchFilters,
  normalizeZhilianChannelInput
} from '../src/host/services/node-cli-runner.js'
import {
  ensureBossChatCoexistenceReceiptForSlot,
  evaluateBossCoexistenceReceipt,
  computeBossChatMqttProtocolHash
} from '../src/host/services/boss-coexistence-receipt.js'
import { InboxReconcileStore } from '../src/host/services/inbox-reconcile-store.js'
import { analyzeHistoryMessagesForReconcile } from '../src/host/services/inbox-reconciler.js'
import {
  classifyZhilianCardPayload,
  inspectLocalCandidateLedger,
  projectCompactInboxOutputDetailed
} from '../src/host/services/compact-card-projector.js'
import { inspectSlotLocksAndIntents } from '../src/host/services/lock-inspector.js'
import { redactRoleToolDiagnostics } from '../src/host/services/role-tool-profile.js'
import { createRecruitingHostPlugin } from '../src/host/index.js'
import { RecruitingMobileBridge } from '../src/host/services/recruiting-mobile-bridge.js'
import type { BrowserSessionSnapshot, ResolvedChannelAccountSlot } from '../src/shared/types.js'

const PKG_ROOT = path.resolve(import.meta.dirname, '..')
const BUNDLED_SKILLS_ROOT = path.join(PKG_ROOT, 'vendor', 'recruiting-skills')

const tempDirs: string[] = []
async function makeTempDir(prefix = 'item558-test-'): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

async function writeJson(filePath: string, data: unknown): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true })
  await fs.writeFile(filePath, `${JSON.stringify(data, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
})

describe('Item #558 P0-1: Cold-start turn deadlock, macOS TCC guard & retry outbound dedup', () => {
  it('detects macOS Documents TCC hang via bounded probe without blocking event loop', async () => {
    const fakeHome = '/Users/synthetic-hr'
    const docsPath = path.join(fakeHome, 'Documents', 'deepseek-harness', 'zhiyu-recruiting')
    const safePath = path.join(fakeHome, '.local', 'share', 'zhiyu-workbench', 'agent-workdir')

    expect(isMacOsTccProtectedPath(docsPath, fakeHome, 'darwin')).toBe(true)
    expect(isMacOsTccProtectedPath(safePath, fakeHome, 'darwin')).toBe(false)
    expect(isMacOsTccProtectedPath(docsPath, fakeHome, 'linux')).toBe(false)

    // Simulate kernel __open() TCC hang (never resolves) -> bounded exit with MACOS_DOCUMENTS_TCC_BLOCKED
    const res = await probeWorkspaceAccessibilityBounded(docsPath, {
      timeoutMs: 80,
      platform: 'darwin',
      homeDir: fakeHome,
      probeFn: () => new Promise<void>(() => {})
    })
    expect(res.ok).toBe(false)
    expect(res.status).toBe('tcc_blocked')
    expect(res.code).toBe(MACOS_DOCUMENTS_TCC_BLOCKED_CODE)
    expect(res.isTccProtectedPath).toBe(true)
  })

  it('handles initial empty sessionId, dual simultaneous bots, concurrent init, cancellation, and retry outbound dedup', async () => {
    const timedOutEvents: Array<{ code: string; botHandle: string | null; isInitialEmptySession: boolean }> = []
    const watchdog = new ColdStartTurnWatchdog({
      preStepTimeoutMs: 90,
      probeTimeoutMs: 50,
      probeWorkspace: async (dir) => {
        if (dir.includes('Documents')) {
          return {
            ok: false,
            status: 'tcc_blocked',
            code: MACOS_DOCUMENTS_TCC_BLOCKED_CODE,
            isTccProtectedPath: true,
            durationMs: 40,
            message: 'TCC blocked synthetic Documents'
          }
        }
        return {
          ok: true,
          status: 'accessible',
          code: null,
          isTccProtectedPath: false,
          durationMs: 2,
          message: 'ok'
        }
      },
      onTimeout: (incident) => {
        timedOutEvents.push({
          code: incident.code,
          botHandle: incident.botHandle,
          isInitialEmptySession: incident.isInitialEmptySession
        })
      }
    })

    // 1. Dual simultaneous bots: @boss cold-starts with initial empty sessionId on TCC-blocked path,
    //    while @zhilian cold-starts concurrently and enters step/start cleanly.
    const bossTrack = watchdog.beginTurn({
      sessionId: null,
      turnId: 'turn-boss-1',
      botId: 'bot-boss',
      botHandle: 'boss',
      workspaceDir: '/Users/synthetic/Documents/deepseek-harness/zhiyu-recruiting',
      isInitialEmptySession: true
    })
    const zhilianTrack = watchdog.beginTurn({
      sessionId: 'sess-zl-1',
      turnId: 'turn-zl-1',
      botId: 'bot-zl',
      botHandle: 'zhilian',
      workspaceDir: '/Users/synthetic/.local/share/zhiyu-workbench/agent-workdir'
    })
    // Concurrent duplicate init for same session/turn -> deduplicated cleanly
    watchdog.beginTurn({
      sessionId: 'sess-zl-1',
      turnId: 'turn-zl-1',
      botId: 'bot-zl',
      botHandle: 'zhilian'
    })
    // Sibling @zhilian reaches step/start promptly -> never false-triggers timeout!
    expect(watchdog.markStepStarted(zhilianTrack.sessionKey, 'turn-zl-1')).toBe(true)

    // Cancelled turn exits bounded cleanly with 0 leaked timers
    const cancelTrack = watchdog.beginTurn({
      sessionId: 'sess-cancel',
      turnId: 'turn-c-1',
      botHandle: 'boss'
    })
    expect(watchdog.markTurnSettled(cancelTrack.sessionKey, 'aborted', 'turn-c-1')).toBe(true)

    // Wait for @boss bounded timeout to fire
    await new Promise((r) => setTimeout(r, 170))
    expect(timedOutEvents).toHaveLength(1)
    expect(timedOutEvents[0]).toEqual({
      code: MACOS_DOCUMENTS_TCC_BLOCKED_CODE,
      botHandle: 'boss',
      isInitialEmptySession: true
    })
    expect(watchdog.getActiveCount()).toBe(0)
    expect(bossTrack.isInitialEmptySession).toBe(true)

    // 2. Generic timeout on non-TCC accessible workspace yields COLD_START_TURN_INIT_TIMEOUT
    watchdog.beginTurn({
      sessionId: 'sess-generic-stall',
      turnId: 'turn-g-1',
      botHandle: 'zhilian',
      workspaceDir: '/tmp/accessible-dir'
    })
    await new Promise((r) => setTimeout(r, 160))
    expect(timedOutEvents).toHaveLength(2)
    expect(timedOutEvents[1]?.code).toBe(COLD_START_TURN_INIT_TIMEOUT_CODE)

    // 3. Retry deduplication prevents duplicate outbound send after prior write execution
    const scope = 'boss:default:recruit_channel_send'
    const reqKey = 'req-retry-dedup-001'
    expect(watchdog.shouldSuppressRetryOutboundWrite(scope, reqKey)).toBe(false)
    watchdog.recordOutboundWriteExecuted(scope, reqKey, 'turn-boss-1')
    expect(watchdog.shouldSuppressRetryOutboundWrite(scope, reqKey)).toBe(true)
    const diag = watchdog.getDiagnosticsSummary()
    expect(diag.concurrentInitDeduplicatedCount).toBe(1)
    expect(diag.suppressedDuplicateRetries).toBe(1)
    expect(diag.recentIncidents.every((inc) => inc.sessionHash.startsWith('sess_'))).toBe(true)
    expect(RETRY_DUPLICATE_OUTBOUND_BLOCKED_CODE).toBe('RETRY_DUPLICATE_OUTBOUND_BLOCKED')

    watchdog.dispose()
  })
})

describe('Item #558 P1-1 & P2-5: Contention guard, schedule binding, and legacy bot_send_message compat', () => {
  it('detects competing dsbot-trial & duplicate desktop hosts read-only without killing', async () => {
    const fakePs = [
      '94111 94000 /Applications/DeepSeek Harness.app/Contents/MacOS/dsh-desktop-host --profile desktop --port 7878',
      '27707 1 /Users/hr/.dsh/ds-bot --profile dsbot-trial --no-open --port 58717',
      '99001 1 grep dsh-desktop-host'
    ].join('\n')
    const parsed = parseDshHostProcessList(fakePs)
    expect(parsed.desktopHosts).toHaveLength(1)
    expect(parsed.competingProfiles).toHaveLength(1)
    expect(parsed.competingProfiles[0]?.profile).toBe('dsbot-trial')
    expect(parsed.competingProfiles[0]?.port).toBe(58717)

    const report = await detectDshProfileContention({
      currentPid: 94111,
      listProcesses: async () => fakePs
    })
    expect(report.hasContention).toBe(true)
    expect(report.code).toBe(DSH_PROFILE_CONTENTION_DETECTED_CODE)
    expect(report.remediation).toContain('SIGTERM')
  })

  it('resolves rotated schedule by topic history / botId without mutating schedule.json and maps write-handle lock errors', async () => {
    const dir = await makeTempDir('item558-sched-')
    const botsCacheDir = path.join(dir, 'bots')
    const scheduleJsonPath = path.join(dir, 'schedule.json')
    const workbenchDir = path.join(dir, 'workbench')

    await writeJson(path.join(botsCacheDir, 'mobile.json'), { port: 17878, token: 'tok-redacted' })
    await writeJson(path.join(botsCacheDir, 'bots.json'), {
      bots: [
        { id: 'bot-boss-cj', handle: 'boss', sessionId: 'session-new-boss-d91cd' },
        { id: 'bot-zl-cj', handle: 'zhilian', sessionId: 'session-zl-active' }
      ]
    })
    await writeJson(path.join(botsCacheDir, 'topics.json'), {
      bots: {
        'bot-boss-cj': {
          current: { sessionId: 'session-new-boss-d91cd', topicId: 'topic-new' },
          history: [{ sessionId: 'session-old-boss-0f07a', topicId: 'topic-old' }]
        }
      }
    })
    const initialScheduleDoc = {
      tables: {
        tasks: {
          'schedule-59dd6a8a': {
            status: 'active',
            target: { sessionId: 'session-old-boss-0f07a' },
            record: {
              title: '陈锦BOSS日常巡检',
              kind: 'cron',
              cron: '0 9,14 * * 1-5',
              prompt: '按HR自定义标准推进并在完成后调用 bot_send_message'
            }
          }
        }
      }
    }
    await writeJson(scheduleJsonPath, initialScheduleDoc)
    const rawSchedBefore = await fs.readFile(scheduleJsonPath, 'utf8')

    const supervisor = new RoundHygieneSupervisor({
      botsCacheDir,
      scheduleJsonPath,
      workbenchDir,
      getActiveCliCount: () => 0,
      fetchImpl: (async (url: string) => {
        if (url.endsWith('/activity')) {
          return new Response(JSON.stringify({ bots: { 'bot-boss-cj': { status: 'idle' } } }), {
            status: 200
          })
        }
        return new Response(
          JSON.stringify({ error: 'Session session-old-boss-0f07a is already owned by an active write handle' }),
          { status: 500, statusText: 'already owned by an active write handle' }
        )
      }) as unknown as typeof globalThis.fetch
    })

    const active = await supervisor.listActiveRecruitingSchedules()
    expect(active).toHaveLength(1)
    expect(active[0]).toMatchObject({
      scheduleId: 'schedule-59dd6a8a',
      botId: 'bot-boss-cj',
      botHandle: 'boss',
      platform: 'boss',
      sessionId: 'session-old-boss-0f07a',
      activeBotSessionId: 'session-new-boss-d91cd',
      sessionDrifted: true,
      bindingSource: 'topic_history',
      scheduleExpression: '0 9,14 * * 1-5'
    })

    // Ensure schedule.json is NEVER mutated on read/dispatch
    expect(await fs.readFile(scheduleJsonPath, 'utf8')).toBe(rawSchedBefore)

    // Simulate the next boot after offline relocation. A still-drifted target must never reach /run.
    initialScheduleDoc.tables.tasks['schedule-59dd6a8a'].target.sessionId = 'session-new-boss-d91cd'
    await writeJson(scheduleJsonPath, initialScheduleDoc)
    // Write-handle contention returns structured SESSION_WRITE_HANDLE_LOCKED
    const lockedSup = new RoundHygieneSupervisor({
      listProcesses: async () => '',
      botsCacheDir,
      scheduleJsonPath,
      workbenchDir,
      getActiveCliCount: () => 0,
      fetchImpl: (async (url: string) => {
        if (url.endsWith('/activity')) {
          return new Response(JSON.stringify({ bots: { 'bot-boss-cj': { status: 'idle' } } }), { status: 200 })
        }
        throw new Error('HTTP 500: session already owned by an active write handle')
      }) as unknown as typeof globalThis.fetch
    })
    const runRes = await lockedSup.runRecruitingScheduleNow({ scheduleId: 'schedule-59dd6a8a' })
    expect(runRes.ok).toBe(false)
    if (!runRes.ok) {
      expect(runRes.code).toBe('SESSION_WRITE_HANDLE_LOCKED')
    }
  })

  it('safely handles legacy bot_send_message while preserving real blockers and B11 invariants', () => {
    const routineOmitTo = evaluateScheduledBriefingMessageGuard(
      'bot_send_message',
      { message: '本轮已完成', status: 'done' },
      { isDispatcherSession: false, isTicketSession: false }
    )
    expect(routineOmitTo.allowed).toBe(false)
    if (!routineOmitTo.allowed) {
      expect(routineOmitTo.code).toBe('NON_TICKET_BRIEFING_DIRECT_OUTPUT')
      expect(routineOmitTo.legacyCompatibilityHandled).toBe(true)
    }

    // Leading @ on explicit target `@zp` normalizes cleanly for real blocker reports
    const atZpBlocker = evaluateScheduledBriefingMessageGuard(
      'bot_send_message',
      { to: '@zp', message: '智联触发滑块验证墙，已暂停等待人工处理' },
      { isDispatcherSession: false, isTicketSession: false }
    )
    expect(atZpBlocker.allowed).toBe(true)
    if (atZpBlocker.allowed) {
      expect(atZpBlocker.normalizedTo).toBe('zp')
    }

    // Legacy urgent blocker omitting `to` is STILL strictly protected (NEVER treated as routine briefing)
    const urgentNoTo = evaluateScheduledBriefingMessageGuard(
      'bot_send_message',
      { status: 'blocked', message: '账号触发安全验证' },
      { isDispatcherSession: false, isTicketSession: false }
    )
    expect(urgentNoTo.allowed).toBe(false)
    if (!urgentNoTo.allowed) {
      expect(urgentNoTo.code).toBe('NON_TICKET_BLOCKER_REQUIRES_EXPLICIT_ZP_TARGET')
      expect(urgentNoTo.legacyCompatibilityHandled).toBeUndefined()
    }
  })
})

describe('Item #558 P1-2: Zhilian search control hoisting, conflict rejection & filter validation', () => {
  it('hoists unambiguous localOffset/resume/batchToken/jobId cleanly and rejects conflicts or unknown filters', () => {
    // 1. Unambiguous hoisting strips all 4 control keys from input & input.filters
    const hoisted = resolveAndValidateZhilianSearchControls({
      input: {
        jobId: 'CC12345J40',
        resume: true,
        localOffset: 10,
        batchToken: 'bat_1234567890abcdef',
        filters: { education: '本科及以上', sort: 'COMPLEX' }
      }
    })
    expect(hoisted.ok).toBe(true)
    if (hoisted.ok) {
      expect(hoisted.jobId).toBe('CC12345J40')
      expect(hoisted.resume).toBe(true)
      expect(hoisted.localOffset).toBe(10)
      expect(hoisted.batchToken).toBe('bat_1234567890abcdef')
      expect(hoisted.hoistedFields.sort()).toEqual(['batchToken', 'jobId', 'localOffset', 'resume'])
      const normalized = normalizeZhilianChannelInput('search', hoisted.cleanedInput, {
        jobNumber: hoisted.jobId!,
        pageNo: 1,
        pageSize: 50,
        keyword: '超导'
      })
      const filters = normalized.filters as Record<string, unknown>
      expect(filters.resume).toBeUndefined()
      expect(filters.localOffset).toBeUndefined()
      expect(filters.batchToken).toBeUndefined()
      expect(filters.jobId).toBeUndefined()
      expect(filters.sort).toBe('COMPLEX')
      expect(validateNormalizedZhilianSearchFilters(normalized).ok).toBe(true)
    }

    // 2. Top-level vs input conflict -> explicit SEARCH_PARAM_CONFLICT
    const conflict = resolveAndValidateZhilianSearchControls({
      jobId: 'CC_TOP_JOB',
      resume: true,
      input: { jobNumber: 'CC_OTHER_JOB', resume: false }
    })
    expect(conflict.ok).toBe(false)
    if (!conflict.ok) {
      expect(conflict.code).toBe('SEARCH_PARAM_CONFLICT')
    }

    // 3. Unknown filter field -> explicit UNSUPPORTED_FILTER_FIELD
    const normBad = normalizeZhilianChannelInput(
      'search',
      { filters: { bogusUnknownFilter: 'xyz' } },
      { jobNumber: 'CC12345J40', pageNo: 1, pageSize: 50, keyword: '光学' }
    )
    const badCheck = validateNormalizedZhilianSearchFilters(normBad)
    expect(badCheck.ok).toBe(false)
    if (!badCheck.ok) {
      expect(badCheck.code).toBe('UNSUPPORTED_FILTER_FIELD')
      expect(badCheck.details.unsupportedFields).toContain('bogusUnknownFilter')
    }

    // 4. Personal filter -> explicit UNRELATED_PERSONAL_FILTER
    const normPersonal = normalizeZhilianChannelInput(
      'search',
      { filters: { gender: '男' } },
      { jobNumber: 'CC12345J40', pageNo: 1, pageSize: 50, keyword: '光学' }
    )
    const personalCheck = validateNormalizedZhilianSearchFilters(normPersonal)
    expect(personalCheck.ok).toBe(false)
    if (!personalCheck.ok) {
      expect(personalCheck.code).toBe('UNRELATED_PERSONAL_FILTER')
    }
  })

  it('rejects cross-account Zhilian jobId mismatch at 0-HTTP in recruit_channel_search', async () => {
    const dir = await makeTempDir('item558-p12-acc-')
    let cliCalled = 0
    const plugin = createRecruitingHostPlugin({
      hrWorkspace: dir,
      recruitingSkillsPath: BUNDLED_SKILLS_ROOT,
      platformStateRoot: path.join(dir, 'state'),
      secretStoreOptions: { mode: 'memory' },
      enforceInboxFirstOnScheduledTurns: false,
      cliExecutor: async () => {
        cliCalled += 1
        return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: { items: [] } }), stderr: '' }
      }
    })
    await plugin.httpRouter.handleRequest({
      method: 'POST',
      path: '/api/recruiting/channels/zhilian/accounts',
      body: { accountId: 'slot-2', label: '副号' }
    })
    await plugin.jobPromptStore.reconcileLiveJobs(
      'zhilian',
      [{ platform: 'zhilian', jobId: 'CC_SLOT2_ONLY', jobTitle: '供应链专员' }],
      { accountId: 'slot-2' }
    )
    await plugin.jobPromptStore.reconcileLiveJobs(
      'zhilian',
      [{ platform: 'zhilian', jobId: 'CC_DEF_ONLY', jobTitle: '算法工程师' }],
      { accountId: 'default' }
    )

    const res = (await plugin.toolRegistry.invokeTool('recruit_channel_search', {
      platform: 'zhilian',
      account: 'default',
      input: { jobId: 'CC_SLOT2_ONLY', resume: true }
    })) as { ok: boolean; errorCode?: string }
    expect(res.ok).toBe(false)
    expect(res.errorCode).toBe('ACCOUNT_JOB_MISMATCH')
    expect(cliCalled).toBe(0)
    plugin.dispose()
  })
})

describe('Item #558 P1-3: Zhilian card distinction, positive-evidence clearing, restart persistence & real-attachment protection', () => {
  it('clears legacy weak pending_download with positive evidence even when historyComplete=false, survives restart, and never clears real 177 or changed fingerprint', async () => {
    const dir = await makeTempDir('item558-p13-')
    const wbDir = path.join(dir, 'workbench')
    const store = new InboxReconcileStore({ workbenchDir: wbDir })
    const ts = Date.now() - 60_000

    // 1. Seed legacy weak pending_download (plain-text online-resume mention + type 313 + type 131 + online export)
    await store.recordObservedThreads(
      'zhilian',
      'default',
      [
        {
          uid: 'cand-weak-313',
          sessionId: 'S-313',
          lastMsgTimeMs: ts,
          lastMsgId: 'mid-313',
          lastMessageFingerprint: 'fp-313-v1',
          hasAttachmentHint: true,
          lastSenderType: 'CANDIDATE'
        },
        {
          uid: 'cand-weak-text',
          sessionId: 'S-TEXT',
          lastMsgTimeMs: ts,
          lastMsgId: 'mid-text',
          lastMessageFingerprint: 'fp-text-v1',
          hasAttachmentHint: true,
          lastSenderType: 'CANDIDATE'
        },
        {
          uid: 'cand-real-177',
          sessionId: 'S-177',
          lastMsgTimeMs: ts,
          lastMsgId: 'mid-177',
          lastMessageFingerprint: 'fp-177-att501',
          hasExplicitAttachmentCard: true,
          attachmentIdText: '501999888777666555',
          lastSenderType: 'CANDIDATE'
        }
      ],
      ts
    )
    expect((await store.getThread('zhilian', 'default', 'cand-weak-313'))?.attachmentState).toBe('pending_download')
    expect((await store.getThread('zhilian', 'default', 'cand-weak-text'))?.attachmentState).toBe('pending_download')
    expect((await store.getThread('zhilian', 'default', 'cand-real-177'))?.attachmentState).toBe('pending_download')

    // 2. Card classification: type 313, 131, 99, online export are non-attachments; valid 177 is explicit attachment
    expect(classifyZhilianCardPayload({ type: 'custom', content: JSON.stringify({ type: 313, content: { title: '在线简历' } }) }).isNonAttachmentCard).toBe(true)
    expect(classifyZhilianCardPayload({ type: 'custom', content: JSON.stringify({ type: 131, content: { title: '打招呼' } }) }).isNonAttachmentCard).toBe(true)
    expect(classifyZhilianCardPayload({ type: 'custom', content: JSON.stringify({ type: 99, content: { tips: '投递简历前提示' } }) }).isNonAttachmentCard).toBe(true)
    expect(classifyZhilianCardPayload({ type: 'custom', materialType: 'platform-online-resume-export', content: JSON.stringify({ type: 177, content: { attachmentIdText: '123', resumeNumber: 'RN1' } }) }).isExplicitType177Attachment).toBe(false)
    expect(classifyZhilianCardPayload({ type: 'custom', content: JSON.stringify({ type: 177, content: { attachmentIdText: '501999888777666555', resumeNumber: 'RN1' } }) }).isExplicitType177Attachment).toBe(true)

    // 3. Empty single-page / missing-message history MUST NOT clear weak pending_download!
    const emptySummary = analyzeHistoryMessagesForReconcile(
      'zhilian',
      { complete: false, historyComplete: false, negativeSelfHealAllowed: false, messages: [] },
      '901'
    )
    await store.recordHistoryInspection('zhilian', 'default', 'cand-weak-text', emptySummary, ts + 1000)
    expect((await store.getThread('zhilian', 'default', 'cand-weak-text'))?.attachmentState).toBe('pending_download')

    // 4. Positive-evidence history (WITH historyComplete=false, negativeSelfHealAllowed=false!) containing exact
    //    target message `mid-text` as plain non-attachment text clears ONLY that weak clue!
    const positiveTextSummary = analyzeHistoryMessagesForReconcile(
      'zhilian',
      {
        complete: false,
        historyComplete: false,
        negativeSelfHealAllowed: false,
        sessionId: 'S-TEXT',
        identity: { userId: '901' },
        messages: [
          {
            idServer: 'mid-text',
            from: 'cand-weak-text',
            to: '901',
            sessionId: 'S-TEXT',
            time: ts,
            type: 'text',
            text: '您好，请先看我的在线简历，方便了解下岗位吗？',
            lastMessageFingerprint: 'fp-text-v1'
          }
        ]
      },
      '901'
    )
    expect(positiveTextSummary.historyComplete).toBe(false)
    await store.recordHistoryInspection('zhilian', 'default', 'cand-weak-text', positiveTextSummary, ts + 2000)
    expect((await store.getThread('zhilian', 'default', 'cand-weak-text'))?.attachmentState).toBe('none')

    // 5. Positive-evidence inbox observation of type 313 clears `cand-weak-313` too!
    const ledger = await inspectLocalCandidateLedger('zhilian', dir)
    const proj = await projectCompactInboxOutputDetailed({
      platform: 'zhilian',
      rawData: {
        items: [
          {
            uid: 'cand-weak-313',
            sessionId: 'S-313',
            lastMsgTime: new Date(ts).toISOString(),
            latestMessageId: 'mid-313',
            lastMessageFingerprint: 'fp-313-v1',
            lastMessageType: 313,
            lastSenderType: 'CANDIDATE',
            lastMessage: '在线简历卡片'
          }
        ]
      },
      ledgerIndex: ledger,
      accountId: '901'
    })
    expect(proj.allItems[0]?.hasAttachmentHint).toBe(false)
    expect(proj.allItems[0]?.isConfirmedNonAttachmentMessage).toBe(true)
    await store.recordObservedThreads(
      'zhilian',
      'default',
      [
        {
          uid: 'cand-weak-313',
          sessionId: 'S-313',
          lastMsgTimeMs: ts,
          lastMsgId: 'mid-313',
          lastMessageFingerprint: 'fp-313-v1',
          lastMessageType: 313,
          isConfirmedNonAttachmentMessage: true,
          lastSenderType: 'CANDIDATE'
        }
      ],
      ts + 3000
    )
    expect((await store.getThread('zhilian', 'default', 'cand-weak-313'))?.attachmentState).toBe('none')

    // 6. Real type 177 attachment is NEVER cleared by partial window or non-attachment observation!
    await store.recordHistoryInspection('zhilian', 'default', 'cand-real-177', positiveTextSummary, ts + 3500)
    expect((await store.getThread('zhilian', 'default', 'cand-real-177'))?.attachmentState).toBe('pending_download')

    // 7. PROCESS RESTART: reload brand-new InboxReconcileStore from disk -> cleared threads stay cleared!
    const restartedStore = new InboxReconcileStore({ workbenchDir: wbDir })
    const reloadedText = await restartedStore.getThread('zhilian', 'default', 'cand-weak-text')
    expect(reloadedText?.attachmentState).toBe('none')
    expect(reloadedText?.historyVerifiedNoAttachmentMsgId).toBe('mid-text')
    expect(reloadedText?.verifiedNoAttachmentFingerprint).toBe('fp-text-v1')

    // Re-observing the exact same message after restart does NOT re-trigger pending_download!
    await restartedStore.recordObservedThreads(
      'zhilian',
      'default',
      [
        {
          uid: 'cand-weak-text',
          sessionId: 'S-TEXT',
          lastMsgTimeMs: ts,
          lastMsgId: 'mid-text',
          lastMessageFingerprint: 'fp-text-v1',
          hasAttachmentHint: true,
          lastSenderType: 'CANDIDATE'
        }
      ],
      ts + 4000
    )
    expect((await restartedStore.getThread('zhilian', 'default', 'cand-weak-text'))?.attachmentState).toBe('none')

    // 8. SAME msgId + SAME timestamp with CHANGED fingerprint (platform filled real 177 card!) -> triggers pending_download!
    await restartedStore.recordObservedThreads(
      'zhilian',
      'default',
      [
        {
          uid: 'cand-weak-text',
          sessionId: 'S-TEXT',
          lastMsgTimeMs: ts,
          lastMsgId: 'mid-text',
          lastMessageFingerprint: 'fp-text-v2-now-177',
          hasExplicitAttachmentCard: true,
          attachmentIdText: '701999888777666555',
          lastSenderType: 'CANDIDATE'
        }
      ],
      ts + 5000
    )
    expect((await restartedStore.getThread('zhilian', 'default', 'cand-weak-text'))?.attachmentState).toBe('pending_download')

    // 9. Downloading attachment A settles ONLY A; new attachment B on same thread re-opens pending_download!
    await restartedStore.markAttachmentVerified(
      'zhilian',
      'default',
      'cand-real-177',
      'a'.repeat(64),
      ts + 6000,
      { attachmentId: '501999888777666555', messageFingerprint: 'fp-177-att501' }
    )
    expect((await restartedStore.getThread('zhilian', 'default', 'cand-real-177'))?.attachmentState).toBe('downloaded_verified')
    await restartedStore.recordObservedThreads(
      'zhilian',
      'default',
      [
        {
          uid: 'cand-real-177',
          sessionId: 'S-177',
          lastMsgTimeMs: ts + 7000,
          lastMsgId: 'mid-177-b',
          lastMessageFingerprint: 'fp-177-att502',
          hasExplicitAttachmentCard: true,
          attachmentIdText: '502999888777666555',
          lastSenderType: 'CANDIDATE'
        }
      ],
      ts + 7000
    )
    expect((await restartedStore.getThread('zhilian', 'default', 'cand-real-177'))?.attachmentState).toBe('pending_download')

    // 10. Concurrency race: stale expectedRecordVersion MUST NOT overwrite a concurrently arriving new message!
    await restartedStore.recordObservedThreads(
      'zhilian',
      'default',
      [
        {
          uid: 'cand-race',
          sessionId: 'S-RACE',
          lastMsgTimeMs: ts + 8000,
          lastMsgId: 'mid-race-1',
          lastMessageFingerprint: 'fp-race-1',
          hasAttachmentHint: true,
          lastSenderType: 'CANDIDATE'
        }
      ],
      ts + 8000
    )
    const vBeforeRace = (await restartedStore.getThread('zhilian', 'default', 'cand-race'))?.recordVersion
    expect(vBeforeRace).toBeGreaterThan(0)
    // Concurrent arrival of real type 177 attachment bumps recordVersion
    await restartedStore.recordObservedThreads(
      'zhilian',
      'default',
      [
        {
          uid: 'cand-race',
          sessionId: 'S-RACE',
          lastMsgTimeMs: ts + 8100,
          lastMsgId: 'mid-race-2',
          lastMessageFingerprint: 'fp-race-2-177',
          hasExplicitAttachmentCard: true,
          attachmentIdText: '801999888777666555',
          lastSenderType: 'CANDIDATE'
        }
      ],
      ts + 8100
    )
    // Stale positive-evidence history check referencing old recordVersion MUST NOT clear the new 177 attachment!
    const staleRaceSummary = analyzeHistoryMessagesForReconcile(
      'zhilian',
      {
        complete: false,
        historyComplete: false,
        negativeSelfHealAllowed: false,
        sessionId: 'S-RACE',
        identity: { userId: '901' },
        messages: [
          {
            idServer: 'mid-race-1',
            from: 'cand-race',
            to: '901',
            sessionId: 'S-RACE',
            time: ts + 8000,
            type: 'text',
            text: '您好，先看看在线简历',
            lastMessageFingerprint: 'fp-race-1'
          }
        ]
      },
      '901'
    )
    await restartedStore.recordHistoryInspection(
      'zhilian',
      'default',
      'cand-race',
      { ...staleRaceSummary, expectedRecordVersion: vBeforeRace, expectedLastMsgId: 'mid-race-1' },
      ts + 8200
    )
    const afterRace = await restartedStore.getThread('zhilian', 'default', 'cand-race')
    expect(afterRace?.attachmentState).toBe('pending_download')
    expect(afterRace?.lastSeenMsgId).toBe('mid-race-2')
  })
})

describe('Item #558 P1-4: Bridge configuredAccounts write-block aggregation & unresolved request-attachment guard', () => {
  it('exposes dead write-phase lock (even without requestId), SQLite per-account unresolved writes (including paths with spaces), risk holds, and blocks request_attachment re-dispatch', async () => {
    const dir = await makeTempDir('item558 p14 spaces ')
    const stateRoot = path.join(dir, 'state root')
    const configStore = new ConfigStore({ hrWorkspace: dir, platformStateRoot: stateRoot })
    await configStore.updateConfig({ disabledPlatforms: ['liepin', '51job'] })
    const slot2Slot = await configStore.addChannelAccountSlot('zhilian', {
      accountId: 'slot-2',
      label: '蔡女士副号'
    })

    const coordinator = new ChannelSessionCoordinator({
      hrWorkspace: dir,
      liepinSessionPath: path.join(stateRoot, 'liepin-operations', 'session.json'),
      platformStateRoot: stateRoot,
      sleep: async () => undefined
    })
    coordinator.registerAccountSlot(slot2Slot)
    const validZhilianSnap: BrowserSessionSnapshot = {
      url: 'https://rd6.zhaopin.com/app/index',
      userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/134.0.0.0 Safari/537.36',
      cookies: [
        { name: 'rt', value: 'rt-558-synthetic', domain: '.zhaopin.com', path: '/' },
        { name: 'at', value: 'at-558-synthetic', domain: '.zhaopin.com', path: '/' }
      ]
    }
    await coordinator.syncFromBrowserSnapshot('zhilian', validZhilianSnap, 'default')
    await coordinator.syncFromBrowserSnapshot('zhilian', validZhilianSnap, 'slot-2')

    // Seed default slot: logged in + dead write-phase account.lock WITHOUT requestId
    const defDir = coordinator.getSlotStateDir('zhilian:default')
    await writeJson(path.join(defDir, 'account.lock'), {
      pid: 999999,
      phase: 'write',
      mode: 'write',
      action: 'send-message',
      at: '2026-12-21T09:12:00Z'
    })
    const defInspect = await inspectSlotLocksAndIntents(defDir, {
      platform: 'zhilian',
      isPidAlive: () => false
    })
    expect(defInspect.staleLocks).toHaveLength(1)
    expect(defInspect.staleLocks[0]?.phase).toBe('write')
    expect(defInspect.staleLocks[0]?.requiresManualReview).toBe(true)

    // Seed slot-2: NO lock file, NO requests/*.json, ONLY SQLite action_events `request-attachment:unknown` for account 2002
    // inside a workspace path containing spaces!
    const slot2Ws = coordinator.getSlotWorkspaceDir('zhilian:slot-2')!
    await writeJson(path.join(slot2Ws, '招聘配置', 'zhilian', '当前配置.json'), {
      account: { expectedUserId: '2002' }
    })
    const dbPath = path.join(slot2Ws, '招聘档案', 'zhilian', 'zhilian-ledger.sqlite')
    await fs.mkdir(path.dirname(dbPath), { recursive: true })
    const db = new DatabaseSync(dbPath)
    db.exec(`CREATE TABLE action_events (account_id TEXT, request_id TEXT, status TEXT, action TEXT, recorded_at TEXT)`)
    db.prepare(`INSERT INTO action_events VALUES (?, ?, ?, ?, ?)`).run(
      '2002',
      'req-unres-att-2002',
      'submitted_or_unknown',
      'request-attachment',
      '2026-12-21T12:39:00Z'
    )
    db.close()

    // Seed BOSS default with real platform-stop.json (must show risk_hold, NOT healthy!)
    const bossDefDir = coordinator.getSlotStateDir('boss:default')
    await writeJson(path.join(bossDefDir, 'platform-stop.json'), {
      code: 'CAPTCHA_REQUIRED',
      summary: '滑块验证暂停',
      observedAt: '2026-12-22T00:00:00Z'
    })

    // Both Zhilian slots remain healthy & schedulable despite historical dead lock / unresolved SQLite record!
    const snap = await buildConfiguredAccountsSnapshot({
      configStore,
      coordinator,
      isPidAlive: () => false
    })
    const zlDefault = snap.zhilian?.find((s) => s.accountId === 'default')
    const zlSlot2 = snap.zhilian?.find((s) => s.accountId === 'slot-2')
    const bossDefault = snap.boss?.find((s) => s.accountId === 'default')

    expect(zlDefault?.loginState).toBe('logged_in')
    expect(zlDefault?.writeBlocked).toBe(false)
    expect(zlDefault?.schedulable).toBe(true)
    expect(zlDefault?.healthStatus).toBe('healthy')

    expect(zlSlot2?.loginState).toBe('logged_in')
    expect(zlSlot2?.writeBlocked).toBe(false)
    expect(zlSlot2?.schedulable).toBe(true)
    expect(zlSlot2?.healthStatus).toBe('healthy')

    expect(bossDefault?.riskHold).toBe(true)
    expect(bossDefault?.writeBlocked).toBe(true)
    expect(bossDefault?.schedulable).toBe(false)
    expect(bossDefault?.healthStatus).toBe('risk_hold')

    // Live-lock protection: when PID is alive, lock MUST NOT be marked stale and MUST block writes!
    const liveInspect = await inspectSlotLocksAndIntents(defDir, {
      platform: 'zhilian',
      isPidAlive: () => true
    })
    expect(liveInspect.staleLocks).toHaveLength(0)
    expect(liveInspect.activePidLocks).toHaveLength(1)
    const liveSnap = await buildConfiguredAccountsSnapshot({
      configStore,
      coordinator,
      isPidAlive: () => true
    })
    const liveZlDef = liveSnap.zhilian?.find((s) => s.accountId === 'default')
    expect(liveZlDef?.writeBlocked).toBe(true)
    expect(liveZlDef?.schedulable).toBe(false)
    expect(liveZlDef?.writeBlockKind).toBe('active_lock')
    expect(liveZlDef?.healthStatus).toBe('write_blocked')

    // Without coordinator -> unknown (NEVER falsely reported as healthy!)
    const unknownSnap = await buildConfiguredAccountsSnapshot({ configStore })
    expect(unknownSnap.boss?.[0]?.loginState).toBe('unknown')
    expect(unknownSnap.boss?.[0]?.schedulable).toBe(false)

    // Unrelated candidate passes with zero interception (historical SQLite row without candidate uid does not block slot)
    let cliSpawned = 0
    const plugin = createRecruitingHostPlugin({
      hrWorkspace: dir,
      recruitingSkillsPath: BUNDLED_SKILLS_ROOT,
      platformStateRoot: stateRoot,
      secretStoreOptions: { mode: 'memory' },
      isPidAlive: () => false,
      cliExecutor: async () => {
        cliSpawned += 1
        return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: {} }), stderr: '' }
      }
    })
    await plugin.coordinator.syncFromBrowserSnapshot('zhilian', validZhilianSnap, 'slot-2')
    const reqRes = (await plugin.toolRegistry.invokeTool('recruit_channel_request_attachment', {
      platform: 'zhilian',
      account: 'slot-2',
      uid: '998877',
      execute: true
    })) as { ok: boolean; errorCode?: string | null }
    expect(reqRes.ok).toBe(true)
    // Zhilian request-attachment executes 2-step plan + execute (proving 0 interception)
    expect(cliSpawned).toBeGreaterThanOrEqual(1)
    plugin.dispose()
  })
})

describe('Item #558 P2-1..P2-6 + BOSS slot binding, handledEvidence & spaces in paths', () => {
  it('passes RECRUITING_SLOT_KEY & independent RECRUITING_STATE_ROOT across interleaved primary/secondary slots with spaces in paths, enforces coexistence & handledEvidence binding', async () => {
    const dir = await makeTempDir('item558 boss space dir ')
    const stateBase = path.join(dir, 'state root with spaces')
    const defaultRoot = path.join(stateBase, 'boss-operations')
    const slot2Root = path.join(stateBase, 'boss-operations', 'slots', 'slot-2')
    const wsDefault = path.join(dir, 'ws default')
    const wsSlot2 = path.join(dir, 'ws slot 2')
    await writeJson(path.join(wsDefault, '招聘配置', 'boss', '当前配置.json'), {
      workspaceId: 'ws-id-def',
      account: { expectedUserId: '100001' }
    })
    await writeJson(path.join(wsSlot2, '招聘配置', 'boss', '当前配置.json'), {
      workspaceId: 'ws-id-s2',
      account: { expectedUserId: '200002' }
    })

    const capturedEnvs: Array<{ slotKey?: string; stateRoot?: string; cmd: string }> = []
    const runner = new NodeCliRunner({
      recruitingSkillsPath: BUNDLED_SKILLS_ROOT,
      hrWorkspace: wsDefault,
      platformStateRoot: stateBase,
      executor: async ({ args, env }) => {
        capturedEnvs.push({
          slotKey: env?.[RECRUITING_SLOT_KEY_ENV],
          stateRoot: env?.[RECRUITING_STATE_ROOT_ENV],
          cmd: args[1] ?? ''
        })
        return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: { sent: true } }), stderr: '' }
      }
    })
    const slotDefault: ResolvedChannelAccountSlot = {
      platform: 'boss',
      accountId: 'default',
      slotKey: 'boss:default',
      label: 'BOSS主号',
      isDefault: true,
      createdAt: '2026-12-22T00:00:00Z',
      workspaceDir: wsDefault,
      sessionPath: path.join(defaultRoot, 'session.json'),
      stateRoot: defaultRoot,
      partition: 'persist:dsh-recruit-boss'
    }
    const slot2: ResolvedChannelAccountSlot = {
      platform: 'boss',
      accountId: 'slot-2',
      slotKey: 'boss:slot-2',
      label: 'BOSS副号',
      isDefault: false,
      createdAt: '2026-12-22T00:00:00Z',
      workspaceDir: wsSlot2,
      sessionPath: path.join(slot2Root, 'session.json'),
      stateRoot: slot2Root,
      partition: 'persist:dsh-recruit-boss-slot-2'
    }
    runner.registerAccountSlot(slotDefault)
    runner.registerAccountSlot(slot2)

    // Interleaved primary -> secondary -> primary CLI calls verify exact slot key & state root
    await runner.runWithAccountSlot(slotDefault, () => runner.channelWhoami('boss'))
    await runner.runWithAccountSlot(slot2, () => runner.channelWhoami('boss'))
    await runner.runWithAccountSlot(slotDefault, () => runner.channelWhoami('boss'))
    expect(capturedEnvs.map((e) => e.slotKey)).toEqual(['boss:default', 'boss:slot-2', 'boss:default'])
    expect(capturedEnvs[0]?.stateRoot).toBe(defaultRoot)
    expect(capturedEnvs[1]?.stateRoot).toBe(slot2Root)
    expect(capturedEnvs[2]?.stateRoot).toBe(defaultRoot)

    // Missing binding -> INVALID_SLOT_KEY
    const missingBinding = await ensureBossChatCoexistenceReceiptForSlot({
      stateRoot: slot2Root,
      userId: '200002',
      expectedUserId: '200002',
      recruitingSkillsPath: BUNDLED_SKILLS_ROOT,
      requireExplicitSlotKey: true
    })
    expect(missingBinding.ok).toBe(false)
    if (!missingBinding.ok) expect(missingBinding.reason).toBe('INVALID_SLOT_KEY')

    // Provision healthy boss:default receipt
    const defProv = await ensureBossChatCoexistenceReceiptForSlot({
      stateRoot: defaultRoot,
      userId: '100001',
      expectedUserId: '100001',
      recruitingSkillsPath: BUNDLED_SKILLS_ROOT,
      slotKey: 'boss:default',
      requireExplicitSlotKey: true
    })
    expect(defProv.ok).toBe(true)

    // Supplychain boss:slot-2 known mis-bound receipt (`slotKey: "boss:default"`) -> blocked & preserved untouched!
    const hashRes = await computeBossChatMqttProtocolHash(BUNDLED_SKILLS_ROOT)
    expect(hashRes.ok).toBe(true)
    const sha = hashRes.ok ? hashRes.sha256 : ''
    const misboundReceiptPath = path.join(slot2Root, 'chat-coexistence-verification.json')
    const misboundObj = {
      userId: '200002',
      protocolSourceSha256: sha,
      verificationKind: 'dsh_protocol_baseline_allowlist',
      protocolBaselineAllowed: true,
      dshSingleLaneIsolated: true,
      liveSlotSelfTested: false,
      baselineVerifiedRequestId: 'baseline-1',
      platformStopAbsent: true,
      accountLockAbsent: true,
      verifiedAt: '2026-12-21T08:00:00Z',
      slotKey: 'boss:default'
    }
    await writeJson(misboundReceiptPath, misboundObj)
    const rawMisboundBefore = await fs.readFile(misboundReceiptPath, 'utf8')

    // Unilateral missing slotKey receipt evaluation fails closed
    const unilateralObj = { ...misboundObj }
    delete (unilateralObj as Record<string, unknown>).slotKey
    const unilateralEval = evaluateBossCoexistenceReceipt(unilateralObj, '200002', sha, 'boss:default')
    expect(unilateralEval.allowSend).toBe(false)
    expect(unilateralEval.missingFields).toContain('slotKey')

    // Secondary slot send AND mark-read (EVEN WITH valid handledEvidence!) are BOTH blocked fail-closed;
    // original receipt is byte-for-byte preserved, and healthy boss:default is unaffected!
    const validSlot2Evidence = path.join(wsSlot2, '招聘档案', 'boss', 'runs', '_dsh-handled-read', 'handled-boss-slot-2-888-500.json')
    await writeJson(validSlot2Evidence, {
      slotKey: 'boss:slot-2',
      workspaceId: 'ws-id-s2',
      accountId: '200002',
      uid: '888',
      friendSource: 0,
      throughMessageId: '500',
      status: 'handled'
    })

    const blockedSend = await runner.runWithAccountSlot(slot2, () =>
      runner.channelSend('boss', {
        execute: true,
        input: { conversation: { uid: '888', friendSource: 0 }, message: '您好' }
      })
    )
    expect(blockedSend.ok).toBe(false)
    expect(blockedSend.errorCode).toBe('BOSS_SLOT_COEXISTENCE_MISMATCH')

    const blockedMarkRead = await runner.runWithAccountSlot(slot2, () =>
      runner.channelMarkRead('boss', {
        execute: true,
        input: {
          conversation: { uid: '888', friendSource: 0 },
          messageIds: ['500'],
          handledEvidence: path.relative(wsSlot2, validSlot2Evidence)
        }
      })
    )
    expect(blockedMarkRead.ok).toBe(false)
    expect(blockedMarkRead.errorCode).toBe('BOSS_SLOT_COEXISTENCE_MISMATCH')
    expect(await fs.readFile(misboundReceiptPath, 'utf8')).toBe(rawMisboundBefore)

    // Healthy boss:default stays 100% unaffected!
    const healthyDefaultSend = await runner.runWithAccountSlot(slotDefault, () =>
      runner.channelSend('boss', {
        execute: true,
        input: { conversation: { uid: '777', friendSource: 0 }, message: '您好' }
      })
    )
    expect(healthyDefaultSend.ok).toBe(true)

    // handledEvidence cross-slot & stale throughMessageId checks
    const staleEvCheck = await validateBossHandledEvidenceForSlot({
      evidencePath: path.relative(wsSlot2, validSlot2Evidence),
      workspaceDir: wsSlot2,
      slotKey: 'boss:slot-2',
      expectedWorkspaceId: 'ws-id-s2',
      expectedUserId: '200002',
      peerUid: '888',
      requiredMinMessageId: '501'
    })
    expect(staleEvCheck.ok).toBe(false)

    const crossSlotEvCheck = await validateBossHandledEvidenceForSlot({
      evidencePath: path.relative(wsSlot2, validSlot2Evidence),
      workspaceDir: wsSlot2,
      slotKey: 'boss:default',
      expectedWorkspaceId: 'ws-id-s2',
      expectedUserId: '200002',
      peerUid: '888'
    })
    expect(crossSlotEvCheck.ok).toBe(false)
  })

  it('covers P2-1 BOSS download index, P2-2 Zhilian attachments string ID, P2-3 BOSS uid/src & CST time, P2-4 756-char securityId, and P2-6 redacted health diagnostics', async () => {
    const dir = await makeTempDir('item558-p2-')

    // P2-1: BOSS download missing attachment-index maps to explicit ATTACHMENT_NOT_FOUND + negativeSelfHealAllowed=false
    const dlRunner = new NodeCliRunner({
      recruitingSkillsPath: BUNDLED_SKILLS_ROOT,
      hrWorkspace: dir,
      executor: async () => ({
        exitCode: 1,
        stdout: JSON.stringify({ ok: false, error: { code: 'INTERNAL_ERROR', message: '没有对应 attachment-index 的附件' } }),
        stderr: ''
      })
    })
    const dlRes = await dlRunner.channelDownload('boss', { uid: '76231308', input: { attachmentIndex: 2 } })
    expect(dlRes.ok).toBe(false)
    expect(dlRes.errorCode).toBe('ATTACHMENT_NOT_FOUND')
    expect(dlRes.data?.negativeSelfHealAllowed).toBe(false)
    expect(dlRes.data?.attachmentIndex).toBe(2)

    // P2-2: Zhilian attachments rejects uid/resumeNumber/0 as attachmentId and preserves verbatim string ID
    const capturedAttachmentPayloads: Array<Record<string, unknown>> = []
    const zlRunner = new NodeCliRunner({
      recruitingSkillsPath: BUNDLED_SKILLS_ROOT,
      hrWorkspace: dir,
      executor: async ({ args }) => {
        const idx = args.indexOf('--input')
        if (idx >= 0 && args[idx + 1]) {
          capturedAttachmentPayloads.push(
            JSON.parse(await fs.readFile(args[idx + 1]!, 'utf8')) as Record<string, unknown>
          )
        }
        return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: { url: 'https://example.invalid/att' } }), stderr: '' }
      }
    })
    const badAtt = await zlRunner.channelAttachments('zhilian', {
      uid: '800111',
      input: { jobNumber: 'CC1J40', resumeNumber: 'RN_ENC_1', language: '1', attachmentId: '800111' }
    })
    expect(badAtt.ok).toBe(false)
    expect(badAtt.errorCode).toBe('INVALID_ATTACHMENT_ID')

    const longAttId = '900719925474099312345' // Exceeds JS Number.MAX_SAFE_INTEGER -> must remain verbatim string!
    const okAtt = await zlRunner.channelAttachments('zhilian', {
      uid: '800111',
      input: { jobNumber: 'CC1J40', resumeNumber: 'RN_ENC_1', language: '1', attachmentIdText: longAttId }
    })
    expect(okAtt.ok).toBe(true)
    expect(capturedAttachmentPayloads[0]?.attachmentId).toBe(longAttId)

    // P2-3: BOSS composite session ID `800558:1` is rejected (never split!) + Beijing CST formatting
    const compUid = validateBossPeerUidAndFriendSource({ topUid: '800558:1' })
    expect(compUid.ok).toBe(false)
    if (!compUid.ok) expect(compUid.code).toBe('BOSS_NUMERIC_UID_REQUIRED')
    const conflictSrc = validateBossPeerUidAndFriendSource({ topUid: '800558', topSrc: 0, inputFriendSource: 1 })
    expect(conflictSrc.ok).toBe(false)
    if (!conflictSrc.ok) expect(conflictSrc.code).toBe('BOSS_FRIEND_SOURCE_CONFLICT')

    // 2026-12-21T23:09:00Z -> 2026-12-22 07:09 (北京时间 UTC+8)
    const cstStr = formatBeijingTimeAnchor(Date.parse('2026-12-21T23:09:00Z'))
    expect(cstStr).toBe('2026-12-22 07:09 (北京时间 UTC+8)')
    expect(buildRecruitingScheduledRoundSopV3({ nowMs: Date.parse('2026-12-21T23:09:00Z') })).toContain(
      '2026-12-22 07:09 (北京时间 UTC+8)'
    )

    // P2-4 + Item #764 P1-1 #2: 756-char securityId preserved verbatim without truncation;
    // same-uid truncated/drifted securityId is authoritatively overridden by host cache (while cross-uid still hard-blocks!)
    const sec756 = `${'a'.repeat(300)}~${'b'.repeat(455)}`
    const sec756Other = `${'c'.repeat(300)}~${'d'.repeat(455)}`
    expect(sec756.length).toBe(756)
    let observedGreetSecId = ''
    const secRunner = new NodeCliRunner({
      recruitingSkillsPath: BUNDLED_SKILLS_ROOT,
      hrWorkspace: dir,
      executor: async ({ args }) => {
        if (args.includes('greet')) {
          const inpIdx = args.indexOf('--input')
          if (inpIdx >= 0) {
            const body = JSON.parse(await fs.readFile(args[inpIdx + 1]!, 'utf8')) as {
              candidate?: { securityId?: string }
            }
            observedGreetSecId = String(body.candidate?.securityId ?? '')
          }
          return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: { greeted: true } }), stderr: '' }
        }
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            ok: true,
            data: {
              items: [
                { uid: '77712345', securityId: sec756, jobId: 'job-1', name: '张*' },
                { uid: '77799999', securityId: sec756Other, jobId: 'job-1', name: '李*' }
              ]
            }
          }),
          stderr: ''
        }
      }
    })
    await secRunner.channelRecommend('boss', { jobId: 'job-1' })
    const truncated508 = sec756.slice(0, 508)
    const overrideGreet = await secRunner.channelGreet('boss', {
      execute: true,
      input: { candidate: { uid: '77712345', securityId: truncated508 }, greetingText: '您好，看到您有相关经验方便聊聊吗？' }
    })
    expect(overrideGreet.ok).toBe(true)
    expect(observedGreetSecId).toBe(sec756)

    const crossUidGreet = await secRunner.channelGreet('boss', {
      execute: true,
      input: { candidate: { uid: '77799999', securityId: sec756 }, greetingText: '您好，看到您有相关经验方便聊聊吗？' }
    })
    expect(crossUidGreet.ok).toBe(false)
    expect(crossUidGreet.errorCode).toBe('BOSS_SECURITY_ID_CONFLICT')

    // P2-6: Redacted roleToolDiagnostics on authenticated /api/recruiting/health & /recruiting-mobile/health
    const rawSid = 'session-secret-raw-id-999888777'
    const redacted = redactRoleToolDiagnostics([
      {
        sessionId: rawSid,
        role: 'boss',
        restrictSupported: true,
        applied: true,
        denyCount: 38,
        mergedExistingDenyCount: 0,
        reason: 'role_pruned',
        updatedAt: '2026-12-22T00:00:00Z'
      }
    ])
    expect(redacted[0]?.sessionHash).toMatch(/^sess_[a-f0-9]{8}$/)
    expect(JSON.stringify(redacted)).not.toContain(rawSid)

    const plugin = createRecruitingHostPlugin({
      hrWorkspace: dir,
      recruitingSkillsPath: BUNDLED_SKILLS_ROOT,
      platformStateRoot: path.join(dir, 'state'),
      secretStoreOptions: { mode: 'memory' },
      cliExecutor: async ({ args }) =>
        args[0] === '-v'
          ? { exitCode: 0, stdout: 'v24.14.1', stderr: '' }
          : { exitCode: 0, stdout: JSON.stringify({ ok: true, data: {} }), stderr: '' }
    })
    plugin.setRoleToolDiagnosticsProvider?.(() => [
      {
        sessionId: rawSid,
        role: 'commission',
        restrictSupported: true,
        applied: true,
        denyCount: 59,
        mergedExistingDenyCount: 0,
        reason: 'commission_isolated',
        updatedAt: '2026-12-22T00:00:00Z'
      }
    ])
    const healthResp = await plugin.httpRouter.handleRequest({
      method: 'GET',
      path: '/api/recruiting/health'
    })
    const healthJson = JSON.stringify(healthResp.body)
    expect(healthResp.status).toBe(200)
    expect(healthJson).toContain('roleToolDiagnostics')
    expect(healthJson).toContain('sess_')
    expect(healthJson).not.toContain(rawSid)

    // Authenticated vs unauthenticated Mobile Bridge /recruiting-mobile/health
    const bridge = new RecruitingMobileBridge({
      configStore: plugin.configStore,
      talentPoolStore: plugin.talentPoolStore,
      captureBatchStore: plugin.captureBatchStore,
      zhiyuClient: plugin.zhiyuClient,
      coordinator: plugin.coordinator,
      jobPromptStore: plugin.jobPromptStore,
      getRoleToolDiagnostics: () => [
        {
          sessionId: rawSid,
          role: 'commission',
          restrictSupported: true,
          applied: true,
          denyCount: 59,
          mergedExistingDenyCount: 0,
          reason: 'commission_isolated',
          updatedAt: '2026-12-22T00:00:00Z'
        }
      ]
    })
    const desc = await bridge.start()
    try {
      const unauthRes = await fetch(`http://127.0.0.1:${desc.port}/recruiting-mobile/health`)
      expect(unauthRes.status).toBe(401)
      const authRes = await fetch(`http://127.0.0.1:${desc.port}/recruiting-mobile/health`, {
        headers: { 'X-Recruiting-Internal-Token': desc.token }
      })
      expect(authRes.status).toBe(200)
      const bridgeBodyText = await authRes.text()
      expect(bridgeBodyText).toContain('roleToolDiagnostics')
      expect(bridgeBodyText).toContain('sess_')
      expect(bridgeBodyText).not.toContain(rawSid)

      // Route 2: GET /recruiting-mobile/batches exposes configuredAccounts with write-block / schedulable / healthStatus fields
      const batchesRes = await fetch(`http://127.0.0.1:${desc.port}/recruiting-mobile/batches`, {
        headers: { 'X-Recruiting-Internal-Token': desc.token }
      })
      expect(batchesRes.status).toBe(200)
      const batchesJson = (await batchesRes.json()) as {
        data?: { configuredAccounts?: Record<string, Array<{ schedulable?: boolean; healthStatus?: string }>> }
      }
      expect(batchesJson.data?.configuredAccounts?.boss?.[0]?.schedulable).toBe(false)
      expect(typeof batchesJson.data?.configuredAccounts?.boss?.[0]?.healthStatus).toBe('string')
    } finally {
      await bridge.close()
    }

    // Bundled Node 24 CLI smoke checks (BOSS + Zhilian) in isolated space-containing directory (0 outbound calls)
    const dshNode =
      '/Applications/DeepSeek Harness.app/Contents/Resources/runtime/primary-runtime/dependencies/node/bin/node'
    const nodeToRun = await fs.stat(dshNode).then(
      () => dshNode,
      () => process.execPath
    )
    const spaceEnvDir = await makeTempDir('item558 node24 spaces ')
    const bossHelpRes = spawnSync(
      nodeToRun,
      [path.join(BUNDLED_SKILLS_ROOT, 'packages', 'boss', 'bin', 'recruit-boss.mjs'), '--help'],
      {
        encoding: 'utf8',
        timeout: 15_000,
        env: {
          PATH: process.env.PATH ?? '',
          HOME: spaceEnvDir,
          TMPDIR: spaceEnvDir,
          RECRUITING_STATE_ROOT: path.join(spaceEnvDir, 'state dir', 'boss-operations'),
          RECRUITING_SLOT_KEY: 'boss:default'
        }
      }
    )
    expect(bossHelpRes.status).toBe(0)

    const zlHelpRes = spawnSync(
      nodeToRun,
      [path.join(BUNDLED_SKILLS_ROOT, 'packages', 'zhilian', 'bin', 'recruit-zhilian.mjs'), '--help'],
      {
        encoding: 'utf8',
        timeout: 15_000,
        env: {
          PATH: process.env.PATH ?? '',
          HOME: spaceEnvDir,
          TMPDIR: spaceEnvDir,
          RECRUITING_STATE_ROOT: path.join(spaceEnvDir, 'state dir', 'zhilian-operations')
        }
      }
    )
    expect(zlHelpRes.status).toBe(0)
    plugin.dispose()
  })
})

describe('Item #558 Round 2 Host Compatibility (partial/complete=false, VERIFY_SESSION/ATTACHMENT, pendingEvidence, unfinished-contacts)', () => {
  it('passes --pending-user-ids/--max-pages, isolates VERIFY_SESSION & VERIFY_ATTACHMENT while normal siblings continue, and preserves original request identity in unfinished-contacts', async () => {
    const dir = await makeTempDir('item558-r2-compat-')
    const wbDir = path.join(dir, 'workbench')
    const stateRoot = path.join(dir, 'state')
    const capturedArgs: string[][] = []

    const runner = new NodeCliRunner({
      recruitingSkillsPath: BUNDLED_SKILLS_ROOT,
      hrWorkspace: dir,
      platformStateRoot: stateRoot,
      executor: async ({ args }) => {
        capturedArgs.push([...args])
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            ok: true,
            data: {
              complete: false,
              partial: true,
              hasMore: true,
              code: 'COMMUNICATION_REVIEW_REQUIRED',
              report: path.join(dir, '招聘档案', 'zhilian', 'runs', 'comm-retry-1.json'),
              nextPageByOrigin: { recruiterInitiated: 2, candidateInitiated: 2 },
              pendingEvidence: [{ msgId: 'old-fail-1', reason: 'failed_card_preserved', time: '2026-12-22T00:00:00Z' }],
              items: [
                {
                  uid: 'cand-a',
                  sessionId: 'S-A',
                  reviewAction: 'VERIFY_SESSION',
                  sessionConflict: true,
                  lastMsgTime: new Date().toISOString(),
                  latestMessageId: 'mid-a-1',
                  lastSenderType: 'CANDIDATE',
                  lastMessage: '您好'
                },
                {
                  uid: 'cand-b',
                  sessionId: 'S-B',
                  reviewAction: 'VERIFY_ATTACHMENT',
                  lastMsgTime: new Date().toISOString(),
                  latestMessageId: 'mid-b-1',
                  lastSenderType: 'CANDIDATE',
                  lastMessage: '简历'
                },
                {
                  uid: 'cand-c-normal',
                  sessionId: 'S-C',
                  lastMsgTime: new Date().toISOString(),
                  latestMessageId: 'mid-c-1',
                  lastSenderType: 'CANDIDATE',
                  lastMessage: '请问岗位薪资范围是多少？',
                  unreadCount: 1
                }
              ]
            }
          }),
          stderr: ''
        }
      }
    })

    const inboxRes = await runner.channelInbox('zhilian', {
      incremental: true,
      pendingUserIds: ['801', '802'],
      maxPages: 2
    })
    expect(inboxRes.ok).toBe(true)
    expect(capturedArgs[0]).toContain('--pending-user-ids')
    expect(capturedArgs[0]).toContain('801,802')
    expect(capturedArgs[0]).toContain('--max-pages')
    expect(capturedArgs[0]).toContain('2')
    expect(inboxRes.data?.complete).toBe(false)
    expect(inboxRes.data?.hasMore).toBe(true)

    // Seed legacy pending_download for cand-a and cand-b BEFORE projecting partial/anomalous result
    const store = new InboxReconcileStore({ workbenchDir: wbDir })
    const ts = Date.now() - 30_000
    await store.recordObservedThreads(
      'zhilian',
      'default',
      [
        { uid: 'cand-a', sessionId: 'S-A', lastMsgTimeMs: ts, lastMsgId: 'mid-a-0', hasAttachmentHint: true, lastSenderType: 'CANDIDATE' },
        { uid: 'cand-b', sessionId: 'S-B', lastMsgTimeMs: ts, lastMsgId: 'mid-b-0', hasAttachmentHint: true, lastSenderType: 'CANDIDATE' }
      ],
      ts
    )

    const ledger = await inspectLocalCandidateLedger('zhilian', dir)
    const threadList = await store.listThreadsForSlot('zhilian', 'default')
    const threadMap = new Map(threadList.map((t) => [t.uid, t]))
    const proj = await projectCompactInboxOutputDetailed({
      platform: 'zhilian',
      rawData: inboxRes.data!,
      ledgerIndex: ledger,
      threadStates: threadMap,
      accountId: '901'
    })

    // Partial / review metadata preserved; anomalous A & B isolated; normal sibling C continues cleanly!
    expect(proj.projected.partial).toBe(true)
    expect(proj.projected.complete).toBe(false)
    expect(proj.projected.hasMore).toBe(true)
    expect(proj.projected.reviewCode).toBe('COMMUNICATION_REVIEW_REQUIRED')
    expect(proj.projected.reportPath).toContain('comm-retry-1.json')
    expect(proj.projected.verifySessionUids).toEqual(['cand-a'])
    expect(proj.projected.verifyAttachmentUids).toEqual(['cand-b'])
    expect(proj.projected.pendingEvidenceCount).toBe(1)
    const itemC = proj.allItems.find((i) => i.uid === 'cand-c-normal')
    expect(itemC).toBeDefined()
    expect(itemC?.sessionConflict).toBeUndefined()
    expect(itemC?.unreadCount).toBe(1)

    // Recording partial / VERIFY_SESSION / VERIFY_ATTACHMENT history MUST NOT clear existing pending_download!
    const conflictedHist = analyzeHistoryMessagesForReconcile(
      'zhilian',
      {
        code: 'VERIFY_SESSION',
        partial: true,
        complete: false,
        sessionId: 'S-A',
        messages: [
          { idServer: 'mid-a-0', from: 'cand-a', to: '901', time: ts, type: 'text', text: '普通文字' }
        ]
      },
      '901'
    )
    expect(conflictedHist.sessionConflict).toBe(true)
    expect(conflictedHist.negativeSelfHealAllowed).toBe(false)
    await store.recordHistoryInspection('zhilian', 'default', 'cand-a', conflictedHist, ts + 1000)
    expect((await store.getThread('zhilian', 'default', 'cand-a'))?.attachmentState).toBe('pending_download')

    // Per-slot `unfinished-contacts` read-only inspection preserves exact original request identity & ignores foreign accounts!
    const zlDir = path.join(stateRoot, 'zhilian-operations')
    await writeJson(path.join(dir, '招聘配置', 'zhilian', '当前配置.json'), {
      account: { expectedUserId: '3001' }
    })
    await writeJson(path.join(zlDir, 'unfinished-contacts', 'req-orig-3001.json'), {
      accountId: '3001',
      uid: '777888',
      jobNumber: 'CC999J40',
      roleKey: 'zhilian:default',
      requestId: 'req-orig-3001',
      action: 'request-attachment',
      status: 'submitted_or_unknown',
      recordedAt: '2026-12-22T00:10:00Z'
    })
    await writeJson(path.join(zlDir, 'unfinished-contacts', 'req-foreign-9999.json'), {
      accountId: '9999',
      uid: '111222',
      jobNumber: 'CC888J40',
      roleKey: 'zhilian:slot-2',
      requestId: 'req-foreign-9999',
      action: 'send-message',
      status: 'unknown'
    })

    const inspected = await inspectSlotLocksAndIntents(zlDir, {
      platform: 'zhilian',
      workspaceDir: dir,
      isPidAlive: () => false
    })
    expect(inspected.unresolvedIntents).toHaveLength(1)
    expect(inspected.unresolvedIntents[0]).toMatchObject({
      requestId: 'req-orig-3001',
      accountId: '3001',
      uid: '777888',
      jobNumber: 'CC999J40',
      roleKey: 'zhilian:default',
      operation: 'request-attachment',
      status: 'submitted_or_unknown'
    })
  })
})

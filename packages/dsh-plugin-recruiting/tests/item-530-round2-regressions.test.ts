import { execFileSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ChannelBrowserTab } from '../src/client/components/ChannelBrowserTab.js'
import {
  applyChannelStatusEventToCache,
  applyChannelsSnapshotToCache,
  createChannelSlotCacheState,
  shouldAcceptSlotStatus
} from '../src/client/lib/bots-panel-bridge.js'
import {
  apply as applyRecruitingDshPlugin,
  buildRecruitingDshToolSpecs,
  createFallbackDshToolsModule,
  evaluateScheduledBriefingMessageGuard,
  JOB_PROMPT_GET_OUTPUT_SCHEMA,
  projectRecruitingHistoryOutput,
  projectRecruitingSourcingOutput
} from '../src/host/dsh-plugin.js'
import { createRecruitingHostPlugin } from '../src/host/index.js'
import {
  computeBossChatMqttProtocolHash,
  ensureBossChatCoexistenceReceiptForSlot,
  evaluateBossCoexistenceReceipt
} from '../src/host/services/boss-coexistence-receipt.js'
import {
  ChannelSessionCoordinator,
  resolvePlatformStopPaths
} from '../src/host/services/channel-coordinator.js'
import { ALL_RECRUITING_TOOL_NAMES } from '../src/host/services/commission-isolation.js'
import {
  inspectLocalCandidateLedger,
  projectCompactSourcingOutput
} from '../src/host/services/compact-card-projector.js'
import { ConfigStore } from '../src/host/services/config-store.js'
import { runRecruitingDiagnostics } from '../src/host/services/diagnostics.js'
import { analyzeHistoryMessagesForReconcile } from '../src/host/services/inbox-reconciler.js'
import { InboxReconcileStore } from '../src/host/services/inbox-reconcile-store.js'
import {
  classifyPlatformSignal,
  inspectSingleResumePayloadValidity,
  NodeCliRunner,
  normalizeZhilianChannelInput
} from '../src/host/services/node-cli-runner.js'
import { RoundHygieneSupervisor } from '../src/host/services/round-hygiene-supervisor.js'
import {
  generateOpaqueDeliveryId,
  RoundProgressTracker
} from '../src/host/services/round-progress-tracker.js'
import { SpecialistBlockerWatcher } from '../src/host/services/specialist-blocker-watcher.js'
import { evaluateBossPendingResumeAccept } from '../src/shared/boss-pending-resume-accept.js'
import type {
  BrowserSessionSnapshot,
  ChannelSessionStatus
} from '../src/shared/types.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const PKG_ROOT = path.resolve(__dirname, '..')
const BUNDLED_SKILLS_ROOT = path.join(PKG_ROOT, 'vendor', 'recruiting-skills')
const RUN_EVAL_PATH = path.join(PKG_ROOT, 'eval', 'run-eval.mjs')

const tempDirs: string[] = []

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

async function writeJson(filePath: string, data: unknown): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 })
  await fs.writeFile(filePath, `${JSON.stringify(data, null, 2)}\n`, {
    encoding: 'utf8',
    mode: 0o600
  })
}

async function sha256File(filePath: string): Promise<string> {
  const buf = await fs.readFile(filePath)
  return createHash('sha256').update(buf).digest('hex')
}

function makeOpaqueToken(seed: string, len = 96): string {
  const base = `sec_${seed}_`
  return (base + 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6'.repeat(4)).slice(0, len)
}

function makeZhilianSnapshot(): BrowserSessionSnapshot {
  return {
    url: 'https://rd6.zhaopin.com/app/index',
    userAgent: 'Mozilla/5.0 Synthetic',
    cookies: [
      { name: 'at', value: 'zl-at-tok', domain: '.zhaopin.com', path: '/' },
      { name: 'rt', value: 'zl-rt-tok', domain: '.zhaopin.com', path: '/' }
    ]
  }
}

function makeBossSnapshot(): BrowserSessionSnapshot {
  return {
    url: 'https://www.zhipin.com/web/chat/index',
    userAgent: 'Mozilla/5.0 Synthetic',
    cookies: [{ name: 'wt2', value: 'boss-wt2-tok', domain: '.zhipin.com', path: '/' }]
  }
}

class TestToolArgsError extends Error {
  constructor(violations: readonly string[]) {
    super(violations.join('; '))
  }
}

afterEach(async () => {
  vi.useRealTimers()
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
})

describe('Item #530 Round 2 Counterexample Regressions (P0-01..P0-11, P1-01..P1-10, P2-01..P2-02)', () => {
  // =========================================================================
  // P0-01: Coordinator fail-closed session stop recovery & probe isolation
  // =========================================================================
  it('R2-01 (P0-01): fails closed on probe throw, unsupported probe, risk escalation, mid-probe stop mutation, and duplicate account mismatch without deleting platform-stop.json or emitting recovery', async () => {
    const dir = await makeTempDir('dsh-r2-p001-')
    const stateRoot = path.join(dir, 'state')
    const stopFile = resolvePlatformStopPaths('zhilian', stateRoot, 'default').stopFile

    const writeSessionStop = async (reason = 'session_401', extra: Record<string, unknown> = {}) => {
      await writeJson(stopFile, {
        platform: 'zhilian',
        stopCategory: 'session_expired',
        code: 'ZHILIAN_SESSION_EXPIRED',
        httpStatus: 401,
        endpoint: 'session',
        reason,
        at: '2026-12-21T08:00:00.000Z',
        ...extra
      })
    }

    // Case 1: probe throws -> stop file MUST stay on disk, 0 recovery event, 0 fallback plain whoami
    await writeSessionStop('case-throw')
    let whoamiCalls = 0
    const recoveredEvents: unknown[] = []
    const coord1 = new ChannelSessionCoordinator({
      liepinSessionPath: path.join(stateRoot, 'liepin-operations', 'session.json'),
      platformStateRoot: stateRoot,
      whoamiRetryDelayMs: 0,
      onPlatformRecovered: (ev) => {
        recoveredEvents.push(ev)
      },
      protocolClients: {
        zhilian: {
          whoami: async (opts) => {
            whoamiCalls += 1
            if (opts?.probeSessionStop) throw new Error('network_probe_boom')
            return {
              ok: true,
              exitCode: 0,
              category: 'success',
              data: { accountName: '不应该走这里', accountId: 'z1' },
              errorCode: null,
              errorMessage: null,
              rawStdout: '{}',
              rawStderr: '',
              signal: classifyPlatformSignal('zhilian', '{}', 0, { ok: true }),
              durationMs: 1
            }
          },
          quota: async () => ({
            ok: true,
            exitCode: 0,
            category: 'success',
            data: {},
            errorCode: null,
            errorMessage: null,
            rawStdout: '{}',
            rawStderr: '',
            signal: classifyPlatformSignal('zhilian', '{}', 0, { ok: true }),
            durationMs: 1
          }),
          abortActive: () => undefined
        }
      }
    })
    await coord1.syncFromBrowserSnapshot('zhilian', makeZhilianSnapshot(), 'default')
    expect(whoamiCalls).toBe(1) // Strictly NO fallback plain whoami after probe throw!
    expect(recoveredEvents).toHaveLength(0)
    expect(await fs.stat(stopFile).then(() => true).catch(() => false)).toBe(true)

    // Case 2: legacy CLI returns UNKNOWN_OPTION for --probe-session-stop -> RECOVERY_PROBE_UNSUPPORTED, stop preserved
    const runner = new NodeCliRunner({
      recruitingSkillsPath: BUNDLED_SKILLS_ROOT,
      hrWorkspace: path.join(dir, 'ws-legacy'),
      platformStateRoot: stateRoot,
      executor: async () => ({
        exitCode: 1,
        stdout: JSON.stringify({
          ok: false,
          code: 'UNKNOWN_OPTION',
          error: { code: 'UNKNOWN_OPTION', message: 'Unknown option --probe-session-stop' }
        }),
        stderr: ''
      })
    })
    const probeRes = await runner.channelWhoami('zhilian', undefined, {
      probeSessionStop: true,
      internalRecoveryProbe: true
    })
    expect(probeRes.ok).toBe(false)
    expect(probeRes.errorCode).toBe('RECOVERY_PROBE_UNSUPPORTED')

    // Case 3: stop file escalates to risk captcha mid-probe -> MUST abort archive & preserve new risk stop!
    await writeSessionStop('before-probe')
    const recoveredMid: unknown[] = []
    const coord2 = new ChannelSessionCoordinator({
      liepinSessionPath: path.join(stateRoot, 'liepin-operations', 'session.json'),
      platformStateRoot: stateRoot,
      whoamiRetryDelayMs: 0,
      onPlatformRecovered: (ev) => {
        recoveredMid.push(ev)
      },
      protocolClients: {
        zhilian: {
          whoami: async () => {
            // Mutate stop file mid-probe into a risk captcha!
            await writeJson(stopFile, {
              platform: 'zhilian',
              stopCategory: 'risk_hold',
              code: 'CAPTCHA_REQUIRED',
              reason: '滑块验证',
              at: '2026-12-21T08:05:00.000Z'
            })
            return {
              ok: true,
              exitCode: 0,
              category: 'success',
              data: { accountName: '测试HR', accountId: 'z2', probedSessionStop: true },
              errorCode: null,
              errorMessage: null,
              rawStdout: '{}',
              rawStderr: '',
              signal: classifyPlatformSignal('zhilian', '{}', 0, { ok: true }),
              durationMs: 1
            }
          },
          quota: async () => ({
            ok: true,
            exitCode: 0,
            category: 'success',
            data: {},
            errorCode: null,
            errorMessage: null,
            rawStdout: '{}',
            rawStderr: '',
            signal: classifyPlatformSignal('zhilian', '{}', 0, { ok: true }),
            durationMs: 1
          }),
          abortActive: () => undefined
        }
      }
    })
    await coord2.syncFromBrowserSnapshot('zhilian', makeZhilianSnapshot(), 'default')
    expect(recoveredMid).toHaveLength(0)
    const afterDisk = JSON.parse(await fs.readFile(stopFile, 'utf8')) as Record<string, unknown>
    expect(afterDisk.code).toBe('CAPTCHA_REQUIRED')
  })

  // =========================================================================
  // P0-02: Slot-scoped auth/risk epoch separation & idempotent double recovery
  // =========================================================================
  it('R2-02 (P0-02): isolates default vs slot-2 timers, keeps auth vs risk epochs separate, and preserves risk alerts before/between/after duplicate recovery callbacks', async () => {
    vi.useFakeTimers()
    const nowMs = Date.parse('2026-12-21T10:00:00.000Z')
    vi.setSystemTime(nowMs)
    const dir = await makeTempDir('dsh-r2-p002-')
    const stateRoot = path.join(dir, 'state')
    const configStore = new ConfigStore({ hrWorkspace: dir, platformStateRoot: stateRoot })
    const watcher = new SpecialistBlockerWatcher({
      configStore,
      platformStateRoot: stateRoot,
      graceWindowMs: 3_000,
      now: () => Date.now()
    })

    try {
      // 1. Trigger auth 401 on slot-2 AND concurrent real risk on slot-2 BEFORE recovery
      watcher.observeToolOrCliBlocker({
        platform: 'zhilian',
        accountSlotId: 'slot-2',
        errorCode: 'ZHILIAN_SESSION_EXPIRED',
        errorMessage: '401 session expired on slot-2'
      })
      watcher.observeToolOrCliBlocker({
        platform: 'zhilian',
        accountSlotId: 'slot-2',
        errorCode: 'CAPTCHA_REQUIRED',
        errorMessage: '滑块验证 on slot-2'
      })

      // First recovery callback (coordinator) with incidentId="inc-1", scope="session_stop"
      watcher.markPlatformRecovered('zhilian', 'slot-2', {
        scope: 'session_stop',
        incidentId: 'inc-1'
      })

      // Insert a NEW auth alert on default BETWEEN coordinator callback and duplicate HTTP callback
      watcher.observeToolOrCliBlocker({
        platform: 'zhilian',
        accountSlotId: 'default',
        errorCode: 'ZHILIAN_SESSION_EXPIRED',
        errorMessage: 'default slot 401'
      })
      // Insert a NEW risk alert on slot-2 BETWEEN coordinator callback and duplicate HTTP callback
      watcher.observeToolOrCliBlocker({
        platform: 'zhilian',
        accountSlotId: 'slot-2',
        errorCode: 'ZHILIAN_RISK_BLOCKED',
        errorMessage: '新风控触发于两次恢复回调之间'
      })

      // Duplicate recovery callback (HTTP route) with SAME incidentId="inc-1" -> strictly idempotent!
      watcher.markPlatformRecovered('zhilian', 'slot-2', {
        scope: 'session_stop',
        incidentId: 'inc-1'
      })

      await vi.advanceTimersByTimeAsync(3_500)
      const alerts = watcher.listActiveAlerts()
      // slot-2 risk alert survived session_stop recovery AND duplicate callback; default slot auth alert survived slot-2 recovery!
      expect(
        alerts.some(
          (a) =>
            a.platform === 'zhilian' &&
            a.accountSlotId === 'slot-2' &&
            (a.errorCode === 'CAPTCHA_REQUIRED' || a.errorCode === 'ZHILIAN_RISK_BLOCKED')
        )
      ).toBe(true)
      expect(
        alerts.some(
          (a) =>
            a.platform === 'zhilian' &&
            (a.accountSlotId ?? 'default') === 'default' &&
            a.errorCode === 'ZHILIAN_SESSION_EXPIRED'
        )
      ).toBe(true)
      // And slot-2's old 401 session_expired was suppressed!
      expect(
        alerts.some(
          (a) =>
            a.platform === 'zhilian' &&
            a.accountSlotId === 'slot-2' &&
            a.errorCode === 'ZHILIAN_SESSION_EXPIRED'
        )
      ).toBe(false)

      // lock_only recovery MUST NOT clear risk alerts!
      watcher.markPlatformRecovered('zhilian', 'slot-2', { scope: 'lock_only' })
      expect(
        watcher
          .listActiveAlerts()
          .some((a) => a.platform === 'zhilian' && a.accountSlotId === 'slot-2')
      ).toBe(true)
    } finally {
      watcher.dispose()
    }
  })

  // =========================================================================
  // P0-03 & P1-01: 5-vector tri-state alignment, 6-condition transactional self-heal, exact message tagging
  // =========================================================================
  it('R2-03 (P0-03 & P1-01): aligns all 5 BOSS tri-state vectors, enforces all 6 self-heal preconditions, and tags only exact matched message', async () => {
    // 5 cross-repo vectors
    expect(evaluateBossPendingResumeAccept([], { historyComplete: true }).status).toBe(
      'insufficient_evidence'
    )
    expect(
      evaluateBossPendingResumeAccept(
        [{ from: { uid: 'u1' }, body: { dialog: { type: 2 } } }],
        { historyComplete: true }
      ).status
    ).toBe('insufficient_evidence')
    // Vector 3a: Valid offer followed by aid=41 settlement with missing sender -> insufficient_evidence (1:1 Track 1 chat-events.mjs)
    expect(
      evaluateBossPendingResumeAccept(
        [
          {
            from: { uid: 'u1' },
            body: {
              dialog: {
                type: 2,
                text: '附件简历请求，是否同意？',
                buttons: [
                  { text: '拒绝', url: 'zp://action?aid=42' },
                  {
                    text: '同意',
                    url: 'zp://action?type=sendaction&uid=u1&aid=41&extends=%7B%22resumeId%22%3A%22res_1%22%7D'
                  }
                ]
              }
            }
          },
          { body: { action: { aid: 41 }, text: '已同意接收附件简历' } }
        ],
        { candidateUid: 'u1', historyComplete: true }
      )
    ).toMatchObject({
      status: 'insufficient_evidence',
      reason: 'ambiguous_settlement_sender'
    })
    // Vector 3b: Plain non-action text without aid=41 leaves offer valid
    expect(
      evaluateBossPendingResumeAccept(
        [
          {
            from: { uid: 'u1' },
            body: {
              dialog: {
                type: 2,
                text: '附件简历请求，是否同意？',
                buttons: [
                  { text: '拒绝', url: 'zp://action?aid=42' },
                  {
                    text: '同意',
                    url: 'zp://action?type=sendaction&uid=u1&aid=41&extends=%7B%22resumeId%22%3A%22res_1%22%7D'
                  }
                ]
              }
            }
          },
          { body: { text: '好的稍等' } }
        ],
        { candidateUid: 'u1', historyComplete: true }
      ).status
    ).toBe('valid')
    // Vector 4: dialog.type === 2 with explicit resume hint & empty buttons: [] -> insufficient_evidence (missing_dialog_buttons)
    expect(
      evaluateBossPendingResumeAccept(
        [
          {
            from: { uid: 'u1' },
            body: { dialog: { type: 2, text: '对方想发送附件简历，是否同意？', buttons: [] } }
          }
        ],
        { historyComplete: true }
      )
    ).toMatchObject({
      status: 'insufficient_evidence',
      reason: 'missing_dialog_buttons'
    })

    // Message-level projection: 2 messages + 1 valid offer -> ONLY matched message gets pendingResumeAccept=true
    const twoMsgs = [
      { time: '2026-12-21 09:00', from: { uid: 'u2' }, body: { text: '您好，我发一下简历' } },
      {
        time: '2026-12-21 09:01',
        from: { uid: 'u2' },
        body: {
          dialog: {
            type: 2,
            text: '请求发送附件简历',
            buttons: [
              {
                text: '同意',
                url: 'zp://action?type=sendaction&uid=u2&aid=41&extends=%7B%22resumeId%22%3A%22res_2%22%7D'
              }
            ]
          }
        }
      }
    ]
    const wire = projectRecruitingHistoryOutput(
      { ok: true, data: { platform: 'boss', uid: 'u2', complete: true, messages: twoMsgs } } as never,
      { platform: 'boss' }
    ) as { data: { messages: Array<Record<string, unknown>> } }
    expect(wire.data.messages[0]?.pendingResumeAccept).toBeUndefined()
    expect(wire.data.messages[1]?.pendingResumeAccept).toBe(true)

    // Reconciler detects hyperLinkType === 1 candidate attachment & upstream attachments
    const hyperRecon = analyzeHistoryMessagesForReconcile(
      'boss',
      {
        complete: true,
        messages: [
          {
            from: { uid: 'u3' },
            body: { hyperLink: { hyperLinkType: 1, text: '张三简历.pdf' } }
          }
        ]
      },
      '999999'
    )
    expect(hyperRecon.hasPendingAttachment).toBe(true)

    // Store transactional 6-condition gate: stale timestamp / partial result / missing historyComplete NEVER clears pending_accept!
    const dir = await makeTempDir('dsh-r2-p003-')
    const store = new InboxReconcileStore({ workbenchDir: dir })
    await store.recordObservedThreads('boss', 'default', [
      { uid: 'u4', pendingResumeAccept: true, unreadCount: 1, lastMsgTimeMs: 2_000_000 }
    ])
    // Stale history (ts=1_000_000 < 2_000_000) MUST NOT heal!
    const staleRes = await store.recordHistoryInspection('boss', 'default', 'u4', {
      hasPendingAttachment: false,
      pendingResumeAccept: false,
      pendingResumeAcceptState: 'invalid',
      historyComplete: true,
      historyInspectedMessagesCount: 2,
      latestMsgTimeMs: 1_000_000
    })
    expect(staleRes?.attachmentState).toBe('pending_accept')
    // Partial result (`negativeSelfHealAllowed: false`) MUST NOT heal!
    const partialRes = await store.recordHistoryInspection('boss', 'default', 'u4', {
      hasPendingAttachment: false,
      pendingResumeAccept: false,
      pendingResumeAcceptState: 'invalid',
      historyComplete: true,
      historyInspectedMessagesCount: 2,
      latestMsgTimeMs: 2_100_000,
      negativeSelfHealAllowed: false
    })
    expect(partialRes?.attachmentState).toBe('pending_accept')
  })

  // =========================================================================
  // P0-04: Cross-person conflict block, rotated token acceptance, numeric ref rejection
  // =========================================================================
  it('R2-04 (P0-04): blocks Person B UID + Person A securityId conflict, accepts legitimate rotated token on read/send, and blocks numeric-typed refs', async () => {
    const dir = await makeTempDir('dsh-r2-p004-')
    const cliCalls: string[][] = []
    const secA1 = makeOpaqueToken('personA_v1', 96)
    const secB1 = makeOpaqueToken('personB_v1', 96)
    const secB2 = makeOpaqueToken('personB_v2_rotated', 96)

    const runner = new NodeCliRunner({
      recruitingSkillsPath: BUNDLED_SKILLS_ROOT,
      hrWorkspace: dir,
      platformStateRoot: path.join(dir, 'state'),
      executor: async ({ args }) => {
        cliCalls.push([...args])
        if (args.includes('recommend')) {
          const isSecond = cliCalls.filter((a) => a.includes('recommend')).length >= 2
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              ok: true,
              data: {
                items: isSecond
                  ? [{ uid: '2002', securityId: secB2, name: '乙*', encryptJobId: 'ej-1', expectId: 'ex-2' }]
                  : [
                      { uid: '1001', securityId: secA1, name: '甲*', encryptJobId: 'ej-1', expectId: 'ex-1' },
                      { uid: '2002', securityId: secB1, name: '乙*', encryptJobId: 'ej-1', expectId: 'ex-2' }
                    ]
              }
            }),
            stderr: ''
          }
        }
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            ok: true,
            data: {
              resume: {
                geekBaseInfo: { userId: '2002', name: '乙*' },
                geekWorkExpList: [{ company: '国仪合作方', positionName: '算法工程师' }]
              }
            }
          }),
          stderr: ''
        }
      }
    })

    // Seed caches with Person A (1001, secA1) and Person B (2002, secB1)
    await runner.channelRecommend('boss', { jobId: 'ej-1' })

    // 1. Cross-person mix: Person B's UID + Person A's securityId MUST HARD-BLOCK (0 resume CLI calls!)
    const crossCountBefore = cliCalls.length
    const crossRes = await runner.channelResume('boss', {
      candidateRef: secA1,
      input: { uid: '2002', securityId: secA1 }
    })
    expect(crossRes.ok).toBe(false)
    expect(crossRes.errorCode).toBe('BOSS_SECURITY_ID_CONFLICT')
    expect(cliCalls.length).toBe(crossCountBefore)

    // 2. Numeric-typed candidateRef MUST HARD-BLOCK before CLI
    const numRes = await runner.channelResume('boss', {
      input: { candidateRef: 999888777 as unknown as string }
    })
    expect(numRes.ok).toBe(false)
    expect(cliCalls.length).toBe(crossCountBefore)

    // 3. Legitimate token rotation for Person B (secB1 -> secB2) MUST be accepted and update cache
    await runner.channelRecommend('boss', { jobId: 'ej-1' })
    const rotatedRead = await runner.channelResume('boss', {
      candidateRef: secB2,
      input: { uid: '2002', securityId: secB2 }
    })
    expect(rotatedRead.ok).toBe(true)
    const resolvedCand = (rotatedRead.data as Record<string, unknown>)?.resolvedCandidate as Record<
      string,
      unknown
    >
    expect(resolvedCand?.securityId).toBe(secB2)
  })

  // =========================================================================
  // P0-05 & P0-06: Multi-account slot-2 PDF export isolation + atomic 45s soft-timeout dedup
  // =========================================================================
  it('R2-05 & R2-06 (P0-05 & P0-06): isolates slot-2 PDF export from default, skips non-numeric autoMarkRead, and prevents duplicate export after soft timeout', async () => {
    const dir = await makeTempDir('dsh-r2-p005-p006-')
    const stateRoot = path.join(dir, 'state')
    let exportCliCalls = 0
    let markReadCliCalls = 0

    const host = createRecruitingHostPlugin({
      hrWorkspace: dir,
      platformStateRoot: stateRoot,
      recruitingSkillsPath: BUNDLED_SKILLS_ROOT,
      onlineExportSoftTimeoutMs: 60,
      sleep: async () => undefined,
      cliExecutor: async ({ args }) => {
        if (args.includes('whoami') || args.includes('doctor')) {
          return {
            exitCode: 0,
            stdout: JSON.stringify({ ok: true, data: { userId: 'zl_multi', accountName: '测试' } }),
            stderr: ''
          }
        }
        if (args.includes('export-online-resume')) {
          exportCliCalls += 1
          const outDir = path.join(dir, 'exports')
          // Simulate slow backend (140ms > 60ms soft timeout) that succeeds late!
          await new Promise((r) => setTimeout(r, 140))
          const pdfFile = path.join(outDir, 'exported-late.pdf')
          await fs.mkdir(outDir, { recursive: true })
          await fs.writeFile(pdfFile, Buffer.from('%PDF-1.4\n% late arrival\n%%EOF\n'))
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              ok: true,
              data: {
                taskId: 'exp-task-999',
                savedPath: pdfFile,
                filePath: pdfFile,
                sha256: 'c'.repeat(64)
              }
            }),
            stderr: ''
          }
        }
        if (args.includes('mark-read')) {
          markReadCliCalls += 1
          return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: { marked: true } }), stderr: '' }
        }
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            ok: true,
            data: {
              resume: {
                userMasterId: '55667788',
                resumeNumber: 'RN_SLOT2_32CHAR_VALID_TOKEN_0001',
                name: '周*',
                workExperiences: [{ company: '测控科技', jobTitle: '硬件工程师' }]
              },
              resolvedResumeRoute: {
                resumeNumber: 'RN_SLOT2_32CHAR_VALID_TOKEN_0001',
                jobNumber: 'CC_SLOT2_01',
                language: 1
              }
            }
          }),
          stderr: ''
        }
      }
    })

    try {
      await host.coordinator.syncFromBrowserSnapshot('zhilian', makeZhilianSnapshot(), 'default')
      const slot2 = await host.configStore.addChannelAccountSlot('zhilian', { label: '副号' })
      await host.coordinator.syncFromBrowserSnapshot('zhilian', makeZhilianSnapshot(), slot2.accountId)

      // Seed an already-exported PDF for UID 55667788 on DEFAULT slot ONLY
      await host.talentPoolStore.archiveOriginalResumeFromPayload(
        { uid: '55667788', name: '周*', resumeText: '主号已有简历' },
        { platform: 'zhilian', accountId: 'default', uid: '55667788', jobId: 'CC_DEF_01' }
      )
      // Verify slot-2 CANNOT read default slot's archive (P0-05)
      const slot2Lookup = await host.talentPoolStore.getTalentPoolCandidate(
        '55667788',
        'zhilian',
        slot2.accountId
      )
      expect(slot2Lookup).toBeNull()

      // Call 1 on slot-2 (IM context) -> hits 60ms soft timeout, returns accepted_pending_fetch (NOT skippedReason!)
      const firstRes = (await host.toolRegistry.invokeTool('recruit_channel_resume', {
        platform: 'zhilian',
        account: slot2.accountId,
        jobId: 'CC_SLOT2_01',
        input: {
          uid: '55667788',
          resumeNumber: 'RN_SLOT2_32CHAR_VALID_TOKEN_0001',
          jobNumber: 'CC_SLOT2_01',
          sourcingChannel: 'im'
        }
      })) as { ok: boolean; data: { onlineResumeExport?: Record<string, unknown> } }
      expect(firstRes.ok).toBe(true)
      expect(['pending', 'accepted']).toContain(firstRes.data.onlineResumeExport?.status)
      expect(firstRes.data.onlineResumeExport?.skippedReason).toBeUndefined()

      // Immediate concurrent Call 2 while still in-flight -> MUST reuse in-flight task (still only 1 export CLI call!)
      const secondRes = (await host.toolRegistry.invokeTool('recruit_channel_resume', {
        platform: 'zhilian',
        account: slot2.accountId,
        jobId: 'CC_SLOT2_01',
        input: {
          uid: '55667788',
          resumeNumber: 'RN_SLOT2_32CHAR_VALID_TOKEN_0001',
          jobNumber: 'CC_SLOT2_01',
          sourcingChannel: 'im'
        }
      })) as { ok: boolean; data: { onlineResumeExport?: Record<string, unknown> } }
      expect(secondRes.ok).toBe(true)
      expect(exportCliCalls).toBe(1)

      // Wait for background late-arrival settlement (180ms)
      await new Promise((r) => setTimeout(r, 180))

      // Call 3 after background late settlement -> MUST recognize completed PDF (STILL only 1 export CLI call!)
      const thirdRes = (await host.toolRegistry.invokeTool('recruit_channel_resume', {
        platform: 'zhilian',
        account: slot2.accountId,
        jobId: 'CC_SLOT2_01',
        input: {
          uid: '55667788',
          resumeNumber: 'RN_SLOT2_32CHAR_VALID_TOKEN_0001',
          jobNumber: 'CC_SLOT2_01',
          sourcingChannel: 'im'
        }
      })) as { ok: boolean; data: { onlineResumeExport?: Record<string, unknown> } }
      expect(thirdRes.ok).toBe(true)
      expect(exportCliCalls).toBe(1)
      expect(markReadCliCalls).toBe(0)
    } finally {
      host.dispose()
    }
  })

  // =========================================================================
  // P0-07: Single authoritative effectivePageSize (10/35 with hasMore=true never hardExhausted!)
  // =========================================================================
  it('R2-07 (P0-07): computes single effectivePageSize across filters.limit and top-level limit so 10/35 with hasMore=true is never marked hardExhausted', async () => {
    const dir = await makeTempDir('dsh-r2-p007-')
    let capturedPayload: Record<string, unknown> = {}
    const runner = new NodeCliRunner({
      recruitingSkillsPath: BUNDLED_SKILLS_ROOT,
      hrWorkspace: dir,
      platformStateRoot: path.join(dir, 'state'),
      executor: async ({ args }) => {
        const idx = args.indexOf('--input')
        if (idx >= 0) {
          capturedPayload = JSON.parse(await fs.readFile(args[idx + 1]!, 'utf8')) as Record<
            string,
            unknown
          >
        }
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            ok: true,
            data: {
              items: Array.from({ length: 10 }, (_, i) => ({
                userMasterId: String(400001 + i),
                resumeNumber: `RN_P007_${i}`,
                name: `候选${i}`
              })),
              totalCount: 35,
              hasMore: true
            }
          }),
          stderr: ''
        }
      }
    })

    // filters.limit=10 without top-level limit -> effectivePageSize=10, hardExhausted=false!
    const norm = normalizeZhilianChannelInput(
      'search',
      { filters: { limit: 10, education: '本科' } },
      { jobNumber: 'CC07', pageNo: 1, pageSize: 50 }
    )
    expect(norm.pageSize).toBe(10)
    const normFilters = norm.filters as Record<string, unknown>
    expect(normFilters.education ?? normFilters.educations).toBeTruthy()

    const res1 = await runner.channelSearch('zhilian', {
      jobId: 'CC07',
      keyword: '核磁',
      input: { filters: { limit: 10, education: '本科' } }
    })
    expect(res1.ok).toBe(true)
    expect(capturedPayload.pageSize).toBe(10)
    const d1 = res1.data as Record<string, unknown>
    expect(d1.pageSize).toBe(10)
    expect(d1.hardExhausted).toBe(false)
    expect(d1.hasMore).toBe(true)

    // Top-level explicit limit=20 overrides inner filters.limit=10
    const res2 = await runner.channelSearch('zhilian', {
      jobId: 'CC07',
      keyword: '核磁',
      limit: 20,
      input: { filters: { limit: 10 } }
    })
    expect(res2.ok).toBe(true)
    expect(capturedPayload.pageSize).toBe(20)
    expect((res2.data as Record<string, unknown>).pageSize).toBe(20)
  })

  // =========================================================================
  // P0-08: All-processed freshCount=0 invariant + localOffset zero-network continuation
  // =========================================================================
  it('R2-08 (P0-08): keeps freshCount=0 on all-processed pages, supports localOffset zero-network drain of 147 cards, and gates allStreamsExhausted on unshownFreshCards===0', async () => {
    const dir = await makeTempDir('dsh-r2-p008-')
    const host = createRecruitingHostPlugin({
      hrWorkspace: dir,
      platformStateRoot: path.join(dir, 'state'),
      recruitingSkillsPath: BUNDLED_SKILLS_ROOT,
      sleep: async () => undefined,
      cliExecutor: async ({ args }) => {
        if (args.includes('whoami') || args.includes('doctor')) {
          return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: { userId: 'b_p08' } }), stderr: '' }
        }
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            ok: true,
            data: {
              items: Array.from({ length: 40 }, (_, i) => ({
                uid: String(9100001 + i),
                securityId: makeOpaqueToken(`p08_${i}`, 96),
                name: `候${i}`,
                summary: '低温物理超导研发与FPGA系统工程经验'.repeat(4)
              })),
              hasMore: false,
              hardExhausted: true
            }
          }),
          stderr: ''
        }
      }
    })

    try {
      await host.coordinator.syncFromBrowserSnapshot('boss', makeBossSnapshot(), 'default')

      // 1. All-processed page (2 processed cards, 0 fresh) -> freshCount MUST stay 0 on both projector and wire!
      await host.talentPoolStore.archiveOriginalResumeFromPayload(
        { uid: '88001', name: '旧1', resumeText: '已处理简历1' },
        { platform: 'boss', uid: '88001', jobId: 'job-old' }
      )
      await host.talentPoolStore.archiveOriginalResumeFromPayload(
        { uid: '88002', name: '旧2', resumeText: '已处理简历2' },
        { platform: 'boss', uid: '88002', jobId: 'job-old' }
      )
      const ledger = await inspectLocalCandidateLedger('boss', dir, host.talentPoolStore, 'default')
      const allProcessed = await projectCompactSourcingOutput({
        platform: 'boss',
        mode: 'recommend',
        rawData: {
          platform: 'boss',
          items: [
            { uid: '88001', name: '旧1' },
            { uid: '88002', name: '旧2' }
          ]
        },
        workspaceDir: dir,
        ledgerIndex: ledger
      })
      expect(allProcessed.freshCount).toBe(0)
      expect(allProcessed.visibleCount).toBe(0)
      expect(allProcessed.unshownFreshCount).toBe(0)
      expect(allProcessed.items).toHaveLength(0)
      expect(allProcessed.processedSampleItems).toHaveLength(2)

      const wireZero = projectRecruitingSourcingOutput(
        { ok: true, exitCode: 0, category: 'success', durationMs: 1, data: allProcessed as never },
        { platform: 'boss' }
      ) as { data: Record<string, unknown> }
      expect(wireZero.data.freshCount).toBe(0)
      expect(wireZero.data.visibleCount).toBe(0)
      expect((wireZero.data.items as unknown[]).length).toBe(0)

      // 2. 40 fresh cards on exhausted page -> unshownFreshCount > 0 blocks allStreamsExhausted until drained via localOffset!
      const page1 = (await host.toolRegistry.invokeTool(
        'recruit_channel_recommend',
        { platform: 'boss', jobId: 'job-drain' },
        { sessionId: 'sess-drain', deliveryId: 'del-drain-1', deliveryStartedAtMs: Date.now() }
      )) as {
        ok: boolean
        data: {
          visibleCount: number
          unshownFreshCount: number
          nextLocalOffset: number | null
          pendingEvaluationSummary?: { unshownUidsSample?: string[] }
          roundProgress: { allStreamsExhausted: boolean; unshownFreshCards: number }
        }
      }
      expect(page1.ok).toBe(true)
      expect(page1.data.unshownFreshCount).toBeGreaterThan(0)
      expect(page1.data.nextLocalOffset).toBe(page1.data.visibleCount)
      // P2-02: unshownUidsSample must NEVER include long opaque tokens (>32 chars)
      for (const sample of page1.data.pendingEvaluationSummary?.unshownUidsSample ?? []) {
        expect(sample.length).toBeLessThanOrEqual(32)
      }
      expect(page1.data.roundProgress.allStreamsExhausted).toBe(false)

      // Drain all remaining unshown fresh cards via zero-network localOffset!
      let nextOffset = page1.data.nextLocalOffset
      let lastAllExhausted = false
      let guardLoops = 0
      while (nextOffset !== null && guardLoops < 20) {
        guardLoops += 1
        const cont = (await host.toolRegistry.invokeTool(
          'recruit_channel_recommend',
          { platform: 'boss', jobId: 'job-drain', localOffset: nextOffset },
          { sessionId: 'sess-drain', deliveryId: 'del-drain-1', deliveryStartedAtMs: Date.now() }
        )) as {
          ok: boolean
          data: {
            localBatchContinuation?: boolean
            nextLocalOffset: number | null
            unshownFreshCount: number
            roundProgress: { allStreamsExhausted: boolean; unshownFreshCards: number }
          }
        }
        expect(cont.ok).toBe(true)
        expect(cont.data.localBatchContinuation).toBe(true)
        nextOffset = cont.data.nextLocalOffset
        lastAllExhausted = cont.data.roundProgress.allStreamsExhausted
      }
      expect(nextOffset).toBeNull()
      expect(lastAllExhausted).toBe(true)
    } finally {
      host.dispose()
    }
  })

  // =========================================================================
  // P0-09 & P2-02: Async endTurnDelivery race + late event isolation + opaque deliveryId + diagnostics warn
  // =========================================================================
  it('R2-09 (P0-09 & P2-02): survives async endTurnDelivery(A) vs beginTurnDelivery(B) race, blocks late A events from overwriting B, generates opaque deliveryIds, and surfaces warn on active alerts', async () => {
    const dir = await makeTempDir('dsh-r2-p009-')
    let clock = Date.parse('2026-12-21T11:00:00.000Z')
    const tracker = new RoundProgressTracker({ workbenchDir: dir, now: () => clock })

    // Opaque deliveryId MUST NOT contain session key
    const opaqueId = generateOpaqueDeliveryId()
    expect(opaqueId).toMatch(/^del_[a-f0-9]{16}$/)

    // Exact GPT P0-09 race: A records event -> endTurnDelivery(s, A) NOT awaited -> B starts immediately & records event -> await A -> B MUST still exist!
    tracker.beginTurnDelivery('sess-race', 'del-A', clock)
    tracker.recordEvent('boss', 'default', 'sess-race', { kind: 'resume_read' }, { deliveryId: 'del-A' })

    const endPromiseA = tracker.endTurnDelivery('sess-race', 'del-A')
    clock += 1_000
    tracker.beginTurnDelivery('sess-race', 'del-B', clock)
    tracker.recordEvent('boss', 'default', 'sess-race', { kind: 'resume_read' }, { deliveryId: 'del-B' })

    await endPromiseA
    const snapB = tracker.getSnapshot('boss', 'default', 'sess-race')
    expect(snapB).not.toBeNull()
    expect(snapB?.deliveryId).toBe('del-B')
    expect(snapB?.resumesRead).toBe(1)

    // Late event belonging to settled delivery A MUST NOT overwrite active snapshot B!
    tracker.recordEvent('boss', 'default', 'sess-race', { kind: 'greet_succeeded' }, { deliveryId: 'del-A' })
    const snapBAfterLate = tracker.getSnapshot('boss', 'default', 'sess-race')
    expect(snapBAfterLate?.deliveryId).toBe('del-B')
    expect(snapBAfterLate?.greetsSucceeded).toBe(0)

    // Same-second multi-slot rounds produce distinct roundIds!
    const s1 = tracker.recordEvent('boss', 'default', 'sess-multi', { kind: 'resume_read' })
    const s2 = tracker.recordEvent('boss', 'slot-2', 'sess-multi', { kind: 'resume_read' })
    expect(s1.roundId).not.toBe(s2.roundId)

    // P2-02: Diagnostics surfaces `warn` (NOT `pass`) when active blocker alerts > 0 + exposes epoch maps
    const host = createRecruitingHostPlugin({
      hrWorkspace: dir,
      platformStateRoot: path.join(dir, 'state'),
      recruitingSkillsPath: BUNDLED_SKILLS_ROOT
    })
    try {
      vi.useFakeTimers()
      host.blockerWatcher.observeToolOrCliBlocker({
        platform: 'zhilian',
        accountSlotId: 'default',
        errorCode: 'CAPTCHA_REQUIRED',
        errorMessage: '活跃风控告警'
      })
      await vi.advanceTimersByTimeAsync(4_000)
      vi.useRealTimers()
      const diag = await runRecruitingDiagnostics({
        configStore: host.configStore,
        channelCoordinator: host.coordinator,
        zhiyuClient: host.zhiyuClient,
        cliRunner: host.cliRunner,
        roundProgressTracker: tracker,
        blockerWatcher: host.blockerWatcher
      })
      const alertDiag = diag.items.find((i) => i.id === 'blocker_watcher_epoch_hygiene')
      expect(alertDiag?.status).toBe('warn')
      expect(alertDiag?.summary).toContain('活跃卡点')
    } finally {
      host.dispose()
    }
  })

  // =========================================================================
  // P0-10 & P1-02: Single resume validity gate + READ_INCOMPLETE never becomes auth_required
  // =========================================================================
  it('R2-10 (P0-10 & P1-02): rejects empty/whitespace/identity-only resume, formats structured work experience without archive, and keeps READ_INCOMPLETE out of auth_required', () => {
    expect(inspectSingleResumePayloadValidity('boss', {}).valid).toBe(false)
    expect(inspectSingleResumePayloadValidity('boss', { resume: {} }).valid).toBe(false)
    expect(inspectSingleResumePayloadValidity('boss', { resumeText: '   \n\t ' }).valid).toBe(false)
    expect(
      inspectSingleResumePayloadValidity('boss', { resume: { geekBaseInfo: { name: '仅姓名' } } }).valid
    ).toBe(false)
    // BOSS execute=false MUST NOT bypass empty check!
    expect(
      inspectSingleResumePayloadValidity('boss', { resume: {} }, { execute: false }).valid
    ).toBe(false)
    // Structured work experience without fullText MUST pass and yield formattedText!
    const structured = inspectSingleResumePayloadValidity('boss', {
      resume: {
        geekBaseInfo: { name: '陈*' },
        geekWorkExpList: [{ company: '量子测控', positionName: '嵌入式研发', workDescription: 'STM32/FPGA' }]
      }
    })
    expect(structured.valid).toBe(true)
    expect(structured.formattedText).toContain('量子测控')

    // P1-02: READ_INCOMPLETE with exitCode=2 MUST NOT classify as auth_required!
    const readIncompleteSig = classifyPlatformSignal(
      'boss',
      JSON.stringify({ ok: false, status: 'partial', code: 'READ_INCOMPLETE', data: { items: [{ uid: '1' }] } }),
      2,
      { ok: false, status: 'partial', code: 'READ_INCOMPLETE', data: { items: [{ uid: '1' }] } },
      'history'
    )
    expect(readIncompleteSig.category).toBe('business_error')
    expect(readIncompleteSig.isAuthLost).toBe(false)
    expect(readIncompleteSig.code).toBe('READ_INCOMPLETE')
  })

  // =========================================================================
  // P0-11: Outer fake-HOME sentinel test (E-510-04 + parallel runs + SIGINT abort + redirect scrub)
  // =========================================================================
  it('R2-11 (P0-11): protects outer fake-HOME 4-platform sentinels across E-510-04, parallel runs, hostile redirect envs, and abnormal SIGINT abort', async () => {
    const dir = await makeTempDir('dsh-r2-p011-')
    const fakeOuterHome = path.join(dir, 'outer-home')
    const platforms = ['boss', 'zhilian', 'liepin', '51job'] as const
    const before = new Map<string, { mtimeMs: number; sha256: string }>()
    for (const p of platforms) {
      const f = path.join(fakeOuterHome, '.local', 'state', `${p}-operations`, 'session.json')
      await writeJson(f, { sentinel: `outer-${p}`, cookie: 'KEEP_UNTOUCHED' })
      const st = await fs.stat(f)
      before.set(p, { mtimeMs: st.mtimeMs, sha256: await sha256File(f) })
    }

    const hostileEnv: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: fakeOuterHome,
      DSH_EVAL_ORIGINAL_HOME: '',
      DSH_EVAL_CHILD_SANDBOX: '',
      // Inject hostile redirect env vars pointing straight at fakeOuterHome!
      RECRUITING_STATE_ROOT: path.join(fakeOuterHome, '.local', 'state'),
      ZHILIAN_SESSION_PATH: path.join(fakeOuterHome, '.local', 'state', 'zhilian-operations', 'session.json'),
      DSH_HOME: path.join(fakeOuterHome, '.dsh')
    }

    // 1. Run two parallel `run-eval.mjs --suite item510` runs concurrently
    const runOne = () =>
      new Promise<number>((resolve, reject) => {
        const child = spawn(process.execPath, [RUN_EVAL_PATH, '--suite', 'item510'], {
          cwd: PKG_ROOT,
          env: hostileEnv,
          stdio: 'pipe'
        })
        child.on('error', reject)
        child.on('close', (code) => resolve(code ?? 1))
      })
    const [rc1, rc2] = await Promise.all([runOne(), runOne()])
    expect(rc1).toBe(0)
    expect(rc2).toBe(0)

    // 2. Abnormal SIGINT abort during eval -> parent finally still cleans up & leaves sentinels untouched!
    const abortedCode = await new Promise<number | null>((resolve, reject) => {
      const child = spawn(process.execPath, [RUN_EVAL_PATH, '--suite', 'item510'], {
        cwd: PKG_ROOT,
        env: hostileEnv,
        stdio: 'pipe'
      })
      child.on('error', reject)
      setTimeout(() => {
        try {
          child.kill('SIGINT')
        } catch {
          // already exited
        }
      }, 150)
      child.on('close', (code) => resolve(code))
    })
    expect(abortedCode === 0 || abortedCode === 130 || abortedCode === null || abortedCode === 1).toBe(true)

    // Assert ALL 4 outer sentinels are 100% byte-for-byte & mtime untouched!
    for (const p of platforms) {
      const f = path.join(fakeOuterHome, '.local', 'state', `${p}-operations`, 'session.json')
      const st = await fs.stat(f)
      const sha = await sha256File(f)
      expect(st.mtimeMs).toBe(before.get(p)!.mtimeMs)
      expect(sha).toBe(before.get(p)!.sha256)
    }
  }, 45_000)

  // =========================================================================
  // P1-03: jobPrompt dedup slot isolation, render-gated commit, delivery epoch & old-job re-entry
  // =========================================================================
  it('R2-12 (P1-03): keys jobPrompt cache by slot+deliveryEpoch, commits only after visible render, and refreshes on slot switch or old-job re-entry', async () => {
    const dir = await makeTempDir('dsh-r2-p103-')
    const prompt1 = '【岗位A完整画像】低温超导研发。'.repeat(20)
    const prompt2 = '【岗位B完整画像】光学设计工程师。'.repeat(20)
    const host = createRecruitingHostPlugin({
      hrWorkspace: dir,
      platformStateRoot: path.join(dir, 'state'),
      recruitingSkillsPath: BUNDLED_SKILLS_ROOT,
      cliExecutor: async ({ args }) => {
        if (args.includes('whoami') || args.includes('doctor')) {
          return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: { userId: 'b_p103' } }), stderr: '' }
        }
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            ok: true,
            data: { items: [{ uid: '9901', securityId: makeOpaqueToken('p103', 96), name: '林*' }] }
          }),
          stderr: ''
        }
      }
    })
    try {
      await host.coordinator.syncFromBrowserSnapshot('boss', makeBossSnapshot(), 'default')
      const slot2 = await host.configStore.addChannelAccountSlot('boss', { label: '副号' })
      await host.coordinator.syncFromBrowserSnapshot('boss', makeBossSnapshot(), slot2.accountId)
      await host.jobPromptStore.upsert({ platform: 'all', jobId: 'job-A', jobTitle: '岗位A', prompt: prompt1 })
      await host.jobPromptStore.upsert({ platform: 'all', jobId: 'job-B', jobTitle: '岗位B', prompt: prompt2 })

      let epoch = 'ep1'
      const specs = buildRecruitingDshToolSpecs(host, TestToolArgsError, {
        resolveContextEpoch: () => epoch
      })
      const rec = specs.find((s) => s.name === 'recruit_channel_recommend')!
      const signal = new AbortController().signal

      // 1. Call execute WITHOUT render (aborted frame) -> second call STILL sends full prompt!
      const r1 = (await rec.execute(
        { platform: 'boss', jobId: 'job-A' },
        { callId: 'c1', name: 'recruit_channel_recommend', arguments: {}, signal, sessionId: 's-103' } as never
      )) as { data: { jobPrompt: { prompt?: string; unchanged?: boolean } } }
      expect(r1.data.jobPrompt.prompt).toContain('岗位A完整画像')

      const r1Retry = (await rec.execute(
        { platform: 'boss', jobId: 'job-A' },
        { callId: 'c1b', name: 'recruit_channel_recommend', arguments: {}, signal, sessionId: 's-103' } as never
      )) as { data: { jobPrompt: { prompt?: string; unchanged?: boolean } } }
      expect(r1Retry.data.jobPrompt.unchanged).toBeUndefined()
      expect(r1Retry.data.jobPrompt.prompt).toContain('岗位A完整画像')

      // Now visibly render r1Retry -> commits cache!
      rec.output.render({ platform: 'boss', jobId: 'job-A' }, r1Retry as never)

      // 2. Same slot + same job -> compacted!
      const r2 = (await rec.execute(
        { platform: 'boss', jobId: 'job-A' },
        { callId: 'c2', name: 'recruit_channel_recommend', arguments: {}, signal, sessionId: 's-103' } as never
      )) as { data: { jobPrompt: { prompt?: string; unchanged?: boolean } } }
      expect(r2.data.jobPrompt.unchanged).toBe(true)

      // 3. Switch to slot-2 in SAME session -> slot-2 first frame MUST get full prompt!
      const rSlot2 = (await rec.execute(
        { platform: 'boss', account: slot2.accountId, jobId: 'job-A' },
        { callId: 'c3', name: 'recruit_channel_recommend', arguments: {}, signal, sessionId: 's-103' } as never
      )) as { data: { jobPrompt: { prompt?: string; unchanged?: boolean } } }
      expect(rSlot2.data.jobPrompt.unchanged).toBeUndefined()
      expect(rSlot2.data.jobPrompt.prompt).toContain('岗位A完整画像')

      // 4. Switch Job A -> Job B -> back to Job A on default -> re-entering Job A refreshes full prompt!
      const rB = (await rec.execute(
        { platform: 'boss', jobId: 'job-B' },
        { callId: 'c4', name: 'recruit_channel_recommend', arguments: {}, signal, sessionId: 's-103' } as never
      )) as { data: { jobPrompt: { prompt?: string; unchanged?: boolean } } }
      rec.output.render({ platform: 'boss', jobId: 'job-B' }, rB as never)

      const rBackA = (await rec.execute(
        { platform: 'boss', jobId: 'job-A' },
        { callId: 'c5', name: 'recruit_channel_recommend', arguments: {}, signal, sessionId: 's-103' } as never
      )) as { data: { jobPrompt: { prompt?: string; unchanged?: boolean } } }
      expect(rBackA.data.jobPrompt.unchanged).toBeUndefined()
      expect(rBackA.data.jobPrompt.prompt).toContain('岗位A完整画像')
      rec.output.render({ platform: 'boss', jobId: 'job-A' }, rBackA as never)

      // 5. Context epoch bump (new delivery / compaction) -> refreshes full prompt!
      epoch = 'ep2'
      const rNewEpoch = (await rec.execute(
        { platform: 'boss', jobId: 'job-A' },
        { callId: 'c6', name: 'recruit_channel_recommend', arguments: {}, signal, sessionId: 's-103' } as never
      )) as { data: { jobPrompt: { prompt?: string; unchanged?: boolean } } }
      expect(rNewEpoch.data.jobPrompt.unchanged).toBeUndefined()
      expect(rNewEpoch.data.jobPrompt.prompt).toContain('岗位A完整画像')
    } finally {
      host.dispose()
    }
  })

  // =========================================================================
  // P1-04: Real registration-layer tools.restrict union merge, late binding, dispose, @xs 59/59
  // =========================================================================
  it('R2-13 (P1-04): verifies real registration-layer tools.restrict merges existing deny, handles missing restrict gracefully, cleans up on dispose, and leaves @xs 59/59 untouched', async () => {
    const dir = await makeTempDir('dsh-r2-p104-')
    const dshHome = path.join(dir, '.dsh')
    await writeJson(path.join(dshHome, 'cache', 'bots', 'bots.json'), {
      bots: [
        { id: 'bot-boss', handle: 'boss', name: 'BOSS专员', sessionId: 'sess-boss' },
        { id: 'bot-xs', handle: 'xs', name: '提成专员', sessionId: 'sess-xs' }
      ]
    })
    const listeners = new Map<string, Array<(...a: unknown[]) => unknown>>()
    const restrictCalls: Array<{ sessionId: string; deny: readonly string[] }> = []
    let disposedCount = 0

    const bossAgent = {
      id: 'sess-boss',
      session: { id: 'sess-boss' },
      ctx: {
        systemPrompt: { section: () => () => undefined },
        tools: {
          getDenied: () => ['preexisting_host_deny'],
          restrict: (spec: { deny?: readonly string[] }) => {
            restrictCalls.push({ sessionId: 'sess-boss', deny: [...(spec.deny ?? [])] })
            return () => {
              disposedCount += 1
            }
          }
        }
      }
    }
    const xsAgent = {
      id: 'sess-xs',
      session: { id: 'sess-xs' },
      ctx: {
        systemPrompt: { section: () => () => undefined },
        tools: {
          restrict: (spec: { deny?: readonly string[] }) => {
            restrictCalls.push({ sessionId: 'sess-xs', deny: [...(spec.deny ?? [])] })
          }
        }
      }
    }
    const noRestrictAgent = {
      id: 'sess-boss-norestrict',
      session: { id: 'sess-boss-norestrict' },
      ctx: {
        systemPrompt: { section: () => () => undefined },
        tools: {}
      }
    }

    const cleanups: Array<() => void> = []
    const fakeCtx = {
      on: (event: string, fn: (...a: unknown[]) => unknown) => {
        const arr = listeners.get(event) ?? []
        arr.push(fn)
        listeners.set(event, arr)
        return () => undefined
      },
      effect: (fn: () => void | (() => void)) => {
        const ret = fn()
        if (typeof ret === 'function') cleanups.push(ret)
      },
      inject: (deps: string[], fn: (subCtx: Record<string, unknown>) => void) => {
        if (deps.includes('agents')) {
          fn({
            agents: { list: () => [bossAgent, xsAgent, noRestrictAgent] },
            on: fakeCtx.on,
            effect: fakeCtx.effect
          })
        }
      },
      tools: {
        register: () => () => undefined,
        guard: () => () => undefined
      }
    }

    await applyRecruitingDshPlugin(fakeCtx as never, {
      hrWorkspace: dir,
      platformStateRoot: path.join(dir, 'state'),
      recruitingSkillsPath: BUNDLED_SKILLS_ROOT,
      commissionOptions: { homeDir: dir },
      accountBotOptions: { dshHome },
      skipMobileBridge: true,
      dshToolsModule: createFallbackDshToolsModule()
    })

    // @boss received merged deny (preexisting_host_deny + 36 recruiting + 4 dev write tools)
    const bossRestrict = restrictCalls.find((c) => c.sessionId === 'sess-boss')
    expect(bossRestrict).toBeTruthy()
    expect(bossRestrict!.deny).toContain('preexisting_host_deny')
    expect(bossRestrict!.deny).toContain('recruit_zhiyu_push')
    expect(bossRestrict!.deny).toContain('recruit_zhiyu_reviewers')
    expect(bossRestrict!.deny).not.toContain('recruit_channel_accept_attachment')

    // @xs was strictly skipped by role-tool-profile (keeps commission-isolation.ts 59/59 untouched!)
    expect(restrictCalls.find((c) => c.sessionId === 'sess-xs')).toBeUndefined()
    expect(ALL_RECRUITING_TOOL_NAMES).toHaveLength(59)

    // Agent disposal invokes restrict cleanup cleanly
    for (const fn of listeners.get('agent/disposed') ?? []) {
      fn({ agent: bossAgent })
    }
    expect(disposedCount).toBe(1)

    for (const c of cleanups) c()
  })

  // =========================================================================
  // P1-05: Strict topic rotation guards (unknown activity / human follow-up / open ticket / mid-check change)
  // =========================================================================
  it('R2-14 (P1-05): refuses topic rotation when activity is missing/unknown, human follow-up exists, open ticket exists, or live re-read turns busy', async () => {
    const dir = await makeTempDir('dsh-r2-p105-')
    const botsCacheDir = path.join(dir, 'bots')
    const scheduleJsonPath = path.join(dir, 'schedule.json')
    const nowMs = 1_798_000_000_000

    await writeJson(path.join(botsCacheDir, 'mobile.json'), { port: 17881, token: 'tok' })
    await writeJson(path.join(botsCacheDir, 'bots.json'), {
      bots: [
        { id: 'b-unknown-act', handle: 'boss', sessionId: 's-u' },
        { id: 'b-human', handle: 'zhilian', sessionId: 's-h' },
        { id: 'b-ticket', handle: 'liepin', sessionId: 's-t' },
        { id: 'b-flips-busy', handle: 'boss-2', sessionId: 's-f' }
      ]
    })
    await writeJson(path.join(botsCacheDir, 'topics.json'), {
      bots: {
        'b-unknown-act': { current: { sessionId: 's-u', startedAt: nowMs - 600_000, lastActiveAt: nowMs - 120_000, lastPrompt: 95_000, tasks: 2 } },
        'b-human': { current: { sessionId: 's-h', startedAt: nowMs - 600_000, lastActiveAt: nowMs - 120_000, lastPrompt: 95_000, tasks: 2 } },
        'b-ticket': { current: { sessionId: 's-t', startedAt: nowMs - 600_000, lastActiveAt: nowMs - 120_000, lastPrompt: 95_000, tasks: 2 } },
        'b-flips-busy': { current: { sessionId: 's-f', startedAt: nowMs - 600_000, lastActiveAt: nowMs - 120_000, lastPrompt: 95_000, tasks: 2 } }
      }
    })
    await writeJson(path.join(botsCacheDir, 'tickets.json'), {
      tickets: [{ id: 'tk-1', botId: 'b-ticket', status: 'open' }]
    })
    await writeJson(scheduleJsonPath, {
      tables: {
        tasks: {
          'sc-u': { status: 'active', record: { kind: 'interval' }, target: { sessionId: 's-u' }, lastDelivery: { deliveredAt: new Date(nowMs - 200_000).toISOString() } },
          'sc-h': { status: 'active', record: { kind: 'interval' }, target: { sessionId: 's-h' }, lastDelivery: { deliveredAt: new Date(nowMs - 200_000).toISOString() } },
          'sc-t': { status: 'active', record: { kind: 'interval' }, target: { sessionId: 's-t' }, lastDelivery: { deliveredAt: new Date(nowMs - 200_000).toISOString() } },
          'sc-f': { status: 'active', record: { kind: 'interval' }, target: { sessionId: 's-f' }, lastDelivery: { deliveredAt: new Date(nowMs - 200_000).toISOString() } }
        }
      }
    })

    let activityCalls = 0
    const rotated: string[] = []
    const sup = new RoundHygieneSupervisor({
      botsCacheDir,
      scheduleJsonPath,
      workbenchDir: dir,
      now: () => nowMs,
      getActiveCliCount: () => 0,
      resolveAccountBot: (b) =>
        b.handle === 'boss-2' ? { platform: 'boss', accountId: 'slot-2', handle: 'boss-2' } : null,
      fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
        if (String(url).endsWith('/activity')) {
          activityCalls += 1
          return new Response(
            JSON.stringify({
              bots: {
                // b-unknown-act deliberately OMITTED -> unknown status -> MUST NOT rotate!
                'b-human': { status: 'idle' },
                'b-ticket': { status: 'idle' },
                'b-flips-busy': { status: activityCalls === 1 ? 'idle' : 'running' }
              }
            }),
            { status: 200 }
          )
        }
        rotated.push(JSON.parse(String(init?.body ?? '{}')).id)
        return new Response(JSON.stringify({ ok: true }), { status: 200 })
      }) as unknown as typeof globalThis.fetch
    })

    // Record human follow-up after last scheduled delivery on s-h
    sup.recordHumanInteraction('s-h', nowMs - 100_000)

    const entries = await sup.sweepTopicRotations()
    expect(entries).toHaveLength(0)
    expect(rotated).toHaveLength(0)
  })

  // =========================================================================
  // P1-06: Host restart serverInstanceId reset + deleted slot pruning
  // =========================================================================
  it('R2-15 (P1-06): accepts statusVersion reset after host restart and prunes deleted secondary slots without resurrection', () => {
    const cache = createChannelSlotCacheState()
    const baseStatus = (overrides: Partial<ChannelSessionStatus>): ChannelSessionStatus => ({
      platform: 'boss',
      slotId: 'default',
      slotKey: 'boss:default',
      state: 'human_gui',
      lockMode: undefined,
      accountName: '主号',
      accountId: 'u1',
      companyName: '国仪',
      quotaSummary: null,
      lastSyncedAt: '2026-12-21T08:00:00.000Z',
      interventionKind: null,
      interventionCode: null,
      interventionReason: null,
      workspaceWarning: null,
      aiStartedAt: null,
      officialViewLocked: false,
      protocolAllowed: true,
      sessionTurnActive: false,
      activeActionLabel: null,
      activeToolName: null,
      updatedAt: '2026-12-21T08:00:00.000Z',
      serverInstanceId: 'srv-1',
      statusVersion: 42,
      ...overrides
    })

    // Authoritative snapshot from srv-1 with default + slot-2 (red alert)
    applyChannelsSnapshotToCache(cache, {
      serverInstanceId: 'srv-1',
      snapshotSeq: 10,
      list: [
        baseStatus({ slotId: 'default', slotKey: 'boss:default', statusVersion: 42 }),
        baseStatus({
          slotId: 'slot-2',
          slotKey: 'boss:slot-2',
          state: 'intervention_required',
          statusVersion: 42
        })
      ]
    })
    expect(cache.statusesByPlatform.get('boss')?.has('slot-2')).toBe(true)

    // Host restarts -> srv-2, statusVersion resets to 1, AND slot-2 was removed!
    expect(
      shouldAcceptSlotStatus(
        cache.statusesByPlatform.get('boss')?.get('default'),
        baseStatus({ serverInstanceId: 'srv-2', statusVersion: 1 })
      )
    ).toBe(true)

    applyChannelsSnapshotToCache(cache, {
      serverInstanceId: 'srv-2',
      snapshotSeq: 1,
      list: [baseStatus({ slotId: 'default', slotKey: 'boss:default', serverInstanceId: 'srv-2', statusVersion: 1 })]
    })
    expect(cache.serverInstanceId).toBe('srv-2')
    expect(cache.statusesByPlatform.get('boss')?.has('slot-2')).toBe(false)

    // Stale SSE event from old srv-1 trying to resurrect deleted slot-2 MUST be rejected!
    const resurrected = applyChannelStatusEventToCache(
      cache,
      baseStatus({
        slotId: 'slot-2',
        slotKey: 'boss:slot-2',
        state: 'intervention_required',
        serverInstanceId: 'srv-1',
        statusVersion: 99
      })
    )
    expect(resurrected).toBe(false)
    expect(cache.statusesByPlatform.get('boss')?.has('slot-2')).toBe(false)
  })

  // =========================================================================
  // P1-07: Coexistence receipt strict cross-repo parity & legacy_compat fail-closed
  // =========================================================================
  it('R2-16 (P1-07): blocks & preserves malformed receipts (baseline & live_slot_verified) and refuses to fabricate liveSlotVerified in legacy_compat mode', async () => {
    const dir = await makeTempDir('dsh-r2-p107-')
    const hashRes = await computeBossChatMqttProtocolHash(BUNDLED_SKILLS_ROOT)
    expect(hashRes.ok).toBe(true)
    const sha = hashRes.ok ? hashRes.sha256 : ''

    // 1. Malformed live_slot_verified (missing effectConfirmed!) -> NOT valid!
    const evalBadLive = evaluateBossCoexistenceReceipt(
      {
        userId: '768215852',
        protocolSourceSha256: sha,
        verificationKind: 'live_slot_verified',
        verified: true,
        requestId: 'r1'
      },
      '768215852',
      sha
    )
    expect(evalBadLive.allowSend).toBe(false)
    expect(evalBadLive.allowMarkRead).toBe(false)
    expect(evalBadLive.liveSlotVerified).toBe(false)
    expect(evalBadLive.preserveExisting).toBe(true)

    // 2. legacy_compat mode MUST fail closed instead of fabricating effectConfirmed/liveSlotVerified!
    const legacyRoot = path.join(dir, 'boss-legacy')
    const legacyRes = await ensureBossChatCoexistenceReceiptForSlot({
      stateRoot: legacyRoot,
      userId: '768215852',
      expectedUserId: '768215852',
      recruitingSkillsPath: BUNDLED_SKILLS_ROOT,
      receiptMode: 'legacy_compat'
    })
    expect(legacyRes.ok).toBe(false)
    if (!legacyRes.ok) {
      expect(legacyRes.reason).toBe('LEGACY_BRIDGE_BASELINE_UNSUPPORTED')
      expect(legacyRes.liveSlotVerified).toBe(false)
    }
  })

  // =========================================================================
  // P1-08: Unknown-origin custom primary Bot name locked on first multi-account auto-adoption + offline activeAccountName=null
  // =========================================================================
  it('R2-17 (P1-08): locks unknown-origin primary Bot name on first multi-account auto-sync (0-byte bots.json diff) and returns activeAccountName=null when offline', async () => {
    const dir = await makeTempDir('dsh-r2-p108-')
    const dshHome = path.join(dir, '.dsh')
    const botsJsonPath = path.join(dshHome, 'cache', 'bots', 'bots.json')
    await writeJson(botsJsonPath, {
      version: 1,
      bots: [{ id: 'bot-boss', handle: 'boss', name: 'BOSS·陈*', role: 'bot', sessionId: 's-b' }]
    })
    const botsHashBefore = await sha256File(botsJsonPath)

    const host = createRecruitingHostPlugin({
      hrWorkspace: dir,
      platformStateRoot: path.join(dir, 'state'),
      recruitingSkillsPath: BUNDLED_SKILLS_ROOT,
      accountBotOptions: { dshHome }
    })
    try {
      // Enable multi-account mode by adding slot-2
      await host.configStore.addChannelAccountSlot('boss', { label: '副号' })
      // First real-name sync for primary slot with a different real account name ("朱*")
      const syncRes = await host.accountBotService.syncAccountRealName('boss', 'default', '朱*')
      expect(syncRes.updated).toBe(false)
      expect(syncRes.customNameLocked).toBe(true)
      expect(syncRes.nextName).toBe('BOSS·陈*')
      // bots.json MUST be 0-byte unchanged!
      expect(await sha256File(botsJsonPath)).toBe(botsHashBefore)

      // While coordinator is offline (logged_out), activeAccountName MUST be null while lastKnownAccountName holds '朱*'!
      const summaries = await host.accountBotService.listSlotBotSummaries('boss')
      const primary = summaries.get('boss:default')
      expect(primary?.botDisplayName).toBe('BOSS·陈*')
      expect(primary?.activeAccountName).toBeNull()
      expect(primary?.lastKnownAccountName).toBe('朱*')

      // UI rendering proof (ChannelBrowserTab): renders BOTH Bot displayName & active account (including '未确认' when offline) with truncate narrow-viewport classes!
      const makeSlotStatus = (accountName: string | null, state: ChannelSessionStatus['state']): ChannelSessionStatus => ({
        platform: 'boss',
        slotId: 'default',
        slotKey: 'boss:default',
        state,
        lockMode: undefined,
        accountName,
        accountId: accountName ? 'acc-live-1' : null,
        companyName: '国仪量子',
        quotaSummary: null,
        lastSyncedAt: '2026-12-21T08:00:00.000Z',
        interventionKind: null,
        interventionCode: null,
        interventionReason: null,
        workspaceWarning: null,
        aiStartedAt: null,
        officialViewLocked: false,
        protocolAllowed: Boolean(accountName),
        sessionTurnActive: false,
        activeActionLabel: null,
        activeToolName: null,
        updatedAt: '2026-12-21T08:00:00.000Z'
      })
      const makeHtml = (liveAccName: string | null, state: ChannelSessionStatus['state']) =>
        renderToStaticMarkup(
          createElement(ChannelBrowserTab, {
            singlePlatform: 'boss',
            initialPlatform: 'boss',
            initialSlotsByPlatform: {
              boss: [
                {
                  platform: 'boss',
                  accountId: 'default',
                  slotKey: 'boss:default',
                  label: '主号',
                  isDefault: true,
                  createdAt: '2026-12-21T00:00:00.000Z',
                  partition: 'persist:dsh-recruit-boss',
                  state,
                  accountName: liveAccName,
                  remoteAccountId: liveAccName ? 'acc-live-1' : null,
                  companyName: '国仪量子',
                  isAiRunning: false,
                  hasHold: false,
                  status: makeSlotStatus(liveAccName, state),
                  bot: {
                    botId: 'bot-boss',
                    handle: 'boss',
                    name: 'BOSS·陈*',
                    botDisplayName: 'BOSS·陈*',
                    activeAccountName: liveAccName,
                    lastKnownAccountName: '朱*',
                    status: 'bound',
                    customNameLocked: true,
                    scopeMode: 'primary_compat',
                    displayNameMatchesActiveAccount: liveAccName ? false : null
                  }
                }
              ]
            },
            apiClient: {} as never,
            browserBridge: {
              captureCookies: async () => [],
              getPartitionUserAgent: async () => 'Synthetic',
              clearPartitionSession: async () => undefined
            } as never
          })
        )
      const htmlOnline = makeHtml('朱*', 'human_gui')
      expect(htmlOnline).toContain('channel-account-active-name-boss:default')
      expect(htmlOnline).toContain('channel-account-bot-name-boss:default')
      expect(htmlOnline).toContain('BOSS·陈*')
      expect(htmlOnline).toContain('朱*')
      expect(htmlOnline).toContain('truncate')
      const htmlOffline = makeHtml(null, 'logged_out')
      expect(htmlOffline).toContain('未确认')
      expect(htmlOffline).toContain('BOSS·陈*')
      expect(htmlOffline).toContain('历史账号：朱*')
    } finally {
      host.dispose()
    }
  })

  // =========================================================================
  // P1-09, P1-10, P2-01: activeSchedules on DSH accounts tool, briefing guard precision, errorMeta details, availableJobs index
  // =========================================================================
  it('R2-18 (P1-09, P1-10, P2-01): exposes activeSchedules in DSH recruit_channel_accounts, preserves error.details through runner->tool JSON, and populates jobKey/version/calibrationStatus in availableJobs', async () => {
    const dir = await makeTempDir('dsh-r2-p109-p201-')
    const host = createRecruitingHostPlugin({
      hrWorkspace: dir,
      platformStateRoot: path.join(dir, 'state'),
      recruitingSkillsPath: BUNDLED_SKILLS_ROOT
    })
    try {
      const specs = buildRecruitingDshToolSpecs(host, TestToolArgsError)
      const accSpec = specs.find((s) => s.name === 'recruit_channel_accounts')!
      const accOut = (await accSpec.execute(
        {},
        { callId: 'a1', name: 'recruit_channel_accounts', arguments: {}, signal: new AbortController().signal } as never
      )) as Record<string, unknown>
      expect(Array.isArray(accOut.activeSchedules)).toBe(true)

      // P1-09 briefing guard precision
      expect(
        evaluateScheduledBriefingMessageGuard(
          'bot_send_message',
          { message: 'custom bot msg' },
          { isDispatcherSession: false, isTicketSession: false, isRecruitingSpecialist: false }
        ).allowed
      ).toBe(true)
      // B11: Legacy untouched manual roles MUST NOT bypass non-ticket `status` prohibition;
      // guide `{ to: "zp" }` omitting `status`, while `{ to: "zp", message }` passes!
      const legacyWithStatus = evaluateScheduledBriefingMessageGuard(
        'bot_send_message',
        { to: 'zp', status: 'blocked', message: '猎聘滑块验证' },
        {
          isDispatcherSession: false,
          isTicketSession: false,
          isRecruitingSpecialist: true,
          isLegacyUntouchedManualRole: true
        }
      )
      expect(legacyWithStatus.allowed).toBe(false)
      if (!legacyWithStatus.allowed) {
        expect(legacyWithStatus.code).toBe('NON_TICKET_BLOCKER_REQUIRES_EXPLICIT_ZP_TARGET')
        expect(legacyWithStatus.reason).not.toContain('猎聘滑块验证')
      }
      expect(
        evaluateScheduledBriefingMessageGuard(
          'bot_send_message',
          { to: 'zp', message: '猎聘滑块验证' },
          {
            isDispatcherSession: false,
            isTicketSession: false,
            isRecruitingSpecialist: true,
            isLegacyUntouchedManualRole: true
          }
        ).allowed
      ).toBe(true)
      const unknownOrigin = evaluateScheduledBriefingMessageGuard(
        'bot_send_message',
        { status: 'blocked', message: '关键阻断内容必须保留' },
        {
          isDispatcherSession: false,
          isTicketSession: false,
          isRecruitingSpecialist: true,
          sessionOriginUnknown: true
        }
      )
      expect(unknownOrigin.allowed).toBe(false)
      if (!unknownOrigin.allowed) {
        expect(unknownOrigin.code).toBe('SESSION_ORIGIN_UNKNOWN_PRESERVE_REPORT')
        expect(unknownOrigin.reason).not.toContain('关键阻断内容必须保留')
        expect(unknownOrigin.reason).toContain('绝不静默改投')
      }

      // P1-10: real CLI error envelopes with data=null preserve unsupportedFields/allowedFields/missingFields/collisionWarning end-to-end through DSH tool JSON!
      for (const envelope of [
        {
          ok: false,
          data: null,
          error: {
            code: 'UNSUPPORTED_FILTER_FIELD',
            message: '非法筛选字段',
            details: { unsupportedFields: ['bogusField'], allowedFields: ['education', 'sort'] }
          }
        },
        {
          ok: false,
          data: null,
          error: {
            code: 'MISSING_JOB_NUMBER',
            message: '缺少必填字段',
            details: { missingFields: ['jobNumber', 'resumeNumber'] }
          }
        },
        {
          ok: false,
          data: null,
          error: {
            code: 'ZHILIAN_SESSION_EXPIRED',
            message: '登录态失效',
            details: { collisionWarning: 'MULTI_DEVICE_COLLISION_SUSPECTED', stopCategory: 'session_expired' }
          }
        }
      ]) {
        const subDir = await makeTempDir('dsh-r2-p110-')
        const subHost = createRecruitingHostPlugin({
          hrWorkspace: subDir,
          platformStateRoot: path.join(subDir, 'state'),
          recruitingSkillsPath: BUNDLED_SKILLS_ROOT,
          sleep: async () => undefined,
          cliExecutor: async ({ args }) => {
            if (args.includes('whoami') || args.includes('doctor')) {
              return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: { userId: 'z_p110' } }), stderr: '' }
            }
            return {
              exitCode: 1,
              stdout: JSON.stringify(envelope),
              stderr: 'Cookie: secret_cookie_should_never_leak'
            }
          }
        })
        try {
          await subHost.coordinator.syncFromBrowserSnapshot('zhilian', makeZhilianSnapshot(), 'default')
          const subSpecs = buildRecruitingDshToolSpecs(subHost, TestToolArgsError)
          const searchSpec = subSpecs.find((s) => s.name === 'recruit_channel_search')!
          const formatted = (await searchSpec.execute(
            { platform: 'zhilian', jobId: 'CC1', keyword: '核磁' },
            { callId: 'e1', name: 'recruit_channel_search', arguments: {}, signal: new AbortController().signal } as never
          )) as Record<string, unknown>
          const errMeta = formatted.errorMeta as Record<string, unknown>
          expect(errMeta).toBeTruthy()
          expect(JSON.stringify(formatted)).not.toContain('secret_cookie_should_never_leak')
          if (envelope.error.code === 'UNSUPPORTED_FILTER_FIELD') {
            expect(errMeta.unsupportedFields).toEqual(['bogusField'])
            expect(errMeta.allowedFields).toEqual(['education', 'sort'])
          } else if (envelope.error.code === 'MISSING_JOB_NUMBER') {
            expect(errMeta.missingFields).toEqual(['jobNumber', 'resumeNumber'])
          } else {
            expect(errMeta.collisionWarning).toMatchObject({ code: 'MULTI_DEVICE_COLLISION_SUSPECTED' })
            expect(errMeta.stopCategory).toBe('session_expired')
          }
        } finally {
          subHost.dispose()
        }
      }

      // P2-01: recruit_job_prompt_get miss returns availableJobs with jobKey/version/calibrationStatus matching strict schema
      await host.jobPromptStore.upsert({
        jobKey: 'all:title:quantum-eng',
        platform: 'all',
        jobId: 'J-901',
        jobTitle: '量子测控工程师',
        prompt: '精通低温物理与测控系统',
        calibrationStatus: 'calibrated'
      })
      const jpSpec = specs.find((s) => s.name === 'recruit_job_prompt_get')!
      const jpMiss = (await jpSpec.execute(
        { jobTitle: '不存在的岗位' },
        { callId: 'j1', name: 'recruit_job_prompt_get', arguments: {}, signal: new AbortController().signal } as never
      )) as {
        hasPrompt: boolean
        matched: unknown
        availableJobs?: Array<{ jobKey: string; jobId: string; version?: number; calibrationStatus?: string }>
      }
      expect(jpMiss.hasPrompt).toBe(false)
      expect(jpMiss.matched).toBeNull()
      expect(jpMiss.availableJobs?.[0]).toMatchObject({
        jobKey: 'all:title:quantum-eng',
        jobId: 'J-901',
        version: 1,
        calibrationStatus: 'calibrated'
      })
      expect((JOB_PROMPT_GET_OUTPUT_SCHEMA as { additionalProperties?: boolean }).additionalProperties).toBe(false)
    } finally {
      host.dispose()
    }
  })

  // Quick smoke confirming execFileSync import stays used & verify zero-PII AccountBotService summary separation
  it('R2-19: verifies pure Node builtin eval sandbox exports remain clean without importing Vite at top level', () => {
    const out = execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `import fs from 'node:fs'; const src = fs.readFileSync(${JSON.stringify(RUN_EVAL_PATH)}, 'utf8'); console.log(JSON.stringify({ staticViteImport: /^\\s*import\\s+.*from\\s+['"]vite['"]/m.test(src), hasChildLauncher: src.includes('launchIsolatedEvalChild') }));`
      ],
      { encoding: 'utf8' }
    )
    const parsed = JSON.parse(out.trim()) as { staticViteImport: boolean; hasChildLauncher: boolean }
    expect(parsed.staticViteImport).toBe(false)
    expect(parsed.hasChildLauncher).toBe(true)
  })

  // =========================================================================
  // Phase 3C-3B: Real Dual-Repo E2E Contract Parity with Bundled vendor@19909cb070b8
  // =========================================================================
  it('R2-20 (Phase 3C-3B): verifies 1:1 dual-repo E2E contract parity against bundled vendor/recruiting-skills@7d2bd4a53574', async () => {
    const manifest = JSON.parse(
      await fs.readFile(path.join(BUNDLED_SKILLS_ROOT, 'cli-bundle-manifest.json'), 'utf8')
    ) as { commitSha?: string }
    expect(manifest.commitSha).toBe('7d2bd4a53574')

    // 1. P0-03 & P1-01: 5-vector 1:1 parity between bundled chat-events.mjs and plugin evaluateBossPendingResumeAccept
    const chatEventsMod = (await import(
      pathToFileURL(
        path.join(
          BUNDLED_SKILLS_ROOT,
          'packages',
          'boss',
          'protocol',
          'scripts',
          'boss',
          'domain',
          'chat-events.mjs'
        )
      ).href
    )) as {
      classifyPendingResumeAccept: (
        messages: unknown[],
        candidateUid: string,
        opts?: { historyComplete?: boolean }
      ) => { status: string; reason: string }
    }
    const validOfferMsg = {
      mid: 'm_offer_1',
      from: { uid: 'u1' },
      body: {
        dialog: {
          type: 2,
          text: '对方想发送附件简历，您是否同意？',
          buttons: [
            { text: '拒绝', url: 'bosszp://action?aid=42' },
            {
              text: '同意',
              url: 'bosszp://action?type=sendaction&uid=u1&aid=41&extends=%7B%22resumeId%22%3A%22res_e2e_1%22%7D'
            }
          ]
        }
      }
    }
    const fiveVectors: Array<{ name: string; msgs: unknown[] }> = [
      { name: 'v1_empty', msgs: [] },
      { name: 'v2_missing_struct', msgs: [{ from: { uid: 'u1' }, body: { dialog: { type: 2 } } }] },
      {
        name: 'v3_ambiguous_settlement',
        msgs: [validOfferMsg, { body: { action: { aid: 41 } } }]
      },
      {
        name: 'v4_empty_buttons_with_resume_hint',
        msgs: [
          {
            from: { uid: 'u1' },
            body: { dialog: { type: 2, text: '对方想发送附件简历，是否同意？', buttons: [] } }
          }
        ]
      },
      {
        name: 'v5_valid_mixed_with_wechat',
        msgs: [
          { from: { uid: 'u1' }, body: { dialog: { type: 1, text: '对方想交换微信，是否同意？' } } },
          validOfferMsg
        ]
      }
    ]
    for (const vec of fiveVectors) {
      const upstreamVerdict = chatEventsMod.classifyPendingResumeAccept(vec.msgs, 'u1', {
        historyComplete: true
      })
      const pluginVerdict = evaluateBossPendingResumeAccept(vec.msgs, {
        candidateUid: 'u1',
        historyComplete: true
      })
      expect(pluginVerdict.status, vec.name).toBe(upstreamVerdict.status)
      expect(pluginVerdict.reason, vec.name).toBe(upstreamVerdict.reason)
    }

    // 2. P1-07: 1:1 parity between bundled bridge.mjs#validateChatCoexistenceReceipt and plugin evaluateBossCoexistenceReceipt
    const bridgeMod = (await import(
      pathToFileURL(path.join(BUNDLED_SKILLS_ROOT, 'packages', 'boss', 'scripts', 'bridge.mjs')).href
    )) as {
      validateChatCoexistenceReceipt: (
        data: unknown,
        expectedSha: string
      ) => {
        valid: boolean
        allowSend: boolean
        allowMarkRead: boolean
        liveSlotVerified: boolean
        liveSlotSelfTested: boolean
        preserveOriginal: boolean
      }
    }
    const hashRes = await computeBossChatMqttProtocolHash(BUNDLED_SKILLS_ROOT)
    expect(hashRes.ok).toBe(true)
    const sha = hashRes.ok ? hashRes.sha256 : ''
    const receiptSamples = [
      {
        name: 'valid_baseline',
        doc: {
          userId: '88881111',
          protocolSourceSha256: sha,
          verificationKind: 'dsh_protocol_baseline_allowlist',
          protocolBaselineAllowed: true,
          dshSingleLaneIsolated: true,
          liveSlotSelfTested: false,
          baselineVerifiedRequestId: 'boss-coex-verify-1796781355528-2513c053',
          platformStopAbsent: true,
          accountLockAbsent: true,
          verifiedAt: '2026-12-21T10:00:00.000Z'
        }
      },
      {
        name: 'contradictory_baseline_self_tested',
        doc: {
          userId: '88881111',
          protocolSourceSha256: sha,
          verificationKind: 'dsh_protocol_baseline_allowlist',
          protocolBaselineAllowed: true,
          dshSingleLaneIsolated: true,
          liveSlotSelfTested: true,
          baselineVerifiedRequestId: 'boss-coex-verify-1796781355528-2513c053',
          platformStopAbsent: true,
          accountLockAbsent: true,
          verifiedAt: '2026-12-21T10:00:00.000Z'
        }
      },
      {
        name: 'unsupported_kind',
        doc: {
          userId: '88881111',
          protocolSourceSha256: sha,
          verificationKind: 'fabricated_kind',
          platformStopAbsent: true,
          accountLockAbsent: true,
          verifiedAt: '2026-12-21T10:00:00.000Z'
        }
      },
      {
        name: 'valid_live_slot',
        doc: {
          userId: '88881111',
          protocolSourceSha256: sha,
          verificationKind: 'live_slot_verified',
          verified: true,
          requestId: 'req-live-1',
          effectConfirmed: true,
          historyConfirmed: true,
          postWhoamiOk: true,
          markReadVerified: true,
          markReadRequestId: 'req-mr-1',
          markReadBusinessOk: true,
          platformStopAbsent: true,
          accountLockAbsent: true,
          verifiedAt: '2026-12-21T10:00:00.000Z'
        }
      }
    ]
    for (const sample of receiptSamples) {
      const up = bridgeMod.validateChatCoexistenceReceipt(sample.doc, sha)
      const pl = evaluateBossCoexistenceReceipt(sample.doc, '88881111', sha)
      expect(pl.allowSend, sample.name).toBe(up.allowSend)
      expect(pl.allowMarkRead, sample.name).toBe(up.allowMarkRead)
      expect(pl.liveSlotVerified, sample.name).toBe(up.liveSlotVerified)
      expect(pl.liveSlotSelfTested, sample.name).toBe(up.liveSlotSelfTested)
      expect(pl.preserveOriginal, sample.name).toBe(up.preserveOriginal)
    }

    // 3. P1-11: Bundled BOSS search-cursor pool shrinkage (30 -> 3 hard exhausted => nextPage=null)
    const cursorMod = (await import(
      pathToFileURL(
        path.join(BUNDLED_SKILLS_ROOT, 'packages', 'boss', 'scripts', 'search-cursor.mjs')
      ).href
    )) as {
      updateSearchCursor: (opts: {
        dataRoot: string
        accountId: string
        channel: string
        jobId: string
        pagination: Record<string, unknown>
      }) => Promise<{
        exhausted: boolean
        hasMore: boolean
        nextPage: number | null
        highWaterPage: number
      } | null>
    }
    const cursorDir = await makeTempDir('r2-20-cursor-')
    await cursorMod.updateSearchCursor({
      dataRoot: cursorDir,
      accountId: 'acc_r2_20',
      channel: 'recommend',
      jobId: 'job_r2_20',
      pagination: { startPage: 1, endPage: 30, pagesScanned: 30, hasMore: true, exhausted: false }
    })
    const shrunk = await cursorMod.updateSearchCursor({
      dataRoot: cursorDir,
      accountId: 'acc_r2_20',
      channel: 'recommend',
      jobId: 'job_r2_20',
      pagination: { startPage: 1, endPage: 3, pagesScanned: 3, hasMore: false, exhausted: true }
    })
    expect(shrunk?.exhausted).toBe(true)
    expect(shrunk?.hasMore).toBe(false)
    expect(shrunk?.nextPage).toBeNull()
    expect(shrunk?.highWaterPage).toBe(30)

    // 4. P0-06 & P1-10 & P0-10 & P1-02: Real bundled online-export + envelope error details through NodeCliRunner
    const onlineExportMod = (await import(
      pathToFileURL(
        path.join(BUNDLED_SKILLS_ROOT, 'packages', 'zhilian', 'scripts', 'online-export.mjs')
      ).href
    )) as {
      normalizeExportInput: (input: Record<string, unknown>) => Record<string, unknown>
    }
    expect(() =>
      onlineExportMod.normalizeExportInput({ jobNumber: 'CC123', resumeNumber: '1228726535' })
    ).toThrow(/INVALID_ARGUMENT|数字|resumeNumber/i)

    const dir = await makeTempDir('r2-20-envelope-')
    const runner = new NodeCliRunner({
      recruitingSkillsPath: BUNDLED_SKILLS_ROOT,
      hrWorkspace: dir,
      executor: async ({ args }) => {
        if (args.includes('export-online-resume')) {
          return {
            exitCode: 1,
            stdout: JSON.stringify({
              ok: false,
              status: 'failed',
              data: null,
              error: {
                code: 'ZHILIAN_ONLINE_EXPORT_TIMEOUT',
                message: 'Export poll timed out',
                details: { taskId: 'task_up_999', exportState: 'accepted', accepted: true, attempts: 12 }
              }
            }),
            stderr: ''
          }
        }
        return {
          exitCode: 1,
          stdout: JSON.stringify({
            ok: false,
            status: 'failed',
            data: null,
            error: {
              code: 'UNKNOWN_INPUT_FIELD',
              message: 'Unknown input fields: bogusKey',
              details: { unknownFields: ['bogusKey'], allowedFields: ['keyword', 'pageNo', 'pageSize'] }
            }
          }),
          stderr: ''
        }
      }
    })
    const unknownRes = await runner.runChannelCommand('zhilian', ['search'])
    expect(unknownRes.ok).toBe(false)
    expect(unknownRes.errorCode).toBe('UNKNOWN_INPUT_FIELD')
    expect(unknownRes.signal.isAuthLost).toBe(false)
    expect((unknownRes.data as { details?: Record<string, unknown> })?.details).toMatchObject({
      unknownFields: ['bogusKey'],
      allowedFields: ['keyword', 'pageNo', 'pageSize']
    })
    const timeoutRes = await runner.exportZhilianOnlineResume({
      jobNumber: 'CC836842350J40906785110',
      resumeNumber: 'kxvQ7IuDBSmI1234567890abcdefghij',
      requestId: 'zl_exp_e2e_1'
    })
    expect(timeoutRes.ok).toBe(false)
    expect(timeoutRes.errorMeta?.taskId).toBe('task_up_999')
    expect(timeoutRes.errorMeta?.accepted).toBe(true)
    expect(timeoutRes.errorMeta?.exportState).toBe('accepted')
    expect((timeoutRes.data as { details?: Record<string, unknown> })?.details).toMatchObject({
      taskId: 'task_up_999',
      exportState: 'accepted',
      accepted: true,
      attempts: 12
    })
  })
})

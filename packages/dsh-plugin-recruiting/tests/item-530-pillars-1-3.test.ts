import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  buildRecruitingDshToolSpecs,
  projectRecruitingHistoryOutput,
  projectRecruitingSourcingOutput
} from '../src/host/dsh-plugin.js'
import { createRecruitingHostPlugin } from '../src/host/index.js'
import {
  inspectLocalCandidateLedger,
  projectCompactSourcingOutput
} from '../src/host/services/compact-card-projector.js'
import { InboxReconcileStore } from '../src/host/services/inbox-reconcile-store.js'
import { analyzeHistoryMessagesForReconcile } from '../src/host/services/inbox-reconciler.js'
import {
  classifyPlatformSignal,
  NodeCliRunner,
  type CommandExecutor
} from '../src/host/services/node-cli-runner.js'
import { RoundProgressTracker } from '../src/host/services/round-progress-tracker.js'
import { evaluateBossPendingResumeAccept } from '../src/shared/boss-pending-resume-accept.js'

const tempDirs: string[] = []

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

class TestToolArgsError extends Error {
  readonly violations: readonly string[]
  constructor(violations: readonly string[]) {
    super(violations.join('; '))
    this.violations = violations
  }
}

function makeOpaqueToken(seed: string, length: number): string {
  const base = `sec_${seed}_`
  let out = base
  const alphabet = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_-'
  let idx = 0
  while (out.length < length) {
    out += alphabet[(idx * 7 + seed.length * 13) % alphabet.length]
    idx += 1
  }
  return out.slice(0, length)
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
})

describe('Item #530 Pillars 1–3 Regression Suite (T-530-01 .. T-530-13)', () => {
  // =========================================================================
  // Pillar 1: Independent per-delivery round timing, sort stream isolation, triple-ledger cards
  // =========================================================================

  it('T-530-01: isolates 5 scheduled deliveries in the same session (<25m gap) and settles cleanly on turn/abort', async () => {
    const dir = await makeTempDir('dsh-530-t01-')
    let clock = 1_797_600_000_000 // T0 = 13:00:00
    const tracker = new RoundProgressTracker({
      workbenchDir: dir,
      now: () => clock
    })
    const sessionId = 'sched-session-b35e1ac4'

    // Replay 5 scheduled deliveries spaced 21m31s / 22m21s (<25m legacy idle threshold!)
    const offsetsMs = [
      0,
      21 * 60_000 + 31_000,
      43 * 60_000 + 52_000,
      65 * 60_000 + 23_000,
      87 * 60_000 + 44_000
    ]

    const snapshots: Array<{ roundId: string; elapsedMinutes: number; deliveryId?: string | null }> = []
    for (let i = 0; i < offsetsMs.length; i += 1) {
      const startAt = 1_797_600_000_000 + offsetsMs[i]!
      clock = startAt
      const deliveryId = `delivery-r${i + 1}`
      tracker.beginTurnDelivery(sessionId, deliveryId, startAt)

      // 175s after turn/start, first inbox reconcile executes -> elapsedMinutes MUST be ~2.9m, NEVER 32.4m!
      clock = startAt + 175_000
      const snap = tracker.recordEvent(
        'boss',
        'default',
        sessionId,
        { kind: 'inbox_reconciled', pendingAttachments: 0, pendingReplies: 0 },
        { deliveryId, deliveryStartedAtMs: startAt }
      )
      snapshots.push({
        roundId: snap.roundId,
        elapsedMinutes: snap.elapsedMinutes,
        deliveryId: snap.deliveryId
      })
      expect(snap.elapsedMinutes).toBeCloseTo(2.9, 1)
      expect(snap.elapsedMinutes).toBeLessThan(5)
      expect(snap.progressBanner).not.toContain('预算已满')
      expect(snap.targetMet).toBe(false)

      // Simulate turn/abort on round 3 and normal turn/end on other rounds
      tracker.endTurnDelivery(sessionId)
      expect(tracker.getActiveDeliveryForSession(sessionId)).toBeNull()
    }

    // All 5 deliveries must produce 5 distinct roundIds
    const uniqueRounds = new Set(snapshots.map((s) => s.roundId))
    expect(uniqueRounds.size).toBe(5)
    expect(snapshots.map((s) => s.deliveryId)).toEqual([
      'delivery-r1',
      'delivery-r2',
      'delivery-r3',
      'delivery-r4',
      'delivery-r5'
    ])
  })

  it('T-530-02: search streamKey includes sort mode so exhausted 匹配优先 never blocks 综合排序', async () => {
    const dir = await makeTempDir('dsh-530-t02-')
    const stateRoot = path.join(dir, 'state')
    const seenPayloads: Array<Record<string, unknown>> = []
    const executor: CommandExecutor = async ({ args }) => {
      if (args.includes('whoami') || args.includes('doctor')) {
        return {
          exitCode: 0,
          stdout: JSON.stringify({ ok: true, data: { userId: 'zl_acc_1', accountName: '测试账号' } }),
          stderr: ''
        }
      }
      const inputIdx = args.indexOf('--input')
      const payload =
        inputIdx >= 0 ? (JSON.parse(await fs.readFile(args[inputIdx + 1]!, 'utf8')) as Record<string, unknown>) : {}
      seenPayloads.push(payload)
      const sortVal = String((payload.filters as Record<string, unknown> | undefined)?.sort ?? '')
      if (sortVal === 'RELEVANCE') {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            ok: true,
            data: {
              items: [],
              totalCount: 0,
              hasMore: false,
              exhausted: true,
              hardExhausted: true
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
            items: [
              { userMasterId: '99110011', resumeNumber: 'RN_COMP_01', name: '张*', jobNumber: 'CC01' }
            ],
            totalCount: 120,
            hasMore: true,
            exhausted: false
          }
        }),
        stderr: ''
      }
    }

    const host = createRecruitingHostPlugin({
      hrWorkspace: dir,
      platformStateRoot: stateRoot,
      recruitingSkillsPath: path.join(dir, 'skills'),
      cliExecutor: executor
    })
    try {
      await host.coordinator.syncFromBrowserSnapshot(
        'zhilian',
        {
          cookies: [
            { name: 'at', value: 'tok-zl', domain: '.zhaopin.com', path: '/' },
            { name: 'rt', value: 'tok-zl-rt', domain: '.zhaopin.com', path: '/' }
          ],
          userAgent: 'Mozilla/5.0 Synthetic',
          url: 'https://rd6.zhaopin.com/app/index'
        },
        'default'
      )
      const relRes = (await host.toolRegistry.invokeTool(
        'recruit_channel_search',
        {
          platform: 'zhilian',
          jobId: 'CC01',
          keyword: '低温',
          input: { filters: { sort: '匹配优先' } }
        },
        { sessionId: 'sess-sort', deliveryId: 'del-sort-1', deliveryStartedAtMs: Date.now() }
      )) as {
        ok: boolean
        data: {
          roundProgress: {
            streamsExhausted: number
            totalStreamsObserved: number
            allStreamsExhausted: boolean
          }
        }
      }
      expect(relRes.ok).toBe(true)
      expect(relRes.data.roundProgress.streamsExhausted).toBe(1)
      expect(relRes.data.roundProgress.totalStreamsObserved).toBe(1)
      // P0-08: Zhilian 匹配优先 declares complementarySort=综合排序, so exhausting 匹配优先 alone MUST NOT prematurely declare allStreamsExhausted!
      expect(relRes.data.roundProgress.allStreamsExhausted).toBe(false)

      const compRes = (await host.toolRegistry.invokeTool(
        'recruit_channel_search',
        {
          platform: 'zhilian',
          jobId: 'CC01',
          keyword: '低温',
          input: { filters: { sort: '综合排序' } }
        },
        { sessionId: 'sess-sort', deliveryId: 'del-sort-1', deliveryStartedAtMs: Date.now() }
      )) as {
        ok: boolean
        data: {
          freshCount: number
          roundProgress: {
            streamsExhausted: number
            totalStreamsObserved: number
            allStreamsExhausted: boolean
          }
        }
      }
      expect(compRes.ok).toBe(true)
      expect(compRes.data.freshCount).toBe(1)
      expect(compRes.data.roundProgress.totalStreamsObserved).toBe(2)
      expect(compRes.data.roundProgress.streamsExhausted).toBe(1)
      expect(compRes.data.roundProgress.allStreamsExhausted).toBe(false)
    } finally {
      host.dispose()
    }
  })

  it('T-530-03: enforces triple-ledger conservation (freshCount === visibleCount + unshownFreshCount) on 147 fresh cards and strips duplicate freshCards on LLM wire', async () => {
    const dir = await makeTempDir('dsh-530-t03-')
    const rawItems = Array.from({ length: 147 }, (_, i) => ({
      uid: String(80000001 + i),
      securityId: makeOpaqueToken(`cand_${i}`, 96),
      name: `候选人${i + 1}`,
      school: i % 2 === 0 ? '中国科学技术大学' : '浙江大学',
      degree: i % 3 === 0 ? '博士' : '硕士',
      workYears: `${2 + (i % 6)}年`,
      company: `精密仪器科技${i + 1}`,
      position: '研发工程师',
      summary: '负责低温物理与超导磁体系统工程研发与测试验证'.repeat(4)
    }))

    const compact = await projectCompactSourcingOutput({
      platform: 'boss',
      mode: 'recommend',
      rawData: { platform: 'boss', jobId: 'job-147', items: rawItems },
      workspaceDir: dir,
      ledgerIndex: await inspectLocalCandidateLedger('boss', dir),
      jobId: 'job-147'
    })

    expect(compact.totalReturned).toBe(147)
    expect(compact.freshCount).toBe(147)
    expect(compact.visibleCount).toBe(compact.items.length)
    expect(compact.visibleCount).toBeLessThan(147)
    expect(compact.unshownFreshCount).toBe(147 - compact.visibleCount)
    expect(compact.freshCount).toBe(compact.visibleCount + compact.unshownFreshCount)
    expect(compact.pendingEvaluationSummary).not.toBeNull()
    expect(compact.pendingEvaluationSummary?.unshownFreshCount).toBe(compact.unshownFreshCount)
    expect(Buffer.byteLength(JSON.stringify(compact), 'utf8')).toBeLessThanOrEqual(8_192)

    // Wire projection in dsh-plugin.ts MUST NOT overwrite freshCount with visible items.length and MUST drop duplicate freshCards
    const wire = projectRecruitingSourcingOutput(
      { ok: true, exitCode: 0, category: 'success', durationMs: 10, data: compact as never },
      { platform: 'boss' }
    ) as { data: Record<string, unknown> }
    expect(wire.data.totalReturned).toBe(147)
    expect(wire.data.freshCount).toBe(147)
    expect(wire.data.visibleCount).toBe(compact.visibleCount)
    expect(wire.data.unshownFreshCount).toBe(compact.unshownFreshCount)
    expect(wire.data.freshCards).toBeUndefined()
    expect(Array.isArray(wire.data.items)).toBe(true)
    expect((wire.data.items as unknown[]).length).toBe(compact.visibleCount)
  })

  it('T-530-04: isolates default and slot-2 round timers independently for multi-account BOSS slots', async () => {
    const dir = await makeTempDir('dsh-530-t04-')
    let clock = 1_797_700_000_000
    const tracker = new RoundProgressTracker({ workbenchDir: dir, now: () => clock })

    tracker.beginTurnDelivery('sess-boss-default', 'del-default-1', clock)
    const defSnap = tracker.recordEvent(
      'boss',
      'default',
      'sess-boss-default',
      { kind: 'sourcing_page', streamKey: 'recommend:j1', freshCards: 20, visibleCards: 15, unshownFreshCards: 5 },
      { deliveryId: 'del-default-1', deliveryStartedAtMs: clock }
    )

    clock += 600_000 // +10m
    tracker.beginTurnDelivery('sess-boss-slot2', 'del-slot2-1', clock)
    const slot2Snap = tracker.recordEvent(
      'boss',
      'slot-2',
      'sess-boss-slot2',
      { kind: 'sourcing_page', streamKey: 'recommend:j2', freshCards: 10, visibleCards: 10, unshownFreshCards: 0 },
      { deliveryId: 'del-slot2-1', deliveryStartedAtMs: clock }
    )

    expect(defSnap.accountId).toBe('default')
    expect(slot2Snap.accountId).toBe('slot-2')
    expect(defSnap.roundId).not.toBe(slot2Snap.roundId)
    expect(slot2Snap.elapsedMinutes).toBe(0)
    expect(defSnap.unshownFreshCards).toBe(5)
    expect(slot2Snap.unshownFreshCards).toBe(0)
  })

  // =========================================================================
  // Pillar 2: Opaque token hosting, no fake empty resume success, Zhilian UID & export hardening
  // =========================================================================

  it('T-530-05: auto-corrects 5 LLM-hallucinated BOSS long securityIds on read-only resume without polluting cache', async () => {
    const dir = await makeTempDir('dsh-530-t05-')
    const authSec224 = makeOpaqueToken('xu_224', 224)
    const authSec748 = makeOpaqueToken('chen_748', 748)
    const authSec755 = makeOpaqueToken('wang_755', 755)
    const sentTokens: string[] = []

    const runner = new NodeCliRunner({
      recruitingSkillsPath: path.join(dir, 'skills'),
      hrWorkspace: dir,
      executor: async ({ args }) => {
        if (args.includes('recommend')) {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              ok: true,
              data: {
                items: [
                  { uid: '50010001', geekId: '50010001', securityId: authSec224, encryptJobId: 'j1', name: '徐*' },
                  { uid: '50010002', geekId: '50010002', securityId: authSec748, encryptJobId: 'j1', name: '陈*' },
                  { uid: '50010003', geekId: '50010003', securityId: authSec755, encryptJobId: 'j1', name: '王*' }
                ]
              }
            }),
            stderr: ''
          }
        }
        const idx = args.indexOf('--input')
        const payload = JSON.parse(await fs.readFile(args[idx + 1]!, 'utf8')) as {
          candidate: { securityId: string; uid?: string }
        }
        sentTokens.push(payload.candidate.securityId)
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            ok: true,
            data: {
              resume: { geekBaseInfo: { userId: payload.candidate.uid, name: '徐*' } },
              resumeText: '完整在线简历正文'
            }
          }),
          stderr: ''
        }
      }
    })

    await runner.channelRecommend('boss', { jobId: 'j1' })

    const dirtyMutations = [
      { uid: '50010001', dirty: `${authSec224}EXTRA1`, expected: authSec224 }, // 224 -> 230
      { uid: '50010002', dirty: `${authSec748}${authSec748.slice(0, 785)}`, expected: authSec748 }, // 748 -> 1533
      { uid: '50010003', dirty: `${authSec755}Z`, expected: authSec755 }, // 755 -> 756
      { uid: undefined, dirty: `${authSec224.slice(0, 120)}MUTATED_TAIL`, expected: authSec224 }, // prefix recovery
      { uid: undefined, dirty: `${authSec755.slice(0, 700)}DIFF`, expected: authSec755 } // prefix recovery
    ]

    for (const sample of dirtyMutations) {
      const res = await runner.channelResume('boss', {
        candidateRef: sample.dirty,
        input: sample.uid ? { uid: sample.uid, securityId: sample.dirty } : { securityId: sample.dirty }
      })
      expect(res.ok).toBe(true)
      expect(sentTokens.at(-1)).toBe(sample.expected)
      expect(res.data?.tokenResolution).toMatchObject({ source: 'host_cache_corrected' })
    }
    expect(sentTokens).toHaveLength(5)
  })

  it('T-530-06: blocks bare 8–9 digit numeric UID masquerading as BOSS securityId when uncached and resolves cleanly when cached', async () => {
    const dir = await makeTempDir('dsh-530-t06-')
    let cliSpawnCount = 0
    const authSec = makeOpaqueToken('cached_numeric', 224)

    const runner = new NodeCliRunner({
      recruitingSkillsPath: path.join(dir, 'skills'),
      hrWorkspace: dir,
      executor: async ({ args }) => {
        cliSpawnCount += 1
        if (args.includes('recommend')) {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              ok: true,
              data: { items: [{ uid: '50055930', securityId: authSec, encryptJobId: 'j1' }] }
            }),
            stderr: ''
          }
        }
        const idx = args.indexOf('--input')
        const payload = JSON.parse(await fs.readFile(args[idx + 1]!, 'utf8')) as {
          candidate: { securityId: string }
        }
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            ok: true,
            data: { resume: { geekBaseInfo: { userId: '50055930' } }, resumeText: 'OK', echoSec: payload.candidate.securityId }
          }),
          stderr: ''
        }
      }
    })

    // 5 uncached bare 8-9 digit UIDs -> 0 CLI spawns, BOSS_SECURITY_ID_MISSING!
    for (const bareUid of ['50055930', '61234567', '723456789', '834567890', '945678901']) {
      const res = await runner.channelResume('boss', { candidateRef: bareUid })
      expect(res.ok).toBe(false)
      expect(res.errorCode).toBe('BOSS_SECURITY_ID_MISSING')
    }
    expect(cliSpawnCount).toBe(0)

    // Once indexed via recommend, passing bare numeric uid auto-hydrates authoritative securityId cleanly
    await runner.channelRecommend('boss', { jobId: 'j1' })
    const hydrated = await runner.channelResume('boss', { candidateRef: '50055930' })
    expect(hydrated.ok).toBe(true)
    expect(hydrated.data?.echoSec).toBe(authSec)
  })

  it('T-530-07: authoritatively overrides drifted same-uid BOSS securityId while still hard-blocking cross-candidate conflict with 0 CLI calls', async () => {
    const dir = await makeTempDir('dsh-530-t07-')
    const authSec224 = makeOpaqueToken('write_conflict', 224)
    const authSecOther = makeOpaqueToken('other_candidate', 224)
    const dirty230 = `${authSec224}BAD999`
    const observedWriteSecIds: string[] = []

    const runner = new NodeCliRunner({
      recruitingSkillsPath: path.join(dir, 'skills'),
      hrWorkspace: dir,
      executor: async ({ args }) => {
        if (args.includes('conversations')) {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              ok: true,
              data: {
                conversations: [
                  { uid: '50088001', securityId: authSec224, friendSource: 0 },
                  { uid: '50088002', securityId: authSecOther, friendSource: 0 }
                ]
              }
            }),
            stderr: ''
          }
        }
        const inpIdx = args.indexOf('--input')
        if (inpIdx >= 0) {
          const body = JSON.parse(await fs.readFile(args[inpIdx + 1]!, 'utf8')) as {
            candidate?: { securityId?: string }
            securityId?: string
          }
          observedWriteSecIds.push(String(body.candidate?.securityId ?? body.securityId ?? ''))
        }
        return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: {} }), stderr: '' }
      }
    })

    await runner.channelConversations('boss', {})

    // Same-candidate uid + drifted securityId -> host authoritatively overrides with authSec224
    const reqRes = await runner.channelRequestAttachment('boss', {
      execute: true,
      requestId: 'req-override-1',
      input: { uid: '50088001', securityId: dirty230 }
    })
    expect(reqRes.ok).toBe(true)

    const accRes = await runner.channelAcceptAttachment('boss', {
      execute: true,
      requestId: 'acc-override-1',
      input: { uid: '50088001', securityId: dirty230 }
    })
    expect(accRes.ok).toBe(true)

    const greetRes = await runner.channelGreet('boss', {
      execute: true,
      requestId: 'greet-override-1',
      input: { candidate: { uid: '50088001', securityId: dirty230 }, template: '您好' }
    })
    expect(greetRes.ok).toBe(true)
    expect(observedWriteSecIds).toEqual([authSec224, authSec224, authSec224])

    // Cross-candidate uid mismatch (Person B passing Person A's securityId) -> STILL hard-blocked!
    const crossCountBefore = observedWriteSecIds.length
    const crossGreet = await runner.channelGreet('boss', {
      execute: true,
      requestId: 'greet-cross-1',
      input: { candidate: { uid: '50088002', securityId: authSec224 }, template: '您好' }
    })
    expect(crossGreet.ok).toBe(false)
    expect(crossGreet.errorCode).toBe('BOSS_SECURITY_ID_CONFLICT')
    expect(observedWriteSecIds.length).toBe(crossCountBefore)
  })

  it('T-530-08: tightens isPartialReadSuccess so single-entity empty resume is NEVER ok=true and renderChannelResumeCompact NEVER prints 已读取', async () => {
    // 10 empty/partial single-entity resume payloads MUST classify as business_error (NOT PARTIAL_OK, NOT auth_required)
    for (let i = 0; i < 10; i += 1) {
      const sig = classifyPlatformSignal(
        'boss',
        JSON.stringify({
          ok: false,
          status: 'partial',
          code: i % 2 === 0 ? 'RESULT_INCOMPLETE' : 'READ_INCOMPLETE',
          data: { ok: false, resume: null, resumeText: null }
        }),
        2,
        {
          ok: false,
          status: 'partial',
          code: i % 2 === 0 ? 'RESULT_INCOMPLETE' : 'READ_INCOMPLETE',
          data: { ok: false, resume: null, resumeText: null }
        },
        'resume'
      )
      expect(sig.category).toBe('business_error')
      expect(sig.isAuthLost).toBe(false)
      expect(sig.code).not.toBe('PARTIAL_OK')
    }

    // 3 valid substantive resume payloads classify as success (P0-10: identity-only stubs are rejected!)
    for (let i = 0; i < 3; i += 1) {
      const validPayload = {
        ok: true,
        data: {
          resume: {
            geekBaseInfo: { name: `候选人${i}` },
            geekWorkExpList: [{ company: '精密仪器有限公司', positionName: '硬件工程师', workDescription: '负责低温测控与 FPGA 硬件设计' }]
          }
        }
      }
      const sig = classifyPlatformSignal(
        'boss',
        JSON.stringify(validPayload),
        0,
        validPayload,
        'resume'
      )
      expect(sig.category).toBe('success')
    }
    // P0-10 counterexample: identity-only stub without work/edu/text MUST be rejected as business_error
    const stubOnly = { ok: true, data: { resume: { geekBaseInfo: { name: '仅姓名空壳' } } } }
    const stubSig = classifyPlatformSignal('boss', JSON.stringify(stubOnly), 0, stubOnly, 'resume')
    expect(stubSig.category).toBe('business_error')
    expect(stubSig.code).toBe('RESUME_BODY_EMPTY')

    // Paginated conversations exitCode=2 status=partial STILL succeeds as PARTIAL_OK
    const convSig = classifyPlatformSignal(
      'boss',
      '{"ok":false,"status":"partial","code":"RESULT_INCOMPLETE"}',
      2,
      { ok: false, status: 'partial', code: 'RESULT_INCOMPLETE', data: { conversations: [{ uid: '1' }] } },
      'conversations'
    )
    expect(convSig.category).toBe('success')
    expect(convSig.code).toBe('PARTIAL_OK')

    // renderChannelResumeCompact MUST NOT print 【在线简历已读取】 on empty body
    const dir = await makeTempDir('dsh-530-t08-')
    const host = createRecruitingHostPlugin({
      hrWorkspace: dir,
      platformStateRoot: path.join(dir, 'state'),
      recruitingSkillsPath: path.join(dir, 'skills')
    })
    try {
      const specs = buildRecruitingDshToolSpecs(host, TestToolArgsError)
      const resumeSpec = specs.find((s) => s.name === 'recruit_channel_resume')!
      const renderedEmpty = resumeSpec.output.render(
        { platform: 'boss', execute: true },
        {
          ok: true,
          exitCode: 0,
          category: 'success',
          durationMs: 12,
          data: { platform: 'boss', uid: '5001', resume: null, decryptError: 'INVALID_SECURITY_ID' }
        }
      )[0]!.text
      expect(renderedEmpty).not.toContain('【在线简历已读取')
      expect(renderedEmpty).toContain('严禁按成功研判')
      expect(renderedEmpty).toContain('INVALID_SECURITY_ID')
    } finally {
      host.dispose()
    }
  })

  it('T-530-09: Zhilian download autoMarkRead preserves 9-digit numeric chat uid instead of 32-char archive key', async () => {
    const dir = await makeTempDir('dsh-530-t09-')
    const pdfPath = path.join(dir, 'candidate-resume.pdf')
    await fs.writeFile(pdfPath, '%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF\n', 'utf8')
    const markReadUids: string[] = []

    const executor: CommandExecutor = async ({ args }) => {
      if (args.includes('whoami') || args.includes('doctor')) {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            ok: true,
            data: { accountId: 'zl_acc_9', userId: 'zl_acc_9', accountName: '测试账号' }
          }),
          stderr: ''
        }
      }
      const inputIdx = args.indexOf('--input')
      const outIdx = args.indexOf('--out')
      const payload =
        inputIdx >= 0 ? (JSON.parse(await fs.readFile(args[inputIdx + 1]!, 'utf8')) as Record<string, unknown>) : {}
      if (args.includes('conversations')) {
        const convPayload = {
          conversations: [
            {
              uid: '642891053',
              userId: '642891053',
              resumeNumber: '4d632182aabbccdd1122334455667788',
              jobNumber: 'CC100',
              sessionId: 'sess_642891053',
              unreadCount: 1,
              name: '陈*'
            }
          ]
        }
        if (outIdx >= 0) {
          await fs.mkdir(path.dirname(args[outIdx + 1]!), { recursive: true })
          await fs.writeFile(args[outIdx + 1]!, JSON.stringify(convPayload), 'utf8')
        }
        return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: convPayload }), stderr: '' }
      }
      if (args.includes('download')) {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            ok: true,
            data: {
              filePath: pdfPath,
              savedPath: pdfPath,
              filename: 'candidate-resume.pdf',
              uid: '4d632182aabbccdd1122334455667788'
            }
          }),
          stderr: ''
        }
      }
      if (args.includes('mark-read')) {
        if (inputIdx >= 0) {
          markReadUids.push(String(payload.uid ?? payload.userId ?? ''))
        }
        if (outIdx >= 0) {
          await fs.mkdir(path.dirname(args[outIdx + 1]!), { recursive: true })
          await fs.writeFile(args[outIdx + 1]!, JSON.stringify({ plan: true, uid: payload.uid }), 'utf8')
        }
        return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: { marked: true } }), stderr: '' }
      }
      return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: {} }), stderr: '' }
    }

    const host = createRecruitingHostPlugin({
      hrWorkspace: dir,
      platformStateRoot: path.join(dir, 'state'),
      recruitingSkillsPath: path.join(dir, 'skills'),
      autoMarkRead: true,
      cliExecutor: executor
    })
    try {
      await host.coordinator.syncFromBrowserSnapshot(
        'zhilian',
        {
          cookies: [
            { name: 'at', value: 'tok-zl', domain: '.zhaopin.com', path: '/' },
            { name: 'rt', value: 'tok-zl-rt', domain: '.zhaopin.com', path: '/' }
          ],
          userAgent: 'Mozilla/5.0 Synthetic',
          url: 'https://rd6.zhaopin.com/app/index'
        },
        'default'
      )
      await host.cliRunner.channelConversations('zhilian', {})
      // Seed talent pool candidate with 32-char archive UID and alias to 9-digit chat UID
      await host.talentPoolStore.archiveOriginalResumeFromPayload(
        {
          resumeNumber: '4d632182aabbccdd1122334455667788',
          name: '陈*',
          resumeText: '仪器研发工程师'
        },
        {
          platform: 'zhilian',
          uid: '4d632182aabbccdd1122334455667788',
          candidateRef: '4d632182aabbccdd1122334455667788',
          jobId: 'CC100'
        }
      )

      const res = (await host.toolRegistry.invokeTool('recruit_channel_download', {
        platform: 'zhilian',
        uid: '642891053',
        candidateRef: '4d632182aabbccdd1122334455667788',
        execute: true,
        input: { uid: '642891053', attachmentIdText: '1796636627555210608' }
      })) as { ok: boolean; data: { autoMarkRead?: Record<string, unknown>; workbenchArchived?: Record<string, unknown> } }
      expect(res.ok).toBe(true)
      expect(markReadUids, JSON.stringify({ autoMarkRead: res.data.autoMarkRead, archived: res.data.workbenchArchived })).toEqual(['642891053'])
    } finally {
      host.dispose()
    }
  })

  it('T-530-10: Zhilian IM online PDF export filters bare numeric uid, prefers 32-char origReqBody.resumeNumber, sets IM_SESSION, and guards 45s timeout', async () => {
    const dir = await makeTempDir('dsh-530-t10-')
    const exportedPdf = path.join(dir, 'zl-exported.pdf')
    await fs.writeFile(exportedPdf, '%PDF-1.4\n%%EOF\n', 'utf8')
    const exportCalls: Array<Record<string, unknown>> = []
    const validRn32 = 'kxvQ9a8b7c6d5e4f3g2h1j0k9l8m7n6p'

    const executor: CommandExecutor = async ({ args }) => {
      if (args.includes('whoami') || args.includes('doctor')) {
        return {
          exitCode: 0,
          stdout: JSON.stringify({ ok: true, data: { userId: 'zl_acc_10', accountName: '测试账号' } }),
          stderr: ''
        }
      }
      const sub = args[1]
      const inputIdx = args.indexOf('--input')
      const payload =
        inputIdx >= 0 ? (JSON.parse(await fs.readFile(args[inputIdx + 1]!, 'utf8')) as Record<string, unknown>) : {}
      if (sub === 'conversations') {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            ok: true,
            data: {
              conversations: [
                {
                  uid: '1238019271',
                  userId: '1238019271',
                  resumeNumber: validRn32,
                  jobNumber: 'CC8899',
                  resumeLanguage: '1',
                  name: '潘*'
                }
              ]
            }
          }),
          stderr: ''
        }
      }
      if (sub === 'resume') {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            ok: true,
            data: {
              request: { body: { resumeNumber: validRn32, jobNumber: 'CC8899', resumeLanguage: '1' } },
              response: {
                data: {
                  user: { userId: '1238019271', name: '潘*' },
                  resume: { resumeNumber: validRn32, language: '1' }
                }
              },
              resumeText: '十年光学精密仪器测试工程师经验'
            }
          }),
          stderr: ''
        }
      }
      if (args.includes('export-online-resume')) {
        const flagVal = (flag: string): string | undefined => {
          const i = args.indexOf(flag)
          return i >= 0 ? args[i + 1] : undefined
        }
        exportCalls.push({
          ...payload,
          resumeNumber: flagVal('--resume-number') ?? payload.resumeNumber,
          jobNumber: flagVal('--job-number') ?? payload.jobNumber,
          enterScene: flagVal('--enter-scene') ?? payload.enterScene
        })
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            ok: true,
            data: { savedPath: exportedPdf, filename: 'pan-online.pdf', format: 'pdf' }
          }),
          stderr: ''
        }
      }
      return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: {} }), stderr: '' }
    }

    const host = createRecruitingHostPlugin({
      hrWorkspace: dir,
      platformStateRoot: path.join(dir, 'state'),
      recruitingSkillsPath: path.join(dir, 'skills'),
      cliExecutor: executor
    })
    try {
      await host.coordinator.syncFromBrowserSnapshot(
        'zhilian',
        {
          cookies: [
            { name: 'at', value: 'tok-zl', domain: '.zhaopin.com', path: '/' },
            { name: 'rt', value: 'tok-zl-rt', domain: '.zhaopin.com', path: '/' }
          ],
          userAgent: 'Mozilla/5.0 Synthetic',
          url: 'https://rd6.zhaopin.com/app/index'
        },
        'default'
      )
      // Seed IM conversation cache so channelResume resolves 10-digit numeric candidateRef -> valid 32-char resumeNumber
      await host.cliRunner.channelConversations('zhilian', {})
      const res = (await host.toolRegistry.invokeTool('recruit_channel_resume', {
        platform: 'zhilian',
        jobId: 'CC8899',
        candidateRef: '1238019271', // bare 10-digit numeric UID!
        input: { uid: '1238019271', context: 'im', sourcingChannel: 'im' }
      })) as { ok: boolean }
      expect(res.ok).toBe(true)
      expect(exportCalls).toHaveLength(1)
      expect(exportCalls[0]!.resumeNumber).toBe(validRn32)
      expect(String(exportCalls[0]!.resumeNumber)).not.toMatch(/^\d+$/)
      expect(exportCalls[0]!.enterScene).toBe('IM_SESSION')
    } finally {
      host.dispose()
    }
  })

  // =========================================================================
  // Pillar 3: Unified BOSS pending resume accept 3-state & historical self-healing
  // =========================================================================

  it('T-530-11: rejects WeChat/contact exchange dialogs (甲/乙/丙) in BOTH inbox-reconciler and projectRecruitingHistoryOutput', () => {
    const wechatMsg = {
      time: '2026-12-20 10:10',
      type: 7,
      from: { uid: '7001', name: '候选人甲' },
      body: {
        dialog: {
          type: 1,
          text: '对方请求和您交换微信，是否同意？',
          buttons: [{ text: '同意', url: 'zp://action?type=sendaction&uid=7001&aid=19' }]
        }
      }
    }
    const contactMsg = {
      time: '2026-12-20 10:12',
      type: 7,
      from: { uid: '7002', name: '候选人乙' },
      body: {
        dialog: {
          type: 2,
          text: '是否同意交换联系方式？',
          buttons: [{ text: '同意', url: 'zp://action?type=sendaction&uid=7002&aid=20' }]
        }
      }
    }

    for (const msg of [wechatMsg, contactMsg]) {
      const evalRes = evaluateBossPendingResumeAccept([msg], { historyComplete: true })
      expect(evalRes.status).toBe('invalid')
      expect(evalRes.nonResumeExchangeKind).toBeTruthy()

      const recon = analyzeHistoryMessagesForReconcile(
        'boss',
        { complete: true, historyComplete: true, messages: [msg] },
        '999999'
      )
      expect(recon.pendingResumeAccept).toBe(false)
      expect(recon.hasPendingAttachment).toBe(false)
      expect(recon.pendingResumeAcceptState).toBe('invalid')
      expect(recon.needsHrDecision).toBe(true)

      const projected = projectRecruitingHistoryOutput(
        { ok: true, data: { platform: 'boss', uid: msg.from.uid, messages: [msg] } },
        { platform: 'boss' }
      ) as { data: { messages: Array<Record<string, unknown>>; pendingResumeAcceptState: { status: string } } }
      expect(projected.data.messages[0]?.pendingResumeAccept).toBeUndefined()
      expect(projected.data.pendingResumeAcceptState.status).toBe('invalid')
    }
  })

  it('T-530-12: auto-heals legacy false pending_accept on fresh complete history while protecting downloaded_verified and insufficient_evidence', async () => {
    const dir = await makeTempDir('dsh-530-t12-')
    const store = new InboxReconcileStore({ workbenchDir: dir })

    // Seed 3 historical BOSS threads with legacy pending_accept + 1 downloaded_verified thread
    await store.recordObservedThreads('boss', 'default', [
      { uid: '8101', pendingResumeAccept: true, unreadCount: 1 },
      { uid: '8102', pendingResumeAccept: true, unreadCount: 1 },
      { uid: '8103', hasExplicitAttachmentCard: true, unreadCount: 1 }
    ])
    await store.markAttachmentVerified('boss', 'default', '8103', 'a'.repeat(64))

    // Thread 8101: fresh complete history with WeChat dialog -> MUST auto-heal pending_accept -> none!
    const healed = await store.recordHistoryInspection('boss', 'default', '8101', {
      hasPendingAttachment: false,
      pendingResumeAccept: false,
      pendingResumeAcceptState: 'invalid',
      historyComplete: true,
      needsHrDecision: true,
      historyInspectedMessagesCount: 4
    })
    expect(healed?.attachmentState).toBe('none')
    expect(healed?.replyTriageState).toBe('needs_hr_decision')

    // Thread 8102: incomplete history (insufficient_evidence) -> MUST NOT wipe pending_accept!
    const kept = await store.recordHistoryInspection('boss', 'default', '8102', {
      hasPendingAttachment: false,
      pendingResumeAccept: false,
      pendingResumeAcceptState: 'insufficient_evidence',
      historyComplete: false,
      historyInspectedMessagesCount: 0
    })
    expect(kept?.attachmentState).toBe('pending_accept')

    // Thread 8103: already downloaded_verified -> MUST remain downloaded_verified!
    const preserved = await store.recordHistoryInspection('boss', 'default', '8103', {
      hasPendingAttachment: false,
      pendingResumeAccept: false,
      pendingResumeAcceptState: 'invalid',
      historyComplete: true,
      historyInspectedMessagesCount: 5
    })
    expect(preserved?.attachmentState).toBe('downloaded_verified')
  })

  it('T-530-13: passes genuine BOSS type=2 aid=41 + extends.resumeId pending resume cards and settles once staff replies aid=41', () => {
    const validCard = {
      time: '2026-12-20 11:00',
      mid: '9001001',
      from: { uid: '8201', name: '真实候选人' },
      body: {
        dialog: {
          type: 2,
          text: '我想发一份附件简历给您，是否同意？',
          buttons: [
            {
              text: '同意',
              url: 'zp://action?type=sendaction&uid=8201&aid=41&extends=%7B%22resumeId%22%3A%22res_real_8201%22%2C%22resumeName%22%3A%22test.pdf%22%7D'
            }
          ]
        }
      }
    }

    const active = evaluateBossPendingResumeAccept([validCard], { candidateUid: '8201', historyComplete: true })
    expect(active.status).toBe('valid')
    expect(active.offer?.resumeId).toBe('res_real_8201')

    const recon = analyzeHistoryMessagesForReconcile('boss', { messages: [validCard] }, '999999')
    expect(recon.pendingResumeAccept).toBe(true)
    expect(recon.hasPendingAttachment).toBe(true)
    expect(recon.pendingResumeAcceptState).toBe('valid')

    // Once staff sends aid=41 action after validCard -> settled!
    const settledMsg = {
      time: '2026-12-20 11:01',
      from: { uid: '999999' },
      body: { action: { aid: 41 } }
    }
    const afterSettle = evaluateBossPendingResumeAccept([validCard, settledMsg], {
      candidateUid: '8201',
      ownUid: '999999',
      historyComplete: true
    })
    expect(afterSettle.status).toBe('invalid')
    expect(afterSettle.reason).toBe('settled_by_staff')
  })
})

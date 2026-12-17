import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it } from 'vitest'
import { runItem340GoldenEvalSuite } from '../eval/item-340-eval-suite.js'
import { classifyHumanJudgment } from '../src/shared/calibration-semantics.js'
import {
  ALL_RECRUITING_TOOL_NAMES,
  CALIBRATION_MANAGE_TOOL_NAME,
  CHANNEL_HANDOVER_CONTROL_TOOL_NAME,
  CHIEF_OF_STAFF_TOOL_NAMES,
  LOCAL_CANDIDATE_LOOKUP_TOOL_NAME,
  LOCAL_LEDGER_SUMMARY_TOOL_NAME,
  OPS_CONTROL_TOOL_NAME,
  RECRUITING_SYSTEM_PROMPT,
  ZHIYU_QUERY_TOOL_NAME,
  ZHIYU_READONLY_SKILL_TOOLS,
  createRecruitingHostPlugin,
  detectAutomatedTurnSource,
  evaluateChiefOfStaffToolGuard,
  mapHrVerdictToCanonical
} from '../src/host/index.js'

const REPO_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', '..', '..')

async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-test-340-'))
  try {
    return await fn(dir)
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
}

describe('Item #340: @zp Chief-of-Staff Capability Expansion (Pillars 1-4 + Security Matrix)', () => {
  it('passes all 6 Golden Eval cases (E-340-01..E-340-06)', async () => {
    const report = await runItem340GoldenEvalSuite()
    for (const c of report.cases) {
      expect(c.passed, `${c.id} failed: ${c.error}`).toBe(true)
    }
    expect(report.total).toBe(6)
    expect(report.passed).toBe(6)
    expect(report.failed).toBe(0)
  })

  it('enforces unified fail-closed evaluateChiefOfStaffToolGuard across all 7 caller contexts', () => {
    // 1. Detects @kadaliao/dsh-bots event.data.source.kind === 'schedule' and 'agent-message'
    expect(
      detectAutomatedTurnSource({ type: 'user/message', data: { source: { kind: 'schedule' } } })
    ).toBe('source.kind:schedule')
    expect(
      detectAutomatedTurnSource({
        type: 'user/message',
        data: { source: { kind: 'agent-message' } }
      })
    ).toBe('source.kind:agent-message')

    // 2. Write actions blocked on scheduled turns & agent-message report turns, allowed on HR direct turn
    const schedWrite = evaluateChiefOfStaffToolGuard({
      toolName: CALIBRATION_MANAGE_TOOL_NAME,
      args: { action: 'set_verdict' },
      isDispatcherSession: true,
      isAutomatedTurn: true,
      automatedTurnSource: 'source.kind:schedule'
    })
    expect(schedWrite.allowed).toBe(false)
    if (!schedWrite.allowed) expect(schedWrite.code).toBe('SCHEDULED_TURN_MUTATION_FORBIDDEN')

    const reportWrite = evaluateChiefOfStaffToolGuard({
      toolName: OPS_CONTROL_TOOL_NAME,
      args: { action: 'stop_ticket' },
      isDispatcherSession: true,
      isAutomatedTurn: true,
      automatedTurnSource: 'source.kind:agent-message'
    })
    expect(reportWrite.allowed).toBe(false)
    if (!reportWrite.allowed) expect(reportWrite.code).toBe('NON_HUMAN_TURN_MUTATION_FORBIDDEN')

    const directWrite = evaluateChiefOfStaffToolGuard({
      toolName: CHANNEL_HANDOVER_CONTROL_TOOL_NAME,
      args: { action: 'release_to_ai' },
      isDispatcherSession: true,
      isAutomatedTurn: false
    })
    expect(directWrite.allowed).toBe(true)

    // 3. Read-only queries allowed on @zp scheduled turns (enables 18:30 shift daily report routine)
    for (const roTool of [
      LOCAL_LEDGER_SUMMARY_TOOL_NAME,
      LOCAL_CANDIDATE_LOOKUP_TOOL_NAME,
      ZHIYU_QUERY_TOOL_NAME
    ]) {
      expect(
        evaluateChiefOfStaffToolGuard({
          toolName: roTool,
          args: {},
          isDispatcherSession: true,
          isAutomatedTurn: true,
          automatedTurnSource: 'source.kind:schedule'
        }).allowed
      ).toBe(true)
    }

    // 4. Ticket sessions hard-blocked even for read-only Chief-of-Staff tools
    const ticketRes = evaluateChiefOfStaffToolGuard({
      toolName: ZHIYU_QUERY_TOOL_NAME,
      args: { mode: 'overview' },
      isDispatcherSession: false,
      isTicketSession: true
    })
    expect(ticketRes.allowed).toBe(false)
    if (!ticketRes.allowed) expect(ticketRes.code).toBe('ZP_ONLY_TOOL_FORBIDDEN')
  })

  it('round-trips mapHrVerdictToCanonical accurately through classifyHumanJudgment across all AI states', () => {
    const scenarios = [
      { ai: { aiDecision: 'recommend' as const, score: 85 }, hr: 'approved' as const, wantVerdict: 'aligned', wantJudgment: 'suitable' },
      { ai: { aiDecision: 'recommend' as const, score: 85 }, hr: 'rejected' as const, wantVerdict: 'false_positive', wantJudgment: 'unsuitable' },
      { ai: { aiDecision: 'reject' as const, score: 45 }, hr: 'approved' as const, wantVerdict: 'false_negative', wantJudgment: 'suitable' },
      { ai: { aiDecision: 'reject' as const, score: 45 }, hr: 'rejected' as const, wantVerdict: 'aligned', wantJudgment: 'unsuitable' },
      { ai: { score: null, evidence: [] }, hr: 'approved' as const, wantVerdict: 'aligned', wantJudgment: 'suitable' },
      { ai: { score: null, evidence: [] }, hr: 'rejected' as const, wantVerdict: 'false_positive', wantJudgment: 'unsuitable' },
      { ai: { aiDecision: 'recommend' as const, score: 85 }, hr: 'pending' as const, wantVerdict: 'unreviewed', wantJudgment: 'unreviewed' }
    ]
    for (const s of scenarios) {
      const canonical = mapHrVerdictToCanonical(s.hr, s.ai)
      expect(canonical).toBe(s.wantVerdict)
      expect(classifyHumanJudgment({ ...s.ai, humanVerdict: canonical })).toBe(s.wantJudgment)
    }
  })

  it('blocks every Zhiyu write MCP tool in ZHIYU_READONLY_SKILL_TOOLS before network', () => {
    const writeTools = [
      'screening_upload_batch',
      'screening_upload_material',
      'screening_submit_task_results',
      'screening_supplement_contacts',
      'screening_record_adoption',
      'screening_create_resume_share',
      'screening_comment_resume_share',
      'screening_revoke_resume_share'
    ]
    for (const wt of writeTools) {
      expect(ZHIYU_READONLY_SKILL_TOOLS.has(wt)).toBe(false)
    }
    expect(ZHIYU_READONLY_SKILL_TOOLS.has('screening_identity')).toBe(true)
    expect(ZHIYU_READONLY_SKILL_TOOLS.has('screening_query_results')).toBe(true)
    expect(ZHIYU_READONLY_SKILL_TOOLS.has('screening_execution_statistics')).toBe(true)
    expect(ZHIYU_READONLY_SKILL_TOOLS.has('screening_hrbp_statistics')).toBe(true)
  })

  it('reads 51job RecruitingStore actions.budget column accurately and enforces HR-veto/online-only retry guards', async () => {
    await withTempDir(async (dir) => {
      const dshHome = path.join(dir, 'dsh-home')
      const hrWorkspace = path.join(dir, 'ws')
      await fs.mkdir(path.join(dshHome, 'cache', 'bots'), { recursive: true })
      await fs.writeFile(
        path.join(dshHome, 'cache', 'bots', 'bots.json'),
        JSON.stringify({
          bots: [{ id: 'bot-zp', handle: 'zp', role: 'primary', sessionId: 'sess-zp' }]
        })
      )

      const nowIso = new Date().toISOString()
      const db51Path = path.join(hrWorkspace, '招聘档案', '51job', '51job-ledger.sqlite')
      await fs.mkdir(path.dirname(db51Path), { recursive: true })
      const db51 = new DatabaseSync(db51Path)
      db51.exec(`
        CREATE TABLE actions(request_id TEXT PRIMARY KEY, account TEXT NOT NULL, input_hash TEXT NOT NULL, input TEXT NOT NULL, budget TEXT NOT NULL, status TEXT NOT NULL, result TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
        CREATE TABLE people(account TEXT NOT NULL, uid TEXT NOT NULL, name TEXT NOT NULL, record TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY(account,uid));
      `)
      db51.prepare('INSERT INTO actions VALUES (?,?,?,?,?,?,?,?,?)').run(
        'q51-1', 'a51', 'h1', JSON.stringify({ uid: '51job:account:99', jobTitle: '光学工程师' }), 'greet', 'confirmed', '{}', nowIso, nowIso
      )
      db51.prepare('INSERT INTO actions VALUES (?,?,?,?,?,?,?,?,?)').run(
        'q51-2', 'a51', 'h2', JSON.stringify({ uid: '51job:account:99', jobTitle: '光学工程师' }), 'view', 'confirmed', '{}', nowIso, nowIso
      )
      db51.close()

      const host = createRecruitingHostPlugin({
        hrWorkspace,
        platformStateRoot: path.join(dir, 'state'),
        commissionOptions: { dshHome }
      })

      // 51job ledger summary count
      const summary = (await host.toolRegistry.invokeTool(
        LOCAL_LEDGER_SUMMARY_TOOL_NAME,
        { range: 'today', platform: '51job' },
        { sessionId: 'sess-zp' }
      )) as { ok: boolean; totals: { greetsConfirmed: number; resumesRead: number } }
      expect(summary.ok).toBe(true)
      expect(summary.totals.greetsConfirmed).toBe(1)
      expect(summary.totals.resumesRead).toBe(1)

      // Seed failed push candidates: one HR-vetoed (unsuitable), one online-only (no verified original)
      await host.talentPoolStore.recordRoundEvaluations({
        schemaVersion: 1,
        platform: 'boss',
        roundId: 'r-guard',
        createdAt: nowIso,
        updatedAt: nowIso,
        jobContext: { key: 'job-1', title: '光学工程师', requirements: '光学背景' },
        candidates: [
          {
            uid: 'c-veto',
            name: '陈一',
            decision: 'recommend',
            aiDecision: 'recommend',
            humanVerdict: 'false_positive',
            score: 88,
            summary: 'ok',
            evidence: [{ claim: 'x', sourceQuote: 'x' }],
            gaps: [],
            draftReason: 'ok',
            greeted: true,
            attachment: { kind: 'none', verified: false },
            pushState: { status: 'failed', requestId: null, batchId: null, lastError: 'network' }
          }
        ]
      })
      await host.talentPoolStore.recordRoundEvaluations({
        schemaVersion: 1,
        platform: 'zhilian',
        roundId: 'r-guard-zl',
        createdAt: nowIso,
        updatedAt: nowIso,
        jobContext: { key: 'job-1', title: '光学工程师', requirements: '光学背景' },
        candidates: [
          {
            uid: 'c-online',
            name: '陈一',
            decision: 'recommend',
            aiDecision: 'recommend',
            score: 88,
            summary: 'ok',
            evidence: [{ claim: 'x', sourceQuote: 'x' }],
            gaps: [],
            draftReason: 'ok',
            greeted: true,
            attachment: { kind: 'none', verified: false },
            pushState: { status: 'failed', requestId: null, batchId: null, lastError: 'network' }
          }
        ]
      })
      await host.talentPoolStore.recordCandidateGreeted({
        platform: 'boss',
        uidHints: ['c-veto'],
        greetedAt: nowIso
      })
      await host.talentPoolStore.recordCandidateGreeted({
        platform: 'zhilian',
        uidHints: ['c-online'],
        greetedAt: nowIso
      })

      // Homonym disambiguation on set_verdict by name
      const ambig = (await host.toolRegistry.invokeTool(
        CALIBRATION_MANAGE_TOOL_NAME,
        { action: 'set_verdict', items: [{ name: '陈一', verdict: 'approved' }] },
        { sessionId: 'sess-zp' }
      )) as { ok: boolean; code: string; candidates: unknown[] }
      expect(ambig.ok).toBe(false)
      expect(ambig.code).toBe('CANDIDATE_DISAMBIGUATION_REQUIRED')
      expect(ambig.candidates).toHaveLength(2)

      // Retry hard-blocks both HR-vetoed and online-only candidates
      const retryRes = (await host.toolRegistry.invokeTool(
        CALIBRATION_MANAGE_TOOL_NAME,
        { action: 'retry_failed_push', candidateUids: ['c-veto', 'c-online'], confirmedByUser: true },
        { sessionId: 'sess-zp' }
      )) as { ok: boolean; blocked: Array<{ uid: string; code: string }> }
      expect(retryRes.ok).toBe(false)
      expect(retryRes.blocked).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ uid: 'c-veto', code: 'HUMAN_VETOED_UNSUITABLE' }),
          expect.objectContaining({ uid: 'c-online', code: 'MISSING_VERIFIED_ATTACHMENT' })
        ])
      )

      host.dispose()
    })
  })

  it('maintains 58/58 tool count parity across system prompt, presets, playbook, and ALL_RECRUITING_TOOL_NAMES', async () => {
    expect(ALL_RECRUITING_TOOL_NAMES).toHaveLength(59)
    expect(RECRUITING_SYSTEM_PROMPT).toContain('共 59 个工具')

    const botsTeam = await fs.readFile(path.join(REPO_ROOT, 'presets', 'bots-team.json'), 'utf8')
    const agentsMd = await fs.readFile(
      path.join(REPO_ROOT, 'presets', 'zhiyu-recruiting', 'AGENTS.md'),
      'utf8'
    )
    const playbookMd = await fs.readFile(
      path.join(REPO_ROOT, 'presets', 'skills', 'zp-dispatch-playbook', 'SKILL.md'),
      'utf8'
    )
    expect(botsTeam).toContain('共 59 个')
    expect(agentsMd).toContain('共 59 个')
    for (const toolName of CHIEF_OF_STAFF_TOOL_NAMES) {
      expect(ALL_RECRUITING_TOOL_NAMES).toContain(toolName)
      expect(RECRUITING_SYSTEM_PROMPT).toContain(toolName)
      expect(botsTeam).toContain(toolName)
      expect(agentsMd).toContain(toolName)
      expect(playbookMd).toContain(toolName)
    }
  })
})

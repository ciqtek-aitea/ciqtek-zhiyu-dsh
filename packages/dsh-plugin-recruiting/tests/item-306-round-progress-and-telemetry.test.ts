import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createRecruitingHostPlugin } from '../src/host/index.js'
import { runRecruitingDiagnostics } from '../src/host/services/diagnostics.js'
import { RoundProgressTracker } from '../src/host/services/round-progress-tracker.js'

const tempDirs: string[] = []

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
})

describe('Item #306 Module 4: Product-level round progress tracker & zero-PII efficiency telemetry', () => {
  it('tracks sourcing events, emits deterministic [本轮进度] -> [本轮达标] banners, and persists 0600 zero-PII JSONL', async () => {
    const dir = await makeTempDir('dsh-306-progress-')
    let nowMs = 1_770_000_000_000
    const tracker = new RoundProgressTracker({
      workbenchDir: dir,
      now: () => nowMs,
      targetGreetsByPlatform: { boss: 3, zhilian: 5 },
      timeBudgetMinutes: 20
    })

    const p1 = tracker.recordEvent('boss', 'default', 'sess-a', {
      kind: 'sourcing_page',
      streamKey: 'search:CNC',
      freshCards: 12,
      exhausted: false
    })
    expect(p1.targetMet).toBe(false)
    expect(p1.exitReason).toBe('in_progress')
    expect(p1.progressBanner).toContain('[本轮进度:')
    expect(p1.progressBanner).toContain('0/3')
    expect(p1.progressBanner).toContain('目标未达标')

    tracker.recordEvent('boss', 'default', 'sess-a', { kind: 'resume_read' })
    tracker.recordEvent('boss', 'default', 'sess-a', { kind: 'invalid_attach_blocked' })
    tracker.recordEvent('boss', 'default', 'sess-a', { kind: 'greet_succeeded' })
    tracker.recordEvent('boss', 'default', 'sess-a', { kind: 'greet_succeeded' })

    // Still at 2/3 after 6 minutes -> still in_progress
    nowMs += 6 * 60_000
    const mid = tracker.getSnapshot('boss', 'default', 'sess-a')
    expect(mid?.targetMet).toBe(false)
    expect(mid?.elapsedMinutes).toBe(6)
    expect(mid?.invalidAttachBlocked).toBe(1)

    // 3rd greet reaches target -> target_greets_reached banner!
    const done = tracker.recordEvent('boss', 'default', 'sess-a', { kind: 'greet_succeeded' })
    expect(done.targetMet).toBe(true)
    expect(done.exitReason).toBe('target_greets_reached')
    expect(done.progressBanner).toContain('[本轮达标:')
    expect(done.progressBanner).toContain('3/3')

    const flushed = await tracker.flushRound('boss', 'default', 'sess-a')
    expect(flushed).not.toBeNull()
    expect(flushed?.greetsSucceeded).toBe(3)
    expect(flushed?.invalidAttachBlocked).toBe(1)

    // Verify 0600 file permissions & zero PII fields
    const telemetryPath = tracker.getTelemetryFilePath()
    const stat = await fs.stat(telemetryPath)
    expect(stat.mode & 0o777).toBe(0o600)
    const rawJsonl = await fs.readFile(telemetryPath, 'utf8')
    expect(rawJsonl).toContain('"platform":"boss"')
    expect(rawJsonl).not.toContain('phone')
    expect(rawJsonl).not.toContain('candidateName')

    // Also test time_budget_reached & all_streams_exhausted exit conditions
    const z1 = tracker.recordEvent('zhilian', 'default', 'sess-b', {
      kind: 'sourcing_page',
      streamKey: 'search:五轴',
      freshCards: 5,
      exhausted: true
    })
    expect(z1.targetMet).toBe(true)
    expect(z1.exitReason).toBe('all_streams_exhausted')
    expect(z1.progressBanner).toContain('词池已全部翻底')

    // Pure goal-driven contract (Item #764): exceeding 20m or 60m MUST NEVER declare targetMet or exit!
    tracker.recordEvent('liepin', 'default', 'sess-c', {
      kind: 'sourcing_page',
      streamKey: 'recommend',
      freshCards: 8,
      exhausted: false
    })
    nowMs += 21 * 60_000
    const lpSnap21 = tracker.getSnapshot('liepin', 'default', 'sess-c')
    expect(lpSnap21?.targetMet).toBe(false)
    expect(lpSnap21?.exitReason).toBe('in_progress')
    expect(lpSnap21?.progressBanner).not.toContain('本轮达标')
    expect(lpSnap21?.progressBanner).not.toContain('20分钟')
    nowMs += 45 * 60_000
    const lpSnap66 = tracker.getSnapshot('liepin', 'default', 'sess-c')
    expect(lpSnap66?.targetMet).toBe(false)
    expect(lpSnap66?.exitReason).toBe('in_progress')
    expect(lpSnap66?.progressBanner).toContain('[本轮进度:')
  })

  it('serves GET /api/recruiting/telemetry/rounds and surfaces round_efficiency_telemetry in diagnostics', async () => {
    const dir = await makeTempDir('dsh-306-telemetry-http-')
    const host = createRecruitingHostPlugin({
      hrWorkspace: dir,
      platformStateRoot: path.join(dir, 'state'),
      secretStoreOptions: { mode: 'memory' }
    })

    try {
      host.roundProgressTracker.recordEvent('boss', 'default', 'sess-http', {
        kind: 'sourcing_page',
        streamKey: 'recommend',
        freshCards: 10,
        exhausted: false
      })
      host.roundProgressTracker.recordEvent('boss', 'default', 'sess-http', { kind: 'resume_read' })
      host.roundProgressTracker.recordEvent('boss', 'default', 'sess-http', { kind: 'greet_succeeded' })
      await host.roundProgressTracker.flushRound('boss', 'default', 'sess-http')
      // Keep a second round active to verify activeRounds projection alongside flushed records
      host.roundProgressTracker.recordEvent('zhilian', 'default', 'sess-http-2', {
        kind: 'sourcing_page',
        streamKey: 'search:CNC',
        freshCards: 6,
        exhausted: false
      })

      const res = await host.httpRouter.handleRequest({
        method: 'GET',
        path: '/api/recruiting/telemetry/rounds',
        query: { limit: '10' }
      })
      expect(res.status).toBe(200)
      const body = res.body as {
        ok: boolean
        data: {
          records: Array<Record<string, unknown>>
          summary: { totalRounds: number; avgGreetsPerRound: number }
          activeRounds: Array<Record<string, unknown>>
        }
      }
      expect(body.ok).toBe(true)
      expect(body.data.records).toHaveLength(1)
      expect(body.data.summary.totalRounds).toBe(1)
      expect(body.data.summary.avgGreetsPerRound).toBe(1)
      expect(body.data.activeRounds).toHaveLength(1)

      const diag = await runRecruitingDiagnostics({
        configStore: host.configStore,
        zhiyuClient: host.zhiyuClient,
        channelCoordinator: host.coordinator,
        cliRunner: host.cliRunner,
        roundProgressTracker: host.roundProgressTracker,
        executor: async () => ({ exitCode: 0, stdout: 'v24.14.1', stderr: '' })
      })
      const telemetryItem = diag.items.find((i) => i.id === 'round_efficiency_telemetry')
      expect(telemetryItem).toBeDefined()
      expect(telemetryItem?.status).toBe('pass')
      expect(telemetryItem?.summary).toContain('1 轮')
    } finally {
      host.dispose()
    }
  })
})

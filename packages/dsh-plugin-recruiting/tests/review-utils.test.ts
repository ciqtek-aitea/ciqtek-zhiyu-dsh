import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import {
  canSelectCandidateForPush,
  computeJobTitleOptions,
  computeRoundStats,
  computeSelectionSummary,
  filterReviewCandidates,
  formatElapsedTimer,
  formatOneIdShort,
  getCandidateCheckboxTooltip,
  groupCandidatesByRoundForPush,
  resolveEnabledPlatform
} from '../src/client/lib/review-utils.js'
import { createDemoRound } from '../src/client/lib/demo-data.js'
import { maskSecret, redactSecrets } from '../src/host/services/secret-store.js'
import { DEFAULT_CHANNEL_REGISTRY } from '../src/shared/schemas.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const srcDir = path.resolve(__dirname, '../src')

async function listAllSourceFiles(dir: string): Promise<string[]> {
  const entries = await fs.readdir(dir, { withFileTypes: true })
  const files: string[] = []
  for (const entry of entries) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      files.push(...(await listAllSourceFiles(full)))
    } else if (/\.(ts|tsx|js|mjs)$/.test(entry.name)) {
      files.push(full)
    }
  }
  return files
}

describe('review-utils + SecretStore redaction + static zero cookies.set invariant', () => {
  it('enforces Policy 2 strict original attachment selection gate & cross-filter summary', () => {
    const demo = createDemoRound()
    const withAtt = demo.candidates.find((c) => c.uid === 'demo-lp-01')!
    const noAtt = demo.candidates.find((c) => c.uid === 'demo-lp-03')!
    const unknownCand = demo.candidates.find((c) => c.uid === 'demo-lp-05')!

    expect(canSelectCandidateForPush(withAtt)).toBe(true)
    expect(canSelectCandidateForPush(noAtt)).toBe(false)
    expect(getCandidateCheckboxTooltip(noAtt)).toContain('缺少本人附件原件')
    expect(canSelectCandidateForPush(unknownCand)).toBe(false)
    expect(getCandidateCheckboxTooltip(unknownCand)).toContain('退出码 4')

    const stats = computeRoundStats(demo.candidates)
    expect(stats.all).toBe(3)
    expect(stats.verifiedAttachment).toBe(2)
    expect(stats.unknown).toBe(1)

    const filtered = filterReviewCandidates(demo.candidates, demo.platform, {
      platform: 'all',
      decision: 'review',
      onlyWithAttachment: false,
      searchQuery: ''
    })
    expect(filtered.map((c) => c.uid)).toEqual(['demo-lp-05'])

    // Selected candidate outside current filter is counted as hiddenSelectedCount; invalid uids ignored
    const summary = computeSelectionSummary(
      demo.candidates,
      filtered,
      new Set(['demo-lp-01', 'demo-lp-03', 'demo-lp-05'])
    )
    expect(summary.validSelectedUids).toEqual(['demo-lp-01'])
    expect(summary.visibleSelectedCount).toBe(0)
    expect(summary.hiddenSelectedCount).toBe(1)

    // Unified cross-round jobTitle filter, onlyWithOriginalResume, fullTextMatchedUids, and multi-round push grouping
    const unified = [
      {
        ...withAtt,
        uid: 'u-1',
        roundId: 'r-hw',
        jobTitle: '高级硬件工程师',
        platform: 'liepin' as const,
        hasArchivedOriginalResume: true
      },
      {
        ...withAtt,
        uid: 'u-2',
        roundId: 'r-sw',
        jobTitle: '高级工业软件工程师',
        platform: 'liepin' as const,
        hasArchivedOriginalResume: false
      },
      {
        ...withAtt,
        uid: 'u-ledger-only',
        roundId: null,
        jobTitle: null,
        platform: 'liepin' as const,
        hasArchivedOriginalResume: true
      }
    ]
    // Verified original attachment without a prior AI review round (`roundId: null`) IS pushable via direct-push round materialization
    expect(canSelectCandidateForPush(unified[2])).toBe(true)
    expect(computeJobTitleOptions(unified)).toEqual([
      { jobTitle: '高级工业软件工程师', count: 1 },
      { jobTitle: '高级硬件工程师', count: 1 }
    ])
    const jobFiltered = filterReviewCandidates(unified, 'liepin', {
      platform: 'all',
      jobTitle: '高级硬件工程师',
      decision: 'all',
      onlyWithAttachment: false,
      onlyWithOriginalResume: true,
      searchQuery: ''
    })
    expect(jobFiltered.map((c) => c.uid)).toEqual(['u-1'])

    const fullTextFiltered = filterReviewCandidates(
      unified,
      'liepin',
      {
        platform: 'all',
        jobTitle: 'all',
        decision: 'all',
        onlyWithAttachment: false,
        searchQuery: 'DEEP-RESUME-ONLY-TOKEN'
      },
      new Set(['u-1'])
    )
    expect(fullTextFiltered.map((c) => c.uid)).toEqual(['u-1'])

    const groups = groupCandidatesByRoundForPush([unified[0], unified[1], unified[2]])
    expect(groups.map((g) => ({ roundId: g.roundId, jobTitle: g.jobTitle, count: g.candidates.length }))).toEqual([
      { roundId: 'r-hw', jobTitle: '高级硬件工程师', count: 1 },
      { roundId: 'r-sw', jobTitle: '高级工业软件工程师', count: 1 },
      { roundId: 'direct-push-liepin-general', jobTitle: '招聘筛选', count: 1 }
    ])
  })

  it('formats timers, OneID prefixes, enabled platforms, and redacts sensitive secrets', () => {
    const start = '2026-12-06T10:00:00Z'
    expect(formatElapsedTimer(start, Date.parse('2026-12-06T10:03:09Z'))).toBe('03:09')
    expect(formatOneIdShort('oneid-8c12a09e-4b21')).toBe('8c12a09e')
    expect(resolveEnabledPlatform('boss', 'liepin', DEFAULT_CHANNEL_REGISTRY)).toBe('boss')
    expect(
      resolveEnabledPlatform('boss', 'liepin', [
        { ...DEFAULT_CHANNEL_REGISTRY[0], availability: 'enabled' },
        { ...DEFAULT_CHANNEL_REGISTRY[1], availability: 'planned' }
      ])
    ).toBe('liepin')

    expect(maskSecret('sk_screening_abcdef1234')).toBe('sk_screening_***1234')
    const redacted = redactSecrets(
      'Authorization: Bearer sk_screening_secret999; UniqueKey=uk_secret; XSRF-TOKEN=xsrf_secret; lt_auth=lt_secret; AccessToken=at_secret'
    )
    expect(redacted).not.toContain('secret999')
    expect(redacted).not.toContain('uk_secret')
    expect(redacted).not.toContain('xsrf_secret')
    expect(redacted).not.toContain('lt_secret')
    expect(redacted).not.toContain('at_secret')
  })

  it('static invariant: ZERO cookies.set calls anywhere in src/', async () => {
    const files = await listAllSourceFiles(srcDir)
    expect(files.length).toBeGreaterThan(10)
    for (const file of files) {
      const content = await fs.readFile(file, 'utf8')
      // Guard policy contains a regex string literal matching cookies.set to BLOCK it; ensure no actual invocation exists anywhere
      const strippedStrings = content.replace(/\/[^/\n]+\/[gimsuy]*/g, '')
      expect(strippedStrings).not.toMatch(/cookies\s*\.\s*set\s*\(/i)
    }
  })
})

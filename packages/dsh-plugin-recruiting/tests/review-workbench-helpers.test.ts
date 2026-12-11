import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import {
  clearNarrowingFiltersForRunningBatch,
  ReviewWorkbench,
  selectVisibleRunningBatches,
  type ReviewWorkbenchProps
} from '../src/client/components/ReviewWorkbench.js'
import { createDemoBatches } from '../src/client/lib/demo-data.js'
import {
  buildFallbackCaptureBatches,
  canSelectCandidateForPush,
  computeDefaultExpandedBatchIds,
  computeRoundFilterOptions,
  countUniqueCandidatesInBatches,
  dedupeCandidatesByUid,
  detectAttachmentFileKind,
  filterCaptureBatches,
  formatBatchOptionLabel,
  formatBatchRelativeTime,
  formatCandidateCaptureTime,
  isUnratedCandidate,
  resolveEffectiveDocMode,
  resolvePrimaryPushAction,
  resolveSmartDefaultDocMode,
  splitTextWithCitations,
  toBatchEntryKey
} from '../src/client/lib/review-utils.js'
import type {
  CaptureBatchView,
  ReviewCandidate,
  RoundSummary,
  TalentPoolArchivedAttachment,
  TalentPoolCandidateDetail
} from '../src/shared/types.js'

function makeCandidate(overrides: Partial<ReviewCandidate> = {}): ReviewCandidate {
  return {
    uid: 'cand-1',
    name: '陆冰冰',
    decision: 'recommend',
    score: 86,
    summary: '9年高速多层板研发经验',
    evidence: [
      {
        claim: '主导 10~18 层高速单板硬件全流程研发',
        sourceQuote: '主导10-18层高速数字单板及6Kpin背板硬件全流程设计'
      },
      {
        claim: '熟悉 SI/PI 仿真与量产导入',
        sourceQuote: '完成DDR5/PCIe Gen4高速信号SI/PI仿真验证'
      }
    ],
    gaps: [],
    draftReason: '硬件功底扎实，建议安排一面。',
    attachment: {
      kind: 'original_attachment',
      verified: true,
      localPath: '/tmp/lu.pdf',
      sha256: 'abc1234567890',
      filename: '陆冰冰_高级硬件工程师_简历.pdf',
      sizeLabel: '420 KB'
    },
    pushState: {
      status: 'not_pushed',
      requestId: null,
      batchId: null
    },
    roundId: 'round-hw-01',
    jobTitle: '高级硬件工程师',
    platform: 'liepin',
    ...overrides
  }
}

describe('ReviewWorkbench Editorial Reading Desk pure helpers', () => {
  it('selects smart default doc mode: verified PDF -> pdf, verified Word -> pdf (word kind), online-only -> resume', () => {
    const pdfCand = makeCandidate()
    expect(detectAttachmentFileKind(pdfCand)).toBe('pdf')
    expect(resolveSmartDefaultDocMode(pdfCand)).toBe('pdf')
    expect(resolveEffectiveDocMode(pdfCand, undefined)).toBe('pdf')

    const wordCand = makeCandidate({
      uid: 'cand-word',
      attachment: {
        kind: 'original_attachment',
        verified: true,
        localPath: '/tmp/resume.docx',
        sha256: 'def1234567890',
        filename: '张工_硬件架构师.docx',
        sizeLabel: '188 KB'
      }
    })
    expect(detectAttachmentFileKind(wordCand)).toBe('word')
    expect(resolveSmartDefaultDocMode(wordCand)).toBe('pdf')
    expect(resolveEffectiveDocMode(wordCand, 'resume')).toBe('resume')

    const archivedWord: TalentPoolArchivedAttachment = {
      kind: 'original_attachment',
      verified: true,
      localPath: '/tmp/legacy.doc',
      archivedPath: '/tmp/archived/legacy.doc',
      sha256: 'wordsha123',
      filename: '历史简历.doc',
      mimeType: 'application/msword',
      sizeBytes: 98_000,
      archivedAt: '2026-12-08T10:00:00Z'
    }
    const onlineInRoundButArchivedWord = makeCandidate({
      uid: 'cand-archived-word',
      attachment: {
        kind: 'none',
        verified: false,
        localPath: null,
        sha256: null,
        filename: null
      }
    })
    expect(detectAttachmentFileKind(onlineInRoundButArchivedWord, archivedWord)).toBe('word')
    expect(resolveSmartDefaultDocMode(onlineInRoundButArchivedWord, archivedWord)).toBe('pdf')

    const onlineOnlyCand = makeCandidate({
      uid: 'cand-online',
      attachment: {
        kind: 'none',
        verified: false,
        localPath: null,
        sha256: null,
        filename: null
      }
    })
    expect(detectAttachmentFileKind(onlineOnlyCand)).toBe('none')
    expect(resolveSmartDefaultDocMode(onlineOnlyCand)).toBe('resume')
    // Requesting 'pdf' when candidate has no verified original gracefully falls back to 'resume'
    expect(resolveEffectiveDocMode(onlineOnlyCand, 'pdf')).toBe('resume')
    expect(resolveEffectiveDocMode(onlineOnlyCand, 'raw')).toBe('raw')
  })

  it('matches exact and whitespace-normalized citation sourceQuotes for live resume highlighting', () => {
    const cand = makeCandidate()
    const resumeText =
      '工作职责：主导10-18层高速数字单板及6Kpin背板硬件全流程设计，并完成DDR5/PCIe\nGen4高速信号SI/PI仿真验证，一次投板成功。'

    const segsActive1 = splitTextWithCitations(resumeText, cand.evidence, 1)
    expect(segsActive1.map((s) => s.text).join('')).toBe(resumeText)
    const activeMatch = segsActive1.find((s) => s.citationIndex === 1)
    expect(activeMatch).toEqual({
      text: '主导10-18层高速数字单板及6Kpin背板硬件全流程设计',
      citationIndex: 1,
      isActive: true
    })
    const secondMatch = segsActive1.find((s) => s.citationIndex === 2)
    expect(secondMatch).toEqual({
      text: '完成DDR5/PCIe\nGen4高速信号SI/PI仿真验证',
      citationIndex: 2,
      isActive: false
    })

    // Switching active citation to [2] activates segment [2]
    const segsActive2 = splitTextWithCitations(resumeText, cand.evidence, 2)
    expect(segsActive2.find((s) => s.citationIndex === 1)?.isActive).toBe(false)
    expect(segsActive2.find((s) => s.citationIndex === 2)?.isActive).toBe(true)

    // Non-matching text returns a single untouched segment
    const plain = splitTextWithCitations('完全无关的段落', cand.evidence, 1)
    expect(plain).toEqual([{ text: '完全无关的段落', citationIndex: null, isActive: false }])
  })

  it('enforces Strategy 2 original-attachment push gating and exit-code-4 unknown-state lock', () => {
    const readyCand = makeCandidate()
    expect(canSelectCandidateForPush(readyCand)).toBe(true)
    expect(resolvePrimaryPushAction(readyCand)).toBe('push_ready')

    const noAttCand = makeCandidate({
      uid: 'cand-no-att',
      attachment: {
        kind: 'none',
        verified: false,
        localPath: null,
        sha256: null,
        filename: null
      }
    })
    expect(canSelectCandidateForPush(noAttCand)).toBe(false)
    expect(resolvePrimaryPushAction(noAttCand)).toBe('locked_no_attachment')

    const unverifiedAttCand = makeCandidate({
      uid: 'cand-unverified',
      attachment: {
        kind: 'original_attachment',
        verified: false,
        localPath: '/tmp/unverified.pdf',
        sha256: null,
        filename: 'unverified.pdf'
      }
    })
    expect(canSelectCandidateForPush(unverifiedAttCand)).toBe(false)
    expect(resolvePrimaryPushAction(unverifiedAttCand)).toBe('locked_no_attachment')

    const unknownCand = makeCandidate({
      uid: 'cand-unknown',
      pushState: {
        status: 'unknown',
        requestId: 'req_20261208_0914_a7c2',
        batchId: null,
        lastError: 'exit code 4 timeout'
      }
    })
    // Exit code 4 unknown state MUST NEVER be selectable or pushable — only read-only reconcile!
    expect(canSelectCandidateForPush(unknownCand)).toBe(false)
    expect(resolvePrimaryPushAction(unknownCand)).toBe('unknown_reconcile')

    const pushedCand = makeCandidate({
      uid: 'cand-pushed',
      pushState: {
        status: 'succeeded',
        requestId: 'req_done',
        batchId: 'ZY-20261208'
      }
    })
    expect(canSelectCandidateForPush(pushedCand)).toBe(false)
    expect(resolvePrimaryPushAction(pushedCand)).toBe('view_zhiyu_batch')

    const directAttachmentLedgerCand = makeCandidate({
      uid: 'cand-direct-att',
      roundId: null
    })
    // Verified original attachment with `roundId: null` (e.g. proactive IM attachment) is directly pushable!
    expect(canSelectCandidateForPush(directAttachmentLedgerCand)).toBe(true)
    expect(resolvePrimaryPushAction(directAttachmentLedgerCand)).toBe('push_ready')

    const noAttLedgerCand = makeCandidate({
      uid: 'cand-no-att-ledger',
      roundId: null,
      attachment: {
        kind: 'none',
        verified: false,
        localPath: null,
        sha256: null,
        filename: null
      }
    })
    expect(canSelectCandidateForPush(noAttLedgerCand)).toBe(false)
    expect(resolvePrimaryPushAction(noAttLedgerCand)).toBe('locked_no_attachment')
  })

  it('builds round filter options from both RoundSummary list and candidate roundIds', () => {
    const rounds: RoundSummary[] = [
      {
        roundId: 'round-1208-zhilian',
        platform: 'zhilian',
        jobTitle: 'AI效率经理',
        jobKey: 'ai-eff',
        updatedAt: '2026-12-08T10:00:00+08:00',
        candidateCount: 3,
        recommendCount: 1,
        verifiedAttachmentCount: 0,
        pushedCount: 0,
        unknownCount: 0
      }
    ]
    const cands = [
      makeCandidate({ uid: 'c1', roundId: 'round-1208-zhilian', platform: 'zhilian', jobTitle: 'AI效率经理' }),
      makeCandidate({ uid: 'c2', roundId: 'round-1207-hw', platform: 'liepin', jobTitle: '高级硬件工程师' })
    ]
    const options = computeRoundFilterOptions(cands, rounds)
    expect(options).toHaveLength(2)
    expect(options[0]).toMatchObject({
      roundId: 'round-1208-zhilian',
      count: 3
    })
    expect(options[0].label).toContain('智联')
    expect(options[1]).toMatchObject({
      roundId: 'round-1207-hw',
      count: 1
    })
  })

  it('renders Resume-First Editorial Reading Desk states without 8-column table or yellow Strategy 2 banner', () => {
    const noop = () => undefined
    const baseProps: ReviewWorkbenchProps = {
      candidates: [],
      selectedUids: new Set(),
      onToggleSelect: noop,
      onToggleSelectAllVisible: noop,
      onClearSelection: noop,
      inspectorOpen: true,
      activeCandidateUid: null,
      inspectorTab: 'resume',
      highlightedCitation: null,
      onOpenInspector: noop,
      onCloseInspector: noop,
      onChangeInspectorTab: noop,
      onHighlightCitation: noop,
      onUpdateCandidate: noop,
      onOpenPushPreview: noop,
      onOpenUnknownReconcile: noop,
      onOpenAttachmentPreview: noop,
      onOpenZhiyuBatch: noop,
      onStartQuickSourcing: noop
    }

    // 1. Verified PDF candidate -> renders iframe bound to verified URL + active Push button, no <table>
    const pdfCand = makeCandidate()
    const pdfHtml = renderToStaticMarkup(
      createElement(ReviewWorkbench, {
        ...baseProps,
        candidates: [pdfCand],
        activeCandidateUid: pdfCand.uid,
        attachmentDownloadUrl: '/api/recruiting/talent-pool/cand-1/attachment'
      })
    )
    expect(pdfHtml).toContain('editorial-review-workbench')
    expect(pdfHtml).toContain('<iframe')
    expect(pdfHtml).toContain('/api/recruiting/talent-pool/cand-1/attachment')
    expect(pdfHtml).toContain('stage-push-btn')
    expect(pdfHtml).not.toContain('<table')

    // 2. Verified Word candidate -> renders clean Word viewer card + switch to online resume (never forged to PDF)
    const wordCand = makeCandidate({
      uid: 'cand-word',
      attachment: {
        kind: 'original_attachment',
        verified: true,
        localPath: '/tmp/resume.docx',
        sha256: 'wordsha123456',
        filename: '张工_硬件简历.docx',
        sizeLabel: '164 KB'
      }
    })
    const wordHtml = renderToStaticMarkup(
      createElement(ReviewWorkbench, {
        ...baseProps,
        candidates: [wordCand],
        activeCandidateUid: wordCand.uid,
        attachmentDownloadUrl: '/api/recruiting/talent-pool/cand-word/attachment'
      })
    )
    expect(wordHtml).toContain('word-attachment-viewer')
    expect(wordHtml).toContain('张工_硬件简历.docx')
    expect(wordHtml).toContain('阅读在线简历')

    // 3. Online-only candidate -> A4 paper online resume, soft locked Push button + tooltip, NO yellow banner
    const onlineCand = makeCandidate({
      uid: 'cand-online',
      name: '胡先生',
      platform: 'zhilian',
      jobTitle: 'AI效率经理',
      attachment: {
        kind: 'none',
        verified: false,
        localPath: null,
        sha256: null,
        filename: null
      }
    })
    const onlineDetail: TalentPoolCandidateDetail = {
      profile: {
        schemaVersion: 1,
        uid: 'cand-online',
        platform: 'zhilian',
        candidateRef: null,
        candidateId: null,
        resumeId: null,
        encodeUsercId: null,
        name: '胡先生',
        city: '合肥',
        education: '本科 · 安徽工程大学',
        experienceYears: '5年',
        currentTitle: 'AI应用开发工程师',
        company: '安徽优旦科技',
        salary: null,
        latestDecision: 'recommend',
        latestScore: 84,
        latestJobTitle: 'AI效率经理',
        latestRoundId: 'round-1',
        latestSummary: onlineCand.summary,
        latestDraftReason: onlineCand.draftReason,
        latestPushState: onlineCand.pushState,
        evaluationCount: 1,
        evaluations: [],
        hasOriginalResume: true,
        originalResumeSha256: 'resumesha1234567890',
        originalResumeCharCount: 3609,
        originalResumeArchivedAt: '2026-12-08T10:00:00Z',
        attachment: {
          kind: 'none',
          verified: false,
          localPath: null,
          archivedPath: null,
          sha256: null,
          filename: null,
          mimeType: null,
          sizeBytes: null,
          archivedAt: null
        },
        firstSeenAt: '2026-12-08T10:00:00Z',
        lastEvaluatedAt: '2026-12-08T10:00:00Z',
        updatedAt: '2026-12-08T10:00:00Z'
      },
      originalResume: {
        schemaVersion: 1,
        uid: 'cand-online',
        platform: 'zhilian',
        candidateRef: null,
        candidateId: null,
        resumeId: null,
        jobId: null,
        requestId: null,
        archivedAt: '2026-12-08T10:00:00Z',
        source: 'zhilian-online',
        responseSha256: 'resumesha1234567890',
        charCount: 3609,
        fullText: '胡先生完整在线简历原文',
        sections: [],
        structured: {
          baseInfo: {
            name: '胡先生',
            sex: '男',
            age: '28',
            city: '合肥',
            company: '安徽优旦科技',
            title: 'AI应用开发工程师',
            industry: '新能源',
            salary: null,
            workYears: '5年',
            workStatus: '在职-正在找工作',
            refreshDate: null
          },
          jobWants: [
            {
              titles: ['AI效率经理'],
              industries: ['智能制造'],
              cities: ['合肥'],
              salary: '20-25K',
              labels: []
            }
          ],
          eduExperiences: [
            {
              school: '安徽工程大学',
              major: '数据科学与大数据技术',
              degree: '本科',
              period: '2017-2021',
              duration: '4年',
              tags: [],
              tips: null,
              isFullTime: true
            }
          ],
          workExperiences: [
            {
              company: '安徽优旦科技',
              title: 'AI应用开发工程师',
              period: '2021-至今',
              duration: '5年',
              industry: '新能源',
              companyScale: null,
              companyKind: null,
              workType: null,
              subordinate: null,
              duty: '主导工业电池智能运维 MCP+Agent+RAG 落地，日均取数 2000 次效率提升 80%。',
              tips: null
            }
          ],
          projectExperiences: [],
          languages: [],
          tags: ['MCP', 'Agent', 'RAG'],
          selfDescr: '具备扎实的工业 AI 应用落地经验。',
          additionalInfo: null,
          credentialNames: [],
          researchExperiences: [],
          paperAchievements: [],
          brights: ['工业 Agent 落地经验扎实'],
          risks: [],
          intentionSummary: null
        },
        resumeDetailVo: null,
        intentionVo: null,
        resumeBrightRiskVo: null,
        completeness: null
      }
    }
    const onlineHtml = renderToStaticMarkup(
      createElement(ReviewWorkbench, {
        ...baseProps,
        candidates: [onlineCand],
        activeCandidateUid: onlineCand.uid,
        talentDetail: onlineDetail
      })
    )
    expect(onlineHtml).toContain('er-resume-paper')
    expect(onlineHtml).toContain('stage-push-locked-btn')
    expect(onlineHtml).toContain('在线简历')
    expect(onlineHtml).toContain('安徽优旦科技')
    expect(onlineHtml).not.toContain('locked-no-att-badge')

    // 4. Exit-code-4 unknown candidate -> ONLY reconcile button, never push button
    const unknownCand = makeCandidate({
      uid: 'cand-unknown',
      pushState: {
        status: 'unknown',
        requestId: 'req_exit4_lock',
        batchId: null
      }
    })
    const unknownHtml = renderToStaticMarkup(
      createElement(ReviewWorkbench, {
        ...baseProps,
        candidates: [unknownCand],
        activeCandidateUid: unknownCand.uid
      })
    )
    expect(unknownHtml).toContain('stage-reconcile-btn')
    expect(unknownHtml).toContain('状态未知 · 只读对账')
    expect(unknownHtml).not.toContain('stage-push-btn')

    // 5. P1-1 copy dedup (top bar uses 深色/浅色; doc bar uses 暖白纸面) & P1-2 unrated legacy candidate (score === 0)
    const unratedCand = makeCandidate({
      uid: 'cand-unrated',
      name: '历史留痕人选',
      score: 0,
      decision: 'review',
      evidence: [],
      attachment: {
        kind: 'none',
        verified: false,
        localPath: null,
        sha256: null,
        filename: null
      }
    })
    expect(isUnratedCandidate(unratedCand)).toBe(true)
    expect(isUnratedCandidate(pdfCand)).toBe(false)
    expect(isUnratedCandidate(makeCandidate({ score: 0 }))).toBe(false)

    const unratedHtml = renderToStaticMarkup(
      createElement(ReviewWorkbench, {
        ...baseProps,
        candidates: [unratedCand],
        activeCandidateUid: unratedCand.uid,
        deskThemeMode: 'dark-warm'
      })
    )
    expect(unratedHtml).toContain('is-unrated')
    expect(unratedHtml).toContain('未评')
    expect(unratedHtml).not.toContain('AI 0')
    expect(unratedHtml).toContain('>深色<')
    expect(unratedHtml).toContain('>暖白纸面<')
  })

  it('enforces P0-1 height/scroll lock and P0-2 narrow container rail hiding in recruiting.css', async () => {
    const dir = path.dirname(fileURLToPath(import.meta.url))
    const cssPath = path.resolve(dir, '../src/client/styles/recruiting.css')
    const css = await fs.readFile(cssPath, 'utf8')

    // P0-1: Root height chain + independent scroll containers
    expect(css).toMatch(/\.dsh-recruiting-root\s*\{[^}]*height:\s*100%;[^}]*min-height:\s*0;[^}]*overflow:\s*hidden;/s)
    expect(css).toMatch(/\.dsh-recruiting-root\s+\.er-candidate-list\s*\{[^}]*flex:\s*1 1 0%;[^}]*min-height:\s*0;[^}]*overflow-y:\s*auto;[^}]*overscroll-behavior:\s*contain;/s)
    expect(css).toMatch(/\.dsh-recruiting-root\s+\.er-desk-mat\s*\{[^}]*flex:\s*1 1 0%;[^}]*min-height:\s*0;[^}]*overflow-y:\s*auto;[^}]*overscroll-behavior:\s*contain;/s)

    // P0-2: <= 1039px hidden drawer visibility + <= 720px single-panel display: none when closed
    expect(css).toMatch(/@container er-workbench \(max-width:\s*1039px\)[\s\S]*\.er-rail\s*\{[^}]*visibility:\s*hidden;[^}]*pointer-events:\s*none;/s)
    expect(css).toMatch(/@container er-workbench \(max-width:\s*720px\)[\s\S]*\.er-rail\s*\{[^}]*display:\s*none;/s)
    expect(css).toMatch(/@container er-workbench \(max-width:\s*720px\)[\s\S]*\.er-rail\.is-open\s*\{[^}]*display:\s*flex;[^}]*position:\s*absolute;[^}]*inset:\s*0;/s)
  })

  it('formats timeline batch labels, relative timestamps, filters empty batches, and builds deterministic fallback batches', () => {
    const now = new Date(2026, 11, 8, 15, 30, 0).getTime()
    const todayIso = new Date(2026, 11, 8, 14, 2, 0).toISOString()
    const yesterdayIso = new Date(2026, 11, 7, 15, 30, 0).toISOString()
    const earlierIso = new Date(2026, 11, 4, 9, 5, 0).toISOString()

    expect(formatBatchRelativeTime(todayIso, now)).toBe('今天 14:02')
    expect(formatBatchRelativeTime(yesterdayIso, now)).toBe('昨天 15:30')
    expect(formatBatchRelativeTime(earlierIso, now)).toBe('12-04 09:05')

    expect(formatCandidateCaptureTime(todayIso, now)).toBe('14:02')
    expect(formatCandidateCaptureTime(yesterdayIso, now)).toBe('12-07 15:30')
    expect(toBatchEntryKey('batch-2', 'cand-1')).toBe('batch-2::cand-1')

    const demoBatches = createDemoBatches(now)
    expect(demoBatches).toHaveLength(2)
    expect(demoBatches[0]!.batchNumber).toBe(2)
    expect(demoBatches[0]!.isLatest).toBe(true)
    expect(demoBatches[1]!.batchNumber).toBe(1)
    expect(demoBatches[1]!.isLatest).toBe(false)
    expect(countUniqueCandidatesInBatches(demoBatches)).toBe(3)
    expect(dedupeCandidatesByUid(demoBatches.flatMap((b) => b.candidates))).toHaveLength(3)

    const optLabel = formatBatchOptionLabel(demoBatches[0]!, now)
    expect(optLabel).toContain('#2 · 最新')
    expect(optLabel).toContain('猎聘')
    expect(optLabel).toContain('(2人)')

    // Filtering omits batches with 0 matching candidates
    const filteredOnlyUnknown = filterCaptureBatches(demoBatches, {
      platform: 'all',
      jobTitle: 'all',
      decision: 'review',
      onlyWithAttachment: true,
      searchQuery: '王凯文'
    })
    expect(filteredOnlyUnknown).toHaveLength(1)
    expect(filteredOnlyUnknown[0]!.batchId).toBe('demo-batch-01')
    expect(filteredOnlyUnknown[0]!.candidates).toHaveLength(1)

    // Fallback grouping splits >15-minute gaps deterministically
    const fallbackBatches = buildFallbackCaptureBatches([
      makeCandidate({ uid: 'f1', roundId: null, originalResumeArchivedAt: '2026-12-08T10:00:00Z' }),
      makeCandidate({ uid: 'f2', roundId: null, originalResumeArchivedAt: '2026-12-08T10:06:00Z' }),
      makeCandidate({ uid: 'f3', roundId: null, originalResumeArchivedAt: '2026-12-08T10:45:00Z' })
    ])
    expect(fallbackBatches).toHaveLength(2)
    expect(fallbackBatches[0]!.batchNumber).toBe(2)
    expect(fallbackBatches[0]!.isLatest).toBe(true)
    expect(fallbackBatches[0]!.candidates.map((c) => c.uid)).toEqual(['f3'])
    expect(fallbackBatches[1]!.batchNumber).toBe(1)
    expect(fallbackBatches[1]!.candidates.map((c) => c.uid)).toEqual(['f1', 'f2'])
  })

  it('renders 3-batch timeline with newest 2 expanded, older collapsed, repeat badge, and composite snapshot selection', () => {
    const noop = () => undefined
    const baseProps: ReviewWorkbenchProps = {
      candidates: [],
      selectedUids: new Set(),
      onToggleSelect: noop,
      onToggleSelectAllVisible: noop,
      onClearSelection: noop,
      inspectorOpen: true,
      activeCandidateUid: null,
      inspectorTab: 'resume',
      highlightedCitation: null,
      onOpenInspector: noop,
      onCloseInspector: noop,
      onChangeInspectorTab: noop,
      onHighlightCitation: noop,
      onUpdateCandidate: noop,
      onOpenPushPreview: noop,
      onOpenUnknownReconcile: noop,
      onOpenAttachmentPreview: noop,
      onOpenZhiyuBatch: noop,
      onStartQuickSourcing: noop
    }

    const batches: CaptureBatchView[] = [
      {
        batchId: 'b-3',
        batchNumber: 3,
        platform: 'zhilian',
        jobTitle: 'AI效率经理',
        roundId: 'r-3',
        source: 'ai_turn',
        createdAt: '2026-12-08T14:02:00.000Z',
        updatedAt: '2026-12-08T14:02:00.000Z',
        candidateCount: 1,
        isLatest: true,
        candidates: [
          makeCandidate({
            uid: 'repeat-1',
            name: '复筛甲',
            platform: 'zhilian',
            jobTitle: 'AI效率经理',
            score: 94,
            decision: 'recommend',
            summary: '第3批最新复筛快照',
            batchId: 'b-3',
            batchNumber: 3,
            capturedAt: '2026-12-08T14:02:00.000Z',
            occurrenceCount: 2,
            occurrenceIndex: 2
          })
        ]
      },
      {
        batchId: 'b-2',
        batchNumber: 2,
        platform: 'zhilian',
        jobTitle: 'AI效率经理',
        roundId: 'r-2',
        source: 'ai_turn',
        createdAt: '2026-12-07T15:30:00.000Z',
        updatedAt: '2026-12-07T15:30:00.000Z',
        candidateCount: 1,
        isLatest: false,
        candidates: [
          makeCandidate({
            uid: 'repeat-1',
            name: '复筛甲',
            platform: 'zhilian',
            jobTitle: 'AI效率经理',
            score: 81,
            decision: 'review',
            summary: '第2批历史初筛快照',
            batchId: 'b-2',
            batchNumber: 2,
            capturedAt: '2026-12-07T15:30:00.000Z',
            occurrenceCount: 2,
            occurrenceIndex: 1
          })
        ]
      },
      {
        batchId: 'b-1',
        batchNumber: 1,
        platform: 'liepin',
        jobTitle: null,
        roundId: null,
        source: 'legacy_inferred',
        createdAt: '2026-12-05T10:00:00.000Z',
        updatedAt: '2026-12-05T10:00:00.000Z',
        candidateCount: 1,
        isLatest: false,
        candidates: [
          makeCandidate({
            uid: 'old-1',
            name: '折叠旧人选',
            platform: 'liepin',
            jobTitle: null,
            roundId: null,
            score: 0,
            evidence: [],
            batchId: 'b-1',
            batchNumber: 1,
            capturedAt: '2026-12-05T10:00:00.000Z',
            occurrenceCount: 1,
            occurrenceIndex: 1
          })
        ]
      }
    ]

    expect([...computeDefaultExpandedBatchIds(batches, 2)]).toEqual(['b-3', 'b-2'])

    // Selecting repeat-1 in Batch #2 shows Batch #2's historical snapshot (81分) & provenance
    const htmlBatch2 = renderToStaticMarkup(
      createElement(ReviewWorkbench, {
        ...baseProps,
        batches,
        activeCandidateUid: 'repeat-1',
        activeCandidateBatchId: 'b-2'
      })
    )
    expect(htmlBatch2).toContain('全部抓取批次 (3 批 · 2 人)')
    expect(htmlBatch2).toContain('data-testid="batch-group-3"')
    expect(htmlBatch2).toContain('data-testid="batch-group-2"')
    expect(htmlBatch2).toContain('data-testid="batch-group-1"')
    expect(htmlBatch2).toContain('第2/2批')
    expect(htmlBatch2).toContain('第1/2批')
    expect(htmlBatch2).toContain('data-cand-entry-key="b-3::repeat-1"')
    expect(htmlBatch2).toContain('data-cand-entry-key="b-2::repeat-1"')
    // Batch #1 is collapsed by default so `折叠旧人选` card body is not rendered
    expect(htmlBatch2).not.toContain('data-cand-entry-key="b-1::old-1"')
    // Right stage displays Batch #2 historical snapshot and provenance chip
    expect(htmlBatch2).toContain('data-testid="stage-batch-provenance"')
    expect(htmlBatch2).toContain('第 2 批')
    expect(htmlBatch2).toContain('共出现在 2 个批次')
    expect(htmlBatch2).toContain('第2批历史初筛快照')
  })

  it('renders live running batch with spinning circle icon even at 0 candidates, and live capturing badge on unrated candidates inside running batch', () => {
    const noop = () => undefined
    const baseProps: ReviewWorkbenchProps = {
      candidates: [],
      selectedUids: new Set(),
      onToggleSelect: noop,
      onToggleSelectAllVisible: noop,
      onClearSelection: noop,
      inspectorOpen: true,
      activeCandidateUid: null,
      inspectorTab: 'resume',
      highlightedCitation: null,
      onOpenInspector: noop,
      onCloseInspector: noop,
      onChangeInspectorTab: noop,
      onHighlightCitation: noop,
      onUpdateCandidate: noop,
      onOpenPushPreview: noop,
      onOpenUnknownReconcile: noop,
      onOpenAttachmentPreview: noop,
      onOpenZhiyuBatch: noop,
      onStartQuickSourcing: noop
    }

    const emptyRunningBatch: CaptureBatchView = {
      batchId: 'live-b-1',
      batchNumber: 1,
      platform: 'zhilian',
      jobTitle: 'AI效率经理',
      roundId: null,
      source: 'ai_turn',
      createdAt: '2026-12-08T14:55:00.000Z',
      updatedAt: '2026-12-08T14:55:00.000Z',
      candidateCount: 0,
      isLatest: true,
      status: 'running',
      activityStage: 'capturing_resumes',
      activityLabel: '正在抓取简历',
      candidates: []
    }

    expect(formatBatchOptionLabel(emptyRunningBatch)).toContain(
      '#1 · 进行中 · 正在抓取简历 · 智联 · AI效率经理 (抓取中)'
    )
    expect(
      filterCaptureBatches([emptyRunningBatch], {
        platform: 'all',
        jobTitle: 'all',
        decision: 'all',
        onlyWithAttachment: false,
        searchQuery: ''
      })
    ).toHaveLength(1)
    expect(
      filterCaptureBatches([emptyRunningBatch], {
        platform: 'boss',
        jobTitle: 'all',
        decision: 'all',
        onlyWithAttachment: false,
        searchQuery: ''
      })
    ).toHaveLength(0)

    // 1. Running batch with 0 candidates at top of filteredBatches -> strictly ONE single crisp running row (#1 header),
    //    NO duplicate top `rail-running-batch-pill` and NO redundant dashed `batch-running-placeholder-*` box!
    const htmlZero = renderToStaticMarkup(
      createElement(ReviewWorkbench, {
        ...baseProps,
        batches: [emptyRunningBatch]
      })
    )
    expect(htmlZero).not.toContain('当前私有工作区暂无已评审候选人')
    expect(htmlZero).not.toContain('data-testid="rail-running-batch-pill"')
    expect(htmlZero).toContain('data-testid="batch-running-badge-1"')
    expect(htmlZero).not.toContain('data-testid="batch-running-placeholder-1"')
    expect(htmlZero).not.toContain('er-batch-running-empty')
    expect(htmlZero).toContain('er-batch-running-label min-w-0 truncate')
    expect(htmlZero).toContain('er-batch-count shrink-0 whitespace-nowrap tabular-nums')
    expect(htmlZero).toContain('er-batch-scope-btn shrink-0 whitespace-nowrap')
    expect(htmlZero).toContain('正在抓取简历')
    expect(htmlZero).toContain('er-batch-spinner')
    expect(htmlZero).toContain('animate-spin')

    // 1b. When 📎 有原件 (`onlyWithAttachment`) or 人工: 未审 (`humanFilter: 'unreviewed'`) hides the 0-candidate running batch
    //     from filteredBatches, `rail-running-batch-pill` MUST STILL render (strictly 1 indicator, zero duplicate header)!
    const htmlOnlyAtt = renderToStaticMarkup(
      createElement(ReviewWorkbench, {
        ...baseProps,
        batches: [emptyRunningBatch],
        initialFilters: { onlyWithAttachment: true, attachmentFilter: 'has_attachment' }
      })
    )
    expect(htmlOnlyAtt).toContain('data-testid="rail-running-batch-pill"')
    expect(htmlOnlyAtt).not.toContain('data-testid="batch-running-badge-1"')
    expect(htmlOnlyAtt).toContain('智联 · 正在抓取简历 · #1')

    const htmlUnreviewed = renderToStaticMarkup(
      createElement(ReviewWorkbench, {
        ...baseProps,
        batches: [emptyRunningBatch],
        initialFilters: { humanFilter: 'unreviewed' }
      })
    )
    expect(htmlUnreviewed).toContain('data-testid="rail-running-batch-pill"')
    expect(htmlUnreviewed).not.toContain('data-testid="batch-running-badge-1"')

    // 1c. Platform filter still scopes `rail-running-batch-pill` cleanly, and concurrent running batches show `(+N)` suffix
    const liepinRunningBatch: CaptureBatchView = {
      ...emptyRunningBatch,
      batchId: 'live-b-13',
      batchNumber: 13,
      platform: 'liepin',
      activityLabel: '正在打招呼并入审阅台'
    }
    const htmlPlatformMismatch = renderToStaticMarkup(
      createElement(ReviewWorkbench, {
        ...baseProps,
        batches: [liepinRunningBatch],
        initialFilters: { platform: 'boss', onlyWithAttachment: true, attachmentFilter: 'has_attachment' }
      })
    )
    expect(htmlPlatformMismatch).not.toContain('data-testid="rail-running-batch-pill"')

    const htmlConcurrent = renderToStaticMarkup(
      createElement(ReviewWorkbench, {
        ...baseProps,
        batches: [liepinRunningBatch, emptyRunningBatch],
        initialFilters: { platform: 'all', onlyWithAttachment: true, attachmentFilter: 'has_attachment' }
      })
    )
    expect(htmlConcurrent).toContain('data-testid="rail-running-batch-pill"')
    expect(htmlConcurrent).toContain('猎聘 · 正在打招呼并入审阅台 · #13 (+1)')
    expect(selectVisibleRunningBatches([liepinRunningBatch, emptyRunningBatch], 'liepin')).toHaveLength(1)
    expect(selectVisibleRunningBatches([liepinRunningBatch, emptyRunningBatch], 'all')).toHaveLength(2)

    // 1d. Clicking `rail-running-batch-pill` clears narrowing candidate filters (preserving platform) so the running batch is revealed
    const narrowedFilters = {
      platform: 'liepin' as const,
      accountId: 'acc-1',
      sourcingChannel: 'recommend' as const,
      jobTitle: 'AI效率经理',
      decision: 'recommend' as const,
      humanFilter: 'unreviewed' as const,
      attachmentFilter: 'has_attachment' as const,
      onlyWithAttachment: true,
      onlyWithOriginalResume: true,
      searchQuery: '激光'
    }
    expect(filterCaptureBatches([liepinRunningBatch], narrowedFilters)).toHaveLength(0)
    const clearedFilters = clearNarrowingFiltersForRunningBatch(narrowedFilters)
    expect(clearedFilters).toEqual({
      platform: 'liepin',
      accountId: 'all',
      sourcingChannel: 'all',
      jobTitle: 'all',
      decision: 'all',
      humanFilter: 'all',
      attachmentFilter: 'all',
      onlyWithAttachment: false,
      onlyWithOriginalResume: false,
      searchQuery: ''
    })
    expect(filterCaptureBatches([liepinRunningBatch], clearedFilters)).toHaveLength(1)

    // 2. Running batch with freshly captured unrated candidate -> live spinning capturing indicator + stage running provenance
    const liveWithCand: CaptureBatchView = {
      ...emptyRunningBatch,
      batchNumber: 4,
      candidateCount: 1,
      candidates: [
        makeCandidate({
          uid: 'live-cand-1',
          name: '刚抓人选',
          platform: 'zhilian',
          jobTitle: 'AI效率经理',
          roundId: null,
          score: 0,
          evidence: [],
          batchId: 'live-b-1',
          batchNumber: 4,
          capturedAt: '2026-12-08T14:56:00.000Z',
          attachment: {
            kind: 'none',
            verified: false,
            localPath: null,
            sha256: null,
            filename: null
          }
        })
      ]
    }
    expect(formatBatchOptionLabel(liveWithCand)).toContain('(1人)')

    const htmlWithCand = renderToStaticMarkup(
      createElement(ReviewWorkbench, {
        ...baseProps,
        batches: [liveWithCand],
        activeCandidateUid: 'live-cand-1',
        activeCandidateBatchId: 'live-b-1'
      })
    )
    expect(htmlWithCand).toContain('已抓 1 人')
    expect(htmlWithCand).toContain('抓取中')
    expect(htmlWithCand).toContain('er-cand-capturing-label')
    expect(htmlWithCand).toContain('er-stage-batch-chip tabular-nums is-running')
    expect(htmlWithCand).toContain('第 4 批 · 正在抓取简历')
  })
})

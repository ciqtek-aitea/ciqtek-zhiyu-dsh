import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it } from 'vitest'
import { ReviewWorkbench, type ReviewWorkbenchProps } from '../src/client/components/ReviewWorkbench.js'
import { matchesTalentDetail } from '../src/client/lib/review-utils.js'
import { CaptureBatchStore } from '../src/host/services/capture-batch-store.js'
import { ConfigStore } from '../src/host/services/config-store.js'
import { TalentPoolStore } from '../src/host/services/talent-pool-store.js'
import type {
  ArchivedOriginalResume,
  ReviewCandidate,
  ReviewRoundFile,
  TalentPoolCandidateDetail
} from '../src/shared/types.js'

const tempDirs: string[] = []

async function createTempEnv(): Promise<{
  hrWorkspace: string
  ledgerPath: string
  configStore: ConfigStore
  talentPoolStore: TalentPoolStore
  captureBatchStore: CaptureBatchStore
}> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'zhiyu-liepin-alias-'))
  tempDirs.push(dir)
  const hrWorkspace = path.join(dir, 'hr-workspace')
  await fs.mkdir(hrWorkspace, { recursive: true })
  const ledgerPath = path.join(hrWorkspace, '招聘档案', 'liepin', 'liepin-ledger.sqlite')
  const configStore = new ConfigStore({ hrWorkspace })
  const talentPoolStore = new TalentPoolStore({ configStore, ledgerFilePath: ledgerPath })
  const captureBatchStore = new CaptureBatchStore({ configStore, talentPoolStore })
  return { hrWorkspace, ledgerPath, configStore, talentPoolStore, captureBatchStore }
}

function sampleLiepinResumePayload(encodeUsercId: string, name = '雷**') {
  return {
    ok: true,
    data: {
      candidateId: '282a60f02d22R39356dd13ab1',
      resumeId: '282a60f02d22R39356dd13ab1',
      jobId: '81131487',
      source: 'search',
      detail: {
        resumeDetailVo: {
          encodeUsercId,
          resId: '282a60f02d22R39356dd13ab1',
          baseInfo: {
            name,
            sexName: '男',
            age: 26,
            dqName: '长沙-岳麓区',
            company: '美的集团股份有限公司',
            title: '机械结构设计工程师',
            industryName: '家电',
            workYearsDescr: '2027年毕业',
            workStatusName: '在校，看看机会'
          },
          eduExperiences: [
            {
              school: '湖南大学',
              special: '机械工程',
              degreeName: '硕士',
              startShow: '2024.09',
              endShow: '2027.06',
              tz: 1,
              tags: ['985', '211', '双一流']
            },
            {
              school: '河南理工大学',
              special: '机械设计制造及自动化',
              degreeName: '本科',
              startShow: '2020.09',
              endShow: '2024.06',
              tz: 1
            }
          ],
          workExperiences: [
            {
              compName: '美的集团股份有限公司',
              title: '机械结构设计工程师',
              startShow: '2025.07',
              endShow: '2025.09',
              duty: '参与空调外机钣金与结构件 3D 建模及热力学仿真优化。'
            }
          ],
          projectExperiences: [
            {
              name: '气体传感器测试腔体结构设计及整腔 CFD 仿真',
              role: '项目负责人',
              startShow: '2024.10',
              endShow: '2025.06',
              descr: '完成 280℃ 高温加热、外循环冷却、密封腔体三维建模与 ANSYS/COMSOL 仿真验证。'
            }
          ],
          selfDescr: '熟练使用 SolidWorks / Creo / ANSYS / COMSOL 完成结构设计与多物理场仿真。'
        }
      }
    }
  }
}

function makeLiepinRoundCandidate(uid: string, overrides: Partial<ReviewCandidate> = {}): ReviewCandidate {
  return {
    uid,
    name: '雷**',
    platform: 'liepin',
    decision: 'review',
    score: 78,
    summary: '湖南大学机械工程硕士2027届，美的结构设计实习，气体传感器测试腔体结构设计+CFD仿真',
    evidence: [],
    gaps: ['期望城市未含合肥，需沟通'],
    draftReason: '结构仿真功底扎实，建议进一步沟通合肥意向。',
    sourcingChannel: 'search',
    attachment: {
      kind: 'none',
      verified: false,
      localPath: null,
      sha256: null,
      filename: null
    },
    pushState: { status: 'not_pushed', requestId: null, batchId: null },
    hasArchivedOriginalResume: false,
    ...overrides
  }
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
})

describe('Liepin lp_* <-> user:* alias resolution and full online resume display', () => {
  it('matches TalentPoolCandidateDetail across lp_* candidateRef and canonical user:* uid and renders full resume paper', () => {
    const lpRef = 'lp_5bb3add5c94a9595f8eaf050ac8298136660bf68'
    const canonicalUid = 'user:06a85fb2f66534d60a24aa00df986a1f'
    const candidate = makeLiepinRoundCandidate(lpRef)

    const originalResume: ArchivedOriginalResume = {
      schemaVersion: 1,
      uid: canonicalUid,
      platform: 'liepin',
      candidateRef: lpRef,
      candidateId: '282a60f02d22R39356dd13ab1',
      resumeId: '282a60f02d22R39356dd13ab1',
      jobId: '81131487',
      requestId: 'req-1',
      archivedAt: '2026-12-09T11:24:28.862Z',
      source: 'search',
      responseSha256: 'deadbeef1234567890abcdef',
      charCount: 6590,
      fullText: '湖南大学 机械工程 硕士\n美的集团股份有限公司 机械结构设计工程师',
      sections: [],
      structured: {
        baseInfo: {
          name: '雷**',
          sex: '男',
          age: '26',
          city: '长沙-岳麓区',
          company: '美的集团股份有限公司',
          title: '机械结构设计工程师',
          industry: '家电',
          salary: null,
          workYears: '2027年毕业',
          workStatus: '在校，看看机会',
          refreshDate: '2026.11.26'
        },
        jobWants: [],
        intentionSummary: null,
        brights: [],
        risks: [],
        eduExperiences: [
          {
            school: '湖南大学',
            major: '机械工程',
            degree: '硕士',
            period: '2024.09 - 2027.06',
            duration: '3年',
            tags: ['985', '211', '双一流'],
            tips: null,
            isFullTime: true
          }
        ],
        workExperiences: [
          {
            company: '美的集团股份有限公司',
            title: '机械结构设计工程师',
            period: '2025.07 - 2025.09',
            duration: '2个月',
            industry: '家电',
            companyScale: null,
            companyKind: null,
            subordinate: null,
            duty: '参与空调外机钣金与结构件 3D 建模及热力学仿真优化。',
            tips: null
          }
        ],
        projectExperiences: [
          {
            name: '气体传感器测试腔体结构设计及整腔 CFD 仿真',
            role: '项目负责人',
            company: null,
            period: '2024.10 - 2025.06',
            duration: '8个月',
            descr: '完成 280℃ 高温加热、外循环冷却、密封腔体三维建模。',
            duty: null,
            achievement: null,
            tips: null
          }
        ],
        selfDescr: '熟练使用 SolidWorks / Creo / ANSYS / COMSOL。',
        tags: ['SolidWorks', 'ANSYS'],
        languages: [],
        credentialNames: [],
        researchExperiences: [],
        paperAchievements: [],
        additionalInfo: null
      },
      resumeDetailVo: null,
      intentionVo: null,
      resumeBrightRiskVo: null,
      completeness: null
    }

    const detail: TalentPoolCandidateDetail = {
      profile: {
        schemaVersion: 1,
        uid: canonicalUid,
        platform: 'liepin',
        candidateRef: lpRef,
        candidateId: '282a60f02d22R39356dd13ab1',
        resumeId: '282a60f02d22R39356dd13ab1',
        encodeUsercId: '06a85fb2f66534d60a24aa00df986a1f',
        name: '雷**',
        city: '长沙-岳麓区',
        education: '湖南大学 · 机械工程 · 硕士',
        experienceYears: '2027年毕业',
        currentTitle: '机械结构设计工程师',
        company: '美的集团股份有限公司',
        salary: null,
        latestDecision: 'review',
        latestScore: 78,
        latestJobTitle: '结构工程师',
        latestRoundId: 'liepin-struct-campus-20261209-r2',
        latestSummary: candidate.summary,
        latestDraftReason: candidate.draftReason,
        sourcingChannel: 'search',
        latestPushState: candidate.pushState,
        evaluationCount: 1,
        evaluations: [],
        hasOriginalResume: true,
        originalResumeSha256: originalResume.responseSha256,
        originalResumeCharCount: 6590,
        originalResumeArchivedAt: originalResume.archivedAt,
        attachment: {
          kind: 'none',
          verified: false,
          archivedPath: null,
          originalLocalPath: null,
          sha256: null,
          filename: null,
          sizeBytes: null,
          archivedAt: null
        },
        firstSeenAt: originalResume.archivedAt,
        lastEvaluatedAt: originalResume.archivedAt,
        updatedAt: originalResume.archivedAt
      },
      originalResume
    }

    expect(matchesTalentDetail(candidate, detail)).toBe(true)
    expect(matchesTalentDetail({ uid: lpRef, platform: 'zhilian' }, detail)).toBe(false)
    expect(matchesTalentDetail({ uid: 'lp_someone_else', platform: 'liepin' }, detail)).toBe(false)

    const props: ReviewWorkbenchProps = {
      candidates: [candidate],
      defaultPlatform: 'liepin',
      selectedUids: new Set(),
      onToggleSelect: () => undefined,
      onToggleSelectAllVisible: () => undefined,
      onClearSelection: () => undefined,
      inspectorOpen: true,
      activeCandidateUid: lpRef,
      inspectorTab: 'resume',
      highlightedCitation: null,
      onOpenInspector: () => undefined,
      onCloseInspector: () => undefined,
      onChangeInspectorTab: () => undefined,
      onHighlightCitation: () => undefined,
      onUpdateDecision: () => undefined,
      onOpenPushModal: () => undefined,
      onReconcilePush: () => undefined,
      talentDetail: detail
    }

    const html = renderToStaticMarkup(createElement(ReviewWorkbench, props))
    expect(html).toContain('猎聘在线简历 · 100% 原始留痕')
    expect(html).toContain('湖南大学')
    expect(html).toContain('美的集团股份有限公司')
    expect(html).toContain('气体传感器测试腔体结构设计及整腔 CFD 仿真')
    expect(html).not.toContain('尚未归档完整结构化原文')
  })

  it('consolidates split lp_* stub and canonical user:* entry into one unified talent-pool record and eliminates duplicate batches', async () => {
    const { configStore, talentPoolStore, captureBatchStore } = await createTempEnv()
    const lpRef = 'lp_5bb3add5c94a9595f8eaf050ac8298136660bf68'
    const encodeUsercId = '06a85fb2f66534d60a24aa00df986a1f'
    const canonicalUid = `user:${encodeUsercId}`

    // Step 1: Simulate historical round saved with lp_* BEFORE full resume was archived
    const round: ReviewRoundFile = {
      schemaVersion: 1,
      platform: 'liepin',
      roundId: 'liepin-struct-campus-20261209-r2',
      jobContext: {
        key: 'struct-campus',
        title: '结构工程师',
        requirements: '机械工程硕士，熟练 SolidWorks/ANSYS'
      },
      updatedAt: '2026-12-09T11:24:57.243Z',
      candidates: [makeLiepinRoundCandidate(lpRef)]
    }
    await configStore.writeRound(round)
    await talentPoolStore.recordRoundEvaluations(round)
    await captureBatchStore.recordReviewBatch({
      platform: 'liepin',
      roundId: round.roundId,
      jobKey: round.jobContext.key,
      jobTitle: round.jobContext.title,
      candidates: round.candidates,
      capturedAt: round.updatedAt
    })

    // Step 2: Archive full resume payload with canonical user:* + candidateRef lp_*
    const archived = await talentPoolStore.archiveOriginalResumeFromPayload(
      sampleLiepinResumePayload(encodeUsercId),
      {
        platform: 'liepin',
        candidateRef: lpRef,
        requestId: 'req-full-1',
        jobId: '81131487',
        sourcingChannel: 'search'
      }
    )
    expect(archived?.uid).toBe(canonicalUid)

    // Verify talent pool consolidated stub into canonical entry (1 entry, NOT 2!)
    const pool = await talentPoolStore.listTalentPool({ platform: 'liepin' })
    expect(pool.items).toHaveLength(1)
    expect(pool.items[0]!.uid).toBe(canonicalUid)
    expect(pool.items[0]!.candidateRef).toBe(lpRef)
    expect(pool.items[0]!.hasOriginalResume).toBe(true)
    expect(pool.items[0]!.evaluationCount).toBe(1)
    expect(pool.items[0]!.latestScore).toBe(78)

    // Verify GET by alias lp_* resolves full structured originalResume
    const detailByAlias = await talentPoolStore.getTalentPoolCandidate(lpRef, 'liepin')
    expect(detailByAlias?.profile.uid).toBe(canonicalUid)
    expect(detailByAlias?.originalResume?.structured.eduExperiences).toHaveLength(2)
    expect(detailByAlias?.originalResume?.structured.workExperiences).toHaveLength(1)
    expect(detailByAlias?.originalResume?.structured.projectExperiences).toHaveLength(1)

    // Verify CaptureBatchStore hydrates lp_* member with canonical full resume & does NOT create ghost legacy batch
    const batchResp = await captureBatchStore.listCaptureBatches()
    expect(batchResp.batches).toHaveLength(1)
    expect(batchResp.totalUniqueCandidates).toBe(1)
    const member = batchResp.batches[0]!.candidates[0]!
    expect(member.uid).toBe(lpRef)
    expect(member.hasArchivedOriginalResume).toBe(true)
    expect(member.originalResumeCharCount).toBeGreaterThan(100)
    expect(member.company).toBe('美的集团股份有限公司')
    expect(member.education).toContain('湖南大学')

    // Verify calibration update via canonical uid updates the historical lp_* batch member via aliasUids
    const updated = await captureBatchStore.updateMemberReview({
      platform: 'liepin',
      roundId: round.roundId,
      uid: canonicalUid,
      aliasUids: [lpRef],
      humanVerdict: 'agree',
      decision: 'recommend',
      calibrationNote: '完整简历核验通过'
    })
    expect(updated).toBe(true)
    const afterCal = await captureBatchStore.listCaptureBatches()
    expect(afterCal.batches[0]!.candidates[0]!.humanVerdict).toBe('agree')
    expect(afterCal.batches[0]!.candidates[0]!.decision).toBe('recommend')
  })

  it('auto-detects newly written liepin-ledger.sqlite rows after initial hydration so enrichRoundCandidates canonicalizes lp_* and attaches full text', async () => {
    const { ledgerPath, talentPoolStore } = await createTempEnv()
    const lpRef = 'lp_fresh_ledger_ref_001'
    const encodeUsercId = 'aabbccdd1122334455667788'
    const canonicalUid = `user:${encodeUsercId}`

    // Initial hydration runs when ledger does NOT exist yet (simulates DSH startup)
    await talentPoolStore.ensureHydratedOnce()
    const initialPool = await talentPoolStore.listTalentPool({ platform: 'liepin' })
    expect(initialPool.items).toHaveLength(0)

    // Later, an external shell `recruit-liepin resume` writes directly into liepin-ledger.sqlite
    await fs.mkdir(path.dirname(ledgerPath), { recursive: true })
    const db = new DatabaseSync(ledgerPath)
    try {
      db.exec(`
        CREATE TABLE candidate_sources (
          ref TEXT PRIMARY KEY,
          uid TEXT,
          source TEXT,
          record TEXT
        );
        CREATE TABLE actions (
          request_id TEXT PRIMARY KEY,
          input TEXT,
          budget TEXT,
          status TEXT,
          result TEXT,
          created_at TEXT,
          updated_at TEXT
        );
      `)
      db.prepare('INSERT INTO candidate_sources (ref, uid, source, record) VALUES (?, ?, ?, ?)').run(
        lpRef,
        canonicalUid,
        'search',
        JSON.stringify({ candidateId: '282a60f02d22R39356dd13ab1', source: 'search' })
      )
      db.prepare(
        'INSERT INTO actions (request_id, input, budget, status, result, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
      ).run(
        'req-shell-1',
        JSON.stringify({ kind: 'resume', candidateRef: lpRef, jobId: '81131487' }),
        'view',
        'confirmed',
        JSON.stringify(sampleLiepinResumePayload(encodeUsercId, '陈**')),
        '2026-12-09T12:00:00.000Z',
        '2026-12-09T12:00:01.000Z'
      )
    } finally {
      db.close()
    }

    // Without manual sync, enrichRoundCandidates must detect ledger mtime change, hydrate, canonicalize, and attach full text!
    const enriched = await talentPoolStore.enrichRoundCandidates(
      [makeLiepinRoundCandidate(lpRef, { name: '陈**' })],
      {
        platform: 'liepin',
        canonicalizeUid: true,
        includeGroundingFallback: true
      }
    )

    expect(enriched).toHaveLength(1)
    expect(enriched[0]!.uid).toBe(canonicalUid)
    expect(enriched[0]!.hasArchivedOriginalResume).toBe(true)
    expect(enriched[0]!.rawResumeText).toContain('湖南大学')
    expect(enriched[0]!.rawResumeText).toContain('美的集团股份有限公司')
    expect(enriched[0]!.resumeBlocks?.length ?? 0).toBeGreaterThan(0)
  })

  it('self-heals pre-existing split disk index containing both liepin:lp_* stub and liepin:user:* full entry on hydration', async () => {
    const { configStore, talentPoolStore, captureBatchStore } = await createTempEnv()
    const lpRef = 'lp_split_disk_ref_999'
    const encodeUsercId = '99887766554433221100aabb'
    const canonicalUid = `user:${encodeUsercId}`

    // Archive canonical full entry first, then manually inject a pre-existing legacy split lp_* stub in index.json
    await talentPoolStore.archiveOriginalResumeFromPayload(
      sampleLiepinResumePayload(encodeUsercId, '王**'),
      { platform: 'liepin', candidateRef: lpRef, sourcingChannel: 'recommend' }
    )
    const stubDir = path.join(talentPoolStore.getRootDir(), 'candidates', `${lpRef}-stub`)
    await fs.mkdir(stubDir, { recursive: true })
    await fs.writeFile(
      path.join(stubDir, 'profile.json'),
      JSON.stringify({
        schemaVersion: 1,
        uid: lpRef,
        platform: 'liepin',
        candidateRef: null,
        candidateId: null,
        resumeId: null,
        encodeUsercId: null,
        name: '王**',
        city: null,
        education: null,
        experienceYears: null,
        currentTitle: null,
        company: null,
        salary: null,
        latestDecision: 'recommend',
        latestScore: 84,
        latestJobTitle: '结构工程师',
        latestRoundId: 'liepin-legacy-split-r1',
        latestSummary: '历史分叉评价摘要',
        latestDraftReason: '建议面试',
        sourcingChannel: 'recommend',
        latestPushState: { status: 'not_pushed', requestId: null, batchId: null },
        evaluationCount: 1,
        evaluations: [
          {
            roundId: 'liepin-legacy-split-r1',
            platform: 'liepin',
            jobKey: 'struct',
            jobTitle: '结构工程师',
            decision: 'recommend',
            score: 84,
            summary: '历史分叉评价摘要',
            evidence: [],
            gaps: [],
            draftReason: '建议面试',
            pushState: { status: 'not_pushed', requestId: null, batchId: null },
            evaluatedAt: '2026-12-09T10:00:00.000Z'
          }
        ],
        hasOriginalResume: false,
        originalResumeSha256: null,
        originalResumeCharCount: null,
        originalResumeArchivedAt: null,
        attachment: {
          kind: 'none',
          verified: false,
          archivedPath: null,
          originalLocalPath: null,
          sha256: null,
          filename: null,
          sizeBytes: null,
          archivedAt: null
        },
        firstSeenAt: '2026-12-09T10:00:00.000Z',
        lastEvaluatedAt: '2026-12-09T10:00:00.000Z',
        updatedAt: '2026-12-09T10:00:00.000Z'
      })
    )
    const idxRaw = JSON.parse(await fs.readFile(talentPoolStore.getIndexFilePath(), 'utf8'))
    idxRaw.entries[`liepin:${lpRef}`] = {
      uid: lpRef,
      dirName: `${lpRef}-stub`,
      platform: 'liepin',
      candidateRef: null,
      candidateId: null,
      resumeId: null,
      name: '王**',
      city: null,
      education: null,
      experienceYears: null,
      currentTitle: null,
      company: null,
      latestDecision: 'recommend',
      latestScore: 84,
      latestJobTitle: '结构工程师',
      latestRoundId: 'liepin-legacy-split-r1',
      latestSummary: '历史分叉评价摘要',
      evaluationCount: 1,
      hasOriginalResume: false,
      originalResumeSha256: null,
      originalResumeCharCount: null,
      originalResumeArchivedAt: null,
      attachmentVerified: false,
      attachmentFilename: null,
      attachmentSha256: null,
      latestPushStatus: 'not_pushed',
      firstSeenAt: '2026-12-09T10:00:00.000Z',
      lastEvaluatedAt: '2026-12-09T10:00:00.000Z',
      updatedAt: '2026-12-09T10:00:00.000Z'
    }
    await fs.writeFile(talentPoolStore.getIndexFilePath(), JSON.stringify(idxRaw, null, 2))

    // Also record a batch referencing lpRef
    await captureBatchStore.recordReviewBatch({
      platform: 'liepin',
      roundId: 'liepin-legacy-split-r1',
      jobKey: 'struct',
      jobTitle: '结构工程师',
      candidates: [makeLiepinRoundCandidate(lpRef, { name: '王**', score: 84, decision: 'recommend' })],
      capturedAt: '2026-12-09T10:00:00.000Z'
    })

    // Fresh store instance hydrates & self-heals!
    const freshPool = new TalentPoolStore({ configStore })
    const syncRes = await freshPool.hydrateFromLiepinLedgerAndRounds()
    expect(syncRes.totalInPool).toBe(1)

    const detail = await freshPool.getTalentPoolCandidate(lpRef, 'liepin')
    expect(detail?.profile.uid).toBe(canonicalUid)
    expect(detail?.profile.evaluationCount).toBe(1)
    expect(detail?.profile.latestScore).toBe(84)
    expect(detail?.originalResume?.structured.eduExperiences).toHaveLength(2)

    const freshBatches = new CaptureBatchStore({ configStore, talentPoolStore: freshPool })
    const batchRes = await freshBatches.listCaptureBatches()
    expect(batchRes.batches).toHaveLength(1)
    expect(batchRes.batches[0]!.candidates[0]!.hasArchivedOriginalResume).toBe(true)
  })
})

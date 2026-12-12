import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { PushPreviewModal } from '../src/client/components/Modals.js'
import { ReviewWorkbench } from '../src/client/components/ReviewWorkbench.js'
import {
  assertExplicitAdditionalProperties,
  compileValueSpecToJsonSchema,
  createRecruitingDshTools,
  type DshToolDefinition
} from '../src/host/dsh-plugin.js'
import { AutoZhiyuPushService } from '../src/host/services/auto-zhiyu-push-service.js'
import { CaptureBatchStore } from '../src/host/services/capture-batch-store.js'
import { ConfigStore } from '../src/host/services/config-store.js'
import { JobPromptStore } from '../src/host/services/job-prompt-store.js'
import {
  computeEmailHash,
  computePhoneHash,
  TalentPoolStore
} from '../src/host/services/talent-pool-store.js'
import type { ZhiyuClient } from '../src/host/services/zhiyu-client.js'
import { ZhiyuPushService } from '../src/host/services/zhiyu-push-service.js'
import { createRecruitingToolRegistry, saveReviewInputSchema } from '../src/host/tools.js'
import { evaluateCrossPlatformPair, isUnmaskedFullName } from '../src/shared/dedup-semantics.js'
import type {
  CaptureBatchView,
  PlatformId,
  ReviewCandidate,
  TalentPoolCandidateProfile,
  TalentPoolIndexEntry
} from '../src/shared/types.js'

const tempDirs: string[] = []

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'item-253-dedup-'))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
})

const SYNTHETIC_PDF_A = Buffer.from(
  '%PDF-1.4\n% synthetic-pdf-A-zero-pii\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n',
  'utf8'
)
const SYNTHETIC_PDF_B = Buffer.from(
  '%PDF-1.4\n% synthetic-pdf-B-zero-pii\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n%%EOF\n',
  'utf8'
)

function sha256Hex(buf: Buffer | string): string {
  return createHash('sha256').update(buf).digest('hex')
}

function makeReviewCandidateFixture(
  overrides: Partial<ReviewCandidate> & { uid: string; name: string }
): ReviewCandidate {
  return {
    decision: 'recommend',
    score: 85,
    summary: '合成测试候选人摘要',
    evidence: [{ claim: '具备合成核心技能', sourceQuote: '熟练掌握合成测试流程' }],
    gaps: [],
    draftReason: '推荐理由草稿',
    attachment: {
      kind: 'original_attachment',
      verified: true,
      localPath: '/tmp/synthetic.pdf',
      sha256: sha256Hex(SYNTHETIC_PDF_A),
      filename: 'synthetic.pdf'
    },
    pushState: {
      status: 'not_pushed',
      requestId: null,
      batchId: null
    },
    platform: 'zhilian',
    batchId: 'batch-1',
    batchNumber: 1,
    capturedAt: '2026-12-12T08:00:00.000Z',
    ...overrides
  }
}

describe('Item #253 Phase 2: Bug 1 — recruit_round_save_review schema & coercion', () => {
  it('compiles jobContext and candidates.items with explicit type: object & additionalProperties: true', () => {
    const fakeHost = {
      toolRegistry: { invokeTool: vi.fn() }
    } as unknown as Parameters<typeof createRecruitingDshTools>[0]
    const fakeDshTools = {
      defineTool: (spec: DshToolDefinition) => spec,
      ToolArgsError: Error
    } as unknown as Parameters<typeof createRecruitingDshTools>[1]
    const tools: DshToolDefinition[] = createRecruitingDshTools(fakeHost, fakeDshTools)
    const saveTool = tools.find((t) => t.name === 'recruit_round_save_review')
    expect(saveTool).toBeDefined()

    const jobContextSpec = saveTool!.parameters.jobContext!
    const candidatesSpec = saveTool!.parameters.candidates!
    expect(saveTool!.parameters.account).toBeDefined()
    expect(jobContextSpec.type).toBe('object')
    expect(candidatesSpec.type).toBe('array')
    if (candidatesSpec.type === 'array') {
      expect(candidatesSpec.items?.type).toBe('object')
    }

    // Must pass DSH strict explicit-additionalProperties validator
    expect(() => assertExplicitAdditionalProperties(jobContextSpec)).not.toThrow()
    expect(() => assertExplicitAdditionalProperties(candidatesSpec)).not.toThrow()

    const compiledJobContext = compileValueSpecToJsonSchema(jobContextSpec)
    expect(compiledJobContext.type).toBe('object')
    expect(compiledJobContext.additionalProperties).toBe(true)
    expect((compiledJobContext.properties as Record<string, unknown>).key).toBeDefined()
    expect((compiledJobContext.properties as Record<string, unknown>).title).toBeDefined()

    const compiledCandidates = compileValueSpecToJsonSchema(candidatesSpec)
    expect(compiledCandidates.type).toBe('array')
    const itemSchema = compiledCandidates.items as Record<string, unknown>
    expect(itemSchema.type).toBe('object')
    expect(itemSchema.additionalProperties).toBe(true)
    expect((itemSchema.properties as Record<string, unknown>).uid).toBeDefined()
    expect((itemSchema.properties as Record<string, unknown>).decision).toBeDefined()
  })

  it('replays glm-5.3-flash stringified jobContext, jobId fallback, missing attachment/pushState, and aliases across all 4 platforms', async () => {
    const dir = await makeTempDir()
    const configStore = new ConfigStore({ hrWorkspace: dir })
    const talentPoolStore = new TalentPoolStore({ configStore })
    const captureBatchStore = new CaptureBatchStore({ configStore, talentPoolStore })
    const registry = createRecruitingToolRegistry({
      configStore,
      talentPoolStore,
      captureBatchStore,
      cliRunner: {} as never,
      coordinator: {} as never
    })

    const platforms: PlatformId[] = ['zhilian', 'boss', 'liepin', '51job']
    for (const plat of platforms) {
      // Exact replay of glm-5.3-flash failures from ticket-tbvolltbi & ticket-tl0rk2coz:
      // - jobContext as JSON string using jobId instead of key
      // - candidates missing attachment & pushState, OR using kind: "pdf" & requestId: "n/a"
      // - evidence[].field instead of claim, decision: "hold", numeric experienceYears, string score
      const rawArgs = {
        roundId: `${plat}-item253-replay-r1`,
        platform: plat,
        mergeMode: 'merge',
        jobContext: JSON.stringify({
          jobId: `job-${plat}-001`,
          title: '合成测试工程师',
          requirements: '熟悉精密测试'
        }),
        candidates: [
          {
            uid: `${plat}-cand-001`,
            name: '合成甲',
            decision: 'hold',
            score: '78',
            summary: '具备相关测试经验',
            evidence: [{ field: '核心经验', sourceQuote: '具备精密测试经验' }],
            gaps: '待核实学历',
            experienceYears: 5,
            attachment: {
              kind: 'pdf',
              verified: true,
              localPath: '',
              sha256: 'not-a-valid-sha',
              filename: 'n/a'
            },
            pushState: {
              status: 'not_pushed',
              requestId: 'n/a',
              batchId: 'n/a'
            }
          },
          {
            uid: `${plat}-cand-002`,
            name: '合成乙',
            decision: 'recommend',
            score: 88,
            summary: '高度匹配岗位需求',
            evidence: [{ claim: '匹配要点', sourceQuote: '测试核心技能' }]
          }
        ]
      }

      const parsed = saveReviewInputSchema.safeParse(rawArgs)
      expect(parsed.success).toBe(true)
      if (!parsed.success) continue
      expect(parsed.data.jobContext.key).toBe(`job-${plat}-001`)
      expect(parsed.data.candidates[0]!.decision).toBe('review')
      expect(parsed.data.candidates[0]!.score).toBe(78)
      expect(parsed.data.candidates[0]!.experienceYears).toBe('5')
      expect(parsed.data.candidates[0]!.evidence[0]!.claim).toBe('核心经验')
      expect(parsed.data.candidates[0]!.pushState.requestId).toBeNull()
      expect(parsed.data.candidates[0]!.pushState.batchId).toBeNull()
      expect(parsed.data.candidates[1]!.attachment.kind).toBe('none')
      expect(parsed.data.candidates[1]!.pushState.status).toBe('not_pushed')

      const result = await registry.invokeTool(
        'recruit_round_save_review',
        parsed.data as Record<string, unknown>
      )
      expect((result as { ok: boolean }).ok).toBe(true)
    }
  })

  it('auto-hydrates verified disk attachment & monotonic pushState when save_review omits them', async () => {
    const dir = await makeTempDir()
    const configStore = new ConfigStore({ hrWorkspace: dir })
    const talentPoolStore = new TalentPoolStore({ configStore })
    const captureBatchStore = new CaptureBatchStore({ configStore, talentPoolStore })

    const pdfPath = path.join(dir, 'cand-orig.pdf')
    await fs.writeFile(pdfPath, SYNTHETIC_PDF_A)
    await talentPoolStore.archiveVerifiedOriginalAttachment({
      platform: 'zhilian',
      uid: 'zl-hydrated-001',
      name: '合成丙',
      localPath: pdfPath,
      filename: 'synthetic-cv.pdf',
      jobKey: 'job-zl-1',
      jobTitle: '合成岗位'
    })
    await talentPoolStore.recordCandidatePushState({
      platform: 'zhilian',
      uid: 'zl-hydrated-001',
      pushState: {
        status: 'succeeded',
        requestId: 'req-existing-1',
        batchId: 'ZY-EXISTING-99'
      }
    })

    const registry = createRecruitingToolRegistry({
      configStore,
      talentPoolStore,
      captureBatchStore,
      cliRunner: {} as never,
      coordinator: {} as never
    })

    const parsed = saveReviewInputSchema.parse({
      roundId: 'zl-hydrate-check-r1',
      platform: 'zhilian',
      jobContext: JSON.stringify({ key: 'job-zl-1', title: '合成岗位' }),
      candidates: [
        {
          uid: 'zl-hydrated-001',
          name: '合成丙',
          decision: 'recommend',
          score: 90,
          summary: '高度匹配',
          evidence: [],
          gaps: []
        }
      ]
    })

    const saved = (await registry.invokeTool(
      'recruit_round_save_review',
      parsed as Record<string, unknown>
    )) as { ok: boolean; round: { candidates: ReviewCandidate[] } }
    expect(saved.ok).toBe(true)
    const c = saved.round.candidates[0]!
    expect(c.attachment.kind).toBe('original_attachment')
    expect(c.attachment.verified).toBe(true)
    expect(c.attachment.sha256).toBe(sha256Hex(SYNTHETIC_PDF_A))
    expect(c.pushState.status).toBe('succeeded')
    expect(c.pushState.batchId).toBe('ZY-EXISTING-99')
  })
})

describe('Item #253 Phase 2: Bug 2 Category A — latest-batch-wins dedup', () => {
  it('shows each canonical candidate only once in newest batch, carries forward provenance, and hides empty superseded batches', async () => {
    const dir = await makeTempDir()
    const configStore = new ConfigStore({ hrWorkspace: dir })
    const talentPoolStore = new TalentPoolStore({ configStore })
    const captureBatchStore = new CaptureBatchStore({ configStore, talentPoolStore })

    // T0 batch #1: candidate A greeted & calibrated
    captureBatchStore.beginTurn('sess-t0', 'turn-t0', 'zhilian')
    await captureBatchStore.recordResumeCapture({
      platform: 'zhilian',
      uid: 'zl-cand-a',
      jobTitle: '光学工程师',
      sourcingChannel: 'recommend',
      greeted: true,
      greetedAt: '2026-12-11T06:00:00.000Z',
      capturedAt: '2026-12-11T06:00:00.000Z'
    })
    await captureBatchStore.updateMemberReview({
      platform: 'zhilian',
      uid: 'zl-cand-a',
      humanVerdict: 'aligned',
      calibrationNote: 'T0人工确认合适'
    })
    captureBatchStore.endTurn('sess-t0')

    // T1 batch #2: same candidate A returns attachment in a fresh IM batch
    await captureBatchStore.recordAttachmentCapture({
      platform: 'zhilian',
      uid: 'zl-cand-a',
      jobTitle: '光学工程师',
      capturedAt: '2026-12-12T08:54:00.000Z'
    })

    const res = await captureBatchStore.listCaptureBatches()
    // Superseded empty T0 batch #1 is auto-hidden; only newest batch survives with 1 unique entry
    expect(res.batches).toHaveLength(1)
    expect(res.totalUniqueCandidates).toBe(1)
    expect(res.totalBatchEntries).toBe(1)
    const cand = res.batches[0]!.candidates[0]!
    expect(cand.uid).toBe('zl-cand-a')
    expect(cand.occurrenceCount).toBe(2)
    expect(cand.occurrenceIndex).toBe(2)
    expect(cand.priorBatchNumbers).toEqual([1])
    expect(cand.greeted).toBe(true)
    expect(cand.greetedAt).toBe('2026-12-11T06:00:00.000Z')
    expect(cand.humanVerdict).toBe('aligned')
    expect(cand.calibrationNote).toBe('T0人工确认合适')
    expect(cand.attachment.verified).toBe(true)
  })
})

describe('Item #253 Phase 2: Bug 2 Category B — BOSS/Zhilian canonical ID, content dedup & backed-up self-heal', () => {
  it('rejects BOSS geekBaseInfo.userId === 0 and falls back to 28-char encryptGeekId', async () => {
    const dir = await makeTempDir()
    const configStore = new ConfigStore({ hrWorkspace: dir })
    const talentPoolStore = new TalentPoolStore({ configStore })

    const archived = await talentPoolStore.archiveOriginalResumeFromPayload(
      {
        source: 'boss-online-resume',
        resume: {
          geekBaseInfo: {
            userId: 0,
            encryptGeekId: 'encGeekIdZeroFallback1234567',
            name: '合成丁',
            workYears: '5年',
            degreeCategory: '硕士'
          },
          geekWorkExpList: [{ company: '合成公司', positionName: '工程师', startYearMon: '2021-01', endYearMon: '2026-01', workDescription: '合成经历内容' }]
        }
      },
      { platform: 'boss', uid: '0', candidateRef: 'sec-token-'.repeat(80) }
    )
    expect(archived).not.toBeNull()
    expect(archived!.uid).toBe('encGeekIdZeroFallback1234567')
    expect(archived!.uid).not.toBe('0')

    const pool = await talentPoolStore.listTalentPool({ foregroundOnly: false })
    expect(pool.items).toHaveLength(1)
    expect(pool.items[0]!.uid).toBe('encGeekIdZeroFallback1234567')
  })

  it('dedups Zhilian by user.id/resume.id/attachment.sha256 and self-heals all legacy splits with backup & monotonic pushState', async () => {
    const dir = await makeTempDir()
    const configStore = new ConfigStore({ hrWorkspace: dir })
    const talentPoolStore = new TalentPoolStore({ configStore })
    const captureBatchStore = new CaptureBatchStore({ configStore, talentPoolStore })
    const wbDir = configStore.getWorkbenchDir()

    const pdfAPath = path.join(dir, 'shared-att.pdf')
    await fs.writeFile(pdfAPath, SYNTHETIC_PDF_A)
    const attShaA = sha256Hex(SYNTHETIC_PDF_A)

    // Seed legacy split profiles directly on disk (simulating pre-Item-253 data):
    // 1) Zhilian split by identical attachment.sha256 where copy 2 has pushState=succeeded (double-push hazard!)
    // 2) Zhilian split by rdv.response.data.user.id (32-char kxvQ vs 10-digit userId)
    // 3) BOSS split: legacy 748-char securityId #1 vs legacy 748-char securityId #2 (same geekBaseInfo.userId)
    // 4) BOSS uid="0" legacy entry with encryptGeekId in original-resume.json
    const candidatesRoot = path.join(wbDir, 'talent-pool', 'candidates')
    await fs.mkdir(candidatesRoot, { recursive: true })

    const writeLegacyEntry = async (
      dirName: string,
      profile: TalentPoolCandidateProfile,
      origResume?: Record<string, unknown>
    ): Promise<TalentPoolIndexEntry> => {
      const cDir = path.join(candidatesRoot, dirName)
      await fs.mkdir(cDir, { recursive: true })
      await fs.writeFile(path.join(cDir, 'profile.json'), JSON.stringify(profile, null, 2))
      if (origResume) {
        await fs.writeFile(path.join(cDir, 'original-resume.json'), JSON.stringify(origResume, null, 2))
      }
      return {
        uid: profile.uid,
        dirName,
        platform: profile.platform,
        candidateRef: profile.candidateRef,
        candidateId: profile.candidateId,
        resumeId: profile.resumeId,
        name: profile.name,
        city: profile.city,
        education: profile.education,
        experienceYears: profile.experienceYears,
        currentTitle: profile.currentTitle,
        company: profile.company,
        latestDecision: profile.latestDecision,
        latestScore: profile.latestScore,
        latestJobTitle: profile.latestJobTitle,
        latestRoundId: profile.latestRoundId,
        latestSummary: profile.latestSummary,
        sourcingChannel: profile.sourcingChannel ?? null,
        greeted: profile.greeted,
        greetedAt: profile.greetedAt,
        latestPushState: profile.latestPushState,
        evaluationCount: profile.evaluationCount,
        hasOriginalResume: profile.hasOriginalResume,
        originalResumeSha256: profile.originalResumeSha256,
        originalResumeCharCount: profile.originalResumeCharCount,
        originalResumeArchivedAt: profile.originalResumeArchivedAt,
        attachmentVerified: profile.attachment.verified,
        attachmentFilename: profile.attachment.filename,
        attachmentSha256: profile.attachment.sha256,
        attachmentLocalPath: profile.attachment.localPath,
        latestPushStatus: profile.latestPushState?.status ?? null,
        firstSeenAt: profile.firstSeenAt,
        lastEvaluatedAt: profile.lastEvaluatedAt,
        updatedAt: profile.updatedAt
      }
    }

    const baseProfile = (
      platform: PlatformId,
      uid: string,
      name: string,
      extra: Partial<TalentPoolCandidateProfile> = {}
    ): TalentPoolCandidateProfile => ({
      schemaVersion: 1,
      uid,
      platform,
      candidateRef: null,
      candidateId: null,
      resumeId: null,
      encodeUsercId: null,
      name,
      city: null,
      education: null,
      experienceYears: null,
      currentTitle: null,
      company: null,
      salary: null,
      latestDecision: null,
      latestScore: null,
      latestJobTitle: '合成岗位',
      latestRoundId: null,
      latestSummary: null,
      latestDraftReason: null,
      latestPushState: null,
      evaluationCount: 0,
      evaluations: [],
      hasOriginalResume: false,
      originalResumeSha256: null,
      originalResumeCharCount: null,
      originalResumeArchivedAt: null,
      attachment: {
        kind: 'none',
        verified: false,
        archivedPath: null,
        localPath: null,
        sha256: null,
        filename: null,
        sizeBytes: null,
        mimeType: null,
        archivedAt: null
      },
      firstSeenAt: '2026-12-10T00:00:00.000Z',
      lastEvaluatedAt: '2026-12-10T00:00:00.000Z',
      updatedAt: '2026-12-10T00:00:00.000Z',
      ...extra
    })

    const entries: Record<string, TalentPoolIndexEntry> = {}
    // Pair 1: Zhilian digits vs 32-char token sharing identical attachment.sha256, one pushed!
    entries['zhilian:1009998881'] = await writeLegacyEntry(
      'zl-digits-1',
      baseProfile('zhilian', '1009998881', '合成同件人', {
        sourcingChannel: 'im',
        latestPushState: { status: 'not_pushed', requestId: null, batchId: null },
        attachment: {
          kind: 'original_attachment',
          verified: true,
          archivedPath: pdfAPath,
          localPath: pdfAPath,
          sha256: attShaA,
          filename: 'cv.pdf',
          sizeBytes: SYNTHETIC_PDF_A.byteLength,
          mimeType: 'application/pdf',
          archivedAt: '2026-12-10T01:00:00.000Z'
        }
      })
    )
    const zl32Token = 'kxvQ7IuDBSmJws000000000000000001'
    entries[`zhilian:${zl32Token}`] = await writeLegacyEntry(
      'zl-token-1',
      baseProfile('zhilian', zl32Token, '合成同件人', {
        sourcingChannel: 'im',
        latestPushState: { status: 'succeeded', requestId: 'req-z1', batchId: 'ZY-Z1' },
        attachment: {
          kind: 'original_attachment',
          verified: true,
          archivedPath: pdfAPath,
          localPath: pdfAPath,
          sha256: attShaA,
          filename: 'cv.pdf',
          sizeBytes: SYNTHETIC_PDF_A.byteLength,
          mimeType: 'application/pdf',
          archivedAt: '2026-12-10T02:00:00.000Z'
        }
      })
    )

    // Pair 2: Zhilian 32-char token (missing candidateId in index, user.id inside original-resume.json) vs 10-digit stub
    const zl32Token2 = 'kxvQ7IuDBSmJws000000000000000002'
    entries[`zhilian:${zl32Token2}`] = await writeLegacyEntry(
      'zl-token-2',
      baseProfile('zhilian', zl32Token2, '合成智联人', {
        hasOriginalResume: true,
        originalResumeSha256: sha256Hex('zl-orig-2'),
        sourcingChannel: 'im'
      }),
      {
        schemaVersion: 1,
        uid: zl32Token2,
        platform: 'zhilian',
        fullText: '合成智联简历全文',
        sections: [],
        structured: { baseInfo: { name: '合成智联人' } },
        resumeDetailVo: {
          response: { data: { user: { id: 2008887776 }, resume: { id: 900112233 } } },
          request: { body: { resumeNumber: zl32Token2 } }
        }
      }
    )
    entries['zhilian:2008887776'] = await writeLegacyEntry(
      'zl-digits-2',
      baseProfile('zhilian', '2008887776', '合成智联人', {
        sourcingChannel: 'im',
        greeted: true,
        greetedAt: '2026-12-10T03:00:00.000Z'
      })
    )

    // Pair 3: BOSS two legacy 748-char securityIds with identical geekBaseInfo.userId
    const bossSec1 = 'A'.repeat(748)
    const bossSec2 = 'B'.repeat(748)
    entries[`boss:${bossSec1}`] = await writeLegacyEntry(
      'boss-sec-1',
      baseProfile('boss', bossSec1, '合成牛人', {
        hasOriginalResume: true,
        originalResumeSha256: sha256Hex('boss-orig-1'),
        greeted: true,
        greetedAt: '2026-12-11T02:00:00.000Z'
      }),
      {
        schemaVersion: 1,
        uid: bossSec1,
        platform: 'boss',
        fullText: '合成BOSS简历全文',
        sections: [],
        structured: { baseInfo: { name: '合成牛人' } },
        resumeDetailVo: {
          resume: { geekBaseInfo: { userId: 88776655, encryptGeekId: 'encBossSameGeek0000000000001' } }
        }
      }
    )
    entries[`boss:${bossSec2}`] = await writeLegacyEntry(
      'boss-sec-2',
      baseProfile('boss', bossSec2, '合成牛人', {
        hasOriginalResume: true,
        originalResumeSha256: sha256Hex('boss-orig-2'),
        latestHumanVerdict: 'aligned',
        latestCalibrationNote: '第二份上的人工校准不丢失'
      }),
      {
        schemaVersion: 1,
        uid: bossSec2,
        platform: 'boss',
        fullText: '合成BOSS简历全文2',
        sections: [],
        structured: { baseInfo: { name: '合成牛人' } },
        resumeDetailVo: {
          resume: { geekBaseInfo: { userId: 88776655, encryptGeekId: 'encBossSameGeek0000000000001' } }
        }
      }
    )

    // Entry 4: BOSS legacy uid="0" with valid encryptGeekId in original-resume.json
    entries['boss:0'] = await writeLegacyEntry(
      'boss-zero',
      baseProfile('boss', '0', '合成零号', {
        hasOriginalResume: true,
        originalResumeSha256: sha256Hex('boss-zero-orig'),
        greeted: true
      }),
      {
        schemaVersion: 1,
        uid: '0',
        platform: 'boss',
        fullText: '合成零号简历',
        sections: [],
        structured: { baseInfo: { name: '合成零号' } },
        resumeDetailVo: {
          resume: { geekBaseInfo: { userId: 0, encryptGeekId: 'encBossZeroRecovered00000001' } }
        }
      }
    )

    await fs.writeFile(
      path.join(wbDir, 'talent-pool', 'index.json'),
      JSON.stringify({ schemaVersion: 1, syncedAt: null, updatedAt: '2026-12-10T00:00:00.000Z', entries }, null, 2)
    )
    await fs.mkdir(path.join(wbDir, 'batches'), { recursive: true })
    await fs.writeFile(
      path.join(wbDir, 'batches', 'index.json'),
      JSON.stringify({
        schemaVersion: 1,
        updatedAt: '2026-12-11T03:00:00.000Z',
        batches: [
          {
            batchId: 'b-zl-1',
            platform: 'zhilian',
            jobKey: null,
            jobTitle: '合成岗位',
            roundId: null,
            sessionId: null,
            turnId: null,
            source: 'ai_turn',
            createdAt: '2026-12-10T01:00:00.000Z',
            updatedAt: '2026-12-10T01:00:00.000Z',
            members: [
              { uid: '1009998881', capturedAt: '2026-12-10T01:00:00.000Z', roundId: null, jobKey: null, jobTitle: '合成岗位', decision: null, score: null, summary: null, evidence: [], gaps: [], draftReason: null, hasArchivedOriginalResume: false, attachmentVerified: true },
              { uid: zl32Token, capturedAt: '2026-12-10T02:00:00.000Z', roundId: null, jobKey: null, jobTitle: '合成岗位', decision: null, score: null, summary: null, evidence: [], gaps: [], draftReason: null, hasArchivedOriginalResume: false, attachmentVerified: true }
            ]
          },
          {
            batchId: 'b-boss-1',
            platform: 'boss',
            jobKey: null,
            jobTitle: '合成岗位',
            roundId: null,
            sessionId: null,
            turnId: null,
            source: 'ai_turn',
            createdAt: '2026-12-11T02:00:00.000Z',
            updatedAt: '2026-12-11T02:00:00.000Z',
            members: [
              { uid: bossSec1, capturedAt: '2026-12-11T02:00:00.000Z', roundId: null, jobKey: null, jobTitle: '合成岗位', decision: null, score: null, summary: null, evidence: [], gaps: [], draftReason: null, hasArchivedOriginalResume: true, attachmentVerified: false },
              { uid: bossSec2, capturedAt: '2026-12-11T03:00:00.000Z', roundId: null, jobKey: null, jobTitle: '合成岗位', decision: null, score: null, summary: null, evidence: [], gaps: [], draftReason: null, hasArchivedOriginalResume: true, attachmentVerified: false },
              { uid: '0', capturedAt: '2026-12-11T03:05:00.000Z', roundId: null, jobKey: null, jobTitle: '合成岗位', decision: null, score: null, summary: null, evidence: [], gaps: [], draftReason: null, hasArchivedOriginalResume: true, attachmentVerified: false }
            ]
          }
        ]
      })
    )

    // Trigger startup self-heal
    const pool = await talentPoolStore.listTalentPool({ foregroundOnly: false })

    // 7 legacy split entries -> 4 clean canonical entries!
    expect(pool.items).toHaveLength(4)

    // Pre-migration backup was created cleanly!
    const backupDirs = await fs.readdir(path.join(wbDir, 'backups'))
    expect(backupDirs.some((d) => d.startsWith('dedup-pre-migration-'))).toBe(true)

    // Pair 1 merged with monotonic pushState=succeeded preserved (double-push hazard eliminated!)
    const mergedZl1 = pool.items.find((e) => e.uid === zl32Token)
    expect(mergedZl1).toBeDefined()
    expect(mergedZl1!.latestPushState?.status).toBe('succeeded')
    expect(mergedZl1!.latestPushState?.batchId).toBe('ZY-Z1')
    expect(mergedZl1!.aliases).toContain('1009998881')

    // Pair 2 merged with greetedAt & user.id preserved!
    const mergedZl2 = pool.items.find((e) => e.uid === zl32Token2)
    expect(mergedZl2).toBeDefined()
    expect(mergedZl2!.greeted).toBe(true)
    expect(mergedZl2!.candidateId).toBe('2008887776')
    expect(mergedZl2!.aliases).toContain('2008887776')

    // Pair 3 merged into positive numeric BOSS uid=88776655 with greetedAt + humanVerdict preserved!
    const mergedBoss = pool.items.find((e) => e.platform === 'boss' && e.uid === '88776655')
    expect(mergedBoss).toBeDefined()
    expect(mergedBoss!.greeted).toBe(true)
    expect(mergedBoss!.latestHumanVerdict).toBe('aligned')
    expect(mergedBoss!.latestCalibrationNote).toBe('第二份上的人工校准不丢失')
    expect(mergedBoss!.aliases).toContain('encBossSameGeek0000000000001')

    // Entry 4 promoted from uid="0" to encryptGeekId!
    const promotedBossZero = pool.items.find(
      (e) => e.platform === 'boss' && e.uid === 'encBossZeroRecovered00000001'
    )
    expect(promotedBossZero).toBeDefined()
    expect(pool.items.find((e) => e.uid === '0')).toBeUndefined()

    // Batches view now renders 0 duplicates (3 candidates total across 2 batches -> 1 in zhilian, 2 in boss)
    const batches = await captureBatchStore.listCaptureBatches()
    expect(batches.totalBatchEntries).toBe(batches.totalUniqueCandidates)
    const bossBatch = batches.batches.find((b) => b.platform === 'boss')!
    expect(bossBatch.candidates.map((c) => c.uid).sort()).toEqual([
      '88776655',
      'encBossZeroRecovered00000001'
    ])
  })
})

describe('Item #253 Phase 2: Bug 2 Category C — Beisen-aligned cross-platform reminder, pre-push dedup & UI', () => {
  it('verifies Beisen-aligned cross-platform matching rules & zero plaintext PII in index.json', async () => {
    expect(isUnmaskedFullName('合成全名')).toBe(true)
    expect(isUnmaskedFullName('张先生')).toBe(false)
    expect(isUnmaskedFullName('李女士')).toBe(false)
    expect(isUnmaskedFullName('王*')).toBe(false)
    expect(isUnmaskedFullName('候选人')).toBe(false)

    const pHash1 = computePhoneHash('13900001111')!
    const pHash2 = computePhoneHash('13900002222')!
    const eHash1 = computeEmailHash('synthetic.one@example.test')!

    // Phone hash match -> confirmed (+ name when matching)
    expect(
      evaluateCrossPlatformPair(
        { platform: 'boss', uid: 'b1', name: '林测试', phoneHash: pHash1 },
        { platform: 'zhilian', uid: 'z1', name: '林测试', phoneHash: pHash1 }
      )
    ).toEqual({ confidence: 'confirmed', matchBy: ['phone', 'name'] })

    // Email hash match -> confirmed
    expect(
      evaluateCrossPlatformPair(
        { platform: 'boss', uid: 'b1', name: '林先生', emailHash: eHash1 },
        { platform: 'liepin', uid: 'l1', name: '林测试', emailHash: eHash1 }
      )
    ).toEqual({ confidence: 'confirmed', matchBy: ['email'] })

    // Unmasked same name without contact -> name_only
    expect(
      evaluateCrossPlatformPair(
        { platform: 'boss', uid: 'b1', name: '陈测试' },
        { platform: 'zhilian', uid: 'z1', name: '陈测试' }
      )
    ).toEqual({ confidence: 'name_only', matchBy: ['name'] })

    // Conflicting phone hashes with same unmasked name -> ZERO false positive
    expect(
      evaluateCrossPlatformPair(
        { platform: 'boss', uid: 'b1', name: '陈测试', phoneHash: pHash1 },
        { platform: 'zhilian', uid: 'z1', name: '陈测试', phoneHash: pHash2 }
      )
    ).toBeNull()

    // Masked surnames -> ZERO false positive
    expect(
      evaluateCrossPlatformPair(
        { platform: 'boss', uid: 'b1', name: '张先生' },
        { platform: 'zhilian', uid: 'z1', name: '张先生' }
      )
    ).toBeNull()

    // Verify ZERO plaintext phone/email in talent-pool/index.json
    const dir = await makeTempDir()
    const configStore = new ConfigStore({ hrWorkspace: dir })
    const talentPoolStore = new TalentPoolStore({ configStore })
    const syntheticPhone = '13812345678'
    const syntheticEmail = 'zero.pii.test@example.test'
    await talentPoolStore.archiveOriginalResumeFromPayload(
      {
        source: 'zhilian-online-resume',
        user: { id: 300112233, name: '合成测试员', phone: syntheticPhone, email: syntheticEmail },
        resume: { id: 400112233 },
        text: '合成测试员完整简历文本'
      },
      { platform: 'zhilian', uid: 'zl-zero-pii-1' }
    )
    const rawIndexText = await fs.readFile(talentPoolStore.getIndexFilePath(), 'utf8')
    expect(rawIndexText).not.toContain(syntheticPhone)
    expect(rawIndexText).not.toContain(syntheticEmail)
    expect(rawIndexText).toContain(computePhoneHash(syntheticPhone)!)
    expect(rawIndexText).toContain(computeEmailHash(syntheticEmail)!)
  })

  it('auto-dedups same-batch confirmed cross-platform duplicates, blocks confirmed already-pushed unless acknowledged, hard-blocks auto-push, and allows name_only with reminder', async () => {
    const dir = await makeTempDir()
    const configStore = new ConfigStore({ hrWorkspace: dir })
    const talentPoolStore = new TalentPoolStore({ configStore })
    const captureBatchStore = new CaptureBatchStore({ configStore, talentPoolStore })
    const jobPromptStore = new JobPromptStore({ configStore })

    const pdfAPath = path.join(dir, 'cross-dup.pdf')
    const pdfBPath = path.join(dir, 'name-only.pdf')
    await fs.writeFile(pdfAPath, SYNTHETIC_PDF_A)
    await fs.writeFile(pdfBPath, SYNTHETIC_PDF_B)

    // Candidate 1 on Zhilian + BOSS sharing identical attachment.sha256 (confirmed cross-platform duplicate)
    await talentPoolStore.archiveVerifiedOriginalAttachment({
      platform: 'zhilian',
      uid: 'zl-cross-1',
      name: '周合成',
      localPath: pdfAPath,
      filename: 'zhou-zl.pdf',
      jobKey: 'job-opt',
      jobTitle: '光学岗'
    })
    await talentPoolStore.archiveVerifiedOriginalAttachment({
      platform: 'boss',
      uid: 'boss-cross-1',
      name: '周合成',
      localPath: pdfAPath,
      filename: 'zhou-boss.pdf',
      jobKey: 'job-opt',
      jobTitle: '光学岗'
    })

    // Candidate 2 on Zhilian + BOSS sharing only unmasked name (different PDFs, no contact) -> name_only
    await talentPoolStore.archiveVerifiedOriginalAttachment({
      platform: 'zhilian',
      uid: 'zl-name-2',
      name: '吴同名',
      localPath: pdfBPath,
      filename: 'wu-zl.pdf',
      jobKey: 'job-opt',
      jobTitle: '光学岗'
    })
    const pdfCPath = path.join(dir, 'name-only-2.pdf')
    await fs.writeFile(pdfCPath, Buffer.concat([SYNTHETIC_PDF_B, Buffer.from('\n%diff\n')]))
    await talentPoolStore.archiveVerifiedOriginalAttachment({
      platform: 'boss',
      uid: 'boss-name-2',
      name: '吴同名',
      localPath: pdfCPath,
      filename: 'wu-boss.pdf',
      jobKey: 'job-opt',
      jobTitle: '光学岗'
    })

    // Check CaptureBatchStore populates crossPlatformDuplicates cleanly (never merging across platforms!)
    await captureBatchStore.recordAttachmentCapture({ platform: 'zhilian', uid: 'zl-cross-1', jobTitle: '光学岗' })
    await captureBatchStore.recordAttachmentCapture({ platform: 'boss', uid: 'boss-cross-1', jobTitle: '光学岗' })
    await captureBatchStore.recordAttachmentCapture({ platform: 'zhilian', uid: 'zl-name-2', jobTitle: '光学岗' })
    await captureBatchStore.recordAttachmentCapture({ platform: 'boss', uid: 'boss-name-2', jobTitle: '光学岗' })

    const batchList = await captureBatchStore.listCaptureBatches()
    const allCards = batchList.batches.flatMap((b) => b.candidates)
    const zlCrossCard = allCards.find((c) => c.platform === 'zhilian' && c.uid === 'zl-cross-1')!
    const zlNameCard = allCards.find((c) => c.platform === 'zhilian' && c.uid === 'zl-name-2')!
    expect(zlCrossCard.crossPlatformDuplicates).toHaveLength(1)
    expect(zlCrossCard.crossPlatformDuplicates![0]!.confidence).toBe('confirmed')
    expect(zlCrossCard.crossPlatformDuplicates![0]!.matchBy).toContain('attachment')
    expect(zlNameCard.crossPlatformDuplicates).toHaveLength(1)
    expect(zlNameCard.crossPlatformDuplicates![0]!.confidence).toBe('name_only')

    // Mock ZhiyuClient
    const pushBatchMock = vi.fn(async (req: { platform: PlatformId; candidateUids: string[]; roundId: string; requestId?: string }) => ({
      transaction: {
        requestId: req.requestId ?? 'req-mock',
        platform: req.platform,
        roundId: req.roundId,
        sourceBatchId: 'src-b',
        sourceRunId: 'src-r',
        title: 'mock',
        account: 'mock-acc',
        candidateUids: req.candidateUids,
        reviewerIds: ['rev-1'],
        materialIds: {},
        status: 'succeeded' as const,
        batchId: `ZY-${req.platform}-1`,
        locked: false,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        reconciledAt: new Date().toISOString(),
        lastError: null
      },
      batchUrl: `https://zhiyu.example.test/batches/ZY-${req.platform}-1`,
      reusedExisting: false
    }))
    const mockZhiyuClient = {
      getOrigin: () => 'https://zhiyu.example.test',
      getAuthStatus: vi.fn(async () => ({ authenticated: true, origin: 'https://zhiyu.example.test' })),
      pushBatch: pushBatchMock
    } as unknown as ZhiyuClient

    const pushService = new ZhiyuPushService({
      configStore,
      talentPoolStore,
      captureBatchStore,
      zhiyuClient: mockZhiyuClient
    })

    // (a) Same-batch confirmed cross-platform duplicate auto-deduplicates to 1 upload!
    const multiRes = await pushService.executeMultiPlatformPushForHttp([
      { platform: 'zhilian', candidateUids: ['zl-cross-1'], reviewerIds: ['rev-1'], confirmedByUser: true },
      { platform: 'boss', candidateUids: ['boss-cross-1'], reviewerIds: ['rev-1'], confirmedByUser: true }
    ])
    expect(pushBatchMock).toHaveBeenCalledTimes(1)
    expect(multiRes.skippedCandidates).toHaveLength(1)
    expect(multiRes.skippedCandidates[0]!.skippedReason).toBe('CROSS_PLATFORM_DUPLICATE_IN_BATCH')
    expect(multiRes.duplicateSummary.inBatchDuplicates[0]!.autoDeduplicated).toBe(true)

    // Mark zl-cross-1 as succeeded on disk to test (b) already-pushed cross-platform guard
    await talentPoolStore.recordCandidatePushState({
      platform: 'zhilian',
      uid: 'zl-cross-1',
      pushState: { status: 'succeeded', requestId: 'req-zl-1', batchId: 'ZY-zhilian-1' }
    })

    // (b1) Bot preview includes crossPlatformDuplicateWarnings & blocks execute unless allowCrossPlatformDuplicatePush=true
    const botPreview = await pushService.previewOrExecuteBotPush({
      platform: 'boss',
      candidateUids: ['boss-cross-1'],
      reviewerIds: ['rev-1'],
      execute: false
    })
    expect(botPreview.mode).toBe('preview')
    expect(botPreview.canExecute).toBe(false)
    expect(botPreview.crossPlatformDuplicateWarnings?.alreadyPushedOnPlatforms).toHaveLength(1)

    const botBlocked = await pushService.previewOrExecuteBotPush({
      platform: 'boss',
      candidateUids: ['boss-cross-1'],
      reviewerIds: ['rev-1'],
      execute: true,
      confirmedByUser: true
    })
    expect(botBlocked.ok).toBe(false)
    expect(botBlocked.mode).toBe('blocked')
    expect(botBlocked.code).toBe('CROSS_PLATFORM_ALREADY_PUSHED')

    // (b2) HTTP push blocked by default, succeeds when allowCrossPlatformDuplicatePush: true
    await expect(
      pushService.executePushForHttp({
        platform: 'boss',
        candidateUids: ['boss-cross-1'],
        reviewerIds: ['rev-1'],
        confirmedByUser: true
      })
    ).rejects.toThrow(/CROSS_PLATFORM_ALREADY_PUSHED|跨平台重复/)

    pushBatchMock.mockClear()
    const allowedRes = await pushService.executePushForHttp({
      platform: 'boss',
      candidateUids: ['boss-cross-1'],
      reviewerIds: ['rev-1'],
      confirmedByUser: true,
      allowCrossPlatformDuplicatePush: true
    })
    expect(allowedRes.transaction.status).toBe('succeeded')
    expect(pushBatchMock).toHaveBeenCalledTimes(1)

    // (b3) AutoZhiyuPushService hard-blocks CROSS_PLATFORM_ALREADY_PUSHED (0 override)
    await jobPromptStore.upsert({
      jobKey: 'job-opt',
      platform: 'all',
      jobTitle: '光学岗',
      prompt: '光学岗要求',
      calibrationStatus: 'calibrated',
      autoPushConfig: {
        enabled: true,
        enabledAt: '2026-12-01T00:00:00.000Z',
        reviewerIds: ['rev-1'],
        reviewerProfiles: [{ userId: 'rev-1', name: '面试官甲', department: '研发', title: '主管', employeeNo: '001' }]
      }
    })
    await talentPoolStore.recordCandidateGreeted({
      platform: 'boss',
      uidHints: ['boss-cross-1'],
      jobId: 'job-opt',
      jobTitle: '光学岗'
    })
    // Reset boss-cross-1 pushState to not_pushed so only cross-platform guard fires
    await talentPoolStore.recordCandidatePushState({
      platform: 'boss',
      uid: 'boss-cross-1',
      pushState: { status: 'not_pushed', requestId: null, batchId: null }
    })
    // Directly test auto-push on a fresh boss candidate matching zl-cross-1's pushed attachment
    const pdfAPath2 = path.join(dir, 'cross-dup-auto.pdf')
    await fs.writeFile(pdfAPath2, SYNTHETIC_PDF_A)
    await talentPoolStore.archiveVerifiedOriginalAttachment({
      platform: 'liepin',
      uid: 'lp-cross-auto-1',
      name: '周合成',
      localPath: pdfAPath2,
      filename: 'zhou-lp.pdf',
      jobKey: 'job-opt',
      jobTitle: '光学岗'
    })
    await talentPoolStore.recordCandidateGreeted({
      platform: 'liepin',
      uidHints: ['lp-cross-auto-1'],
      jobId: 'job-opt',
      jobTitle: '光学岗'
    })
    const autoPush = new AutoZhiyuPushService({
      jobPromptStore,
      talentPoolStore,
      captureBatchStore,
      zhiyuPushService: pushService
    })
    const autoRes = await autoPush.maybeAutoPushCandidate({
      platform: 'liepin',
      uid: 'lp-cross-auto-1',
      jobKey: 'job-opt',
      jobTitle: '光学岗',
      trigger: 'attachment_archived'
    })
    expect(autoRes.attempted).toBe(false)
    expect(autoRes.skippedReason).toBe('CROSS_PLATFORM_ALREADY_PUSHED')
    expect(autoRes.doNotCallZhiyuPushAgain).toBe(true)

    // (c) name_only cross-platform peer already pushed -> reminds in preview WITHOUT hard-blocking execute!
    await talentPoolStore.recordCandidatePushState({
      platform: 'zhilian',
      uid: 'zl-name-2',
      pushState: { status: 'succeeded', requestId: 'req-zl-name2', batchId: 'ZY-NAME2' }
    })
    const nameOnlyPreview = await pushService.previewOrExecuteBotPush({
      platform: 'boss',
      candidateUids: ['boss-name-2'],
      reviewerIds: ['rev-1'],
      execute: false
    })
    expect(nameOnlyPreview.canExecute).toBe(true)
    expect(nameOnlyPreview.crossPlatformDuplicateWarnings?.nameOnlyWarnings).toHaveLength(1)
    expect(nameOnlyPreview.crossPlatformDuplicateWarnings?.alreadyPushedOnPlatforms).toHaveLength(0)
  })

  it('renders ReviewWorkbench cross-platform pill + jump banner (zero clutter when absent) and PushPreviewModal warnings/checkboxes', () => {
    const cleanCand = makeReviewCandidateFixture({ uid: 'u-clean', name: '无重人', platform: 'zhilian' })
    const dupCand = makeReviewCandidateFixture({
      uid: 'u-dup-boss',
      name: '跨平台人',
      platform: 'boss',
      crossPlatformDuplicates: [
        {
          platform: 'zhilian',
          uid: 'u-dup-zl',
          name: '跨平台人',
          batchId: 'batch-zl',
          batchNumber: 2,
          jobTitle: '光学岗',
          pushStatus: 'succeeded',
          confidence: 'confirmed',
          matchBy: ['phone', 'name']
        }
      ]
    })
    const nameOnlyCand = makeReviewCandidateFixture({
      uid: 'u-name-boss',
      name: '同名测试',
      platform: 'boss',
      attachment: {
        kind: 'original_attachment',
        verified: true,
        localPath: '/tmp/b.pdf',
        sha256: sha256Hex(SYNTHETIC_PDF_B),
        filename: 'b.pdf'
      },
      crossPlatformDuplicates: [
        {
          platform: 'zhilian',
          uid: 'u-name-zl',
          name: '同名测试',
          batchId: 'batch-zl',
          batchNumber: 2,
          jobTitle: '光学岗',
          pushStatus: 'succeeded',
          confidence: 'name_only',
          matchBy: ['name']
        }
      ]
    })

    const batches: CaptureBatchView[] = [
      {
        batchId: 'batch-1',
        batchNumber: 1,
        platform: 'boss',
        jobTitle: '光学岗',
        roundId: 'r-1',
        source: 'ai_turn',
        createdAt: '2026-12-12T08:00:00.000Z',
        updatedAt: '2026-12-12T08:00:00.000Z',
        candidateCount: 2,
        isLatest: true,
        candidates: [dupCand, cleanCand]
      }
    ]

    // 1. ReviewWorkbench with active duplicate candidate shows sidebar pill + detail strip + 1-click jump button
    const htmlWithDup = renderToStaticMarkup(
      createElement(ReviewWorkbench, {
        round: null,
        batches,
        defaultPlatform: 'boss',
        selectedUids: new Set(),
        onToggleSelect: () => undefined,
        onToggleSelectAllVisible: () => undefined,
        activeCandidateUid: 'u-dup-boss',
        inspectorTab: 'resume',
        highlightedCitation: null,
        onOpenInspector: () => undefined,
        onCloseInspector: () => undefined,
        onChangeInspectorTab: () => undefined,
        onHighlightCitation: () => undefined,
        onUpdateCandidate: () => undefined,
        onOpenPushPreview: () => undefined,
        onOpenUnknownReconcile: () => undefined,
        onOpenAttachmentPreview: () => undefined,
        onOpenZhiyuBatch: () => undefined,
        onStartQuickSourcing: () => undefined,
        onLoadDemoRound: () => undefined,
        onExitDemoMode: () => undefined
      })
    )
    expect(htmlWithDup).toContain('data-testid="cand-cross-dup-pill"')
    expect(htmlWithDup).toContain('已在智联推知遇')
    expect(htmlWithDup).toContain('data-testid="stage-cross-dup-banner"')
    expect(htmlWithDup).toContain('同手机/同名')
    expect(htmlWithDup).toContain('data-testid="jump-cross-dup-btn"')
    expect(htmlWithDup).toContain('查看智联简历')

    // 2. ReviewWorkbench with active clean candidate renders ZERO banner clutter
    const htmlClean = renderToStaticMarkup(
      createElement(ReviewWorkbench, {
        round: null,
        batches: [{ ...batches[0]!, candidates: [cleanCand], candidateCount: 1 }],
        defaultPlatform: 'zhilian',
        selectedUids: new Set(),
        onToggleSelect: () => undefined,
        onToggleSelectAllVisible: () => undefined,
        activeCandidateUid: 'u-clean',
        inspectorTab: 'resume',
        highlightedCitation: null,
        onOpenInspector: () => undefined,
        onCloseInspector: () => undefined,
        onChangeInspectorTab: () => undefined,
        onHighlightCitation: () => undefined,
        onUpdateCandidate: () => undefined,
        onOpenPushPreview: () => undefined,
        onOpenUnknownReconcile: () => undefined,
        onOpenAttachmentPreview: () => undefined,
        onOpenZhiyuBatch: () => undefined,
        onStartQuickSourcing: () => undefined,
        onLoadDemoRound: () => undefined,
        onExitDemoMode: () => undefined
      })
    )
    expect(htmlClean).not.toContain('data-testid="cand-cross-dup-pill"')
    expect(htmlClean).not.toContain('data-testid="stage-cross-dup-banner"')

    // 3. PushPreviewModal shows summary banner, default-unchecked confirmed already-pushed row, and default-checked name_only row
    const modalHtml = renderToStaticMarkup(
      createElement(PushPreviewModal, {
        open: true,
        isDemoMode: false,
        platform: 'boss',
        roundId: 'r-1',
        jobTitle: '光学岗',
        candidates: [dupCand, nameOnlyCand],
        initialReviewers: [{ userId: 'rev-1', name: '面试官甲', department: '研发', title: '主管', employeeNo: '001' }],
        zhiyuAuthenticated: true,
        onSearchReviewers: async () => [],
        onConfirmPush: async () => undefined,
        onClose: () => undefined
      })
    )
    expect(modalHtml).toContain('data-testid="push-modal-dup-summary-banner"')
    expect(modalHtml).toContain('data-testid="push-modal-cross-pushed-badge"')
    expect(modalHtml).toContain('已在 智联 推过知遇')
    expect(modalHtml).toContain('data-testid="push-modal-name-only-badge"')
    expect(modalHtml).toContain('同名提醒')
    // Confirmed already-pushed row (`u-dup-boss`) is default-UNCHECKED, while `name_only` (`u-name-boss`) is default-CHECKED -> "将推送 1 / 2 人"
    expect(modalHtml).toContain('将推送 1 / 2 人')
    expect(modalHtml).toContain('确认推送至知遇（1 人 · 1 位面试官）')
  })
})

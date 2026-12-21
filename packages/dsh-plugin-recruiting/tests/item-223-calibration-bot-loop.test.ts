import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { deflateRawSync } from 'node:zlib'
import { afterEach, describe, expect, it } from 'vitest'
import {
  classifyHumanJudgment,
  isUnratedCandidateLike,
  isVisibleInCalibrationWorkbench,
  type HumanJudgmentCategory
} from '../src/shared/calibration-semantics.js'
import type {
  BrowserSessionSnapshot,
  CaptureBatchListResponse,
  CandidateDecision,
  HumanCalibrationVerdict,
  ReviewRoundFile
} from '../src/shared/types.js'
import {
  computeHumanFilterCounts,
  filterCaptureBatches
} from '../src/client/lib/review-utils.js'
import {
  apply,
  buildRecruitingSystemPrompt,
  createFallbackDshToolsModule,
  evaluateDingTalkHmToolGuard,
  RECRUITING_SYSTEM_PROMPT,
  type DshCordisContext,
  type DshToolDefinition,
  type DshToolExecution
} from '../src/host/dsh-plugin.js'
import { createRecruitingHostPlugin } from '../src/host/index.js'
import { ALL_RECRUITING_TOOL_NAMES } from '../src/host/services/commission-isolation.js'
import { ChannelSessionCoordinator } from '../src/host/services/channel-coordinator.js'
import { ConfigStore } from '../src/host/services/config-store.js'
import { NodeCliRunner } from '../src/host/services/node-cli-runner.js'
import { TalentPoolStore } from '../src/host/services/talent-pool-store.js'
import { CaptureBatchStore } from '../src/host/services/capture-batch-store.js'
import { createRecruitingToolRegistry } from '../src/host/tools.js'

const tempDirs: string[] = []

async function makeTempDir(prefix = 'item223-'): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (tempDirs.length) {
    const dir = tempDirs.pop()!
    await fs.rm(dir, { recursive: true, force: true })
  }
})

/** Builds a valid minimal DOCX (ZIP containing `word/document.xml`) with zero external dependencies. */
function buildMinimalDocxBuffer(paragraphs: string[]): Buffer {
  const xml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>' +
    paragraphs.map((p) => `<w:p><w:r><w:t>${p}</w:t></w:r></w:p>`).join('') +
    '</w:body></w:document>'
  const nameBuf = Buffer.from('word/document.xml', 'utf8')
  const rawBuf = Buffer.from(xml, 'utf8')
  const compressed = deflateRawSync(rawBuf)

  const localHeader = Buffer.alloc(30)
  localHeader.writeUInt32LE(0x04034b50, 0)
  localHeader.writeUInt16LE(20, 4)
  localHeader.writeUInt16LE(8, 8)
  localHeader.writeUInt32LE(compressed.length, 18)
  localHeader.writeUInt32LE(rawBuf.length, 22)
  localHeader.writeUInt16LE(nameBuf.length, 26)
  const localPart = Buffer.concat([localHeader, nameBuf, compressed])

  const cdHeader = Buffer.alloc(46)
  cdHeader.writeUInt32LE(0x02014b50, 0)
  cdHeader.writeUInt16LE(20, 4)
  cdHeader.writeUInt16LE(20, 6)
  cdHeader.writeUInt16LE(8, 10)
  cdHeader.writeUInt32LE(compressed.length, 20)
  cdHeader.writeUInt32LE(rawBuf.length, 24)
  cdHeader.writeUInt16LE(nameBuf.length, 28)
  cdHeader.writeUInt32LE(0, 42)
  const cdPart = Buffer.concat([cdHeader, nameBuf])

  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(1, 8)
  eocd.writeUInt16LE(1, 10)
  eocd.writeUInt32LE(cdPart.length, 12)
  eocd.writeUInt32LE(localPart.length, 16)

  return Buffer.concat([localPart, cdPart, eocd])
}

const VALID_LIEPIN_SNAPSHOT: BrowserSessionSnapshot = {
  url: 'https://lpt.liepin.com/recommend',
  userAgent: 'Mozilla/5.0 Chrome/134.0.0.0 Safari/537.36',
  cookies: [
    { name: 'UniqueKey', value: 'uk-223', domain: '.liepin.com', httpOnly: true, secure: true },
    { name: 'XSRF-TOKEN', value: 'xsrf-223', domain: 'lpt.liepin.com', httpOnly: false, secure: true }
  ]
}

function makeLiepinResumePayload(
  idSuffix: string,
  name: string,
  company: string,
  projectLine: string
): Record<string, unknown> {
  return {
    candidateId: `cand_${idSuffix}`,
    resumeId: `res_${idSuffix}`,
    jobId: 'job-laser-01',
    detail: {
      resumeDetailVo: {
        encodeUsercId: idSuffix,
        resId: `res_${idSuffix}`,
        baseInfo: {
          name,
          city: '合肥',
          workYears: '6年',
          company,
          title: '激光器研发工程师'
        }
      }
    },
    completeness: {
      text: `${name} | ${company} | 激光器研发工程师\n工作经历：${projectLine}\n教育背景：中国科学技术大学 硕士 光学工程`,
      sections: [
        { id: 'base', title: '基本信息', text: `${name} | ${company} | 合肥` },
        { id: 'work', title: '工作经历', text: projectLine }
      ]
    }
  }
}

describe('Item #223 North-Star Simplified Design (3 Pillars)', () => {
  it('Pillar 2: classifies all 12 (aiDecision/unrated × humanVerdict) combinations accurately and fixes AI-reject + aligned bug', () => {
    const cases: Array<{
      label: string
      input: {
        aiDecision?: CandidateDecision | null
        decision?: CandidateDecision | null
        score?: number | null
        evidence?: unknown[]
        humanVerdict?: HumanCalibrationVerdict | null
      }
      expected: HumanJudgmentCategory
    }> = [
      // Unrated (score <= 0 && evidence == [])
      { label: 'unrated + unreviewed', input: { score: 0, evidence: [], humanVerdict: 'unreviewed' }, expected: 'unreviewed' },
      { label: 'unrated + aligned (合适)', input: { score: 0, evidence: [], decision: 'recommend', aiDecision: 'review', humanVerdict: 'aligned' }, expected: 'suitable' },
      { label: 'unrated + false_positive (不合适)', input: { score: 0, evidence: [], decision: 'reject', aiDecision: 'review', humanVerdict: 'false_positive' }, expected: 'unsuitable' },
      { label: 'unrated + false_negative', input: { score: 0, evidence: [], decision: 'recommend', humanVerdict: 'false_negative' }, expected: 'suitable' },
      // AI recommend
      { label: 'recommend + unreviewed', input: { score: 88, evidence: [{ claim: 'a' }], aiDecision: 'recommend', humanVerdict: 'unreviewed' }, expected: 'unreviewed' },
      { label: 'recommend + aligned', input: { score: 88, evidence: [{ claim: 'a' }], aiDecision: 'recommend', humanVerdict: 'aligned' }, expected: 'suitable' },
      { label: 'recommend + false_positive', input: { score: 88, evidence: [{ claim: 'a' }], aiDecision: 'recommend', humanVerdict: 'false_positive' }, expected: 'unsuitable' },
      { label: 'recommend + false_negative', input: { score: 88, evidence: [{ claim: 'a' }], aiDecision: 'recommend', humanVerdict: 'false_negative' }, expected: 'suitable' },
      // AI reject — CRITICAL BUG FIX: aligned on AI reject MUST be `unsuitable`!
      { label: 'reject + unreviewed', input: { score: 35, evidence: [{ claim: 'b' }], aiDecision: 'reject', humanVerdict: 'unreviewed' }, expected: 'unreviewed' },
      { label: 'reject + aligned (认同淘汰)', input: { score: 35, evidence: [{ claim: 'b' }], aiDecision: 'reject', humanVerdict: 'aligned' }, expected: 'unsuitable' },
      { label: 'reject + false_positive', input: { score: 35, evidence: [{ claim: 'b' }], aiDecision: 'reject', humanVerdict: 'false_positive' }, expected: 'unsuitable' },
      { label: 'reject + false_negative (捞回)', input: { score: 35, evidence: [{ claim: 'b' }], aiDecision: 'reject', humanVerdict: 'false_negative' }, expected: 'suitable' }
    ]

    for (const tc of cases) {
      expect(classifyHumanJudgment(tc.input), tc.label).toBe(tc.expected)
    }
    expect(isUnratedCandidateLike({ score: 0, evidence: [] })).toBe(true)
    expect(isUnratedCandidateLike({ score: 85, evidence: [] })).toBe(false)
  })

  it('Pillar 1: silently archives un-greeted recommend/search online resumes and promotes immediately on greet, IM, or verified attachment', async () => {
    const dir = await makeTempDir('item223-pillar1-')
    const configStore = new ConfigStore({ hrWorkspace: dir })
    const talentPoolStore = new TalentPoolStore({ configStore })
    const captureBatchStore = new CaptureBatchStore({ configStore, talentPoolStore })
    const pdfPath = path.join(dir, 'cand-dl.pdf')
    await fs.writeFile(pdfPath, Buffer.from('%PDF-1.7\n%Verified\n%%EOF\n', 'latin1'))

    const cliRunner = new NodeCliRunner({
      recruitingSkillsPath: '/tmp/mock-skills',
      hrWorkspace: dir,
      executor: async ({ args }) => {
        const sub = args[1]
        if (sub === 'recommend') {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              ok: true,
              data: { items: [{ candidateRef: 'lp_skip', name: '未打招呼甲' }, { candidateRef: 'lp_greet', name: '已打招呼乙' }] }
            }),
            stderr: ''
          }
        }
        if (sub === 'inbox' || sub === 'conversations') {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              ok: true,
              data: { items: [{ candidateRef: 'lp_im', name: '主动沟通丙' }] }
            }),
            stderr: ''
          }
        }
        if (sub === 'resume') {
          const idx = args.indexOf('--input')
          const raw = idx >= 0 ? JSON.parse(await fs.readFile(args[idx + 1]!, 'utf8')) : {}
          const ref = String(raw.candidateRef ?? '')
          const payload =
            ref === 'lp_skip'
              ? makeLiepinResumePayload('skip01', '未打招呼甲', '某普通公司', '与激光器方向无关')
              : ref === 'lp_greet'
                ? makeLiepinResumePayload('greet01', '已打招呼乙', '国科光电子', '主导固体激光器腔型设计与倍频调试')
                : makeLiepinResumePayload('im01', '主动沟通丙', '华光仪器', '主动投递激光器研发岗位')
          return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: payload }), stderr: '' }
        }
        if (sub === 'greet') {
          return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: { greeted: true } }), stderr: '' }
        }
        if (sub === 'download') {
          return {
            exitCode: 0,
            stdout: JSON.stringify({ ok: true, data: { savedPath: pdfPath, filename: 'dl.pdf' } }),
            stderr: ''
          }
        }
        return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: {} }), stderr: '' }
      }
    })

    const coordinator = new ChannelSessionCoordinator({
      sleep: async () => undefined,
      liepinSessionPath: path.join(dir, 'sessions', 'liepin.json'),
      platformStateRoot: path.join(dir, 'state'),
      hrWorkspace: dir,
      protocolClients: { liepin: cliRunner }
    })
    await coordinator.syncFromBrowserSnapshot('liepin', VALID_LIEPIN_SNAPSHOT)

    const registry = createRecruitingToolRegistry({
      cliRunner,
      coordinator,
      configStore,
      talentPoolStore,
      captureBatchStore
    })

    await registry.invokeTool('recruit_channel_recommend', { platform: 'liepin', jobId: 'job-laser-01' })
    await registry.invokeTool('recruit_channel_inbox', { platform: 'liepin' })

    // 1. Read un-greeted recommend resume -> silently archived in TalentPoolStore, NOT in foreground CaptureBatchStore!
    await registry.invokeTool('recruit_channel_resume', {
      platform: 'liepin',
      candidateRef: 'lp_skip',
      jobId: 'job-laser-01',
      execute: true
    })
    expect((await talentPoolStore.hasVerifiedFullOnlineResume('liepin', 'user:skip01')).hasFullResume).toBe(true)
    expect((await captureBatchStore.listCaptureBatches()).totalBatchEntries).toBe(0)

    // 2. Read recommend resume + greet(execute: true) -> promoted immediately into foreground with greetedAt!
    await registry.invokeTool('recruit_channel_resume', {
      platform: 'liepin',
      candidateRef: 'lp_greet',
      jobId: 'job-laser-01',
      execute: true
    })
    await registry.invokeTool('recruit_channel_greet', {
      platform: 'liepin',
      candidateRef: 'lp_greet',
      jobId: 'job-laser-01',
      greetingText: '您好，看到您的固体激光器经验很契合，方便聊聊吗？',
      execute: true
    })

    // 3. Read IM resume -> immediately enters foreground without needing greet!
    await registry.invokeTool('recruit_channel_resume', {
      platform: 'liepin',
      candidateRef: 'lp_im',
      jobId: 'job-laser-01',
      execute: true
    })

    const batches = await captureBatchStore.listCaptureBatches()
    const visibleUids = batches.batches
      .flatMap((b) => b.candidates)
      .filter((c) => isVisibleInCalibrationWorkbench(c))
      .map((c) => c.uid)
    expect(visibleUids).toContain('user:greet01')
    expect(visibleUids).toContain('user:im01')
    expect(visibleUids).not.toContain('user:skip01')

    const greetedCand = batches.batches.flatMap((b) => b.candidates).find((c) => c.uid === 'user:greet01')
    expect(greetedCand?.greeted).toBe(true)
    expect(greetedCand?.greetedAt).toBeTruthy()
  })

  it('Pillar 1 + 2 + 3: filters legacy un-greeted noise non-destructively, supports humanFilter on HTTP/Mobile/Client, and serves rich recruit_calibration_list + recruit_calibration_get (incl. DOCX attachment text + 5-candidate comparison)', async () => {
    const dir = await makeTempDir('item223-full-')
    const plugin = createRecruitingHostPlugin({ hrWorkspace: dir })
    try {
      // Seed 1: legacy un-greeted online-only noise (MUST stay on disk but hidden from foreground!)
      await plugin.talentPoolStore.archiveOriginalResumeFromPayload(
        makeLiepinResumePayload('legacy01', '历史噪声甲', '旧公司', '历史未打招呼简历'),
        { platform: 'liepin', candidateRef: 'lp_legacy', jobId: 'job-laser-01', sourcingChannel: 'recommend' }
      )
      await plugin.captureBatchStore.recordResumeCapture({
        platform: 'liepin',
        uid: 'user:legacy01',
        jobKey: 'job-laser-01',
        jobTitle: '激光器研发工程师',
        sourcingChannel: 'recommend',
        hasArchivedOriginalResume: true
      })

      // Seed 2: greeted candidate with AI recommend + HR aligned (suitable) + verified DOCX attachment!
      await plugin.talentPoolStore.archiveOriginalResumeFromPayload(
        makeLiepinResumePayload('suit01', '合适候选乙', '光子实验室', '主导 532nm 脉冲激光器研发 5 年'),
        { platform: 'liepin', candidateRef: 'lp_suit01', jobId: 'job-laser-01', jobTitle: '激光器研发工程师', sourcingChannel: 'recommend' }
      )
      const docxPath = path.join(dir, 'suit01-resume.docx')
      await fs.writeFile(
        docxPath,
        buildMinimalDocxBuffer(['合适候选乙 附件简历', '核心项目：自主研制 532nm 锁模光纤激光器，稳定性 <0.5%'])
      )
      await plugin.talentPoolStore.archiveVerifiedOriginalAttachment({
        platform: 'liepin',
        uid: 'user:suit01',
        localPath: docxPath,
        name: '合适候选乙',
        jobKey: 'job-laser-01',
        jobTitle: '激光器研发工程师',
        filename: '合适候选乙-激光器.docx',
        sourcingChannel: 'recommend'
      })
      await plugin.talentPoolStore.recordCandidateGreeted({
        platform: 'liepin',
        uidHints: ['user:suit01', 'lp_suit01'],
        accountId: 'default',
        accountLabel: '主账号',
        jobId: 'job-laser-01',
        jobTitle: '激光器研发工程师'
      })

      // Seed 3: greeted candidate with AI reject + HR aligned (MUST classify as `unsuitable`!)
      await plugin.talentPoolStore.archiveOriginalResumeFromPayload(
        makeLiepinResumePayload('rej01', '淘汰候选丙', '传统制造厂', '仅做过机械装配'),
        { platform: 'liepin', candidateRef: 'lp_rej01', jobId: 'job-laser-01', jobTitle: '激光器研发工程师', sourcingChannel: 'search' }
      )
      await plugin.talentPoolStore.recordCandidateGreeted({
        platform: 'liepin',
        uidHints: ['user:rej01', 'lp_rej01'],
        accountId: 'default',
        accountLabel: '主账号',
        jobId: 'job-laser-01',
        jobTitle: '激光器研发工程师'
      })

      const round: ReviewRoundFile = {
        schemaVersion: 1,
        platform: 'liepin',
        roundId: 'round-223-test',
        jobContext: { key: 'job-laser-01', title: '激光器研发工程师' },
        updatedAt: '2026-12-11T10:20:00.000Z',
        candidates: [
          {
            uid: 'user:suit01',
            name: '合适候选乙',
            decision: 'recommend',
            aiDecision: 'recommend',
            humanVerdict: 'aligned',
            calibrationNote: '激光器背景非常匹配，安排面试',
            score: 92,
            summary: '532nm 脉冲激光器资深研发',
            evidence: [{ claim: '激光器研发', sourceQuote: '主导 532nm 脉冲激光器研发 5 年' }],
            gaps: [],
            draftReason: '匹配度高',
            attachment: { kind: 'original_attachment', verified: true, localPath: docxPath, sha256: null, filename: '合适候选乙-激光器.docx' },
            pushState: { status: 'not_pushed', requestId: null, batchId: null },
            sourcingChannel: 'recommend'
          },
          {
            uid: 'user:rej01',
            name: '淘汰候选丙',
            decision: 'reject',
            aiDecision: 'reject',
            humanVerdict: 'aligned',
            calibrationNote: '确实无光学背景',
            score: 30,
            summary: '无激光器相关经验',
            evidence: [{ claim: '方向不符', sourceQuote: '仅做过机械装配' }],
            gaps: ['缺少光学与激光器经验'],
            draftReason: '方向不符',
            attachment: { kind: 'none', verified: false, localPath: null, sha256: null, filename: null },
            pushState: { status: 'not_pushed', requestId: null, batchId: null },
            sourcingChannel: 'search'
          }
        ]
      }
      await plugin.configStore.writeRound(round)
      await plugin.talentPoolStore.recordRoundEvaluations(round)
      await plugin.captureBatchStore.recordReviewBatch({
        platform: 'liepin',
        roundId: round.roundId,
        jobKey: round.jobContext.key,
        jobTitle: round.jobContext.title,
        candidates: round.candidates
      })

      // 1. HTTP /api/recruiting/batches hides legacy un-greeted noise & supports `humanFilter`
      const httpAll = await plugin.httpRouter.handleRequest({ method: 'GET', path: '/api/recruiting/batches' })
      expect(httpAll.status).toBe(200)
      const allData = (httpAll.body as { ok: true; data: CaptureBatchListResponse }).data
      const allUids = allData.batches.flatMap((b) => b.candidates.map((c) => c.uid))
      expect(allUids).toContain('user:suit01')
      expect(allUids).toContain('user:rej01')
      expect(allUids).not.toContain('user:legacy01')
      expect(allData.humanCounts).toEqual({ suitable: 1, unsuitable: 1, unreviewed: 0 })

      // Non-destructive check: legacy candidate STILL exists on disk in TalentPoolStore!
      expect((await plugin.talentPoolStore.hasVerifiedFullOnlineResume('liepin', 'user:legacy01')).hasFullResume).toBe(true)

      const httpSuitable = await plugin.httpRouter.handleRequest({
        method: 'GET',
        path: '/api/recruiting/batches',
        query: { humanFilter: 'suitable' }
      })
      const suitData = (httpSuitable.body as { ok: true; data: CaptureBatchListResponse }).data
      expect(suitData.batches.flatMap((b) => b.candidates.map((c) => c.uid))).toEqual(['user:suit01'])

      const httpUnsuitable = await plugin.httpRouter.handleRequest({
        method: 'GET',
        path: '/api/recruiting/batches',
        query: { humanFilter: 'unsuitable' }
      })
      const unsuitData = (httpUnsuitable.body as { ok: true; data: CaptureBatchListResponse }).data
      expect(unsuitData.batches.flatMap((b) => b.candidates.map((c) => c.uid))).toEqual(['user:rej01'])

      // Desktop client filter helper parity check
      const clientCounts = computeHumanFilterCounts(allData.batches.flatMap((b) => b.candidates))
      expect(clientCounts).toEqual({ all: 2, suitable: 1, unsuitable: 1, unreviewed: 0 })
      const clientUnsuit = filterCaptureBatches(allData.batches, {
        platform: 'all',
        decision: 'all',
        humanFilter: 'unsuitable',
        onlyWithAttachment: false,
        searchQuery: ''
      })
      expect(clientUnsuit.flatMap((b) => b.candidates.map((c) => c.uid))).toEqual(['user:rej01'])

      // 2. Mobile Bridge /recruiting-mobile/batches parity check
      const desc = await plugin.mobileBridge.start()
      const headers = {
        'x-recruiting-internal-token': desc.token,
        'x-recruiting-device-id': 'dev-223',
        'x-ciqtek-oneid-sub': 'emp-223'
      }
      const mbRes = (await (
        await fetch(`http://127.0.0.1:${desc.port}/recruiting-mobile/batches?humanFilter=unsuitable`, { headers })
      ).json()) as { ok: boolean; data: CaptureBatchListResponse }
      expect(mbRes.ok).toBe(true)
      expect(mbRes.data.batches.flatMap((b) => b.candidates.map((c) => c.uid))).toEqual(['user:rej01'])

      // 3. Pillar 3: recruit_calibration_list (concise rows, NO rawResumeText, includes followUpHandle & original accountId)
      const listRes = (await plugin.toolRegistry.invokeTool('recruit_calibration_list', {
        humanFilter: 'suitable'
      })) as {
        ok: boolean
        totalMatched: number
        items: Array<Record<string, unknown>>
      }
      expect(listRes.ok).toBe(true)
      expect(listRes.totalMatched).toBe(1)
      expect(listRes.items[0]).toMatchObject({
        uid: 'user:suit01',
        name: '合适候选乙',
        platform: 'liepin',
        accountId: 'default',
        humanJudgment: 'suitable',
        calibrationNote: '激光器背景非常匹配，安排面试',
        hasVerifiedAttachment: true
      })
      expect(listRes.items[0]!.rawResumeText).toBeUndefined()
      expect((listRes.items[0]!.followUpHandle as Record<string, unknown>).candidateRef).toBe('lp_suit01')

      // 4. Pillar 3: recruit_calibration_get returns full online resume + extracted DOCX attachment text + AI review + HR calibrationNote (in items[0], zero top-level duplication)
      const getSingle = (await plugin.toolRegistry.invokeTool('recruit_calibration_get', {
        uid: 'user:suit01',
        platform: 'liepin'
      })) as {
        ok: boolean
        items: Array<{
          candidate: Record<string, unknown>
          resumeText: string
          structuredSections: Array<{ title: string; text: string }>
          attachmentText: string | null
          attachmentTextStatus: string
        }>
        attachmentTextStatus: string
      }
      expect(getSingle.ok).toBe(true)
      const singleItem = getSingle.items[0]!
      expect(singleItem.resumeText).toContain('主导 532nm 脉冲激光器研发 5 年')
      expect(singleItem.structuredSections.length).toBeGreaterThanOrEqual(2)
      expect(getSingle.attachmentTextStatus).toBe('extracted')
      expect(singleItem.attachmentTextStatus).toBe('extracted')
      expect(singleItem.attachmentText).toContain('自主研制 532nm 锁模光纤激光器')
      expect(singleItem.candidate.calibrationNote).toBe('激光器背景非常匹配，安排面试')
      expect((singleItem.candidate.aiReview as Record<string, unknown>).score).toBe(92)

      // 5. Multi-candidate side-by-side comparison via `uids` (up to 5)
      const getBatch = (await plugin.toolRegistry.invokeTool('recruit_calibration_get', {
        uids: ['user:suit01', 'user:rej01']
      })) as {
        ok: boolean
        returnedCount: number
        items: Array<{ candidate: { uid: string }; resumeText: string }>
      }
      expect(getBatch.ok).toBe(true)
      expect(getBatch.returnedCount).toBe(2)
      expect(getBatch.items.map((i) => i.candidate.uid)).toEqual(['user:suit01', 'user:rej01'])
    } finally {
      await plugin.mobileBridge.close().catch(() => undefined)
      plugin.dispose()
    }
  })

  it('Pillar 3 Security: blocks @xs (42-tool static deny + runtime ctx.tools.guard) and [DINGTALK_HM_SESSION] on calibration tools, and verifies North-Star prompt rules', async () => {
    // 1. Static tool list is strictly 48 tools and includes both calibration tools
    expect(ALL_RECRUITING_TOOL_NAMES).toHaveLength(59)
    expect(ALL_RECRUITING_TOOL_NAMES).toContain('recruit_calibration_list')
    expect(ALL_RECRUITING_TOOL_NAMES).toContain('recruit_calibration_get')

    // 2. [DINGTALK_HM_SESSION] hard-blocks both calibration tools
    const hmList = evaluateDingTalkHmToolGuard('recruit_calibration_list', true)
    expect(hmList.allowed).toBe(false)
    if (!hmList.allowed) expect(hmList.code).toBe('DINGTALK_HM_CALIBRATION_FORBIDDEN')

    const hmGet = evaluateDingTalkHmToolGuard('recruit_calibration_get', true)
    expect(hmGet.allowed).toBe(false)
    if (!hmGet.allowed) expect(hmGet.code).toBe('DINGTALK_HM_CALIBRATION_FORBIDDEN')

    // 3. Runtime ctx.tools.guard hard-blocks @xs EVEN IF bot.tools.deny has not been synced yet!
    const tmpHome = await makeTempDir('item223-xs-guard-')
    const botsDir = path.join(tmpHome, '.dsh', 'cache', 'bots')
    await fs.mkdir(botsDir, { recursive: true })
    await fs.writeFile(
      path.join(botsDir, 'bots.json'),
      JSON.stringify({
        bots: [
          {
            id: 'bot-xs-1',
            handle: 'xs',
            name: '销售提成专员',
            sessionId: 'sess-xs-runtime',
            tools: { deny: [] } // Intentionally empty to prove runtime defense-in-depth!
          }
        ]
      }),
      'utf8'
    )

    const registeredTools = new Map<string, DshToolDefinition>()
    let registeredGuard: ((exec: DshToolExecution) => unknown) | null = null
    const disposers: Array<() => void> = []
    const ctx: DshCordisContext = {
      tools: {
        register: (tool) => {
          registeredTools.set(tool.name, tool)
          return () => registeredTools.delete(tool.name)
        },
        guard: (fn) => {
          registeredGuard = fn
          return () => {
            registeredGuard = null
          }
        }
      },
      on: () => () => undefined,
      effect: (fn) => {
        const d = fn()
        if (typeof d === 'function') disposers.push(d)
        return () => undefined
      },
      inject: (_deps, cb) => {
        cb(ctx)
        return () => undefined
      }
    }

    try {
      await apply(ctx, {
        hrWorkspace: path.join(tmpHome, 'hr-ws'),
        commissionOptions: { homeDir: tmpHome, dshHome: path.join(tmpHome, '.dsh') },
        skipStartupHydration: true,
        dshToolsModule: createFallbackDshToolsModule()
      })
      expect(registeredTools.size).toBe(59)
      expect(registeredGuard).not.toBeNull()

      const xsBlockedList = registeredGuard!({
        callId: 'c-xs-1',
        name: 'recruit_calibration_list',
        arguments: {},
        signal: new AbortController().signal,
        sessionId: 'sess-xs-runtime'
      } as DshToolExecution) as { info?: { code?: string } } | undefined
      expect(xsBlockedList?.info?.code).toBe('COMMISSION_RECRUITING_TOOL_FORBIDDEN')

      const xsBlockedGet = registeredGuard!({
        callId: 'c-xs-2',
        name: 'recruit_calibration_get',
        arguments: { uid: 'u1' },
        signal: new AbortController().signal,
        sessionId: 'sess-xs-runtime'
      } as DshToolExecution) as { info?: { code?: string } } | undefined
      expect(xsBlockedGet?.info?.code).toBe('COMMISSION_RECRUITING_TOOL_FORBIDDEN')
    } finally {
      for (const d of disposers) d()
    }

    // 4. North-Star prompt assertions
    const prompt = buildRecruitingSystemPrompt(true)
    expect(RECRUITING_SYSTEM_PROMPT).toContain('共 59 个工具')
    expect(prompt).toContain('合适即打招呼再入审阅台，不打招呼的不进')
    expect(prompt).toContain('5~10 个招呼')
    expect(prompt).toContain('recruit_calibration_list')
    expect(prompt).toContain('recruit_calibration_get')
    expect(prompt).toContain('纯只读分析无需等待方案 B 二次确认')
    expect(prompt).toContain('先列简洁确认清单等 HR 明确回复「确认」后')
  })

  it('T0 -> T1 Lifecycle: later attachment arrival re-surfaces greeted candidate at top of Calibration Workbench (preserving AI review & HR calibration) and distinguishes attachment vs online_only across HTTP, Mobile, Client & Bot tools', async () => {
    const dir = await makeTempDir('item223-t0-t1-')
    const pdfOldPath = path.join(dir, 'older-im.pdf')
    const pdfLatePath = path.join(dir, 'late-return.pdf')
    await fs.writeFile(pdfOldPath, Buffer.from('%PDF-1.7\nOlder IM Attachment\n%%EOF\n', 'latin1'))
    await fs.writeFile(pdfLatePath, Buffer.from('%PDF-1.7\nLate Returned Attachment\n%%EOF\n', 'latin1'))

    const mockSkills = path.join(dir, 'mock-skills')
    await fs.mkdir(path.join(mockSkills, 'packages', 'liepin', 'bin'), { recursive: true })
    await fs.writeFile(
      path.join(mockSkills, 'packages', 'liepin', 'bin', 'recruit-liepin.mjs'),
      '#!/usr/bin/env node\n',
      'utf8'
    )

    const plugin = createRecruitingHostPlugin({
      hrWorkspace: dir,
      recruitingSkillsPath: mockSkills,
      platformStateRoot: path.join(dir, 'state'),
      liepinSessionPath: path.join(dir, 'sessions', 'liepin.json'),
      secretStoreOptions: { mode: 'memory' },
      cliExecutor: async ({ args }) => {
        const sub = args[1]
        if (sub === 'recommend') {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              ok: true,
              data: {
                items: [
                  { candidateRef: 'lp_t0_late', name: '回流甲' },
                  { candidateRef: 'lp_t0_online', name: '仅在线乙' },
                  { candidateRef: 'lp_t0_skip', name: '未打招呼丙' }
                ]
              }
            }),
            stderr: ''
          }
        }
        if (sub === 'resume') {
          const idx = args.indexOf('--input')
          const raw = idx >= 0 ? JSON.parse(await fs.readFile(args[idx + 1]!, 'utf8')) : {}
          const ref = String(raw.candidateRef ?? '')
          const payload =
            ref === 'lp_t0_late'
              ? makeLiepinResumePayload('late01', '回流甲', '国仪合作实验室', '主导超快激光器整机研发与温控设计')
              : ref === 'lp_t0_online'
                ? makeLiepinResumePayload('online01', '仅在线乙', '光学器件厂', '负责光纤激光器光路装配与测试')
                : makeLiepinResumePayload('skip02', '未打招呼丙', '无关公司', '纯行政背景')
          return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: payload }), stderr: '' }
        }
        if (sub === 'greet') {
          return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: { greeted: true } }), stderr: '' }
        }
        if (sub === 'download') {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              ok: true,
              data: { savedPath: pdfLatePath, filename: '回流甲_激光器研发.pdf' }
            }),
            stderr: ''
          }
        }
        return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: {} }), stderr: '' }
      }
    })

    try {
      await plugin.coordinator.syncFromBrowserSnapshot('liepin', VALID_LIEPIN_SNAPSHOT)

      // Seed an earlier IM candidate with verified attachment (T = -1 day) so we can verify newest-arrival sort
      await plugin.talentPoolStore.archiveVerifiedOriginalAttachment({
        platform: 'liepin',
        uid: 'user:oldim01',
        localPath: pdfOldPath,
        name: '往期附件丁',
        jobKey: 'job-laser-01',
        jobTitle: '激光器研发工程师',
        filename: '往期附件丁.pdf',
        sourcingChannel: 'im',
        capturedAt: '2026-12-09T09:00:00.000Z'
      })
      await plugin.captureBatchStore.recordAttachmentCapture({
        platform: 'liepin',
        uid: 'user:oldim01',
        capturedAt: '2026-12-09T09:00:00.000Z',
        jobKey: 'job-laser-01',
        jobTitle: '激光器研发工程师',
        sourcingChannel: 'im',
        attachmentVerified: true
      })

      // T0 Turn: read 3 resumes -> skip 1 (stays hidden), greet 2 (enter Batch #2 as online_only)
      plugin.captureBatchStore.beginTurn('sess-t0', 'turn-t0')
      await plugin.toolRegistry.invokeTool('recruit_channel_recommend', {
        platform: 'liepin',
        jobId: 'job-laser-01'
      })
      await plugin.toolRegistry.invokeTool('recruit_channel_resume', {
        platform: 'liepin',
        candidateRef: 'lp_t0_skip',
        jobId: 'job-laser-01',
        execute: true
      })
      await plugin.toolRegistry.invokeTool('recruit_channel_resume', {
        platform: 'liepin',
        candidateRef: 'lp_t0_late',
        jobId: 'job-laser-01',
        execute: true
      })
      await plugin.toolRegistry.invokeTool('recruit_channel_greet', {
        platform: 'liepin',
        candidateRef: 'lp_t0_late',
        jobId: 'job-laser-01',
        greetingText: '您好，看到您的超快激光器经验很匹配，方便发一份附件简历吗？',
        execute: true
      })
      await plugin.toolRegistry.invokeTool('recruit_channel_resume', {
        platform: 'liepin',
        candidateRef: 'lp_t0_online',
        jobId: 'job-laser-01',
        execute: true
      })
      await plugin.toolRegistry.invokeTool('recruit_channel_greet', {
        platform: 'liepin',
        candidateRef: 'lp_t0_online',
        jobId: 'job-laser-01',
        greetingText: '您好，光纤激光器方向很契合，期待交流！',
        execute: true
      })

      // Save AI review & HR marks `回流甲` as `suitable` (aligned + calibrationNote) while still online_only
      const t0Round: ReviewRoundFile = {
        schemaVersion: 1,
        platform: 'liepin',
        roundId: 'round-t0-laser',
        jobContext: { key: 'job-laser-01', title: '激光器研发工程师' },
        updatedAt: '2026-12-10T10:00:00.000Z',
        candidates: [
          {
            uid: 'user:late01',
            name: '回流甲',
            decision: 'recommend',
            aiDecision: 'recommend',
            score: 91,
            summary: '超快激光器整机背景高度契合',
            evidence: [{ claim: '超快激光器', sourceQuote: '主导超快激光器整机研发与温控设计' }],
            gaps: [],
            draftReason: '优先推进',
            humanVerdict: 'aligned',
            calibrationNote: '非常合适，等候选人回传 PDF 原件后直接推知遇',
            sourcingChannel: 'recommend',
            attachment: { kind: 'none', verified: false, localPath: null, sha256: null, filename: null },
            pushState: { status: 'not_pushed', requestId: null, batchId: null }
          },
          {
            uid: 'user:online01',
            name: '仅在线乙',
            decision: 'review',
            aiDecision: 'review',
            score: 78,
            summary: '光路装配背景相关',
            evidence: [{ claim: '光路装配', sourceQuote: '负责光纤激光器光路装配与测试' }],
            gaps: [],
            draftReason: '待核实',
            humanVerdict: 'unreviewed',
            sourcingChannel: 'recommend',
            attachment: { kind: 'none', verified: false, localPath: null, sha256: null, filename: null },
            pushState: { status: 'not_pushed', requestId: null, batchId: null }
          }
        ]
      }
      await plugin.configStore.writeRound(t0Round)
      await plugin.talentPoolStore.recordRoundEvaluations(t0Round)
      await plugin.captureBatchStore.recordReviewBatch({
        platform: 'liepin',
        roundId: t0Round.roundId,
        jobKey: t0Round.jobContext.key,
        jobTitle: t0Round.jobContext.title,
        candidates: t0Round.candidates
      })
      plugin.captureBatchStore.endTurn('sess-t0')

      // Verify T0 state: `回流甲` is visible in Batch #2 as `online_only`, `未打招呼丙` is hidden
      const t0List = (await plugin.toolRegistry.invokeTool('recruit_calibration_list', {
        hasOriginalAttachment: false
      })) as { ok: boolean; items: Array<{ uid: string; resumeKind: string; hasVerifiedAttachment: boolean }> }
      expect(t0List.ok).toBe(true)
      expect(t0List.items.map((i) => i.uid)).toEqual(expect.arrayContaining(['user:late01', 'user:online01']))
      expect(t0List.items.map((i) => i.uid)).not.toContain('user:skip02')
      expect(t0List.items.every((i) => i.resumeKind === 'online_only' && !i.hasVerifiedAttachment)).toBe(true)

      // Ensure distinct timestamp for T1 attachment arrival (simulating hours/days later)
      await new Promise((r) => setTimeout(r, 20))

      // T1: Candidate replies in IM and sends PDF attachment -> Bot runs `recruit_channel_download` WITHOUT jobTitle!
      const sseEvents: Array<{ batchId: string; platform: string }> = []
      const unsub = plugin.captureBatchStore.subscribe((ev) => {
        sseEvents.push({ batchId: ev.batchId, platform: ev.platform })
      })
      await plugin.toolRegistry.invokeTool('recruit_channel_download', {
        platform: 'liepin',
        candidateRef: 'lp_t0_late',
        uid: 'user:late01',
        execute: true
      })
      unsub()

      // Verify SSE broadcast fired for the fresh top batch
      expect(sseEvents.length).toBeGreaterThanOrEqual(1)

      // Verify Calibration Workbench batches:
      // - Top batch (batches[0], newest!) is a fresh IM batch containing `回流甲` with verified attachment,
      //   inherited jobTitle, preserved AI score/evidence, humanVerdict, calibrationNote, and greetedAt!
      // - Older T0 batch ALSO reflects live `attachment.verified === true` (no stale online badge!).
      const httpAfter = await plugin.httpRouter.handleRequest({
        method: 'GET',
        path: '/api/recruiting/batches'
      })
      expect(httpAfter.status).toBe(200)
      const afterData = (httpAfter.body as { ok: true; data: CaptureBatchListResponse }).data
      expect(afterData.batches.length).toBe(3)
      const topBatch = afterData.batches[0]!
      expect(topBatch.isLatest).toBe(true)
      expect(topBatch.jobTitle).toBe('激光器研发工程师')
      expect(topBatch.candidates).toHaveLength(1)
      const topCand = topBatch.candidates[0]!
      expect(topCand.uid).toBe('user:late01')
      expect(topCand.sourcingChannel).toBe('im')
      expect(topCand.attachment.verified).toBe(true)
      expect(topCand.attachment.kind).toBe('original_attachment')
      expect(topCand.attachment.archivedAt).toBeTruthy()
      expect(topCand.score).toBe(91)
      expect(topCand.evidence).toHaveLength(1)
      expect(topCand.humanVerdict).toBe('aligned')
      expect(topCand.humanJudgment).toBe('suitable')
      expect(topCand.calibrationNote).toBe('非常合适，等候选人回传 PDF 原件后直接推知遇')
      expect(topCand.greeted).toBe(true)
      expect(topCand.greetedAt).toBeTruthy()

      // Item #253 Category A (`latest_wins`): `user:late01` is now shown ONLY ONCE in the newest batch
      // (zero duplicate row in `olderBatch`), while `all_occurrences` still preserves historical provenance.
      const olderBatch = afterData.batches[1]!
      expect(olderBatch.candidates.find((c) => c.uid === 'user:late01')).toBeUndefined()
      const allOccData = await plugin.captureBatchStore.listCaptureBatches({
        dedupeMode: 'all_occurrences'
      })
      const olderAllOccLate = allOccData.batches[1]!.candidates.find((c) => c.uid === 'user:late01')!
      expect(olderAllOccLate.attachment.verified).toBe(true)

      // Verify HTTP `hasOriginal=1` / `hasOriginal=0` filters
      const httpHasOrig = await plugin.httpRouter.handleRequest({
        method: 'GET',
        path: '/api/recruiting/batches',
        query: { hasOriginal: '1' }
      })
      const hasOrigUids = (httpHasOrig.body as { ok: true; data: CaptureBatchListResponse }).data.batches.flatMap(
        (b) => b.candidates.map((c) => c.uid)
      )
      expect(hasOrigUids[0]).toBe('user:late01')
      expect(hasOrigUids).toContain('user:oldim01')
      expect(hasOrigUids).not.toContain('user:online01')

      const httpOnlineOnly = await plugin.httpRouter.handleRequest({
        method: 'GET',
        path: '/api/recruiting/batches',
        query: { hasOriginal: '0' }
      })
      const onlineOnlyUids = (
        httpOnlineOnly.body as { ok: true; data: CaptureBatchListResponse }
      ).data.batches.flatMap((b) => b.candidates.map((c) => c.uid))
      expect(onlineOnlyUids).toEqual(['user:online01'])

      // Verify Desktop client `attachmentFilter: 'has_attachment' | 'online_only'`
      const clientAttOnly = filterCaptureBatches(afterData.batches, {
        platform: 'all',
        decision: 'all',
        attachmentFilter: 'has_attachment',
        onlyWithAttachment: true,
        searchQuery: ''
      })
      expect(clientAttOnly[0]!.candidates[0]!.uid).toBe('user:late01')
      expect(clientAttOnly.flatMap((b) => b.candidates.map((c) => c.uid))).not.toContain('user:online01')

      const clientOnlineOnly = filterCaptureBatches(afterData.batches, {
        platform: 'all',
        decision: 'all',
        attachmentFilter: 'online_only',
        onlyWithAttachment: false,
        searchQuery: ''
      })
      expect(clientOnlineOnly.flatMap((b) => b.candidates.map((c) => c.uid))).toEqual(['user:online01'])

      // Verify Mobile Bridge `hasOriginal=1` & `hasOriginal=0`
      const desc = await plugin.mobileBridge.start()
      const headers = {
        'x-recruiting-internal-token': desc.token,
        'x-recruiting-device-id': 'dev-t0-t1',
        'x-ciqtek-oneid-sub': 'oneid-t0-t1'
      }
      const mobOrig = (await (
        await fetch(`http://127.0.0.1:${desc.port}/recruiting-mobile/batches?hasOriginal=1`, { headers })
      ).json()) as { ok: boolean; data: CaptureBatchListResponse }
      expect(mobOrig.ok).toBe(true)
      expect(mobOrig.data.batches[0]!.candidates[0]!.uid).toBe('user:late01')

      const mobOnline = (await (
        await fetch(`http://127.0.0.1:${desc.port}/recruiting-mobile/batches?hasOriginal=0`, { headers })
      ).json()) as { ok: boolean; data: CaptureBatchListResponse }
      expect(mobOnline.ok).toBe(true)
      expect(mobOnline.data.batches.flatMap((b) => b.candidates.map((c) => c.uid))).toEqual(['user:online01'])

      // Verify `recruit_calibration_list`:
      // - `hasOriginalAttachment: true` sorts newest returned attachment FIRST (`user:late01` before `user:oldim01`!)
      // - Exposes `resumeKind: 'attachment' | 'online_only'` and `attachmentArchivedAt`
      const botHasAtt = (await plugin.toolRegistry.invokeTool('recruit_calibration_list', {
        hasOriginalAttachment: true
      })) as {
        ok: boolean
        items: Array<{
          uid: string
          resumeKind: string
          hasVerifiedAttachment: boolean
          attachmentArchivedAt: string | null
          humanJudgment: string
          calibrationNote: string | null
        }>
      }
      expect(botHasAtt.ok).toBe(true)
      expect(botHasAtt.items.map((i) => i.uid)).toEqual(['user:late01', 'user:oldim01'])
      expect(botHasAtt.items[0]!.resumeKind).toBe('attachment')
      expect(botHasAtt.items[0]!.hasVerifiedAttachment).toBe(true)
      expect(botHasAtt.items[0]!.attachmentArchivedAt).toBeTruthy()
      expect(botHasAtt.items[0]!.humanJudgment).toBe('suitable')
      expect(botHasAtt.items[0]!.calibrationNote).toBe('非常合适，等候选人回传 PDF 原件后直接推知遇')

      const botOnlineOnly = (await plugin.toolRegistry.invokeTool('recruit_calibration_list', {
        hasOriginalAttachment: false
      })) as {
        ok: boolean
        items: Array<{ uid: string; resumeKind: string; hasVerifiedAttachment: boolean }>
      }
      expect(botOnlineOnly.ok).toBe(true)
      expect(botOnlineOnly.items.map((i) => i.uid)).toEqual(['user:online01'])
      expect(botOnlineOnly.items[0]!.resumeKind).toBe('online_only')
    } finally {
      await plugin.mobileBridge.close().catch(() => undefined)
      plugin.dispose()
    }
  })
})

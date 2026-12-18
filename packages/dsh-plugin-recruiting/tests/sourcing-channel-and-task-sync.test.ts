import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it } from 'vitest'
import { ReviewWorkbench } from '../src/client/components/ReviewWorkbench.js'
import { filterReviewCandidates, sourcingChannelLabel } from '../src/client/lib/review-utils.js'
import {
  extractSessionEventPayload,
  extractSessionIdFromExec
} from '../src/host/dsh-plugin.js'
import { createRecruitingHttpRouter } from '../src/host/http-api.js'
import { CaptureBatchStore } from '../src/host/services/capture-batch-store.js'
import { ChannelSessionCoordinator } from '../src/host/services/channel-coordinator.js'
import { ConfigStore } from '../src/host/services/config-store.js'
import { NodeCliRunner } from '../src/host/services/node-cli-runner.js'
import { SecretStore } from '../src/host/services/secret-store.js'
import { TalentPoolStore } from '../src/host/services/talent-pool-store.js'
import { ZhiyuClient } from '../src/host/services/zhiyu-client.js'
import { createRecruitingToolRegistry } from '../src/host/tools.js'
import type {
  BrowserSessionSnapshot,
  CaptureBatchListResponse,
  ReviewCandidate,
  TalentPoolIndexEntry
} from '../src/shared/types.js'

const tempDirs: string[] = []

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-sync-source-'))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (tempDirs.length) {
    const dir = tempDirs.pop()!
    await fs.rm(dir, { recursive: true, force: true })
  }
})

const VALID_LIEPIN_SNAPSHOT: BrowserSessionSnapshot = {
  url: 'https://lpt.liepin.com/recommend',
  userAgent: 'Mozilla/5.0 Chrome/134.0.0.0 Safari/537.36',
  cookies: [
    { name: 'UniqueKey', value: 'uk-sync-1', domain: '.liepin.com', httpOnly: true, secure: true },
    { name: 'XSRF-TOKEN', value: 'xsrf-sync-1', domain: 'lpt.liepin.com', httpOnly: false, secure: true }
  ]
}

const VALID_ZHILIAN_SNAPSHOT: BrowserSessionSnapshot = {
  url: 'https://rd6.zhaopin.com/app/recommend',
  userAgent: 'Mozilla/5.0 Chrome/134.0.0.0 Safari/537.36',
  cookies: [
    { name: 'at', value: 'zl-at-1', domain: '.zhaopin.com', httpOnly: true, secure: true },
    { name: 'rt', value: 'zl-rt-1', domain: '.zhaopin.com', httpOnly: true, secure: true },
    { name: 'zp_passport_bcookie', value: 'zl-b-1', domain: '.zhaopin.com', httpOnly: false, secure: true }
  ]
}

function makeLiepinResumePayload(
  encId: string,
  name: string,
  company: string,
  quoteLine: string
): Record<string, unknown> {
  return {
    candidateId: `cid-${encId}`,
    resumeId: `rid-${encId}`,
    source: 'liepin-online-resume',
    detail: {
      resumeDetailVo: {
        encodeUsercId: encId,
        resId: `rid-${encId}`,
        resName: name,
        resCity: '合肥',
        workYears: '6年',
        curCompany: company,
        curTitle: '高级硬件工程师'
      }
    },
    completeness: {
      text: `${name}｜${company}｜${quoteLine}`,
      responseSha256: `sha_${encId}`
    }
  }
}

function makeReviewCand(
  uid: string,
  name: string,
  score: number,
  decision: 'recommend' | 'review' | 'reject',
  quote: string
): ReviewCandidate {
  return {
    uid,
    name,
    decision,
    score,
    summary: `${name} 摘要`,
    evidence: [{ claim: '经验匹配', sourceQuote: quote }],
    gaps: [],
    draftReason: `${name} 初筛 ${score}`,
    attachment: {
      kind: 'none',
      verified: false,
      localPath: null,
      sha256: null,
      filename: null
    },
    pushState: { status: 'not_pushed', requestId: null, batchId: null },
    rawResumeText: `${name} ${quote}`
  }
}

describe('Sourcing Channel Tagging, Unassigned Calibration & Task-Scoped Batch Sync', () => {
  it('auto-captures recommend/search/im sourcing channels and preserves recommend when attachment downloaded later', async () => {
    const dir = await makeTempDir()
    const configStore = new ConfigStore({ hrWorkspace: dir })
    const talentPoolStore = new TalentPoolStore({ configStore })
    const captureBatchStore = new CaptureBatchStore({ configStore, talentPoolStore })

    const pdfPath = path.join(dir, 'cand-rec.pdf')
    await fs.writeFile(pdfPath, Buffer.from('%PDF-1.4\n%mock-pdf-content\n', 'utf8'))

    const cliRunner = new NodeCliRunner({
      recruitingSkillsPath: '/tmp/mock-skills',
      hrWorkspace: dir,
      executor: async ({ args }) => {
        const sub = args[1]
        if (sub === 'whoami') {
          return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: { accountName: 'HR', accountId: 'a1' } }), stderr: '' }
        }
        if (sub === 'recommend') {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              ok: true,
              data: {
                jobTitle: '高级硬件工程师',
                items: [{ candidateRef: 'lp_rec_01', uid: 'user:rec01', name: '推荐甲' }]
              }
            }),
            stderr: ''
          }
        }
        if (sub === 'search') {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              ok: true,
              data: {
                jobTitle: '高级硬件工程师',
                items: [{ candidateRef: 'lp_sea_01', uid: 'user:sea01', name: '搜索乙' }]
              }
            }),
            stderr: ''
          }
        }
        if (sub === 'inbox' || sub === 'conversations') {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              ok: true,
              data: {
                items: [{ candidateRef: 'lp_im_01', uid: 'user:im01', name: '沟通丙' }]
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
            ref === 'lp_rec_01'
              ? makeLiepinResumePayload('rec01', '推荐甲', '星河仪器', '负责高速电源设计')
              : ref === 'lp_sea_01'
                ? makeLiepinResumePayload('sea01', '搜索乙', '晨光测控', '负责EMC整改与量产')
                : makeLiepinResumePayload('im01', '沟通丙', '量子精密', '主动投递硬件岗位')
          return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: payload }), stderr: '' }
        }
        if (sub === 'download') {
          return {
            exitCode: 0,
            stdout: JSON.stringify({ ok: true, data: { savedPath: pdfPath, filename: 'cand-rec.pdf' } }),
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

    captureBatchStore.beginTurn('ticket-src-01', 'turn_1')
    await captureBatchStore.runWithExecutionContext({ sessionId: 'ticket-src-01', platform: 'liepin' }, async () => {
      await registry.invokeTool('recruit_channel_recommend', { platform: 'liepin', jobId: 'job-hw' })
      await registry.invokeTool('recruit_channel_search', { platform: 'liepin', jobId: 'job-hw', keyword: '硬件' })
      await registry.invokeTool('recruit_channel_inbox', { platform: 'liepin' })

      await registry.invokeTool('recruit_channel_resume', {
        platform: 'liepin',
        input: { candidateRef: 'lp_rec_01' },
        execute: true
      })
      await registry.invokeTool('recruit_channel_resume', {
        platform: 'liepin',
        input: { candidateRef: 'lp_sea_01' },
        execute: true
      })
      // Pillar 1: search online resume stays silently archived until greeted -> greeting promotes & preserves `search`
      await registry.invokeTool('recruit_channel_greet', {
        platform: 'liepin',
        candidateRef: 'lp_sea_01',
        jobId: 'job-hw',
        greetingText: '您好，看到您的硬件 EMC 经验很契合，方便聊聊吗？',
        execute: true
      })
      await registry.invokeTool('recruit_channel_resume', {
        platform: 'liepin',
        input: { candidateRef: 'lp_im_01' },
        execute: true
      })
      // Downloading an attachment via IM for `user:rec01` MUST preserve original `recommend` channel!
      await registry.invokeTool('recruit_channel_download', {
        platform: 'liepin',
        uid: 'user:rec01',
        candidateRef: 'lp_rec_01',
        name: '推荐甲',
        execute: true
      })
    })
    captureBatchStore.endTurn('ticket-src-01')

    const res = await captureBatchStore.listCaptureBatches()
    expect(res.batches).toHaveLength(1)
    const batch = res.batches[0]!
    expect(batch.jobTitle).toBe('高级硬件工程师')
    expect(batch.candidates.find((c) => c.uid === 'user:rec01')?.sourcingChannel).toBe('recommend')
    expect(batch.candidates.find((c) => c.uid === 'user:sea01')?.sourcingChannel).toBe('search')
    expect(batch.candidates.find((c) => c.uid === 'user:im01')?.sourcingChannel).toBe('im')

    // Verify client label & filtering helpers
    expect(sourcingChannelLabel('recommend')).toBe('推荐池')
    expect(sourcingChannelLabel('search')).toBe('搜索')
    expect(sourcingChannelLabel('im')).toBe('主动沟通')
    const onlyIm = filterReviewCandidates(batch.candidates, 'liepin', {
      platform: 'all',
      sourcingChannel: 'im',
      decision: 'all',
      onlyWithAttachment: false,
      searchQuery: ''
    })
    expect(onlyIm.map((c) => c.uid)).toEqual(['user:im01'])
  })

  it('unlocks HR calibration on roundId === null candidates via PATCH /api/recruiting/talent-pool/:uid/calibration', async () => {
    const dir = await makeTempDir()
    const configStore = new ConfigStore({ hrWorkspace: dir })
    const talentPoolStore = new TalentPoolStore({ configStore })
    const captureBatchStore = new CaptureBatchStore({ configStore, talentPoolStore })
    const coordinator = new ChannelSessionCoordinator({
      sleep: async () => undefined,
      liepinSessionPath: path.join(dir, 'sessions', 'liepin.json'),
      hrWorkspace: dir
    })
    const secretStore = new SecretStore({ mode: 'file0600', filePath: path.join(dir, 'secrets.json') })
    const zhiyuClient = new ZhiyuClient({ origin: 'https://zhiyu.example.test', secretStore, configStore })
    const router = createRecruitingHttpRouter({
      configStore,
      talentPoolStore,
      captureBatchStore,
      coordinator,
      zhiyuClient
    })

    const archived = await talentPoolStore.archiveOriginalResumeFromPayload(
      makeLiepinResumePayload('unassigned1', '未归轮次甲', '测试机电', '做过电机驱动'),
      { platform: 'liepin', sourcingChannel: 'search' }
    )
    expect(archived).not.toBeNull()
    const batch = await captureBatchStore.recordResumeCapture({
      platform: 'liepin',
      uid: archived!.uid,
      jobTitle: '高级硬件工程师',
      sourcingChannel: 'search'
    })

    const patchRes = await router.handleRequest({
      method: 'PATCH',
      path: `/api/recruiting/talent-pool/${encodeURIComponent(archived!.uid)}/calibration`,
      body: {
        platform: 'liepin',
        batchId: batch.batchId,
        aiDecision: 'review',
        decision: 'reject',
        humanVerdict: 'false_positive',
        calibrationNote: '缺精密仪器硬件经历'
      }
    })
    expect(patchRes.status).toBe(200)
    const entry = (patchRes.body as { ok: true; data: TalentPoolIndexEntry }).data
    expect(entry.latestHumanVerdict).toBe('false_positive')
    expect(entry.latestCalibrationNote).toBe('缺精密仪器硬件经历')
    expect(entry.latestDecision).toBe('reject')

    const batchesRes = await router.handleRequest({ method: 'GET', path: '/api/recruiting/batches' })
    const list = (batchesRes.body as { ok: true; data: CaptureBatchListResponse }).data
    expect(list.batches[0]!.candidates[0]!.roundId).toBeNull()
    expect(list.batches[0]!.candidates[0]!.humanVerdict).toBe('false_positive')
    expect(list.batches[0]!.candidates[0]!.calibrationNote).toBe('缺精密仪器硬件经历')
    expect(list.batches[0]!.candidates[0]!.sourcingChannel).toBe('search')
  })

  it('extracts real DSH Cordis session.header.id, exec.agent.id, and numeric event.data.turn accurately', () => {
    expect(
      extractSessionIdFromExec({
        agent: { id: 'ticket-t6m1p1k63', session: { header: { id: 'ticket-t6m1p1k63' } } }
      })
    ).toBe('ticket-t6m1p1k63')
    expect(
      extractSessionIdFromExec({
        agent: { session: { header: { id: 'session-nested-header' } } }
      })
    ).toBe('session-nested-header')

    const parsed = extractSessionEventPayload([
      { header: { id: 'ticket-ti0k3ndvu' } },
      { type: 'turn/start', data: { turn: 3 } }
    ])
    expect(parsed).toEqual({
      eventType: 'turn/start',
      sessionId: 'ticket-ti0k3ndvu',
      turnId: 'turn_3'
    })
  })

  it('isolates concurrent bots + @zp interjection, canonicalizes Liepin lp_* alias to user:*, and keeps ONE task batch across chunked save_review', async () => {
    const dir = await makeTempDir()
    const configStore = new ConfigStore({ hrWorkspace: dir })
    const talentPoolStore = new TalentPoolStore({ configStore })
    const captureBatchStore = new CaptureBatchStore({
      configStore,
      talentPoolStore,
      liveBatchIdleTtlMs: 5000
    })

    const cliRunner = new NodeCliRunner({
      recruitingSkillsPath: '/tmp/mock-skills',
      hrWorkspace: dir,
      executor: async ({ args }) => {
        const sub = args[1]
        if (sub === 'whoami') {
          return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: { accountName: 'HR', accountId: 'a1' } }), stderr: '' }
        }
        if (sub === 'resume') {
          const idx = args.indexOf('--input')
          const raw = idx >= 0 ? JSON.parse(await fs.readFile(args[idx + 1]!, 'utf8')) : {}
          const ref = String(raw.candidateRef ?? '')
          const map: Record<string, Record<string, unknown>> = {
            lp_ma: makeLiepinResumePayload('enc_ma', '马**', '矽视科技', '电子光学硬件设计'),
            lp_qian: makeLiepinResumePayload('enc_qian', '钱**', '四创电子', '电磁场与微波硬件'),
            lp_zhang: makeLiepinResumePayload('enc_zhang', '张**', '合肥仪器', '精密电源电路研发'),
            lp_sun: makeLiepinResumePayload('enc_sun', '孙泽月', '国擎科技', '通信与信息系统硬件')
          }
          return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: map[ref] ?? map.lp_ma }), stderr: '' }
        }
        return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: { items: [] } }), stderr: '' }
      }
    })

    const coordinator = new ChannelSessionCoordinator({
      sleep: async () => undefined,
      liepinSessionPath: path.join(dir, 'sessions', 'liepin.json'),
      platformSessionPaths: {
        zhilian: path.join(dir, 'sessions', 'zhilian.json')
      },
      platformStateRoot: path.join(dir, 'state'),
      hrWorkspace: dir,
      protocolClients: { liepin: cliRunner, zhilian: cliRunner }
    })
    await coordinator.syncFromBrowserSnapshot('liepin', VALID_LIEPIN_SNAPSHOT)
    await coordinator.syncFromBrowserSnapshot('zhilian', VALID_ZHILIAN_SNAPSHOT)

    const registry = createRecruitingToolRegistry({
      cliRunner,
      coordinator,
      configStore,
      talentPoolStore,
      captureBatchStore
    })

    // 1. Both @liepin (`ticket-liepin-1`) and @zhilian (`ticket-zhilian-1`) start concurrently
    captureBatchStore.beginTurn('ticket-liepin-1', 'turn_1')
    captureBatchStore.beginTurn('ticket-zhilian-1', 'turn_1')

    await captureBatchStore.runWithExecutionContext(
      { sessionId: 'ticket-liepin-1', platform: 'liepin' },
      async () => {
        for (const ref of ['lp_ma', 'lp_qian', 'lp_zhang', 'lp_sun']) {
          await registry.invokeTool('recruit_channel_resume', {
            platform: 'liepin',
            input: { candidateRef: ref, jobId: 'job-hw', jobTitle: '高级硬件工程师' },
            execute: true
          })
        }
      }
    )

    // 2. Mid-task interruption! User talks in @zp chat (`session-zp-main`), which starts & ends a turn!
    captureBatchStore.beginTurn('session-zp-main', 'turn_9')

    // 3. While @zp is active, @liepin submits chunk 1 of save_review using `lp_*` aliases (NOT `user:enc_*`!)
    await captureBatchStore.runWithExecutionContext(
      { sessionId: 'ticket-liepin-1', platform: 'liepin' },
      async () => {
        await registry.invokeTool('recruit_round_save_review', {
          roundId: 'liepin-hw-20261209',
          platform: 'liepin',
          jobContext: { key: 'job-hw', title: '高级硬件工程师' },
          candidates: [
            makeReviewCand('lp_ma', '马**', 77, 'recommend', '电子光学硬件设计'),
            makeReviewCand('lp_qian', '钱**', 73, 'recommend', '电磁场与微波硬件')
          ]
        })
      }
    )

    // @zp finishes its interruption turn; @liepin resumes in turn 2 inside the same ticket!
    captureBatchStore.endTurn('session-zp-main')
    captureBatchStore.endTurn('ticket-liepin-1')
    captureBatchStore.beginTurn('ticket-liepin-1', 'turn_2')

    // 4. @liepin submits chunk 2 of save_review (Zhang + Sun) using `lp_*` aliases
    await captureBatchStore.runWithExecutionContext(
      { sessionId: 'ticket-liepin-1', platform: 'liepin' },
      async () => {
        await registry.invokeTool('recruit_round_save_review', {
          roundId: 'liepin-hw-20261209',
          platform: 'liepin',
          jobContext: { key: 'job-hw', title: '高级硬件工程师' },
          candidates: [
            makeReviewCand('lp_zhang', '张**', 74, 'recommend', '精密电源电路研发'),
            makeReviewCand('lp_sun', '孙泽月', 66, 'review', '通信与信息系统硬件')
          ]
        })
      }
    )

    captureBatchStore.endTurn('ticket-liepin-1')
    captureBatchStore.endTurn('ticket-zhilian-1')

    const res = await captureBatchStore.listCaptureBatches()
    // MUST be ONE SINGLE Liepin batch with ALL 4 candidates upgraded in-place & full original resume attached!
    expect(res.batches).toHaveLength(1)
    expect(res.batches[0]!.status).toBe('completed')
    expect(res.batches[0]!.candidateCount).toBe(4)
    expect(res.totalUniqueCandidates).toBe(4)
    expect(res.batches[0]!.candidates.every((c) => c.hasArchivedOriginalResume)).toBe(true)
    expect(res.batches[0]!.candidates.every((c) => c.score > 0)).toBe(true)
    expect(res.batches[0]!.candidates.map((c) => c.uid).sort()).toEqual([
      'user:enc_ma',
      'user:enc_qian',
      'user:enc_sun',
      'user:enc_zhang'
    ])
  })

  it('prunes stale live batches automatically past idle TTL so Calibration Studio never stays stuck running', async () => {
    const dir = await makeTempDir()
    const configStore = new ConfigStore({ hrWorkspace: dir })
    const talentPoolStore = new TalentPoolStore({ configStore })
    const captureBatchStore = new CaptureBatchStore({
      configStore,
      talentPoolStore,
      liveBatchIdleTtlMs: 1000
    })

    captureBatchStore.beginTurn('ticket-stale', 'turn_1')
    captureBatchStore.beginSourcingActivity({
      platform: 'liepin',
      stage: 'capturing_resumes',
      label: '正在抓取简历',
      sessionId: 'ticket-stale'
    })
    expect(captureBatchStore.getRunningBatchCount()).toBe(1)

    // Simulate clock moving beyond liveBatchIdleTtlMs without a turn/end arriving
    const pruned = captureBatchStore.pruneStaleLiveBatches(Date.now() + 5000)
    expect(pruned).toBe(1)
    expect(captureBatchStore.getRunningBatchCount()).toBe(0)
  })

  it('renders sourcing pills, source filter row, quick 认同/不合适 controls, and unlocked calibration bar on roundId === null candidate', () => {
    const unassignedCandidate: ReviewCandidate = {
      uid: 'u-live-1',
      name: '关**',
      decision: 'recommend',
      score: 78,
      summary: '5年扫描电镜镜筒装配调试经验',
      evidence: [{ claim: '电子光学匹配', sourceQuote: '5年扫描电镜镜筒' }],
      gaps: [],
      draftReason: '',
      roundId: null,
      jobTitle: '高级硬件工程师',
      platform: 'liepin',
      sourcingChannel: 'recommend',
      attachment: { kind: 'none', verified: false, localPath: null, sha256: null, filename: null },
      pushState: { status: 'not_pushed', requestId: null, batchId: null }
    }

    const html = renderToStaticMarkup(
      createElement(ReviewWorkbench, {
        candidates: [unassignedCandidate],
        selectedUids: new Set(),
        onToggleSelect: () => undefined,
        onToggleSelectAllVisible: () => undefined,
        onClearSelection: () => undefined,
        inspectorOpen: true,
        activeCandidateUid: 'u-live-1',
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
        onOpenCalibrationDiff: () => undefined
      })
    )

    expect(html).toContain('推荐池')
    expect(html).toContain('搜索')
    expect(html).toContain('主动沟通')
    expect(html).toContain('data-testid="source-channel-filter"')
    expect(html).toContain('data-testid="stage-source-pill"')
    expect(html).toContain('data-testid="quick-cal-aligned-btn"')
    expect(html).toContain('data-testid="quick-cal-mismatch-btn"')
    expect(html).toContain('不合适')
    expect(html).toContain('data-testid="candidate-calibration-bar"')
    expect(html).toContain('er-cal-footer')
    expect(createHash('sha256').update(html).digest('hex')).toHaveLength(64)
  })

  it('backfills historical sourcingChannel from Zhilian enterScene and liepin-ledger.sqlite candidate_sources', async () => {
    const dir = await makeTempDir()
    const configStore = new ConfigStore({ hrWorkspace: dir })
    const talentPoolStore = new TalentPoolStore({ configStore })

    // 1. Archive 3 Zhilian resumes carrying protocol enterScene without explicit sourcingChannel
    const makeZhilianPayload = (resumeNo: string, name: string, enterScene: string) => ({
      api: 'resume',
      request: { body: { resumeNumber: resumeNo, enterScene } },
      response: {
        data: {
          user: { id: `u_${resumeNo}`, name, livingCityName: '合肥' },
          resume: { resumeNumber: resumeNo, workExperiences: [{ orgName: '测试科技', jobTitle: '结构工程师', description: '负责结构设计' }] }
        }
      },
      completeness: { text: `${name} 结构工程师 负责结构设计` }
    })

    await talentPoolStore.archiveOriginalResumeFromPayload(
      makeZhilianPayload('zl_rec', '智联推荐甲', 'RECOMMEND_TAB'),
      { platform: 'zhilian', uid: 'zl_rec' }
    )
    await talentPoolStore.archiveOriginalResumeFromPayload(
      makeZhilianPayload('zl_sea', '智联搜索乙', 'SEARCH'),
      { platform: 'zhilian', uid: 'zl_sea' }
    )
    await talentPoolStore.archiveOriginalResumeFromPayload(
      makeZhilianPayload('zl_im', '智联沟通丙', 'IM_SESSION_DETAIL'),
      { platform: 'zhilian', uid: 'zl_im' }
    )

    // 2. Seed a liepin-ledger.sqlite with candidate_sources (search + follow-up conversations -> must stay search; pure conversations -> im)
    const ledgerPath = talentPoolStore.getLedgerFilePath('liepin')
    await fs.mkdir(path.dirname(ledgerPath), { recursive: true })
    const db = new DatabaseSync(ledgerPath)
    db.exec(`
      CREATE TABLE people (uid TEXT, name TEXT, record TEXT);
      CREATE TABLE candidate_sources (ref TEXT, uid TEXT, source TEXT, record TEXT);
      CREATE TABLE actions (request_id TEXT, input TEXT, budget TEXT, status TEXT, result TEXT, created_at TEXT, updated_at TEXT);
    `)
    db.prepare('INSERT INTO candidate_sources VALUES (?, ?, ?, ?)').run(
      'lp_search_then_im',
      'user:lp1',
      'search',
      JSON.stringify({ candidateId: 'cid-lp1', source: 'search' })
    )
    db.prepare('INSERT INTO candidate_sources VALUES (?, ?, ?, ?)').run(
      'lp_search_then_im_chat',
      'user:lp1',
      'conversations',
      JSON.stringify({ candidateId: 'cid-lp1', source: 'conversations' })
    )
    db.prepare('INSERT INTO candidate_sources VALUES (?, ?, ?, ?)').run(
      'lp_pure_im',
      'user:lp2',
      'conversations',
      JSON.stringify({ candidateId: 'cid-lp2', source: 'conversations' })
    )
    db.close()

    await talentPoolStore.archiveOriginalResumeFromPayload(
      makeLiepinResumePayload('lp1', '猎聘搜索甲', '星河', '光学设计'),
      { platform: 'liepin' }
    )
    await talentPoolStore.archiveOriginalResumeFromPayload(
      makeLiepinResumePayload('lp2', '猎聘沟通乙', '量子', '硬件研发'),
      { platform: 'liepin' }
    )

    // Simulate legacy index entries missing sourcingChannel, then run hydrateFromLiepinLedgerAndRounds
    await talentPoolStore.hydrateFromLiepinLedgerAndRounds()
    const pool = await talentPoolStore.listTalentPool({})
    const byUid = new Map(pool.items.map((item) => [item.uid, item.sourcingChannel]))

    expect(byUid.get('zl_rec')).toBe('recommend')
    expect(byUid.get('zl_sea')).toBe('search')
    expect(byUid.get('zl_im')).toBe('im')
    expect(byUid.get('user:lp1')).toBe('search')
    expect(byUid.get('user:lp2')).toBe('im')
  })

  it('activates live running batch indicator during recruit_channel_greet(execute: true) and cleans up ephemeral state afterward', async () => {
    const dir = await makeTempDir()
    const configStore = new ConfigStore({ hrWorkspace: dir })
    const talentPoolStore = new TalentPoolStore({ configStore })
    const captureBatchStore = new CaptureBatchStore({ configStore, talentPoolStore })

    let runningCountDuringExecute = 0
    let runningLabelDuringExecute: string | null = null
    let runningStageDuringExecute: string | null = null
    let runningCountDuringPreview = -1

    const cliRunner = new NodeCliRunner({
      recruitingSkillsPath: '/tmp/mock-skills',
      hrWorkspace: dir,
      executor: async ({ args }) => {
        const sub = args[1]
        if (sub === 'whoami') {
          return {
            exitCode: 0,
            stdout: JSON.stringify({ ok: true, data: { accountName: 'HR', accountId: 'a1' } }),
            stderr: ''
          }
        }
        if (sub === 'greet') {
          const isExec = args.includes('--execute')
          const snapshot = await captureBatchStore.listCaptureBatches()
          const running = snapshot.batches.filter((b) => b.status === 'running')
          if (isExec) {
            runningCountDuringExecute = captureBatchStore.getRunningBatchCount()
            runningLabelDuringExecute = running[0]?.activityLabel ?? null
            runningStageDuringExecute = running[0]?.activityStage ?? null
          } else {
            runningCountDuringPreview = captureBatchStore.getRunningBatchCount()
          }
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              ok: true,
              data: {
                greeted: isExec,
                candidate: { uid: 'user:greet_live_1', name: '打招呼测试人选' }
              }
            }),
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

    // Pre-archive full online resume so Guardrail C allows greet(execute: true)
    await talentPoolStore.archiveOriginalResumeFromPayload(
      makeLiepinResumePayload('greet_live_1', '打招呼测试人选', '量子仪器', '光学系统研发'),
      { platform: 'liepin', sourcingChannel: 'recommend', jobTitle: '光学工程师' }
    )

    const registry = createRecruitingToolRegistry({
      configStore,
      talentPoolStore,
      captureBatchStore,
      coordinator,
      cliRunner
    })

    // Preview (`execute: false`) must NOT trigger a live running sourcing batch
    await registry.invokeTool('recruit_channel_greet', {
      platform: 'liepin',
      candidateRef: 'user:greet_live_1',
      jobId: 'job-opt-1',
      greetingText: '您好，方便沟通光学工程师岗位吗？',
      execute: false
    })
    expect(runningCountDuringPreview).toBe(0)
    expect(captureBatchStore.getRunningBatchCount()).toBe(0)

    // Real greet (`execute: true`) MUST start live running activity while CLI runs and clean up ephemeral state in finally
    await registry.invokeTool('recruit_channel_greet', {
      platform: 'liepin',
      candidateRef: 'user:greet_live_1',
      jobId: 'job-opt-1',
      greetingText: '您好，方便沟通光学工程师岗位吗？',
      execute: true
    })
    expect(runningCountDuringExecute).toBe(1)
    expect(runningStageDuringExecute).toBe('capturing_resumes')
    expect(runningLabelDuringExecute).toBe('正在打招呼并入审阅台')
    expect(captureBatchStore.getRunningBatchCount()).toBe(0)
  })
})

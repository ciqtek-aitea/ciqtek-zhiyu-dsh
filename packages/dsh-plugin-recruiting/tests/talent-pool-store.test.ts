import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import fs from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  apply as applyHostPlugin,
  createFallbackDshToolsModule,
  createRecruitingHostPlugin,
  type DshCordisContext
} from '../src/index.js'
import { ConfigStore } from '../src/host/services/config-store.js'
import { TalentPoolStore } from '../src/host/services/talent-pool-store.js'
import type { ReviewRoundFile } from '../src/shared/types.js'

const tempDirs: string[] = []

async function makeTempDir(prefix = 'dsh-talent-pool-'): Promise<string> {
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

function buildLargeLiepinResumePayload(options: {
  encodeUsercId: string
  candidateId: string
  resumeId: string
  name: string
  extraUniqueKeyword?: string
}) {
  const longDuty =
    `负责高精度量子测量仪器硬件系统架构设计，包含 FPGA + ADC 高速采集链路、低噪声模拟前端与 EMC 整改。${options.extraUniqueKeyword ?? '独有关键词-SERDES-25G'}。` +
    '详细职责说明：'.repeat(350) +
    '【尾段完整保留标记-END-DUTY】'
  const longProjectDescr =
    '主导 16 通道微弱信号锁相放大板卡开发，完成原理图、12 层 PCB 叠层与量产测试治具。' +
    '项目过程细节：'.repeat(280) +
    '【项目尾段完整保留标记-END-PROJ】'
  const fullCompletenessText =
    `【基本信息】${options.name} | 10年经验 | 合肥\n` +
    `【工作经历】\n${longDuty}\n` +
    `【项目经历】\n${longProjectDescr}\n` +
    '【全文完整末尾标记-VERBATIM-100%】'
  const responseSha256 = createHash('sha256').update(fullCompletenessText).digest('hex')

  return {
    data: {
      candidateId: options.candidateId,
      resumeId: options.resumeId,
      jobId: '87201815',
      source: 'liepin-online-resume',
      consumesViewQuota: true,
      detail: {
        resumeDetailVo: {
          encodeUsercId: options.encodeUsercId,
          resId: options.resumeId,
          refreshDate: '2026-12-06',
          isCardResume: false,
          baseInfo: {
            name: options.name,
            sexName: '男',
            age: 33,
            company: '中科精密仪器有限公司',
            title: '高级硬件架构师',
            dqName: '合肥',
            industryName: '电子/半导体',
            salaryShow: '45万/年',
            workYearsDescr: '10年工作经验',
            workStatusName: '在职-考虑机会'
          },
          jobWant: {
            jobTitleNames: ['高级硬件工程师', '硬件架构师'],
            dqNames: ['合肥', '南京'],
            industryNames: ['电子技术/半导体', '仪器仪表'],
            salaryShow: '45-55万',
            labels: ['硬件系统', '高速PCB']
          },
          eduExperiences: [
            {
              school: '中国科学技术大学',
              special: '电子科学与技术',
              degreeName: '硕士',
              startShow: '2013.09',
              endShow: '2016.06',
              tz: 1,
              tags: ['985', '211', '双一流']
            },
            {
              school: '合肥工业大学',
              special: '电子信息工程',
              degreeName: '本科',
              startShow: '2009.09',
              endShow: '2013.06',
              tz: 1,
              tags: ['211']
            }
          ],
          workExperiences: [
            {
              compName: '中科精密仪器有限公司',
              title: '高级硬件架构师',
              startShow: '2020.03',
              endShow: '至今',
              timespan: '6年9个月',
              industryName: '仪器仪表',
              compScaleName: '500-999人',
              subordinate: '8人',
              duty: longDuty
            }
          ],
          projectExperiences: [
            {
              projectName: '新一代量子精密测量采集主机',
              title: '硬件总负责人',
              compName: '中科精密仪器有限公司',
              startShow: '2022.01',
              endShow: '2026.06',
              timespan: '4年5个月',
              descr: longProjectDescr,
              duty: '架构选型、高速阻抗仿真与可靠性验证',
              achievement: '量产良率提升至 99.4%，整机噪声底下降 6dB'
            }
          ],
          languages: [{ nameShow: '英语（CET-6）' }],
          usercTags: ['FPGA', '高速PCB', 'EMC', '低噪声模拟前端'],
          selfDescr: '十年精密仪器硬件全链路研发与带队经验。',
          attachmentVo: { attachmentResume: null, ask4AttachmentStatus: 0 }
        },
        intentionVo: {
          showIntentionButton: true,
          intentionGuideVo: { guideText: '近期活跃，偏好合肥硬科技企业' }
        },
        resumeBrightRiskVo: {
          brights: [{ title: '名校背景', desc: '985/211 硕博背景' }],
          risks: [{ title: '薪资预期较高', desc: '期望 45-55 万' }]
        }
      },
      completeness: {
        source: 'liepin-detail-api',
        responseSha256,
        responseShapeRecognized: true,
        sections: [
          { id: 'base', title: '基本信息', text: `${options.name} 合肥 10年` },
          { id: 'work', title: '工作经历', text: longDuty }
        ],
        text: fullCompletenessText,
        fullResumeVerified: true,
        attachmentOriginalVerified: false
      }
    },
    expectedSha256: responseSha256,
    expectedFullText: fullCompletenessText,
    expectedDuty: longDuty,
    expectedProjectDescr: longProjectDescr
  }
}

function makeRoundFile(options: {
  roundId: string
  jobKey: string
  jobTitle: string
  updatedAt: string
  candidates: ReviewRoundFile['candidates']
}): ReviewRoundFile {
  return {
    schemaVersion: 1,
    platform: 'liepin',
    roundId: options.roundId,
    jobContext: {
      key: options.jobKey,
      title: options.jobTitle,
      requirements: '本科以上，5年以上硬件研发经验'
    },
    updatedAt: options.updatedAt,
    candidates: options.candidates
  }
}

function createFakeNodeRes() {
  let statusCode = 200
  let headers: Record<string, string | number | string[]> = {}
  const chunks: Buffer[] = []
  const res = {
    writeHead(code: number, hdrs?: Record<string, string | number | string[]>) {
      statusCode = code
      headers = hdrs ?? {}
      return res
    },
    end(chunk?: string | Buffer) {
      if (chunk !== undefined) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
      }
      return res
    }
  } as unknown as ServerResponse

  return {
    res,
    getStatus: () => statusCode,
    getHeaders: () => headers,
    getBuffer: () => Buffer.concat(chunks),
    getJson: () => JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>
  }
}

function createFakeNodeReq(method: string, url: string, body?: unknown): IncomingMessage {
  const emitter = new EventEmitter() as IncomingMessage & {
    [Symbol.asyncIterator]: () => AsyncIterator<Buffer>
  }
  emitter.method = method
  emitter.url = url
  const payloadBuf = body !== undefined ? Buffer.from(JSON.stringify(body), 'utf8') : null
  emitter[Symbol.asyncIterator] = async function* () {
    if (payloadBuf) {
      yield payloadBuf
    }
  }
  return emitter
}

describe('TalentPoolStore (lossless 100% original resume archive + cross-round trail + SQLite hydration + attachment gate)', () => {
  it('losslessly archives full Liepin resumeDetailVo & completeness.text without truncation and enforces 0700/0600 permissions', async () => {
    const dir = await makeTempDir()
    const configStore = new ConfigStore({ hrWorkspace: dir })
    const store = new TalentPoolStore({ configStore })

    const built = buildLargeLiepinResumePayload({
      encodeUsercId: 'a8c5ea4a65ae06b18952f77a04c5c6d3',
      candidateId: 'cand-lu-01',
      resumeId: 'res-lu-01',
      name: '陆冰冰',
      extraUniqueKeyword: 'QUANTUM-ADC-24BIT'
    })

    const archived = await store.archiveOriginalResumeFromPayload(built.data, {
      candidateRef: 'lp_lu_01',
      requestId: 'req-resume-01-lubingbing'
    })

    expect(archived).not.toBeNull()
    expect(archived!.uid).toBe('user:a8c5ea4a65ae06b18952f77a04c5c6d3')
    expect(archived!.responseSha256).toBe(built.expectedSha256)
    expect(archived!.fullText).toBe(built.expectedFullText)
    expect(archived!.fullText).toContain('【全文完整末尾标记-VERBATIM-100%】')
    expect(archived!.charCount).toBe(built.expectedFullText.length)
    expect(archived!.structured.workExperiences[0]?.duty).toBe(built.expectedDuty)
    expect(archived!.structured.projectExperiences[0]?.descr).toBe(built.expectedProjectDescr)
    expect(archived!.structured.eduExperiences).toHaveLength(2)
    expect(archived!.structured.brights[0]).toContain('名校背景')
    expect(archived!.structured.risks[0]).toContain('薪资预期较高')

    // Verify 0700 directory & 0600 file permissions
    if (process.platform !== 'win32') {
      const rootStat = await fs.stat(store.getRootDir())
      expect(rootStat.mode & 0o777).toBe(0o700)
      const indexStat = await fs.stat(store.getIndexFilePath())
      expect(indexStat.mode & 0o777).toBe(0o600)
      const resumePath = path.join(
        store.getCandidateDir('user:a8c5ea4a65ae06b18952f77a04c5c6d3'),
        'original-resume.json'
      )
      const resumeStat = await fs.stat(resumePath)
      expect(resumeStat.mode & 0o777).toBe(0o600)
    }

    // Full-text search hits deep keywords inside the 100% original resume
    const searchRes = await store.listTalentPool({ q: 'QUANTUM-ADC-24BIT' })
    expect(searchRes.items).toHaveLength(1)
    expect(searchRes.items[0]?.uid).toBe('user:a8c5ea4a65ae06b18952f77a04c5c6d3')
    expect(searchRes.stats.withOriginalResumeCount).toBe(1)

    const detail = await store.getTalentPoolCandidate('user:a8c5ea4a65ae06b18952f77a04c5c6d3')
    expect(detail?.originalResume?.fullText).toBe(built.expectedFullText)
    expect(detail?.profile.attachment.kind).toBe('none')
    expect(detail?.profile.attachment.verified).toBe(false)
  })

  it('persists ALL candidates (recommend / review / reject) across multiple rounds without overwriting evaluation history', async () => {
    const dir = await makeTempDir()
    const configStore = new ConfigStore({ hrWorkspace: dir })
    const store = new TalentPoolStore({ configStore })

    const round1 = makeRoundFile({
      roundId: 'round-hw-01',
      jobKey: 'job-hw-1',
      jobTitle: '高级硬件工程师',
      updatedAt: '2026-12-06T10:00:00.000Z',
      candidates: [
        {
          uid: 'user:cand-rec',
          name: '推荐人选',
          decision: 'recommend',
          score: 92,
          summary: '高度匹配',
          evidence: [{ claim: '硬件架构', sourceQuote: '高速采集' }],
          gaps: [],
          draftReason: '强烈推荐一面',
          attachment: { kind: 'none', verified: false, localPath: null, sha256: null, filename: null },
          pushState: { status: 'not_pushed', requestId: null, batchId: null }
        },
        {
          uid: 'user:cand-rev',
          name: '待核人选',
          decision: 'review',
          score: 76,
          summary: '需核实项目深度',
          evidence: [],
          gaps: ['缺少量产经验'],
          draftReason: '待核实',
          attachment: { kind: 'none', verified: false, localPath: null, sha256: null, filename: null },
          pushState: { status: 'not_pushed', requestId: null, batchId: null }
        },
        {
          uid: 'user:cand-rej',
          name: '淘汰人选',
          decision: 'reject',
          score: 48,
          summary: '方向不匹配',
          evidence: [],
          gaps: ['无硬件研发经历'],
          draftReason: '不推荐',
          attachment: { kind: 'none', verified: false, localPath: null, sha256: null, filename: null },
          pushState: { status: 'not_pushed', requestId: null, batchId: null }
        }
      ]
    })

    const round2 = makeRoundFile({
      roundId: 'round-hw-02',
      jobKey: 'job-hw-2',
      jobTitle: '资深嵌入式硬件专家',
      updatedAt: '2026-12-06T14:00:00.000Z',
      candidates: [
        {
          uid: 'user:cand-rej',
          name: '淘汰人选',
          decision: 'review',
          score: 72,
          summary: '第二轮岗位适配度提升',
          evidence: [],
          gaps: [],
          draftReason: '可转岗待核',
          attachment: { kind: 'none', verified: false, localPath: null, sha256: null, filename: null },
          pushState: { status: 'not_pushed', requestId: null, batchId: null }
        }
      ]
    })

    await store.recordRoundEvaluations(round1)
    await store.recordRoundEvaluations(round2)

    const all = await store.listTalentPool()
    expect(all.stats.totalCount).toBe(3)
    expect(all.stats.decisionCounts).toEqual({
      recommend: 1,
      review: 2,
      reject: 0,
      unreviewed: 0
    })

    // Multi-round history preserved without overwriting round1
    const rejDetail = await store.getTalentPoolCandidate('user:cand-rej')
    expect(rejDetail?.profile.evaluationCount).toBe(2)
    expect(rejDetail?.profile.evaluations.map((e) => e.roundId)).toEqual([
      'round-hw-02',
      'round-hw-01'
    ])
    expect(rejDetail?.profile.evaluations[1]?.decision).toBe('reject')
    expect(rejDetail?.profile.latestDecision).toBe('review')

    // Decision filtering works cleanly
    const recOnly = await store.listTalentPool({ decision: 'recommend' })
    expect(recOnly.items.map((i) => i.uid)).toEqual(['user:cand-rec'])

    // Two distinct canonical `user:<encodeUsercId>` candidates sharing the same masked surname ("何女士") MUST NOT cross-link
    const he1Resume = buildLargeLiepinResumePayload({
      encodeUsercId: '61aff37532e8615831f1c01db35c454b',
      candidateId: 'cand-he-a',
      resumeId: 'res-he-a',
      name: '何女士'
    })
    await store.archiveOriginalResumeFromPayload(he1Resume.data)
    await store.recordRoundEvaluations(
      makeRoundFile({
        roundId: 'round-he-distinct',
        jobKey: 'job-hw-1',
        jobTitle: '高级硬件工程师',
        updatedAt: '2026-12-06T16:00:00.000Z',
        candidates: [
          {
            uid: 'user:b6ed9efdef7718eead7f8609686d2a42',
            name: '何女士',
            decision: 'recommend',
            score: 85,
            summary: '另一位同名何女士（无完整在线简历）',
            evidence: [],
            gaps: [],
            draftReason: '',
            attachment: { kind: 'none', verified: false, localPath: null, sha256: null, filename: null },
            pushState: { status: 'not_pushed', requestId: null, batchId: null }
          }
        ]
      })
    )
    const otherHe = await store.getTalentPoolCandidate('user:b6ed9efdef7718eead7f8609686d2a42')
    expect(otherHe?.profile.hasOriginalResume).toBe(false)
    expect(otherHe?.originalResume).toBeNull()
    expect(otherHe?.profile.evaluationCount).toBe(1)
  })

  it('hydrates idempotently from a real-schema temporary liepin-ledger.sqlite and local rounds', async () => {
    const dir = await makeTempDir()
    const ledgerDir = path.join(dir, '招聘档案', 'liepin')
    await fs.mkdir(ledgerDir, { recursive: true })
    const ledgerPath = path.join(ledgerDir, 'liepin-ledger.sqlite')

    const built = buildLargeLiepinResumePayload({
      encodeUsercId: '61aff37532e8615831f1c01db35c454b',
      candidateId: 'cand-he-02',
      resumeId: 'res-he-02',
      name: '何女士',
      extraUniqueKeyword: 'LEDGER-SQLITE-HYDRATE-OK'
    })

    const db = new DatabaseSync(ledgerPath)
    db.exec(`
      CREATE TABLE people(account TEXT NOT NULL, uid TEXT NOT NULL, name TEXT NOT NULL, record TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY(account, uid));
      CREATE TABLE candidate_sources(ref TEXT PRIMARY KEY, account TEXT NOT NULL, uid TEXT NOT NULL, job_id TEXT NOT NULL, source TEXT NOT NULL, record TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE actions(request_id TEXT PRIMARY KEY, account TEXT NOT NULL, input_hash TEXT NOT NULL, input TEXT NOT NULL, budget TEXT NOT NULL, status TEXT NOT NULL, result TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
    `)
    db.prepare(
      'INSERT INTO people(account, uid, name, record, updated_at) VALUES (?, ?, ?, ?, ?)'
    ).run(
      'acc-1',
      'user:61aff37532e8615831f1c01db35c454b',
      '何女士',
      JSON.stringify({
        candidateId: 'cand-he-02',
        resumeId: 'res-he-02',
        usercIdEncode: '61aff37532e8615831f1c01db35c454b',
        name: '何女士'
      }),
      '2026-12-06T12:00:00.000Z'
    )
    db.prepare(
      'INSERT INTO candidate_sources(ref, account, uid, job_id, source, record, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
    ).run(
      'lp_he_02',
      'acc-1',
      'user:61aff37532e8615831f1c01db35c454b',
      '87201815',
      'recommend',
      JSON.stringify({ candidateId: 'cand-he-02', resumeId: 'res-he-02' }),
      '2026-12-06T12:00:00.000Z'
    )
    db.prepare(
      'INSERT INTO actions(request_id, account, input_hash, input, budget, status, result, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
    ).run(
      'req-resume-02-henvshi',
      'acc-1',
      'hash-1',
      JSON.stringify({
        kind: 'resume',
        requestId: 'req-resume-02-henvshi',
        jobId: '87201815',
        candidateRef: 'lp_he_02'
      }),
      'view',
      'confirmed',
      JSON.stringify({ status: 'confirmed', confirmed: true, data: built.data }),
      '2026-12-06T12:01:00.000Z',
      '2026-12-06T12:01:05.000Z'
    )
    db.close()

    const configStore = new ConfigStore({ hrWorkspace: dir })
    await configStore.writeRound(
      makeRoundFile({
        roundId: 'round-from-disk-1',
        jobKey: '87201815',
        jobTitle: '高级硬件工程师',
        updatedAt: '2026-12-06T12:10:00.000Z',
        candidates: [
          {
            uid: 'user:61aff37532e8615831f1c01db35c454b',
            name: '何女士',
            decision: 'review',
            score: 81,
            summary: '模拟前端经验扎实',
            evidence: [],
            gaps: [],
            draftReason: '待进一步确认',
            attachment: { kind: 'none', verified: false, localPath: null, sha256: null, filename: null },
            pushState: { status: 'not_pushed', requestId: null, batchId: null }
          }
        ]
      })
    )

    const store = new TalentPoolStore({ configStore })
    const sync1 = await store.hydrateFromLiepinLedgerAndRounds()
    expect(sync1.ledgerFound).toBe(true)
    expect(sync1.ledgerResumesArchived).toBe(1)
    expect(sync1.roundsScanned).toBe(1)
    expect(sync1.totalInPool).toBe(1)

    // Re-running hydration is idempotent (still 1 evaluation, no duplicates)
    const sync2 = await store.hydrateFromLiepinLedgerAndRounds()
    expect(sync2.totalInPool).toBe(1)

    const detail = await store.getTalentPoolCandidate('user:61aff37532e8615831f1c01db35c454b')
    expect(detail?.profile.evaluationCount).toBe(1)
    expect(detail?.profile.hasOriginalResume).toBe(true)
    expect(detail?.originalResume?.fullText).toContain('LEDGER-SQLITE-HYDRATE-OK')
    expect(detail?.originalResume?.responseSha256).toBe(built.expectedSha256)
  })

  it('archives verified original attachments with SHA-256 check, blocks traversal/symlinks, and never fabricates PDFs', async () => {
    const dir = await makeTempDir()
    const configStore = new ConfigStore({ hrWorkspace: dir })
    const store = new TalentPoolStore({ configStore })

    const pdfBytes = Buffer.from('%PDF-1.4\n% Genuine candidate original PDF\n%%EOF\n', 'utf8')
    const pdfSha = createHash('sha256').update(pdfBytes).digest('hex')
    const realPdfPath = path.join(dir, 'source-orig.pdf')
    await fs.writeFile(realPdfPath, pdfBytes)

    const symlinkPath = path.join(dir, 'evil-symlink.pdf')
    await fs.symlink(realPdfPath, symlinkPath)

    const round = makeRoundFile({
      roundId: 'round-att-1',
      jobKey: 'job-att',
      jobTitle: '硬件研发',
      updatedAt: '2026-12-06T15:00:00.000Z',
      candidates: [
        {
          uid: 'user:has-real-pdf',
          name: '有原件人选',
          decision: 'recommend',
          score: 90,
          summary: '有真实附件原件',
          evidence: [],
          gaps: [],
          draftReason: '推荐',
          attachment: {
            kind: 'original_attachment',
            verified: true,
            localPath: realPdfPath,
            sha256: pdfSha,
            filename: '../../../猎聘-有原件人选.pdf'
          },
          pushState: { status: 'not_pushed', requestId: null, batchId: null }
        },
        {
          uid: 'user:bad-sha',
          name: '篡改哈希人选',
          decision: 'review',
          score: 70,
          summary: '哈希不匹配应拒绝归档',
          evidence: [],
          gaps: [],
          draftReason: '',
          attachment: {
            kind: 'original_attachment',
            verified: true,
            localPath: realPdfPath,
            sha256: '0'.repeat(64),
            filename: 'tampered.pdf'
          },
          pushState: { status: 'not_pushed', requestId: null, batchId: null }
        },
        {
          uid: 'user:symlink-att',
          name: '软链攻击人选',
          decision: 'review',
          score: 65,
          summary: '软链接应被拒绝',
          evidence: [],
          gaps: [],
          draftReason: '',
          attachment: {
            kind: 'original_attachment',
            verified: true,
            localPath: symlinkPath,
            sha256: pdfSha,
            filename: 'symlink.pdf'
          },
          pushState: { status: 'not_pushed', requestId: null, batchId: null }
        },
        {
          uid: 'user:no-att',
          name: '仅在线简历人选',
          decision: 'recommend',
          score: 88,
          summary: '无附件原件，绝不伪造 PDF',
          evidence: [],
          gaps: [],
          draftReason: '',
          attachment: {
            kind: 'none',
            verified: false,
            localPath: null,
            sha256: null,
            filename: null
          },
          pushState: { status: 'not_pushed', requestId: null, batchId: null }
        }
      ]
    })

    await store.recordRoundEvaluations(round)

    // 1. Genuine PDF archived safely with sanitized filename (no `../` traversal) and survives source deletion!
    await fs.rm(realPdfPath)
    const resolvedGood = await store.resolveArchivedAttachment('user:has-real-pdf')
    expect(resolvedGood).not.toBeNull()
    expect(resolvedGood!.filename).toBe('猎聘-有原件人选.pdf')
    expect(resolvedGood!.mimeType).toBe('application/pdf')
    expect(resolvedGood!.sha256).toBe(pdfSha)
    expect(resolvedGood!.filePath).toContain(path.join('attachments', `${pdfSha}-`))
    const archivedBytes = await fs.readFile(resolvedGood!.filePath)
    expect(archivedBytes.equals(pdfBytes)).toBe(true)

    // 2. Tampered SHA, symlink, and no-attachment candidates MUST NOT be verified or resolved
    expect(await store.resolveArchivedAttachment('user:bad-sha')).toBeNull()
    expect(await store.resolveArchivedAttachment('user:symlink-att')).toBeNull()
    expect(await store.resolveArchivedAttachment('user:no-att')).toBeNull()
    const noAttDetail = await store.getTalentPoolCandidate('user:no-att')
    expect(noAttDetail?.profile.attachment.kind).toBe('none')
    expect(noAttDetail?.profile.attachment.verified).toBe(false)
  })

  it('serves /api/recruiting/talent-pool* with owner-only auth, binary attachment streaming, and auto-archives from tools', async () => {
    const dir = await makeTempDir()
    const built = buildLargeLiepinResumePayload({
      encodeUsercId: 'a4dde733c293e5824b246c395f69c6aa',
      candidateId: 'cand-zwl-03',
      resumeId: 'res-zwl-03',
      name: '张文龙',
      extraUniqueKeyword: 'AUTO-GROUNDING-QUOTE-MATCH'
    })

    // Prepare a real original PDF for streaming test
    const pdfBytes = Buffer.from('%PDF-1.4\n% Binary stream check\n%%EOF\n', 'utf8')
    const pdfSha = createHash('sha256').update(pdfBytes).digest('hex')
    const pdfPath = path.join(dir, '张文龙-原件.pdf')
    await fs.writeFile(pdfPath, pdfBytes)

    const host = createRecruitingHostPlugin({
      hrWorkspace: dir,
      liepinSessionPath: path.join(dir, 'liepin.json'),
      cliExecutor: async ({ args }) => {
        const sub = args[1]
        if (sub === 'resume') {
          return {
            exitCode: 0,
            stdout: JSON.stringify({ ok: true, data: built.data }),
            stderr: ''
          }
        }
        return {
          exitCode: 0,
          stdout: JSON.stringify({ ok: true, data: { accountName: 'HR-测试', accountId: 'acc-1' } }),
          stderr: ''
        }
      }
    })

    await host.coordinator.syncFromBrowserSnapshot('liepin', {
      url: 'https://lpt.liepin.com/recommend',
      userAgent: 'Mozilla/5.0 Chrome/134.0.0.0 Safari/537.36',
      cookies: [
        { name: 'UniqueKey', value: 'uk-1', domain: '.liepin.com', httpOnly: true, secure: true },
        { name: 'XSRF-TOKEN', value: 'xsrf-1', domain: 'lpt.liepin.com', httpOnly: false, secure: true }
      ]
    })

    // 1. Calling recruit_liepin_resume auto-archives 100% original resume
    await host.toolRegistry.invokeTool('recruit_liepin_resume', {
      input: {
        requestId: 'req-zwl-1',
        jobId: '87201815',
        candidateRef: 'lp_zwl_03'
      },
      execute: true
    })

    // 2. Calling recruit_round_save_review WITHOUT passing rawResumeText still grounds quotes against archived 100% original resume!
    const saveRes = (await host.toolRegistry.invokeTool('recruit_round_save_review', {
      roundId: 'round-auto-ground',
      platform: 'liepin',
      jobContext: {
        key: '87201815',
        title: '高级硬件工程师',
        requirements: '本科以上，5年以上经验'
      },
      candidates: [
        {
          uid: 'user:a4dde733c293e5824b246c395f69c6aa',
          name: '张文龙',
          decision: 'recommend',
          score: 91,
          summary: '硬件架构与高速采集匹配度高',
          evidence: [
            {
              claim: '高速采集链路经验',
              sourceQuote: 'AUTO-GROUNDING-QUOTE-MATCH'
            }
          ],
          gaps: [],
          draftReason: '推荐一面',
          attachment: {
            kind: 'original_attachment',
            verified: true,
            localPath: pdfPath,
            sha256: pdfSha,
            filename: '张文龙-原件.pdf'
          },
          pushState: { status: 'not_pushed', requestId: null, batchId: null }
        }
      ]
    })) as { grounding: { totalQuotesMatched: number; totalStrippedQuotes: number } }

    expect(saveRes.grounding.totalQuotesMatched).toBe(1)
    expect(saveRes.grounding.totalStrippedQuotes).toBe(0)

    // 3. GET /api/recruiting/rounds/:roundId enriches candidates with archived original resume metadata
    const roundResp = await host.httpRouter.handleRequest({
      method: 'GET',
      path: '/api/recruiting/rounds/round-auto-ground'
    })
    expect(roundResp.status).toBe(200)
    const roundData = (roundResp.body as { data: ReviewRoundFile }).data
    expect(roundData.candidates[0]?.hasArchivedOriginalResume).toBe(true)
    expect(roundData.candidates[0]?.originalResumeSha256).toBe(built.expectedSha256)
    expect(roundData.candidates[0]?.originalResumeCharCount).toBe(built.expectedFullText.length)

    // 4. GET /api/recruiting/talent-pool (enriched fields + jobTitle filter + full-text q) & POST /sync & GET /:uid
    const listResp = await host.httpRouter.handleRequest({
      method: 'GET',
      path: '/api/recruiting/talent-pool',
      query: { q: 'AUTO-GROUNDING-QUOTE-MATCH', jobTitle: '高级硬件工程师' }
    })
    expect(listResp.status).toBe(200)
    const listData = (
      listResp.body as {
        data: {
          items: Array<{
            uid: string
            latestRoundId: string | null
            latestJobTitle: string | null
            latestJobKey?: string | null
            latestEvidence?: Array<{ claim: string; sourceQuote: string }>
            latestGaps?: string[]
            latestDraftReason?: string | null
            latestPushState?: { status: string } | null
            latestDecision: string | null
          }>
          stats: { jobCounts?: Array<{ jobTitle: string; count: number }> }
        }
      }
    ).data
    expect(listData.items.map((i) => i.uid)).toEqual(['user:a4dde733c293e5824b246c395f69c6aa'])
    expect(listData.items[0]?.latestRoundId).toBe('round-auto-ground')
    expect(listData.items[0]?.latestJobKey).toBe('87201815')
    expect(listData.items[0]?.latestJobTitle).toBe('高级硬件工程师')
    expect(listData.items[0]?.latestEvidence?.[0]?.sourceQuote).toBe('AUTO-GROUNDING-QUOTE-MATCH')
    expect(listData.items[0]?.latestDraftReason).toBe('推荐一面')
    expect(listData.items[0]?.latestPushState?.status).toBe('not_pushed')
    expect(listData.stats.jobCounts).toEqual([{ jobTitle: '高级硬件工程师', count: 1 }])

    // Non-matching jobTitle returns empty list
    const mismatchJobResp = await host.httpRouter.handleRequest({
      method: 'GET',
      path: '/api/recruiting/talent-pool',
      query: { jobTitle: '不存在的岗位' }
    })
    expect(mismatchJobResp.status).toBe(200)
    expect(
      (mismatchJobResp.body as { data: { items: unknown[] } }).data.items
    ).toHaveLength(0)

    // PATCH /api/recruiting/rounds/:roundId/candidates/:uid updates HR decision & draftReason and syncs talent-pool index!
    const patchResp = await host.httpRouter.handleRequest({
      method: 'PATCH',
      path: '/api/recruiting/rounds/round-auto-ground/candidates/user%3Aa4dde733c293e5824b246c395f69c6aa',
      body: { decision: 'review', draftReason: 'HR 复核后调整为待核实' }
    })
    expect(patchResp.status).toBe(200)

    const afterPatchList = await host.httpRouter.handleRequest({
      method: 'GET',
      path: '/api/recruiting/talent-pool'
    })
    expect(afterPatchList.status).toBe(200)
    const afterPatchItem = (
      afterPatchList.body as {
        data: {
          items: Array<{
            uid: string
            latestDecision: string | null
            latestDraftReason?: string | null
          }>
        }
      }
    ).data.items[0]
    expect(afterPatchItem?.latestDecision).toBe('review')
    expect(afterPatchItem?.latestDraftReason).toBe('HR 复核后调整为待核实')

    const syncResp = await host.httpRouter.handleRequest({
      method: 'POST',
      path: '/api/recruiting/talent-pool/sync'
    })
    expect(syncResp.status).toBe(200)

    const detailResp = await host.httpRouter.handleRequest({
      method: 'GET',
      path: '/api/recruiting/talent-pool/user%3Aa4dde733c293e5824b246c395f69c6aa'
    })
    expect(detailResp.status).toBe(200)
    expect(
      (detailResp.body as { data: { originalResume: { fullText: string } } }).data.originalResume
        .fullText
    ).toBe(built.expectedFullText)

    // 5. Binary attachment streaming through DSH Cordis webServer.register with owner-only auth!
    let registeredHandler:
      | ((
          req: IncomingMessage,
          res: ServerResponse,
          peer?: { principal: { kind: string } }
        ) => Promise<void> | void)
      | null = null
    const disposers: Array<() => void> = []
    const ctx: DshCordisContext = {
      tools: {
        register: () => () => undefined,
        guard: () => () => undefined
      },
      webServer: {
        register: (route) => {
          registeredHandler = route.handler
          return () => undefined
        }
      },
      on: () => () => undefined,
      effect: (fn) => {
        const d = fn()
        if (typeof d === 'function') {
          disposers.push(d)
          return d
        }
        return () => undefined
      },
      inject: (_deps, callback) => {
        callback(ctx)
      }
    }

    await applyHostPlugin(ctx, {
      hrWorkspace: dir,
      liepinSessionPath: path.join(dir, 'liepin.json'),
      dshToolsModule: createFallbackDshToolsModule(),
      cliExecutor: vi.fn()
    })
    expect(registeredHandler).not.toBeNull()

    // Non-owner MUST be blocked with 403
    const nonOwnerRes = createFakeNodeRes()
    await registeredHandler!(
      createFakeNodeReq(
        'GET',
        '/api/recruiting/talent-pool/user%3Aa4dde733c293e5824b246c395f69c6aa/attachment'
      ),
      nonOwnerRes.res,
      { principal: { kind: 'guest' } }
    )
    expect(nonOwnerRes.getStatus()).toBe(403)

    // Owner receives exact binary PDF bytes with inline Content-Disposition & Content-Type
    const ownerRes = createFakeNodeRes()
    await registeredHandler!(
      createFakeNodeReq(
        'GET',
        '/api/recruiting/talent-pool/user%3Aa4dde733c293e5824b246c395f69c6aa/attachment'
      ),
      ownerRes.res,
      { principal: { kind: 'owner' } }
    )
    expect(ownerRes.getStatus()).toBe(200)
    expect(ownerRes.getHeaders()['content-type']).toBe('application/pdf')
    expect(String(ownerRes.getHeaders()['content-disposition'])).toContain('inline;')
    expect(ownerRes.getBuffer().equals(pdfBytes)).toBe(true)

    // Missing attachment returns 404 JSON
    const missingRes = createFakeNodeRes()
    await registeredHandler!(
      createFakeNodeReq('GET', '/api/recruiting/talent-pool/user%3Aunknown/attachment'),
      missingRes.res,
      { principal: { kind: 'owner' } }
    )
    expect(missingRes.getStatus()).toBe(404)
    expect((missingRes.getJson().error as { code: string }).code).toBe('ATTACHMENT_NOT_FOUND')

    for (const d of disposers) d()
    host.dispose()
  })

  it('verifies full online resume via hasVerifiedFullOnlineResume and rejects card-summary-only candidates', async () => {
    const dir = await makeTempDir()
    const configStore = new ConfigStore({ hrWorkspace: dir })
    const ledgerPath = path.join(dir, 'liepin-ledger.sqlite')

    // Create a ledger containing:
    // - cand_card_only: only cached in candidate_sources (cardSummary), NEVER had a confirmed full resume action
    // - cand_full_ledger: has confirmed full resumeDetailVo action AND an alternate ref in candidate_sources
    const fullPayload = buildLargeLiepinResumePayload({
      encodeUsercId: 'fullverify123456',
      candidateId: 'cid-full',
      resumeId: 'rid-full',
      name: '李全量'
    })
    const db = new DatabaseSync(ledgerPath)
    db.exec(`
      CREATE TABLE people (uid TEXT PRIMARY KEY, name TEXT, record TEXT);
      CREATE TABLE candidate_sources (ref TEXT PRIMARY KEY, uid TEXT, record TEXT);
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
    db.prepare('INSERT INTO people (uid, name, record) VALUES (?, ?, ?)').run(
      'user:cardonly999999',
      '王卡片',
      JSON.stringify({ candidateId: 'cid-card', cardSummary: '10年研发经验，仅卡片摘要' })
    )
    db.prepare('INSERT INTO candidate_sources (ref, uid, record) VALUES (?, ?, ?)').run(
      'lp_card_only_1',
      'user:cardonly999999',
      JSON.stringify({ cardSummary: '10年研发经验，仅卡片摘要' })
    )
    db.prepare('INSERT INTO people (uid, name, record) VALUES (?, ?, ?)').run(
      'user:fullverify123456',
      '李全量',
      JSON.stringify({ candidateId: 'cid-full' })
    )
    db.prepare('INSERT INTO candidate_sources (ref, uid, record) VALUES (?, ?, ?)').run(
      'lp_full_ref_primary',
      'user:fullverify123456',
      JSON.stringify({ candidateId: 'cid-full' })
    )
    db.prepare('INSERT INTO candidate_sources (ref, uid, record) VALUES (?, ?, ?)').run(
      'lp_full_ref_second_round',
      'user:fullverify123456',
      JSON.stringify({ candidateId: 'cid-full' })
    )
    db.close()

    const store = new TalentPoolStore({ configStore, ledgerFilePath: ledgerPath })

    // Also record a review evaluation for card-only candidate WITHOUT original online resume -> MUST still be false!
    await store.recordRoundEvaluations({
      schemaVersion: 1,
      platform: 'liepin',
      roundId: 'round-card-only',
      jobContext: { key: '87201815', title: '高级硬件工程师', requirements: '本科' },
      updatedAt: '2026-12-07T01:05:00.000Z',
      candidates: [
        {
          uid: 'user:cardonly999999',
          name: '王卡片',
          decision: 'review',
          score: 75,
          summary: '仅凭卡片摘要评估',
          evidence: [],
          gaps: ['未读在线简历全文'],
          draftReason: '待读全文',
          attachment: {
            kind: 'none',
            verified: false,
            localPath: null,
            sha256: null,
            filename: null
          },
          pushState: { status: 'not_pushed', requestId: null, batchId: null }
        }
      ]
    })

    // 1. Card-only candidate MUST fail verification (both by ref and by uid)
    expect(await store.hasVerifiedFullOnlineResume('lp_card_only_1')).toEqual({
      hasFullResume: false,
      charCount: 0,
      source: 'none'
    })
    expect(await store.hasVerifiedFullOnlineResume('user:cardonly999999')).toEqual({
      hasFullResume: false,
      charCount: 0,
      source: 'none'
    })
    expect(await store.hasVerifiedFullOnlineResume('lp_full_ref_primary')).toEqual({
      hasFullResume: false,
      charCount: 0,
      source: 'none'
    })

    // 2. Simulate CLI reading full online resume into liepin-ledger.sqlite -> first lookup hydrates live (`source: 'liepin_ledger'`)
    const db2 = new DatabaseSync(ledgerPath)
    db2
      .prepare(
        'INSERT INTO actions (request_id, input, budget, status, result, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
      )
      .run(
        'req-full-1',
        JSON.stringify({ kind: 'resume', candidateRef: 'lp_full_ref_primary', jobId: '87201815' }),
        'view',
        'confirmed',
        JSON.stringify({ ok: true, data: fullPayload.data }),
        '2026-12-07T01:00:00.000Z',
        '2026-12-07T01:00:00.000Z'
      )
    db2.close()

    const firstCheck = await store.hasVerifiedFullOnlineResume('lp_full_ref_primary')
    expect(firstCheck.hasFullResume).toBe(true)
    expect(firstCheck.charCount).toBeGreaterThan(50)
    expect(firstCheck.source).toBe('liepin_ledger')

    // 3. Subsequent lookup hits archived TalentPoolStore directly (`source: 'talent_pool'`)
    const cachedCheck = await store.hasVerifiedFullOnlineResume('user:fullverify123456')
    expect(cachedCheck.hasFullResume).toBe(true)
    expect(cachedCheck.charCount).toBe(firstCheck.charCount)
    expect(cachedCheck.source).toBe('talent_pool')

    // 4. Alternate candidateRef in candidate_sources pointing to the same canonical uid also verifies!
    const altRefCheck = await store.hasVerifiedFullOnlineResume('lp_full_ref_second_round')
    expect(altRefCheck.hasFullResume).toBe(true)
    expect(altRefCheck.charCount).toBe(firstCheck.charCount)
    expect(altRefCheck.source).toBe('liepin_ledger')
  })
})

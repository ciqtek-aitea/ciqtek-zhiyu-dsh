import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  buildRecruitingDshToolSpecs,
  createFallbackDshToolsModule
} from '../src/host/dsh-plugin.js'
import { enforceCandidateGrounding } from '../src/host/grounding.js'
import { createRecruitingHostPlugin } from '../src/host/index.js'
import { ALL_RECRUITING_TOOL_NAMES } from '../src/host/services/commission-isolation.js'
import {
  COMMUNICATION_CONFIRMATIONS_REASON_HEADER,
  ZHILIAN_OFFICIAL_EXPORT_REASON_TAG
} from '../src/host/services/zhiyu-client.js'
import type { CommunicationConfirmation } from '../src/shared/types.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const PACKAGE_ROOT = path.resolve(__dirname, '..')
const REPO_ROOT = path.resolve(PACKAGE_ROOT, '..', '..')

export type Item433EvalId =
  | 'E-433-01'
  | 'E-433-02'
  | 'E-433-03'
  | 'E-433-04'
  | 'E-433-05'
  | 'E-433-06'

export interface Item433EvalCaseResult {
  id: Item433EvalId
  name: string
  passed: boolean
  skipped?: boolean
  durationMs: number
  detail: string
  error?: string
}

export interface Item433GoldenEvalReport {
  suite: string
  timestamp: string
  total: number
  passed: number
  failed: number
  totalDurationMs: number
  cases: Item433EvalCaseResult[]
}

function assert(cond: unknown, message: string): asserts cond {
  if (!cond) throw new Error(message)
}

async function runCase(
  id: Item433EvalId,
  name: string,
  fn: () => Promise<string>
): Promise<Item433EvalCaseResult> {
  const t0 = Date.now()
  try {
    const detail = await fn()
    return { id, name, passed: true, durationMs: Date.now() - t0, detail }
  } catch (err) {
    return {
      id,
      name,
      passed: false,
      durationMs: Date.now() - t0,
      detail: '',
      error: err instanceof Error ? err.message : String(err)
    }
  }
}

async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-eval-433-'))
  try {
    return await fn(dir)
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
}

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json' }
  })
}

async function createSamplePdf(dir: string, filename: string, contentTag: string) {
  const filePath = path.join(dir, filename)
  const buf = Buffer.from(`%PDF-1.7\n% ${contentTag}\n%%EOF\n`, 'utf8')
  await fs.writeFile(filePath, buf)
  const sha256 = createHash('sha256').update(buf).digest('hex')
  return { filePath, sha256, sizeBytes: buf.byteLength }
}

export async function runItem433GoldenEvalSuite(): Promise<Item433GoldenEvalReport> {
  const cases: Item433EvalCaseResult[] = []

  // E-433-01: Structured persistence & monotonic merge across re-sync, attachment archive & re-eval
  cases.push(
    await runCase(
      'E-433-01',
      '结构化沉淀与无损持久合并（重同步/附件归档/二次评审不丢失且不混入 evidence）',
      async () =>
        withTempDir(async (dir) => {
          const host = createRecruitingHostPlugin({
            hrWorkspace: dir,
            platformStateRoot: path.join(dir, 'state'),
            secretStoreOptions: { mode: 'memory' },
            cliExecutor: async () => ({ exitCode: 0, stdout: '{"ok":true,"data":{}}', stderr: '' })
          })
          try {
            const save1 = (await host.toolRegistry.invokeTool('recruit_round_save_review', {
              platform: 'boss',
              roundId: 'boss-eval433-r1',
              jobContext: { key: 'job-cnc-1', title: 'CNC高级工程师', requirements: '五轴加工经验' },
              candidates: [
                {
                  uid: 'boss-433-01',
                  name: '合成候选人一',
                  decision: 'recommend',
                  score: 88,
                  summary: 'CNC实操扎实，站内补证五轴与叉车证',
                  evidence: [],
                  gaps: ['简历未写明五轴编程细节'],
                  draftReason: '结合站内沟通确认推荐',
                  communicationConfirmations: [
                    {
                      topic: 'certificate',
                      label: '叉车操作证',
                      conclusion: '持有有效N1叉车证',
                      candidateQuote: '我有特种设备叉车证N1，去年刚复审过',
                      verifiedAt: '2026-12-18'
                    },
                    {
                      topic: 'experience',
                      label: '五轴立加编程',
                      conclusion: '近三年独立负责海德汉五轴编程与首件',
                      candidateQuote: '简历只写了操机，近三年一直做海德汉五轴编程和首件',
                      verifiedAt: '2026-12-18'
                    }
                  ],
                  handoffProfile: {
                    employment: '在职-考虑机会',
                    salary: '12-14K',
                    availability: '两周内'
                  }
                }
              ]
            })) as { ok: boolean }
            assert(save1.ok, 'initial save_review must succeed')

            // Trigger online resume re-sync
            await host.talentPoolStore.archiveOriginalResumeFromPayload(
              {
                candidateId: 'boss-433-01',
                name: '合成候选人一',
                city: '合肥',
                workYears: '6年',
                workExperiences: [
                  {
                    company: '合成精工',
                    title: 'CNC操机师',
                    period: '2020-至今',
                    duty: '负责立式加工中心日常操机'
                  }
                ]
              },
              {
                platform: 'boss',
                candidateRef: 'boss-433-01',
                jobId: 'job-cnc-1',
                jobTitle: 'CNC高级工程师'
              }
            )

            // Trigger next-day attachment archive
            const pdf = await createSamplePdf(dir, 'cand-01.pdf', 'E-433-01 Original Resume')
            await host.talentPoolStore.archiveVerifiedOriginalAttachment({
              platform: 'boss',
              uid: 'boss-433-01',
              name: '合成候选人一',
              jobKey: 'job-cnc-1',
              jobTitle: 'CNC高级工程师',
              roundId: 'boss-eval433-r1',
              localPath: pdf.filePath,
              sha256: pdf.sha256,
              filename: 'cand-01.pdf'
            })

            // Second save_review omitting communicationConfirmations & handoffProfile
            const save2 = (await host.toolRegistry.invokeTool('recruit_round_save_review', {
              platform: 'boss',
              roundId: 'boss-eval433-r1',
              jobContext: { key: 'job-cnc-1', title: 'CNC高级工程师' },
              candidates: [
                {
                  uid: 'boss-433-01',
                  name: '合成候选人一',
                  decision: 'recommend',
                  score: 91,
                  summary: '二次评审仍推荐',
                  evidence: [{ claim: 'CNC操机', sourceQuote: '负责立式加工中心日常操机' }],
                  gaps: [],
                  draftReason: '附件已核验，建议推进'
                }
              ]
            })) as { ok: boolean }
            assert(save2.ok, 'second save_review must succeed')

            const detail = await host.talentPoolStore.getTalentPoolCandidate('boss-433-01', 'boss')
            assert(detail !== null, 'detail must exist')
            assert(
              detail.profile.communicationConfirmations?.length === 2,
              `expected 2 confirmations preserved in profile, got ${detail.profile.communicationConfirmations?.length ?? 0}`
            )
            const latestEvalEvidence = detail.profile.evaluations[0]?.evidence ?? []
            assert(
              !latestEvalEvidence.some((e) => e.sourceQuote.includes('叉车证')),
              'chat confirmations must never leak into resume evidence'
            )

            const calGet = (await host.toolRegistry.invokeTool('recruit_calibration_get', {
              uid: 'boss-433-01',
              platform: 'boss'
            })) as {
              ok: boolean
              items: Array<{
                candidate: {
                  communicationConfirmations: CommunicationConfirmation[]
                  handoffProfile: { salary?: string; availability?: string } | null
                }
              }>
            }
            assert(calGet.ok, 'recruit_calibration_get must succeed')
            const calCand = calGet.items[0]!.candidate
            assert(
              calCand.communicationConfirmations.length === 2,
              'recruit_calibration_get must surface both preserved confirmations'
            )
            assert(
              calCand.handoffProfile?.salary === '12-14K',
              'handoffProfile must be preserved across re-eval'
            )
            return '重同步简历+隔天附件归档+无补证二次评审后 2 条补证与交接画像 100% 保留且零混入 evidence'
          } finally {
            host.dispose()
          }
        })
    )
  )

  // E-433-02: Anti-hallucination & privacy redaction dual guardrails
  cases.push(
    await runCase(
      'E-433-02',
      '防幻觉与隐私脱敏双护栏（空原话硬拒/剔除、手机号/邮箱/证件/微信全脱敏、index.json 零 PII）',
      async () =>
        withTempDir(async (dir) => {
          const host = createRecruitingHostPlugin({
            hrWorkspace: dir,
            platformStateRoot: path.join(dir, 'state'),
            secretStoreOptions: { mode: 'memory' },
            cliExecutor: async () => ({ exitCode: 0, stdout: '{"ok":true,"data":{}}', stderr: '' })
          })
          try {
            // 1. Empty candidateQuote MUST be hard-rejected by Zod on recruit_round_save_review
            let zodRejectedEmptyQuote = false
            try {
              await host.toolRegistry.invokeTool('recruit_round_save_review', {
                platform: 'boss',
                roundId: 'boss-eval433-r2-bad',
                jobContext: { key: 'job-2', title: '工艺工程师' },
                candidates: [
                  {
                    uid: 'boss-433-bad',
                    name: '合成空引文测试',
                    decision: 'review',
                    score: 70,
                    summary: '待核实',
                    evidence: [],
                    gaps: [],
                    draftReason: '测试',
                    communicationConfirmations: [
                      {
                        topic: 'certificate',
                        label: '叉车证',
                        conclusion: '有叉车证',
                        candidateQuote: '   '
                      }
                    ]
                  }
                ]
              })
            } catch {
              zodRejectedEmptyQuote = true
            }
            assert(zodRejectedEmptyQuote, 'empty candidateQuote must be hard-rejected by Zod')

            // 2. Grounding defense-in-depth strips empty-quote & PII-only fabrications and records gap
            const groundRes = enforceCandidateGrounding({
              uid: 'boss-433-ground',
              name: '合成防幻觉测试',
              platform: 'boss',
              decision: 'review',
              score: 75,
              summary: '测试防幻觉',
              evidence: [],
              gaps: [],
              draftReason: '测试',
              attachment: { kind: 'none', verified: false, localPath: null, sha256: null, filename: null },
              pushState: { status: 'not_pushed', requestId: null, batchId: null },
              communicationConfirmations: [
                { topic: 'certificate', label: '无原话项', conclusion: '有证', candidateQuote: '' },
                { topic: 'other', label: '纯手机号项', conclusion: '留了号', candidateQuote: '13812345678' },
                { topic: 'skill', label: '正常补证', conclusion: '会SolidWorks建模', candidateQuote: '平时一直用SolidWorks画工装图' }
              ]
            })
            assert(
              groundRes.strippedCommunicationConfirmations === 2 &&
                groundRes.candidate.communicationConfirmations?.length === 1 &&
                groundRes.candidate.gaps.some((g) => g.includes('站内沟通补证')),
              'grounding must strip empty/PII-only fabrications and append gap notice'
            )

            // 3. Persist PII-containing confirmation + normal confirmation via recruit_round_save_review
            await host.toolRegistry.invokeTool('recruit_round_save_review', {
              platform: 'boss',
              roundId: 'boss-eval433-r2',
              jobContext: { key: 'job-2', title: '工艺工程师' },
              candidates: [
                {
                  uid: 'boss-433-02',
                  name: '合成脱敏测试',
                  decision: 'recommend',
                  score: 85,
                  summary: '技能匹配',
                  evidence: [],
                  gaps: [],
                  draftReason: '推荐',
                  communicationConfirmations: [
                    {
                      topic: 'salary',
                      label: '薪资与联系',
                      conclusion: '期望13K，手机13987654321，邮箱hrtest@example.com',
                      candidateQuote: '我期望13K，微信wx_priv998877，身份证340102199402021234，随时可聊'
                    },
                    {
                      topic: 'availability',
                      label: '到岗时间',
                      conclusion: '月底可入职',
                      candidateQuote: '月底办完交接就能入职'
                    }
                  ],
                  handoffProfile: {
                    contactStatus: '已收原件，电话13987654321'
                  }
                }
              ]
            })

            const workbenchDir = host.configStore.getWorkbenchDir()
            const indexRaw = await fs.readFile(path.join(workbenchDir, 'talent-pool', 'index.json'), 'utf8')
            const detail = await host.talentPoolStore.getTalentPoolCandidate('boss-433-02', 'boss')
            const profileRaw = JSON.stringify(detail?.profile ?? {})

            for (const leak of ['13987654321', 'hrtest@example.com', 'wx_priv998877', '340102199402021234']) {
              assert(!indexRaw.includes(leak), `index.json leaked PII: ${leak}`)
              assert(!profileRaw.includes(leak), `profile.json leaked PII: ${leak}`)
            }
            assert(
              indexRaw.includes('[已脱敏手机号]') &&
                profileRaw.includes('[已脱敏邮箱]') &&
                profileRaw.includes('[已脱敏微信号]') &&
                profileRaw.includes('[已脱敏证件号]'),
              'redaction tokens must appear in sanitized persistence'
            )
            return '空原话 Zod 硬拒+grounding 剔除，4 类联系方式全脱敏，index.json 与 profile.json 零明文 PII'
          } finally {
            host.dispose()
          }
        })
    )
  )

  // E-433-03: All 3 Zhiyu push channels carry full profile + reason and zero chatContacts
  cases.push(
    await runCase(
      'E-433-03',
      '三通道推送全携带 profile + reason（HTTP 手动推 / Bot 推 / 宿主机自动推全一致且零 chatContacts）',
      async () =>
        withTempDir(async (dir) => {
          const uploadedBatches: Array<Record<string, unknown>> = []
          let seq = 0
          const host = createRecruitingHostPlugin({
            hrWorkspace: dir,
            platformStateRoot: path.join(dir, 'state'),
            secretStoreOptions: { mode: 'memory' },
            cliExecutor: async () => ({ exitCode: 0, stdout: '{"ok":true,"data":{}}', stderr: '' }),
            fetchImpl: async (input, init) => {
              const url = String(input)
              const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {}
              if (url.endsWith('/api/skill/call')) {
                const tool = String(body.tool ?? '')
                const args = (body.arguments ?? {}) as Record<string, unknown>
                if (tool === 'screening_upload_material') {
                  return jsonResponse({ structuredContent: { materialId: `mat-433-${seq + 1}` } })
                }
                if (tool === 'screening_upload_batch') {
                  seq += 1
                  uploadedBatches.push(args)
                  return jsonResponse({ structuredContent: { batch: { batchId: `batch-433-${seq}` } } })
                }
                if (tool === 'screening_search_reviewers') {
                  return jsonResponse({
                    structuredContent: {
                      reviewers: [
                        { userId: 'rev-433-1', name: '李总监', department: '制造中心', title: '总监', employeeNo: 'M101' }
                      ]
                    }
                  })
                }
              }
              return jsonResponse({}, 404)
            }
          })
          try {
            await host.secretStore.setZhiyuCredential({
              origin: 'https://zhiyu.ciqtek.com',
              token: 'sk_eval_433_03',
              userId: 'hr-eval-433',
              userName: '合成HR',
              agentId: 'agent-eval-433',
              role: 'member',
              expiresAt: new Date(Date.now() + 86_400_000).toISOString()
            })

            const prepareCandidate = async (uid: string, name: string) => {
              await host.talentPoolStore.archiveOriginalResumeFromPayload(
                {
                  candidateId: uid,
                  name,
                  city: '合肥',
                  workYears: '5年',
                  workExperiences: [
                    {
                      company: '合成精密制造',
                      title: '工艺工程师',
                      period: '2021-至今',
                      duty: '负责五轴加工与首件调试'
                    }
                  ]
                },
                {
                  platform: 'boss',
                  candidateRef: uid,
                  jobId: 'job-eval433-3',
                  jobTitle: '机电工艺工程师'
                }
              )
              await host.toolRegistry.invokeTool('recruit_round_save_review', {
                platform: 'boss',
                roundId: `round-${uid}`,
                jobContext: { key: 'job-eval433-3', title: '机电工艺工程师' },
                candidates: [
                  {
                    uid,
                    name,
                    decision: 'recommend',
                    score: 89,
                    summary: '五轴工艺匹配',
                    evidence: [],
                    gaps: ['需核验图纸公差标准'],
                    draftReason: '产线匹配度高',
                    communicationConfirmations: [
                      {
                        topic: 'certificate',
                        label: '叉车操作证',
                        conclusion: '持有N1叉车证',
                        candidateQuote: '我有有效N1叉车证，随时能上岗操作'
                      }
                    ],
                    handoffProfile: {
                      employment: '在职-月内到岗',
                      salary: '13-15K',
                      availability: '两周内'
                    }
                  }
                ]
              })
              const pdf = await createSamplePdf(dir, `${uid}.pdf`, `Original PDF ${uid}`)
              await host.talentPoolStore.archiveVerifiedOriginalAttachment({
                platform: 'boss',
                uid,
                name,
                jobKey: 'job-eval433-3',
                jobTitle: '机电工艺工程师',
                roundId: `round-${uid}`,
                localPath: pdf.filePath,
                sha256: pdf.sha256,
                filename: `${uid}.pdf`,
                capturedAt: new Date().toISOString()
              })
            }

            // 1. HTTP manual push
            await prepareCandidate('u-http', '候选人HTTP')
            await host.zhiyuPushService.executePushForHttp({
              platform: 'boss',
              candidateUids: ['u-http'],
              reviewerIds: ['rev-433-1'],
              jobTitle: '机电工艺工程师',
              confirmedByUser: true
            })

            // 2. Bot recruit_zhiyu_push
            await prepareCandidate('u-bot', '候选人BOT')
            const botRes = (await host.toolRegistry.invokeTool('recruit_zhiyu_push', {
              platform: 'boss',
              roundId: 'round-u-bot',
              candidateUids: ['u-bot'],
              reviewerIds: ['rev-433-1'],
              execute: true,
              confirmedByUser: true
            })) as { ok: boolean; mode: string }
            assert(
              botRes.ok === true && botRes.mode === 'pushed',
              `bot push must execute, got ${JSON.stringify(botRes)}`
            )

            // 3. Host finalized Auto push
            await host.jobPromptStore.upsert({
              platform: 'boss',
              jobId: 'job-eval433-3',
              jobTitle: '机电工艺工程师',
              prompt: '机电工艺与五轴加工',
              calibrationStatus: 'calibrated',
              autoPushConfig: {
                enabled: true,
                enabledAt: new Date(Date.now() - 10_000).toISOString(),
                reviewerIds: ['rev-433-1'],
                reviewerProfiles: [
                  { userId: 'rev-433-1', name: '李总监', department: '制造中心', title: '总监', employeeNo: 'M101' }
                ]
              }
            })
            await prepareCandidate('u-auto', '候选人AUTO')
            const autoRes = await host.autoZhiyuPushService.maybeAutoPushCandidate({
              platform: 'boss',
              uid: 'u-auto',
              jobKey: 'job-eval433-3',
              jobTitle: '机电工艺工程师',
              roundId: 'round-u-auto',
              trigger: 'review_saved'
            })
            assert(autoRes.status === 'succeeded', `auto push must succeed, got ${autoRes.status}`)

            assert(uploadedBatches.length === 3, `expected 3 batch uploads, got ${uploadedBatches.length}`)
            for (const [idx, call] of uploadedBatches.entries()) {
              const batch = call.batch as {
                candidates: Array<{
                  reason: string
                  profile?: Record<string, unknown>
                }>
              }
              const c = batch.candidates[0]!
              assert(!('chatContacts' in c), `channel ${idx + 1} must never contain chatContacts`)
              assert(
                c.reason.includes(COMMUNICATION_CONFIRMATIONS_REASON_HEADER),
                `channel ${idx + 1} reason must include confirmation block`
              )
              const prof = c.profile
              assert(Boolean(prof), `channel ${idx + 1} must include profile`)
              assert(
                prof!.salary === '13-15K' &&
                  prof!.availability === '两周内' &&
                  prof!.employment === '在职-月内到岗',
                `channel ${idx + 1} profile handoff fields mismatch`
              )
              assert(
                Array.isArray(prof!.unknowns) && (prof!.unknowns as string[])[0] === '需核验图纸公差标准',
                `channel ${idx + 1} profile unknowns missing`
              )
              const comms = prof!.communicationConfirmations as CommunicationConfirmation[] | undefined
              assert(
                Array.isArray(comms) && comms.length === 1 && comms[0]!.label === '叉车操作证',
                `channel ${idx + 1} profile communicationConfirmations missing`
              )
            }
            return 'HTTP 手动推 / Bot recruit_zhiyu_push / 宿主机自动推 3 条通道均携带完整 profile + reason 且零 chatContacts'
          } finally {
            host.dispose()
          }
        })
    )
  )

  // E-433-04: 10,000-char extreme budget with 6 confirmations + cross-job + Zhilian official export PDF
  cases.push(
    await runCase(
      'E-433-04',
      '10,000 字极限预算与标签零截断（9800字正文 + 6条补证 + 跨岗 + 智联官方导出 PDF）',
      async () =>
        withTempDir(async (dir) => {
          let capturedReason = ''
          const host = createRecruitingHostPlugin({
            hrWorkspace: dir,
            platformStateRoot: path.join(dir, 'state'),
            secretStoreOptions: { mode: 'memory' },
            cliExecutor: async () => ({ exitCode: 0, stdout: '{"ok":true,"data":{}}', stderr: '' }),
            fetchImpl: async (input, init) => {
              const url = String(input)
              const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {}
              if (url.endsWith('/api/skill/call')) {
                const tool = String(body.tool ?? '')
                const args = (body.arguments ?? {}) as Record<string, unknown>
                if (tool === 'screening_upload_material') {
                  return jsonResponse({ structuredContent: { materialId: 'mat-zl-export-1' } })
                }
                if (tool === 'screening_upload_batch') {
                  const batch = args.batch as { candidates: Array<{ reason: string }> }
                  capturedReason = batch.candidates[0]?.reason ?? ''
                  return jsonResponse({ structuredContent: { batch: { batchId: 'batch-zl-433-04' } } })
                }
              }
              return jsonResponse({}, 404)
            }
          })
          try {
            await host.secretStore.setZhiyuCredential({
              origin: 'https://zhiyu.ciqtek.com',
              token: 'sk_eval_433_04',
              userId: 'hr-eval-433',
              userName: '合成HR',
              agentId: 'agent-eval-433',
              role: 'member',
              expiresAt: new Date(Date.now() + 86_400_000).toISOString()
            })

            const confirmations: CommunicationConfirmation[] = [
              { topic: 'certificate', label: '叉车证', conclusion: '持有有效N1叉车操作证', candidateQuote: '我有N1叉车证且在有效期内' },
              { topic: 'experience', label: '五轴编程', conclusion: '三年五轴编程调试', candidateQuote: '近三年负责五轴编程与首件' },
              { topic: 'skill', label: 'CAD制图', conclusion: '熟练使用SolidWorks和AutoCAD', candidateQuote: '日常画图都用SolidWorks' },
              { topic: 'salary', label: '薪资期望', conclusion: '期望税前12-14K', candidateQuote: '期望12到14K左右' },
              { topic: 'availability', label: '到岗周期', conclusion: '两周内可入职', candidateQuote: '提离职后两周内可到岗' },
              { topic: 'location', label: '合肥意向', conclusion: '长期在合肥发展', candidateQuote: '计划长期在合肥定居工作' }
            ]

            await host.toolRegistry.invokeTool('recruit_round_save_review', {
              platform: 'zhilian',
              roundId: 'zl-eval433-04',
              jobContext: { key: 'zl-job-old', title: '机械工艺员' },
              candidates: [
                {
                  uid: 'zl-433-04',
                  name: '合成智联超长候选人',
                  decision: 'recommend',
                  score: 87,
                  summary: '超长理由压测',
                  evidence: [],
                  gaps: [],
                  draftReason: '深度匹配说明。'.repeat(1400), // 9,800 chars
                  communicationConfirmations: confirmations
                }
              ]
            })

            const exportPdf = await createSamplePdf(dir, '智联官方导出-合成候选人.pdf', 'Zhilian Official Export PDF')
            await host.talentPoolStore.archiveOnlineResumeExport({
              platform: 'zhilian',
              uid: 'zl-433-04',
              format: 'pdf',
              localPath: exportPdf.filePath,
              sha256: exportPdf.sha256,
              filename: '智联官方导出-合成候选人.pdf',
              source: 'zhilian_official_save_local'
            })

            await host.zhiyuPushService.executePushForHttp({
              platform: 'zhilian',
              roundId: 'zl-eval433-04',
              candidateUids: ['zl-433-04'],
              reviewerIds: ['rev-433-1'],
              jobTitle: '机械工艺员',
              recommendedJobTitle: '高级CNC工艺工程师',
              confirmedByUser: true
            })

            assert(
              capturedReason.length > 0 && capturedReason.length <= 10_000,
              `finalReason length must be <= 10000, got ${capturedReason.length}`
            )
            assert(
              capturedReason.includes(COMMUNICATION_CONFIRMATIONS_REASON_HEADER),
              'finalReason must preserve confirmation block header'
            )
            assert(
              capturedReason.includes('【跨岗来源：') && capturedReason.includes('高级CNC工艺工程师'),
              'finalReason must preserve full crossJobSuffix without truncation'
            )
            assert(
              capturedReason.includes(ZHILIAN_OFFICIAL_EXPORT_REASON_TAG),
              'finalReason must preserve ZHILIAN_OFFICIAL_EXPORT_REASON_TAG without truncation'
            )
            return `9800字正文+6条补证+跨岗+智联官方导出合成后长度 ${capturedReason.length}<=10000，三段后缀 100% 零截断`
          } finally {
            host.dispose()
          }
        })
    )
  )

  // E-433-05: @zp conversational recording & untouched guard-policy.ts isolation
  cases.push(
    await runCase(
      'E-433-05',
      '@zp 对话补录与隔离零退化（@zp 主会话成功落盘；@boss/@xs/外部钉钉/定时/汇报回合均被原生硬拒）',
      async () =>
        withTempDir(async (dir) => {
          const host = createRecruitingHostPlugin({
            hrWorkspace: dir,
            platformStateRoot: path.join(dir, 'state'),
            secretStoreOptions: { mode: 'memory' },
            cliExecutor: async () => ({ exitCode: 0, stdout: '{"ok":true,"data":{}}', stderr: '' })
          })
          try {
            await host.toolRegistry.invokeTool('recruit_round_save_review', {
              platform: 'boss',
              roundId: 'boss-eval433-05',
              jobContext: { key: 'job-5', title: '设备装调工程师' },
              candidates: [
                {
                  uid: 'boss-433-05',
                  name: '合成候选人五',
                  decision: 'review',
                  score: 79,
                  summary: '待补充现场沟通信息',
                  evidence: [],
                  gaps: ['缺少电工证信息'],
                  draftReason: '需核实资格证'
                }
              ]
            })

            const payload = {
              action: 'record_communication_confirmations',
              uid: 'boss-433-05',
              platform: 'boss',
              communicationConfirmations: [
                {
                  topic: 'certificate',
                  label: '低压电工证',
                  conclusion: '持有有效应急管理局低压电工证',
                  candidateQuote: '我有低压电工操作证，明年才到期'
                }
              ],
              handoffProfile: {
                availability: '一周内到岗'
              }
            }

            // 5 forbidden caller/turn contexts MUST all be blocked by untouched guard-policy.ts
            let blockedCount = 0
            for (const opts of [
              { callerBotHandle: 'boss' },
              { callerBotHandle: 'xs' },
              { callerBotHandle: 'zp', isDingTalkHmSession: true },
              { callerBotHandle: 'zp', isAutomatedTurn: true, automatedTurnSource: 'schedule' as const },
              { callerBotHandle: 'zp', isAutomatedTurn: true, automatedTurnSource: 'agent-message' as const }
            ]) {
              try {
                await host.toolRegistry.invokeTool('recruit_calibration_manage', payload, opts)
              } catch {
                blockedCount += 1
              }
            }
            assert(blockedCount === 5, `expected 5 guard blocks, got ${blockedCount}`)

            // @zp direct HR turn succeeds and persists monotonically
            const okRes = (await host.toolRegistry.invokeTool('recruit_calibration_manage', payload, {
              callerBotHandle: 'zp'
            })) as { ok: boolean; updatedCount: number }
            assert(okRes.ok && okRes.updatedCount === 1, '@zp direct turn must succeed')

            const detail = await host.talentPoolStore.getTalentPoolCandidate('boss-433-05', 'boss')
            assert(
              detail?.profile.communicationConfirmations?.[0]?.label === '低压电工证' &&
                detail.profile.handoffProfile?.availability === '一周内到岗',
              'recorded confirmation & handoffProfile must persist in TalentPoolStore'
            )
            return '@zp 主会话成功补录落盘，@boss/@xs/外部钉钉/定时/汇报 5 类越权场景 100% 被未改动 guard-policy.ts 硬拒'
          } finally {
            host.dispose()
          }
        })
    )
  )

  // E-433-06: Redlines & zero-drift invariants (59/59 tools, 59/59 @xs deny, Liepin/51job/Beisen zero-touch, XSS-safe info UI)
  cases.push(
    await runCase(
      'E-433-06',
      '红线与零漂移总检（59/59 工具、59/59 @xs deny、非猎聘边界与冷蓝纯文本 UI）',
      async () =>
        withTempDir(async (dir) => {
          const host = createRecruitingHostPlugin({
            hrWorkspace: dir,
            platformStateRoot: path.join(dir, 'state'),
            secretStoreOptions: { mode: 'memory' },
            cliExecutor: async () => ({ exitCode: 0, stdout: '{"ok":true,"data":{}}', stderr: '' })
          })
          try {
            const dshMod = createFallbackDshToolsModule()
            const specs = buildRecruitingDshToolSpecs(host, dshMod.ToolArgsError)
            assert(specs.length === 59, `expected 59 native tools, got ${specs.length}`)
            assert(ALL_RECRUITING_TOOL_NAMES.length === 59, `expected 59 @xs deny names, got ${ALL_RECRUITING_TOOL_NAMES.length}`)
            const specSet = new Set(specs.map((s) => s.name))
            assert(
              ALL_RECRUITING_TOOL_NAMES.every((name) => specSet.has(name)),
              '@xs tools.deny must cover 59/59 native tools'
            )

            // Verify presets/bots-team.json touches ONLY @zp/@boss/@zhilian, zero leak into @liepin/@job51/@beisen
            const botsTeam = JSON.parse(
              await fs.readFile(path.join(REPO_ROOT, 'presets', 'bots-team.json'), 'utf8')
            ) as {
              primary: { handle: string; persona: string }
              specialists: Array<{ handle: string; specificRules: string }>
            }
            assert(
              botsTeam.primary.persona.includes('record_communication_confirmations'),
              '@zp persona must document record_communication_confirmations'
            )
            const findSpec = (h: string) => botsTeam.specialists.find((s) => s.handle === h)
            assert(
              Boolean(findSpec('boss')?.specificRules.includes('communicationConfirmations')),
              '@boss must document communicationConfirmations'
            )
            assert(
              Boolean(findSpec('zhilian')?.specificRules.includes('communicationConfirmations')),
              '@zhilian must document communicationConfirmations'
            )
            for (const untouched of ['liepin', 'job51', 'beisen']) {
              assert(
                !findSpec(untouched)?.specificRules.includes('communicationConfirmations'),
                `@${untouched} must remain strictly untouched`
              )
            }

            // Verify desktop UI renders cool-blue info section with ZERO dangerouslySetInnerHTML
            const workbenchSrc = await fs.readFile(
              path.join(PACKAGE_ROOT, 'src', 'client', 'components', 'ReviewWorkbench.tsx'),
              'utf8'
            )
            assert(
              workbenchSrc.includes('er-comm-section') &&
                workbenchSrc.includes('站内沟通补充确认（非简历原文）') &&
                !workbenchSrc.includes('dangerouslySetInnerHTML'),
              'ReviewWorkbench must render XSS-safe cool-blue communication confirmations section'
            )
            return '59/59 工具与 @xs deny 守恒，@liepin/@job51/@beisen 零触碰，桌面校准台冷蓝纯文本渲染零 XSS'
          } finally {
            host.dispose()
          }
        })
    )
  )

  const passed = cases.filter((c) => c.passed).length
  const failed = cases.length - passed
  const totalDurationMs = cases.reduce((sum, c) => sum + c.durationMs, 0)
  return {
    suite: '@ciqtek/dsh-plugin-recruiting Item #433 Golden Eval (E-433-01~06)',
    timestamp: new Date().toISOString(),
    total: cases.length,
    passed,
    failed,
    totalDurationMs,
    cases
  }
}

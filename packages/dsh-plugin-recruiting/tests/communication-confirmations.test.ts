import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { enforceCandidateGrounding } from '../src/host/grounding.js'
import { createRecruitingHostPlugin } from '../src/host/index.js'
import {
  COMMUNICATION_CONFIRMATIONS_REASON_HEADER,
  ZHILIAN_OFFICIAL_EXPORT_REASON_TAG,
  buildZhiyuCandidateProfile,
  composeFinalReasonWithConfirmations
} from '../src/host/services/zhiyu-client.js'
import {
  MAX_COMMUNICATION_CONFIRMATIONS,
  mergeCandidateHandoffProfile,
  mergeCommunicationConfirmations,
  sanitizeCandidateHandoffProfile,
  sanitizeCommunicationConfirmations,
  sanitizeCommunicationConfirmationsDetailed,
  sanitizeCommunicationText
} from '../src/shared/communication-confirmations.js'
import {
  candidateHandoffProfileSchema,
  communicationConfirmationSchema
} from '../src/shared/schemas.js'
import type { CommunicationConfirmation, ReviewCandidate } from '../src/shared/types.js'

const tempDirs: string[] = []

async function makeTempDir(prefix = 'dsh-433-test-'): Promise<string> {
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

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json' }
  })
}

async function writeSamplePdf(dir: string, filename: string, tag: string) {
  const filePath = path.join(dir, filename)
  const content = Buffer.from(`%PDF-1.7\n% ${tag}\n%%EOF\n`, 'utf8')
  await fs.writeFile(filePath, content)
  const sha256 = createHash('sha256').update(content).digest('hex')
  return { filePath, sha256, sizeBytes: content.byteLength }
}

function makeBaseCandidate(overrides: Partial<ReviewCandidate> = {}): ReviewCandidate {
  return {
    uid: 'boss-cand-433-1',
    name: '合成候选人甲',
    platform: 'boss',
    decision: 'recommend',
    score: 88,
    summary: '机电加工背景，熟悉CNC操机',
    evidence: [{ claim: 'CNC加工经验', sourceQuote: '负责数控CNC立式加工中心操作' }],
    gaps: ['需核验五轴编程独立负责度'],
    draftReason: '候选人产线背景扎实',
    rawResumeText: '某机电科技 2020-2025 负责数控CNC立式加工中心操作 大学本科 6年工作经验',
    education: '某工学院 · 机电一体化 · 本科',
    experienceYears: '6年',
    city: '合肥',
    currentTitle: 'CNC工艺工程师',
    company: '某机电科技',
    salary: '11-13K',
    attachment: {
      kind: 'none',
      verified: false,
      localPath: null,
      sha256: null,
      filename: null
    },
    pushState: {
      status: 'not_pushed',
      requestId: null,
      batchId: null
    },
    ...overrides
  }
}

describe('Item #433 shared communication-confirmations contract & sanitizer', () => {
  it('validates strict Zod schema and rejects missing or 1-char candidateQuote', () => {
    const valid = communicationConfirmationSchema.safeParse({
      topic: 'certificate',
      label: '叉车操作证',
      conclusion: '持有有效特种设备N1叉车证',
      candidateQuote: '我有特种设备叉车证N1，去年刚复审过',
      verifiedAt: '2026-12-18',
      platform: 'boss'
    })
    expect(valid.success).toBe(true)

    const emptyQuote = communicationConfirmationSchema.safeParse({
      topic: 'certificate',
      label: '叉车操作证',
      conclusion: '有叉车证',
      candidateQuote: '   '
    })
    expect(emptyQuote.success).toBe(false)

    const oneCharQuote = communicationConfirmationSchema.safeParse({
      topic: 'certificate',
      label: '叉车操作证',
      conclusion: '有叉车证',
      candidateQuote: '有'
    })
    expect(oneCharQuote.success).toBe(false)

    const badTopic = communicationConfirmationSchema.safeParse({
      topic: 'unknown_topic',
      label: '其他',
      conclusion: '有效结论',
      candidateQuote: '候选人原话内容'
    })
    expect(badTopic.success).toBe(false)

    expect(
      candidateHandoffProfileSchema.safeParse({
        employment: '在职-考虑机会',
        salary: '12-14K',
        availability: '两周内到岗',
        location: '合肥',
        tags: ['有叉车证', '五轴实操']
      }).success
    ).toBe(true)
  })

  it('redacts phone, email, 18-digit ID, WeChat, strips control chars, drops <2 meaningful residual, deduplicates <=12', () => {
    const redacted = sanitizeCommunicationText(
      '期望12K\u0000，手机 +86 138-1234-5678，邮箱 test.user@example.com，证件 34010219950101123X，微信：wx_demo123456',
      300
    )
    expect(redacted).not.toContain('138-1234-5678')
    expect(redacted).not.toContain('test.user@example.com')
    expect(redacted).not.toContain('34010219950101123X')
    expect(redacted).not.toContain('wx_demo123456')
    expect(redacted).not.toContain('\u0000')
    expect(redacted).toContain('[已脱敏手机号]')
    expect(redacted).toContain('[已脱敏邮箱]')
    expect(redacted).toContain('[已脱敏证件号]')
    expect(redacted).toContain('[已脱敏微信号]')

    const detailed = sanitizeCommunicationConfirmationsDetailed([
      // Only a phone number in candidateQuote -> stripped!
      {
        topic: 'other',
        label: '仅手机号',
        conclusion: '留下联系方式',
        candidateQuote: '13812345678'
      },
      // Only 1 meaningful char in conclusion after redaction -> stripped!
      {
        topic: 'salary',
        label: '薪资',
        conclusion: '好 test@example.com',
        candidateQuote: '期望税前13K左右'
      },
      // Valid with PII redacted and >= 2 meaningful chars preserved
      {
        topic: 'salary',
        label: '期望薪资',
        conclusion: '期望12-14K，联系13900001111',
        candidateQuote: '我希望税前12到14K，微信wx_candidate99随时联系'
      },
      // Duplicate (topic, normalizedLabel) updates prior entry
      {
        topic: 'salary',
        label: ' 期望 薪资 ',
        conclusion: '更新期望13-15K',
        candidateQuote: '刚和家人商量期望13到15K'
      }
    ])
    expect(detailed.strippedCount).toBe(2)
    expect(detailed.items).toHaveLength(1)
    expect(detailed.items[0]!.conclusion).toBe('更新期望13-15K')
    expect(detailed.items[0]!.candidateQuote).toBe('刚和家人商量期望13到15K')

    // Capped at MAX_COMMUNICATION_CONFIRMATIONS (12)
    const many = Array.from({ length: 16 }, (_, idx) => ({
      topic: 'skill' as const,
      label: `技能项${idx + 1}`,
      conclusion: `熟练掌握工艺模块${idx + 1}`,
      candidateQuote: `我实际独立做过工艺模块${idx + 1}三年`
    }))
    const capped = sanitizeCommunicationConfirmations(many)
    expect(capped).toHaveLength(MAX_COMMUNICATION_CONFIRMATIONS)
  })

  it('monotonically merges communicationConfirmations and handoffProfile without wiping prior values', () => {
    const existing: CommunicationConfirmation[] = [
      {
        topic: 'certificate',
        label: '叉车证',
        conclusion: '持有N1叉车证',
        candidateQuote: '我有N1叉车证，已复审',
        platform: 'boss'
      },
      {
        topic: 'salary',
        label: '期望薪资',
        conclusion: '期望12K',
        candidateQuote: '期望税前12K',
        platform: 'boss'
      }
    ]
    // Empty/undefined incoming preserves existing 100%
    expect(mergeCommunicationConfirmations(existing, undefined)).toHaveLength(2)
    expect(mergeCommunicationConfirmations(existing, [])).toHaveLength(2)

    // Incremental update merges new key and updates matching key while keeping platform
    const merged = mergeCommunicationConfirmations(existing, [
      {
        topic: 'salary',
        label: '期望薪资',
        conclusion: '期望12-14K',
        candidateQuote: '期望税前12到14K都可以聊'
      },
      {
        topic: 'availability',
        label: '到岗时间',
        conclusion: '两周内可入职',
        candidateQuote: '办离职手续两周内能到岗'
      }
    ])
    expect(merged).toHaveLength(3)
    expect(merged[0]!.label).toBe('叉车证')
    expect(merged[1]!.conclusion).toBe('期望12-14K')
    expect(merged[1]!.platform).toBe('boss')
    expect(merged[2]!.label).toBe('到岗时间')

    // Handoff profile monotonic merge ignores placeholder '未确认'
    const handoff = mergeCandidateHandoffProfile(
      { employment: '在职-考虑机会', salary: '12-14K', tags: ['叉车证'] },
      { employment: '未确认', availability: '两周内', tags: ['五轴编程'] }
    )
    expect(handoff).toEqual({
      employment: '在职-考虑机会',
      salary: '12-14K',
      availability: '两周内',
      tags: ['叉车证', '五轴编程']
    })

    // Handoff sanitizer redacts PII
    const cleanHandoff = sanitizeCandidateHandoffProfile({
      contactStatus: '已发附件，手机13812345678'
    })
    expect(cleanHandoff?.contactStatus).toBe('已发附件，手机[已脱敏手机号]')
  })
})

describe('Item #433 grounding isolation & monotonic preservation', () => {
  it('NEVER injects chat confirmations into resume grounding corpus and strips missing-quote fabrications', () => {
    const existing = makeBaseCandidate({
      communicationConfirmations: [
        {
          topic: 'certificate',
          label: '叉车操作证',
          conclusion: '持有N1叉车证',
          candidateQuote: '我有特种设备叉车证N1',
          platform: 'boss'
        }
      ],
      handoffProfile: {
        employment: '在职-考虑机会'
      }
    })

    // Incoming tries to put chat quote into resume `evidence`, omits existing confirmation,
    // and passes 1 fabricated empty-quote confirmation + 1 valid new confirmation
    const incoming = makeBaseCandidate({
      rawResumeText: '某机电科技 负责数控CNC立式加工中心操作',
      education: undefined,
      experienceYears: undefined,
      evidence: [
        { claim: 'CNC操机', sourceQuote: '负责数控CNC立式加工中心操作' },
        { claim: '伪装简历的聊天原话', sourceQuote: '我有特种设备叉车证N1' }
      ],
      communicationConfirmations: [
        {
          topic: 'skill',
          label: '编造项',
          conclusion: '会五轴',
          candidateQuote: ''
        },
        {
          topic: 'availability',
          label: '到岗周期',
          conclusion: '两周内可到岗',
          candidateQuote: '离职两周左右就能入职'
        }
      ],
      handoffProfile: {
        availability: '两周内到岗'
      }
    })

    const res = enforceCandidateGrounding(incoming, '要求985/211本科及以上，3年以上经验', existing)
    // Resume evidence quoting chat confirmation MUST still be stripped!
    expect(res.strippedQuotes).toBe(1)
    expect(res.candidate.evidence).toHaveLength(1)
    expect(res.candidate.evidence[0]!.claim).toBe('CNC操机')
    // Fabricated empty-quote confirmation stripped + gap recorded
    expect(res.strippedCommunicationConfirmations).toBe(1)
    expect(res.candidate.gaps.some((g) => g.includes('站内沟通补证'))).toBe(true)
    // Existing confirmation monotonically preserved + new valid confirmation merged
    expect(res.candidate.communicationConfirmations).toHaveLength(2)
    expect(res.candidate.communicationConfirmations!.map((c) => c.label)).toEqual([
      '叉车操作证',
      '到岗周期'
    ])
    expect(res.candidate.handoffProfile).toEqual({
      employment: '在职-考虑机会',
      availability: '两周内到岗'
    })
  })
})

describe('Item #433 TalentPoolStore, CalibrationManageService, CaptureBatchStore & all 3 Zhiyu push channels', () => {
  it('preserves confirmations across re-sync, stub merge, attachment archive, calibration_manage & zero PII in index.json', async () => {
    const dir = await makeTempDir('dsh-433-store-')
    const host = createRecruitingHostPlugin({
      hrWorkspace: dir,
      secretStoreOptions: { mode: 'memory' },
      cliExecutor: async () => ({ exitCode: 0, stdout: '{"ok":true,"data":{}}', stderr: '' })
    })

    try {
      // 1. Save review via recruit_round_save_review with 1 PII-containing confirmation + 1 normal
      const save1 = await host.toolRegistry.invokeTool('recruit_round_save_review', {
        platform: 'boss',
        roundId: 'boss-cnc-20261218',
        jobContext: { key: 'job-cnc', title: 'CNC工艺工程师', requirements: '数控加工经验' },
        candidates: [
          {
            uid: 'boss-u-100',
            name: '合成候选人乙',
            decision: 'recommend',
            score: 86,
            summary: '具备多年CNC操机经验',
            evidence: [],
            gaps: ['需核验五轴编程图纸复杂度'],
            draftReason: '产线实操匹配度高',
            communicationConfirmations: [
              {
                topic: 'certificate',
                label: '叉车操作证',
                conclusion: '持有N1叉车证，联系13812345678',
                candidateQuote: '我有叉车证N1，微信wx_secret888，邮箱secret@example.com'
              },
              {
                topic: 'experience',
                label: '五轴立加编程',
                conclusion: '近三年独立负责海德汉五轴编程与首件调试',
                candidateQuote: '简历只写了操机，近三年一直做海德汉五轴编程和首件'
              }
            ],
            handoffProfile: {
              employment: '在职-考虑机会',
              salary: '12-14K',
              availability: '两周内'
            }
          }
        ]
      })
      expect((save1 as { ok: boolean }).ok).toBe(true)

      // 2. Archive online resume (re-sync) & attachment -> confirmations must stay 100% intact
      await host.talentPoolStore.archiveOriginalResumeFromPayload(
        {
          candidateId: 'boss-u-100',
          name: '合成候选人乙',
          city: '合肥',
          workYears: '6年',
          workExperiences: [
            {
              company: '合成机电科技',
              title: 'CNC工艺员',
              period: '2021.03-至今',
              duty: '负责立式加工中心操机及夹具调试'
            }
          ]
        },
        {
          platform: 'boss',
          candidateRef: 'sec-u-100',
          jobId: 'job-cnc',
          jobTitle: 'CNC工艺工程师'
        }
      )

      const pdf = await writeSamplePdf(dir, '合成候选人乙.pdf', 'Candidate B Original PDF')
      await host.talentPoolStore.archiveVerifiedOriginalAttachment({
        platform: 'boss',
        uid: 'boss-u-100',
        name: '合成候选人乙',
        jobKey: 'job-cnc',
        jobTitle: 'CNC工艺工程师',
        roundId: 'boss-cnc-20261218',
        localPath: pdf.filePath,
        sha256: pdf.sha256,
        filename: '合成候选人乙.pdf'
      })

      // 3. Re-save review WITHOUT communicationConfirmations -> must NOT wipe existing
      await host.toolRegistry.invokeTool('recruit_round_save_review', {
        platform: 'boss',
        roundId: 'boss-cnc-20261218',
        jobContext: { key: 'job-cnc', title: 'CNC工艺工程师' },
        candidates: [
          {
            uid: 'boss-u-100',
            name: '合成候选人乙',
            decision: 'recommend',
            score: 89,
            summary: '复评确认高度匹配',
            evidence: [],
            gaps: ['需现场核验五轴编程复杂度'],
            draftReason: '二次复评通过'
          }
        ]
      })

      // 4. @zp adds one more confirmation via recruit_calibration_manage(record_communication_confirmations)
      const manageRes = (await host.toolRegistry.invokeTool(
        'recruit_calibration_manage',
        {
          action: 'record_communication_confirmations',
          uid: 'boss-u-100',
          platform: 'boss',
          communicationConfirmations: [
            {
              topic: 'location',
              label: '合肥意向',
              conclusion: '接受长期驻合肥工作',
              candidateQuote: '我老家就是安徽的，非常愿意回合肥稳定发展'
            }
          ],
          handoffProfile: {
            location: '合肥',
            tags: ['五轴实操', '叉车证N1']
          }
        },
        { callerBotHandle: 'zp' }
      )) as { ok: boolean; updatedCount: number }
      expect(manageRes.ok).toBe(true)
      expect(manageRes.updatedCount).toBe(1)

      // 5. Verify recruit_calibration_get & CaptureBatchStore both expose all 3 confirmations
      const calGet = (await host.toolRegistry.invokeTool('recruit_calibration_get', {
        uid: 'boss-u-100',
        platform: 'boss'
      })) as {
        ok: boolean
        items: Array<{
          candidate: {
            communicationConfirmations: CommunicationConfirmation[]
            handoffProfile: Record<string, unknown>
          }
        }>
      }
      expect(calGet.ok).toBe(true)
      const calCand = calGet.items[0]!.candidate
      expect(calCand.communicationConfirmations).toHaveLength(3)
      expect(calCand.communicationConfirmations.map((c) => c.label)).toEqual([
        '叉车操作证',
        '五轴立加编程',
        '合肥意向'
      ])
      expect(calCand.handoffProfile).toMatchObject({
        employment: '在职-考虑机会',
        salary: '12-14K',
        availability: '两周内',
        location: '合肥'
      })

      const batches = await host.captureBatchStore.listCaptureBatches({ includeAllArchived: true })
      const viewCand = batches.batches
        .flatMap((b) => b.candidates)
        .find((c) => c.uid === 'boss-u-100')
      expect(viewCand?.communicationConfirmations).toHaveLength(3)
      expect(viewCand?.handoffProfile?.location).toBe('合肥')

      // 6. Verify ZERO plaintext PII in index.json and profile.json
      const indexRaw = await fs.readFile(
        path.join(host.configStore.getWorkbenchDir(), 'talent-pool', 'index.json'),
        'utf8'
      )
      expect(indexRaw).not.toContain('13812345678')
      expect(indexRaw).not.toContain('wx_secret888')
      expect(indexRaw).not.toContain('secret@example.com')
      expect(indexRaw).toContain('[已脱敏手机号]')

      const detail = await host.talentPoolStore.getTalentPoolCandidate('boss-u-100', 'boss')
      expect(detail?.profile.communicationConfirmations).toHaveLength(3)
      const profileJson = JSON.stringify(detail?.profile)
      expect(profileJson).not.toContain('13812345678')
      expect(profileJson).not.toContain('wx_secret888')
      expect(profileJson).not.toContain('secret@example.com')
    } finally {
      host.dispose()
    }
  })

  it('merges confirmations across alias stub -> canonical profile and supports set_verdict + guard-policy isolation', async () => {
    const dir = await makeTempDir('dsh-433-stub-')
    const host = createRecruitingHostPlugin({
      hrWorkspace: dir,
      secretStoreOptions: { mode: 'memory' },
      cliExecutor: async () => ({ exitCode: 0, stdout: '{"ok":true,"data":{}}', stderr: '' })
    })
    try {
      // 1. Save review under non-canonical alias ref first
      await host.toolRegistry.invokeTool('recruit_round_save_review', {
        platform: 'boss',
        roundId: 'boss-stub-round',
        jobContext: { key: 'job-stub', title: '装调工程师' },
        candidates: [
          {
            uid: 'sec_alias_433',
            name: '合成别名候选人',
            decision: 'review',
            score: 76,
            summary: '初筛待核实',
            evidence: [],
            gaps: [],
            draftReason: '待核实',
            communicationConfirmations: [
              {
                topic: 'certificate',
                label: '电工证',
                conclusion: '持有高压电工证',
                candidateQuote: '我有高压电工证，一直在做装调'
              }
            ],
            handoffProfile: {
              employment: '已离职'
            }
          }
        ]
      })

      // 2. Archive online resume under canonical numeric uid linking candidateRef = sec_alias_433
      await host.talentPoolStore.archiveOriginalResumeFromPayload(
        {
          geekId: '987654321',
          name: '合成别名候选人',
          city: '合肥',
          workYears: '4年',
          workExperiences: [
            { company: '合成设备厂', title: '装调技师', period: '2022-至今', duty: '负责整机装配' }
          ]
        },
        {
          platform: 'boss',
          candidateRef: 'sec_alias_433',
          jobId: 'job-stub',
          jobTitle: '装调工程师'
        }
      )

      const mergedDetail = await host.talentPoolStore.getTalentPoolCandidate('987654321', 'boss')
      expect(mergedDetail?.profile.communicationConfirmations).toHaveLength(1)
      expect(mergedDetail?.profile.communicationConfirmations?.[0]?.label).toBe('电工证')
      expect(mergedDetail?.profile.handoffProfile?.employment).toBe('已离职')

      // 3. set_verdict with optional communicationConfirmations & handoffProfile via @zp
      const verdictRes = (await host.toolRegistry.invokeTool(
        'recruit_calibration_manage',
        {
          action: 'set_verdict',
          items: [
            {
              uid: '987654321',
              platform: 'boss',
              verdict: 'approved',
              note: '沟通后确认实操匹配',
              communicationConfirmations: [
                {
                  topic: 'availability',
                  label: '到岗时间',
                  conclusion: '随时可入职',
                  candidateQuote: '我现在已离职，下周就能报到'
                }
              ],
              handoffProfile: {
                availability: '随时到岗'
              }
            }
          ]
        },
        { callerBotHandle: 'zp' }
      )) as { ok: boolean; updatedCount: number }
      expect(verdictRes.ok).toBe(true)
      expect(verdictRes.updatedCount).toBe(1)

      const afterVerdict = await host.talentPoolStore.getTalentPoolCandidate('987654321', 'boss')
      expect(afterVerdict?.profile.communicationConfirmations).toHaveLength(2)
      expect(afterVerdict?.profile.handoffProfile).toEqual({
        employment: '已离职',
        availability: '随时到岗'
      })

      // 4. Verify untouched guard-policy blocks non-@zp / DingTalk HM / automated turns on record_communication_confirmations
      const recPayload = {
        action: 'record_communication_confirmations',
        uid: '987654321',
        platform: 'boss',
        communicationConfirmations: [
          {
            topic: 'salary',
            label: '期望薪资',
            conclusion: '期望11K',
            candidateQuote: '期望月薪11K左右'
          }
        ]
      }
      for (const opts of [
        { callerBotHandle: 'boss' },
        { callerBotHandle: 'xs' },
        { callerBotHandle: 'zp', isDingTalkHmSession: true },
        { callerBotHandle: 'zp', isAutomatedTurn: true, automatedTurnSource: 'schedule' as const }
      ]) {
        await expect(
          host.toolRegistry.invokeTool('recruit_calibration_manage', recPayload, opts)
        ).rejects.toThrow()
      }
    } finally {
      host.dispose()
    }
  })

  it('builds structured Zhiyu profile, idempotently composes <=10000 reason preserving suffixes, and ships via all 3 push channels', async () => {
    const dir = await makeTempDir('dsh-433-push-')

    // Pure helper checks first
    const sixConfirmations: CommunicationConfirmation[] = [
      {
        topic: 'certificate',
        label: '叉车操作证',
        conclusion: '持有有效N1叉车操作证',
        candidateQuote: '我有特种设备叉车证N1，去年复审过'
      },
      {
        topic: 'experience',
        label: '五轴编程',
        conclusion: '三年独立五轴立加编程与首件调试',
        candidateQuote: '近三年一直在做海德汉五轴编程和首件'
      },
      {
        topic: 'salary',
        label: '薪资预期',
        conclusion: '期望税前12-14K',
        candidateQuote: '期望税前12到14K左右'
      },
      {
        topic: 'availability',
        label: '入职周期',
        conclusion: '两周内可到岗',
        candidateQuote: '提离职两周左右就能入职'
      },
      {
        topic: 'employment',
        label: '在职状态',
        conclusion: '目前在职看机会',
        candidateQuote: '我现在在职，遇到合适机会随时走流程'
      },
      {
        topic: 'location',
        label: '工作城市',
        conclusion: '接受合肥长期发展',
        candidateQuote: '家里在合肥附近，打算长期在合肥定居'
      }
    ]

    const profile = buildZhiyuCandidateProfile(
      makeBaseCandidate({
        salary: undefined,
        city: undefined,
        communicationConfirmations: sixConfirmations,
        resumeBlocks: [
          {
            period: '2021.03-至今',
            org: '合成机电科技 · CNC主管',
            detail: '负责产线工艺优化与五轴首件'
          }
        ]
      }),
      'boss',
      'original_attachment'
    )
    expect(profile.salary).toBe('期望税前12-14K')
    expect(profile.availability).toBe('两周内可到岗')
    expect(profile.employment).toBe('目前在职看机会')
    expect(profile.city).toBe('接受合肥长期发展')
    expect(profile.timeline).toEqual([
      {
        period: '2021.03-至今',
        company: '合成机电科技',
        title: 'CNC主管',
        description: '负责产线工艺优化与五轴首件'
      }
    ])
    expect(profile.communicationConfirmations).toHaveLength(6)
    expect(profile.communicationConfirmations!.every((c) => c.platform === 'boss')).toBe(true)

    // 10,000-char ceiling + zero suffix truncation + idempotency
    const longBase = '核心匹配说明。'.repeat(1400) // 9800 chars
    const crossJobSuffix = ' 【跨岗来源：原智联「机械工艺员」岗位筛出，跨岗推荐至「CNC高级工程师」】'
    const exportTagSuffix = ` ${ZHILIAN_OFFICIAL_EXPORT_REASON_TAG}`
    const composed = composeFinalReasonWithConfirmations(longBase, sixConfirmations, {
      crossJobSuffix,
      exportTagSuffix,
      maxLen: 10_000
    })
    expect(composed.length).toBeLessThanOrEqual(10_000)
    expect(composed).toContain(COMMUNICATION_CONFIRMATIONS_REASON_HEADER)
    expect(composed).toContain(crossJobSuffix)
    expect(composed).toContain(ZHILIAN_OFFICIAL_EXPORT_REASON_TAG)
    // Idempotent second call must not duplicate confirmation block or suffixes
    const recomposed = composeFinalReasonWithConfirmations(composed, sixConfirmations, {
      crossJobSuffix,
      exportTagSuffix,
      maxLen: 10_000
    })
    expect(recomposed).toBe(composed)

    // End-to-end 3 push channels verification (HTTP manual, Bot push, Host auto push)
    const uploadedBatches: Array<Record<string, unknown>> = []
    let batchSeq = 0
    const host = createRecruitingHostPlugin({
      hrWorkspace: dir,
      secretStoreOptions: { mode: 'memory' },
      cliExecutor: async () => ({ exitCode: 0, stdout: '{"ok":true,"data":{}}', stderr: '' }),
      fetchImpl: async (input, init) => {
        const url = String(input)
        const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {}
        if (url.endsWith('/api/skill/call')) {
          const tool = String(body.tool ?? '')
          const args = (body.arguments ?? {}) as Record<string, unknown>
          if (tool === 'screening_upload_material') {
            return jsonResponse({ structuredContent: { materialId: `mat-${uploadedBatches.length + 1}` } })
          }
          if (tool === 'screening_upload_batch') {
            batchSeq += 1
            uploadedBatches.push(args)
            return jsonResponse({ structuredContent: { batch: { batchId: `zy-batch-${batchSeq}` } } })
          }
          if (tool === 'screening_search_reviewers') {
            return jsonResponse({
              structuredContent: {
                reviewers: [
                  {
                    userId: 'rev-oneid-1',
                    name: '张工',
                    department: '工艺研发部',
                    title: '经理',
                    employeeNo: 'E001'
                  }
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
        token: 'sk_test_433',
        userId: 'hr-433',
        userName: '测试HR',
        agentId: 'agent-433',
        role: 'member',
        expiresAt: new Date(Date.now() + 86_400_000).toISOString()
      })

      const seedCandidate = async (uid: string, name: string, archivedAt?: string) => {
        await host.talentPoolStore.archiveOriginalResumeFromPayload(
          {
            candidateId: uid,
            name,
            city: '合肥',
            workYears: '5年',
            workExperiences: [
              { company: '合成制造', title: 'CNC技术员', period: '2021-至今', duty: '立加编程调试' }
            ]
          },
          {
            platform: 'boss',
            candidateRef: uid,
            jobId: 'job-cnc-433',
            jobTitle: 'CNC工程师'
          }
        )
        await host.toolRegistry.invokeTool('recruit_round_save_review', {
          platform: 'boss',
          roundId: `boss-round-${uid}`,
          jobContext: { key: 'job-cnc-433', title: 'CNC工程师' },
          candidates: [
            {
              uid,
              name,
              decision: 'recommend',
              score: 90,
              summary: '核心经验高度匹配',
              evidence: [],
              gaps: ['需核验五轴编程独立性'],
              draftReason: '推荐进入业务筛选',
              communicationConfirmations: [
                {
                  topic: 'certificate',
                  label: '叉车操作证',
                  conclusion: '持有N1叉车证',
                  candidateQuote: '我有叉车证N1，去年刚复审'
                }
              ],
              handoffProfile: {
                employment: '在职-考虑机会',
                salary: '12-14K',
                availability: '两周内到岗'
              }
            }
          ]
        })
        const pdf = await writeSamplePdf(dir, `${uid}.pdf`, `PDF for ${uid}`)
        await host.talentPoolStore.archiveVerifiedOriginalAttachment({
          platform: 'boss',
          uid,
          name,
          jobKey: 'job-cnc-433',
          jobTitle: 'CNC工程师',
          roundId: `boss-round-${uid}`,
          localPath: pdf.filePath,
          sha256: pdf.sha256,
          filename: `${uid}.pdf`,
          capturedAt: archivedAt ?? new Date().toISOString()
        })
      }

      // Channel 1: HTTP manual push (no roundId -> existingIdx < 0 materialization!)
      await seedCandidate('cand-http', '合成候选人HTTP')
      await host.zhiyuPushService.executePushForHttp({
        platform: 'boss',
        candidateUids: ['cand-http'],
        reviewerIds: ['rev-oneid-1'],
        jobTitle: 'CNC工程师',
        confirmedByUser: true
      })

      // Channel 2: Bot push (with existing roundId -> existingIdx >= 0 materialization!)
      await seedCandidate('cand-bot', '合成候选人BOT')
      await host.zhiyuPushService.previewOrExecuteBotPush({
        platform: 'boss',
        roundId: 'boss-round-cand-bot',
        candidateUids: ['cand-bot'],
        reviewerIds: ['rev-oneid-1'],
        execute: true,
        confirmedByUser: true
      })

      // Channel 3: Host Auto push
      const enabledAt = new Date(Date.now() - 10_000).toISOString()
      await host.jobPromptStore.upsert({
        platform: 'boss',
        jobId: 'job-cnc-433',
        jobTitle: 'CNC工程师',
        prompt: '熟悉五轴编程与加工中心',
        calibrationStatus: 'calibrated',
        autoPushConfig: {
          enabled: true,
          enabledAt,
          reviewerIds: ['rev-oneid-1'],
          reviewerProfiles: [
            { userId: 'rev-oneid-1', name: '张工', department: '工艺研发部', title: '经理', employeeNo: 'E001' }
          ]
        }
      })
      await seedCandidate('cand-auto', '合成候选人AUTO', new Date().toISOString())
      const autoRes = await host.autoZhiyuPushService.maybeAutoPushCandidate({
        platform: 'boss',
        uid: 'cand-auto',
        jobKey: 'job-cnc-433',
        jobTitle: 'CNC工程师',
        roundId: 'boss-round-cand-auto',
        trigger: 'review_saved'
      })
      expect(autoRes.status).toBe('succeeded')

      expect(uploadedBatches).toHaveLength(3)
      for (const batchCall of uploadedBatches) {
        const batch = batchCall.batch as {
          reportMarkdown: string
          candidates: Array<{
            reason: string
            profile?: Record<string, unknown>
            chatContacts?: unknown
          }>
        }
        expect(batch.reportMarkdown).toContain('（含 1 项站内沟通补证）')
        const cand = batch.candidates[0]!
        expect('chatContacts' in cand).toBe(false)
        expect(cand.reason).toContain(COMMUNICATION_CONFIRMATIONS_REASON_HEADER)
        expect(cand.profile).toBeDefined()
        expect(cand.profile?.salary).toBe('12-14K')
        expect(cand.profile?.availability).toBe('两周内到岗')
        expect(cand.profile?.employment).toBe('在职-考虑机会')
        expect(cand.profile?.unknowns).toEqual(['需核验五轴编程独立性'])
        expect(Array.isArray(cand.profile?.timeline)).toBe(true)
        expect(
          (cand.profile?.communicationConfirmations as CommunicationConfirmation[])[0]?.label
        ).toBe('叉车操作证')
      }
    } finally {
      host.dispose()
    }
  })
})

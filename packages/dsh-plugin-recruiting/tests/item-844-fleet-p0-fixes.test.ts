import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  CANDIDATE_HARD_REDLINE_VIOLATION_CODE,
  ConfigStore,
  createRecruitingHostPlugin,
  evaluateCandidateGreetHardRedlines,
  evaluatePreSourcingCalibrationGate,
  extractCandidateHardFactsFromResume,
  INVALID_CHANNEL_JOB_ID_CODE,
  isStoredTicketOpen,
  isSyntheticCalibrationJobKey,
  JOB_PROMPT_DUPLICATE_CONFLICT_CODE,
  JOB_PROMPT_INCOMPLETE_BLOCKED_CODE,
  JOB_PROMPT_REQUIRED_BEFORE_SOURCING_CODE,
  JobPromptStore,
  RoundHygieneSupervisor,
  TalentPoolStore,
  ZhiyuPushService,
  parseJobPromptHardRedlines,
  type CandidateRedlineResumeInput,
  type PlatformId,
  type SaveReviewToolResult
} from '../src/host/index.js'
import { AutoZhiyuPushService } from '../src/host/services/auto-zhiyu-push-service.js'
import type { ZhiyuClient } from '../src/host/services/zhiyu-client.js'

const tempDirs: string[] = []

async function makeTempDir(prefix = 'item-844-'): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

async function writeJson(filePath: string, data: unknown): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true })
  await fs.writeFile(filePath, JSON.stringify(data, null, 2), 'utf8')
}

async function writeMinimalPdf(filePath: string, marker: string): Promise<string> {
  await fs.mkdir(path.dirname(filePath), { recursive: true })
  const buf = Buffer.from(
    `%PDF-1.4\n% ${marker}\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n`,
    'utf8'
  )
  await fs.writeFile(filePath, buf)
  return createHash('sha256').update(buf).digest('hex')
}

const COMPLETE_UNIFIED_PROMPT = [
  '【核心岗位要求】负责精密分析仪器及科研设备的大客户拓展、招投标推进与高校院所技术方案对接，具备 3 年以上高端科学仪器或医疗影像设备直销实战经验，能独立完成客户关系维护、技术交流组织与商务回款闭环。',
  '【加分背景】熟悉高校实验室、科研院所或三甲医院采购流程，有核磁共振、质谱、流式或精密电镜销售经验者优先考虑。',
  '【明确排除项】不考虑纯消费品/房产/快消销售；排除无仪器设备或工业B2B项目实战经历者；年满 39 岁一律拦截。'
].join('\n')

const COMPLETE_CONFLICTING_PROMPT = [
  '【核心岗位要求】负责全栈嵌入式软件驱动与实时操作系统（RTOS/Linux）底层开发，熟悉 C/C++、STM32、FPGA 通信协议与自动化测试框架，具备 5 年以上量产硬件配套固件架构设计与调试交付经验。',
  '【专业背景】计算机、自动化、电子信息或通信工程相关专业本科及以上学历，能独立主导代码审查与性能优化。',
  '【明确排除项】不考虑纯销售、纯市场或无底层 C/C++ 代码实战经验候选人；排除 2027 届在校实习生与应届毕业生。'
].join('\n')

const VALID_BOSS_ENCRYPT_JOB_ID = '1c8e31248215b4910n1939W6ElRW'
const VALID_BOSS_NUMERIC_JOB_ID = '482910384'

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
})

describe('Item #844 Fleet P0/P1 Fixes & Hardening', () => {
  describe('P0-1: round-hygiene-supervisor tickets.json ended/archivedAt parsing & topic_rotated', () => {
    it('classifies real DSH tickets.json records (no status field; ended object / ended:true / archivedAt) as closed, while ended:false / missing ended remain open', () => {
      expect(
        isStoredTicketOpen({
          id: 't-real-done',
          botId: 'b-boss',
          ended: { at: 1796726870699, by: 'worker', outcome: 'done' },
          archivedAt: 1796813426540
        })
      ).toBe(false)
      expect(
        isStoredTicketOpen({
          id: 't-real-stopped-no-archive',
          botId: 'b-boss',
          ended: { at: 1796726870699, by: 'user', outcome: 'stopped' }
        })
      ).toBe(false)
      expect(
        isStoredTicketOpen({
          id: 't-bool-ended-true',
          botId: 'b-boss',
          ended: true
        })
      ).toBe(false)
      expect(
        isStoredTicketOpen({
          id: 't-status-done',
          botId: 'b-boss',
          status: 'done'
        })
      ).toBe(false)
      expect(
        isStoredTicketOpen({
          id: 't-status-cancelled',
          botId: 'b-boss',
          status: 'cancelled'
        })
      ).toBe(false)
      expect(
        isStoredTicketOpen({
          id: 't-active-ended-false',
          botId: 'b-boss',
          ended: false
        })
      ).toBe(true)
      expect(
        isStoredTicketOpen({
          id: 't-active-no-ended-no-status',
          botId: 'b-boss',
          createdAt: 1798500000000
        })
      ).toBe(true)
    })

    it('rotates idle scheduled specialist topic and writes hygiene-audit.jsonl when tickets.json only contains ended tickets (no status field), and defers when an active ticket exists', async () => {
      const nowMs = 1_798_600_000_000
      const topicStartedAt = nowMs - 600_000
      const dir = await makeTempDir('item844-p0-1-')
      const botsDir = path.join(dir, 'bots')
      const workbenchDir = path.join(dir, 'workbench')
      const scheduleJsonPath = path.join(dir, 'schedule.json')

      await writeJson(path.join(botsDir, 'mobile.json'), { port: 17899, token: 'tok-844' })
      await writeJson(path.join(botsDir, 'bots.json'), {
        bots: [
          { id: 'b-boss', handle: 'boss', sessionId: 's-boss' },
          { id: 'b-zl', handle: 'zhilian', sessionId: 's-zl' }
        ]
      })
      await writeJson(path.join(botsDir, 'topics.json'), {
        bots: {
          'b-boss': {
            current: {
              sessionId: 's-boss',
              startedAt: topicStartedAt,
              lastActiveAt: nowMs - 120_000,
              lastPrompt: 110_000,
              tasks: 2
            }
          },
          'b-zl': {
            current: {
              sessionId: 's-zl',
              topicId: 'topic-zl-1',
              startedAt: topicStartedAt,
              lastActiveAt: nowMs - 120_000,
              lastPrompt: 110_000,
              tasks: 2
            }
          }
        }
      })
      // Real on-disk shape: ZERO `status` fields!
      // b-boss has ONLY historical ended tickets (both real DSH `ended: { at, by, outcome }` & boolean `ended: true`).
      // b-zl has 1 truly running ticket (`ended: false`, no `status`).
      await writeJson(path.join(botsDir, 'tickets.json'), {
        version: 1,
        tickets: [
          {
            id: 't-hist-1',
            botId: 'b-boss',
            sessionId: 'ticket-hist-1',
            ended: { at: nowMs - 3_600_000, by: 'worker', outcome: 'done' },
            archivedAt: nowMs - 1_800_000
          },
          {
            id: 't-hist-2',
            botId: 'b-boss',
            sessionId: 'ticket-hist-2',
            ended: true
          },
          {
            id: 't-running-zl',
            botId: 'b-zl',
            sessionId: 'ticket-running-zl',
            ended: false,
            createdAt: nowMs - 300_000
          }
        ],
        threads: {}
      })
      await writeJson(scheduleJsonPath, {
        tables: {
          tasks: {
            'sched-boss': {
              status: 'active',
              record: { title: 'BOSS 定时寻源', kind: 'interval' },
              target: { sessionId: 's-boss' }
            },
            'sched-zl': {
              status: 'active',
              record: { title: '智联定时寻源', kind: 'interval' },
              target: { sessionId: 's-zl' }
            }
          }
        }
      })

      const rotatedBotIds: string[] = []
      const sup = new RoundHygieneSupervisor({
        botsCacheDir: botsDir,
        scheduleJsonPath,
        workbenchDir,
        now: () => nowMs,
        fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
          const url = String(input)
          if (url.endsWith('/activity')) {
            return new Response(
              JSON.stringify({
                bots: {
                  'b-boss': { status: 'idle' },
                  'b-zl': { status: 'idle' }
                }
              }),
              { status: 200 }
            )
          }
          if (url.includes('topic/new')) {
            const body = JSON.parse(String(init?.body ?? '{}')) as { id?: string }
            if (body.id) rotatedBotIds.push(body.id)
            return new Response(JSON.stringify({ ok: true, sessionId: `new-${body.id}` }), {
              status: 200
            })
          }
          return new Response(JSON.stringify({ ok: true }), { status: 200 })
        }) as typeof globalThis.fetch
      })

      sup.recordScheduledDeliveryCompleted('b-boss', 's-boss', nowMs - 130_000, null, topicStartedAt)
      sup.recordScheduledDeliveryCompleted('b-zl', 's-zl', nowMs - 130_000, 'topic-zl-1', topicStartedAt)

      const entries = await sup.sweepTopicRotations()
      expect(entries).toHaveLength(1)
      expect(entries[0]).toMatchObject({
        action: 'topic_rotated',
        targetId: 'b-boss',
        platform: 'boss',
        ok: true
      })
      // @boss rotates cleanly despite historical ended tickets; @zhilian is strictly protected because ended:false!
      expect(rotatedBotIds).toEqual(['b-boss'])

      const auditRaw = await fs.readFile(
        path.join(workbenchDir, 'rounds', 'hygiene-audit.jsonl'),
        'utf8'
      )
      const auditLines = auditRaw
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as { action: string; targetId: string; ok: boolean })
      expect(auditLines.some((a) => a.action === 'topic_rotated' && a.targetId === 'b-boss' && a.ok)).toBe(true)

      // Live re-read guard: if an active ticket (`ended: false`) appears just before POST topic/new, rotation MUST defer!
      rotatedBotIds.length = 0
      let activityHits = 0
      const raceSup = new RoundHygieneSupervisor({
        botsCacheDir: botsDir,
        scheduleJsonPath,
        workbenchDir,
        now: () => nowMs,
        fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
          const url = String(input)
          if (url.endsWith('/activity')) {
            activityHits += 1
            if (activityHits === 1) {
              // Ticket becomes active after initial snapshot read, before live re-read before POST topic/new
              await writeJson(path.join(botsDir, 'tickets.json'), {
                version: 1,
                tickets: [{ id: 't-live-race', botId: 'b-boss', ended: false, createdAt: nowMs - 1000 }]
              })
            }
            return new Response(JSON.stringify({ bots: { 'b-boss': { status: 'idle' } } }), { status: 200 })
          }
          if (url.includes('topic/new')) {
            const body = JSON.parse(String(init?.body ?? '{}')) as { id?: string }
            if (body.id) rotatedBotIds.push(body.id)
          }
          return new Response(JSON.stringify({ ok: true }), { status: 200 })
        }) as typeof globalThis.fetch
      })
      raceSup.recordScheduledDeliveryCompleted('b-boss', 's-boss', nowMs - 130_000, null, topicStartedAt)
      expect(await raceSup.sweepTopicRotations()).toHaveLength(0)
      expect(rotatedBotIds).toEqual([])
    })
  })

  describe('P0-2: all:title:* jobId->jobTitle reverse lookup & zero-network INVALID_CHANNEL_JOB_ID guard', () => {
    it('allows all:title:* unified prompt when caller only passes real platform jobId / encryptJobId / linkedPlatformJobIds, while still blocking incomplete, conflicting, and cross-account jobs', async () => {
      const dir = await makeTempDir('item844-p0-2a-')
      const configStore = new ConfigStore({ hrWorkspace: dir })
      const jobPromptStore = new JobPromptStore({ configStore })

      // Configure unified cross-platform `all:title:*` prompt with complete criteria
      await jobPromptStore.upsert({
        jobKey: 'all:title:客户经理-2b27e8ac',
        platform: 'all',
        jobId: null,
        jobTitle: '客户经理',
        prompt: COMPLETE_UNIFIED_PROMPT,
        calibrationStatus: 'calibrated'
      })

      // Sync BOSS live job with both numeric jobId and encryptJobId
      await jobPromptStore.reconcileLiveJobs(
        'boss',
        [
          {
            platform: 'boss',
            jobId: VALID_BOSS_NUMERIC_JOB_ID,
            encryptJobId: VALID_BOSS_ENCRYPT_JOB_ID,
            aliasJobIds: [VALID_BOSS_ENCRYPT_JOB_ID],
            jobTitle: '客户经理'
          }
        ],
        { accountId: 'default' }
      )

      // Calling gate with ONLY `encryptJobId` (and no `jobTitle`) resolves `all:title:客户经理-2b27e8ac`!
      const gateByEncryptId = await evaluatePreSourcingCalibrationGate({
        jobPromptStore,
        platform: 'boss',
        accountId: 'default',
        jobId: VALID_BOSS_ENCRYPT_JOB_ID,
        jobTitle: null,
        action: 'search'
      })
      expect(gateByEncryptId.allowed).toBe(true)
      expect(gateByEncryptId.matched?.jobKey).toBe('all:title:客户经理-2b27e8ac')

      // Calling gate with a shortened/variant title + real jobId STILL bridges to `all:title:*`!
      const gateByShortTitle = await evaluatePreSourcingCalibrationGate({
        jobPromptStore,
        platform: 'boss',
        accountId: 'default',
        jobId: VALID_BOSS_NUMERIC_JOB_ID,
        jobTitle: '客经(华东)',
        action: 'recommend'
      })
      expect(gateByShortTitle.allowed).toBe(true)
      expect(gateByShortTitle.matched?.jobKey).toBe('all:title:客户经理-2b27e8ac')

      // `linkedPlatformJobIds` on a unified `all:title:*` prompt resolves even without `archivedJobs`!
      const rawPromptPath = path.join(dir, '.workbench', 'job-prompts.json')
      const rawPromptDoc = JSON.parse(await fs.readFile(rawPromptPath, 'utf8')) as {
        items: Array<Record<string, unknown>>
      }
      const kmPrompt = rawPromptDoc.items.find((i) => i.jobKey === 'all:title:客户经理-2b27e8ac')!
      kmPrompt.linkedPlatformJobIds = { '51job': ['51JOB-LINKED-88'] }
      await fs.writeFile(rawPromptPath, JSON.stringify(rawPromptDoc, null, 2), 'utf8')
      const gateByLinked51 = await evaluatePreSourcingCalibrationGate({
        jobPromptStore,
        platform: '51job',
        accountId: 'default',
        jobId: '51JOB-LINKED-88',
        jobTitle: null,
        action: 'search'
      })
      expect(gateByLinked51.allowed).toBe(true)
      expect(gateByLinked51.matched?.jobKey).toBe('all:title:客户经理-2b27e8ac')

      // Multi-account isolation (Item #611): job belonging exclusively to zhilian slot-2 MUST NOT resolve from default!
      await configStore.addChannelAccountSlot('zhilian', { label: '副账号' })
      await jobPromptStore.reconcileLiveJobs(
        'zhilian',
        [
          {
            platform: 'zhilian',
            jobId: 'CC-SLOT2-ONLY',
            jobTitle: '客户经理'
          }
        ],
        { accountId: 'slot-2' }
      )
      const crossAccountGate = await evaluatePreSourcingCalibrationGate({
        jobPromptStore,
        platform: 'zhilian',
        accountId: 'default',
        jobId: 'CC-SLOT2-ONLY',
        jobTitle: null,
        action: 'search'
      })
      expect(crossAccountGate.allowed).toBe(false)
      expect(crossAccountGate.code).toBe(JOB_PROMPT_REQUIRED_BEFORE_SOURCING_CODE)

      // Same job called from slot-2 itself resolves cleanly
      const slot2Gate = await evaluatePreSourcingCalibrationGate({
        jobPromptStore,
        platform: 'zhilian',
        accountId: 'slot-2',
        jobId: 'CC-SLOT2-ONLY',
        jobTitle: null,
        action: 'search'
      })
      expect(slot2Gate.allowed).toBe(true)
      expect(slot2Gate.matched?.jobKey).toBe('all:title:客户经理-2b27e8ac')

      // Incomplete all:title:* prompt MUST still be blocked even after reverse title lookup!
      await jobPromptStore.upsert({
        jobKey: 'all:title:短残缺岗-11223344',
        platform: 'all',
        jobId: null,
        jobTitle: '短残缺岗',
        prompt: '招一名工程师，学历本科。',
        calibrationStatus: 'calibrating'
      })
      await jobPromptStore.reconcileLiveJobs(
        'liepin',
        [{ platform: 'liepin', jobId: 'LP-INCOMPLETE-1', jobTitle: '短残缺岗' }],
        { accountId: 'default' }
      )
      const incompleteGate = await evaluatePreSourcingCalibrationGate({
        jobPromptStore,
        platform: 'liepin',
        accountId: 'default',
        jobId: 'LP-INCOMPLETE-1',
        jobTitle: null,
        action: 'search'
      })
      expect(incompleteGate.allowed).toBe(false)
      expect(incompleteGate.code).toBe(JOB_PROMPT_INCOMPLETE_BLOCKED_CODE)

      // Conflicting duplicate complete prompts for the same title MUST still be blocked!
      await jobPromptStore.upsert({
        jobKey: 'boss:CONFLICT-JOB-1',
        platform: 'boss',
        accountId: 'default',
        jobId: VALID_BOSS_NUMERIC_JOB_ID,
        jobTitle: '客户经理',
        prompt: COMPLETE_CONFLICTING_PROMPT,
        calibrationStatus: 'calibrated'
      })
      const conflictGate = await evaluatePreSourcingCalibrationGate({
        jobPromptStore,
        platform: 'boss',
        accountId: 'default',
        jobId: VALID_BOSS_ENCRYPT_JOB_ID,
        jobTitle: null,
        action: 'greet'
      })
      expect(conflictGate.allowed).toBe(false)
      expect(conflictGate.code).toBe(JOB_PROMPT_DUPLICATE_CONFLICT_CODE)
    })

    it('hard-rejects synthetic calibration keys (all:title:*, boss:*, zhilian:*, liepin:*, 51job:*, prompt:*) with INVALID_CHANNEL_JOB_ID at 0 network across all 4 platforms and channel tools', async () => {
      const dir = await makeTempDir('item844-p0-2b-')
      let cliCalls = 0
      const host = createRecruitingHostPlugin({
        hrWorkspace: dir,
        platformStateRoot: path.join(dir, 'state'),
        skipMobileBridge: true,
        secretStoreOptions: { mode: 'memory' },
        cliExecutor: async () => {
          cliCalls += 1
          return { stdout: '{}', stderr: '', exitCode: 0, signal: null, durationMs: 1 }
        }
      })

      try {
        expect(isSyntheticCalibrationJobKey('all:title:客户经理-2b27e8ac')).toBe(true)
        expect(isSyntheticCalibrationJobKey('boss:1c8e31248215b4910n1939W6ElRW')).toBe(true)
        expect(isSyntheticCalibrationJobKey('zhilian@slot-2:CC123456')).toBe(true)
        expect(isSyntheticCalibrationJobKey('liepin:68912345')).toBe(true)
        expect(isSyntheticCalibrationJobKey('51job:156789012')).toBe(true)
        expect(isSyntheticCalibrationJobKey('custom:title:hw-12345678')).toBe(true)
        expect(isSyntheticCalibrationJobKey('prompt:12345')).toBe(true)
        expect(isSyntheticCalibrationJobKey(VALID_BOSS_ENCRYPT_JOB_ID)).toBe(false)
        expect(isSyntheticCalibrationJobKey('CC123456789J40567890123')).toBe(false)
        expect(isSyntheticCalibrationJobKey('68912345')).toBe(false)

        const platforms: PlatformId[] = ['boss', 'zhilian', 'liepin', '51job']
        const fakeKeys: Record<PlatformId, string[]> = {
          boss: ['all:title:客户经理-2b27e8ac', `boss:${VALID_BOSS_ENCRYPT_JOB_ID}`, 'prompt:boss-1'],
          zhilian: ['all:title:客户经理-2b27e8ac', 'zhilian:CC123456', 'zhilian@slot-2:CC123456'],
          liepin: ['all:title:客户经理-2b27e8ac', 'liepin:68912345', 'foo:title:bar'],
          '51job': ['all:title:客户经理-2b27e8ac', '51job:156789012', 'title:销售经理-a1b2c3d4']
        }

        for (const platform of platforms) {
          for (const fakeKey of fakeKeys[platform]) {
            const searchRes = (await host.toolRegistry.invokeTool('recruit_channel_search', {
              platform,
              jobId: fakeKey,
              keyword: '核磁'
            })) as { ok: boolean; errorCode?: string }
            expect(searchRes.ok).toBe(false)
            expect(searchRes.errorCode).toBe(INVALID_CHANNEL_JOB_ID_CODE)

            const recRes = (await host.toolRegistry.invokeTool('recruit_channel_recommend', {
              platform,
              jobId: fakeKey
            })) as { ok: boolean; errorCode?: string }
            expect(recRes.ok).toBe(false)
            expect(recRes.errorCode).toBe(INVALID_CHANNEL_JOB_ID_CODE)

            const greetRes = (await host.toolRegistry.invokeTool('recruit_channel_greet', {
              platform,
              jobId: fakeKey,
              candidateRef: 'cand-1',
              execute: false
            })) as { ok: boolean; errorCode?: string }
            expect(greetRes.ok).toBe(false)
            expect(greetRes.errorCode).toBe(INVALID_CHANNEL_JOB_ID_CODE)

            const sendRes = (await host.toolRegistry.invokeTool('recruit_channel_send', {
              platform,
              input: { candidateRef: 'cand-1', jobId: fakeKey },
              message: '您好，方便发一份简历附件吗？',
              execute: false
            })) as { ok: boolean; errorCode?: string }
            expect(sendRes.ok).toBe(false)
            expect(sendRes.errorCode).toBe(INVALID_CHANNEL_JOB_ID_CODE)

            const reqAttRes = (await host.toolRegistry.invokeTool(
              'recruit_channel_request_attachment',
              {
                platform,
                encryptJobId: fakeKey,
                candidateRef: 'cand-1',
                execute: false
              }
            )) as { ok: boolean; errorCode?: string }
            expect(reqAttRes.ok).toBe(false)
            expect(reqAttRes.errorCode).toBe(INVALID_CHANNEL_JOB_ID_CODE)

            const inboxRes = (await host.toolRegistry.invokeTool('recruit_channel_inbox', {
              platform,
              jobId: fakeKey
            })) as { ok: boolean; errorCode?: string }
            expect(inboxRes.ok).toBe(false)
            expect(inboxRes.errorCode).toBe(INVALID_CHANNEL_JOB_ID_CODE)

            const jobsDescRes = (await host.toolRegistry.invokeTool('recruit_channel_jobs', {
              platform,
              jobId: fakeKey,
              includeDescription: true
            })) as { ok: boolean; errorCode?: string }
            expect(jobsDescRes.ok).toBe(false)
            expect(jobsDescRes.errorCode).toBe(INVALID_CHANNEL_JOB_ID_CODE)
          }
        }

        // Zero CLI invocations across all synthetic jobId attempts!
        expect(cliCalls).toBe(0)
      } finally {
        await host.dispose()
      }
    })
  })

  describe('P1-3: Multi-slot talent-pool & Zhiyu push isolation (slot-2 never shadowed by default shell)', () => {
    it('resolves slot-2 verified original PDF cleanly for Zhiyu push even when default slot holds an old attachment-less shell for the same uid, while keeping single-slot default backward compatible', async () => {
      const dir = await makeTempDir('item844-p1-3-')
      const configStore = new ConfigStore({ hrWorkspace: dir })
      await configStore.addChannelAccountSlot('zhilian', { label: '二号智联' })
      const talentPoolStore = new TalentPoolStore({ configStore })

      // 1. Seed `default` slot old shell record (online resume only, NO verified original attachment)
      await talentPoolStore.archiveOriginalResumeFromPayload(
        {
          uid: 'ZL-74-CAND',
          name: '候选人甲',
          jobTitle: '客户经理',
          fullText:
            '姓名：候选人甲 | 32岁 | 硕士 | 6年工作经验\n工作经历：2020-2026 某分析仪器公司 高级销售经理，负责高校及科研院所客户开发与招投标项目全流程管理。'
        },
        { platform: 'zhilian', accountId: 'default', uid: 'ZL-74-CAND', jobTitle: '客户经理' }
      )

      // 2. Seed `slot-2` verified original PDF for the SAME uid
      const pdfPath = path.join(dir, 'downloads', 'cand-slot2-resume.pdf')
      const pdfSha = await writeMinimalPdf(pdfPath, 'slot-2-verified-original')
      await talentPoolStore.archiveVerifiedOriginalAttachment({
        platform: 'zhilian',
        accountId: 'slot-2',
        accountLabel: '二号智联',
        uid: 'ZL-74-CAND',
        name: '候选人甲',
        localPath: pdfPath,
        filename: '候选人甲-简历.pdf',
        jobTitle: '客户经理'
      })

      // Direct slot-2 lookups MUST return slot-2's verified PDF, NEVER shadowed by default!
      const slot2Detail = await talentPoolStore.getTalentPoolCandidate('ZL-74-CAND', 'zhilian', 'slot-2')
      expect(slot2Detail?.profile.accountId).toBe('slot-2')
      expect(slot2Detail?.profile.attachment.verified).toBe(true)
      expect(slot2Detail?.profile.attachment.sha256).toBe(pdfSha)

      const slot2Att = await talentPoolStore.resolveArchivedAttachment('ZL-74-CAND', 'zhilian', 'slot-2')
      expect(slot2Att?.sha256).toBe(pdfSha)

      // Explicit default lookup MUST stay isolated and NOT borrow slot-2's PDF!
      const defaultAtt = await talentPoolStore.resolveArchivedAttachment('ZL-74-CAND', 'zhilian', 'default')
      expect(defaultAtt).toBeNull()

      // Even an unscoped lookup without accountId prefers the verified attachment over an unattached shell!
      const unscopedAtt = await talentPoolStore.resolveArchivedAttachment('ZL-74-CAND', 'zhilian')
      expect(unscopedAtt?.sha256).toBe(pdfSha)

      // ZhiyuPushService preview with `account: 'slot-2'` (or `account: '二号智联'`) MUST be ready (0 missing original!)
      const pushedParams: Array<Record<string, unknown>> = []
      const stubZhiyuClient = {
        getOrigin: () => 'https://zhiyu.example.test',
        getAuthStatus: async () => ({ authenticated: true, user: { name: 'HR' }, error: null }),
        listReviewers: async () => [],
        pushBatch: async (params: Record<string, unknown>) => {
          pushedParams.push(params)
          return {
            batchUrl: 'https://zhiyu.example.test/batches/B-SLOT2-1',
            transaction: {
              requestId: String(params.requestId ?? 'req-1'),
              platform: 'zhilian',
              accountId: String(params.accountId ?? 'slot-2'),
              roundId: String(params.roundId ?? ''),
              title: String(params.title ?? 'zhilian-客户经理'),
              candidateUids: ['ZL-74-CAND'],
              reviewerIds: ['rev-1'],
              status: 'succeeded',
              batchId: 'B-SLOT2-1',
              pushedAt: new Date().toISOString(),
              updatedAt: new Date().toISOString(),
              locked: false
            }
          }
        }
      } as unknown as ZhiyuClient

      const { CaptureBatchStore } = await import('../src/host/services/capture-batch-store.js')
      const captureBatchStore = new CaptureBatchStore({ configStore, talentPoolStore })
      const pushSvc = new ZhiyuPushService({
        configStore,
        talentPoolStore,
        captureBatchStore,
        zhiyuClient: stubZhiyuClient
      })

      const slot2Preview = await pushSvc.previewOrExecuteBotPush({
        platform: 'zhilian',
        account: 'slot-2',
        candidateUids: ['ZL-74-CAND'],
        reviewerIds: ['rev-1'],
        jobTitle: '客户经理',
        execute: false
      })
      expect(slot2Preview.canExecute).toBe(true)
      expect(slot2Preview.missingOriginalCandidates).toHaveLength(0)
      expect(slot2Preview.readyCandidates).toHaveLength(1)
      expect(slot2Preview.readyCandidates[0]?.sha256).toBe(pdfSha)

      const slot2ByLabelPreview = await pushSvc.previewOrExecuteBotPush({
        platform: 'zhilian',
        account: '二号智联',
        candidateUids: ['ZL-74-CAND'],
        reviewerIds: ['rev-1'],
        jobTitle: '客户经理',
        execute: false
      })
      expect(slot2ByLabelPreview.canExecute).toBe(true)
      expect(slot2ByLabelPreview.readyCandidates[0]?.sha256).toBe(pdfSha)

      // Default explicit preview stays strictly blocked (no attachment on default)
      const defaultPreview = await pushSvc.previewOrExecuteBotPush({
        platform: 'zhilian',
        accountId: 'default',
        candidateUids: ['ZL-74-CAND'],
        reviewerIds: ['rev-1'],
        jobTitle: '客户经理',
        execute: false
      })
      expect(defaultPreview.canExecute).toBe(false)
      expect(defaultPreview.missingOriginalCandidates).toHaveLength(1)

      // Execute push for slot-2 and confirm post-push round preserves slot-2 accountId
      const slot2PushRes = await pushSvc.previewOrExecuteBotPush({
        platform: 'zhilian',
        accountId: 'slot-2',
        candidateUids: ['ZL-74-CAND'],
        reviewerIds: ['rev-1'],
        jobTitle: '客户经理',
        execute: true,
        confirmedByUser: true
      })
      expect(slot2PushRes.ok).toBe(true)
      expect(slot2PushRes.mode).toBe('pushed')
      expect(pushedParams[0]?.accountId).toBe('slot-2')

      // Single-slot backward compatibility (BOSS legacy record without explicit accountId)
      const bossPdfPath = path.join(dir, 'downloads', 'boss-single.pdf')
      const bossSha = await writeMinimalPdf(bossPdfPath, 'boss-single-slot')
      await talentPoolStore.archiveVerifiedOriginalAttachment({
        platform: 'boss',
        uid: 'BOSS-SINGLE-1',
        name: '候选人乙',
        localPath: bossPdfPath,
        filename: '候选人乙.pdf',
        jobTitle: '客户经理'
      })
      const bossSinglePreview = await pushSvc.previewOrExecuteBotPush({
        platform: 'boss',
        candidateUids: ['BOSS-SINGLE-1'],
        reviewerIds: ['rev-1'],
        jobTitle: '客户经理',
        execute: false
      })
      expect(bossSinglePreview.canExecute).toBe(true)
      expect(bossSinglePreview.readyCandidates[0]?.sha256).toBe(bossSha)

      // End-to-end tool-level check via host.toolRegistry.invokeTool('recruit_zhiyu_push') with account: 'slot-2'
      const toolDir = await makeTempDir('item844-p1-3-tool-')
      const toolHost = createRecruitingHostPlugin({
        hrWorkspace: toolDir,
        platformStateRoot: path.join(toolDir, 'state'),
        skipMobileBridge: true,
        secretStoreOptions: { mode: 'memory' },
        cliExecutor: async () => ({ stdout: '{}', stderr: '', exitCode: 0, signal: null, durationMs: 1 })
      })
      try {
        await toolHost.configStore.addChannelAccountSlot('zhilian', { label: '二号智联' })
        await toolHost.talentPoolStore.archiveOriginalResumeFromPayload(
          {
            uid: 'ZL-TOOL-74',
            name: '候选人工具',
            jobTitle: '客户经理',
            fullText: '姓名：候选人工具 | 31岁 | 本科 | 6年销售经验\n工作经历：2020-2026 仪器销售经理。'
          },
          { platform: 'zhilian', accountId: 'default', uid: 'ZL-TOOL-74', jobTitle: '客户经理' }
        )
        const slot2Pdf = path.join(toolDir, 'slot2-tool.pdf')
        const slot2ToolSha = await writeMinimalPdf(slot2Pdf, 'slot2-tool-pdf')
        await toolHost.talentPoolStore.archiveVerifiedOriginalAttachment({
          platform: 'zhilian',
          accountId: 'slot-2',
          accountLabel: '二号智联',
          uid: 'ZL-TOOL-74',
          name: '候选人工具',
          localPath: slot2Pdf,
          filename: '候选人工具.pdf',
          jobTitle: '客户经理'
        })
        const toolPreview = (await toolHost.toolRegistry.invokeTool('recruit_zhiyu_push', {
          platform: 'zhilian',
          account: 'slot-2',
          candidateUids: ['ZL-TOOL-74'],
          reviewerIds: ['rev-1'],
          jobTitle: '客户经理',
          execute: false
        })) as {
          readyCandidates: Array<{ uid: string; sha256: string }>
          missingOriginalCandidates: Array<{ uid: string }>
        }
        expect(toolPreview.missingOriginalCandidates).toHaveLength(0)
        expect(toolPreview.readyCandidates).toHaveLength(1)
        expect(toolPreview.readyCandidates[0]?.sha256).toBe(slot2ToolSha)
      } finally {
        await toolHost.dispose()
      }
    })
  })

  describe('Hardening A: Age hard-redline extraction + greet / auto-push / save_review linkage (zero false positives)', () => {
    it('parses 年满 39 岁一律拦截 / 38岁以下 / 不超过38岁 and extracts first-line 39岁 / 39 岁 / birth year accurately without false-rejecting missing age or campus roles', () => {
      const r1 = parseJobPromptHardRedlines('要求本科及以上，年满 39 岁一律拦截，排除纯消费品销售。')
      expect(r1.maxAgeExclusive).toBe(39)

      const r2 = parseJobPromptHardRedlines('岗位硬门槛：38岁以下，具备精密仪器经验。')
      expect(r2.maxAgeExclusive).toBe(38)

      const r3 = parseJobPromptHardRedlines('年龄不超过38岁，熟悉核磁共振仪器销售。')
      expect(r3.maxAgeInclusive).toBe(38)

      const fixedNowMs = Date.UTC(2026, 11, 29)
      const factsFirstLine = extractCandidateHardFactsFromResume(
        {
          fullText: '39岁 本科 10年以上\n工作经历：2015-2026 某科学仪器公司 大客户经理，负责华东高校院所销售。',
          charCount: 120,
          structured: { baseInfo: {} }
        },
        fixedNowMs
      )
      expect(factsFirstLine.age).toBe(39)

      const factsSpaced = extractCandidateHardFactsFromResume(
        {
          fullText: '姓名：候选人丙\n男｜39 岁｜本科｜10年以上工作经验',
          charCount: 60,
          structured: { baseInfo: {} }
        },
        fixedNowMs
      )
      expect(factsSpaced.age).toBe(39)

      const factsBirthYear = extractCandidateHardFactsFromResume(
        {
          fullText: '姓名：候选人丁\n出生年月：1987.03 | 本科 | 12年工作经验',
          charCount: 60,
          structured: { baseInfo: {} }
        },
        fixedNowMs
      )
      expect(factsBirthYear.age).toBe(39)

      // 39yo under "年满 39 岁一律拦截" -> HARD BLOCKED
      const blockedEval = evaluateCandidateGreetHardRedlines({
        resume: {
          fullText:
            '39岁 本科 10年以上\n【工作经历】2015-2026 某精密科学仪器公司 资深销售经理：负责华东区高校、科研院所大型分析仪器招投标与客户关系维护，年回款超2000万元，熟悉核磁共振及质谱仪器采购流程并多次主导标杆客户突破。',
          charCount: 240,
          structured: { baseInfo: {} }
        },
        jobPromptText: COMPLETE_UNIFIED_PROMPT,
        jobTitle: '客户经理',
        nowMs: fixedNowMs
      })
      expect(blockedEval.allowed).toBe(false)
      expect(blockedEval.code).toBe(CANDIDATE_HARD_REDLINE_VIOLATION_CODE)
      expect(blockedEval.violations.some((v) => v.type === 'age_limit_exceeded')).toBe(true)

      // Missing age -> NEVER false-rejected (Item #764)!
      const noAgeEval = evaluateCandidateGreetHardRedlines({
        resume: {
          fullText:
            '本科 10年以上\n【工作经历】2015-2026 某精密科学仪器公司 资深销售经理：负责华东区高校、科研院所大型分析仪器招投标与客户关系维护，年回款超2000万元，熟悉核磁共振及质谱仪器采购流程并多次主导标杆客户突破。',
          charCount: 235,
          structured: { baseInfo: {} }
        },
        jobPromptText: COMPLETE_UNIFIED_PROMPT,
        jobTitle: '客户经理',
        nowMs: fixedNowMs
      })
      expect(noAgeEval.allowed).toBe(true)
      expect(noAgeEval.facts.age).toBeNull()

      // 38yo under "年满 39 岁一律拦截" -> ALLOWED
      const underCapEval = evaluateCandidateGreetHardRedlines({
        resume: {
          fullText:
            '38岁 本科 10年以上\n【工作经历】2015-2026 某精密科学仪器公司 资深销售经理：负责华东区高校、科研院所大型分析仪器招投标与客户关系维护，年回款超2000万元，熟悉核磁共振及质谱仪器采购流程并多次主导标杆客户突破。',
          charCount: 240,
          structured: { baseInfo: {} }
        },
        jobPromptText: COMPLETE_UNIFIED_PROMPT,
        jobTitle: '客户经理',
        nowMs: fixedNowMs
      })
      expect(underCapEval.allowed).toBe(true)

      // Campus role stays exempt from social student exclusion
      const campusResume: CandidateRedlineResumeInput = {
        fullText:
          '24岁 硕士 2027届应届毕业生 在校生\n【项目经历】2024-2026 某高校实验室 低温测控方向研究生：负责高速低噪声数据采集卡与低温恒温器联调实验，发表核心论文2篇并独立完成原理图与PCB调试测试验证工作。',
        charCount: 230,
        structured: { baseInfo: { workYears: '应届生' } }
      }
      const campusEval = evaluateCandidateGreetHardRedlines({
        resume: campusResume,
        jobPromptText:
          '【核心岗位要求】2027届校招硬件研发岗位，硕士及以上，熟悉模拟电路与数据采集。不考虑纯软件运维方向。',
        jobTitle: '硬件工程师（2027届校招）',
        nowMs: fixedNowMs
      })
      expect(campusEval.allowed).toBe(true)
    })

    it('deterministically blocks over-age candidate before auto-zhiyu-push AND surfaces hardRedlineWarnings in save_review', async () => {
      const dir = await makeTempDir('item844-hardening-a-')
      let pushCalled = 0
      const configStore = new ConfigStore({ hrWorkspace: dir })
      const jobPromptStore = new JobPromptStore({ configStore })
      const talentPoolStore = new TalentPoolStore({ configStore })
      const { CaptureBatchStore } = await import('../src/host/services/capture-batch-store.js')
      const captureBatchStore = new CaptureBatchStore({ configStore, talentPoolStore })

      const enabledAt = new Date(Date.now() - 60_000).toISOString()
      await jobPromptStore.upsert({
        jobKey: 'all:title:客户经理-2b27e8ac',
        platform: 'all',
        jobId: null,
        jobTitle: '客户经理',
        prompt: COMPLETE_UNIFIED_PROMPT,
        calibrationStatus: 'calibrated',
        autoPushConfig: {
          enabled: true,
          enabledAt,
          reviewerIds: ['rev-1'],
          reviewerProfiles: [
            { userId: 'rev-1', name: '面试官A', department: '销售部', title: '总监', employeeNo: 'E001' }
          ],
          updatedAt: enabledAt
        }
      })

      // Archive 39yo online resume + verified PDF attachment
      const resumeText =
        '39岁 本科 10年以上\n【工作经历】2015-2026 某科学仪器公司 高级客户经理：深耕高校与科研院所科学仪器招投标及项目落地。'
      await talentPoolStore.archiveOriginalResumeFromPayload(
        {
          uid: 'CAND-39YO',
          name: '候选人超龄',
          jobTitle: '客户经理',
          fullText: resumeText
        },
        { platform: 'boss', accountId: 'default', uid: 'CAND-39YO', jobTitle: '客户经理' }
      )
      const attPath = path.join(dir, 'att-39yo.pdf')
      await writeMinimalPdf(attPath, 'cand-39yo-pdf')
      await talentPoolStore.archiveVerifiedOriginalAttachment({
        platform: 'boss',
        accountId: 'default',
        uid: 'CAND-39YO',
        name: '候选人超龄',
        localPath: attPath,
        filename: '候选人超龄.pdf',
        jobTitle: '客户经理'
      })

      // Mark as AI recommend (simulating AI missing the 39yo age line!)
      const stubZhiyuPushService = {
        isUidPushInFlight: () => false,
        executeAutoPush: async () => {
          pushCalled += 1
          throw new Error('SHOULD_NOT_CALL_AUTO_PUSH')
        }
      } as unknown as ZhiyuPushService

      const autoPush = new AutoZhiyuPushService({
        jobPromptStore,
        talentPoolStore,
        captureBatchStore,
        zhiyuPushService: stubZhiyuPushService
      })

      await talentPoolStore.recordRoundEvaluations({
        schemaVersion: 1,
        platform: 'boss',
        roundId: 'round-39yo-check',
        jobContext: { key: VALID_BOSS_ENCRYPT_JOB_ID, title: '客户经理' },
        updatedAt: new Date().toISOString(),
        candidates: [
          {
            uid: 'CAND-39YO',
            name: '候选人超龄',
            decision: 'recommend',
            score: 76,
            summary: '具备科学仪器销售经验',
            evidence: [{ claim: '高校销售', sourceQuote: '高校与科研院所科学仪器招投标' }],
            gaps: [],
            draftReason: '行业经验匹配',
            attachment: { kind: 'none', verified: false, localPath: null, sha256: null, filename: null },
            pushState: { status: 'not_pushed', requestId: null, batchId: null },
            jobTitle: '客户经理',
            jobKey: VALID_BOSS_ENCRYPT_JOB_ID
          }
        ]
      })

      const autoRes = await autoPush.maybeAutoPushCandidate({
        platform: 'boss',
        uid: 'CAND-39YO',
        accountId: 'default',
        jobTitle: '客户经理',
        trigger: 'review_saved'
      })
      expect(autoRes.attempted).toBe(false)
      expect(autoRes.status).toBe('skipped')
      expect(autoRes.skippedReason).toBe('HARD_REDLINE_VIOLATION')
      expect(autoRes.errorCode).toBe(CANDIDATE_HARD_REDLINE_VIOLATION_CODE)
      expect(autoRes.doNotCallZhiyuPushAgain).toBe(true)
      expect(pushCalled).toBe(0)

      // End-to-end tool-level check: recruit_channel_greet(execute=true) passing ONLY real BOSS encryptJobId
      // resolves all:title:* via P0-2A AND deterministically hard-blocks 39yo candidate at 0 CLI greet calls!
      let greetCliCalls = 0
      const greetDir = await makeTempDir('item844-greet-redline-')
      const greetHost = createRecruitingHostPlugin({
        hrWorkspace: greetDir,
        platformStateRoot: path.join(greetDir, 'state'),
        skipMobileBridge: true,
        secretStoreOptions: { mode: 'memory' },
        cliExecutor: async () => {
          greetCliCalls += 1
          return { stdout: '{}', stderr: '', exitCode: 0, signal: null, durationMs: 1 }
        }
      })
      try {
        await greetHost.jobPromptStore.upsert({
          jobKey: 'all:title:客户经理-2b27e8ac',
          platform: 'all',
          jobId: null,
          jobTitle: '客户经理',
          prompt: COMPLETE_UNIFIED_PROMPT,
          calibrationStatus: 'calibrated'
        })
        await greetHost.jobPromptStore.reconcileLiveJobs(
          'boss',
          [
            {
              platform: 'boss',
              jobId: VALID_BOSS_NUMERIC_JOB_ID,
              encryptJobId: VALID_BOSS_ENCRYPT_JOB_ID,
              aliasJobIds: [VALID_BOSS_ENCRYPT_JOB_ID],
              jobTitle: '客户经理'
            }
          ],
          { accountId: 'default' }
        )
        await greetHost.talentPoolStore.archiveOriginalResumeFromPayload(
          {
            uid: 'BOSS-GREET-39',
            candidateRef: 'BOSS-GREET-39',
            name: '候选人超龄打招呼',
            jobTitle: '客户经理',
            fullText:
              '39岁 本科 10年以上\n【工作经历】2015-2026 某精密科学仪器公司 大客户经理：长期负责高校科研院所仪器招投标与客户开拓，具备核磁及质谱大项目经验与独立回款闭环能力，服务华东多所985高校实验室。'
          },
          { platform: 'boss', accountId: 'default', uid: 'BOSS-GREET-39', candidateRef: 'BOSS-GREET-39', jobTitle: '客户经理' }
        )
        const greetBlocked = (await greetHost.toolRegistry.invokeTool('recruit_channel_greet', {
          platform: 'boss',
          jobId: VALID_BOSS_ENCRYPT_JOB_ID,
          candidateRef: 'BOSS-GREET-39',
          greetingText: '您好，看到您具备高校科学仪器大客户拓展经验，与我们岗位匹配，方便发份简历进一步沟通吗？',
          execute: true
        })) as { ok: boolean; errorCode?: string }
        expect(greetBlocked.ok).toBe(false)
        expect(greetBlocked.errorCode).toBe(CANDIDATE_HARD_REDLINE_VIOLATION_CODE)
        expect(greetCliCalls).toBe(0)
      } finally {
        await greetHost.dispose()
      }
    })
  })

  describe('Hardening B: recruit_round_save_review host auto-backfill of jobPromptKey & jobPromptVersion', () => {
    it('auto-backfills jobPromptKey and jobPromptVersion via jobId->jobTitle reverse lookup and emits hardRedlineWarnings; leaves null/undefined on missing or conflicting prompts', async () => {
      const dir = await makeTempDir('item844-hardening-b-')
      const host = createRecruitingHostPlugin({
        hrWorkspace: dir,
        platformStateRoot: path.join(dir, 'state'),
        skipMobileBridge: true,
        secretStoreOptions: { mode: 'memory' },
        cliExecutor: async () => ({ stdout: '{}', stderr: '', exitCode: 0, signal: null, durationMs: 1 })
      })

      try {
        // 1. Seed unified `all:title:*` prompt v3 & reconcile BOSS live job
        await host.jobPromptStore.upsert({
          jobKey: 'all:title:客户经理-2b27e8ac',
          platform: 'all',
          jobId: null,
          jobTitle: '客户经理',
          prompt: COMPLETE_UNIFIED_PROMPT,
          calibrationStatus: 'calibrated'
        })
        await host.jobPromptStore.upsert({
          jobKey: 'all:title:客户经理-2b27e8ac',
          platform: 'all',
          jobId: null,
          jobTitle: '客户经理',
          prompt: `${COMPLETE_UNIFIED_PROMPT}\n补充：熟悉高校招采评审。`,
          calibrationStatus: 'calibrated'
        })
        await host.jobPromptStore.reconcileLiveJobs(
          'boss',
          [
            {
              platform: 'boss',
              jobId: VALID_BOSS_NUMERIC_JOB_ID,
              encryptJobId: VALID_BOSS_ENCRYPT_JOB_ID,
              aliasJobIds: [VALID_BOSS_ENCRYPT_JOB_ID],
              jobTitle: '客户经理'
            }
          ],
          { accountId: 'default' }
        )

        // Archive a 39yo candidate resume so save_review ALSO tests redline warning emission!
        const overAgeResumeText =
          '39岁 本科 10年以上\n【工作经历】2015-2026 某科学仪器公司 大客户经理：负责高校与科研院所仪器直销。'
        await host.talentPoolStore.archiveOriginalResumeFromPayload(
          {
            uid: 'BOSS-SAVE-1',
            name: '候选人戊',
            jobTitle: '客户经理',
            fullText: overAgeResumeText
          },
          { platform: 'boss', accountId: 'default', uid: 'BOSS-SAVE-1', jobTitle: '客户经理' }
        )

        // Model calls save_review WITHOUT jobPromptKey/jobPromptVersion and with a shortened title + real encryptJobId
        const saveRes = (await host.toolRegistry.invokeTool('recruit_round_save_review', {
          roundId: 'round-844-backfill',
          platform: 'boss',
          jobContext: {
            key: VALID_BOSS_ENCRYPT_JOB_ID,
            title: '客经(华东)'
          },
          candidates: [
            {
              uid: 'BOSS-SAVE-1',
              name: '候选人戊',
              decision: 'recommend',
              score: 76,
              summary: '具有高校科学仪器直销经历',
              evidence: [{ claim: '高校直销', sourceQuote: '高校与科研院所仪器直销' }],
              gaps: [],
              draftReason: '具备相关销售经验'
            }
          ]
        })) as SaveReviewToolResult

        expect(saveRes.ok).toBe(true)
        expect(saveRes.round.jobContext.jobPromptKey).toBe('all:title:客户经理-2b27e8ac')
        expect(saveRes.round.jobContext.jobPromptVersion).toBe(2)
        expect(saveRes.hardRedlineWarnings).toBeDefined()
        expect(saveRes.hardRedlineWarnings).toHaveLength(1)
        expect(saveRes.hardRedlineWarnings?.[0]?.code).toBe(CANDIDATE_HARD_REDLINE_VIOLATION_CODE)
        expect(saveRes.hardRedlineWarnings?.[0]?.violations[0]?.type).toBe('age_limit_exceeded')

        // TalentPoolEvaluationRecord persists the auto-backfilled jobPromptKey & jobPromptVersion
        const poolDetail = await host.talentPoolStore.getTalentPoolCandidate('BOSS-SAVE-1', 'boss', 'default')
        expect(poolDetail?.profile.evaluations[0]?.jobPromptKey).toBe('all:title:客户经理-2b27e8ac')
        expect(poolDetail?.profile.evaluations[0]?.jobPromptVersion).toBe(2)

        // 2. Unmatched job -> MUST NOT fabricate jobPromptKey / jobPromptVersion
        const unmatchedRes = (await host.toolRegistry.invokeTool('recruit_round_save_review', {
          roundId: 'round-844-unmatched',
          platform: 'boss',
          jobContext: { key: 'UNKNOWN-JOB-999', title: '未配置岗位' },
          candidates: [
            {
              uid: 'BOSS-UNMATCHED-1',
              name: '候选人己',
              decision: 'review',
              score: 65,
              summary: '待进一步核实',
              evidence: [],
              gaps: ['未配置校准台画像'],
              draftReason: '留痕备查'
            }
          ]
        })) as SaveReviewToolResult
        expect(unmatchedRes.round.jobContext.jobPromptKey).toBeUndefined()
        expect(unmatchedRes.round.jobContext.jobPromptVersion).toBeUndefined()

        // 3. Conflicting duplicate complete prompts -> MUST NOT blindly stamp jobPromptKey / jobPromptVersion!
        await host.jobPromptStore.upsert({
          jobKey: `boss:${VALID_BOSS_NUMERIC_JOB_ID}`,
          platform: 'boss',
          accountId: 'default',
          jobId: VALID_BOSS_NUMERIC_JOB_ID,
          jobTitle: '客户经理',
          prompt: COMPLETE_CONFLICTING_PROMPT,
          calibrationStatus: 'calibrated'
        })
        const conflictRes = (await host.toolRegistry.invokeTool('recruit_round_save_review', {
          roundId: 'round-844-conflict',
          platform: 'boss',
          jobContext: { key: VALID_BOSS_ENCRYPT_JOB_ID, title: '客户经理' },
          candidates: [
            {
              uid: 'BOSS-CONFLICT-1',
              name: '候选人庚',
              decision: 'review',
              score: 70,
              summary: '待核实',
              evidence: [],
              gaps: [],
              draftReason: '存在重名冲突画像'
            }
          ]
        })) as SaveReviewToolResult
        expect(conflictRes.round.jobContext.jobPromptKey).toBeUndefined()
        expect(conflictRes.round.jobContext.jobPromptVersion).toBeUndefined()
      } finally {
        await host.dispose()
      }
    })
  })
})

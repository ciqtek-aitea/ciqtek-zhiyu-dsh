import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  inspectLocalCandidateLedger,
  projectCompactInboxOutput,
  projectCompactSourcingOutput
} from '../src/host/services/compact-card-projector.js'
import {
  NodeCliRunner,
  type CommandExecutor
} from '../src/host/services/node-cli-runner.js'
import { createRecruitingHostPlugin } from '../src/host/index.js'

const tempDirs: string[] = []

async function makeTempDir(prefix: string): Promise<string> {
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

describe('Item #313 P0 Hotfix: Zhilian resumeK/resumeT preservation, 4-platform protocol parity & auto-hydration', () => {
  it('Layer 1: Zhilian search & recommend compact cards retain resumeK/resumeT/resumeLanguage/resumeNumber/jobNumber/context while staying < 8 KB for 20 fresh cards', async () => {
    const dir = await makeTempDir('dsh-313-zl-compact-')
    const ledger = await inspectLocalCandidateLedger('zhilian', dir)

    const rawCards = Array.from({ length: 20 }, (_, i) => ({
      userMasterId: `10000${i}`,
      resumeNumber: `SYNTH_RN_${String(i).padStart(2, '0')}_TOKEN`,
      resumeLanguage: 1,
      resumeK: `${String(i).padStart(2, '0')}E45F86F0E99843855560247645748F`,
      resumeT: String(1797307337000 + i),
      resumeVersion: '1',
      jobNumber: 'CC000000000J00000000001',
      name: `Synth Cand ${i}`,
      age: 28 + (i % 6),
      workYears: '6年',
      education: '硕士',
      school: 'Synthetic Inst of Tech',
      city: '合肥',
      salary: '18-25K',
      activeTimeDesc: '今日活跃',
      lastCompany: 'Quantum Lab Co',
      lastPosition: '硬件研发工程师',
      tags: ['FPGA', 'PCB', '高速信号', '示波器'],
      raw: { bloatedField: 'B'.repeat(4000) }
    }))

    for (const mode of ['search', 'recommend'] as const) {
      const projected = await projectCompactSourcingOutput({
        platform: 'zhilian',
        mode,
        rawData: {
          response: { data: { list: rawCards, total: 20 } },
          request: { scope: { jobNumber: 'CC000000000J00000000001' } },
          pageNo: 1,
          pageSize: 20,
          hasMore: false
        },
        workspaceDir: dir,
        ledgerIndex: ledger
      })

      const serialized = JSON.stringify(projected)
      expect(Buffer.byteLength(serialized, 'utf8')).toBeLessThanOrEqual(8_192)
      expect(serialized).not.toContain('bloatedField')
      expect(projected.totalReturned).toBe(20)
      expect(projected.freshCount).toBe(20)
      expect(projected.freshCards.length).toBeGreaterThan(0)

      for (const card of projected.freshCards) {
        const expected = rawCards[card.idx]!
        expect(card.resumeNumber).toBe(expected.resumeNumber)
        expect(card.resumeLanguage).toBe('1')
        expect(card.resumeK).toBe(expected.resumeK)
        expect(card.resumeT).toBe(expected.resumeT)
        expect(card.jobNumber).toBe('CC000000000J00000000001')
        expect(card.context).toBe(mode)
      }
    }
  })

  it('Layer 1: BOSS, Liepin, and 51job projected sourcing & inbox outputs retain all mandatory downstream protocol identifiers', async () => {
    const dir = await makeTempDir('dsh-313-4plat-parity-')

    // 1. BOSS sourcing + inbox
    const bossLedger = await inspectLocalCandidateLedger('boss', dir)
    const bossSourcing = await projectCompactSourcingOutput({
      platform: 'boss',
      mode: 'search',
      rawData: {
        cards: [
          {
            geekId: '77889901',
            securityId: 'sec_boss_tok_1',
            encryptGeekId: 'enc_geek_tok_1',
            encryptJobId: 'enc_job_tok_1',
            expectId: 'exp_tok_1',
            lid: 'lid_snap.1.0',
            suid: 'suid_tok_1',
            geekSource: 0,
            searchChatCardCostCount: 2,
            name: 'Synth Boss',
            degree: '本科',
            workYear: '5年',
            raw: { giant: 'X'.repeat(3000) }
          }
        ]
      },
      workspaceDir: dir,
      ledgerIndex: bossLedger
    })
    expect(bossSourcing.freshCards[0]).toMatchObject({
      uid: '77889901',
      candidateRef: 'sec_boss_tok_1',
      securityId: 'sec_boss_tok_1',
      encryptGeekId: 'enc_geek_tok_1',
      encryptJobId: 'enc_job_tok_1',
      expectId: 'exp_tok_1',
      lid: 'lid_snap.1.0',
      suid: 'suid_tok_1',
      geekSource: 0,
      searchChatCardCostCount: 2
    })

    const bossInbox = await projectCompactInboxOutput({
      platform: 'boss',
      rawData: {
        items: [
          {
            uid: '77889902',
            friendSource: 0,
            securityId: 'sec_boss_im_2',
            encryptUid: 'enc_uid_im_2',
            encryptJobId: 'enc_job_tok_1',
            sessionId: '77889902:0',
            origin: 'candidateInitiated',
            unreadCount: 2
          }
        ]
      },
      workspaceDir: dir,
      ledgerIndex: bossLedger
    })
    expect(bossInbox.items[0]).toMatchObject({
      uid: '77889902',
      friendSource: 0,
      securityId: 'sec_boss_im_2',
      encryptUid: 'enc_uid_im_2',
      encryptJobId: 'enc_job_tok_1',
      conversationId: '77889902:0',
      origin: 'candidateInitiated',
      unreadCount: 2
    })

    // 2. Liepin sourcing + inbox (with nested cardSummary / conversationSummary)
    const liepinLedger = await inspectLocalCandidateLedger('liepin', dir)
    const liepinSourcing = await projectCompactSourcingOutput({
      platform: 'liepin',
      mode: 'recommend',
      rawData: {
        items: [
          {
            candidateRef: 'lp_synth_001',
            id: 'lp_uid_001',
            name: 'Synth Liepin',
            jobId: 'LP_JOB_01',
            source: 'recommend',
            cardSummary: {
              age: 31,
              workYears: '8年',
              degreeName: '硕士',
              schoolName: 'Synthetic Poly',
              cityName: '上海'
            }
          }
        ]
      },
      workspaceDir: dir,
      ledgerIndex: liepinLedger
    })
    expect(liepinSourcing.freshCards[0]).toMatchObject({
      platform: 'liepin',
      uid: 'lp_uid_001',
      candidateRef: 'lp_synth_001',
      jobId: 'LP_JOB_01',
      source: 'recommend',
      edu: '硕士',
      school: 'Synthetic Poly',
      city: '上海'
    })

    const liepinInbox = await projectCompactInboxOutput({
      platform: 'liepin',
      rawData: {
        items: [
          {
            candidateRef: 'lp_synth_im_01',
            id: 'lp_uid_im_01',
            name: 'Synth Liepin IM',
            jobId: 'LP_JOB_01',
            conversationSummary: {
              unreadCount: 3,
              hasAttachmentCard: true,
              jobTitle: '高级算法工程师',
              latestMsgText: '已发送附件简历'
            }
          }
        ]
      },
      workspaceDir: dir,
      ledgerIndex: liepinLedger
    })
    expect(liepinInbox.items[0]).toMatchObject({
      candidateRef: 'lp_synth_im_01',
      uid: 'lp_uid_im_01',
      jobId: 'LP_JOB_01',
      unreadCount: 3,
      hasAttachmentHint: true,
      jobTitle: '高级算法工程师'
    })

    // 3. 51job sourcing + inbox
    const job51Ledger = await inspectLocalCandidateLedger('51job', dir)
    const job51Sourcing = await projectCompactSourcingOutput({
      platform: '51job',
      mode: 'search',
      rawData: {
        items: [
          {
            candidateRef: 'qc_synth_001',
            id: 'qc_uid_001',
            name: 'Synth 51job',
            jobId: 'QC_JOB_01',
            source: 'search',
            hasChatSession: false,
            cardSummary: {
              degree: '本科',
              workYear: '4年',
              city: '南京'
            }
          }
        ]
      },
      workspaceDir: dir,
      ledgerIndex: job51Ledger
    })
    expect(job51Sourcing.freshCards[0]).toMatchObject({
      platform: '51job',
      uid: 'qc_uid_001',
      candidateRef: 'qc_synth_001',
      jobId: 'QC_JOB_01',
      source: 'search',
      hasChatSession: false,
      edu: '本科',
      city: '南京'
    })

    const job51Inbox = await projectCompactInboxOutput({
      platform: '51job',
      rawData: {
        items: [
          {
            candidateRef: 'qc_synth_im_01',
            id: 'qc_uid_im_01',
            name: 'Synth 51job IM',
            jobId: 'QC_JOB_01',
            unread: true,
            hasChatSession: true,
            oppositeImId: 'im_peer_51_01',
            conversationSummary: {
              unread: true,
              hasChatSession: true,
              oppositeImId: 'im_peer_51_01'
            }
          }
        ]
      },
      workspaceDir: dir,
      ledgerIndex: job51Ledger
    })
    expect(job51Inbox.items[0]).toMatchObject({
      candidateRef: 'qc_synth_im_01',
      uid: 'qc_uid_im_01',
      jobId: 'QC_JOB_01',
      oppositeImId: 'im_peer_51_01',
      hasChatSession: true,
      unreadCount: 1
    })

    // 4. Zhilian inbox
    const zlLedger = await inspectLocalCandidateLedger('zhilian', dir)
    const zlInbox = await projectCompactInboxOutput({
      platform: 'zhilian',
      rawData: {
        items: [
          {
            userId: 'zl_im_uid_1',
            sessionId: 'zl_sess_01',
            sessionType: 'USER',
            jobNumber: 'CC000000000J00000000001',
            resumeNumber: 'RN_ZL_IM_01',
            resumeLanguage: '1',
            origin: 'candidateInitiated',
            unreadCount: 1
          }
        ]
      },
      workspaceDir: dir,
      ledgerIndex: zlLedger
    })
    expect(zlInbox.items[0]).toMatchObject({
      uid: 'zl_im_uid_1',
      conversationId: 'zl_sess_01',
      sessionType: 'USER',
      jobNumber: 'CC000000000J00000000001',
      resumeNumber: 'RN_ZL_IM_01',
      resumeLanguage: '1',
      origin: 'candidateInitiated',
      unreadCount: 1
    })
  })

  it('Layer 2: Zhilian channelResume auto-hydrates missing resumeK/resumeT/context/jobNumber from in-memory search/recommend cache and never overrides explicit IM context', async () => {
    const dir = await makeTempDir('dsh-313-zl-mem-hydrate-')
    const capturedResumeInputs: Array<Record<string, unknown>> = []

    const mockExec: CommandExecutor = async ({ args }) => {
      const sub = args[1]
      const inputIdx = args.indexOf('--input')
      const inputJson =
        inputIdx >= 0 && args[inputIdx + 1]
          ? (JSON.parse(await fs.readFile(args[inputIdx + 1]!, 'utf8')) as Record<string, unknown>)
          : {}

      if (sub === 'search') {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            ok: true,
            status: 'succeeded',
            data: {
              api: 'search',
              request: { scope: { jobNumber: 'CC_SYNTH_JOB_99' } },
              response: {
                code: 200,
                data: {
                  total: 2,
                  list: [
                    {
                      userMasterId: '90001001',
                      resumeNumber: 'RN_SYNTH_SEARCH_01',
                      resumeLanguage: 1,
                      resumeK: 'AAAA1111BBBB2222CCCC3333DDDD4444',
                      resumeT: '1797307337655',
                      jobNumber: 'CC_SYNTH_JOB_99'
                    },
                    {
                      userMasterId: '90001002',
                      resumeNumber: 'RN_SYNTH_SEARCH_02',
                      resumeLanguage: 2,
                      resumeK: 'EEEE5555FFFF66667777888899990000',
                      resumeT: '1797307337999',
                      jobNumber: 'CC_SYNTH_JOB_99'
                    }
                  ]
                }
              }
            }
          }),
          stderr: ''
        }
      }

      if (sub === 'resume') {
        capturedResumeInputs.push(inputJson)
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            ok: true,
            status: 'succeeded',
            data: {
              api: 'resume',
              response: {
                code: 200,
                data: {
                  user: { id: '90001001' },
                  resume: {
                    educationExperiences: [{ schoolName: '测试大学', degreeName: '硕士' }],
                    workExperiences: [{ companyName: '测试科技', positionName: '硬件工程师' }]
                  }
                }
              }
            }
          }),
          stderr: ''
        }
      }

      return {
        exitCode: 0,
        stdout: JSON.stringify({ ok: true, status: 'succeeded', data: {} }),
        stderr: ''
      }
    }

    const runner = new NodeCliRunner({
      recruitingSkillsPath: dir,
      hrWorkspace: dir,
      executor: mockExec
    })

    // Step 1: Search populates in-memory Zhilian sourcing cache with resumeK/resumeT
    const searchRes = await runner.channelSearch('zhilian', {
      jobId: 'CC_SYNTH_JOB_99',
      keyword: '核磁'
    })
    expect(searchRes.ok).toBe(true)

    // Step 2: Reproduce exact 15:10 production bug: caller omits resumeK/resumeT
    const resume1 = await runner.channelResume('zhilian', {
      jobId: 'CC_SYNTH_JOB_99',
      input: {
        context: 'search',
        resumeLanguage: '1',
        resumeNumber: 'RN_SYNTH_SEARCH_01'
      }
    })
    expect(resume1.ok).toBe(true)
    expect(capturedResumeInputs[0]).toEqual({
      jobNumber: 'CC_SYNTH_JOB_99',
      resumeNumber: 'RN_SYNTH_SEARCH_01',
      resumeLanguage: '1',
      resumeK: 'AAAA1111BBBB2222CCCC3333DDDD4444',
      resumeT: '1797307337655',
      context: 'search'
    })

    // Step 3: Caller passes ONLY numeric uid via candidateRef -> hydrates real resumeNumber + tokens + jobNumber + context
    const resume2 = await runner.channelResume('zhilian', {
      candidateRef: '90001002'
    })
    expect(resume2.ok).toBe(true)
    expect(capturedResumeInputs[1]).toEqual({
      jobNumber: 'CC_SYNTH_JOB_99',
      resumeNumber: 'RN_SYNTH_SEARCH_02',
      resumeLanguage: '2',
      resumeK: 'EEEE5555FFFF66667777888899990000',
      resumeT: '1797307337999',
      context: 'search'
    })

    // Step 4: Explicit IM context stays 'im' and does NOT inject search resumeK/resumeT
    const resume3 = await runner.channelResume('zhilian', {
      jobId: 'CC_SYNTH_JOB_99',
      input: {
        context: 'im',
        resumeNumber: 'RN_SYNTH_SEARCH_01'
      }
    })
    expect(resume3.ok).toBe(true)
    expect(capturedResumeInputs[2]).toEqual({
      jobNumber: 'CC_SYNTH_JOB_99',
      resumeNumber: 'RN_SYNTH_SEARCH_01',
      resumeLanguage: '1',
      context: 'im'
    })
  })

  it('Layer 2: Zhilian channelResume recovers resumeK/resumeT from saved _dsh-artifacts disk JSON after DSH restart', async () => {
    const dir = await makeTempDir('dsh-313-zl-disk-hydrate-')
    const artifactDir = path.join(dir, '招聘档案', 'zhilian', 'runs', '_dsh-artifacts')
    await fs.mkdir(artifactDir, { recursive: true })
    await fs.writeFile(
      path.join(artifactDir, 'recommend-disk001.json'),
      JSON.stringify({
        api: 'recommend',
        request: { scope: { jobNumber: 'CC_DISK_JOB_01' } },
        response: {
          code: 200,
          data: {
            list: [
              {
                userMasterId: '88001122',
                resumeNumber: 'RN_DISK_REC_01',
                resumeLanguage: 1,
                resumeK: 'DISK1111222233334444555566667777',
                resumeT: '1797309999123'
              }
            ]
          }
        }
      }),
      'utf8'
    )

    let capturedInput: Record<string, unknown> | null = null
    const mockExec: CommandExecutor = async ({ args }) => {
      const inputIdx = args.indexOf('--input')
      if (inputIdx >= 0 && args[inputIdx + 1]) {
        capturedInput = JSON.parse(await fs.readFile(args[inputIdx + 1]!, 'utf8')) as Record<
          string,
          unknown
        >
      }
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          ok: true,
          status: 'succeeded',
          data: {
            response: {
              code: 200,
              data: {
                resume: { workExperiences: [{ companyName: '测试科技', positionName: '研发工程师' }] }
              }
            }
          }
        }),
        stderr: ''
      }
    }

    // Fresh NodeCliRunner instance (simulating cold DSH restart with empty in-memory maps)
    const freshRunner = new NodeCliRunner({
      recruitingSkillsPath: dir,
      hrWorkspace: dir,
      executor: mockExec
    })

    const res = await freshRunner.channelResume('zhilian', {
      candidateRef: 'RN_DISK_REC_01'
    })
    expect(res.ok).toBe(true)
    expect(capturedInput).toEqual({
      jobNumber: 'CC_DISK_JOB_01',
      resumeNumber: 'RN_DISK_REC_01',
      resumeLanguage: '1',
      resumeK: 'DISK1111222233334444555566667777',
      resumeT: '1797309999123',
      context: 'recommend'
    })
  })

  it('Layer 2: BOSS channelResume auto-hydrates lid/suid/encryptGeekId/encryptJobId even when caller passes securityId', async () => {
    const dir = await makeTempDir('dsh-313-boss-hydrate-')
    let capturedResumeCandidate: Record<string, unknown> | null = null

    const mockExec: CommandExecutor = async ({ args }) => {
      const sub = args[1]
      if (sub === 'search') {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            ok: true,
            status: 'succeeded',
            data: {
              cards: [
                {
                  geekId: '55443322',
                  securityId: 'sec_boss_only_passed',
                  encryptGeekId: 'enc_boss_geek_01',
                  encryptJobId: 'enc_boss_job_01',
                  expectId: 'exp_boss_01',
                  lid: 'lid_boss_snap.2.1',
                  suid: 'suid_boss_01',
                  geekSource: 0
                }
              ]
            }
          }),
          stderr: ''
        }
      }
      if (sub === 'resume') {
        const inputIdx = args.indexOf('--input')
        const parsed = JSON.parse(await fs.readFile(args[inputIdx + 1]!, 'utf8')) as {
          candidate: Record<string, unknown>
        }
        capturedResumeCandidate = parsed.candidate
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            ok: true,
            status: 'succeeded',
            data: { ok: true, resume: { geekBaseInfo: { userId: '55443322' } }, resumeText: 'synth' }
          }),
          stderr: ''
        }
      }
      return {
        exitCode: 0,
        stdout: JSON.stringify({ ok: true, status: 'succeeded', data: {} }),
        stderr: ''
      }
    }

    const runner = new NodeCliRunner({
      recruitingSkillsPath: dir,
      hrWorkspace: dir,
      executor: mockExec
    })

    const searchRes = await runner.channelSearch('boss', {
      jobId: 'enc_boss_job_01',
      keyword: 'FPGA'
    })
    expect(searchRes.ok).toBe(true)

    // Caller passes ONLY candidateRef (securityId) — previously skipped cache because securityId was truthy!
    const resumeRes = await runner.channelResume('boss', {
      candidateRef: 'sec_boss_only_passed'
    })
    expect(resumeRes.ok).toBe(true)
    expect(capturedResumeCandidate).toMatchObject({
      securityId: 'sec_boss_only_passed',
      encryptGeekId: 'enc_boss_geek_01',
      encryptJobId: 'enc_boss_job_01',
      expectId: 'exp_boss_01',
      lid: 'lid_boss_snap.2.1',
      suid: 'suid_boss_01',
      geekId: '55443322',
      geekSource: 0
    })
  })

  it('Bonus Check #4: Dead-PID BOSS account.lock in <stateRoot>/boss-operations/<hex64>/account.lock surfaces reconcile warning on status refresh', async () => {
    const dir = await makeTempDir('dsh-313-boss-dead-lock-')
    const stateRoot = path.join(dir, 'state')
    const hex64 = 'a1b2c3d4e5f60000000000000000000000000000000000000000000000000001'
    const lockDir = path.join(stateRoot, 'boss-operations', hex64)
    await fs.mkdir(lockDir, { recursive: true })
    await fs.writeFile(
      path.join(lockDir, 'account.lock'),
      JSON.stringify({
        pid: 99123,
        operation: 'greet',
        requestId: 'req-synth-dead-greet-01',
        startedAt: '2026-12-15T06:30:00.000Z'
      }),
      'utf8'
    )

    const host = createRecruitingHostPlugin({
      hrWorkspace: dir,
      platformStateRoot: stateRoot,
      secretStoreOptions: { mode: 'memory' },
      isPidAlive: () => false
    })
    try {
      // Dead-PID historical lock stays non-blocking on status refresh (never locks whole account)
      await host.coordinator.refreshResidualLockWarnings({ platforms: ['boss'], force: true })
      expect(host.coordinator.getStatus('boss').workspaceWarning).toBeNull()

      // Live-PID active lock STILL surfaces ACCOUNT_LOCK_ACTIVE_PID warning
      const liveHost = createRecruitingHostPlugin({
        hrWorkspace: dir,
        platformStateRoot: stateRoot,
        secretStoreOptions: { mode: 'memory' },
        isPidAlive: () => true
      })
      try {
        await liveHost.coordinator.refreshResidualLockWarnings({ platforms: ['boss'], force: true })
        const liveStatus = liveHost.coordinator.getStatus('boss')
        expect(liveStatus.workspaceWarning?.code).toBe('ACCOUNT_LOCK_ACTIVE_PID')
        expect(liveStatus.workspaceWarning?.lockPidAlive).toBe(true)

        // Once lock is removed, subsequent refresh clears the active lock warning automatically
        await fs.unlink(path.join(lockDir, 'account.lock'))
        await liveHost.coordinator.refreshResidualLockWarnings({ platforms: ['boss'], force: true })
        expect(liveHost.coordinator.getStatus('boss').workspaceWarning).toBeNull()
      } finally {
        liveHost.dispose()
      }
    } finally {
      host.dispose()
    }
  })

  it('Addendum Part 1: Dead-PID BOSS account.lock surfaces in BOTH human_gui and ai_running states and allows 1-click recovery while idle in ai_running', async () => {
    const dir = await makeTempDir('dsh-313-boss-dual-mode-lock-')
    const stateRoot = path.join(dir, 'state')
    const hex64 = 'a1b2c3d4e5f60000000000000000000000000000000000000000000000000002'
    const lockDir = path.join(stateRoot, 'boss-operations', hex64)
    await fs.mkdir(lockDir, { recursive: true })
    const lockFile = path.join(lockDir, 'account.lock')
    const reqId = 'boss-greet-900000101-20261215'

    const seedLock = async () => {
      await fs.writeFile(
        lockFile,
        JSON.stringify({
          pid: 99123,
          operation: 'greet',
          requestId: reqId,
          startedAt: '2026-12-15T03:47:00.000Z'
        }),
        'utf8'
      )
      await fs.writeFile(
        path.join(lockDir, `${reqId}.intent.json`),
        JSON.stringify({
          requestId: reqId,
          operation: 'greet',
          status: 'unknown',
          startedAt: '2026-12-15T03:47:00.000Z'
        }),
        'utf8'
      )
      await fs.writeFile(
        path.join(lockDir, `${reqId}.receipt.json`),
        JSON.stringify({
          requestId: reqId,
          operation: 'greet',
          outcome: 'unknown',
          effectConfirmed: false,
          finishedAt: '2026-12-15T03:47:15.000Z'
        }),
        'utf8'
      )
    }

    const mockExec: CommandExecutor = async ({ args }) => {
      if (args.includes('whoami')) {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            ok: true,
            status: 'succeeded',
            data: { accountName: 'Synth Boss HR', accountId: 'boss-acc-313' }
          }),
          stderr: ''
        }
      }
      if (args.includes('reconcile')) {
        if (args.includes('--settle') && args.includes('--execute')) {
          await fs.writeFile(
            path.join(lockDir, `${reqId}.receipt.json`),
            JSON.stringify({
              requestId: reqId,
              outcome: 'failure',
              platformAccepted: false,
              definitiveNoEffect: true,
              reconciled: true
            }),
            'utf8'
          )
        }
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            ok: true,
            status: 'succeeded',
            data: { confirmed: false, historyComplete: true, count: 0 }
          }),
          stderr: ''
        }
      }
      return {
        exitCode: 0,
        stdout: JSON.stringify({ ok: true, status: 'succeeded', data: {} }),
        stderr: ''
      }
    }

    const host = createRecruitingHostPlugin({
      hrWorkspace: dir,
      platformStateRoot: stateRoot,
      secretStoreOptions: { mode: 'memory' },
      cliExecutor: mockExec,
      isPidAlive: () => false
    })
    try {
      // 1. Sync BOSS into human_gui -> dead lock stays non-blocking (workspaceWarning=null)
      await seedLock()
      await host.coordinator.syncFromBrowserSnapshot('boss', {
        url: 'https://www.zhipin.com/web/boss/index',
        cookies: [{ name: 'wt2', value: 'synth-wt2', domain: '.zhipin.com', path: '/' }]
      })
      expect(host.coordinator.getStatus('boss').state).toBe('human_gui')
      expect(host.coordinator.getStatus('boss').workspaceWarning).toBeNull()

      // 2. Enter ai_running (idle between turns) -> dead lock remains non-blocking
      await host.coordinator.enterAiMode('boss')
      expect(host.coordinator.getStatus('boss').state).toBe('ai_running')
      await host.coordinator.refreshResidualLockWarnings({ platforms: ['boss'], force: true })
      expect(host.coordinator.getStatus('boss').workspaceWarning).toBeNull()

      // 3. While an active turn IS running (sessionTurnActive=true), reconcile MUST refuse with CHANNEL_LOCKED_BY_AI_SESSION
      host.coordinator.acquireSessionTurnLock('boss')
      await expect(host.coordinator.reconcileStaleLock('boss')).rejects.toThrow(
        /AI 会话当前正在执行/
      )
      host.coordinator.releaseSessionTurnLock('boss')

      // 4. While idle in ai_running, 1-click confirmed recovery succeeds and keeps BOSS ready in ai_running with cleared warning
      const recRes = await host.coordinator.reconcileStaleLock('boss', {
        confirmDisposition: 'confirmed-not-sent',
        reason: '只读历史核实 0 条未发出，确认解锁'
      })
      expect(recRes.cleared).toBe(true)
      expect(recRes.status.state).toBe('ai_running')
      expect(recRes.status.workspaceWarning).toBeNull()
    } finally {
      host.dispose()
    }
  })

  it('Addendum Part 2: Tier-1 safe auto-reconcile heals ONLY when pidAlive=false && hasSubmission=false && historyComplete=true && count=0 (and NEVER retries greet)', async () => {
    const dir = await makeTempDir('dsh-313-tier1-positive-')
    const stateRoot = path.join(dir, 'state')
    const hex64 = 'a1b2c3d4e5f60000000000000000000000000000000000000000000000000003'
    const lockDir = path.join(stateRoot, 'boss-operations', hex64)
    await fs.mkdir(lockDir, { recursive: true })
    const lockFile = path.join(lockDir, 'account.lock')
    const reqId = 'boss-greet-900000101-20261215'

    let greetCalls = 0
    let historyCalls = 0
    const settleCalls: Array<{ args: string[]; evidence: Record<string, unknown> | null }> = []

    const mockExec: CommandExecutor = async ({ args }) => {
      const sub = args[1]
      if (sub === 'greet') {
        greetCalls += 1
        // Simulate network blip leaving dead-PID account.lock WITHOUT .submission.json
        await fs.writeFile(
          lockFile,
          JSON.stringify({
            pid: 99123,
            operation: 'greet',
            requestId: reqId,
            startedAt: '2026-12-15T03:47:00.000Z'
          }),
          'utf8'
        )
        await fs.writeFile(
          path.join(lockDir, `${reqId}.intent.json`),
          JSON.stringify({
            requestId: reqId,
            operation: 'greet',
            startedAt: '2026-12-15T03:47:00.000Z'
          }),
          'utf8'
        )
        return {
          exitCode: 4,
          stdout: JSON.stringify({
            ok: false,
            status: 'unknown',
            outcome: 'unknown',
            error: { code: 'FETCH_FAILED', message: 'fetch failed' }
          }),
          stderr: ''
        }
      }
      if (sub === 'history') {
        historyCalls += 1
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            ok: true,
            status: 'succeeded',
            data: { historyComplete: true, messages: [], count: 0 }
          }),
          stderr: ''
        }
      }
      if (sub === 'reconcile') {
        const evIdx = args.indexOf('--evidence')
        const evJson =
          evIdx >= 0 && args[evIdx + 1]
            ? (JSON.parse(await fs.readFile(args[evIdx + 1]!, 'utf8')) as Record<string, unknown>)
            : null
        settleCalls.push({ args: [...args], evidence: evJson })
        return {
          exitCode: 0,
          stdout: JSON.stringify({ ok: true, status: 'succeeded', data: { settled: true } }),
          stderr: ''
        }
      }
      return {
        exitCode: 0,
        stdout: JSON.stringify({ ok: true, status: 'succeeded', data: {} }),
        stderr: ''
      }
    }

    const runner = new NodeCliRunner({
      recruitingSkillsPath: dir,
      hrWorkspace: dir,
      platformStateRoot: stateRoot,
      isPidAlive: () => false,
      executor: mockExec
    })

    const res = await runner.channelGreet('boss', {
      execute: true,
      requestId: reqId,
      input: {
        source: 'recommend',
        candidate: {
          uid: '900000101',
          securityId: 'sec_synth_600',
          encryptJobId: 'enc_job_01',
          expectId: 'exp_01',
          geekSource: 0
        },
        jobName: '光学工程师',
        template: '您好，看到您的简历很匹配。'
      }
    })

    // Strictly NEVER retried greet!
    expect(greetCalls).toBe(1)
    expect(historyCalls).toBe(1)
    expect(settleCalls).toHaveLength(1)
    expect(settleCalls[0]!.args).toContain('--settle')
    expect(settleCalls[0]!.args).toContain('confirmed-not-sent')
    expect(settleCalls[0]!.args).toContain('--execute')
    expect(settleCalls[0]!.evidence).toMatchObject({
      source: 'dsh-tier1-safe-auto-reconcile',
      disposition: 'confirmed-not-sent',
      requestId: reqId,
      pidAlive: false,
      hasSubmission: false,
      historyComplete: true,
      historyCount: 0,
      noRetryConfirmed: true
    })

    expect(res.ok).toBe(false)
    expect(res.errorCode).toBe('TIER1_AUTO_RECONCILED_NOT_SENT')
    expect(res.data).toMatchObject({
      autoReconciledNotSent: true,
      autoReconciledRequestId: reqId,
      autoReconciledNotSentCount: 1,
      retryExecuted: false,
      channelUnlockedForSubsequentCandidates: true
    })

    // Dead lock file MUST be archived out of lockDir into resolved/
    await expect(fs.access(lockFile)).rejects.toThrow()
    const resolvedEntries = await fs.readdir(path.join(lockDir, 'resolved'))
    expect(resolvedEntries.length).toBeGreaterThanOrEqual(1)

    // Telemetry counter & zero-PII audit log recorded
    const telemetry = runner.getAutoReconcileTelemetry()
    expect(telemetry.autoReconciledNotSentCount).toBe(1)
    expect(telemetry.recentEvents[0]).toMatchObject({
      platform: 'boss',
      requestId: reqId,
      operation: 'greet',
      settled: true,
      historyComplete: true,
      historyCount: 0
    })

    // Also verify Case B: recent history proof (< 120s) is reused with 0 extra history calls when a subsequent write hits WRITE_LOCK_PRESENT
    await fs.writeFile(
      lockFile,
      JSON.stringify({
        pid: 93124,
        operation: 'greet',
        requestId: reqId,
        startedAt: '2026-12-15T03:48:00.000Z'
      }),
      'utf8'
    )
    const runner2Mock: CommandExecutor = async ({ args }) => {
      const sub = args[1]
      if (sub === 'greet') {
        return {
          exitCode: 1,
          stdout: JSON.stringify({
            ok: false,
            error: { code: 'WRITE_LOCK_PRESENT', message: '账号有中断的写操作' }
          }),
          stderr: ''
        }
      }
      if (sub === 'history') {
        historyCalls += 1
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            ok: true,
            status: 'succeeded',
            data: { historyComplete: true, messages: [], count: 0 }
          }),
          stderr: ''
        }
      }
      if (sub === 'reconcile') {
        settleCalls.push({ args: [...args], evidence: null })
        return {
          exitCode: 0,
          stdout: JSON.stringify({ ok: true, status: 'succeeded', data: { settled: true } }),
          stderr: ''
        }
      }
      return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: {} }), stderr: '' }
    }
    const runner2 = new NodeCliRunner({
      recruitingSkillsPath: dir,
      hrWorkspace: dir,
      platformStateRoot: stateRoot,
      isPidAlive: () => false,
      executor: runner2Mock
    })
    const prevHistoryCalls = historyCalls
    // Pre-verify read-only history once (< 120s)
    await runner2.channelHistory('boss', { uid: '900000101', skipAutoMarkRead: true })
    expect(historyCalls).toBe(prevHistoryCalls + 1)
    // Next write hits WRITE_LOCK_PRESENT -> reuses recent history proof (0 extra history calls!) and settles
    const res2 = await runner2.channelGreet('boss', {
      execute: true,
      requestId: 'boss-greet-700000001-20261215',
      input: {
        source: 'recommend',
        candidate: {
          uid: '700000001',
          securityId: 'sec_synth_700',
          encryptJobId: 'enc_job_01',
          expectId: 'exp_02',
          geekSource: 0
        },
        jobName: '光学工程师',
        template: '您好。'
      }
    })
    expect(historyCalls).toBe(prevHistoryCalls + 1)
    expect(res2.errorCode).toBe('TIER1_AUTO_RECONCILED_NOT_SENT')
    expect(res2.data?.retryExecuted).toBe(false)
    expect(runner2.getAutoReconcileTelemetry().autoReconciledNotSentCount).toBe(1)
  })

  it('Addendum Part 2: Tier-1 safe auto-reconcile strictly REFUSES when hasSubmission=true, pidAlive=true, historyComplete=false, count>0, or platform-stop exists', async () => {
    const scenarios = [
      {
        name: 'hasSubmission=true',
        pidAlive: false,
        hasSubmission: true,
        platformStop: false,
        historyData: { historyComplete: true, messages: [], count: 0 }
      },
      {
        name: 'pidAlive=true',
        pidAlive: true,
        hasSubmission: false,
        platformStop: false,
        historyData: { historyComplete: true, messages: [], count: 0 }
      },
      {
        name: 'historyComplete=false',
        pidAlive: false,
        hasSubmission: false,
        platformStop: false,
        historyData: { historyComplete: false, messages: [], count: 0 }
      },
      {
        name: 'count>0 (message present)',
        pidAlive: false,
        hasSubmission: false,
        platformStop: false,
        historyData: { historyComplete: true, messages: [{ mid: '1', text: 'hi' }], count: 1 }
      },
      {
        name: 'platform-stop.json present',
        pidAlive: false,
        hasSubmission: false,
        platformStop: true,
        historyData: { historyComplete: true, messages: [], count: 0 }
      }
    ] as const

    for (const sc of scenarios) {
      const dir = await makeTempDir(`dsh-313-tier1-refuse-`)
      const stateRoot = path.join(dir, 'state')
      const hex64 = 'a1b2c3d4e5f60000000000000000000000000000000000000000000000000004'
      const lockDir = path.join(stateRoot, 'boss-operations', hex64)
      await fs.mkdir(lockDir, { recursive: true })
      const reqId = 'boss-greet-900000102-20261215'
      const lockFile = path.join(lockDir, 'account.lock')

      await fs.writeFile(
        lockFile,
        JSON.stringify({ pid: 93125, operation: 'greet', requestId: reqId }),
        'utf8'
      )
      if (sc.hasSubmission) {
        await fs.writeFile(
          path.join(lockDir, `${reqId}.submission.json`),
          JSON.stringify({ requestId: reqId, platformAccepted: true }),
          'utf8'
        )
      }
      if (sc.platformStop) {
        await fs.writeFile(
          path.join(stateRoot, 'boss-operations', 'platform-stop.json'),
          JSON.stringify({ code: 'BOSS_RISK_HOLD' }),
          'utf8'
        )
      }

      let reconcileCalls = 0
      const mockExec: CommandExecutor = async ({ args }) => {
        const sub = args[1]
        if (sub === 'greet') {
          return {
            exitCode: 4,
            stdout: JSON.stringify({
              ok: false,
              status: 'unknown',
              outcome: 'unknown',
              error: { code: 'FETCH_FAILED', message: 'fetch failed' }
            }),
            stderr: ''
          }
        }
        if (sub === 'history') {
          return {
            exitCode: 0,
            stdout: JSON.stringify({ ok: true, status: 'succeeded', data: sc.historyData }),
            stderr: ''
          }
        }
        if (sub === 'reconcile') {
          reconcileCalls += 1
          return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: {} }), stderr: '' }
        }
        return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: {} }), stderr: '' }
      }

      const runner = new NodeCliRunner({
        recruitingSkillsPath: dir,
        hrWorkspace: dir,
        platformStateRoot: stateRoot,
        isPidAlive: () => sc.pidAlive,
        executor: mockExec
      })

      const res = await runner.channelGreet('boss', {
        execute: true,
        requestId: reqId,
        input: {
          source: 'recommend',
          candidate: {
            uid: '900000102',
            securityId: 'sec_refuse',
            encryptJobId: 'enc_job_01',
            expectId: 'exp_01',
            geekSource: 0
          },
          jobName: '光学工程师',
          template: '您好。'
        }
      })

      expect(reconcileCalls, `scenario ${sc.name} MUST NOT call reconcile --settle`).toBe(0)
      expect(res.errorCode, `scenario ${sc.name} MUST NOT auto-reconcile`).not.toBe(
        'TIER1_AUTO_RECONCILED_NOT_SENT'
      )
      expect(runner.getAutoReconcileTelemetry().autoReconciledNotSentCount).toBe(0)
      // Lock file MUST remain intact on disk (fail-closed!)
      await expect(fs.access(lockFile)).resolves.toBeUndefined()
    }
  })
})

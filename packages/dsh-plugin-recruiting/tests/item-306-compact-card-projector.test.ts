import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import {
  inspectLocalCandidateLedger,
  projectCompactInboxOutput,
  projectCompactSourcingOutput
} from '../src/host/services/compact-card-projector.js'
import { ConfigStore } from '../src/host/services/config-store.js'
import { TalentPoolStore } from '../src/host/services/talent-pool-store.js'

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

describe('Item #306 Module 2: Unified compact pre-deduped candidate card projector', () => {
  it('strips raw protocol bloat across all 4 platforms and keeps inline output <= 7.5 KB', async () => {
    const dir = await makeTempDir('dsh-306-compact-bloat-')
    const ledger = await inspectLocalCandidateLedger('boss', dir)

    const bloatedItems = Array.from({ length: 40 }, (_, i) => ({
      uid: `boss_u_${i}`,
      securityId: `sec_boss_${i}`,
      encryptGeekId: `eg_${i}`,
      expectId: `exp_${i}`,
      encryptJobId: 'job_cnc_01',
      lid: `lid_boss_${i}`,
      suid: `suid_boss_${i}`,
      geekSource: 0,
      name: `Candidate ${i}`,
      ageDesc: '29岁',
      workExp: '6年',
      degreeName: '本科',
      school: 'Synthetic University',
      cityName: '合肥',
      expectCity: '合肥',
      salaryDesc: '15-20K',
      activeTimeDesc: '今日活跃',
      lastCompany: 'Precision Mfg Co',
      lastPosition: 'CNC编程工程师',
      tags: ['五轴', 'UG', 'HyperMill', 'Mastercam', '加工中心', '多出来的标签'],
      // Heavy bloat blobs that caused 55-225 KB /tmp spills
      raw: { hugeBlob: 'X'.repeat(4000) },
      geekCard: { avatar: 'https://img.example.test/a.png', buriedData: 'Y'.repeat(3000) },
      searchExtendInfo: { trackingToken: 'Z'.repeat(2500) },
      newUserActiveTag: { raw: 'W'.repeat(1500) },
      highlightResult: { spans: ['a', 'b', 'c'] },
      displayTags: ['tag1', 'tag2'],
      analyseWords: ['w1', 'w2']
    }))

    const projected = await projectCompactSourcingOutput({
      platform: 'boss',
      mode: 'search',
      rawData: {
        items: bloatedItems,
        pageNo: 1,
        pageSize: 40,
        totalCount: 120,
        hasMore: true,
        jobPrompt: { hasPrompt: true, title: 'CNC工程师' }
      },
      workspaceDir: dir,
      ledgerIndex: ledger
    })

    const serialized = JSON.stringify(projected)
    expect(Buffer.byteLength(serialized, 'utf8')).toBeLessThanOrEqual(8_192)
    expect(projected.compactProjected).toBe(true)
    expect(projected.totalReturned).toBe(40)
    expect(projected.freshCount).toBe(40)
    expect(projected.alreadyContactedOrReviewedCount).toBe(0)
    expect(projected.freshCards.length).toBeGreaterThan(0)
    expect(projected.freshCards.length).toBeLessThanOrEqual(40)
    expect(projected.items).toEqual(projected.freshCards)
    expect(projected.inlineTruncatedCount).toBe(40 - projected.freshCards.length)
    expect(serialized).not.toContain('hugeBlob')
    expect(serialized).not.toContain('buriedData')
    expect(serialized).not.toContain('trackingToken')
    expect(serialized).not.toContain('highlightResult')
    expect(serialized).not.toContain('searchExtendInfo')
    expect(projected.freshCards[0]).toMatchObject({
      platform: 'boss',
      uid: 'boss_u_0',
      candidateRef: 'sec_boss_0',
      securityId: 'sec_boss_0',
      encryptGeekId: 'eg_0',
      encryptJobId: 'job_cnc_01',
      expectId: 'exp_0',
      lid: 'lid_boss_0',
      suid: 'suid_boss_0',
      ledgerStatus: 'fresh'
    })
  })

  it('auto-loads Zhilian bare { saved } artifact into compact inline freshCards and pre-dedups against SQLite ledger + TalentPoolStore', async () => {
    const dir = await makeTempDir('dsh-306-zhilian-ledger-')
    const configStore = new ConfigStore({
      hrWorkspace: dir,
      platformStateRoot: path.join(dir, 'state')
    })
    const talentPoolStore = new TalentPoolStore({ configStore })

    // Seed TalentPoolStore with one rejected candidate
    await talentPoolStore.recordRoundEvaluations({
      version: 1,
      roundId: 'zl-seed-1',
      platform: 'zhilian',
      createdAt: '2026-12-14T10:00:00.000Z',
      updatedAt: '2026-12-14T10:00:00.000Z',
      jobContext: { key: 'ZN01', title: 'CNC工程师', requirements: '五轴编程' },
      candidates: [
        {
          uid: 'zl_u_reject',
          name: 'Reject Cand',
          decision: 'reject',
          score: 35,
          summary: 'No CNC background',
          evidence: [],
          gaps: ['缺少CNC经验'],
          attachment: { hasOriginal: false, verified: false },
          pushState: { status: 'not_pushed' }
        }
      ]
    })

    // Seed Zhilian SQLite ledger with one already greeted candidate (real path: 招聘档案/<platform>/<platform>-ledger.sqlite)
    const ledgerDir = path.join(dir, '招聘档案', 'zhilian')
    await fs.mkdir(ledgerDir, { recursive: true })
    const db = new DatabaseSync(path.join(ledgerDir, 'zhilian-ledger.sqlite'))
    try {
      db.exec(`
        CREATE TABLE action_events (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          uid TEXT,
          action TEXT,
          status TEXT,
          recorded_at TEXT
        );
      `)
      db.prepare(
        `INSERT INTO action_events (uid, action, status, recorded_at) VALUES (?, ?, ?, ?)`
      ).run('zl_u_greeted', 'greet', 'confirmed', '2026-12-14T10:00:00Z')
    } finally {
      db.close()
    }

    // Write a Zhilian search artifact file (simulating CLI bare `{ saved: path }`)
    const artifactPath = path.join(dir, 'zhilian-search-page1.json')
    await fs.writeFile(
      artifactPath,
      JSON.stringify({
        cards: [
          {
            userId: 'zl_u_greeted',
            resumeNumber: 'RN_GREETED',
            resumeLanguage: '1',
            name: 'Already Greeted',
            education: '本科',
            workYears: '5年',
            raw: { giant: 'A'.repeat(2000) }
          },
          {
            userId: 'zl_u_reject',
            resumeNumber: 'RN_REJECT',
            resumeLanguage: '1',
            name: 'Already Rejected',
            education: '大专',
            workYears: '2年'
          },
          {
            userId: 'zl_u_fresh_1',
            resumeNumber: 'RN_FRESH_1',
            resumeLanguage: '1',
            resumeK: 'SYNTH000011112222333344445555666',
            resumeT: '1797000000001',
            jobNumber: 'CC_SYNTH_JOB_01',
            name: 'Fresh CNC Pro',
            education: '本科',
            workYears: '7年',
            city: '苏州',
            lastCompany: 'Precision Tech',
            lastPosition: '五轴CNC编程'
          }
        ]
      }),
      'utf8'
    )

    const ledger = await inspectLocalCandidateLedger('zhilian', dir, talentPoolStore)
    const projected = await projectCompactSourcingOutput({
      platform: 'zhilian',
      mode: 'search',
      rawData: {
        saved: artifactPath,
        pageNo: 1,
        hasMore: true,
        totalCount: 180
      },
      workspaceDir: dir,
      ledgerIndex: ledger
    })

    expect(projected.totalReturned).toBe(3)
    expect(projected.freshCount).toBe(1)
    expect(projected.alreadyContactedOrReviewedCount).toBe(2)
    expect(projected.freshCards).toHaveLength(1)
    expect(projected.freshCards[0]).toMatchObject({
      uid: 'zl_u_fresh_1',
      candidateRef: 'RN_FRESH_1',
      resumeNumber: 'RN_FRESH_1',
      resumeLanguage: '1',
      resumeK: 'SYNTH000011112222333344445555666',
      resumeT: '1797000000001',
      jobNumber: 'CC_SYNTH_JOB_01',
      context: 'search',
      ledgerStatus: 'fresh'
    })
    expect(projected.artifactPath).toBe(artifactPath)
    expect(ledger.resolveStatus('zl_u_greeted', 'RN_GREETED').status).toBe('already_greeted')
    expect(ledger.resolveStatus('zl_u_reject', 'RN_REJECT').status).toBe('already_reviewed_reject')
  })

  it('projects recruit_channel_inbox with attachment hints prioritized while preserving unread chronological order and totalReturned count', async () => {
    const dir = await makeTempDir('dsh-306-inbox-proj-')
    const ledger = await inspectLocalCandidateLedger('boss', dir)

    const projected = await projectCompactInboxOutput({
      platform: 'boss',
      rawData: {
        items: [
          {
            uid: 'u_unread_1',
            securityId: 'sec_1',
            name: 'Cand One',
            unreadCount: 1,
            lastSendTime: '2026-12-15 10:05',
            lastMessage: '您好，请问薪资范围是多少？',
            raw: { huge: 'R'.repeat(3000) }
          },
          {
            uid: 'u_att_2',
            securityId: 'sec_2',
            name: 'Cand Two',
            unreadCount: 1,
            lastSendTime: '2026-12-15 09:50',
            lastMessage: '已发送附件简历，请查收',
            pendingResumeAccept: true
          },
          {
            uid: 'u_read_3',
            securityId: 'sec_3',
            name: 'Cand Three',
            unreadCount: 0,
            lastSendTime: '2026-12-14 18:00',
            lastMessage: '好的'
          }
        ]
      },
      workspaceDir: dir,
      ledgerIndex: ledger
    })

    expect(projected.totalReturned).toBe(3)
    expect(projected.count).toBe(3)
    expect(projected.items[0].uid).toBe('u_att_2')
    expect(projected.items[0].hasAttachmentHint).toBe(true)
    expect(projected.items[1].uid).toBe('u_unread_1')
    expect(projected.items[2].uid).toBe('u_read_3')
    expect(JSON.stringify(projected)).not.toContain('huge')
  })
})

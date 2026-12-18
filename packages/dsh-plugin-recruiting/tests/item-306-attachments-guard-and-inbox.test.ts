import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { createRecruitingHostPlugin } from '../src/host/index.js'
import type { CommandExecutor } from '../src/host/services/node-cli-runner.js'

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

describe('Item #306 Module 3: Zero-HTTP attachments pre-guard + incremental inbox default', () => {
  it('blocks attachments on un-greeted candidates in 0ms/0 HTTP, short-circuits unchanged chats within 25m, and allows force=true', async () => {
    const dir = await makeTempDir('dsh-306-att-guard-')
    const cliInvocations: string[][] = []

    // Seed BOSS SQLite ledger with one greeted candidate (u_greeted_1)
    const bossLedgerDir = path.join(dir, '招聘档案', 'boss')
    await fs.mkdir(bossLedgerDir, { recursive: true })
    const db = new DatabaseSync(path.join(bossLedgerDir, 'boss-ledger.sqlite'))
    try {
      db.exec(`
        CREATE TABLE greetings (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          uid TEXT,
          payload_json TEXT
        );
      `)
      db.prepare(`INSERT INTO greetings (uid, payload_json) VALUES (?, ?)`).run(
        'u_greeted_1',
        JSON.stringify({ at: '2026-12-15T01:00:00Z' })
      )
    } finally {
      db.close()
    }

    const mockExec: CommandExecutor = async ({ args }) => {
      cliInvocations.push([...args])
      if (args.includes('whoami')) {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            ok: true,
            status: 'succeeded',
            data: { accountName: 'Guard Test HR', accountId: 'acc-guard-1' }
          }),
          stderr: ''
        }
      }
      if (args.includes('attachments')) {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            ok: true,
            status: 'succeeded',
            data: { attachments: [] }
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
      platformStateRoot: path.join(dir, 'state'),
      secretStoreOptions: { mode: 'memory' },
      cliExecutor: mockExec
    })

    try {
      await host.coordinator.syncFromBrowserSnapshot('boss', {
        url: 'https://www.zhipin.com/web/boss/index',
        cookies: [{ name: 'wt2', value: 'wt2-guard', domain: '.zhipin.com', path: '/' }]
      })
      await host.coordinator.enterAiMode('boss')
      cliInvocations.length = 0

      // 1. Un-greeted stranger -> 0ms / 0 CLI calls, NO_CONVERSATION_WITH_CANDIDATE
      const blockedStranger = (await host.toolRegistry.invokeTool('recruit_channel_attachments', {
        platform: 'boss',
        uid: 'u_stranger_999',
        candidateRef: 'sec_stranger_999'
      })) as Record<string, unknown>
      expect(blockedStranger.ok).toBe(true)
      expect(blockedStranger.data).toMatchObject({
        skippedByGuard: true,
        code: 'NO_CONVERSATION_WITH_CANDIDATE',
        attachments: []
      })
      expect(cliInvocations).toHaveLength(0)

      // 2. Greeted candidate first check -> passes through to CLI
      const greetedFirst = (await host.toolRegistry.invokeTool('recruit_channel_attachments', {
        platform: 'boss',
        uid: 'u_greeted_1',
        candidateRef: 'sec_greeted_1'
      })) as Record<string, unknown>
      expect(greetedFirst.ok).toBe(true)
      expect(cliInvocations.filter((a) => a.includes('attachments'))).toHaveLength(1)

      // 3. Re-checking same greeted candidate immediately with no new inbound -> 0ms short-circuit
      const greetedRepeat = (await host.toolRegistry.invokeTool('recruit_channel_attachments', {
        platform: 'boss',
        uid: 'u_greeted_1',
        candidateRef: 'sec_greeted_1'
      })) as Record<string, unknown>
      expect(greetedRepeat.ok).toBe(true)
      expect(greetedRepeat.data).toMatchObject({
        skippedByGuard: true,
        code: 'NO_NEW_INBOUND_SINCE_LAST_CHECK',
        attachments: []
      })
      expect(cliInvocations.filter((a) => a.includes('attachments'))).toHaveLength(1)

      // 4. force: true bypasses guard cleanly even on un-greeted or recently checked candidate
      const forced = (await host.toolRegistry.invokeTool('recruit_channel_attachments', {
        platform: 'boss',
        uid: 'u_greeted_1',
        candidateRef: 'sec_greeted_1',
        force: true
      })) as Record<string, unknown>
      expect(forced.ok).toBe(true)
      expect(cliInvocations.filter((a) => a.includes('attachments'))).toHaveLength(2)
    } finally {
      host.dispose()
    }
  })

  it('passes --incremental to Zhilian inbox when <24h baseline exists, skips on full=true, and falls back if legacy CLI rejects flag', async () => {
    const dir = await makeTempDir('dsh-306-inbox-inc-')
    const inboxArgsLog: string[][] = []
    let rejectIncrementalOnce = false

    const mockExec: CommandExecutor = async ({ args }) => {
      if (args.includes('whoami')) {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            ok: true,
            status: 'succeeded',
            data: { accountName: 'Inbox Test HR', accountId: 'acc-zl-1' }
          }),
          stderr: ''
        }
      }
      if (args.includes('inbox')) {
        inboxArgsLog.push([...args])
        if (rejectIncrementalOnce && args.includes('--incremental')) {
          rejectIncrementalOnce = false
          return {
            exitCode: 2,
            stdout: '',
            stderr: 'Unknown option: --incremental'
          }
        }
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            ok: true,
            status: 'succeeded',
            data: {
              items: [
                {
                  userId: 'zl_in_1',
                  resumeNumber: 'RN_IN_1',
                  name: 'Inbox Cand',
                  unreadCount: 1,
                  lastSendTime: '2026-12-15 11:00'
                }
              ]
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

    const host = createRecruitingHostPlugin({
      hrWorkspace: dir,
      platformStateRoot: path.join(dir, 'state'),
      secretStoreOptions: { mode: 'memory' },
      cliExecutor: mockExec
    })

    try {
      await host.coordinator.syncFromBrowserSnapshot('zhilian', {
        url: 'https://rd6.zhaopin.com/app/index',
        cookies: [
          { name: 'at', value: 'zl-at-cookie', domain: '.zhaopin.com', path: '/' },
          { name: 'rt', value: 'zl-rt-cookie', domain: '.zhaopin.com', path: '/' }
        ]
      })
      await host.coordinator.enterAiMode('zhilian')

      // 1. Fresh workspace (no baseline) -> full inbox without --incremental
      await host.toolRegistry.invokeTool('recruit_channel_inbox', {
        platform: 'zhilian',
        mode: 'incremental'
      })
      expect(inboxArgsLog[0]).not.toContain('--incremental')

      // 2. Second call (<24h baseline now exists) -> automatically passes --incremental
      await host.toolRegistry.invokeTool('recruit_channel_inbox', {
        platform: 'zhilian',
        mode: 'incremental'
      })
      expect(inboxArgsLog[1]).toContain('--incremental')

      // 3. Explicit full: true -> skips --incremental
      await host.toolRegistry.invokeTool('recruit_channel_inbox', {
        platform: 'zhilian',
        full: true
      })
      expect(inboxArgsLog[2]).not.toContain('--incremental')

      // 4. Legacy CLI rejecting --incremental -> automatically retries without --incremental and succeeds!
      rejectIncrementalOnce = true
      const fallbackRes = (await host.toolRegistry.invokeTool('recruit_channel_inbox', {
        platform: 'zhilian',
        incremental: true
      })) as Record<string, unknown>
      expect(fallbackRes.ok).toBe(true)
      expect(inboxArgsLog[3]).toContain('--incremental')
      expect(inboxArgsLog[4]).not.toContain('--incremental')
    } finally {
      host.dispose()
    }
  })
})

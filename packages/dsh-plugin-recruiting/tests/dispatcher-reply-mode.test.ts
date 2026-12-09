import fs from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  apply as applyHostPlugin,
  buildRecruitingSystemPrompt,
  createFallbackDshToolsModule,
  evaluateDispatcherReplyModeGuard,
  type DshCordisContext,
  type DshPreToolDecision,
  type DshToolExecution
} from '../src/host/dsh-plugin.js'
import { ConfigStore } from '../src/host/services/config-store.js'

const tempDirs: string[] = []

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
})

describe('User-controllable「总控统一回复」mode (100% inside @ciqtek/dsh-plugin-recruiting)', () => {
  it('defaults dispatcherSummaryOnly=true in ConfigStore, persists user toggle across restarts, and emits onConfigChange', async () => {
    const dir = await makeTempDir('dsh-pref-store-')
    const store1 = new ConfigStore({ hrWorkspace: dir })
    expect(store1.getDispatcherSummaryOnlySync()).toBe(true)
    const initial = await store1.getConfig()
    expect(initial.dispatcherSummaryOnly).toBe(true)

    const observed: boolean[] = []
    const unsub = store1.onConfigChange((cfg) => observed.push(cfg.dispatcherSummaryOnly))

    const updated = await store1.updateConfig({ dispatcherSummaryOnly: false })
    expect(updated.dispatcherSummaryOnly).toBe(false)
    expect(store1.getDispatcherSummaryOnlySync()).toBe(false)
    expect(observed).toEqual([false])

    // Fresh ConfigStore instance hydrates saved preference synchronously on startup
    const store2 = new ConfigStore({ hrWorkspace: dir })
    expect(store2.getDispatcherSummaryOnlySync()).toBe(false)
    expect((await store2.getConfig()).dispatcherSummaryOnly).toBe(false)

    unsub()
  })

  it('evaluateDispatcherReplyModeGuard enforces report_to:"me" only on new specialist delegations when enabled', () => {
    // Enabled -> denies specialist delegation without report_to: "me"
    const deniedDefault = evaluateDispatcherReplyModeGuard(
      'bot_send_message',
      { to: '@liepin', text: '清理未读消息' },
      true
    )
    expect(deniedDefault.allowed).toBe(false)
    if (!deniedDefault.allowed) {
      expect(deniedDefault.code).toBe('DISPATCHER_SUMMARY_ONLY_REQUIRES_REPORT_TO_ME')
    }

    const deniedThread = evaluateDispatcherReplyModeGuard(
      'bot_send_message',
      { to: '@zhilian', text: '找人', report_to: 'thread' },
      true
    )
    expect(deniedThread.allowed).toBe(false)

    // Enabled -> allows specialist delegation WITH report_to: "me"
    expect(
      evaluateDispatcherReplyModeGuard(
        'bot_send_message',
        { to: '@liepin', text: '清理未读消息', report_to: 'me' },
        true
      )
    ).toEqual({ allowed: true })

    // Enabled -> never blocks specialist reports (status set), follow-ups (ticket set), or DMs to @zp
    expect(
      evaluateDispatcherReplyModeGuard(
        'bot_send_message',
        { status: 'done', text: '已完成' },
        true
      )
    ).toEqual({ allowed: true })
    expect(
      evaluateDispatcherReplyModeGuard(
        'bot_send_message',
        { to: '@liepin', ticket: 't123', text: '补充条件' },
        true
      )
    ).toEqual({ allowed: true })
    expect(
      evaluateDispatcherReplyModeGuard(
        'bot_send_message',
        { to: '@zp', text: '汇报异常' },
        true
      )
    ).toEqual({ allowed: true })
    expect(
      evaluateDispatcherReplyModeGuard(
        'bot_send_message',
        { to: '招聘总控', text: '汇报异常' },
        true
      )
    ).toEqual({ allowed: true })

    // Disabled -> allows default direct specialist reply without report_to or with report_to: "thread"
    expect(
      evaluateDispatcherReplyModeGuard(
        'bot_send_message',
        { to: '@liepin', text: '清理未读消息' },
        false
      )
    ).toEqual({ allowed: true })
    expect(
      evaluateDispatcherReplyModeGuard(
        'bot_send_message',
        { to: '@liepin', text: '清理未读消息', report_to: 'thread' },
        false
      )
    ).toEqual({ allowed: true })

    // Disabled -> symmetrically denies report_to: "me" so specialist direct reply actually takes effect
    const deniedMeWhenOff = evaluateDispatcherReplyModeGuard(
      'bot_send_message',
      { to: '@liepin', text: '清理未读消息', report_to: 'me' },
      false
    )
    expect(deniedMeWhenOff.allowed).toBe(false)
    if (!deniedMeWhenOff.allowed) {
      expect(deniedMeWhenOff.code).toBe('DISPATCHER_DIRECT_REPLY_FORBIDS_REPORT_TO_ME')
    }

    // Disabled -> still allows specialist status reports / ticket follow-ups / DMs to @zp
    expect(
      evaluateDispatcherReplyModeGuard(
        'bot_send_message',
        { status: 'done', text: '已完成', report_to: 'me' },
        false
      )
    ).toEqual({ allowed: true })
    expect(
      evaluateDispatcherReplyModeGuard(
        'bot_send_message',
        { to: '@zp', text: '内部同步', report_to: 'me' },
        false
      )
    ).toEqual({ allowed: true })
  })

  it('wires GET/PATCH /api/recruiting/preferences, dynamic systemPrompt section swap, and live tools/pre-execute without restart', async () => {
    const tmpDir = await makeTempDir('dsh-reply-mode-e2e-')
    const promptSections: Array<{ name: string; text: string; disposed: boolean }> = []
    const listeners = new Map<string, Array<(...args: unknown[]) => unknown>>()
    const webRoutes: Array<{
      path: string
      handler: (
        req: IncomingMessage,
        res: ServerResponse,
        peer?: { principal: { kind: string } }
      ) => Promise<void> | void
    }> = []

    const ctx: DshCordisContext = {
      tools: {
        register: () => () => undefined,
        guard: () => () => undefined
      },
      webServer: {
        register: (route) => {
          webRoutes.push(route)
          return () => undefined
        }
      },
      systemPrompt: {
        section: (sec) => {
          const entry = { name: sec.name, text: sec.text, disposed: false }
          promptSections.push(entry)
          return () => {
            entry.disposed = true
          }
        }
      },
      effect: (cb) => {
        const dispose = cb()
        return () => dispose?.()
      },
      inject: (_deps, cb) => {
        void cb(ctx)
      },
      on: (event, listener) => {
        const list = listeners.get(event) ?? []
        list.push(listener)
        listeners.set(event, list)
        return () => undefined
      }
    }

    await applyHostPlugin(ctx, {
      hrWorkspace: tmpDir,
      skipStartupHydration: true,
      verifyStartupSessionsLive: false,
      cliExecutor: vi.fn(async () => ({ exitCode: 0, stdout: '{"ok":true,"data":{}}', stderr: '' })),
      dshToolsModule: createFallbackDshToolsModule()
    })

    const route = webRoutes[0]!
    const callApi = async (method: string, url: string, body?: unknown) => {
      const payloadStr = body !== undefined ? JSON.stringify(body) : ''
      const req = {
        method,
        url,
        async *[Symbol.asyncIterator]() {
          if (payloadStr) yield Buffer.from(payloadStr, 'utf8')
        }
      } as unknown as IncomingMessage
      let status = 200
      let rawBody = ''
      const res = {
        writeHead(s: number) {
          status = s
        },
        end(chunk?: string | Buffer) {
          rawBody = chunk ? String(chunk) : ''
        }
      } as unknown as ServerResponse
      await route.handler(req, res, { principal: { kind: 'owner' } })
      return { status, json: JSON.parse(rawBody) as Record<string, unknown> }
    }

    const preExecute = listeners.get('tools/pre-execute')?.[0] as (
      exec: DshToolExecution,
      next: () => Promise<DshPreToolDecision>
    ) => Promise<DshPreToolDecision>
    expect(preExecute).toBeTypeOf('function')

    const runPreExecute = (args: Record<string, unknown>) =>
      preExecute(
        {
          callId: 'call-1',
          name: 'bot_send_message',
          arguments: args,
          signal: new AbortController().signal
        },
        async () => ({ kind: 'allow' })
      )

    // 1. Default ON: GET returns true, prompt says enabled, pre-execute enforces report_to:"me"
    const get1 = await callApi('GET', '/api/recruiting/preferences')
    expect(get1.status).toBe(200)
    expect((get1.json.data as Record<string, unknown>)?.dispatcherSummaryOnly).toBe(true)
    expect(promptSections).toHaveLength(1)
    expect(promptSections[0]?.text).toBe(buildRecruitingSystemPrompt(true))
    expect(promptSections[0]?.disposed).toBe(false)

    const d1 = await runPreExecute({ to: '@liepin', text: '查未读' })
    expect(d1.kind).toBe('deny')
    const a1 = await runPreExecute({ to: '@liepin', text: '查未读', report_to: 'me' })
    expect(a1.kind).toBe('allow')

    // 2. User toggles OFF via PATCH -> instant effect (old section disposed, new prompt says disabled, pre-execute allows)
    const patchOff = await callApi('PATCH', '/api/recruiting/preferences', {
      dispatcherSummaryOnly: false
    })
    expect(patchOff.status).toBe(200)
    expect((patchOff.json.data as Record<string, unknown>)?.dispatcherSummaryOnly).toBe(false)
    expect(promptSections[0]?.disposed).toBe(true)
    expect(promptSections).toHaveLength(2)
    expect(promptSections[1]?.text).toBe(buildRecruitingSystemPrompt(false))

    const a2 = await runPreExecute({ to: '@liepin', text: '查未读' })
    expect(a2.kind).toBe('allow')
    const d2 = await runPreExecute({ to: '@liepin', text: '查未读', report_to: 'me' })
    expect(d2.kind).toBe('deny')

    // 3. User toggles back ON via PATCH -> instant enforcement again
    const patchOn = await callApi('PATCH', '/api/recruiting/preferences', {
      dispatcherSummaryOnly: true
    })
    expect(patchOn.status).toBe(200)
    expect(promptSections[1]?.disposed).toBe(true)
    expect(promptSections).toHaveLength(3)
    expect(promptSections[2]?.text).toBe(buildRecruitingSystemPrompt(true))

    const d3 = await runPreExecute({ to: '@zhilian', text: '查未读' })
    expect(d3.kind).toBe('deny')
  })
})

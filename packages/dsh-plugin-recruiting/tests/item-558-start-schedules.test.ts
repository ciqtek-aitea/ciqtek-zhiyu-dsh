import { rebindOfflineSchedules } from '../bin/schedule-rebind.mjs'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { afterEach, expect, it, vi } from 'vitest'
import { apply, createFallbackDshToolsModule, type RecruitingDshPluginConfig } from '../src/host/dsh-plugin.js'
import type { RecruitingHostPlugin } from '../src/host/index.js'
import { RoundHygieneSupervisor } from '../src/host/services/round-hygiene-supervisor.js'

const cleanup: Array<() => void> = []
function workspace() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cold-start-558-'))
  cleanup.push(() => fs.rmSync(root, { recursive: true, force: true }))
  return root
}
afterEach(() => { while (cleanup.length) cleanup.pop()?.() })

function write(file: string, value: unknown) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value))
}

async function boot(dir: string, options: RecruitingDshPluginConfig = {}) {
  const events = new Map<string, (...args: unknown[]) => void>()
  let guard!: (arg: unknown) => { info: { code: string } } | undefined
  let host!: RecruitingHostPlugin
  await apply({
    effect: (f: () => (() => void) | void) => {
      const fn = f()
      if (fn) cleanup.push(fn)
    },
    on: (key: string, fn: (...args: unknown[]) => void) => { events.set(key, fn); return () => {} },
    inject: () => {},
    tools: { register: () => () => {}, guard: (f: typeof guard) => { guard = f; return () => {} } }
  } as never, {
    hrWorkspace: dir, platformStateRoot: path.join(dir, 'state'), commissionOptions: { homeDir: dir },
    recruitingSkillsPath: path.join(dir, 'dummy'), secretStoreOptions: { mode: 'memory' },
    skipMobileBridge: true, sleep: async () => {}, dshToolsModule: createFallbackDshToolsModule(),
    cliExecutor: async () => ({ exitCode: 0, stdout: '{"ok":true}', stderr: '' }),
    onHostReady: h => { host = h }, ...options
  })
  const emit = (id: string | null, turnId: string, type: string) =>
    events.get('session/event')?.({ id, cwd: dir }, { type, turnId })
  return { host, guard, emit, events }
}

it('rejects a FIFO before constructing ConfigStore or hydrating a workspace, preserves all bytes', async () => {
  const dir = path.join(workspace(), 'Documents', 'existing')
  const fifo = path.join(dir, '招聘配置/boss/当前配置.json')
  fs.mkdirSync(path.dirname(fifo), { recursive: true })
  execFileSync('mkfifo', [fifo])
  const config = path.join(dir, '.workbench/config.json')
  write(config, '{"theme":"dark"}')
  const { host, guard } = await boot(dir)
  expect(host).toBeUndefined()
  expect(guard({ name: 'recruit_channel_send' })?.info.code).toBe('WORKSPACE_START_BLOCKED')
  expect(fs.statSync(fifo).isFIFO()).toBe(true)
  expect(fs.readFileSync(config, 'utf8')).toBe('{"theme":"dark"}')
  fs.unlinkSync(fifo)
  write(fifo, {})
  const recovered = await boot(dir)
  expect(recovered.events.has('session/event')).toBe(true)
  expect(recovered.host.configStore.getHrWorkspace()).toBe(dir)
})

it('uses the native controller only for the still-open numeric turn and waits for turn/end', async () => {
  const cancel = vi.fn(() => ({ accepted: true }))
  const { host, events } = await boot(workspace(), {
    getSessionController: () => ({ cancel }),
    getAgents: () => ({
      list: () => [], get: (id: string) => ({ session: { id } }),
      turnBoundaryOf: ({ id }: { id: string }) => ({
        openTurnStartSeq: 11, lastTurn: id === 'still-open' ? 3 : 4, lastStepStartSeq: 5
      })
    }),
    coldStartTurnWatchdogOptions: { preStepTimeoutMs: 60 }
  })
  const event = (id: string, type: string) =>
    events.get('session/event')?.({ id }, { type, data: { turn: 3 } })
  event('still-open', 'turn/start')
  event('advanced', 'turn/start')
  await sleep(100)
  expect(cancel.mock.calls).toEqual([[{ sessionId: 'still-open' }]])
  expect(host.coldStartTurnWatchdog.isolation.count).toBe(2)
  event('still-open', 'turn/end')
  expect(host.coldStartTurnWatchdog.isolation.count).toBe(1)
})

it('binds empty sessions and fences a stalled original before probing without releasing a newer delivery', async () => {
  const dir = workspace()
  const abort = vi.fn(() => false)
  const probeWorkspace = vi.fn(async (_dir: string) => {
    await sleep(100)
    return { ok: true, status: 'accessible' as const, code: null, message: '', isTccProtectedPath: false, durationMs: 100 }
  })
  const { host, guard, emit, events } = await boot(dir, {
    getSessionController: () => ({ abort }), coldStartTurnWatchdogOptions: { preStepTimeoutMs: 60, probeWorkspace }
  })
  const tool = { name: 'recruit_channel_request_attachment', sessionId: 's',
    arguments: { platform: 'zhilian', uid: '8123', requestId: 'same', execute: true } }
  expect([guard(tool), guard(tool)]).toEqual([undefined, undefined])
  emit(null, 'a', 'turn/start')
  emit(null, 'b', 'turn/start')
  emit('a1', 'a', 'step/start')
  emit('a1', 'a', 'turn/end')
  emit('b1', 'b', 'step/start')
  emit('b1', 'b', 'turn/end')
  emit('s', 'old', 'turn/start')
  await sleep(85)
  expect(abort.mock.calls).toEqual([['s', 'old']])
  expect(probeWorkspace.mock.calls[0]?.[0]).toBe(dir)
  expect(host.coldStartTurnWatchdog.getDiagnosticsSummary().pendingTerminationCount).toBe(1)
  expect(guard(tool)?.info.code).toBe('TURN_QUARANTINED')
  const release = vi.spyOn(host.coordinator, 'releaseAllPlatformTasksForSession')
  emit('s', 'new', 'turn/start')
  emit('s', 'old', 'step/start')
  expect(host.coldStartTurnWatchdog.getActiveCount()).toBe(1)
  emit('s', 'new', 'step/start')
  events.get('agent/disposed')?.({ sessionId: 's' })
  emit('s', 'old', 'turn/end')
  await sleep(120)
  expect(release).not.toHaveBeenCalled()
  expect(guard({ ...tool, turnId: 'old' })?.info.code).toBe('TURN_QUARANTINED')
  expect(guard({ ...tool, turnId: 'new' })).toBeUndefined()
  expect(host.coldStartTurnWatchdog.getDiagnosticsSummary()).toMatchObject({ timedOutCount: 1, pendingTerminationCount: 0 })
  emit('s', 'new', 'turn/end')
  expect(release).toHaveBeenCalledTimes(1)
})

it('claims only at execute, coalesces concurrent and restarted attempts and isolates secondary slots', async () => {
  const dir = workspace()
  const plan = path.join(dir, 'plan.json')
  write(plan, {})
  const calls: string[] = []
  const cfg: RecruitingDshPluginConfig = {
    cliExecutor: async ({ args }) => {
      if (args[1] === 'request-attachment' && args.includes('--execute')) {
        calls.push(args[args.indexOf('--request-id') + 1])
        await sleep(30)
      }
      return { exitCode: 0, stderr: '', stdout: '{"ok":true,"data":{}}' }
    }
  }
  const args = { platform: 'zhilian', uid: '8123', input: { plan }, execute: true }
  const launch = async () => {
    const { host } = await boot(dir, cfg)
    await host.coordinator.syncFromBrowserSnapshot('zhilian', {
      url: 'https://rd6.zhaopin.com/app/index', userAgent: 'Mozilla/5.0 Chrome/134.0',
      cookies: ['rt', 'at'].map(name => ({ name, value: 'synthetic', domain: '.zhaopin.com', path: '/' }))
    }, 'default')
    return host
  }
  const attempt = async (host: RecruitingHostPlugin, extra = {}) => host.toolRegistry.invokeTool(
    'recruit_channel_request_attachment', { ...args, ...extra }, { sessionId: 's' }
  ) as Promise<{ ok: boolean; errorCode?: string }>
  const first = await launch()
  const concurrent = await Promise.all([attempt(first), attempt(first, { account: 'default' })])
  expect(concurrent.filter(r => r.ok)).toHaveLength(1)
  expect(calls).toHaveLength(1)
  first.dispose()
  const next = await launch()
  expect(await attempt(next)).toMatchObject({ errorCode: 'RETRY_DUPLICATE_OUTBOUND_BLOCKED' })
  expect(calls).toHaveLength(1)
  expect(next.coldStartTurnWatchdog.getDiagnosticsSummary().suppressedDuplicateRetries).toBe(1)
  const slot = await next.configStore.addChannelAccountSlot('zhilian', { accountId: 'slot-2' })
  const secondary = await next.cliRunner.runWithAccountSlot(slot, () =>
    next.cliRunner.channelRequestAttachment('zhilian', { input: { uid: args.uid, plan }, execute: true })
  )
  expect(secondary.ok).toBe(true)
  expect(new Set(calls).size).toBe(2)
  const ledger = path.join(dir, '.workbench/outbound-intents')
  const rows = fs.readdirSync(ledger, { recursive: true, encoding: 'utf8' })
    .filter(file => file.endsWith('.json')).map(file => JSON.parse(fs.readFileSync(path.join(ledger, file), 'utf8')))
  expect(rows.map(x => x.requestId).sort()).toEqual([...calls].sort())
  expect(rows.every(x => x.status === 'dispatched_unverified')).toBe(true)
})

it('uses the verified owner on dispatch, rejects contradictory ownership and an active writer, preserves the task', async () => {
  const dir = workspace()
  const dshHome = path.join(dir, '.dsh')
  const scheduleJsonPath = path.join(dshHome, 'storages', 'schedule.json')
  const botsCacheDir = path.join(dshHome, 'cache', 'bots')
  write(path.join(botsCacheDir, 'mobile.json'), { port: 12345, token: 'local' })
  write(path.join(botsCacheDir, 'bots.json'), { bots: [
    { id: 'b', handle: 'boss', sessionId: 'new' }, { id: 'z', handle: 'zhilian', sessionId: 'other' }
  ] })
  write(path.join(botsCacheDir, 'topics.json'), { bots: {
    b: { current: { sessionId: 'new' }, history: [{ sessionId: 'old' }, { sessionId: 'shared' }] },
    z: { current: { sessionId: 'other' }, history: [{ sessionId: 'shared' }] }
  } })
  const targets = {
    drift: { sessionId: 'old' }, current: { sessionId: 'new' },
    conflict: { botId: 'b', sessionId: 'other' }, multi: { involvedSessionIds: ['new', 'other'] },
    shared: { sessionId: 'shared', botId: 'b' }, slot: { accountId: 'slot-2', sessionId: 'old' },
    platform: { botHandle: '@boss', platform: 'zhilian' }
  }
  const tasks = Object.fromEntries(Object.entries(targets).map(([id, target]) =>
    [id, { status: 'active', target, record: { kind: 'cron', prompt: 'keep', cron: '0 6 * * *', window: '06-08' } }]
  ))
  write(scheduleJsonPath, { tables: { tasks: {
    ...tasks, busy: { ...tasks.drift, executionActive: true },
    paused: { ...tasks.drift, status: 'paused', lastDelivery: { sessionId: 'old' }, custom: 'preserve me' }
  } } })
  const original = fs.readFileSync(scheduleJsonPath)
  const posts: unknown[] = []
  let mode = 'ok'
  let ps = ''
  const supervisor = new RoundHygieneSupervisor({
    botsCacheDir, scheduleJsonPath, listProcesses: async () => ps,
    fetchImpl: async (url, opts) => {
      if (String(url).endsWith('/activity')) return Response.json({ bots: { b: { status: 'idle' } } })
      const body = JSON.parse(String(opts?.body))
      posts.push([String(url).split('/').at(-1), body])
      if (mode === 'locked') return Response.json({ error: 'already owned by an active write handle' }, { status: 500 })
      if (mode === 'wrong') return Response.json({ ...body, ok: true, sessionId: 'other' })
      if (mode === 'bare') return Response.json({ ok: true })
      // Mimic the documented ID-only executor. Resolve the target from the persisted task.
      const target = JSON.parse(fs.readFileSync(scheduleJsonPath, 'utf8')).tables.tasks[body.id].target
      return Response.json({ ...body, ok: true, botId: 'b', sessionId: target.sessionId })
    }
  })
  const run = (scheduleId: string) => supervisor.runRecruitingScheduleNow({ scheduleId })
  for (const id of ['conflict', 'multi', 'shared', 'slot', 'platform']) expect((await run(id)).ok).toBe(false)
  expect(posts).toHaveLength(0)
  expect(await run('drift')).toMatchObject({ code: 'SCHEDULE_SESSION_DRIFTED' })
  expect(posts).toHaveLength(0)
  let check = 0
  const repair = () => rebindOfflineSchedules({ home: dir, dshHome, assertOffline: () => {} })
  expect(() => rebindOfflineSchedules({ home: dir, dshHome, assertOffline: () => {
    if (++check === 4) throw Error('post-write failure')
  } })).toThrow('post-write failure')
  expect(fs.readFileSync(scheduleJsonPath)).toEqual(original)
  const result = repair()
  expect(result.changed).toEqual(['drift', 'paused'])
  expect(fs.readFileSync(result.backup!)).toEqual(original)
  expect(fs.statSync(result.backup!).mode & 0o777).toBe(0o600)
  const expected = JSON.parse(original.toString())
  for (const k of ['drift', 'paused']) expected.tables.tasks[k].target.sessionId = 'new'
  expect(fs.readFileSync(scheduleJsonPath, 'utf8')).toBe(JSON.stringify(expected))
  expect(repair().changed).toEqual([])
  expect(posts).toHaveLength(0)
  expect((await run('drift')).ok).toBe(true)
  expect(posts[0]).toEqual(['run', { id: 'drift' }])
  expect((await run('current')).ok).toBe(true)
  mode = 'locked'
  expect(await run('drift')).toMatchObject({ code: 'SESSION_WRITE_HANDLE_LOCKED' })
  for (mode of ['wrong', 'bare']) expect(await run('drift')).toMatchObject({ code: 'SCHEDULE_DELIVERY_UNVERIFIED' })
  ps = '111 1 dsh-desktop-host --profile dsbot-trial'
  expect(await run('drift')).toMatchObject({ code: 'DSH_PROFILE_CONTENTION_DETECTED' })
  expect(posts).toHaveLength(5)
  expect(fs.readFileSync(scheduleJsonPath, 'utf8')).toBe(JSON.stringify(expected))
})

it('startup path uses the shipped installer before backend startup with no git', () => {
  const dir = workspace()
  const home = path.join(dir, 'home')
  const dshHome = path.join(home, '.dsh')
  const bundle = path.join(dir, 'suite')
  const plugin = path.join(bundle, 'plugins/@ciqtek/dsh-plugin-recruiting')
  const launcher = path.join(bundle, 'bootstrap-hr-desktop.mjs')
  const pluginRoot = path.resolve(import.meta.dirname, '..')
  write(path.join(plugin, 'vendor/presets/zhiyu-recruiting/AGENTS.md'), 'seed')
  write(path.join(plugin, 'dist/client.js'), '')
  fs.cpSync(path.join(pluginRoot, 'bin'), path.join(plugin, 'bin'), { recursive: true })
  fs.copyFileSync(path.resolve(pluginRoot, '../../scripts/bootstrap-hr-desktop.mjs'), launcher)
  const fakePs = path.join(dir, 'bin/ps')
  const ps = (text: string) => {
    write(fakePs, '#!/bin/sh\necho "' + text + '"\n')
    fs.chmodSync(fakePs, 0o700)
  }
  const start = (confirmed = '') => execFileSync(process.execPath, [
    launcher, '--desktop-start', '--bundle-dir', bundle, '--dsh-home', dshHome, '--home', home
  ], { env: { PATH: path.dirname(fakePs), HOME: home, DSH_RECRUITING_APPROVED_FOLDERS: confirmed }, stdio: 'pipe', timeout: 5000 })
  ps('999999 1 dsh-desktop-host --profile dsbot-trial')
  if (process.platform === 'darwin') {
    expect(start).toThrow(/DSH_PROFILE_CONTENTION_DETECTED/)
    expect(fs.existsSync(dshHome)).toBe(false)
    ps('999998 1 node /runtime/node_modules/@deepseek-ai/dsh-desktop-host/lib/index.js /runtime /profile')
    expect(start).toThrow(/DSH_PROFILE_CONTENTION_DETECTED/)
  }
  ps('')
  start()
  const yaml = path.join(dshHome, 'profiles/desktop/cordis.patch.yml')
  const fresh = fs.readFileSync(yaml, 'utf8')
  const safe = path.join(home, '.local/share/zhiyu-workbench/agent-workdir')
  expect(fresh).toContain('workdir: ' + safe)
  expect(fresh).toContain('xs: ' + path.join(home, 'Documents/deepseek-harness/sales-commission'))
  expect(fs.readFileSync(path.join(safe, 'AGENTS.md'), 'utf8')).toBe('seed')
  const prior = path.join(home, 'Documents/HR existing')
  write(path.join(prior, 'AGENTS.md'), 'history')
  const custom = fresh.replace(safe, prior)
  write(yaml, custom)
  const sched = path.join(dshHome, 'storages/schedule.json')
  write(path.join(dshHome, 'cache/bots/bots.json'), { bots: [{ id: 'b', handle: 'boss', sessionId: 'new' }] })
  write(path.join(dshHome, 'cache/bots/topics.json'), { bots: {
    b: { current: { sessionId: 'new' }, history: [{ sessionId: 'old' }] }
  } })
  write(sched, { tables: { tasks: { one: {
    status: 'active', target: { sessionId: 'old' }, record: { prompt: 'keep', cron: '0 6 * * *' }
  } } } })
  if (process.platform === 'darwin') {
    expect(() => start()).toThrow(/WORKSPACE_PERMISSION_REQUIRED_Documents/)
    expect(JSON.parse(fs.readFileSync(sched, 'utf8')).tables.tasks.one.target.sessionId).toBe('old')
  }
  start('Documents')
  expect(fs.readFileSync(yaml, 'utf8')).toBe(custom)
  expect(fs.readFileSync(path.join(prior, 'AGENTS.md'), 'utf8')).toBe('history')
  if (process.platform === 'darwin') expect(JSON.parse(fs.readFileSync(sched, 'utf8')).tables.tasks.one.target.sessionId).toBe('new')
  fs.unlinkSync(path.join(prior, 'AGENTS.md'))
  execFileSync('mkfifo', [path.join(prior, 'AGENTS.md')])
  if (process.platform === 'darwin') expect(() => start()).toThrow(/WORKSPACE_PERMISSION_REQUIRED_Documents/)
  expect(() => start('Documents')).toThrow(/WORKSPACE_NOT_REGULAR_FILE/)
  fs.unlinkSync(path.join(prior, 'AGENTS.md'))
  write(path.join(prior, 'AGENTS.md'), 'history')
  start('Documents')
  expect(fs.readFileSync(yaml, 'utf8')).toBe(custom)
})

it('mobile action reaches the guarded loopback handler and refuses cross-bot or competing profile requests', async () => {
  const root = workspace()
  const bots = path.join(root, 'bots')
  const scheduleJsonPath = path.join(root, 'schedule.json')
  write(path.join(bots, 'mobile.json'), { port: 12345, token: 'local' })
  write(path.join(bots, 'bots.json'), { bots: [
    { id: 'b', handle: 'boss', sessionId: 'new' }, { id: 'z', handle: 'zhilian', sessionId: 'other' }
  ] })
  write(scheduleJsonPath, { tables: { tasks: { s: {
    status: 'active', target: { sessionId: 'new' }, record: { prompt: 'keep' }
  } } } })
  const posted: string[] = []
  let ps = ''
  let catalogSession = 'other'
  const { host, events } = await boot(root, {
    roundHygieneOptions: {
      botsCacheDir: bots, scheduleJsonPath, listProcesses: async () => ps,
      fetchImpl: async url => {
        if (String(url).endsWith('/activity')) return Response.json({ bots: { b: { status: 'offline' } } })
        if (String(url).endsWith('/schedules?bot=b')) return Response.json({
          items: [{ id: 's', botId: 'b', sessionId: catalogSession, status: 'active' }]
        })
        posted.push(String(url).split('/__dsh_bots/')[1])
        if (String(url).endsWith('/schedules/run')) {
          const saved = JSON.parse(fs.readFileSync(scheduleJsonPath, 'utf8'))
          saved.tables.tasks.s.lastDelivery = { targetSessionId: 'new', messageId: 'receipt', deliveredAt: new Date().toISOString() }
          write(scheduleJsonPath, saved)
          return Response.json({ ok: true })
        }
        return Response.json({ ok: true, botId: 'b', sessionId: 'new' })
      }
    }
  })
  const activate = events.get('schedule/resolve-agent')!
  const next = vi.fn(async () => 'activated')
  await expect(activate('new', next)).resolves.toBe('activated')
  const bridge = host.mobileBridge as unknown as { token: string; handleRequest(req: unknown, res: unknown): Promise<void> }
  bridge.token = 'fake-token'
  const request = async (action: string, args: object) => {
    let body = ''
    await bridge.handleRequest({
      method: action === 'health' ? 'GET' : 'POST', url: '/recruiting-mobile/' + action, socket: { remoteAddress: '127.0.0.1' },
      headers: { 'x-recruiting-internal-token': 'fake-token', 'x-recruiting-device-id': 'sim' },
      async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify(args)) }
    }, { writeHead: () => {}, end: (value: string) => { body = value } })
    return JSON.parse(body)
  }
  expect((await request('health', {})).features).toContain('guarded_start')
  expect((await request('schedules/run', { id: 's', botId: 'z' })).ok).toBe(false)
  expect((await request('topic/new', { id: 'b' })).ok).toBe(true)
  expect((await request('send', { to: 'b', text: 'synthetic' })).ok).toBe(true)
  expect((await request('schedules/run', { id: 's', botId: 'b' })).ok).toBe(false)
  catalogSession = 'new'
  expect((await request('schedules/run', { id: 's', botId: 'b' })).ok).toBe(true)
  ps = '12345 1 ds-bot --profile dsbot-trial'
  await expect(activate('new', next)).rejects.toMatchObject({ code: 'DSH_PROFILE_CONTENTION_DETECTED' })
  expect(next).toHaveBeenCalledTimes(1)
  expect((await request('send', { to: 'b', text: 'synthetic' })).ok).toBe(false)
  expect(posted).toEqual(['topic/new', 'send', 'schedules/run'])
})

import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  classifyPlatformSignal,
  NodeCliRunner
} from '../src/host/services/node-cli-runner.js'
import type { ResolvedChannelAccountSlot } from '../src/shared/types.js'

const tempDirs: string[] = []

async function makeTempDir(prefix = 'dsh-zl-greet-cache-'): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) {
      await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined)
    }
  }
})

interface StubCliCall {
  subcommand: string
  args: string[]
  inputPayload: Record<string, unknown> | null
  outPath: string | null
  planPath: string | null
}

async function createZhilianStubCli(
  rootDir: string,
  options?: {
    greetMode?: 'ok' | 'invalid_argument_exit1' | 'invalid_argument_exit2'
    quotaFetchedAt?: unknown
    quotaPartialScenes?: boolean
  }
): Promise<{
  skillsPath: string
  callsLogPath: string
  readCalls: () => Promise<StubCliCall[]>
}> {
  const skillsPath = path.join(rootDir, 'mock-skills')
  const cliPath = path.join(skillsPath, 'packages', 'zhilian', 'bin', 'recruit-zhilian.mjs')
  const callsLogPath = path.join(rootDir, 'cli-calls.ndjson')
  await fs.mkdir(path.dirname(cliPath), { recursive: true })

  const greetMode = options?.greetMode ?? 'ok'
  const hasExplicitFetchedAt = Boolean(options && 'quotaFetchedAt' in options)
  const quotaFetchedAtValue = options?.quotaFetchedAt
  const quotaPartialScenes = options?.quotaPartialScenes === true

  const stubCode = `#!/usr/bin/env node
import fs from 'node:fs'
import path from 'node:path'

const args = process.argv.slice(2)
const sub = args[0] || ''
const logPath = ${JSON.stringify(callsLogPath)}
const greetMode = ${JSON.stringify(greetMode)}
const hasExplicitFetchedAt = ${JSON.stringify(hasExplicitFetchedAt)}
const quotaFetchedAtValue = ${JSON.stringify(quotaFetchedAtValue === undefined ? null : quotaFetchedAtValue)}
const quotaPartialScenes = ${JSON.stringify(quotaPartialScenes)}

function readFlag(flag) {
  const idx = args.indexOf(flag)
  return idx >= 0 && idx + 1 < args.length ? args[idx + 1] : null
}

const inputPath = readFlag('--input')
const outPath = readFlag('--out')
const planPath = readFlag('--plan')
let inputPayload = null
if (inputPath && fs.existsSync(inputPath)) {
  try {
    inputPayload = JSON.parse(fs.readFileSync(inputPath, 'utf8'))
  } catch {
    inputPayload = null
  }
}

fs.appendFileSync(
  logPath,
  JSON.stringify({ subcommand: sub, args, inputPayload, outPath, planPath }) + '\\n',
  'utf8'
)

if (sub === 'whoami') {
  console.log(JSON.stringify({
    ok: true,
    data: {
      identity: { userId: 'acc_stub_9001', userName: '测试招聘专员' },
      accountId: 'acc_stub_9001'
    }
  }))
  process.exit(0)
}

if (sub === 'quota') {
  const scenes = quotaPartialScenes
    ? [{ scene: 'talent', total: 100, used: 10, unused: 90 }]
    : [
        { scene: 'talent', total: 100, used: 10, unused: 90 },
        { scene: 'searchChat', total: 80, used: 5, unused: 75 },
        { scene: 'chat', total: 50, used: 0, unused: 50 },
        { scene: 'registrationShareReward', total: 0, used: 0, unused: 0 },
        { scene: 'freeTalentWhite', total: 0, used: 0, unused: 0 },
        { scene: 'freelyChat', total: 0, used: 0, unused: 0 },
        { scene: 'aiProxyChat', total: 0, used: 0, unused: 0 }
      ]
  const data = hasExplicitFetchedAt ? { fetchedAt: quotaFetchedAtValue, scenes } : { scenes }
  console.log(JSON.stringify({ ok: true, data }))
  process.exit(0)
}

if (sub === 'recommend' || sub === 'search') {
  const jobNumber =
    (inputPayload && inputPayload.scope && inputPayload.scope.jobNumber) ||
    (inputPayload && inputPayload.jobNumber) ||
    'CC1001'
  const list =
    sub === 'recommend'
      ? [
          {
            userMasterId: '1149148699',
            userId: '1149148699',
            resumeNumber: 'zl_res_1001',
            name: '陈工',
            jobNumber
          },
          {
            userMasterId: '1149148700',
            userId: '1149148700',
            resumeNumber: 'zl_res_1002',
            name: '林工',
            jobNumber
          }
        ]
      : [
          {
            userMasterId: '220001',
            userId: '220001',
            resumeNumber: 'zl_search_2001',
            name: '赵工',
            jobNumber
          }
        ]
  console.log(JSON.stringify({
    ok: true,
    data: {
      request: { scope: { jobNumber } },
      response: { code: 200, data: { list, total: list.length } }
    }
  }))
  process.exit(0)
}

if (sub === 'greet') {
  if (greetMode === 'invalid_argument_exit1' || greetMode === 'invalid_argument_exit2') {
    const code = greetMode === 'invalid_argument_exit2' ? 2 : 1
    console.log(JSON.stringify({
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: 'Missing required reviewFile for greet',
        details: { field: 'reviewFile' }
      }
    }))
    process.exit(code)
  }
  if (outPath) {
    fs.mkdirSync(path.dirname(outPath), { recursive: true })
    fs.writeFileSync(
      outPath,
      JSON.stringify({ planned: true, input: inputPayload }, null, 2) + '\\n',
      'utf8'
    )
    console.log(JSON.stringify({ ok: true, data: { planned: true, planFile: outPath } }))
    process.exit(0)
  }
  if (planPath && args.includes('--execute')) {
    console.log(JSON.stringify({ ok: true, data: { executed: true, status: 'sent', planPath } }))
    process.exit(0)
  }
  console.log(JSON.stringify({ ok: true, data: { preview: true, input: inputPayload } }))
  process.exit(0)
}

console.log(JSON.stringify({ ok: true, data: {} }))
`

  await fs.writeFile(cliPath, stubCode, { encoding: 'utf8', mode: 0o755 })

  const readCalls = async (): Promise<StubCliCall[]> => {
    try {
      const raw = await fs.readFile(callsLogPath, 'utf8')
      return raw
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean)
        .map((line) => JSON.parse(line) as StubCliCall)
    } catch {
      return []
    }
  }

  return { skillsPath, callsLogPath, readCalls }
}

async function seedZhilianWorkspaceConfig(workspaceDir: string, accountId: string): Promise<void> {
  const cfgPath = path.join(workspaceDir, '招聘配置', 'zhilian', '当前配置.json')
  await fs.mkdir(path.dirname(cfgPath), { recursive: true })
  await fs.writeFile(
    cfgPath,
    `${JSON.stringify(
      {
        platform: 'zhilian',
        accountId,
        paths: { contactLedger: '招聘档案/zhilian/沟通台账.json' },
        policy: { fraction: 0.3 }
      },
      null,
      2
    )}\n`,
    'utf8'
  )
}

describe('Zhilian greet sourcing cache persistence, disk recovery, and contract hard-blocking (Item #197)', () => {
  it('1. preserves in-memory sourcing cache hit and hydrates complete Zhilian greet payload', async () => {
    const dir = await makeTempDir()
    const ws = path.join(dir, 'workspace')
    await seedZhilianWorkspaceConfig(ws, 'acc_default_01')
    const { skillsPath, readCalls } = await createZhilianStubCli(dir)

    const runner = new NodeCliRunner({
      nodeBinaryPath: process.execPath,
      recruitingSkillsPath: skillsPath,
      hrWorkspace: ws
    })

    const recRes = await runner.channelRecommend('zhilian', { jobId: 'CC1001', limit: 20 })
    expect(recRes.ok).toBe(true)

    const greetRes = await runner.channelGreet('zhilian', {
      execute: true,
      requestId: 'req_mem_hit_1',
      input: {
        source: 'recommend',
        uid: '1149148699',
        candidateRef: 'zl_res_1001',
        jobId: 'CC1001',
        greetingText: '您好，看到您的传感研发经历非常契合我们在招岗位，方便进一步沟通吗？'
      }
    })
    expect(greetRes.ok).toBe(true)

    const calls = await readCalls()
    const planCall = calls.find((c) => c.subcommand === 'greet' && c.outPath)
    expect(planCall).toBeTruthy()
    expect(planCall!.inputPayload).toMatchObject({
      action: 'greet',
      accountId: 'acc_default_01',
      uid: '1149148699',
      jobNumber: 'CC1001',
      sourceIndex: 0
    })
    const sourceFile = String(planCall!.inputPayload?.sourceFile ?? '')
    const reviewFile = String(planCall!.inputPayload?.reviewFile ?? '')
    const roundBudgetFile = String(planCall!.inputPayload?.roundBudgetFile ?? '')
    expect(sourceFile).toContain('_dsh-artifacts')
    expect(reviewFile).toContain('_dsh-actions')
    expect(roundBudgetFile).toContain('_dsh-actions')
    await expect(fs.access(path.join(ws, sourceFile))).resolves.toBeUndefined()
    await expect(fs.access(path.join(ws, reviewFile))).resolves.toBeUndefined()
    await expect(fs.access(path.join(ws, roundBudgetFile))).resolves.toBeUndefined()

    const execCall = calls.find((c) => c.subcommand === 'greet' && c.args.includes('--execute'))
    expect(execCall).toBeTruthy()
    expect(execCall!.args).toContain('--request-id')
    expect(execCall!.args).toContain('req_mem_hit_1')
  })

  it('2. survives simulated DSH restart via persisted disk cache (new NodeCliRunner instance with empty memory)', async () => {
    const dir = await makeTempDir()
    const ws = path.join(dir, 'workspace')
    await seedZhilianWorkspaceConfig(ws, 'acc_restart_01')
    const { skillsPath, readCalls } = await createZhilianStubCli(dir)

    // Process 1: recommend populates memory + persists disk cache
    const runnerBeforeRestart = new NodeCliRunner({
      nodeBinaryPath: process.execPath,
      recruitingSkillsPath: skillsPath,
      hrWorkspace: ws
    })
    const recRes = await runnerBeforeRestart.channelRecommend('zhilian', {
      jobId: 'CC2002',
      limit: 20
    })
    expect(recRes.ok).toBe(true)

    const cachePath = path.join(ws, '招聘档案', 'zhilian', 'runs', '_dsh-zhilian-sourcing-cache.json')
    const persistedRaw = JSON.parse(await fs.readFile(cachePath, 'utf8')) as {
      version: number
      slotKey: string
      entries: Array<{ keys: string[]; sourceFile: string; sourceIndex: number; jobNumber: string }>
    }
    expect(persistedRaw.version).toBe(1)
    expect(persistedRaw.slotKey).toBe('zhilian:default')
    expect(persistedRaw.entries.length).toBeGreaterThanOrEqual(2)

    // Process 2: brand new NodeCliRunner (empty memory) runs a NEW search (must merge, NOT clobber old recommend cache!)
    // then greets old candidate using resumeNumber/candidateRef & uid
    const runnerAfterRestart = new NodeCliRunner({
      nodeBinaryPath: process.execPath,
      recruitingSkillsPath: skillsPath,
      hrWorkspace: ws
    })
    const searchRes = await runnerAfterRestart.channelSearch('zhilian', {
      jobId: 'CC2003',
      keyword: '嵌入式'
    })
    expect(searchRes.ok).toBe(true)

    // Process 3: another fresh restart verifies BOTH older recommend candidate AND newer search candidate survive merged disk cache
    const runnerThirdRestart = new NodeCliRunner({
      nodeBinaryPath: process.execPath,
      recruitingSkillsPath: skillsPath,
      hrWorkspace: ws
    })
    const greetRes = await runnerThirdRestart.channelGreet('zhilian', {
      execute: true,
      requestId: 'req_after_restart_1',
      input: {
        source: 'recommend',
        candidateRef: 'zl_res_1002',
        jobId: 'CC2002',
        greetingText: '您好，看到您的简历与我们岗位非常匹配，期待交流！'
      }
    })
    expect(greetRes.ok).toBe(true)

    const calls = await readCalls()
    const planCall = calls.find((c) => c.subcommand === 'greet' && c.outPath)
    expect(planCall?.inputPayload).toMatchObject({
      action: 'greet',
      accountId: 'acc_restart_01',
      uid: '1149148700',
      jobNumber: 'CC2002',
      sourceIndex: 1
    })
    expect(String(planCall?.inputPayload?.sourceFile ?? '')).toBe(
      persistedRaw.entries.find((e) => e.keys.includes('zl_res_1002'))?.sourceFile
    )

    const searchGreetRes = await runnerThirdRestart.channelGreet('zhilian', {
      execute: false,
      input: {
        source: 'search',
        uid: '220001',
        jobId: 'CC2003',
        greetingText: '您好，看到您的嵌入式经验非常契合我们在招岗位！'
      }
    })
    expect(searchGreetRes.ok).toBe(true)
  })

  it('3. strictly isolates multi-account slots (dedicated workspaces AND shared-workspace edge case)', async () => {
    const dir = await makeTempDir()
    const wsDefault = path.join(dir, 'workspace')
    const wsSlotB = path.join(wsDefault, 'accounts', 'zhilian', 'slot-2')
    const stateSlotB = path.join(dir, 'state', 'zhilian-operations', 'slots', 'slot-2')
    const stateSlotShared = path.join(dir, 'state', 'zhilian-operations', 'slots', 'slot-shared')
    await seedZhilianWorkspaceConfig(wsDefault, 'acc_slot_a')
    await seedZhilianWorkspaceConfig(wsSlotB, 'acc_slot_b')
    const { skillsPath, readCalls } = await createZhilianStubCli(dir)

    const slotA: ResolvedChannelAccountSlot = {
      platform: 'zhilian',
      accountId: 'default',
      slotKey: 'zhilian:default',
      label: '主账号A',
      isDefault: true,
      createdAt: '2026-12-11T00:00:00Z',
      partition: 'persist:dsh-recruit-zhilian',
      workspaceDir: wsDefault,
      sessionPath: path.join(dir, 'state', 'zhilian-operations', 'session.json'),
      stateRoot: undefined
    }
    const slotB: ResolvedChannelAccountSlot = {
      platform: 'zhilian',
      accountId: 'slot-2',
      slotKey: 'zhilian:slot-2',
      label: '副账号B',
      isDefault: false,
      createdAt: '2026-12-11T00:00:00Z',
      partition: 'persist:dsh-recruit-zhilian-slot-2',
      workspaceDir: wsSlotB,
      sessionPath: path.join(stateSlotB, 'session.json'),
      stateRoot: stateSlotB
    }
    const slotShared: ResolvedChannelAccountSlot = {
      platform: 'zhilian',
      accountId: 'slot-shared',
      slotKey: 'zhilian:slot-shared',
      label: '同目录槽位C',
      isDefault: false,
      createdAt: '2026-12-11T00:00:00Z',
      partition: 'persist:dsh-recruit-zhilian-slot-shared',
      workspaceDir: wsDefault,
      sessionPath: path.join(stateSlotShared, 'session.json'),
      stateRoot: stateSlotShared
    }

    // Slot A runs recommend -> populates Slot A cache + artifact
    const runner1 = new NodeCliRunner({
      nodeBinaryPath: process.execPath,
      recruitingSkillsPath: skillsPath,
      hrWorkspace: wsDefault
    })
    await runner1.runWithAccountSlot(slotA, () =>
      runner1.channelRecommend('zhilian', { jobId: 'CC_SLOT_A', limit: 20 })
    )
    const callsAfterRecommend = (await readCalls()).length

    // Fresh runner (restart) tries to greet Slot A's candidate from Slot B AND from shared-workspace Slot C
    const runner2 = new NodeCliRunner({
      nodeBinaryPath: process.execPath,
      recruitingSkillsPath: skillsPath,
      hrWorkspace: wsDefault
    })
    const slotBGreet = await runner2.runWithAccountSlot(slotB, () =>
      runner2.channelGreet('zhilian', {
        execute: true,
        requestId: 'req_cross_slot_b',
        input: {
          uid: '1149148699',
          candidateRef: 'zl_res_1001',
          jobId: 'CC_SLOT_A',
          greetingText: '您好，方便沟通一下这个岗位吗？'
        }
      })
    )
    expect(slotBGreet.ok).toBe(false)
    expect(slotBGreet.errorCode).toBe('ZHILIAN_GREET_CONTEXT_MISSING')
    expect(slotBGreet.signal.retryable).toBe(false)

    const slotSharedGreet = await runner2.runWithAccountSlot(slotShared, () =>
      runner2.channelGreet('zhilian', {
        execute: true,
        requestId: 'req_cross_slot_shared',
        input: {
          uid: '1149148699',
          candidateRef: 'zl_res_1001',
          jobId: 'CC_SLOT_A',
          greetingText: '您好，方便沟通一下这个岗位吗？'
        }
      })
    )
    expect(slotSharedGreet.ok).toBe(false)
    expect(slotSharedGreet.errorCode).toBe('ZHILIAN_GREET_CONTEXT_MISSING')
    expect(slotSharedGreet.signal.retryable).toBe(false)

    // Zero additional CLI calls were spawned by either blocked cross-slot greet
    expect((await readCalls()).length).toBe(callsAfterRecommend)
  })

  it('4. recovers pre-upgrade legacy candidate from disk sourcing JSON artifacts when memory & disk cache are both cold', async () => {
    const dir = await makeTempDir()
    const ws = path.join(dir, 'workspace')
    await seedZhilianWorkspaceConfig(ws, 'acc_legacy_01')
    const { skillsPath, readCalls } = await createZhilianStubCli(dir)

    // Seed a legacy search artifact on disk WITHOUT any _dsh-zhilian-sourcing-cache.json
    const artifactsDir = path.join(ws, '招聘档案', 'zhilian', 'runs', '_dsh-artifacts')
    await fs.mkdir(artifactsDir, { recursive: true })
    const legacyRel = path.join('招聘档案', 'zhilian', 'runs', '_dsh-artifacts', 'search-legacy001.json')
    await fs.writeFile(
      path.join(ws, legacyRel),
      `${JSON.stringify(
        {
          request: { scope: { jobNumber: 'CC_LEGACY_99' } },
          response: {
            code: 200,
            data: {
              list: [
                { userMasterId: '330001', resumeNumber: 'zl_legacy_001', name: '甲' },
                { userMasterId: '330002', resumeNumber: 'zl_legacy_002', name: '乙' }
              ]
            }
          }
        },
        null,
        2
      )}\n`,
      'utf8'
    )

    const runner = new NodeCliRunner({
      nodeBinaryPath: process.execPath,
      recruitingSkillsPath: skillsPath,
      hrWorkspace: ws
    })

    const greetRes = await runner.channelGreet('zhilian', {
      execute: true,
      requestId: 'req_legacy_recover_1',
      input: {
        source: 'search',
        uid: '330002',
        candidateRef: 'zl_legacy_002',
        greetingText: '您好，我们在智联看到您的简历背景非常契合，欢迎进一步了解！'
      }
    })
    expect(greetRes.ok).toBe(true)

    const calls = await readCalls()
    const planCall = calls.find((c) => c.subcommand === 'greet' && c.outPath)
    expect(planCall?.inputPayload).toMatchObject({
      action: 'greet',
      accountId: 'acc_legacy_01',
      uid: '330002',
      jobNumber: 'CC_LEGACY_99',
      sourceFile: legacyRel,
      sourceIndex: 1
    })

    // Recovery also warms the persisted disk cache
    const cachePath = path.join(ws, '招聘档案', 'zhilian', 'runs', '_dsh-zhilian-sourcing-cache.json')
    const warmed = JSON.parse(await fs.readFile(cachePath, 'utf8')) as {
      entries: Array<{ keys: string[]; sourceFile: string; sourceIndex: number }>
    }
    expect(
      warmed.entries.some(
        (e) => e.keys.includes('330002') && e.sourceFile === legacyRel && e.sourceIndex === 1
      )
    ).toBe(true)
  })

  it('5. invalidates deleted sourceFile in cache (falls back to another live artifact if present, else blocks with 0 CLI calls)', async () => {
    const dir = await makeTempDir()
    const ws = path.join(dir, 'workspace')
    await seedZhilianWorkspaceConfig(ws, 'acc_stale_01')
    const { skillsPath, readCalls } = await createZhilianStubCli(dir)

    const runner1 = new NodeCliRunner({
      nodeBinaryPath: process.execPath,
      recruitingSkillsPath: skillsPath,
      hrWorkspace: ws
    })
    await runner1.channelRecommend('zhilian', { jobId: 'CC5001', limit: 20 })

    const cachePath = path.join(ws, '招聘档案', 'zhilian', 'runs', '_dsh-zhilian-sourcing-cache.json')
    const cachedBefore = JSON.parse(await fs.readFile(cachePath, 'utf8')) as {
      entries: Array<{ sourceFile: string }>
    }
    const firstSourceFile = cachedBefore.entries[0]!.sourceFile
    // Delete the cached sourceFile from disk
    await fs.rm(path.join(ws, firstSourceFile), { force: true })

    // Case 5a: No replacement artifact on disk -> restart runner -> hard block with 0 CLI calls
    const callsBeforeBlock = (await readCalls()).length
    const runner2 = new NodeCliRunner({
      nodeBinaryPath: process.execPath,
      recruitingSkillsPath: skillsPath,
      hrWorkspace: ws
    })
    const blockedRes = await runner2.channelGreet('zhilian', {
      execute: true,
      requestId: 'req_stale_deleted_1',
      input: {
        uid: '1149148699',
        candidateRef: 'zl_res_1001',
        jobId: 'CC5001',
        greetingText: '您好，想了解一下您近期的求职意向。'
      }
    })
    expect(blockedRes.ok).toBe(false)
    expect(blockedRes.errorCode).toBe('ZHILIAN_GREET_CONTEXT_MISSING')
    expect(blockedRes.signal.retryable).toBe(false)
    expect((blockedRes.data as Record<string, unknown>)?.staleSourceFileDetected).toBe(true)
    expect((await readCalls()).length).toBe(callsBeforeBlock)

    // Case 5b: Put a stale cache pointing to deleted file + a valid replacement artifact on disk -> auto recovers!
    const replacementRel = path.join(
      '招聘档案',
      'zhilian',
      'runs',
      '_dsh-artifacts',
      'recommend-live999.json'
    )
    await fs.writeFile(
      path.join(ws, replacementRel),
      `${JSON.stringify(
        {
          request: { scope: { jobNumber: 'CC5001' } },
          response: {
            code: 200,
            data: {
              list: [{ userMasterId: '1149148699', resumeNumber: 'zl_res_1001', name: '陈工' }]
            }
          }
        },
        null,
        2
      )}\n`,
      'utf8'
    )
    await fs.writeFile(
      cachePath,
      `${JSON.stringify(
        {
          version: 1,
          slotKey: 'zhilian:default',
          stateRoot: null,
          updatedAt: new Date().toISOString(),
          entries: [
            {
              keys: ['1149148699', 'zl_res_1001'],
              uid: '1149148699',
              resumeNumber: 'zl_res_1001',
              sourceFile: firstSourceFile,
              sourceIndex: 0,
              jobNumber: 'CC5001',
              api: 'recommend',
              updatedAt: new Date().toISOString()
            }
          ]
        },
        null,
        2
      )}\n`,
      'utf8'
    )

    const runner3 = new NodeCliRunner({
      nodeBinaryPath: process.execPath,
      recruitingSkillsPath: skillsPath,
      hrWorkspace: ws
    })
    const recoveredRes = await runner3.channelGreet('zhilian', {
      execute: true,
      requestId: 'req_stale_fallback_1',
      input: {
        uid: '1149148699',
        candidateRef: 'zl_res_1001',
        jobId: 'CC5001',
        greetingText: '您好，看到您的传感研发经历非常契合我们在招岗位，方便进一步沟通吗？'
      }
    })
    expect(recoveredRes.ok).toBe(true)
    const calls = await readCalls()
    const planCall = calls.find((c) => c.subcommand === 'greet' && c.outPath)
    expect(planCall?.inputPayload?.sourceFile).toBe(replacementRel)
  })

  it('6. hard-blocks completely missing context in both preview and execute with 0 CLI calls, while keeping explicit reviewFile/sourceFile backward-compatible', async () => {
    const dir = await makeTempDir()
    const ws = path.join(dir, 'workspace-empty')
    // Deliberately do NOT even seed 当前配置.json — must NOT spawn whoami or greet CLI!
    const { skillsPath, readCalls } = await createZhilianStubCli(dir)

    const runner = new NodeCliRunner({
      nodeBinaryPath: process.execPath,
      recruitingSkillsPath: skillsPath,
      hrWorkspace: ws
    })

    for (const execute of [false, true]) {
      const res = await runner.channelGreet('zhilian', {
        execute,
        requestId: execute ? 'req_miss_exec' : 'req_miss_preview',
        input: {
          source: 'recommend',
          uid: '999888777',
          candidateRef: 'zl_never_sourced',
          jobId: 'CC999',
          greetingText: '您好，看到您的简历想进一步沟通。'
        }
      })
      expect(res.ok).toBe(false)
      expect(res.exitCode).toBe(1)
      expect(res.category).toBe('business_error')
      expect(res.errorCode).toBe('ZHILIAN_GREET_CONTEXT_MISSING')
      expect(res.signal.code).toBe('ZHILIAN_GREET_CONTEXT_MISSING')
      expect(res.signal.retryable).toBe(false)
      expect(res.signal.isAuthLost).toBe(false)
      expect(res.signal.isRiskBlocked).toBe(false)
      expect(res.errorMessage).toContain('请勿重复调用 recruit_channel_greet 重试')
      expect(res.errorMessage).toContain('recruit_channel_recommend')
      expect(res.errorMessage).toContain('recruit_channel_search')
      expect(res.signal.remediation).toContain('请勿重复调用 recruit_channel_greet 重试')
      expect((res.data as Record<string, unknown>)?.retryable).toBe(false)
      expect((res.data as Record<string, unknown>)?.missingFields).toEqual(
        expect.arrayContaining(['sourceFile', 'sourceIndex'])
      )
    }

    // Strictly ZERO CLI subprocess invocations!
    expect(await readCalls()).toHaveLength(0)

    // Backward compatibility: explicit valid on-disk sourceFile + reviewFile passes through untouched
    const explicitSourceRel = path.join('招聘档案', 'zhilian', 'runs', '_dsh-artifacts', 'recommend-explicit.json')
    const explicitReviewRel = path.join('招聘档案', 'zhilian', 'runs', '_dsh-actions', 'review-explicit.json')
    await fs.mkdir(path.dirname(path.join(ws, explicitSourceRel)), { recursive: true })
    await fs.mkdir(path.dirname(path.join(ws, explicitReviewRel)), { recursive: true })
    await fs.writeFile(path.join(ws, explicitSourceRel), '{"response":{"data":{"list":[]}}}\n', 'utf8')
    await fs.writeFile(path.join(ws, explicitReviewRel), '{"outreachApproved":true}\n', 'utf8')

    const explicitRes = await runner.channelGreet('zhilian', {
      execute: false,
      input: {
        action: 'greet',
        accountId: 'acc_manual',
        uid: '555666',
        jobNumber: 'CC_MANUAL',
        sourceFile: explicitSourceRel,
        sourceIndex: 0,
        reviewFile: explicitReviewRel,
        message: '您好，手动传入完整上下文测试。'
      }
    })
    expect(explicitRes.ok).toBe(true)
    const calls = await readCalls()
    expect(calls).toHaveLength(1)
    expect(calls[0]!.inputPayload).toMatchObject({
      sourceFile: explicitSourceRel,
      reviewFile: explicitReviewRel,
      sourceIndex: 0
    })

    // Backward compatibility: explicit valid on-disk sourceFile + sourceIndex + jobNumber (without reviewFile) synthesizes reviewFile and succeeds
    await seedZhilianWorkspaceConfig(ws, 'acc_manual_2')
    await fs.writeFile(
      path.join(ws, explicitSourceRel),
      `${JSON.stringify({
        request: { scope: { jobNumber: 'CC_MANUAL_2' } },
        response: { data: { list: [{ userMasterId: '555667', resumeNumber: 'zl_manual_2' }] } }
      })}\n`,
      'utf8'
    )
    const explicitSourceOnlyRes = await runner.channelGreet('zhilian', {
      execute: false,
      input: {
        uid: '555667',
        sourceFile: explicitSourceRel,
        sourceIndex: 0,
        jobNumber: 'CC_MANUAL_2',
        greetingText: '您好，显式传入 sourceFile 与 sourceIndex 兼容测试。'
      }
    })
    expect(explicitSourceOnlyRes.ok).toBe(true)
    const callsAfterSecond = await readCalls()
    const secondGreet = callsAfterSecond.find(
      (c) => c.subcommand === 'greet' && c.inputPayload?.uid === '555667'
    )
    expect(secondGreet?.inputPayload).toMatchObject({
      action: 'greet',
      accountId: 'acc_manual_2',
      uid: '555667',
      jobNumber: 'CC_MANUAL_2',
      sourceFile: explicitSourceRel,
      sourceIndex: 0
    })
    expect(typeof secondGreet?.inputPayload?.reviewFile).toBe('string')
  })

  it('7. preserves structured CLI INVALID_ARGUMENT code, reason, details, and retryable=false (even on exitCode=2)', async () => {
    // Unit-level classification check (exitCode=2 MUST NOT misclassify INVALID_ARGUMENT as auth_required)
    const sigExit2 = classifyPlatformSignal(
      'zhilian',
      '{"ok":false,"error":{"code":"INVALID_ARGUMENT","message":"Missing reviewFile"}}',
      2,
      { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'Missing reviewFile' } }
    )
    expect(sigExit2.category).toBe('business_error')
    expect(sigExit2.isAuthLost).toBe(false)
    expect(sigExit2.isRiskBlocked).toBe(false)
    expect(sigExit2.retryable).toBe(false)
    expect(sigExit2.code).toBe('INVALID_ARGUMENT')
    expect(sigExit2.chineseReason).toBe('Missing reviewFile')
    expect(sigExit2.remediation).toContain('请勿以相同参数重复重试')

    // End-to-end subprocess check through NodeCliRunner for both exitCode=1 and exitCode=2
    for (const mode of ['invalid_argument_exit1', 'invalid_argument_exit2'] as const) {
      const dir = await makeTempDir()
      const ws = path.join(dir, 'workspace')
      await seedZhilianWorkspaceConfig(ws, 'acc_invalid_arg')
      const { skillsPath } = await createZhilianStubCli(dir, { greetMode: mode })

      const runner = new NodeCliRunner({
        nodeBinaryPath: process.execPath,
        recruitingSkillsPath: skillsPath,
        hrWorkspace: ws
      })
      await runner.channelRecommend('zhilian', { jobId: 'CC7001', limit: 20 })

      const res = await runner.channelGreet('zhilian', {
        execute: true,
        requestId: `req_${mode}`,
        input: {
          uid: '1149148699',
          candidateRef: 'zl_res_1001',
          jobId: 'CC7001',
          greetingText: '您好，看到您的履历很契合，期待交流！'
        }
      })
      expect(res.ok).toBe(false)
      expect(res.errorCode).toBe('INVALID_ARGUMENT')
      expect(res.errorMessage).toBe('Missing required reviewFile for greet')
      expect(res.category).toBe('business_error')
      expect(res.signal.isAuthLost).toBe(false)
      expect(res.signal.isRiskBlocked).toBe(false)
      expect(res.signal.retryable).toBe(false)
      expect(res.data).toMatchObject({
        retryable: false,
        errorCode: 'INVALID_ARGUMENT',
        details: { field: 'reviewFile' }
      })
    }
  })

  it('8. ignores and prunes expired (>30d) entries in persisted disk cache', async () => {
    const dir = await makeTempDir()
    const ws = path.join(dir, 'workspace')
    await seedZhilianWorkspaceConfig(ws, 'acc_ttl_01')
    const { skillsPath, readCalls } = await createZhilianStubCli(dir)

    const cachePath = path.join(ws, '招聘档案', 'zhilian', 'runs', '_dsh-zhilian-sourcing-cache.json')
    await fs.mkdir(path.dirname(cachePath), { recursive: true })
    const expiredIso = new Date(Date.now() - 35 * 24 * 60 * 60 * 1000).toISOString()
    await fs.writeFile(
      cachePath,
      `${JSON.stringify(
        {
          version: 1,
          slotKey: 'zhilian:default',
          stateRoot: null,
          updatedAt: expiredIso,
          entries: [
            {
              keys: ['888001'],
              uid: '888001',
              sourceFile: '招聘档案/zhilian/runs/_dsh-artifacts/recommend-expired.json',
              sourceIndex: 0,
              jobNumber: 'CC_OLD',
              api: 'recommend',
              updatedAt: expiredIso
            }
          ]
        },
        null,
        2
      )}\n`,
      'utf8'
    )

    const runner = new NodeCliRunner({
      nodeBinaryPath: process.execPath,
      recruitingSkillsPath: skillsPath,
      hrWorkspace: ws
    })
    const res = await runner.channelGreet('zhilian', {
      execute: true,
      requestId: 'req_expired_1',
      input: { uid: '888001', jobId: 'CC_OLD', greetingText: '您好，方便聊聊吗？' }
    })
    expect(res.ok).toBe(false)
    expect(res.errorCode).toBe('ZHILIAN_GREET_CONTEXT_MISSING')
    expect(await readCalls()).toHaveLength(0)
  })

  it('9. Item #419 Track B: sets budget.baselineAt exactly to quotaRes.data.fetchedAt (source-channel-v3 and partial-scenes fallback)', async () => {
    for (const { label, fetchedAt, partialScenes } of [
      {
        label: 'source-channel-v3',
        fetchedAt: '2026-12-18T06:37:24.867Z',
        partialScenes: false
      },
      {
        label: 'partial-scenes',
        fetchedAt: '2026-12-18T06:40:00.123Z',
        partialScenes: true
      }
    ]) {
      const dir = await makeTempDir(`dsh-zl-419b-${label}-`)
      const ws = path.join(dir, 'workspace')
      await seedZhilianWorkspaceConfig(ws, 'acc_419b_01')
      const { skillsPath, readCalls } = await createZhilianStubCli(dir, {
        quotaFetchedAt: fetchedAt,
        quotaPartialScenes: partialScenes
      })

      const runner = new NodeCliRunner({
        nodeBinaryPath: process.execPath,
        recruitingSkillsPath: skillsPath,
        hrWorkspace: ws
      })

      const recRes = await runner.channelRecommend('zhilian', { jobId: 'CC1001', limit: 20 })
      expect(recRes.ok).toBe(true)

      const greetRes = await runner.channelGreet('zhilian', {
        execute: true,
        requestId: `req_419b_${label}`,
        input: {
          source: 'recommend',
          uid: '1149148699',
          candidateRef: 'zl_res_1001',
          jobId: 'CC1001',
          greetingText: '您好，看到您的传感研发经历非常契合我们在招岗位，方便进一步沟通吗？'
        }
      })
      expect(greetRes.ok).toBe(true)

      const calls = await readCalls()
      const planCall = calls.find((c) => c.subcommand === 'greet' && c.outPath)
      expect(planCall).toBeTruthy()
      const roundBudgetRel = String(planCall!.inputPayload?.roundBudgetFile ?? '')
      expect(roundBudgetRel).toBeTruthy()
      const budgetJson = JSON.parse(
        await fs.readFile(path.join(ws, roundBudgetRel), 'utf8')
      ) as { baselineAt?: string; accountingMode?: string; runId?: string; contactLedgerFile?: string }
      expect(budgetJson.baselineAt).toBe(fetchedAt)
      if (!partialScenes) {
        expect(budgetJson.accountingMode).toBe('source-channel-v3')
        expect(budgetJson.contactLedgerFile).toBeTruthy()
        expect(`req_419b_${label}`.startsWith(`${budgetJson.runId}-`)).toBe(true)
      }
    }
  })

  it('10. Item #419 Track B: falls back to current ISO timestamp when quotaRes.data.fetchedAt is absent or invalid', async () => {
    for (const scenario of [
      { name: 'absent', options: {} },
      { name: 'invalid', options: { quotaFetchedAt: 'not-a-valid-timestamp' } },
      { name: 'empty', options: { quotaFetchedAt: '   ' } }
    ]) {
      const dir = await makeTempDir(`dsh-zl-419b-fb-${scenario.name}-`)
      const ws = path.join(dir, 'workspace')
      await seedZhilianWorkspaceConfig(ws, 'acc_419b_fb')
      const { skillsPath, readCalls } = await createZhilianStubCli(dir, scenario.options)

      const runner = new NodeCliRunner({
        nodeBinaryPath: process.execPath,
        recruitingSkillsPath: skillsPath,
        hrWorkspace: ws
      })

      await runner.channelRecommend('zhilian', { jobId: 'CC1001', limit: 20 })
      const beforeMs = Date.now()
      const greetRes = await runner.channelGreet('zhilian', {
        execute: true,
        requestId: `req_419b_fb_${scenario.name}`,
        input: {
          source: 'recommend',
          uid: '1149148699',
          candidateRef: 'zl_res_1001',
          jobId: 'CC1001',
          greetingText: '您好，看到您的传感研发经历非常契合我们在招岗位，方便进一步沟通吗？'
        }
      })
      const afterMs = Date.now()
      expect(greetRes.ok).toBe(true)

      const calls = await readCalls()
      const planCall = calls.find((c) => c.subcommand === 'greet' && c.outPath)
      const roundBudgetRel = String(planCall!.inputPayload?.roundBudgetFile ?? '')
      const budgetJson = JSON.parse(
        await fs.readFile(path.join(ws, roundBudgetRel), 'utf8')
      ) as { baselineAt?: string }
      expect(typeof budgetJson.baselineAt).toBe('string')
      expect(budgetJson.baselineAt).not.toBe('not-a-valid-timestamp')
      const parsedMs = Date.parse(budgetJson.baselineAt!)
      expect(Number.isFinite(parsedMs)).toBe(true)
      expect(parsedMs).toBeGreaterThanOrEqual(beforeMs - 1000)
      expect(parsedMs).toBeLessThanOrEqual(afterMs + 1000)
    }
  })
})

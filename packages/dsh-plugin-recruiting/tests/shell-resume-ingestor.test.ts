import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  apply,
  assertExplicitAdditionalProperties,
  buildRecruitingDshToolSpecs,
  createFallbackDshToolsModule,
  projectRecruitingInboxOutput,
  RECRUITING_SYSTEM_PROMPT,
  type DshCordisContext,
  type DshToolDefinition,
  type DshToolExecution
} from '../src/host/dsh-plugin.js'
import { createRecruitingHttpRouter } from '../src/host/http-api.js'
import { createRecruitingHostPlugin } from '../src/host/index.js'
import { CaptureBatchStore } from '../src/host/services/capture-batch-store.js'
import { ChannelSessionCoordinator } from '../src/host/services/channel-coordinator.js'
import { ConfigStore } from '../src/host/services/config-store.js'
import { NodeCliRunner } from '../src/host/services/node-cli-runner.js'
import { SecretStore } from '../src/host/services/secret-store.js'
import {
  ingestDiscoveredWorkspaceCaptureDirs,
  ingestResumeJsonFiles,
  inspectShellSourcingCommand,
  isValidPlatformResumePayload
} from '../src/host/services/shell-resume-ingestor.js'
import { TalentPoolStore } from '../src/host/services/talent-pool-store.js'
import { ZhiyuClient } from '../src/host/services/zhiyu-client.js'
import { createRecruitingToolRegistry, type WorkbenchImportResumesToolResult } from '../src/host/tools.js'
import type { BrowserSessionSnapshot, CaptureBatchListResponse } from '../src/shared/types.js'

const tempDirs: string[] = []

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-shell-ingest-'))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (tempDirs.length) {
    const dir = tempDirs.pop()!
    await fs.rm(dir, { recursive: true, force: true })
  }
})

/**
 * Synthetic raw Zhilian CLI `resume --out <uid>.json` payload matching exact CLI output shape
 * (no outer `{ ok, data }` envelope; uses `fetchedAt`, `endpoint`, `request`, `response.data.resume`, `response.data.user`).
 */
function makeRawZhilianResumeJson(opts: {
  uid: string
  name: string
  company: string
  jobNumber: string
  resumeNumber: string
  fetchedAt: string
}): Record<string, unknown> {
  return {
    fetchedAt: opts.fetchedAt,
    endpoint: 'https://rd6.zhaopin.com/api/resume/detail',
    request: {
      userId: opts.uid,
      jobNumber: opts.jobNumber,
      resumeNumber: opts.resumeNumber,
      context: 'im'
    },
    response: {
      code: 200,
      data: {
        user: {
          id: opts.uid,
          name: opts.name,
          genderLabel: '男',
          age: 29,
          workYearsLabel: '6年',
          cityLabel: '合肥'
        },
        resume: {
          id: opts.resumeNumber,
          resumeNumber: opts.resumeNumber,
          name: '在线简历',
          workExperiences: [
            {
              companyName: opts.company,
              jobTitle: 'AI应用工程师',
              startTime: '2022-04',
              endTime: '至今',
              description: '主导企业级 RAG 与自动化 Agent 平台建设，提升检索效率 70%。'
            }
          ],
          educationExperiences: [
            {
              schoolName: '测试理工大学',
              majorName: '计算机科学与技术',
              educationLabel: '本科',
              startTime: '2016-09',
              endTime: '2020-06'
            }
          ]
        }
      }
    }
  }
}

describe('Shell Resume Ingestor, Native Inbox/Import Tools & DSH Auto-Ingest Hook', () => {
  it('inspectShellSourcingCommand detects inline CLI & local bash scripts, resolves BASE/R vars, and stays zero-noise for non-sourcing commands', async () => {
    const dir = await makeTempDir()
    const captureBase = path.join(dir, 'zhilian-capture-20261208')
    const scriptPath = path.join(captureBase, 'capture2.sh')
    await fs.mkdir(path.join(captureBase, 'resume'), { recursive: true })
    await fs.writeFile(
      scriptPath,
      [
        '#!/usr/bin/env bash',
        `BASE=${captureBase}`,
        'R=$BASE/resume',
        'mkdir -p "$R"',
        'for uid in u1 u2; do',
        '  node /tmp/skills/zhilian/bin/recruit-zhilian.mjs resume --workspace ~/.local/share/zhiyu-workbench --input "$BASE/in/$uid.json" --out "$R/$uid.json"',
        'done'
      ].join('\n'),
      'utf8'
    )

    // 1. Script execution `bash .../capture2.sh`
    const fromScript = inspectShellSourcingCommand('bash', {
      command: `bash ${scriptPath}`
    })
    expect(fromScript).not.toBeNull()
    expect(fromScript?.platform).toBe('zhilian')
    expect(fromScript?.stage).toBe('capturing_resumes')
    expect(fromScript?.label).toBe('正在抓取简历')
    expect(fromScript?.watchPaths).toContain(path.join(captureBase, 'resume'))

    // 2. Direct inline CLI resume command
    const outFile = path.join(captureBase, 'resume', 'u99.json')
    const fromInline = inspectShellSourcingCommand('run_command', {
      command: `node /tmp/recruit-zhilian.mjs resume --input /tmp/in.json --out "${outFile}"`
    })
    expect(fromInline).not.toBeNull()
    expect(fromInline?.platform).toBe('zhilian')
    expect(fromInline?.stage).toBe('capturing_resumes')
    expect(fromInline?.watchPaths).toContain(outFile)

    // 3. Zero-noise: non-sourcing commands & unrelated bash commands return null
    expect(
      inspectShellSourcingCommand('bash', { command: 'node recruit-zhilian.mjs whoami' })
    ).toBeNull()
    expect(
      inspectShellSourcingCommand('bash', { command: 'node recruit-zhilian.mjs jobs' })
    ).toBeNull()
    expect(
      inspectShellSourcingCommand('bash', { command: 'node recruit-zhilian.mjs doctor' })
    ).toBeNull()
    expect(
      inspectShellSourcingCommand('bash', { command: 'node recruit-zhilian.mjs search --schema-only' })
    ).toBeNull()
    expect(
      inspectShellSourcingCommand('bash', { command: 'ls -la && git status' })
    ).toBeNull()
    expect(
      inspectShellSourcingCommand('read_file', { command: 'node recruit-zhilian.mjs resume' })
    ).toBeNull()
  })

  it('ingestResumeJsonFiles losslessly ingests raw Zhilian resumes, skips non-resume JSONs, enriches jobTitle from sibling index.json, and is idempotent', async () => {
    const dir = await makeTempDir()
    const configStore = new ConfigStore({ hrWorkspace: path.join(dir, 'workbench') })
    const talentPoolStore = new TalentPoolStore({ configStore })
    const captureBatchStore = new CaptureBatchStore({ configStore, talentPoolStore })

    const captureDir = path.join(dir, 'zhilian-capture-20261208')
    const resumeDir = path.join(captureDir, 'resume')
    const historyDir = path.join(captureDir, 'history')
    const inDir = path.join(captureDir, 'in')
    await fs.mkdir(resumeDir, { recursive: true })
    await fs.mkdir(historyDir, { recursive: true })
    await fs.mkdir(inDir, { recursive: true })

    // Sibling index.json providing jobTitle lookup (must NOT be ingested as a resume itself)
    await fs.writeFile(
      path.join(captureDir, 'index.json'),
      JSON.stringify([
        { uid: 'zl_u01', jobTitle: 'AI效率经理', jobNumber: 'ZN001' },
        { uid: 'zl_u02', jobTitle: '研发效能专家', jobNumber: 'ZN002' }
      ]),
      'utf8'
    )
    // Non-resume files in history/ and in/ (must be skipped!)
    await fs.writeFile(
      path.join(historyDir, 'zl_u01.json'),
      JSON.stringify({ conversationId: 'conv-1', messages: [{ text: '您好' }] }),
      'utf8'
    )
    await fs.writeFile(
      path.join(inDir, 'zl_u01.json'),
      JSON.stringify({ userId: 'zl_u01', jobNumber: 'ZN001' }),
      'utf8'
    )

    // 2 valid raw Zhilian resume JSON files
    await fs.writeFile(
      path.join(resumeDir, 'zl_u01.json'),
      JSON.stringify(
        makeRawZhilianResumeJson({
          uid: 'zl_u01',
          name: '合成甲',
          company: '明辰智能',
          jobNumber: 'ZN001',
          resumeNumber: 'RN001',
          fetchedAt: '2026-12-08T06:50:00.000Z'
        })
      ),
      'utf8'
    )
    await fs.writeFile(
      path.join(resumeDir, 'zl_u02.json'),
      JSON.stringify(
        makeRawZhilianResumeJson({
          uid: 'zl_u02',
          name: '合成乙',
          company: '蓝海数科',
          jobNumber: 'ZN002',
          resumeNumber: 'RN002',
          fetchedAt: '2026-12-08T06:51:00.000Z'
        })
      ),
      'utf8'
    )
    // Invalid non-resume file placed directly inside resumeDir (must be skipped!)
    await fs.writeFile(
      path.join(resumeDir, 'broken_meta.json'),
      JSON.stringify({ conversations: [{ id: 'c1' }] }),
      'utf8'
    )

    expect(
      isValidPlatformResumePayload('zhilian', { conversations: [{ id: 'c1' }] })
    ).toBe(false)

    const res1 = await ingestResumeJsonFiles({
      platform: 'zhilian',
      paths: [captureDir],
      talentPoolStore,
      captureBatchStore,
      deterministicDirBatch: true
    })
    expect(res1.importedCount).toBe(2)
    expect(res1.skippedCount).toBe(1) // broken_meta.json skipped; index.json/history/in ignored
    expect(res1.uids).toEqual(['zl_u01', 'zl_u02'])
    expect(res1.batchId).toBeTruthy()

    const batches1 = await captureBatchStore.listCaptureBatches()
    expect(batches1.batches).toHaveLength(1)
    expect(batches1.totalUniqueCandidates).toBe(2)
    const cand1 = batches1.batches[0]!.candidates.find((c) => c.uid === 'zl_u01')!
    const cand2 = batches1.batches[0]!.candidates.find((c) => c.uid === 'zl_u02')!
    expect(cand1.name).toBe('合成甲')
    expect(cand1.jobTitle).toBe('AI效率经理')
    expect(cand1.hasArchivedOriginalResume).toBe(true)
    expect(cand2.name).toBe('合成乙')
    expect(cand2.jobTitle).toBe('研发效能专家')

    // Re-running import or sync discovery must be 100% idempotent (still 1 batch, 2 candidates)
    const res2 = await ingestDiscoveredWorkspaceCaptureDirs({
      talentPoolStore,
      captureBatchStore,
      roots: [dir]
    })
    expect(res2.dirsScanned).toBe(1)
    const batches2 = await captureBatchStore.listCaptureBatches()
    expect(batches2.batches).toHaveLength(1)
    expect(batches2.totalBatchEntries).toBe(2)

    // Verify POST /api/recruiting/talent-pool/sync runs discovery cleanly
    const coordinator = new ChannelSessionCoordinator({
      sleep: async () => undefined,
      liepinSessionPath: path.join(dir, 'liepin.json'),
      hrWorkspace: path.join(dir, 'workbench')
    })
    const secretStore = new SecretStore({
      mode: 'file0600',
      filePath: path.join(dir, 'secrets.json')
    })
    const zhiyuClient = new ZhiyuClient({
      origin: 'https://zhiyu.example.test',
      secretStore,
      configStore
    })
    const router = createRecruitingHttpRouter({
      configStore,
      talentPoolStore,
      captureBatchStore,
      captureDiscoveryRoots: [dir],
      coordinator,
      zhiyuClient
    })
    const syncResp = await router.handleRequest({
      method: 'POST',
      path: '/api/recruiting/talent-pool/sync'
    })
    expect(syncResp.status).toBe(200)
    expect((syncResp.body as { data: { totalInPool: number } }).data.totalInPool).toBe(2)
  })

  it('supports recruit_channel_inbox (with compact output projection & live batch activity) and offline recruit_workbench_import_resumes', async () => {
    const dir = await makeTempDir()
    const configStore = new ConfigStore({ hrWorkspace: path.join(dir, 'workbench') })
    const talentPoolStore = new TalentPoolStore({ configStore })
    const captureBatchStore = new CaptureBatchStore({ configStore, talentPoolStore })

    const rawInboxItems = Array.from({ length: 120 }, (_, i) => ({
      uid: `u_inbox_${i}`,
      resumeNumber: `RN_${i}`,
      name: `未读人选${i}`,
      jobTitle: 'AI效率经理',
      jobNumber: 'ZN_AI_01',
      unreadCount: (i % 3) + 1,
      origin: 'unread_inbox',
      lastSendTime: '2026-12-08 14:40',
      bloatedRawPayload: 'Z'.repeat(500)
    }))

    const cliRunner = new NodeCliRunner({
      recruitingSkillsPath: '/tmp/mock-skills',
      hrWorkspace: path.join(dir, 'workbench'),
      executor: async ({ args }) => {
        const sub = args[1]
        if (sub === 'whoami') {
          return {
            exitCode: 0,
            stdout: JSON.stringify({ ok: true, data: { accountName: '智联测试', accountId: 'zl-1' } }),
            stderr: ''
          }
        }
        if (sub === 'inbox') {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              ok: true,
              data: {
                platform: 'zhilian',
                total: 120,
                hasMore: true,
                items: rawInboxItems
              }
            }),
            stderr: ''
          }
        }
        return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: {} }), stderr: '' }
      }
    })

    const coordinator = new ChannelSessionCoordinator({
      sleep: async () => undefined,
      liepinSessionPath: path.join(dir, 'liepin.json'),
      platformSessionPaths: { zhilian: path.join(dir, 'zhilian.json') },
      hrWorkspace: path.join(dir, 'workbench'),
      protocolClients: { zhilian: cliRunner }
    })

    // Sync valid Zhilian snapshot so channel is logged in
    const zhilianSnapshot: BrowserSessionSnapshot = {
      url: 'https://rd6.zhaopin.com/app/index',
      userAgent: 'Mozilla/5.0 Chrome/134.0.0.0 Safari/537.36',
      cookies: [
        { name: 'at', value: 'at-token-1', domain: '.zhaopin.com', httpOnly: true, secure: true },
        { name: 'rt', value: 'rt-token-1', domain: '.zhaopin.com', httpOnly: true, secure: true },
        { name: 'x-zp-device-id', value: 'dev-1', domain: '.zhaopin.com', httpOnly: false, secure: true },
        { name: 'x-zp-device-sn', value: 'sn-1', domain: '.zhaopin.com', httpOnly: false, secure: true }
      ]
    }
    await coordinator.syncFromBrowserSnapshot('zhilian', zhilianSnapshot)

    const registry = createRecruitingToolRegistry({
      cliRunner,
      coordinator,
      configStore,
      talentPoolStore,
      captureBatchStore
    })

    // 1. recruit_channel_inbox inside active turn starts live batch with `正在查看未读沟通名单`
    captureBatchStore.beginTurn('sess-inbox', 'turn-inbox-1')
    const inboxRaw = (await registry.invokeTool('recruit_channel_inbox', {
      platform: 'zhilian',
      input: { unreadOnly: true }
    })) as { ok: boolean; data: { items: unknown[] } }
    expect(inboxRaw.ok).toBe(true)

    const runningDuringInbox = await captureBatchStore.listCaptureBatches()
    expect(runningDuringInbox.batches).toHaveLength(1)
    expect(runningDuringInbox.batches[0]).toMatchObject({
      status: 'running',
      activityStage: 'browsing',
      activityLabel: '正在查看未读沟通名单'
    })

    // Compact output projection strips bloatedRawPayload while preserving key inbox triage fields
    const projected = projectRecruitingInboxOutput(
      {
        ok: true,
        exitCode: 0,
        category: 'success',
        data: inboxRaw.data as unknown as Record<string, never>,
        errorCode: null,
        errorMessage: null,
        signal: null,
        durationMs: 10
      },
      { platform: 'zhilian' }
    ) as { data: { count: number; items: Array<Record<string, unknown>> } }
    expect(projected.data.count).toBe(120)
    expect(projected.data.items[0]).toMatchObject({
      platform: 'zhilian',
      uid: 'u_inbox_0',
      candidateRef: 'RN_0',
      name: '未读人选0',
      jobTitle: 'AI效率经理',
      jobNumber: 'ZN_AI_01',
      resumeNumber: 'RN_0',
      unreadCount: 1,
      origin: 'unread_inbox',
      lastSendTime: '2026-12-08 14:40'
    })
    expect(JSON.stringify(projected)).not.toContain('bloatedRawPayload')
    captureBatchStore.endTurn('sess-inbox')

    // 2. Offline recruit_workbench_import_resumes imports a raw resume file cleanly (zero network)
    const importDir = path.join(dir, 'offline-import')
    await fs.mkdir(importDir, { recursive: true })
    await fs.writeFile(
      path.join(importDir, 'zl_imp_1.json'),
      JSON.stringify(
        makeRawZhilianResumeJson({
          uid: 'zl_imp_1',
          name: '导入甲',
          company: '云帆科技',
          jobNumber: 'ZN99',
          resumeNumber: 'RN99',
          fetchedAt: '2026-12-08T07:05:00.000Z'
        })
      ),
      'utf8'
    )

    const imported = (await registry.invokeTool('recruit_workbench_import_resumes', {
      platform: 'zhilian',
      paths: [importDir],
      jobTitle: 'AI平台负责人'
    })) as WorkbenchImportResumesToolResult
    expect(imported.ok).toBe(true)
    expect(imported.importedCount).toBe(1)
    expect(imported.uids).toEqual(['zl_imp_1'])

    // Verify strict DSH schemas & updated system prompt iron rule
    const host = createRecruitingHostPlugin({ hrWorkspace: path.join(dir, 'workbench') })
    try {
      const specs = buildRecruitingDshToolSpecs(host, createFallbackDshToolsModule().ToolArgsError)
      const inboxSpec = specs.find((s) => s.name === 'recruit_channel_inbox')!
      const importSpec = specs.find((s) => s.name === 'recruit_workbench_import_resumes')!
      expect(inboxSpec).toBeDefined()
      expect(importSpec).toBeDefined()
      expect(() => assertExplicitAdditionalProperties(inboxSpec.output.schema, 'inbox')).not.toThrow()
      expect(() => assertExplicitAdditionalProperties(importSpec.output.schema, 'import')).not.toThrow()
      expect(RECRUITING_SYSTEM_PROMPT).toContain('recruit_channel_inbox')
      expect(RECRUITING_SYSTEM_PROMPT).toContain('recruit_workbench_import_resumes')
      expect(RECRUITING_SYSTEM_PROMPT).toContain('审阅台强制关联红线')
    } finally {
      host.dispose()
    }
  })

  it('DSH plugin tools/pre-execute & tools/result hooks detect shell script resume capture, start live running batch, and auto-ingest written resumes', async () => {
    const dir = await makeTempDir()
    const workbenchDir = path.join(dir, 'workbench')
    const captureBase = path.join(dir, 'zhilian-capture-20261208')
    const resumeDir = path.join(captureBase, 'resume')
    await fs.mkdir(resumeDir, { recursive: true })
    await fs.writeFile(
      path.join(captureBase, 'index.json'),
      JSON.stringify([{ uid: 'u_shell_01', jobTitle: 'AI效率经理', jobNumber: 'ZN_SH_1' }]),
      'utf8'
    )
    const scriptPath = path.join(captureBase, 'capture2.sh')
    await fs.writeFile(
      scriptPath,
      [
        '#!/usr/bin/env bash',
        `BASE=${captureBase}`,
        'R=$BASE/resume',
        'node /tmp/recruit-zhilian.mjs resume --out "$R/$uid.json"'
      ].join('\n'),
      'utf8'
    )

    const listeners = new Map<string, Array<(...args: unknown[]) => unknown>>()
    const registeredTools = new Map<string, DshToolDefinition>()
    const disposers: Array<() => void> = []
    let webHandler: ((req: unknown, res: unknown, peer: unknown) => Promise<void>) | null = null

    const ctx: DshCordisContext = {
      tools: {
        register: (tool) => {
          registeredTools.set(tool.name, tool)
          return () => registeredTools.delete(tool.name)
        },
        guard: () => () => undefined
      },
      webServer: {
        register: (route) => {
          webHandler = route.handler as unknown as typeof webHandler
          return () => {
            webHandler = null
          }
        }
      },
      on: (event, listener) => {
        const list = listeners.get(event) ?? []
        list.push(listener)
        listeners.set(event, list)
        return () => {
          const cur = listeners.get(event) ?? []
          listeners.set(
            event,
            cur.filter((fn) => fn !== listener)
          )
        }
      },
      effect: (fn) => {
        const dispose = fn()
        if (typeof dispose === 'function') disposers.push(dispose)
        return () => undefined
      },
      inject: (_deps, callback) => {
        callback(ctx)
        return () => undefined
      }
    }

    await apply(ctx, {
      hrWorkspace: workbenchDir,
      skipStartupHydration: true,
      dshToolsModule: createFallbackDshToolsModule()
    })

    const fetchBatchesViaWeb = async (): Promise<CaptureBatchListResponse> => {
      let bodyText = ''
      const fakeReq = { method: 'GET', url: '/api/recruiting/batches' }
      const fakeRes = {
        writeHead: () => undefined,
        end: (chunk: string) => {
          bodyText = chunk
        }
      }
      await webHandler!(fakeReq, fakeRes, { principal: { kind: 'owner' } })
      return (JSON.parse(bodyText) as { ok: true; data: CaptureBatchListResponse }).data
    }

    try {
      // Emit turn/start
      for (const fn of listeners.get('session/event') ?? []) {
        fn({ type: 'turn/start', sessionId: 'sess-shell', turnId: 'turn-shell-1' })
      }

      // Invoke tools/pre-execute for `bash capture2.sh`
      const preExec: DshToolExecution = {
        callId: 'call-shell-1',
        name: 'bash',
        arguments: { command: `bash ${scriptPath}` },
        signal: new AbortController().signal
      }
      for (const fn of listeners.get('tools/pre-execute') ?? []) {
        const decision = await fn(preExec, async () => ({ kind: 'allow' as const }))
        expect(decision).toEqual({ kind: 'allow' })
      }

      // Immediately visible as live `'running'` batch BEFORE the script even finishes!
      const liveMidRun = await fetchBatchesViaWeb()
      expect(liveMidRun.batches).toHaveLength(1)
      expect(liveMidRun.batches[0]).toMatchObject({
        platform: 'zhilian',
        status: 'running',
        activityStage: 'capturing_resumes',
        activityLabel: '正在抓取简历',
        candidateCount: 0
      })

      // Simulate the shell script writing a raw Zhilian resume JSON to `$BASE/resume/u_shell_01.json`
      await fs.writeFile(
        path.join(resumeDir, 'u_shell_01.json'),
        JSON.stringify(
          makeRawZhilianResumeJson({
            uid: 'u_shell_01',
            name: '脚本抓到甲',
            company: '星辰制造',
            jobNumber: 'ZN_SH_1',
            resumeNumber: 'RN_SH_1',
            fetchedAt: new Date().toISOString()
          })
        ),
        'utf8'
      )

      // Emit tools/result -> triggers final ingest pass!
      for (const fn of listeners.get('tools/result') ?? []) {
        fn(preExec, { exitCode: 0, stdout: 'done' })
      }

      // Poll cleanly for async final ingest pass to finish (avoids flakiness under heavy parallel CPU load)
      let afterToolResult = await fetchBatchesViaWeb()
      const deadline = Date.now() + 2000
      while (
        Date.now() < deadline &&
        !(afterToolResult.batches.length === 1 && afterToolResult.batches[0]!.candidateCount === 1)
      ) {
        await new Promise((r) => setTimeout(r, 25))
        afterToolResult = await fetchBatchesViaWeb()
      }
      expect(afterToolResult.batches).toHaveLength(1)
      expect(afterToolResult.batches[0]!.candidateCount).toBe(1)
      expect(afterToolResult.batches[0]!.candidates[0]!.uid).toBe('u_shell_01')
      expect(afterToolResult.batches[0]!.candidates[0]!.name).toBe('脚本抓到甲')
      expect(afterToolResult.batches[0]!.candidates[0]!.jobTitle).toBe('AI效率经理')
      expect(afterToolResult.batches[0]!.candidates[0]!.hasArchivedOriginalResume).toBe(true)

      // Emit turn/end -> batch transitions cleanly from `running` to `completed`
      for (const fn of listeners.get('session/event') ?? []) {
        fn({ type: 'turn/end', sessionId: 'sess-shell' })
      }
      const afterTurnEnd = await fetchBatchesViaWeb()
      expect(afterTurnEnd.batches).toHaveLength(1)
      expect(afterTurnEnd.batches[0]!.status).toBe('completed')
      expect(afterTurnEnd.batches[0]!.activityLabel).toBeNull()
    } finally {
      for (const d of disposers) d()
    }
  })
})
